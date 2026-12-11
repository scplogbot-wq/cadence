use reqwest::Client;
use serde_json::Value;
use std::cmp::Reverse;
use std::time::{Duration, Instant};

use crate::models::LyricsData;

const LRCLIB_TIMEOUT: Duration = Duration::from_secs(18);
const LRCLIB_GET_GRACE: Duration = Duration::from_millis(350);
const LYRICS_OVH_TIMEOUT: Duration = Duration::from_secs(10);
const LYRICS_TOTAL_BUDGET: Duration = Duration::from_secs(26);
const LRCLIB_UA: &str = "Cadence/2.0 (https://cadence.app)";
pub const LYRICS_NOT_FOUND_PREFIX: &str = "LYRICS_NOT_FOUND:";

/// Folds common Latin diacritics into ASCII lowercase for tolerant artist/title matching
/// (e.g. `ROSÉ` -> `rose`, `Beyoncé` -> `beyonce`, `Måneskin` -> `maneskin`, `Sigur Rós` -> `sigur ros`).
pub(crate) fn fold_diacritics_lower(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        match ch {
            'À' | 'Á' | 'Â' | 'Ã' | 'Ä' | 'Å' | 'à' | 'á' | 'â' | 'ã' | 'ä' | 'å' | 'Ā' | 'ā'
            | 'Ă' | 'ă' | 'Ą' | 'ą' => out.push('a'),
            'Æ' | 'æ' => out.push_str("ae"),
            'Ç' | 'ç' | 'Ć' | 'ć' | 'Č' | 'č' => out.push('c'),
            'Ď' | 'ď' | 'Đ' | 'đ' => out.push('d'),
            'È' | 'É' | 'Ê' | 'Ë' | 'è' | 'é' | 'ê' | 'ë' | 'Ē' | 'ē' | 'Ě' | 'ě' | 'Ę' | 'ę' => {
                out.push('e')
            }
            'Ğ' | 'ğ' => out.push('g'),
            'Ì' | 'Í' | 'Î' | 'Ï' | 'ì' | 'í' | 'î' | 'ï' | 'Ī' | 'ī' | 'İ' | 'ı' => out.push('i'),
            'Ł' | 'ł' => out.push('l'),
            'Ñ' | 'ñ' | 'Ń' | 'ń' | 'Ň' | 'ň' => out.push('n'),
            'Ò' | 'Ó' | 'Ô' | 'Õ' | 'Ö' | 'Ø' | 'ò' | 'ó' | 'ô' | 'õ' | 'ö' | 'ø' | 'Ō' | 'ō' => {
                out.push('o')
            }
            'Œ' | 'œ' => out.push_str("oe"),
            'Ŕ' | 'ŕ' | 'Ř' | 'ř' => out.push('r'),
            'Ś' | 'ś' | 'Š' | 'š' | 'Ş' | 'ş' => out.push('s'),
            'ß' => out.push_str("ss"),
            'Ť' | 'ť' | 'Ţ' | 'ţ' => out.push('t'),
            'Ù' | 'Ú' | 'Û' | 'Ü' | 'ù' | 'ú' | 'û' | 'ü' | 'Ū' | 'ū' | 'Ů' | 'ů' => out.push('u'),
            'Ý' | 'ý' | 'Ÿ' | 'ÿ' => out.push('y'),
            'Ź' | 'ź' | 'Ż' | 'ż' | 'Ž' | 'ž' => out.push('z'),
            '’' | '‘' | '`' => out.push('\''),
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

pub(crate) fn clean_title(raw: &str) -> String {
    let mut s = raw.trim().to_string();
    for marker in [
        "(Official",
        "[Official",
        "(Lyrics",
        "[Lyrics",
        "(Lyric",
        "[Lyric",
        "(Audio",
        "[Audio",
        "(Music Video",
        "[Music Video",
        "(Visualizer",
        "[Visualizer",
        "(Explicit",
        "[Explicit",
        "(Clean",
        "[Clean",
        "(Remaster",
        "[Remaster",
        " - Remaster",
        " - 20",
        " - 19",
        "(Radio Edit",
        "[Radio Edit",
        " - Radio Edit",
        "(Single Version",
        " - Single Version",
        "(Album Version",
        " - Album Version",
        "(Deluxe",
        "[Deluxe",
        "(Bonus",
        "[Bonus",
        "(feat.",
        "[feat.",
        "(ft.",
        "[ft.",
        "(with ",
        "[with ",
        " - From \"",
        " (From \"",
    ] {
        // ASCII-only lowercasing preserves byte length and UTF-8 char boundaries
        if let Some(idx) = s.to_ascii_lowercase().find(&marker.to_ascii_lowercase()) {
            // Only strip " - 20.." / " - 19.." when followed by year/remaster context
            if marker == " - 20" || marker == " - 19" {
                let tail = s[idx..].to_ascii_lowercase();
                if !tail.contains("remaster") && !tail.contains("version") && !tail.contains("mix") {
                    continue;
                }
            }
            if idx > 0 {
                s.truncate(idx);
            }
        }
    }
    s.trim().trim_end_matches(&['-', '–', '—'][..]).trim().to_string()
}

/// Strips trailing remix / live / acoustic / edit qualifiers to recover the core song title
/// for Tier-2 artist-verified fallback (e.g. `"The Weekend (Funk Wav Remix)"` -> `"The Weekend"`).
pub(crate) fn base_title_without_version(raw: &str) -> String {
    let cleaned = clean_title(raw);
    let mut s = cleaned.clone();
    let low = s.to_ascii_lowercase();
    for pat in ["remix", "mix", "edit", "version", "live", "acoustic", "unplugged", "stripped", "sped up", "slowed"] {
        if let Some(pos) = low.find(pat) {
            // Find opening '(' or '[' or " - " before the qualifier
            let prefix = &s[..pos];
            let cut = prefix
                .rfind('(')
                .or_else(|| prefix.rfind('['))
                .or_else(|| prefix.rfind(" - "))
                .or_else(|| prefix.rfind(" – "));
            if let Some(idx) = cut {
                if idx > 0 {
                    let candidate = s[..idx].trim().trim_end_matches(&['-', '–', '—'][..]).trim();
                    if candidate.chars().count() >= 2 {
                        s = candidate.to_string();
                        break;
                    }
                }
            }
        }
    }
    s
}

/// RFC 3986 path-segment percent encoder (encodes spaces as `%20`, never `+`).
pub(crate) fn percent_encode_path_segment(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 12);
    for b in input.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            use std::fmt::Write;
            let _ = write!(out, "%{b:02X}");
        }
    }
    out
}

