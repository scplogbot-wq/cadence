use reqwest::Client;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{
    atomic::{AtomicU64, Ordering},
    Mutex as StdMutex, RwLock,
};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::Mutex as AsyncMutex;
use zeroize::Zeroizing;

use crate::account_crypto::{
    b64url_decode, b64url_encode, derive_keys, normalize_username, open_device_secret,
    open_vault_bytes, random_salt_16, seal_device_secret, seal_vault_bytes, sha256_hex,
    validate_new_password, validate_password, KdfParams,
};
use crate::models::{
    AccountAuthResponse, AccountStatus, AppearanceConfig, CustomThemePreset, EqConfig,
    LinkedAccounts, LyricsChordConfig, PersistedState, Playlist, PluginStateEntry, ShaderConfig,
    SyncResult, SyncServerHealth, Track,
};
use crate::store::atomic_replace_file;

const TOMBSTONE_TTL_MS: u64 = 30 * 24 * 60 * 60 * 1000;
const SYNC_HTTP_TIMEOUT: Duration = Duration::from_secs(14);
const HEALTH_HTTP_TIMEOUT: Duration = Duration::from_secs(6);
pub const BUILTIN_CLOUD_SYNC_URL: &str = "https://cadence-self-omega.vercel.app/api/sync";

pub fn default_cloud_sync_url() -> &'static str {
    match option_env!("CADENCE_SYNC_URL") {
        Some(url) if !url.trim().is_empty() => url.trim(),
        _ => BUILTIN_CLOUD_SYNC_URL,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SyncMode {
    Cloud,
    Custom,
    Local,
}

impl SyncMode {
    pub fn as_str(&self) -> &'static str {
        match self {
            SyncMode::Cloud => "cloud",
            SyncMode::Custom => "custom",
            SyncMode::Local => "local",
        }
    }

    pub fn parse(raw: &str) -> Result<Self, String> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "cloud" | "default" => Ok(SyncMode::Cloud),
            "custom" => Ok(SyncMode::Custom),
            "local" | "local_only" => Ok(SyncMode::Local),
            other => Err(format!("Unsupported sync mode: {other}")),
        }
    }
}

#[derive(Debug, Clone)]
struct ResolvedSyncConfig {
    mode: SyncMode,
    custom_url: String,
    effective_url: String,
}

impl ResolvedSyncConfig {
    fn cloud() -> Self {
        let url = validate_sync_server_url(default_cloud_sync_url()).unwrap_or_default();
        Self {
            mode: SyncMode::Cloud,
            custom_url: String::new(),
            effective_url: url,
        }
    }

    fn local() -> Self {
        Self {
            mode: SyncMode::Local,
            custom_url: String::new(),
            effective_url: String::new(),
        }
    }

    fn custom(url: String) -> Self {
        Self {
            mode: SyncMode::Custom,
            custom_url: url.clone(),
            effective_url: url,
        }
    }
}

fn resolve_sync_config(file: Option<SyncConfigFile>) -> ResolvedSyncConfig {
    let default_url = validate_sync_server_url(default_cloud_sync_url()).unwrap_or_default();
    let Some(cfg) = file else {
        return ResolvedSyncConfig::cloud();
    };
    let valid_url = validate_sync_server_url(&cfg.sync_server_url).unwrap_or_default();
    match cfg.sync_mode {
        Some(SyncMode::Local) => ResolvedSyncConfig::local(),
        Some(SyncMode::Cloud) => ResolvedSyncConfig::cloud(),
        Some(SyncMode::Custom) => {
            if !valid_url.is_empty() {
                ResolvedSyncConfig::custom(valid_url)
            } else {
                ResolvedSyncConfig::cloud()
            }
        }
        None => {
            // Migrate pre-v1.3.1 sync_config.json cleanly: preserve custom servers, upgrade blank to Cadence Cloud
            if !valid_url.is_empty() && valid_url != default_url {
                ResolvedSyncConfig::custom(valid_url)
            } else {
                ResolvedSyncConfig::cloud()
            }
        }
    }
}

fn is_cloud_sync_url(url: &str) -> bool {
    let default_url = validate_sync_server_url(default_cloud_sync_url()).unwrap_or_default();
    !url.is_empty() && url == default_url
}

fn format_sync_http_error(code: u16, val: &Value, is_cloud: bool, fallback: &str) -> String {
    let err_code = val.get("code").and_then(|v| v.as_str()).unwrap_or("");
    let raw_msg = val.get("error").and_then(|v| v.as_str()).unwrap_or("");
    let storage_unconfigured = err_code == "STORAGE_NOT_CONFIGURED"
        || (code == 503 && raw_msg.contains("KV_REST_API_URL"));
    if storage_unconfigured || code == 503 {
        if is_cloud {
            return "Cadence Cloud Sync is temporarily unavailable. Try again shortly, or open Advanced → Sync Mode to use This Device Only or a Custom Server.".into();
        }
        return "Sync server storage is not configured (HTTP 503). Check your custom server settings.".into();
    }
    if code >= 500 {
        if is_cloud {
            return format!(
                "Cadence Cloud Sync is temporarily unavailable (HTTP {code}). Please try again shortly."
            );
        }
        return format!("Sync server temporarily unavailable (HTTP {code})");
    }
    if code == 429 {
        return if !raw_msg.is_empty() {
            raw_msg.to_string()
        } else {
            "Too many requests — please wait a moment and try again.".into()
        };
    }
    if !raw_msg.is_empty() {
        raw_msg.to_string()
    } else {
        fallback.to_string()
    }
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn now_iso_utc() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    // Howard Hinnant civil-from-days conversion (no chrono dep needed)
    let z = secs.div_euclid(86_400) + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + if m <= 2 { 1 } else { 0 };
    let sod = secs.rem_euclid(86_400);
    let hour = sod / 3600;
    let min = (sod % 3600) / 60;
    let sec = sod % 60;
    format!("{year:04}-{m:02}-{d:02}T{hour:02}:{min:02}:{sec:02}Z")
}

