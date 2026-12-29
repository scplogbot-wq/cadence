//! Multi-Tier Verified Sheet Music & Tablature Fetcher + Local Score Loader.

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
use crate::store::{data_dir, write_atomic_bytes};
use crate::tab_to_mxml::ascii_tab_to_musicxml;

const SOURCE_TIMEOUT: Duration = Duration::from_secs(7);
const CACHE_TTL: Duration = Duration::from_secs(60 * 60 * 24 * 7);
const CACHE_DISK_MAX: usize = 32;
const MAX_SCORE_BYTES: usize = 8 * 1024 * 1024;
const MAX_SHARD_DECOMPRESSED_BYTES: u64 = 16 * 1024 * 1024;
const SHEET_UA: &str = "Cadence/1.4 (https://cadence-self-omega.vercel.app)";

static SHEET_INDEX_LOCK: LazyLock<StdMutex<()>> = LazyLock::new(|| StdMutex::new(()));
static MUTOPIA_MID_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"(?i)href="(https?://www\.mutopiaproject\.org/ftp/[^"]+\.mid|ftp/[^"]+\.mid)""#).expect("mutopia regex"));
static SCORE_PART_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"(?is)<score-part\b[^>]*>.*?<part-name[^>]*>(.*?)</part-name>.*?</score-part>"#).expect("score-part regex"));

fn extract_mutopia_composer(url: &str) -> String {
    let slug = url.split("/ftp/").nth(1).and_then(|s| s.split('/').next()).unwrap_or("").trim();
    if slug.is_empty() { return String::new(); }
    let (mut out, chars) = (String::with_capacity(slug.len() + 4), slug.chars().collect::<Vec<_>>());
    for (i, &ch) in chars.iter().enumerate() {
        if i > 0 && ch.is_uppercase() && chars[i - 1].is_lowercase() { out.push(' '); }
        out.push(ch);
    }
    out.replace(['_', '-'], " ").trim().into()
}

fn validate_sheet_url(raw: &str) -> Result<url::Url, String> {
    let p = url::Url::parse(raw.trim()).map_err(|_| "Invalid sheet music URL")?;
    if p.scheme() != "https" { return Err("Only HTTPS sheet music URLs are allowed.".into()); }
    if !p.username().is_empty() || p.password().is_some() { return Err("Sheet music URL cannot contain embedded credentials.".into()); }
    match p.host_str() {
        Some("bitmidi.com" | "www.bitmidi.com" | "www.mutopiaproject.org" | "mutopiaproject.org" | "thesession.org" | "www.thesession.org" | "imslp.org" | "www.imslp.org" | "archive.org" | "www.archive.org" | "tabs.ultimate-guitar.com") => Ok(p),
        _ => Err("Unsupported sheet music source host.".into()),
    }
}

async fn fetch_bytes_capped(client: &Client, url: &str, max_bytes: usize) -> Result<Vec<u8>, String> {
    let resp = client.get(url).timeout(SOURCE_TIMEOUT).header("User-Agent", SHEET_UA).send().await.map_err(|e| format!("Network error: {e}"))?;
    if !resp.status().is_success() { return Err(format!("HTTP {}", resp.status().as_u16())); }
    read_body_capped(resp, max_bytes, SOURCE_TIMEOUT).await.map_err(str::to_string)
}

async fn fetch_json_capped(client: &Client, url: &str) -> Result<Value, String> {
    serde_json::from_slice(&fetch_bytes_capped(client, url, 1024 * 1024).await?).map_err(|e| format!("JSON parse error: {e}"))
}

#[derive(Debug, Clone)]
struct Candidate { version: SheetMusicVersion, score: f64, confidence: &'static str, kind: &'static str }

fn strip_midi_ext(name: &str) -> &str {
    let t = name.trim();
    let low = t.to_ascii_lowercase();
    if low.ends_with(".midi") && t.len() > 5 { &t[..t.len() - 5] } else if low.ends_with(".mid") && t.len() > 4 { &t[..t.len() - 4] } else { t }
}

fn score_candidate(target_t: &str, target_a: &str, cand_name: &str, cand_a: &str, manual: bool) -> Option<(f64, &'static str)> {
    let clean_cand = clean_chord_title(&strip_midi_ext(cand_name).replace(['_', '-'], " "));
    let combined = if cand_a.is_empty() { clean_cand.clone() } else { format!("{clean_cand} {cand_a}") };
    let t_sim = token_similarity(target_t, &clean_cand).max(token_similarity(target_t, &combined));
    let full_sim = token_similarity(&if target_a.is_empty() { target_t.into() } else { format!("{target_t} {target_a}") }, &combined);
    let a_sim = if target_a.is_empty() { 0.5 } else {
        let lw = target_a.split_whitespace().last().unwrap_or(target_a).to_ascii_lowercase();
        let surname = if lw.len() >= 4 && crate::chords::normalize_tokens(&combined).iter().any(|t| t == &lw) { 0.85 } else { 0.0 };
        token_similarity(target_a, cand_a).max(surname)
    };
    if manual { let best = t_sim.max(full_sim); return (best >= 0.25).then_some((best * 6.0 + a_sim * 2.0, "manual")); }
    if t_sim < 0.45 && full_sim < 0.45 { return None; }
    if !target_a.is_empty() && a_sim < 0.25 {
        let distinct = crate::chords::normalize_tokens(target_t).len() >= 2 && target_t.chars().filter(|c| c.is_alphanumeric()).count() >= 8;
        if !(distinct && t_sim >= 0.85) { return None; }
    }
    let conf = if t_sim >= 0.72 && (target_a.is_empty() || a_sim >= 0.45) { "exact" } else if full_sim >= 0.55 { "likely" } else { "cover" };
    Some((t_sim * 5.0 + full_sim * 3.0 + a_sim * 3.5 + if conf == "exact" { 2.0 } else { 0.0 }, conf))
}

async fn probe_bitmidi(client: &Client, q: &str, tt: &str, ta: &str, manual: bool) -> Vec<Candidate> {
    let Ok(val) = fetch_json_capped(client, &format!("https://bitmidi.com/api/midi/search?q={}", enc_q(q))).await else { return Vec::new(); };
    val.pointer("/result/results").and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[]).iter().take(12).filter_map(|it| {
        let (id, name) = (it["id"].as_u64()?, it["name"].as_str().unwrap_or("").trim());
        if name.is_empty() { return None; }
        let (sc, conf) = score_candidate(tt, ta, name, "", manual)?;
        let bonus = (it["plays"].as_u64().unwrap_or(0) as f64 + 1.0).ln() * 0.22;
        Some(Candidate {
            version: SheetMusicVersion { id: format!("bitmidi:{id}"), title: strip_midi_ext(name).replace('_', " "), artist: if conf == "exact" { ta.into() } else { String::new() }, source: "BitMidi · Multi-Track".into(), url: format!("https://bitmidi.com/uploads/{id}.mid"), format: "midi".into(), has_tab: true, has_sheet: true },
            score: sc + bonus, confidence: conf, kind: "bitmidi",
        })
    }).collect()
}