/// Strips YouTube auto-generated channel suffixes like `" - Topic"` so artist matching works cross-provider.
pub(crate) fn strip_artist_channel_suffix(artist: &str) -> String {
    let trimmed = artist.trim();
    let low = trimmed.to_ascii_lowercase();
    for suffix in [" - topic", " – topic", " — topic", " - official"] {
        if low.ends_with(suffix) && trimmed.len() > suffix.len() {
            return trimmed[..trimmed.len() - suffix.len()].trim().to_string();
        }
    }
    trimmed.to_string()
}

pub(crate) fn primary_artist_name(artist: &str) -> String {
    let mut s = strip_artist_channel_suffix(artist);
    for sep in [",", " & ", " feat.", " ft.", " feat ", " ft ", " x ", " / "] {
        if let Some(idx) = s.to_ascii_lowercase().find(sep) {
            if idx > 0 {
                s.truncate(idx);
            }
        }
    }
    strip_artist_channel_suffix(&s)
}

pub(crate) fn split_artists(artist: &str) -> Vec<String> {
    let cleaned = strip_artist_channel_suffix(artist);
    let mut normalized = fold_diacritics_lower(&cleaned);
    for sep in [" feat. ", " ft. ", " feat ", " ft ", " & ", " x ", " / ", " and ", " with "] {
        normalized = normalized.replace(sep, ",");
    }
    let mut out = Vec::new();
    for part in normalized.split(',') {
        let p = strip_artist_channel_suffix(part.trim());
        if p.len() >= 2
            && p != "unknown artist"
            && p != "unknown"
            && p != "various artists"
            && !out.iter().any(|x| x == &p)
        {
            out.push(p);
        }
    }
    out
}

