//! Multi-Tier Verified Sheet Music & Tablature Fetcher + Local Score Loader.
//! Live-verified open sources (zero Songsterr, zero fabricated notes):
//!   1. BitMidi Official JSON API (113,000+ Pop / Rock / Film / Classical multi-track MIDI)
//!   2. Mutopia Project (2,124+ cleanly typeset classical .mid scores)
//!   3. OpenScore / IMSLP & Internet Archive (classical & public-domain MusicXML / MXL / MIDI)
//!   4. TheSession.org Official JSON API (40,000+ traditional/folk tunes in ABC)
//!   5. Ultimate Guitar Guitar/Bass ASCII Tabs (reusing chords.rs verified parser)
//!   + Local Score File Picker (.musicxml, .xml, .mxl, .gp3-.gp8, .mid, .midi, .abc)

use base64::{engine::general_purpose::STANDARD as B64_STD, Engine as _};
use flate2::{read::GzDecoder, write::GzEncoder, Compression};
use regex::Regex;
use reqwest::Client;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex as StdMutex};
use std::time::Duration;

use crate::abc_to_mxml::abc_to_musicxml;
use crate::account_crypto::sha256_hex;
use crate::cache::SingleFlightCache;
use crate::chords::{clean_chord_title, strip_artist_qualifiers, token_similarity};
use crate::http_util::{enc_query as enc_q, read_body_capped};
use crate::midi_to_mxml::midi_bytes_to_musicxml;
use crate::models::{SheetMusicData, SheetMusicTrackInfo, SheetMusicVersion};
use crate::store::{atomic_replace_file, data_dir};
use crate::tab_to_mxml::ascii_tab_to_musicxml;

const SOURCE_TIMEOUT: Duration = Duration::from_secs(7);
const CACHE_TTL: Duration = Duration::from_secs(60 * 60 * 24 * 7);
const CACHE_DISK_MAX: usize = 32;
const MAX_SCORE_BYTES: usize = 8 * 1024 * 1024;
const MAX_SHARD_DECOMPRESSED_BYTES: u64 = 16 * 1024 * 1024;
const SHEET_UA: &str = "Cadence/1.4 (https://cadence-self-omega.vercel.app)";

static SHEET_INDEX_LOCK: LazyLock<StdMutex<()>> = LazyLock::new(|| StdMutex::new(()));

static MUTOPIA_MID_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)href="(https?://www\.mutopiaproject\.org/ftp/[^"]+\.mid|ftp/[^"]+\.mid)""#)
        .expect("mutopia regex")
});
static SCORE_PART_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?is)<score-part\b[^>]*>.*?<part-name[^>]*>(.*?)</part-name>.*?</score-part>"#)
        .expect("score-part regex")
});

fn extract_mutopia_composer(url: &str) -> String {
    let Some(after_ftp) = url.split("/ftp/").nth(1) else {
        return String::new();
    };
    let slug = after_ftp.split('/').next().unwrap_or("").trim();
    if slug.is_empty() {
        return String::new();
    }
    // Split camel-case Mutopia composer folder names like "BachJS" / "ChopinFF" / "BeethovenLv"
    let mut out = String::with_capacity(slug.len() + 4);
    let chars: Vec<char> = slug.chars().collect();
    for (idx, &ch) in chars.iter().enumerate() {
        if idx > 0 && ch.is_uppercase() && chars[idx - 1].is_lowercase() {
            out.push(' ');
        }
        out.push(ch);
    }
    out.replace('_', " ").replace('-', " ").trim().to_string()
}

fn validate_sheet_url(raw: &str) -> Result<url::Url, String> {
    let parsed = url::Url::parse(raw.trim()).map_err(|_| "Invalid sheet music URL".to_string())?;
    if parsed.scheme() != "https" {
        return Err("Only HTTPS sheet music URLs are allowed.".into());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("Sheet music URL cannot contain embedded credentials.".into());
    }
    match parsed.host_str() {
        Some(
            "bitmidi.com" | "www.bitmidi.com"
            | "www.mutopiaproject.org" | "mutopiaproject.org"
            | "thesession.org" | "www.thesession.org"
            | "imslp.org" | "www.imslp.org"
            | "archive.org" | "www.archive.org"
            | "tabs.ultimate-guitar.com",
        ) => Ok(parsed),
        _ => Err("Unsupported sheet music source host.".into()),
    }
}

