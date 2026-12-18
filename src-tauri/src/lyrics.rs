use reqwest::Client;
use serde_json::Value;
use std::cmp::Reverse;
use std::time::{Duration, Instant};

use crate::cache::SingleFlightCache;
use crate::http_util::enc_query;
use crate::models::LyricsData;
use crate::text_util::{
    base_title_without_version, clean_title, contains_whole_phrase, detect_variant_flags,
    fold_diacritics_lower, is_placeholder_artist, percent_encode_path_segment,
    primary_artist_name, strip_artist_channel_suffix, VariantFlags,
};

const LRCLIB_TIMEOUT: Duration = Duration::from_secs(18);
const LRCLIB_GET_GRACE: Duration = Duration::from_millis(350);
const LYRICS_OVH_TIMEOUT: Duration = Duration::from_secs(10);
const LYRICS_TOTAL_BUDGET: Duration = Duration::from_secs(26);
const LRCLIB_UA: &str = "Cadence/2.0 (https://cadence.app)";
pub const LYRICS_NOT_FOUND_PREFIX: &str = "LYRICS_NOT_FOUND:";

pub(crate) fn split_artists(artist: &str) -> Vec<String> {
    let mut normalized = fold_diacritics_lower(&strip_artist_channel_suffix(artist));
    for sep in [" feat. ", " ft. ", " feat ", " ft ", " & ", " x ", " / ", " and ", " with "] {
        normalized = normalized.replace(sep, ",");
    }
    let mut out = Vec::new();
    for part in normalized.split(',') {
        let p = strip_artist_channel_suffix(part.trim());
        if !p.is_empty() && !is_placeholder_artist(&p) && !out.iter().any(|x| x == &p) {
            out.push(p);
        }
    }
    out
}

fn norm_alnum(s: &str) -> String {
    fold_diacritics_lower(s).chars().filter(|c| c.is_alphanumeric()).collect()
}

fn target_wants_remix(norm_target: &str) -> bool {
    detect_variant_flags(norm_target).has(VariantFlags::REMIX)
        || norm_target.contains(" mix")
        || norm_target.contains("(mix")
}

/// Strips leading conversational filler words ("hey", "oh", "hi") only when the remainder
/// is still a substantial multi-word title (e.g. "Hey it's me, it's Verity" -> "it's me, it's Verity",
/// while preserving short titles like "Hey Jude").
pub(crate) fn strip_leading_fillers(raw: &str) -> String {
    let low = fold_diacritics_lower(raw.trim());
    let mut cur = low.as_str();
    loop {
        let trimmed = cur.trim_start_matches(|c: char| !c.is_alphanumeric());
        let mut stripped = None;
        for prefix in ["hey ", "hey, ", "oh ", "oh, ", "ooh ", "hi ", "hi, "] {
            if let Some(rest) = trimmed.strip_prefix(prefix) {
                let r = rest.trim_start_matches(|c: char| !c.is_alphanumeric());
                if r.split_whitespace().count() >= 2 && norm_alnum(r).chars().count() >= 8 {
                    stripped = Some(r);
                    break;
                }
            }
        }
        if let Some(next) = stripped {
            cur = next;
        } else {
            break;
        }
    }
    cur.trim().to_string()
}

fn strip_trailing_parens(raw: &str) -> String {
    let mut s = raw.trim();
    loop {
        let next = if s.ends_with(')') {
            s.rfind('(').map(|i| s[..i].trim())
        } else if s.ends_with(']') {
            s.rfind('[').map(|i| s[..i].trim())
        } else {
            None
        };
        if let Some(cand) = next {
            if norm_alnum(cand).chars().count() >= 2 {
                s = cand.trim_end_matches(&['-', '–', '—'][..]).trim();
                continue;
            }
        }
        break;
    }
    s.to_string()
}

fn split_dash_pair(raw: &str) -> Option<(&str, &str)> {
    for sep in [" - ", " – ", " — "] {
        if let Some(idx) = raw.find(sep) {
            let left = raw[..idx].trim();
            let right = raw[idx + sep.len()..].trim();
            if !left.is_empty() && !right.is_empty() {
                return Some((left, right));
            }
        }
    }
    None
}