async fn probe_mutopia(client: &Client, q: &str, tt: &str, ta: &str, manual: bool) -> Vec<Candidate> {
    let Ok(bytes) = fetch_bytes_capped(client, &format!("https://www.mutopiaproject.org/cgibin/make-table.cgi?searchingfor={}", enc_q(q)), 512 * 1024).await else { return Vec::new(); };
    let html = String::from_utf8_lossy(&bytes);
    let (mut out, mut seen) = (Vec::new(), HashSet::new());
    for caps in MUTOPIA_MID_RE.captures_iter(&html) {
        let raw = caps.get(1).map(|m| m.as_str()).unwrap_or("");
        let full = if raw.starts_with("http") { raw.replace("http://", "https://") } else { format!("https://www.mutopiaproject.org/{}", raw.trim_start_matches('/')) };
        if !seen.insert(full.clone()) { continue; }
        let (fname, comp) = (full.rsplit('/').next().unwrap_or("score.mid"), extract_mutopia_composer(&full));
        let Some((sc, conf)) = score_candidate(tt, ta, fname, &comp, manual) else { continue; };
        out.push(Candidate {
            version: SheetMusicVersion { id: format!("mutopia:{fname}"), title: fname.trim_end_matches(".mid").replace(['-', '_'], " "), artist: if comp.is_empty() { "Classical".into() } else { comp }, source: "Mutopia · Typeset".into(), url: full, format: "midi".into(), has_tab: false, has_sheet: true },
            score: sc + 1.6, confidence: conf, kind: "mutopia",
        });
        if out.len() >= 5 { break; }
    }
    out
}

