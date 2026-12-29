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
    let mut norm = fold_diacritics_lower(&strip_artist_channel_suffix(artist));
    for sep in [" feat. ", " ft. ", " feat ", " ft ", " & ", " x ", " / ", " and ", " with "] { norm = norm.replace(sep, ","); }
    let mut out = Vec::new();
    for part in norm.split(',') {
        let p = strip_artist_channel_suffix(part.trim());
        if !p.is_empty() && !is_placeholder_artist(&p) && !out.iter().any(|x| x == &p) { out.push(p); }
    }
    out
}

fn norm_alnum(s: &str) -> String { fold_diacritics_lower(s).chars().filter(|c| c.is_alphanumeric()).collect() }
fn target_wants_remix(norm_target: &str) -> bool {
    detect_variant_flags(norm_target).has(VariantFlags::REMIX) || norm_target.contains(" mix") || norm_target.contains("(mix")
}

pub(crate) fn strip_leading_fillers(raw: &str) -> String {
    let low = fold_diacritics_lower(raw.trim());
    let mut cur = low.as_str();
    loop {
        let trimmed = cur.trim_start_matches(|c: char| !c.is_alphanumeric());
        let next = ["hey ", "hey, ", "oh ", "oh, ", "ooh ", "hi ", "hi, "].iter().find_map(|p| {
            let r = trimmed.strip_prefix(p)?.trim_start_matches(|c: char| !c.is_alphanumeric());
            (r.split_whitespace().count() >= 2 && norm_alnum(r).chars().count() >= 8).then_some(r)
        });
        if let Some(n) = next { cur = n; } else { break; }
    }
    cur.trim().into()
}

fn strip_trailing_parens(raw: &str) -> String {
    let mut s = raw.trim();
    loop {
        let cand = if s.ends_with(')') { s.rfind('(') } else if s.ends_with(']') { s.rfind('[') } else { None }.map(|i| s[..i].trim());
        match cand {
            Some(c) if norm_alnum(c).chars().count() >= 2 => s = c.trim_end_matches(['-', '–', '—']).trim(),
            _ => break,
        }
    }
    s.into()
}

fn split_dash_pair(raw: &str) -> Option<(&str, &str)> {
    [" - ", " – ", " — "].iter().find_map(|sep| {
        let (l, r) = raw.split_once(sep)?;
        let (l, r) = (l.trim(), r.trim());
        (!l.is_empty() && !r.is_empty()).then_some((l, r))
    })
}

fn single_artist_matches(cand: &str, target: &str) -> bool {
    if cand.is_empty() || target.is_empty() { return false; }
    if cand == target { return true; }
    let (ca, ta) = (norm_alnum(cand), norm_alnum(target));
    if ca.chars().count() >= 2 && ca == ta { return true; }
    let (cl, tl) = (cand.chars().count(), target.chars().count());
    cl >= 3 && tl >= 3 && cl.min(tl) * 2 >= cl.max(tl) && (contains_whole_phrase(cand, target) || contains_whole_phrase(target, cand))
}

pub(crate) fn matches_artist_item_for(item: &Value, artists_folded: &[String], wants_remix: bool) -> bool {
    let a_raw = item.get("artistName").and_then(Value::as_str).unwrap_or("").trim();
    let t = fold_diacritics_lower(item.get("trackName").and_then(Value::as_str).unwrap_or(""));
    if (!wants_remix && t.contains("remix")) || artists_folded.is_empty() || a_raw.is_empty() { return false; }
    let (item_artists, a_folded) = (split_artists(a_raw), fold_diacritics_lower(&strip_artist_channel_suffix(a_raw)));
    artists_folded.iter().any(|c| !c.is_empty() && (item_artists.iter().any(|ia| single_artist_matches(ia, c)) || single_artist_matches(&a_folded, c)))
}

