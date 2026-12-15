use reqwest::Client;
use serde_json::Value;
use std::cmp::Reverse;
use std::collections::HashMap;
use std::sync::{LazyLock, Mutex as StdMutex};
use std::time::{Duration, Instant};
use tokio::sync::{watch, RwLock};

use crate::models::LyricsData;

const LRCLIB_TIMEOUT: Duration = Duration::from_secs(18);
const LRCLIB_GET_GRACE: Duration = Duration::from_millis(350);
const LYRICS_OVH_TIMEOUT: Duration = Duration::from_secs(10);
const LYRICS_TOTAL_BUDGET: Duration = Duration::from_secs(26);
const LYRICS_CACHE_TTL: Duration = Duration::from_secs(30 * 60);
const LYRICS_CACHE_MAX: usize = 64;
const LRCLIB_UA: &str = "Cadence/2.0 (https://cadence.app)";
pub const LYRICS_NOT_FOUND_PREFIX: &str = "LYRICS_NOT_FOUND:";

static LYRICS_CACHE: LazyLock<RwLock<HashMap<String, (Instant, LyricsData)>>> =
    LazyLock::new(|| RwLock::new(HashMap::with_capacity(LYRICS_CACHE_MAX)));
static LYRICS_INFLIGHT: LazyLock<StdMutex<HashMap<String, watch::Sender<bool>>>> =
    LazyLock::new(|| StdMutex::new(HashMap::new()));

const CLEAN_MARKERS: &[&str] = &[
    "(official", "[official", "(lyrics", "[lyrics", "(lyric", "[lyric", "(audio", "[audio",
    "(music video", "[music video", "(visualizer", "[visualizer", "(explicit", "[explicit",
    "(clean", "[clean", "(remaster", "[remaster", " - remaster", " - 20", " - 19",
    "(radio edit", "[radio edit", " - radio edit", "(single version", " - single version",
    "(album version", " - album version", "(deluxe", "[deluxe", "(bonus", "[bonus",
    "(feat.", "[feat.", "(ft.", "[ft.", "(with ", "[with ", " - from \"", " (from \"",
];

/// Single-pass HTML entity decoder (named + decimal/hex numeric; immune to double-decoding).
pub(crate) fn decode_html_entities(input: &str) -> String {
    let bytes = input.as_bytes();
    let Some(first_amp) = bytes.iter().position(|&b| b == b'&') else {
        return input.to_string();
    };
    let mut out = String::with_capacity(input.len());
    out.push_str(&input[..first_amp]);
    let mut i = first_amp;
    while i < bytes.len() {
        if bytes[i] == b'&' {
            let max_end = (i + 12).min(bytes.len());
            let mut semi = None;
            for j in (i + 2)..max_end {
                if bytes[j] == b';' {
                    semi = Some(j);
                    break;
                }
                if bytes[j] == b'&' || bytes[j].is_ascii_whitespace() {
                    break;
                }
            }
            if let Some(end) = semi {
                let ent = &input[i + 1..end];
                let decoded = match ent {
                    "quot" => Some('"'),
                    "amp" => Some('&'),
                    "apos" => Some('\''),
                    "lt" => Some('<'),
                    "gt" => Some('>'),
                    "nbsp" => Some(' '),
                    _ if ent.starts_with('#') => {
                        let num = &ent[1..];
                        let code = if let Some(hex) = num.strip_prefix('x').or_else(|| num.strip_prefix('X')) {
                            u32::from_str_radix(hex, 16).ok()
                        } else {
                            num.parse::<u32>().ok()
                        };
                        code.and_then(|c| if c == 0 { None } else { char::from_u32(c) })
                    }
                    _ => None,
                };
                if let Some(ch) = decoded {
                    out.push(ch);
                    i = end + 1;
                    continue;
                }
            }
            out.push('&');
            i += 1;
        } else {
            let start = i;
            i += 1;
            while i < bytes.len() && bytes[i] != b'&' {
                i += 1;
            }
            out.push_str(&input[start..i]);
        }
    }
    out
}