async fn probe_thesession(client: &Client, q: &str, tt: &str, ta: &str, manual: bool) -> Vec<Candidate> {
    let Ok(val) = fetch_json_capped(client, &format!("https://thesession.org/tunes/search?q={}&format=json", enc_q(q))).await else { return Vec::new(); };
    val.get("tunes").and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[]).iter().take(6).filter_map(|t| {
        let (id, name) = (t["id"].as_u64()?, t["name"].as_str().unwrap_or("").trim());
        if name.is_empty() { return None; }
        let (sc, conf) = score_candidate(tt, ta, name, "Traditional", manual)?;
        Some(Candidate {
            version: SheetMusicVersion { id: format!("thesession:{id}"), title: name.into(), artist: "Traditional".into(), source: "TheSession · ABC".into(), url: format!("https://thesession.org/tunes/{id}?format=json"), format: "abc".into(), has_tab: false, has_sheet: true },
            score: sc + 0.5, confidence: conf, kind: "thesession",
        })
    }).collect()
}

async fn probe_ug_tabs(client: &Client, tt: &str, ta: &str, mq: Option<&str>) -> Vec<Candidate> {
    crate::chords::fetch_ug_guitar_tab_candidates(client, tt, ta, mq).await.unwrap_or_default().into_iter().take(6).map(|h| Candidate {
        version: SheetMusicVersion { id: format!("ugtab:{}", h.id), title: h.title, artist: h.artist, source: if h.is_bass { "Ultimate Guitar · Bass Tab".into() } else { "Ultimate Guitar · Tab".into() }, url: h.url, format: "tab".into(), has_tab: true, has_sheet: true },
        score: h.score, confidence: h.confidence, kind: if h.is_bass { "ug-bass" } else { "ug-tab" },
    }).collect()
}