fn title_match_tier(tn_raw: &str, norm_target: &str, artists_folded: &[String]) -> Option<u8> {
    if norm_target.is_empty() || tn_raw.trim().is_empty() { return None; }
    let (tn_low, clean_tn) = (fold_diacritics_lower(tn_raw.trim()), fold_diacritics_lower(&clean_title(tn_raw)));
    if tn_low == norm_target || (!clean_tn.is_empty() && clean_tn == norm_target) { return Some(3); }
    let alnum_t = norm_alnum(norm_target);
    if alnum_t.chars().count() >= 3 && (norm_alnum(&tn_low) == alnum_t || norm_alnum(&clean_tn) == alnum_t) { return Some(2); }
    let (paren_tn, paren_t) = (strip_trailing_parens(&clean_tn), strip_trailing_parens(norm_target));
    if !paren_tn.is_empty() && !paren_t.is_empty() {
        let apt = norm_alnum(&paren_t);
        if paren_tn == norm_target || paren_tn == paren_t || (apt.chars().count() >= 3 && norm_alnum(&paren_tn) == apt) { return Some(2); }
    }
    let (aft, aftn) = (norm_alnum(&strip_leading_fillers(&paren_t)), norm_alnum(&strip_leading_fillers(&paren_tn)));
    if aft.chars().count() >= 8 && aft == aftn { return Some(2); }
    if !artists_folded.is_empty() {
        let side_art = |s: &str| {
            let (sa, sl) = (split_artists(s), fold_diacritics_lower(s));
            artists_folded.iter().any(|a| sa.iter().any(|x| single_artist_matches(x, a)) || single_artist_matches(&sl, a))
        };
        let core_eq = |a: &str, b: &str| {
            let (al, bl) = (fold_diacritics_lower(&clean_title(a)), fold_diacritics_lower(&clean_title(b)));
            (!al.is_empty() && al == bl) || { let aa = norm_alnum(&al); aa.chars().count() >= 3 && aa == norm_alnum(&bl) }
        };
        if let Some((l, r)) = split_dash_pair(tn_raw) { if (core_eq(l, norm_target) && side_art(r)) || (core_eq(r, norm_target) && side_art(l)) { return Some(1); } }
        if let Some((l, r)) = split_dash_pair(norm_target) { if (core_eq(&clean_tn, l) && side_art(r)) || (core_eq(&clean_tn, r) && side_art(l)) { return Some(1); } }
    }
    None
}

#[cfg(test)] pub(crate) fn matches_artist_item(item: &Value, artist_low: &str) -> bool { matches_artist_item_for(item, &split_artists(artist_low), false) }
#[cfg(test)] pub(crate) fn matches_title_item(item: &Value, norm_target: &str) -> bool {
    let ft = fold_diacritics_lower(norm_target.trim());
    let tn_raw = item.get("trackName").and_then(Value::as_str).unwrap_or("").trim();
    !ft.is_empty() && !tn_raw.is_empty() && !(fold_diacritics_lower(tn_raw).contains("remix") && !target_wants_remix(&ft)) && title_match_tier(tn_raw, &ft, &[]).is_some()
}

pub(crate) fn lrc_timestamp_stats(lrc: &str) -> (usize, f64) {
    let (mut count, mut max_sec) = (0usize, 0.0f64);
    for line in lrc.lines() {
        let mut rest = line;
        while let Some(open) = rest.find('[') {
            rest = &rest[open + 1..];
            let Some(close) = rest.find(']') else { break; };
            let tag = &rest[..close];
            rest = &rest[close + 1..];
            if let Some((mm_s, ss_s)) = tag.split_once(':') {
                if !mm_s.is_empty() && mm_s.bytes().all(|b| b.is_ascii_digit()) && !ss_s.is_empty() {
                    if let (Ok(mm), Ok(ss)) = (mm_s.parse::<u32>(), ss_s.replace(':', ".").parse::<f64>()) {
                        if ss.is_finite() && (0.0..60.0).contains(&ss) {
                            count += 1;
                            max_sec = max_sec.max(mm as f64 * 60.0 + ss);
                        }
                    }
                }
            }
        }
    }
    (count, max_sec)
}

