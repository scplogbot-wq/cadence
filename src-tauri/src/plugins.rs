use flate2::{read::DeflateDecoder, Crc};
use reqwest::Client;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet, VecDeque};
use std::fs;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use url::Url;

use crate::account_crypto::{decrypt_secret_field, random_hex_128, sha256_hex, try_encrypt_secret_field, SECRET_FIELD_PREFIX};
use crate::models::{PluginStateEntry, ProviderKind, ResolvedStream, Track};
use crate::providers::epoch_now;
use crate::store::write_atomic_bytes;
use crate::stream_proxy::{is_private_or_local_host, is_private_or_local_ip, is_response_public_ip, validate_public_http_url, validate_public_http_url_dns};

pub const PLUGINS_ENABLED: bool = true;
pub const BUILTIN_MARKETPLACE_URL: &str = "https://cadence-self-omega.vercel.app/api/marketplace/v1/catalog";

pub fn default_marketplace_url() -> &'static str {
    option_env!("CADENCE_MARKETPLACE_URL").map(str::trim).filter(|u| !u.is_empty()).unwrap_or(BUILTIN_MARKETPLACE_URL)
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
const MAX_LOCAL_SCAN_DEPTH: usize = 16;
const LOCAL_LIBRARY_FAST_TTL_SECS: u64 = 3;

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
const VALID_DSP_FILTER_TYPES: &[&str] = &["lowpass", "highpass", "bandpass", "lowshelf", "highshelf", "peaking", "notch", "allpass"];

fn parse_semver_tuple(raw: &str) -> Option<(u64, u64, u64)> {
    let core = raw.trim().trim_start_matches(['v', 'V']).split(['-', '+']).next()?.trim();
    if core.is_empty() { return None; }
    let mut parts = core.split('.');
    let maj = parts.next()?.parse().ok()?;
    let min = parts.next().map(|s| s.parse().ok()).unwrap_or(Some(0))?;
    let pat = parts.next().map(|s| s.parse().ok()).unwrap_or(Some(0))?;
    if parts.next().is_some() { None } else { Some((maj, min, pat)) }
}

pub(crate) fn is_newer_semver(installed: &str, candidate: &str) -> bool {
    match (parse_semver_tuple(installed), parse_semver_tuple(candidate)) {
        (Some(i), Some(c)) => c > i,
        _ => candidate.trim() != installed.trim(),
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)] #[serde(rename_all = "camelCase", default)]
pub struct PluginThemeContribution { pub id: String, pub name: String, pub polarity: String, pub accent: String, pub base: String, pub secondary: String, pub default_shader: String }
#[derive(Debug, Clone, Serialize, Deserialize, Default)] #[serde(rename_all = "camelCase", default)]
pub struct PluginShaderContribution { pub id: String, pub name: String, pub description: String, pub category: String, pub fill_scale: Option<f32>, pub fragment_source: String }
#[derive(Debug, Clone, Serialize, Deserialize, Default)] #[serde(rename_all = "camelCase", default)]
pub struct PluginEqPresetContribution { pub name: String, pub bands: Vec<f32>, pub preamp_db: Option<f32> }
#[derive(Debug, Clone, Serialize, Deserialize, Default)] #[serde(rename_all = "camelCase", default)]
pub struct PluginDspFilterContribution { pub filter_type: String, pub frequency: f32, pub q: Option<f32>, pub gain: Option<f32> }
#[derive(Debug, Clone, Serialize, Deserialize, Default)] #[serde(rename_all = "camelCase", default)]
pub struct PluginProviderContribution { pub id: String, pub label: String, pub badge: String, pub kind: String }
#[derive(Debug, Clone, Serialize, Deserialize, Default)] #[serde(rename_all = "camelCase", default)]
pub struct PluginCommandContribution { pub id: String, pub title: String, pub hint: Option<String> }
#[derive(Debug, Clone, Serialize, Deserialize, Default)] #[serde(rename_all = "camelCase", default)]
pub struct PluginAppContribution { pub id: String, pub title: String, pub subtitle: Option<String>, pub icon: String, pub entry_html: String, pub badge: Option<String> }
#[derive(Debug, Clone, Serialize, Deserialize, Default)] #[serde(rename_all = "camelCase", default)]
pub struct PluginUiSkinContribution {
    pub id: String, pub name: String, pub description: String, pub preview_image: Option<String>,
    pub layout: Value, pub typography: Value, pub surface: Value,
    pub tokens: HashMap<String, String>, pub css_file: Option<String>, pub custom_css: Option<String>,
}
#[derive(Debug, Clone, Serialize, Deserialize, Default)] #[serde(rename_all = "camelCase", default)]
pub struct PluginWidgetContribution { pub id: String, pub title: String, pub slot: String, pub entry_html: String, pub width_px: u16, pub height_px: u16, pub default_enabled: bool }
#[derive(Debug, Clone, Serialize, Deserialize, Default)] #[serde(rename_all = "camelCase", default)]
pub struct PluginContributions {
    pub themes: Vec<PluginThemeContribution>, pub shaders: Vec<PluginShaderContribution>,
    pub eq_presets: Vec<PluginEqPresetContribution>, pub audio_dsp: Vec<PluginDspFilterContribution>,
    pub providers: Vec<PluginProviderContribution>, pub commands: Vec<PluginCommandContribution>,
    pub apps: Vec<PluginAppContribution>, pub ui_skins: Vec<PluginUiSkinContribution>, pub widgets: Vec<PluginWidgetContribution>,
}
#[derive(Debug, Clone, Serialize, Deserialize, Default)] #[serde(rename_all = "camelCase", default)]
pub struct PluginSettingField {
    pub key: String, #[serde(rename = "type")] pub field_type: String, pub label: String,
    pub description: Option<String>, pub default: Value, pub placeholder: Option<String>, pub secret: bool,
}
#[derive(Debug, Clone, Serialize, Deserialize, Default)] #[serde(rename_all = "camelCase", default)]
pub struct PluginManifest {
    pub schema_version: u32, pub id: String, pub name: String, pub version: String,
    pub author: String, pub description: String, pub tagline: Option<String>, pub min_app_version: String, pub official: bool,
    pub category: String, pub license: String, pub homepage: String, pub entry: Option<String>,
    pub sha256: Option<String>, pub preview_image: Option<String>, pub icon_image: Option<String>,
    pub screenshots: Vec<String>, pub permissions: Vec<String>, pub allowed_hosts: Vec<String>,
    pub contributions: PluginContributions, pub settings_schema: Vec<PluginSettingField>,
}
#[derive(Debug, Clone, Serialize, Deserialize)] #[serde(rename_all = "camelCase")]
pub struct InstalledPluginRecord {
    pub manifest: PluginManifest, pub enabled: bool, pub source: String, pub install_path: String,
    pub approved_permissions: Vec<String>, pub settings: HashMap<String, Value>, pub entry_source: Option<String>, pub error: Option<String>,
}
#[derive(Debug, Clone, Serialize, Deserialize)] #[serde(rename_all = "camelCase")]
pub struct OfficialCatalogEntry {
    pub manifest: PluginManifest, pub download_url: Option<String>, pub bundled: bool,
    pub installed: bool, pub enabled: bool, pub installed_version: Option<String>, pub update_available: bool,
    pub downloads: u64, pub package_size: u64, pub updated_at: Option<String>, pub featured: bool,
}
#[derive(Debug, Clone, Serialize, Deserialize)] #[serde(rename_all = "camelCase")]
pub struct OfficialCatalogResponse { pub entries: Vec<OfficialCatalogEntry>, pub source: String, pub catalog_url: String, pub error: Option<String> }
#[derive(Debug, Clone, Serialize, Deserialize)] #[serde(rename_all = "camelCase")]
pub struct PluginHttpRequest { pub url: String, pub method: Option<String>, pub headers: Option<HashMap<String, String>>, pub body: Option<String>, #[serde(default)] pub timeout_ms: Option<u64> }
#[derive(Debug, Clone, Serialize, Deserialize)] #[serde(rename_all = "camelCase")]
pub struct PluginHttpResponse { pub status: u16, pub content_type: String, pub body: String }

#[derive(Debug, Clone, Serialize, Deserialize, Default)] #[serde(rename_all = "camelCase", default)]
struct PluginRegistryFile { catalog_url: String, installed: HashMap<String, InstalledMeta> }
#[derive(Debug, Clone, Serialize, Deserialize, Default)] #[serde(rename_all = "camelCase", default)]
struct InstalledMeta { enabled: bool, source: String, install_path: String, approved_permissions: Vec<String>, settings: HashMap<String, Value> }

pub fn validate_plugin_id(id: &str) -> Result<(), String> {
    let t = id.trim();
    if !(3..=64).contains(&t.len()) { return Err("Plugin ID must be 3–64 characters.".into()); }
    if t.contains("..") { return Err("Plugin ID cannot contain '..'.".into()); }
    let b = t.as_bytes();
    if !(b[0].is_ascii_lowercase() || b[0].is_ascii_digit()) { return Err("Plugin ID must start with a lowercase letter or digit.".into()); }
    if !b.iter().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, b'.' | b'-' | b'_')) {
        return Err("Plugin ID may only contain lowercase letters, digits, '.', '-', '_'.".into());
    }
    Ok(())
}

fn is_windows_reserved_name(seg: &str) -> bool {
    let t = seg.trim_end_matches(['.', ' ']);
    let stem = t.split('.').next().unwrap_or(t).trim_end_matches(' ');
    matches!(stem.to_ascii_uppercase().as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "COM1" | "COM2" | "COM3" | "COM4" | "COM5" | "COM6" | "COM7" | "COM8" | "COM9"
        | "LPT1" | "LPT2" | "LPT3" | "LPT4" | "LPT5" | "LPT6" | "LPT7" | "LPT8" | "LPT9")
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
                let s = seg.to_str().ok_or_else(|| format!("Non-UTF-8 plugin path segment: {rel}"))?;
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
    } else { !h.contains('*') && !h.starts_with('.') && !h.ends_with('.') }
}

fn is_valid_hex_color(raw: &str) -> bool {
    raw.trim().strip_prefix('#').map(|h| (h.len() == 3 || h.len() == 6) && h.bytes().all(|b| b.is_ascii_hexdigit())).unwrap_or(false)
}

fn check_ext(rel: &str, allowed: &[&str], err: String) -> Result<(), String> {
    let p = validate_relative_subpath(rel)?;
    let ext = p.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
    if allowed.iter().any(|&a| a == ext) { Ok(()) } else { Err(err) }
}

