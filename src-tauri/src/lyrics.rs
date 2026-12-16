use reqwest::Client;
use serde_json::Value;
use std::cmp::Reverse;
use std::time::{Duration, Instant};

use crate::cache::SingleFlightCache;
use crate::http_util::enc_query;
use crate::models::LyricsData;
use crate::text_util::{
    base_title_without_version, clean_title, contains_whole_phrase, detect_variant_flags,
    fold_diacritics_lower, percent_encode_path_segment, primary_artist_name,
    strip_artist_channel_suffix, VariantFlags,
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
    detect_variant_flags(norm_target).has(VariantFlags::REMIX)
        || norm_target.contains(" mix")
        || norm_target.contains("(mix")
}

pub(crate) fn matches_artist_item_for(item: &Value, artists_folded: &[String], wants_remix: bool) -> bool {
    let a = fold_diacritics_lower(item.get("artistName").and_then(Value::as_str).unwrap_or("").trim());
    let t = fold_diacritics_lower(item.get("trackName").and_then(Value::as_str).unwrap_or(""));
    if (!wants_remix && t.contains("remix")) || artists_folded.is_empty() || a.is_empty() {
        return false;
    }
    artists_folded.iter().any(|c| {
        !c.is_empty()
            && (a == *c || contains_whole_phrase(&a, c) || contains_whole_phrase(c, &a))
    })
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
    if tn == folded_target || contains_whole_phrase(&tn, &folded_target) {
        return true;
    }
    let clean_tn = fold_diacritics_lower(&clean_title(tn_raw));
    if !clean_tn.is_empty() && (clean_tn == folded_target || contains_whole_phrase(&clean_tn, &folded_target)) {
        return true;
    }
    let alnum_t = norm_alnum(&folded_target);
    let alnum_i = norm_alnum(&clean_tn);
    alnum_t.chars().count() >= 3 && !alnum_i.is_empty() && alnum_i == alnum_t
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
    let target_flags = detect_variant_flags(clean_t);
    let wants_remix = target_wants_remix(&norm_target);
    let wants_instrumental = target_flags.has(VariantFlags::INSTRUMENTAL);
    let target_sec = duration_ms.filter(|&d| d > 10_000).map(|d| (d / 1000) as i64);
    let distinct = is_distinct_title(clean_t);
    let alnum_target = norm_alnum(&norm_target);
    let target_alnum_ok = alnum_target.chars().count() >= 3;

    items.iter()
        .filter(|item| item_has_lyrics(item, wants_instrumental))
        .filter_map(|item| {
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
            let clean_tn = fold_diacritics_lower(&clean_title(tn_raw));
            let title_matches = tn_low == norm_target
                || contains_whole_phrase(&tn_low, &norm_target)
                || (!clean_tn.is_empty() && (clean_tn == norm_target || contains_whole_phrase(&clean_tn, &norm_target)))
                || (target_alnum_ok && {
                    let alnum_i = norm_alnum(&clean_tn);
                    !alnum_i.is_empty() && alnum_i == alnum_target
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
            let has_synced = non_empty_str(item, "syncedLyrics");
            // Never pick wildly out-of-sync LRC timestamps (> 15s off) when target duration is known.
            if has_synced && target_sec.is_some() && item_dur.is_some() && dur_diff > 15 {
                return None;
            }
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
            let variant_aligned = (cand_flags.0 == target_flags.0) && (tn_low.contains("remix") == wants_remix);
            let dur_close = match (target_sec, item_dur) {
                (Some(_), Some(_)) => dur_diff <= 6,
                (None, _) => true,
                (Some(_), None) => false,
            };
            let high_conf = artist_match && has_synced && dur_close && variant_aligned && exact_title;
            let key = (variant_aligned, artist_match, dur_close, exact_title, has_synced, Reverse(dur_diff));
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

async fn fetch_lrclib_get(
    client: &Client, clean_t: &str, primary_artist: &str, album: Option<&str>, duration_ms: Option<u64>,
) -> Result<Option<LyricsData>, String> {
    if clean_t.is_empty() || primary_artist.is_empty() {
        return Ok(None);
    }
    let wants_instrumental = detect_variant_flags(clean_t).has(VariantFlags::INSTRUMENTAL);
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
    let parsed = parse_lrclib_item(&val);
    Ok(is_vocal_lyrics_result(&parsed, wants_instrumental).then_some(parsed))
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
    let wants_instrumental = detect_variant_flags(clean_t).has(VariantFlags::INSTRUMENTAL);
    let q = if primary_artist.is_empty() { clean_t.to_string() } else { format!("{clean_t} {primary_artist}") };

    let get_fut = fetch_lrclib_get(client, clean_t, primary_artist, album, duration_ms);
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
        let base_q = if primary_artist.is_empty() { base_t.clone() } else { format!("{base_t} {primary_artist}") };
        let (base_get, base_search) = tokio::join!(
            fetch_lrclib_get(client, &base_t, primary_artist, None, None),
            fetch_lrclib_search(client, &base_q, &base_t, artist, None, true),
        );
        match (base_get, base_search) {
            (Ok(Some(g)), _) if g.synced_lyrics.is_some() || (wants_instrumental && g.instrumental) => return Ok(g),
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