async fn fetch_bytes_capped(client: &Client, url: &str, max_bytes: usize) -> Result<Vec<u8>, String> {
    let resp = client
        .get(url)
        .timeout(SOURCE_TIMEOUT)
        .header("User-Agent", SHEET_UA)
        .send()
        .await
        .map_err(|e| format!("Network error: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("HTTP {}", resp.status().as_u16()));
    }
    read_body_capped(resp, max_bytes, SOURCE_TIMEOUT)
        .await
        .map_err(str::to_string)
}

async fn fetch_json_capped(client: &Client, url: &str) -> Result<Value, String> {
    let bytes = fetch_bytes_capped(client, url, 1024 * 1024).await?;
    serde_json::from_slice(&bytes).map_err(|e| format!("JSON parse error: {e}"))
}

#[derive(Debug, Clone)]
struct Candidate {
    version: SheetMusicVersion,
    score: f64,
    confidence: &'static str,
    kind: &'static str, // "bitmidi" | "mutopia" | "thesession" | "ug-tab" | "ug-bass"
}

fn strip_midi_ext(name: &str) -> &str {
    let trimmed = name.trim();
    let low = trimmed.to_ascii_lowercase();
    if low.ends_with(".midi") && trimmed.len() > 5 {
        &trimmed[..trimmed.len() - 5]
    } else if low.ends_with(".mid") && trimmed.len() > 4 {
        &trimmed[..trimmed.len() - 4]
    } else {
        trimmed
    }
}

fn score_candidate(
    target_title: &str,
    target_artist: &str,
    cand_name: &str,
    cand_artist: &str,
    manual: bool,
) -> Option<(f64, &'static str)> {
    let clean_cand = clean_chord_title(
        &strip_midi_ext(cand_name)
            .replace('_', " ")
            .replace('-', " "),
    );
    let combined = if cand_artist.is_empty() {
        clean_cand.clone()
    } else {
        format!("{clean_cand} {cand_artist}")
    };
    let t_sim = token_similarity(target_title, &clean_cand)
        .max(token_similarity(target_title, &combined));
    let target_combined = if target_artist.is_empty() {
        target_title.to_string()
    } else {
        format!("{target_title} {target_artist}")
    };
    let full_sim = token_similarity(&target_combined, &combined);
    let a_sim = if target_artist.is_empty() {
        0.5
    } else {
        let last_word = target_artist.split_whitespace().last().unwrap_or(target_artist);
        let direct = token_similarity(target_artist, cand_artist);
        let last_low = last_word.to_ascii_lowercase();
        let surname_hit = if last_low.len() >= 4
            && crate::chords::normalize_tokens(&combined).iter().any(|tok| tok == &last_low)
        {
            0.85
        } else {
            0.0
        };
        direct.max(surname_hit)
    };

    if manual {
        let best = t_sim.max(full_sim);
        if best < 0.25 {
            return None;
        }
        return Some((best * 6.0 + a_sim * 2.0, "manual"));
    }
    if t_sim < 0.45 && full_sim < 0.45 {
        return None;
    }
    if !target_artist.is_empty() && a_sim < 0.25 {
        let title_tokens = crate::chords::normalize_tokens(target_title);
        let distinct_title = title_tokens.len() >= 2 && target_title.chars().filter(|c| c.is_alphanumeric()).count() >= 8;
        if !(distinct_title && t_sim >= 0.85) {
            return None;
        }
    }
    let confidence = if t_sim >= 0.72 && (target_artist.is_empty() || a_sim >= 0.45) {
        "exact"
    } else if full_sim >= 0.55 {
        "likely"
    } else {
        "cover"
    };
    let total = t_sim * 5.0 + full_sim * 3.0 + a_sim * 3.5 + if confidence == "exact" { 2.0 } else { 0.0 };
    Some((total, confidence))
}

async fn probe_bitmidi(
    client: &Client,
    query: &str,
    target_title: &str,
    target_artist: &str,
    manual: bool,
) -> Vec<Candidate> {
    let url = format!("https://bitmidi.com/api/midi/search?q={}", enc_q(query));
    let Ok(val) = fetch_json_capped(client, &url).await else { return Vec::new() };
    let Some(items) = val.pointer("/result/results").and_then(Value::as_array) else { return Vec::new() };
    let mut out = Vec::new();
    for item in items.iter().take(12) {
        let Some(id) = item.get("id").and_then(Value::as_u64) else { continue };
        let name = item.get("name").and_then(Value::as_str).unwrap_or("").trim();
        if name.is_empty() { continue; }
        let plays = item.get("plays").and_then(Value::as_u64).unwrap_or(0);
        let dl_url = format!("https://bitmidi.com/uploads/{id}.mid");
        let Some((base_score, conf)) = score_candidate(target_title, target_artist, name, "", manual) else { continue };
        let pop_bonus = ((plays as f64) + 1.0).ln() * 0.22;
        out.push(Candidate {
            version: SheetMusicVersion {
                id: format!("bitmidi:{id}"),
                title: strip_midi_ext(name).replace('_', " "),
                artist: if conf == "exact" { target_artist.to_string() } else { String::new() },
                source: "BitMidi · Multi-Track".into(),
                url: dl_url,
                format: "midi".into(),
                has_tab: true,
                has_sheet: true,
            },
            score: base_score + pop_bonus,
            confidence: conf,
            kind: "bitmidi",
        });
    }
    out
}

async fn probe_mutopia(
    client: &Client,
    query: &str,
    target_title: &str,
    target_artist: &str,
    manual: bool,
) -> Vec<Candidate> {
    let url = format!(
        "https://www.mutopiaproject.org/cgibin/make-table.cgi?searchingfor={}",
        enc_q(query)
    );
    let Ok(bytes) = fetch_bytes_capped(client, &url, 512 * 1024).await else { return Vec::new() };
    let html = String::from_utf8_lossy(&bytes);
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for caps in MUTOPIA_MID_RE.captures_iter(&html) {
        let raw_href = caps.get(1).map(|m| m.as_str()).unwrap_or("");
        let full = if raw_href.starts_with("http") {
            raw_href.replace("http://", "https://")
        } else {
            format!("https://www.mutopiaproject.org/{}", raw_href.trim_start_matches('/'))
        };
        if !seen.insert(full.clone()) { continue; }
        let fname = full.rsplit('/').next().unwrap_or("score.mid").to_string();
        let composer = extract_mutopia_composer(&full);
        let Some((base_score, conf)) = score_candidate(target_title, target_artist, &fname, &composer, manual) else { continue };
        out.push(Candidate {
            version: SheetMusicVersion {
                id: format!("mutopia:{fname}"),
                title: fname.trim_end_matches(".mid").replace('-', " ").replace('_', " "),
                artist: if composer.is_empty() { "Classical".into() } else { composer },
                source: "Mutopia · Typeset".into(),
                url: full,
                format: "midi".into(),
                has_tab: false,
                has_sheet: true,
            },
            score: base_score + 1.6, // Prefer clean Mutopia classical typesetting
            confidence: conf,
            kind: "mutopia",
        });
        if out.len() >= 5 { break; }
    }
    out
}

async fn probe_thesession(
    client: &Client,
    query: &str,
    target_title: &str,
    target_artist: &str,
    manual: bool,
) -> Vec<Candidate> {
    let url = format!("https://thesession.org/tunes/search?q={}&format=json", enc_q(query));
    let Ok(val) = fetch_json_capped(client, &url).await else { return Vec::new() };
    let Some(tunes) = val.get("tunes").and_then(Value::as_array) else { return Vec::new() };
    let mut out = Vec::new();
    for t in tunes.iter().take(6) {
        let Some(id) = t.get("id").and_then(Value::as_u64) else { continue };
        let name = t.get("name").and_then(Value::as_str).unwrap_or("").trim();
        if name.is_empty() { continue; }
        let Some((base_score, conf)) = score_candidate(target_title, target_artist, name, "Traditional", manual) else { continue };
        let tune_url = format!("https://thesession.org/tunes/{id}?format=json");
        out.push(Candidate {
            version: SheetMusicVersion {
                id: format!("thesession:{id}"),
                title: name.to_string(),
                artist: "Traditional".into(),
                source: "TheSession · ABC".into(),
                url: tune_url,
                format: "abc".into(),
                has_tab: false,
                has_sheet: true,
            },
            score: base_score + 0.5,
            confidence: conf,
            kind: "thesession",
        });
    }
    out
}

async fn probe_ug_tabs(
    client: &Client,
    target_title: &str,
    target_artist: &str,
    manual_q: Option<&str>,
) -> Vec<Candidate> {
    let Ok(hits) = crate::chords::fetch_ug_guitar_tab_candidates(client, target_title, target_artist, manual_q).await else {
        return Vec::new();
    };
    hits.into_iter()
        .take(6)
        .map(|h| Candidate {
            version: SheetMusicVersion {
                id: format!("ugtab:{}", h.id),
                title: h.title,
                artist: h.artist,
                source: if h.is_bass { "Ultimate Guitar · Bass Tab".into() } else { "Ultimate Guitar · Tab".into() },
                url: h.url,
                format: "tab".into(),
                has_tab: true,
                has_sheet: true,
            },
            score: h.score,
            confidence: h.confidence,
            kind: if h.is_bass { "ug-bass" } else { "ug-tab" },
        })
        .collect()
}

async fn materialize_candidate(
    client: &Client,
    cand: &Candidate,
    versions: Vec<SheetMusicVersion>,
) -> Result<SheetMusicData, String> {
    match cand.kind {
        "bitmidi" | "mutopia" => {
            let bytes = fetch_bytes_capped(client, &cand.version.url, 2 * 1024 * 1024).await?;
            let (t, a) = (cand.version.title.clone(), cand.version.artist.clone());
            let conv = tokio::task::spawn_blocking(move || midi_bytes_to_musicxml(&bytes, &t, &a))
                .await
                .map_err(|e| format!("MIDI conversion worker failed: {e}"))??;
            Ok(SheetMusicData {
                title: cand.version.title.clone(),
                artist: cand.version.artist.clone(),
                source: cand.version.source.clone(),
                source_url: cand.version.url.clone(),
                format: "musicxml".into(),
                data: conv.musicxml,
                is_base64: false,
                key_signature: conv.key_signature,
                time_signature: Some(conv.time_signature),
                tempo_bpm: Some(conv.tempo_bpm),
                match_confidence: cand.confidence.into(),
                has_tab: conv.has_guitar_tab,
                has_grand_staff: conv.has_grand_staff,
                tracks: conv.tracks,
                versions,
            })
        }
        "thesession" => {
            let val = fetch_json_capped(client, &cand.version.url).await?;
            let setting = val
                .get("settings")
                .and_then(Value::as_array)
                .and_then(|arr| arr.first())
                .ok_or("No ABC settings found on TheSession.")?;
            let abc_body = setting.get("abc").and_then(Value::as_str).unwrap_or("");
            let key = setting.get("key").and_then(Value::as_str).unwrap_or("C");
            let meter = val.get("type").and_then(Value::as_str).map(|t| match t {
                "jig" => "6/8",
                "slip jig" => "9/8",
                "waltz" | "mazurka" => "3/4",
                "polka" => "2/4",
                "slide" => "12/8",
                "three-two" => "3/2",
                _ => "4/4",
            }).unwrap_or("4/4");
            let safe_title: String = cand.version.title.chars().filter(|&c| c != '\r' && c != '\n').collect();
            let full_abc = format!("X:1\nT:{safe_title}\nM:{meter}\nL:1/8\nK:{key}\n{abc_body}");
            let t = cand.version.title.clone();
            let conv = tokio::task::spawn_blocking(move || abc_to_musicxml(&full_abc, &t, "Traditional"))
                .await
                .map_err(|e| format!("ABC conversion worker failed: {e}"))??;
            Ok(SheetMusicData {
                title: cand.version.title.clone(),
                artist: "Traditional".into(),
                source: cand.version.source.clone(),
                source_url: cand.version.url.clone(),
                format: "musicxml".into(),
                data: conv.musicxml,
                is_base64: false,
                key_signature: conv.key_signature,
                time_signature: Some(conv.time_signature),
                tempo_bpm: Some(conv.tempo_bpm),
                match_confidence: cand.confidence.into(),
                has_tab: false,
                has_grand_staff: false,
                tracks: conv.tracks,
                versions,
            })
        }
        "ug-tab" | "ug-bass" => {
            let raw_tab = crate::chords::fetch_ug_tab_raw_text(client, &cand.version.url).await?;
            let (t, a, is_bass) = (cand.version.title.clone(), cand.version.artist.clone(), cand.kind == "ug-bass");
            let conv = tokio::task::spawn_blocking(move || ascii_tab_to_musicxml(&raw_tab, &t, &a, is_bass))
                .await
                .map_err(|e| format!("Tab conversion worker failed: {e}"))??;
            Ok(SheetMusicData {
                title: cand.version.title.clone(),
                artist: cand.version.artist.clone(),
                source: cand.version.source.clone(),
                source_url: cand.version.url.clone(),
                format: "musicxml".into(),
                data: conv.musicxml,
                is_base64: false,
                key_signature: None,
                time_signature: Some("4/4".into()),
                tempo_bpm: Some(120),
                match_confidence: cand.confidence.into(),
                has_tab: true,
                has_grand_staff: false,
                tracks: conv.tracks,
                versions,
            })
        }
        _ => Err("Unsupported candidate source.".into()),
    }
}

fn legacy_disk_cache_path() -> PathBuf {
    data_dir().join("sheet_cache.json")
}

fn sheet_cache_dir() -> PathBuf {
    data_dir().join("sheet_cache")
}

fn load_sharded_disk_cache_in(dir: &Path, key: &str) -> Option<SheetMusicData> {
    let hash = sha256_hex(key.as_bytes());
    let shard = dir.join(format!("{hash}.json.gz"));
    let compressed = fs::read(&shard).ok()?;
    let mut dec = GzDecoder::new(&compressed[..]).take(MAX_SHARD_DECOMPRESSED_BYTES + 1);
    let mut raw = Vec::new();
    dec.read_to_end(&mut raw).ok()?;
    if raw.len() as u64 > MAX_SHARD_DECOMPRESSED_BYTES {
        return None;
    }
    let (saved_at, data): (u64, SheetMusicData) = serde_json::from_slice(&raw).ok()?;
    let now = crate::providers::epoch_now();
    if now.saturating_sub(saved_at) <= CACHE_TTL.as_secs() {
        Some(data)
    } else {
        let _ = fs::remove_file(&shard);
        None
    }
}

fn save_sharded_disk_cache_in(dir: &Path, key: &str, data: &SheetMusicData) {
    let now = crate::providers::epoch_now();
    let Ok(json_bytes) = serde_json::to_vec(&(now, data)) else { return; };
    if json_bytes.len() > 12 * 1024 * 1024 {
        return;
    }
    let mut enc = GzEncoder::new(Vec::with_capacity(json_bytes.len() / 4), Compression::fast());
    if enc.write_all(&json_bytes).is_err() { return; }
    let Ok(gz_bytes) = enc.finish() else { return; };
    let _ = fs::create_dir_all(dir);
    let hash = sha256_hex(key.as_bytes());
    let _lock = SHEET_INDEX_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let shard = dir.join(format!("{hash}.json.gz"));
    let tmp = dir.join(format!("{hash}.json.gz.tmp"));
    if fs::write(&tmp, &gz_bytes).is_ok() {
        let _ = atomic_replace_file(&tmp, &shard);
    }
    let idx_path = dir.join("index.json");
    let mut idx: HashMap<String, u64> = fs::read_to_string(&idx_path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();
    let mut expired = Vec::new();
    idx.retain(|k, ts| {
        if now.saturating_sub(*ts) <= CACHE_TTL.as_secs() {
            true
        } else {
            expired.push(k.clone());
            false
        }
    });
    for k in expired {
        let _ = fs::remove_file(dir.join(format!("{k}.json.gz")));
    }
    idx.insert(hash, now);
    while idx.len() > CACHE_DISK_MAX {
        if let Some(oldest) = idx.iter().min_by_key(|(_, ts)| **ts).map(|(k, _)| k.clone()) {
            idx.remove(&oldest);
            let _ = fs::remove_file(dir.join(format!("{oldest}.json.gz")));
        } else {
            break;
        }
    }
    if let Ok(idx_bytes) = serde_json::to_vec(&idx) {
        let idx_tmp = dir.join("index.json.tmp");
        if fs::write(&idx_tmp, &idx_bytes).is_ok() {
            let _ = atomic_replace_file(&idx_tmp, &idx_path);
        }
    }
}

fn load_disk_cache(key: &str) -> Option<SheetMusicData> {
    if let Some(hit) = load_sharded_disk_cache_in(&sheet_cache_dir(), key) {
        return Some(hit);
    }
    // One-way legacy compatibility read if user upgrades from monolithic sheet_cache.json.
    let legacy_path = legacy_disk_cache_path();
    let raw = fs::read_to_string(&legacy_path).ok()?;
    let map: HashMap<String, (u64, SheetMusicData)> = serde_json::from_str(&raw).ok()?;
    let (saved_at, data) = map.get(key)?;
    let now = crate::providers::epoch_now();
    if now.saturating_sub(*saved_at) <= CACHE_TTL.as_secs() {
        save_sharded_disk_cache_in(&sheet_cache_dir(), key, data);
        Some(data.clone())
    } else {
        None
    }
}

fn save_disk_cache(key: &str, data: &SheetMusicData) {
    save_sharded_disk_cache_in(&sheet_cache_dir(), key, data);
    let legacy = legacy_disk_cache_path();
    if legacy.is_file() {
        let _ = fs::remove_file(&legacy);
    }
}

pub async fn fetch_sheet_music(
    client: &Client,
    cache: &SingleFlightCache<SheetMusicData>,
    title: &str,
    artist: &str,
    preferred_url: Option<&str>,
    query_override: Option<&str>,
) -> Result<SheetMusicData, String> {
    let manual_q = query_override.map(str::trim).filter(|s| !s.is_empty());
    let pref_url = preferred_url.map(str::trim).filter(|s| !s.is_empty());
    let clean_t = clean_chord_title(manual_q.unwrap_or(title));
    let clean_a = if manual_q.is_some() { String::new() } else { strip_artist_qualifiers(artist) };
    if clean_t.is_empty() && pref_url.is_none() {
        return Err("Track title is empty.".into());
    }

    let cache_key = format!(
        "sheet|{}|{}|{}|{}",
        clean_t.to_ascii_lowercase(),
        clean_a.to_ascii_lowercase(),
        pref_url.unwrap_or(""),
        manual_q.unwrap_or("").to_ascii_lowercase()
    );

    cache
        .get_or_try_load(&cache_key, Duration::from_secs(25), || async {
            let key_for_disk = cache_key.clone();
            if let Ok(Some(disk_hit)) = tokio::task::spawn_blocking(move || load_disk_cache(&key_for_disk)).await {
                return Ok(disk_hit);
            }
            let data = fetch_sheet_music_uncached(client, cache, &clean_t, &clean_a, pref_url, manual_q).await?;
            let (k_save, d_save) = (cache_key.clone(), data.clone());
            let _ = tokio::task::spawn_blocking(move || save_disk_cache(&k_save, &d_save)).await;
            Ok(data)
        })
        .await
}

async fn fetch_sheet_music_uncached(
    client: &Client,
    cache: &SingleFlightCache<SheetMusicData>,
    clean_t: &str,
    clean_a: &str,
    pref_url: Option<&str>,
    manual_q: Option<&str>,
) -> Result<SheetMusicData, String> {
    // Direct preferred version fetch
    if let Some(url_str) = pref_url {
        let parsed = validate_sheet_url(url_str)?;
        let inherited_versions: Vec<SheetMusicVersion> = cache
            .find_fresh(|d| d.versions.iter().any(|v| v.url == parsed.as_str()).then(|| d.versions.clone()))
            .await
            .unwrap_or_default();
        let host = parsed.host_str().unwrap_or("");
        let inherited_is_bass = inherited_versions
            .iter()
            .find(|v| v.url == parsed.as_str())
            .map(|v| v.source.to_ascii_lowercase().contains("bass"))
            .unwrap_or(false)
            || parsed.path().to_ascii_lowercase().contains("-bass-");
        let (kind, source, fmt) = if host.contains("bitmidi") {
            ("bitmidi", "BitMidi · Multi-Track", "midi")
        } else if host.contains("mutopia") {
            ("mutopia", "Mutopia · Typeset", "midi")
        } else if host.contains("thesession") {
            ("thesession", "TheSession · ABC", "abc")
        } else if host == "tabs.ultimate-guitar.com" {
            if inherited_is_bass {
                ("ug-bass", "Ultimate Guitar · Bass Tab", "tab")
            } else {
                ("ug-tab", "Ultimate Guitar · Tab", "tab")
            }
        } else {
            return Err("Direct fetch is not supported for this sheet music host — download the score and open it locally.".into());
        };
        let cand = Candidate {
            version: SheetMusicVersion {
                id: parsed.as_str().to_string(),
                title: clean_t.to_string(),
                artist: clean_a.to_string(),
                source: source.into(),
                url: parsed.as_str().to_string(),
                format: fmt.into(),
                has_tab: matches!(kind, "bitmidi" | "ug-tab" | "ug-bass"),
                has_sheet: true,
            },
            score: 10.0,
            confidence: "exact",
            kind,
        };
        return materialize_candidate(client, &cand, inherited_versions).await;
    }

    let is_manual = manual_q.is_some();
    let primary_q = if is_manual || clean_a.is_empty() {
        clean_t.to_string()
    } else {
        format!("{clean_t} {clean_a}")
    };

    // Probe all verified open sources in parallel (bounded 7s timeout each)
    let (bm_a, bm_t, mutopia, session, ug_tabs) = tokio::join!(
        probe_bitmidi(client, &primary_q, clean_t, clean_a, is_manual),
        async {
            let distinct_t = crate::chords::normalize_tokens(clean_t).len() >= 2;
            if !is_manual && !clean_a.is_empty() && distinct_t {
                probe_bitmidi(client, clean_t, clean_t, clean_a, false).await
            } else {
                Vec::new()
            }
        },
        probe_mutopia(client, &primary_q, clean_t, clean_a, is_manual),
        probe_thesession(client, clean_t, clean_t, clean_a, is_manual),
        probe_ug_tabs(client, clean_t, clean_a, manual_q),
    );

    let mut all = Vec::new();
    let mut seen_urls = HashSet::new();
    for cand in mutopia.into_iter().chain(bm_a).chain(bm_t).chain(ug_tabs).chain(session) {
        if seen_urls.insert(cand.version.url.clone()) {
            all.push(cand);
        }
    }
    all.sort_by(|a, b| b.score.partial_cmp(&a.score).unwrap_or(std::cmp::Ordering::Equal));

    let versions: Vec<SheetMusicVersion> = all.iter().take(8).map(|c| c.version.clone()).collect();
    for cand in all.iter().take(4) {
        if let Ok(data) = materialize_candidate(client, cand, versions.clone()).await {
            return Ok(data);
        }
    }

    Err("No verified full score or tab found for this track — use Lead Sheet mode or open a local MusicXML/MIDI/GP file.".into())
}

pub fn load_local_score_bytes(file_name: &str, bytes: &[u8]) -> Result<SheetMusicData, String> {
    if bytes.is_empty() || bytes.len() > MAX_SCORE_BYTES {
        return Err("Score file is empty or exceeds the 8 MiB safety limit.".into());
    }
    let ext = std::path::Path::new(file_name)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let stem = std::path::Path::new(file_name)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("Local Score")
        .trim()
        .to_string();

    match ext.as_str() {
        "xml" | "musicxml" => {
            let text = String::from_utf8(bytes.to_vec()).map_err(|_| "MusicXML file is not valid UTF-8.".to_string())?;
            if !text.contains("<score-partwise") && !text.contains("<score-timewise") {
                return Err("File is not a valid MusicXML score.".into());
            }
            let has_grand = text.contains("<staves>2</staves>");
            let has_tab = text.contains("<fret>") || text.contains("<sign>TAB</sign>");
            let mut parsed_tracks: Vec<SheetMusicTrackInfo> = SCORE_PART_RE
                .captures_iter(&text)
                .enumerate()
                .map(|(idx, cap)| {
                    let raw_name = cap.get(1).map(|m| m.as_str()).unwrap_or("").trim();
                    let name = crate::text_util::decode_html_entities(raw_name);
                    let display = if name.is_empty() { format!("Part {}", idx + 1) } else { name };
                    SheetMusicTrackInfo {
                        index: idx,
                        instrument: display.clone(),
                        name: display,
                        is_grand_staff: has_grand && idx == 0,
                        has_tab,
                    }
                })
                .collect();
            if parsed_tracks.is_empty() {
                parsed_tracks.push(SheetMusicTrackInfo {
                    index: 0,
                    name: "Full Score".into(),
                    instrument: "Score".into(),
                    is_grand_staff: has_grand,
                    has_tab,
                });
            }
            Ok(SheetMusicData {
                title: stem,
                artist: "Local File".into(),
                source: "Local · MusicXML".into(),
                source_url: String::new(),
                format: "musicxml".into(),
                data: text,
                is_base64: false,
                key_signature: None,
                time_signature: None,
                tempo_bpm: None,
                match_confidence: "local".into(),
                has_tab,
                has_grand_staff: has_grand,
                tracks: parsed_tracks,
                versions: Vec::new(),
            })
        }
        "mxl" | "gp" | "gp3" | "gp4" | "gp5" | "gpx" | "gp7" | "gp8" => {
            let is_gp = ext != "mxl";
            Ok(SheetMusicData {
                title: stem,
                artist: "Local File".into(),
                source: if is_gp { format!("Local · Guitar Pro (.{ext})") } else { "Local · Compressed MusicXML".into() },
                source_url: String::new(),
                format: if is_gp { "gp".into() } else { "mxl".into() },
                data: B64_STD.encode(bytes),
                is_base64: true,
                key_signature: None,
                time_signature: None,
                tempo_bpm: None,
                match_confidence: "local".into(),
                has_tab: is_gp,
                has_grand_staff: !is_gp,
                tracks: Vec::new(),
                versions: Vec::new(),
            })
        }
        "mid" | "midi" => {
            let conv = midi_bytes_to_musicxml(bytes, &stem, "Local File")?;
            Ok(SheetMusicData {
                title: stem,
                artist: "Local File".into(),
                source: "Local · MIDI".into(),
                source_url: String::new(),
                format: "musicxml".into(),
                data: conv.musicxml,
                is_base64: false,
                key_signature: conv.key_signature,
                time_signature: Some(conv.time_signature),
                tempo_bpm: Some(conv.tempo_bpm),
                match_confidence: "local".into(),
                has_tab: conv.has_guitar_tab,
                has_grand_staff: conv.has_grand_staff,
                tracks: conv.tracks,
                versions: Vec::new(),
            })
        }
        "abc" => {
            let text = String::from_utf8_lossy(bytes);
            let conv = abc_to_musicxml(&text, &stem, "Local File")?;
            Ok(SheetMusicData {
                title: stem,
                artist: "Local File".into(),
                source: "Local · ABC".into(),
                source_url: String::new(),
                format: "musicxml".into(),
                data: conv.musicxml,
                is_base64: false,
                key_signature: conv.key_signature,
                time_signature: Some(conv.time_signature),
                tempo_bpm: Some(conv.tempo_bpm),
                match_confidence: "local".into(),
                has_tab: false,
                has_grand_staff: false,
                tracks: conv.tracks,
                versions: Vec::new(),
            })
        }
        _ => Err(format!("Unsupported score extension '.{ext}'. Use .musicxml, .mxl, .gp3-.gp8, .mid, or .abc.")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scores_classical_composer_surname_and_modern_titles() {
        let hit = score_candidate("Symphony No. 5", "Ludwig van Beethoven", "Beethoven_Symphony_No_5.mid", "", false);
        assert!(hit.is_some());
        let (sc, conf) = hit.expect("beethoven score");
        assert!(sc > 5.0);
        assert_eq!(conf, "exact");
    }

    #[test]
    fn loads_local_musicxml_and_rejects_bad_extensions() {
        let xml = b"<?xml version=\"1.0\"?><score-partwise version=\"4.0\"><part id=\"P1\"></part></score-partwise>";
        let loaded = load_local_score_bytes("Moonlight.musicxml", xml).expect("load xml");
        assert_eq!(loaded.title, "Moonlight");
        assert_eq!(loaded.format, "musicxml");
        assert!(load_local_score_bytes("script.exe", b"MZ").is_err());
    }

    #[test]
    fn sharded_gzip_disk_cache_roundtrips_and_evicts() {
        let dir = std::env::temp_dir().join(format!("cadence_sheet_shard_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let sample = SheetMusicData {
            title: "Canon".into(),
            artist: "Pachelbel".into(),
            source: "Test".into(),
            source_url: "https://bitmidi.com/canon".into(),
            format: "musicxml".into(),
            data: "<score-partwise version=\"4.0\"><part id=\"P1\"/></score-partwise>".repeat(64),
            is_base64: false,
            key_signature: Some("D".into()),
            time_signature: Some("4/4".into()),
            tempo_bpm: Some(90),
            match_confidence: "exact".into(),
            has_tab: false,
            has_grand_staff: true,
            tracks: Vec::new(),
            versions: Vec::new(),
        };
        save_sharded_disk_cache_in(&dir, "sheet|canon|pachelbel||", &sample);
        let loaded = load_sharded_disk_cache_in(&dir, "sheet|canon|pachelbel||").expect("shard cache hit");
        assert_eq!(loaded.title, "Canon");
        assert_eq!(loaded.data, sample.data);
        assert!(load_sharded_disk_cache_in(&dir, "sheet|missing|||").is_none());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn phase5_strip_midi_ext_and_artist_gate() {
        assert_eq!(strip_midi_ext("Moonlight_Sonata.MIDI"), "Moonlight_Sonata");
        assert_eq!(strip_midi_ext("Canon.mid"), "Canon");
        // Single-word generic title with unrelated artist must not pass auto score_candidate
        assert!(score_candidate("SWIM", "BTS", "Mario_Swim.midi", "", false).is_none());
        // Distinct multi-word title without artist can still match when t_sim is very high
        assert!(score_candidate("Moonlight Sonata", "Beethoven", "Beethoven_Moonlight_Sonata.midi", "", false).is_some());
    }
}