pub(crate) fn validate_synced_lrc(lrc: &str, target_sec: Option<i64>, item_dur: Option<i64>) -> bool {
    let (count, max_sec) = lrc_timestamp_stats(lrc);
    if count == 0 { return false; }
    if item_dur.filter(|&d| d > 10).map(|d| max_sec > d as f64 + 10.0).unwrap_or(false) { return false; }
    if let Some(t) = target_sec.filter(|&t| t > 10) {
        if max_sec > t as f64 + 12.0 || (count >= 6 && t <= 420 && max_sec < t as f64 - 45.0) { return false; }
    }
    true
}

fn strip_lrc_to_plain(lrc: &str) -> Option<String> {
    let joined = lrc.lines().filter_map(|raw| {
        let mut s = raw.trim();
        while s.starts_with('[') { if let Some(end) = s.find(']') { s = s[end + 1..].trim_start(); } else { break; } }
        (!s.is_empty()).then_some(s)
    }).collect::<Vec<_>>().join("\n");
    (!joined.trim().is_empty()).then_some(joined)
}

fn non_empty_str(v: &Value, k: &str) -> bool { v.get(k).and_then(Value::as_str).map(|s| !s.trim().is_empty()).unwrap_or(false) }
fn is_vocal_result(d: &LyricsData, wants_inst: bool) -> bool { (!d.instrumental || wants_inst) && (d.synced_lyrics.is_some() || d.plain_lyrics.is_some() || (wants_inst && d.instrumental)) }

fn clean_album_for_get<'a>(album: Option<&'a str>, clean_t: &str) -> Option<&'a str> {
    let raw = album.map(str::trim).filter(|s| !s.is_empty())?;
    let low = raw.to_ascii_lowercase();
    let skip = low.eq_ignore_ascii_case(clean_t) || ["youtube", "soundcloud", "single", "internet archive", "live radio", "views"].iter().any(|k| low.contains(k));
    (!skip).then_some(raw)
}

fn is_distinct_title(clean_t: &str) -> bool {
    clean_t.split_whitespace().filter(|w| w.len() >= 2).count() >= 3 && norm_alnum(clean_t).chars().count() >= 12
}

struct EvalCand<'a> { key: (bool, bool, bool, bool, u8, bool, Reverse<i64>), item: &'a Value, high_conf: bool, synced_ok: bool }