fn single_artist_matches(cand: &str, target: &str) -> bool {
    if cand.is_empty() || target.is_empty() {
        return false;
    }
    if cand == target {
        return true;
    }
    let ca = norm_alnum(cand);
    let ta = norm_alnum(target);
    if ca.chars().count() >= 2 && ca == ta {
        return true;
    }
    let c_len = cand.chars().count();
    let t_len = target.chars().count();
    if c_len >= 3 && t_len >= 3 {
        let min_l = c_len.min(t_len);
        let max_l = c_len.max(t_len);
        if min_l * 2 >= max_l && (contains_whole_phrase(cand, target) || contains_whole_phrase(target, cand)) {
            return true;
        }
    }
    false
}

pub(crate) fn matches_artist_item_for(item: &Value, artists_folded: &[String], wants_remix: bool) -> bool {
    let a_raw = item.get("artistName").and_then(Value::as_str).unwrap_or("").trim();
    let t = fold_diacritics_lower(item.get("trackName").and_then(Value::as_str).unwrap_or(""));
    if (!wants_remix && t.contains("remix")) || artists_folded.is_empty() || a_raw.is_empty() {
        return false;
    }
    let item_artists = split_artists(a_raw);
    let a_folded = fold_diacritics_lower(&strip_artist_channel_suffix(a_raw));
    artists_folded.iter().any(|c| {
        if c.is_empty() {
            return false;
        }
        item_artists.iter().any(|ia| single_artist_matches(ia, c))
            || single_artist_matches(&a_folded, c)
    })
}

/// Evaluates whether candidate `tn_raw` matches target title without accepting arbitrary superstrings
/// (e.g. rejects "SWIM - Trust" for target "SWIM", while accepting cleaned/alnum exact, filler-stripped
/// "Hey it's me, it's Verity" <-> "It's me, It's Verity", and UGC "Title - Artist" / "Artist - Title").
/// Returns `Some(3)` for exact/cleaned exact, `Some(2)` for alnum/paren/filler exact, `Some(1)` for dash-split match.
fn title_match_tier(tn_raw: &str, norm_target: &str, artists_folded: &[String]) -> Option<u8> {
    if norm_target.is_empty() || tn_raw.trim().is_empty() {
        return None;
    }
    let tn_low = fold_diacritics_lower(tn_raw.trim());
    let clean_tn = fold_diacritics_lower(&clean_title(tn_raw));
    if tn_low == norm_target || (!clean_tn.is_empty() && clean_tn == norm_target) {
        return Some(3);
    }

    let alnum_t = norm_alnum(norm_target);
    let target_alnum_ok = alnum_t.chars().count() >= 3;
    if target_alnum_ok {
        let alnum_raw = norm_alnum(&tn_low);
        let alnum_clean = norm_alnum(&clean_tn);
        if (!alnum_raw.is_empty() && alnum_raw == alnum_t) || (!alnum_clean.is_empty() && alnum_clean == alnum_t) {
            return Some(2);
        }
    }

    // Trailing unrecognized parentheticals (variant flags are already rejected before calling this)
    let paren_tn = strip_trailing_parens(&clean_tn);
    let paren_t = strip_trailing_parens(norm_target);
    if !paren_tn.is_empty() && !paren_t.is_empty() {
        if paren_tn == norm_target || paren_tn == paren_t {
            return Some(2);
        }
        let alnum_pt = norm_alnum(&paren_t);
        if alnum_pt.chars().count() >= 3 && norm_alnum(&paren_tn) == alnum_pt {
            return Some(2);
        }
    }

    // Leading conversational fillers ("Hey it's me, it's Verity" <-> "It's me, It's Verity")
    let fill_t = strip_leading_fillers(&paren_t);
    let fill_tn = strip_leading_fillers(&paren_tn);
    if !fill_t.is_empty() && !fill_tn.is_empty() {
        let a_ft = norm_alnum(&fill_t);
        let a_ftn = norm_alnum(&fill_tn);
        if a_ft.chars().count() >= 8 && a_ft == a_ftn {
            return Some(2);
        }
    }

    // UGC / SoundCloud style "Title - Artist" or "Artist - Title" on either target or candidate
    let side_matches_artist = |side: &str| {
        let s_artists = split_artists(side);
        let s_low = fold_diacritics_lower(side);
        artists_folded.iter().any(|a| {
            s_artists.iter().any(|sa| single_artist_matches(sa, a)) || single_artist_matches(&s_low, a)
        })
    };
    let core_eq = |a: &str, b: &str| {
        let al = fold_diacritics_lower(&clean_title(a));
        let bl = fold_diacritics_lower(&clean_title(b));
        if al == bl && !al.is_empty() {
            return true;
        }
        let aa = norm_alnum(&al);
        let ba = norm_alnum(&bl);
        aa.chars().count() >= 3 && aa == ba
    };
    if !artists_folded.is_empty() {
        if let Some((l, r)) = split_dash_pair(tn_raw) {
            if (core_eq(l, norm_target) && side_matches_artist(r))
                || (core_eq(r, norm_target) && side_matches_artist(l))
            {
                return Some(1);
            }
        }
        if let Some((l, r)) = split_dash_pair(norm_target) {
            if (core_eq(&clean_tn, l) && side_matches_artist(r))
                || (core_eq(&clean_tn, r) && side_matches_artist(l))
            {
                return Some(1);
            }
        }
    }

    None
}