fn norm_alnum(s: &str) -> String {
    fold_diacritics_lower(s)
        .chars()
        .filter(|c| c.is_alphanumeric())
        .collect()
}

fn target_wants_remix(norm_target: &str) -> bool {
    norm_target.contains("remix") || norm_target.contains(" mix") || norm_target.contains("(mix")
}

pub(crate) fn matches_artist_item_for(item: &Value, artists_folded: &[String], wants_remix: bool) -> bool {
    let a = fold_diacritics_lower(
        item.get("artistName")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim(),
    );
    let t = fold_diacritics_lower(
        item.get("trackName")
            .and_then(|v| v.as_str())
            .unwrap_or(""),
    );
    if !wants_remix && t.contains("remix") {
        return false;
    }
    if artists_folded.is_empty() || a.is_empty() {
        return false;
    }
    artists_folded
        .iter()
        .any(|cand| !cand.is_empty() && (a.contains(cand.as_str()) || cand.contains(a.as_str())))
}

#[cfg(test)]
pub(crate) fn matches_artist_item(item: &Value, artist_low: &str) -> bool {
    let artists = split_artists(artist_low);
    matches_artist_item_for(item, &artists, false)
}

pub(crate) fn matches_title_item(item: &Value, norm_target: &str) -> bool {
    let folded_target = fold_diacritics_lower(norm_target.trim());
    if folded_target.is_empty() {
        return false;
    }
    let tn_raw = item
        .get("trackName")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    if tn_raw.is_empty() {
        return false;
    }
    let tn = fold_diacritics_lower(tn_raw);
    let wants_remix = target_wants_remix(&folded_target);
    if tn.contains("remix") && !wants_remix {
        return false;
    }
    if tn == folded_target || tn.contains(&folded_target) {
        return true;
    }
    let clean_tn = fold_diacritics_lower(&clean_title(tn_raw));
    if !clean_tn.is_empty() && (clean_tn == folded_target || clean_tn.contains(&folded_target)) {
        return true;
    }
    let alnum_target = norm_alnum(&folded_target);
    let alnum_item = norm_alnum(&clean_tn);
    if alnum_target.len() >= 3 && !alnum_item.is_empty() {
        if alnum_item == alnum_target || alnum_item.contains(&alnum_target) {
            return true;
        }
    }
    false
}

fn item_has_lyrics(item: &Value) -> bool {
    let synced = item
        .get("syncedLyrics")
        .and_then(|v| v.as_str())
        .map(|s| !s.trim().is_empty())
        .unwrap_or(false);
    let plain = item
        .get("plainLyrics")
        .and_then(|v| v.as_str())
        .map(|s| !s.trim().is_empty())
        .unwrap_or(false);
    let inst = item
        .get("instrumental")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    synced || plain || inst
}

fn is_distinct_title(clean_t: &str) -> bool {
    let words = clean_t.split_whitespace().filter(|w| w.len() >= 2).count();
    let chars = norm_alnum(clean_t).chars().count();
    words >= 3 && chars >= 12
}

/// Strictly selects the best title-matched LRCLIB candidate, ranking by
/// (artist_match, synced, duration_delta <= 6s, remix_alignment, exact_title).
/// Returns `(item, is_high_confidence_synced)`.
#[cfg(test)]
pub(crate) fn select_best_lrclib_candidate<'a>(
    items: &'a [Value],
    clean_t: &str,
    artist_raw: &str,
    duration_ms: Option<u64>,
) -> Option<(&'a Value, bool)> {
    select_best_lrclib_candidate_opts(items, clean_t, artist_raw, duration_ms, false)
}