#[allow(clippy::too_many_arguments)]
fn evaluate_lrclib_item<'a>(
    item: &'a Value, norm_target: &str, artists_folded: &[String], target_flags: VariantFlags,
    wants_remix: bool, wants_inst: bool, target_sec: Option<i64>, distinct: bool, require_artist: bool,
) -> Option<EvalCand<'a>> {
    let item_inst = item.get("instrumental").and_then(Value::as_bool).unwrap_or(false);
    if !(non_empty_str(item, "syncedLyrics") || non_empty_str(item, "plainLyrics") || (wants_inst && item_inst)) { return None; }
    if item_inst && !wants_inst { return None; }
    let tn_raw = item.get("trackName").and_then(Value::as_str).unwrap_or("").trim();
    if tn_raw.is_empty() { return None; }
    let (tn_low, album_low) = (fold_diacritics_lower(tn_raw), fold_diacritics_lower(item.get("albumName").and_then(Value::as_str).unwrap_or("")));
    let cand_flags = detect_variant_flags(tn_raw).union(detect_variant_flags(&album_low));
    let extra = cand_flags.extra_over(target_flags);
    if (tn_low.contains("remix") && !wants_remix) || extra.has(
        VariantFlags::INSTRUMENTAL | VariantFlags::TEMPO | VariantFlags::COVER | VariantFlags::LIVE | VariantFlags::ACOUSTIC
        | VariantFlags::LANG_JP | VariantFlags::LANG_EN | VariantFlags::LANG_KR | VariantFlags::LANG_ZH | VariantFlags::LANG_ES
    ) { return None; }
    let title_tier = title_match_tier(tn_raw, norm_target, artists_folded)?;
    let exact_title = title_tier >= 2;
    let artist_match = matches_artist_item_for(item, artists_folded, wants_remix);
    let item_dur = item.get("duration").and_then(Value::as_f64).map(|d| d.round() as i64);
    let dur_diff = match (target_sec, item_dur) { (Some(t), Some(d)) => (t - d).abs(), _ => i64::MAX };

    if !artists_folded.is_empty() {
        if !artist_match && (require_artist || !(distinct && exact_title && match (target_sec, item_dur) { (Some(_), Some(_)) => dur_diff <= 4, (None, _) => true, _ => false })) { return None; }
    } else if require_artist || !exact_title || !(if distinct { target_sec.map_or(true, |_| item_dur.is_some() && dur_diff <= 15) } else { target_sec.is_some() && item_dur.is_some() && dur_diff <= 4 }) {
        return None;
    }

    let synced_str = item.get("syncedLyrics").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty());
    let has_plain = non_empty_str(item, "plainLyrics");
    let synced_ok = synced_str.map(|lrc| !(target_sec.is_some() && item_dur.is_some() && dur_diff > 15) && validate_synced_lrc(lrc, target_sec, item_dur)).unwrap_or(false);
    if !synced_ok && !(has_plain || synced_str.is_some()) && !(wants_inst && item_inst) { return None; }
    if !synced_ok && !artist_match && target_sec.is_some() && dur_diff > 15 { return None; }

    let variant_aligned = cand_flags.0 == target_flags.0 && (tn_low.contains("remix") == wants_remix);
    let dur_close = match (target_sec, item_dur) { (Some(_), Some(_)) => dur_diff <= 6, (None, _) => true, _ => false };
    let high_conf = artist_match && synced_ok && dur_close && variant_aligned && exact_title;
    Some(EvalCand { key: (variant_aligned, artist_match, synced_ok, dur_close, title_tier, has_plain, Reverse(dur_diff)), item, high_conf, synced_ok })
}

#[cfg(test)] pub(crate) fn select_best_lrclib_candidate<'a>(items: &'a [Value], clean_t: &str, artist_raw: &str, dur: Option<u64>) -> Option<(&'a Value, bool)> { select_best_lrclib_candidate_opts(items, clean_t, artist_raw, dur, false) }
#[cfg(test)] pub(crate) fn select_best_lrclib_candidate_opts<'a>(items: &'a [Value], clean_t: &str, artist_raw: &str, dur: Option<u64>, req_art: bool) -> Option<(&'a Value, bool)> {
    select_best_lrclib_evaluated(items, clean_t, artist_raw, dur, req_art).map(|e| (e.item, e.high_conf))
}

fn select_best_lrclib_evaluated<'a>(items: &'a [Value], clean_t: &str, artist_raw: &str, dur: Option<u64>, req_art: bool) -> Option<EvalCand<'a>> {
    let norm_t = fold_diacritics_lower(clean_t.trim());
    if norm_t.is_empty() { return None; }
    let (arts, tf, wr, distinct) = (split_artists(artist_raw), detect_variant_flags(clean_t), target_wants_remix(&norm_t), is_distinct_title(clean_t));
    let (wi, tsec) = (tf.has(VariantFlags::INSTRUMENTAL), dur.filter(|&d| d > 10_000).map(|d| (d / 1000) as i64));
    items.iter().filter_map(|it| evaluate_lrclib_item(it, &norm_t, &arts, tf, wr, wi, tsec, distinct, req_art)).max_by_key(|e| e.key)
}

pub(crate) fn validate_and_parse_lrclib_item(val: &Value, clean_t: &str, artist_raw: &str, dur: Option<u64>, req_art: bool) -> Option<LyricsData> {
    let ev = select_best_lrclib_evaluated(std::slice::from_ref(val), clean_t, artist_raw, dur, req_art)?;
    let wants_inst = detect_variant_flags(clean_t).has(VariantFlags::INSTRUMENTAL);
    let parsed = parse_lrclib_item(ev.item, ev.synced_ok, wants_inst);
    is_vocal_result(&parsed, wants_inst).then_some(parsed)
}

