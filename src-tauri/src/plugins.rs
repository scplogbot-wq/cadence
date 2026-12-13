use flate2::read::DeflateDecoder;
use reqwest::Client;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::RwLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use url::Url;

use crate::account_crypto::sha256_hex;
use crate::models::{PluginStateEntry, ProviderKind, ResolvedStream, Track};
use crate::store::atomic_replace_file;
use crate::stream_proxy::{is_private_or_local_host, validate_public_http_url};

pub const BUILTIN_MARKETPLACE_URL: &str =
    "https://cadence-self-omega.vercel.app/api/marketplace/v1/catalog";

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
const MAX_PLUGIN_STORAGE_BYTES: usize = 512 * 1024;
const MAX_LOCAL_SCAN_TRACKS: usize = 4_000;

const VALID_PERMISSIONS: &[&str] = &[
    "themes",
    "shaders",
    "eq-presets",
    "audio-dsp",
    "provider:search",
    "provider:stream",
    "provider:lyrics",
    "commands",
    "network",
    "network:local",
    "local-folders",
    "storage",
    "ui:app",
    "ui:embed-video",
    "audio:control",
    "audio:reactive",
];

const AUDIO_EXTENSIONS: &[(&str, &str)] = &[
    ("mp3", "audio/mpeg"),
    ("flac", "audio/flac"),
    ("wav", "audio/wav"),
    ("ogg", "audio/ogg"),
    ("opus", "audio/ogg"),
    ("m4a", "audio/mp4"),
    ("aac", "audio/aac"),
    ("webm", "audio/webm"),
];

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct PluginThemeContribution {
    pub id: String,
    pub name: String,
    pub polarity: String,
    pub accent: String,
    pub base: String,
    pub secondary: String,
    pub default_shader: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct PluginShaderContribution {
    pub id: String,
    pub name: String,
    pub description: String,
    pub category: String,
    pub fill_scale: Option<f32>,
    pub fragment_source: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct PluginEqPresetContribution {
    pub name: String,
    pub bands: Vec<f32>,
    pub preamp_db: Option<f32>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct PluginDspFilterContribution {
    pub filter_type: String,
    pub frequency: f32,
    pub q: Option<f32>,
    pub gain: Option<f32>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct PluginProviderContribution {
    pub id: String,
    pub label: String,
    pub badge: String,
    pub kind: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct PluginCommandContribution {
    pub id: String,
    pub title: String,
    pub hint: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct PluginAppContribution {
    pub id: String,
    pub title: String,
    pub subtitle: Option<String>,
    pub icon: String,
    pub entry_html: String,
    pub badge: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct PluginContributions {
    pub themes: Vec<PluginThemeContribution>,
    pub shaders: Vec<PluginShaderContribution>,
    pub eq_presets: Vec<PluginEqPresetContribution>,
    pub audio_dsp: Vec<PluginDspFilterContribution>,
    pub providers: Vec<PluginProviderContribution>,
    pub commands: Vec<PluginCommandContribution>,
    pub apps: Vec<PluginAppContribution>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct PluginSettingField {
    pub key: String,
    #[serde(rename = "type")]
    pub field_type: String,
    pub label: String,
    pub description: Option<String>,
    pub default: Value,
    pub placeholder: Option<String>,
    pub secret: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct PluginManifest {
    pub schema_version: u32,
    pub id: String,
    pub name: String,
    pub version: String,
    pub author: String,
    pub description: String,
    pub min_app_version: String,
    pub official: bool,
    pub category: String,
    pub license: String,
    pub homepage: String,
    pub entry: Option<String>,
    pub sha256: Option<String>,
    pub permissions: Vec<String>,
    pub allowed_hosts: Vec<String>,
    pub contributions: PluginContributions,
    pub settings_schema: Vec<PluginSettingField>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledPluginRecord {
    pub manifest: PluginManifest,
    pub enabled: bool,
    pub source: String,
    pub install_path: String,
    pub approved_permissions: Vec<String>,
    pub settings: HashMap<String, Value>,
    pub entry_source: Option<String>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OfficialCatalogEntry {
    pub manifest: PluginManifest,
    pub download_url: Option<String>,
    pub bundled: bool,
    pub installed: bool,
    pub enabled: bool,
    pub installed_version: Option<String>,
    pub update_available: bool,
    pub downloads: u64,
    pub package_size: u64,
    pub updated_at: Option<String>,
    pub featured: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OfficialCatalogResponse {
    pub entries: Vec<OfficialCatalogEntry>,
    /// "live" | "cache" | "offline"
    pub source: String,
    pub catalog_url: String,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginHttpRequest {
    pub url: String,
    pub method: Option<String>,
    pub headers: Option<HashMap<String, String>>,
    pub body: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginHttpResponse {
    pub status: u16,
    pub content_type: String,
    pub body: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct PluginRegistryFile {
    catalog_url: String,
    installed: HashMap<String, InstalledMeta>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct InstalledMeta {
    enabled: bool,
    source: String,
    install_path: String,
    approved_permissions: Vec<String>,
    settings: HashMap<String, Value>,
}

fn epoch_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

pub fn validate_plugin_id(id: &str) -> Result<(), String> {
    let trimmed = id.trim();
    if trimmed.len() < 3 || trimmed.len() > 64 {
        return Err("Plugin ID must be 3–64 characters.".into());
    }
    if trimmed.contains("..") {
        return Err("Plugin ID cannot contain '..'.".into());
    }
    let bytes = trimmed.as_bytes();
    if !(bytes[0].is_ascii_lowercase() || bytes[0].is_ascii_digit()) {
        return Err("Plugin ID must start with a lowercase letter or digit.".into());
    }
    if !bytes
        .iter()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'.' | b'-' | b'_'))
    {
        return Err("Plugin ID may only contain lowercase letters, digits, '.', '-', '_'.".into());
    }
    Ok(())
}

pub fn validate_relative_subpath(rel: &str) -> Result<PathBuf, String> {
    let cleaned = rel.trim().replace('\\', "/");
    if cleaned.is_empty() || cleaned.starts_with('/') || cleaned.contains(':') {
        return Err(format!("Unsafe relative plugin path: {rel}"));
    }
    let mut out = PathBuf::new();
    for comp in Path::new(&cleaned).components() {
        match comp {
            Component::Normal(seg) => out.push(seg),
            Component::CurDir => {}
            _ => return Err(format!("Path traversal rejected in plugin entry: {rel}")),
        }
    }
    if out.as_os_str().is_empty() {
        return Err("Empty plugin path".into());
    }
    Ok(out)
}

pub fn validate_manifest(m: &PluginManifest) -> Result<(), String> {
    if m.schema_version != PLUGIN_SCHEMA_VERSION {
        return Err(format!(
            "Unsupported plugin schemaVersion {} (expected {PLUGIN_SCHEMA_VERSION}).",
            m.schema_version
        ));
    }
    validate_plugin_id(&m.id)?;
    if m.name.trim().is_empty() || m.name.len() > 80 {
        return Err("Plugin name must be 1–80 characters.".into());
    }
    if m.version.trim().is_empty() || m.version.len() > 32 {
        return Err("Plugin version must be 1–32 characters.".into());
    }
    for perm in &m.permissions {
        if !VALID_PERMISSIONS.contains(&perm.as_str()) {
            return Err(format!("Unknown plugin permission: '{perm}'"));
        }
    }
    if let Some(ref entry) = m.entry {
        if !entry.trim().is_empty() {
            let rel = validate_relative_subpath(entry)?;
            let ext = rel
                .extension()
                .and_then(|e| e.to_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            if ext != "js" && ext != "mjs" {
                return Err("Plugin entry script must be a .js or .mjs file.".into());
            }
        }
    }
    for host in &m.allowed_hosts {
        let h = host.trim().to_ascii_lowercase();
        if h.is_empty() || h.contains('/') || h.contains(' ') || h == "*" {
            return Err(format!("Invalid allowedHost pattern: '{host}'"));
        }
    }
    for eq in &m.contributions.eq_presets {
        if eq.name.trim().is_empty() || eq.bands.len() != 10 {
            return Err(format!(
                "EQ preset '{}' must define exactly 10 bands.",
                eq.name
            ));
        }
    }
    for sh in &m.contributions.shaders {
        if sh.id.trim().is_empty() || !sh.fragment_source.contains("fragColor") {
            return Err(format!(
                "Shader '{}' must provide valid GLSL ES 3.00 fragmentSource.",
                sh.id
            ));
        }
    }
    for app in &m.contributions.apps {
        if app.id.trim().is_empty() || app.title.trim().is_empty() {
            return Err("Plugin app contribution must define non-empty id and title.".into());
        }
        let rel = validate_relative_subpath(&app.entry_html)?;
        let ext = rel
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if ext != "html" && ext != "htm" {
            return Err(format!(
                "Plugin app '{}' entryHtml must be an .html file.",
                app.id
            ));
        }
        if !m.permissions.iter().any(|p| p == "ui:app") {
            return Err(format!(
                "Plugin app '{}' requires 'ui:app' permission in manifest.",
                app.id
            ));
        }
    }
    Ok(())
}

pub fn host_matches_pattern(host: &str, pattern: &str) -> bool {
    let h = host.trim().to_ascii_lowercase();
    let p = pattern.trim().to_ascii_lowercase();
    if h.is_empty() || p.is_empty() {
        return false;
    }
    if let Some(suffix) = p.strip_prefix("*.") {
        !suffix.is_empty() && (h == suffix || h.ends_with(&format!(".{suffix}")))
    } else {
        h == p
    }
}

/// Pure-Rust ZIP extractor (Store + Deflate) with strict zip-slip, file-count, and size limits.
pub fn extract_zip_package(zip_bytes: &[u8], dest_dir: &Path) -> Result<(), String> {
    if zip_bytes.len() < 22 {
        return Err("Archive is too small to be a valid .cadence-plugin zip package.".into());
    }
    let min_eocd = zip_bytes.len().saturating_sub(65_557);
    let mut eocd_pos = None;
    for i in (min_eocd..=zip_bytes.len() - 22).rev() {
        if zip_bytes[i..i + 4] == [0x50, 0x4b, 0x05, 0x06] {
            eocd_pos = Some(i);
            break;
        }
    }
    let eocd =
        eocd_pos.ok_or_else(|| "Invalid .cadence-plugin zip archive (missing EOCD).".to_string())?;
    let total_entries = u16::from_le_bytes([zip_bytes[eocd + 10], zip_bytes[eocd + 11]]) as usize;
    let cd_size = u32::from_le_bytes([
        zip_bytes[eocd + 12],
        zip_bytes[eocd + 13],
        zip_bytes[eocd + 14],
        zip_bytes[eocd + 15],
    ]) as usize;
    let cd_offset = u32::from_le_bytes([
        zip_bytes[eocd + 16],
        zip_bytes[eocd + 17],
        zip_bytes[eocd + 18],
        zip_bytes[eocd + 19],
    ]) as usize;

    if total_entries == 0 || total_entries > MAX_ZIP_ENTRIES {
        return Err(format!(
            "Plugin archive entry count out of bounds ({total_entries})."
        ));
    }
    if cd_offset
        .checked_add(cd_size)
        .map(|e| e > zip_bytes.len())
        .unwrap_or(true)
    {
        return Err("Corrupted plugin zip central directory bounds.".into());
    }

    fs::create_dir_all(dest_dir).map_err(|e| format!("Failed creating plugin dir: {e}"))?;
    let mut cursor = cd_offset;
    let mut total_written = 0usize;

    for _ in 0..total_entries {
        if cursor + 46 > cd_offset + cd_size
            || zip_bytes[cursor..cursor + 4] != [0x50, 0x4b, 0x01, 0x02]
        {
            return Err("Corrupted plugin zip central directory header.".into());
        }
        let method = u16::from_le_bytes([zip_bytes[cursor + 10], zip_bytes[cursor + 11]]);
        let comp_size = u32::from_le_bytes([
            zip_bytes[cursor + 20],
            zip_bytes[cursor + 21],
            zip_bytes[cursor + 22],
            zip_bytes[cursor + 23],
        ]) as usize;
        let uncomp_size = u32::from_le_bytes([
            zip_bytes[cursor + 24],
            zip_bytes[cursor + 25],
            zip_bytes[cursor + 26],
            zip_bytes[cursor + 27],
        ]) as usize;
        let name_len =
            u16::from_le_bytes([zip_bytes[cursor + 28], zip_bytes[cursor + 29]]) as usize;
        let extra_len =
            u16::from_le_bytes([zip_bytes[cursor + 30], zip_bytes[cursor + 31]]) as usize;
        let comment_len =
            u16::from_le_bytes([zip_bytes[cursor + 32], zip_bytes[cursor + 33]]) as usize;
        let ext_attr = u32::from_le_bytes([
            zip_bytes[cursor + 38],
            zip_bytes[cursor + 39],
            zip_bytes[cursor + 40],
            zip_bytes[cursor + 41],
        ]);
        let lfh_offset = u32::from_le_bytes([
            zip_bytes[cursor + 42],
            zip_bytes[cursor + 43],
            zip_bytes[cursor + 44],
            zip_bytes[cursor + 45],
        ]) as usize;

        let name_end = cursor + 46 + name_len;
        if name_end > cd_offset + cd_size {
            return Err("Truncated zip filename.".into());
        }
        let raw_name = std::str::from_utf8(&zip_bytes[cursor + 46..name_end])
            .map_err(|_| "Non-UTF-8 filename in plugin archive.".to_string())?;
        cursor = name_end + extra_len + comment_len;

        if ((ext_attr >> 16) & 0o170000) == 0o120000 {
            return Err(format!(
                "Symlinks are not permitted in plugin packages: {raw_name}"
            ));
        }
        if raw_name.ends_with('/') {
            continue;
        }
        let rel = validate_relative_subpath(raw_name)?;
        if uncomp_size > MAX_ZIP_FILE_BYTES {
            return Err(format!("Plugin file exceeds 10 MiB cap: {raw_name}"));
        }
        if lfh_offset + 30 > zip_bytes.len()
            || zip_bytes[lfh_offset..lfh_offset + 4] != [0x50, 0x4b, 0x03, 0x04]
        {
            return Err("Corrupted zip local file header.".into());
        }
        let lfh_name_len =
            u16::from_le_bytes([zip_bytes[lfh_offset + 26], zip_bytes[lfh_offset + 27]]) as usize;
        let lfh_extra_len =
            u16::from_le_bytes([zip_bytes[lfh_offset + 28], zip_bytes[lfh_offset + 29]]) as usize;
        let data_start = lfh_offset + 30 + lfh_name_len + lfh_extra_len;
        let data_end = data_start
            .checked_add(comp_size)
            .ok_or_else(|| "Zip offset overflow.".to_string())?;
        if data_end > zip_bytes.len() {
            return Err("Truncated zip file data.".into());
        }
        let comp_slice = &zip_bytes[data_start..data_end];
        let out_bytes: Vec<u8> = match method {
            0 => comp_slice.to_vec(),
            8 => {
                let mut dec = DeflateDecoder::new(comp_slice);
                let mut buf = Vec::with_capacity(uncomp_size.min(MAX_ZIP_FILE_BYTES));
                let mut limited = dec.by_ref().take((MAX_ZIP_FILE_BYTES + 1) as u64);
                limited
                    .read_to_end(&mut buf)
                    .map_err(|e| format!("Failed decompressing {raw_name}: {e}"))?;
                if buf.len() > MAX_ZIP_FILE_BYTES {
                    return Err(format!("Decompressed file exceeds 10 MiB cap: {raw_name}"));
                }
                buf
            }
            other => {
                return Err(format!(
                    "Unsupported zip compression method {other} in {raw_name}."
                ))
            }
        };
        total_written = total_written.saturating_add(out_bytes.len());
        if total_written > MAX_ZIP_TOTAL_BYTES {
            return Err("Plugin archive exceeds 25 MiB total decompressed limit.".into());
        }
        let target = dest_dir.join(&rel);
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("Failed creating subfolder: {e}"))?;
        }
        fs::write(&target, &out_bytes).map_err(|e| format!("Failed writing {raw_name}: {e}"))?;
    }
    Ok(())
}

pub struct PluginManager {
    plugins_dir: PathBuf,
    registry: RwLock<PluginRegistryFile>,
    local_track_index: RwLock<HashMap<String, (PathBuf, String)>>,
    allow_loopback_catalog: AtomicBool,
}

impl PluginManager {
    pub fn open(data_dir: PathBuf) -> Self {
        let plugins_dir = data_dir.join("plugins");
        let _ = fs::create_dir_all(&plugins_dir);
        let reg_path = plugins_dir.join("registry.json");
        let reg = fs::read_to_string(&reg_path)
            .ok()
            .and_then(|s| serde_json::from_str::<PluginRegistryFile>(&s).ok())
            .unwrap_or_default();
        Self {
            plugins_dir,
            registry: RwLock::new(reg),
            local_track_index: RwLock::new(HashMap::new()),
            allow_loopback_catalog: AtomicBool::new(false),
        }
    }

    #[cfg(test)]
    pub fn set_allow_loopback_catalog(&self, allow: bool) {
        self.allow_loopback_catalog.store(allow, Ordering::SeqCst);
    }

    fn registry_path(&self) -> PathBuf {
        self.plugins_dir.join("registry.json")
    }

    fn catalog_cache_path(&self) -> PathBuf {
        self.plugins_dir.join("catalog-cache.json")
    }

    fn storage_dir(&self) -> PathBuf {
        self.plugins_dir.join(".storage")
    }

    fn save_registry(&self, reg: &PluginRegistryFile) -> Result<(), String> {
        fs::create_dir_all(&self.plugins_dir)
            .map_err(|e| format!("Failed creating plugins dir: {e}"))?;
        let bytes = serde_json::to_vec_pretty(reg)
            .map_err(|e| format!("Failed serializing plugin registry: {e}"))?;
        let tmp = self.plugins_dir.join("registry.json.tmp");
        fs::write(&tmp, &bytes).map_err(|e| format!("Failed writing temp plugin registry: {e}"))?;
        atomic_replace_file(&tmp, &self.registry_path())
    }

    fn validate_catalog_endpoint(&self, raw: &str) -> Result<Url, String> {
        if self.allow_loopback_catalog.load(Ordering::SeqCst) {
            let parsed = Url::parse(raw.trim()).map_err(|_| "Invalid catalog URL.".to_string())?;
            if parsed.scheme() != "http" && parsed.scheme() != "https" {
                return Err("Catalog URL must use http:// or https://.".into());
            }
            return Ok(parsed);
        }
        let parsed = validate_public_http_url(raw)?;
        if parsed.scheme() != "https" {
            return Err("Remote plugin catalog URL must use https://.".into());
        }
        Ok(parsed)
    }

    /// Returns the user's custom catalog override URL (empty string when using built-in Cadence Marketplace DB).
    pub fn get_catalog_url(&self) -> String {
        self.registry
            .read()
            .map(|g| g.catalog_url.clone())
            .unwrap_or_default()
    }

    /// Returns the effective marketplace catalog URL (custom override if configured, otherwise Cadence's live database).
    pub fn effective_catalog_url(&self) -> String {
        let custom = self.get_catalog_url();
        if custom.trim().is_empty() {
            default_marketplace_url().to_string()
        } else {
            custom
        }
    }

    pub fn set_catalog_url(&self, raw: &str) -> Result<String, String> {
        let trimmed = raw.trim().to_string();
        if !trimmed.is_empty() {
            self.validate_catalog_endpoint(&trimmed)?;
        }
        let mut guard = self
            .registry
            .write()
            .map_err(|_| "Plugin lock poisoned".to_string())?;
        guard.catalog_url = trimmed.clone();
        self.save_registry(&guard)?;
        Ok(trimmed)
    }

    pub fn collect_allowed_stream_hosts(&self) -> HashSet<String> {
        let mut hosts = HashSet::new();
        let Ok(guard) = self.registry.read() else {
            return hosts;
        };
        for (id, meta) in &guard.installed {
            if !meta.enabled {
                continue;
            }
            let manifest = match self.read_manifest_at(Path::new(&meta.install_path)) {
                Ok(m) => m,
                Err(_) => continue,
            };
            if !manifest.permissions.iter().any(|p| p == "network:local")
                || !meta.approved_permissions.iter().any(|p| p == "network:local")
            {
                continue;
            }
            for h in &manifest.allowed_hosts {
                hosts.insert(h.trim().to_ascii_lowercase());
            }
            if let Some(url_str) = meta.settings.get("serverUrl").and_then(|v| v.as_str()) {
                if let Ok(parsed) = Url::parse(url_str.trim()) {
                    if let Some(host) = parsed.host_str() {
                        hosts.insert(host.to_ascii_lowercase());
                    }
                }
            }
            let _ = id;
        }
        hosts
    }

    fn read_manifest_at(&self, dir: &Path) -> Result<PluginManifest, String> {
        let raw = fs::read_to_string(dir.join("cadence-plugin.json"))
            .map_err(|e| format!("Could not read cadence-plugin.json: {e}"))?;
        let manifest: PluginManifest = serde_json::from_str(&raw)
            .map_err(|e| format!("Invalid cadence-plugin.json: {e}"))?;
        validate_manifest(&manifest)?;
        Ok(manifest)
    }

    pub fn list_installed(&self) -> Vec<InstalledPluginRecord> {
        let guard = match self.registry.read() {
            Ok(g) => g.clone(),
            Err(_) => return Vec::new(),
        };
        let mut out = Vec::with_capacity(guard.installed.len());
        for (id, meta) in guard.installed {
            let dir = PathBuf::from(&meta.install_path);
            match self.read_manifest_at(&dir) {
                Ok(manifest) => {
                    let mut entry_source = None;
                    let mut err = None;
                    if let Some(ref entry) = manifest.entry {
                        if !entry.trim().is_empty() {
                            match validate_relative_subpath(entry).and_then(|rel| {
                                fs::read_to_string(dir.join(rel))
                                    .map_err(|e| format!("Failed reading entry script: {e}"))
                            }) {
                                Ok(src) => entry_source = Some(src),
                                Err(e) => err = Some(e),
                            }
                        }
                    }
                    out.push(InstalledPluginRecord {
                        manifest,
                        enabled: meta.enabled,
                        source: meta.source,
                        install_path: meta.install_path,
                        approved_permissions: meta.approved_permissions,
                        settings: meta.settings,
                        entry_source,
                        error: err,
                    });
                }
                Err(e) => {
                    out.push(InstalledPluginRecord {
                        manifest: PluginManifest {
                            schema_version: 1,
                            id: id.clone(),
                            name: id,
                            version: "0.0.0".into(),
                            author: "Unknown".into(),
                            description: "Plugin manifest unreadable or missing.".into(),
                            ..Default::default()
                        },
                        enabled: false,
                        source: meta.source,
                        install_path: meta.install_path,
                        approved_permissions: meta.approved_permissions,
                        settings: meta.settings,
                        entry_source: None,
                        error: Some(e),
                    });
                }
            }
        }
        out.sort_by(|a, b| a.manifest.name.cmp(&b.manifest.name));
        out
    }

    fn parse_catalog_value(&self, val: &Value) -> Vec<OfficialCatalogEntry> {
        let installed_records = self.list_installed();
        let installed_map: HashMap<String, (bool, String)> = installed_records
            .into_iter()
            .map(|r| (r.manifest.id, (r.enabled, r.manifest.version)))
            .collect();

        let Some(arr) = val.get("plugins").and_then(|v| v.as_array()) else {
            return Vec::new();
        };

        let mut seen_ids = HashSet::new();
        let mut entries = Vec::with_capacity(arr.len().min(128));
        for item in arr.iter().take(128) {
            let Ok(mut manifest) = serde_json::from_value::<PluginManifest>(
                item.get("manifest").cloned().unwrap_or_else(|| item.clone()),
            ) else {
                continue;
            };
            if !seen_ids.insert(manifest.id.clone()) || validate_manifest(&manifest).is_err() {
                continue;
            }
            let download_url = item
                .get("downloadUrl")
                .and_then(|v| v.as_str())
                .map(str::to_string);
            if let Some(ref du) = download_url {
                if self.validate_catalog_endpoint(du).is_err() {
                    continue;
                }
            } else {
                continue;
            }
            if manifest.sha256.is_none() {
                manifest.sha256 = item
                    .get("sha256")
                    .and_then(|v| v.as_str())
                    .map(str::to_string);
            }
            manifest.official = true;
            let (installed, enabled, installed_version, update_available) =
                match installed_map.get(&manifest.id) {
                    Some((en, ver)) => (
                        true,
                        *en,
                        Some(ver.clone()),
                        ver.trim() != manifest.version.trim(),
                    ),
                    None => (false, false, None, false),
                };
            let downloads = item
                .get("downloads")
                .and_then(|v| v.as_u64())
                .unwrap_or(0);
            let package_size = item
                .get("packageSize")
                .and_then(|v| v.as_u64())
                .unwrap_or(0);
            let updated_at = item
                .get("updatedAt")
                .and_then(|v| v.as_str())
                .map(str::to_string);
            let featured = item
                .get("featured")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);

            entries.push(OfficialCatalogEntry {
                manifest,
                download_url,
                bundled: false,
                installed,
                enabled,
                installed_version,
                update_available,
                downloads,
                package_size,
                updated_at,
                featured,
            });
        }
        entries
    }

    fn save_catalog_cache(&self, raw_bytes: &[u8]) {
        let _ = fs::create_dir_all(&self.plugins_dir);
        let tmp = self.plugins_dir.join("catalog-cache.json.tmp");
        if fs::write(&tmp, raw_bytes).is_ok() {
            let _ = atomic_replace_file(&tmp, &self.catalog_cache_path());
        }
    }

    fn load_catalog_cache(&self) -> Option<Value> {
        let raw = fs::read_to_string(self.catalog_cache_path()).ok()?;
        serde_json::from_str::<Value>(&raw).ok()
    }

    pub async fn get_official_catalog(&self, client: &Client) -> OfficialCatalogResponse {
        let catalog_url = self.effective_catalog_url();
        let parsed_url = match self.validate_catalog_endpoint(&catalog_url) {
            Ok(u) => u,
            Err(err) => {
                if let Some(cached) = self.load_catalog_cache() {
                    return OfficialCatalogResponse {
                        entries: self.parse_catalog_value(&cached),
                        source: "cache".into(),
                        catalog_url,
                        error: Some(err),
                    };
                }
                return OfficialCatalogResponse {
                    entries: Vec::new(),
                    source: "offline".into(),
                    catalog_url,
                    error: Some(err),
                };
            }
        };

        let fetch_res = client
            .get(parsed_url.as_str())
            .timeout(Duration::from_secs(12))
            .header("User-Agent", "Cadence/1.3")
            .send()
            .await;

        let err_msg = match fetch_res {
            Ok(resp) if resp.status().is_success() => match resp.bytes().await {
                Ok(bytes) => match serde_json::from_slice::<Value>(&bytes) {
                    Ok(val) => {
                        let entries = self.parse_catalog_value(&val);
                        self.save_catalog_cache(&bytes);
                        return OfficialCatalogResponse {
                            entries,
                            source: "live".into(),
                            catalog_url,
                            error: None,
                        };
                    }
                    Err(e) => format!("Marketplace catalog returned invalid JSON: {e}"),
                },
                Err(e) => format!("Failed reading marketplace catalog body: {e}"),
            },
            Ok(resp) => format!(
                "Official marketplace returned HTTP {}.",
                resp.status().as_u16()
            ),
            Err(e) => format!("Could not reach official marketplace database: {e}"),
        };

        if let Some(cached) = self.load_catalog_cache() {
            let entries = self.parse_catalog_value(&cached);
            if !entries.is_empty() {
                return OfficialCatalogResponse {
                    entries,
                    source: "cache".into(),
                    catalog_url,
                    error: Some(err_msg),
                };
            }
        }

        OfficialCatalogResponse {
            entries: Vec::new(),
            source: "offline".into(),
            catalog_url,
            error: Some(err_msg),
        }
    }

    pub async fn install_official(
        &self,
        client: &Client,
        plugin_id: &str,
        approved_permissions: Vec<String>,
    ) -> Result<InstalledPluginRecord, String> {
        validate_plugin_id(plugin_id)?;
        let catalog = self.get_official_catalog(client).await;
        let entry = catalog
            .entries
            .into_iter()
            .find(|e| e.manifest.id == plugin_id)
            .ok_or_else(|| {
                if let Some(err) = catalog.error {
                    format!("Official plugin '{plugin_id}' unavailable ({err}).")
                } else {
                    format!("Official plugin '{plugin_id}' not found in official marketplace.")
                }
            })?;

        let dl_url = entry
            .download_url
            .ok_or_else(|| "Marketplace entry missing downloadUrl.".to_string())?;
        let parsed = self.validate_catalog_endpoint(&dl_url)?;

        let expected_sha = entry
            .manifest
            .sha256
            .as_deref()
            .map(str::trim)
            .filter(|s| s.len() == 64)
            .ok_or_else(|| {
                format!(
                    "Marketplace entry '{plugin_id}' is missing a valid SHA-256 checksum."
                )
            })?;

        let resp = client
            .get(parsed.as_str())
            .timeout(Duration::from_secs(25))
            .header("User-Agent", "Cadence/1.3")
            .send()
            .await
            .map_err(|e| format!("Failed downloading official plugin package: {e}"))?;
        if !resp.status().is_success() {
            return Err(format!(
                "Plugin download returned HTTP {}",
                resp.status().as_u16()
            ));
        }
        let bytes = resp
            .bytes()
            .await
            .map_err(|e| format!("Failed reading plugin package: {e}"))?;
        if bytes.len() > MAX_ZIP_TOTAL_BYTES {
            return Err("Downloaded plugin package exceeds 25 MiB limit.".into());
        }
        let actual = sha256_hex(&bytes);
        if !actual.eq_ignore_ascii_case(expected_sha) {
            return Err("SHA-256 integrity mismatch for downloaded official plugin package.".into());
        }
        self.install_package_bytes(&bytes, "official", approved_permissions)
    }

    pub fn install_package_bytes(
        &self,
        bytes: &[u8],
        source: &str,
        approved_permissions: Vec<String>,
    ) -> Result<InstalledPluginRecord, String> {
        if bytes.is_empty() || bytes.len() > MAX_ZIP_TOTAL_BYTES {
            return Err("Plugin package must be between 1 byte and 25 MiB.".into());
        }
        let trimmed_start = bytes
            .iter()
            .position(|b| !b.is_ascii_whitespace())
            .unwrap_or(0);
        if bytes.get(trimmed_start) == Some(&b'{') {
            let manifest: PluginManifest = serde_json::from_slice(bytes)
                .map_err(|e| format!("Invalid plugin JSON manifest: {e}"))?;
            validate_manifest(&manifest)?;
            if manifest
                .entry
                .as_deref()
                .map(|s| !s.trim().is_empty())
                .unwrap_or(false)
                || !manifest.contributions.apps.is_empty()
            {
                return Err(
                    "Scripted or interactive app plugins must be installed as a .cadence-plugin (.zip) package or folder."
                        .into(),
                );
            }
            let target_dir = self.plugins_dir.join(&manifest.id);
            fs::create_dir_all(&target_dir)
                .map_err(|e| format!("Failed creating plugin folder: {e}"))?;
            fs::write(target_dir.join("cadence-plugin.json"), bytes)
                .map_err(|e| format!("Failed writing plugin manifest: {e}"))?;
            return self.register_installed_dir(
                manifest,
                source.into(),
                target_dir,
                approved_permissions,
            );
        }

        let stage_dir = self.plugins_dir.join(format!(".stage-{}", epoch_now()));
        let _ = fs::remove_dir_all(&stage_dir);
        if let Err(e) = extract_zip_package(bytes, &stage_dir) {
            let _ = fs::remove_dir_all(&stage_dir);
            return Err(e);
        }
        let manifest = match self.read_manifest_at(&stage_dir) {
            Ok(m) => m,
            Err(e) => {
                let _ = fs::remove_dir_all(&stage_dir);
                return Err(e);
            }
        };
        for app in &manifest.contributions.apps {
            let rel = match validate_relative_subpath(&app.entry_html) {
                Ok(r) => r,
                Err(e) => {
                    let _ = fs::remove_dir_all(&stage_dir);
                    return Err(e);
                }
            };
            if !stage_dir.join(&rel).is_file() {
                let _ = fs::remove_dir_all(&stage_dir);
                return Err(format!(
                    "Plugin app '{}' entryHtml '{}' missing in archive.",
                    app.id, app.entry_html
                ));
            }
        }
        let target_dir = self.plugins_dir.join(&manifest.id);
        let _ = fs::remove_dir_all(&target_dir);
        if let Err(e) = fs::rename(&stage_dir, &target_dir) {
            let _ = fs::remove_dir_all(&stage_dir);
            return Err(format!("Failed moving plugin into place: {e}"));
        }
        self.register_installed_dir(manifest, source.into(), target_dir, approved_permissions)
    }

    pub fn install_from_local_folder(
        &self,
        folder_path: &str,
        approved_permissions: Vec<String>,
    ) -> Result<InstalledPluginRecord, String> {
        let dir = PathBuf::from(folder_path.trim());
        if !dir.is_dir() {
            return Err("Selected plugin folder does not exist.".into());
        }
        let canonical = fs::canonicalize(&dir)
            .map_err(|e| format!("Could not resolve plugin folder: {e}"))?;
        let manifest = self.read_manifest_at(&canonical)?;
        for app in &manifest.contributions.apps {
            let rel = validate_relative_subpath(&app.entry_html)?;
            if !canonical.join(&rel).is_file() {
                return Err(format!(
                    "Plugin app '{}' entryHtml '{}' missing in folder.",
                    app.id, app.entry_html
                ));
            }
        }
        self.register_installed_dir(
            manifest,
            "local-folder".into(),
            canonical,
            approved_permissions,
        )
    }

    fn register_installed_dir(
        &self,
        manifest: PluginManifest,
        source: String,
        dir: PathBuf,
        approved_permissions: Vec<String>,
    ) -> Result<InstalledPluginRecord, String> {
        let mut settings = HashMap::new();
        for field in &manifest.settings_schema {
            settings.insert(field.key.clone(), field.default.clone());
        }
        let effective_approved = if approved_permissions.is_empty() {
            manifest.permissions.clone()
        } else {
            approved_permissions
        };
        {
            let mut guard = self
                .registry
                .write()
                .map_err(|_| "Plugin lock poisoned".to_string())?;
            if let Some(prev) = guard.installed.get(&manifest.id) {
                for (k, v) in &prev.settings {
                    settings.insert(k.clone(), v.clone());
                }
            }
            guard.installed.insert(
                manifest.id.clone(),
                InstalledMeta {
                    enabled: true,
                    source: source.clone(),
                    install_path: dir.to_string_lossy().to_string(),
                    approved_permissions: effective_approved.clone(),
                    settings: settings.clone(),
                },
            );
            self.save_registry(&guard)?;
        }
        let entry_source = manifest
            .entry
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .and_then(|e| validate_relative_subpath(e).ok())
            .and_then(|rel| fs::read_to_string(dir.join(rel)).ok());
        Ok(InstalledPluginRecord {
            manifest,
            enabled: true,
            source,
            install_path: dir.to_string_lossy().to_string(),
            approved_permissions: effective_approved,
            settings,
            entry_source,
            error: None,
        })
    }

    pub fn uninstall(&self, plugin_id: &str) -> Result<(), String> {
        validate_plugin_id(plugin_id)?;
        let removed_meta = {
            let mut guard = self
                .registry
                .write()
                .map_err(|_| "Plugin lock poisoned".to_string())?;
            let meta = guard.installed.remove(plugin_id);
            self.save_registry(&guard)?;
            meta
        };
        if let Some(meta) = removed_meta {
            if meta.source != "local-folder" {
                let managed = self.plugins_dir.join(plugin_id);
                if managed.starts_with(&self.plugins_dir) && managed.exists() {
                    let _ = fs::remove_dir_all(&managed);
                }
            }
        }
        if plugin_id == "cadence.local-library" {
            if let Ok(mut idx) = self.local_track_index.write() {
                idx.clear();
            }
        }
        Ok(())
    }

    pub fn set_enabled(&self, plugin_id: &str, enabled: bool) -> Result<(), String> {
        validate_plugin_id(plugin_id)?;
        let mut guard = self
            .registry
            .write()
            .map_err(|_| "Plugin lock poisoned".to_string())?;
        let Some(meta) = guard.installed.get_mut(plugin_id) else {
            return Err(format!("Plugin '{plugin_id}' is not installed."));
        };
        meta.enabled = enabled;
        self.save_registry(&guard)
    }

    pub fn update_settings(
        &self,
        plugin_id: &str,
        settings: HashMap<String, Value>,
    ) -> Result<(), String> {
        validate_plugin_id(plugin_id)?;
        let mut guard = self
            .registry
            .write()
            .map_err(|_| "Plugin lock poisoned".to_string())?;
        let Some(meta) = guard.installed.get_mut(plugin_id) else {
            return Err(format!("Plugin '{plugin_id}' is not installed."));
        };
        meta.settings = settings;
        self.save_registry(&guard)
    }

    /// Isolated per-plugin JSON storage read (requires enabled plugin with approved "storage" permission).
    pub fn get_plugin_storage(&self, plugin_id: &str) -> Result<Value, String> {
        validate_plugin_id(plugin_id)?;
        {
            let guard = self
                .registry
                .read()
                .map_err(|_| "Plugin lock poisoned".to_string())?;
            let meta = guard
                .installed
                .get(plugin_id)
                .ok_or_else(|| format!("Plugin '{plugin_id}' is not installed."))?;
            if !meta.enabled {
                return Err(format!("Plugin '{plugin_id}' is disabled."));
            }
            if !meta.approved_permissions.iter().any(|p| p == "storage") {
                return Err(format!("Plugin '{plugin_id}' lacks 'storage' permission."));
            }
        }
        let path = self.storage_dir().join(format!("{plugin_id}.json"));
        match fs::read_to_string(&path) {
            Ok(raw) => serde_json::from_str::<Value>(&raw).or_else(|_| Ok(json!({}))),
            Err(_) => Ok(json!({})),
        }
    }

    /// Isolated per-plugin JSON storage write (512 KiB atomic cap).
    pub fn set_plugin_storage(&self, plugin_id: &str, data: Value) -> Result<(), String> {
        validate_plugin_id(plugin_id)?;
        {
            let guard = self
                .registry
                .read()
                .map_err(|_| "Plugin lock poisoned".to_string())?;
            let meta = guard
                .installed
                .get(plugin_id)
                .ok_or_else(|| format!("Plugin '{plugin_id}' is not installed."))?;
            if !meta.enabled {
                return Err(format!("Plugin '{plugin_id}' is disabled."));
            }
            if !meta.approved_permissions.iter().any(|p| p == "storage") {
                return Err(format!("Plugin '{plugin_id}' lacks 'storage' permission."));
            }
        }
        let bytes = serde_json::to_vec(&data)
            .map_err(|e| format!("Failed serializing plugin storage: {e}"))?;
        if bytes.len() > MAX_PLUGIN_STORAGE_BYTES {
            return Err("Plugin storage exceeds 512 KiB limit.".into());
        }
        let dir = self.storage_dir();
        fs::create_dir_all(&dir).map_err(|e| format!("Failed creating plugin storage dir: {e}"))?;
        let tmp = dir.join(format!("{plugin_id}.json.tmp"));
        let target = dir.join(format!("{plugin_id}.json"));
        fs::write(&tmp, &bytes).map_err(|e| format!("Failed writing plugin storage: {e}"))?;
        atomic_replace_file(&tmp, &target)
    }

    /// Resolves a static asset file inside an installed & enabled `ui:app` plugin directory.
    /// Returns `(canonical_path, allow_embed_video)`.
    pub fn resolve_plugin_app_file(
        &self,
        plugin_id: &str,
        rel_path: &str,
    ) -> Result<(PathBuf, bool), String> {
        validate_plugin_id(plugin_id)?;
        let rel = validate_relative_subpath(rel_path)?;
        let (install_dir, allow_embed_video) = {
            let guard = self
                .registry
                .read()
                .map_err(|_| "Plugin lock poisoned".to_string())?;
            let meta = guard
                .installed
                .get(plugin_id)
                .ok_or_else(|| format!("Plugin '{plugin_id}' is not installed."))?;
            if !meta.enabled {
                return Err(format!("Plugin '{plugin_id}' is disabled."));
            }
            if !meta.approved_permissions.iter().any(|p| p == "ui:app") {
                return Err(format!("Plugin '{plugin_id}' lacks 'ui:app' permission."));
            }
            let dir = PathBuf::from(&meta.install_path);
            let manifest = self.read_manifest_at(&dir)?;
            let embed_ok = manifest.permissions.iter().any(|p| p == "ui:embed-video")
                && meta
                    .approved_permissions
                    .iter()
                    .any(|p| p == "ui:embed-video");
            (dir, embed_ok)
        };
        let canon_root = fs::canonicalize(&install_dir)
            .map_err(|_| "Plugin install directory unavailable.".to_string())?;
        let candidate = canon_root.join(&rel);
        let canon_file = fs::canonicalize(&candidate)
            .map_err(|_| "Requested plugin asset not found.".to_string())?;
        if !canon_file.starts_with(&canon_root) || !canon_file.is_file() {
            return Err("Plugin asset path traversal rejected.".into());
        }
        Ok((canon_file, allow_embed_video))
    }

    /// Exports non-secret official plugin state for optional encrypted cross-device sync.
    pub fn export_sync_entries(&self) -> Vec<PluginStateEntry> {
        let installed = self.list_installed();
        installed
            .into_iter()
            .filter(|p| p.manifest.official)
            .map(|p| {
                let secret_keys: HashSet<&str> = p
                    .manifest
                    .settings_schema
                    .iter()
                    .filter(|f| f.secret || f.field_type == "folder")
                    .map(|f| f.key.as_str())
                    .collect();
                let safe_settings: HashMap<String, Value> = p
                    .settings
                    .into_iter()
                    .filter(|(k, _)| !secret_keys.contains(k.as_str()))
                    .collect();
                PluginStateEntry {
                    id: p.manifest.id,
                    enabled: p.enabled,
                    approved_permissions: p.approved_permissions,
                    settings: safe_settings,
                }
            })
            .collect()
    }

    /// SSRF-protected, per-plugin host-allowlisted HTTP proxy for sandboxed JS/app plugins.
    pub async fn http_fetch(
        &self,
        client: &Client,
        plugin_id: &str,
        req: PluginHttpRequest,
    ) -> Result<PluginHttpResponse, String> {
        validate_plugin_id(plugin_id)?;
        let (manifest, meta) = {
            let guard = self
                .registry
                .read()
                .map_err(|_| "Plugin lock poisoned".to_string())?;
            let meta = guard
                .installed
                .get(plugin_id)
                .cloned()
                .ok_or_else(|| format!("Plugin '{plugin_id}' is not installed."))?;
            if !meta.enabled {
                return Err(format!("Plugin '{plugin_id}' is disabled."));
            }
            let manifest = self.read_manifest_at(Path::new(&meta.install_path))?;
            (manifest, meta)
        };

        if !manifest.permissions.iter().any(|p| p == "network")
            || !meta.approved_permissions.iter().any(|p| p == "network")
        {
            return Err(format!("Plugin '{plugin_id}' lacks 'network' permission."));
        }

        let parsed =
            Url::parse(req.url.trim()).map_err(|_| "Invalid plugin request URL.".to_string())?;
        if parsed.scheme() != "http" && parsed.scheme() != "https" {
            return Err("Plugin HTTP requests must use http:// or https://.".into());
        }
        let host = parsed
            .host_str()
            .ok_or_else(|| "Missing hostname in plugin URL.".to_string())?
            .to_ascii_lowercase();

        let allow_local = manifest.permissions.iter().any(|p| p == "network:local")
            && meta.approved_permissions.iter().any(|p| p == "network:local");

        if is_private_or_local_host(&host) && !allow_local {
            return Err(format!(
                "Plugin '{plugin_id}' blocked from private/local host '{host}' (missing network:local approval)."
            ));
        }

        let mut allowed_hosts: Vec<String> = manifest.allowed_hosts.clone();
        if let Some(cfg_url) = meta.settings.get("serverUrl").and_then(|v| v.as_str()) {
            if let Ok(u) = Url::parse(cfg_url.trim()) {
                if let Some(h) = u.host_str() {
                    allowed_hosts.push(h.to_ascii_lowercase());
                }
            }
        }
        if !allowed_hosts
            .iter()
            .any(|pat| host_matches_pattern(&host, pat))
        {
            return Err(format!(
                "Host '{host}' is not in plugin '{plugin_id}' allowedHosts."
            ));
        }

        let method = match req
            .method
            .as_deref()
            .unwrap_or("GET")
            .to_ascii_uppercase()
            .as_str()
        {
            "GET" => reqwest::Method::GET,
            "POST" => reqwest::Method::POST,
            "HEAD" => reqwest::Method::HEAD,
            other => return Err(format!("Unsupported plugin HTTP method: {other}")),
        };
        let mut builder = client
            .request(method, parsed.as_str())
            .timeout(Duration::from_secs(15))
            .header(
                "User-Agent",
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
            );
        if let Some(headers) = req.headers {
            for (k, v) in headers {
                let kl = k.to_ascii_lowercase();
                if matches!(kl.as_str(), "host" | "cookie" | "origin" | "referer") {
                    continue;
                }
                builder = builder.header(k, v);
            }
        }
        if let Some(body) = req.body {
            if body.len() > MAX_PLUGIN_HTTP_BODY_BYTES {
                return Err("Plugin HTTP request body exceeds 5 MiB limit.".into());
            }
            builder = builder.body(body);
        }

        let resp = builder
            .send()
            .await
            .map_err(|e| format!("Plugin HTTP request failed: {e}"))?;
        let final_host = resp.url().host_str().unwrap_or("").to_ascii_lowercase();
        if is_private_or_local_host(&final_host) && !allow_local {
            return Err("Plugin HTTP redirect to private host blocked.".into());
        }
        let status = resp.status().as_u16();
        let content_type = resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("text/plain")
            .to_string();
        let bytes = resp
            .bytes()
            .await
            .map_err(|e| format!("Failed reading plugin HTTP response: {e}"))?;
        if bytes.len() > MAX_PLUGIN_HTTP_BODY_BYTES {
            return Err("Plugin HTTP response exceeds 5 MiB cap.".into());
        }
        let body = String::from_utf8_lossy(&bytes).into_owned();
        Ok(PluginHttpResponse {
            status,
            content_type,
            body,
        })
    }

    /// Scans the user-configured folder for `cadence.local-library` and indexes canonical file paths.
    pub fn scan_local_library(&self, query: Option<&str>) -> Result<Vec<Track>, String> {
        let (folder_raw, recursive) = {
            let guard = self
                .registry
                .read()
                .map_err(|_| "Plugin lock poisoned".to_string())?;
            let meta = guard
                .installed
                .get("cadence.local-library")
                .ok_or_else(|| "Local Music Library plugin is not installed.".to_string())?;
            if !meta.enabled {
                return Ok(Vec::new());
            }
            let fp = meta
                .settings
                .get("folderPath")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            let rec = meta
                .settings
                .get("recursive")
                .and_then(|v| v.as_bool())
                .unwrap_or(true);
            (fp, rec)
        };
        if folder_raw.is_empty() {
            return Ok(Vec::new());
        }
        let root = fs::canonicalize(&folder_raw)
            .map_err(|e| format!("Configured music folder not accessible: {e}"))?;
        if !root.is_dir() {
            return Err("Configured music folder path is not a directory.".into());
        }

        let mut files: Vec<PathBuf> = Vec::new();
        collect_audio_files(&root, recursive, &mut files, MAX_LOCAL_SCAN_TRACKS);

        let q_low = query.unwrap_or("").trim().to_ascii_lowercase();
        let mut tracks = Vec::with_capacity(files.len().min(256));
        let mut new_index = HashMap::with_capacity(files.len());

        for path in files {
            let ext = path
                .extension()
                .and_then(|e| e.to_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            let Some((_, mime)) = AUDIO_EXTENSIONS.iter().find(|(e, _)| *e == ext) else {
                continue;
            };
            let canonical = match fs::canonicalize(&path) {
                Ok(c) if c.starts_with(&root) => c,
                _ => continue,
            };
            let key = sha256_hex(canonical.to_string_lossy().as_bytes())[..16].to_string();
            let stem = canonical
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or("Unknown Track")
                .trim();
            let (artist, title) = parse_local_filename(stem, canonical.parent());
            let album = canonical
                .parent()
                .and_then(|p| p.file_name())
                .and_then(|n| n.to_str())
                .unwrap_or("Local Library")
                .to_string();

            new_index.insert(key.clone(), (canonical.clone(), (*mime).to_string()));
            if !q_low.is_empty() {
                let hay = format!("{title} {artist} {album}").to_ascii_lowercase();
                if !q_low.split_whitespace().all(|tok| hay.contains(tok)) {
                    continue;
                }
            }
            tracks.push(Track {
                id: format!("local:{key}"),
                title,
                artist,
                album,
                duration_ms: 0,
                artwork_url: String::new(),
                provider: ProviderKind::Local,
                source_id: key,
                external_url: String::new(),
                played_at: None,
                platform: Some(ext.to_ascii_uppercase()),
            });
        }

        if let Ok(mut idx) = self.local_track_index.write() {
            *idx = new_index;
        }
        tracks.sort_by(|a, b| {
            a.title
                .to_ascii_lowercase()
                .cmp(&b.title.to_ascii_lowercase())
        });
        Ok(tracks)
    }

    pub fn resolve_local_track(&self, source_id: &str) -> Result<ResolvedStream, String> {
        let lookup = self
            .local_track_index
            .read()
            .ok()
            .and_then(|g| g.get(source_id).cloned());
        let (path, mime) = match lookup {
            Some(pair) => pair,
            None => {
                let _ = self.scan_local_library(None)?;
                self.local_track_index
                    .read()
                    .ok()
                    .and_then(|g| g.get(source_id).cloned())
                    .ok_or_else(|| {
                        "Local file not found — verify your Local Music Library folder in Plugins."
                            .to_string()
                    })?
            }
        };
        if !path.is_file() {
            return Err("Local audio file was moved or deleted.".into());
        }
        let ext = path
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("AUDIO")
            .to_ascii_uppercase();
        Ok(ResolvedStream {
            url: format!("local-file:{}", path.to_string_lossy()),
            mime_type: mime,
            bitrate: 320_000,
            is_hls: false,
            quality_label: format!("Local · {ext} Direct"),
            user_agent: "Cadence/1.3".into(),
            referer: None,
            auth_header: None,
            provider: ProviderKind::Local,
            cached_at_epoch: epoch_now(),
            warmed_head: None,
        })
    }
}

fn collect_audio_files(dir: &Path, recursive: bool, out: &mut Vec<PathBuf>, max_files: usize) {
    if out.len() >= max_files {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        if out.len() >= max_files {
            break;
        }
        let path = entry.path();
        if path.is_dir() {
            if recursive {
                collect_audio_files(&path, true, out, max_files);
            }
        } else if let Some(ext) = path.extension().and_then(|e| e.to_str()) {
            let low = ext.to_ascii_lowercase();
            if AUDIO_EXTENSIONS.iter().any(|(e, _)| *e == low) {
                out.push(path);
            }
        }
    }
}

fn parse_local_filename(stem: &str, parent: Option<&Path>) -> (String, String) {
    let cleaned = stem
        .trim_start_matches(|c: char| c.is_ascii_digit() || c == '.' || c == ' ')
        .trim_start_matches('-')
        .trim();
    let working = if cleaned.is_empty() { stem } else { cleaned };
    if let Some((a, t)) = working.split_once(" - ") {
        let a_t = a.trim();
        let t_t = t.trim();
        if !a_t.is_empty() && !t_t.is_empty() {
            return (a_t.to_string(), t_t.to_string());
        }
    }
    let folder_artist = parent
        .and_then(|p| p.file_name())
        .and_then(|n| n.to_str())
        .unwrap_or("Local Artist")
        .to_string();
    (folder_artist, working.to_string())
}