#[cfg(test)]
pub(crate) fn matches_artist_item(item: &Value, artist_low: &str) -> bool {
    matches_artist_item_for(item, &split_artists(artist_low), false)
}

#[cfg(test)]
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
    title_match_tier(tn_raw, &folded_target, &[]).is_some()
}

/// Parses LRC `[mm:ss.xx]` timestamps, returning `(timed_line_count, max_timestamp_sec)`.
pub(crate) fn lrc_timestamp_stats(lrc: &str) -> (usize, f64) {
    let mut count = 0usize;
    let mut max_sec = 0.0f64;
    for line in lrc.lines() {
        let bytes = line.as_bytes();
        let mut i = 0usize;
        while i < bytes.len() {
            if bytes[i] == b'[' {
                if let Some(close_rel) = line[i + 1..].find(']') {
                    let tag = &line[i + 1..i + 1 + close_rel];
                    if let Some(colon) = tag.find(':') {
                        let mm_s = &tag[..colon];
                        let ss_s = &tag[colon + 1..];
                        if !mm_s.is_empty()
                            && mm_s.bytes().all(|b| b.is_ascii_digit())
                            && !ss_s.is_empty()
                        {
                            let ss_norm = ss_s.replace(':', ".");
                            if let (Ok(mm), Ok(ss)) = (mm_s.parse::<u32>(), ss_norm.parse::<f64>()) {
                                if ss.is_finite() && ss >= 0.0 && ss < 60.0 {
                                    let t = (mm as f64) * 60.0 + ss;
                                    count += 1;
                                    if t > max_sec {
                                        max_sec = t;
                                    }
                                }
                            }
                        }
                    }
                    i += close_rel + 2;
                    continue;
                }
            }
            i += 1;
        }
    }
    (count, max_sec)
}

/// Validates that synced LRC timestamps are consistent with both the item's own declared
/// duration and the playing track's duration. Rejects self-contradictory uploads
/// (e.g. `duration=147s` with timestamps to `158s`, or `85s` with timestamps to `116s`)
/// and studio-timed LRCs paired with much longer music videos.
pub(crate) fn validate_synced_lrc(lrc: &str, target_sec: Option<i64>, item_dur: Option<i64>) -> bool {
    let (count, max_sec) = lrc_timestamp_stats(lrc);
    if count == 0 {
        return false;
    }
    if let Some(d) = item_dur.filter(|&d| d > 10) {
        if max_sec > (d as f64) + 10.0 {
            return false;
        }
    }
    if let Some(t) = target_sec.filter(|&t| t > 10) {
        if max_sec > (t as f64) + 12.0 {
            return false;
        }
        if count >= 6 && t <= 420 && max_sec < (t as f64) - 45.0 {
            return false;
        }
    }
    true
}

