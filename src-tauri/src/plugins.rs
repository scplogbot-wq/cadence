use flate2::{read::DeflateDecoder, Crc};
use reqwest::Client;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet, VecDeque};
use std::fs;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, RwLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use url::Url;

use crate::account_crypto::{decrypt_secret_field, random_hex_128, sha256_hex, try_encrypt_secret_field, SECRET_FIELD_PREFIX};
use crate::models::{PluginStateEntry, ProviderKind, ResolvedStream, Track};
use crate::providers::epoch_now;
use crate::store::atomic_replace_file;
use crate::stream_proxy::{is_private_or_local_host, is_private_or_local_ip, is_response_public_ip, validate_public_http_url, validate_public_http_url_dns};

pub const PLUGINS_ENABLED: bool = true;
pub const BUILTIN_MARKETPLACE_URL: &str = "https://cadence-self-omega.vercel.app/api/marketplace/v1/catalog";

pub fn default_marketplace_url() -> &'static str {
    match option_env!("CADENCE_MARKETPLACE_URL") {
        Some(url) if !url.trim().is_empty() => url.trim(),
        _ => BUILTIN_MARKETPLACE_URL,
    }
}

const PLUGIN_SCHEMA_VERSION: u32 = 1;
const MAX_ZIP_ENTRIES: usize = 128;
const MAX_ZIP_FILE_BYTES: usize = 10 * 1024 * 1024;
const MAX_ZIP_TOTAL_BYTES: usize = 25 * 1024 * 1024;
const MAX_PLUGIN_HTTP_BODY_BYTES: usize = 5 * 1024 * 1024;
const MAX_PLUGIN_HTTP_REQ_PER_MIN: usize = 90;
const MAX_PLUGIN_HTTP_TIMEOUT_MS: u64 = 28_000;
const DEFAULT_PLUGIN_HTTP_TIMEOUT_MS: u64 = 15_000;
const MAX_PLUGIN_HTTP_HEADERS: usize = 16;
const MAX_PLUGIN_HTTP_HEADER_NAME_LEN: usize = 64;
const MAX_PLUGIN_HTTP_HEADER_VAL_LEN: usize = 1024;
const MAX_PLUGIN_HTTP_REDIRECTS: usize = 5;
const MAX_CATALOG_BYTES: usize = 2 * 1024 * 1024;
const MAX_PLUGIN_STORAGE_BYTES: usize = 512 * 1024;
const MAX_PLUGIN_CSS_BYTES: usize = 256 * 1024;
const MAX_LOCAL_SCAN_TRACKS: usize = 4_000;
const CATALOG_CACHE_TTL_SECS: u64 = 300;

const VALID_PERMISSIONS: &[&str] = &[
    "themes", "shaders", "eq-presets", "audio-dsp", "provider:search", "provider:stream",
    "provider:lyrics", "commands", "network", "network:local", "local-folders", "storage",
    "ui:app", "ui:embed-video", "ui:customize", "ui:widget", "audio:control", "audio:reactive",
];
const VALID_WIDGET_SLOTS: &[&str] = &["titlebar", "sidebar", "transport", "stage-overlay"];
const AUDIO_EXTENSIONS: &[(&str, &str)] = &[
    ("mp3", "audio/mpeg"), ("flac", "audio/flac"), ("wav", "audio/wav"), ("ogg", "audio/ogg"),
    ("opus", "audio/ogg"), ("m4a", "audio/mp4"), ("aac", "audio/aac"), ("webm", "audio/webm"),
];
const VALID_DSP_FILTER_TYPES: &[&str] = &[
    "lowpass", "highpass", "bandpass", "lowshelf", "highshelf", "peaking", "notch", "allpass",
];
const MAX_LOCAL_SCAN_DEPTH: usize = 16;

fn parse_semver_tuple(raw: &str) -> Option<(u64, u64, u64)> {
    let core = raw.trim().trim_start_matches(['v', 'V']).split(['-', '+']).next()?.trim();
    if core.is_empty() { return None; }
    let mut parts = core.split('.');
    let maj = parts.next()?.parse::<u64>().ok()?;
    let min = parts.next().map(|s| s.parse::<u64>().ok()).unwrap_or(Some(0))?;
    let pat = parts.next().map(|s| s.parse::<u64>().ok()).unwrap_or(Some(0))?;
    if parts.next().is_some() { return None; }
    Some((maj, min, pat))
}

pub(crate) fn is_newer_semver(installed: &str, candidate: &str) -> bool {
    match (parse_semver_tuple(installed), parse_semver_tuple(candidate)) {
        (Some(inst), Some(cand)) => cand > inst,
        _ => candidate.trim() != installed.trim(),
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct PluginThemeContribution {
    pub id: String, pub name: String, pub polarity: String, pub accent: String,
    pub base: String, pub secondary: String, pub default_shader: String,
}
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct PluginShaderContribution {
    pub id: String, pub name: String, pub description: String, pub category: String,
    pub fill_scale: Option<f32>, pub fragment_source: String,
}
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct PluginEqPresetContribution { pub name: String, pub bands: Vec<f32>, pub preamp_db: Option<f32> }
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct PluginDspFilterContribution { pub filter_type: String, pub frequency: f32, pub q: Option<f32>, pub gain: Option<f32> }
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct PluginProviderContribution { pub id: String, pub label: String, pub badge: String, pub kind: String }
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct PluginCommandContribution { pub id: String, pub title: String, pub hint: Option<String> }
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct PluginAppContribution {
    pub id: String, pub title: String, pub subtitle: Option<String>,
    pub icon: String, pub entry_html: String, pub badge: Option<String>,
}
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct PluginUiSkinContribution {
    pub id: String, pub name: String, pub description: String,
    pub preview_image: Option<String>,
    pub layout: Value, pub typography: Value, pub surface: Value,
    pub tokens: HashMap<String, String>,
    pub css_file: Option<String>, pub custom_css: Option<String>,
}
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct PluginWidgetContribution {
    pub id: String, pub title: String, pub slot: String,
    pub entry_html: String, pub width_px: u16, pub height_px: u16,
    pub default_enabled: bool,
}
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct PluginContributions {
    pub themes: Vec<PluginThemeContribution>, pub shaders: Vec<PluginShaderContribution>,
    pub eq_presets: Vec<PluginEqPresetContribution>, pub audio_dsp: Vec<PluginDspFilterContribution>,
    pub providers: Vec<PluginProviderContribution>, pub commands: Vec<PluginCommandContribution>,
    pub apps: Vec<PluginAppContribution>,
    pub ui_skins: Vec<PluginUiSkinContribution>,
    pub widgets: Vec<PluginWidgetContribution>,
}
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct PluginSettingField {
    pub key: String, #[serde(rename = "type")] pub field_type: String, pub label: String,
    pub description: Option<String>, pub default: Value, pub placeholder: Option<String>, pub secret: bool,
}
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct PluginManifest {
    pub schema_version: u32, pub id: String, pub name: String, pub version: String,
    pub author: String, pub description: String, pub tagline: Option<String>,
    pub min_app_version: String, pub official: bool,
    pub category: String, pub license: String, pub homepage: String, pub entry: Option<String>,
    pub sha256: Option<String>, pub preview_image: Option<String>, pub icon_image: Option<String>,
    pub screenshots: Vec<String>, pub permissions: Vec<String>, pub allowed_hosts: Vec<String>,
    pub contributions: PluginContributions, pub settings_schema: Vec<PluginSettingField>,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledPluginRecord {
    pub manifest: PluginManifest, pub enabled: bool, pub source: String, pub install_path: String,
    pub approved_permissions: Vec<String>, pub settings: HashMap<String, Value>,
    pub entry_source: Option<String>, pub error: Option<String>,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OfficialCatalogEntry {
    pub manifest: PluginManifest, pub download_url: Option<String>, pub bundled: bool,
    pub installed: bool, pub enabled: bool, pub installed_version: Option<String>,
    pub update_available: bool, pub downloads: u64, pub package_size: u64,
    pub updated_at: Option<String>, pub featured: bool,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OfficialCatalogResponse {
    pub entries: Vec<OfficialCatalogEntry>, pub source: String, pub catalog_url: String, pub error: Option<String>,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginHttpRequest {
    pub url: String,
    pub method: Option<String>,
    pub headers: Option<HashMap<String, String>>,
    pub body: Option<String>,
    #[serde(default)]
    pub timeout_ms: Option<u64>,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginHttpResponse { pub status: u16, pub content_type: String, pub body: String }

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct PluginRegistryFile { catalog_url: String, installed: HashMap<String, InstalledMeta> }

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct InstalledMeta {
    enabled: bool, source: String, install_path: String,
    approved_permissions: Vec<String>, settings: HashMap<String, Value>,
}

pub fn validate_plugin_id(id: &str) -> Result<(), String> {
    let t = id.trim();
    if t.len() < 3 || t.len() > 64 { return Err("Plugin ID must be 3–64 characters.".into()); }
    if t.contains("..") { return Err("Plugin ID cannot contain '..'.".into()); }
    let bytes = t.as_bytes();
    if !(bytes[0].is_ascii_lowercase() || bytes[0].is_ascii_digit()) {
        return Err("Plugin ID must start with a lowercase letter or digit.".into());
    }
    if !bytes.iter().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'.' | b'-' | b'_')) {
        return Err("Plugin ID may only contain lowercase letters, digits, '.', '-', '_'.".into());
    }
    Ok(())
}

/// CE-8 fix: trim trailing dots AND spaces on stem so Windows reserved names like `"CON .txt"` are rejected.
fn is_windows_reserved_name(segment: &str) -> bool {
    let trimmed = segment.trim_end_matches(['.', ' ']);
    let stem = trimmed.split('.').next().unwrap_or(trimmed).trim_end_matches(' ');
    matches!(
        stem.to_ascii_uppercase().as_str(),
        "CON" | "PRN" | "AUX" | "NUL"
            | "COM1" | "COM2" | "COM3" | "COM4" | "COM5" | "COM6" | "COM7" | "COM8" | "COM9"
            | "LPT1" | "LPT2" | "LPT3" | "LPT4" | "LPT5" | "LPT6" | "LPT7" | "LPT8" | "LPT9"
    )
}

pub fn validate_relative_subpath(rel: &str) -> Result<PathBuf, String> {
    let cleaned = rel.trim().replace('\\', "/");
    if cleaned.is_empty() || cleaned.starts_with('/') || cleaned.contains(':') || cleaned.contains('\0') {
        return Err(format!("Unsafe relative plugin path: {rel}"));
    }
    let mut out = PathBuf::new();
    for comp in Path::new(&cleaned).components() {
        match comp {
            Component::Normal(seg) => {
                let Some(s) = seg.to_str() else { return Err(format!("Non-UTF-8 plugin path segment: {rel}")); };
                if s.ends_with('.') || s.ends_with(' ') || is_windows_reserved_name(s) {
                    return Err(format!("Disallowed filename in plugin package: {rel}"));
                }
                out.push(seg);
            }
            Component::CurDir => {}
            _ => return Err(format!("Path traversal rejected in plugin entry: {rel}")),
        }
    }
    if out.as_os_str().is_empty() { Err("Empty plugin path".into()) } else { Ok(out) }
}

fn is_valid_host_pattern(pattern: &str) -> bool {
    let h = pattern.trim().to_ascii_lowercase();
    if h.is_empty() || h.contains('/') || h.contains(' ') || h == "*" || h.contains("..") { return false; }
    if let Some(suf) = h.strip_prefix("*.") {
        !suf.is_empty() && suf.contains('.') && !suf.starts_with('.') && !suf.ends_with('.') && !suf.contains('*')
    } else {
        !h.contains('*') && !h.starts_with('.') && !h.ends_with('.')
    }
}

fn is_valid_hex_color(raw: &str) -> bool {
    let s = raw.trim();
    let Some(hex) = s.strip_prefix('#') else { return false; };
    (hex.len() == 3 || hex.len() == 6) && hex.bytes().all(|b| b.is_ascii_hexdigit())
}

pub fn validate_manifest(m: &PluginManifest) -> Result<(), String> {
    if m.schema_version != PLUGIN_SCHEMA_VERSION {
        return Err(format!("Unsupported plugin schemaVersion {} (expected {PLUGIN_SCHEMA_VERSION}).", m.schema_version));
    }
    validate_plugin_id(&m.id)?;
    if m.name.trim().is_empty() || m.name.len() > 80 { return Err("Plugin name must be 1–80 characters.".into()); }
    if m.version.trim().is_empty() || m.version.len() > 32 { return Err("Plugin version must be 1–32 characters.".into()); }
    let hp = m.homepage.trim();
    if !hp.is_empty() {
        if hp.len() > 256 { return Err("Plugin homepage URL must be 256 characters or fewer.".into()); }
        let u = Url::parse(hp).map_err(|_| "Plugin homepage must be a valid https:// URL.".to_string())?;
        if u.scheme() != "https" { return Err("Plugin homepage must use https://.".into()); }
    }
    for p in &m.permissions {
        if !VALID_PERMISSIONS.contains(&p.as_str()) { return Err(format!("Unknown plugin permission: '{p}'")); }
    }
    if let Some(entry) = m.entry.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let rel = validate_relative_subpath(entry)?;
        let ext = rel.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
        if ext != "js" && ext != "mjs" { return Err("Plugin entry script must be a .js or .mjs file.".into()); }
    }
    for host in &m.allowed_hosts {
        if !is_valid_host_pattern(host) { return Err(format!("Invalid allowedHost pattern: '{host}'")); }
    }
    for th in &m.contributions.themes {
        if th.id.trim().is_empty() || th.name.trim().is_empty() {
            return Err("Plugin theme contribution must define non-empty id and name.".into());
        }
        let pol = th.polarity.trim();
        if !pol.is_empty() && pol != "dark" && pol != "light" {
            return Err(format!("Plugin theme '{}' has invalid polarity '{}'.", th.id, th.polarity));
        }
        if !is_valid_hex_color(&th.accent) || !is_valid_hex_color(&th.base)
            || (!th.secondary.trim().is_empty() && !is_valid_hex_color(&th.secondary))
        {
            return Err(format!("Plugin theme '{}' must use valid hex colors (#RGB or #RRGGBB).", th.id));
        }
    }
    for eq in &m.contributions.eq_presets {
        if eq.name.trim().is_empty() || eq.bands.len() != 10 {
            return Err(format!("EQ preset '{}' must define exactly 10 bands.", eq.name));
        }
        if !eq.bands.iter().all(|b| b.is_finite()) || eq.preamp_db.map(|p| !p.is_finite()).unwrap_or(false) {
            return Err(format!("EQ preset '{}' contains non-finite gain values.", eq.name));
        }
    }
    for f in &m.contributions.audio_dsp {
        if !VALID_DSP_FILTER_TYPES.contains(&f.filter_type.as_str()) {
            return Err(format!("Invalid audioDsp filterType: '{}'.", f.filter_type));
        }
        if !f.frequency.is_finite() || !(20.0..=20_000.0).contains(&f.frequency) {
            return Err("audioDsp frequency must be a finite value between 20 and 20000 Hz.".into());
        }
        if let Some(q) = f.q {
            if !q.is_finite() || !(0.1..=24.0).contains(&q) {
                return Err("audioDsp Q must be a finite value between 0.1 and 24.".into());
            }
        }
        if let Some(g) = f.gain {
            if !g.is_finite() || !(-18.0..=18.0).contains(&g) {
                return Err("audioDsp gain must be a finite value between -18 and 18 dB.".into());
            }
        }
    }
    for sh in &m.contributions.shaders {
        if sh.id.trim().is_empty() || !sh.fragment_source.contains("fragColor") {
            return Err(format!("Shader '{}' must provide valid GLSL ES 3.00 fragmentSource.", sh.id));
        }
    }
    for app in &m.contributions.apps {
        if app.id.trim().is_empty() || app.title.trim().is_empty() {
            return Err("Plugin app contribution must define non-empty id and title.".into());
        }
        let rel = validate_relative_subpath(&app.entry_html)?;
        let ext = rel.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
        if ext != "html" && ext != "htm" { return Err(format!("Plugin app '{}' entryHtml must be an .html file.", app.id)); }
        if !m.permissions.iter().any(|p| p == "ui:app") {
            return Err(format!("Plugin app '{}' requires 'ui:app' permission in manifest.", app.id));
        }
    }
    if let Some(prev) = m.preview_image.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        validate_relative_subpath(prev)?;
    }
    if let Some(icon) = m.icon_image.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        validate_relative_subpath(icon)?;
    }
    for shot in &m.screenshots {
        if !shot.trim().is_empty() { validate_relative_subpath(shot)?; }
    }
    for skin in &m.contributions.ui_skins {
        if skin.id.trim().is_empty() || skin.name.trim().is_empty() {
            return Err("Plugin UI skin contribution must define non-empty id and name.".into());
        }
        if !m.permissions.iter().any(|p| p == "ui:customize") {
            return Err(format!("Plugin UI skin '{}' requires 'ui:customize' permission in manifest.", skin.id));
        }
        if let Some(cf) = skin.css_file.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            let rel = validate_relative_subpath(cf)?;
            let ext = rel.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
            if ext != "css" { return Err(format!("Plugin UI skin '{}' cssFile must be a .css file.", skin.id)); }
        }
        if let Some(raw_css) = skin.custom_css.as_deref() {
            if raw_css.len() > MAX_PLUGIN_CSS_BYTES {
                return Err(format!("Plugin UI skin '{}' customCss exceeds 256 KiB cap.", skin.id));
            }
        }
        if let Some(prev) = skin.preview_image.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            validate_relative_subpath(prev)?;
        }
        if let Some(wp) = skin.surface.get("wallpaper").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) {
            validate_relative_subpath(wp)?;
        }
        if let Some(fonts) = skin.typography.get("fontFiles").and_then(Value::as_array) {
            for f in fonts {
                if let Some(src) = f.get("src").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) {
                    validate_relative_subpath(src)?;
                }
            }
        }
    }
    for w in &m.contributions.widgets {
        if w.id.trim().is_empty() || w.title.trim().is_empty() {
            return Err("Plugin widget contribution must define non-empty id and title.".into());
        }
        if !VALID_WIDGET_SLOTS.contains(&w.slot.as_str()) {
            return Err(format!("Invalid plugin widget slot '{}'.", w.slot));
        }
        let rel = validate_relative_subpath(&w.entry_html)?;
        let ext = rel.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
        if ext != "html" && ext != "htm" { return Err(format!("Plugin widget '{}' entryHtml must be an .html file.", w.id)); }
        if !m.permissions.iter().any(|p| p == "ui:widget") {
            return Err(format!("Plugin widget '{}' requires 'ui:widget' permission in manifest.", w.id));
        }
        if !(32..=520).contains(&w.width_px) || !(20..=320).contains(&w.height_px) {
            return Err(format!("Plugin widget '{}' dimensions out of bounds (width 32..=520, height 20..=320).", w.id));
        }
    }
    Ok(())
}