pub fn validate_sync_server_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return Ok(String::new());
    }
    let parsed = url::Url::parse(trimmed).map_err(|_| "Invalid sync server URL".to_string())?;
    let host = parsed.host_str().unwrap_or("").to_ascii_lowercase();
    let is_local = host == "127.0.0.1" || host == "localhost" || host == "::1";
    match parsed.scheme() {
        "https" => {}
        "http" if is_local => {}
        _ => {
            return Err(
                "Sync server must use https:// (http:// is allowed only for localhost/127.0.0.1)."
                    .into(),
            )
        }
    }
    if host.is_empty() {
        return Err("Sync server URL must include a hostname.".into());
    }
    Ok(trimmed.to_string())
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
            material: a.material.clone(),
            glass_clarity: a.glass_clarity,
            specular_sheen: a.specular_sheen,
            corner_scale: a.corner_scale.clone(),
            density: a.density.clone(),
            beat_motion: a.beat_motion.clone(),
            custom_accent: a.custom_accent.clone(),
            custom_themes: a.custom_themes.clone(),
        }
    }

    pub fn apply_onto(&self, device_appearance: &AppearanceConfig) -> AppearanceConfig {
        AppearanceConfig {
            material: if self.material.is_empty() {
                device_appearance.material.clone()
            } else {
                self.material.clone()
            },
            glass_clarity: self.glass_clarity,
            specular_sheen: self.specular_sheen,
            corner_scale: if self.corner_scale.is_empty() {
                device_appearance.corner_scale.clone()
            } else {
                self.corner_scale.clone()
            },
            density: if self.density.is_empty() {
                device_appearance.density.clone()
            } else {
                self.density.clone()
            },
            // Device-local: never overwrite render efficiency across desktop/mobile hardware
            performance_mode: device_appearance.performance_mode.clone(),
            beat_motion: if self.beat_motion.is_empty() {
                device_appearance.beat_motion.clone()
            } else {
                self.beat_motion.clone()
            },
            custom_accent: self.custom_accent.clone(),
            custom_themes: self.custom_themes.clone(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct SectionTimestamps {
    pub theme: u64,
    pub shader: u64,
    pub appearance: u64,
    pub eq: u64,
    pub lyrics_chords: u64,
    pub playback_prefs: u64,
    pub statsfm: u64,
    pub accounts: u64,
    pub recent_searches: u64,
    pub plugins: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct ProfileTombstones {
    pub deleted_favorite_ids: HashMap<String, u64>,
    pub deleted_playlist_ids: HashMap<String, u64>,
    pub deleted_custom_theme_ids: HashMap<String, u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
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
    pub section_timestamps: SectionTimestamps,
    pub tombstones: ProfileTombstones,
}

impl Default for PortableProfileV1 {
    fn default() -> Self {
        let def = PersistedState::default();
        Self::from_persisted(&def, 0)
    }
}

impl PortableProfileV1 {
    pub fn from_persisted(state: &PersistedState, now_ms: u64) -> Self {
        let mut fav_ts = HashMap::new();
        for t in &state.favorites {
            fav_ts.insert(t.id.clone(), now_ms);
        }
        let mut playlists = state.playlists.clone();
        for pl in &mut playlists {
            if pl.updated_at_ms == 0 {
                pl.updated_at_ms = now_ms;
            }
        }
        let mut ct_ts = HashMap::new();
        for ct in &state.appearance.custom_themes {
            ct_ts.insert(ct.id.clone(), now_ms);
        }
        Self {
            schema_version: 1,
            updated_at_ms: now_ms,
            theme_id: state.theme_id.clone(),
            shader: state.shader.clone(),
            appearance: PortableAppearance::from_appearance(&state.appearance),
            eq: state.eq.clone(),
            lyrics_chords: state.lyrics_chords.clone(),
            shuffle: state.shuffle,
            repeat: state.repeat.clone(),
            statsfm_handle: state.statsfm_handle.clone(),
            statsfm_token: state.statsfm_token.clone(),
            accounts: state.accounts.clone(),
            favorites: state.favorites.clone(),
            favorite_added_at: fav_ts,
            playlists,
            custom_theme_updated_at: ct_ts,
            recent_searches: state.recent_searches.clone(),
            plugins: state.plugins.clone(),
            section_timestamps: SectionTimestamps {
                theme: now_ms,
                shader: now_ms,
                appearance: now_ms,
                eq: now_ms,
                lyrics_chords: now_ms,
                playback_prefs: now_ms,
                statsfm: now_ms,
                accounts: now_ms,
                recent_searches: now_ms,
                plugins: now_ms,
            },
            tombstones: ProfileTombstones::default(),
        }
    }

    /// Builds a guest-merge profile where ONLY sections modified away from defaults get `now_ms`.
    /// Untouched default guest sections keep timestamp `0` so they never overwrite synced remote data.
    pub fn from_guest_merge(state: &PersistedState, now_ms: u64) -> Self {
        let def = PersistedState::default();
        let def_app = PortableAppearance::from_appearance(&def.appearance);
        let cur_app = PortableAppearance::from_appearance(&state.appearance);
        let mut prof = Self::from_persisted(state, now_ms);
        prof.section_timestamps = SectionTimestamps {
            theme: if state.theme_id != def.theme_id { now_ms } else { 0 },
            shader: if state.shader != def.shader { now_ms } else { 0 },
            appearance: if cur_app != def_app { now_ms } else { 0 },
            eq: if state.eq != def.eq { now_ms } else { 0 },
            lyrics_chords: if state.lyrics_chords != def.lyrics_chords { now_ms } else { 0 },
            playback_prefs: if state.shuffle != def.shuffle || state.repeat != def.repeat {
                now_ms
            } else {
                0
            },
            statsfm: if !state.statsfm_handle.trim().is_empty()
                || !state.statsfm_token.trim().is_empty()
            {
                now_ms
            } else {
                0
            },
            accounts: if state.accounts != def.accounts { now_ms } else { 0 },
            recent_searches: if !state.recent_searches.is_empty() { now_ms } else { 0 },
            plugins: if !state.plugins.is_empty() { now_ms } else { 0 },
        };
        prof
    }

    pub fn apply_to_device_state(&self, device_state: &PersistedState) -> PersistedState {
        PersistedState {
            theme_id: self.theme_id.clone(),
            shader: self.shader.clone(),
            appearance: self.appearance.apply_onto(&device_state.appearance),
            eq: self.eq.clone(),
            lyrics_chords: self.lyrics_chords.clone(),
            // Keep volume & muted strictly local to this device
            volume: device_state.volume,
            muted: device_state.muted,
            shuffle: self.shuffle,
            repeat: self.repeat.clone(),
            statsfm_handle: self.statsfm_handle.clone(),
            statsfm_token: self.statsfm_token.clone(),
            accounts: self.accounts.clone(),
            favorites: self.favorites.clone(),
            playlists: self.playlists.clone(),
            recent_searches: self.recent_searches.clone(),
            plugins: self.plugins.clone(),
        }
    }

    /// Computes a deterministic SHA-256 digest of the portable content (excluding volatile metadata
    /// and immune to HashMap iteration order via canonical BTreeMap-backed serde_json::Value)
    /// so redundant saves and fast-forward pulls short-circuit cleanly across all platforms.
    pub fn content_hash(&self) -> String {
        let mut val = serde_json::to_value(self).unwrap_or(Value::Null);
        if let Some(obj) = val.as_object_mut() {
            obj.remove("updatedAtMs");
        }
        let bytes = serde_json::to_vec(&val).unwrap_or_default();
        sha256_hex(&bytes)
    }

    /// Diffs `next_state` against `self` and returns `(updated_profile, changed)`.
    /// Automatically records LWW timestamps and delete tombstones for removed favorites, playlists, and custom themes.
    pub fn apply_local_mutation(&self, next_state: &PersistedState, now_ms: u64) -> (Self, bool) {
        let mut out = self.clone();
        let mut changed = false;

        if out.theme_id != next_state.theme_id {
            out.theme_id = next_state.theme_id.clone();
            out.section_timestamps.theme = now_ms;
            changed = true;
        }
        if out.shader != next_state.shader {
            out.shader = next_state.shader.clone();
            out.section_timestamps.shader = now_ms;
            changed = true;
        }

        let next_app = PortableAppearance::from_appearance(&next_state.appearance);
        if out.appearance != next_app {
            // Track custom theme additions/updates/deletes
            let prev_ct: HashMap<&str, &CustomThemePreset> = out
                .appearance
                .custom_themes
                .iter()
                .map(|c| (c.id.as_str(), c))
                .collect();
            let next_ct_ids: HashSet<&str> = next_app
                .custom_themes
                .iter()
                .map(|c| c.id.as_str())
                .collect();
            for prev_id in prev_ct.keys() {
                if !next_ct_ids.contains(prev_id) {
                    out.tombstones
                        .deleted_custom_theme_ids
                        .insert((*prev_id).to_string(), now_ms);
                    out.custom_theme_updated_at.remove(*prev_id);
                }
            }
            for ct in &next_app.custom_themes {
                let modified = prev_ct
                    .get(ct.id.as_str())
                    .map(|old| *old != ct)
                    .unwrap_or(true);
                if modified {
                    out.custom_theme_updated_at.insert(ct.id.clone(), now_ms);
                    out.tombstones.deleted_custom_theme_ids.remove(&ct.id);
                }
            }
            // Bump scalar appearance timestamp only if non-custom-theme fields changed
            let scalar_changed = out.appearance.material != next_app.material
                || out.appearance.glass_clarity != next_app.glass_clarity
                || out.appearance.specular_sheen != next_app.specular_sheen
                || out.appearance.corner_scale != next_app.corner_scale
                || out.appearance.density != next_app.density
                || out.appearance.beat_motion != next_app.beat_motion
                || out.appearance.custom_accent != next_app.custom_accent;
            if scalar_changed {
                out.section_timestamps.appearance = now_ms;
            }
            out.appearance = next_app;
            changed = true;
        }

        if out.eq != next_state.eq {
            out.eq = next_state.eq.clone();
            out.section_timestamps.eq = now_ms;
            changed = true;
        }
        if out.lyrics_chords != next_state.lyrics_chords {
            out.lyrics_chords = next_state.lyrics_chords.clone();
            out.section_timestamps.lyrics_chords = now_ms;
            changed = true;
        }
        if out.shuffle != next_state.shuffle || out.repeat != next_state.repeat {
            out.shuffle = next_state.shuffle;
            out.repeat = next_state.repeat.clone();
            out.section_timestamps.playback_prefs = now_ms;
            changed = true;
        }
        if out.statsfm_handle != next_state.statsfm_handle
            || out.statsfm_token != next_state.statsfm_token
        {
            out.statsfm_handle = next_state.statsfm_handle.clone();
            out.statsfm_token = next_state.statsfm_token.clone();
            out.section_timestamps.statsfm = now_ms;
            changed = true;
        }
        if out.accounts != next_state.accounts {
            out.accounts = next_state.accounts.clone();
            out.section_timestamps.accounts = now_ms;
            changed = true;
        }
        if out.recent_searches != next_state.recent_searches {
            out.recent_searches = next_state.recent_searches.clone();
            out.section_timestamps.recent_searches = now_ms;
            changed = true;
        }
        if out.plugins != next_state.plugins {
            out.plugins = next_state.plugins.clone();
            out.section_timestamps.plugins = now_ms;
            changed = true;
        }

        if out.favorites != next_state.favorites {
            let prev_ids: HashSet<String> = out.favorites.iter().map(|t| t.id.clone()).collect();
            let next_ids: HashSet<String> =
                next_state.favorites.iter().map(|t| t.id.clone()).collect();
            for removed in prev_ids.difference(&next_ids) {
                out.tombstones
                    .deleted_favorite_ids
                    .insert(removed.clone(), now_ms);
                out.favorite_added_at.remove(removed);
            }
            for added in next_ids.difference(&prev_ids) {
                out.favorite_added_at.insert(added.clone(), now_ms);
                out.tombstones.deleted_favorite_ids.remove(added);
            }
            out.favorites = next_state.favorites.clone();
            changed = true;
        }

        if out.playlists != next_state.playlists {
            let prev_map: HashMap<String, &Playlist> =
                out.playlists.iter().map(|p| (p.id.clone(), p)).collect();
            let next_ids: HashSet<String> =
                next_state.playlists.iter().map(|p| p.id.clone()).collect();
            for old_id in prev_map.keys() {
                if !next_ids.contains(old_id) {
                    out.tombstones
                        .deleted_playlist_ids
                        .insert(old_id.clone(), now_ms);
                }
            }
            let mut next_playlists = Vec::with_capacity(next_state.playlists.len());
            for pl in &next_state.playlists {
                let mut copy = pl.clone();
                let prev = prev_map.get(&pl.id);
                let modified = match prev {
                    None => true,
                    Some(old) => {
                        old.name != copy.name
                            || old.source != copy.source
                            || old.artwork_url != copy.artwork_url
                            || old.tracks != copy.tracks
                    }
                };
                if modified {
                    copy.updated_at_ms = now_ms;
                    out.tombstones.deleted_playlist_ids.remove(&copy.id);
                } else if let Some(old) = prev {
                    copy.updated_at_ms = old.updated_at_ms.max(copy.updated_at_ms);
                }
                next_playlists.push(copy);
            }
            out.playlists = next_playlists;
            changed = true;
        }

        if changed {
            out.updated_at_ms = now_ms;
            prune_tombstones(&mut out.tombstones, now_ms);
        }
        (out, changed)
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
    for (k, v) in b {
        let entry = out.entry(k.clone()).or_insert(0);
        if *v > *entry {
            *entry = *v;
        }
    }
    out
}

/// Commutative LWW-Element-Set CRDT merge across two portable profiles (e.g., Desktop + Android offline edits).
pub fn merge_portable_profiles(
    local: &PortableProfileV1,
    remote: &PortableProfileV1,
    now_ms: u64,
) -> PortableProfileV1 {
    let mut tombstones = ProfileTombstones {
        deleted_favorite_ids: merge_ts_map(
            &local.tombstones.deleted_favorite_ids,
            &remote.tombstones.deleted_favorite_ids,
        ),
        deleted_playlist_ids: merge_ts_map(
            &local.tombstones.deleted_playlist_ids,
            &remote.tombstones.deleted_playlist_ids,
        ),
        deleted_custom_theme_ids: merge_ts_map(
            &local.tombstones.deleted_custom_theme_ids,
            &remote.tombstones.deleted_custom_theme_ids,
        ),
    };
    prune_tombstones(&mut tombstones, now_ms);

    // 1. Favorites LWW-Element-Set merge
    let merged_fav_ts = merge_ts_map(&local.favorite_added_at, &remote.favorite_added_at);
    let mut fav_by_id: HashMap<String, (Track, u64)> = HashMap::new();
    for (src, is_remote) in [(local, false), (remote, true)] {
        for t in &src.favorites {
            let ts = *src.favorite_added_at.get(&t.id).unwrap_or(&src.updated_at_ms);
            let replace = match fav_by_id.get(&t.id) {
                None => true,
                Some((_, old_ts)) => ts > *old_ts || (ts == *old_ts && is_remote),
            };
            if replace {
                fav_by_id.insert(t.id.clone(), (t.clone(), ts));
            }
        }
    }
    let mut favorites_with_ts: Vec<(Track, u64)> = fav_by_id
        .into_iter()
        .filter(|(id, (_, add_ts))| {
            let del_ts = tombstones.deleted_favorite_ids.get(id).copied().unwrap_or(0);
            *add_ts > del_ts || (del_ts == 0)
        })
        .map(|(_, pair)| pair)
        .collect();
    favorites_with_ts.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.id.cmp(&b.0.id)));
    let favorites: Vec<Track> = favorites_with_ts.into_iter().map(|(t, _)| t).collect();
    let mut favorite_added_at = HashMap::new();
    for t in &favorites {
        let ts = merged_fav_ts
            .get(&t.id)
            .copied()
            .unwrap_or(now_ms.max(local.updated_at_ms).max(remote.updated_at_ms));
        favorite_added_at.insert(t.id.clone(), ts);
    }

    // 2. Playlists LWW-Element-Set merge (distinct offline playlists on both clients survive)
    let mut pl_by_id: HashMap<String, Playlist> = HashMap::new();
    for (src, is_remote) in [(local, false), (remote, true)] {
        for pl in &src.playlists {
            let ts = if pl.updated_at_ms > 0 {
                pl.updated_at_ms
            } else {
                src.updated_at_ms
            };
            let mut copy = pl.clone();
            copy.updated_at_ms = ts;
            let replace = match pl_by_id.get(&pl.id) {
                None => true,
                Some(old) => ts > old.updated_at_ms || (ts == old.updated_at_ms && is_remote),
            };
            if replace {
                pl_by_id.insert(pl.id.clone(), copy);
            }
        }
    }
    let mut playlists: Vec<Playlist> = pl_by_id
        .into_values()
        .filter(|pl| {
            let del_ts = tombstones
                .deleted_playlist_ids
                .get(&pl.id)
                .copied()
                .unwrap_or(0);
            pl.updated_at_ms > del_ts || del_ts == 0
        })
        .collect();
    playlists.sort_by(|a, b| {
        b.updated_at_ms
            .cmp(&a.updated_at_ms)
            .then_with(|| a.id.cmp(&b.id))
    });

    // 3. Custom Themes LWW-Element-Set merge
    let merged_ct_ts = merge_ts_map(
        &local.custom_theme_updated_at,
        &remote.custom_theme_updated_at,
    );
    let mut ct_by_id: HashMap<String, (CustomThemePreset, u64)> = HashMap::new();
    for (src, is_remote) in [(local, false), (remote, true)] {
        for ct in &src.appearance.custom_themes {
            let ts = *src
                .custom_theme_updated_at
                .get(&ct.id)
                .unwrap_or(&src.updated_at_ms);
            let replace = match ct_by_id.get(&ct.id) {
                None => true,
                Some((_, old_ts)) => ts > *old_ts || (ts == *old_ts && is_remote),
            };
            if replace {
                ct_by_id.insert(ct.id.clone(), (ct.clone(), ts));
            }
        }
    }
    let mut cts: Vec<(CustomThemePreset, u64)> = ct_by_id
        .into_iter()
        .filter(|(id, (_, upd_ts))| {
            let del_ts = tombstones
                .deleted_custom_theme_ids
                .get(id)
                .copied()
                .unwrap_or(0);
            *upd_ts > del_ts || del_ts == 0
        })
        .map(|(_, pair)| pair)
        .collect();
    cts.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.id.cmp(&b.0.id)));
    let merged_custom_themes: Vec<CustomThemePreset> = cts.into_iter().map(|(c, _)| c).collect();
    let mut custom_theme_updated_at = HashMap::new();
    for ct in &merged_custom_themes {
        custom_theme_updated_at.insert(
            ct.id.clone(),
            merged_ct_ts.get(&ct.id).copied().unwrap_or(now_ms),
        );
    }

    // 4. Per-section LWW selection (remote breaks ties so convergence is deterministic)
    let pick_local = |l_ts: u64, r_ts: u64| l_ts > r_ts;
    let theme_local = pick_local(local.section_timestamps.theme, remote.section_timestamps.theme);
    let shader_local = pick_local(local.section_timestamps.shader, remote.section_timestamps.shader);
    let app_local = pick_local(
        local.section_timestamps.appearance,
        remote.section_timestamps.appearance,
    );
    let eq_local = pick_local(local.section_timestamps.eq, remote.section_timestamps.eq);
    let chords_local = pick_local(
        local.section_timestamps.lyrics_chords,
        remote.section_timestamps.lyrics_chords,
    );
    let pb_local = pick_local(
        local.section_timestamps.playback_prefs,
        remote.section_timestamps.playback_prefs,
    );
    let sfm_local = pick_local(
        local.section_timestamps.statsfm,
        remote.section_timestamps.statsfm,
    );
    let acc_local = pick_local(
        local.section_timestamps.accounts,
        remote.section_timestamps.accounts,
    );
    let srch_local = pick_local(
        local.section_timestamps.recent_searches,
        remote.section_timestamps.recent_searches,
    );
    let plug_local = pick_local(
        local.section_timestamps.plugins,
        remote.section_timestamps.plugins,
    );

    let mut appearance = if app_local {
        local.appearance.clone()
    } else {
        remote.appearance.clone()
    };
    appearance.custom_themes = merged_custom_themes;

    PortableProfileV1 {
        schema_version: 1,
        updated_at_ms: local.updated_at_ms.max(remote.updated_at_ms),
        theme_id: if theme_local {
            local.theme_id.clone()
        } else {
            remote.theme_id.clone()
        },
        shader: if shader_local {
            local.shader.clone()
        } else {
            remote.shader.clone()
        },
        appearance,
        eq: if eq_local {
            local.eq.clone()
        } else {
            remote.eq.clone()
        },
        lyrics_chords: if chords_local {
            local.lyrics_chords.clone()
        } else {
            remote.lyrics_chords.clone()
        },
        shuffle: if pb_local { local.shuffle } else { remote.shuffle },
        repeat: if pb_local {
            local.repeat.clone()
        } else {
            remote.repeat.clone()
        },
        statsfm_handle: if sfm_local {
            local.statsfm_handle.clone()
        } else {
            remote.statsfm_handle.clone()
        },
        statsfm_token: if sfm_local {
            local.statsfm_token.clone()
        } else {
            remote.statsfm_token.clone()
        },
        accounts: if acc_local {
            local.accounts.clone()
        } else {
            remote.accounts.clone()
        },
        favorites,
        favorite_added_at,
        playlists,
        custom_theme_updated_at,
        recent_searches: if srch_local {
            local.recent_searches.clone()
        } else {
            remote.recent_searches.clone()
        },
        plugins: if plug_local {
            local.plugins.clone()
        } else {
            remote.plugins.clone()
        },
        section_timestamps: SectionTimestamps {
            theme: local.section_timestamps.theme.max(remote.section_timestamps.theme),
            shader: local.section_timestamps.shader.max(remote.section_timestamps.shader),
            appearance: local
                .section_timestamps
                .appearance
                .max(remote.section_timestamps.appearance),
            eq: local.section_timestamps.eq.max(remote.section_timestamps.eq),
            lyrics_chords: local
                .section_timestamps
                .lyrics_chords
                .max(remote.section_timestamps.lyrics_chords),
            playback_prefs: local
                .section_timestamps
                .playback_prefs
                .max(remote.section_timestamps.playback_prefs),
            statsfm: local
                .section_timestamps
                .statsfm
                .max(remote.section_timestamps.statsfm),
            accounts: local
                .section_timestamps
                .accounts
                .max(remote.section_timestamps.accounts),
            recent_searches: local
                .section_timestamps
                .recent_searches
                .max(remote.section_timestamps.recent_searches),
            plugins: local
                .section_timestamps
                .plugins
                .max(remote.section_timestamps.plugins),
        },
        tombstones,
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct EncryptedVaultWire {
    nonce_b64: String,
    ciphertext_b64: String,
    content_hash: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LocalVaultEnvelope {
    format_version: u32,
    username: String,
    account_id: String,
    kdf_salt_b64: String,
    kdf_params: KdfParams,
    revision: u64,
    updated_at: String,
    pending_sync: bool,
    vault: EncryptedVaultWire,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SealedSessionPayload {
    username: String,
    account_id: String,
    vault_key_b64: String,
    session_token: String,
    expires_at: String,
    sync_server_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct SyncConfigFile {
    #[serde(skip_serializing_if = "Option::is_none")]
    sync_mode: Option<SyncMode>,
    sync_server_url: String,
}

struct ActiveAccountSession {
    username: String,
    account_id: String,
    kdf_salt: [u8; 16],
    kdf_params: KdfParams,
    vault_key: Zeroizing<[u8; 32]>,
    session_token: Zeroizing<String>,
    expires_at: String,
    remember_device: bool,
    revision: u64,
    last_synced_at: Option<String>,
    pending_sync: bool,
    last_sync_error: Option<String>,
    profile: PortableProfileV1,
    content_hash: String,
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
}

fn write_atomic_bytes(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("Failed creating accounts dir: {e}"))?;
    }
    let seq = VAULT_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let mut tmp_name = path
        .file_name()
        .map(|n| n.to_os_string())
        .unwrap_or_else(|| "vault".into());
    tmp_name.push(format!(".{seq:x}.tmp"));
    let tmp = path.with_file_name(tmp_name);
    {
        let mut f = File::create(&tmp).map_err(|e| format!("Failed creating temp vault file: {e}"))?;
        f.write_all(bytes)
            .map_err(|e| format!("Failed writing temp vault file: {e}"))?;
        let _ = f.sync_all();
    }
    atomic_replace_file(&tmp, path)
}

impl AccountManager {
    pub fn open(data_dir: PathBuf) -> Self {
        let accounts_dir = data_dir.join("accounts");
        let _ = fs::create_dir_all(&accounts_dir);
        let raw_cfg = fs::read_to_string(accounts_dir.join("sync_config.json")).ok();
        let had_config_file = raw_cfg.is_some();
        let parsed_cfg = raw_cfg.and_then(|raw| serde_json::from_str::<SyncConfigFile>(&raw).ok());
        let resolved = resolve_sync_config(parsed_cfg);

        let mgr = Self {
            data_dir,
            accounts_dir,
            sync_config: RwLock::new(resolved),
            active: RwLock::new(None),
            sync_lock: AsyncMutex::new(()),
            vault_io_lock: StdMutex::new(0),
            edit_gen: AtomicU64::new(0),
        };
        mgr.try_restore_remembered_session(had_config_file);
        mgr
    }

    fn vault_path(&self, username_norm: &str) -> PathBuf {
        let hash = sha256_hex(username_norm.as_bytes());
        self.accounts_dir.join(format!("{hash}.cvlt"))
    }

    fn session_path(&self) -> PathBuf {
        self.accounts_dir.join("session.enc")
    }

    fn sync_config_path(&self) -> PathBuf {
        self.accounts_dir.join("sync_config.json")
    }

    fn try_restore_remembered_session(&self, had_config_file: bool) {
        let sp = self.session_path();
        let Ok(blob) = fs::read(&sp) else {
            return;
        };
        let Ok(plain) = open_device_secret(&self.data_dir, &blob).map(Zeroizing::new) else {
            let _ = fs::remove_file(&sp);
            return;
        };
        let Ok(sess) = serde_json::from_slice::<SealedSessionPayload>(&plain) else {
            let _ = fs::remove_file(&sp);
            return;
        };
        let Ok(vk_vec) = b64url_decode(&sess.vault_key_b64) else {
            let _ = fs::remove_file(&sp);
            return;
        };
        if vk_vec.len() != 32 {
            let _ = fs::remove_file(&sp);
            return;
        }
        let mut vk = Zeroizing::new([0u8; 32]);
        vk.copy_from_slice(&vk_vec);

        let vp = self.vault_path(&sess.username);
        let raw_env = match fs::read_to_string(&vp) {
            Ok(s) => s,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                let _ = fs::remove_file(&sp);
                return;
            }
            Err(_) => {
                // Keep session.enc intact on transient OS file/lock errors
                return;
            }
        };
        let Ok(env) = serde_json::from_str::<LocalVaultEnvelope>(&raw_env) else {
            let _ = fs::remove_file(&sp);
            return;
        };
        let Ok(salt_vec) = b64url_decode(&env.kdf_salt_b64) else {
            return;
        };
        if salt_vec.len() != 16 {
            return;
        }
        let mut salt = [0u8; 16];
        salt.copy_from_slice(&salt_vec);

        let Ok(plain_profile) = open_vault_bytes(
            &vk,
            &env.username,
            env.revision,
            &env.vault.nonce_b64,
            &env.vault.ciphertext_b64,
        )
        .map(Zeroizing::new) else {
            let _ = fs::remove_file(&sp);
            return;
        };
        let Ok(profile) = serde_json::from_slice::<PortableProfileV1>(&plain_profile) else {
            let _ = fs::remove_file(&sp);
            return;
        };
        if !had_config_file && !sess.sync_server_url.trim().is_empty() {
            if let Ok(clean) = validate_sync_server_url(&sess.sync_server_url) {
                if !clean.is_empty() && !is_cloud_sync_url(&clean) {
                    if let Ok(mut g) = self.sync_config.write() {
                        *g = ResolvedSyncConfig::custom(clean);
                    }
                }
            }
        }
        let hash = profile.content_hash();
        if let Ok(mut g) = self.active.write() {
            *g = Some(ActiveAccountSession {
                username: env.username,
                account_id: env.account_id,
                kdf_salt: salt,
                kdf_params: env.kdf_params,
                vault_key: vk,
                session_token: Zeroizing::new(sess.session_token),
                expires_at: sess.expires_at,
                remember_device: true,
                revision: env.revision,
                last_synced_at: if env.pending_sync {
                    None
                } else {
                    Some(env.updated_at)
                },
                pending_sync: env.pending_sync,
                last_sync_error: None,
                profile,
                content_hash: hash,
            });
        }
    }

    pub fn is_signed_in(&self) -> bool {
        self.active.read().map(|g| g.is_some()).unwrap_or(false)
    }

    fn get_sync_config(&self) -> ResolvedSyncConfig {
        self.sync_config
            .read()
            .map(|g| g.clone())
            .unwrap_or_else(|_| ResolvedSyncConfig::cloud())
    }

    pub fn get_sync_server_url(&self) -> String {
        self.get_sync_config().effective_url
    }

    pub fn set_sync_config(
        &self,
        mode: SyncMode,
        custom_url: Option<&str>,
    ) -> Result<AccountStatus, String> {
        let next = match mode {
            SyncMode::Cloud => ResolvedSyncConfig::cloud(),
            SyncMode::Local => ResolvedSyncConfig::local(),
            SyncMode::Custom => {
                let valid = validate_sync_server_url(custom_url.unwrap_or(""))?;
                if valid.is_empty() {
                    return Err(
                        "Enter a custom sync server URL (https://...) or switch to Cadence Cloud."
                            .into(),
                    );
                }
                ResolvedSyncConfig::custom(valid)
            }
        };
        let cfg_file = SyncConfigFile {
            sync_mode: Some(next.mode),
            sync_server_url: next.custom_url.clone(),
        };
        let bytes = serde_json::to_vec_pretty(&cfg_file)
            .map_err(|e| format!("Failed serializing sync config: {e}"))?;
        write_atomic_bytes(&self.sync_config_path(), &bytes)?;

        let prev_effective = {
            let mut g = self
                .sync_config
                .write()
                .map_err(|_| "Sync config lock poisoned".to_string())?;
            let prev = g.effective_url.clone();
            *g = next.clone();
            prev
        };

        // Never forward a bearer session token minted by one server to a different server
        let switched_remote = !prev_effective.is_empty()
            && !next.effective_url.is_empty()
            && prev_effective != next.effective_url;
        let maybe_persist = {
            let mut g = self
                .active
                .write()
                .map_err(|_| "Account lock poisoned".to_string())?;
            if let Some(s) = g.as_mut() {
                if switched_remote {
                    s.session_token = Zeroizing::new(String::new());
                    s.expires_at.clear();
                    s.last_sync_error = None;
                    s.pending_sync = true;
                    Some(Self::clone_session(s))
                } else if next.mode == SyncMode::Local {
                    s.last_sync_error = None;
                    None
                } else {
                    None
                }
            } else {
                None
            }
        };
        if let Some(snap) = maybe_persist {
            let _ = self.persist_session_envelope(&snap);
        }
        Ok(self.status())
    }

    pub fn set_sync_server_url(&self, raw: &str) -> Result<String, String> {
        let valid = validate_sync_server_url(raw)?;
        if valid.is_empty() {
            self.set_sync_config(SyncMode::Local, None)?;
            return Ok(String::new());
        }
        if is_cloud_sync_url(&valid) {
            self.set_sync_config(SyncMode::Cloud, None)?;
            return Ok(self.get_sync_server_url());
        }
        self.set_sync_config(SyncMode::Custom, Some(&valid))?;
        Ok(valid)
    }

    fn apply_sync_override(
        &self,
        sync_mode_override: Option<&str>,
        sync_server_override: Option<&str>,
    ) -> Result<(), String> {
        if let Some(mode_raw) = sync_mode_override.filter(|m| !m.trim().is_empty()) {
            let mode = SyncMode::parse(mode_raw)?;
            self.set_sync_config(mode, sync_server_override)?;
        } else if let Some(url_raw) = sync_server_override {
            self.set_sync_server_url(url_raw)?;
        }
        Ok(())
    }

    fn clone_session(s: &ActiveAccountSession) -> ActiveAccountSession {
        ActiveAccountSession {
            username: s.username.clone(),
            account_id: s.account_id.clone(),
            kdf_salt: s.kdf_salt,
            kdf_params: s.kdf_params.clone(),
            vault_key: Zeroizing::new(*s.vault_key),
            session_token: Zeroizing::new(s.session_token.to_string()),
            expires_at: s.expires_at.clone(),
            remember_device: s.remember_device,
            revision: s.revision,
            last_synced_at: s.last_synced_at.clone(),
            pending_sync: s.pending_sync,
            last_sync_error: s.last_sync_error.clone(),
            profile: s.profile.clone(),
            content_hash: s.content_hash.clone(),
        }
    }

    pub fn status(&self) -> AccountStatus {
        let cfg = self.get_sync_config();
        let has_remote = !cfg.effective_url.is_empty();
        let guard = self.active.read().ok();
        match guard.as_deref().and_then(|o| o.as_ref()) {
            None => AccountStatus {
                mode: "guest".into(),
                signed_in: false,
                username: None,
                sync_server_url: cfg.effective_url,
                sync_mode: cfg.mode.as_str().into(),
                custom_sync_server_url: cfg.custom_url,
                needs_cloud_link: false,
                sync_state: "guest".into(),
                revision: 0,
                last_synced_at: None,
                pending_sync: false,
                encryption_label: "Device-Encrypted Guest".into(),
                last_error: None,
            },
            Some(s) => {
                let needs_cloud_link = has_remote && s.session_token.is_empty();
                let sync_state = if !has_remote || needs_cloud_link {
                    "local_only"
                } else if s.last_sync_error.is_some() {
                    "offline"
                } else if s.pending_sync {
                    "pending"
                } else {
                    "synced"
                };
                AccountStatus {
                    mode: "account".into(),
                    signed_in: true,
                    username: Some(s.username.clone()),
                    sync_server_url: cfg.effective_url,
                    sync_mode: cfg.mode.as_str().into(),
                    custom_sync_server_url: cfg.custom_url,
                    needs_cloud_link,
                    sync_state: sync_state.into(),
                    revision: s.revision,
                    last_synced_at: s.last_synced_at.clone(),
                    pending_sync: s.pending_sync,
                    encryption_label: "Argon2id + AES-256-GCM".into(),
                    last_error: s.last_sync_error.clone(),
                }
            }
        }
    }

    pub async fn check_sync_health(
        &self,
        client: &Client,
        override_url: Option<&str>,
    ) -> SyncServerHealth {
        let target_url = match override_url.map(str::trim).filter(|u| !u.is_empty()) {
            Some(raw) => match validate_sync_server_url(raw) {
                Ok(u) => u,
                Err(msg) => {
                    return SyncServerHealth {
                        ok: false,
                        storage_configured: false,
                        zero_knowledge: true,
                        url: raw.to_string(),
                        message: msg,
                    }
                }
            },
            None => self.get_sync_server_url(),
        };
        if target_url.is_empty() {
            return SyncServerHealth {
                ok: false,
                storage_configured: false,
                zero_knowledge: true,
                url: String::new(),
                message: "This Device Only — cloud sync is disabled.".into(),
            };
        }
        let resp = match client
            .get(format!("{target_url}/v1/health"))
            .timeout(HEALTH_HTTP_TIMEOUT)
            .send()
            .await
        {
            Ok(r) => r,
            Err(e) => {
                return SyncServerHealth {
                    ok: false,
                    storage_configured: false,
                    zero_knowledge: true,
                    url: target_url,
                    message: format!("Could not reach sync server: {e}"),
                }
            }
        };
        let code = resp.status().as_u16();
        let val: Value = match resp.json().await {
            Ok(v) => v,
            Err(_) => {
                return SyncServerHealth {
                    ok: false,
                    storage_configured: false,
                    zero_knowledge: false,
                    url: target_url,
                    message: format!("Sync server returned non-JSON health response (HTTP {code})."),
                }
            }
        };
        let ok = code == 200 && val.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
        let zero_knowledge = val
            .get("zeroKnowledge")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let storage_configured = val
            .get("storageConfigured")
            .and_then(|v| v.as_bool())
            .unwrap_or(ok);
        let message = if ok && storage_configured {
            if is_cloud_sync_url(&target_url) {
                "Cadence Cloud Sync is online and ready.".into()
            } else {
                "Connected · Zero-knowledge sync server is ready.".into()
            }
        } else if ok && !storage_configured {
            "Sync server reachable, but cloud database storage is not configured yet.".into()
        } else {
            format!("Sync server health check failed (HTTP {code}).")
        };
        SyncServerHealth {
            ok: ok && storage_configured,
            storage_configured,
            zero_knowledge,
            url: target_url,
            message,
        }
    }

    pub fn hydrate_initial_state(&self, guest_state: &PersistedState) -> PersistedState {
        if let Ok(guard) = self.active.read() {
            if let Some(sess) = guard.as_ref() {
                return sess.profile.apply_to_device_state(guest_state);
            }
        }
        guest_state.clone()
    }

    fn persist_session_envelope(&self, sess: &ActiveAccountSession) -> Result<(), String> {
        let plain = Zeroizing::new(
            serde_json::to_vec(&sess.profile)
                .map_err(|e| format!("Failed serializing portable profile: {e}"))?,
        );
        let (nonce_b64, ciphertext_b64) =
            seal_vault_bytes(&sess.vault_key, &sess.username, sess.revision, &plain)?;
        let env = LocalVaultEnvelope {
            format_version: 1,
            username: sess.username.clone(),
            account_id: sess.account_id.clone(),
            kdf_salt_b64: b64url_encode(&sess.kdf_salt),
            kdf_params: sess.kdf_params.clone(),
            revision: sess.revision,
            updated_at: now_iso_utc(),
            pending_sync: sess.pending_sync,
            vault: EncryptedVaultWire {
                nonce_b64,
                ciphertext_b64,
                content_hash: sess.content_hash.clone(),
            },
        };
        let env_bytes =
            serde_json::to_vec(&env).map_err(|e| format!("Failed serializing vault: {e}"))?;
        write_atomic_bytes(&self.vault_path(&sess.username), &env_bytes)?;

        if sess.remember_device {
            let sealed_payload = SealedSessionPayload {
                username: sess.username.clone(),
                account_id: sess.account_id.clone(),
                vault_key_b64: b64url_encode(&*sess.vault_key),
                session_token: sess.session_token.to_string(),
                expires_at: sess.expires_at.clone(),
                sync_server_url: self.get_sync_server_url(),
            };
            let sess_json = Zeroizing::new(
                serde_json::to_vec(&sealed_payload)
                    .map_err(|e| format!("Failed serializing session: {e}"))?,
            );
            let sealed = seal_device_secret(&self.data_dir, &sess_json)?;
            write_atomic_bytes(&self.session_path(), &sealed)?;
        } else {
            let _ = fs::remove_file(self.session_path());
        }
        Ok(())
    }

    /// Updates the signed-in account's encrypted `.cvlt` file when portable fields change.
    /// Serializes disk writes under `vault_io_lock` with monotonic sequence numbers and executes
    /// AES-256-GCM + `sync_all()` outside the `active` RwLock so readers never stall on disk I/O.
    pub fn record_signed_in_save_with_seq(
        &self,
        seq: u64,
        next_state: &PersistedState,
    ) -> Result<bool, String> {
        let mut io_seq = self
            .vault_io_lock
            .lock()
            .map_err(|_| "Vault I/O lock poisoned".to_string())?;
        if seq != 0 && seq < *io_seq {
            return Ok(false);
        }
        let snapshot = {
            let mut guard = self
                .active
                .write()
                .map_err(|_| "Account lock poisoned".to_string())?;
            let Some(sess) = guard.as_mut() else {
                return Ok(false);
            };
            let now_ms = now_epoch_ms();
            let (updated_profile, changed) = sess.profile.apply_local_mutation(next_state, now_ms);
            if !changed {
                if seq != 0 {
                    *io_seq = seq;
                }
                return Ok(false);
            }
            let next_hash = updated_profile.content_hash();
            if next_hash == sess.content_hash {
                if seq != 0 {
                    *io_seq = seq;
                }
                return Ok(false);
            }
            sess.profile = updated_profile;
            sess.content_hash = next_hash;
            sess.pending_sync = true;
            self.edit_gen.fetch_add(1, Ordering::SeqCst);
            ActiveAccountSession {
                username: sess.username.clone(),
                account_id: sess.account_id.clone(),
                kdf_salt: sess.kdf_salt,
                kdf_params: sess.kdf_params.clone(),
                vault_key: Zeroizing::new(*sess.vault_key),
                session_token: Zeroizing::new(sess.session_token.to_string()),
                expires_at: sess.expires_at.clone(),
                remember_device: sess.remember_device,
                revision: sess.revision,
                last_synced_at: sess.last_synced_at.clone(),
                pending_sync: sess.pending_sync,
                last_sync_error: sess.last_sync_error.clone(),
                profile: sess.profile.clone(),
                content_hash: sess.content_hash.clone(),
            }
        };
        self.persist_session_envelope(&snapshot)?;
        if seq != 0 {
            *io_seq = seq;
        }
        Ok(true)
    }

    pub fn record_signed_in_save(&self, next_state: &PersistedState) -> Result<bool, String> {
        self.record_signed_in_save_with_seq(0, next_state)
    }

    async fn register_remote_vault(
        &self,
        client: &Client,
        server_url: &str,
        username: &str,
        kdf_salt: &[u8; 16],
        kdf_params: &KdfParams,
        auth_secret: &[u8; 32],
        nonce_b64: &str,
        ciphertext_b64: &str,
        content_hash: &str,
    ) -> Result<RemoteRegisterData, RemoteRegisterError> {
        let is_cloud = is_cloud_sync_url(server_url);
        let body = json!({
            "username": username,
            "kdfSaltB64": b64url_encode(kdf_salt),
            "kdfParams": kdf_params,
            "authSecretB64": b64url_encode(auth_secret),
            "initialVault": {
                "nonceB64": nonce_b64,
                "ciphertextB64": ciphertext_b64,
                "contentHash": content_hash,
            }
        });
        let resp = client
            .post(format!("{server_url}/v1/auth/register"))
            .timeout(SYNC_HTTP_TIMEOUT)
            .json(&body)
            .send()
            .await
            .map_err(|e| {
                let prefix = if is_cloud {
                    "Could not reach Cadence Cloud Sync"
                } else {
                    "Could not reach sync server"
                };
                RemoteRegisterError::Unavailable(format!("{prefix}: {e}"))
            })?;
        let code = resp.status().as_u16();
        let val: Value = resp.json().await.unwrap_or(Value::Null);
        if code == 409 {
            return Err(RemoteRegisterError::UsernameTaken);
        }
        if code >= 500 || code == 429 {
            return Err(RemoteRegisterError::Unavailable(format_sync_http_error(
                code,
                &val,
                is_cloud,
                "Sync server temporarily unavailable",
            )));
        }
        if code != 201 && code != 200 {
            return Err(RemoteRegisterError::Rejected(format_sync_http_error(
                code,
                &val,
                is_cloud,
                "Account registration failed",
            )));
        }
        Ok(RemoteRegisterData {
            account_id: val
                .get("accountId")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string(),
            session_token: Zeroizing::new(
                val.get("sessionToken")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string(),
            ),
            expires_at: val
                .get("expiresAt")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string(),
            revision: val.get("revision").and_then(|v| v.as_u64()).unwrap_or(1),
            updated_at: val
                .get("updatedAt")
                .and_then(|v| v.as_str())
                .map(str::to_string)
                .unwrap_or_else(now_iso_utc),
        })
    }

    pub async fn register(
        &self,
        client: &Client,
        raw_username: &str,
        password: &str,
        guest_state: &PersistedState,
        include_guest_data: bool,
        remember_device: bool,
        sync_mode_override: Option<&str>,
        sync_server_override: Option<&str>,
    ) -> Result<AccountAuthResponse, String> {
        let username = normalize_username(raw_username)?;
        validate_new_password(&username, password)?;
        self.apply_sync_override(sync_mode_override, sync_server_override)?;
        let server_url = self.get_sync_server_url();

        let now_ms = now_epoch_ms();
        let initial_profile = if include_guest_data {
            PortableProfileV1::from_persisted(guest_state, now_ms)
        } else {
            PortableProfileV1::from_persisted(&PersistedState::default(), now_ms)
        };
        let content_hash = initial_profile.content_hash();
        let salt = random_salt_16();
        let kdf_params = KdfParams::default();

        let u_clone = username.clone();
        let p_clone = Zeroizing::new(password.to_string());
        let kdf_clone = kdf_params.clone();
        let keys = tokio::task::spawn_blocking(move || {
            derive_keys(&u_clone, &p_clone, &salt, &kdf_clone)
        })
        .await
        .map_err(|e| format!("Key derivation task failed: {e}"))??;

        let plain_bytes = Zeroizing::new(
            serde_json::to_vec(&initial_profile)
                .map_err(|e| format!("Failed serializing initial profile: {e}"))?,
        );
        let (nonce_b64, ciphertext_b64) =
            seal_vault_bytes(&keys.vault_key, &username, 1, &plain_bytes)?;

        let (account_id, session_token, expires_at, revision, pending_sync, synced_at) =
            if !server_url.is_empty() {
                match self
                    .register_remote_vault(
                        client,
                        &server_url,
                        &username,
                        &salt,
                        &kdf_params,
                        &keys.auth_secret,
                        &nonce_b64,
                        &ciphertext_b64,
                        &content_hash,
                    )
                    .await
                {
                    Ok(reg) => (
                        reg.account_id,
                        reg.session_token.to_string(),
                        reg.expires_at,
                        reg.revision,
                        false,
                        Some(reg.updated_at),
                    ),
                    Err(RemoteRegisterError::UsernameTaken) => {
                        return Err("That username is already taken".into());
                    }
                    Err(RemoteRegisterError::Unavailable(msg))
                    | Err(RemoteRegisterError::Rejected(msg)) => return Err(msg),
                }
            } else {
                if self.vault_path(&username).exists() {
                    return Err("An account with this username already exists on this device.".into());
                }
                (
                    format!("local-{}", &sha256_hex(username.as_bytes())[..16]),
                    String::new(),
                    String::new(),
                    1,
                    true,
                    None,
                )
            };

        let next_state = initial_profile.apply_to_device_state(guest_state);
        let sess = ActiveAccountSession {
            username,
            account_id,
            kdf_salt: salt,
            kdf_params,
            vault_key: keys.vault_key,
            session_token: Zeroizing::new(session_token),
            expires_at,
            remember_device,
            revision,
            last_synced_at: synced_at,
            pending_sync,
            last_sync_error: None,
            profile: initial_profile,
            content_hash,
        };
        self.persist_session_envelope(&sess)?;
        {
            let mut g = self
                .active
                .write()
                .map_err(|_| "Account lock poisoned".to_string())?;
            *g = Some(sess);
        }
        Ok(AccountAuthResponse {
            status: self.status(),
            state: next_state,
        })
    }

    pub async fn sign_in(
        &self,
        client: &Client,
        raw_username: &str,
        password: &str,
        guest_state: &PersistedState,
        merge_guest_data: bool,
        remember_device: bool,
        sync_mode_override: Option<&str>,
        sync_server_override: Option<&str>,
    ) -> Result<AccountAuthResponse, String> {
        let username = normalize_username(raw_username)?;
        validate_new_password(&username, password)?;
        self.apply_sync_override(sync_mode_override, sync_server_override)?;
        let server_url = self.get_sync_server_url();
        let local_env: Option<LocalVaultEnvelope> = fs::read_to_string(self.vault_path(&username))
            .ok()
            .and_then(|raw| serde_json::from_str(&raw).ok());

        // Attempt remote sign-in when sync server URL is configured
        let remote_attempt = if !server_url.is_empty() {
            Some(
                self.sign_in_remote(client, &server_url, &username, password)
                    .await,
            )
        } else {
            None
        };

        let now_ms = now_epoch_ms();
        let sess = match remote_attempt {
            Some(Ok(remote)) => {
                let mut profile = remote.profile;
                let mut needs_push = false;

                // Merge any pending local offline edits for this same account
                if let Some(ref env) = local_env {
                    if env.pending_sync {
                        if let Ok(plain_local) = open_vault_bytes(
                            &remote.vault_key,
                            &username,
                            env.revision,
                            &env.vault.nonce_b64,
                            &env.vault.ciphertext_b64,
                        ) {
                            if let Ok(local_prof) =
                                serde_json::from_slice::<PortableProfileV1>(&plain_local)
                            {
                                profile = merge_portable_profiles(&local_prof, &profile, now_ms);
                                needs_push = true;
                            }
                        }
                    }
                }
                if merge_guest_data {
                    let guest_prof = PortableProfileV1::from_guest_merge(guest_state, now_ms);
                    profile = merge_portable_profiles(&guest_prof, &profile, now_ms);
                    needs_push = true;
                }
                let hash = profile.content_hash();
                ActiveAccountSession {
                    username: username.clone(),
                    account_id: remote.account_id,
                    kdf_salt: remote.kdf_salt,
                    kdf_params: remote.kdf_params,
                    vault_key: remote.vault_key,
                    session_token: remote.session_token,
                    expires_at: remote.expires_at,
                    remember_device,
                    revision: remote.revision,
                    last_synced_at: Some(remote.updated_at),
                    pending_sync: needs_push && hash != remote.remote_content_hash,
                    last_sync_error: None,
                    profile,
                    content_hash: hash,
                }
            }
            Some(Err(RemoteSignInError::Auth(msg))) => {
                // Auto-promote legacy local-only vault if credentials unlock it on this device
                if let Some(env) = local_env.filter(|e| e.account_id.starts_with("local-")) {
                    if let Ok((mut unlocked, auth_secret)) = self
                        .unlock_local_envelope(
                            env,
                            &username,
                            password,
                            guest_state,
                            merge_guest_data,
                            remember_device,
                            None,
                        )
                        .await
                    {
                        let plain_bytes = serde_json::to_vec(&unlocked.profile)
                            .map_err(|e| format!("Failed serializing vault: {e}"))?;
                        let (nonce_b64, ciphertext_b64) =
                            seal_vault_bytes(&unlocked.vault_key, &username, 1, &plain_bytes)?;
                        match self
                            .register_remote_vault(
                                client,
                                &server_url,
                                &username,
                                &unlocked.kdf_salt,
                                &unlocked.kdf_params,
                                &auth_secret,
                                &nonce_b64,
                                &ciphertext_b64,
                                &unlocked.content_hash,
                            )
                            .await
                        {
                            Ok(reg) => {
                                unlocked.account_id = reg.account_id;
                                unlocked.session_token = reg.session_token;
                                unlocked.expires_at = reg.expires_at;
                                unlocked.revision = reg.revision;
                                unlocked.pending_sync = false;
                                unlocked.last_synced_at = Some(reg.updated_at);
                                unlocked.last_sync_error = None;
                                unlocked
                            }
                            Err(RemoteRegisterError::Unavailable(net_err)) => {
                                unlocked.pending_sync = true;
                                unlocked.last_sync_error = Some(net_err);
                                unlocked
                            }
                            Err(RemoteRegisterError::UsernameTaken) => {
                                return Err(format!(
                                    "@{username} is already registered on this sync server with a different password."
                                ));
                            }
                            Err(RemoteRegisterError::Rejected(err)) => return Err(err),
                        }
                    } else {
                        return Err(msg);
                    }
                } else {
                    return Err(msg);
                }
            }
            Some(Err(RemoteSignInError::Network(net_err))) => {
                // Graceful offline unlock if an encrypted local vault exists for this user
                let Some(env) = local_env else {
                    return Err(net_err);
                };
                let (unlocked, _) = self
                    .unlock_local_envelope(
                        env,
                        &username,
                        password,
                        guest_state,
                        merge_guest_data,
                        remember_device,
                        Some(net_err),
                    )
                    .await?;
                unlocked
            }
            None => {
                let Some(env) = local_env else {
                    return Err(
                        "No local account found for that username. Switch Sync Mode to Cadence Cloud in Advanced to sign in from another device, or create an account."
                            .into(),
                    );
                };
                let (unlocked, _) = self
                    .unlock_local_envelope(
                        env,
                        &username,
                        password,
                        guest_state,
                        merge_guest_data,
                        remember_device,
                        None,
                    )
                    .await?;
                unlocked
            }
        };

        self.persist_session_envelope(&sess)?;
        let need_push_now = sess.pending_sync && !server_url.is_empty() && !sess.session_token.is_empty();
        let next_state = sess.profile.apply_to_device_state(guest_state);
        {
            let mut g = self
                .active
                .write()
                .map_err(|_| "Account lock poisoned".to_string())?;
            *g = Some(sess);
        }
        if need_push_now {
            let sync_res = self.sync_now(client, &next_state).await;
            if let Ok(sr) = sync_res {
                return Ok(AccountAuthResponse {
                    status: sr.status,
                    state: sr.state.unwrap_or(next_state),
                });
            }
        }
        Ok(AccountAuthResponse {
            status: self.status(),
            state: next_state,
        })
    }

    /// Promotes an active local-only encrypted account (or one switched to a new sync server)
    /// onto the currently configured sync server, merging cleanly via CRDT if `@username` already
    /// exists on the server with the same password.
    pub async fn connect_active_account_to_sync(
        &self,
        client: &Client,
        password: &str,
        current_device_state: &PersistedState,
    ) -> Result<AccountAuthResponse, String> {
        validate_password(password)?;
        let server_url = self.get_sync_server_url();
        if server_url.is_empty() {
            return Err("Switch Sync Mode to Cadence Cloud or a Custom Server first.".into());
        }

        let (username, salt, kdf_params, active_vk) = {
            let g = self
                .active
                .read()
                .map_err(|_| "Account lock poisoned".to_string())?;
            let Some(s) = g.as_ref() else {
                return Err("Sign in to connect your account to sync.".into());
            };
            (
                s.username.clone(),
                s.kdf_salt,
                s.kdf_params.clone(),
                Zeroizing::new(*s.vault_key),
            )
        };

        let u_clone = username.clone();
        let p_clone = Zeroizing::new(password.to_string());
        let kdf_clone = kdf_params.clone();
        let keys = tokio::task::spawn_blocking(move || {
            derive_keys(&u_clone, &p_clone, &salt, &kdf_clone)
        })
        .await
        .map_err(|e| format!("Key derivation failed: {e}"))??;
        if *keys.vault_key != *active_vk {
            return Err("Incorrect password.".into());
        }

        let sync_guard = self.sync_lock.lock().await;
        let (local_prof, local_hash) = {
            let g = self
                .active
                .read()
                .map_err(|_| "Account lock poisoned".to_string())?;
            let Some(s) = g.as_ref() else {
                return Err("Not signed in.".into());
            };
            if s.username != username {
                return Err("Active account changed while connecting sync.".into());
            }
            (s.profile.clone(), s.content_hash.clone())
        };

        let plain_bytes = serde_json::to_vec(&local_prof)
            .map_err(|e| format!("Failed serializing vault: {e}"))?;
        let (nonce_b64, ciphertext_b64) =
            seal_vault_bytes(&keys.vault_key, &username, 1, &plain_bytes)?;

        match self
            .register_remote_vault(
                client,
                &server_url,
                &username,
                &salt,
                &kdf_params,
                &keys.auth_secret,
                &nonce_b64,
                &ciphertext_b64,
                &local_hash,
            )
            .await
        {
            Ok(reg) => {
                let (next_state, snap) = {
                    let mut g = self
                        .active
                        .write()
                        .map_err(|_| "Account lock poisoned".to_string())?;
                    let Some(s) = g.as_mut() else {
                        return Err("Not signed in.".into());
                    };
                    s.account_id = reg.account_id;
                    s.session_token = reg.session_token;
                    s.expires_at = reg.expires_at;
                    s.revision = reg.revision;
                    s.last_synced_at = Some(reg.updated_at);
                    s.pending_sync = false;
                    s.last_sync_error = None;
                    let state = s.profile.apply_to_device_state(current_device_state);
                    (state, Self::clone_session(s))
                };
                self.persist_session_envelope(&snap)?;
                drop(sync_guard);
                Ok(AccountAuthResponse {
                    status: self.status(),
                    state: next_state,
                })
            }
            Err(RemoteRegisterError::UsernameTaken) => {
                // Username exists on server: try authenticating with same password and CRDT-merging
                let remote = match self
                    .sign_in_remote(client, &server_url, &username, password)
                    .await
                {
                    Ok(r) => r,
                    Err(RemoteSignInError::Auth(_)) => {
                        return Err(format!(
                            "@{username} is already registered on this sync server with a different password."
                        ));
                    }
                    Err(RemoteSignInError::Network(net_err)) => return Err(net_err),
                };
                let merged = merge_portable_profiles(&local_prof, &remote.profile, now_epoch_ms());
                let merged_hash = merged.content_hash();
                let need_push = merged_hash != remote.remote_content_hash;
                let next_state = merged.apply_to_device_state(current_device_state);
                let snap = {
                    let mut g = self
                        .active
                        .write()
                        .map_err(|_| "Account lock poisoned".to_string())?;
                    let Some(s) = g.as_mut() else {
                        return Err("Not signed in.".into());
                    };
                    s.account_id = remote.account_id;
                    s.kdf_salt = remote.kdf_salt;
                    s.kdf_params = remote.kdf_params;
                    s.vault_key = remote.vault_key;
                    s.session_token = remote.session_token;
                    s.expires_at = remote.expires_at;
                    s.revision = remote.revision;
                    s.last_synced_at = Some(remote.updated_at);
                    s.pending_sync = need_push;
                    s.last_sync_error = None;
                    s.profile = merged;
                    s.content_hash = merged_hash;
                    Self::clone_session(s)
                };
                self.persist_session_envelope(&snap)?;
                drop(sync_guard);
                if need_push {
                    if let Ok(sr) = self.sync_now(client, &next_state).await {
                        return Ok(AccountAuthResponse {
                            status: sr.status,
                            state: sr.state.unwrap_or(next_state),
                        });
                    }
                }
                Ok(AccountAuthResponse {
                    status: self.status(),
                    state: next_state,
                })
            }
            Err(RemoteRegisterError::Unavailable(msg))
            | Err(RemoteRegisterError::Rejected(msg)) => Err(msg),
        }
    }

    async fn unlock_local_envelope(
        &self,
        env: LocalVaultEnvelope,
        username: &str,
        password: &str,
        guest_state: &PersistedState,
        merge_guest_data: bool,
        remember_device: bool,
        offline_err: Option<String>,
    ) -> Result<(ActiveAccountSession, Zeroizing<[u8; 32]>), String> {
        let salt_vec = b64url_decode(&env.kdf_salt_b64)?;
        if salt_vec.len() != 16 {
            return Err("Corrupt local account salt".into());
        }
        let mut salt = [0u8; 16];
        salt.copy_from_slice(&salt_vec);

        let u_clone = username.to_string();
        let p_clone = Zeroizing::new(password.to_string());
        let kdf_clone = env.kdf_params.clone();
        let keys = tokio::task::spawn_blocking(move || {
            derive_keys(&u_clone, &p_clone, &salt, &kdf_clone)
        })
        .await
        .map_err(|e| format!("Key derivation failed: {e}"))??;

        let plain = open_vault_bytes(
            &keys.vault_key,
            username,
            env.revision,
            &env.vault.nonce_b64,
            &env.vault.ciphertext_b64,
        )
        .map_err(|_| "Invalid username or password".to_string())?;
        let mut profile: PortableProfileV1 =
            serde_json::from_slice(&plain).map_err(|_| "Corrupt local vault JSON".to_string())?;
        let mut pending = env.pending_sync;
        if merge_guest_data {
            let now_ms = now_epoch_ms();
            let guest_prof = PortableProfileV1::from_guest_merge(guest_state, now_ms);
            profile = merge_portable_profiles(&guest_prof, &profile, now_ms);
            pending = true;
        }
        let hash = profile.content_hash();
        Ok((
            ActiveAccountSession {
                username: username.to_string(),
                account_id: env.account_id,
                kdf_salt: salt,
                kdf_params: env.kdf_params,
                vault_key: keys.vault_key,
                session_token: Zeroizing::new(String::new()),
                expires_at: String::new(),
                remember_device,
                revision: env.revision,
                last_synced_at: None,
                pending_sync: pending,
                last_sync_error: offline_err,
                profile,
                content_hash: hash,
            },
            keys.auth_secret,
        ))
    }

    async fn sign_in_remote(
        &self,
        client: &Client,
        server_url: &str,
        username: &str,
        password: &str,
    ) -> Result<RemoteLoginData, RemoteSignInError> {
        let is_cloud = is_cloud_sync_url(server_url);
        let params_resp = client
            .post(format!("{server_url}/v1/auth/params"))
            .timeout(SYNC_HTTP_TIMEOUT)
            .json(&json!({ "username": username }))
            .send()
            .await
            .map_err(|e| {
                let prefix = if is_cloud {
                    "Could not reach Cadence Cloud Sync"
                } else {
                    "Could not reach sync server"
                };
                RemoteSignInError::Network(format!("{prefix}: {e}"))
            })?;
        let p_code = params_resp.status().as_u16();
        let p_val: Value = params_resp.json().await.unwrap_or(Value::Null);
        if p_code >= 500 || p_code == 429 {
            return Err(RemoteSignInError::Network(format_sync_http_error(
                p_code,
                &p_val,
                is_cloud,
                "Sync server temporarily unavailable",
            )));
        }
        if p_code != 200 {
            let msg = format_sync_http_error(
                p_code,
                &p_val,
                is_cloud,
                "Unable to fetch sign-in parameters",
            );
            return Err(RemoteSignInError::Auth(msg));
        }
        let salt_b64 = p_val
            .get("kdfSaltB64")
            .and_then(|v| v.as_str())
            .ok_or_else(|| RemoteSignInError::Network("Missing KDF salt".into()))?;
        let salt_vec = b64url_decode(salt_b64).map_err(RemoteSignInError::Network)?;
        if salt_vec.len() != 16 {
            return Err(RemoteSignInError::Network("Invalid KDF salt length".into()));
        }
        let mut salt = [0u8; 16];
        salt.copy_from_slice(&salt_vec);
        let kdf_params: KdfParams = serde_json::from_value(
            p_val.get("kdfParams").cloned().unwrap_or(Value::Null),
        )
        .map_err(|e| RemoteSignInError::Network(format!("Invalid KDF params: {e}")))?;

        let u_clone = username.to_string();
        let p_clone = Zeroizing::new(password.to_string());
        let kdf_clone = kdf_params.clone();
        let keys = tokio::task::spawn_blocking(move || {
            derive_keys(&u_clone, &p_clone, &salt, &kdf_clone)
        })
        .await
        .map_err(|e| RemoteSignInError::Auth(format!("Key derivation failed: {e}")))?
        .map_err(RemoteSignInError::Auth)?;

        let login_resp = client
            .post(format!("{server_url}/v1/auth/login"))
            .timeout(SYNC_HTTP_TIMEOUT)
            .json(&json!({
                "username": username,
                "authSecretB64": b64url_encode(&*keys.auth_secret),
            }))
            .send()
            .await
            .map_err(|e| {
                let prefix = if is_cloud {
                    "Could not reach Cadence Cloud Sync"
                } else {
                    "Could not reach sync server"
                };
                RemoteSignInError::Network(format!("{prefix}: {e}"))
            })?;
        let l_code = login_resp.status().as_u16();
        let l_val: Value = login_resp.json().await.unwrap_or(Value::Null);
        if l_code >= 500 || l_code == 429 {
            return Err(RemoteSignInError::Network(format_sync_http_error(
                l_code,
                &l_val,
                is_cloud,
                "Sync server temporarily unavailable",
            )));
        }
        if l_code != 200 {
            let msg = format_sync_http_error(
                l_code,
                &l_val,
                is_cloud,
                "Invalid username or password",
            );
            return Err(RemoteSignInError::Auth(msg));
        }

        let revision = l_val.get("revision").and_then(|v| v.as_u64()).unwrap_or(1);
        let updated_at = l_val
            .get("updatedAt")
            .and_then(|v| v.as_str())
            .map(str::to_string)
            .unwrap_or_else(now_iso_utc);
        let vault: EncryptedVaultWire =
            serde_json::from_value(l_val.get("vault").cloned().unwrap_or(Value::Null))
                .map_err(|e| RemoteSignInError::Auth(format!("Invalid remote vault: {e}")))?;
        let plain = open_vault_bytes(
            &keys.vault_key,
            username,
            revision,
            &vault.nonce_b64,
            &vault.ciphertext_b64,
        )
        .map_err(RemoteSignInError::Auth)?;
        let profile: PortableProfileV1 = serde_json::from_slice(&plain)
            .map_err(|e| RemoteSignInError::Auth(format!("Invalid decrypted profile: {e}")))?;

        Ok(RemoteLoginData {
            account_id: l_val
                .get("accountId")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string(),
            session_token: Zeroizing::new(
                l_val
                    .get("sessionToken")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string(),
            ),
            expires_at: l_val
                .get("expiresAt")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string(),
            kdf_salt: salt,
            kdf_params,
            vault_key: keys.vault_key,
            revision,
            updated_at,
            remote_content_hash: vault.content_hash,
            profile,
        })
    }

    /// Synchronizes local encrypted vault with remote sync server (pushing pending edits or pulling remote updates,
    /// with automatic 409 Conflict CRDT 3-way merge and retry).
    pub async fn sync_now(
        &self,
        client: &Client,
        current_device_state: &PersistedState,
    ) -> Result<SyncResult, String> {
        let server_url = self.get_sync_server_url();
        if server_url.is_empty() {
            return Ok(SyncResult {
                status: self.status(),
                state: None,
                changed: false,
            });
        }

        let _sync_guard = self.sync_lock.lock().await;
        let start_edit_gen = self.edit_gen.load(Ordering::SeqCst);
        let snap = {
            let g = self
                .active
                .read()
                .map_err(|_| "Account lock poisoned".to_string())?;
            let Some(s) = g.as_ref() else {
                return Ok(SyncResult {
                    status: self.status(),
                    state: None,
                    changed: false,
                });
            };
            if s.session_token.is_empty() {
                return Err("Sign in again while online to connect this local account to the sync server.".into());
            }
            (
                s.username.clone(),
                Zeroizing::new(*s.vault_key),
                Zeroizing::new(s.session_token.to_string()),
                s.revision,
                s.pending_sync,
                s.profile.clone(),
                s.content_hash.clone(),
            )
        };
        let (username, vault_key, session_token, mut rev, mut pending_push, mut local_prof, mut local_hash) =
            snap;

        let mut merged_from_remote = false;

        // If no pending local edits, issue conditional GET with If-None-Match (304 = 0 bytes)
        if !pending_push {
            let resp = match client
                .get(format!("{server_url}/v1/vault"))
                .timeout(SYNC_HTTP_TIMEOUT)
                .header(reqwest::header::AUTHORIZATION, format!("Bearer {}", &*session_token))
                .header(reqwest::header::IF_NONE_MATCH, format!("\"{rev}\""))
                .send()
                .await
            {
                Ok(r) => r,
                Err(e) => {
                    self.set_sync_error(Some(format!("Offline: {e}")));
                    return Ok(SyncResult {
                        status: self.status(),
                        state: None,
                        changed: false,
                    });
                }
            };
            let code = resp.status().as_u16();
            if code == 304 {
                self.mark_synced_clean(&username, start_edit_gen, rev, now_iso_utc(), None);
                return Ok(SyncResult {
                    status: self.status(),
                    state: None,
                    changed: false,
                });
            }
            if code == 401 {
                self.set_sync_error(Some("Session expired — sign in again to resume sync".into()));
                return Err("Session expired — please sign in again.".into());
            }
            if code != 200 {
                let err_val: Value = resp.json().await.unwrap_or(Value::Null);
                let msg = format_sync_http_error(
                    code,
                    &err_val,
                    is_cloud_sync_url(&server_url),
                    &format!("Sync server returned HTTP {code}"),
                );
                self.set_sync_error(Some(msg.clone()));
                if code >= 500 {
                    return Ok(SyncResult {
                        status: self.status(),
                        state: None,
                        changed: false,
                    });
                }
                return Err(msg);
            }
            let val: Value = resp
                .json()
                .await
                .map_err(|e| format!("Invalid sync payload: {e}"))?;
            let remote_rev = val.get("revision").and_then(|v| v.as_u64()).unwrap_or(rev);
            let remote_upd = val
                .get("updatedAt")
                .and_then(|v| v.as_str())
                .map(str::to_string)
                .unwrap_or_else(now_iso_utc);
            let remote_vault: EncryptedVaultWire =
                serde_json::from_value(val.get("vault").cloned().unwrap_or(Value::Null))
                    .map_err(|e| format!("Invalid remote vault: {e}"))?;
            let plain = open_vault_bytes(
                &vault_key,
                &username,
                remote_rev,
                &remote_vault.nonce_b64,
                &remote_vault.ciphertext_b64,
            )?;
            let remote_prof: PortableProfileV1 =
                serde_json::from_slice(&plain).map_err(|e| format!("Corrupt remote profile: {e}"))?;
            let now_ms = now_epoch_ms();
            let merged = merge_portable_profiles(&local_prof, &remote_prof, now_ms);
            let merged_hash = merged.content_hash();
            if merged_hash == remote_prof.content_hash() || merged_hash == remote_vault.content_hash {
                // Pure pull fast-forward (zero redundant PUT)
                let final_prof = self.commit_synced_profile(
                    &username,
                    start_edit_gen,
                    remote_rev,
                    remote_upd,
                    merged,
                    merged_hash,
                    false,
                )?;
                let applied = final_prof.map(|p| p.apply_to_device_state(current_device_state));
                return Ok(SyncResult {
                    status: self.status(),
                    state: applied.clone(),
                    changed: applied.is_some(),
                });
            }
            // Local had undigested delta -> proceed to CAS push
            local_prof = merged;
            local_hash = merged_hash;
            rev = remote_rev;
            pending_push = true;
            merged_from_remote = true;
        }

        // Push loop with optimistic CAS and automatic 409 Conflict CRDT merge (max 3 attempts)
        if pending_push {
            for _attempt in 0..3 {
                let target_rev = rev + 1;
                let plain = serde_json::to_vec(&local_prof)
                    .map_err(|e| format!("Serialize vault error: {e}"))?;
                let (nonce_b64, ciphertext_b64) =
                    seal_vault_bytes(&vault_key, &username, target_rev, &plain)?;
                let body = json!({
                    "baseRevision": rev,
                    "vault": {
                        "nonceB64": nonce_b64,
                        "ciphertextB64": ciphertext_b64,
                        "contentHash": local_hash,
                    }
                });
                let resp = match client
                    .put(format!("{server_url}/v1/vault"))
                    .timeout(SYNC_HTTP_TIMEOUT)
                    .header(reqwest::header::AUTHORIZATION, format!("Bearer {}", &*session_token))
                    .json(&body)
                    .send()
                    .await
                {
                    Ok(r) => r,
                    Err(e) => {
                        self.set_sync_error(Some(format!("Offline: {e}")));
                        return Ok(SyncResult {
                            status: self.status(),
                            state: None,
                            changed: false,
                        });
                    }
                };
                let code = resp.status().as_u16();
                if code == 200 {
                    let val: Value = resp.json().await.unwrap_or(Value::Null);
                    let final_rev = val
                        .get("revision")
                        .and_then(|v| v.as_u64())
                        .unwrap_or(target_rev);
                    let upd = val
                        .get("updatedAt")
                        .and_then(|v| v.as_str())
                        .map(str::to_string)
                        .unwrap_or_else(now_iso_utc);
                    let final_prof = self.commit_synced_profile(
                        &username,
                        start_edit_gen,
                        final_rev,
                        upd,
                        local_prof,
                        local_hash,
                        false,
                    )?;
                    let applied = if merged_from_remote {
                        final_prof.map(|p| p.apply_to_device_state(current_device_state))
                    } else {
                        None
                    };
                    return Ok(SyncResult {
                        status: self.status(),
                        state: applied.clone(),
                        changed: merged_from_remote && applied.is_some(),
                    });
                }
                if code == 409 {
                    let val: Value = resp
                        .json()
                        .await
                        .map_err(|e| format!("Invalid conflict response: {e}"))?;
                    let remote_rev = val
                        .get("revision")
                        .and_then(|v| v.as_u64())
                        .unwrap_or(rev + 1);
                    let remote_vault: EncryptedVaultWire =
                        serde_json::from_value(val.get("vault").cloned().unwrap_or(Value::Null))
                            .map_err(|e| format!("Invalid conflict vault: {e}"))?;
                    let plain_remote = open_vault_bytes(
                        &vault_key,
                        &username,
                        remote_rev,
                        &remote_vault.nonce_b64,
                        &remote_vault.ciphertext_b64,
                    )?;
                    let remote_prof: PortableProfileV1 = serde_json::from_slice(&plain_remote)
                        .map_err(|e| format!("Corrupt conflict profile: {e}"))?;
                    let now_ms = now_epoch_ms();
                    local_prof = merge_portable_profiles(&local_prof, &remote_prof, now_ms);
                    local_hash = local_prof.content_hash();
                    rev = remote_rev;
                    merged_from_remote = true;
                    continue;
                }
                if code == 401 {
                    self.set_sync_error(Some("Session expired — sign in again".into()));
                    return Err("Session expired — please sign in again.".into());
                }
                let err_val: Value = resp.json().await.unwrap_or(Value::Null);
                let msg = format_sync_http_error(
                    code,
                    &err_val,
                    is_cloud_sync_url(&server_url),
                    &format!("Sync push failed with HTTP {code}"),
                );
                self.set_sync_error(Some(msg.clone()));
                if code >= 500 {
                    return Ok(SyncResult {
                        status: self.status(),
                        state: None,
                        changed: false,
                    });
                }
                return Err(msg);
            }
            return Err("Sync conflict persisted after 3 merge attempts; please retry.".into());
        }

        Ok(SyncResult {
            status: self.status(),
            state: None,
            changed: false,
        })
    }

    fn set_sync_error(&self, err: Option<String>) {
        if let Ok(mut g) = self.active.write() {
            if let Some(s) = g.as_mut() {
                s.last_sync_error = err;
            }
        }
    }

    fn mark_synced_clean(
        &self,
        expected_username: &str,
        start_edit_gen: u64,
        revision: u64,
        synced_at: String,
        err: Option<String>,
    ) {
        if let Ok(mut g) = self.active.write() {
            if let Some(s) = g.as_mut() {
                if s.username != expected_username {
                    return;
                }
                s.revision = revision;
                s.last_synced_at = Some(synced_at);
                if self.edit_gen.load(Ordering::SeqCst) == start_edit_gen {
                    s.pending_sync = false;
                }
                s.last_sync_error = err;
            }
        }
    }

    fn commit_synced_profile(
        &self,
        expected_username: &str,
        start_edit_gen: u64,
        revision: u64,
        updated_at: String,
        profile: PortableProfileV1,
        content_hash: String,
        pending_sync: bool,
    ) -> Result<Option<PortableProfileV1>, String> {
        let mut g = self
            .active
            .write()
            .map_err(|_| "Account lock poisoned".to_string())?;
        let Some(s) = g.as_mut() else {
            return Ok(None);
        };
        if s.username != expected_username {
            return Ok(None);
        }
        s.revision = revision;
        s.last_synced_at = Some(updated_at);
        s.last_sync_error = None;
        if self.edit_gen.load(Ordering::SeqCst) != start_edit_gen {
            // Preserve local edits made while network sync was in flight via CRDT merge
            let merged = merge_portable_profiles(&s.profile, &profile, now_epoch_ms());
            let merged_hash = merged.content_hash();
            s.pending_sync = merged_hash != content_hash || pending_sync;
            s.profile = merged.clone();
            s.content_hash = merged_hash;
            self.persist_session_envelope(s)?;
            return Ok(Some(merged));
        }
        s.pending_sync = pending_sync;
        s.profile = profile.clone();
        s.content_hash = content_hash;
        self.persist_session_envelope(s)?;
        Ok(Some(profile))
    }

    pub async fn sign_out(
        &self,
        client: &Client,
        guest_state: PersistedState,
    ) -> Result<AccountAuthResponse, String> {
        let server_url = self.get_sync_server_url();
        let token_opt = {
            let mut g = self
                .active
                .write()
                .map_err(|_| "Account lock poisoned".to_string())?;
            let prev = g.take();
            prev.map(|s| s.session_token)
        };
        let _ = fs::remove_file(self.session_path());
        if let Some(tok) = token_opt {
            if !server_url.is_empty() && !tok.is_empty() {
                let _ = client
                    .post(format!("{server_url}/v1/auth/logout"))
                    .timeout(Duration::from_secs(3))
                    .header(reqwest::header::AUTHORIZATION, format!("Bearer {}", &*tok))
                    .send()
                    .await;
            }
        }
        Ok(AccountAuthResponse {
            status: self.status(),
            state: guest_state,
        })
    }

    pub async fn change_password(
        &self,
        client: &Client,
        current_password: &str,
        new_password: &str,
    ) -> Result<AccountStatus, String> {
        validate_password(current_password)?;
        validate_new_password("", new_password)?;
        let _sync_guard = self.sync_lock.lock().await;
        let server_url = self.get_sync_server_url();

        let (username, old_salt, old_kdf, cur_rev, cur_profile, cur_hash, cur_token, remember) = {
            let g = self
                .active
                .read()
                .map_err(|_| "Account lock poisoned".to_string())?;
            let Some(s) = g.as_ref() else {
                return Err("Sign in to change your password.".into());
            };
            (
                s.username.clone(),
                s.kdf_salt,
                s.kdf_params.clone(),
                s.revision,
                s.profile.clone(),
                s.content_hash.clone(),
                Zeroizing::new(s.session_token.to_string()),
                s.remember_device,
            )
        };

        validate_new_password(&username, new_password)?;

        let new_salt = random_salt_16();
        let new_kdf = KdfParams::default();
        let u1 = username.clone();
        let p_old = Zeroizing::new(current_password.to_string());
        let p_new = Zeroizing::new(new_password.to_string());
        let new_kdf_clone = new_kdf.clone();
        let (old_keys, new_keys) = tokio::task::spawn_blocking(move || {
            let ok = derive_keys(&u1, &p_old, &old_salt, &old_kdf)?;
            let nk = derive_keys(&u1, &p_new, &new_salt, &new_kdf_clone)?;
            Ok::<_, String>((ok, nk))
        })
        .await
        .map_err(|e| format!("Key derivation failed: {e}"))??;

        // Verify current password against active vault key locally first
        {
            let g = self
                .active
                .read()
                .map_err(|_| "Account lock poisoned".to_string())?;
            let Some(s) = g.as_ref() else {
                return Err("Not signed in.".into());
            };
            if *old_keys.vault_key != *s.vault_key {
                return Err("Current password is incorrect.".into());
            }
        }

        let next_rev = cur_rev + 1;
        let plain = Zeroizing::new(
            serde_json::to_vec(&cur_profile)
                .map_err(|e| format!("Serialize profile failed: {e}"))?,
        );
        let (nonce_b64, ciphertext_b64) =
            seal_vault_bytes(&new_keys.vault_key, &username, next_rev, &plain)?;

        let (next_token, next_exp, final_rev, upd_iso, pending) =
            if !server_url.is_empty() && !cur_token.is_empty() {
                let resp = client
                    .post(format!("{server_url}/v1/auth/password"))
                    .timeout(SYNC_HTTP_TIMEOUT)
                    .header(reqwest::header::AUTHORIZATION, format!("Bearer {}", &*cur_token))
                    .json(&json!({
                        "oldAuthSecretB64": b64url_encode(&*old_keys.auth_secret),
                        "newAuthSecretB64": b64url_encode(&*new_keys.auth_secret),
                        "newKdfSaltB64": b64url_encode(&new_salt),
                        "newKdfParams": new_kdf,
                        "baseRevision": cur_rev,
                        "vault": {
                            "nonceB64": nonce_b64,
                            "ciphertextB64": ciphertext_b64,
                            "contentHash": cur_hash,
                        }
                    }))
                    .send()
                    .await
                    .map_err(|e| format!("Could not reach sync server: {e}"))?;
                let code = resp.status().as_u16();
                let val: Value = resp
                    .json()
                    .await
                    .map_err(|e| format!("Invalid server response: {e}"))?;
                if code != 200 {
                    let msg = val
                        .get("error")
                        .and_then(|v| v.as_str())
                        .unwrap_or("Password update failed");
                    return Err(msg.to_string());
                }
                (
                    val.get("sessionToken")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string(),
                    val.get("expiresAt")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string(),
                    val.get("revision")
                        .and_then(|v| v.as_u64())
                        .unwrap_or(next_rev),
                    val.get("updatedAt")
                        .and_then(|v| v.as_str())
                        .map(str::to_string)
                        .unwrap_or_else(now_iso_utc),
                    false,
                )
            } else {
                (String::new(), String::new(), next_rev, now_iso_utc(), true)
            };

        {
            let mut g = self
                .active
                .write()
                .map_err(|_| "Account lock poisoned".to_string())?;
            if let Some(s) = g.as_mut() {
                s.kdf_salt = new_salt;
                s.kdf_params = new_kdf;
                s.vault_key = new_keys.vault_key;
                s.session_token = Zeroizing::new(next_token);
                s.expires_at = next_exp;
                s.remember_device = remember;
                s.revision = final_rev;
                s.last_synced_at = if pending { None } else { Some(upd_iso) };
                s.pending_sync = pending;
                s.last_sync_error = None;
                self.persist_session_envelope(s)?;
            }
        }
        Ok(self.status())
    }

    pub async fn delete_account(
        &self,
        client: &Client,
        password: &str,
        guest_state: PersistedState,
    ) -> Result<AccountAuthResponse, String> {
        validate_password(password)?;
        let _sync_guard = self.sync_lock.lock().await;
        let server_url = self.get_sync_server_url();
        let (username, salt, kdf, active_vk, token) = {
            let g = self
                .active
                .read()
                .map_err(|_| "Account lock poisoned".to_string())?;
            let Some(s) = g.as_ref() else {
                return Err("Not signed in.".into());
            };
            (
                s.username.clone(),
                s.kdf_salt,
                s.kdf_params.clone(),
                Zeroizing::new(*s.vault_key),
                Zeroizing::new(s.session_token.to_string()),
            )
        };

        let u_clone = username.clone();
        let p_clone = Zeroizing::new(password.to_string());
        let keys = tokio::task::spawn_blocking(move || derive_keys(&u_clone, &p_clone, &salt, &kdf))
            .await
            .map_err(|e| format!("Key derivation failed: {e}"))??;
        if *keys.vault_key != *active_vk {
            return Err("Incorrect password.".into());
        }

        if !server_url.is_empty() && !token.is_empty() {
            let resp = client
                .delete(format!("{server_url}/v1/account"))
                .timeout(SYNC_HTTP_TIMEOUT)
                .header(reqwest::header::AUTHORIZATION, format!("Bearer {}", &*token))
                .json(&json!({ "authSecretB64": b64url_encode(&*keys.auth_secret) }))
                .send()
                .await
                .map_err(|e| format!("Could not reach sync server: {e}"))?;
            if !resp.status().is_success() {
                let val: Value = resp.json().await.unwrap_or(Value::Null);
                let msg = val
                    .get("error")
                    .and_then(|v| v.as_str())
                    .unwrap_or("Failed deleting remote account");
                return Err(msg.to_string());
            }
        }

        let _ = fs::remove_file(self.vault_path(&username));
        let _ = fs::remove_file(self.session_path());
        if let Ok(mut g) = self.active.write() {
            *g = None;
        }
        Ok(AccountAuthResponse {
            status: self.status(),
            state: guest_state,
        })
    }
}

struct RemoteRegisterData {
    account_id: String,
    session_token: Zeroizing<String>,
    expires_at: String,
    revision: u64,
    updated_at: String,
}

enum RemoteRegisterError {
    UsernameTaken,
    Unavailable(String),
    Rejected(String),
}

struct RemoteLoginData {
    account_id: String,
    session_token: Zeroizing<String>,
    expires_at: String,
    kdf_salt: [u8; 16],
    kdf_params: KdfParams,
    vault_key: Zeroizing<[u8; 32]>,
    revision: u64,
    updated_at: String,
    remote_content_hash: String,
    profile: PortableProfileV1,
}

enum RemoteSignInError {
    Auth(String),
    Network(String),
}