fn strip_lrc_to_plain(lrc: &str) -> Option<String> {
    let mut lines = Vec::new();
    for raw in lrc.lines() {
        let mut s = raw.trim();
        while s.starts_with('[') {
            if let Some(end) = s.find(']') {
                s = s[end + 1..].trim_start();
            } else {
                break;
            }
        }
        if !s.is_empty() {
            lines.push(s);
        }
    }
    let joined = lines.join("\n").trim().to_string();
    (!joined.is_empty()).then_some(joined)
}

fn non_empty_str(v: &Value, key: &str) -> bool {
    v.get(key).and_then(Value::as_str).map(|s| !s.trim().is_empty()).unwrap_or(false)
}

fn item_has_lyrics(item: &Value, wants_instrumental: bool) -> bool {
    non_empty_str(item, "syncedLyrics")
        || non_empty_str(item, "plainLyrics")
        || (wants_instrumental && item.get("instrumental").and_then(Value::as_bool).unwrap_or(false))
}

fn is_vocal_lyrics_result(d: &LyricsData, wants_instrumental: bool) -> bool {
    if d.instrumental && !wants_instrumental {
        return false;
    }
    if d.synced_lyrics.is_some() || d.plain_lyrics.is_some() {
        return true;
    }
    wants_instrumental && d.instrumental
}

fn clean_album_for_get<'a>(album: Option<&'a str>, clean_t: &str) -> Option<&'a str> {
    let raw = album.map(str::trim).filter(|s| !s.is_empty())?;
    let low = raw.to_ascii_lowercase();
    if low.eq_ignore_ascii_case(clean_t)
        || low.contains("youtube")
        || low.contains("soundcloud")
        || low.contains("single")
        || low.contains("internet archive")
        || low.contains("live radio")
        || low.contains("views")
    {
        return None;
    }
    Some(raw)
}

fn is_distinct_title(clean_t: &str) -> bool {
    clean_t.split_whitespace().filter(|w| w.len() >= 2).count() >= 3
        && norm_alnum(clean_t).chars().count() >= 12
}

struct EvaluatedCandidate<'a> {
    key: (bool, bool, bool, bool, u8, bool, Reverse<i64>),
    item: &'a Value,
    high_conf: bool,
    synced_ok: bool,
}

