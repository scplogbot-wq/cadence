use reqwest::Client;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::future::Future;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::{atomic::{AtomicU64, Ordering}, Mutex as StdMutex, RwLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::Mutex as AsyncMutex;
use zeroize::Zeroizing;

/// Transport response returned by a `VaultSyncPort` adapter.
#[derive(Debug, Clone)]
pub struct SyncHttpResponse {
    pub status: u16,
    pub body: Value,
    pub is_json: bool,
}

pub type SyncFuture<'a> = Pin<Box<dyn Future<Output = Result<SyncHttpResponse, String>> + Send + 'a>>;

/// Port at the Sync Core transport seam: implemented by `ReqwestVaultSync` in production
/// and an in-memory adapter in deterministic tests.
pub trait VaultSyncPort: Send + Sync {
    fn request<'a>(
        &'a self,
        method: &'static str,
        url: String,
        bearer: Option<String>,
        if_none_match: Option<String>,
        body: Option<Value>,
        timeout: Duration,
    ) -> SyncFuture<'a>;
}

/// Production HTTP adapter over `reqwest::Client`.
#[derive(Clone)]
pub struct ReqwestVaultSync {
    client: Client,
}

impl ReqwestVaultSync {
    pub fn new(client: Client) -> Self {
        Self { client }
    }
}

impl VaultSyncPort for ReqwestVaultSync {
    fn request<'a>(
        &'a self,
        method: &'static str,
        url: String,
        bearer: Option<String>,
        if_none_match: Option<String>,
        body: Option<Value>,
        timeout: Duration,
    ) -> SyncFuture<'a> {
        Box::pin(async move {
            let mut req = match method {
                "GET" => self.client.get(&url),
                "POST" => self.client.post(&url),
                "PUT" => self.client.put(&url),
                "DELETE" => self.client.delete(&url),
                other => return Err(format!("Unsupported HTTP method: {other}")),
            }
            .timeout(timeout);
            if let Some(tok) = bearer {
                req = req.header(reqwest::header::AUTHORIZATION, format!("Bearer {tok}"));
            }
            if let Some(etag) = if_none_match {
                req = req.header(reqwest::header::IF_NONE_MATCH, etag);
            }
            if let Some(val) = body {
                req = req.json(&val);
            }
            let resp = req.send().await.map_err(|e| e.to_string())?;
            let status = resp.status().as_u16();
            match resp.json::<Value>().await {
                Ok(v) => Ok(SyncHttpResponse { status, body: v, is_json: true }),
                Err(_) => Ok(SyncHttpResponse { status, body: Value::Null, is_json: false }),
            }
        })
    }
}

use crate::account_crypto::{
    b64url_decode, b64url_encode, bytes_to_hex, derive_keys, normalize_username, open_device_secret,
    open_vault_bytes, random_salt_16, seal_device_secret, seal_vault_bytes, sha256_hex,
    validate_new_password, validate_password, DerivedKeys, KdfParams,
};
use crate::text_util::unix_secs_to_iso8601;
use crate::models::{
    AccountAuthResponse, AccountStatus, AppearanceConfig, CustomThemePreset, EqConfig,
    LinkedAccounts, LyricsChordConfig, PersistedState, Playlist, PluginStateEntry, ShaderConfig,
    SyncResult, SyncServerHealth, Track, UserProfile,
};
use crate::store::atomic_replace_file;
use crate::stream_proxy::is_private_or_local_ip;

const TOMBSTONE_TTL_MS: u64 = 30 * 24 * 60 * 60 * 1000;
const SYNC_HTTP_TIMEOUT: Duration = Duration::from_secs(14);
const HEALTH_HTTP_TIMEOUT: Duration = Duration::from_secs(6);
pub const BUILTIN_CLOUD_SYNC_URL: &str = "https://cadence-self-omega.vercel.app/api/sync";

pub fn default_cloud_sync_url() -> &'static str {
    option_env!("CADENCE_SYNC_URL").map(str::trim).filter(|u| !u.is_empty()).unwrap_or(BUILTIN_CLOUD_SYNC_URL)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SyncMode { Cloud, Custom, Local }

impl SyncMode {
    pub fn as_str(&self) -> &'static str {
        match self { Self::Cloud => "cloud", Self::Custom => "custom", Self::Local => "local" }
    }
    pub fn parse(raw: &str) -> Result<Self, String> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "cloud" | "default" => Ok(Self::Cloud),
            "custom" => Ok(Self::Custom),
            "local" | "local_only" => Ok(Self::Local),
            other => Err(format!("Unsupported sync mode: {other}")),
        }
    }
}

#[derive(Debug, Clone)]
struct ResolvedSyncConfig { mode: SyncMode, custom_url: String, effective_url: String }

impl ResolvedSyncConfig {
    fn cloud() -> Self {
        let url = validate_sync_server_url(default_cloud_sync_url()).unwrap_or_default();
        Self { mode: SyncMode::Cloud, custom_url: String::new(), effective_url: url }
    }
    fn local() -> Self {
        Self { mode: SyncMode::Local, custom_url: String::new(), effective_url: String::new() }
    }
    fn custom(url: String) -> Self {
        Self { mode: SyncMode::Custom, custom_url: url.clone(), effective_url: url }
    }
}

fn resolve_sync_config(file: Option<SyncConfigFile>) -> ResolvedSyncConfig {
    let default_url = validate_sync_server_url(default_cloud_sync_url()).unwrap_or_default();
    let Some(cfg) = file else { return ResolvedSyncConfig::cloud(); };
    let valid_url = validate_sync_server_url(&cfg.sync_server_url).unwrap_or_default();
    match cfg.sync_mode {
        Some(SyncMode::Local) => ResolvedSyncConfig::local(),
        Some(SyncMode::Cloud) => ResolvedSyncConfig::cloud(),
        Some(SyncMode::Custom) if !valid_url.is_empty() => ResolvedSyncConfig::custom(valid_url),
        None if !valid_url.is_empty() && valid_url != default_url => ResolvedSyncConfig::custom(valid_url),
        _ => ResolvedSyncConfig::cloud(),
    }
}

fn is_cloud_sync_url(url: &str) -> bool {
    let def = validate_sync_server_url(default_cloud_sync_url()).unwrap_or_default();
    !url.is_empty() && url == def
}

fn format_sync_http_error(code: u16, val: &Value, is_cloud: bool, fallback: &str) -> String {
    let err_code = val.get("code").and_then(|v| v.as_str()).unwrap_or("");
    let raw_msg = val.get("error").and_then(|v| v.as_str()).unwrap_or("");
    if err_code == "AUTH_PEPPER_NOT_CONFIGURED" {
        return if is_cloud {
            "Cadence Cloud Sync authentication is temporarily misconfigured (HTTP 503). Please try again shortly.".into()
        } else {
            "Sync server authentication is not configured (HTTP 503). Ask the server administrator to configure the auth secret.".into()
        };
    }
    if err_code == "STORAGE_NOT_CONFIGURED" || (code == 503 && raw_msg.contains("KV_REST_API_URL")) {
        return if is_cloud {
            "Cadence Cloud Sync storage is temporarily unavailable (HTTP 503). Try again shortly, or switch to This Device Only or a Custom Server.".into()
        } else {
            "Sync server storage is not configured yet (HTTP 503). Ask the server administrator to connect a KV/Redis store, or switch to This Device Only.".into()
        };
    }
    if code == 503 {
        return if !raw_msg.is_empty() {
            if err_code.is_empty() { format!("{raw_msg} (HTTP 503)") } else { format!("{raw_msg} [{err_code}] (HTTP 503)") }
        } else if is_cloud {
            "Cadence Cloud Sync is temporarily unavailable (HTTP 503). Try again shortly, or switch Sync Mode.".into()
        } else {
            "Sync server temporarily unavailable (HTTP 503). Check your custom server settings.".into()
        };
    }
    if code >= 500 {
        return if is_cloud {
            format!("Cadence Cloud Sync is temporarily unavailable (HTTP {code}). Please try again shortly.")
        } else if !raw_msg.is_empty() {
            format!("Sync server error (HTTP {code}): {raw_msg}")
        } else {
            format!("Sync server temporarily unavailable (HTTP {code})")
        };
    }
    if code == 429 && raw_msg.is_empty() {
        return "Too many requests — please wait a moment and try again.".into();
    }
    if !raw_msg.is_empty() { raw_msg.to_string() } else { fallback.to_string() }
}

fn now_epoch_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn now_iso_utc() -> String {
    unix_secs_to_iso8601(SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0))
}

pub fn validate_sync_server_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() { return Ok(String::new()); }
    let parsed = url::Url::parse(trimmed).map_err(|_| "Invalid sync server URL".to_string())?;
    if !parsed.username().is_empty() || parsed.password().is_some() || parsed.query().is_some() || parsed.fragment().is_some() {
        return Err("Sync server URL cannot include credentials, query strings, or fragments.".into());
    }
    let raw_host = parsed.host_str().unwrap_or("");
    let clean_host = raw_host.trim_start_matches('[').trim_end_matches(']').trim_end_matches('.').to_ascii_lowercase();
    if clean_host.is_empty() { return Err("Sync server URL must include a hostname.".into()); }
    let is_loopback = clean_host == "127.0.0.1" || clean_host == "localhost" || clean_host == "::1";
    match parsed.scheme() {
        "http" if is_loopback => Ok(trimmed.to_string()),
        "https" => {
            if !is_loopback {
                if let Ok(ip) = clean_host.parse::<std::net::IpAddr>() {
                    if is_private_or_local_ip(ip) {
                        return Err("Sync server cannot point to a private or link-local IP address.".into());
                    }
                }
                if clean_host.ends_with(".local") || clean_host.ends_with(".internal") || clean_host.ends_with(".localhost") {
                    return Err("Sync server cannot point to a local/internal domain.".into());
                }
            }
            Ok(trimmed.to_string())
        }
        _ => Err("Sync server must use https:// (http:// is allowed only for localhost/127.0.0.1/[::1]).".into()),
    }
}