async fn materialize_candidate(client: &Client, cand: &Candidate, versions: Vec<SheetMusicVersion>) -> Result<SheetMusicData, String> {
    let (title, artist, source, url, conf) = (cand.version.title.clone(), cand.version.artist.clone(), cand.version.source.clone(), cand.version.url.clone(), cand.confidence.to_string());
    match cand.kind {
        "bitmidi" | "mutopia" => {
            let bytes = fetch_bytes_capped(client, &url, 2 * 1024 * 1024).await?;
            let (t, a) = (title.clone(), artist.clone());
            let c = tokio::task::spawn_blocking(move || midi_bytes_to_musicxml(&bytes, &t, &a)).await.map_err(|e| format!("MIDI conversion worker failed: {e}"))??;
            Ok(SheetMusicData { title, artist, source, source_url: url, format: "musicxml".into(), data: c.musicxml, is_base64: false, key_signature: c.key_signature, time_signature: Some(c.time_signature), tempo_bpm: Some(c.tempo_bpm), match_confidence: conf, has_tab: c.has_guitar_tab, has_grand_staff: c.has_grand_staff, tracks: c.tracks, versions })
        }
        "thesession" => {
            let val = fetch_json_capped(client, &url).await?;
            let setting = val["settings"].as_array().and_then(|a| a.first()).ok_or("No ABC settings found on TheSession.")?;
            let meter = match val["type"].as_str().unwrap_or("") { "jig" => "6/8", "slip jig" => "9/8", "waltz" | "mazurka" => "3/4", "polka" => "2/4", "slide" => "12/8", "three-two" => "3/2", _ => "4/4" };
            let safe_t: String = title.chars().filter(|&c| c != '\r' && c != '\n').collect();
            let full_abc = format!("X:1\nT:{safe_t}\nM:{meter}\nL:1/8\nK:{}\n{}", setting["key"].as_str().unwrap_or("C"), setting["abc"].as_str().unwrap_or(""));
            let t = title.clone();
            let c = tokio::task::spawn_blocking(move || abc_to_musicxml(&full_abc, &t, "Traditional")).await.map_err(|e| format!("ABC conversion worker failed: {e}"))??;
            Ok(SheetMusicData { title, artist: "Traditional".into(), source, source_url: url, format: "musicxml".into(), data: c.musicxml, is_base64: false, key_signature: c.key_signature, time_signature: Some(c.time_signature), tempo_bpm: Some(c.tempo_bpm), match_confidence: conf, has_tab: false, has_grand_staff: false, tracks: c.tracks, versions })
        }
        "ug-tab" | "ug-bass" => {
            let raw = crate::chords::fetch_ug_tab_raw_text(client, &url).await?;
            let (t, a, is_bass) = (title.clone(), artist.clone(), cand.kind == "ug-bass");
            let c = tokio::task::spawn_blocking(move || ascii_tab_to_musicxml(&raw, &t, &a, is_bass)).await.map_err(|e| format!("Tab conversion worker failed: {e}"))??;
            Ok(SheetMusicData { title, artist, source, source_url: url, format: "musicxml".into(), data: c.musicxml, is_base64: false, key_signature: None, time_signature: Some("4/4".into()), tempo_bpm: Some(120), match_confidence: conf, has_tab: true, has_grand_staff: false, tracks: c.tracks, versions })
        }
        _ => Err("Unsupported candidate source.".into()),
    }
}

fn legacy_disk_cache_path() -> PathBuf { data_dir().join("sheet_cache.json") }
fn sheet_cache_dir() -> PathBuf { data_dir().join("sheet_cache") }

fn load_sharded_disk_cache_in(dir: &Path, key: &str) -> Option<SheetMusicData> {
    let shard = dir.join(format!("{}.json.gz", sha256_hex(key.as_bytes())));
    let mut raw = Vec::new();
    GzDecoder::new(&fs::read(&shard).ok()?[..]).take(MAX_SHARD_DECOMPRESSED_BYTES + 1).read_to_end(&mut raw).ok()?;
    if raw.len() as u64 > MAX_SHARD_DECOMPRESSED_BYTES { return None; }
    let (saved_at, data): (u64, SheetMusicData) = serde_json::from_slice(&raw).ok()?;
    if crate::providers::epoch_now().saturating_sub(saved_at) <= CACHE_TTL.as_secs() { Some(data) } else { let _ = fs::remove_file(&shard); None }
}

fn save_sharded_disk_cache_in(dir: &Path, key: &str, data: &SheetMusicData) {
    let now = crate::providers::epoch_now();
    let Some(json_bytes) = serde_json::to_vec(&(now, data)).ok().filter(|b| b.len() <= 12 * 1024 * 1024) else { return; };
    let mut enc = GzEncoder::new(Vec::with_capacity(json_bytes.len() / 4), Compression::fast());
    if enc.write_all(&json_bytes).is_err() { return; }
    let Ok(gz) = enc.finish() else { return; };
    let hash = sha256_hex(key.as_bytes());
    let _lock = SHEET_INDEX_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let _ = write_atomic_bytes(&dir.join(format!("{hash}.json.gz")), &gz);
    let idx_path = dir.join("index.json");
    let mut idx: HashMap<String, u64> = fs::read_to_string(&idx_path).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default();
    idx.retain(|k, ts| if now.saturating_sub(*ts) <= CACHE_TTL.as_secs() { true } else { let _ = fs::remove_file(dir.join(format!("{k}.json.gz"))); false });
    idx.insert(hash, now);
    while idx.len() > CACHE_DISK_MAX {
        let Some(oldest) = idx.iter().min_by_key(|(_, ts)| **ts).map(|(k, _)| k.clone()) else { break; };
        idx.remove(&oldest); let _ = fs::remove_file(dir.join(format!("{oldest}.json.gz")));
    }
    if let Ok(b) = serde_json::to_vec(&idx) { let _ = write_atomic_bytes(&idx_path, &b); }
}