fn evaluate_lrclib_item<'a>(
    item: &'a Value,
    clean_t: &str,
    norm_target: &str,
    artists_folded: &[String],
    target_flags: VariantFlags,
    wants_remix: bool,
    wants_instrumental: bool,
    target_sec: Option<i64>,
    distinct: bool,
    require_artist: bool,
) -> Option<EvaluatedCandidate<'a>> {
    if !item_has_lyrics(item, wants_instrumental) {
        return None;
    }
    let tn_raw = item.get("trackName").and_then(Value::as_str).unwrap_or("").trim();
    if tn_raw.is_empty() {
        return None;
    }
    let item_inst = item.get("instrumental").and_then(Value::as_bool).unwrap_or(false);
    if item_inst && !wants_instrumental {
        return None;
    }
    let tn_low = fold_diacritics_lower(tn_raw);
    let album_low = fold_diacritics_lower(item.get("albumName").and_then(Value::as_str).unwrap_or(""));
    let cand_flags = detect_variant_flags(tn_raw).union(detect_variant_flags(&album_low));
    let extra = cand_flags.extra_over(target_flags);
    if extra.has(VariantFlags::INSTRUMENTAL | VariantFlags::TEMPO | VariantFlags::COVER) {
        return None;
    }
    if tn_low.contains("remix") && !wants_remix {
        return None;
    }
    if extra.has(
        VariantFlags::LIVE
            | VariantFlags::ACOUSTIC
            | VariantFlags::LANG_JP
            | VariantFlags::LANG_EN
            | VariantFlags::LANG_KR
            | VariantFlags::LANG_ZH
            | VariantFlags::LANG_ES,
    ) {
        return None;
    }
    let title_tier = title_match_tier(tn_raw, norm_target, artists_folded)?;
    let exact_title = title_tier >= 2;
    let artist_match = matches_artist_item_for(item, artists_folded, wants_remix);
    let item_dur = item.get("duration").and_then(Value::as_f64).map(|d| d.round() as i64);
    let dur_diff = match (target_sec, item_dur) {
        (Some(t), Some(d)) => (t - d).abs(),
        _ => i64::MAX,
    };

    if !artists_folded.is_empty() {
        if !artist_match {
            if require_artist {
                return None;
            }
            let allow_artistless = distinct
                && exact_title
                && match (target_sec, item_dur) {
                    (Some(_), Some(_)) => dur_diff <= 4,
                    (None, _) => true,
                    (Some(_), None) => false,
                };
            if !allow_artistless {
                return None;
            }
        }
    } else {
        // Guard empty/placeholder target artist: never match a random artist's song unless
        // the title is distinct (or exact with tight duration verification).
        if require_artist {
            return None;
        }
        let ok_no_artist = if distinct {
            exact_title && target_sec.map_or(true, |_| item_dur.is_some() && dur_diff <= 15)
        } else {
            exact_title && target_sec.is_some() && item_dur.is_some() && dur_diff <= 4
        };
        if !ok_no_artist {
            return None;
        }
    }

    let synced_str = item.get("syncedLyrics").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty());
    let has_plain = non_empty_str(item, "plainLyrics");
    let synced_ok = match synced_str {
        Some(lrc) => {
            let dur_ok = !(target_sec.is_some() && item_dur.is_some() && dur_diff > 15);
            dur_ok && validate_synced_lrc(lrc, target_sec, item_dur)
        }
        None => false,
    };
    let can_produce_plain = has_plain || synced_str.is_some();
    if !synced_ok && !can_produce_plain && !(wants_instrumental && item_inst) {
        return None;
    }
    // If synced timestamps failed validation solely due to duration mismatch (>15s), still allow
    // downgrading to plain lyrics when artist matches cleanly (or distinct title), avoiding
    // complete loss of lyrics on MV vs studio lengths while never showing out-of-sync timestamps.
    if !synced_ok && !artist_match && target_sec.is_some() && dur_diff > 15 {
        return None;
    }

    let _ = clean_t;
    let variant_aligned = (cand_flags.0 == target_flags.0) && (tn_low.contains("remix") == wants_remix);
    let dur_close = match (target_sec, item_dur) {
        (Some(_), Some(_)) => dur_diff <= 6,
        (None, _) => true,
        (Some(_), None) => false,
    };
    let high_conf = artist_match && synced_ok && dur_close && variant_aligned && exact_title;
    let key = (variant_aligned, artist_match, synced_ok, dur_close, title_tier, has_plain, Reverse(dur_diff));
    Some(EvaluatedCandidate { key, item, high_conf, synced_ok })
}

#[cfg(test)]
pub(crate) fn select_best_lrclib_candidate<'a>(
    items: &'a [Value], clean_t: &str, artist_raw: &str, duration_ms: Option<u64>,
) -> Option<(&'a Value, bool)> {
    select_best_lrclib_candidate_opts(items, clean_t, artist_raw, duration_ms, false)
}

#[cfg(test)]
pub(crate) fn select_best_lrclib_candidate_opts<'a>(
    items: &'a [Value], clean_t: &str, artist_raw: &str, duration_ms: Option<u64>, require_artist: bool,
) -> Option<(&'a Value, bool)> {
    select_best_lrclib_evaluated(items, clean_t, artist_raw, duration_ms, require_artist)
        .map(|ev| (ev.item, ev.high_conf))
}