pub fn validate_manifest(m: &PluginManifest) -> Result<(), String> {
    if m.schema_version != PLUGIN_SCHEMA_VERSION { return Err(format!("Unsupported plugin schemaVersion {} (expected {PLUGIN_SCHEMA_VERSION}).", m.schema_version)); }
    validate_plugin_id(&m.id)?;
    if m.name.trim().is_empty() || m.name.len() > 80 { return Err("Plugin name must be 1–80 characters.".into()); }
    if m.version.trim().is_empty() || m.version.len() > 32 { return Err("Plugin version must be 1–32 characters.".into()); }
    let hp = m.homepage.trim();
    if !hp.is_empty() {
        if hp.len() > 256 { return Err("Plugin homepage URL must be 256 characters or fewer.".into()); }
        if Url::parse(hp).map_err(|_| "Plugin homepage must be a valid https:// URL.".to_string())?.scheme() != "https" {
            return Err("Plugin homepage must use https://.".into());
        }
    }
    for p in &m.permissions { if !VALID_PERMISSIONS.contains(&p.as_str()) { return Err(format!("Unknown plugin permission: '{p}'")); } }
    if let Some(e) = m.entry.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        check_ext(e, &["js", "mjs"], "Plugin entry script must be a .js or .mjs file.".into())?;
    }
    for h in &m.allowed_hosts { if !is_valid_host_pattern(h) { return Err(format!("Invalid allowedHost pattern: '{h}'")); } }
    for th in &m.contributions.themes {
        if th.id.trim().is_empty() || th.name.trim().is_empty() { return Err("Plugin theme contribution must define non-empty id and name.".into()); }
        if !matches!(th.polarity.trim(), "" | "dark" | "light") { return Err(format!("Plugin theme '{}' has invalid polarity '{}'.", th.id, th.polarity)); }
        if !is_valid_hex_color(&th.accent) || !is_valid_hex_color(&th.base) || (!th.secondary.trim().is_empty() && !is_valid_hex_color(&th.secondary)) {
            return Err(format!("Plugin theme '{}' must use valid hex colors (#RGB or #RRGGBB).", th.id));
        }
    }
    for eq in &m.contributions.eq_presets {
        if eq.name.trim().is_empty() || eq.bands.len() != 10 { return Err(format!("EQ preset '{}' must define exactly 10 bands.", eq.name)); }
        if !eq.bands.iter().all(|b| b.is_finite()) || eq.preamp_db.map(|p| !p.is_finite()).unwrap_or(false) { return Err(format!("EQ preset '{}' contains non-finite gain values.", eq.name)); }
    }
    for f in &m.contributions.audio_dsp {
        if !VALID_DSP_FILTER_TYPES.contains(&f.filter_type.as_str()) { return Err(format!("Invalid audioDsp filterType: '{}'.", f.filter_type)); }
        if !f.frequency.is_finite() || !(20.0..=20_000.0).contains(&f.frequency) { return Err("audioDsp frequency must be a finite value between 20 and 20000 Hz.".into()); }
        if f.q.map(|q| !q.is_finite() || !(0.1..=24.0).contains(&q)).unwrap_or(false) { return Err("audioDsp Q must be a finite value between 0.1 and 24.".into()); }
        if f.gain.map(|g| !g.is_finite() || !(-18.0..=18.0).contains(&g)).unwrap_or(false) { return Err("audioDsp gain must be a finite value between -18 and 18 dB.".into()); }
    }
    for sh in &m.contributions.shaders {
        if sh.id.trim().is_empty() || !sh.fragment_source.contains("fragColor") { return Err(format!("Shader '{}' must provide valid GLSL ES 3.00 fragmentSource.", sh.id)); }
    }
    let has_perm = |p: &str| m.permissions.iter().any(|x| x == p);
    for app in &m.contributions.apps {
        if app.id.trim().is_empty() || app.title.trim().is_empty() { return Err("Plugin app contribution must define non-empty id and title.".into()); }
        check_ext(&app.entry_html, &["html", "htm"], format!("Plugin app '{}' entryHtml must be an .html file.", app.id))?;
        if !has_perm("ui:app") { return Err(format!("Plugin app '{}' requires 'ui:app' permission in manifest.", app.id)); }
    }
    for rel in m.preview_image.iter().chain(m.icon_image.iter()).chain(m.screenshots.iter()).map(String::as_str).map(str::trim).filter(|s| !s.is_empty()) {
        validate_relative_subpath(rel)?;
    }
    for skin in &m.contributions.ui_skins {
        if skin.id.trim().is_empty() || skin.name.trim().is_empty() { return Err("Plugin UI skin contribution must define non-empty id and name.".into()); }
        if !has_perm("ui:customize") { return Err(format!("Plugin UI skin '{}' requires 'ui:customize' permission in manifest.", skin.id)); }
        if let Some(cf) = skin.css_file.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            check_ext(cf, &["css"], format!("Plugin UI skin '{}' cssFile must be a .css file.", skin.id))?;
        }
        if skin.custom_css.as_deref().map(|c| c.len() > MAX_PLUGIN_CSS_BYTES).unwrap_or(false) {
            return Err(format!("Plugin UI skin '{}' customCss exceeds 256 KiB cap.", skin.id));
        }
        for s in [skin.preview_image.as_deref(), skin.surface.get("wallpaper").and_then(Value::as_str)].into_iter().flatten().map(str::trim).filter(|s| !s.is_empty()) {
            validate_relative_subpath(s)?;
        }
        if let Some(fonts) = skin.typography.get("fontFiles").and_then(Value::as_array) {
            for f in fonts {
                if let Some(src) = f.get("src").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) { validate_relative_subpath(src)?; }
            }
        }
    }
    for w in &m.contributions.widgets {
        if w.id.trim().is_empty() || w.title.trim().is_empty() { return Err("Plugin widget contribution must define non-empty id and title.".into()); }
        if !VALID_WIDGET_SLOTS.contains(&w.slot.as_str()) { return Err(format!("Invalid plugin widget slot '{}'.", w.slot)); }
        check_ext(&w.entry_html, &["html", "htm"], format!("Plugin widget '{}' entryHtml must be an .html file.", w.id))?;
        if !has_perm("ui:widget") { return Err(format!("Plugin widget '{}' requires 'ui:widget' permission in manifest.", w.id)); }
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
    if let Some(suf) = p.strip_prefix("*.") { h == suf || h.strip_suffix(suf).map_or(false, |pre| pre.ends_with('.')) } else { h == p }
}

fn le16(b: &[u8], o: usize) -> u16 { u16::from_le_bytes([b[o], b[o + 1]]) }
fn le32(b: &[u8], o: usize) -> u32 { u32::from_le_bytes([b[o], b[o + 1], b[o + 2], b[o + 3]]) }

pub fn extract_zip_package(zip: &[u8], dest_dir: &Path) -> Result<(), String> {
    if zip.len() < 22 { return Err("Archive is too small to be a valid .cadence-plugin zip package.".into()); }
    let eocd = (zip.len().saturating_sub(65_557)..=zip.len() - 22).rev()
        .find(|&i| zip[i..i + 4] == [0x50, 0x4b, 0x05, 0x06] && i + 22 + le16(zip, i + 20) as usize == zip.len())
        .ok_or("Invalid .cadence-plugin zip archive (missing or malformed EOCD).")?;
    let (total_entries, cd_size, cd_offset) = (le16(zip, eocd + 10) as usize, le32(zip, eocd + 12) as usize, le32(zip, eocd + 16) as usize);
    if total_entries == 0 || total_entries > MAX_ZIP_ENTRIES { return Err(format!("Plugin archive entry count out of bounds ({total_entries}).")); }
    if cd_offset.checked_add(cd_size).map(|e| e > eocd).unwrap_or(true) { return Err("Corrupted plugin zip central directory bounds.".into()); }
    fs::create_dir_all(dest_dir).map_err(|e| format!("Failed creating plugin dir: {e}"))?;
    let (mut cur, mut written, mut seen) = (cd_offset, 0usize, HashSet::with_capacity(total_entries));

    for _ in 0..total_entries {
        if cur + 46 > cd_offset + cd_size || zip[cur..cur + 4] != [0x50, 0x4b, 0x01, 0x02] { return Err("Corrupted plugin zip central directory header.".into()); }
        let (method, expected_crc, comp_sz, uncomp_sz) = (le16(zip, cur + 10), le32(zip, cur + 16), le32(zip, cur + 20) as usize, le32(zip, cur + 24) as usize);
        let (nlen, xlen, clen, ext_attr, lfh) = (le16(zip, cur + 28) as usize, le16(zip, cur + 30) as usize, le16(zip, cur + 32) as usize, le32(zip, cur + 38), le32(zip, cur + 42) as usize);
        let name_end = cur + 46 + nlen;
        if name_end > cd_offset + cd_size { return Err("Truncated zip filename.".into()); }
        let raw_name = std::str::from_utf8(&zip[cur + 46..name_end]).map_err(|_| "Non-UTF-8 filename in plugin archive.")?;
        cur = name_end + xlen + clen;

        if ((ext_attr >> 16) & 0o170000) == 0o120000 { return Err(format!("Symlinks are not permitted in plugin packages: {raw_name}")); }
        if raw_name.ends_with('/') || raw_name.ends_with('\\') { continue; }
        let rel = validate_relative_subpath(raw_name)?;
        if !seen.insert(rel.to_string_lossy().replace('\\', "/").to_ascii_lowercase()) { return Err(format!("Duplicate entry rejected in plugin archive: {raw_name}")); }
        if uncomp_sz > MAX_ZIP_FILE_BYTES || comp_sz > MAX_ZIP_FILE_BYTES { return Err(format!("Plugin file exceeds 10 MiB cap: {raw_name}")); }
        if method == 0 && comp_sz != uncomp_sz { return Err(format!("ZIP size mismatch for {raw_name}.")); }
        if lfh + 30 > zip.len() || zip[lfh..lfh + 4] != [0x50, 0x4b, 0x03, 0x04] { return Err("Corrupted zip local file header.".into()); }
        let start = lfh + 30 + le16(zip, lfh + 26) as usize + le16(zip, lfh + 28) as usize;
        let end = start.checked_add(comp_sz).ok_or("Zip offset overflow.")?;
        if end > zip.len() { return Err("Truncated zip file data.".into()); }
        let out_bytes: Vec<u8> = match method {
            0 => zip[start..end].to_vec(),
            8 => {
                let mut buf = Vec::with_capacity(uncomp_sz.min(MAX_ZIP_FILE_BYTES));
                DeflateDecoder::new(&zip[start..end]).take((MAX_ZIP_FILE_BYTES + 1) as u64).read_to_end(&mut buf).map_err(|e| format!("Failed decompressing {raw_name}: {e}"))?;
                if buf.len() > MAX_ZIP_FILE_BYTES { return Err(format!("Decompressed file exceeds 10 MiB cap: {raw_name}")); }
                buf
            }
            other => return Err(format!("Unsupported zip compression method {other} in {raw_name}.")),
        };
        if out_bytes.len() != uncomp_sz { return Err(format!("ZIP size mismatch for {raw_name}.")); }
        let mut crc = Crc::new(); crc.update(&out_bytes);
        if crc.sum() != expected_crc { return Err(format!("ZIP CRC32 integrity mismatch for {raw_name}.")); }
        written = written.saturating_add(out_bytes.len());
        if written > MAX_ZIP_TOTAL_BYTES { return Err("Plugin archive exceeds 25 MiB total decompressed limit.".into()); }
        let target = dest_dir.join(&rel);
        if let Some(parent) = target.parent() { fs::create_dir_all(parent).map_err(|e| format!("Failed creating subfolder: {e}"))?; }
        fs::write(&target, &out_bytes).map_err(|e| format!("Failed writing {raw_name}: {e}"))?;
    }
    Ok(())
}

struct CachedManifest { mtime: Option<SystemTime>, len: u64, manifest: PluginManifest }

#[derive(Clone)]
struct CachedLocalTrack { mtime: Option<SystemTime>, file_len: u64, canonical_path: PathBuf, mime: &'static str, track: Track, hay: String }

#[derive(Clone, Serialize, Deserialize)] #[serde(rename_all = "camelCase")]
struct PersistedLocalTrackEntry { path: String, canonical_path: String, mtime_secs: u64, mtime_nanos: u32, file_len: u64, mime: String, track: Track }

#[derive(Clone, Serialize, Deserialize)] #[serde(rename_all = "camelCase")]
struct PersistedLocalIndexFile { version: u32, root: String, read_tags: bool, entries: Vec<PersistedLocalTrackEntry> }

fn static_mime_for_str(raw: &str) -> &'static str {
    AUDIO_EXTENSIONS.iter().find(|(_, m)| m.eq_ignore_ascii_case(raw)).map(|(_, m)| *m).unwrap_or("audio/mpeg")
}

struct LocalLibraryCache {
    root: PathBuf, dir_mtimes: Vec<(PathBuf, Option<SystemTime>)>, recursive: bool, read_tags: bool,
    scanned_at: Instant, entries: HashMap<PathBuf, CachedLocalTrack>, sorted_tracks: Vec<(Track, String)>,
}

pub struct PluginManager {
    data_dir: PathBuf, plugins_dir: PathBuf, bundled_dir: RwLock<Option<PathBuf>>,
    bundled_catalog_cache: RwLock<Option<(PathBuf, Value)>>, manifest_cache: RwLock<HashMap<PathBuf, CachedManifest>>,
    remote_cache: RwLock<Option<(String, Instant, Option<String>, Value)>>, registry: RwLock<PluginRegistryFile>,
    local_track_index: RwLock<HashMap<String, (PathBuf, String)>>, local_library_cache: RwLock<Option<Arc<LocalLibraryCache>>>,
    http_rate: Mutex<HashMap<String, VecDeque<Instant>>>, storage_io_lock: Mutex<()>,
    no_redirect_client: Client, allow_loopback_catalog: AtomicBool,
}