/// Folds common Latin diacritics into ASCII lowercase for tolerant artist/title matching.
pub(crate) fn fold_diacritics_lower(raw: &str) -> String {
    if raw.is_ascii() {
        let buf: Vec<u8> = raw
            .bytes()
            .map(|b| if b == b'`' { b'\'' } else { b.to_ascii_lowercase() })
            .collect();
        return String::from_utf8(buf).unwrap_or_default();
    }
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        if ch.is_ascii() {
            out.push(if ch == '`' { '\'' } else { ch.to_ascii_lowercase() });
            continue;
        }
        match ch {
            'À'..='Å' | 'à'..='å' | 'Ā' | 'ā' | 'Ă' | 'ă' | 'Ą' | 'ą' => out.push('a'),
            'Æ' | 'æ' => out.push_str("ae"),
            'Ç' | 'ç' | 'Ć' | 'ć' | 'Č' | 'č' => out.push('c'),
            'Ď' | 'ď' | 'Đ' | 'đ' => out.push('d'),
            'È'..='Ë' | 'è'..='ë' | 'Ē' | 'ē' | 'Ě' | 'ě' | 'Ę' | 'ę' => out.push('e'),
            'Ğ' | 'ğ' => out.push('g'),
            'Ì'..='Ï' | 'ì'..='ï' | 'Ī' | 'ī' | 'İ' | 'ı' => out.push('i'),
            'Ł' | 'ł' => out.push('l'),
            'Ñ' | 'ñ' | 'Ń' | 'ń' | 'Ň' | 'ň' => out.push('n'),
            'Ò'..='Ö' | 'Ø' | 'ò'..='ö' | 'ø' | 'Ō' | 'ō' => out.push('o'),
            'Œ' | 'œ' => out.push_str("oe"),
            'Ŕ' | 'ŕ' | 'Ř' | 'ř' => out.push('r'),
            'Ś' | 'ś' | 'Š' | 'š' | 'Ş' | 'ş' => out.push('s'),
            'ß' => out.push_str("ss"),
            'Ť' | 'ť' | 'Ţ' | 'ţ' => out.push('t'),
            'Ù'..='Ü' | 'ù'..='ü' | 'Ū' | 'ū' | 'Ů' | 'ů' => out.push('u'),
            'Ý' | 'ý' | 'Ÿ' | 'ÿ' => out.push('y'),
            'Ź' | 'ź' | 'Ż' | 'ż' | 'Ž' | 'ž' => out.push('z'),
            '’' | '‘' => out.push('\''),
            '–' | '—' => out.push('-'),
            other => {
                for lc in other.to_lowercase() {
                    out.push(lc);
                }
            }
        }
    }
    out
}

#[inline]
pub(crate) fn ascii_lower_with<R>(s: &str, f: impl FnOnce(&str) -> R) -> R {
    let bytes = s.as_bytes();
    if bytes.len() <= 256 {
        let mut buf = [0u8; 256];
        for (dst, &src) in buf[..bytes.len()].iter_mut().zip(bytes) {
            *dst = src.to_ascii_lowercase();
        }
        // ASCII lowercasing preserves UTF-8 validity and byte offsets.
        let low = std::str::from_utf8(&buf[..bytes.len()]).unwrap_or(s);
        f(low)
    } else {
        let low = s.to_ascii_lowercase();
        f(&low)
    }
}

fn collapse_ws(s: &str) -> String {
    if !s.contains("  ") && !s.bytes().any(|b| matches!(b, b'\t' | b'\r' | b'\n')) {
        return s.to_string();
    }
    let mut out = String::with_capacity(s.len());
    for word in s.split_whitespace() {
        if !out.is_empty() { out.push(' '); }
        out.push_str(word);
    }
    out
}

pub(crate) fn clean_title(raw: &str) -> String {
    let trimmed = raw.trim();
    if !trimmed.as_bytes().iter().any(|&b| matches!(b, b'(' | b'[' | b'-')) {
        return collapse_ws(trimmed.trim_end_matches(&['-', '–', '—'][..]).trim());
    }
    let end = ascii_lower_with(trimmed, |low| {
        let mut end = trimmed.len();
        for marker in CLEAN_MARKERS {
            if let Some(idx) = low[..end].find(marker) {
                if *marker == " - 20" || *marker == " - 19" {
                    let tail = &low[idx..end];
                    if !tail.contains("remaster") && !tail.contains("version") && !tail.contains("mix") {
                        continue;
                    }
                }
                if idx > 0 {
                    end = idx;
                }
            }
        }
        end
    });
    collapse_ws(trimmed[..end].trim().trim_end_matches(&['-', '–', '—'][..]).trim())
}