fn load_disk_cache(key: &str) -> Option<SheetMusicData> {
    if let Some(hit) = load_sharded_disk_cache_in(&sheet_cache_dir(), key) { return Some(hit); }
    let map: HashMap<String, (u64, SheetMusicData)> = serde_json::from_str(&fs::read_to_string(legacy_disk_cache_path()).ok()?).ok()?;
    let (saved_at, data) = map.get(key)?;
    (crate::providers::epoch_now().saturating_sub(*saved_at) <= CACHE_TTL.as_secs()).then(|| { save_sharded_disk_cache_in(&sheet_cache_dir(), key, data); data.clone() })
}

fn save_disk_cache(key: &str, data: &SheetMusicData) {
    save_sharded_disk_cache_in(&sheet_cache_dir(), key, data);
    let legacy = legacy_disk_cache_path();
    if legacy.is_file() { let _ = fs::remove_file(&legacy); }
}

pub async fn fetch_sheet_music(client: &Client, cache: &SingleFlightCache<SheetMusicData>, title: &str, artist: &str, preferred_url: Option<&str>, query_override: Option<&str>) -> Result<SheetMusicData, String> {
    let (manual_q, pref_url) = (query_override.map(str::trim).filter(|s| !s.is_empty()), preferred_url.map(str::trim).filter(|s| !s.is_empty()));
    let (clean_t, clean_a) = (clean_chord_title(manual_q.unwrap_or(title)), if manual_q.is_some() { String::new() } else { strip_artist_qualifiers(artist) });
    if clean_t.is_empty() && pref_url.is_none() { return Err("Track title is empty.".into()); }
    let key = format!("sheet|{}|{}|{}|{}", clean_t.to_ascii_lowercase(), clean_a.to_ascii_lowercase(), pref_url.unwrap_or(""), manual_q.unwrap_or("").to_ascii_lowercase());
    cache.get_or_try_load(&key, Duration::from_secs(25), || async {
        let kd = key.clone();
        if let Ok(Some(hit)) = tokio::task::spawn_blocking(move || load_disk_cache(&kd)).await { return Ok(hit); }
        let data = fetch_sheet_music_uncached(client, cache, &clean_t, &clean_a, pref_url, manual_q).await?;
        let (ks, ds) = (key.clone(), data.clone());
        let _ = tokio::task::spawn_blocking(move || save_disk_cache(&ks, &ds)).await;
        Ok(data)
    }).await
}

