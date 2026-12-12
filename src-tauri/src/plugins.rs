use flate2::read::DeflateDecoder;
use reqwest::Client;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::sync::RwLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use url::Url;

use crate::account_crypto::sha256_hex;
use crate::models::{PluginStateEntry, ProviderKind, ResolvedStream, Track};
use crate::store::atomic_replace_file;
use crate::stream_proxy::{is_private_or_local_host, validate_public_http_url};

const PLUGIN_SCHEMA_VERSION: u32 = 1;
const MAX_ZIP_ENTRIES: usize = 128;
const MAX_ZIP_FILE_BYTES: usize = 10 * 1024 * 1024;
const MAX_ZIP_TOTAL_BYTES: usize = 25 * 1024 * 1024;
const MAX_PLUGIN_HTTP_BODY_BYTES: usize = 5 * 1024 * 1024;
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
pub struct PluginContributions {
    pub themes: Vec<PluginThemeContribution>,
    pub shaders: Vec<PluginShaderContribution>,
    pub eq_presets: Vec<PluginEqPresetContribution>,
    pub audio_dsp: Vec<PluginDspFilterContribution>,
    pub providers: Vec<PluginProviderContribution>,
    pub commands: Vec<PluginCommandContribution>,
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

#[derive(Clone)]
struct BundledPluginDef {
    manifest: PluginManifest,
    entry_js: Option<&'static str>,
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

fn validate_relative_subpath(rel: &str) -> Result<PathBuf, String> {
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
    // Locate End of Central Directory (EOCD) signature 0x06054b50 scanning backward up to 65 KiB
    let min_eocd = zip_bytes.len().saturating_sub(65_557);
    let mut eocd_pos = None;
    for i in (min_eocd..=zip_bytes.len() - 22).rev() {
        if zip_bytes[i..i + 4] == [0x50, 0x4b, 0x05, 0x06] {
            eocd_pos = Some(i);
            break;
        }
    }
    let eocd = eocd_pos.ok_or_else(|| "Invalid .cadence-plugin zip archive (missing EOCD).".to_string())?;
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
        return Err(format!("Plugin archive entry count out of bounds ({total_entries})."));
    }
    if cd_offset.checked_add(cd_size).map(|e| e > zip_bytes.len()).unwrap_or(true) {
        return Err("Corrupted plugin zip central directory bounds.".into());
    }

    fs::create_dir_all(dest_dir).map_err(|e| format!("Failed creating plugin dir: {e}"))?;
    let mut cursor = cd_offset;
    let mut total_written = 0usize;