#[inline]
fn f32_eq_safe(a: f32, b: f32) -> bool {
    a.to_bits() == b.to_bits() || (a.is_nan() && b.is_nan()) || a == b
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct PortableAppearance {
    pub material: String,
    pub glass_clarity: f32,
    pub specular_sheen: f32,
    pub corner_scale: String,
    pub density: String,
    pub beat_motion: String,
    pub custom_accent: String,
    pub custom_themes: Vec<CustomThemePreset>,
}

impl PortableAppearance {
    pub fn from_appearance(a: &AppearanceConfig) -> Self {
        Self {
            material: a.material.clone(), glass_clarity: a.glass_clarity, specular_sheen: a.specular_sheen,
            corner_scale: a.corner_scale.clone(), density: a.density.clone(), beat_motion: a.beat_motion.clone(),
            custom_accent: a.custom_accent.clone(), custom_themes: a.custom_themes.clone(),
        }
    }
    fn scalar_eq(&self, a: &AppearanceConfig) -> bool {
        self.material == a.material && f32_eq_safe(self.glass_clarity, a.glass_clarity)
            && f32_eq_safe(self.specular_sheen, a.specular_sheen) && self.corner_scale == a.corner_scale
            && self.density == a.density && self.beat_motion == a.beat_motion && self.custom_accent == a.custom_accent
    }
    fn eq_appearance(&self, a: &AppearanceConfig) -> bool {
        self.scalar_eq(a) && self.custom_themes == a.custom_themes
    }
    pub fn apply_onto(&self, dev: &AppearanceConfig) -> AppearanceConfig {
        let pick = |s: &str, fb: &str| if s.is_empty() { fb.to_string() } else { s.to_string() };
        AppearanceConfig {
            material: pick(&self.material, &dev.material),
            glass_clarity: self.glass_clarity, specular_sheen: self.specular_sheen,
            corner_scale: pick(&self.corner_scale, &dev.corner_scale),
            density: pick(&self.density, &dev.density),
            performance_mode: dev.performance_mode.clone(),
            beat_motion: pick(&self.beat_motion, &dev.beat_motion),
            custom_accent: self.custom_accent.clone(), custom_themes: self.custom_themes.clone(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct SectionTimestamps {
    pub theme: u64, pub shader: u64, pub appearance: u64, pub eq: u64, pub lyrics_chords: u64,
    pub playback_prefs: u64, pub statsfm: u64, pub accounts: u64, pub recent_searches: u64, pub plugins: u64,
    pub user_profile: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct ProfileTombstones {
    pub deleted_favorite_ids: HashMap<String, u64>,
    pub deleted_playlist_ids: HashMap<String, u64>,
    pub deleted_custom_theme_ids: HashMap<String, u64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PortableProfileV1 {
    pub schema_version: u32,
    pub updated_at_ms: u64,
    pub theme_id: String,
    pub shader: ShaderConfig,
    pub appearance: PortableAppearance,
    pub eq: EqConfig,
    pub lyrics_chords: LyricsChordConfig,
    pub shuffle: bool,
    pub repeat: String,
    pub statsfm_handle: String,
    pub statsfm_token: String,
    pub accounts: LinkedAccounts,
    pub favorites: Vec<Track>,
    pub favorite_added_at: HashMap<String, u64>,
    pub playlists: Vec<Playlist>,
    pub custom_theme_updated_at: HashMap<String, u64>,
    pub recent_searches: Vec<String>,
    pub plugins: Vec<PluginStateEntry>,
    pub user_profile: UserProfile,
    pub section_timestamps: SectionTimestamps,
    pub tombstones: ProfileTombstones,
}

impl Default for PortableProfileV1 {
    fn default() -> Self { Self::from_persisted(&PersistedState::default(), 0) }
}

/// Stack-buffered direct canonical SHA-256 feeder (zero JSON DOM, zero Vec<u8> allocs, SIMD block feeds).
struct BufSha256 { h: Sha256, buf: [u8; 4096], pos: usize }
impl BufSha256 {
    fn new() -> Self { Self { h: Sha256::new(), buf: [0u8; 4096], pos: 0 } }
    #[inline]
    fn write_bytes(&mut self, data: &[u8]) {
        if self.pos + data.len() <= self.buf.len() {
            self.buf[self.pos..self.pos + data.len()].copy_from_slice(data);
            self.pos += data.len();
            return;
        }
        if self.pos > 0 { self.h.update(&self.buf[..self.pos]); self.pos = 0; }
        if data.len() >= self.buf.len() { self.h.update(data); }
        else { self.buf[..data.len()].copy_from_slice(data); self.pos = data.len(); }
    }
    #[inline] fn u64(&mut self, v: u64) { self.write_bytes(&v.to_le_bytes()); }
    #[inline] fn u32(&mut self, v: u32) { self.write_bytes(&v.to_le_bytes()); }
    #[inline] fn f32(&mut self, v: f32) { self.u32(if v.is_nan() { 0x7fc0_0000 } else if v == 0.0 { 0 } else { v.to_bits() }); }
    #[inline] fn str(&mut self, s: &str) {
        self.u32(s.len() as u32);
        if !s.is_empty() { self.write_bytes(s.as_bytes()); }
    }
    #[inline] fn opt_str(&mut self, s: &Option<String>) {
        match s { Some(v) => { self.write_bytes(&[1]); self.str(v); } None => self.write_bytes(&[0]) }
    }
    fn track(&mut self, t: &Track) {
        self.str(&t.id); self.str(&t.title); self.str(&t.artist); self.str(&t.album);
        self.u64(t.duration_ms); self.str(&t.artwork_url); self.u32(t.provider as u32);
        self.str(&t.source_id); self.str(&t.external_url);
        self.opt_str(&t.played_at); self.opt_str(&t.platform);
    }
    fn user_profile(&mut self, p: &UserProfile) {
        self.str(&p.display_name); self.str(&p.pronouns); self.str(&p.bio);
        self.str(&p.status_emoji); self.str(&p.status_text); self.str(&p.location);
        self.u64(p.favorite_genres.len() as u64); for g in &p.favorite_genres { self.str(g); }
        self.u64(p.badges.len() as u64); for b in &p.badges { self.str(b); }
        self.str(&p.avatar_mode); self.str(&p.avatar_image); self.str(&p.avatar_emoji);
        self.str(&p.avatar_gradient); self.str(&p.avatar_shape); self.str(&p.avatar_frame);
        self.str(&p.banner_mode); self.str(&p.banner_image); self.str(&p.banner_gradient);
        self.u32(p.banner_focal_y as u32); self.str(&p.profile_accent); self.str(&p.card_style);
        match &p.pinned_track {
            Some(t) => { self.write_bytes(&[1]); self.track(t); }
            None => self.write_bytes(&[0]),
        }
        self.u64(p.pinned_playlist_ids.len() as u64); for id in &p.pinned_playlist_ids { self.str(id); }
        self.u64(p.social_links.len() as u64);
        for l in &p.social_links { self.str(&l.label); self.str(&l.url); }
        self.u32(((p.show_now_playing as u32) << 1) | (p.show_stats_summary as u32));
    }
    fn ts_map(&mut self, m: &HashMap<String, u64>) {
        if m.is_empty() { self.u32(0); return; }
        let mut items: Vec<(&str, u64)> = m.iter().map(|(k, &v)| (k.as_str(), v)).collect();
        items.sort_unstable_by(|a, b| a.0.cmp(b.0));
        self.u32(items.len() as u32);
        for (k, v) in items { self.str(k); self.u64(v); }
    }
    fn finish_hex(mut self) -> String {
        if self.pos > 0 { self.h.update(&self.buf[..self.pos]); }
        bytes_to_hex(&self.h.finalize())
    }
}

fn shader_eq_safe(a: &ShaderConfig, b: &ShaderConfig) -> bool {
    a.id == b.id && f32_eq_safe(a.reactivity, b.reactivity) && f32_eq_safe(a.speed, b.speed)
        && a.frost == b.frost && f32_eq_safe(a.calm, b.calm) && a.paused == b.paused
}

fn eq_eq_safe(a: &EqConfig, b: &EqConfig) -> bool {
    a.preset == b.preset && a.enabled == b.enabled && a.limiter == b.limiter
        && f32_eq_safe(a.spatial_width, b.spatial_width) && f32_eq_safe(a.playback_rate, b.playback_rate)
        && a.preserves_pitch == b.preserves_pitch && a.crossfade_sec == b.crossfade_sec
        && f32_eq_safe(a.preamp_db, b.preamp_db) && a.auto_headroom == b.auto_headroom
        && a.bands.len() == b.bands.len()
        && a.bands.iter().zip(&b.bands).all(|(&x, &y)| f32_eq_safe(x, y))
}

impl PortableProfileV1 {
    pub fn from_persisted(state: &PersistedState, now_ms: u64) -> Self {
        let fav_ts = state.favorites.iter().map(|t| (t.id.clone(), now_ms)).collect();
        let mut playlists = state.playlists.clone();
        for pl in &mut playlists { if pl.updated_at_ms == 0 { pl.updated_at_ms = now_ms; } }
        let ct_ts = state.appearance.custom_themes.iter().map(|c| (c.id.clone(), now_ms)).collect();
        let mut user_profile = state.user_profile.clone();
        user_profile.sanitize();
        Self {
            schema_version: 1, updated_at_ms: now_ms, theme_id: state.theme_id.clone(),
            shader: state.shader.clone(), appearance: PortableAppearance::from_appearance(&state.appearance),
            eq: state.eq.clone(), lyrics_chords: state.lyrics_chords.clone(), shuffle: state.shuffle,
            repeat: state.repeat.clone(), statsfm_handle: state.statsfm_handle.clone(),
            statsfm_token: state.statsfm_token.clone(), accounts: state.accounts.clone(),
            favorites: state.favorites.clone(), favorite_added_at: fav_ts, playlists,
            custom_theme_updated_at: ct_ts, recent_searches: state.recent_searches.clone(),
            plugins: state.plugins.clone(),
            user_profile,
            section_timestamps: SectionTimestamps {
                theme: now_ms, shader: now_ms, appearance: now_ms, eq: now_ms, lyrics_chords: now_ms,
                playback_prefs: now_ms, statsfm: now_ms, accounts: now_ms, recent_searches: now_ms, plugins: now_ms,
                user_profile: now_ms,
            },
            tombstones: ProfileTombstones::default(),
        }
    }

    pub fn from_guest_merge(state: &PersistedState, now_ms: u64) -> Self {
        let def = PersistedState::default();
        let def_app = PortableAppearance::from_appearance(&def.appearance);
        let mut prof = Self::from_persisted(state, now_ms);
        let ts = |cond: bool| if cond { now_ms } else { 0 };
        prof.section_timestamps = SectionTimestamps {
            theme: ts(state.theme_id != def.theme_id),
            shader: ts(!shader_eq_safe(&state.shader, &def.shader)),
            appearance: ts(!def_app.scalar_eq(&state.appearance)),
            eq: ts(!eq_eq_safe(&state.eq, &def.eq)),
            lyrics_chords: ts(state.lyrics_chords != def.lyrics_chords),
            playback_prefs: ts(state.shuffle != def.shuffle || state.repeat != def.repeat),
            statsfm: ts(!state.statsfm_handle.trim().is_empty() || !state.statsfm_token.trim().is_empty()),
            accounts: ts(state.accounts != def.accounts),
            recent_searches: ts(!state.recent_searches.is_empty()),
            plugins: ts(!state.plugins.is_empty()),
            user_profile: ts(prof.user_profile != def.user_profile),
        };
        prof
    }

    pub fn apply_to_device_state(&self, dev: &PersistedState) -> PersistedState {
        let mut user_profile = self.user_profile.clone();
        user_profile.sanitize();
        PersistedState {
            theme_id: self.theme_id.clone(), shader: self.shader.clone(),
            appearance: self.appearance.apply_onto(&dev.appearance), eq: self.eq.clone(),
            lyrics_chords: self.lyrics_chords.clone(), volume: dev.volume, muted: dev.muted,
            shuffle: self.shuffle, repeat: self.repeat.clone(), statsfm_handle: self.statsfm_handle.clone(),
            statsfm_token: self.statsfm_token.clone(), accounts: self.accounts.clone(),
            favorites: self.favorites.clone(), playlists: self.playlists.clone(),
            recent_searches: self.recent_searches.clone(), plugins: self.plugins.clone(),
            user_profile,
        }
    }

    /// Zero-DOM stack-buffered canonical SHA-256 digest (immune to HashMap iteration order and updatedAtMs).
    pub fn content_hash(&self) -> String {
        let mut h = BufSha256::new();
        h.u32(self.schema_version); h.str(&self.theme_id);
        h.str(&self.shader.id); h.f32(self.shader.reactivity); h.f32(self.shader.speed);
        h.u32(self.shader.frost); h.f32(self.shader.calm); h.u32(self.shader.paused as u32);
        h.str(&self.appearance.material); h.f32(self.appearance.glass_clarity); h.f32(self.appearance.specular_sheen);
        h.str(&self.appearance.corner_scale); h.str(&self.appearance.density); h.str(&self.appearance.beat_motion);
        h.str(&self.appearance.custom_accent);
        h.u64(self.appearance.custom_themes.len() as u64);
        for c in &self.appearance.custom_themes {
            h.str(&c.id); h.str(&c.name); h.str(&c.polarity); h.str(&c.accent); h.str(&c.base); h.str(&c.secondary); h.str(&c.default_shader);
        }
        h.str(&self.eq.preset); h.u64(self.eq.bands.len() as u64); for &b in &self.eq.bands { h.f32(b); }
        h.u32(self.eq.enabled as u32); h.u32(self.eq.limiter as u32); h.f32(self.eq.spatial_width);
        h.f32(self.eq.playback_rate); h.u32(self.eq.preserves_pitch as u32); h.u32(self.eq.crossfade_sec);
        h.f32(self.eq.preamp_db); h.u32(self.eq.auto_headroom as u32);
        h.u32(self.lyrics_chords.enabled as u32); h.str(&self.lyrics_chords.instrument); h.str(&self.lyrics_chords.pitch_mode);
        h.u32(self.lyrics_chords.show_chord_bar as u32); h.str(&self.lyrics_chords.view_preference); h.u32(self.lyrics_chords.lookahead_clarity as u32);
        h.str(&self.lyrics_chords.notation_mode); h.u32(self.lyrics_chords.sheet_zoom as u32);
        h.u32(self.shuffle as u32); h.str(&self.repeat);
        h.str(&self.statsfm_handle); h.str(&self.statsfm_token);
        h.str(&self.accounts.soundcloud_handle); h.str(&self.accounts.soundcloud_token);
        h.str(&self.accounts.soundcloud_client_id); h.str(&self.accounts.spotify_token);
        h.str(&self.accounts.youtube_cookie); h.str(&self.accounts.youtube_po_token);
        h.str(&self.accounts.invidious_instance); h.str(&self.accounts.audius_handle);
        h.str(&self.accounts.jamendo_client_id); h.str(&self.accounts.listenbrainz_user);
        h.u64(self.accounts.provider_order.len() as u64); for p in &self.accounts.provider_order { h.str(p); }
        h.u64(self.accounts.disabled_providers.len() as u64); for p in &self.accounts.disabled_providers { h.str(p); }
        h.u32(self.accounts.auto_radio as u32);
        h.u64(self.favorites.len() as u64); for t in &self.favorites { h.track(t); }
        h.ts_map(&self.favorite_added_at);
        h.u64(self.playlists.len() as u64);
        for pl in &self.playlists {
            h.str(&pl.id); h.str(&pl.name); h.str(&pl.created_at); h.u64(pl.updated_at_ms);
            h.str(&pl.source); h.str(&pl.artwork_url);
            h.u64(pl.tracks.len() as u64); for t in &pl.tracks { h.track(t); }
        }
        h.ts_map(&self.custom_theme_updated_at);
        h.u64(self.recent_searches.len() as u64); for r in &self.recent_searches { h.str(r); }
        h.u64(self.plugins.len() as u64);
        for p in &self.plugins {
            h.str(&p.id); h.u32(p.enabled as u32);
            h.u64(p.approved_permissions.len() as u64); for perm in &p.approved_permissions { h.str(perm); }
            let mut keys: Vec<&str> = p.settings.keys().map(String::as_str).collect();
            keys.sort_unstable();
            h.u64(keys.len() as u64);
            for k in keys {
                h.str(k);
                if let Ok(v) = serde_json::to_vec(&p.settings[k]) {
                    h.u64(v.len() as u64);
                    h.write_bytes(&v);
                } else {
                    h.u64(0);
                }
            }
        }
        h.user_profile(&self.user_profile);
        let st = &self.section_timestamps;
        for v in [st.theme, st.shader, st.appearance, st.eq, st.lyrics_chords, st.playback_prefs, st.statsfm, st.accounts, st.recent_searches, st.plugins, st.user_profile] {
            h.u64(v);
        }
        h.ts_map(&self.tombstones.deleted_favorite_ids);
        h.ts_map(&self.tombstones.deleted_playlist_ids);
        h.ts_map(&self.tombstones.deleted_custom_theme_ids);
        h.finish_hex()
    }

    pub fn has_local_diff(&self, next: &PersistedState) -> bool {
        let mut clean_profile = next.user_profile.clone();
        clean_profile.sanitize();
        self.theme_id != next.theme_id || !shader_eq_safe(&self.shader, &next.shader)
            || !self.appearance.eq_appearance(&next.appearance) || !eq_eq_safe(&self.eq, &next.eq)
            || self.lyrics_chords != next.lyrics_chords || self.shuffle != next.shuffle
            || self.repeat != next.repeat || self.statsfm_handle != next.statsfm_handle
            || self.statsfm_token != next.statsfm_token || self.accounts != next.accounts
            || self.recent_searches != next.recent_searches || self.plugins != next.plugins
            || self.user_profile != clean_profile
            || self.favorites != next.favorites || self.playlists != next.playlists
    }

    pub fn apply_local_mutation_in_place(&mut self, next: &PersistedState, now_ms: u64) -> bool {
        if !self.has_local_diff(next) { return false; }
        // Advance monotonically so same-millisecond delete + re-add always wins over prior tombstone (add_ts > del_ts).
        let now_ms = now_ms.max(self.updated_at_ms.saturating_add(1));
        macro_rules! sync_field {
            ($cond:expr, $ts:ident, $body:block) => {
                if $cond { $body; self.section_timestamps.$ts = now_ms; }
            };
        }
        sync_field!(self.theme_id != next.theme_id, theme, { self.theme_id = next.theme_id.clone(); });
        sync_field!(!shader_eq_safe(&self.shader, &next.shader), shader, { self.shader = next.shader.clone(); });
        if !self.appearance.eq_appearance(&next.appearance) {
            let prev_ct: HashMap<&str, &CustomThemePreset> = self.appearance.custom_themes.iter().map(|c| (c.id.as_str(), c)).collect();
            let next_ids: HashSet<&str> = next.appearance.custom_themes.iter().map(|c| c.id.as_str()).collect();
            for &id in prev_ct.keys() {
                if !next_ids.contains(id) {
                    self.tombstones.deleted_custom_theme_ids.insert(id.to_string(), now_ms);
                    self.custom_theme_updated_at.remove(id);
                }
            }
            for ct in &next.appearance.custom_themes {
                if prev_ct.get(ct.id.as_str()).map(|o| *o != ct).unwrap_or(true) {
                    let prev_del = self.tombstones.deleted_custom_theme_ids.remove(&ct.id).unwrap_or(0);
                    self.custom_theme_updated_at.insert(ct.id.clone(), now_ms.max(prev_del.saturating_add(1)));
                }
            }
            if !self.appearance.scalar_eq(&next.appearance) { self.section_timestamps.appearance = now_ms; }
            self.appearance = PortableAppearance::from_appearance(&next.appearance);
        }
        sync_field!(!eq_eq_safe(&self.eq, &next.eq), eq, { self.eq = next.eq.clone(); });
        sync_field!(self.lyrics_chords != next.lyrics_chords, lyrics_chords, { self.lyrics_chords = next.lyrics_chords.clone(); });
        sync_field!(self.shuffle != next.shuffle || self.repeat != next.repeat, playback_prefs, {
            self.shuffle = next.shuffle; self.repeat = next.repeat.clone();
        });
        sync_field!(self.statsfm_handle != next.statsfm_handle || self.statsfm_token != next.statsfm_token, statsfm, {
            self.statsfm_handle = next.statsfm_handle.clone(); self.statsfm_token = next.statsfm_token.clone();
        });
        sync_field!(self.accounts != next.accounts, accounts, { self.accounts = next.accounts.clone(); });
        sync_field!(self.recent_searches != next.recent_searches, recent_searches, { self.recent_searches = next.recent_searches.clone(); });
        sync_field!(self.plugins != next.plugins, plugins, { self.plugins = next.plugins.clone(); });
        let mut clean_profile = next.user_profile.clone();
        clean_profile.sanitize();
        sync_field!(self.user_profile != clean_profile, user_profile, { self.user_profile = clean_profile; });
        if self.favorites != next.favorites {
            let prev_map: HashMap<&str, &Track> = self.favorites.iter().map(|t| (t.id.as_str(), t)).collect();
            let next_ids: HashSet<&str> = next.favorites.iter().map(|t| t.id.as_str()).collect();
            for &id in prev_map.keys() {
                if !next_ids.contains(id) {
                    self.tombstones.deleted_favorite_ids.insert(id.to_string(), now_ms);
                    self.favorite_added_at.remove(id);
                }
            }
            for t in &next.favorites {
                if prev_map.get(t.id.as_str()).map(|o| *o != t).unwrap_or(true) {
                    let prev_del = self.tombstones.deleted_favorite_ids.remove(&t.id).unwrap_or(0);
                    self.favorite_added_at.insert(t.id.clone(), now_ms.max(prev_del.saturating_add(1)));
                }
            }
            self.favorites = next.favorites.clone();
        }
        if self.playlists != next.playlists {
            let prev_map: HashMap<&str, &Playlist> = self.playlists.iter().map(|p| (p.id.as_str(), p)).collect();
            let next_ids: HashSet<&str> = next.playlists.iter().map(|p| p.id.as_str()).collect();
            for &id in prev_map.keys() {
                if !next_ids.contains(id) { self.tombstones.deleted_playlist_ids.insert(id.to_string(), now_ms); }
            }
            let mut next_pls = Vec::with_capacity(next.playlists.len());
            for pl in &next.playlists {
                let mut copy = pl.clone();
                let prev = prev_map.get(pl.id.as_str());
                let modified = prev.map(|o| o.name != copy.name || o.source != copy.source || o.artwork_url != copy.artwork_url || o.tracks != copy.tracks).unwrap_or(true);
                if modified {
                    let prev_del = self.tombstones.deleted_playlist_ids.remove(&copy.id).unwrap_or(0);
                    copy.updated_at_ms = now_ms.max(prev_del.saturating_add(1));
                } else if let Some(o) = prev {
                    copy.updated_at_ms = o.updated_at_ms.max(copy.updated_at_ms);
                }
                next_pls.push(copy);
            }
            self.playlists = next_pls;
        }
        self.updated_at_ms = now_ms;
        prune_tombstones(&mut self.tombstones, now_ms);
        true
    }

    pub fn apply_local_mutation(&self, next: &PersistedState, now_ms: u64) -> (Self, bool) {
        if !self.has_local_diff(next) { return (self.clone(), false); }
        let mut out = self.clone();
        out.apply_local_mutation_in_place(next, now_ms);
        (out, true)
    }
}

fn prune_tombstones(t: &mut ProfileTombstones, now_ms: u64) {
    let cutoff = now_ms.saturating_sub(TOMBSTONE_TTL_MS);
    t.deleted_favorite_ids.retain(|_, ts| *ts >= cutoff);
    t.deleted_playlist_ids.retain(|_, ts| *ts >= cutoff);
    t.deleted_custom_theme_ids.retain(|_, ts| *ts >= cutoff);
}

fn merge_ts_map(a: &HashMap<String, u64>, b: &HashMap<String, u64>) -> HashMap<String, u64> {
    let mut out = a.clone();
    for (k, &v) in b { out.entry(k.clone()).and_modify(|e| *e = (*e).max(v)).or_insert(v); }
    out
}

/// Deterministic total-order tie-breaker on canonical JSON bytes so equal-timestamp LWW merges
/// satisfy strict join-semilattice laws: commutativity, associativity, and idempotence.
fn lww_pick_val<T: Serialize + Clone>(l_ts: u64, l: &T, r_ts: u64, r: &T) -> (u64, T) {
    if l_ts > r_ts { return (l_ts, l.clone()); }
    if r_ts > l_ts { return (r_ts, r.clone()); }
    match (serde_json::to_vec(l), serde_json::to_vec(r)) {
        (Ok(lb), Ok(rb)) => if lb >= rb { (l_ts, l.clone()) } else { (r_ts, r.clone()) },
        (Ok(_), Err(_)) => (l_ts, l.clone()),
        (Err(_), Ok(_)) => (r_ts, r.clone()),
        (Err(_), Err(_)) => (l_ts, l.clone()),
    }
}

/// Generic commutative, associative, idempotent LWW-Element-Set merge.
fn merge_lww_set<T, IdFn, TsFn>(
    local_items: &[T], remote_items: &[T],
    tombstones: &HashMap<String, u64>,
    id_fn: IdFn, ts_fn: TsFn,
) -> Vec<(T, u64)>
where
    T: Serialize + Clone,
    IdFn: Fn(&T) -> &str,
    TsFn: Fn(&T, bool) -> u64,
{
    let mut by_id: HashMap<String, (T, u64)> = HashMap::new();
    for (items, is_remote) in [(local_items, false), (remote_items, true)] {
        for item in items {
            let id = id_fn(item);
            let ts = ts_fn(item, is_remote);
            match by_id.get_mut(id) {
                None => { by_id.insert(id.to_string(), (item.clone(), ts)); }
                Some((cur, cur_ts)) => {
                    let (win_ts, win_val) = lww_pick_val(*cur_ts, cur, ts, item);
                    *cur = win_val;
                    *cur_ts = win_ts;
                }
            }
        }
    }
    let mut kept: Vec<(T, u64)> = by_id
        .into_iter()
        .filter(|(id, (_, add_ts))| {
            let del_ts = tombstones.get(id).copied().unwrap_or(0);
            del_ts == 0 || *add_ts > del_ts
        })
        .map(|(_, pair)| pair)
        .collect();
    kept.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| id_fn(&a.0).cmp(id_fn(&b.0))));
    kept
}

/// Commutative, associative, idempotent LWW-Element-Set CRDT join across two portable profiles.
pub fn merge_portable_profiles(local: &PortableProfileV1, remote: &PortableProfileV1, now_ms: u64) -> PortableProfileV1 {
    let mut tombstones = ProfileTombstones {
        deleted_favorite_ids: merge_ts_map(&local.tombstones.deleted_favorite_ids, &remote.tombstones.deleted_favorite_ids),
        deleted_playlist_ids: merge_ts_map(&local.tombstones.deleted_playlist_ids, &remote.tombstones.deleted_playlist_ids),
        deleted_custom_theme_ids: merge_ts_map(&local.tombstones.deleted_custom_theme_ids, &remote.tombstones.deleted_custom_theme_ids),
    };
    prune_tombstones(&mut tombstones, now_ms);

    let fav_pairs = merge_lww_set(
        &local.favorites, &remote.favorites, &tombstones.deleted_favorite_ids,
        |t| t.id.as_str(),
        |t, rem| {
            let src = if rem { remote } else { local };
            src.favorite_added_at.get(&t.id).copied().unwrap_or(src.updated_at_ms)
        },
    );
    let favorite_added_at = fav_pairs.iter().map(|(t, ts)| (t.id.clone(), *ts)).collect();
    let favorites = fav_pairs.into_iter().map(|(t, _)| t).collect();

    let pl_pairs = merge_lww_set(
        &local.playlists, &remote.playlists, &tombstones.deleted_playlist_ids,
        |p| p.id.as_str(),
        |p, rem| if p.updated_at_ms > 0 { p.updated_at_ms } else if rem { remote.updated_at_ms } else { local.updated_at_ms },
    );
    let playlists = pl_pairs.into_iter().map(|(mut p, ts)| { p.updated_at_ms = ts; p }).collect();

    let ct_pairs = merge_lww_set(
        &local.appearance.custom_themes, &remote.appearance.custom_themes, &tombstones.deleted_custom_theme_ids,
        |c| c.id.as_str(),
        |c, rem| {
            let src = if rem { remote } else { local };
            src.custom_theme_updated_at.get(&c.id).copied().unwrap_or(src.updated_at_ms)
        },
    );
    let custom_theme_updated_at = ct_pairs.iter().map(|(c, ts)| (c.id.clone(), *ts)).collect();
    let merged_custom_themes: Vec<CustomThemePreset> = ct_pairs.into_iter().map(|(c, _)| c).collect();

    let (ts_theme, theme_id) = lww_pick_val(local.section_timestamps.theme, &local.theme_id, remote.section_timestamps.theme, &remote.theme_id);
    let (ts_shader, shader) = lww_pick_val(local.section_timestamps.shader, &local.shader, remote.section_timestamps.shader, &remote.shader);
    // Compare scalar appearance fields independently of custom_themes so theme list merge never biases scalar tie-break
    let mut l_app_scalar = local.appearance.clone();
    l_app_scalar.custom_themes.clear();
    let mut r_app_scalar = remote.appearance.clone();
    r_app_scalar.custom_themes.clear();
    let (ts_app, mut appearance) = lww_pick_val(local.section_timestamps.appearance, &l_app_scalar, remote.section_timestamps.appearance, &r_app_scalar);
    appearance.custom_themes = merged_custom_themes;
    let (ts_eq, eq) = lww_pick_val(local.section_timestamps.eq, &local.eq, remote.section_timestamps.eq, &remote.eq);
    let (ts_chords, lyrics_chords) = lww_pick_val(local.section_timestamps.lyrics_chords, &local.lyrics_chords, remote.section_timestamps.lyrics_chords, &remote.lyrics_chords);
    let (ts_pb, (shuffle, repeat)) = lww_pick_val(
        local.section_timestamps.playback_prefs, &(local.shuffle, local.repeat.clone()),
        remote.section_timestamps.playback_prefs, &(remote.shuffle, remote.repeat.clone()),
    );
    let (ts_sfm, (statsfm_handle, statsfm_token)) = lww_pick_val(
        local.section_timestamps.statsfm, &(local.statsfm_handle.clone(), local.statsfm_token.clone()),
        remote.section_timestamps.statsfm, &(remote.statsfm_handle.clone(), remote.statsfm_token.clone()),
    );
    let (ts_acc, accounts) = lww_pick_val(local.section_timestamps.accounts, &local.accounts, remote.section_timestamps.accounts, &remote.accounts);
    let (ts_srch, recent_searches) = lww_pick_val(local.section_timestamps.recent_searches, &local.recent_searches, remote.section_timestamps.recent_searches, &remote.recent_searches);
    let (ts_plug, plugins) = lww_pick_val(local.section_timestamps.plugins, &local.plugins, remote.section_timestamps.plugins, &remote.plugins);
    let (ts_prof, mut user_profile) = lww_pick_val(local.section_timestamps.user_profile, &local.user_profile, remote.section_timestamps.user_profile, &remote.user_profile);
    user_profile.sanitize();

    PortableProfileV1 {
        schema_version: 1, updated_at_ms: local.updated_at_ms.max(remote.updated_at_ms),
        theme_id, shader, appearance, eq, lyrics_chords, shuffle, repeat,
        statsfm_handle, statsfm_token, accounts, favorites, favorite_added_at,
        playlists, custom_theme_updated_at, recent_searches, plugins, user_profile,
        section_timestamps: SectionTimestamps {
            theme: ts_theme, shader: ts_shader, appearance: ts_app, eq: ts_eq, lyrics_chords: ts_chords,
            playback_prefs: ts_pb, statsfm: ts_sfm, accounts: ts_acc, recent_searches: ts_srch, plugins: ts_plug,
            user_profile: ts_prof,
        },
        tombstones,
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct EncryptedVaultWire { nonce_b64: String, ciphertext_b64: String, content_hash: String }

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LocalVaultEnvelope {
    format_version: u32, username: String, account_id: String, kdf_salt_b64: String,
    kdf_params: KdfParams, revision: u64, updated_at: String, pending_sync: bool, vault: EncryptedVaultWire,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SealedSessionPayload {
    username: String, account_id: String, vault_key_b64: String,
    session_token: String, expires_at: String, sync_server_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct SyncConfigFile {
    #[serde(skip_serializing_if = "Option::is_none")]
    sync_mode: Option<SyncMode>,
    sync_server_url: String,
}

#[derive(Clone)]
struct ActiveAccountSession {
    session_id: u64,
    username: String, account_id: String, kdf_salt: [u8; 16], kdf_params: KdfParams,
    vault_key: Zeroizing<[u8; 32]>, session_token: Zeroizing<String>, session_token_server_url: String,
    expires_at: String, remember_device: bool, revision: u64, last_synced_at: Option<String>,
    pending_sync: bool, last_sync_error: Option<String>, profile: PortableProfileV1, content_hash: String,
}

static VAULT_TMP_SEQ: AtomicU64 = AtomicU64::new(1);

pub struct AccountManager {
    data_dir: PathBuf,
    accounts_dir: PathBuf,
    sync_config: RwLock<ResolvedSyncConfig>,
    active: RwLock<Option<ActiveAccountSession>>,
    sync_lock: AsyncMutex<()>,
    vault_io_lock: StdMutex<u64>,
    edit_gen: AtomicU64,
    next_session_id: AtomicU64,
}

fn write_atomic_bytes(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("Failed creating accounts dir: {e}"))?;
    }
    let seq = VAULT_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let mut name = path.file_name().map(|n| n.to_os_string()).unwrap_or_else(|| "vault".into());
    name.push(format!(".{seq:x}.tmp"));
    let tmp = path.with_file_name(name);
    {
        let mut f = File::create(&tmp).map_err(|e| format!("Failed creating temp vault file: {e}"))?;
        f.write_all(bytes).map_err(|e| format!("Failed writing temp vault file: {e}"))?;
        let _ = f.sync_all();
    }
    atomic_replace_file(&tmp, path)
}

async fn derive_keys_async(username: &str, password: &str, salt: [u8; 16], kdf: KdfParams) -> Result<DerivedKeys, String> {
    let (u, p) = (username.to_string(), Zeroizing::new(password.to_string()));
    tokio::task::spawn_blocking(move || derive_keys(&u, &p, &salt, &kdf))
        .await
        .map_err(|e| format!("Key derivation task failed: {e}"))?
}

fn seal_profile(vault_key: &[u8; 32], username: &str, rev: u64, profile: &PortableProfileV1) -> Result<(String, String), String> {
    let plain = Zeroizing::new(serde_json::to_vec(profile).map_err(|e| format!("Failed serializing vault: {e}"))?);
    seal_vault_bytes(vault_key, username, rev, &plain)
}

fn open_profile(vault_key: &[u8; 32], username: &str, rev: u64, v: &EncryptedVaultWire) -> Result<PortableProfileV1, String> {
    let plain = Zeroizing::new(open_vault_bytes(vault_key, username, rev, &v.nonce_b64, &v.ciphertext_b64)?);
    serde_json::from_slice(&plain).map_err(|e| format!("Corrupt decrypted profile: {e}"))
}

fn json_str(v: &Value, key: &str) -> String {
    v.get(key).and_then(|x| x.as_str()).unwrap_or("").to_string()
}

fn net_err_prefix(server_url: &str) -> &'static str {
    if is_cloud_sync_url(server_url) { "Could not reach Cadence Cloud Sync" } else { "Could not reach sync server" }
}

struct RemoteRegisterData { account_id: String, session_token: Zeroizing<String>, expires_at: String, revision: u64, updated_at: String }
enum RemoteRegisterError { UsernameTaken, Unavailable(String), Rejected(String) }
struct RemoteLoginData {
    account_id: String, session_token: Zeroizing<String>, expires_at: String,
    kdf_salt: [u8; 16], kdf_params: KdfParams, vault_key: Zeroizing<[u8; 32]>,
    auth_secret: Zeroizing<[u8; 32]>,
    revision: u64, updated_at: String, remote_content_hash: String, profile: PortableProfileV1,
}
enum RemoteSignInError { Auth(String), Network(String) }

impl AccountManager {
    pub fn open(data_dir: PathBuf) -> Self {
        let accounts_dir = data_dir.join("accounts");
        let _ = fs::create_dir_all(&accounts_dir);
        let raw_cfg = fs::read_to_string(accounts_dir.join("sync_config.json")).ok();
        let had_cfg = raw_cfg.is_some();
        let resolved = resolve_sync_config(raw_cfg.and_then(|r| serde_json::from_str(&r).ok()));
        let mgr = Self {
            data_dir, accounts_dir, sync_config: RwLock::new(resolved), active: RwLock::new(None),
            sync_lock: AsyncMutex::new(()), vault_io_lock: StdMutex::new(0), edit_gen: AtomicU64::new(0),
            next_session_id: AtomicU64::new(1),
        };
        mgr.try_restore_remembered_session(had_cfg);
        mgr
    }

    fn alloc_session_id(&self) -> u64 { self.next_session_id.fetch_add(1, Ordering::SeqCst) }
    pub fn active_session_id(&self) -> u64 { self.active.read().ok().and_then(|g| g.as_ref().map(|s| s.session_id)).unwrap_or(0) }

    fn vault_path(&self, username: &str) -> PathBuf { self.accounts_dir.join(format!("{}.cvlt", sha256_hex(username.as_bytes()))) }
    fn session_path(&self) -> PathBuf { self.accounts_dir.join("session.enc") }
    fn sync_config_path(&self) -> PathBuf { self.accounts_dir.join("sync_config.json") }

    fn try_restore_remembered_session(&self, had_cfg: bool) {
        let sp = self.session_path();
        let Ok(blob) = fs::read(&sp) else { return; };
        let drop_session = || { let _ = fs::remove_file(&sp); };
        let Ok(plain) = open_device_secret(&self.data_dir, &blob).map(Zeroizing::new) else { drop_session(); return; };
        let Ok(sess) = serde_json::from_slice::<SealedSessionPayload>(&plain) else { drop_session(); return; };
        let Ok(vk_vec) = b64url_decode(&sess.vault_key_b64) else { drop_session(); return; };
        if vk_vec.len() != 32 { drop_session(); return; }
        let mut vk = Zeroizing::new([0u8; 32]);
        vk.copy_from_slice(&vk_vec);
        let raw_env = match fs::read_to_string(self.vault_path(&sess.username)) {
            Ok(s) => s,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => { drop_session(); return; }
            Err(_) => return,
        };
        let Ok(env) = serde_json::from_str::<LocalVaultEnvelope>(&raw_env) else { drop_session(); return; };
        let Ok(salt_vec) = b64url_decode(&env.kdf_salt_b64) else { drop_session(); return; };
        if salt_vec.len() != 16 { drop_session(); return; }
        let mut salt = [0u8; 16];
        salt.copy_from_slice(&salt_vec);
        let Ok(profile) = open_profile(&vk, &env.username, env.revision, &env.vault) else { drop_session(); return; };
        if !had_cfg && !sess.sync_server_url.trim().is_empty() {
            if let Ok(clean) = validate_sync_server_url(&sess.sync_server_url) {
                if !clean.is_empty() && !is_cloud_sync_url(&clean) {
                    if let Ok(mut g) = self.sync_config.write() { *g = ResolvedSyncConfig::custom(clean); }
                }
            }
        }
        let current_eff = self.get_sync_server_url();
        let saved_url = validate_sync_server_url(&sess.sync_server_url).unwrap_or_default();
        let token_matches_server = !current_eff.is_empty() && !sess.session_token.is_empty() && saved_url == current_eff;
        let (restored_token, restored_token_url, restored_exp) = if token_matches_server {
            (sess.session_token, saved_url, sess.expires_at)
        } else {
            (String::new(), String::new(), String::new())
        };
        let hash = profile.content_hash();
        let sid = self.alloc_session_id();
        let is_local_only = env.account_id.starts_with("local-");
        if let Ok(mut g) = self.active.write() {
            *g = Some(ActiveAccountSession {
                session_id: sid, username: env.username, account_id: env.account_id, kdf_salt: salt, kdf_params: env.kdf_params,
                vault_key: vk, session_token: Zeroizing::new(restored_token), session_token_server_url: restored_token_url,
                expires_at: restored_exp, remember_device: true, revision: env.revision,
                last_synced_at: (!env.pending_sync && !is_local_only).then_some(env.updated_at),
                pending_sync: env.pending_sync, last_sync_error: None, profile, content_hash: hash,
            });
        }
    }

    pub fn is_signed_in(&self) -> bool { self.active.read().map(|g| g.is_some()).unwrap_or(false) }
    fn get_sync_config(&self) -> ResolvedSyncConfig { self.sync_config.read().map(|g| g.clone()).unwrap_or_else(|_| ResolvedSyncConfig::cloud()) }
    pub fn get_sync_server_url(&self) -> String { self.get_sync_config().effective_url }

    pub fn set_sync_config(&self, mode: SyncMode, custom_url: Option<&str>) -> Result<AccountStatus, String> {
        let next = match mode {
            SyncMode::Cloud => ResolvedSyncConfig::cloud(),
            SyncMode::Local => ResolvedSyncConfig::local(),
            SyncMode::Custom => {
                let valid = validate_sync_server_url(custom_url.unwrap_or(""))?;
                if valid.is_empty() {
                    return Err("Enter a custom sync server URL (https://...) or switch to Cadence Cloud.".into());
                }
                ResolvedSyncConfig::custom(valid)
            }
        };
        let bytes = serde_json::to_vec_pretty(&SyncConfigFile { sync_mode: Some(next.mode), sync_server_url: next.custom_url.clone() })
            .map_err(|e| format!("Failed serializing sync config: {e}"))?;
        write_atomic_bytes(&self.sync_config_path(), &bytes)?;
        let prev_eff = {
            let mut g = self.sync_config.write().map_err(|_| "Sync config lock poisoned".to_string())?;
            let prev = g.effective_url.clone();
            *g = next.clone();
            prev
        };
        let url_changed = prev_eff != next.effective_url;
        let maybe_persist = {
            let mut g = self.active.write().map_err(|_| "Account lock poisoned".to_string())?;
            g.as_mut().and_then(|s| {
                if url_changed {
                    s.session_token = Zeroizing::new(String::new());
                    s.session_token_server_url.clear();
                    s.expires_at.clear();
                    s.last_sync_error = None;
                    if !next.effective_url.is_empty() { s.pending_sync = true; }
                    Some(s.clone())
                } else {
                    if next.mode == SyncMode::Local { s.last_sync_error = None; }
                    None
                }
            })
        };
        if let Some(snap) = maybe_persist {
            let _io = self.vault_io_lock.lock().map_err(|_| "Vault I/O lock poisoned".to_string())?;
            if let Err(e) = self.persist_session_envelope_checked(&snap) {
                let _ = fs::remove_file(self.session_path());
                return Err(format!("Sync mode updated, but failed updating remembered session ({e})."));
            }
        }
        Ok(self.status())
    }

    pub fn set_sync_server_url(&self, raw: &str) -> Result<String, String> {
        let valid = validate_sync_server_url(raw)?;
        if valid.is_empty() { self.set_sync_config(SyncMode::Local, None)?; return Ok(String::new()); }
        if is_cloud_sync_url(&valid) { self.set_sync_config(SyncMode::Cloud, None)?; return Ok(self.get_sync_server_url()); }
        self.set_sync_config(SyncMode::Custom, Some(&valid))?;
        Ok(valid)
    }

    fn resolve_sync_override(&self, mode_ov: Option<&str>, url_ov: Option<&str>) -> Result<Option<ResolvedSyncConfig>, String> {
        if let Some(m) = mode_ov.filter(|m| !m.trim().is_empty()) {
            let mode = SyncMode::parse(m)?;
            let next = match mode {
                SyncMode::Cloud => ResolvedSyncConfig::cloud(),
                SyncMode::Local => ResolvedSyncConfig::local(),
                SyncMode::Custom => {
                    let valid = validate_sync_server_url(url_ov.unwrap_or(""))?;
                    if valid.is_empty() {
                        return Err("Enter a custom sync server URL (https://...) or switch to Cadence Cloud.".into());
                    }
                    ResolvedSyncConfig::custom(valid)
                }
            };
            return Ok(Some(next));
        }
        if let Some(u) = url_ov {
            let valid = validate_sync_server_url(u)?;
            let next = if valid.is_empty() {
                ResolvedSyncConfig::local()
            } else if is_cloud_sync_url(&valid) {
                ResolvedSyncConfig::cloud()
            } else {
                ResolvedSyncConfig::custom(valid)
            };
            return Ok(Some(next));
        }
        Ok(None)
    }

    fn commit_resolved_sync_config(&self, next: ResolvedSyncConfig) -> Result<(), String> {
        let bytes = serde_json::to_vec_pretty(&SyncConfigFile { sync_mode: Some(next.mode), sync_server_url: next.custom_url.clone() })
            .map_err(|e| format!("Failed serializing sync config: {e}"))?;
        write_atomic_bytes(&self.sync_config_path(), &bytes)?;
        *self.sync_config.write().map_err(|_| "Sync config lock poisoned".to_string())? = next;
        Ok(())
    }

    pub fn status(&self) -> AccountStatus {
        let cfg = self.get_sync_config();
        let has_remote = !cfg.effective_url.is_empty();
        let guard = self.active.read().ok();
        match guard.as_deref().and_then(|o| o.as_ref()) {
            None => AccountStatus {
                mode: "guest".into(), signed_in: false, username: None,
                sync_server_url: cfg.effective_url, sync_mode: cfg.mode.as_str().into(),
                custom_sync_server_url: cfg.custom_url, needs_cloud_link: false, sync_state: "guest".into(),
                revision: 0, last_synced_at: None, pending_sync: false,
                encryption_label: "Device-Encrypted Guest".into(), last_error: None,
            },
            Some(s) => {
                let valid_token = !s.session_token.is_empty() && s.session_token_server_url == cfg.effective_url;
                let offline_cloud = has_remote && !valid_token && !s.account_id.starts_with("local-") && s.last_sync_error.is_some();
                let needs_cloud_link = has_remote && !valid_token && !offline_cloud;
                let sync_state = if !has_remote { "local_only" }
                    else if offline_cloud { "offline" }
                    else if needs_cloud_link { "local_only" }
                    else if s.last_sync_error.is_some() { "offline" }
                    else if s.pending_sync { "pending" }
                    else { "synced" };
                AccountStatus {
                    mode: "account".into(), signed_in: true, username: Some(s.username.clone()),
                    sync_server_url: cfg.effective_url, sync_mode: cfg.mode.as_str().into(),
                    custom_sync_server_url: cfg.custom_url, needs_cloud_link, sync_state: sync_state.into(),
                    revision: s.revision, last_synced_at: s.last_synced_at.clone(), pending_sync: s.pending_sync,
                    encryption_label: "Argon2id + AES-256-GCM".into(), last_error: s.last_sync_error.clone(),
                }
            }
        }
    }

    pub async fn check_sync_health(&self, client: &Client, override_url: Option<&str>) -> SyncServerHealth {
        self.check_sync_health_with_port(&ReqwestVaultSync::new(client.clone()), override_url).await
    }

    pub async fn check_sync_health_with_port(&self, port: &dyn VaultSyncPort, override_url: Option<&str>) -> SyncServerHealth {
        let fail = |url: String, zk: bool, msg: String| SyncServerHealth {
            ok: false, storage_configured: false, zero_knowledge: zk, url, message: msg,
        };
        let target_url = match override_url.map(str::trim).filter(|u| !u.is_empty()) {
            Some(raw) => match validate_sync_server_url(raw) {
                Ok(u) => u,
                Err(msg) => return fail(raw.to_string(), true, msg),
            },
            None => self.get_sync_server_url(),
        };
        if target_url.is_empty() { return fail(String::new(), true, "This Device Only — cloud sync is disabled.".into()); }
        let resp = match port.request("GET", format!("{target_url}/v1/health"), None, None, None, HEALTH_HTTP_TIMEOUT).await {
            Ok(r) => r,
            Err(e) => return fail(target_url, true, format!("Could not reach sync server: {e}")),
        };
        let code = resp.status;
        if !resp.is_json {
            return fail(target_url, false, format!("Sync server returned non-JSON health response (HTTP {code})."));
        }
        let val = resp.body;
        let ok = code == 200 && val.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
        let zero_knowledge = val.get("zeroKnowledge").and_then(|v| v.as_bool()).unwrap_or(false);
        let storage_configured = val.get("storageConfigured").and_then(|v| v.as_bool()).unwrap_or(ok);
        let pepper_configured = val.get("pepperConfigured").and_then(|v| v.as_bool()).unwrap_or(true);
        let ready = ok && storage_configured && pepper_configured;
        let message = if ready {
            if is_cloud_sync_url(&target_url) { "Cadence Cloud Sync is online and ready.".into() }
            else { "Connected · Zero-knowledge sync server is ready.".into() }
        } else if ok && !storage_configured {
            "Sync server reachable, but cloud database storage is not configured yet.".into()
        } else if ok && !pepper_configured {
            "Sync server reachable, but CADENCE_AUTH_PEPPER is not configured on the server.".into()
        } else {
            format!("Sync server health check failed (HTTP {code}).")
        };
        SyncServerHealth { ok: ready, storage_configured, zero_knowledge, url: target_url, message }
    }

    pub fn hydrate_initial_state(&self, guest: &PersistedState) -> PersistedState {
        self.active.read().ok().and_then(|g| g.as_ref().map(|s| s.profile.apply_to_device_state(guest)))
            .unwrap_or_else(|| guest.clone())
    }

    fn persist_session_envelope(&self, sess: &ActiveAccountSession) -> Result<(), String> {
        let (nonce_b64, ciphertext_b64) = seal_profile(&sess.vault_key, &sess.username, sess.revision, &sess.profile)?;
        let env = LocalVaultEnvelope {
            format_version: 1, username: sess.username.clone(), account_id: sess.account_id.clone(),
            kdf_salt_b64: b64url_encode(&sess.kdf_salt), kdf_params: sess.kdf_params.clone(),
            revision: sess.revision, updated_at: now_iso_utc(), pending_sync: sess.pending_sync,
            vault: EncryptedVaultWire { nonce_b64, ciphertext_b64, content_hash: sess.content_hash.clone() },
        };
        let env_bytes = serde_json::to_vec(&env).map_err(|e| format!("Failed serializing vault: {e}"))?;
        write_atomic_bytes(&self.vault_path(&sess.username), &env_bytes)?;
        if sess.remember_device {
            let payload = SealedSessionPayload {
                username: sess.username.clone(), account_id: sess.account_id.clone(),
                vault_key_b64: b64url_encode(&*sess.vault_key), session_token: sess.session_token.to_string(),
                expires_at: sess.expires_at.clone(), sync_server_url: sess.session_token_server_url.clone(),
            };
            let sess_json = Zeroizing::new(serde_json::to_vec(&payload).map_err(|e| format!("Failed serializing session: {e}"))?);
            let sealed = seal_device_secret(&self.data_dir, &sess_json)?;
            write_atomic_bytes(&self.session_path(), &sealed)?;
        } else {
            let _ = fs::remove_file(self.session_path());
        }
        Ok(())
    }

    fn persist_session_envelope_checked(&self, sess: &ActiveAccountSession) -> Result<(), String> {
        let still_active = self.active.read().ok().and_then(|g| g.as_ref().map(|s| s.session_id == sess.session_id)).unwrap_or(false);
        if !still_active { return Ok(()); }
        self.persist_session_envelope(sess)
    }

    pub fn record_signed_in_save_with_seq_and_session(&self, seq: u64, expected_session_id: u64, next_state: &PersistedState) -> Result<bool, String> {
        let mut io_seq = self.vault_io_lock.lock().map_err(|_| "Vault I/O lock poisoned".to_string())?;
        if seq != 0 && seq < *io_seq { return Ok(false); }
        let snapshot = {
            let mut guard = self.active.write().map_err(|_| "Account lock poisoned".to_string())?;
            let Some(sess) = guard.as_mut() else { return Ok(false); };
            if expected_session_id != 0 && sess.session_id != expected_session_id { return Ok(false); }
            if !sess.profile.apply_local_mutation_in_place(next_state, now_epoch_ms()) {
                if seq != 0 { *io_seq = seq; }
                return Ok(false);
            }
            let next_hash = sess.profile.content_hash();
            if next_hash == sess.content_hash {
                if seq != 0 { *io_seq = seq; }
                return Ok(false);
            }
            sess.content_hash = next_hash;
            sess.pending_sync = true;
            self.edit_gen.fetch_add(1, Ordering::SeqCst);
            sess.clone()
        };
        self.persist_session_envelope_checked(&snapshot)?;
        if seq != 0 { *io_seq = seq; }
        Ok(true)
    }

    pub fn record_signed_in_save_with_seq(&self, seq: u64, next_state: &PersistedState) -> Result<bool, String> {
        self.record_signed_in_save_with_seq_and_session(seq, 0, next_state)
    }

    pub fn record_signed_in_save(&self, next: &PersistedState) -> Result<bool, String> {
        self.record_signed_in_save_with_seq(0, next)
    }

    async fn register_remote_vault(
        &self, port: &dyn VaultSyncPort, server_url: &str, username: &str, kdf_salt: &[u8; 16],
        kdf_params: &KdfParams, auth_secret: &[u8; 32], nonce_b64: &str, ciphertext_b64: &str, content_hash: &str,
    ) -> Result<RemoteRegisterData, RemoteRegisterError> {
        let is_cloud = is_cloud_sync_url(server_url);
        let body = json!({
            "username": username, "kdfSaltB64": b64url_encode(kdf_salt), "kdfParams": kdf_params,
            "authSecretB64": b64url_encode(auth_secret),
            "initialVault": { "nonceB64": nonce_b64, "ciphertextB64": ciphertext_b64, "contentHash": content_hash }
        });
        let resp = port.request("POST", format!("{server_url}/v1/auth/register"), None, None, Some(body), SYNC_HTTP_TIMEOUT).await
            .map_err(|e| RemoteRegisterError::Unavailable(format!("{}: {e}", net_err_prefix(server_url))))?;
        let code = resp.status;
        let val = resp.body;
        if code == 409 { return Err(RemoteRegisterError::UsernameTaken); }
        if code >= 500 || code == 429 {
            return Err(RemoteRegisterError::Unavailable(format_sync_http_error(code, &val, is_cloud, "Sync server temporarily unavailable")));
        }
        if code != 201 && code != 200 {
            return Err(RemoteRegisterError::Rejected(format_sync_http_error(code, &val, is_cloud, "Account registration failed")));
        }
        Ok(RemoteRegisterData {
            account_id: json_str(&val, "accountId"),
            session_token: Zeroizing::new(json_str(&val, "sessionToken")),
            expires_at: json_str(&val, "expiresAt"),
            revision: val.get("revision").and_then(|v| v.as_u64()).unwrap_or(1),
            updated_at: val.get("updatedAt").and_then(|v| v.as_str()).map(str::to_string).unwrap_or_else(now_iso_utc),
        })
    }

    pub async fn register(
        &self, client: &Client, raw_username: &str, password: &str, guest_state: &PersistedState,
        include_guest_data: bool, remember_device: bool, sync_mode_override: Option<&str>, sync_server_override: Option<&str>,
    ) -> Result<AccountAuthResponse, String> {
        self.register_with_port(&ReqwestVaultSync::new(client.clone()), raw_username, password, guest_state, include_guest_data, remember_device, sync_mode_override, sync_server_override).await
    }

    pub async fn register_with_port(
        &self, port: &dyn VaultSyncPort, raw_username: &str, password: &str, guest_state: &PersistedState,
        include_guest_data: bool, remember_device: bool, sync_mode_override: Option<&str>, sync_server_override: Option<&str>,
    ) -> Result<AccountAuthResponse, String> {
        let username = normalize_username(raw_username)?;
        validate_new_password(&username, password)?;
        let _sync_guard = self.sync_lock.lock().await;
        let override_cfg = self.resolve_sync_override(sync_mode_override, sync_server_override)?;
        let server_url = override_cfg.as_ref().map(|c| c.effective_url.clone()).unwrap_or_else(|| self.get_sync_server_url());
        let now_ms = now_epoch_ms();
        let empty_state = PersistedState::default();
        let initial_profile = PortableProfileV1::from_persisted(
            if include_guest_data { guest_state } else { &empty_state }, now_ms,
        );
        let content_hash = initial_profile.content_hash();
        let salt = random_salt_16();
        let kdf_params = KdfParams::default();
        let keys = derive_keys_async(&username, password, salt, kdf_params.clone()).await?;
        let (nonce_b64, ciphertext_b64) = seal_profile(&keys.vault_key, &username, 1, &initial_profile)?;

        if self.vault_path(&username).exists() {
            return Err(if !server_url.is_empty() {
                "An account with this username already exists locally on this device. Sign in to connect it to cloud sync instead of overwriting it.".into()
            } else {
                "An account with this username already exists on this device.".into()
            });
        }
        let (account_id, session_token, expires_at, revision, pending_sync, synced_at) = if !server_url.is_empty() {
            match self.register_remote_vault(port, &server_url, &username, &salt, &kdf_params, &keys.auth_secret, &nonce_b64, &ciphertext_b64, &content_hash).await {
                Ok(r) => (r.account_id, r.session_token.to_string(), r.expires_at, r.revision, false, Some(r.updated_at)),
                Err(RemoteRegisterError::UsernameTaken) => return Err("That username is already taken".into()),
                Err(RemoteRegisterError::Unavailable(m)) | Err(RemoteRegisterError::Rejected(m)) => return Err(m),
            }
        } else {
            (format!("local-{}", &sha256_hex(username.as_bytes())[..16]), String::new(), String::new(), 1, true, None)
        };

        let next_state = initial_profile.apply_to_device_state(guest_state);
        let token_srv = if session_token.is_empty() { String::new() } else { server_url.clone() };
        let sess = ActiveAccountSession {
            session_id: self.alloc_session_id(), username, account_id, kdf_salt: salt, kdf_params, vault_key: keys.vault_key,
            session_token: Zeroizing::new(session_token), session_token_server_url: token_srv, expires_at, remember_device, revision,
            last_synced_at: synced_at, pending_sync, last_sync_error: None, profile: initial_profile, content_hash,
        };
        {
            let _io = self.vault_io_lock.lock().map_err(|_| "Vault I/O lock poisoned".to_string())?;
            if let Some(cfg) = override_cfg { self.commit_resolved_sync_config(cfg)?; }
            self.persist_session_envelope(&sess)?;
            *self.active.write().map_err(|_| "Account lock poisoned".to_string())? = Some(sess);
        }
        Ok(AccountAuthResponse { status: self.status(), state: next_state })
    }

    pub async fn sign_in(
        &self, client: &Client, raw_username: &str, password: &str, guest_state: &PersistedState,
        merge_guest_data: bool, remember_device: bool, sync_mode_override: Option<&str>, sync_server_override: Option<&str>,
    ) -> Result<AccountAuthResponse, String> {
        self.sign_in_with_port(&ReqwestVaultSync::new(client.clone()), raw_username, password, guest_state, merge_guest_data, remember_device, sync_mode_override, sync_server_override).await
    }

    pub async fn sign_in_with_port(
        &self, port: &dyn VaultSyncPort, raw_username: &str, password: &str, guest_state: &PersistedState,
        merge_guest_data: bool, remember_device: bool, sync_mode_override: Option<&str>, sync_server_override: Option<&str>,
    ) -> Result<AccountAuthResponse, String> {
        let username = normalize_username(raw_username)?;
        // Keep >= 8 char check on sign-in so legacy pre-v1.3.3 accounts are never locked out
        validate_password(password)?;
        let sync_guard = self.sync_lock.lock().await;
        let override_cfg = self.resolve_sync_override(sync_mode_override, sync_server_override)?;
        let server_url = override_cfg.as_ref().map(|c| c.effective_url.clone()).unwrap_or_else(|| self.get_sync_server_url());
        let local_env: Option<LocalVaultEnvelope> = fs::read_to_string(self.vault_path(&username)).ok()
            .and_then(|r| serde_json::from_str(&r).ok());

        let remote_attempt = if !server_url.is_empty() {
            Some(self.sign_in_remote(port, &server_url, &username, password).await)
        } else { None };

        let now_ms = now_epoch_ms();
        let sid = self.alloc_session_id();
        let sess = match remote_attempt {
            Some(Ok(remote)) => {
                let mut profile = remote.profile;
                let mut needs_push = false;
                if let Some(ref env) = local_env.as_ref().filter(|e| e.pending_sync) {
                    let opened_local = match open_profile(&remote.vault_key, &username, env.revision, &env.vault) {
                        Ok(p) => Some(p),
                        Err(_) => {
                            let local_salt_opt: Option<[u8; 16]> = b64url_decode(&env.kdf_salt_b64)
                                .ok()
                                .and_then(|v| v.try_into().ok());
                            if let Some(local_salt) = local_salt_opt {
                                if let Ok(local_keys) = derive_keys_async(&username, password, local_salt, env.kdf_params.clone()).await {
                                    open_profile(&local_keys.vault_key, &username, env.revision, &env.vault).ok()
                                } else {
                                    None
                                }
                            } else {
                                None
                            }
                        }
                    };
                    if let Some(local_prof) = opened_local {
                        profile = merge_portable_profiles(&local_prof, &profile, now_ms);
                        needs_push = true;
                    } else {
                        // Preserve unpushed local vault backup before overwriting with remote envelope.
                        let orig = self.vault_path(&username);
                        let bak = orig.with_extension("cvlt.bak");
                        let _ = fs::copy(&orig, &bak);
                    }
                }
                if merge_guest_data {
                    profile = merge_portable_profiles(&PortableProfileV1::from_guest_merge(guest_state, now_ms), &profile, now_ms);
                    needs_push = true;
                }
                let hash = profile.content_hash();
                let token_srv = if remote.session_token.is_empty() { String::new() } else { server_url.clone() };
                ActiveAccountSession {
                    session_id: sid, username: username.clone(), account_id: remote.account_id, kdf_salt: remote.kdf_salt,
                    kdf_params: remote.kdf_params, vault_key: remote.vault_key, session_token: remote.session_token,
                    session_token_server_url: token_srv, expires_at: remote.expires_at, remember_device, revision: remote.revision,
                    last_synced_at: Some(remote.updated_at), pending_sync: needs_push && hash != remote.remote_content_hash,
                    last_sync_error: None, profile, content_hash: hash,
                }
            }
            Some(Err(RemoteSignInError::Auth(msg))) => {
                let Some(env) = local_env.filter(|e| e.account_id.starts_with("local-")) else { return Err(msg); };
                let Ok((mut unlocked, auth_secret)) = self.unlock_local_envelope(sid, env, &username, password, guest_state, merge_guest_data, remember_device, None).await else {
                    return Err(msg);
                };
                let (nonce_b64, ct_b64) = seal_profile(&unlocked.vault_key, &username, 1, &unlocked.profile)?;
                match self.register_remote_vault(port, &server_url, &username, &unlocked.kdf_salt, &unlocked.kdf_params, &auth_secret, &nonce_b64, &ct_b64, &unlocked.content_hash).await {
                    Ok(reg) => {
                        unlocked.account_id = reg.account_id;
                        unlocked.session_token_server_url = if reg.session_token.is_empty() { String::new() } else { server_url.clone() };
                        unlocked.session_token = reg.session_token;
                        unlocked.expires_at = reg.expires_at; unlocked.revision = reg.revision;
                        unlocked.pending_sync = false; unlocked.last_synced_at = Some(reg.updated_at);
                        unlocked.last_sync_error = None; unlocked
                    }
                    Err(RemoteRegisterError::Unavailable(e)) => { unlocked.pending_sync = true; unlocked.last_sync_error = Some(e); unlocked }
                    Err(RemoteRegisterError::UsernameTaken) => return Err(format!("@{username} is already registered on this sync server with a different password.")),
                    Err(RemoteRegisterError::Rejected(e)) => return Err(e),
                }
            }
            Some(Err(RemoteSignInError::Network(net_err))) => {
                let Some(env) = local_env else { return Err(net_err); };
                self.unlock_local_envelope(sid, env, &username, password, guest_state, merge_guest_data, remember_device, Some(net_err)).await?.0
            }
            None => {
                let Some(env) = local_env else {
                    return Err("No local account found for that username. Switch Sync Mode to Cadence Cloud in Advanced to sign in from another device, or create an account.".into());
                };
                self.unlock_local_envelope(sid, env, &username, password, guest_state, merge_guest_data, remember_device, None).await?.0
            }
        };

        let need_push = sess.pending_sync && !server_url.is_empty() && !sess.session_token.is_empty() && sess.session_token_server_url == server_url;
        let next_state = sess.profile.apply_to_device_state(guest_state);
        {
            let _io = self.vault_io_lock.lock().map_err(|_| "Vault I/O lock poisoned".to_string())?;
            if let Some(cfg) = override_cfg { self.commit_resolved_sync_config(cfg)?; }
            self.persist_session_envelope(&sess)?;
            *self.active.write().map_err(|_| "Account lock poisoned".to_string())? = Some(sess);
        }
        if need_push {
            if let Ok(sr) = self.sync_now_locked(&sync_guard, port, &next_state).await {
                return Ok(AccountAuthResponse { status: sr.status, state: sr.state.unwrap_or(next_state) });
            }
        }
        Ok(AccountAuthResponse { status: self.status(), state: next_state })
    }

    pub async fn connect_active_account_to_sync(&self, client: &Client, password: &str, cur_dev: &PersistedState) -> Result<AccountAuthResponse, String> {
        self.connect_active_account_to_sync_with_port(&ReqwestVaultSync::new(client.clone()), password, cur_dev).await
    }

    pub async fn connect_active_account_to_sync_with_port(&self, port: &dyn VaultSyncPort, password: &str, cur_dev: &PersistedState) -> Result<AccountAuthResponse, String> {
        validate_password(password)?;
        let sync_guard = self.sync_lock.lock().await;
        let server_url = self.get_sync_server_url();
        if server_url.is_empty() { return Err("Switch Sync Mode to Cadence Cloud or a Custom Server first.".into()); }
        let (sid, username, salt, kdf_params, active_vk) = {
            let g = self.active.read().map_err(|_| "Account lock poisoned".to_string())?;
            let s = g.as_ref().ok_or("Sign in to connect your account to sync.")?;
            (s.session_id, s.username.clone(), s.kdf_salt, s.kdf_params.clone(), Zeroizing::new(*s.vault_key))
        };
        let keys = derive_keys_async(&username, password, salt, kdf_params.clone()).await?;
        if *keys.vault_key != *active_vk { return Err("Incorrect password.".into()); }

        let (local_prof, local_hash) = {
            let g = self.active.read().map_err(|_| "Account lock poisoned".to_string())?;
            let s = g.as_ref().ok_or("Not signed in.")?;
            if s.session_id != sid || s.username != username { return Err("Active account changed while connecting sync.".into()); }
            (s.profile.clone(), s.content_hash.clone())
        };
        let (nonce_b64, ct_b64) = seal_profile(&keys.vault_key, &username, 1, &local_prof)?;
        match self.register_remote_vault(port, &server_url, &username, &salt, &kdf_params, &keys.auth_secret, &nonce_b64, &ct_b64, &local_hash).await {
            Ok(reg) => {
                let (next_state, snap) = {
                    let mut g = self.active.write().map_err(|_| "Account lock poisoned".to_string())?;
                    let s = g.as_mut().filter(|s| s.session_id == sid).ok_or("Active account changed while connecting sync.")?;
                    s.account_id = reg.account_id;
                    s.session_token_server_url = if reg.session_token.is_empty() { String::new() } else { server_url.clone() };
                    s.session_token = reg.session_token;
                    s.expires_at = reg.expires_at; s.revision = reg.revision;
                    s.last_synced_at = Some(reg.updated_at); s.pending_sync = false; s.last_sync_error = None;
                    (s.profile.apply_to_device_state(cur_dev), s.clone())
                };
                {
                    let _io = self.vault_io_lock.lock().map_err(|_| "Vault I/O lock poisoned".to_string())?;
                    self.persist_session_envelope_checked(&snap)?;
                }
                Ok(AccountAuthResponse { status: self.status(), state: next_state })
            }
            Err(RemoteRegisterError::UsernameTaken) => {
                let remote = match self.sign_in_remote(port, &server_url, &username, password).await {
                    Ok(r) => r,
                    Err(RemoteSignInError::Auth(_)) => return Err(format!("@{username} is already registered on this sync server with a different password.")),
                    Err(RemoteSignInError::Network(e)) => return Err(e),
                };
                let (next_state, snap, need_push) = {
                    let mut g = self.active.write().map_err(|_| "Account lock poisoned".to_string())?;
                    let s = g.as_mut().filter(|s| s.session_id == sid).ok_or("Active account changed while connecting sync.")?;
                    let merged = merge_portable_profiles(&s.profile, &remote.profile, now_epoch_ms());
                    let merged_hash = merged.content_hash();
                    let need_push = merged_hash != remote.remote_content_hash;
                    let next_state = merged.apply_to_device_state(cur_dev);
                    s.account_id = remote.account_id; s.kdf_salt = remote.kdf_salt; s.kdf_params = remote.kdf_params;
                    s.vault_key = remote.vault_key;
                    s.session_token_server_url = if remote.session_token.is_empty() { String::new() } else { server_url.clone() };
                    s.session_token = remote.session_token; s.expires_at = remote.expires_at;
                    s.revision = remote.revision; s.last_synced_at = Some(remote.updated_at);
                    s.pending_sync = need_push; s.last_sync_error = None; s.profile = merged; s.content_hash = merged_hash;
                    (next_state, s.clone(), need_push)
                };
                {
                    let _io = self.vault_io_lock.lock().map_err(|_| "Vault I/O lock poisoned".to_string())?;
                    self.persist_session_envelope_checked(&snap)?;
                }
                if need_push {
                    if let Ok(sr) = self.sync_now_locked(&sync_guard, port, &next_state).await {
                        return Ok(AccountAuthResponse { status: sr.status, state: sr.state.unwrap_or(next_state) });
                    }
                }
                Ok(AccountAuthResponse { status: self.status(), state: next_state })
            }
            Err(RemoteRegisterError::Unavailable(m)) | Err(RemoteRegisterError::Rejected(m)) => Err(m),
        }
    }

    async fn unlock_local_envelope(
        &self, session_id: u64, env: LocalVaultEnvelope, username: &str, password: &str, guest_state: &PersistedState,
        merge_guest_data: bool, remember_device: bool, offline_err: Option<String>,
    ) -> Result<(ActiveAccountSession, Zeroizing<[u8; 32]>), String> {
        let salt_vec = b64url_decode(&env.kdf_salt_b64)?;
        if salt_vec.len() != 16 { return Err("Corrupt local account salt".into()); }
        let mut salt = [0u8; 16];
        salt.copy_from_slice(&salt_vec);
        let keys = derive_keys_async(username, password, salt, env.kdf_params.clone()).await?;
        let mut profile = open_profile(&keys.vault_key, username, env.revision, &env.vault)
            .map_err(|_| "Invalid username or password".to_string())?;
        let mut pending = env.pending_sync;
        if merge_guest_data {
            let now_ms = now_epoch_ms();
            profile = merge_portable_profiles(&PortableProfileV1::from_guest_merge(guest_state, now_ms), &profile, now_ms);
            pending = true;
        }
        let hash = profile.content_hash();
        let last_synced_at = (!env.pending_sync && !env.account_id.starts_with("local-")).then_some(env.updated_at);
        Ok((ActiveAccountSession {
            session_id, username: username.to_string(), account_id: env.account_id, kdf_salt: salt, kdf_params: env.kdf_params,
            vault_key: keys.vault_key, session_token: Zeroizing::new(String::new()), session_token_server_url: String::new(),
            expires_at: String::new(), remember_device, revision: env.revision, last_synced_at, pending_sync: pending,
            last_sync_error: offline_err, profile, content_hash: hash,
        }, keys.auth_secret))
    }

    async fn sign_in_remote(&self, port: &dyn VaultSyncPort, server_url: &str, username: &str, password: &str) -> Result<RemoteLoginData, RemoteSignInError> {
        let is_cloud = is_cloud_sync_url(server_url);
        let p_resp = port.request("POST", format!("{server_url}/v1/auth/params"), None, None, Some(json!({ "username": username })), SYNC_HTTP_TIMEOUT).await
            .map_err(|e| RemoteSignInError::Network(format!("{}: {e}", net_err_prefix(server_url))))?;
        let (p_code, p_val) = (p_resp.status, p_resp.body);
        if p_code >= 500 || p_code == 429 {
            return Err(RemoteSignInError::Network(format_sync_http_error(p_code, &p_val, is_cloud, "Sync server temporarily unavailable")));
        }
        if p_code != 200 {
            return Err(RemoteSignInError::Auth(format_sync_http_error(p_code, &p_val, is_cloud, "Unable to fetch sign-in parameters")));
        }
        let salt_b64 = p_val.get("kdfSaltB64").and_then(|v| v.as_str()).ok_or_else(|| RemoteSignInError::Network("Missing KDF salt".into()))?;
        let salt_vec = b64url_decode(salt_b64).map_err(RemoteSignInError::Network)?;
        if salt_vec.len() != 16 { return Err(RemoteSignInError::Network("Invalid KDF salt length".into())); }
        let mut salt = [0u8; 16];
        salt.copy_from_slice(&salt_vec);
        let kdf_params: KdfParams = serde_json::from_value(p_val.get("kdfParams").cloned().unwrap_or(Value::Null))
            .map_err(|e| RemoteSignInError::Network(format!("Invalid KDF params: {e}")))?;
        let keys = derive_keys_async(username, password, salt, kdf_params.clone()).await.map_err(RemoteSignInError::Auth)?;

        let l_resp = port.request(
            "POST", format!("{server_url}/v1/auth/login"), None, None,
            Some(json!({ "username": username, "authSecretB64": b64url_encode(&*keys.auth_secret) })), SYNC_HTTP_TIMEOUT,
        ).await.map_err(|e| RemoteSignInError::Network(format!("{}: {e}", net_err_prefix(server_url))))?;
        let (l_code, l_val) = (l_resp.status, l_resp.body);
        if l_code >= 500 || l_code == 429 {
            return Err(RemoteSignInError::Network(format_sync_http_error(l_code, &l_val, is_cloud, "Sync server temporarily unavailable")));
        }
        if l_code != 200 {
            return Err(RemoteSignInError::Auth(format_sync_http_error(l_code, &l_val, is_cloud, "Invalid username or password")));
        }
        let revision = l_val.get("revision").and_then(|v| v.as_u64()).unwrap_or(1);
        let updated_at = l_val.get("updatedAt").and_then(|v| v.as_str()).map(str::to_string).unwrap_or_else(now_iso_utc);
        let vault: EncryptedVaultWire = serde_json::from_value(l_val.get("vault").cloned().unwrap_or(Value::Null))
            .map_err(|e| RemoteSignInError::Auth(format!("Invalid remote vault: {e}")))?;
        let profile = open_profile(&keys.vault_key, username, revision, &vault).map_err(RemoteSignInError::Auth)?;
        Ok(RemoteLoginData {
            account_id: json_str(&l_val, "accountId"), session_token: Zeroizing::new(json_str(&l_val, "sessionToken")),
            expires_at: json_str(&l_val, "expiresAt"), kdf_salt: salt, kdf_params, vault_key: keys.vault_key,
            auth_secret: keys.auth_secret,
            revision, updated_at, remote_content_hash: vault.content_hash, profile,
        })
    }

    pub async fn sync_now(&self, client: &Client, cur_dev: &PersistedState) -> Result<SyncResult, String> {
        self.sync_now_with_port(&ReqwestVaultSync::new(client.clone()), cur_dev).await
    }

    pub async fn sync_now_with_port(&self, port: &dyn VaultSyncPort, cur_dev: &PersistedState) -> Result<SyncResult, String> {
        let guard = self.sync_lock.lock().await;
        self.sync_now_locked(&guard, port, cur_dev).await
    }

    async fn sync_now_locked(
        &self, _sync_guard: &tokio::sync::MutexGuard<'_, ()>, port: &dyn VaultSyncPort, cur_dev: &PersistedState,
    ) -> Result<SyncResult, String> {
        let noop = || SyncResult { status: self.status(), state: None, changed: false };
        let server_url = self.get_sync_server_url();
        if server_url.is_empty() { return Ok(noop()); }
        let start_gen = self.edit_gen.load(Ordering::SeqCst);
        let (sid, username, vault_key, session_token, mut rev, mut pending_push, mut local_prof, mut local_hash) = {
            let g = self.active.read().map_err(|_| "Account lock poisoned".to_string())?;
            let Some(s) = g.as_ref() else { return Ok(noop()); };
            if s.session_token.is_empty() || s.session_token_server_url != server_url {
                return Err("Sign in again while online to connect this local account to the sync server.".into());
            }
            (s.session_id, s.username.clone(), Zeroizing::new(*s.vault_key), Zeroizing::new(s.session_token.to_string()),
             s.revision, s.pending_sync, s.profile.clone(), s.content_hash.clone())
        };
        let mut merged_from_remote = false;

        if !pending_push {
            let resp = match port.request(
                "GET", format!("{server_url}/v1/vault"), Some(session_token.to_string()),
                Some(format!("\"{rev}\"")), None, SYNC_HTTP_TIMEOUT,
            ).await {
                Ok(r) => r,
                Err(e) => { self.set_sync_error(sid, Some(format!("Offline: {e}"))); return Ok(noop()); }
            };
            let code = resp.status;
            if code == 304 { self.mark_synced_clean(sid, &username, start_gen, rev, now_iso_utc(), None); return Ok(noop()); }
            if code == 401 {
                self.set_sync_error(sid, Some("Session expired — sign in again to resume sync".into()));
                return Err("Session expired — please sign in again.".into());
            }
            if code != 200 {
                let msg = format_sync_http_error(code, &resp.body, is_cloud_sync_url(&server_url), &format!("Sync server returned HTTP {code}"));
                self.set_sync_error(sid, Some(msg.clone()));
                return if code >= 500 { Ok(noop()) } else { Err(msg) };
            }
            if !resp.is_json { return Err("Invalid sync response body".into()); }
            let val = resp.body;
            let remote_rev = val.get("revision").and_then(|v| v.as_u64()).unwrap_or(rev);
            let remote_upd = val.get("updatedAt").and_then(|v| v.as_str()).map(str::to_string).unwrap_or_else(now_iso_utc);
            let remote_vault: EncryptedVaultWire = serde_json::from_value(val.get("vault").cloned().unwrap_or(Value::Null))
                .map_err(|e| format!("Invalid remote vault: {e}"))?;
            let remote_prof = open_profile(&vault_key, &username, remote_rev, &remote_vault)?;
            let merged = merge_portable_profiles(&local_prof, &remote_prof, now_epoch_ms());
            let merged_hash = merged.content_hash();
            if merged_hash == remote_prof.content_hash() || merged_hash == remote_vault.content_hash {
                let committed = self.commit_synced_profile(sid, &username, start_gen, remote_rev, remote_upd, merged, merged_hash, false)?;
                let (changed, applied) = match committed {
                    Some((p, actually_changed)) if actually_changed => (true, Some(p.apply_to_device_state(cur_dev))),
                    _ => (false, None),
                };
                return Ok(SyncResult { status: self.status(), changed, state: applied });
            }
            local_prof = merged; local_hash = merged_hash; rev = remote_rev;
            pending_push = true; merged_from_remote = true;
        }

        if pending_push {
            for _ in 0..3 {
                let target_rev = rev + 1;
                let (nonce_b64, ciphertext_b64) = seal_profile(&vault_key, &username, target_rev, &local_prof)?;
                let body = json!({
                    "baseRevision": rev,
                    "vault": { "nonceB64": nonce_b64, "ciphertextB64": ciphertext_b64, "contentHash": local_hash }
                });
                let resp = match port.request(
                    "PUT", format!("{server_url}/v1/vault"), Some(session_token.to_string()), None, Some(body), SYNC_HTTP_TIMEOUT,
                ).await {
                    Ok(r) => r,
                    Err(e) => { self.set_sync_error(sid, Some(format!("Offline: {e}"))); return Ok(noop()); }
                };
                let code = resp.status;
                if code == 200 {
                    let val = resp.body;
                    let final_rev = val.get("revision").and_then(|v| v.as_u64()).unwrap_or(target_rev);
                    let upd = val.get("updatedAt").and_then(|v| v.as_str()).map(str::to_string).unwrap_or_else(now_iso_utc);
                    let committed = self.commit_synced_profile(sid, &username, start_gen, final_rev, upd, local_prof, local_hash, false)?;
                    let (changed, applied) = match committed {
                        Some((p, actually_changed)) if merged_from_remote || actually_changed => (true, Some(p.apply_to_device_state(cur_dev))),
                        _ => (false, None),
                    };
                    return Ok(SyncResult { status: self.status(), changed, state: applied });
                }
                if code == 409 {
                    if !resp.is_json { return Err("Invalid conflict response".into()); }
                    let val = resp.body;
                    let remote_rev = val.get("revision").and_then(|v| v.as_u64()).unwrap_or(rev + 1);
                    let remote_vault: EncryptedVaultWire = serde_json::from_value(val.get("vault").cloned().unwrap_or(Value::Null))
                        .map_err(|e| format!("Invalid conflict vault: {e}"))?;
                    let remote_prof = open_profile(&vault_key, &username, remote_rev, &remote_vault)?;
                    local_prof = merge_portable_profiles(&local_prof, &remote_prof, now_epoch_ms());
                    local_hash = local_prof.content_hash();
                    rev = remote_rev; merged_from_remote = true;
                    continue;
                }
                if code == 401 {
                    self.set_sync_error(sid, Some("Session expired — sign in again".into()));
                    return Err("Session expired — please sign in again.".into());
                }
                let msg = format_sync_http_error(code, &resp.body, is_cloud_sync_url(&server_url), &format!("Sync push failed with HTTP {code}"));
                self.set_sync_error(sid, Some(msg.clone()));
                return if code >= 500 { Ok(noop()) } else { Err(msg) };
            }
            return Err("Sync conflict persisted after 3 merge attempts; please retry.".into());
        }
        Ok(noop())
    }

    fn set_sync_error(&self, expected_session_id: u64, err: Option<String>) {
        if let Ok(mut g) = self.active.write() {
            if let Some(s) = g.as_mut().filter(|s| s.session_id == expected_session_id) { s.last_sync_error = err; }
        }
    }

    fn mark_synced_clean(&self, expected_session_id: u64, expected_user: &str, start_gen: u64, rev: u64, synced_at: String, err: Option<String>) {
        if let Ok(mut g) = self.active.write() {
            if let Some(s) = g.as_mut().filter(|s| s.session_id == expected_session_id && s.username == expected_user) {
                s.revision = rev; s.last_synced_at = Some(synced_at); s.last_sync_error = err;
                if self.edit_gen.load(Ordering::SeqCst) == start_gen { s.pending_sync = false; }
            }
        }
    }

    fn commit_synced_profile(
        &self, expected_session_id: u64, expected_user: &str, start_gen: u64, rev: u64, updated_at: String,
        profile: PortableProfileV1, content_hash: String, pending_sync: bool,
    ) -> Result<Option<(PortableProfileV1, bool)>, String> {
        let _io = self.vault_io_lock.lock().map_err(|_| "Vault I/O lock poisoned".to_string())?;
        let mut g = self.active.write().map_err(|_| "Account lock poisoned".to_string())?;
        let Some(s) = g.as_mut().filter(|s| s.session_id == expected_session_id && s.username == expected_user) else { return Ok(None); };
        let prev_active_hash = s.content_hash.clone();
        s.revision = rev; s.last_synced_at = Some(updated_at); s.last_sync_error = None;
        if self.edit_gen.load(Ordering::SeqCst) != start_gen {
            let merged = merge_portable_profiles(&s.profile, &profile, now_epoch_ms());
            let merged_hash = merged.content_hash();
            let changed_vs_active = merged_hash != prev_active_hash;
            s.pending_sync = merged_hash != content_hash || pending_sync;
            s.profile = merged.clone(); s.content_hash = merged_hash;
            self.persist_session_envelope(s)?;
            return Ok(Some((merged, changed_vs_active)));
        }
        let changed_vs_active = content_hash != prev_active_hash;
        s.pending_sync = pending_sync; s.profile = profile.clone(); s.content_hash = content_hash;
        self.persist_session_envelope(s)?;
        Ok(Some((profile, changed_vs_active)))
    }

    pub async fn sign_out(&self, client: &Client, guest_state: PersistedState) -> Result<AccountAuthResponse, String> {
        self.sign_out_with_port(&ReqwestVaultSync::new(client.clone()), guest_state).await
    }

    pub async fn sign_out_with_port(&self, port: &dyn VaultSyncPort, guest_state: PersistedState) -> Result<AccountAuthResponse, String> {
        let _sync_guard = self.sync_lock.lock().await;
        let (token_opt, token_url) = {
            let _io = self.vault_io_lock.lock().map_err(|_| "Vault I/O lock poisoned".to_string())?;
            let removed = self.active.write().map_err(|_| "Account lock poisoned".to_string())?.take();
            let _ = fs::remove_file(self.session_path());
            match removed {
                Some(s) => (Some(s.session_token), s.session_token_server_url),
                None => (None, String::new()),
            }
        };
        if let Some(tok) = token_opt.filter(|t| !token_url.is_empty() && !t.is_empty()) {
            let _ = port.request("POST", format!("{token_url}/v1/auth/logout"), Some(tok.to_string()), None, None, Duration::from_secs(3)).await;
        }
        Ok(AccountAuthResponse { status: self.status(), state: guest_state })
    }

    pub async fn change_password(&self, client: &Client, cur_pw: &str, new_pw: &str) -> Result<AccountStatus, String> {
        self.change_password_with_port(&ReqwestVaultSync::new(client.clone()), cur_pw, new_pw).await
    }

    pub async fn change_password_with_port(&self, port: &dyn VaultSyncPort, cur_pw: &str, new_pw: &str) -> Result<AccountStatus, String> {
        validate_password(cur_pw)?;
        validate_new_password("", new_pw)?;
        let _sync_guard = self.sync_lock.lock().await;
        let server_url = self.get_sync_server_url();
        let start_gen = self.edit_gen.load(Ordering::SeqCst);
        let (sid, username, old_salt, old_kdf, cur_rev, cur_profile, cur_hash, cur_token, token_srv, remember) = {
            let g = self.active.read().map_err(|_| "Account lock poisoned".to_string())?;
            let s = g.as_ref().ok_or("Sign in to change your password.")?;
            (s.session_id, s.username.clone(), s.kdf_salt, s.kdf_params.clone(), s.revision, s.profile.clone(),
             s.content_hash.clone(), Zeroizing::new(s.session_token.to_string()), s.session_token_server_url.clone(), s.remember_device)
        };
        validate_new_password(&username, new_pw)?;
        let (new_salt, new_kdf) = (random_salt_16(), KdfParams::default());
        let (old_keys, new_keys) = (
            derive_keys_async(&username, cur_pw, old_salt, old_kdf).await?,
            derive_keys_async(&username, new_pw, new_salt, new_kdf.clone()).await?,
        );
        {
            let g = self.active.read().map_err(|_| "Account lock poisoned".to_string())?;
            let s = g.as_ref().filter(|s| s.session_id == sid).ok_or("Not signed in.")?;
            if *old_keys.vault_key != *s.vault_key { return Err("Current password is incorrect.".into()); }
        }
        let next_rev = cur_rev + 1;
        let (nonce_b64, ciphertext_b64) = seal_profile(&new_keys.vault_key, &username, next_rev, &cur_profile)?;
        let can_remote = !server_url.is_empty() && !cur_token.is_empty() && token_srv == server_url;
        if !server_url.is_empty() && !can_remote {
            return Err("Connect your account to the sync server while online before changing your password so cloud sync stays in sync.".into());
        }
        let (next_token, next_token_srv, next_exp, final_rev, upd_iso, mut pending) = if can_remote {
            let resp = port.request(
                "POST", format!("{server_url}/v1/auth/password"), Some(cur_token.to_string()), None,
                Some(json!({
                    "oldAuthSecretB64": b64url_encode(&*old_keys.auth_secret),
                    "newAuthSecretB64": b64url_encode(&*new_keys.auth_secret),
                    "newKdfSaltB64": b64url_encode(&new_salt), "newKdfParams": new_kdf, "baseRevision": cur_rev,
                    "vault": { "nonceB64": nonce_b64, "ciphertextB64": ciphertext_b64, "contentHash": cur_hash }
                })), SYNC_HTTP_TIMEOUT,
            ).await.map_err(|e| format!("Could not reach sync server: {e}"))?;
            let code = resp.status;
            if code != 200 {
                return Err(format_sync_http_error(code, &resp.body, is_cloud_sync_url(&server_url), "Password update failed"));
            }
            if !resp.is_json { return Err("Invalid server response".into()); }
            let val = resp.body;
            let tok = json_str(&val, "sessionToken");
            let t_srv = if tok.is_empty() { String::new() } else { server_url.clone() };
            (tok, t_srv, json_str(&val, "expiresAt"),
             val.get("revision").and_then(|v| v.as_u64()).unwrap_or(next_rev),
             val.get("updatedAt").and_then(|v| v.as_str()).map(str::to_string).unwrap_or_else(now_iso_utc), false)
        } else {
            (String::new(), String::new(), String::new(), next_rev, now_iso_utc(), true)
        };
        {
            let _io = self.vault_io_lock.lock().map_err(|_| "Vault I/O lock poisoned".to_string())?;
            let mut g = self.active.write().map_err(|_| "Account lock poisoned".to_string())?;
            let Some(s) = g.as_mut().filter(|s| s.session_id == sid) else {
                return Err("Active account session changed during password update.".into());
            };
            let prev_snapshot = if !can_remote { Some(s.clone()) } else { None };
            if self.edit_gen.load(Ordering::SeqCst) != start_gen {
                pending = true;
            }
            s.kdf_salt = new_salt; s.kdf_params = new_kdf; s.vault_key = new_keys.vault_key;
            s.session_token = Zeroizing::new(next_token); s.session_token_server_url = next_token_srv;
            s.expires_at = next_exp; s.remember_device = remember;
            s.revision = final_rev; s.last_synced_at = (!pending).then_some(upd_iso);
            s.pending_sync = pending; s.last_sync_error = None;
            if let Err(e) = self.persist_session_envelope(s) {
                if can_remote {
                    let _ = fs::remove_file(self.session_path());
                    return Err(format!("Password was updated on the sync server, but saving the local vault failed ({e}). Sign in with your new password to resync this device."));
                }
                if let Some(prev) = prev_snapshot {
                    *s = prev;
                }
                return Err(e);
            }
        }
        Ok(self.status())
    }

    pub async fn delete_account(&self, client: &Client, password: &str, guest_state: PersistedState) -> Result<AccountAuthResponse, String> {
        self.delete_account_with_port(&ReqwestVaultSync::new(client.clone()), password, guest_state).await
    }

    pub async fn delete_account_with_port(&self, port: &dyn VaultSyncPort, password: &str, guest_state: PersistedState) -> Result<AccountAuthResponse, String> {
        validate_password(password)?;
        let _sync_guard = self.sync_lock.lock().await;
        let server_url = self.get_sync_server_url();
        let (sid, username, account_id, salt, kdf, active_vk, token, token_srv) = {
            let g = self.active.read().map_err(|_| "Account lock poisoned".to_string())?;
            let s = g.as_ref().ok_or("Not signed in.")?;
            (s.session_id, s.username.clone(), s.account_id.clone(), s.kdf_salt, s.kdf_params.clone(), Zeroizing::new(*s.vault_key),
             Zeroizing::new(s.session_token.to_string()), s.session_token_server_url.clone())
        };
        let keys = derive_keys_async(&username, password, salt, kdf).await?;
        if *keys.vault_key != *active_vk { return Err("Incorrect password.".into()); }
        let is_cloud_account = !server_url.is_empty() && !account_id.starts_with("local-");
        if is_cloud_account {
            let mut used_cached = false;
            let (mut delete_token, mut delete_auth_secret) = if !token.is_empty() && token_srv == server_url {
                used_cached = true;
                (token, keys.auth_secret)
            } else {
                // Re-authenticate with the verified password if session token is missing/expired so remote deletion uses the current server salt/auth_secret.
                match self.sign_in_remote(port, &server_url, &username, password).await {
                    Ok(r) if !r.session_token.is_empty() => (r.session_token, r.auth_secret),
                    Ok(_) => return Err("Could not obtain remote session token to delete cloud account.".into()),
                    Err(RemoteSignInError::Auth(m)) | Err(RemoteSignInError::Network(m)) => {
                        return Err(format!("Could not delete remote account while offline or unauthenticated: {m}"));
                    }
                }
            };
            let mut resp = port.request(
                "DELETE", format!("{server_url}/v1/account"), Some(delete_token.to_string()), None,
                Some(json!({ "authSecretB64": b64url_encode(&*delete_auth_secret) })), SYNC_HTTP_TIMEOUT,
            ).await.map_err(|e| format!("Could not reach sync server: {e}"))?;
            if resp.status == 401 && used_cached {
                match self.sign_in_remote(port, &server_url, &username, password).await {
                    Ok(r) if !r.session_token.is_empty() => {
                        delete_token = r.session_token;
                        delete_auth_secret = r.auth_secret;
                        resp = port.request(
                            "DELETE", format!("{server_url}/v1/account"), Some(delete_token.to_string()), None,
                            Some(json!({ "authSecretB64": b64url_encode(&*delete_auth_secret) })), SYNC_HTTP_TIMEOUT,
                        ).await.map_err(|e| format!("Could not reach sync server: {e}"))?;
                    }
                    Ok(_) => return Err("Could not obtain fresh session token to delete cloud account.".into()),
                    Err(RemoteSignInError::Auth(m)) | Err(RemoteSignInError::Network(m)) => {
                        return Err(format!("Could not re-authenticate to delete remote account: {m}"));
                    }
                }
            }
            if resp.status < 200 || resp.status >= 300 {
                return Err(format_sync_http_error(resp.status, &resp.body, is_cloud_sync_url(&server_url), "Failed deleting remote account"));
            }
        }
        {
            let _io = self.vault_io_lock.lock().map_err(|_| "Vault I/O lock poisoned".to_string())?;
            if let Ok(mut g) = self.active.write() {
                if g.as_ref().map(|s| s.session_id == sid).unwrap_or(false) { *g = None; }
            }
            let _ = fs::remove_file(self.vault_path(&username));
            let _ = fs::remove_file(self.session_path());
        }
        Ok(AccountAuthResponse { status: self.status(), state: guest_state })
    }
}