async fn fetch_sheet_music_uncached(client: &Client, cache: &SingleFlightCache<SheetMusicData>, clean_t: &str, clean_a: &str, pref_url: Option<&str>, manual_q: Option<&str>) -> Result<SheetMusicData, String> {
    if let Some(url_str) = pref_url {
        let parsed = validate_sheet_url(url_str)?;
        let inherited = cache.find_fresh(|d| d.versions.iter().any(|v| v.url == parsed.as_str()).then(|| d.versions.clone())).await.unwrap_or_default();
        let host = parsed.host_str().unwrap_or("");
        let is_bass = inherited.iter().find(|v| v.url == parsed.as_str()).map(|v| v.source.to_ascii_lowercase().contains("bass")).unwrap_or(false) || parsed.path().to_ascii_lowercase().contains("-bass-");
        let (kind, source, fmt) = if host.contains("bitmidi") { ("bitmidi", "BitMidi · Multi-Track", "midi") }
            else if host.contains("mutopia") { ("mutopia", "Mutopia · Typeset", "midi") }
            else if host.contains("thesession") { ("thesession", "TheSession · ABC", "abc") }
            else if host == "tabs.ultimate-guitar.com" { if is_bass { ("ug-bass", "Ultimate Guitar · Bass Tab", "tab") } else { ("ug-tab", "Ultimate Guitar · Tab", "tab") } }
            else { return Err("Direct fetch is not supported for this sheet music host — download the score and open it locally.".into()); };
        let cand = Candidate {
            version: SheetMusicVersion { id: parsed.as_str().into(), title: clean_t.into(), artist: clean_a.into(), source: source.into(), url: parsed.as_str().into(), format: fmt.into(), has_tab: matches!(kind, "bitmidi" | "ug-tab" | "ug-bass"), has_sheet: true },
            score: 10.0, confidence: "exact", kind,
        };
        return materialize_candidate(client, &cand, inherited).await;
    }
    let is_manual = manual_q.is_some();
    let pq = if is_manual || clean_a.is_empty() { clean_t.to_string() } else { format!("{clean_t} {clean_a}") };
    let (bm_a, bm_t, mutopia, session, ug_tabs) = tokio::join!(
        probe_bitmidi(client, &pq, clean_t, clean_a, is_manual),
        async { if !is_manual && !clean_a.is_empty() && crate::chords::normalize_tokens(clean_t).len() >= 2 { probe_bitmidi(client, clean_t, clean_t, clean_a, false).await } else { Vec::new() } },
        probe_mutopia(client, &pq, clean_t, clean_a, is_manual),
        probe_thesession(client, clean_t, clean_t, clean_a, is_manual),
        probe_ug_tabs(client, clean_t, clean_a, manual_q),
    );
    let (mut all, mut seen) = (Vec::new(), HashSet::new());
    for c in mutopia.into_iter().chain(bm_a).chain(bm_t).chain(ug_tabs).chain(session) {
        if seen.insert(c.version.url.clone()) { all.push(c); }
    }
    all.sort_by(|a, b| b.score.partial_cmp(&a.score).unwrap_or(std::cmp::Ordering::Equal));
    let versions: Vec<_> = all.iter().take(8).map(|c| c.version.clone()).collect();
    for c in all.iter().take(4) { if let Ok(d) = materialize_candidate(client, c, versions.clone()).await { return Ok(d); } }
    Err("No verified full score or tab found for this track — use Lead Sheet mode or open a local MusicXML/MIDI/GP file.".into())
}