    for _ in 0..total_entries {
        if cursor + 46 > cd_offset + cd_size || zip_bytes[cursor..cursor + 4] != [0x50, 0x4b, 0x01, 0x02] {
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
        let name_len = u16::from_le_bytes([zip_bytes[cursor + 28], zip_bytes[cursor + 29]]) as usize;
        let extra_len = u16::from_le_bytes([zip_bytes[cursor + 30], zip_bytes[cursor + 31]]) as usize;
        let comment_len = u16::from_le_bytes([zip_bytes[cursor + 32], zip_bytes[cursor + 33]]) as usize;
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

        // Reject Unix symlinks (mode 0120000)
        if ((ext_attr >> 16) & 0o170000) == 0o120000 {
            return Err(format!("Symlinks are not permitted in plugin packages: {raw_name}"));
        }
        if raw_name.ends_with('/') {
            continue;
        }
        let rel = validate_relative_subpath(raw_name)?;
        if uncomp_size > MAX_ZIP_FILE_BYTES {
            return Err(format!("Plugin file exceeds 10 MiB cap: {raw_name}"));
        }
        if lfh_offset + 30 > zip_bytes.len() || zip_bytes[lfh_offset..lfh_offset + 4] != [0x50, 0x4b, 0x03, 0x04] {
            return Err("Corrupted zip local file header.".into());
        }
        let lfh_name_len = u16::from_le_bytes([zip_bytes[lfh_offset + 26], zip_bytes[lfh_offset + 27]]) as usize;
        let lfh_extra_len = u16::from_le_bytes([zip_bytes[lfh_offset + 28], zip_bytes[lfh_offset + 29]]) as usize;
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
            other => return Err(format!("Unsupported zip compression method {other} in {raw_name}.")),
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

const PRISM_CAUSTICS_FRAG: &str = r#"#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;
uniform float uTime;
uniform vec2 uResolution;
uniform float uBass;
uniform float uMid;
uniform float uTreble;
uniform float uBeatPulse;
uniform float uReactivity;
uniform float uCalm;
uniform float uPolarity;
uniform vec3 uColor0;
uniform vec3 uColor1;
uniform vec3 uColor2;
uniform vec3 uColor3;

void main() {
  vec2 uv = (vUv - 0.5) * vec2(uResolution.x / max(uResolution.y, 1.0), 1.0);
  float t = uTime * 0.24;
  float energy = (uBass * 0.55 + uMid * 0.3 + uTreble * 0.15) * uReactivity;
  vec2 p = uv * (2.6 + energy * 0.45);
  float c = 0.0;
  for (int i = 0; i < 4; i++) {
    float fi = float(i) + 1.0;
    p += vec2(
      sin(p.y * (1.2 + fi * 0.35) + t * (0.7 + fi * 0.18)),
      cos(p.x * (1.1 + fi * 0.28) - t * (0.6 + fi * 0.15))
    ) * (0.36 / fi);
    c += abs(sin(p.x + p.y + t * 0.4)) / fi;
  }
  float ridge = pow(clamp(1.0 - abs(c - 1.15) * 0.9, 0.0, 1.0), 2.4);
  vec3 base = mix(uColor0, uColor1, smoothstep(-0.6, 0.7, uv.y + sin(t + uv.x) * 0.2));
  vec3 accent = mix(uColor2, uColor3, clamp(ridge + uBeatPulse * 0.35, 0.0, 1.0));
  vec3 col = mix(base, accent, ridge * (0.38 + energy * 0.32) * (1.0 - uCalm * 0.45));
  col = mix(col, 1.0 - (1.0 - col) * 0.85, uPolarity * 0.25);
  fragColor = vec4(col, 1.0);
}
"#;

const VELVET_RIBBON_FRAG: &str = r#"#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;
uniform float uTime;
uniform vec2 uResolution;
uniform float uBass;
uniform float uMid;
uniform float uBeatPulse;
uniform float uReactivity;
uniform float uCalm;
uniform vec3 uColor0;
uniform vec3 uColor1;
uniform vec3 uColor2;
uniform vec3 uColor3;

void main() {
  vec2 uv = vUv;
  float t = uTime * 0.28;
  float react = (uBass * 0.65 + uMid * 0.35 + uBeatPulse * 0.4) * uReactivity;
  float wave1 = sin(uv.x * 4.5 + t) * 0.16 + sin(uv.x * 9.0 - t * 1.4) * (0.04 + react * 0.05);
  float wave2 = cos(uv.x * 3.8 - t * 0.85) * 0.18 + sin(uv.x * 7.2 + t * 1.1) * 0.04;
  float d1 = exp(-abs(uv.y - (0.46 + wave1)) * 7.5);
  float d2 = exp(-abs(uv.y - (0.56 + wave2)) * 6.5);
  vec3 bg = mix(uColor0, uColor1, smoothstep(0.0, 1.0, uv.y * 0.8 + uv.x * 0.2));
  vec3 ribbon = uColor2 * d1 * (0.65 + react * 0.4) + uColor3 * d2 * (0.5 + uMid * 0.35);
  vec3 col = bg + ribbon * (1.0 - uCalm * 0.45);
  fragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}
"#;

const SUBSONIC_PLUGIN_JS: &str = r#"
// Official Cadence Subsonic / Navidrome / OpenSubsonic Sandboxed Provider Plugin
function buildUrl(baseUrl, endpoint, params) {
  const clean = String(baseUrl || "").trim().replace(/\/+$/, "");
  const q = new URLSearchParams(params);
  return `${clean}/rest/${endpoint}?${q.toString()}`;
}

function authParams(settings) {
  return {
    u: String(settings.username || "").trim(),
    p: String(settings.password || ""),
    v: "1.16.1",
    c: "Cadence",
    f: "json",
  };
}

cadence.registerProvider({
  async search(query, settings) {
    const baseUrl = String(settings.serverUrl || "").trim();
    if (!baseUrl || !settings.username) {
      return [];
    }
    const url = buildUrl(baseUrl, "search3.view", {
      ...authParams(settings),
      query: String(query || "").trim(),
      songCount: "20",
      albumCount: "0",
      artistCount: "0",
    });
    const res = await cadence.http.fetch({ url, method: "GET" });
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`Subsonic server HTTP ${res.status}`);
    }
    const parsed = JSON.parse(res.body);
    const root = parsed["subsonic-response"] || {};
    if (root.status !== "ok") {
      throw new Error(root.error?.message || "Subsonic API error");
    }
    const songs = root.searchResult3?.song || [];
    return songs.map((s) => ({
      id: `plugin:cadence.subsonic-navidrome:${s.id}`,
      title: String(s.title || "Untitled"),
      artist: String(s.artist || "Unknown Artist"),
      album: String(s.album || ""),
      durationMs: Math.max(0, Math.round(Number(s.duration || 0) * 1000)),
      artworkUrl: s.coverArt
        ? buildUrl(baseUrl, "getCoverArt.view", { ...authParams(settings), id: String(s.coverArt), size: "300" })
        : "",
      provider: "plugin",
      sourceId: `cadence.subsonic-navidrome:${s.id}`,
      externalUrl: baseUrl,
    }));
  },

  async resolveStream(track, settings) {
    const baseUrl = String(settings.serverUrl || "").trim();
    const rawId = String(track.sourceId || "").replace(/^cadence\.subsonic-navidrome:/, "");
    if (!baseUrl || !rawId) {
      throw new Error("Configure your Subsonic/Navidrome Server URL in Plugins settings.");
    }
    const url = buildUrl(baseUrl, "stream.view", {
      ...authParams(settings),
      id: rawId,
    });
    return {
      url,
      mimeType: "audio/mpeg",
      bitrate: 320000,
      qualityLabel: "Navidrome · Direct",
    };
  },
});
"#;

fn bundled_official_plugins() -> Vec<BundledPluginDef> {
    vec![
        BundledPluginDef {
            manifest: PluginManifest {
                schema_version: 1,
                id: "cadence.local-library".into(),
                name: "Local Music Library".into(),
                version: "1.0.0".into(),
                author: "Cadence Official".into(),
                description: "Index and play local MP3, FLAC, WAV, OGG, M4A, and Opus music folders directly through Cadence's 10-band Web Audio EQ.".into(),
                min_app_version: "1.3.0".into(),
                official: true,
                category: "providers".into(),
                license: "MIT".into(),
                homepage: "https://cadence.app/plugins/local-library".into(),
                entry: None,
                sha256: None,
                permissions: vec![
                    "provider:search".into(),
                    "provider:stream".into(),
                    "local-folders".into(),
                    "commands".into(),
                ],
                allowed_hosts: Vec::new(),
                contributions: PluginContributions {
                    providers: vec![PluginProviderContribution {
                        id: "local".into(),
                        label: "Local Files".into(),
                        badge: "LOCAL".into(),
                        kind: "local-folder".into(),
                    }],
                    commands: vec![PluginCommandContribution {
                        id: "rescan".into(),
                        title: "Rescan Local Music Folder".into(),
                        hint: Some("Refresh tracks from your configured folder".into()),
                    }],
                    ..Default::default()
                },
                settings_schema: vec![
                    PluginSettingField {
                        key: "folderPath".into(),
                        field_type: "folder".into(),
                        label: "Music Folder Path".into(),
                        description: Some("Full path to a local folder containing audio files (MP3, FLAC, WAV, OGG, M4A, Opus).".into()),
                        default: json!(""),
                        placeholder: Some(r"C:\Users\You\Music".into()),
                        secret: false,
                    },
                    PluginSettingField {
                        key: "recursive".into(),
                        field_type: "boolean".into(),
                        label: "Scan Subfolders".into(),
                        description: Some("Include nested album and artist folders.".into()),
                        default: json!(true),
                        placeholder: None,
                        secret: false,
                    },
                ],
            },
            entry_js: None,
        },
        BundledPluginDef {
            manifest: PluginManifest {
                schema_version: 1,
                id: "cadence.audiophile-eq-pack".into(),
                name: "Studio & Headphone EQ Pack".into(),
                version: "1.0.0".into(),
                author: "Cadence Official".into(),
                description: "8 calibrated reference curves (Harman Over-Ear, Harman IEM, Studio Reference, Vinyl Warmth, Acoustic Intimate, Vocal Presence, Club Sub-Bass, Broadcast Clarity). Zero JavaScript.".into(),
                min_app_version: "1.3.0".into(),
                official: true,
                category: "audio".into(),
                license: "MIT".into(),
                homepage: "https://cadence.app/plugins/audiophile-eq-pack".into(),
                entry: None,
                sha256: None,
                permissions: vec!["eq-presets".into()],
                allowed_hosts: Vec::new(),
                contributions: PluginContributions {
                    eq_presets: vec![
                        PluginEqPresetContribution {
                            name: "Harman Over-Ear".into(),
                            bands: vec![3.5, 2.5, 1.0, -0.5, 0.0, 0.5, 1.5, 2.5, 1.5, 0.5],
                            preamp_db: Some(-1.0),
                        },
                        PluginEqPresetContribution {
                            name: "Harman IEM".into(),
                            bands: vec![4.5, 3.0, 0.5, -1.0, 0.0, 1.0, 2.5, 3.0, 1.0, 0.0],
                            preamp_db: Some(-1.5),
                        },
                        PluginEqPresetContribution {
                            name: "Studio Reference".into(),
                            bands: vec![0.5, 0.5, 0.0, 0.0, 0.0, 0.0, 0.5, 0.5, 0.5, 0.5],
                            preamp_db: Some(0.0),
                        },
                        PluginEqPresetContribution {
                            name: "Vinyl Warmth".into(),
                            bands: vec![2.5, 3.0, 2.0, 1.0, 0.0, -0.5, -1.0, -1.5, -2.5, -3.5],
                            preamp_db: Some(-0.5),
                        },
                        PluginEqPresetContribution {
                            name: "Acoustic Intimate".into(),
                            bands: vec![1.0, 1.5, 1.0, 0.5, 1.0, 1.5, 2.0, 2.5, 2.0, 1.5],
                            preamp_db: Some(-0.5),
                        },
                        PluginEqPresetContribution {
                            name: "Vocal Presence".into(),
                            bands: vec![-1.5, -1.0, -0.5, 0.5, 2.0, 3.5, 4.0, 2.5, 1.0, 0.5],
                            preamp_db: Some(-1.0),
                        },
                        PluginEqPresetContribution {
                            name: "Club Sub-Bass".into(),
                            bands: vec![6.5, 5.5, 3.5, 1.0, -0.5, -0.5, 1.0, 2.0, 2.5, 2.0],
                            preamp_db: Some(-2.0),
                        },
                        PluginEqPresetContribution {
                            name: "Broadcast Clarity".into(),
                            bands: vec![-3.0, -1.5, 0.0, 1.0, 2.5, 3.0, 2.5, 1.5, 0.5, -1.0],
                            preamp_db: Some(0.0),
                        },
                    ],
                    ..Default::default()
                },
                settings_schema: Vec::new(),
            },
            entry_js: None,
        },
        BundledPluginDef {
            manifest: PluginManifest {
                schema_version: 1,
                id: "cadence.shader-atelier".into(),
                name: "Shader & Theme Atelier".into(),
                version: "1.0.0".into(),
                author: "Cadence Official".into(),
                description: "Adds two curated WebGL2 shaders (Prism Caustics & Velvet Ribbon) paired with Obsidian Gold and Kyoto Cedar theme worlds. Pure declarative pack.".into(),
                min_app_version: "1.3.0".into(),
                official: true,
                category: "visuals".into(),
                license: "MIT".into(),
                homepage: "https://cadence.app/plugins/shader-atelier".into(),
                entry: None,
                sha256: None,
                permissions: vec!["themes".into(), "shaders".into()],
                allowed_hosts: Vec::new(),
                contributions: PluginContributions {
                    themes: vec![
                        PluginThemeContribution {
                            id: "plugin-obsidian-gold".into(),
                            name: "Obsidian Gold".into(),
                            polarity: "dark".into(),
                            accent: "#e2b857".into(),
                            base: "#0b0a09".into(),
                            secondary: "#f4d793".into(),
                            default_shader: "plugin-prism-caustics".into(),
                        },
                        PluginThemeContribution {
                            id: "plugin-kyoto-cedar".into(),
                            name: "Kyoto Cedar".into(),
                            polarity: "dark".into(),
                            accent: "#d97757".into(),
                            base: "#100d0b".into(),
                            secondary: "#8ab89c".into(),
                            default_shader: "plugin-velvet-ribbon".into(),
                        },
                    ],
                    shaders: vec![
                        PluginShaderContribution {
                            id: "plugin-prism-caustics".into(),
                            name: "Prism Caustics".into(),
                            description: "Iterative harmonic caustic ridges reacting softly to bass and beats".into(),
                            category: "optical".into(),
                            fill_scale: Some(0.75),
                            fragment_source: PRISM_CAUSTICS_FRAG.into(),
                        },
                        PluginShaderContribution {
                            id: "plugin-velvet-ribbon".into(),
                            name: "Velvet Ribbon".into(),
                            description: "Dual luminous satin ribbons flowing smoothly across the stage".into(),
                            category: "organic".into(),
                            fill_scale: Some(0.68),
                            fragment_source: VELVET_RIBBON_FRAG.into(),
                        },
                    ],
                    ..Default::default()
                },
                settings_schema: Vec::new(),
            },
            entry_js: None,
        },
        BundledPluginDef {
            manifest: PluginManifest {
                schema_version: 1,
                id: "cadence.subsonic-navidrome".into(),
                name: "Subsonic / Navidrome".into(),
                version: "1.0.0".into(),
                author: "Cadence Official".into(),
                description: "Stream your self-hosted Navidrome, Subsonic, or OpenSubsonic music library directly through Cadence's 10-band Web Audio EQ.".into(),
                min_app_version: "1.3.0".into(),
                official: true,
                category: "providers".into(),
                license: "MIT".into(),
                homepage: "https://cadence.app/plugins/subsonic-navidrome".into(),
                entry: Some("index.js".into()),
                sha256: None,
                permissions: vec![
                    "provider:search".into(),
                    "provider:stream".into(),
                    "network".into(),
                    "network:local".into(),
                ],
                allowed_hosts: Vec::new(),
                contributions: PluginContributions {
                    providers: vec![PluginProviderContribution {
                        id: "cadence.subsonic-navidrome".into(),
                        label: "Navidrome".into(),
                        badge: "SUBSONIC".into(),
                        kind: "worker".into(),
                    }],
                    ..Default::default()
                },
                settings_schema: vec![
                    PluginSettingField {
                        key: "serverUrl".into(),
                        field_type: "url".into(),
                        label: "Server URL".into(),
                        description: Some("Base URL of your Navidrome / Subsonic server (e.g. http://192.168.1.10:4533 or https://music.yourdomain.com).".into()),
                        default: json!(""),
                        placeholder: Some("http://127.0.0.1:4533".into()),
                        secret: false,
                    },
                    PluginSettingField {
                        key: "username".into(),
                        field_type: "text".into(),
                        label: "Username".into(),
                        description: None,
                        default: json!(""),
                        placeholder: Some("listener".into()),
                        secret: false,
                    },
                    PluginSettingField {
                        key: "password".into(),
                        field_type: "password".into(),
                        label: "Password / Token".into(),
                        description: Some("Stored locally inside your plugin settings.".into()),
                        default: json!(""),
                        placeholder: Some("••••••••".into()),
                        secret: true,
                    },
                ],
            },
            entry_js: Some(SUBSONIC_PLUGIN_JS),
        },
    ]
}

pub struct PluginManager {
    plugins_dir: PathBuf,
    registry: RwLock<PluginRegistryFile>,
    local_track_index: RwLock<HashMap<String, (PathBuf, String)>>,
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
        }
    }