async fn send_lrclib(client: &Client, url: &str, label: &str) -> Result<reqwest::Response, String> {
    match client.get(url).timeout(LRCLIB_TIMEOUT).header("User-Agent", LRCLIB_UA).send().await {
        Ok(r) => Ok(r),
        Err(e) if e.is_timeout() || (e.is_connect() && format!("{e:?}").to_ascii_lowercase().contains("refused")) => Err(format!("{label}: {e}")),
        Err(_) => client.get(url).timeout(LRCLIB_TIMEOUT).header("User-Agent", LRCLIB_UA).send().await.map_err(|e| format!("{label}: {e}")),
    }
}

async fn fetch_lrclib_get(client: &Client, clean_t: &str, primary_artist: &str, artist_raw: &str, album: Option<&str>, dur: Option<u64>) -> Result<Option<LyricsData>, String> {
    if clean_t.is_empty() || primary_artist.is_empty() { return Ok(None); }
    let clean_alb = clean_album_for_get(album, clean_t);
    let mk_url = |alb: Option<&str>| {
        let mut u = format!("https://lrclib.net/api/get?artist_name={}&track_name={}", enc_query(primary_artist), enc_query(clean_t));
        if let Some(a) = alb { u.push_str(&format!("&album_name={}", enc_query(a))); }
        if let Some(d) = dur.filter(|&d| d > 10_000) { u.push_str(&format!("&duration={}", d / 1000)); }
        u
    };
    let mut resp = send_lrclib(client, &mk_url(clean_alb), "Lyrics /api/get failed").await?;
    if resp.status().as_u16() == 404 && clean_alb.is_some() { resp = send_lrclib(client, &mk_url(None), "Lyrics /api/get failed").await?; }
    if resp.status().as_u16() == 404 { return Ok(None); }
    if !resp.status().is_success() { return Err(format!("Lyrics /api/get HTTP {}", resp.status().as_u16())); }
    let val: Value = resp.json().await.map_err(|e| format!("Lyrics JSON error: {e}"))?;
    Ok(validate_and_parse_lrclib_item(&val, clean_t, artist_raw, dur, false))
}

async fn fetch_lrclib_search(client: &Client, query: &str, clean_t: &str, artist_raw: &str, dur: Option<u64>, req_art: bool) -> Result<Option<(LyricsData, bool)>, String> {
    if query.trim().is_empty() { return Ok(None); }
    let resp = send_lrclib(client, &format!("https://lrclib.net/api/search?q={}", enc_query(query.trim())), "Lyrics lookup failed").await?;
    if resp.status().as_u16() == 404 { return Ok(None); }
    if !resp.status().is_success() { return Err(format!("Lyrics search HTTP {}", resp.status().as_u16())); }
    let arr: Vec<Value> = resp.json().await.map_err(|e| format!("Lyrics JSON error: {e}"))?;
    let wants_inst = detect_variant_flags(clean_t).has(VariantFlags::INSTRUMENTAL);
    Ok(select_best_lrclib_evaluated(&arr, clean_t, artist_raw, dur, req_art).and_then(|ev| {
        let parsed = parse_lrclib_item(ev.item, ev.synced_ok, wants_inst);
        is_vocal_result(&parsed, wants_inst).then_some((parsed, ev.high_conf))
    }))
}

async fn fetch_lyrics_ovh(client: &Client, title: &str, primary_artist: &str) -> Option<LyricsData> {
    if title.trim().is_empty() || primary_artist.trim().is_empty() { return None; }
    let url = format!("https://api.lyrics.ovh/v1/{}/{}", percent_encode_path_segment(primary_artist.trim()), percent_encode_path_segment(title.trim()));
    let resp = client.get(&url).timeout(LYRICS_OVH_TIMEOUT).header("User-Agent", LRCLIB_UA).send().await.ok()?;
    if !resp.status().is_success() { return None; }
    let val: Value = resp.json().await.ok()?;
    let raw = val.get("lyrics").and_then(Value::as_str)?.trim();
    (raw.len() >= 24).then(|| LyricsData { synced_lyrics: None, plain_lyrics: Some(raw.replace("\r\n", "\n").replace('\r', "\n")), instrumental: false, source: "lyrics.ovh".into() })
}