pub fn host_matches_pattern(host: &str, pattern: &str) -> bool {
    let h = host.trim().trim_end_matches('.').to_ascii_lowercase();
    let p = pattern.trim().trim_end_matches('.').to_ascii_lowercase();
    if h.is_empty() || !is_valid_host_pattern(&p) { return false; }
    if let Some(suffix) = p.strip_prefix("*.") {
        h == suffix || h.ends_with(&format!(".{suffix}"))
    } else {
        h == p
    }
}

fn le16(b: &[u8], off: usize) -> u16 { u16::from_le_bytes([b[off], b[off + 1]]) }
fn le32(b: &[u8], off: usize) -> u32 { u32::from_le_bytes([b[off], b[off + 1], b[off + 2], b[off + 3]]) }

/// Pure-Rust ZIP extractor (Store + Deflate) with zip-slip, symlink, bomb, and CRC32 checks.
pub fn extract_zip_package(zip_bytes: &[u8], dest_dir: &Path) -> Result<(), String> {
    if zip_bytes.len() < 22 { return Err("Archive is too small to be a valid .cadence-plugin zip package.".into()); }
    let min_eocd = zip_bytes.len().saturating_sub(65_557);
    let eocd = (min_eocd..=zip_bytes.len() - 22).rev()
        .find(|&i| {
            zip_bytes[i..i + 4] == [0x50, 0x4b, 0x05, 0x06]
                && i + 22 + (le16(zip_bytes, i + 20) as usize) == zip_bytes.len()
        })
        .ok_or_else(|| "Invalid .cadence-plugin zip archive (missing or malformed EOCD).".to_string())?;
    let total_entries = le16(zip_bytes, eocd + 10) as usize;
    let cd_size = le32(zip_bytes, eocd + 12) as usize;
    let cd_offset = le32(zip_bytes, eocd + 16) as usize;
    if total_entries == 0 || total_entries > MAX_ZIP_ENTRIES {
        return Err(format!("Plugin archive entry count out of bounds ({total_entries})."));
    }
    if cd_offset.checked_add(cd_size).map(|e| e > eocd).unwrap_or(true) {
        return Err("Corrupted plugin zip central directory bounds.".into());
    }
    fs::create_dir_all(dest_dir).map_err(|e| format!("Failed creating plugin dir: {e}"))?;
    let mut cursor = cd_offset;
    let mut total_written = 0usize;
    let mut seen_paths: HashSet<String> = HashSet::with_capacity(total_entries);

    for _ in 0..total_entries {
        if cursor + 46 > cd_offset + cd_size || zip_bytes[cursor..cursor + 4] != [0x50, 0x4b, 0x01, 0x02] {
            return Err("Corrupted plugin zip central directory header.".into());
        }
        let method = le16(zip_bytes, cursor + 10);
        let expected_crc = le32(zip_bytes, cursor + 16);
        let comp_size = le32(zip_bytes, cursor + 20) as usize;
        let uncomp_size = le32(zip_bytes, cursor + 24) as usize;
        let name_len = le16(zip_bytes, cursor + 28) as usize;
        let extra_len = le16(zip_bytes, cursor + 30) as usize;
        let comment_len = le16(zip_bytes, cursor + 32) as usize;
        let ext_attr = le32(zip_bytes, cursor + 38);
        let lfh_offset = le32(zip_bytes, cursor + 42) as usize;

        let name_end = cursor + 46 + name_len;
        if name_end > cd_offset + cd_size { return Err("Truncated zip filename.".into()); }
        let raw_name = std::str::from_utf8(&zip_bytes[cursor + 46..name_end])
            .map_err(|_| "Non-UTF-8 filename in plugin archive.".to_string())?;
        cursor = name_end + extra_len + comment_len;

        if ((ext_attr >> 16) & 0o170000) == 0o120000 {
            return Err(format!("Symlinks are not permitted in plugin packages: {raw_name}"));
        }
        if raw_name.ends_with('/') || raw_name.ends_with('\\') { continue; }
        let rel = validate_relative_subpath(raw_name)?;
        let norm_key = rel.to_string_lossy().replace('\\', "/").to_ascii_lowercase();
        if !seen_paths.insert(norm_key) {
            return Err(format!("Duplicate entry rejected in plugin archive: {raw_name}"));
        }
        // CE-9 fix: bound comp_size BEFORE allocating (prevents Store-method RAM DoS on spoofed uncomp_size).
        if uncomp_size > MAX_ZIP_FILE_BYTES || comp_size > MAX_ZIP_FILE_BYTES {
            return Err(format!("Plugin file exceeds 10 MiB cap: {raw_name}"));
        }
        if method == 0 && comp_size != uncomp_size {
            return Err(format!("ZIP size mismatch for {raw_name}."));
        }
        if lfh_offset + 30 > zip_bytes.len() || zip_bytes[lfh_offset..lfh_offset + 4] != [0x50, 0x4b, 0x03, 0x04] {
            return Err("Corrupted zip local file header.".into());
        }
        let data_start = lfh_offset + 30 + le16(zip_bytes, lfh_offset + 26) as usize + le16(zip_bytes, lfh_offset + 28) as usize;
        let data_end = data_start.checked_add(comp_size).ok_or_else(|| "Zip offset overflow.".to_string())?;
        if data_end > zip_bytes.len() { return Err("Truncated zip file data.".into()); }
        let comp_slice = &zip_bytes[data_start..data_end];
        let out_bytes: Vec<u8> = match method {
            0 => comp_slice.to_vec(),
            8 => {
                let mut buf = Vec::with_capacity(uncomp_size.min(MAX_ZIP_FILE_BYTES));
                DeflateDecoder::new(comp_slice).take((MAX_ZIP_FILE_BYTES + 1) as u64)
                    .read_to_end(&mut buf).map_err(|e| format!("Failed decompressing {raw_name}: {e}"))?;
                if buf.len() > MAX_ZIP_FILE_BYTES { return Err(format!("Decompressed file exceeds 10 MiB cap: {raw_name}")); }
                buf
            }
            other => return Err(format!("Unsupported zip compression method {other} in {raw_name}.")),
        };
        if out_bytes.len() != uncomp_size { return Err(format!("ZIP size mismatch for {raw_name}.")); }
        let mut crc = Crc::new();
        crc.update(&out_bytes);
        if crc.sum() != expected_crc { return Err(format!("ZIP CRC32 integrity mismatch for {raw_name}.")); }
        total_written = total_written.saturating_add(out_bytes.len());
        if total_written > MAX_ZIP_TOTAL_BYTES { return Err("Plugin archive exceeds 25 MiB total decompressed limit.".into()); }
        let target = dest_dir.join(&rel);
        if let Some(parent) = target.parent() { fs::create_dir_all(parent).map_err(|e| format!("Failed creating subfolder: {e}"))?; }
        fs::write(&target, &out_bytes).map_err(|e| format!("Failed writing {raw_name}: {e}"))?;
    }
    Ok(())
}

struct CachedManifest {
    mtime: Option<SystemTime>,
    len: u64,
    manifest: PluginManifest,
}

#[derive(Clone)]
struct CachedLocalTrack {
    mtime: Option<SystemTime>,
    file_len: u64,
    canonical_path: PathBuf,
    mime: &'static str,
    track: Track,
    search_haystack: String,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedLocalTrackEntry {
    path: String,
    canonical_path: String,
    mtime_secs: u64,
    mtime_nanos: u32,
    file_len: u64,
    mime: String,
    track: Track,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedLocalIndexFile {
    version: u32,
    root: String,
    read_tags: bool,
    entries: Vec<PersistedLocalTrackEntry>,
}

fn system_time_to_pair(t: Option<SystemTime>) -> Option<(u64, u32)> {
    let d = t?.duration_since(UNIX_EPOCH).ok()?;
    Some((d.as_secs(), d.subsec_nanos()))
}

fn pair_to_system_time(secs: u64, nanos: u32) -> SystemTime {
    UNIX_EPOCH + Duration::new(secs, nanos)
}

fn static_mime_for_str(raw: &str) -> &'static str {
    AUDIO_EXTENSIONS
        .iter()
        .find(|(_, m)| m.eq_ignore_ascii_case(raw))
        .map(|(_, m)| *m)
        .unwrap_or("audio/mpeg")
}

struct LocalLibraryCache {
    root: PathBuf,
    dir_mtimes: Vec<(PathBuf, Option<SystemTime>)>,
    recursive: bool,
    read_tags: bool,
    scanned_at: Instant,
    entries: HashMap<PathBuf, CachedLocalTrack>,
    sorted_tracks: Vec<(Track, String)>,
}

const LOCAL_LIBRARY_FAST_TTL_SECS: u64 = 3;
static PLUGIN_TMP_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

fn write_atomic_unique(dst: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = dst.parent().ok_or_else(|| "Invalid destination path".to_string())?;
    fs::create_dir_all(parent).map_err(|e| format!("Failed creating parent dir: {e}"))?;
    let seq = PLUGIN_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let file_name = dst.file_name().and_then(|s| s.to_str()).unwrap_or("file");
    let tmp = parent.join(format!("{file_name}.tmp.{}.{seq}", std::process::id()));
    if let Err(e) = fs::write(&tmp, bytes) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("Failed writing temp file: {e}"));
    }
    if let Err(e) = atomic_replace_file(&tmp, dst) {
        let _ = fs::remove_file(&tmp);
        return Err(e);
    }
    Ok(())
}

pub struct PluginManager {
    data_dir: PathBuf,
    plugins_dir: PathBuf,
    bundled_dir: RwLock<Option<PathBuf>>,
    bundled_catalog_cache: RwLock<Option<(PathBuf, Value)>>,
    manifest_cache: RwLock<HashMap<PathBuf, CachedManifest>>,
    remote_cache: RwLock<Option<(String, Instant, Option<String>, Value)>>,
    registry: RwLock<PluginRegistryFile>,
    local_track_index: RwLock<HashMap<String, (PathBuf, String)>>,
    local_library_cache: RwLock<Option<LocalLibraryCache>>,
    http_rate: Mutex<HashMap<String, VecDeque<Instant>>>,
    storage_io_lock: Mutex<()>,
    no_redirect_client: Client,
    allow_loopback_catalog: AtomicBool,
}

