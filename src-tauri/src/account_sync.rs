use reqwest::Client;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::{atomic::{AtomicU64, Ordering}, Mutex as StdMutex, RwLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::Mutex as AsyncMutex;
use zeroize::Zeroizing;

use crate::account_crypto::{
    b64url_decode, b64url_encode, bytes_to_hex, derive_keys, normalize_username, open_device_secret,
    open_vault_bytes, random_salt_16, seal_device_secret, seal_vault_bytes, sha256_hex,
    validate_new_password, validate_password, DerivedKeys, KdfParams,
};
use crate::models::{
    AccountAuthResponse, AccountStatus, AppearanceConfig, CustomThemePreset, EqConfig,
    LinkedAccounts, LyricsChordConfig, PersistedState, Playlist, PluginStateEntry, ShaderConfig,
    StateFeed, SyncResult, SyncServerHealth, Track, UserProfile,
};
use crate::store::write_atomic_bytes;
use crate::stream_proxy::is_private_or_local_ip;
use crate::text_util::unix_secs_to_iso8601;

#[derive(Debug, Clone)]
pub struct SyncHttpResponse { pub status: u16, pub body: Value, pub is_json: bool }
pub type SyncFuture<'a> = Pin<Box<dyn Future<Output = Result<SyncHttpResponse, String>> + Send + 'a>>;

pub trait VaultSyncPort: Send + Sync {
    fn request<'a>(&'a self, method: &'static str, url: String, bearer: Option<String>, if_none_match: Option<String>, body: Option<Value>, timeout: Duration) -> SyncFuture<'a>;
}

#[derive(Clone)]
pub struct ReqwestVaultSync { client: Client }
impl ReqwestVaultSync { pub fn new(client: Client) -> Self { Self { client } } }

impl VaultSyncPort for ReqwestVaultSync {
    fn request<'a>(&'a self, method: &'static str, url: String, bearer: Option<String>, if_none_match: Option<String>, body: Option<Value>, timeout: Duration) -> SyncFuture<'a> {
        Box::pin(async move {
            let mut req = match method {
                "GET" => self.client.get(&url), "POST" => self.client.post(&url),
                "PUT" => self.client.put(&url), "DELETE" => self.client.delete(&url),
                other => return Err(format!("Unsupported HTTP method: {other}")),
            }.timeout(timeout);
            if let Some(tok) = bearer { req = req.header(reqwest::header::AUTHORIZATION, format!("Bearer {tok}")); }
            if let Some(etag) = if_none_match { req = req.header(reqwest::header::IF_NONE_MATCH, etag); }
            if let Some(val) = body { req = req.json(&val); }
            let resp = req.send().await.map_err(|e| e.to_string())?;
            let status = resp.status().as_u16();
            match crate::http_util::read_body_capped(resp, 32 * 1024 * 1024, timeout).await
                .ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok())
            {
                Some(v) => Ok(SyncHttpResponse { status, body: v, is_json: true }),
                None => Ok(SyncHttpResponse { status, body: Value::Null, is_json: false }),
            }
        })
    }
}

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
    pub fn as_str(&self) -> &'static str { match self { Self::Cloud => "cloud", Self::Custom => "custom", Self::Local => "local" } }
    pub fn parse(raw: &str) -> Result<Self, String> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "cloud" | "default" => Ok(Self::Cloud), "custom" => Ok(Self::Custom),
            "local" | "local_only" => Ok(Self::Local), other => Err(format!("Unsupported sync mode: {other}")),
        }
    }
}

#[derive(Debug, Clone)]
struct ResolvedSyncConfig { mode: SyncMode, custom_url: String, effective_url: String }
impl ResolvedSyncConfig {
    fn cloud() -> Self { Self { mode: SyncMode::Cloud, custom_url: String::new(), effective_url: validate_sync_server_url(default_cloud_sync_url()).unwrap_or_default() } }
    fn local() -> Self { Self { mode: SyncMode::Local, custom_url: String::new(), effective_url: String::new() } }
    fn custom(url: String) -> Self { Self { mode: SyncMode::Custom, custom_url: url.clone(), effective_url: url } }
}

fn resolve_sync_config(file: Option<SyncConfigFile>) -> ResolvedSyncConfig {
    let default_url = validate_sync_server_url(default_cloud_sync_url()).unwrap_or_default();
    let Some(cfg) = file else { return ResolvedSyncConfig::cloud(); };
    let valid = validate_sync_server_url(&cfg.sync_server_url).unwrap_or_default();
    match cfg.sync_mode {
        Some(SyncMode::Local) => ResolvedSyncConfig::local(),
        Some(SyncMode::Cloud) => ResolvedSyncConfig::cloud(),
        Some(SyncMode::Custom) if !valid.is_empty() => ResolvedSyncConfig::custom(valid),
        None if !valid.is_empty() && valid != default_url => ResolvedSyncConfig::custom(valid),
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
        return (if is_cloud { "Cadence Cloud Sync authentication is temporarily misconfigured (HTTP 503). Please try again shortly." }
            else { "Sync server authentication is not configured (HTTP 503). Ask the server administrator to configure the auth secret." }).into();
    }
    if err_code == "STORAGE_NOT_CONFIGURED" || (code == 503 && raw_msg.contains("KV_REST_API_URL")) {
        return (if is_cloud { "Cadence Cloud Sync storage is temporarily unavailable (HTTP 503). Try again shortly, or switch to This Device Only or a Custom Server." }
            else { "Sync server storage is not configured yet (HTTP 503). Ask the server administrator to connect a KV/Redis store, or switch to This Device Only." }).into();
    }
    if code == 503 {
        return if !raw_msg.is_empty() {
            if err_code.is_empty() { format!("{raw_msg} (HTTP 503)") } else { format!("{raw_msg} [{err_code}] (HTTP 503)") }
        } else if is_cloud { "Cadence Cloud Sync is temporarily unavailable (HTTP 503). Try again shortly, or switch Sync Mode.".into() }
        else { "Sync server temporarily unavailable (HTTP 503). Check your custom server settings.".into() };
    }
    if code >= 500 {
        return if is_cloud { format!("Cadence Cloud Sync is temporarily unavailable (HTTP {code}). Please try again shortly.") }
            else if !raw_msg.is_empty() { format!("Sync server error (HTTP {code}): {raw_msg}") }
            else { format!("Sync server temporarily unavailable (HTTP {code})") };
    }
    if code == 429 && raw_msg.is_empty() { return "Too many requests — please wait a moment and try again.".into(); }
    if !raw_msg.is_empty() { raw_msg.to_string() } else { fallback.to_string() }
}

fn now_epoch_ms() -> u64 { SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0) }
fn now_iso_utc() -> String { unix_secs_to_iso8601(SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0)) }