pub(crate) fn select_best_lrclib_candidate_opts<'a>(
    items: &'a [Value],
    clean_t: &str,
    artist_raw: &str,
    duration_ms: Option<u64>,
    require_artist: bool,
) -> Option<(&'a Value, bool)> {
    let norm_target = fold_diacritics_lower(clean_t.trim());
    if norm_target.is_empty() {
        return None;
    }
    let artists_folded = split_artists(artist_raw);
    let wants_remix = target_wants_remix(&norm_target);
    let target_sec = duration_ms.filter(|&d| d > 10_000).map(|d| (d / 1000) as i64);
    let distinct = is_distinct_title(clean_t);

    items
        .iter()
        .filter(|item| item_has_lyrics(item) && matches_title_item(item, &norm_target))
        .filter_map(|item| {
            let artist_match = matches_artist_item_for(item, &artists_folded, wants_remix);
            let item_dur = item
                .get("duration")
                .and_then(|v| v.as_f64())
                .map(|d| d.round() as i64);
            let dur_diff = match (target_sec, item_dur) {
                (Some(t), Some(d)) => (t - d).abs(),
                _ => i64::MAX,
            };
            // Never pick a random wrong-artist match for short/generic titles when caller supplied an artist
            if !artists_folded.is_empty() && !artist_match {
                if require_artist {
                    return None;
                }
                let allow_artistless = distinct
                    && match (target_sec, item_dur) {
                        (Some(_), Some(_)) => dur_diff <= 8,
                        (None, _) => true,
                        (Some(_), None) => false,
                    };
                if !allow_artistless {
                    return None;
                }
            }

            let has_synced = item
                .get("syncedLyrics")
                .and_then(|v| v.as_str())
                .map(|s| !s.trim().is_empty())
                .unwrap_or(false);
            let tn_low = fold_diacritics_lower(
                item.get("trackName")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim(),
            );
            let remix_aligned = tn_low.contains("remix") == wants_remix;
            let exact_title = tn_low == norm_target
                || fold_diacritics_lower(&clean_title(&tn_low)) == norm_target
                || norm_alnum(&tn_low) == norm_alnum(&norm_target);
            let dur_close = match (target_sec, item_dur) {
                (Some(_), Some(_)) => dur_diff <= 6,
                (None, _) => true,
                (Some(_), None) => false,
            };
            let high_conf = artist_match && has_synced && dur_close && remix_aligned && exact_title;
            let key = (
                artist_match,
                has_synced,
                dur_close,
                remix_aligned,
                exact_title,
                Reverse(dur_diff),
            );
            Some((key, item, high_conf))
        })
        .max_by_key(|(k, _, _)| *k)
        .map(|(_, item, high_conf)| (item, high_conf))
}

async fn send_lrclib_with_retry(
    client: &Client,
    url: &str,
    label: &str,
) -> Result<reqwest::Response, String> {
    match client
        .get(url)
        .timeout(LRCLIB_TIMEOUT)
        .header("User-Agent", LRCLIB_UA)
        .send()
        .await
    {
        Ok(r) => Ok(r),
        Err(first_err) => {
            // Fast fail on timeout or connection-refused so slow networks don't double-burn 24s on one endpoint;
            // retry once only on transient keep-alive resets/broken pipes.
            if first_err.is_timeout() {
                return Err(format!("{label}: {first_err}"));
            }
            if first_err.is_connect() {
                let err_txt = format!("{first_err:?}").to_ascii_lowercase();
                if err_txt.contains("refused") {
                    return Err(format!("{label}: {first_err}"));
                }
            }
            client
                .get(url)
                .timeout(LRCLIB_TIMEOUT)
                .header("User-Agent", LRCLIB_UA)
                .send()
                .await
                .map_err(|e| format!("{label}: {e}"))
        }
    }
}

async fn fetch_lrclib_get(
    client: &Client,
    clean_t: &str,
    primary_artist: &str,
    album: Option<&str>,
    duration_ms: Option<u64>,
) -> Result<Option<LyricsData>, String> {
    if clean_t.is_empty() || primary_artist.is_empty() {
        return Ok(None);
    }
    let enc_t: String = url::form_urlencoded::byte_serialize(clean_t.as_bytes()).collect();
    let enc_a: String = url::form_urlencoded::byte_serialize(primary_artist.as_bytes()).collect();

    let mut url = format!("https://lrclib.net/api/get?artist_name={enc_a}&track_name={enc_t}");
    if let Some(alb) = album {
        if !alb.trim().is_empty() {
            let enc_alb: String =
                url::form_urlencoded::byte_serialize(alb.trim().as_bytes()).collect();
            url.push_str(&format!("&album_name={enc_alb}"));
        }
    }
    if let Some(dur) = duration_ms {
        if dur > 10_000 {
            url.push_str(&format!("&duration={}", dur / 1000));
        }
    }

    let resp = send_lrclib_with_retry(client, &url, "Lyrics /api/get failed").await?;

    if resp.status().as_u16() == 404 {
        return Ok(None);
    }
    if !resp.status().is_success() {
        return Err(format!("Lyrics /api/get HTTP {}", resp.status().as_u16()));
    }
    let val: Value = resp
        .json()
        .await
        .map_err(|e| format!("Lyrics JSON error: {e}"))?;
    let parsed = parse_lrclib_item(&val);
    if parsed.synced_lyrics.is_some() || parsed.plain_lyrics.is_some() || parsed.instrumental {
        Ok(Some(parsed))
    } else {
        Ok(None)
    }
}