impl PluginManager {
    pub fn open(data_dir: PathBuf) -> Self {
        let plugins_dir = data_dir.join("plugins");
        let _ = fs::create_dir_all(&plugins_dir);
        let reg = fs::read_to_string(plugins_dir.join("registry.json")).ok()
            .and_then(|s| serde_json::from_str::<PluginRegistryFile>(&s).ok()).unwrap_or_default();
        let no_redirect_client = Client::builder().redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(6)).timeout(Duration::from_secs(15)).build().unwrap_or_else(|_| Client::new());
        let pm = Self {
            data_dir, plugins_dir, bundled_dir: RwLock::new(None),
            bundled_catalog_cache: RwLock::new(None),
            manifest_cache: RwLock::new(HashMap::new()),
            remote_cache: RwLock::new(None),
            registry: RwLock::new(reg), local_track_index: RwLock::new(HashMap::new()),
            local_library_cache: RwLock::new(None),
            http_rate: Mutex::new(HashMap::new()),
            storage_io_lock: Mutex::new(()),
            no_redirect_client, allow_loopback_catalog: AtomicBool::new(false),
        };
        pm.migrate_plaintext_secret_settings();
        pm.hydrate_persisted_local_index();
        pm
    }

    fn local_index_path(&self) -> PathBuf {
        self.plugins_dir.join("local_index.json")
    }

    fn configured_local_library_root(&self) -> Option<PathBuf> {
        let g = self.registry.read().ok()?;
        let meta = g.installed.get("cadence.local-library")?;
        if !meta.enabled { return None; }
        let folder_raw = meta.settings.get("folderPath").and_then(Value::as_str)?.trim();
        if folder_raw.is_empty() { return None; }
        let root = fs::canonicalize(folder_raw).ok()?;
        if root.is_dir() { Some(root) } else { None }
    }

    fn hydrate_persisted_local_index(&self) {
        let Some(root) = self.configured_local_library_root() else { return; };
        let Ok(raw) = fs::read_to_string(self.local_index_path()) else { return; };
        let Ok(file) = serde_json::from_str::<PersistedLocalIndexFile>(&raw) else { return; };
        if file.version != 1 || Path::new(&file.root) != root { return; }
        let mut idx = HashMap::with_capacity(file.entries.len());
        for e in file.entries {
            let p = PathBuf::from(&e.canonical_path);
            if p.starts_with(&root) {
                idx.insert(e.track.source_id, (p, e.mime));
            }
        }
        if let Ok(mut g) = self.local_track_index.write() {
            *g = idx;
        }
    }

    fn load_persisted_local_entries(&self, root: &Path, read_tags: bool) -> HashMap<PathBuf, CachedLocalTrack> {
        let Ok(raw) = fs::read_to_string(self.local_index_path()) else { return HashMap::new(); };
        let Ok(file) = serde_json::from_str::<PersistedLocalIndexFile>(&raw) else { return HashMap::new(); };
        if file.version != 1 || file.read_tags != read_tags || Path::new(&file.root) != root {
            return HashMap::new();
        }
        let mut out = HashMap::with_capacity(file.entries.len());
        for e in file.entries {
            let canon = PathBuf::from(e.canonical_path);
            if !canon.starts_with(root) { continue; }
            let hay = crate::text_util::fold_diacritics_lower(&format!("{} {} {}", e.track.title, e.track.artist, e.track.album));
            out.insert(
                PathBuf::from(e.path),
                CachedLocalTrack {
                    mtime: Some(pair_to_system_time(e.mtime_secs, e.mtime_nanos)),
                    file_len: e.file_len,
                    canonical_path: canon,
                    mime: static_mime_for_str(&e.mime),
                    track: e.track,
                    search_haystack: hay,
                },
            );
        }
        out
    }

    fn save_persisted_local_index(&self, root: &Path, read_tags: bool, entries: &HashMap<PathBuf, CachedLocalTrack>) {
        let persisted = PersistedLocalIndexFile {
            version: 1,
            root: root.to_string_lossy().into_owned(),
            read_tags,
            entries: entries
                .iter()
                .filter_map(|(path, item)| {
                    let (secs, nanos) = system_time_to_pair(item.mtime)?;
                    Some(PersistedLocalTrackEntry {
                        path: path.to_string_lossy().into_owned(),
                        canonical_path: item.canonical_path.to_string_lossy().into_owned(),
                        mtime_secs: secs,
                        mtime_nanos: nanos,
                        file_len: item.file_len,
                        mime: item.mime.to_string(),
                        track: item.track.clone(),
                    })
                })
                .collect(),
        };
        if let Ok(bytes) = serde_json::to_vec(&persisted) {
            let _io = self.storage_io_lock.lock().unwrap_or_else(|e| e.into_inner());
            let _ = write_atomic_unique(&self.local_index_path(), &bytes);
        }
    }

    pub fn set_bundled_dir(&self, dir: PathBuf) {
        if dir.is_dir() {
            if let Ok(mut g) = self.bundled_dir.write() {
                *g = Some(dir);
            }
            if let Ok(mut c) = self.bundled_catalog_cache.write() {
                *c = None;
            }
        }
    }

    fn current_bundled_dir(&self) -> Option<PathBuf> {
        self.bundled_dir.read().ok().and_then(|g| g.clone())
    }

    fn bundled_package_path(&self, plugin_id: &str) -> Option<PathBuf> {
        validate_plugin_id(plugin_id).ok()?;
        let dir = self.current_bundled_dir()?;
        let candidate = dir.join(format!("{plugin_id}.cadence-plugin"));
        candidate.is_file().then_some(candidate)
    }

    fn secret_setting_keys(m: &PluginManifest) -> HashSet<&str> {
        m.settings_schema.iter().filter(|f| f.secret).map(|f| f.key.as_str()).collect()
    }

    fn encrypt_settings_for_disk(&self, m: &PluginManifest, settings: &HashMap<String, Value>) -> Result<HashMap<String, Value>, String> {
        let mut out = settings.clone();
        for key in Self::secret_setting_keys(m) {
            if let Some(Value::String(raw)) = out.get(key) {
                let clean: String = raw.chars().filter(|&c| !matches!(c, '\r' | '\n' | '\0')).collect();
                out.insert(key.to_string(), Value::String(try_encrypt_secret_field(&self.data_dir, &clean)?));
            }
        }
        Ok(out)
    }

    fn decrypt_settings_for_runtime(&self, m: &PluginManifest, settings: &HashMap<String, Value>) -> HashMap<String, Value> {
        let mut out = settings.clone();
        for key in Self::secret_setting_keys(m) {
            if let Some(Value::String(stored)) = out.get(key) {
                out.insert(key.to_string(), Value::String(decrypt_secret_field(&self.data_dir, stored)));
            }
        }
        out
    }

    fn migrate_plaintext_secret_settings(&self) {
        let Ok(mut g) = self.registry.write() else { return; };
        let mut changed = false;
        for meta in g.installed.values_mut() {
            let Ok(m) = self.read_manifest_at(Path::new(&meta.install_path)) else { continue; };
            let needs = Self::secret_setting_keys(&m).iter().any(|k| {
                meta.settings.get(*k).and_then(Value::as_str)
                    .map(|s| !s.trim().is_empty() && !s.trim().starts_with(SECRET_FIELD_PREFIX)).unwrap_or(false)
            });
            if needs {
                if let Ok(enc) = self.encrypt_settings_for_disk(&m, &meta.settings) { meta.settings = enc; changed = true; }
            }
        }
        if changed { let _ = self.save_registry(&g); }
    }

    #[cfg(test)]
    pub fn set_allow_loopback_catalog(&self, allow: bool) { self.allow_loopback_catalog.store(allow, Ordering::SeqCst); }

    fn save_registry(&self, reg: &PluginRegistryFile) -> Result<(), String> {
        fs::create_dir_all(&self.plugins_dir).map_err(|e| format!("Failed creating plugins dir: {e}"))?;
        let bytes = serde_json::to_vec_pretty(reg).map_err(|e| format!("Failed serializing plugin registry: {e}"))?;
        let tmp = self.plugins_dir.join("registry.json.tmp");
        fs::write(&tmp, &bytes).map_err(|e| format!("Failed writing temp plugin registry: {e}"))?;
        atomic_replace_file(&tmp, &self.plugins_dir.join("registry.json"))
    }

    fn validate_catalog_endpoint(&self, raw: &str) -> Result<Url, String> {
        if self.allow_loopback_catalog.load(Ordering::SeqCst) {
            let u = Url::parse(raw.trim()).map_err(|_| "Invalid catalog URL.".to_string())?;
            return if matches!(u.scheme(), "http" | "https") { Ok(u) } else { Err("Catalog URL must use http:// or https://.".into()) };
        }
        let u = validate_public_http_url(raw)?;
        if u.scheme() != "https" { return Err("Remote plugin catalog URL must use https://.".into()); }
        Ok(u)
    }

    pub fn get_catalog_url(&self) -> String { self.registry.read().map(|g| g.catalog_url.clone()).unwrap_or_default() }

    pub fn effective_catalog_url(&self) -> String {
        let custom = self.get_catalog_url();
        if custom.trim().is_empty() { default_marketplace_url().to_string() } else { custom }
    }

    pub fn set_catalog_url(&self, raw: &str) -> Result<String, String> {
        let trimmed = raw.trim().to_string();
        if !trimmed.is_empty() { self.validate_catalog_endpoint(&trimmed)?; }
        let mut g = self.registry.write().map_err(|_| "Plugin lock poisoned".to_string())?;
        g.catalog_url = trimmed.clone();
        self.save_registry(&g)?;
        drop(g);
        if let Ok(mut cache) = self.remote_cache.write() { *cache = None; }
        let _ = fs::remove_file(self.plugins_dir.join("catalog-cache.json"));
        Ok(trimmed)
    }

    /// CE-18 fix: decrypt serverUrl if secret and enforce http/https scheme before trusting host.
    fn plugin_server_url_host(&self, m: &PluginManifest, meta: &InstalledMeta) -> Option<String> {
        let raw = meta.settings.get("serverUrl").and_then(Value::as_str)?;
        let val = if Self::secret_setting_keys(m).contains("serverUrl") {
            decrypt_secret_field(&self.data_dir, raw)
        } else { raw.to_string() };
        let u = Url::parse(val.trim()).ok()?;
        if !matches!(u.scheme(), "http" | "https") { return None; }
        u.host_str().map(|h| h.to_ascii_lowercase())
    }

    fn plugin_allowed_hosts(&self, m: &PluginManifest, meta: &InstalledMeta) -> Vec<String> {
        let mut hosts = m.allowed_hosts.clone();
        if let Some(h) = self.plugin_server_url_host(m, meta) { hosts.push(h); }
        hosts
    }

    fn has_effective_perm(m: &PluginManifest, meta: &InstalledMeta, perm: &str) -> bool {
        m.permissions.iter().any(|p| p == perm) && meta.approved_permissions.iter().any(|p| p == perm)
    }

    fn load_enabled_plugin(&self, plugin_id: &str) -> Result<(PluginManifest, InstalledMeta), String> {
        validate_plugin_id(plugin_id)?;
        let meta = {
            let g = self.registry.read().map_err(|_| "Plugin lock poisoned".to_string())?;
            g.installed.get(plugin_id).cloned().ok_or_else(|| format!("Plugin '{plugin_id}' is not installed."))?
        };
        if !meta.enabled { return Err(format!("Plugin '{plugin_id}' is disabled.")); }
        let manifest = self.read_manifest_at(Path::new(&meta.install_path))?;
        Ok((manifest, meta))
    }

    pub fn collect_allowed_stream_hosts(&self) -> HashSet<String> {
        let mut hosts = HashSet::new();
        let Ok(g) = self.registry.read() else { return hosts; };
        for meta in g.installed.values().filter(|m| m.enabled) {
            let Ok(m) = self.read_manifest_at(Path::new(&meta.install_path)) else { continue; };
            if !Self::has_effective_perm(&m, meta, "network:local") { continue; }
            for h in self.plugin_allowed_hosts(&m, meta) { hosts.insert(h.trim().to_ascii_lowercase()); }
        }
        hosts
    }

    fn read_manifest_at(&self, dir: &Path) -> Result<PluginManifest, String> {
        let manifest_path = dir.join("cadence-plugin.json");
        let meta = fs::metadata(&manifest_path).ok();
        let mtime = meta.as_ref().and_then(|m| m.modified().ok());
        let len = meta.as_ref().map(|m| m.len()).unwrap_or(0);
        if meta.is_some() {
            if let Ok(cache) = self.manifest_cache.read() {
                if let Some(hit) = cache.get(dir) {
                    if hit.mtime == mtime && hit.len == len {
                        return Ok(hit.manifest.clone());
                    }
                }
            }
        }
        let raw = fs::read_to_string(&manifest_path).map_err(|e| format!("Could not read cadence-plugin.json: {e}"))?;
        let m: PluginManifest = serde_json::from_str(&raw).map_err(|e| format!("Invalid cadence-plugin.json: {e}"))?;
        validate_manifest(&m)?;
        if meta.is_some() {
            if let Ok(mut cache) = self.manifest_cache.write() {
                if cache.len() >= 64 { cache.clear(); }
                cache.insert(dir.to_path_buf(), CachedManifest { mtime, len, manifest: m.clone() });
            }
        }
        Ok(m)
    }

    fn invalidate_manifest_cache(&self, dir: &Path) {
        if let Ok(mut cache) = self.manifest_cache.write() {
            cache.remove(dir);
        }
    }

    fn invalidate_local_library_cache(&self) {
        if let Ok(mut c) = self.local_library_cache.write() {
            *c = None;
        }
    }

    fn installed_versions_map(&self) -> HashMap<String, (bool, String)> {
        let Ok(g) = self.registry.read() else { return HashMap::new(); };
        let mut out = HashMap::with_capacity(g.installed.len());
        for (id, meta) in &g.installed {
            match self.read_manifest_at(Path::new(&meta.install_path)) {
                Ok(manifest) => { out.insert(manifest.id, (meta.enabled, manifest.version)); }
                Err(_) => { out.insert(id.clone(), (false, "0.0.0".into())); }
            }
        }
        out
    }

    pub fn list_installed(&self) -> Vec<InstalledPluginRecord> {
        let Ok(g) = self.registry.read().map(|g| g.clone()) else { return Vec::new(); };
        let mut out: Vec<InstalledPluginRecord> = g.installed.into_iter().map(|(id, meta)| {
            let dir = PathBuf::from(&meta.install_path);
            match self.read_manifest_at(&dir) {
                Ok(manifest) => {
                    let (mut entry_source, mut err) = (None, None);
                    if let Some(entry) = manifest.entry.as_deref().filter(|s| !s.trim().is_empty()) {
                        match validate_relative_subpath(entry).and_then(|rel| fs::read_to_string(dir.join(rel)).map_err(|e| format!("Failed reading entry script: {e}"))) {
                            Ok(src) => entry_source = Some(src),
                            Err(e) => err = Some(e),
                        }
                    }
                    let settings = self.decrypt_settings_for_runtime(&manifest, &meta.settings);
                    InstalledPluginRecord { manifest, enabled: meta.enabled, source: meta.source, install_path: meta.install_path, approved_permissions: meta.approved_permissions, settings, entry_source, error: err }
                }
                Err(e) => InstalledPluginRecord {
                    manifest: PluginManifest { schema_version: 1, id: id.clone(), name: id, version: "0.0.0".into(), author: "Unknown".into(), description: "Plugin manifest unreadable or missing.".into(), ..Default::default() },
                    enabled: false, source: meta.source, install_path: meta.install_path, approved_permissions: meta.approved_permissions, settings: meta.settings, entry_source: None, error: Some(e),
                },
            }
        }).collect();
        out.sort_by(|a, b| a.manifest.name.cmp(&b.manifest.name));
        out
    }

    fn parse_catalog_value_with_installed(
        &self,
        val: &Value,
        is_bundled_source: bool,
        installed: &HashMap<String, (bool, String)>,
    ) -> Vec<OfficialCatalogEntry> {
        let Some(arr) = val.get("plugins").and_then(Value::as_array) else { return Vec::new(); };
        let mut seen = HashSet::new();
        arr.iter().take(128).filter_map(|item| {
            let mut manifest: PluginManifest = serde_json::from_value(item.get("manifest").cloned().unwrap_or_else(|| item.clone())).ok()?;
            if !seen.insert(manifest.id.clone()) || validate_manifest(&manifest).is_err() { return None; }
            let mut du = item.get("downloadUrl").and_then(Value::as_str).map(str::to_string);
            if !is_bundled_source {
                let Some(ref url_s) = du else { return None; };
                self.validate_catalog_endpoint(url_s).ok()?;
            } else if let Some(ref url_s) = du {
                if self.validate_catalog_endpoint(url_s).is_err() {
                    du = None;
                }
            }
            if manifest.sha256.is_none() { manifest.sha256 = item.get("sha256").and_then(Value::as_str).map(str::to_string); }
            manifest.official = true;
            let has_bundled_zip = self.bundled_package_path(&manifest.id).is_some();
            let (inst, en, inst_v, upd) = match installed.get(&manifest.id) {
                Some((e, v)) => (true, *e, Some(v.clone()), is_newer_semver(v, &manifest.version)),
                None => (false, false, None, false),
            };
            Some(OfficialCatalogEntry {
                manifest, download_url: du, bundled: is_bundled_source || has_bundled_zip, installed: inst, enabled: en,
                installed_version: inst_v, update_available: upd,
                downloads: item.get("downloads").and_then(Value::as_u64).unwrap_or(0),
                package_size: item.get("packageSize").and_then(Value::as_u64).unwrap_or(0),
                updated_at: item.get("updatedAt").and_then(Value::as_str).map(str::to_string),
                featured: item.get("featured").and_then(Value::as_bool).unwrap_or(false),
            })
        }).collect()
    }

    fn load_catalog_cache(&self, catalog_url: &str) -> Option<Value> {
        let val: Value = serde_json::from_str(&fs::read_to_string(self.plugins_dir.join("catalog-cache.json")).ok()?).ok()?;
        if let Some(cached_url) = val.get("catalogUrl").and_then(Value::as_str) {
            return if cached_url == catalog_url { val.get("payload").cloned() } else { None };
        }
        if catalog_url == default_marketplace_url() { Some(val) } else { None }
    }

    fn load_bundled_catalog_value(&self) -> Option<Value> {
        let dir = self.current_bundled_dir()?;
        if let Ok(cache) = self.bundled_catalog_cache.read() {
            if let Some((ref cached_dir, ref val)) = *cache {
                if cached_dir == &dir {
                    return Some(val.clone());
                }
            }
        }
        let val: Value = serde_json::from_str(&fs::read_to_string(dir.join("catalog.json")).ok()?).ok()?;
        if let Ok(mut cache) = self.bundled_catalog_cache.write() {
            *cache = Some((dir, val.clone()));
        }
        Some(val)
    }

    fn merge_bundled_and_remote(
        &self,
        mut remote: Vec<OfficialCatalogEntry>,
        bundled_val: Option<&Value>,
        installed: &HashMap<String, (bool, String)>,
    ) -> Vec<OfficialCatalogEntry> {
        let bundled = bundled_val
            .map(|v| self.parse_catalog_value_with_installed(v, true, installed))
            .unwrap_or_default();
        if bundled.is_empty() { return remote; }
        if remote.is_empty() { return bundled; }
        let mut by_id: HashMap<String, OfficialCatalogEntry> = bundled.into_iter().map(|e| (e.manifest.id.clone(), e)).collect();
        let mut out = Vec::with_capacity(remote.len().max(by_id.len()));
        for mut r in remote.drain(..) {
            if let Some(b) = by_id.remove(&r.manifest.id) {
                if is_newer_semver(&r.manifest.version, &b.manifest.version) {
                    // Bundled package is newer than remote catalog (e.g. before remote publish)
                    let mut newer = b;
                    newer.downloads = r.downloads;
                    out.push(newer);
                } else {
                    r.bundled = b.bundled && !is_newer_semver(&b.manifest.version, &r.manifest.version);
                    if r.manifest.preview_image.is_none() { r.manifest.preview_image = b.manifest.preview_image; }
                    if r.manifest.tagline.is_none() { r.manifest.tagline = b.manifest.tagline; }
                    out.push(r);
                }
            } else {
                out.push(r);
            }
        }
        // Append any bundled official plugins not yet published remotely
        let mut remaining: Vec<OfficialCatalogEntry> = by_id.into_values().collect();
        remaining.sort_by(|a, b| a.manifest.name.cmp(&b.manifest.name));
        out.extend(remaining);
        out
    }

    /// Instant (<1ms) zero-network catalog built from bundled desktop packages + disk cache.
    pub fn get_cached_or_bundled_catalog(&self) -> OfficialCatalogResponse {
        let catalog_url = self.effective_catalog_url();
        let installed = self.installed_versions_map();
        let cached = self.load_catalog_cache(&catalog_url).map(|v| self.parse_catalog_value_with_installed(&v, false, &installed)).unwrap_or_default();
        let bundled_val = self.load_bundled_catalog_value();
        let has_bundled = bundled_val.is_some();
        let entries = self.merge_bundled_and_remote(cached, bundled_val.as_ref(), &installed);
        let source = if has_bundled { "bundled" } else if !entries.is_empty() { "cache" } else { "offline" };
        OfficialCatalogResponse { entries, source: source.into(), catalog_url, error: None }
    }

    pub async fn sync_official_catalog(&self, client: &Client, force: bool) -> OfficialCatalogResponse {
        let catalog_url = self.effective_catalog_url();
        let cached_etag = if let Ok(g) = self.remote_cache.read() {
            if let Some((ref cached_url, at, ref etag, ref val)) = *g {
                if cached_url == &catalog_url {
                    if !force && at.elapsed() < Duration::from_secs(CATALOG_CACHE_TTL_SECS) {
                        let installed = self.installed_versions_map();
                        let bundled_val = self.load_bundled_catalog_value();
                        let entries = self.merge_bundled_and_remote(
                            self.parse_catalog_value_with_installed(val, false, &installed),
                            bundled_val.as_ref(),
                            &installed,
                        );
                        return OfficialCatalogResponse { entries, source: "live".into(), catalog_url, error: None };
                    }
                    etag.clone()
                } else { None }
            } else { None }
        } else { None };

        let fallback = |err: String, url: String| {
            let installed = self.installed_versions_map();
            let cached = self.load_catalog_cache(&url).map(|v| self.parse_catalog_value_with_installed(&v, false, &installed)).unwrap_or_default();
            let bundled_val = self.load_bundled_catalog_value();
            let has_bundled = bundled_val.is_some();
            let entries = self.merge_bundled_and_remote(cached, bundled_val.as_ref(), &installed);
            if !entries.is_empty() {
                let src = if has_bundled { "bundled" } else { "cache" };
                return OfficialCatalogResponse { entries, source: src.into(), catalog_url: url, error: if has_bundled { None } else { Some(err) } };
            }
            OfficialCatalogResponse { entries: Vec::new(), source: "offline".into(), catalog_url: url, error: Some(err) }
        };
        let parsed = match self.validate_catalog_endpoint(&catalog_url) {
            Ok(u) => u,
            Err(e) => return fallback(e, catalog_url),
        };
        let mut req = client.get(parsed.as_str()).timeout(Duration::from_secs(8)).header("User-Agent", "Cadence/1.4");
        if let Some(ref et) = cached_etag { req = req.header(reqwest::header::IF_NONE_MATCH, et.as_str()); }
        let err_msg = match req.send().await {
            Ok(resp) if resp.status() == reqwest::StatusCode::NOT_MODIFIED => {
                if let Ok(mut g) = self.remote_cache.write() {
                    if let Some((ref cached_url, ref mut at, _, ref val)) = *g {
                        if cached_url == &catalog_url {
                            *at = Instant::now();
                            let installed = self.installed_versions_map();
                            let bundled_val = self.load_bundled_catalog_value();
                            let entries = self.merge_bundled_and_remote(
                                self.parse_catalog_value_with_installed(val, false, &installed),
                                bundled_val.as_ref(),
                                &installed,
                            );
                            return OfficialCatalogResponse { entries, source: "live".into(), catalog_url, error: None };
                        }
                    }
                }
                "Received 304 Not Modified without cached catalog.".into()
            }
            Ok(resp) if resp.status().is_success() => {
                if !self.allow_loopback_catalog.load(Ordering::SeqCst) && !is_response_public_ip(&resp) {
                    return fallback("Official marketplace resolved to a non-public IP address.".into(), catalog_url);
                }
                let etag = resp.headers().get(reqwest::header::ETAG).and_then(|v| v.to_str().ok()).map(str::to_string);
                match crate::http_util::read_body_capped(resp, MAX_CATALOG_BYTES, Duration::from_secs(12)).await {
                    Err(e) => if e.contains("size limit") { "Marketplace catalog exceeds 2 MiB size cap.".into() } else { format!("Failed reading marketplace catalog body: {e}") },
                    Ok(bytes) => match serde_json::from_slice::<Value>(&bytes) {
                        Ok(val) => {
                            let installed = self.installed_versions_map();
                            let bundled_val = self.load_bundled_catalog_value();
                            let entries = self.merge_bundled_and_remote(
                                self.parse_catalog_value_with_installed(&val, false, &installed),
                                bundled_val.as_ref(),
                                &installed,
                            );
                            if let Ok(wrapped) = serde_json::to_vec(&serde_json::json!({ "catalogUrl": &catalog_url, "payload": &val })) {
                                let _ = write_atomic_unique(&self.plugins_dir.join("catalog-cache.json"), &wrapped);
                            }
                            if let Ok(mut g) = self.remote_cache.write() { *g = Some((catalog_url.clone(), Instant::now(), etag, val)); }
                            return OfficialCatalogResponse { entries, source: "live".into(), catalog_url, error: None };
                        }
                        Err(e) => format!("Marketplace catalog returned invalid JSON: {e}"),
                    },
                }
            }
            Ok(r) => format!("Official marketplace returned HTTP {}.", r.status().as_u16()),
            Err(e) => format!("Could not reach official marketplace database: {e}"),
        };
        fallback(err_msg, catalog_url)
    }

    pub async fn get_official_catalog(&self, client: &Client) -> OfficialCatalogResponse {
        self.sync_official_catalog(client, true).await
    }

    pub async fn install_official(&self, client: &Client, plugin_id: &str, approved_permissions: Vec<String>) -> Result<InstalledPluginRecord, String> {
        validate_plugin_id(plugin_id)?;
        // Check fresh in-memory remote catalog first so an already-synced newer remote release
        // beats a stale bundled/disk entry, then fall back to disk/bundled cache and live sync.
        let catalog_url = self.effective_catalog_url();
        let mut entry_opt: Option<OfficialCatalogEntry> = None;
        if let Ok(g) = self.remote_cache.read() {
            if let Some((ref cached_url, at, _, ref val)) = *g {
                if cached_url == &catalog_url && at.elapsed() < Duration::from_secs(CATALOG_CACHE_TTL_SECS) {
                    let installed = self.installed_versions_map();
                    let bundled_val = self.load_bundled_catalog_value();
                    let merged = self.merge_bundled_and_remote(
                        self.parse_catalog_value_with_installed(val, false, &installed),
                        bundled_val.as_ref(),
                        &installed,
                    );
                    entry_opt = merged.into_iter().find(|e| e.manifest.id == plugin_id);
                }
            }
        }
        if entry_opt.is_none() {
            let fast = self.get_cached_or_bundled_catalog();
            entry_opt = fast.entries.into_iter().find(|e| e.manifest.id == plugin_id);
        }
        let entry = match entry_opt {
            Some(e) => e,
            None => {
                let remote = self.sync_official_catalog(client, false).await;
                remote.entries.into_iter().find(|e| e.manifest.id == plugin_id).ok_or_else(|| {
                    if let Some(err) = remote.error { format!("Official plugin '{plugin_id}' unavailable ({err}).") }
                    else { format!("Official plugin '{plugin_id}' not found in official marketplace.") }
                })?
            }
        };

        // Instant offline-first install from SHA-256-verified bundled desktop package when current.
        if entry.bundled {
            if let Some(zip_path) = self.bundled_package_path(plugin_id) {
                if let Ok(bytes) = fs::read(&zip_path) {
                    let expected_sha = entry.manifest.sha256.as_deref().map(str::trim).filter(|s| s.len() == 64);
                    let hash_ok = expected_sha.map(|sha| sha256_hex(&bytes).eq_ignore_ascii_case(sha)).unwrap_or(false);
                    if hash_ok {
                        return self.install_package_bytes(&bytes, "official", approved_permissions);
                    }
                }
            }
        }

        let parsed = self.validate_catalog_endpoint(entry.download_url.as_deref().ok_or("Marketplace entry missing downloadUrl.")?)?;
        let expected_sha = entry.manifest.sha256.as_deref().map(str::trim).filter(|s| s.len() == 64)
            .ok_or_else(|| format!("Marketplace entry '{plugin_id}' is missing a valid SHA-256 checksum."))?;
        let resp = client.get(parsed.as_str()).timeout(Duration::from_secs(25)).header("User-Agent", "Cadence/1.4")
            .send().await.map_err(|e| format!("Failed downloading official plugin package: {e}"))?;
        if !self.allow_loopback_catalog.load(Ordering::SeqCst) && !is_response_public_ip(&resp) {
            return Err("Plugin package host resolved to a non-public IP address.".into());
        }
        if !resp.status().is_success() { return Err(format!("Plugin download returned HTTP {}", resp.status().as_u16())); }
        let bytes = crate::http_util::read_body_capped(resp, MAX_ZIP_TOTAL_BYTES, Duration::from_secs(25))
            .await
            .map_err(|e| if e.contains("size limit") { "Downloaded plugin package exceeds 25 MiB limit.".into() } else { format!("Failed reading plugin package: {e}") })?;
        if !sha256_hex(&bytes).eq_ignore_ascii_case(expected_sha) {
            return Err("SHA-256 integrity mismatch for downloaded official plugin package.".into());
        }
        self.install_package_bytes(&bytes, "official", approved_permissions)
    }

    fn verify_folder_assets(canonical: &Path, m: &PluginManifest, check_entry: bool) -> Result<(), String> {
        let check = |rel_s: &str, label: &str| -> Result<(), String> {
            let rel = validate_relative_subpath(rel_s)?;
            let c = fs::canonicalize(canonical.join(&rel)).map_err(|_| format!("{label} '{rel_s}' missing in folder."))?;
            if !c.starts_with(canonical) || !c.is_file() { return Err(format!("{label} escapes plugin folder.")); }
            Ok(())
        };
        if check_entry {
            if let Some(entry) = m.entry.as_deref().filter(|s| !s.trim().is_empty()) { check(entry, "Plugin entry script")?; }
        }
        for app in &m.contributions.apps { check(&app.entry_html, &format!("Plugin app '{}' entryHtml", app.id))?; }
        for w in &m.contributions.widgets { check(&w.entry_html, &format!("Plugin widget '{}' entryHtml", w.id))?; }
        for skin in &m.contributions.ui_skins {
            if let Some(cf) = skin.css_file.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                check(cf, &format!("Plugin UI skin '{}' cssFile", skin.id))?;
            }
        }
        Ok(())
    }

    fn needs_archive_bundle(m: &PluginManifest) -> bool {
        m.entry.as_deref().map(|s| !s.trim().is_empty()).unwrap_or(false)
            || !m.contributions.apps.is_empty()
            || !m.contributions.widgets.is_empty()
            || m.contributions.ui_skins.iter().any(|s| s.css_file.as_deref().map(|c| !c.trim().is_empty()).unwrap_or(false))
    }

    pub fn inspect_package_bytes(&self, bytes: &[u8]) -> Result<PluginManifest, String> {
        if bytes.is_empty() || bytes.len() > MAX_ZIP_TOTAL_BYTES { return Err("Plugin package must be between 1 byte and 25 MiB.".into()); }
        if bytes.iter().find(|b| !b.is_ascii_whitespace()) == Some(&b'{') {
            let m: PluginManifest = serde_json::from_slice(bytes).map_err(|e| format!("Invalid plugin JSON manifest: {e}"))?;
            validate_manifest(&m)?;
            if Self::needs_archive_bundle(&m) {
                return Err("Scripted, interactive app, widget, or CSS-file plugins must be packaged as a .cadence-plugin (.zip) archive or folder.".into());
            }
            return Ok(m);
        }
        let dir = self.plugins_dir.join(format!(".inspect-{}", random_hex_128()));
        let res = (|| -> Result<PluginManifest, String> {
            extract_zip_package(bytes, &dir)?;
            let canon = fs::canonicalize(&dir).map_err(|e| format!("Failed resolving inspect dir: {e}"))?;
            let m = self.read_manifest_at(&canon)?;
            Self::verify_folder_assets(&canon, &m, true)?;
            Ok(m)
        })();
        let _ = fs::remove_dir_all(&dir);
        res
    }

    pub fn inspect_local_folder(&self, folder_path: &str) -> Result<PluginManifest, String> {
        let dir = PathBuf::from(folder_path.trim());
        if !dir.is_dir() { return Err("Selected plugin folder does not exist.".into()); }
        let canon = fs::canonicalize(&dir).map_err(|e| format!("Could not resolve plugin folder: {e}"))?;
        let m = self.read_manifest_at(&canon)?;
        Self::verify_folder_assets(&canon, &m, true)?;
        Ok(m)
    }

    pub fn install_package_bytes(&self, bytes: &[u8], source: &str, approved_permissions: Vec<String>) -> Result<InstalledPluginRecord, String> {
        if bytes.is_empty() || bytes.len() > MAX_ZIP_TOTAL_BYTES { return Err("Plugin package must be between 1 byte and 25 MiB.".into()); }
        if bytes.iter().find(|b| !b.is_ascii_whitespace()) == Some(&b'{') {
            let m: PluginManifest = serde_json::from_slice(bytes).map_err(|e| format!("Invalid plugin JSON manifest: {e}"))?;
            validate_manifest(&m)?;
            if Self::needs_archive_bundle(&m) {
                return Err("Scripted, interactive app, widget, or CSS-file plugins must be installed as a .cadence-plugin (.zip) package or folder.".into());
            }
            let target = self.plugins_dir.join(&m.id);
            fs::create_dir_all(&target).map_err(|e| format!("Failed creating plugin folder: {e}"))?;
            fs::write(target.join("cadence-plugin.json"), bytes).map_err(|e| format!("Failed writing plugin manifest: {e}"))?;
            return self.register_installed_dir(m, source.into(), target, approved_permissions);
        }
        let stage = self.plugins_dir.join(format!(".stage-{}", random_hex_128()));
        let prep = (|| -> Result<PluginManifest, String> {
            extract_zip_package(bytes, &stage)?;
            let canon = fs::canonicalize(&stage).map_err(|e| format!("Failed resolving stage dir: {e}"))?;
            let m = self.read_manifest_at(&canon)?;
            Self::verify_folder_assets(&canon, &m, true)?;
            Ok(m)
        })();
        let m = match prep {
            Ok(m) => m,
            Err(e) => { let _ = fs::remove_dir_all(&stage); return Err(e); }
        };
        let target = self.plugins_dir.join(&m.id);
        let backup = target.exists().then(|| self.plugins_dir.join(format!(".backup-{}-{}", m.id, random_hex_128())));
        if let Some(ref bak) = backup {
            if let Err(e) = fs::rename(&target, bak) {
                let _ = fs::remove_dir_all(&stage);
                return Err(format!("Failed preparing plugin update (files may be in use): {e}"));
            }
        }
        if let Err(e) = fs::rename(&stage, &target) {
            if let Some(ref bak) = backup { let _ = fs::rename(bak, &target); }
            let _ = fs::remove_dir_all(&stage);
            return Err(format!("Failed moving plugin into place: {e}"));
        }
        match self.register_installed_dir(m, source.into(), target.clone(), approved_permissions) {
            Ok(rec) => {
                if let Some(bak) = backup { let _ = fs::remove_dir_all(&bak); }
                Ok(rec)
            }
            Err(e) => {
                let _ = fs::remove_dir_all(&target);
                if let Some(bak) = backup { let _ = fs::rename(&bak, &target); }
                Err(e)
            }
        }
    }

    pub fn install_from_local_folder(&self, folder_path: &str, approved_permissions: Vec<String>) -> Result<InstalledPluginRecord, String> {
        let dir = PathBuf::from(folder_path.trim());
        if !dir.is_dir() { return Err("Selected plugin folder does not exist.".into()); }
        let canon = fs::canonicalize(&dir).map_err(|e| format!("Could not resolve plugin folder: {e}"))?;
        let m = self.read_manifest_at(&canon)?;
        Self::verify_folder_assets(&canon, &m, true)?;
        self.register_installed_dir(m, "local-folder".into(), canon, approved_permissions)
    }

    fn register_installed_dir(&self, manifest: PluginManifest, source: String, dir: PathBuf, approved: Vec<String>) -> Result<InstalledPluginRecord, String> {
        let mut settings: HashMap<String, Value> = manifest.settings_schema.iter().map(|f| (f.key.clone(), f.default.clone())).collect();
        let declared: HashSet<&str> = manifest.permissions.iter().map(String::as_str).collect();
        let mut seen = HashSet::new();
        let effective: Vec<String> = approved.into_iter()
            .filter(|p| VALID_PERMISSIONS.contains(&p.as_str()) && declared.contains(p.as_str()) && seen.insert(p.clone()))
            .collect();
        let runtime_settings = {
            let mut g = self.registry.write().map_err(|_| "Plugin lock poisoned".to_string())?;
            if let Some(prev) = g.installed.get(&manifest.id) {
                settings.extend(self.decrypt_settings_for_runtime(&manifest, &prev.settings));
            }
            let disk = self.encrypt_settings_for_disk(&manifest, &settings)?;
            g.installed.insert(manifest.id.clone(), InstalledMeta {
                enabled: true, source: source.clone(), install_path: dir.to_string_lossy().into(),
                approved_permissions: effective.clone(), settings: disk,
            });
            self.save_registry(&g)?;
            settings
        };
        self.invalidate_manifest_cache(&dir);
        if manifest.id == "cadence.local-library" {
            self.invalidate_local_library_cache();
        }
        let entry_source = manifest.entry.as_deref().filter(|s| !s.trim().is_empty())
            .and_then(|e| validate_relative_subpath(e).ok()).and_then(|r| fs::read_to_string(dir.join(r)).ok());
        Ok(InstalledPluginRecord {
            manifest, enabled: true, source, install_path: dir.to_string_lossy().into(),
            approved_permissions: effective, settings: runtime_settings, entry_source, error: None,
        })
    }

    pub fn uninstall(&self, plugin_id: &str) -> Result<(), String> {
        validate_plugin_id(plugin_id)?;
        let removed = {
            let mut g = self.registry.write().map_err(|_| "Plugin lock poisoned".to_string())?;
            let meta = g.installed.remove(plugin_id);
            self.save_registry(&g)?;
            meta
        };
        if let Some(ref meta) = removed {
            self.invalidate_manifest_cache(Path::new(&meta.install_path));
        }
        if removed.filter(|m| m.source != "local-folder").is_some() {
            let managed = self.plugins_dir.join(plugin_id);
            if managed.starts_with(&self.plugins_dir) && managed.exists() { let _ = fs::remove_dir_all(&managed); }
        }
        let storage_dir = self.plugins_dir.join(".storage");
        let _ = fs::remove_file(storage_dir.join(format!("{plugin_id}.json")));
        let _ = fs::remove_file(storage_dir.join(format!("{plugin_id}.json.tmp")));
        if plugin_id == "cadence.local-library" {
            if let Ok(mut idx) = self.local_track_index.write() { idx.clear(); }
            self.invalidate_local_library_cache();
            let _ = fs::remove_file(self.local_index_path());
        }
        Ok(())
    }

    pub fn set_enabled(&self, plugin_id: &str, enabled: bool) -> Result<(), String> {
        validate_plugin_id(plugin_id)?;
        let mut g = self.registry.write().map_err(|_| "Plugin lock poisoned".to_string())?;
        g.installed.get_mut(plugin_id).ok_or_else(|| format!("Plugin '{plugin_id}' is not installed."))?.enabled = enabled;
        self.save_registry(&g)?;
        if plugin_id == "cadence.local-library" && !enabled {
            if let Ok(mut idx) = self.local_track_index.write() { idx.clear(); }
            self.invalidate_local_library_cache();
        }
        Ok(())
    }

    /// CE-17 fix: fail closed if manifest is unreadable instead of writing plaintext secret settings.
    pub fn update_settings(&self, plugin_id: &str, settings: HashMap<String, Value>) -> Result<(), String> {
        validate_plugin_id(plugin_id)?;
        let mut g = self.registry.write().map_err(|_| "Plugin lock poisoned".to_string())?;
        let meta = g.installed.get_mut(plugin_id).ok_or_else(|| format!("Plugin '{plugin_id}' is not installed."))?;
        let manifest = self.read_manifest_at(Path::new(&meta.install_path))?;
        meta.settings = self.encrypt_settings_for_disk(&manifest, &settings)?;
        self.save_registry(&g)?;
        if plugin_id == "cadence.local-library" {
            if let Ok(mut idx) = self.local_track_index.write() { idx.clear(); }
            self.invalidate_local_library_cache();
            let _ = fs::remove_file(self.local_index_path());
        }
        Ok(())
    }

    pub fn update_approved_permissions(&self, plugin_id: &str, approved: Vec<String>) -> Result<Vec<String>, String> {
        validate_plugin_id(plugin_id)?;
        let mut g = self.registry.write().map_err(|_| "Plugin lock poisoned".to_string())?;
        let meta = g.installed.get_mut(plugin_id).ok_or_else(|| format!("Plugin '{plugin_id}' is not installed."))?;
        let manifest = self.read_manifest_at(Path::new(&meta.install_path))?;
        let declared: HashSet<&str> = manifest.permissions.iter().map(String::as_str).collect();
        let mut seen = HashSet::new();
        let effective: Vec<String> = approved.into_iter()
            .filter(|p| VALID_PERMISSIONS.contains(&p.as_str()) && declared.contains(p.as_str()) && seen.insert(p.clone()))
            .collect();
        meta.approved_permissions = effective.clone();
        self.save_registry(&g)?;
        Ok(effective)
    }

    pub fn read_plugin_skin_css(&self, plugin_id: &str, css_rel_path: &str) -> Result<String, String> {
        let rel = validate_relative_subpath(css_rel_path)?;
        let ext = rel.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
        if ext != "css" { return Err("Skin stylesheet must be a .css file.".into()); }
        let (manifest, meta) = self.load_enabled_plugin(plugin_id)?;
        if !Self::has_effective_perm(&manifest, &meta, "ui:customize") {
            return Err(format!("Plugin '{plugin_id}' lacks 'ui:customize' permission."));
        }
        let root = fs::canonicalize(&meta.install_path).map_err(|_| "Plugin install directory unavailable.".to_string())?;
        let file = fs::canonicalize(root.join(&rel)).map_err(|_| "Skin stylesheet not found.".to_string())?;
        if !file.starts_with(&root) || !file.is_file() { return Err("Skin stylesheet path traversal rejected.".into()); }
        let meta_fs = fs::metadata(&file).map_err(|e| format!("Could not read stylesheet metadata: {e}"))?;
        if meta_fs.len() as usize > MAX_PLUGIN_CSS_BYTES { return Err("Skin stylesheet exceeds 256 KiB cap.".into()); }
        fs::read_to_string(&file).map_err(|e| format!("Failed reading skin stylesheet: {e}"))
    }

    fn require_storage_perm(&self, plugin_id: &str) -> Result<(), String> {
        let (manifest, meta) = self.load_enabled_plugin(plugin_id)?;
        if !Self::has_effective_perm(&manifest, &meta, "storage") {
            return Err(format!("Plugin '{plugin_id}' lacks 'storage' permission."));
        }
        Ok(())
    }

    pub fn get_plugin_storage(&self, plugin_id: &str) -> Result<Value, String> {
        self.require_storage_perm(plugin_id)?;
        let path = self.plugins_dir.join(".storage").join(format!("{plugin_id}.json"));
        Ok(fs::read_to_string(&path).ok().and_then(|r| serde_json::from_str(&r).ok()).unwrap_or_else(|| json!({})))
    }

    pub fn set_plugin_storage(&self, plugin_id: &str, data: Value) -> Result<(), String> {
        self.require_storage_perm(plugin_id)?;
        let bytes = serde_json::to_vec(&data).map_err(|e| format!("Failed serializing plugin storage: {e}"))?;
        if bytes.len() > MAX_PLUGIN_STORAGE_BYTES { return Err("Plugin storage exceeds 512 KiB limit.".into()); }
        let dir = self.plugins_dir.join(".storage");
        let _io = self.storage_io_lock.lock().unwrap_or_else(|e| e.into_inner());
        write_atomic_unique(&dir.join(format!("{plugin_id}.json")), &bytes)
    }

    pub fn resolve_plugin_app_file(&self, plugin_id: &str, rel_path: &str) -> Result<(PathBuf, bool), String> {
        let rel = validate_relative_subpath(rel_path)?;
        let (manifest, meta) = self.load_enabled_plugin(plugin_id)?;
        let allowed = Self::has_effective_perm(&manifest, &meta, "ui:app")
            || Self::has_effective_perm(&manifest, &meta, "ui:widget")
            || Self::has_effective_perm(&manifest, &meta, "ui:customize");
        if !allowed {
            return Err(format!("Plugin '{plugin_id}' lacks 'ui:app', 'ui:widget', or 'ui:customize' permission."));
        }
        let embed_ok = Self::has_effective_perm(&manifest, &meta, "ui:embed-video");
        let root = fs::canonicalize(&meta.install_path).map_err(|_| "Plugin install directory unavailable.".to_string())?;
        let file = fs::canonicalize(root.join(&rel)).map_err(|_| "Requested plugin asset not found.".to_string())?;
        if !file.starts_with(&root) || !file.is_file() { return Err("Plugin asset path traversal rejected.".into()); }
        Ok((file, embed_ok))
    }

    /// Read-only image-only resolver for catalog/installed plugin preview artwork.
    pub fn resolve_preview_file(&self, plugin_id: &str, rel_path: &str) -> Result<PathBuf, String> {
        validate_plugin_id(plugin_id)?;
        let rel = validate_relative_subpath(rel_path)?;
        let ext = rel.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
        if !matches!(ext.as_str(), "webp" | "png" | "jpg" | "jpeg" | "avif" | "svg") {
            return Err("Preview endpoint only serves image assets.".into());
        }
        // 1. Check installed plugin folder if installed
        if let Ok(g) = self.registry.read() {
            if let Some(meta) = g.installed.get(plugin_id) {
                if let Ok(root) = fs::canonicalize(&meta.install_path) {
                    if let Ok(file) = fs::canonicalize(root.join(&rel)) {
                        if file.starts_with(&root) && file.is_file() { return Ok(file); }
                    }
                }
            }
        }
        // 2. Check bundled previews directory (previews/<plugin_id>/<rel>)
        if let Some(bdir) = self.current_bundled_dir() {
            if let Ok(root) = fs::canonicalize(bdir.join("previews").join(plugin_id)) {
                if let Ok(file) = fs::canonicalize(root.join(&rel)) {
                    if file.starts_with(&root) && file.is_file() { return Ok(file); }
                }
            }
        }
        Err("Plugin preview image not found.".into())
    }

    pub fn export_sync_entries(&self) -> Vec<PluginStateEntry> {
        self.list_installed().into_iter().filter(|p| p.manifest.official).map(|p| {
            let skip: HashSet<&str> = p.manifest.settings_schema.iter()
                .filter(|f| f.secret || f.field_type == "folder").map(|f| f.key.as_str()).collect();
            PluginStateEntry {
                id: p.manifest.id, enabled: p.enabled, approved_permissions: p.approved_permissions,
                settings: p.settings.into_iter().filter(|(k, _)| !skip.contains(k.as_str())).collect(),
            }
        }).collect()
    }

    pub fn validate_plugin_stream_registration(&self, plugin_id: &str, raw_url: &str) -> Result<bool, String> {
        let parsed = Url::parse(raw_url.trim()).map_err(|_| "Plugin stream URL must be a valid http:// or https:// URL.".to_string())?;
        if !matches!(parsed.scheme(), "http" | "https") { return Err("Plugin stream URL must use http:// or https://.".into()); }
        let host = parsed.host_str().ok_or("Missing hostname in plugin stream URL.")?.to_ascii_lowercase();
        let (manifest, meta) = self.load_enabled_plugin(plugin_id)?;
        if !Self::has_effective_perm(&manifest, &meta, "provider:stream") {
            return Err(format!("Plugin '{plugin_id}' lacks approved 'provider:stream' permission."));
        }
        let allow_local = Self::has_effective_perm(&manifest, &meta, "network:local");
        if is_private_or_local_host(&host) && !allow_local {
            return Err(format!("Plugin '{plugin_id}' blocked from private/local stream host '{host}' (missing network:local approval)."));
        }
        let allowed = self.plugin_allowed_hosts(&manifest, &meta);
        if !allowed.iter().any(|pat| host_matches_pattern(&host, pat)) {
            return Err(format!("Stream host '{host}' is not in plugin '{plugin_id}' allowedHosts."));
        }
        Ok(allow_local)
    }

    fn check_plugin_http_rate_limit(&self, plugin_id: &str) -> Result<(), String> {
        let mut map = self.http_rate.lock().map_err(|_| "Plugin rate limiter lock poisoned".to_string())?;
        let now = Instant::now();
        let q = map.entry(plugin_id.to_string()).or_default();
        while q.front().map(|&f| now.duration_since(f) >= Duration::from_secs(60)).unwrap_or(false) { q.pop_front(); }
        if q.len() >= MAX_PLUGIN_HTTP_REQ_PER_MIN {
            return Err(format!("Plugin '{plugin_id}' exceeded HTTP rate limit ({MAX_PLUGIN_HTTP_REQ_PER_MIN} req/min)."));
        }
        q.push_back(now);
        Ok(())
    }

    pub async fn http_fetch(&self, _client: &Client, plugin_id: &str, req: PluginHttpRequest) -> Result<PluginHttpResponse, String> {
        let (manifest, meta) = self.load_enabled_plugin(plugin_id)?;
        if !Self::has_effective_perm(&manifest, &meta, "network") {
            return Err(format!("Plugin '{plugin_id}' lacks 'network' permission."));
        }
        self.check_plugin_http_rate_limit(plugin_id)?;
        let allow_local = Self::has_effective_perm(&manifest, &meta, "network:local");
        let allowed_hosts = self.plugin_allowed_hosts(&manifest, &meta);
        let mut method = match req.method.as_deref().unwrap_or("GET").to_ascii_uppercase().as_str() {
            "GET" => reqwest::Method::GET,
            "POST" => reqwest::Method::POST,
            "PUT" => reqwest::Method::PUT,
            "DELETE" => reqwest::Method::DELETE,
            "HEAD" => reqwest::Method::HEAD,
            other => return Err(format!("Unsupported plugin HTTP method: {other}")),
        };
        let req_timeout = Duration::from_millis(
            req.timeout_ms.unwrap_or(DEFAULT_PLUGIN_HTTP_TIMEOUT_MS).clamp(1_000, MAX_PLUGIN_HTTP_TIMEOUT_MS),
        );
        let mut headers = Vec::new();
        if let Some(hdrs) = req.headers {
            if hdrs.len() > MAX_PLUGIN_HTTP_HEADERS { return Err(format!("Plugin HTTP request exceeds {MAX_PLUGIN_HTTP_HEADERS} header cap.")); }
            for (k, v) in hdrs {
                let kt = k.trim();
                let kl = kt.to_ascii_lowercase();
                if kt.is_empty() || kt.len() > MAX_PLUGIN_HTTP_HEADER_NAME_LEN || v.len() > MAX_PLUGIN_HTTP_HEADER_VAL_LEN
                    || kt.contains(['\r', '\n', '\0']) || v.contains(['\r', '\n', '\0'])
                    || matches!(kl.as_str(), "host" | "cookie" | "origin" | "referer" | "proxy-authorization"
                        | "x-forwarded-for" | "x-real-ip" | "cf-connecting-ip" | "connection" | "transfer-encoding"
                        | "content-length" | "upgrade" | "te")
                { continue; }
                headers.push((kt.to_string(), v));
            }
        }
        let mut body = req.body;
        if body.as_ref().map(|b| b.len() > MAX_PLUGIN_HTTP_BODY_BYTES).unwrap_or(false) {
            return Err("Plugin HTTP request body exceeds 5 MiB limit.".into());
        }
        let mut cur_url = Url::parse(req.url.trim()).map_err(|_| "Invalid plugin request URL.".to_string())?;
        let init_host = cur_url.host_str().ok_or("Missing hostname in plugin URL.")?.to_ascii_lowercase();

        let mut final_resp = None;
        for hop in 0..=MAX_PLUGIN_HTTP_REDIRECTS {
            if !matches!(cur_url.scheme(), "http" | "https") { return Err("Plugin HTTP requests must use http:// or https://.".into()); }
            let host = cur_url.host_str().ok_or("Missing hostname in plugin URL.")?.to_ascii_lowercase();
            if !allowed_hosts.iter().any(|p| host_matches_pattern(&host, p)) {
                return Err(format!("Host '{host}' is not in plugin '{plugin_id}' allowedHosts."));
            }
            if !allow_local {
                validate_public_http_url_dns(cur_url.as_str()).await.map_err(|_| {
                    format!("Plugin '{plugin_id}' blocked from private/local host '{host}' (missing network:local approval).")
                })?;
            }
            let mut b = self.no_redirect_client.request(method.clone(), cur_url.as_str()).timeout(req_timeout)
                .header("User-Agent", crate::providers::UA_WEB);
            for (k, v) in &headers {
                if host != init_host && k.eq_ignore_ascii_case("authorization") { continue; }
                b = b.header(k.as_str(), v.as_str());
            }
            if let Some(ref payload) = body { b = b.body(payload.clone()); }
            let resp = b.send().await.map_err(|e| format!("Plugin HTTP request failed: {e}"))?;
            if !allow_local {
                if let Some(remote) = resp.remote_addr() {
                    if is_private_or_local_ip(remote.ip()) { return Err("Plugin HTTP connection to private IP blocked.".into()); }
                }
            }
            let code = resp.status().as_u16();
            if matches!(code, 301 | 302 | 303 | 307 | 308) {
                if hop == MAX_PLUGIN_HTTP_REDIRECTS { return Err("Plugin HTTP request exceeded maximum redirects.".into()); }
                let Some(loc) = resp.headers().get(reqwest::header::LOCATION).and_then(|v| v.to_str().ok()) else { final_resp = Some(resp); break; };
                cur_url = cur_url.join(loc.trim()).map_err(|_| "Invalid redirect Location URL.".to_string())?;
                if matches!(code, 301 | 302 | 303) && method == reqwest::Method::POST { method = reqwest::Method::GET; body = None; }
                continue;
            }
            final_resp = Some(resp);
            break;
        }
        let resp = final_resp.ok_or("Plugin HTTP request produced no response.")?;
        let status = resp.status().as_u16();
        let content_type = resp.headers().get(reqwest::header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).unwrap_or("text/plain").into();
        let out = crate::http_util::read_body_capped(resp, MAX_PLUGIN_HTTP_BODY_BYTES, Duration::from_millis(MAX_PLUGIN_HTTP_TIMEOUT_MS))
            .await
            .map_err(|e| if e.contains("size limit") { "Plugin HTTP response exceeds 5 MiB cap.".into() } else { format!("Failed reading plugin HTTP response: {e}") })?;
        Ok(PluginHttpResponse { status, content_type, body: String::from_utf8_lossy(&out).into_owned() })
    }

    pub fn scan_local_library(&self, query: Option<&str>) -> Result<Vec<Track>, String> {
        let (manifest, meta) = match self.load_enabled_plugin("cadence.local-library") {
            Ok(pair) => pair,
            Err(e) if e.contains("disabled") => return Ok(Vec::new()),
            Err(e) => return Err(e),
        };
        if !Self::has_effective_perm(&manifest, &meta, "local-folders") {
            return Err("Local Music Library plugin lacks approved 'local-folders' permission.".into());
        }
        let folder_raw = meta.settings.get("folderPath").and_then(Value::as_str).unwrap_or("").trim().to_string();
        let recursive = meta.settings.get("recursive").and_then(Value::as_bool).unwrap_or(true);
        let read_tags = meta.settings.get("readEmbeddedTags").and_then(Value::as_bool).unwrap_or(true);
        if folder_raw.is_empty() { return Ok(Vec::new()); }
        let root = fs::canonicalize(&folder_raw).map_err(|e| format!("Configured music folder not accessible: {e}"))?;
        if !root.is_dir() { return Err("Configured music folder path is not a directory.".into()); }
        let q_low = crate::text_util::fold_diacritics_lower(query.unwrap_or("").trim());
        let tokens: Vec<&str> = if q_low.is_empty() { Vec::new() } else { q_low.split_whitespace().collect() };

        // Ultra-fast RAM hit when searching within short freshness window and all watched dir mtimes are unchanged.
        if query.is_some() {
            if let Ok(cache_guard) = self.local_library_cache.read() {
                if let Some(ref cached) = *cache_guard {
                    if cached.root == root
                        && cached.recursive == recursive
                        && cached.read_tags == read_tags
                        && cached.scanned_at.elapsed() < Duration::from_secs(LOCAL_LIBRARY_FAST_TTL_SECS)
                        && cached.dir_mtimes.iter().all(|(d, mt)| fs::metadata(d).and_then(|m| m.modified()).ok() == *mt)
                    {
                        return Ok(filter_cached_local_tracks(&cached.sorted_tracks, &tokens));
                    }
                }
            }
        }

        // Snapshot previous entry metadata so unchanged files skip open(), canonicalize(), SHA-256, and tag parsing.
        let mut prev_entries: HashMap<PathBuf, CachedLocalTrack> = self
            .local_library_cache
            .read()
            .ok()
            .and_then(|g| {
                g.as_ref().and_then(|c| {
                    if c.root == root && c.read_tags == read_tags {
                        Some(c.entries.clone())
                    } else {
                        None
                    }
                })
            })
            .unwrap_or_default();
        if prev_entries.is_empty() {
            prev_entries = self.load_persisted_local_entries(&root, read_tags);
        }

        let mut files = Vec::with_capacity(prev_entries.len().max(64));
        let mut dir_mtimes = Vec::with_capacity(16);
        collect_audio_files_with_meta(&root, recursive, &mut files, &mut dir_mtimes, MAX_LOCAL_SCAN_TRACKS, 0);

        let mut new_entries = HashMap::with_capacity(files.len());
        let mut new_index = HashMap::with_capacity(files.len());
        let mut sorted_tracks = Vec::with_capacity(files.len());
        let mut scratch = Vec::with_capacity(8192);
        let mut any_changed = prev_entries.len() != files.len();

        for (path, mtime, file_len, ext, mime) in files {
            if let Some(prev) = prev_entries.get(&path) {
                if prev.mtime == mtime && prev.file_len == file_len && prev.mtime.is_some() {
                    new_index.insert(prev.track.source_id.clone(), (prev.canonical_path.clone(), prev.mime.to_string()));
                    sorted_tracks.push((prev.track.clone(), prev.search_haystack.clone()));
                    new_entries.insert(path, prev.clone());
                    continue;
                }
            }
            any_changed = true;
            let Ok(canon) = fs::canonicalize(&path) else { continue; };
            if !canon.starts_with(&root) { continue; }
            let key = sha256_hex(canon.to_string_lossy().as_bytes())[..16].to_string();
            let stem = canon.file_stem().and_then(|s| s.to_str()).unwrap_or("Unknown Track").trim();
            let (mut artist, mut title) = parse_local_filename(stem, canon.parent());
            let mut album = canon.parent().and_then(|p| p.file_name()).and_then(|n| n.to_str()).unwrap_or("Local Library").to_string();
            let mut duration_ms = 0u64;
            if read_tags {
                if let Some(tags) = read_local_audio_tags_buf(&canon, ext, file_len, &mut scratch) {
                    if let Some(t) = tags.title { title = t; }
                    if let Some(a) = tags.artist { artist = a; }
                    if let Some(al) = tags.album { album = al; }
                    duration_ms = tags.duration_ms;
                }
            }
            let hay = crate::text_util::fold_diacritics_lower(&format!("{title} {artist} {album}"));
            let track = Track {
                id: format!("local:{key}"), title, artist, album, duration_ms, artwork_url: String::new(),
                provider: ProviderKind::Local, source_id: key.clone(), external_url: String::new(),
                played_at: None, platform: Some(ext.to_ascii_uppercase()),
            };
            new_index.insert(key, (canon.clone(), mime.to_string()));
            sorted_tracks.push((track.clone(), hay.clone()));
            new_entries.insert(path, CachedLocalTrack {
                mtime, file_len, canonical_path: canon, mime, track, search_haystack: hay,
            });
        }
        sorted_tracks.sort_by(|a, b| a.0.title.to_ascii_lowercase().cmp(&b.0.title.to_ascii_lowercase()));
        let filtered = filter_cached_local_tracks(&sorted_tracks, &tokens);
        if any_changed || !self.local_index_path().is_file() {
            self.save_persisted_local_index(&root, read_tags, &new_entries);
        }
        if let Ok(mut idx) = self.local_track_index.write() { *idx = new_index; }
        if let Ok(mut cache_guard) = self.local_library_cache.write() {
            *cache_guard = Some(LocalLibraryCache {
                root,
                dir_mtimes,
                recursive,
                read_tags,
                scanned_at: Instant::now(),
                entries: new_entries,
                sorted_tracks,
            });
        }
        Ok(filtered)
    }

    pub fn resolve_local_track(&self, source_id: &str) -> Result<ResolvedStream, String> {
        let (manifest, meta) = self.load_enabled_plugin("cadence.local-library")?;
        if !Self::has_effective_perm(&manifest, &meta, "local-folders") || !Self::has_effective_perm(&manifest, &meta, "provider:stream") {
            return Err("Local Music Library plugin lacks required folder/stream permissions.".into());
        }
        let folder_raw = meta.settings.get("folderPath").and_then(Value::as_str).unwrap_or("").trim().to_string();
        if folder_raw.is_empty() {
            return Err("Local Music Library folder is not configured.".into());
        }
        let root = fs::canonicalize(&folder_raw).map_err(|e| format!("Configured music folder not accessible: {e}"))?;
        if !root.is_dir() {
            return Err("Configured music folder path is not a directory.".into());
        }
        let lookup = self.local_track_index.read().ok().and_then(|g| g.get(source_id).cloned())
            .filter(|(p, _)| p.starts_with(&root));
        let (path, mime) = match lookup {
            Some(pair) => pair,
            None => {
                let _ = self.scan_local_library(None)?;
                self.local_track_index.read().ok().and_then(|g| g.get(source_id).cloned())
                    .filter(|(p, _)| p.starts_with(&root))
                    .ok_or("Local file not found — verify your Local Music Library folder in Plugins.")?
            }
        };
        let canon = fs::canonicalize(&path).map_err(|_| "Local audio file was moved or deleted.".to_string())?;
        if !canon.starts_with(&root) || !canon.is_file() {
            return Err("Local audio file is outside the configured Local Music Library folder.".into());
        }
        let ext = canon.extension().and_then(|e| e.to_str()).unwrap_or("AUDIO").to_ascii_uppercase();
        Ok(ResolvedStream {
            url: format!("local-file:{}", canon.to_string_lossy()), mime_type: mime, bitrate: 320_000, is_hls: false,
            quality_label: format!("Local · {ext} Direct"), user_agent: "Cadence/1.3".into(),
            referer: None, auth_header: None, provider: ProviderKind::Local, cached_at_epoch: epoch_now(), warmed_head: None,
        })
    }
}