    fn registry_path(&self) -> PathBuf {
        self.plugins_dir.join("registry.json")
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

    pub fn get_catalog_url(&self) -> String {
        self.registry
            .read()
            .map(|g| g.catalog_url.clone())
            .unwrap_or_default()
    }

    pub fn set_catalog_url(&self, raw: &str) -> Result<String, String> {
        let trimmed = raw.trim().to_string();
        if !trimmed.is_empty() {
            let parsed = validate_public_http_url(&trimmed)?;
            if parsed.scheme() != "https" {
                return Err("Remote plugin catalog URL must use https://.".into());
            }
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
            // Also permit host from explicitly configured serverUrl setting (e.g. Navidrome)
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
                            match validate_relative_subpath(entry)
                                .and_then(|rel| {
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

    pub async fn get_official_catalog(&self, client: &Client) -> Vec<OfficialCatalogEntry> {
        let installed_map: HashMap<String, bool> = self
            .registry
            .read()
            .map(|g| {
                g.installed
                    .iter()
                    .map(|(k, v)| (k.clone(), v.enabled))
                    .collect()
            })
            .unwrap_or_default();

        let mut entries: Vec<OfficialCatalogEntry> = bundled_official_plugins()
            .into_iter()
            .map(|b| {
                let installed = installed_map.contains_key(&b.manifest.id);
                let enabled = installed_map.get(&b.manifest.id).copied().unwrap_or(false);
                OfficialCatalogEntry {
                    manifest: b.manifest,
                    download_url: None,
                    bundled: true,
                    installed,
                    enabled,
                }
            })
            .collect();

        let remote_url = self.get_catalog_url();
        if !remote_url.is_empty() && validate_public_http_url(&remote_url).is_ok() {
            if let Ok(resp) = client
                .get(&remote_url)
                .timeout(Duration::from_secs(10))
                .header("User-Agent", "Cadence/1.3")
                .send()
                .await
            {
                if resp.status().is_success() {
                    if let Ok(val) = resp.json::<Value>().await {
                        if let Some(arr) = val.get("plugins").and_then(|v| v.as_array()) {
                            let existing_ids: HashSet<String> =
                                entries.iter().map(|e| e.manifest.id.clone()).collect();
                            for item in arr.iter().take(64) {
                                let Ok(mut manifest) = serde_json::from_value::<PluginManifest>(
                                    item.get("manifest").cloned().unwrap_or_else(|| item.clone()),
                                ) else {
                                    continue;
                                };
                                if existing_ids.contains(&manifest.id) || validate_manifest(&manifest).is_err() {
                                    continue;
                                }
                                let download_url = item
                                    .get("downloadUrl")
                                    .and_then(|v| v.as_str())
                                    .map(str::to_string);
                                if let Some(ref du) = download_url {
                                    if validate_public_http_url(du).is_err() {
                                        continue;
                                    }
                                }
                                manifest.official = true;
                                let installed = installed_map.contains_key(&manifest.id);
                                let enabled = installed_map.get(&manifest.id).copied().unwrap_or(false);
                                entries.push(OfficialCatalogEntry {
                                    manifest,
                                    download_url,
                                    bundled: false,
                                    installed,
                                    enabled,
                                });
                            }
                        }
                    }
                }
            }
        }
        entries
    }

    pub async fn install_official(
        &self,
        client: &Client,
        plugin_id: &str,
        approved_permissions: Vec<String>,
    ) -> Result<InstalledPluginRecord, String> {
        validate_plugin_id(plugin_id)?;
        if let Some(bundled) = bundled_official_plugins()
            .into_iter()
            .find(|b| b.manifest.id == plugin_id)
        {
            let target_dir = self.plugins_dir.join(&bundled.manifest.id);
            fs::create_dir_all(&target_dir)
                .map_err(|e| format!("Failed creating plugin folder: {e}"))?;
            let manifest_json = serde_json::to_vec_pretty(&bundled.manifest)
                .map_err(|e| format!("Failed serializing manifest: {e}"))?;
            fs::write(target_dir.join("cadence-plugin.json"), &manifest_json)
                .map_err(|e| format!("Failed writing plugin manifest: {e}"))?;
            if let (Some(entry_name), Some(entry_code)) =
                (&bundled.manifest.entry, bundled.entry_js)
            {
                let rel = validate_relative_subpath(entry_name)?;
                fs::write(target_dir.join(rel), entry_code.as_bytes())
                    .map_err(|e| format!("Failed writing plugin script: {e}"))?;
            }
            return self.register_installed_dir(
                bundled.manifest,
                "official".into(),
                target_dir,
                approved_permissions,
            );
        }

        // Check remote official catalog if configured
        let catalog = self.get_official_catalog(client).await;
        let entry = catalog
            .into_iter()
            .find(|e| e.manifest.id == plugin_id)
            .ok_or_else(|| format!("Official plugin '{plugin_id}' not found in catalog."))?;
        let dl_url = entry
            .download_url
            .ok_or_else(|| "Catalog entry missing downloadUrl.".to_string())?;
        let parsed = validate_public_http_url(&dl_url)?;
        if parsed.scheme() != "https" {
            return Err("Official plugin downloads must use https://.".into());
        }
        let resp = client
            .get(parsed.as_str())
            .timeout(Duration::from_secs(20))
            .send()
            .await
            .map_err(|e| format!("Failed downloading plugin package: {e}"))?;
        if !resp.status().is_success() {
            return Err(format!("Plugin download returned HTTP {}", resp.status().as_u16()));
        }
        let bytes = resp
            .bytes()
            .await
            .map_err(|e| format!("Failed reading plugin package: {e}"))?;
        if bytes.len() > MAX_ZIP_TOTAL_BYTES {
            return Err("Downloaded plugin package exceeds 25 MiB limit.".into());
        }
        if let Some(ref expected_sha) = entry.manifest.sha256 {
            let actual = sha256_hex(&bytes);
            if !actual.eq_ignore_ascii_case(expected_sha.trim()) {
                return Err("SHA-256 integrity mismatch for downloaded plugin package.".into());
            }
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
        // Single-file JSON declarative manifest (.json)
        let trimmed_start = bytes.iter().position(|b| !b.is_ascii_whitespace()).unwrap_or(0);
        if bytes.get(trimmed_start) == Some(&b'{') {
            let manifest: PluginManifest = serde_json::from_slice(bytes)
                .map_err(|e| format!("Invalid plugin JSON manifest: {e}"))?;
            validate_manifest(&manifest)?;
            if manifest.entry.as_deref().map(|s| !s.trim().is_empty()).unwrap_or(false) {
                return Err(
                    "Scripted plugins with an 'entry' file must be installed as a .cadence-plugin (.zip) package or folder."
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

        // ZIP (.cadence-plugin) package — extract into staging temp folder, validate, then swap into place
        let stage_dir = self.plugins_dir.join(format!(".stage-{}", epoch_now()));
        let _ = fs::remove_dir_all(&stage_dir);
        let extract_res = extract_zip_package(bytes, &stage_dir);
        if let Err(e) = extract_res {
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
            // Only remove files inside Cadence's managed plugins_dir (never delete a user's Developer Mode folder!)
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

    /// SSRF-protected, per-plugin host-allowlisted HTTP proxy for sandboxed JS plugins.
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

        let parsed = Url::parse(req.url.trim()).map_err(|_| "Invalid plugin request URL.".to_string())?;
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

        // Enforce host allowlist: manifest.allowed_hosts OR user-configured serverUrl host
        let mut allowed_hosts: Vec<String> = manifest.allowed_hosts.clone();
        if let Some(cfg_url) = meta.settings.get("serverUrl").and_then(|v| v.as_str()) {
            if let Ok(u) = Url::parse(cfg_url.trim()) {
                if let Some(h) = u.host_str() {
                    allowed_hosts.push(h.to_ascii_lowercase());
                }
            }
        }
        if !allowed_hosts.iter().any(|pat| host_matches_pattern(&host, pat)) {
            return Err(format!(
                "Host '{host}' is not in plugin '{plugin_id}' allowedHosts."
            ));
        }

        let method = match req.method.as_deref().unwrap_or("GET").to_ascii_uppercase().as_str() {
            "GET" => reqwest::Method::GET,
            "POST" => reqwest::Method::POST,
            "HEAD" => reqwest::Method::HEAD,
            other => return Err(format!("Unsupported plugin HTTP method: {other}")),
        };
        let mut builder = client
            .request(method, parsed.as_str())
            .timeout(Duration::from_secs(15))
            .header("User-Agent", format!("Cadence-Plugin/{}", manifest.version));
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
        tracks.sort_by(|a, b| a.title.to_ascii_lowercase().cmp(&b.title.to_ascii_lowercase()));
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
                // Lazy re-index once if app restarted with a favorited local track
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
    // Strip leading track numbers like "01 - " or "02. "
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