async fn fetch_lrclib_search(
    client: &Client,
    query: &str,
    clean_t: &str,
    artist_raw: &str,
    duration_ms: Option<u64>,
    require_artist: bool,
) -> Result<Option<(LyricsData, bool)>, String> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    let enc_q: String = url::form_urlencoded::byte_serialize(trimmed.as_bytes()).collect();
    let search_url = format!("https://lrclib.net/api/search?q={enc_q}");
    let resp = send_lrclib_with_retry(client, &search_url, "Lyrics lookup failed").await?;

    if resp.status().as_u16() == 404 {
        return Ok(None);
    }
    if !resp.status().is_success() {
        return Err(format!("Lyrics search HTTP {}", resp.status().as_u16()));
    }
    let arr: Vec<Value> = resp
        .json()
        .await
        .map_err(|e| format!("Lyrics JSON error: {e}"))?;

    if let Some((hit, high_conf)) =
        select_best_lrclib_candidate_opts(&arr, clean_t, artist_raw, duration_ms, require_artist)
    {
        return Ok(Some((parse_lrclib_item(hit), high_conf)));
    }
    Ok(None)
}

async fn fetch_lyrics_ovh_fallback(
    client: &Client,
    title: &str,
    primary_artist: &str,
) -> Option<LyricsData> {
    if title.trim().is_empty() || primary_artist.trim().is_empty() {
        return None;
    }
    let enc_a = percent_encode_path_segment(primary_artist.trim());
    let enc_t = percent_encode_path_segment(title.trim());
    let url = format!("https://api.lyrics.ovh/v1/{enc_a}/{enc_t}");
    let resp = client
        .get(&url)
        .timeout(LYRICS_OVH_TIMEOUT)
        .header("User-Agent", LRCLIB_UA)
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let val: Value = resp.json().await.ok()?;
    let raw = val.get("lyrics").and_then(|v| v.as_str())?.trim();
    if raw.len() < 24 {
        return None;
    }
    // Normalize Windows CRLF and collapse excessive blank lines
    let cleaned = raw.replace("\r\n", "\n").replace("\r", "\n");
    Some(LyricsData {
        synced_lyrics: None,
        plain_lyrics: Some(cleaned),
        instrumental: false,
        source: "lyrics.ovh".into(),
    })
}