fn find_word_boundary(hay: &str, pat: &str) -> Option<usize> {
    let bytes = hay.as_bytes();
    let mut offset = 0;
    while let Some(rel) = hay[offset..].find(pat) {
        let pos = offset + rel;
        let end = pos + pat.len();
        let left_ok = pos == 0 || !bytes[pos - 1].is_ascii_alphanumeric();
        let right_ok = end == bytes.len() || !bytes[end].is_ascii_alphanumeric();
        if left_ok && right_ok {
            return Some(pos);
        }
        offset = pos + 1;
    }
    None
}

/// Strips trailing remix / live / acoustic / edit qualifiers to recover core song title.
pub(crate) fn base_title_without_version(raw: &str) -> String {
    let cleaned = clean_title(raw);
    ascii_lower_with(&cleaned, |low| {
        for pat in ["remix", "mix", "edit", "version", "live", "acoustic", "unplugged", "stripped", "sped up", "slowed"] {
            if let Some(pos) = find_word_boundary(low, pat) {
                let prefix = &cleaned[..pos];
                let cut = prefix.rfind('(').or_else(|| prefix.rfind('['))
                    .or_else(|| prefix.rfind(" - ")).or_else(|| prefix.rfind(" – "));
                if let Some(idx) = cut {
                    if idx > 0 {
                        let cand = cleaned[..idx].trim().trim_end_matches(&['-', '–', '—'][..]).trim();
                        if cand.chars().count() >= 2 {
                            return cand.to_string();
                        }
                    }
                }
            }
        }
        cleaned.clone()
    })
}

/// RFC 3986 path-segment percent encoder (encodes spaces as `%20`, never `+`).
pub(crate) fn percent_encode_path_segment(input: &str) -> String {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let mut out = String::with_capacity(input.len() + 12);
    for b in input.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push('%');
            out.push(HEX[(b >> 4) as usize] as char);
            out.push(HEX[(b & 0x0f) as usize] as char);
        }
    }
    out
}

pub(crate) fn strip_artist_channel_suffix(artist: &str) -> String {
    let trimmed = artist.trim();
    ascii_lower_with(trimmed, |low| {
        for suffix in [" - topic", " – topic", " — topic", " - official"] {
            if low.ends_with(suffix) && trimmed.len() > suffix.len() {
                return trimmed[..trimmed.len() - suffix.len()].trim().to_string();
            }
        }
        trimmed.to_string()
    })
}

pub(crate) fn primary_artist_name(artist: &str) -> String {
    let base = strip_artist_channel_suffix(artist);
    let end = ascii_lower_with(&base, |low| {
        let mut end = base.len();
        for sep in [",", " & ", " feat.", " ft.", " feat ", " ft ", " x ", " / "] {
            if let Some(idx) = low[..end].find(sep) {
                if idx > 0 {
                    end = idx;
                }
            }
        }
        end
    });
    strip_artist_channel_suffix(&base[..end])
}

pub(crate) fn split_artists(artist: &str) -> Vec<String> {
    let mut normalized = fold_diacritics_lower(&strip_artist_channel_suffix(artist));
    for sep in [" feat. ", " ft. ", " feat ", " ft ", " & ", " x ", " / ", " and ", " with "] {
        normalized = normalized.replace(sep, ",");
    }
    let mut out = Vec::new();
    for part in normalized.split(',') {
        let p = strip_artist_channel_suffix(part.trim());
        if !p.is_empty() && !matches!(p.as_str(), "unknown artist" | "unknown" | "various artists")
            && !out.iter().any(|x| x == &p)
        {
            out.push(p);
        }
    }
    out
}

fn norm_alnum(s: &str) -> String {
    fold_diacritics_lower(s).chars().filter(|c| c.is_alphanumeric()).collect()
}

fn target_wants_remix(norm_target: &str) -> bool {
    norm_target.contains("remix") || norm_target.contains(" mix") || norm_target.contains("(mix")
}

pub(crate) fn matches_artist_item_for(item: &Value, artists_folded: &[String], wants_remix: bool) -> bool {
    let a = fold_diacritics_lower(item.get("artistName").and_then(Value::as_str).unwrap_or("").trim());
    let t = fold_diacritics_lower(item.get("trackName").and_then(Value::as_str).unwrap_or(""));
    if (!wants_remix && t.contains("remix")) || artists_folded.is_empty() || a.is_empty() {
        return false;
    }
    artists_folded.iter().any(|c| !c.is_empty() && (a.contains(c.as_str()) || c.contains(a.as_str())))
}