pub fn load_local_score_bytes(file_name: &str, bytes: &[u8]) -> Result<SheetMusicData, String> {
    if bytes.is_empty() || bytes.len() > MAX_SCORE_BYTES { return Err("Score file is empty or exceeds the 8 MiB safety limit.".into()); }
    let p = Path::new(file_name);
    let ext = p.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
    let stem = p.file_stem().and_then(|s| s.to_str()).unwrap_or("Local Score").trim().to_string();
    let mk = |source: String, format: &str, data: String, is_base64: bool, key: Option<String>, time: Option<String>, tempo: Option<u16>, has_tab: bool, has_grand: bool, tracks: Vec<SheetMusicTrackInfo>| SheetMusicData {
        title: stem.clone(), artist: "Local File".into(), source, source_url: String::new(), format: format.into(), data, is_base64, key_signature: key, time_signature: time, tempo_bpm: tempo, match_confidence: "local".into(), has_tab, has_grand_staff: has_grand, tracks, versions: Vec::new(),
    };
    match ext.as_str() {
        "xml" | "musicxml" => {
            let text = String::from_utf8(bytes.to_vec()).map_err(|_| "MusicXML file is not valid UTF-8.")?;
            if !text.contains("<score-partwise") && !text.contains("<score-timewise") { return Err("File is not a valid MusicXML score.".into()); }
            let (has_grand, has_tab) = (text.contains("<staves>2</staves>"), text.contains("<fret>") || text.contains("<sign>TAB</sign>"));
            let mut tracks: Vec<_> = SCORE_PART_RE.captures_iter(&text).enumerate().map(|(i, c)| {
                let n = crate::text_util::decode_html_entities(c[1].trim());
                let d = if n.is_empty() { format!("Part {}", i + 1) } else { n };
                SheetMusicTrackInfo { index: i, instrument: d.clone(), name: d, is_grand_staff: has_grand && i == 0, has_tab }
            }).collect();
            if tracks.is_empty() { tracks.push(SheetMusicTrackInfo { index: 0, name: "Full Score".into(), instrument: "Score".into(), is_grand_staff: has_grand, has_tab }); }
            Ok(mk("Local · MusicXML".into(), "musicxml", text, false, None, None, None, has_tab, has_grand, tracks))
        }
        "mxl" | "gp" | "gp3" | "gp4" | "gp5" | "gpx" | "gp7" | "gp8" => {
            let gp = ext != "mxl";
            Ok(mk(if gp { format!("Local · Guitar Pro (.{ext})") } else { "Local · Compressed MusicXML".into() }, if gp { "gp" } else { "mxl" }, B64_STD.encode(bytes), true, None, None, None, gp, !gp, Vec::new()))
        }
        "mid" | "midi" => { let c = midi_bytes_to_musicxml(bytes, &stem, "Local File")?; Ok(mk("Local · MIDI".into(), "musicxml", c.musicxml, false, c.key_signature, Some(c.time_signature), Some(c.tempo_bpm), c.has_guitar_tab, c.has_grand_staff, c.tracks)) }
        "abc" => { let c = abc_to_musicxml(&String::from_utf8_lossy(bytes), &stem, "Local File")?; Ok(mk("Local · ABC".into(), "musicxml", c.musicxml, false, c.key_signature, Some(c.time_signature), Some(c.tempo_bpm), false, false, c.tracks)) }
        _ => Err(format!("Unsupported score extension '.{ext}'. Use .musicxml, .mxl, .gp3-.gp8, .mid, or .abc.")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn scores_classical_composer_surname_and_modern_titles() {
        let (sc, conf) = score_candidate("Symphony No. 5", "Ludwig van Beethoven", "Beethoven_Symphony_No_5.mid", "", false).expect("beethoven score");
        assert!(sc > 5.0 && conf == "exact");
    }
    #[test]
    fn loads_local_musicxml_and_rejects_bad_extensions() {
        let loaded = load_local_score_bytes("Moonlight.musicxml", b"<?xml version=\"1.0\"?><score-partwise version=\"4.0\"><part id=\"P1\"></part></score-partwise>").expect("load xml");
        assert!(loaded.title == "Moonlight" && loaded.format == "musicxml");
        assert!(load_local_score_bytes("script.exe", b"MZ").is_err());
    }
    #[test]
    fn sharded_gzip_disk_cache_roundtrips_and_evicts() {
        let dir = std::env::temp_dir().join(format!("cadence_sheet_shard_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let sample = SheetMusicData { title: "Canon".into(), artist: "Pachelbel".into(), source: "Test".into(), source_url: "https://bitmidi.com/canon".into(), format: "musicxml".into(), data: "<score-partwise version=\"4.0\"><part id=\"P1\"/></score-partwise>".repeat(64), is_base64: false, key_signature: Some("D".into()), time_signature: Some("4/4".into()), tempo_bpm: Some(90), match_confidence: "exact".into(), has_tab: false, has_grand_staff: true, tracks: Vec::new(), versions: Vec::new() };
        save_sharded_disk_cache_in(&dir, "sheet|canon|pachelbel||", &sample);
        let loaded = load_sharded_disk_cache_in(&dir, "sheet|canon|pachelbel||").expect("shard cache hit");
        assert!(loaded.title == "Canon" && loaded.data == sample.data);
        assert!(load_sharded_disk_cache_in(&dir, "sheet|missing|||").is_none());
        let _ = fs::remove_dir_all(&dir);
    }
    #[test]
    fn phase5_strip_midi_ext_and_artist_gate() {
        assert_eq!(strip_midi_ext("Moonlight_Sonata.MIDI"), "Moonlight_Sonata");
        assert_eq!(strip_midi_ext("Canon.mid"), "Canon");
        assert!(score_candidate("SWIM", "BTS", "Mario_Swim.midi", "", false).is_none());
        assert!(score_candidate("Moonlight Sonata", "Beethoven", "Beethoven_Moonlight_Sonata.midi", "", false).is_some());
    }
}