pub async fn fetch_lyrics(
    client: &Client,
    title: &str,
    artist: &str,
    album: Option<&str>,
    duration_ms: Option<u64>,
) -> Result<LyricsData, String> {
    let clean_t = clean_title(title);
    let primary_artist = primary_artist_name(artist);
    if clean_t.is_empty() {
        return Err(format!("{LYRICS_NOT_FOUND_PREFIX} Empty track title."));
    }
    let deadline = Instant::now() + LYRICS_TOTAL_BUDGET;

    let q = if primary_artist.is_empty() {
        clean_t.clone()
    } else {
        format!("{clean_t} {primary_artist}")
    };

    let get_fut = fetch_lrclib_get(client, &clean_t, &primary_artist, album, duration_ms);
    let search_fut = fetch_lrclib_search(client, &q, &clean_t, artist, duration_ms, false);
    tokio::pin!(get_fut, search_fut);

    let (get_res, search_res) = tokio::select! {
        g = &mut get_fut => {
            if let Ok(Some(ref data)) = g {
                if data.synced_lyrics.is_some() || data.instrumental {
                    return Ok(data.clone());
                }
            }
            let s = search_fut.await;
            (g, s)
        }
        s = &mut search_fut => {
            if let Ok(Some((ref data, high_conf))) = s {
                if high_conf {
                    // Verified synced search hit: grant /api/get a brief 350ms grace, then return fast
                    if let Ok(Ok(Some(exact))) = tokio::time::timeout(LRCLIB_GET_GRACE, &mut get_fut).await {
                        if exact.synced_lyrics.is_some() || exact.instrumental {
                            return Ok(exact);
                        }
                    }
                    return Ok(data.clone());
                }
            }
            let g = get_fut.await;
            (g, s)
        }
    };

    // Merge best available result from concurrent /api/get and /api/search
    match (&get_res, &search_res) {
        (Ok(Some(g)), Ok(Some((s, _)))) => {
            if g.synced_lyrics.is_some() || g.instrumental {
                return Ok(g.clone());
            }
            if s.synced_lyrics.is_some() {
                return Ok(s.clone());
            }
            return Ok(g.clone());
        }
        (Ok(Some(g)), _) => return Ok(g.clone()),
        (_, Ok(Some((s, _)))) => return Ok(s.clone()),
        _ => {}
    }

    let mut had_authoritative_ok = get_res.is_ok() || search_res.is_ok();
    let mut last_err = search_res
        .err()
        .or_else(|| get_res.err())
        .unwrap_or_else(|| "Lyrics lookup failed".to_string());

    // Step 2: Base-title artist-verified fallback for remixes/remasters/live/acoustic editions
    // (e.g. "The Weekend (Funk Wav Remix)" -> "The Weekend" by SZA)
    let base_t = base_title_without_version(&clean_t);
    if Instant::now() < deadline
        && !base_t.is_empty()
        && base_t.to_ascii_lowercase() != clean_t.to_ascii_lowercase()
    {
        let base_q = if primary_artist.is_empty() {
            base_t.clone()
        } else {
            format!("{base_t} {primary_artist}")
        };
        let (base_get, base_search) = tokio::join!(
            fetch_lrclib_get(client, &base_t, &primary_artist, None, None),
            fetch_lrclib_search(client, &base_q, &base_t, artist, None, true),
        );
        match (base_get, base_search) {
            (Ok(Some(g)), _) if g.synced_lyrics.is_some() || g.instrumental => return Ok(g),
            (_, Ok(Some((s, _)))) => return Ok(s),
            (Ok(Some(g)), _) => return Ok(g),
            (g, s) => {
                if g.is_ok() || s.is_ok() {
                    had_authoritative_ok = true;
                } else if let Some(e) = s.err().or_else(|| g.err()) {
                    last_err = e;
                }
            }
        }
    }

    // Step 3: Title-only fallback (strictly rejects generic wrong-artist hits)
    if Instant::now() < deadline && !primary_artist.is_empty() && had_authoritative_ok {
        match fetch_lrclib_search(client, &clean_t, &clean_t, artist, duration_ms, false).await {
            Ok(Some((data, _))) => return Ok(data),
            Ok(None) => had_authoritative_ok = true,
            Err(e) => last_err = e,
        }
    }

    // Step 4: Plain-lyrics fallback via lyrics.ovh when LRCLIB returned Not Found or timed out.
    // Note: if lyrics.ovh misses, it NEVER flips `had_authoritative_ok` so transient LRCLIB errors
    // still surface without poisoning the 15-minute not-found cache.
    if Instant::now() < deadline
        && !primary_artist.is_empty()
        && (had_authoritative_ok || !last_err.to_ascii_lowercase().contains("refused"))
    {
        let lookup_title = if !base_t.is_empty() { &base_t } else { &clean_t };
        if let Some(ovh) = fetch_lyrics_ovh_fallback(client, lookup_title, &primary_artist).await {
            return Ok(ovh);
        }
    }

    if had_authoritative_ok {
        Err(format!(
            "{LYRICS_NOT_FOUND_PREFIX} No lyrics found for this track."
        ))
    } else {
        Err(last_err)
    }
}

fn parse_lrclib_item(val: &Value) -> LyricsData {
    let synced = val
        .get("syncedLyrics")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let plain = val
        .get("plainLyrics")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let instrumental = val
        .get("instrumental")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    LyricsData {
        synced_lyrics: synced,
        plain_lyrics: plain,
        instrumental,
        source: "LRCLIB".into(),
    }
}