#[cfg(test)]
pub(crate) fn matches_artist_item(item: &Value, artist_low: &str) -> bool {
    matches_artist_item_for(item, &split_artists(artist_low), false)
}

pub(crate) fn matches_title_item(item: &Value, norm_target: &str) -> bool {
    let folded_target = fold_diacritics_lower(norm_target.trim());
    let tn_raw = item.get("trackName").and_then(Value::as_str).unwrap_or("").trim();
    if folded_target.is_empty() || tn_raw.is_empty() {
        return false;
    }
    let tn = fold_diacritics_lower(tn_raw);
    if tn.contains("remix") && !target_wants_remix(&folded_target) {
        return false;
    }
    if tn == folded_target || tn.contains(&folded_target) {
        return true;
    }
    let clean_tn = fold_diacritics_lower(&clean_title(tn_raw));
    if !clean_tn.is_empty() && (clean_tn == folded_target || clean_tn.contains(&folded_target)) {
        return true;
    }
    let alnum_t = norm_alnum(&folded_target);
    let alnum_i = norm_alnum(&clean_tn);
    alnum_t.chars().count() >= 3 && !alnum_i.is_empty() && (alnum_i == alnum_t || alnum_i.contains(&alnum_t))
}

fn non_empty_str(v: &Value, key: &str) -> bool {
    v.get(key).and_then(Value::as_str).map(|s| !s.trim().is_empty()).unwrap_or(false)
}

fn item_has_lyrics(item: &Value) -> bool {
    non_empty_str(item, "syncedLyrics")
        || non_empty_str(item, "plainLyrics")
        || item.get("instrumental").and_then(Value::as_bool).unwrap_or(false)
}

fn is_distinct_title(clean_t: &str) -> bool {
    clean_t.split_whitespace().filter(|w| w.len() >= 2).count() >= 3
        && norm_alnum(clean_t).chars().count() >= 12
}

#[cfg(test)]
pub(crate) fn select_best_lrclib_candidate<'a>(
    items: &'a [Value], clean_t: &str, artist_raw: &str, duration_ms: Option<u64>,
) -> Option<(&'a Value, bool)> {
    select_best_lrclib_candidate_opts(items, clean_t, artist_raw, duration_ms, false)
}

pub(crate) fn select_best_lrclib_candidate_opts<'a>(
    items: &'a [Value], clean_t: &str, artist_raw: &str, duration_ms: Option<u64>, require_artist: bool,
) -> Option<(&'a Value, bool)> {
    let norm_target = fold_diacritics_lower(clean_t.trim());
    if norm_target.is_empty() {
        return None;
    }
    let artists_folded = split_artists(artist_raw);
    let wants_remix = target_wants_remix(&norm_target);
    let target_sec = duration_ms.filter(|&d| d > 10_000).map(|d| (d / 1000) as i64);
    let distinct = is_distinct_title(clean_t);
    let alnum_target = norm_alnum(&norm_target);

    let target_alnum_ok = alnum_target.chars().count() >= 3;

    items.iter()
        .filter(|item| item_has_lyrics(item))
        .filter_map(|item| {
            let tn_raw = item.get("trackName").and_then(Value::as_str).unwrap_or("").trim();
            if tn_raw.is_empty() {
                return None;
            }
            let tn_low = fold_diacritics_lower(tn_raw);
            if tn_low.contains("remix") && !wants_remix {
                return None;
            }
            let clean_tn = fold_diacritics_lower(&clean_title(tn_raw));
            let title_matches = tn_low == norm_target
                || tn_low.contains(&norm_target)
                || (!clean_tn.is_empty() && (clean_tn == norm_target || clean_tn.contains(&norm_target)))
                || (target_alnum_ok && {
                    let alnum_i = norm_alnum(&clean_tn);
                    !alnum_i.is_empty() && (alnum_i == alnum_target || alnum_i.contains(&alnum_target))
                });
            if !title_matches {
                return None;
            }
            let artist_match = matches_artist_item_for(item, &artists_folded, wants_remix);
            let item_dur = item.get("duration").and_then(Value::as_f64).map(|d| d.round() as i64);
            let dur_diff = match (target_sec, item_dur) {
                (Some(t), Some(d)) => (t - d).abs(),
                _ => i64::MAX,
            };
            let exact_title = tn_low == norm_target
                || clean_tn == norm_target
                || norm_alnum(&tn_low) == alnum_target;
            if !artists_folded.is_empty() && !artist_match {
                if require_artist {
                    return None;
                }
                let allow_artistless = distinct && match (target_sec, item_dur) {
                    (Some(_), Some(_)) => dur_diff <= 4,
                    (None, _) => exact_title,
                    (Some(_), None) => false,
                };
                if !allow_artistless {
                    return None;
                }
            }
            let has_synced = non_empty_str(item, "syncedLyrics");
            let remix_aligned = tn_low.contains("remix") == wants_remix;
            let dur_close = match (target_sec, item_dur) {
                (Some(_), Some(_)) => dur_diff <= 6,
                (None, _) => true,
                (Some(_), None) => false,
            };
            let high_conf = artist_match && has_synced && dur_close && remix_aligned && exact_title;
            let key = (artist_match, has_synced, dur_close, remix_aligned, exact_title, Reverse(dur_diff));
            Some((key, item, high_conf))
        })
        .max_by_key(|(k, _, _)| *k)
        .map(|(_, item, high_conf)| (item, high_conf))
}