impl PluginManager {
    pub fn open(data_dir: PathBuf) -> Self {
        let plugins_dir = data_dir.join("plugins");
        let _ = fs::create_dir_all(&plugins_dir);
        let reg = fs::read_to_string(plugins_dir.join("registry.json")).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default();
        let no_redirect_client = Client::builder().redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(6)).timeout(Duration::from_secs(15)).build().unwrap_or_else(|_| Client::new());
        let pm = Self {
            data_dir, plugins_dir, bundled_dir: RwLock::new(None), bundled_catalog_cache: RwLock::new(None),
            manifest_cache: RwLock::new(HashMap::new()), remote_cache: RwLock::new(None), registry: RwLock::new(reg),
            local_track_index: RwLock::new(HashMap::new()), local_library_cache: RwLock::new(None),
            http_rate: Mutex::new(HashMap::new()), storage_io_lock: Mutex::new(()),
            no_redirect_client, allow_loopback_catalog: AtomicBool::new(false),
        };
        pm.migrate_plaintext_secret_settings();
        pm.hydrate_persisted_local_index();
        pm
    }

    fn local_index_path(&self) -> PathBuf { self.plugins_dir.join("local_index.json") }

    fn configured_local_library_root(&self) -> Option<PathBuf> {
        let g = self.registry.read().ok()?;
        let meta = g.installed.get("cadence.local-library").filter(|m| m.enabled)?;
        let raw = meta.settings.get("folderPath").and_then(Value::as_str)?.trim();
        if raw.is_empty() { return None; }
        fs::canonicalize(raw).ok().filter(|p| p.is_dir())
    }

    fn hydrate_persisted_local_index(&self) {
        let Some(root) = self.configured_local_library_root() else { return; };
        let Ok(file) = fs::read_to_string(self.local_index_path()).ok().and_then(|r| serde_json::from_str::<PersistedLocalIndexFile>(&r).ok()).ok_or(()) else { return; };
        if file.version != 1 || Path::new(&file.root) != root { return; }
        let idx: HashMap<_, _> = file.entries.into_iter().filter_map(|e| {
            let p = PathBuf::from(&e.canonical_path); p.starts_with(&root).then_some((e.track.source_id, (p, e.mime)))
        }).collect();
        if let Ok(mut g) = self.local_track_index.write() { *g = idx; }
    }

    fn load_persisted_local_entries(&self, root: &Path, read_tags: bool) -> HashMap<PathBuf, CachedLocalTrack> {
        let Some(file) = fs::read_to_string(self.local_index_path()).ok().and_then(|r| serde_json::from_str::<PersistedLocalIndexFile>(&r).ok()) else { return HashMap::new(); };
        if file.version != 1 || file.read_tags != read_tags || Path::new(&file.root) != root { return HashMap::new(); }
        file.entries.into_iter().filter_map(|e| {
            let canon = PathBuf::from(e.canonical_path);
            if !canon.starts_with(root) { return None; }
            let hay = crate::text_util::fold_diacritics_lower(&format!("{} {} {}", e.track.title, e.track.artist, e.track.album));
            Some((PathBuf::from(e.path), CachedLocalTrack {
                mtime: Some(UNIX_EPOCH + Duration::new(e.mtime_secs, e.mtime_nanos)), file_len: e.file_len,
                canonical_path: canon, mime: static_mime_for_str(&e.mime), track: e.track, hay,
            }))
        }).collect()
    }

    fn save_persisted_local_index(&self, root: &Path, read_tags: bool, entries: &HashMap<PathBuf, CachedLocalTrack>) {
        let persisted = PersistedLocalIndexFile {
            version: 1, root: root.to_string_lossy().into(), read_tags,
            entries: entries.iter().filter_map(|(path, it)| {
                let d = it.mtime?.duration_since(UNIX_EPOCH).ok()?;
                Some(PersistedLocalTrackEntry {
                    path: path.to_string_lossy().into(), canonical_path: it.canonical_path.to_string_lossy().into(),
                    mtime_secs: d.as_secs(), mtime_nanos: d.subsec_nanos(), file_len: it.file_len,
                    mime: it.mime.into(), track: it.track.clone(),
                })
            }).collect(),
        };
        if let Ok(bytes) = serde_json::to_vec(&persisted) {
            let _io = self.storage_io_lock.lock().unwrap_or_else(|e| e.into_inner());
            let _ = write_atomic_bytes(&self.local_index_path(), &bytes);
        }
    }

    pub fn set_bundled_dir(&self, dir: PathBuf) {
        if dir.is_dir() {
            if let Ok(mut g) = self.bundled_dir.write() { *g = Some(dir); }
            if let Ok(mut c) = self.bundled_catalog_cache.write() { *c = None; }
        }
    }

    fn current_bundled_dir(&self) -> Option<PathBuf> { self.bundled_dir.read().ok().and_then(|g| g.clone()) }

    fn bundled_package_path(&self, plugin_id: &str) -> Option<PathBuf> {
        validate_plugin_id(plugin_id).ok()?;
        let p = self.current_bundled_dir()?.join(format!("{plugin_id}.cadence-plugin"));
        p.is_file().then_some(p)
    }

    fn secret_setting_keys(m: &PluginManifest) -> HashSet<&str> { m.settings_schema.iter().filter(|f| f.secret).map(|f| f.key.as_str()).collect() }

    fn encrypt_settings_for_disk(&self, m: &PluginManifest, settings: &HashMap<String, Value>) -> Result<HashMap<String, Value>, String> {
        let mut out = settings.clone();
        for key in Self::secret_setting_keys(m) {
            if let Some(Value::String(raw)) = out.get(key) {
                let clean: String = raw.chars().filter(|&c| !matches!(c, '\r' | '\n' | '\0')).collect();
                out.insert(key.into(), Value::String(try_encrypt_secret_field(&self.data_dir, &clean)?));
            }
        }
        Ok(out)
    }

    fn decrypt_settings_for_runtime(&self, m: &PluginManifest, settings: &HashMap<String, Value>) -> HashMap<String, Value> {
        let mut out = settings.clone();
        for key in Self::secret_setting_keys(m) {
            if let Some(Value::String(s)) = out.get(key) { out.insert(key.into(), Value::String(decrypt_secret_field(&self.data_dir, s))); }
        }
        out
    }

    fn migrate_plaintext_secret_settings(&self) {
        let Ok(mut g) = self.registry.write() else { return; };
        let mut changed = false;
        for meta in g.installed.values_mut() {
            let Ok(m) = self.read_manifest_at(Path::new(&meta.install_path)) else { continue; };
            if Self::secret_setting_keys(&m).iter().any(|k| meta.settings.get(*k).and_then(Value::as_str).map(|s| !s.trim().is_empty() && !s.trim().starts_with(SECRET_FIELD_PREFIX)).unwrap_or(false)) {
                if let Ok(enc) = self.encrypt_settings_for_disk(&m, &meta.settings) { meta.settings = enc; changed = true; }
            }
        }
        if changed { let _ = self.save_registry(&g); }
    }

    #[cfg(test)]
    pub fn set_allow_loopback_catalog(&self, allow: bool) { self.allow_loopback_catalog.store(allow, Ordering::SeqCst); }

    fn save_registry(&self, reg: &PluginRegistryFile) -> Result<(), String> {
        write_atomic_bytes(&self.plugins_dir.join("registry.json"), &serde_json::to_vec_pretty(reg).map_err(|e| format!("Failed serializing plugin registry: {e}"))?)
    }

    fn validate_catalog_endpoint(&self, raw: &str) -> Result<Url, String> {
        if self.allow_loopback_catalog.load(Ordering::SeqCst) {
            let u = Url::parse(raw.trim()).map_err(|_| "Invalid catalog URL.")?;
            return if matches!(u.scheme(), "http" | "https") { Ok(u) } else { Err("Catalog URL must use http:// or https://.".into()) };
        }
        let u = validate_public_http_url(raw)?;
        if u.scheme() != "https" { return Err("Remote plugin catalog URL must use https://.".into()); }
        Ok(u)
    }

    pub fn get_catalog_url(&self) -> String { self.registry.read().map(|g| g.catalog_url.clone()).unwrap_or_default() }
    pub fn effective_catalog_url(&self) -> String { let c = self.get_catalog_url(); if c.trim().is_empty() { default_marketplace_url().into() } else { c } }

    pub fn set_catalog_url(&self, raw: &str) -> Result<String, String> {
        let trimmed = raw.trim().to_string();
        if !trimmed.is_empty() { self.validate_catalog_endpoint(&trimmed)?; }
        { let mut g = self.registry.write().map_err(|_| "Plugin lock poisoned")?; g.catalog_url = trimmed.clone(); self.save_registry(&g)?; }
        if let Ok(mut cache) = self.remote_cache.write() { *cache = None; }
        let _ = fs::remove_file(self.plugins_dir.join("catalog-cache.json"));
        Ok(trimmed)
    }

    fn plugin_server_url_host(&self, m: &PluginManifest, meta: &InstalledMeta) -> Option<String> {
        let raw = meta.settings.get("serverUrl").and_then(Value::as_str)?;
        let val = if Self::secret_setting_keys(m).contains("serverUrl") { decrypt_secret_field(&self.data_dir, raw) } else { raw.into() };
        let u = Url::parse(val.trim()).ok().filter(|u| matches!(u.scheme(), "http" | "https"))?;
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
        let meta = self.registry.read().map_err(|_| "Plugin lock poisoned")?.installed.get(plugin_id).cloned().ok_or_else(|| format!("Plugin '{plugin_id}' is not installed."))?;
        if !meta.enabled { return Err(format!("Plugin '{plugin_id}' is disabled.")); }
        Ok((self.read_manifest_at(Path::new(&meta.install_path))?, meta))
    }

    pub fn collect_allowed_stream_hosts(&self) -> HashSet<String> {
        let mut hosts = HashSet::new();
        let Ok(g) = self.registry.read() else { return hosts; };
        for meta in g.installed.values().filter(|m| m.enabled) {
            if let Ok(m) = self.read_manifest_at(Path::new(&meta.install_path)) {
                if Self::has_effective_perm(&m, meta, "network:local") {
                    for h in self.plugin_allowed_hosts(&m, meta) { hosts.insert(h.trim().to_ascii_lowercase()); }
                }
            }
        }
        hosts
    }

    fn read_manifest_at(&self, dir: &Path) -> Result<PluginManifest, String> {
        let mp = dir.join("cadence-plugin.json");
        let meta = fs::metadata(&mp).ok();
        let (mtime, len) = (meta.as_ref().and_then(|m| m.modified().ok()), meta.as_ref().map(|m| m.len()).unwrap_or(0));
        if meta.is_some() {
            if let Some(hit) = self.manifest_cache.read().ok().and_then(|c| c.get(dir).filter(|h| h.mtime == mtime && h.len == len).map(|h| h.manifest.clone())) {
                return Ok(hit);
            }
        }
        let m: PluginManifest = serde_json::from_str(&fs::read_to_string(&mp).map_err(|e| format!("Could not read cadence-plugin.json: {e}"))?)
            .map_err(|e| format!("Invalid cadence-plugin.json: {e}"))?;
        validate_manifest(&m)?;
        if meta.is_some() {
            if let Ok(mut c) = self.manifest_cache.write() { if c.len() >= 64 { c.clear(); } c.insert(dir.to_path_buf(), CachedManifest { mtime, len, manifest: m.clone() }); }
        }
        Ok(m)
    }

    fn invalidate_manifest_cache(&self, dir: &Path) { if let Ok(mut c) = self.manifest_cache.write() { c.remove(dir); } }
    fn invalidate_local_library_cache(&self) { if let Ok(mut c) = self.local_library_cache.write() { *c = None; } }

    fn installed_versions_map(&self) -> HashMap<String, (bool, String)> {
        let Ok(g) = self.registry.read() else { return HashMap::new(); };
        g.installed.iter().map(|(id, meta)| match self.read_manifest_at(Path::new(&meta.install_path)) {
            Ok(m) => (m.id, (meta.enabled, m.version)), Err(_) => (id.clone(), (false, "0.0.0".into())),
        }).collect()
    }

    pub fn list_installed(&self) -> Vec<InstalledPluginRecord> {
        let Ok(g) = self.registry.read().map(|g| g.clone()) else { return Vec::new(); };
        let mut out: Vec<_> = g.installed.into_iter().map(|(id, meta)| {
            let dir = PathBuf::from(&meta.install_path);
            match self.read_manifest_at(&dir) {
                Ok(manifest) => {
                    let (mut entry_source, mut error) = (None, None);
                    if let Some(e) = manifest.entry.as_deref().filter(|s| !s.trim().is_empty()) {
                        match validate_relative_subpath(e).and_then(|r| fs::read_to_string(dir.join(r)).map_err(|e| format!("Failed reading entry script: {e}"))) {
                            Ok(src) => entry_source = Some(src), Err(err) => error = Some(err),
                        }
                    }
                    let settings = self.decrypt_settings_for_runtime(&manifest, &meta.settings);
                    InstalledPluginRecord { manifest, enabled: meta.enabled, source: meta.source, install_path: meta.install_path, approved_permissions: meta.approved_permissions, settings, entry_source, error }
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

    fn parse_catalog_value_with_installed(&self, val: &Value, is_bundled: bool, installed: &HashMap<String, (bool, String)>) -> Vec<OfficialCatalogEntry> {
        let Some(arr) = val.get("plugins").and_then(Value::as_array) else { return Vec::new(); };
        let mut seen = HashSet::new();
        arr.iter().take(128).filter_map(|item| {
            let mut m: PluginManifest = serde_json::from_value(item.get("manifest").cloned().unwrap_or_else(|| item.clone())).ok()?;
            if !seen.insert(m.id.clone()) || validate_manifest(&m).is_err() { return None; }
            let mut du = item.get("downloadUrl").and_then(Value::as_str).map(str::to_string);
            if !is_bundled { self.validate_catalog_endpoint(du.as_deref()?).ok()?; }
            else if du.as_deref().map(|u| self.validate_catalog_endpoint(u).is_err()).unwrap_or(false) { du = None; }
            if m.sha256.is_none() { m.sha256 = item.get("sha256").and_then(Value::as_str).map(str::to_string); }
            m.official = true;
            let has_zip = self.bundled_package_path(&m.id).is_some();
            let (inst, en, inst_v, upd) = match installed.get(&m.id) {
                Some((e, v)) => (true, *e, Some(v.clone()), is_newer_semver(v, &m.version)),
                None => (false, false, None, false),
            };
            Some(OfficialCatalogEntry {
                manifest: m, download_url: du, bundled: is_bundled || has_zip, installed: inst, enabled: en,
                installed_version: inst_v, update_available: upd,
                downloads: item.get("downloads").and_then(Value::as_u64).unwrap_or(0),
                package_size: item.get("packageSize").and_then(Value::as_u64).unwrap_or(0),
                updated_at: item.get("updatedAt").and_then(Value::as_str).map(str::to_string),
                featured: item.get("featured").and_then(Value::as_bool).unwrap_or(false),
            })
        }).collect()
    }

    fn load_catalog_cache(&self, url: &str) -> Option<Value> {
        let val: Value = serde_json::from_str(&fs::read_to_string(self.plugins_dir.join("catalog-cache.json")).ok()?).ok()?;
        match val.get("catalogUrl").and_then(Value::as_str) {
            Some(cu) => (cu == url).then(|| val.get("payload").cloned()).flatten(),
            None => (url == default_marketplace_url()).then_some(val),
        }
    }

    fn load_bundled_catalog_value(&self) -> Option<Value> {
        let dir = self.current_bundled_dir()?;
        if let Some(v) = self.bundled_catalog_cache.read().ok().and_then(|c| c.as_ref().filter(|(d, _)| d == &dir).map(|(_, v)| v.clone())) { return Some(v); }
        let val: Value = serde_json::from_str(&fs::read_to_string(dir.join("catalog.json")).ok()?).ok()?;
        if let Ok(mut c) = self.bundled_catalog_cache.write() { *c = Some((dir, val.clone())); }
        Some(val)
    }

    fn merge_bundled_and_remote(&self, mut remote: Vec<OfficialCatalogEntry>, bundled_val: Option<&Value>, installed: &HashMap<String, (bool, String)>) -> Vec<OfficialCatalogEntry> {
        let bundled = bundled_val.map(|v| self.parse_catalog_value_with_installed(v, true, installed)).unwrap_or_default();
        if bundled.is_empty() { return remote; }
        if remote.is_empty() { return bundled; }
        let mut by_id: HashMap<_, _> = bundled.into_iter().map(|e| (e.manifest.id.clone(), e)).collect();
        let mut out = Vec::with_capacity(remote.len().max(by_id.len()));
        for mut r in remote.drain(..) {
            if let Some(b) = by_id.remove(&r.manifest.id) {
                if is_newer_semver(&r.manifest.version, &b.manifest.version) {
                    let mut newer = b; newer.downloads = r.downloads; out.push(newer);
                } else {
                    r.bundled = b.bundled && !is_newer_semver(&b.manifest.version, &r.manifest.version);
                    if r.manifest.preview_image.is_none() { r.manifest.preview_image = b.manifest.preview_image; }
                    if r.manifest.tagline.is_none() { r.manifest.tagline = b.manifest.tagline; }
                    out.push(r);
                }
            } else { out.push(r); }
        }
        let mut rem: Vec<_> = by_id.into_values().collect();
        rem.sort_by(|a, b| a.manifest.name.cmp(&b.manifest.name));
        out.extend(rem);
        out
    }

    fn merged_entries_for_remote(&self, val: &Value) -> Vec<OfficialCatalogEntry> {
        let inst = self.installed_versions_map();
        let bval = self.load_bundled_catalog_value();
        self.merge_bundled_and_remote(self.parse_catalog_value_with_installed(val, false, &inst), bval.as_ref(), &inst)
    }

    pub fn get_cached_or_bundled_catalog(&self) -> OfficialCatalogResponse {
        let catalog_url = self.effective_catalog_url();
        let inst = self.installed_versions_map();
        let cached = self.load_catalog_cache(&catalog_url).map(|v| self.parse_catalog_value_with_installed(&v, false, &inst)).unwrap_or_default();
        let bval = self.load_bundled_catalog_value();
        let has_b = bval.is_some();
        let entries = self.merge_bundled_and_remote(cached, bval.as_ref(), &inst);
        let source = if has_b { "bundled" } else if !entries.is_empty() { "cache" } else { "offline" };
        OfficialCatalogResponse { entries, source: source.into(), catalog_url, error: None }
    }

    pub async fn sync_official_catalog(&self, client: &Client, force: bool) -> OfficialCatalogResponse {
        let catalog_url = self.effective_catalog_url();
        let cached_etag = if let Ok(g) = self.remote_cache.read() {
            if let Some((ref cu, at, ref etag, ref val)) = *g {
                if cu == &catalog_url {
                    if !force && at.elapsed() < Duration::from_secs(CATALOG_CACHE_TTL_SECS) {
                        return OfficialCatalogResponse { entries: self.merged_entries_for_remote(val), source: "live".into(), catalog_url, error: None };
                    }
                    etag.clone()
                } else { None }
            } else { None }
        } else { None };

        let fallback = |err: String, url: String| {
            let inst = self.installed_versions_map();
            let cached = self.load_catalog_cache(&url).map(|v| self.parse_catalog_value_with_installed(&v, false, &inst)).unwrap_or_default();
            let bval = self.load_bundled_catalog_value();
            let has_b = bval.is_some();
            let entries = self.merge_bundled_and_remote(cached, bval.as_ref(), &inst);
            if !entries.is_empty() {
                return OfficialCatalogResponse { entries, source: (if has_b { "bundled" } else { "cache" }).into(), catalog_url: url, error: (!has_b).then_some(err) };
            }
            OfficialCatalogResponse { entries: Vec::new(), source: "offline".into(), catalog_url: url, error: Some(err) }
        };
        let parsed = match self.validate_catalog_endpoint(&catalog_url) { Ok(u) => u, Err(e) => return fallback(e, catalog_url) };
        let mut req = client.get(parsed.as_str()).timeout(Duration::from_secs(8)).header("User-Agent", "Cadence/1.4");
        if let Some(ref et) = cached_etag { req = req.header(reqwest::header::IF_NONE_MATCH, et.as_str()); }
        let err_msg = match req.send().await {
            Ok(resp) if resp.status() == reqwest::StatusCode::NOT_MODIFIED => {
                if let Ok(mut g) = self.remote_cache.write() {
                    if let Some((ref cu, ref mut at, _, ref val)) = *g {
                        if cu == &catalog_url {
                            *at = Instant::now();
                            let val_c = val.clone(); drop(g);
                            return OfficialCatalogResponse { entries: self.merged_entries_for_remote(&val_c), source: "live".into(), catalog_url, error: None };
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
                            let entries = self.merged_entries_for_remote(&val);
                            if let Ok(wrapped) = serde_json::to_vec(&json!({ "catalogUrl": &catalog_url, "payload": &val })) {
                                let _ = write_atomic_bytes(&self.plugins_dir.join("catalog-cache.json"), &wrapped);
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

    pub async fn get_official_catalog(&self, client: &Client) -> OfficialCatalogResponse { self.sync_official_catalog(client, true).await }

    pub async fn install_official(&self, client: &Client, plugin_id: &str, approved_permissions: Vec<String>) -> Result<InstalledPluginRecord, String> {
        validate_plugin_id(plugin_id)?;
        let catalog_url = self.effective_catalog_url();
        let mut entry_opt = self.remote_cache.read().ok().and_then(|g| {
            let (cu, at, _, val) = g.as_ref()?;
            (cu == &catalog_url && at.elapsed() < Duration::from_secs(CATALOG_CACHE_TTL_SECS))
                .then(|| self.merged_entries_for_remote(val).into_iter().find(|e| e.manifest.id == plugin_id)).flatten()
        });
        if entry_opt.is_none() { entry_opt = self.get_cached_or_bundled_catalog().entries.into_iter().find(|e| e.manifest.id == plugin_id); }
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
        if entry.bundled {
            if let Some(bytes) = self.bundled_package_path(plugin_id).and_then(|p| fs::read(p).ok()) {
                if entry.manifest.sha256.as_deref().map(str::trim).filter(|s| s.len() == 64).map(|sha| sha256_hex(&bytes).eq_ignore_ascii_case(sha)).unwrap_or(false) {
                    return self.install_package_bytes(&bytes, "official", approved_permissions);
                }
            }
        }
        let parsed = self.validate_catalog_endpoint(entry.download_url.as_deref().ok_or("Marketplace entry missing downloadUrl.")?)?;
        let expected_sha = entry.manifest.sha256.as_deref().map(str::trim).filter(|s| s.len() == 64)
            .ok_or_else(|| format!("Marketplace entry '{plugin_id}' is missing a valid SHA-256 checksum."))?;
        let resp = client.get(parsed.as_str()).timeout(Duration::from_secs(25)).header("User-Agent", "Cadence/1.4")
            .send().await.map_err(|e| format!("Failed downloading official plugin package: {e}"))?;
        if !self.allow_loopback_catalog.load(Ordering::SeqCst) && !is_response_public_ip(&resp) { return Err("Plugin package host resolved to a non-public IP address.".into()); }
        if !resp.status().is_success() { return Err(format!("Plugin download returned HTTP {}", resp.status().as_u16())); }
        let bytes = crate::http_util::read_body_capped(resp, MAX_ZIP_TOTAL_BYTES, Duration::from_secs(25)).await
            .map_err(|e| if e.contains("size limit") { "Downloaded plugin package exceeds 25 MiB limit.".into() } else { format!("Failed reading plugin package: {e}") })?;
        if !sha256_hex(&bytes).eq_ignore_ascii_case(expected_sha) { return Err("SHA-256 integrity mismatch for downloaded official plugin package.".into()); }
        self.install_package_bytes(&bytes, "official", approved_permissions)
    }

    fn verify_folder_assets(canon: &Path, m: &PluginManifest) -> Result<(), String> {
        let check = |rel_s: &str, label: &str| -> Result<(), String> {
            let c = fs::canonicalize(canon.join(validate_relative_subpath(rel_s)?)).map_err(|_| format!("{label} '{rel_s}' missing in folder."))?;
            if !c.starts_with(canon) || !c.is_file() { return Err(format!("{label} escapes plugin folder.")); }
            Ok(())
        };
        if let Some(e) = m.entry.as_deref().filter(|s| !s.trim().is_empty()) { check(e, "Plugin entry script")?; }
        for a in &m.contributions.apps { check(&a.entry_html, &format!("Plugin app '{}' entryHtml", a.id))?; }
        for w in &m.contributions.widgets { check(&w.entry_html, &format!("Plugin widget '{}' entryHtml", w.id))?; }
        for s in &m.contributions.ui_skins { if let Some(cf) = s.css_file.as_deref().map(str::trim).filter(|s| !s.is_empty()) { check(cf, &format!("Plugin UI skin '{}' cssFile", s.id))?; } }
        Ok(())
    }

    fn needs_archive_bundle(m: &PluginManifest) -> bool {
        m.entry.as_deref().map(|s| !s.trim().is_empty()).unwrap_or(false)
            || !m.contributions.apps.is_empty() || !m.contributions.widgets.is_empty()
            || m.contributions.ui_skins.iter().any(|s| s.css_file.as_deref().map(|c| !c.trim().is_empty()).unwrap_or(false))
    }

    fn parse_inline_json_manifest(bytes: &[u8]) -> Result<PluginManifest, String> {
        let m: PluginManifest = serde_json::from_slice(bytes).map_err(|e| format!("Invalid plugin JSON manifest: {e}"))?;
        validate_manifest(&m)?;
        if Self::needs_archive_bundle(&m) { return Err("Scripted, interactive app, widget, or CSS-file plugins must be packaged as a .cadence-plugin (.zip) archive or folder.".into()); }
        Ok(m)
    }

    pub fn inspect_package_bytes(&self, bytes: &[u8]) -> Result<PluginManifest, String> {
        if bytes.is_empty() || bytes.len() > MAX_ZIP_TOTAL_BYTES { return Err("Plugin package must be between 1 byte and 25 MiB.".into()); }
        if bytes.iter().find(|b| !b.is_ascii_whitespace()) == Some(&b'{') { return Self::parse_inline_json_manifest(bytes); }
        let dir = self.plugins_dir.join(format!(".inspect-{}", random_hex_128()));
        let res = (|| { extract_zip_package(bytes, &dir)?; let c = fs::canonicalize(&dir).map_err(|e| format!("Failed resolving inspect dir: {e}"))?; let m = self.read_manifest_at(&c)?; Self::verify_folder_assets(&c, &m)?; Ok(m) })();
        let _ = fs::remove_dir_all(&dir);
        res
    }

    pub fn inspect_local_folder(&self, folder_path: &str) -> Result<PluginManifest, String> {
        let dir = PathBuf::from(folder_path.trim());
        if !dir.is_dir() { return Err("Selected plugin folder does not exist.".into()); }
        let c = fs::canonicalize(&dir).map_err(|e| format!("Could not resolve plugin folder: {e}"))?;
        let m = self.read_manifest_at(&c)?; Self::verify_folder_assets(&c, &m)?;
        Ok(m)
    }

    pub fn install_package_bytes(&self, bytes: &[u8], source: &str, approved: Vec<String>) -> Result<InstalledPluginRecord, String> {
        if bytes.is_empty() || bytes.len() > MAX_ZIP_TOTAL_BYTES { return Err("Plugin package must be between 1 byte and 25 MiB.".into()); }
        if bytes.iter().find(|b| !b.is_ascii_whitespace()) == Some(&b'{') {
            let m = Self::parse_inline_json_manifest(bytes)?;
            let target = self.plugins_dir.join(&m.id);
            fs::create_dir_all(&target).map_err(|e| format!("Failed creating plugin folder: {e}"))?;
            fs::write(target.join("cadence-plugin.json"), bytes).map_err(|e| format!("Failed writing plugin manifest: {e}"))?;
            return self.register_installed_dir(m, source.into(), target, approved);
        }
        let stage = self.plugins_dir.join(format!(".stage-{}", random_hex_128()));
        let m = match (|| { extract_zip_package(bytes, &stage)?; let c = fs::canonicalize(&stage).map_err(|e| format!("Failed resolving stage dir: {e}"))?; let m = self.read_manifest_at(&c)?; Self::verify_folder_assets(&c, &m)?; Ok::<_, String>(m) })() {
            Ok(m) => m, Err(e) => { let _ = fs::remove_dir_all(&stage); return Err(e); }
        };
        let target = self.plugins_dir.join(&m.id);
        let backup = target.exists().then(|| self.plugins_dir.join(format!(".backup-{}-{}", m.id, random_hex_128())));
        if let Some(ref bak) = backup {
            if let Err(e) = fs::rename(&target, bak) { let _ = fs::remove_dir_all(&stage); return Err(format!("Failed preparing plugin update (files may be in use): {e}")); }
        }
        if let Err(e) = fs::rename(&stage, &target) {
            if let Some(ref bak) = backup { let _ = fs::rename(bak, &target); }
            let _ = fs::remove_dir_all(&stage);
            return Err(format!("Failed moving plugin into place: {e}"));
        }
        match self.register_installed_dir(m, source.into(), target.clone(), approved) {
            Ok(rec) => { if let Some(bak) = backup { let _ = fs::remove_dir_all(&bak); } Ok(rec) }
            Err(e) => { let _ = fs::remove_dir_all(&target); if let Some(bak) = backup { let _ = fs::rename(bak, &target); } Err(e) }
        }
    }

    pub fn install_from_local_folder(&self, folder_path: &str, approved: Vec<String>) -> Result<InstalledPluginRecord, String> {
        let dir = PathBuf::from(folder_path.trim());
        if !dir.is_dir() { return Err("Selected plugin folder does not exist.".into()); }
        let canon = fs::canonicalize(&dir).map_err(|e| format!("Could not resolve plugin folder: {e}"))?;
        let m = self.read_manifest_at(&canon)?; Self::verify_folder_assets(&canon, &m)?;
        self.register_installed_dir(m, "local-folder".into(), canon, approved)
    }

    fn filter_approved_perms(m: &PluginManifest, approved: Vec<String>) -> Vec<String> {
        let declared: HashSet<&str> = m.permissions.iter().map(String::as_str).collect();
        let mut seen = HashSet::new();
        approved.into_iter().filter(|p| VALID_PERMISSIONS.contains(&p.as_str()) && declared.contains(p.as_str()) && seen.insert(p.clone())).collect()
    }

    fn register_installed_dir(&self, manifest: PluginManifest, source: String, dir: PathBuf, approved: Vec<String>) -> Result<InstalledPluginRecord, String> {
        let mut settings: HashMap<String, Value> = manifest.settings_schema.iter().map(|f| (f.key.clone(), f.default.clone())).collect();
        let effective = Self::filter_approved_perms(&manifest, approved);
        let runtime_settings = {
            let mut g = self.registry.write().map_err(|_| "Plugin lock poisoned")?;
            if let Some(prev) = g.installed.get(&manifest.id) { settings.extend(self.decrypt_settings_for_runtime(&manifest, &prev.settings)); }
            let disk = self.encrypt_settings_for_disk(&manifest, &settings)?;
            g.installed.insert(manifest.id.clone(), InstalledMeta { enabled: true, source: source.clone(), install_path: dir.to_string_lossy().into(), approved_permissions: effective.clone(), settings: disk });
            self.save_registry(&g)?;
            settings
        };
        self.invalidate_manifest_cache(&dir);
        if manifest.id == "cadence.local-library" { self.invalidate_local_library_cache(); }
        let entry_source = manifest.entry.as_deref().filter(|s| !s.trim().is_empty()).and_then(|e| validate_relative_subpath(e).ok()).and_then(|r| fs::read_to_string(dir.join(r)).ok());
        Ok(InstalledPluginRecord { manifest, enabled: true, source, install_path: dir.to_string_lossy().into(), approved_permissions: effective, settings: runtime_settings, entry_source, error: None })
    }

    fn reset_local_index(&self, remove_disk: bool) {
        if let Ok(mut idx) = self.local_track_index.write() { idx.clear(); }
        self.invalidate_local_library_cache();
        if remove_disk { let _ = fs::remove_file(self.local_index_path()); }
    }

    pub fn uninstall(&self, plugin_id: &str) -> Result<(), String> {
        validate_plugin_id(plugin_id)?;
        let removed = { let mut g = self.registry.write().map_err(|_| "Plugin lock poisoned")?; let m = g.installed.remove(plugin_id); self.save_registry(&g)?; m };
        if let Some(ref meta) = removed { self.invalidate_manifest_cache(Path::new(&meta.install_path)); }
        if removed.filter(|m| m.source != "local-folder").is_some() {
            let managed = self.plugins_dir.join(plugin_id);
            if managed.starts_with(&self.plugins_dir) && managed.exists() { let _ = fs::remove_dir_all(&managed); }
        }
        let sd = self.plugins_dir.join(".storage");
        let _ = fs::remove_file(sd.join(format!("{plugin_id}.json")));
        let _ = fs::remove_file(sd.join(format!("{plugin_id}.json.tmp")));
        if plugin_id == "cadence.local-library" { self.reset_local_index(true); }
        Ok(())
    }

    pub fn set_enabled(&self, plugin_id: &str, enabled: bool) -> Result<(), String> {
        validate_plugin_id(plugin_id)?;
        let mut g = self.registry.write().map_err(|_| "Plugin lock poisoned")?;
        g.installed.get_mut(plugin_id).ok_or_else(|| format!("Plugin '{plugin_id}' is not installed."))?.enabled = enabled;
        self.save_registry(&g)?;
        if plugin_id == "cadence.local-library" && !enabled { self.reset_local_index(false); }
        Ok(())
    }

    pub fn update_settings(&self, plugin_id: &str, settings: HashMap<String, Value>) -> Result<(), String> {
        validate_plugin_id(plugin_id)?;
        let mut g = self.registry.write().map_err(|_| "Plugin lock poisoned")?;
        let meta = g.installed.get_mut(plugin_id).ok_or_else(|| format!("Plugin '{plugin_id}' is not installed."))?;
        let manifest = self.read_manifest_at(Path::new(&meta.install_path))?;
        meta.settings = self.encrypt_settings_for_disk(&manifest, &settings)?;
        self.save_registry(&g)?;
        if plugin_id == "cadence.local-library" { self.reset_local_index(true); }
        Ok(())
    }

    pub fn update_approved_permissions(&self, plugin_id: &str, approved: Vec<String>) -> Result<Vec<String>, String> {
        validate_plugin_id(plugin_id)?;
        let mut g = self.registry.write().map_err(|_| "Plugin lock poisoned")?;
        let meta = g.installed.get_mut(plugin_id).ok_or_else(|| format!("Plugin '{plugin_id}' is not installed."))?;
        let manifest = self.read_manifest_at(Path::new(&meta.install_path))?;
        let effective = Self::filter_approved_perms(&manifest, approved);
        meta.approved_permissions = effective.clone();
        self.save_registry(&g)?;
        Ok(effective)
    }

    pub fn read_plugin_skin_css(&self, plugin_id: &str, css_rel_path: &str) -> Result<String, String> {
        let rel = validate_relative_subpath(css_rel_path)?;
        if !rel.extension().and_then(|e| e.to_str()).map(|e| e.eq_ignore_ascii_case("css")).unwrap_or(false) { return Err("Skin stylesheet must be a .css file.".into()); }
        let (m, meta) = self.load_enabled_plugin(plugin_id)?;
        if !Self::has_effective_perm(&m, &meta, "ui:customize") { return Err(format!("Plugin '{plugin_id}' lacks 'ui:customize' permission.")); }
        let root = fs::canonicalize(&meta.install_path).map_err(|_| "Plugin install directory unavailable.")?;
        let file = fs::canonicalize(root.join(&rel)).map_err(|_| "Skin stylesheet not found.")?;
        if !file.starts_with(&root) || !file.is_file() { return Err("Skin stylesheet path traversal rejected.".into()); }
        if fs::metadata(&file).map_err(|e| format!("Could not read stylesheet metadata: {e}"))?.len() as usize > MAX_PLUGIN_CSS_BYTES { return Err("Skin stylesheet exceeds 256 KiB cap.".into()); }
        fs::read_to_string(&file).map_err(|e| format!("Failed reading skin stylesheet: {e}"))
    }

    fn require_storage_perm(&self, plugin_id: &str) -> Result<(), String> {
        let (m, meta) = self.load_enabled_plugin(plugin_id)?;
        if !Self::has_effective_perm(&m, &meta, "storage") { return Err(format!("Plugin '{plugin_id}' lacks 'storage' permission.")); }
        Ok(())
    }

    pub fn get_plugin_storage(&self, plugin_id: &str) -> Result<Value, String> {
        self.require_storage_perm(plugin_id)?;
        Ok(fs::read_to_string(self.plugins_dir.join(".storage").join(format!("{plugin_id}.json"))).ok().and_then(|r| serde_json::from_str(&r).ok()).unwrap_or_else(|| json!({})))
    }

    pub fn set_plugin_storage(&self, plugin_id: &str, data: Value) -> Result<(), String> {
        self.require_storage_perm(plugin_id)?;
        let bytes = serde_json::to_vec(&data).map_err(|e| format!("Failed serializing plugin storage: {e}"))?;
        if bytes.len() > MAX_PLUGIN_STORAGE_BYTES { return Err("Plugin storage exceeds 512 KiB limit.".into()); }
        let _io = self.storage_io_lock.lock().unwrap_or_else(|e| e.into_inner());
        write_atomic_bytes(&self.plugins_dir.join(".storage").join(format!("{plugin_id}.json")), &bytes)
    }

    pub fn resolve_plugin_app_file(&self, plugin_id: &str, rel_path: &str) -> Result<(PathBuf, bool), String> {
        let rel = validate_relative_subpath(rel_path)?;
        let (m, meta) = self.load_enabled_plugin(plugin_id)?;
        if !["ui:app", "ui:widget", "ui:customize"].iter().any(|p| Self::has_effective_perm(&m, &meta, p)) {
            return Err(format!("Plugin '{plugin_id}' lacks 'ui:app', 'ui:widget', or 'ui:customize' permission."));
        }
        let root = fs::canonicalize(&meta.install_path).map_err(|_| "Plugin install directory unavailable.")?;
        let file = fs::canonicalize(root.join(&rel)).map_err(|_| "Requested plugin asset not found.")?;
        if !file.starts_with(&root) || !file.is_file() { return Err("Plugin asset path traversal rejected.".into()); }
        Ok((file, Self::has_effective_perm(&m, &meta, "ui:embed-video")))
    }

    pub fn resolve_preview_file(&self, plugin_id: &str, rel_path: &str) -> Result<PathBuf, String> {
        validate_plugin_id(plugin_id)?;
        let rel = validate_relative_subpath(rel_path)?;
        let ext = rel.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
        if !matches!(ext.as_str(), "webp" | "png" | "jpg" | "jpeg" | "avif" | "svg") { return Err("Preview endpoint only serves image assets.".into()); }
        let try_root = |dir: &Path| -> Option<PathBuf> {
            let root = fs::canonicalize(dir).ok()?;
            let file = fs::canonicalize(root.join(&rel)).ok()?;
            (file.starts_with(&root) && file.is_file()).then_some(file)
        };
        if let Some(p) = self.registry.read().ok().and_then(|g| g.installed.get(plugin_id).and_then(|m| try_root(Path::new(&m.install_path)))) { return Ok(p); }
        if let Some(p) = self.current_bundled_dir().and_then(|b| try_root(&b.join("previews").join(plugin_id))) { return Ok(p); }
        Err("Plugin preview image not found.".into())
    }

    pub fn export_sync_entries(&self) -> Vec<PluginStateEntry> {
        self.list_installed().into_iter().filter(|p| p.manifest.official).map(|p| {
            let skip: HashSet<&str> = p.manifest.settings_schema.iter().filter(|f| f.secret || f.field_type == "folder").map(|f| f.key.as_str()).collect();
            PluginStateEntry { id: p.manifest.id, enabled: p.enabled, approved_permissions: p.approved_permissions, settings: p.settings.into_iter().filter(|(k, _)| !skip.contains(k.as_str())).collect() }
        }).collect()
    }

    pub fn validate_plugin_stream_registration(&self, plugin_id: &str, raw_url: &str) -> Result<bool, String> {
        let parsed = Url::parse(raw_url.trim()).map_err(|_| "Plugin stream URL must be a valid http:// or https:// URL.")?;
        if !matches!(parsed.scheme(), "http" | "https") { return Err("Plugin stream URL must use http:// or https://.".into()); }
        let host = parsed.host_str().ok_or("Missing hostname in plugin stream URL.")?.to_ascii_lowercase();
        let (m, meta) = self.load_enabled_plugin(plugin_id)?;
        if !Self::has_effective_perm(&m, &meta, "provider:stream") { return Err(format!("Plugin '{plugin_id}' lacks approved 'provider:stream' permission.")); }
        let allow_local = Self::has_effective_perm(&m, &meta, "network:local");
        if is_private_or_local_host(&host) && !allow_local { return Err(format!("Plugin '{plugin_id}' blocked from private/local stream host '{host}' (missing network:local approval).")); }
        if !self.plugin_allowed_hosts(&m, &meta).iter().any(|pat| host_matches_pattern(&host, pat)) { return Err(format!("Stream host '{host}' is not in plugin '{plugin_id}' allowedHosts.")); }
        Ok(allow_local)
    }

    fn check_plugin_http_rate_limit(&self, plugin_id: &str) -> Result<(), String> {
        let mut map = self.http_rate.lock().map_err(|_| "Plugin rate limiter lock poisoned")?;
        let now = Instant::now();
        let q = map.entry(plugin_id.into()).or_default();
        while q.front().map(|&f| now.duration_since(f) >= Duration::from_secs(60)).unwrap_or(false) { q.pop_front(); }
        if q.len() >= MAX_PLUGIN_HTTP_REQ_PER_MIN { return Err(format!("Plugin '{plugin_id}' exceeded HTTP rate limit ({MAX_PLUGIN_HTTP_REQ_PER_MIN} req/min).")); }
        q.push_back(now);
        Ok(())
    }

    pub async fn http_fetch(&self, _client: &Client, plugin_id: &str, req: PluginHttpRequest) -> Result<PluginHttpResponse, String> {
        let (m, meta) = self.load_enabled_plugin(plugin_id)?;
        if !Self::has_effective_perm(&m, &meta, "network") { return Err(format!("Plugin '{plugin_id}' lacks 'network' permission.")); }
        self.check_plugin_http_rate_limit(plugin_id)?;
        let (allow_local, allowed_hosts) = (Self::has_effective_perm(&m, &meta, "network:local"), self.plugin_allowed_hosts(&m, &meta));
        let mut method = match req.method.as_deref().unwrap_or("GET").to_ascii_uppercase().as_str() {
            "GET" => reqwest::Method::GET, "POST" => reqwest::Method::POST, "PUT" => reqwest::Method::PUT,
            "DELETE" => reqwest::Method::DELETE, "HEAD" => reqwest::Method::HEAD,
            other => return Err(format!("Unsupported plugin HTTP method: {other}")),
        };
        let req_timeout = Duration::from_millis(req.timeout_ms.unwrap_or(DEFAULT_PLUGIN_HTTP_TIMEOUT_MS).clamp(1_000, MAX_PLUGIN_HTTP_TIMEOUT_MS));
        let mut headers = Vec::new();
        if let Some(hdrs) = req.headers {
            if hdrs.len() > MAX_PLUGIN_HTTP_HEADERS { return Err(format!("Plugin HTTP request exceeds {MAX_PLUGIN_HTTP_HEADERS} header cap.")); }
            for (k, v) in hdrs {
                let (kt, kl) = (k.trim(), k.trim().to_ascii_lowercase());
                if kt.is_empty() || kt.len() > MAX_PLUGIN_HTTP_HEADER_NAME_LEN || v.len() > MAX_PLUGIN_HTTP_HEADER_VAL_LEN
                    || kt.contains(['\r', '\n', '\0']) || v.contains(['\r', '\n', '\0'])
                    || matches!(kl.as_str(), "host" | "cookie" | "origin" | "referer" | "proxy-authorization" | "x-forwarded-for" | "x-real-ip" | "cf-connecting-ip" | "connection" | "transfer-encoding" | "content-length" | "upgrade" | "te")
                { continue; }
                headers.push((kt.to_string(), v));
            }
        }
        if req.body.as_ref().map(|b| b.len() > MAX_PLUGIN_HTTP_BODY_BYTES).unwrap_or(false) { return Err("Plugin HTTP request body exceeds 5 MiB limit.".into()); }
        let mut cur_url = Url::parse(req.url.trim()).map_err(|_| "Invalid plugin request URL.")?;
        let (init_origin, mut body_bytes, mut final_resp) = (cur_url.origin(), req.body.map(axum::body::Bytes::from), None);

        for hop in 0..=MAX_PLUGIN_HTTP_REDIRECTS {
            if !matches!(cur_url.scheme(), "http" | "https") { return Err("Plugin HTTP requests must use http:// or https://.".into()); }
            let host = cur_url.host_str().ok_or("Missing hostname in plugin URL.")?.to_ascii_lowercase();
            if !allowed_hosts.iter().any(|p| host_matches_pattern(&host, p)) { return Err(format!("Host '{host}' is not in plugin '{plugin_id}' allowedHosts.")); }
            if !allow_local {
                validate_public_http_url_dns(cur_url.as_str()).await.map_err(|_| format!("Plugin '{plugin_id}' blocked from private/local host '{host}' (missing network:local approval)."))?;
            }
            let mut b = self.no_redirect_client.request(method.clone(), cur_url.as_str()).timeout(req_timeout).header("User-Agent", crate::providers::UA_WEB);
            for (k, v) in &headers { if cur_url.origin() == init_origin || !k.eq_ignore_ascii_case("authorization") { b = b.header(k.as_str(), v.as_str()); } }
            if let Some(ref payload) = body_bytes { b = b.body(payload.clone()); }
            let resp = b.send().await.map_err(|e| format!("Plugin HTTP request failed: {e}"))?;
            if !allow_local && resp.remote_addr().map(|r| is_private_or_local_ip(r.ip())).unwrap_or(false) { return Err("Plugin HTTP connection to private IP blocked.".into()); }
            let code = resp.status().as_u16();
            if matches!(code, 301 | 302 | 303 | 307 | 308) {
                if hop == MAX_PLUGIN_HTTP_REDIRECTS { return Err("Plugin HTTP request exceeded maximum redirects.".into()); }
                let Some(loc) = resp.headers().get(reqwest::header::LOCATION).and_then(|v| v.to_str().ok()) else { final_resp = Some(resp); break; };
                cur_url = cur_url.join(loc.trim()).map_err(|_| "Invalid redirect Location URL.")?;
                if matches!(code, 301 | 302 | 303) && method == reqwest::Method::POST { method = reqwest::Method::GET; body_bytes = None; }
                continue;
            }
            final_resp = Some(resp); break;
        }
        let resp = final_resp.ok_or("Plugin HTTP request produced no response.")?;
        let status = resp.status().as_u16();
        let content_type = resp.headers().get(reqwest::header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).unwrap_or("text/plain").into();
        let out = crate::http_util::read_body_capped(resp, MAX_PLUGIN_HTTP_BODY_BYTES, Duration::from_millis(MAX_PLUGIN_HTTP_TIMEOUT_MS)).await
            .map_err(|e| if e.contains("size limit") { "Plugin HTTP response exceeds 5 MiB cap.".into() } else { format!("Failed reading plugin HTTP response: {e}") })?;
        Ok(PluginHttpResponse { status, content_type, body: String::from_utf8_lossy(&out).into_owned() })
    }

    pub fn scan_local_library(&self, query: Option<&str>) -> Result<Vec<Track>, String> {
        let (m, meta) = match self.load_enabled_plugin("cadence.local-library") {
            Ok(p) => p, Err(e) if e.contains("disabled") => return Ok(Vec::new()), Err(e) => return Err(e),
        };
        if !Self::has_effective_perm(&m, &meta, "local-folders") { return Err("Local Music Library plugin lacks approved 'local-folders' permission.".into()); }
        let folder_raw = meta.settings.get("folderPath").and_then(Value::as_str).unwrap_or("").trim().to_string();
        if folder_raw.is_empty() { return Ok(Vec::new()); }
        let (recursive, read_tags) = (meta.settings.get("recursive").and_then(Value::as_bool).unwrap_or(true), meta.settings.get("readEmbeddedTags").and_then(Value::as_bool).unwrap_or(true));
        let root = fs::canonicalize(&folder_raw).map_err(|e| format!("Configured music folder not accessible: {e}"))?;
        if !root.is_dir() { return Err("Configured music folder path is not a directory.".into()); }
        let q_low = crate::text_util::fold_diacritics_lower(query.unwrap_or("").trim());
        let tokens: Vec<&str> = if q_low.is_empty() { Vec::new() } else { q_low.split_whitespace().collect() };

        let prev_cache = self.local_library_cache.read().ok().and_then(|g| g.clone());
        if let Some(c) = prev_cache.as_ref().filter(|c| c.root == root && c.recursive == recursive && c.read_tags == read_tags
            && c.scanned_at.elapsed() < Duration::from_secs(LOCAL_LIBRARY_FAST_TTL_SECS)
            && c.dir_mtimes.iter().all(|(d, mt)| fs::metadata(d).and_then(|m| m.modified()).ok() == *mt))
        { return Ok(filter_local_tracks(&c.sorted_tracks, &tokens)); }

        let persisted;
        let prev_map = if let Some(c) = prev_cache.as_ref().filter(|c| c.root == root && c.read_tags == read_tags) { &c.entries }
            else { persisted = self.load_persisted_local_entries(&root, read_tags); &persisted };

        let (mut files, mut dir_mtimes) = (Vec::with_capacity(prev_map.len().max(64)), Vec::with_capacity(16));
        collect_audio_files(&root, recursive, &mut files, &mut dir_mtimes, MAX_LOCAL_SCAN_TRACKS, 0);
        let (mut new_entries, mut new_index, mut sorted_tracks, mut scratch) = (HashMap::with_capacity(files.len()), HashMap::with_capacity(files.len()), Vec::with_capacity(files.len()), Vec::with_capacity(8192));
        let mut changed = prev_map.len() != files.len();

        for (path, mtime, file_len, ext, mime) in files {
            if let Some(prev) = prev_map.get(&path).filter(|p| p.mtime == mtime && p.file_len == file_len && p.mtime.is_some()) {
                new_index.insert(prev.track.source_id.clone(), (prev.canonical_path.clone(), prev.mime.into()));
                sorted_tracks.push((prev.track.clone(), prev.hay.clone()));
                new_entries.insert(path, prev.clone());
                continue;
            }
            changed = true;
            let Some(canon) = fs::canonicalize(&path).ok().filter(|c| c.starts_with(&root)) else { continue; };
            let key = sha256_hex(canon.to_string_lossy().as_bytes())[..16].to_string();
            let stem = canon.file_stem().and_then(|s| s.to_str()).unwrap_or("Unknown Track").trim();
            let (mut artist, mut title) = parse_local_filename(stem, canon.parent());
            let mut album = canon.parent().and_then(|p| p.file_name()).and_then(|n| n.to_str()).unwrap_or("Local Library").to_string();
            let mut duration_ms = 0u64;
            if read_tags {
                if let Some(tags) = read_local_audio_tags(&canon, ext, file_len, &mut scratch) {
                    if let Some(t) = tags.title { title = t; }
                    if let Some(a) = tags.artist { artist = a; }
                    if let Some(al) = tags.album { album = al; }
                    duration_ms = tags.duration_ms;
                }
            }
            let hay = crate::text_util::fold_diacritics_lower(&format!("{title} {artist} {album}"));
            let track = Track { id: format!("local:{key}"), title, artist, album, duration_ms, artwork_url: String::new(), provider: ProviderKind::Local, source_id: key.clone(), external_url: String::new(), played_at: None, platform: Some(ext.to_ascii_uppercase()) };
            new_index.insert(key, (canon.clone(), mime.into()));
            sorted_tracks.push((track.clone(), hay.clone()));
            new_entries.insert(path, CachedLocalTrack { mtime, file_len, canonical_path: canon, mime, track, hay });
        }
        sorted_tracks.sort_by_cached_key(|(t, _)| t.title.to_ascii_lowercase());
        let filtered = filter_local_tracks(&sorted_tracks, &tokens);
        if changed || !self.local_index_path().is_file() { self.save_persisted_local_index(&root, read_tags, &new_entries); }
        if let Ok(mut idx) = self.local_track_index.write() { *idx = new_index; }
        if let Ok(mut cg) = self.local_library_cache.write() {
            *cg = Some(Arc::new(LocalLibraryCache { root, dir_mtimes, recursive, read_tags, scanned_at: Instant::now(), entries: new_entries, sorted_tracks }));
        }
        Ok(filtered)
    }

    pub fn resolve_local_track(&self, source_id: &str) -> Result<ResolvedStream, String> {
        let (m, meta) = self.load_enabled_plugin("cadence.local-library")?;
        if !Self::has_effective_perm(&m, &meta, "local-folders") || !Self::has_effective_perm(&m, &meta, "provider:stream") {
            return Err("Local Music Library plugin lacks required folder/stream permissions.".into());
        }
        let folder_raw = meta.settings.get("folderPath").and_then(Value::as_str).unwrap_or("").trim();
        if folder_raw.is_empty() { return Err("Local Music Library folder is not configured.".into()); }
        let root = fs::canonicalize(folder_raw).map_err(|e| format!("Configured music folder not accessible: {e}"))?;
        if !root.is_dir() { return Err("Configured music folder path is not a directory.".into()); }
        let find = || self.local_track_index.read().ok().and_then(|g| g.get(source_id).cloned()).filter(|(p, _)| p.starts_with(&root));
        let (path, mime) = match find() {
            Some(p) => p,
            None => { let _ = self.scan_local_library(None)?; find().ok_or("Local file not found — verify your Local Music Library folder in Plugins.")? }
        };
        let canon = fs::canonicalize(&path).map_err(|_| "Local audio file was moved or deleted.")?;
        if !canon.starts_with(&root) || !canon.is_file() { return Err("Local audio file is outside the configured Local Music Library folder.".into()); }
        let ext = canon.extension().and_then(|e| e.to_str()).unwrap_or("AUDIO").to_ascii_uppercase();
        Ok(ResolvedStream {
            url: format!("local-file:{}", canon.to_string_lossy()), mime_type: mime, bitrate: 320_000, is_hls: false,
            quality_label: format!("Local · {ext} Direct"), user_agent: "Cadence/1.3".into(),
            referer: None, auth_header: None, provider: ProviderKind::Local, cached_at_epoch: epoch_now(), warmed_head: None,
        })
    }
}

fn filter_local_tracks(sorted: &[(Track, String)], tokens: &[&str]) -> Vec<Track> {
    if tokens.is_empty() { return sorted.iter().map(|(t, _)| t.clone()).collect(); }
    sorted.iter().filter(|(_, h)| tokens.iter().all(|tok| h.contains(*tok))).map(|(t, _)| t.clone()).collect()
}

fn collect_audio_files(dir: &Path, rec: bool, out: &mut Vec<(PathBuf, Option<SystemTime>, u64, &'static str, &'static str)>, dms: &mut Vec<(PathBuf, Option<SystemTime>)>, max: usize, depth: usize) {
    if out.len() >= max || depth > MAX_LOCAL_SCAN_DEPTH { return; }
    dms.push((dir.to_path_buf(), fs::metadata(dir).and_then(|m| m.modified()).ok()));
    let Ok(entries) = fs::read_dir(dir) else { return; };
    for e in entries.flatten() {
        if out.len() >= max { break; }
        let Ok(ft) = e.file_type() else { continue; };
        if ft.is_symlink() { continue; }
        let p = e.path();
        if ft.is_dir() { if rec && depth < MAX_LOCAL_SCAN_DEPTH { collect_audio_files(&p, true, out, dms, max, depth + 1); } }
        else if ft.is_file() {
            if let Some(&(ext, mime)) = p.extension().and_then(|s| s.to_str()).and_then(|r| AUDIO_EXTENSIONS.iter().find(|(x, _)| x.eq_ignore_ascii_case(r))) {
                let meta = e.metadata().ok();
                out.push((p, meta.as_ref().and_then(|m| m.modified().ok()), meta.as_ref().map(|m| m.len()).unwrap_or(0), ext, mime));
            }
        }
    }
}

#[derive(Default)]
struct LocalAudioTags { title: Option<String>, artist: Option<String>, album: Option<String>, duration_ms: u64 }

fn clean_tag(raw: &str) -> Option<String> {
    let s: String = raw.chars().filter(|c| !c.is_control()).collect();
    let t = s.trim(); (!t.is_empty()).then(|| t.chars().take(180).collect())
}

fn decode_id3_text(frame: &[u8]) -> Option<String> {
    let (&enc, body) = frame.split_first()?;
    let raw = match enc {
        0 => body.iter().take_while(|&&b| b != 0).map(|&b| b as char).collect(),
        1 | 2 => {
            let (le, sl) = match body.get(..2) { Some([0xff, 0xfe]) => (true, &body[2..]), Some([0xfe, 0xff]) => (false, &body[2..]), _ => (enc == 1, body) };
            let u16s: Vec<u16> = sl.chunks_exact(2).map(|c| if le { u16::from_le_bytes([c[0], c[1]]) } else { u16::from_be_bytes([c[0], c[1]]) }).take_while(|&u| u != 0).collect();
            String::from_utf16_lossy(&u16s)
        }
        3 => String::from_utf8_lossy(body.split(|&b| b == 0).next().unwrap_or(body)).into_owned(),
        _ => return None,
    };
    clean_tag(&raw)
}

fn read_up_to(f: &mut fs::File, buf: &mut Vec<u8>, target: usize) -> std::io::Result<()> {
    if target <= buf.len() { return Ok(()); }
    let mut filled = buf.len();
    buf.resize(target, 0);
    while filled < target {
        match f.read(&mut buf[filled..target]) {
            Ok(0) => break, Ok(n) => filled += n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) => { buf.truncate(filled); return Err(e); }
        }
    }
    buf.truncate(filled); Ok(())
}

fn syncsafe(b: &[u8]) -> usize { (((b[0] & 0x7f) as usize) << 21) | (((b[1] & 0x7f) as usize) << 14) | (((b[2] & 0x7f) as usize) << 7) | (b[3] & 0x7f) as usize }
fn be32(b: &[u8]) -> u32 { u32::from_be_bytes([b[0], b[1], b[2], b[3]]) }

fn parse_vorbis_comments(block: &[u8], tags: &mut LocalAudioTags) {
    if block.len() < 8 { return; }
    let mut p = 4usize.saturating_add(le32(block, 0) as usize);
    if p + 4 > block.len() { return; }
    let count = le32(block, p) as usize; p += 4;
    for _ in 0..count.min(64) {
        if p + 4 > block.len() { break; }
        let clen = le32(block, p) as usize; p += 4;
        if p + clen > block.len() { break; }
        if let Some((k, v)) = std::str::from_utf8(&block[p..p + clen]).ok().and_then(|kv| kv.split_once('=')) {
            if k.eq_ignore_ascii_case("TITLE") { tags.title = clean_tag(v); }
            else if k.eq_ignore_ascii_case("ARTIST") { tags.artist = clean_tag(v); }
            else if k.eq_ignore_ascii_case("ALBUM") { tags.album = clean_tag(v); }
        }
        p += clen;
    }
}

fn estimate_mp3_duration_ms(f: &mut fs::File, audio_start: u64, file_len: u64) -> u64 {
    if file_len <= audio_start + 4 || f.seek(SeekFrom::Start(audio_start)).is_err() { return 0; }
    let mut probe = Vec::with_capacity(8192);
    if read_up_to(f, &mut probe, 8192).is_err() || probe.len() < 4 { return 0; }
    const BR1: [u64; 16] = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
    const BR2: [u64; 16] = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];
    for i in 0..probe.len().saturating_sub(4) {
        if probe[i] != 0xff || (probe[i + 1] & 0xe0) != 0xe0 { continue; }
        let (ver, layer, br_i, sr_i) = ((probe[i + 1] >> 3) & 3, (probe[i + 1] >> 1) & 3, ((probe[i + 2] >> 4) & 15) as usize, ((probe[i + 2] >> 2) & 3) as usize);
        if ver == 1 || layer != 1 || br_i == 0 || br_i == 15 || sr_i == 3 { continue; }
        let br = if ver == 3 { BR1[br_i] } else { BR2[br_i] };
        let sr: u64 = match (ver, sr_i) { (3, 0) => 44_100, (3, 1) => 48_000, (3, 2) => 32_000, (2, 0) => 22_050, (2, 1) => 24_000, (2, 2) => 16_000, (0, 0) => 11_025, (0, 1) => 12_000, (0, 2) => 8_000, _ => continue };
        let mono = ((probe[i + 3] >> 6) & 3) == 3;
        let xoff = i + 4 + match (ver == 3, mono) { (true, false) => 32, (true, true) | (false, false) => 17, (false, true) => 9 };
        if xoff + 12 <= probe.len() && matches!(&probe[xoff..xoff + 4], b"Xing" | b"Info") && (be32(&probe[xoff + 4..]) & 1) != 0 {
            let frames = be32(&probe[xoff + 8..]) as u64;
            if frames > 0 { return frames.saturating_mul(if ver == 3 { 1152 } else { 576 }).saturating_mul(1000) / sr; }
        }
        return file_len.saturating_sub(audio_start + i as u64).saturating_mul(8) / br;
    }
    0
}

fn parse_mp4_moov(moov: &[u8], tags: &mut LocalAudioTags) {
    fn walk(buf: &[u8], tags: &mut LocalAudioTags, depth: usize) {
        if depth > 6 { return; }
        let mut pos = 0;
        while pos + 8 <= buf.len() {
            let s32 = be32(&buf[pos..]) as u64;
            let btype = &buf[pos + 4..pos + 8];
            let (hlen, bsz) = if s32 == 1 {
                if pos + 16 > buf.len() { break; }
                (16, u64::from_be_bytes(buf[pos + 8..pos + 16].try_into().unwrap()))
            } else { (8, s32) };
            let end = if bsz == 0 { buf.len() } else if bsz < hlen as u64 { break; } else { pos.saturating_add((bsz as usize).min(buf.len() - pos)) };
            if end < pos + hlen { break; }
            let body = &buf[pos + hlen..end];
            match btype {
                b"mvhd" => {
                    let (ts, dur) = if body.len() >= 20 && body[0] == 0 { (be32(&body[12..]) as u64, be32(&body[16..]) as u64) }
                        else if body.len() >= 32 && body[0] == 1 { (be32(&body[20..]) as u64, u64::from_be_bytes(body[24..32].try_into().unwrap())) }
                        else { (0, 0) };
                    if ts > 0 && dur > 0 { tags.duration_ms = dur.saturating_mul(1000) / ts; }
                }
                b"udta" | b"ilst" => walk(body, tags, depth + 1),
                b"meta" if body.len() > 4 => walk(&body[4..], tags, depth + 1),
                b"\xa9nam" | b"\xa9ART" | b"\xa9alb" => {
                    let mut p = 0;
                    while p + 8 <= body.len() {
                        let s = be32(&body[p..]) as usize;
                        let e = if s == 0 { body.len() } else { p.saturating_add(s).min(body.len()) };
                        if e < p + 8 { break; }
                        if &body[p + 4..p + 8] == b"data" && e >= p + 16 {
                            let val = clean_tag(&String::from_utf8_lossy(&body[p + 16..e]));
                            match btype { b"\xa9nam" => tags.title = val, b"\xa9ART" => tags.artist = val, _ => tags.album = val }
                            break;
                        }
                        if s < 8 { break; }
                        p = e;
                    }
                }
                _ => {}
            }
            if end <= pos { break; }
            pos = end;
        }
    }
    walk(moov, tags, 0);
}

fn read_local_audio_tags(path: &Path, ext: &str, file_len_hint: u64, buf: &mut Vec<u8>) -> Option<LocalAudioTags> {
    if !matches!(ext, "mp3" | "flac" | "wav" | "m4a" | "ogg" | "opus") { return None; }
    let mut f = fs::File::open(path).ok()?;
    let file_len = if file_len_hint > 0 { file_len_hint } else { f.metadata().ok().map(|m| m.len()).unwrap_or(0) };
    let max_cap = (file_len as usize).min(262_144);
    let init_cap = match ext { "wav" | "ogg" | "opus" => max_cap.min(65_536), "m4a" => 0, _ => max_cap.min(8192) };
    buf.clear();
    if init_cap > 0 { read_up_to(&mut f, buf, init_cap).ok()?; }
    let mut tags = LocalAudioTags::default();
    match ext {
        "mp3" => {
            let mut audio_start = 0u64;
            if buf.len() >= 10 && &buf[..3] == b"ID3" {
                let (ver, flags, tsz) = (buf[3], buf[5], syncsafe(&buf[6..10]));
                audio_start = 10u64.saturating_add(tsz as u64);
                let _ = read_up_to(&mut f, buf, (10usize.saturating_add(tsz)).min(max_cap));
                let end = (10usize.saturating_add(tsz)).min(buf.len());
                let mut pos = 10;
                if (flags & 0x40) != 0 && pos + 4 <= end {
                    let skip = if ver == 4 { syncsafe(&buf[pos..pos + 4]) } else { 4usize.saturating_add(be32(&buf[pos..]) as usize) };
                    pos = pos.saturating_add(skip).min(end);
                }
                while pos + 10 <= end {
                    let fid = &buf[pos..pos + 4];
                    if fid.iter().all(|&b| b == 0) { break; }
                    let fsz = if ver == 4 { syncsafe(&buf[pos + 4..pos + 8]) } else { be32(&buf[pos + 4..]) as usize };
                    pos += 10;
                    if fsz == 0 || pos + fsz > end { break; }
                    match fid {
                        b"TIT2" => tags.title = decode_id3_text(&buf[pos..pos + fsz]),
                        b"TPE1" => tags.artist = decode_id3_text(&buf[pos..pos + fsz]),
                        b"TALB" => tags.album = decode_id3_text(&buf[pos..pos + fsz]),
                        b"TLEN" => if let Some(ms) = decode_id3_text(&buf[pos..pos + fsz]).and_then(|s| s.parse().ok()) { tags.duration_ms = ms; },
                        _ => {}
                    }
                    pos += fsz;
                }
            }
            if tags.duration_ms == 0 { tags.duration_ms = estimate_mp3_duration_ms(&mut f, audio_start, file_len); }
        }
        "flac" if buf.len() >= 4 && &buf[..4] == b"fLaC" => {
            let (mut pos, mut exp) = (4usize, false);
            while pos + 4 <= buf.len() {
                let (last, bt, blen) = ((buf[pos] & 0x80) != 0, buf[pos] & 0x7f, ((buf[pos + 1] as usize) << 16) | ((buf[pos + 2] as usize) << 8) | buf[pos + 3] as usize);
                pos += 4;
                if pos + blen > buf.len() && !exp { exp = true; let _ = read_up_to(&mut f, buf, max_cap); }
                if pos + blen > buf.len() { break; }
                let blk = &buf[pos..pos + blen];
                if bt == 0 && blk.len() >= 18 {
                    let sr = ((blk[10] as u64) << 12) | ((blk[11] as u64) << 4) | ((blk[12] as u64) >> 4);
                    let samples = (((blk[13] & 0x0f) as u64) << 32) | ((blk[14] as u64) << 24) | ((blk[15] as u64) << 16) | ((blk[16] as u64) << 8) | blk[17] as u64;
                    if sr > 0 && samples > 0 { tags.duration_ms = samples.saturating_mul(1000) / sr; }
                } else if bt == 4 { parse_vorbis_comments(blk, &mut tags); }
                pos += blen;
                if last { break; }
                if pos + 4 > buf.len() && !exp { exp = true; let _ = read_up_to(&mut f, buf, max_cap); }
            }
        }
        "wav" if buf.len() >= 12 && &buf[..4] == b"RIFF" && &buf[8..12] == b"WAVE" => {
            let (mut pos, mut br, mut dbytes) = (12usize, 0u64, 0u64);
            while pos + 8 <= buf.len() {
                let (cid, csz) = (&buf[pos..pos + 4], le32(buf, pos + 4) as usize); pos += 8;
                if cid == b"fmt " && pos + 12 <= buf.len() { br = le32(buf, pos + 8) as u64; }
                else if cid == b"data" { dbytes = csz as u64; if br > 0 { break; } }
                else if cid == b"LIST" && pos + 4 <= buf.len() && &buf[pos..pos + 4] == b"INFO" {
                    let (lend, mut p) = (pos.saturating_add(csz).min(buf.len()), pos + 4);
                    while p + 8 <= lend {
                        let (sid, ssz) = (&buf[p..p + 4], le32(buf, p + 4) as usize); p += 8;
                        if p + ssz > lend { break; }
                        let raw = String::from_utf8_lossy(buf[p..p + ssz].split(|&b| b == 0).next().unwrap_or(&[]));
                        match sid { b"INAM" => tags.title = clean_tag(&raw), b"IART" => tags.artist = clean_tag(&raw), b"IPRD" => tags.album = clean_tag(&raw), _ => {} }
                        p = p.saturating_add(ssz).saturating_add(ssz & 1);
                    }
                }
                let adv = csz.saturating_add(csz & 1);
                if adv == 0 || pos.saturating_add(adv) > buf.len() { break; }
                pos += adv;
            }
            if br > 0 { tags.duration_ms = (if dbytes > 0 { dbytes } else { file_len.saturating_sub(44) }).saturating_mul(1000) / br; }
        }
        "m4a" => {
            let (mut off, mut hdr) = (0u64, [0u8; 16]);
            for _ in 0..64 {
                if off + 8 > file_len || f.seek(SeekFrom::Start(off)).is_err() || f.read_exact(&mut hdr[..8]).is_err() { break; }
                let (rs, bt) = (be32(&hdr) as u64, [hdr[4], hdr[5], hdr[6], hdr[7]]);
                let (bsz, hlen) = if rs == 1 { if f.read_exact(&mut hdr[8..16]).is_err() { break; } (u64::from_be_bytes(hdr[8..16].try_into().unwrap()), 16) }
                    else if rs == 0 { (file_len.saturating_sub(off), 8) } else { (rs, 8) };
                if bsz < hlen { break; }
                if &bt == b"moov" {
                    buf.clear();
                    if read_up_to(&mut f, buf, (bsz - hlen).min(512 * 1024) as usize).is_ok() { parse_mp4_moov(buf, &mut tags); }
                    break;
                }
                off = off.saturating_add(bsz);
            }
        }
        "ogg" | "opus" if buf.len() >= 27 && &buf[..4] == b"OggS" => {
            let sr = if buf.windows(8).position(|w| w == b"OpusHead").map(|p| p + 16 <= buf.len()).unwrap_or(false) { 48_000 }
                else if let Some(p) = buf.windows(7).position(|w| w == b"\x01vorbis").filter(|&p| p + 16 <= buf.len()) { le32(buf, p + 12) as u64 }
                else { 0 };
            if let Some(p) = buf.windows(8).position(|w| w == b"OpusTags") { parse_vorbis_comments(&buf[p + 8..], &mut tags); }
            else if let Some(p) = buf.windows(7).position(|w| w == b"\x03vorbis") { parse_vorbis_comments(&buf[p + 7..], &mut tags); }
            if sr > 0 {
                let mut tail = Vec::new();
                if f.seek(SeekFrom::Start(file_len.saturating_sub(65_536))).is_ok() && read_up_to(&mut f, &mut tail, 65_536).is_ok() {
                    if let Some(gran) = (0..tail.len().saturating_sub(14)).rev()
                        .filter(|&i| &tail[i..i + 4] == b"OggS")
                        .map(|i| u64::from_le_bytes(tail[i + 6..i + 14].try_into().unwrap()))
                        .find(|&g| g > 0 && g != u64::MAX)
                    { tags.duration_ms = gran.saturating_mul(1000) / sr; }
                }
            }
        }
        _ => {}
    }
    (tags.title.is_some() || tags.artist.is_some() || tags.album.is_some() || tags.duration_ms > 0).then_some(tags)
}

fn parse_local_filename(stem: &str, parent: Option<&Path>) -> (String, String) {
    let cleaned = stem.trim_start_matches(|c: char| c.is_ascii_digit() || c == '.' || c == ' ').trim_start_matches('-').trim();
    let working = if cleaned.is_empty() { stem } else { cleaned };
    if let Some((a, t)) = working.split_once(" - ") {
        if !a.trim().is_empty() && !t.trim().is_empty() { return (a.trim().into(), t.trim().into()); }
    }
    (parent.and_then(|p| p.file_name()).and_then(|n| n.to_str()).unwrap_or("Local Artist").into(), working.into())
}

pub fn build_zip_package(entries: &[(&str, &[u8])]) -> Result<Vec<u8>, String> {
    use flate2::{write::DeflateEncoder, Compression};
    use std::io::Write;
    if entries.is_empty() || entries.len() > MAX_ZIP_ENTRIES { return Err("Exported plugin archive entry count out of bounds.".into()); }
    let (mut out, mut cd, mut total_raw) = (Vec::new(), Vec::new(), 0usize);
    let push_hdr = |dst: &mut Vec<u8>, sig: &[u8; 4], extra: &[u8], method: u16, crc: u32, clen: u32, rlen: u32, nlen: u16| {
        dst.extend_from_slice(sig); dst.extend_from_slice(extra);
        dst.extend_from_slice(&0u16.to_le_bytes()); dst.extend_from_slice(&method.to_le_bytes());
        dst.extend_from_slice(&0u32.to_le_bytes()); dst.extend_from_slice(&crc.to_le_bytes());
        dst.extend_from_slice(&clen.to_le_bytes()); dst.extend_from_slice(&rlen.to_le_bytes());
        dst.extend_from_slice(&nlen.to_le_bytes()); dst.extend_from_slice(&0u16.to_le_bytes());
    };
    for &(name, raw) in entries {
        validate_relative_subpath(name)?;
        total_raw = total_raw.saturating_add(raw.len());
        if raw.len() > MAX_ZIP_FILE_BYTES || total_raw > MAX_ZIP_TOTAL_BYTES { return Err("Exported plugin exceeds archive size limit.".into()); }
        let mut crc = Crc::new(); crc.update(raw); let crc_sum = crc.sum();
        let mut enc = DeflateEncoder::new(Vec::new(), Compression::best());
        enc.write_all(raw).map_err(|e| format!("ZIP compress failed: {e}"))?;
        let deflated = enc.finish().map_err(|e| format!("ZIP finish failed: {e}"))?;
        let (method, payload): (u16, &[u8]) = if deflated.len() < raw.len() { (8, &deflated) } else { (0, raw) };
        let (nb, lfh_off) = (name.as_bytes(), out.len() as u32);
        push_hdr(&mut out, &[0x50, 0x4b, 0x03, 0x04], &20u16.to_le_bytes(), method, crc_sum, payload.len() as u32, raw.len() as u32, nb.len() as u16);
        out.extend_from_slice(nb); out.extend_from_slice(payload);
        push_hdr(&mut cd, &[0x50, 0x4b, 0x01, 0x02], &[20, 0, 20, 0], method, crc_sum, payload.len() as u32, raw.len() as u32, nb.len() as u16);
        cd.extend_from_slice(&[0u8; 10]); cd.extend_from_slice(&lfh_off.to_le_bytes()); cd.extend_from_slice(nb);
    }
    let (cd_off, cd_size, n) = (out.len() as u32, cd.len() as u32, entries.len() as u16);
    out.extend_from_slice(&cd);
    out.extend_from_slice(&[0x50, 0x4b, 0x05, 0x06, 0, 0, 0, 0]);
    out.extend_from_slice(&n.to_le_bytes()); out.extend_from_slice(&n.to_le_bytes());
    out.extend_from_slice(&cd_size.to_le_bytes()); out.extend_from_slice(&cd_off.to_le_bytes());
    out.extend_from_slice(&[0, 0]);
    Ok(out)
}