fn select_best_lrclib_evaluated<'a>(
    items: &'a [Value], clean_t: &str, artist_raw: &str, duration_ms: Option<u64>, require_artist: bool,
) -> Option<EvaluatedCandidate<'a>> {
    let norm_target = fold_diacritics_lower(clean_t.trim());
    if norm_target.is_empty() {
        return None;
    }
    let artists_folded = split_artists(artist_raw);
    let target_flags = detect_variant_flags(clean_t);
    let wants_remix = target_wants_remix(&norm_target);
    let wants_instrumental = target_flags.has(VariantFlags::INSTRUMENTAL);
    let target_sec = duration_ms.filter(|&d| d > 10_000).map(|d| (d / 1000) as i64);
    let distinct = is_distinct_title(clean_t);

    items
        .iter()
        .filter_map(|item| {
            evaluate_lrclib_item(
                item,
                clean_t,
                &norm_target,
                &artists_folded,
                target_flags,
                wants_remix,
                wants_instrumental,
                target_sec,
                distinct,
                require_artist,
            )
        })
        .max_by_key(|ev| ev.key)
}

pub(crate) fn validate_and_parse_lrclib_item(
    val: &Value, clean_t: &str, artist_raw: &str, duration_ms: Option<u64>, require_artist: bool,
) -> Option<LyricsData> {
    let norm_target = fold_diacritics_lower(clean_t.trim());
    if norm_target.is_empty() {
        return None;
    }
    let artists_folded = split_artists(artist_raw);
    let target_flags = detect_variant_flags(clean_t);
    let wants_remix = target_wants_remix(&norm_target);
    let wants_instrumental = target_flags.has(VariantFlags::INSTRUMENTAL);
    let target_sec = duration_ms.filter(|&d| d > 10_000).map(|d| (d / 1000) as i64);
    let distinct = is_distinct_title(clean_t);

    let ev = evaluate_lrclib_item(
        val,
        clean_t,
        &norm_target,
        &artists_folded,
        target_flags,
        wants_remix,
        wants_instrumental,
        target_sec,
        distinct,
        require_artist,
    )?;
    let parsed = parse_lrclib_item_with_sync(ev.item, ev.synced_ok, wants_instrumental);
    is_vocal_lyrics_result(&parsed, wants_instrumental).then_some(parsed)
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

async fn fetch_lrclib_get(
    client: &Client, clean_t: &str, primary_artist: &str, artist_raw: &str, album: Option<&str>, duration_ms: Option<u64>,
) -> Result<Option<LyricsData>, String> {
    if clean_t.is_empty() || primary_artist.is_empty() {
        return Ok(None);
    }
    let clean_alb = clean_album_for_get(album, clean_t);
    let build_url = |alb_opt: Option<&str>| {
        let mut url = format!("https://lrclib.net/api/get?artist_name={}&track_name={}", enc_query(primary_artist), enc_query(clean_t));
        if let Some(alb) = alb_opt {
            url.push_str(&format!("&album_name={}", enc_query(alb)));
        }
        if let Some(dur) = duration_ms.filter(|&d| d > 10_000) {
            url.push_str(&format!("&duration={}", dur / 1000));
        }
        url
    };
    let mut resp = send_lrclib_with_retry(client, &build_url(clean_alb), "Lyrics /api/get failed").await?;
    if resp.status().as_u16() == 404 && clean_alb.is_some() {
        // Retry strict /api/get without album_name when platform album metadata doesn't match LRCLIB's exact string.
        resp = send_lrclib_with_retry(client, &build_url(None), "Lyrics /api/get failed").await?;
    }
    if resp.status().as_u16() == 404 {
        return Ok(None);
    }
    if !resp.status().is_success() {
        return Err(format!("Lyrics /api/get HTTP {}", resp.status().as_u16()));
    }
    let val: Value = resp.json().await.map_err(|e| format!("Lyrics JSON error: {e}"))?;
    Ok(validate_and_parse_lrclib_item(&val, clean_t, artist_raw, duration_ms, false))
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
    let wants_instrumental = detect_variant_flags(clean_t).has(VariantFlags::INSTRUMENTAL);
    Ok(select_best_lrclib_evaluated(&arr, clean_t, artist_raw, duration_ms, require_artist).and_then(|ev| {
        let parsed = parse_lrclib_item_with_sync(ev.item, ev.synced_ok, wants_instrumental);
        is_vocal_lyrics_result(&parsed, wants_instrumental).then_some((parsed, ev.high_conf))
    }))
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

fn strip_synced_if_version_changed(mut d: LyricsData, strip_sync: bool) -> LyricsData {
    if strip_sync {
        if let Some(lrc) = d.synced_lyrics.take() {
            if d.plain_lyrics.is_none() {
                d.plain_lyrics = strip_lrc_to_plain(&lrc);
            }
        }
    }
    d
}

pub async fn fetch_lyrics(
    client: &Client,
    cache: &SingleFlightCache<LyricsData>,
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
    cache
        .get_or_try_load(&cache_key, LYRICS_TOTAL_BUDGET, || async {
            tokio::time::timeout(
                LYRICS_TOTAL_BUDGET,
                fetch_lyrics_inner(client, &clean_t, &primary_artist, artist, album, duration_ms),
            )
            .await
            .unwrap_or_else(|_| Err("Lyrics lookup timed out.".into()))
        })
        .await
}

async fn fetch_lyrics_inner(
    client: &Client, clean_t: &str, primary_artist: &str, artist: &str, album: Option<&str>, duration_ms: Option<u64>,
) -> Result<LyricsData, String> {
    let deadline = Instant::now() + LYRICS_TOTAL_BUDGET;
    let target_flags = detect_variant_flags(clean_t);
    let wants_instrumental = target_flags.has(VariantFlags::INSTRUMENTAL);
    let q = if primary_artist.is_empty() { clean_t.to_string() } else { format!("{clean_t} {primary_artist}") };

    let get_fut = fetch_lrclib_get(client, clean_t, primary_artist, artist, album, duration_ms);
    let search_fut = fetch_lrclib_search(client, &q, clean_t, artist, duration_ms, false);
    tokio::pin!(get_fut, search_fut);

    let (get_res, search_res) = tokio::select! {
        g = &mut get_fut => {
            if let Ok(Some(ref d)) = g {
                if d.synced_lyrics.is_some() || (wants_instrumental && d.instrumental) { return Ok(d.clone()); }
            }
            (g, search_fut.await)
        }
        s = &mut search_fut => {
            if let Ok(Some((ref d, true))) = s {
                if let Ok(Ok(Some(exact))) = tokio::time::timeout(LRCLIB_GET_GRACE, &mut get_fut).await {
                    if exact.synced_lyrics.is_some() || (wants_instrumental && exact.instrumental) { return Ok(exact); }
                }
                return Ok(d.clone());
            }
            (get_fut.await, s)
        }
    };

    match (&get_res, &search_res) {
        (Ok(Some(g)), Ok(Some((s, _)))) => {
            return Ok(if g.synced_lyrics.is_some() || (wants_instrumental && g.instrumental) || s.synced_lyrics.is_none() {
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
        let strip_sync = target_flags.has(VariantFlags::TEMPO | VariantFlags::REMIX | VariantFlags::LIVE | VariantFlags::ACOUSTIC);
        let base_q = if primary_artist.is_empty() { base_t.clone() } else { format!("{base_t} {primary_artist}") };
        let (base_get, base_search) = tokio::join!(
            fetch_lrclib_get(client, &base_t, primary_artist, artist, None, None),
            fetch_lrclib_search(client, &base_q, &base_t, artist, None, true),
        );
        match (base_get, base_search) {
            (Ok(Some(g)), _) if g.synced_lyrics.is_some() || (wants_instrumental && g.instrumental) => {
                let d = strip_synced_if_version_changed(g, strip_sync);
                if is_vocal_lyrics_result(&d, wants_instrumental) { return Ok(d); }
            }
            (_, Ok(Some((s, _)))) => {
                let d = strip_synced_if_version_changed(s, strip_sync);
                if is_vocal_lyrics_result(&d, wants_instrumental) { return Ok(d); }
            }
            (Ok(Some(g)), _) => {
                let d = strip_synced_if_version_changed(g, strip_sync);
                if is_vocal_lyrics_result(&d, wants_instrumental) { return Ok(d); }
            }
            (g, s) => {
                if g.is_ok() || s.is_ok() { had_authoritative_ok = true; }
                else if let Some(e) = s.err().or_else(|| g.err()) { last_err = e; }
            }
        }
    }

    // Step 3: Title-only LRCLIB fallback (and filler-stripped variant like "Hey it's me, it's Verity" -> "it's me, it's Verity")
    // raced against lyrics.ovh via tokio::select! so slow lyrics.ovh never stalls an LRCLIB hit.
    if Instant::now() < deadline {
        let filler_t = strip_leading_fillers(clean_t);
        let alt_query = if !filler_t.is_empty() && !filler_t.eq_ignore_ascii_case(clean_t) {
            filler_t
        } else {
            clean_t.to_string()
        };
        let try_title_only = had_authoritative_ok && (!primary_artist.is_empty() || !alt_query.eq_ignore_ascii_case(clean_t));
        let try_ovh = !primary_artist.is_empty() && (had_authoritative_ok || !last_err.to_ascii_lowercase().contains("refused"));
        let lookup_title = if !base_t.is_empty() { base_t.as_str() } else { clean_t };

        if try_title_only && try_ovh {
            let title_fut = fetch_lrclib_search(client, &alt_query, clean_t, artist, duration_ms, false);
            let ovh_fut = fetch_lyrics_ovh_fallback(client, lookup_title, primary_artist);
            tokio::pin!(title_fut, ovh_fut);
            tokio::select! {
                tr = &mut title_fut => {
                    match tr {
                        Ok(Some((data, _))) => return Ok(data),
                        Ok(None) => had_authoritative_ok = true,
                        Err(e) => last_err = e,
                    }
                    if let Some(ovh) = ovh_fut.await {
                        return Ok(ovh);
                    }
                }
                ovh = &mut ovh_fut => {
                    if let Some(ovh_data) = ovh {
                        if let Ok(Ok(Some((lrclib_data, _)))) = tokio::time::timeout(Duration::from_millis(1_200), &mut title_fut).await {
                            return Ok(lrclib_data);
                        }
                        return Ok(ovh_data);
                    }
                    match title_fut.await {
                        Ok(Some((data, _))) => return Ok(data),
                        Ok(None) => had_authoritative_ok = true,
                        Err(e) => last_err = e,
                    }
                }
            }
        } else if try_title_only {
            match fetch_lrclib_search(client, &alt_query, clean_t, artist, duration_ms, false).await {
                Ok(Some((data, _))) => return Ok(data),
                Ok(None) => had_authoritative_ok = true,
                Err(e) => last_err = e,
            }
        } else if try_ovh {
            if let Some(ovh) = fetch_lyrics_ovh_fallback(client, lookup_title, primary_artist).await {
                return Ok(ovh);
            }
        }
    }

    if had_authoritative_ok {
        Err(format!("{LYRICS_NOT_FOUND_PREFIX} No lyrics found for this track."))
    } else {
        Err(last_err)
    }
}

fn parse_lrclib_item_with_sync(val: &Value, allow_synced: bool, wants_instrumental: bool) -> LyricsData {
    let opt = |k| val.get(k).and_then(Value::as_str).map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    let raw_synced = opt("syncedLyrics");
    let mut plain_lyrics = opt("plainLyrics");
    let synced_lyrics = if allow_synced {
        raw_synced
    } else {
        if plain_lyrics.is_none() {
            plain_lyrics = raw_synced.as_deref().and_then(strip_lrc_to_plain);
        }
        None
    };
    let raw_inst = val.get("instrumental").and_then(Value::as_bool).unwrap_or(false);
    LyricsData {
        synced_lyrics,
        plain_lyrics,
        instrumental: if wants_instrumental { raw_inst } else { false },
        source: "LRCLIB".into(),
    }
}