async fn send_lrclib_with_retry(client: &Client, url: &str, label: &str) -> Result<reqwest::Response, String> {
    match client.get(url).timeout(LRCLIB_TIMEOUT).header("User-Agent", LRCLIB_UA).send().await {
        Ok(r) => Ok(r),
        Err(first_err) => {
            if first_err.is_timeout() || (first_err.is_connect() && format!("{first_err:?}").to_ascii_lowercase().contains("refused")) {
                return Err(format!("{label}: {first_err}"));
            }
            client.get(url).timeout(LRCLIB_TIMEOUT).header("User-Agent", LRCLIB_UA).send().await
                .map_err(|e| format!("{label}: {e}"))
        }
    }
}

fn enc_query(s: &str) -> String {
    url::form_urlencoded::byte_serialize(s.as_bytes()).collect()
}

async fn fetch_lrclib_get(
    client: &Client, clean_t: &str, primary_artist: &str, album: Option<&str>, duration_ms: Option<u64>,
) -> Result<Option<LyricsData>, String> {
    if clean_t.is_empty() || primary_artist.is_empty() {
        return Ok(None);
    }
    let mut url = format!("https://lrclib.net/api/get?artist_name={}&track_name={}", enc_query(primary_artist), enc_query(clean_t));
    if let Some(alb) = album.map(str::trim).filter(|s| !s.is_empty()) {
        url.push_str(&format!("&album_name={}", enc_query(alb)));
    }
    if let Some(dur) = duration_ms.filter(|&d| d > 10_000) {
        url.push_str(&format!("&duration={}", dur / 1000));
    }
    let resp = send_lrclib_with_retry(client, &url, "Lyrics /api/get failed").await?;
    if resp.status().as_u16() == 404 {
        return Ok(None);
    }
    if !resp.status().is_success() {
        return Err(format!("Lyrics /api/get HTTP {}", resp.status().as_u16()));
    }
    let val: Value = resp.json().await.map_err(|e| format!("Lyrics JSON error: {e}"))?;
    let parsed = parse_lrclib_item(&val);
    Ok((parsed.synced_lyrics.is_some() || parsed.plain_lyrics.is_some() || parsed.instrumental).then_some(parsed))
}

async fn fetch_lrclib_search(
    client: &Client, query: &str, clean_t: &str, artist_raw: &str, duration_ms: Option<u64>, require_artist: bool,
) -> Result<Option<(LyricsData, bool)>, String> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    let url = format!("https://lrclib.net/api/search?q={}", enc_query(trimmed));
    let resp = send_lrclib_with_retry(client, &url, "Lyrics lookup failed").await?;
    if resp.status().as_u16() == 404 {
        return Ok(None);
    }
    if !resp.status().is_success() {
        return Err(format!("Lyrics search HTTP {}", resp.status().as_u16()));
    }
    let arr: Vec<Value> = resp.json().await.map_err(|e| format!("Lyrics JSON error: {e}"))?;
    Ok(select_best_lrclib_candidate_opts(&arr, clean_t, artist_raw, duration_ms, require_artist)
        .map(|(hit, high)| (parse_lrclib_item(hit), high)))
}