fn filter_cached_local_tracks(sorted_tracks: &[(Track, String)], tokens: &[&str]) -> Vec<Track> {
    if tokens.is_empty() {
        return sorted_tracks.iter().map(|(t, _)| t.clone()).collect();
    }
    let mut out = Vec::with_capacity(sorted_tracks.len().min(64));
    for (track, hay) in sorted_tracks {
        if tokens.iter().all(|tok| hay.contains(*tok)) {
            out.push(track.clone());
        }
    }
    out
}

fn collect_audio_files_with_meta(
    dir: &Path,
    recursive: bool,
    out: &mut Vec<(PathBuf, Option<SystemTime>, u64, &'static str, &'static str)>,
    dir_mtimes: &mut Vec<(PathBuf, Option<SystemTime>)>,
    max_files: usize,
    depth: usize,
) {
    if out.len() >= max_files || depth > MAX_LOCAL_SCAN_DEPTH { return; }
    dir_mtimes.push((dir.to_path_buf(), fs::metadata(dir).and_then(|m| m.modified()).ok()));
    let Ok(entries) = fs::read_dir(dir) else { return; };
    for entry in entries.flatten() {
        if out.len() >= max_files { break; }
        let Ok(ft) = entry.file_type() else { continue; };
        if ft.is_symlink() { continue; }
        let p = entry.path();
        if ft.is_dir() {
            if recursive && depth < MAX_LOCAL_SCAN_DEPTH { collect_audio_files_with_meta(&p, true, out, dir_mtimes, max_files, depth + 1); }
        } else if ft.is_file() {
            if let Some(ext_raw) = p.extension().and_then(|e| e.to_str()) {
                if let Some(&(ext, mime)) = AUDIO_EXTENSIONS.iter().find(|(e, _)| e.eq_ignore_ascii_case(ext_raw)) {
                    let meta = entry.metadata().ok();
                    let mtime = meta.as_ref().and_then(|m| m.modified().ok());
                    let file_len = meta.as_ref().map(|m| m.len()).unwrap_or(0);
                    out.push((p, mtime, file_len, ext, mime));
                }
            }
        }
    }
}