pub fn validate_sync_server_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() { return Ok(String::new()); }
    let parsed = url::Url::parse(trimmed).map_err(|_| "Invalid sync server URL".to_string())?;
    if !parsed.username().is_empty() || parsed.password().is_some() || parsed.query().is_some() || parsed.fragment().is_some() {
        return Err("Sync server URL cannot include credentials, query strings, or fragments.".into());
    }
    let clean_host = parsed.host_str().unwrap_or("").trim_start_matches('[').trim_end_matches(']').trim_end_matches('.').to_ascii_lowercase();
    if clean_host.is_empty() { return Err("Sync server URL must include a hostname.".into()); }
    let is_loopback = matches!(clean_host.as_str(), "127.0.0.1" | "localhost" | "::1");
    match parsed.scheme() {
        "http" if is_loopback => Ok(trimmed.to_string()),
        "https" => {
            if !is_loopback {
                if clean_host.parse::<std::net::IpAddr>().map(is_private_or_local_ip).unwrap_or(false) {
                    return Err("Sync server cannot point to a private or link-local IP address.".into());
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
fn f32_eq_safe(a: f32, b: f32) -> bool { a.to_bits() == b.to_bits() || (a.is_nan() && b.is_nan()) || a == b }

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct PortableAppearance {
    pub material: String, pub glass_clarity: f32, pub specular_sheen: f32,
    pub corner_scale: String, pub density: String, pub beat_motion: String,
    pub custom_accent: String, pub custom_themes: Vec<CustomThemePreset>,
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
    fn eq_appearance(&self, a: &AppearanceConfig) -> bool { self.scalar_eq(a) && self.custom_themes == a.custom_themes }
    pub fn apply_onto(&self, dev: &AppearanceConfig) -> AppearanceConfig {
        let pick = |s: &str, fb: &str| if s.is_empty() { fb.to_string() } else { s.to_string() };
        AppearanceConfig {
            material: pick(&self.material, &dev.material), glass_clarity: self.glass_clarity, specular_sheen: self.specular_sheen,
            corner_scale: pick(&self.corner_scale, &dev.corner_scale), density: pick(&self.density, &dev.density),
            performance_mode: dev.performance_mode.clone(), beat_motion: pick(&self.beat_motion, &dev.beat_motion),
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
    pub schema_version: u32, pub updated_at_ms: u64, pub theme_id: String, pub shader: ShaderConfig,
    pub appearance: PortableAppearance, pub eq: EqConfig, pub lyrics_chords: LyricsChordConfig,
    pub shuffle: bool, pub repeat: String, pub statsfm_handle: String, pub statsfm_token: String,
    pub accounts: LinkedAccounts, pub favorites: Vec<Track>, pub favorite_added_at: HashMap<String, u64>,
    pub playlists: Vec<Playlist>, pub custom_theme_updated_at: HashMap<String, u64>,
    pub recent_searches: Vec<String>, pub plugins: Vec<PluginStateEntry>, pub user_profile: UserProfile,
    pub section_timestamps: SectionTimestamps, pub tombstones: ProfileTombstones,
}

impl Default for PortableProfileV1 { fn default() -> Self { Self::from_persisted(&PersistedState::default(), 0) } }

struct BufSha256(Sha256);
impl StateFeed for BufSha256 {
    #[inline] fn feed_bytes(&mut self, b: &[u8]) { if !b.is_empty() { self.0.update(b); } }
}
impl BufSha256 {
    fn ts_map(&mut self, m: &HashMap<String, u64>) {
        let mut items: Vec<(&str, u64)> = m.iter().map(|(k, &v)| (k.as_str(), v)).collect();
        items.sort_unstable_by(|a, b| a.0.cmp(b.0));
        self.u32(items.len() as u32);
        for (k, v) in items { self.str(k); self.u64(v); }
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
        && a.bands.len() == b.bands.len() && a.bands.iter().zip(&b.bands).all(|(&x, &y)| f32_eq_safe(x, y))
}

fn diff_ts_collection<T: PartialEq>(
    prev: &[T], next: &[T], id_of: impl Fn(&T) -> &str,
    added_at: &mut HashMap<String, u64>, deleted: &mut HashMap<String, u64>, now_ms: u64,
) {
    let prev_map: HashMap<&str, &T> = prev.iter().map(|x| (id_of(x), x)).collect();
    let next_ids: HashSet<&str> = next.iter().map(&id_of).collect();
    for &id in prev_map.keys() {
        if !next_ids.contains(id) { deleted.insert(id.into(), now_ms); added_at.remove(id); }
    }
    for x in next {
        let id = id_of(x);
        if prev_map.get(id).map(|o| *o != x).unwrap_or(true) {
            let prev_del = deleted.remove(id).unwrap_or(0);
            added_at.insert(id.into(), now_ms.max(prev_del.saturating_add(1)));
        }
    }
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
            plugins: state.plugins.clone(), user_profile,
            section_timestamps: SectionTimestamps {
                theme: now_ms, shader: now_ms, appearance: now_ms, eq: now_ms, lyrics_chords: now_ms,
                playback_prefs: now_ms, statsfm: now_ms, accounts: now_ms, recent_searches: now_ms,
                plugins: now_ms, user_profile: now_ms,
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
            recent_searches: self.recent_searches.clone(), plugins: self.plugins.clone(), user_profile,
        }
    }

    pub fn content_hash(&self) -> String {
        let mut h = BufSha256(Sha256::new());
        h.u32(self.schema_version); h.str(&self.theme_id); h.shader(&self.shader);
        h.str(&self.appearance.material); h.f32(self.appearance.glass_clarity); h.f32(self.appearance.specular_sheen);
        for s in [&self.appearance.corner_scale, &self.appearance.density, &self.appearance.beat_motion, &self.appearance.custom_accent] { h.str(s); }
        h.custom_themes(&self.appearance.custom_themes);
        h.eq(&self.eq); h.lyrics_chords(&self.lyrics_chords);
        h.u32(self.shuffle as u32); h.str(&self.repeat);
        for s in [&self.statsfm_handle, &self.statsfm_token, &self.accounts.soundcloud_handle, &self.accounts.soundcloud_token,
            &self.accounts.soundcloud_client_id, &self.accounts.spotify_token, &self.accounts.youtube_cookie,
            &self.accounts.youtube_po_token, &self.accounts.invidious_instance, &self.accounts.audius_handle,
            &self.accounts.jamendo_client_id, &self.accounts.listenbrainz_user] { h.str(s); }
        h.u64(self.accounts.provider_order.len() as u64); for p in &self.accounts.provider_order { h.str(p); }
        h.u64(self.accounts.disabled_providers.len() as u64); for p in &self.accounts.disabled_providers { h.str(p); }
        h.u32(self.accounts.auto_radio as u32);
        h.u64(self.favorites.len() as u64); for t in &self.favorites { h.track(t); }
        h.ts_map(&self.favorite_added_at);
        h.playlists(&self.playlists);
        h.ts_map(&self.custom_theme_updated_at);
        h.u64(self.recent_searches.len() as u64); for r in &self.recent_searches { h.str(r); }
        h.plugins(&self.plugins); h.user_profile(&self.user_profile);
        let st = &self.section_timestamps;
        for v in [st.theme, st.shader, st.appearance, st.eq, st.lyrics_chords, st.playback_prefs, st.statsfm, st.accounts, st.recent_searches, st.plugins, st.user_profile] { h.u64(v); }
        h.ts_map(&self.tombstones.deleted_favorite_ids);
        h.ts_map(&self.tombstones.deleted_playlist_ids);
        h.ts_map(&self.tombstones.deleted_custom_theme_ids);
        bytes_to_hex(&h.0.finalize())
    }

    pub fn has_local_diff(&self, next: &PersistedState) -> bool {
        self.theme_id != next.theme_id || !shader_eq_safe(&self.shader, &next.shader)
            || !self.appearance.eq_appearance(&next.appearance) || !eq_eq_safe(&self.eq, &next.eq)
            || self.lyrics_chords != next.lyrics_chords || self.shuffle != next.shuffle
            || self.repeat != next.repeat || self.statsfm_handle != next.statsfm_handle
            || self.statsfm_token != next.statsfm_token || self.accounts != next.accounts
            || self.recent_searches != next.recent_searches || self.plugins != next.plugins
            || self.favorites != next.favorites || self.playlists != next.playlists
            || if next.user_profile.is_sanitized() { self.user_profile != next.user_profile }
               else { let mut c = next.user_profile.clone(); c.sanitize(); self.user_profile != c }
    }

    pub fn apply_local_mutation_in_place(&mut self, next: &PersistedState, now_ms: u64) -> bool {
        if !self.has_local_diff(next) { return false; }
        let now_ms = now_ms.max(self.updated_at_ms.saturating_add(1));
        macro_rules! sync_f { ($cond:expr, $ts:ident, $body:block) => { if $cond { $body; self.section_timestamps.$ts = now_ms; } }; }
        sync_f!(self.theme_id != next.theme_id, theme, { self.theme_id = next.theme_id.clone(); });
        sync_f!(!shader_eq_safe(&self.shader, &next.shader), shader, { self.shader = next.shader.clone(); });
        if !self.appearance.eq_appearance(&next.appearance) {
            diff_ts_collection(&self.appearance.custom_themes, &next.appearance.custom_themes, |c| &c.id,
                &mut self.custom_theme_updated_at, &mut self.tombstones.deleted_custom_theme_ids, now_ms);
            if !self.appearance.scalar_eq(&next.appearance) { self.section_timestamps.appearance = now_ms; }
            self.appearance = PortableAppearance::from_appearance(&next.appearance);
        }
        sync_f!(!eq_eq_safe(&self.eq, &next.eq), eq, { self.eq = next.eq.clone(); });
        sync_f!(self.lyrics_chords != next.lyrics_chords, lyrics_chords, { self.lyrics_chords = next.lyrics_chords.clone(); });
        sync_f!(self.shuffle != next.shuffle || self.repeat != next.repeat, playback_prefs, { self.shuffle = next.shuffle; self.repeat = next.repeat.clone(); });
        sync_f!(self.statsfm_handle != next.statsfm_handle || self.statsfm_token != next.statsfm_token, statsfm, {
            self.statsfm_handle = next.statsfm_handle.clone(); self.statsfm_token = next.statsfm_token.clone();
        });
        sync_f!(self.accounts != next.accounts, accounts, { self.accounts = next.accounts.clone(); });
        sync_f!(self.recent_searches != next.recent_searches, recent_searches, { self.recent_searches = next.recent_searches.clone(); });
        sync_f!(self.plugins != next.plugins, plugins, { self.plugins = next.plugins.clone(); });
        if next.user_profile.is_sanitized() {
            sync_f!(self.user_profile != next.user_profile, user_profile, { self.user_profile = next.user_profile.clone(); });
        } else {
            let mut clean = next.user_profile.clone(); clean.sanitize();
            sync_f!(self.user_profile != clean, user_profile, { self.user_profile = clean; });
        }
        if self.favorites != next.favorites {
            diff_ts_collection(&self.favorites, &next.favorites, |t| &t.id,
                &mut self.favorite_added_at, &mut self.tombstones.deleted_favorite_ids, now_ms);
            self.favorites = next.favorites.clone();
        }
        if self.playlists != next.playlists {
            let prev_map: HashMap<&str, &Playlist> = self.playlists.iter().map(|p| (p.id.as_str(), p)).collect();
            let next_ids: HashSet<&str> = next.playlists.iter().map(|p| p.id.as_str()).collect();
            for &id in prev_map.keys() { if !next_ids.contains(id) { self.tombstones.deleted_playlist_ids.insert(id.into(), now_ms); } }
            self.playlists = next.playlists.iter().map(|pl| {
                let mut copy = pl.clone();
                let prev = prev_map.get(pl.id.as_str());
                let modified = prev.map(|o| o.name != copy.name || o.source != copy.source || o.artwork_url != copy.artwork_url || o.tracks != copy.tracks).unwrap_or(true);
                if modified {
                    let prev_del = self.tombstones.deleted_playlist_ids.remove(&copy.id).unwrap_or(0);
                    copy.updated_at_ms = now_ms.max(prev_del.saturating_add(1));
                } else if let Some(o) = prev { copy.updated_at_ms = o.updated_at_ms.max(copy.updated_at_ms); }
                copy
            }).collect();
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

fn lww_pick_val<T: Serialize + Clone>(l_ts: u64, l: &T, r_ts: u64, r: &T) -> (u64, T) {
    if l_ts > r_ts { return (l_ts, l.clone()); }
    if r_ts > l_ts { return (r_ts, r.clone()); }
    match (serde_json::to_vec(l), serde_json::to_vec(r)) {
        (Ok(lb), Ok(rb)) if rb > lb => (r_ts, r.clone()),
        (Err(_), Ok(_)) => (r_ts, r.clone()),
        _ => (l_ts, l.clone()),
    }
}

fn merge_lww_set<T: Serialize + Clone>(
    local: &[T], remote: &[T], tombstones: &HashMap<String, u64>,
    id_fn: impl Fn(&T) -> &str, ts_fn: impl Fn(&T, bool) -> u64,
) -> Vec<(T, u64)> {
    let mut by_id: HashMap<String, (T, u64)> = HashMap::new();
    for (items, is_rem) in [(local, false), (remote, true)] {
        for item in items {
            let (id, ts) = (id_fn(item), ts_fn(item, is_rem));
            match by_id.get_mut(id) {
                None => { by_id.insert(id.into(), (item.clone(), ts)); }
                Some((cur, cur_ts)) => { let (wt, wv) = lww_pick_val(*cur_ts, cur, ts, item); *cur = wv; *cur_ts = wt; }
            }
        }
    }
    let mut kept: Vec<(T, u64)> = by_id.into_iter().filter(|(id, (_, add))| {
        let del = tombstones.get(id).copied().unwrap_or(0); del == 0 || *add > del
    }).map(|(_, p)| p).collect();
    kept.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| id_fn(&a.0).cmp(id_fn(&b.0))));
    kept
}

pub fn merge_portable_profiles(local: &PortableProfileV1, remote: &PortableProfileV1, now_ms: u64) -> PortableProfileV1 {
    let mut tombstones = ProfileTombstones {
        deleted_favorite_ids: merge_ts_map(&local.tombstones.deleted_favorite_ids, &remote.tombstones.deleted_favorite_ids),
        deleted_playlist_ids: merge_ts_map(&local.tombstones.deleted_playlist_ids, &remote.tombstones.deleted_playlist_ids),
        deleted_custom_theme_ids: merge_ts_map(&local.tombstones.deleted_custom_theme_ids, &remote.tombstones.deleted_custom_theme_ids),
    };
    prune_tombstones(&mut tombstones, now_ms);

    let fav_pairs = merge_lww_set(&local.favorites, &remote.favorites, &tombstones.deleted_favorite_ids, |t| &t.id,
        |t, rem| { let s = if rem { remote } else { local }; s.favorite_added_at.get(&t.id).copied().unwrap_or(s.updated_at_ms) });
    let favorite_added_at = fav_pairs.iter().map(|(t, ts)| (t.id.clone(), *ts)).collect();
    let favorites = fav_pairs.into_iter().map(|(t, _)| t).collect();

    let pl_pairs = merge_lww_set(&local.playlists, &remote.playlists, &tombstones.deleted_playlist_ids, |p| &p.id,
        |p, rem| if p.updated_at_ms > 0 { p.updated_at_ms } else if rem { remote.updated_at_ms } else { local.updated_at_ms });
    let playlists = pl_pairs.into_iter().map(|(mut p, ts)| { p.updated_at_ms = ts; p }).collect();

    let ct_pairs = merge_lww_set(&local.appearance.custom_themes, &remote.appearance.custom_themes, &tombstones.deleted_custom_theme_ids, |c| &c.id,
        |c, rem| { let s = if rem { remote } else { local }; s.custom_theme_updated_at.get(&c.id).copied().unwrap_or(s.updated_at_ms) });
    let custom_theme_updated_at = ct_pairs.iter().map(|(c, ts)| (c.id.clone(), *ts)).collect();
    let merged_cts: Vec<CustomThemePreset> = ct_pairs.into_iter().map(|(c, _)| c).collect();

    let (lt, rt) = (&local.section_timestamps, &remote.section_timestamps);
    let (ts_theme, theme_id) = lww_pick_val(lt.theme, &local.theme_id, rt.theme, &remote.theme_id);
    let (ts_shader, shader) = lww_pick_val(lt.shader, &local.shader, rt.shader, &remote.shader);
    let (mut la, mut ra) = (local.appearance.clone(), remote.appearance.clone());
    la.custom_themes.clear(); ra.custom_themes.clear();
    let (ts_app, mut appearance) = lww_pick_val(lt.appearance, &la, rt.appearance, &ra);
    appearance.custom_themes = merged_cts;
    let (ts_eq, eq) = lww_pick_val(lt.eq, &local.eq, rt.eq, &remote.eq);
    let (ts_chords, lyrics_chords) = lww_pick_val(lt.lyrics_chords, &local.lyrics_chords, rt.lyrics_chords, &remote.lyrics_chords);
    let (ts_pb, (shuffle, repeat)) = lww_pick_val(lt.playback_prefs, &(local.shuffle, local.repeat.clone()), rt.playback_prefs, &(remote.shuffle, remote.repeat.clone()));
    let (ts_sfm, (statsfm_handle, statsfm_token)) = lww_pick_val(lt.statsfm, &(local.statsfm_handle.clone(), local.statsfm_token.clone()), rt.statsfm, &(remote.statsfm_handle.clone(), remote.statsfm_token.clone()));
    let (ts_acc, accounts) = lww_pick_val(lt.accounts, &local.accounts, rt.accounts, &remote.accounts);
    let (ts_srch, recent_searches) = lww_pick_val(lt.recent_searches, &local.recent_searches, rt.recent_searches, &remote.recent_searches);
    let (ts_plug, plugins) = lww_pick_val(lt.plugins, &local.plugins, rt.plugins, &remote.plugins);
    let (ts_prof, mut user_profile) = lww_pick_val(lt.user_profile, &local.user_profile, rt.user_profile, &remote.user_profile);
    user_profile.sanitize();

    PortableProfileV1 {
        schema_version: 1, updated_at_ms: local.updated_at_ms.max(remote.updated_at_ms),
        theme_id, shader, appearance, eq, lyrics_chords, shuffle, repeat,
        statsfm_handle, statsfm_token, accounts, favorites, favorite_added_at,
        playlists, custom_theme_updated_at, recent_searches, plugins, user_profile,
        section_timestamps: SectionTimestamps {
            theme: ts_theme, shader: ts_shader, appearance: ts_app, eq: ts_eq, lyrics_chords: ts_chords,
            playback_prefs: ts_pb, statsfm: ts_sfm, accounts: ts_acc, recent_searches: ts_srch, plugins: ts_plug, user_profile: ts_prof,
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
struct SyncConfigFile { #[serde(skip_serializing_if = "Option::is_none")] sync_mode: Option<SyncMode>, sync_server_url: String }

#[derive(Clone)]
struct ActiveAccountSession {
    session_id: u64, username: String, account_id: String, kdf_salt: [u8; 16], kdf_params: KdfParams,
    vault_key: Zeroizing<[u8; 32]>, session_token: Zeroizing<String>, session_token_server_url: String,
    expires_at: String, remember_device: bool, revision: u64, last_synced_at: Option<String>,
    pending_sync: bool, last_sync_error: Option<String>, profile: PortableProfileV1, content_hash: String,
}

pub struct AccountManager {
    data_dir: PathBuf, accounts_dir: PathBuf,
    sync_config: RwLock<ResolvedSyncConfig>, active: RwLock<Option<ActiveAccountSession>>,
    sync_lock: AsyncMutex<()>, vault_io_lock: StdMutex<u64>,
    last_session_file_sha: StdMutex<Option<[u8; 32]>>, edit_gen: AtomicU64, next_session_id: AtomicU64,
}

async fn derive_keys_async(username: &str, password: &str, salt: [u8; 16], kdf: KdfParams) -> Result<DerivedKeys, String> {
    let (u, p) = (username.to_string(), Zeroizing::new(password.to_string()));
    tokio::task::spawn_blocking(move || derive_keys(&u, &p, &salt, &kdf)).await.map_err(|e| format!("Key derivation task failed: {e}"))?
}

fn seal_profile(vk: &[u8; 32], user: &str, rev: u64, prof: &PortableProfileV1) -> Result<(String, String), String> {
    let plain = Zeroizing::new(serde_json::to_vec(prof).map_err(|e| format!("Failed serializing vault: {e}"))?);
    seal_vault_bytes(vk, user, rev, &plain)
}

fn open_profile(vk: &[u8; 32], user: &str, rev: u64, v: &EncryptedVaultWire) -> Result<PortableProfileV1, String> {
    let plain = Zeroizing::new(open_vault_bytes(vk, user, rev, &v.nonce_b64, &v.ciphertext_b64)?);
    serde_json::from_slice(&plain).map_err(|e| format!("Corrupt decrypted profile: {e}"))
}

fn json_str(v: &Value, k: &str) -> String { v.get(k).and_then(|x| x.as_str()).unwrap_or("").into() }
fn decode_salt(b64: &str) -> Result<[u8; 16], String> { b64url_decode(b64)?.try_into().map_err(|_| "Invalid KDF salt length".into()) }
fn net_err_prefix(url: &str) -> &'static str { if is_cloud_sync_url(url) { "Could not reach Cadence Cloud Sync" } else { "Could not reach sync server" } }
fn tok_srv(tok: &str, url: &str) -> String { if tok.is_empty() { String::new() } else { url.into() } }

struct RemoteRegisterData { account_id: String, session_token: Zeroizing<String>, expires_at: String, revision: u64, updated_at: String }
enum RemoteRegisterError { UsernameTaken, Unavailable(String), Rejected(String) }
struct RemoteLoginData {
    account_id: String, session_token: Zeroizing<String>, expires_at: String,
    kdf_salt: [u8; 16], kdf_params: KdfParams, vault_key: Zeroizing<[u8; 32]>, auth_secret: Zeroizing<[u8; 32]>,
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
            sync_lock: AsyncMutex::new(()), vault_io_lock: StdMutex::new(0),
            last_session_file_sha: StdMutex::new(None), edit_gen: AtomicU64::new(0), next_session_id: AtomicU64::new(1),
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
        let drop_s = || { let _ = fs::remove_file(&sp); };
        let Ok(plain) = open_device_secret(&self.data_dir, &blob).map(Zeroizing::new) else { drop_s(); return; };
        let Ok(sess) = serde_json::from_slice::<SealedSessionPayload>(&plain) else { drop_s(); return; };
        let Ok(vk_arr) = b64url_decode(&sess.vault_key_b64).ok().and_then(|v| <[u8; 32]>::try_from(v).ok()).ok_or(()) else { drop_s(); return; };
        let vk = Zeroizing::new(vk_arr);
        let raw_env = match fs::read_to_string(self.vault_path(&sess.username)) {
            Ok(s) => s,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => { drop_s(); return; }
            Err(_) => return,
        };
        let Ok(env) = serde_json::from_str::<LocalVaultEnvelope>(&raw_env) else { drop_s(); return; };
        let Ok(salt) = decode_salt(&env.kdf_salt_b64) else { drop_s(); return; };
        let Ok(profile) = open_profile(&vk, &env.username, env.revision, &env.vault) else { drop_s(); return; };
        if !had_cfg && !sess.sync_server_url.trim().is_empty() {
            if let Ok(clean) = validate_sync_server_url(&sess.sync_server_url) {
                if !clean.is_empty() && !is_cloud_sync_url(&clean) {
                    if let Ok(mut g) = self.sync_config.write() { *g = ResolvedSyncConfig::custom(clean); }
                }
            }
        }
        let current_eff = self.get_sync_server_url();
        let saved_url = validate_sync_server_url(&sess.sync_server_url).unwrap_or_default();
        let (tok, tok_url, exp) = if !current_eff.is_empty() && !sess.session_token.is_empty() && saved_url == current_eff {
            (sess.session_token, saved_url, sess.expires_at)
        } else { (String::new(), String::new(), String::new()) };
        let hash = profile.content_hash();
        let sid = self.alloc_session_id();
        let is_local = env.account_id.starts_with("local-");
        if let Ok(mut g) = self.active.write() {
            *g = Some(ActiveAccountSession {
                session_id: sid, username: env.username, account_id: env.account_id, kdf_salt: salt, kdf_params: env.kdf_params,
                vault_key: vk, session_token: Zeroizing::new(tok), session_token_server_url: tok_url, expires_at: exp,
                remember_device: true, revision: env.revision, last_synced_at: (!env.pending_sync && !is_local).then_some(env.updated_at),
                pending_sync: env.pending_sync, last_sync_error: None, profile, content_hash: hash,
            });
        }
    }

    pub fn is_signed_in(&self) -> bool { self.active.read().map(|g| g.is_some()).unwrap_or(false) }
    fn get_sync_config(&self) -> ResolvedSyncConfig { self.sync_config.read().map(|g| g.clone()).unwrap_or_else(|_| ResolvedSyncConfig::cloud()) }
    pub fn get_sync_server_url(&self) -> String { self.get_sync_config().effective_url }

    fn build_sync_config(mode: SyncMode, custom_url: Option<&str>) -> Result<ResolvedSyncConfig, String> {
        match mode {
            SyncMode::Cloud => Ok(ResolvedSyncConfig::cloud()),
            SyncMode::Local => Ok(ResolvedSyncConfig::local()),
            SyncMode::Custom => {
                let valid = validate_sync_server_url(custom_url.unwrap_or(""))?;
                if valid.is_empty() { return Err("Enter a custom sync server URL (https://...) or switch to Cadence Cloud.".into()); }
                Ok(ResolvedSyncConfig::custom(valid))
            }
        }
    }

    fn write_sync_config_file(&self, cfg: &ResolvedSyncConfig) -> Result<(), String> {
        let bytes = serde_json::to_vec_pretty(&SyncConfigFile { sync_mode: Some(cfg.mode), sync_server_url: cfg.custom_url.clone() })
            .map_err(|e| format!("Failed serializing sync config: {e}"))?;
        write_atomic_bytes(&self.sync_config_path(), &bytes)
    }

    pub fn set_sync_config(&self, mode: SyncMode, custom_url: Option<&str>) -> Result<AccountStatus, String> {
        let next = Self::build_sync_config(mode, custom_url)?;
        self.write_sync_config_file(&next)?;
        let prev_eff = {
            let mut g = self.sync_config.write().map_err(|_| "Sync config lock poisoned".to_string())?;
            let prev = g.effective_url.clone(); *g = next.clone(); prev
        };
        let url_changed = prev_eff != next.effective_url;
        let maybe_persist = {
            let mut g = self.active.write().map_err(|_| "Account lock poisoned".to_string())?;
            g.as_mut().and_then(|s| if url_changed {
                s.session_token = Zeroizing::new(String::new()); s.session_token_server_url.clear();
                s.expires_at.clear(); s.last_sync_error = None;
                if !next.effective_url.is_empty() { s.pending_sync = true; }
                Some(s.clone())
            } else { if next.mode == SyncMode::Local { s.last_sync_error = None; } None })
        };
        if let Some(snap) = maybe_persist {
            let _io = self.vault_io_lock.lock().map_err(|_| "Vault I/O lock poisoned".to_string())?;
            if let Err(e) = self.persist_session_envelope_checked(&snap) {
                self.remove_session_file();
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
            return Ok(Some(Self::build_sync_config(SyncMode::parse(m)?, url_ov)?));
        }
        if let Some(u) = url_ov {
            let valid = validate_sync_server_url(u)?;
            return Ok(Some(if valid.is_empty() { ResolvedSyncConfig::local() }
                else if is_cloud_sync_url(&valid) { ResolvedSyncConfig::cloud() }
                else { ResolvedSyncConfig::custom(valid) }));
        }
        Ok(None)
    }

    fn commit_resolved_sync_config(&self, next: ResolvedSyncConfig) -> Result<(), String> {
        self.write_sync_config_file(&next)?;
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
                let sync_state = if !has_remote || needs_cloud_link { "local_only" }
                    else if offline_cloud || s.last_sync_error.is_some() { "offline" }
                    else if s.pending_sync { "pending" } else { "synced" };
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
        let fail = |url: String, zk: bool, message: String| SyncServerHealth { ok: false, storage_configured: false, zero_knowledge: zk, url, message };
        let target_url = match override_url.map(str::trim).filter(|u| !u.is_empty()) {
            Some(raw) => match validate_sync_server_url(raw) { Ok(u) => u, Err(m) => return fail(raw.into(), true, m) },
            None => self.get_sync_server_url(),
        };
        if target_url.is_empty() { return fail(String::new(), true, "This Device Only — cloud sync is disabled.".into()); }
        let resp = match port.request("GET", format!("{target_url}/v1/health"), None, None, None, HEALTH_HTTP_TIMEOUT).await {
            Ok(r) => r, Err(e) => return fail(target_url, true, format!("Could not reach sync server: {e}")),
        };
        if !resp.is_json { return fail(target_url, false, format!("Sync server returned non-JSON health response (HTTP {}).", resp.status)); }
        let b = |k, def| resp.body.get(k).and_then(|v| v.as_bool()).unwrap_or(def);
        let (ok, zero_knowledge) = (resp.status == 200 && b("ok", false), b("zeroKnowledge", false));
        let (storage_configured, pepper_configured) = (b("storageConfigured", ok), b("pepperConfigured", true));
        let ready = ok && storage_configured && pepper_configured;
        let message = if ready {
            if is_cloud_sync_url(&target_url) { "Cadence Cloud Sync is online and ready.".into() }
            else { "Connected · Zero-knowledge sync server is ready.".into() }
        } else if ok && !storage_configured { "Sync server reachable, but cloud database storage is not configured yet.".into() }
        else if ok && !pepper_configured { "Sync server reachable, but CADENCE_AUTH_PEPPER is not configured on the server.".into() }
        else { format!("Sync server health check failed (HTTP {}).", resp.status) };
        SyncServerHealth { ok: ready, storage_configured, zero_knowledge, url: target_url, message }
    }

    pub fn hydrate_initial_state(&self, guest: &PersistedState) -> PersistedState {
        self.active.read().ok().and_then(|g| g.as_ref().map(|s| s.profile.apply_to_device_state(guest))).unwrap_or_else(|| guest.clone())
    }

    fn remove_session_file(&self) {
        let _ = fs::remove_file(self.session_path());
        if let Ok(mut g) = self.last_session_file_sha.lock() { *g = None; }
    }

    fn persist_session_envelope(&self, sess: &ActiveAccountSession) -> Result<(), String> {
        let (nonce_b64, ciphertext_b64) = seal_profile(&sess.vault_key, &sess.username, sess.revision, &sess.profile)?;
        let env = LocalVaultEnvelope {
            format_version: 1, username: sess.username.clone(), account_id: sess.account_id.clone(),
            kdf_salt_b64: b64url_encode(&sess.kdf_salt), kdf_params: sess.kdf_params.clone(),
            revision: sess.revision, updated_at: now_iso_utc(), pending_sync: sess.pending_sync,
            vault: EncryptedVaultWire { nonce_b64, ciphertext_b64, content_hash: sess.content_hash.clone() },
        };
        write_atomic_bytes(&self.vault_path(&sess.username), &serde_json::to_vec(&env).map_err(|e| format!("Failed serializing vault: {e}"))?)?;
        if sess.remember_device {
            let payload = SealedSessionPayload {
                username: sess.username.clone(), account_id: sess.account_id.clone(),
                vault_key_b64: b64url_encode(&*sess.vault_key), session_token: sess.session_token.to_string(),
                expires_at: sess.expires_at.clone(), sync_server_url: sess.session_token_server_url.clone(),
            };
            let sess_json = Zeroizing::new(serde_json::to_vec(&payload).map_err(|e| format!("Failed serializing session: {e}"))?);
            let session_path = self.session_path();
            let sess_sha: [u8; 32] = Sha256::digest(sess_json.as_slice()).into();
            let stored = self.last_session_file_sha.lock().ok().and_then(|g| g.map(|p| p == sess_sha)).unwrap_or(false) && session_path.is_file();
            if !stored {
                write_atomic_bytes(&session_path, &seal_device_secret(&self.data_dir, &sess_json)?)?;
                if let Ok(mut g) = self.last_session_file_sha.lock() { *g = Some(sess_sha); }
            }
        } else { self.remove_session_file(); }
        Ok(())
    }

    fn persist_session_envelope_checked(&self, sess: &ActiveAccountSession) -> Result<(), String> {
        if !self.active.read().ok().and_then(|g| g.as_ref().map(|s| s.session_id == sess.session_id)).unwrap_or(false) { return Ok(()); }
        self.persist_session_envelope(sess)
    }

    pub fn record_signed_in_save_with_seq_and_session(&self, seq: u64, expected_sid: u64, next: &PersistedState) -> Result<bool, String> {
        let mut io_seq = self.vault_io_lock.lock().map_err(|_| "Vault I/O lock poisoned".to_string())?;
        if seq != 0 && seq < *io_seq { return Ok(false); }
        let snapshot = {
            let mut g = self.active.write().map_err(|_| "Account lock poisoned".to_string())?;
            let Some(sess) = g.as_mut() else { return Ok(false); };
            if expected_sid != 0 && sess.session_id != expected_sid { return Ok(false); }
            if !sess.profile.apply_local_mutation_in_place(next, now_epoch_ms()) {
                if seq != 0 { *io_seq = seq; } return Ok(false);
            }
            let next_hash = sess.profile.content_hash();
            if next_hash == sess.content_hash { if seq != 0 { *io_seq = seq; } return Ok(false); }
            sess.content_hash = next_hash; sess.pending_sync = true;
            self.edit_gen.fetch_add(1, Ordering::SeqCst);
            sess.clone()
        };
        self.persist_session_envelope_checked(&snapshot)?;
        if seq != 0 { *io_seq = seq; }
        Ok(true)
    }

    pub fn record_signed_in_save_with_seq(&self, seq: u64, next: &PersistedState) -> Result<bool, String> { self.record_signed_in_save_with_seq_and_session(seq, 0, next) }
    pub fn record_signed_in_save(&self, next: &PersistedState) -> Result<bool, String> { self.record_signed_in_save_with_seq(0, next) }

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
        let (code, val) = (resp.status, resp.body);
        if code == 409 { return Err(RemoteRegisterError::UsernameTaken); }
        if code >= 500 || code == 429 { return Err(RemoteRegisterError::Unavailable(format_sync_http_error(code, &val, is_cloud, "Sync server temporarily unavailable"))); }
        if code != 201 && code != 200 { return Err(RemoteRegisterError::Rejected(format_sync_http_error(code, &val, is_cloud, "Account registration failed"))); }
        Ok(RemoteRegisterData {
            account_id: json_str(&val, "accountId"), session_token: Zeroizing::new(json_str(&val, "sessionToken")),
            expires_at: json_str(&val, "expiresAt"), revision: val.get("revision").and_then(|v| v.as_u64()).unwrap_or(1),
            updated_at: val.get("updatedAt").and_then(|v| v.as_str()).map(str::to_string).unwrap_or_else(now_iso_utc),
        })
    }

    pub async fn register(&self, client: &Client, raw_u: &str, pw: &str, guest: &PersistedState, inc: bool, rem: bool, m_ov: Option<&str>, u_ov: Option<&str>) -> Result<AccountAuthResponse, String> {
        self.register_with_port(&ReqwestVaultSync::new(client.clone()), raw_u, pw, guest, inc, rem, m_ov, u_ov).await
    }

    pub async fn register_with_port(&self, port: &dyn VaultSyncPort, raw_u: &str, pw: &str, guest: &PersistedState, inc: bool, rem: bool, m_ov: Option<&str>, u_ov: Option<&str>) -> Result<AccountAuthResponse, String> {
        let username = normalize_username(raw_u)?;
        validate_new_password(&username, pw)?;
        let _sync_guard = self.sync_lock.lock().await;
        let override_cfg = self.resolve_sync_override(m_ov, u_ov)?;
        let server_url = override_cfg.as_ref().map(|c| c.effective_url.clone()).unwrap_or_else(|| self.get_sync_server_url());
        let empty = PersistedState::default();
        let initial_profile = PortableProfileV1::from_persisted(if inc { guest } else { &empty }, now_epoch_ms());
        let content_hash = initial_profile.content_hash();
        let (salt, kdf_params) = (random_salt_16(), KdfParams::default());
        let keys = derive_keys_async(&username, pw, salt, kdf_params.clone()).await?;
        let (nonce_b64, ciphertext_b64) = seal_profile(&keys.vault_key, &username, 1, &initial_profile)?;

        if self.vault_path(&username).exists() {
            return Err((if !server_url.is_empty() {
                "An account with this username already exists locally on this device. Sign in to connect it to cloud sync instead of overwriting it."
            } else { "An account with this username already exists on this device." }).into());
        }
        let (account_id, session_token, expires_at, revision, pending_sync, synced_at) = if !server_url.is_empty() {
            match self.register_remote_vault(port, &server_url, &username, &salt, &kdf_params, &keys.auth_secret, &nonce_b64, &ciphertext_b64, &content_hash).await {
                Ok(r) => (r.account_id, r.session_token.to_string(), r.expires_at, r.revision, false, Some(r.updated_at)),
                Err(RemoteRegisterError::UsernameTaken) => return Err("That username is already taken".into()),
                Err(RemoteRegisterError::Unavailable(m) | RemoteRegisterError::Rejected(m)) => return Err(m),
            }
        } else {
            (format!("local-{}", &sha256_hex(username.as_bytes())[..16]), String::new(), String::new(), 1, true, None)
        };

        let next_state = initial_profile.apply_to_device_state(guest);
        let token_srv = tok_srv(&session_token, &server_url);
        let sess = ActiveAccountSession {
            session_id: self.alloc_session_id(), username, account_id, kdf_salt: salt, kdf_params, vault_key: keys.vault_key,
            session_token: Zeroizing::new(session_token), session_token_server_url: token_srv, expires_at,
            remember_device: rem, revision, last_synced_at: synced_at, pending_sync, last_sync_error: None, profile: initial_profile, content_hash,
        };
        {
            let _io = self.vault_io_lock.lock().map_err(|_| "Vault I/O lock poisoned".to_string())?;
            if let Some(cfg) = override_cfg { self.commit_resolved_sync_config(cfg)?; }
            self.persist_session_envelope(&sess)?;
            *self.active.write().map_err(|_| "Account lock poisoned".to_string())? = Some(sess);
        }
        Ok(AccountAuthResponse { status: self.status(), state: next_state })
    }

    pub async fn sign_in(&self, client: &Client, raw_u: &str, pw: &str, guest: &PersistedState, merge: bool, rem: bool, m_ov: Option<&str>, u_ov: Option<&str>) -> Result<AccountAuthResponse, String> {
        self.sign_in_with_port(&ReqwestVaultSync::new(client.clone()), raw_u, pw, guest, merge, rem, m_ov, u_ov).await
    }

    pub async fn sign_in_with_port(&self, port: &dyn VaultSyncPort, raw_u: &str, pw: &str, guest: &PersistedState, merge: bool, rem: bool, m_ov: Option<&str>, u_ov: Option<&str>) -> Result<AccountAuthResponse, String> {
        let username = normalize_username(raw_u)?;
        validate_password(pw)?;
        let sync_guard = self.sync_lock.lock().await;
        let override_cfg = self.resolve_sync_override(m_ov, u_ov)?;
        let server_url = override_cfg.as_ref().map(|c| c.effective_url.clone()).unwrap_or_else(|| self.get_sync_server_url());
        let local_env: Option<LocalVaultEnvelope> = fs::read_to_string(self.vault_path(&username)).ok().and_then(|r| serde_json::from_str(&r).ok());
        let remote_attempt = if !server_url.is_empty() { Some(self.sign_in_remote(port, &server_url, &username, pw).await) } else { None };
        let (now_ms, sid) = (now_epoch_ms(), self.alloc_session_id());

        let sess = match remote_attempt {
            Some(Ok(remote)) => {
                let (mut profile, mut needs_push) = (remote.profile, false);
                if let Some(ref env) = local_env.as_ref().filter(|e| e.pending_sync) {
                    let opened_local = match open_profile(&remote.vault_key, &username, env.revision, &env.vault) {
                        Ok(p) => Some(p),
                        Err(_) => match decode_salt(&env.kdf_salt_b64) {
                            Ok(ls) => derive_keys_async(&username, pw, ls, env.kdf_params.clone()).await.ok()
                                .and_then(|lk| open_profile(&lk.vault_key, &username, env.revision, &env.vault).ok()),
                            Err(_) => None,
                        },
                    };
                    if let Some(lp) = opened_local { profile = merge_portable_profiles(&lp, &profile, now_ms); needs_push = true; }
                    else { let orig = self.vault_path(&username); let _ = fs::copy(&orig, orig.with_extension("cvlt.bak")); }
                }
                if merge { profile = merge_portable_profiles(&PortableProfileV1::from_guest_merge(guest, now_ms), &profile, now_ms); needs_push = true; }
                let hash = profile.content_hash();
                let tsrv = tok_srv(&remote.session_token, &server_url);
                ActiveAccountSession {
                    session_id: sid, username: username.clone(), account_id: remote.account_id, kdf_salt: remote.kdf_salt,
                    kdf_params: remote.kdf_params, vault_key: remote.vault_key, session_token: remote.session_token,
                    session_token_server_url: tsrv, expires_at: remote.expires_at, remember_device: rem, revision: remote.revision,
                    last_synced_at: Some(remote.updated_at), pending_sync: needs_push && hash != remote.remote_content_hash,
                    last_sync_error: None, profile, content_hash: hash,
                }
            }
            Some(Err(RemoteSignInError::Auth(msg))) => {
                let Some(env) = local_env.filter(|e| e.account_id.starts_with("local-")) else { return Err(msg); };
                let Ok((mut unlocked, auth_secret)) = self.unlock_local_envelope(sid, env, &username, pw, guest, merge, rem, None).await else { return Err(msg); };
                let (nb, cb) = seal_profile(&unlocked.vault_key, &username, 1, &unlocked.profile)?;
                match self.register_remote_vault(port, &server_url, &username, &unlocked.kdf_salt, &unlocked.kdf_params, &auth_secret, &nb, &cb, &unlocked.content_hash).await {
                    Ok(reg) => {
                        unlocked.account_id = reg.account_id; unlocked.session_token_server_url = tok_srv(&reg.session_token, &server_url);
                        unlocked.session_token = reg.session_token; unlocked.expires_at = reg.expires_at; unlocked.revision = reg.revision;
                        unlocked.pending_sync = false; unlocked.last_synced_at = Some(reg.updated_at); unlocked.last_sync_error = None; unlocked
                    }
                    Err(RemoteRegisterError::Unavailable(e)) => { unlocked.pending_sync = true; unlocked.last_sync_error = Some(e); unlocked }
                    Err(RemoteRegisterError::UsernameTaken) => return Err(format!("@{username} is already registered on this sync server with a different password.")),
                    Err(RemoteRegisterError::Rejected(e)) => return Err(e),
                }
            }
            Some(Err(RemoteSignInError::Network(net_err))) => {
                let Some(env) = local_env else { return Err(net_err); };
                self.unlock_local_envelope(sid, env, &username, pw, guest, merge, rem, Some(net_err)).await?.0
            }
            None => {
                let Some(env) = local_env else {
                    return Err("No local account found for that username. Switch Sync Mode to Cadence Cloud in Advanced to sign in from another device, or create an account.".into());
                };
                self.unlock_local_envelope(sid, env, &username, pw, guest, merge, rem, None).await?.0
            }
        };

        let need_push = sess.pending_sync && !server_url.is_empty() && !sess.session_token.is_empty() && sess.session_token_server_url == server_url;
        let next_state = sess.profile.apply_to_device_state(guest);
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

    pub async fn connect_active_account_to_sync(&self, client: &Client, pw: &str, cur_dev: &PersistedState) -> Result<AccountAuthResponse, String> {
        self.connect_active_account_to_sync_with_port(&ReqwestVaultSync::new(client.clone()), pw, cur_dev).await
    }

    pub async fn connect_active_account_to_sync_with_port(&self, port: &dyn VaultSyncPort, pw: &str, cur_dev: &PersistedState) -> Result<AccountAuthResponse, String> {
        validate_password(pw)?;
        let sync_guard = self.sync_lock.lock().await;
        let server_url = self.get_sync_server_url();
        if server_url.is_empty() { return Err("Switch Sync Mode to Cadence Cloud or a Custom Server first.".into()); }
        let (sid, username, salt, kdf_params, active_vk) = {
            let g = self.active.read().map_err(|_| "Account lock poisoned".to_string())?;
            let s = g.as_ref().ok_or("Sign in to connect your account to sync.")?;
            (s.session_id, s.username.clone(), s.kdf_salt, s.kdf_params.clone(), Zeroizing::new(*s.vault_key))
        };
        let keys = derive_keys_async(&username, pw, salt, kdf_params.clone()).await?;
        if *keys.vault_key != *active_vk { return Err("Incorrect password.".into()); }
        let (local_prof, local_hash) = {
            let g = self.active.read().map_err(|_| "Account lock poisoned".to_string())?;
            let s = g.as_ref().filter(|s| s.session_id == sid && s.username == username).ok_or("Active account changed while connecting sync.")?;
            (s.profile.clone(), s.content_hash.clone())
        };
        let (nb, cb) = seal_profile(&keys.vault_key, &username, 1, &local_prof)?;
        match self.register_remote_vault(port, &server_url, &username, &salt, &kdf_params, &keys.auth_secret, &nb, &cb, &local_hash).await {
            Ok(reg) => {
                let (next_state, snap) = {
                    let mut g = self.active.write().map_err(|_| "Account lock poisoned".to_string())?;
                    let s = g.as_mut().filter(|s| s.session_id == sid).ok_or("Active account changed while connecting sync.")?;
                    s.account_id = reg.account_id; s.session_token_server_url = tok_srv(&reg.session_token, &server_url);
                    s.session_token = reg.session_token; s.expires_at = reg.expires_at; s.revision = reg.revision;
                    s.last_synced_at = Some(reg.updated_at); s.pending_sync = false; s.last_sync_error = None;
                    (s.profile.apply_to_device_state(cur_dev), s.clone())
                };
                let _io = self.vault_io_lock.lock().map_err(|_| "Vault I/O lock poisoned".to_string())?;
                self.persist_session_envelope_checked(&snap)?;
                Ok(AccountAuthResponse { status: self.status(), state: next_state })
            }
            Err(RemoteRegisterError::UsernameTaken) => {
                let remote = match self.sign_in_remote(port, &server_url, &username, pw).await {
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
                    s.vault_key = remote.vault_key; s.session_token_server_url = tok_srv(&remote.session_token, &server_url);
                    s.session_token = remote.session_token; s.expires_at = remote.expires_at; s.revision = remote.revision;
                    s.last_synced_at = Some(remote.updated_at); s.pending_sync = need_push; s.last_sync_error = None;
                    s.profile = merged; s.content_hash = merged_hash;
                    (next_state, s.clone(), need_push)
                };
                { let _io = self.vault_io_lock.lock().map_err(|_| "Vault I/O lock poisoned".to_string())?; self.persist_session_envelope_checked(&snap)?; }
                if need_push {
                    if let Ok(sr) = self.sync_now_locked(&sync_guard, port, &next_state).await {
                        return Ok(AccountAuthResponse { status: sr.status, state: sr.state.unwrap_or(next_state) });
                    }
                }
                Ok(AccountAuthResponse { status: self.status(), state: next_state })
            }
            Err(RemoteRegisterError::Unavailable(m) | RemoteRegisterError::Rejected(m)) => Err(m),
        }
    }

    async fn unlock_local_envelope(
        &self, sid: u64, env: LocalVaultEnvelope, username: &str, pw: &str, guest: &PersistedState,
        merge: bool, rem: bool, offline_err: Option<String>,
    ) -> Result<(ActiveAccountSession, Zeroizing<[u8; 32]>), String> {
        let salt = decode_salt(&env.kdf_salt_b64).map_err(|_| "Corrupt local account salt".to_string())?;
        let keys = derive_keys_async(username, pw, salt, env.kdf_params.clone()).await?;
        let mut profile = open_profile(&keys.vault_key, username, env.revision, &env.vault).map_err(|_| "Invalid username or password".to_string())?;
        let mut pending = env.pending_sync;
        if merge {
            let now = now_epoch_ms();
            profile = merge_portable_profiles(&PortableProfileV1::from_guest_merge(guest, now), &profile, now);
            pending = true;
        }
        let hash = profile.content_hash();
        let last_synced_at = (!env.pending_sync && !env.account_id.starts_with("local-")).then_some(env.updated_at);
        Ok((ActiveAccountSession {
            session_id: sid, username: username.into(), account_id: env.account_id, kdf_salt: salt, kdf_params: env.kdf_params,
            vault_key: keys.vault_key, session_token: Zeroizing::new(String::new()), session_token_server_url: String::new(),
            expires_at: String::new(), remember_device: rem, revision: env.revision, last_synced_at, pending_sync: pending,
            last_sync_error: offline_err, profile, content_hash: hash,
        }, keys.auth_secret))
    }

    async fn sign_in_remote(&self, port: &dyn VaultSyncPort, server_url: &str, username: &str, pw: &str) -> Result<RemoteLoginData, RemoteSignInError> {
        let is_cloud = is_cloud_sync_url(server_url);
        let p_resp = port.request("POST", format!("{server_url}/v1/auth/params"), None, None, Some(json!({ "username": username })), SYNC_HTTP_TIMEOUT).await
            .map_err(|e| RemoteSignInError::Network(format!("{}: {e}", net_err_prefix(server_url))))?;
        if p_resp.status >= 500 || p_resp.status == 429 {
            return Err(RemoteSignInError::Network(format_sync_http_error(p_resp.status, &p_resp.body, is_cloud, "Sync server temporarily unavailable")));
        }
        if p_resp.status != 200 {
            return Err(RemoteSignInError::Auth(format_sync_http_error(p_resp.status, &p_resp.body, is_cloud, "Unable to fetch sign-in parameters")));
        }
        let salt_b64 = p_resp.body.get("kdfSaltB64").and_then(|v| v.as_str()).ok_or_else(|| RemoteSignInError::Network("Missing KDF salt".into()))?;
        let salt = decode_salt(salt_b64).map_err(RemoteSignInError::Network)?;
        let kdf_params: KdfParams = serde_json::from_value(p_resp.body.get("kdfParams").cloned().unwrap_or(Value::Null))
            .map_err(|e| RemoteSignInError::Network(format!("Invalid KDF params: {e}")))?;
        let keys = derive_keys_async(username, pw, salt, kdf_params.clone()).await.map_err(RemoteSignInError::Auth)?;

        let l_resp = port.request("POST", format!("{server_url}/v1/auth/login"), None, None,
            Some(json!({ "username": username, "authSecretB64": b64url_encode(&*keys.auth_secret) })), SYNC_HTTP_TIMEOUT).await
            .map_err(|e| RemoteSignInError::Network(format!("{}: {e}", net_err_prefix(server_url))))?;
        if l_resp.status >= 500 || l_resp.status == 429 {
            return Err(RemoteSignInError::Network(format_sync_http_error(l_resp.status, &l_resp.body, is_cloud, "Sync server temporarily unavailable")));
        }
        if l_resp.status != 200 {
            return Err(RemoteSignInError::Auth(format_sync_http_error(l_resp.status, &l_resp.body, is_cloud, "Invalid username or password")));
        }
        let val = l_resp.body;
        let revision = val.get("revision").and_then(|v| v.as_u64()).unwrap_or(1);
        let updated_at = val.get("updatedAt").and_then(|v| v.as_str()).map(str::to_string).unwrap_or_else(now_iso_utc);
        let vault: EncryptedVaultWire = serde_json::from_value(val.get("vault").cloned().unwrap_or(Value::Null))
            .map_err(|e| RemoteSignInError::Auth(format!("Invalid remote vault: {e}")))?;
        let profile = open_profile(&keys.vault_key, username, revision, &vault).map_err(RemoteSignInError::Auth)?;
        Ok(RemoteLoginData {
            account_id: json_str(&val, "accountId"), session_token: Zeroizing::new(json_str(&val, "sessionToken")),
            expires_at: json_str(&val, "expiresAt"), kdf_salt: salt, kdf_params, vault_key: keys.vault_key,
            auth_secret: keys.auth_secret, revision, updated_at, remote_content_hash: vault.content_hash, profile,
        })
    }

    pub async fn sync_now(&self, client: &Client, cur_dev: &PersistedState) -> Result<SyncResult, String> {
        self.sync_now_with_port(&ReqwestVaultSync::new(client.clone()), cur_dev).await
    }

    pub async fn sync_now_with_port(&self, port: &dyn VaultSyncPort, cur_dev: &PersistedState) -> Result<SyncResult, String> {
        let guard = self.sync_lock.lock().await;
        self.sync_now_locked(&guard, port, cur_dev).await
    }

    async fn sync_now_locked(&self, _g: &tokio::sync::MutexGuard<'_, ()>, port: &dyn VaultSyncPort, cur_dev: &PersistedState) -> Result<SyncResult, String> {
        let noop = || SyncResult { status: self.status(), state: None, changed: false };
        let server_url = self.get_sync_server_url();
        if server_url.is_empty() { return Ok(noop()); }
        let start_gen = self.edit_gen.load(Ordering::SeqCst);
        let (sid, username, vk, tok, mut rev, mut pending_push, mut local_prof, mut local_hash) = {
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
            let resp = match port.request("GET", format!("{server_url}/v1/vault"), Some(tok.to_string()), Some(format!("\"{rev}\"")), None, SYNC_HTTP_TIMEOUT).await {
                Ok(r) => r, Err(e) => { self.set_sync_error(sid, Some(format!("Offline: {e}"))); return Ok(noop()); }
            };
            if resp.status == 304 { self.mark_synced_clean(sid, &username, start_gen, rev, now_iso_utc(), None); return Ok(noop()); }
            if resp.status == 401 { self.set_sync_error(sid, Some("Session expired — sign in again to resume sync".into())); return Err("Session expired — please sign in again.".into()); }
            if resp.status != 200 {
                let msg = format_sync_http_error(resp.status, &resp.body, is_cloud_sync_url(&server_url), &format!("Sync server returned HTTP {}", resp.status));
                self.set_sync_error(sid, Some(msg.clone()));
                return if resp.status >= 500 { Ok(noop()) } else { Err(msg) };
            }
            if !resp.is_json { return Err("Invalid sync response body".into()); }
            let remote_rev = resp.body.get("revision").and_then(|v| v.as_u64()).unwrap_or(rev);
            let remote_upd = resp.body.get("updatedAt").and_then(|v| v.as_str()).map(str::to_string).unwrap_or_else(now_iso_utc);
            let remote_vault: EncryptedVaultWire = serde_json::from_value(resp.body.get("vault").cloned().unwrap_or(Value::Null)).map_err(|e| format!("Invalid remote vault: {e}"))?;
            let remote_prof = open_profile(&vk, &username, remote_rev, &remote_vault)?;
            let merged = merge_portable_profiles(&local_prof, &remote_prof, now_epoch_ms());
            let merged_hash = merged.content_hash();
            if merged_hash == remote_prof.content_hash() || merged_hash == remote_vault.content_hash {
                let (changed, state) = match self.commit_synced_profile(sid, &username, start_gen, remote_rev, remote_upd, merged, merged_hash, false)? {
                    Some((p, true)) => (true, Some(p.apply_to_device_state(cur_dev))), _ => (false, None),
                };
                return Ok(SyncResult { status: self.status(), changed, state });
            }
            local_prof = merged; local_hash = merged_hash; rev = remote_rev; pending_push = true; merged_from_remote = true;
        }

        if pending_push {
            for _ in 0..3 {
                let target_rev = rev + 1;
                let (nb, cb) = seal_profile(&vk, &username, target_rev, &local_prof)?;
                let body = json!({ "baseRevision": rev, "vault": { "nonceB64": nb, "ciphertextB64": cb, "contentHash": local_hash } });
                let resp = match port.request("PUT", format!("{server_url}/v1/vault"), Some(tok.to_string()), None, Some(body), SYNC_HTTP_TIMEOUT).await {
                    Ok(r) => r, Err(e) => { self.set_sync_error(sid, Some(format!("Offline: {e}"))); return Ok(noop()); }
                };
                match resp.status {
                    200 => {
                        let final_rev = resp.body.get("revision").and_then(|v| v.as_u64()).unwrap_or(target_rev);
                        let upd = resp.body.get("updatedAt").and_then(|v| v.as_str()).map(str::to_string).unwrap_or_else(now_iso_utc);
                        let (changed, state) = match self.commit_synced_profile(sid, &username, start_gen, final_rev, upd, local_prof, local_hash, false)? {
                            Some((p, c)) if merged_from_remote || c => (true, Some(p.apply_to_device_state(cur_dev))), _ => (false, None),
                        };
                        return Ok(SyncResult { status: self.status(), changed, state });
                    }
                    409 => {
                        if !resp.is_json { return Err("Invalid conflict response".into()); }
                        let remote_rev = resp.body.get("revision").and_then(|v| v.as_u64()).unwrap_or(rev + 1);
                        let rv: EncryptedVaultWire = serde_json::from_value(resp.body.get("vault").cloned().unwrap_or(Value::Null)).map_err(|e| format!("Invalid conflict vault: {e}"))?;
                        local_prof = merge_portable_profiles(&local_prof, &open_profile(&vk, &username, remote_rev, &rv)?, now_epoch_ms());
                        local_hash = local_prof.content_hash(); rev = remote_rev; merged_from_remote = true;
                    }
                    401 => { self.set_sync_error(sid, Some("Session expired — sign in again".into())); return Err("Session expired — please sign in again.".into()); }
                    code => {
                        let msg = format_sync_http_error(code, &resp.body, is_cloud_sync_url(&server_url), &format!("Sync push failed with HTTP {code}"));
                        self.set_sync_error(sid, Some(msg.clone()));
                        return if code >= 500 { Ok(noop()) } else { Err(msg) };
                    }
                }
            }
            return Err("Sync conflict persisted after 3 merge attempts; please retry.".into());
        }
        Ok(noop())
    }

    fn set_sync_error(&self, sid: u64, err: Option<String>) {
        if let Ok(mut g) = self.active.write() { if let Some(s) = g.as_mut().filter(|s| s.session_id == sid) { s.last_sync_error = err; } }
    }

    fn mark_synced_clean(&self, sid: u64, user: &str, start_gen: u64, rev: u64, synced_at: String, err: Option<String>) {
        if let Ok(mut g) = self.active.write() {
            if let Some(s) = g.as_mut().filter(|s| s.session_id == sid && s.username == user) {
                s.revision = rev; s.last_synced_at = Some(synced_at); s.last_sync_error = err;
                if self.edit_gen.load(Ordering::SeqCst) == start_gen { s.pending_sync = false; }
            }
        }
    }

    fn commit_synced_profile(&self, sid: u64, user: &str, start_gen: u64, rev: u64, upd: String, profile: PortableProfileV1, hash: String, pending: bool) -> Result<Option<(PortableProfileV1, bool)>, String> {
        let _io = self.vault_io_lock.lock().map_err(|_| "Vault I/O lock poisoned".to_string())?;
        let mut g = self.active.write().map_err(|_| "Account lock poisoned".to_string())?;
        let Some(s) = g.as_mut().filter(|s| s.session_id == sid && s.username == user) else { return Ok(None); };
        let prev_hash = s.content_hash.clone();
        s.revision = rev; s.last_synced_at = Some(upd); s.last_sync_error = None;
        let (final_prof, final_hash, final_pending) = if self.edit_gen.load(Ordering::SeqCst) != start_gen {
            let m = merge_portable_profiles(&s.profile, &profile, now_epoch_ms());
            let mh = m.content_hash();
            let mp = mh != hash || pending;
            (m, mh, mp)
        } else { (profile, hash, pending) };
        let changed = final_hash != prev_hash;
        s.pending_sync = final_pending; s.profile = final_prof.clone(); s.content_hash = final_hash;
        self.persist_session_envelope(s)?;
        Ok(Some((final_prof, changed)))
    }

    pub async fn sign_out(&self, client: &Client, guest: PersistedState) -> Result<AccountAuthResponse, String> {
        self.sign_out_with_port(&ReqwestVaultSync::new(client.clone()), guest).await
    }

    pub async fn sign_out_with_port(&self, port: &dyn VaultSyncPort, guest: PersistedState) -> Result<AccountAuthResponse, String> {
        let _sync_guard = self.sync_lock.lock().await;
        let (tok_opt, tok_url) = {
            let _io = self.vault_io_lock.lock().map_err(|_| "Vault I/O lock poisoned".to_string())?;
            let removed = self.active.write().map_err(|_| "Account lock poisoned".to_string())?.take();
            self.remove_session_file();
            match removed { Some(s) => (Some(s.session_token), s.session_token_server_url), None => (None, String::new()) }
        };
        if let Some(tok) = tok_opt.filter(|t| !tok_url.is_empty() && !t.is_empty()) {
            let _ = port.request("POST", format!("{tok_url}/v1/auth/logout"), Some(tok.to_string()), None, None, Duration::from_secs(3)).await;
        }
        Ok(AccountAuthResponse { status: self.status(), state: guest })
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
        let (old_keys, new_keys) = tokio::try_join!(derive_keys_async(&username, cur_pw, old_salt, old_kdf), derive_keys_async(&username, new_pw, new_salt, new_kdf.clone()))?;
        {
            let g = self.active.read().map_err(|_| "Account lock poisoned".to_string())?;
            let s = g.as_ref().filter(|s| s.session_id == sid).ok_or("Not signed in.")?;
            if *old_keys.vault_key != *s.vault_key { return Err("Current password is incorrect.".into()); }
        }
        let next_rev = cur_rev + 1;
        let (nb, cb) = seal_profile(&new_keys.vault_key, &username, next_rev, &cur_profile)?;
        let can_remote = !server_url.is_empty() && !cur_token.is_empty() && token_srv == server_url;
        if !server_url.is_empty() && !can_remote {
            return Err("Connect your account to the sync server while online before changing your password so cloud sync stays in sync.".into());
        }
        let (next_tok, next_srv, next_exp, final_rev, upd_iso, mut pending) = if can_remote {
            let resp = port.request("POST", format!("{server_url}/v1/auth/password"), Some(cur_token.to_string()), None,
                Some(json!({
                    "oldAuthSecretB64": b64url_encode(&*old_keys.auth_secret), "newAuthSecretB64": b64url_encode(&*new_keys.auth_secret),
                    "newKdfSaltB64": b64url_encode(&new_salt), "newKdfParams": new_kdf, "baseRevision": cur_rev,
                    "vault": { "nonceB64": nb, "ciphertextB64": cb, "contentHash": cur_hash }
                })), SYNC_HTTP_TIMEOUT).await.map_err(|e| format!("Could not reach sync server: {e}"))?;
            if resp.status != 200 { return Err(format_sync_http_error(resp.status, &resp.body, is_cloud_sync_url(&server_url), "Password update failed")); }
            if !resp.is_json { return Err("Invalid server response".into()); }
            let tok = json_str(&resp.body, "sessionToken");
            (tok.clone(), tok_srv(&tok, &server_url), json_str(&resp.body, "expiresAt"),
             resp.body.get("revision").and_then(|v| v.as_u64()).unwrap_or(next_rev),
             resp.body.get("updatedAt").and_then(|v| v.as_str()).map(str::to_string).unwrap_or_else(now_iso_utc), false)
        } else { (String::new(), String::new(), String::new(), next_rev, now_iso_utc(), true) };
        {
            let _io = self.vault_io_lock.lock().map_err(|_| "Vault I/O lock poisoned".to_string())?;
            let mut g = self.active.write().map_err(|_| "Account lock poisoned".to_string())?;
            let Some(s) = g.as_mut().filter(|s| s.session_id == sid) else { return Err("Active account session changed during password update.".into()); };
            let prev_snap = (!can_remote).then(|| s.clone());
            if self.edit_gen.load(Ordering::SeqCst) != start_gen { pending = true; }
            s.kdf_salt = new_salt; s.kdf_params = new_kdf; s.vault_key = new_keys.vault_key;
            s.session_token = Zeroizing::new(next_tok); s.session_token_server_url = next_srv;
            s.expires_at = next_exp; s.remember_device = remember; s.revision = final_rev;
            s.last_synced_at = (!pending).then_some(upd_iso); s.pending_sync = pending; s.last_sync_error = None;
            if let Err(e) = self.persist_session_envelope(s) {
                if can_remote {
                    self.remove_session_file();
                    return Err(format!("Password was updated on the sync server, but saving the local vault failed ({e}). Sign in with your new password to resync this device."));
                }
                if let Some(prev) = prev_snap { *s = prev; }
                return Err(e);
            }
        }
        Ok(self.status())
    }

    pub async fn delete_account(&self, client: &Client, pw: &str, guest: PersistedState) -> Result<AccountAuthResponse, String> {
        self.delete_account_with_port(&ReqwestVaultSync::new(client.clone()), pw, guest).await
    }

    pub async fn delete_account_with_port(&self, port: &dyn VaultSyncPort, pw: &str, guest: PersistedState) -> Result<AccountAuthResponse, String> {
        validate_password(pw)?;
        let _sync_guard = self.sync_lock.lock().await;
        let server_url = self.get_sync_server_url();
        let (sid, username, account_id, salt, kdf, active_vk, token, token_srv) = {
            let g = self.active.read().map_err(|_| "Account lock poisoned".to_string())?;
            let s = g.as_ref().ok_or("Not signed in.")?;
            (s.session_id, s.username.clone(), s.account_id.clone(), s.kdf_salt, s.kdf_params.clone(), Zeroizing::new(*s.vault_key),
             Zeroizing::new(s.session_token.to_string()), s.session_token_server_url.clone())
        };
        let keys = derive_keys_async(&username, pw, salt, kdf).await?;
        if *keys.vault_key != *active_vk { return Err("Incorrect password.".into()); }
        if !server_url.is_empty() && !account_id.starts_with("local-") {
            let mut used_cached = !token.is_empty() && token_srv == server_url;
            let (mut del_tok, mut del_sec) = if used_cached { (token, keys.auth_secret) } else {
                match self.sign_in_remote(port, &server_url, &username, pw).await {
                    Ok(r) if !r.session_token.is_empty() => (r.session_token, r.auth_secret),
                    Ok(_) => return Err("Could not obtain remote session token to delete cloud account.".into()),
                    Err(RemoteSignInError::Auth(m) | RemoteSignInError::Network(m)) => return Err(format!("Could not delete remote account while offline or unauthenticated: {m}")),
                }
            };
            let send_del = |tok: String, sec: &[u8; 32]| port.request(
                "DELETE", format!("{server_url}/v1/account"), Some(tok), None,
                Some(json!({ "authSecretB64": b64url_encode(sec) })), SYNC_HTTP_TIMEOUT,
            );
            let mut resp = send_del(del_tok.to_string(), &del_sec).await.map_err(|e| format!("Could not reach sync server: {e}"))?;
            if resp.status == 401 && used_cached {
                used_cached = false; let _ = used_cached;
                match self.sign_in_remote(port, &server_url, &username, pw).await {
                    Ok(r) if !r.session_token.is_empty() => {
                        del_tok = r.session_token; del_sec = r.auth_secret;
                        resp = send_del(del_tok.to_string(), &del_sec).await.map_err(|e| format!("Could not reach sync server: {e}"))?;
                    }
                    Ok(_) => return Err("Could not obtain fresh session token to delete cloud account.".into()),
                    Err(RemoteSignInError::Auth(m) | RemoteSignInError::Network(m)) => return Err(format!("Could not re-authenticate to delete remote account: {m}")),
                }
            }
            if resp.status < 200 || resp.status >= 300 {
                return Err(format_sync_http_error(resp.status, &resp.body, is_cloud_sync_url(&server_url), "Failed deleting remote account"));
            }
        }
        {
            let _io = self.vault_io_lock.lock().map_err(|_| "Vault I/O lock poisoned".to_string())?;
            if let Ok(mut g) = self.active.write() { if g.as_ref().map(|s| s.session_id == sid).unwrap_or(false) { *g = None; } }
            let _ = fs::remove_file(self.vault_path(&username));
            self.remove_session_file();
        }
        Ok(AccountAuthResponse { status: self.status(), state: guest })
    }
}