async fn fetch_lyrics_ovh_fallback(client: &Client, title: &str, primary_artist: &str) -> Option<LyricsData> {
    if title.trim().is_empty() || primary_artist.trim().is_empty() {
        return None;
    }
    let url = format!(
        "https://api.lyrics.ovh/v1/{}/{}",
        percent_encode_path_segment(primary_artist.trim()),
        percent_encode_path_segment(title.trim()),
    );
    let resp = client.get(&url).timeout(LYRICS_OVH_TIMEOUT).header("User-Agent", LRCLIB_UA).send().await.ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let val: Value = resp.json().await.ok()?;
    let raw = val.get("lyrics").and_then(Value::as_str)?.trim();
    (raw.len() >= 24).then(|| LyricsData {
        synced_lyrics: None,
        plain_lyrics: Some(raw.replace("\r\n", "\n").replace('\r', "\n")),
        instrumental: false,
        source: "lyrics.ovh".into(),
    })
}

struct LyricsFlightGuard {
    key: String,
    tx: watch::Sender<bool>,
}

impl Drop for LyricsFlightGuard {
    fn drop(&mut self) {
        if let Ok(mut g) = LYRICS_INFLIGHT.lock() {
            g.remove(&self.key);
        }
        let _ = self.tx.send(true);
    }
}

async fn store_lyrics_cache(key: String, data: LyricsData) {
    let mut g = LYRICS_CACHE.write().await;
    g.retain(|_, (ts, _)| ts.elapsed() < LYRICS_CACHE_TTL);
    if !g.contains_key(&key) && g.len() >= LYRICS_CACHE_MAX {
        if let Some(oldest) = g.iter().min_by_key(|(_, (ts, _))| *ts).map(|(k, _)| k.clone()) {
            g.remove(&oldest);
        }
    }
    g.insert(key, (Instant::now(), data));
}

pub async fn fetch_lyrics(
    client: &Client, title: &str, artist: &str, album: Option<&str>, duration_ms: Option<u64>,
) -> Result<LyricsData, String> {
    let clean_t = clean_title(title);
    let primary_artist = primary_artist_name(artist);
    if clean_t.is_empty() {
        return Err(format!("{LYRICS_NOT_FOUND_PREFIX} Empty track title."));
    }
    let album_norm = album.map(str::trim).unwrap_or("").to_ascii_lowercase();
    let dur_key = match duration_ms {
        Some(d) => ((d.saturating_add(2500)) / 5000).to_string(),
        None => "none".to_string(),
    };
    let cache_key = format!(
        "{}|{}|{}|{}",
        clean_t.to_ascii_lowercase(),
        primary_artist.to_ascii_lowercase(),
        album_norm,
        dur_key
    );
    if let Some(hit) = LYRICS_CACHE
        .read()
        .await
        .get(&cache_key)
        .filter(|(ts, _)| ts.elapsed() < LYRICS_CACHE_TTL)
        .map(|(_, d)| d.clone())
    {
        return Ok(hit);
    }
    let role = {
        let mut g = LYRICS_INFLIGHT.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(tx) = g.get(&cache_key) {
            Err(tx.subscribe())
        } else {
            let (tx, _rx) = watch::channel(false);
            g.insert(cache_key.clone(), tx.clone());
            Ok(tx)
        }
    };
    let _flight_guard = match role {
        Err(mut rx) => {
            let _ = tokio::time::timeout(LYRICS_TOTAL_BUDGET, rx.wait_for(|&done| done)).await;
            if let Some(hit) = LYRICS_CACHE
                .read()
                .await
                .get(&cache_key)
                .filter(|(ts, _)| ts.elapsed() < LYRICS_CACHE_TTL)
                .map(|(_, d)| d.clone())
            {
                return Ok(hit);
            }
            None
        }
        Ok(tx) => Some(LyricsFlightGuard { key: cache_key.clone(), tx }),
    };

    let res = tokio::time::timeout(
        LYRICS_TOTAL_BUDGET,
        fetch_lyrics_inner(client, &clean_t, &primary_artist, artist, album, duration_ms),
    )
    .await
    .unwrap_or_else(|_| Err("Lyrics lookup timed out.".into()));
    if let Ok(ref data) = res {
        store_lyrics_cache(cache_key, data.clone()).await;
    }
    res
}