struct LocalAudioTags {
    title: Option<String>,
    artist: Option<String>,
    album: Option<String>,
    duration_ms: u64,
}

fn clean_tag_str(raw: &str) -> Option<String> {
    let s: String = raw.chars().filter(|c| !c.is_control()).collect();
    let t = s.trim();
    if t.is_empty() { None } else { Some(t.chars().take(180).collect()) }
}

fn decode_id3_text(frame: &[u8]) -> Option<String> {
    if frame.is_empty() { return None; }
    let enc = frame[0];
    let body = &frame[1..];
    let raw = match enc {
        0 => body.iter().take_while(|&&b| b != 0).map(|&b| b as char).collect::<String>(),
        1 | 2 => {
            let (le, slice) = if body.len() >= 2 && body[0] == 0xff && body[1] == 0xfe {
                (true, &body[2..])
            } else if body.len() >= 2 && body[0] == 0xfe && body[1] == 0xff {
                (false, &body[2..])
            } else {
                (enc == 1, body)
            };
            let mut u16s = Vec::with_capacity(slice.len() / 2);
            for chunk in slice.chunks_exact(2) {
                let u = if le { u16::from_le_bytes([chunk[0], chunk[1]]) } else { u16::from_be_bytes([chunk[0], chunk[1]]) };
                if u == 0 { break; }
                u16s.push(u);
            }
            String::from_utf16_lossy(&u16s)
        }
        3 => String::from_utf8_lossy(body.split(|&b| b == 0).next().unwrap_or(body)).into_owned(),
        _ => return None,
    };
    clean_tag_str(&raw)
}