fn strip_synced(mut d: LyricsData, strip: bool) -> LyricsData {
    if strip { if let Some(lrc) = d.synced_lyrics.take() { if d.plain_lyrics.is_none() { d.plain_lyrics = strip_lrc_to_plain(&lrc); } } }
    d
}

pub async fn fetch_lyrics(client: &Client, cache: &SingleFlightCache<LyricsData>, title: &str, artist: &str, album: Option<&str>, dur: Option<u64>) -> Result<LyricsData, String> {
    let (clean_t, primary_artist) = (clean_title(title), primary_artist_name(artist));
    if clean_t.is_empty() { return Err(format!("{LYRICS_NOT_FOUND_PREFIX} Empty track title.")); }
    let dur_key = dur.map(|d| (d.saturating_add(1000) / 2000).to_string()).unwrap_or_else(|| "none".into());
    let key = format!("{}|{}|{}|{dur_key}", clean_t.to_ascii_lowercase(), primary_artist.to_ascii_lowercase(), album.map(str::trim).unwrap_or("").to_ascii_lowercase());
    cache.get_or_try_load(&key, LYRICS_TOTAL_BUDGET, || async {
        tokio::time::timeout(LYRICS_TOTAL_BUDGET, fetch_lyrics_inner(client, &clean_t, &primary_artist, artist, album, dur))
            .await.unwrap_or_else(|_| Err("Lyrics lookup timed out.".into()))
    }).await
}