async fn fetch_lyrics_inner(
    client: &Client, clean_t: &str, primary_artist: &str, artist: &str, album: Option<&str>, duration_ms: Option<u64>,
) -> Result<LyricsData, String> {
    let deadline = Instant::now() + LYRICS_TOTAL_BUDGET;
    let q = if primary_artist.is_empty() { clean_t.to_string() } else { format!("{clean_t} {primary_artist}") };

    let get_fut = fetch_lrclib_get(client, clean_t, primary_artist, album, duration_ms);
    let search_fut = fetch_lrclib_search(client, &q, clean_t, artist, duration_ms, false);
    tokio::pin!(get_fut, search_fut);

    let (get_res, search_res) = tokio::select! {
        g = &mut get_fut => {
            if let Ok(Some(ref d)) = g {
                if d.synced_lyrics.is_some() || d.instrumental { return Ok(d.clone()); }
            }
            (g, search_fut.await)
        }
        s = &mut search_fut => {
            if let Ok(Some((ref d, true))) = s {
                if let Ok(Ok(Some(exact))) = tokio::time::timeout(LRCLIB_GET_GRACE, &mut get_fut).await {
                    if exact.synced_lyrics.is_some() || exact.instrumental { return Ok(exact); }
                }
                return Ok(d.clone());
            }
            (get_fut.await, s)
        }
    };

    match (&get_res, &search_res) {
        (Ok(Some(g)), Ok(Some((s, _)))) => {
            return Ok(if g.synced_lyrics.is_some() || g.instrumental || s.synced_lyrics.is_none() {
                g.clone()
            } else {
                s.clone()
            });
        }
        (Ok(Some(g)), _) => return Ok(g.clone()),
        (_, Ok(Some((s, _)))) => return Ok(s.clone()),
        _ => {}
    }

    let mut had_authoritative_ok = get_res.is_ok() || search_res.is_ok();
    let mut last_err = search_res.err().or_else(|| get_res.err()).unwrap_or_else(|| "Lyrics lookup failed".into());

    let base_t = base_title_without_version(clean_t);
    if Instant::now() < deadline && !base_t.is_empty() && !base_t.eq_ignore_ascii_case(clean_t) {
        let base_q = if primary_artist.is_empty() { base_t.clone() } else { format!("{base_t} {primary_artist}") };
        let (base_get, base_search) = tokio::join!(
            fetch_lrclib_get(client, &base_t, primary_artist, None, None),
            fetch_lrclib_search(client, &base_q, &base_t, artist, None, true),
        );
        match (base_get, base_search) {
            (Ok(Some(g)), _) if g.synced_lyrics.is_some() || g.instrumental => return Ok(g),
            (_, Ok(Some((s, _)))) => return Ok(s),
            (Ok(Some(g)), _) => return Ok(g),
            (g, s) => {
                if g.is_ok() || s.is_ok() { had_authoritative_ok = true; }
                else if let Some(e) = s.err().or_else(|| g.err()) { last_err = e; }
            }
        }
    }

    if Instant::now() < deadline && !primary_artist.is_empty() {
        let try_title_only = had_authoritative_ok;
        let try_ovh = had_authoritative_ok || !last_err.to_ascii_lowercase().contains("refused");
        let lookup_title = if !base_t.is_empty() { base_t.as_str() } else { clean_t };
        let (title_res, ovh_res) = tokio::join!(
            async {
                if try_title_only {
                    Some(fetch_lrclib_search(client, clean_t, clean_t, artist, duration_ms, false).await)
                } else {
                    None
                }
            },
            async {
                if try_ovh {
                    fetch_lyrics_ovh_fallback(client, lookup_title, primary_artist).await
                } else {
                    None
                }
            },
        );
        if let Some(tr) = title_res {
            match tr {
                Ok(Some((data, _))) => return Ok(data),
                Ok(None) => had_authoritative_ok = true,
                Err(e) => last_err = e,
            }
        }
        if let Some(ovh) = ovh_res {
            return Ok(ovh);
        }
    }

    if had_authoritative_ok {
        Err(format!("{LYRICS_NOT_FOUND_PREFIX} No lyrics found for this track."))
    } else {
        Err(last_err)
    }
}

fn parse_lrclib_item(val: &Value) -> LyricsData {
    let opt = |k| val.get(k).and_then(Value::as_str).map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    LyricsData {
        synced_lyrics: opt("syncedLyrics"),
        plain_lyrics: opt("plainLyrics"),
        instrumental: val.get("instrumental").and_then(Value::as_bool).unwrap_or(false),
        source: "LRCLIB".into(),
    }
}

pub async fn purge_cache() {
    let mut g = LYRICS_CACHE.write().await;
    g.clear();
    g.shrink_to_fit();
}