fn read_into_buf_up_to(f: &mut fs::File, buf: &mut Vec<u8>, target: usize) -> std::io::Result<()> {
    if target <= buf.len() { return Ok(()); }
    let old_len = buf.len();
    buf.resize(target, 0);
    let mut filled = old_len;
    while filled < target {
        match f.read(&mut buf[filled..target]) {
            Ok(0) => break,
            Ok(n) => filled += n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) => { buf.truncate(filled); return Err(e); }
        }
    }
    buf.truncate(filled);
    Ok(())
}

fn parse_vorbis_comments(block: &[u8], tags: &mut LocalAudioTags) {
    if block.len() < 8 { return; }
    let vlen = u32::from_le_bytes([block[0], block[1], block[2], block[3]]) as usize;
    let mut p = 4usize.saturating_add(vlen);
    if p + 4 > block.len() { return; }
    let count = u32::from_le_bytes([block[p], block[p + 1], block[p + 2], block[p + 3]]) as usize;
    p += 4;
    for _ in 0..count.min(64) {
        if p + 4 > block.len() { break; }
        let clen = u32::from_le_bytes([block[p], block[p + 1], block[p + 2], block[p + 3]]) as usize;
        p += 4;
        if p + clen > block.len() { break; }
        if let Ok(kv) = std::str::from_utf8(&block[p..p + clen]) {
            if let Some((k, v)) = kv.split_once('=') {
                if k.eq_ignore_ascii_case("TITLE") { tags.title = clean_tag_str(v); }
                else if k.eq_ignore_ascii_case("ARTIST") { tags.artist = clean_tag_str(v); }
                else if k.eq_ignore_ascii_case("ALBUM") { tags.album = clean_tag_str(v); }
            }
        }
        p += clen;
    }
}