async fn fetch_lyrics_inner(client: &Client, clean_t: &str, primary_artist: &str, artist: &str, album: Option<&str>, dur: Option<u64>) -> Result<LyricsData, String> {
    let deadline = Instant::now() + LYRICS_TOTAL_BUDGET;
    let tf = detect_variant_flags(clean_t);
    let wants_inst = tf.has(VariantFlags::INSTRUMENTAL);
    let q = if primary_artist.is_empty() { clean_t.into() } else { format!("{clean_t} {primary_artist}") };

    let (get_fut, search_fut) = (fetch_lrclib_get(client, clean_t, primary_artist, artist, album, dur), fetch_lrclib_search(client, &q, clean_t, artist, dur, false));
    tokio::pin!(get_fut, search_fut);
    let (get_res, search_res) = tokio::select! {
        g = &mut get_fut => {
            if let Ok(Some(ref d)) = g { if d.synced_lyrics.is_some() || (wants_inst && d.instrumental) { return Ok(d.clone()); } }
            (g, search_fut.await)
        }
        s = &mut search_fut => {
            if let Ok(Some((ref d, true))) = s {
                if let Ok(Ok(Some(exact))) = tokio::time::timeout(LRCLIB_GET_GRACE, &mut get_fut).await {
                    if exact.synced_lyrics.is_some() || (wants_inst && exact.instrumental) { return Ok(exact); }
                }
                return Ok(d.clone());
            }
            (get_fut.await, s)
        }
    };
    match (&get_res, &search_res) {
        (Ok(Some(g)), Ok(Some((s, _)))) => return Ok(if g.synced_lyrics.is_some() || (wants_inst && g.instrumental) || s.synced_lyrics.is_none() { g.clone() } else { s.clone() }),
        (Ok(Some(g)), _) => return Ok(g.clone()),
        (_, Ok(Some((s, _)))) => return Ok(s.clone()),
        _ => {}
    }

    let mut had_ok = get_res.is_ok() || search_res.is_ok();
    let mut last_err = search_res.err().or_else(|| get_res.err()).unwrap_or_else(|| "Lyrics lookup failed".into());

    let base_t = base_title_without_version(clean_t);
    if Instant::now() < deadline && !base_t.is_empty() && !base_t.eq_ignore_ascii_case(clean_t) {
        let strip = tf.has(VariantFlags::TEMPO | VariantFlags::REMIX | VariantFlags::LIVE | VariantFlags::ACOUSTIC);
        let bq = if primary_artist.is_empty() { base_t.clone() } else { format!("{base_t} {primary_artist}") };
        let (bg, bs) = tokio::join!(fetch_lrclib_get(client, &base_t, primary_artist, artist, None, None), fetch_lrclib_search(client, &bq, &base_t, artist, None, true));
        let pick = match (bg, bs) {
            (Ok(Some(g)), _) if g.synced_lyrics.is_some() || (wants_inst && g.instrumental) => Some(g),
            (_, Ok(Some((s, _)))) => Some(s),
            (Ok(Some(g)), _) => Some(g),
            (g, s) => { if g.is_ok() || s.is_ok() { had_ok = true; } else if let Some(e) = s.err().or_else(|| g.err()) { last_err = e; } None }
        };
        if let Some(d) = pick.map(|d| strip_synced(d, strip)).filter(|d| is_vocal_result(d, wants_inst)) { return Ok(d); }
    }

    if Instant::now() < deadline {
        let filler_t = strip_leading_fillers(clean_t);
        let alt_q = if !filler_t.is_empty() && !filler_t.eq_ignore_ascii_case(clean_t) { filler_t } else { clean_t.into() };
        let try_title = had_ok && (!primary_artist.is_empty() || !alt_q.eq_ignore_ascii_case(clean_t));
        let try_ovh = !primary_artist.is_empty() && (had_ok || !last_err.to_ascii_lowercase().contains("refused"));
        let lookup_t = if !base_t.is_empty() { base_t.as_str() } else { clean_t };
        if try_title && try_ovh {
            let (tfut, ofut) = (fetch_lrclib_search(client, &alt_q, clean_t, artist, dur, false), fetch_lyrics_ovh(client, lookup_t, primary_artist));
            tokio::pin!(tfut, ofut);
            tokio::select! {
                tr = &mut tfut => {
                    match tr { Ok(Some((d, _))) => return Ok(d), Ok(None) => had_ok = true, Err(e) => last_err = e }
                    if let Some(o) = ofut.await { return Ok(o); }
                }
                ovh = &mut ofut => {
                    if let Some(od) = ovh {
                        if let Ok(Ok(Some((ld, _)))) = tokio::time::timeout(Duration::from_millis(1_200), &mut tfut).await { return Ok(ld); }
                        return Ok(od);
                    }
                    match tfut.await { Ok(Some((d, _))) => return Ok(d), Ok(None) => had_ok = true, Err(e) => last_err = e }
                }
            }
        } else if try_title {
            match fetch_lrclib_search(client, &alt_q, clean_t, artist, dur, false).await { Ok(Some((d, _))) => return Ok(d), Ok(None) => had_ok = true, Err(e) => last_err = e }
        } else if try_ovh {
            if let Some(o) = fetch_lyrics_ovh(client, lookup_t, primary_artist).await { return Ok(o); }
        }
    }

    Err(if had_ok { format!("{LYRICS_NOT_FOUND_PREFIX} No lyrics found for this track.") } else { last_err })
}

fn parse_lrclib_item(val: &Value, allow_synced: bool, wants_inst: bool) -> LyricsData {
    let opt = |k| val.get(k).and_then(Value::as_str).map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    let (raw_synced, mut plain_lyrics) = (opt("syncedLyrics"), opt("plainLyrics"));
    let synced_lyrics = if allow_synced { raw_synced } else {
        if plain_lyrics.is_none() { plain_lyrics = raw_synced.as_deref().and_then(strip_lrc_to_plain); }
        None
    };
    let inst = wants_inst && val.get("instrumental").and_then(Value::as_bool).unwrap_or(false);
    LyricsData { synced_lyrics, plain_lyrics, instrumental: inst, source: "LRCLIB".into() }
}