fn estimate_mp3_duration_ms(f: &mut fs::File, audio_start: u64, file_len: u64) -> u64 {
    if file_len <= audio_start + 4 { return 0; }
    if f.seek(SeekFrom::Start(audio_start)).is_err() { return 0; }
    let mut probe = Vec::with_capacity(8192);
    if read_into_buf_up_to(f, &mut probe, 8192).is_err() || probe.len() < 4 { return 0; }
    const BR_V1_L3: [u32; 16] = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
    const BR_V2_L3: [u32; 16] = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];
    for i in 0..probe.len().saturating_sub(4) {
        if probe[i] != 0xff || (probe[i + 1] & 0xe0) != 0xe0 { continue; }
        let ver_bits = (probe[i + 1] >> 3) & 0x03;
        let layer_bits = (probe[i + 1] >> 1) & 0x03;
        if ver_bits == 1 || layer_bits != 1 { continue; } // Require Layer III (MP3)
        let br_idx = ((probe[i + 2] >> 4) & 0x0f) as usize;
        let sr_idx = ((probe[i + 2] >> 2) & 0x03) as usize;
        if br_idx == 0 || br_idx == 15 || sr_idx == 3 { continue; }
        let bitrate_kbps = if ver_bits == 3 { BR_V1_L3[br_idx] } else { BR_V2_L3[br_idx] } as u64;
        let sr: u64 = match (ver_bits, sr_idx) {
            (3, 0) => 44_100, (3, 1) => 48_000, (3, 2) => 32_000,
            (2, 0) => 22_050, (2, 1) => 24_000, (2, 2) => 16_000,
            (0, 0) => 11_025, (0, 1) => 12_000, (0, 2) => 8_000,
            _ => continue,
        };
        if bitrate_kbps == 0 { continue; }
        let samples_per_frame: u64 = if ver_bits == 3 { 1152 } else { 576 };
        let mono = ((probe[i + 3] >> 6) & 0x03) == 3;
        let xing_off = i + 4 + match (ver_bits == 3, mono) {
            (true, false) => 32,
            (true, true) => 17,
            (false, false) => 17,
            (false, true) => 9,
        };
        if xing_off + 12 <= probe.len() && (&probe[xing_off..xing_off + 4] == b"Xing" || &probe[xing_off..xing_off + 4] == b"Info") {
            let flags = u32::from_be_bytes([probe[xing_off + 4], probe[xing_off + 5], probe[xing_off + 6], probe[xing_off + 7]]);
            if (flags & 0x01) != 0 {
                let frames = u32::from_be_bytes([probe[xing_off + 8], probe[xing_off + 9], probe[xing_off + 10], probe[xing_off + 11]]) as u64;
                if frames > 0 {
                    return frames.saturating_mul(samples_per_frame).saturating_mul(1000) / sr;
                }
            }
        }
        let audio_bytes = file_len.saturating_sub(audio_start + i as u64);
        return audio_bytes.saturating_mul(8) / bitrate_kbps;
    }
    0
}

fn parse_mp4_moov(moov: &[u8], tags: &mut LocalAudioTags) {
    fn walk_boxes(buf: &[u8], tags: &mut LocalAudioTags, depth: usize) {
        if depth > 6 { return; }
        let mut pos = 0usize;
        while pos + 8 <= buf.len() {
            let size = u32::from_be_bytes([buf[pos], buf[pos + 1], buf[pos + 2], buf[pos + 3]]) as usize;
            let btype = &buf[pos + 4..pos + 8];
            let end = if size == 0 { buf.len() } else { pos.saturating_add(size).min(buf.len()) };
            if end < pos + 8 { break; }
            let body = &buf[pos + 8..end];
            match btype {
                b"mvhd" => {
                    if body.len() >= 20 && body[0] == 0 {
                        let ts = u32::from_be_bytes([body[12], body[13], body[14], body[15]]) as u64;
                        let dur = u32::from_be_bytes([body[16], body[17], body[18], body[19]]) as u64;
                        if ts > 0 && dur > 0 { tags.duration_ms = dur.saturating_mul(1000) / ts; }
                    } else if body.len() >= 32 && body[0] == 1 {
                        let ts = u32::from_be_bytes([body[20], body[21], body[22], body[23]]) as u64;
                        let dur = u64::from_be_bytes([body[24], body[25], body[26], body[27], body[28], body[29], body[30], body[31]]);
                        if ts > 0 && dur > 0 { tags.duration_ms = dur.saturating_mul(1000) / ts; }
                    }
                }
                b"udta" | b"ilst" => walk_boxes(body, tags, depth + 1),
                b"meta" if body.len() > 4 => walk_boxes(&body[4..], tags, depth + 1),
                b"\xa9nam" | b"\xa9ART" | b"\xa9alb" => {
                    let mut p = 0usize;
                    while p + 8 <= body.len() {
                        let s = u32::from_be_bytes([body[p], body[p + 1], body[p + 2], body[p + 3]]) as usize;
                        let e = if s == 0 { body.len() } else { p.saturating_add(s).min(body.len()) };
                        if e < p + 8 { break; }
                        if &body[p + 4..p + 8] == b"data" && e >= p + 16 {
                            let val = clean_tag_str(&String::from_utf8_lossy(&body[p + 16..e]));
                            match btype {
                                b"\xa9nam" => tags.title = val,
                                b"\xa9ART" => tags.artist = val,
                                b"\xa9alb" => tags.album = val,
                                _ => {}
                            }
                            break;
                        }
                        if s < 8 { break; }
                        p = e;
                    }
                }
                _ => {}
            }
            if size < 8 { break; }
            pos = end;
        }
    }
    walk_boxes(moov, tags, 0);
}

fn read_local_audio_tags_buf(path: &Path, ext: &str, file_len_hint: u64, buf: &mut Vec<u8>) -> Option<LocalAudioTags> {
    if !matches!(ext, "mp3" | "flac" | "wav" | "m4a" | "ogg" | "opus") {
        return None;
    }
    let mut f = fs::File::open(path).ok()?;
    let file_len = if file_len_hint > 0 { file_len_hint } else { f.metadata().ok().map(|m| m.len()).unwrap_or(0) };
    let max_cap = (file_len as usize).min(262_144);
    let init_cap = match ext {
        "wav" => max_cap.min(65_536),
        "ogg" | "opus" => max_cap.min(65_536),
        "m4a" => 0,
        _ => max_cap.min(8192),
    };
    buf.clear();
    if init_cap > 0 {
        read_into_buf_up_to(&mut f, buf, init_cap).ok()?;
    }
    let mut tags = LocalAudioTags { title: None, artist: None, album: None, duration_ms: 0 };

    match ext {
        "mp3" => {
            let mut audio_start = 0u64;
            if buf.len() >= 10 && &buf[0..3] == b"ID3" {
                let ver = buf[3];
                let flags = buf[5];
                let tag_size = (((buf[6] & 0x7f) as usize) << 21)
                    | (((buf[7] & 0x7f) as usize) << 14)
                    | (((buf[8] & 0x7f) as usize) << 7)
                    | ((buf[9] & 0x7f) as usize);
                audio_start = 10u64.saturating_add(tag_size as u64);
                let needed = (10usize.saturating_add(tag_size)).min(max_cap);
                if needed > buf.len() {
                    let _ = read_into_buf_up_to(&mut f, buf, needed);
                }
                let end = (10usize.saturating_add(tag_size)).min(buf.len());
                let mut pos = 10usize;
                // Skip optional ID3v2.3 / ID3v2.4 extended header when flag bit 6 (0x40) is set.
                if (flags & 0x40) != 0 && pos + 4 <= end {
                    let ext_skip = if ver == 4 {
                        (((buf[pos] & 0x7f) as usize) << 21)
                            | (((buf[pos + 1] & 0x7f) as usize) << 14)
                            | (((buf[pos + 2] & 0x7f) as usize) << 7)
                            | ((buf[pos + 3] & 0x7f) as usize)
                    } else {
                        4usize.saturating_add(u32::from_be_bytes([buf[pos], buf[pos + 1], buf[pos + 2], buf[pos + 3]]) as usize)
                    };
                    pos = pos.saturating_add(ext_skip).min(end);
                }
                while pos + 10 <= end {
                    let fid = &buf[pos..pos + 4];
                    if fid.iter().all(|&b| b == 0) { break; }
                    let fsize = if ver == 4 {
                        (((buf[pos + 4] & 0x7f) as usize) << 21)
                            | (((buf[pos + 5] & 0x7f) as usize) << 14)
                            | (((buf[pos + 6] & 0x7f) as usize) << 7)
                            | ((buf[pos + 7] & 0x7f) as usize)
                    } else {
                        u32::from_be_bytes([buf[pos + 4], buf[pos + 5], buf[pos + 6], buf[pos + 7]]) as usize
                    };
                    pos += 10;
                    if fsize == 0 || pos + fsize > end { break; }
                    let body = &buf[pos..pos + fsize];
                    match fid {
                        b"TIT2" => tags.title = decode_id3_text(body),
                        b"TPE1" => tags.artist = decode_id3_text(body),
                        b"TALB" => tags.album = decode_id3_text(body),
                        b"TLEN" => {
                            if let Some(ms) = decode_id3_text(body).and_then(|s| s.parse::<u64>().ok()) {
                                tags.duration_ms = ms;
                            }
                        }
                        _ => {}
                    }
                    pos += fsize;
                }
            }
            if tags.duration_ms == 0 {
                tags.duration_ms = estimate_mp3_duration_ms(&mut f, audio_start, file_len);
            }
        }
        "flac" => {
            if buf.len() >= 4 && &buf[0..4] == b"fLaC" {
                let mut pos = 4usize;
                let mut expanded = false;
                while pos + 4 <= buf.len() {
                    let hdr = buf[pos];
                    let last = (hdr & 0x80) != 0;
                    let btype = hdr & 0x7f;
                    let blen = ((buf[pos + 1] as usize) << 16) | ((buf[pos + 2] as usize) << 8) | (buf[pos + 3] as usize);
                    pos += 4;
                    if pos + blen > buf.len() {
                        if !expanded && max_cap > buf.len() {
                            expanded = true;
                            let _ = read_into_buf_up_to(&mut f, buf, max_cap);
                        }
                        if pos + blen > buf.len() { break; }
                    }
                    let block = &buf[pos..pos + blen];
                    if btype == 0 && block.len() >= 18 {
                        let sr = ((block[10] as u64) << 12) | ((block[11] as u64) << 4) | ((block[12] as u64) >> 4);
                        let samples = (((block[13] & 0x0f) as u64) << 32)
                            | ((block[14] as u64) << 24)
                            | ((block[15] as u64) << 16)
                            | ((block[16] as u64) << 8)
                            | (block[17] as u64);
                        if sr > 0 && samples > 0 {
                            tags.duration_ms = samples.saturating_mul(1000) / sr;
                        }
                    } else if btype == 4 {
                        parse_vorbis_comments(block, &mut tags);
                    }
                    pos += blen;
                    if last { break; }
                    if pos + 4 > buf.len() && !expanded && max_cap > buf.len() {
                        expanded = true;
                        let _ = read_into_buf_up_to(&mut f, buf, max_cap);
                    }
                }
            }
        }
        "wav" => {
            if buf.len() >= 12 && &buf[0..4] == b"RIFF" && &buf[8..12] == b"WAVE" {
                let mut pos = 12usize;
                let mut byte_rate = 0u64;
                let mut data_bytes = 0u64;
                while pos + 8 <= buf.len() {
                    let cid = &buf[pos..pos + 4];
                    let csz = u32::from_le_bytes([buf[pos + 4], buf[pos + 5], buf[pos + 6], buf[pos + 7]]) as usize;
                    pos += 8;
                    if cid == b"fmt " && pos + 12 <= buf.len() {
                        byte_rate = u32::from_le_bytes([buf[pos + 8], buf[pos + 9], buf[pos + 10], buf[pos + 11]]) as u64;
                    } else if cid == b"data" {
                        data_bytes = csz as u64;
                        if byte_rate > 0 { break; }
                    } else if cid == b"LIST" && pos + 4 <= buf.len() && &buf[pos..pos + 4] == b"INFO" {
                        let list_end = pos.saturating_add(csz).min(buf.len());
                        let mut p = pos + 4;
                        while p + 8 <= list_end {
                            let sid = &buf[p..p + 4];
                            let ssz = u32::from_le_bytes([buf[p + 4], buf[p + 5], buf[p + 6], buf[p + 7]]) as usize;
                            p += 8;
                            if p + ssz > list_end { break; }
                            let raw = String::from_utf8_lossy(buf[p..p + ssz].split(|&b| b == 0).next().unwrap_or(&[]));
                            match sid {
                                b"INAM" => tags.title = clean_tag_str(&raw),
                                b"IART" => tags.artist = clean_tag_str(&raw),
                                b"IPRD" => tags.album = clean_tag_str(&raw),
                                _ => {}
                            }
                            p = p.saturating_add(ssz).saturating_add(ssz & 1);
                        }
                    }
                    let advance = csz.saturating_add(csz & 1);
                    if advance == 0 || pos.saturating_add(advance) > buf.len() { break; }
                    pos += advance;
                }
                if byte_rate > 0 {
                    let eff_bytes = if data_bytes > 0 { data_bytes } else { file_len.saturating_sub(44) };
                    tags.duration_ms = eff_bytes.saturating_mul(1000) / byte_rate;
                }
            }
        }
        "m4a" => {
            let mut offset = 0u64;
            let mut hdr = [0u8; 16];
            for _ in 0..64 {
                if offset + 8 > file_len || f.seek(SeekFrom::Start(offset)).is_err() { break; }
                if f.read_exact(&mut hdr[..8]).is_err() { break; }
                let raw_size = u32::from_be_bytes([hdr[0], hdr[1], hdr[2], hdr[3]]) as u64;
                let btype = [hdr[4], hdr[5], hdr[6], hdr[7]];
                let (box_size, header_len) = if raw_size == 1 {
                    if f.read_exact(&mut hdr[8..16]).is_err() { break; }
                    (u64::from_be_bytes([hdr[8], hdr[9], hdr[10], hdr[11], hdr[12], hdr[13], hdr[14], hdr[15]]), 16u64)
                } else if raw_size == 0 {
                    (file_len.saturating_sub(offset), 8u64)
                } else {
                    (raw_size, 8u64)
                };
                if box_size < header_len { break; }
                if &btype == b"moov" {
                    let body_len = (box_size - header_len).min(512 * 1024) as usize;
                    buf.clear();
                    if read_into_buf_up_to(&mut f, buf, body_len).is_ok() {
                        parse_mp4_moov(buf, &mut tags);
                    }
                    break;
                }
                offset = offset.saturating_add(box_size);
            }
        }
        "ogg" | "opus" => {
            if buf.len() >= 27 && &buf[0..4] == b"OggS" {
                let mut sr = 0u64;
                if let Some(p) = buf.windows(8).position(|w| w == b"OpusHead") {
                    if p + 16 <= buf.len() { sr = 48_000; }
                } else if let Some(p) = buf.windows(7).position(|w| w == b"\x01vorbis") {
                    if p + 16 <= buf.len() {
                        sr = u32::from_le_bytes([buf[p + 12], buf[p + 13], buf[p + 14], buf[p + 15]]) as u64;
                    }
                }
                if let Some(p) = buf.windows(8).position(|w| w == b"OpusTags") {
                    parse_vorbis_comments(&buf[p + 8..], &mut tags);
                } else if let Some(p) = buf.windows(7).position(|w| w == b"\x03vorbis") {
                    parse_vorbis_comments(&buf[p + 7..], &mut tags);
                }
                if sr > 0 {
                    let tail_start = file_len.saturating_sub(65_536);
                    let mut tail = Vec::new();
                    if f.seek(SeekFrom::Start(tail_start)).is_ok() && read_into_buf_up_to(&mut f, &mut tail, 65_536).is_ok() {
                        for i in (0..tail.len().saturating_sub(14)).rev() {
                            if &tail[i..i + 4] == b"OggS" {
                                let gran = u64::from_le_bytes([
                                    tail[i + 6], tail[i + 7], tail[i + 8], tail[i + 9],
                                    tail[i + 10], tail[i + 11], tail[i + 12], tail[i + 13],
                                ]);
                                if gran > 0 && gran != u64::MAX {
                                    tags.duration_ms = gran.saturating_mul(1000) / sr;
                                    break;
                                }
                            }
                        }
                    }
                }
            }
        }
        _ => {}
    }
    if tags.title.is_some() || tags.artist.is_some() || tags.album.is_some() || tags.duration_ms > 0 {
        Some(tags)
    } else {
        None
    }
}

fn parse_local_filename(stem: &str, parent: Option<&Path>) -> (String, String) {
    let cleaned = stem.trim_start_matches(|c: char| c.is_ascii_digit() || c == '.' || c == ' ').trim_start_matches('-').trim();
    let working = if cleaned.is_empty() { stem } else { cleaned };
    if let Some((a, t)) = working.split_once(" - ") {
        if !a.trim().is_empty() && !t.trim().is_empty() { return (a.trim().into(), t.trim().into()); }
    }
    let artist = parent.and_then(|p| p.file_name()).and_then(|n| n.to_str()).unwrap_or("Local Artist").into();
    (artist, working.into())
}

/// Pure-Rust Store/Deflate ZIP writer (compatible with `extract_zip_package`) for exporting UI Studio skins.
pub fn build_zip_package(entries: &[(&str, &[u8])]) -> Result<Vec<u8>, String> {
    use flate2::{write::DeflateEncoder, Compression};
    use std::io::Write;
    if entries.is_empty() || entries.len() > MAX_ZIP_ENTRIES {
        return Err("Exported plugin archive entry count out of bounds.".into());
    }
    let mut out = Vec::new();
    let mut cd = Vec::new();
    let mut total_raw = 0usize;
    for &(name, raw) in entries {
        validate_relative_subpath(name)?;
        total_raw = total_raw.saturating_add(raw.len());
        if raw.len() > MAX_ZIP_FILE_BYTES || total_raw > MAX_ZIP_TOTAL_BYTES {
            return Err("Exported plugin exceeds archive size limit.".into());
        }
        let mut crc = Crc::new();
        crc.update(raw);
        let crc_sum = crc.sum();
        let mut enc = DeflateEncoder::new(Vec::new(), Compression::best());
        enc.write_all(raw).map_err(|e| format!("ZIP compress failed: {e}"))?;
        let deflated = enc.finish().map_err(|e| format!("ZIP finish failed: {e}"))?;
        let (method, payload): (u16, &[u8]) = if deflated.len() < raw.len() { (8, &deflated) } else { (0, raw) };
        let nb = name.as_bytes();
        let lfh_off = out.len() as u32;

        out.extend_from_slice(&[0x50, 0x4b, 0x03, 0x04]);
        out.extend_from_slice(&20u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&method.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&crc_sum.to_le_bytes());
        out.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        out.extend_from_slice(&(raw.len() as u32).to_le_bytes());
        out.extend_from_slice(&(nb.len() as u16).to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(nb);
        out.extend_from_slice(payload);

        cd.extend_from_slice(&[0x50, 0x4b, 0x01, 0x02]);
        cd.extend_from_slice(&20u16.to_le_bytes());
        cd.extend_from_slice(&20u16.to_le_bytes());
        cd.extend_from_slice(&0u16.to_le_bytes());
        cd.extend_from_slice(&method.to_le_bytes());
        cd.extend_from_slice(&0u16.to_le_bytes());
        cd.extend_from_slice(&0u16.to_le_bytes());
        cd.extend_from_slice(&crc_sum.to_le_bytes());
        cd.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        cd.extend_from_slice(&(raw.len() as u32).to_le_bytes());
        cd.extend_from_slice(&(nb.len() as u16).to_le_bytes());
        cd.extend_from_slice(&0u16.to_le_bytes());
        cd.extend_from_slice(&0u16.to_le_bytes());
        cd.extend_from_slice(&0u16.to_le_bytes());
        cd.extend_from_slice(&0u16.to_le_bytes());
        cd.extend_from_slice(&0u32.to_le_bytes());
        cd.extend_from_slice(&lfh_off.to_le_bytes());
        cd.extend_from_slice(nb);
    }
    let cd_off = out.len() as u32;
    let cd_size = cd.len() as u32;
    out.extend_from_slice(&cd);
    out.extend_from_slice(&[0x50, 0x4b, 0x05, 0x06]);
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
    out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
    out.extend_from_slice(&cd_size.to_le_bytes());
    out.extend_from_slice(&cd_off.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    Ok(out)
}
