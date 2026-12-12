use regex::Regex;
use reqwest::Client;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::sync::LazyLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use crate::models::{
    FeedShelf, ImportedPlaylist, LinkedAccounts, ProviderKind, ResolvedStream, Track,
    YouTubeHomeFeed,
};
use crate::stream_proxy::{
    parse_content_range_total, validate_public_http_url, WarmedHead, WARM_HEAD_CHUNK_BYTES,
};

static ART_SIZE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"=w\d+-h\d+[^&\s]*").expect("regex"));
static LIST_URL_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(?:(?:www\.|m\.|music\.)?youtube\.com|youtu\.be)/[^\s]*[?&]list=([A-Za-z0-9_-]+)")
        .expect("regex")
});
static LIST_BARE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(PL|OLAK5uy_|RDCLAK5uy_|RDAMVM|UU)[A-Za-z0-9_-]{10,}$").expect("regex")
});
static VIDEO_URL_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(?:(?:www\.|m\.|music\.)?youtube\.com/(?:watch\?(?:[^&\s]*&)*v=|shorts/|embed/|live/)|youtu\.be/)([A-Za-z0-9_-]{11})")
        .expect("regex")
});
static VIDEO_ID_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9_-]{11}$").expect("regex"));

const UA_ANDROID: &str = "com.google.android.youtube/20.10.38 (Linux; U; Android 14) gzip";
const UA_IOS: &str = "com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)";
#[cfg(target_os = "macos")]
const UA_WEB: &str =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
#[cfg(not(target_os = "macos"))]
const UA_WEB: &str =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36";

/// On macOS WKWebView / CoreAudio, `audio/mp4` (AAC) plays with native hardware acceleration
/// whereas raw `audio/webm` (Opus) can fail with `MEDIA_ERR_SRC_NOT_SUPPORTED` in `<audio>`.
pub(crate) fn sort_adaptive_audio_candidates(
    cands: &mut [(u32, String, String)],
    prefer_mp4_aac: bool,
) {
    cands.sort_by(|a, b| {
        if prefer_mp4_aac {
            let a_mp4 = a.1.to_ascii_lowercase().contains("mp4");
            let b_mp4 = b.1.to_ascii_lowercase().contains("mp4");
            b_mp4.cmp(&a_mp4).then_with(|| b.0.cmp(&a.0))
        } else {
            b.0.cmp(&a.0)
        }
    });
}

fn percent_decode_url_once(input: &str) -> String {
    if !input.contains('%') {
        return input.to_string();
    }
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (
                (bytes[i + 1] as char).to_digit(16),
                (bytes[i + 2] as char).to_digit(16),
            ) {
                out.push(((hi << 4) | lo) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).unwrap_or_else(|_| input.to_string())
}

fn epoch_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn parse_duration_text(text: &str) -> u64 {
    let parts: Vec<u64> = text
        .trim()
        .split(':')
        .filter_map(|p| p.trim().parse::<u64>().ok())
        .collect();
    match parts.as_slice() {
        [m, s] => (m * 60 + s) * 1000,
        [h, m, s] => (h * 3600 + m * 60 + s) * 1000,
        _ => 0,
    }
}

fn upgrade_artwork(url: &str) -> String {
    if (url.contains("googleusercontent.com") || url.contains("yt3.ggpht.com"))
        && ART_SIZE_RE.is_match(url)
    {
        return ART_SIZE_RE.replace(url, "=w240-h240-l85-rj").to_string();
    }
    url.to_string()
}

pub fn extract_playlist_id(query: &str) -> Option<String> {
    let trimmed = query.trim();
    if let Some(cap) = LIST_URL_RE.captures(trimmed) {
        return Some(cap[1].to_string());
    }
    let decoded = percent_decode_url_once(trimmed);
    if decoded != trimmed {
        if let Some(cap) = LIST_URL_RE.captures(&decoded) {
            return Some(cap[1].to_string());
        }
    }
    if LIST_BARE_RE.is_match(trimmed) {
        return Some(trimmed.to_string());
    }
    None
}

pub fn extract_video_id(query: &str) -> Option<String> {
    let trimmed = query.trim();
    if let Some(cap) = VIDEO_URL_RE.captures(trimmed) {
        return Some(cap[1].to_string());
    }
    let decoded = percent_decode_url_once(trimmed);
    if decoded != trimmed {
        if let Some(cap) = VIDEO_URL_RE.captures(&decoded) {
            return Some(cap[1].to_string());
        }
    }
    None
}

pub(crate) fn is_dynamic_radio_playlist(list_id: &str) -> bool {
    list_id.starts_with("RD")
        && !list_id.starts_with("RDCLAK5uy_")
        && !list_id.starts_with("OLAK5uy_")
}

fn collect_renderers<'a>(val: &'a Value, key: &str, out: &mut Vec<&'a Value>) {
    match val {
        Value::Object(map) => {
            if let Some(found) = map.get(key) {
                out.push(found);
            }
            for (_, v) in map {
                collect_renderers(v, key, out);
            }
        }
        Value::Array(arr) => {
            for v in arr {
                collect_renderers(v, key, out);
            }
        }
        _ => {}
    }
}

fn runs_text(val: Option<&Value>) -> String {
    val.and_then(|v| v.get("runs"))
        .and_then(|r| r.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|run| run.get("text").and_then(|t| t.as_str()))
                .collect::<Vec<_>>()
                .join("")
        })
        .unwrap_or_default()
}

const BANNED_NON_MUSIC_TERMS: &[&str] = &[
    "musik viral",
    "viral ala",
    "dracin",
    "lanjutan viral",
    "koplo",
    "dangdut",
    "organ tunggal",
    "ft. om ",
    "official live",
    "(live)",
    "[live]",
    "live session",
    "live performance",
    "live at ",
    "live concert",
    "karaoke",
    "made famous",
    "in the style of",
    "tribute",
    "hitmakers",
    "string quartet",
    "performs ",
    "piano version",
    "lullaby",
    "music box",
    "8-bit",
    "ringtone",
    "sped up",
    "speed up",
    "slowed",
    "reverb",
    "nightcore",
    "8d audio",
    "bass boosted",
    "(cover",
    "cover)",
    "tradução",
    "legendado",
    "sub. español",
    "letra español",
    "canção",
    "em português",
    "geometry dash",
    "gacha",
    "mashup",
    "reaction",
    "podcast",
    "interview",
    "vlog",
    "tutorial",
    "trailer",
    "teaser",
    "1 hour",
    "10 hours",
    "nonstop",
    "full album",
    "compilation",
    "jedag jedug",
    "dj remix",
    "reimagined",
    "backing track",
    "instrumental",
    "#shorts",
];

const BANNED_EXACT_WORDS: &[&str] = &["amv", "shorts", "promo"];

fn extract_music_video_type(val: &Value) -> Option<&str> {
    match val {
        Value::Object(map) => {
            if let Some(s) = map.get("musicVideoType").and_then(|v| v.as_str()) {
                return Some(s);
            }
            for (_, v) in map {
                if let Some(found) = extract_music_video_type(v) {
                    return Some(found);
                }
            }
            None
        }
        Value::Array(arr) => {
            for v in arr {
                if let Some(found) = extract_music_video_type(v) {
                    return Some(found);
                }
            }
            None
        }
        _ => None,
    }
}

fn is_view_or_meta_count(seg: &str) -> bool {
    let low = seg.trim().to_lowercase();
    low.ends_with(" views")
        || low.ends_with(" view")
        || low.ends_with(" plays")
        || low.ends_with(" play")
        || low.ends_with(" watching")
        || low.ends_with(" subscribers")
        || low == "song"
        || low == "video"
        || low == "single"
        || low == "ep"
        || low == "album"
}

fn contains_term_boundary(hay: &str, term: &str) -> bool {
    if term.chars().all(|c| c.is_alphanumeric()) {
        hay.split(|c: char| !c.is_alphanumeric())
            .any(|w| w == term)
    } else {
        hay.contains(term)
    }
}

pub fn is_official_music_track(
    title: &str,
    artist: &str,
    album: &str,
    duration_ms: u64,
    video_type: Option<&str>,
    user_query: Option<&str>,
) -> bool {
    // Reject non-official UGC fan uploads, podcasts, and private tracks
    if let Some(vt) = video_type {
        if vt != "MUSIC_VIDEO_TYPE_ATV" && vt != "MUSIC_VIDEO_TYPE_OMV" {
            return false;
        }
    }

    let q_low = user_query.unwrap_or("").to_lowercase();

    // Reject Shorts (<30s) and long DJ sets/compilations (>15 min) unless explicitly requested
    if duration_ms > 0 {
        let allow_long = q_low.contains("hour")
            || q_low.contains("full album")
            || q_low.contains("mix")
            || q_low.contains("set");
        if duration_ms < 30_000 || (!allow_long && duration_ms > 900_000) {
            return false;
        }
    }

    let hay = format!("{title} {artist} {album}").to_lowercase();
    for term in BANNED_NON_MUSIC_TERMS {
        if contains_term_boundary(&hay, term) {
            let core = term.trim_matches(|c: char| !c.is_alphanumeric()).trim();
            if core.is_empty() || !q_low.contains(core) {
                return false;
            }
        }
    }
    for word in hay.split(|c: char| !c.is_alphanumeric()) {
        if BANNED_EXACT_WORDS.contains(&word) && !q_low.contains(word) {
            return false;
        }
    }
    true
}

const SEARCH_SPAM_TERMS: &[&str] = &[
    "karaoke",
    "made famous",
    "in the style of",
    "ringtone",
    "reaction",
    "podcast",
    "interview",
    "vlog",
    "tutorial",
    "unboxing",
    "trailer",
    "teaser",
    "10 hours",
    "1 hour",
    "gameplay",
    "walkthrough",
    "playthrough",
    "#shorts",
];

/// Permissive music filter for explicit user search queries: allows indie game OSTs,
/// UTAU/Vocaloid originals, fan songs, covers, instrumentals, remixes, and UGC uploads
/// while still removing clear non-music spam (podcasts, tutorials, reactions, karaoke, 10h loops).
pub fn is_allowed_search_track(
    title: &str,
    artist: &str,
    album: &str,
    duration_ms: u64,
    video_type: Option<&str>,
    user_query: Option<&str>,
) -> bool {
    if let Some(vt) = video_type {
        if vt == "MUSIC_VIDEO_TYPE_PODCAST_EPISODE" {
            return false;
        }
    }

    let q_low = user_query.unwrap_or("").to_lowercase();
    if duration_ms > 0 {
        let allow_long = q_low.contains("hour")
            || q_low.contains("full album")
            || q_low.contains("ost")
            || q_low.contains("mix")
            || q_low.contains("set")
            || q_low.contains("soundtrack");
        if duration_ms < 10_000 || (!allow_long && duration_ms > 1_800_000) {
            return false;
        }
    }

    let hay = format!("{title} {artist} {album}").to_lowercase();
    for term in SEARCH_SPAM_TERMS {
        if contains_term_boundary(&hay, term) {
            let core = term.trim_matches(|c: char| !c.is_alphanumeric()).trim();
            if core.is_empty() || !q_low.contains(core) {
                return false;
            }
        }
    }
    true
}

fn parse_music_item(item: &Value, user_query: Option<&str>) -> Option<Track> {
    parse_music_item_opts(item, user_query, true)
}

fn parse_music_item_with_type(
    item: &Value,
    user_query: Option<&str>,
    strict_official: bool,
    allow_ugc_search: bool,
) -> Option<(Track, bool)> {
    let video_type = extract_music_video_type(item);
    let is_official_type = matches!(
        video_type,
        Some("MUSIC_VIDEO_TYPE_ATV") | Some("MUSIC_VIDEO_TYPE_OMV")
    );
    let video_id = item
        .pointer("/playlistItemData/videoId")
        .and_then(|v| v.as_str())
        .or_else(|| {
            item.pointer("/overlay/musicItemThumbnailOverlayRenderer/content/musicPlayButtonRenderer/playNavigationEndpoint/watchEndpoint/videoId")
                .and_then(|v| v.as_str())
        })
        .or_else(|| {
            item.pointer("/flexColumns/0/musicResponsiveListItemFlexColumnRenderer/text/runs/0/navigationEndpoint/watchEndpoint/videoId")
                .and_then(|v| v.as_str())
        })?
        .to_string();

    let title = runs_text(
        item.pointer("/flexColumns/0/musicResponsiveListItemFlexColumnRenderer/text"),
    );
    if title.is_empty() {
        return None;
    }

    let meta_runs = item
        .pointer("/flexColumns/1/musicResponsiveListItemFlexColumnRenderer/text/runs")
        .and_then(|r| r.as_array());

    let mut artist = String::new();
    let mut album = String::new();
    let mut duration_ms = 0u64;

    // Group metadata runs by bullet separators ("•" / "·") so multi-artist strings stay intact
    if let Some(runs) = meta_runs {
        let mut segments: Vec<String> = Vec::new();
        let mut current = String::new();
        for run in runs {
            let raw = run.get("text").and_then(|v| v.as_str()).unwrap_or("");
            let trimmed = raw.trim();
            if trimmed == "•" || trimmed == "·" {
                let seg = current.trim().to_string();
                if !seg.is_empty() {
                    segments.push(seg);
                }
                current.clear();
            } else {
                current.push_str(raw);
            }
        }
        let tail = current.trim().to_string();
        if !tail.is_empty() {
            segments.push(tail);
        }

        let mut clean_parts: Vec<String> = Vec::new();
        for seg in segments {
            let trimmed = seg.trim();
            if trimmed.is_empty() || is_view_or_meta_count(trimmed) {
                continue;
            }
            if trimmed.contains(':') && trimmed.chars().all(|c| c.is_ascii_digit() || c == ':') {
                duration_ms = parse_duration_text(trimmed);
            } else {
                clean_parts.push(trimmed.to_string());
            }
        }
        if !clean_parts.is_empty() {
            artist = crate::lyrics::strip_artist_channel_suffix(&clean_parts[0]);
        }
        if clean_parts.len() >= 2 {
            album = clean_parts[1].clone();
        }
    }

    if duration_ms == 0 {
        let fixed_txt = runs_text(
            item.pointer("/fixedColumns/0/musicResponsiveListItemFixedColumnRenderer/text"),
        );
        duration_ms = parse_duration_text(&fixed_txt);
    }

    if strict_official {
        if !is_official_music_track(&title, &artist, &album, duration_ms, video_type, user_query) {
            return None;
        }
    } else if allow_ugc_search
        && !is_allowed_search_track(&title, &artist, &album, duration_ms, video_type, user_query)
    {
        return None;
    }

    let art_raw = item
        .pointer("/thumbnail/musicThumbnailRenderer/thumbnail/thumbnails")
        .and_then(|v| v.as_array())
        .and_then(|arr| arr.last())
        .and_then(|t| t.get("url"))
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let artwork_url = upgrade_artwork(art_raw);

    Some((
        Track {
            id: format!("yt-{video_id}"),
            title,
            artist: if artist.is_empty() {
                "YouTube Music".into()
            } else {
                artist
            },
            album,
            duration_ms,
            artwork_url,
            provider: ProviderKind::Youtube,
            source_id: video_id.clone(),
            external_url: format!("https://music.youtube.com/watch?v={video_id}"),
            played_at: None,
            platform: None,
        },
        is_official_type,
    ))
}

fn parse_music_item_opts(
    item: &Value,
    user_query: Option<&str>,
    strict_official: bool,
) -> Option<Track> {
    parse_music_item_with_type(item, user_query, strict_official, false).map(|(t, _)| t)
}

fn query_tokens(text: &str) -> Vec<String> {
    crate::lyrics::fold_diacritics_lower(text)
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| !w.is_empty())
        .map(str::to_string)
        .collect()
}

pub(crate) fn query_relevance_score(query: &str, track: &Track) -> i32 {
    let q_fold = crate::lyrics::fold_diacritics_lower(query.trim());
    let q_toks = query_tokens(&q_fold);
    if q_toks.is_empty() {
        return 0;
    }
    let hay = crate::lyrics::fold_diacritics_lower(&format!(
        "{} {} {}",
        track.title, track.artist, track.album
    ));
    let t_fold = crate::lyrics::fold_diacritics_lower(&track.title);
    let hay_toks = query_tokens(&hay);

    let mut score = 0i32;
    if t_fold == q_fold {
        score += 120;
    } else if t_fold.contains(&q_fold) || hay.contains(&q_fold) {
        score += 75;
    }

    let mut matched = 0usize;
    let significant: Vec<&String> = q_toks.iter().filter(|w| w.chars().count() >= 2).collect();
    let denom = if significant.is_empty() {
        q_toks.len()
    } else {
        significant.len()
    };
    let check_list: Vec<&String> = if significant.is_empty() {
        q_toks.iter().collect()
    } else {
        significant
    };

    for qt in &check_list {
        if hay_toks.iter().any(|ht| ht == *qt) {
            matched += 1;
            score += 22;
        } else if qt.chars().count() >= 4 && hay.contains(qt.as_str()) {
            matched += 1;
            score += 14;
        }
    }

    if denom > 0 {
        let ratio_pct = (matched * 100) / denom;
        if ratio_pct == 100 {
            score += 55;
        } else if ratio_pct >= 75 {
            score += 30;
        } else if ratio_pct >= 50 {
            score += 12;
        } else if matched == 0 {
            score -= 40;
        }
    }
    score
}

async fn query_ytm_search_raw(
    client: &Client,
    query: &str,
    params: &str,
) -> Result<Value, String> {
    let payload = json!({
        "context": {
            "client": {
                "clientName": "WEB_REMIX",
                "clientVersion": "1.20250501.01.00",
                "hl": "en",
                "gl": "US"
            }
        },
        "query": query,
        "params": params
    });

    let res = client
        .post("https://music.youtube.com/youtubei/v1/search?prettyPrint=false")
        .timeout(Duration::from_secs(16))
        .header("User-Agent", UA_WEB)
        .header("Origin", "https://music.youtube.com")
        .json(&payload)
        .send()
        .await
        .map_err(|e| format!("YouTube search failed: {e}"))?;

    if !res.status().is_success() {
        return Err(format!("YouTube search HTTP {}", res.status().as_u16()));
    }
    res.json::<Value>()
        .await
        .map_err(|e| format!("YouTube JSON error: {e}"))
}

async fn search_official_songs(
    client: &Client,
    query: &str,
    limit: usize,
) -> Result<Vec<Track>, String> {
    let json_body = query_ytm_search_raw(client, query, "EgWKAQIIAWoKEAkQBRAKEAMQBA==").await?;
    let mut raw_items = Vec::new();
    collect_renderers(&json_body, "musicResponsiveListItemRenderer", &mut raw_items);

    let mut seen_ids = HashSet::new();
    let mut seen_sig = HashSet::new();
    let tracks: Vec<Track> = raw_items
        .iter()
        .filter_map(|item| parse_music_item(item, Some(query)))
        .filter(|t| {
            let sig = format!(
                "{}|{}",
                t.title.to_lowercase().trim(),
                t.artist.to_lowercase().trim()
            );
            seen_ids.insert(t.source_id.clone()) && seen_sig.insert(sig)
        })
        .take(limit)
        .collect();
    Ok(tracks)
}

pub async fn search_songs(client: &Client, query: &str, limit: usize) -> Result<Vec<Track>, String> {
    let vid_opt = extract_video_id(query);
    if let Some(list_id) = extract_playlist_id(query) {
        if !(is_dynamic_radio_playlist(&list_id) && vid_opt.is_some()) {
            match fetch_playlist(client, &list_id, limit.max(50)).await {
                Ok(tracks) if !tracks.is_empty() => return Ok(tracks),
                _ if vid_opt.is_some() => {}
                Err(e) => return Err(e),
                Ok(_) => return Err("No playable tracks found in that YouTube playlist.".into()),
            }
        }
    }

    if let Some(vid) = vid_opt {
        if let Ok(track) = fetch_single_video_meta(client, &vid).await {
            return Ok(vec![track]);
        }
    }

    // Query YTM Songs (official Art Tracks) AND YTM Videos (indie OSTs, UTAU/Vocaloid, fan songs, UGC)
    // concurrently so both mainstream studio tracks and community uploads appear at full relevance.
    let (songs_res, videos_res) = tokio::join!(
        query_ytm_search_raw(client, query, "EgWKAQIIAWoKEAkQBRAKEAMQBA=="),
        query_ytm_search_raw(client, query, "EgWKAQIQAWoKEAkQBRAKEAMQBA=="),
    );

    let mut scored: Vec<(i32, usize, Track)> = Vec::new();
    let mut seen_ids = HashSet::new();
    let mut seen_sig = HashSet::new();
    let mut order_idx = 0usize;

    fn push_scored(
        query: &str,
        scored: &mut Vec<(i32, usize, Track)>,
        seen_ids: &mut HashSet<String>,
        seen_sig: &mut HashSet<String>,
        order_idx: &mut usize,
        track: Track,
        official_bonus: i32,
    ) {
        let sig = format!(
            "{}|{}",
            track.title.to_lowercase().trim(),
            track.artist.to_lowercase().trim()
        );
        if seen_ids.insert(track.source_id.clone()) && seen_sig.insert(sig) {
            let rel = query_relevance_score(query, &track);
            let bonus = if rel >= 40 { official_bonus } else { official_bonus / 3 };
            scored.push((rel + bonus, *order_idx, track));
            *order_idx += 1;
        }
    }

    if let Ok(ref json_body) = songs_res {
        let mut raw_items = Vec::new();
        collect_renderers(json_body, "musicResponsiveListItemRenderer", &mut raw_items);
        for item in raw_items {
            if let Some((track, is_official)) =
                parse_music_item_with_type(item, Some(query), false, true)
            {
                let bonus = if is_official
                    && is_official_music_track(
                        &track.title,
                        &track.artist,
                        &track.album,
                        track.duration_ms,
                        Some("MUSIC_VIDEO_TYPE_ATV"),
                        Some(query),
                    )
                {
                    24
                } else {
                    10
                };
                push_scored(
                    query,
                    &mut scored,
                    &mut seen_ids,
                    &mut seen_sig,
                    &mut order_idx,
                    track,
                    bonus,
                );
            }
        }
    }

    if let Ok(ref json_body) = videos_res {
        let mut raw_items = Vec::new();
        collect_renderers(json_body, "musicResponsiveListItemRenderer", &mut raw_items);
        for item in raw_items {
            if let Some((track, is_official)) =
                parse_music_item_with_type(item, Some(query), false, true)
            {
                let bonus = if is_official { 12 } else { 4 };
                push_scored(
                    query,
                    &mut scored,
                    &mut seen_ids,
                    &mut seen_sig,
                    &mut order_idx,
                    track,
                    bonus,
                );
            }
        }
    }

    let strong_hits = scored.iter().filter(|(s, _, _)| *s >= 55).count();
    if strong_hits < 2 {
        if let Ok(web_tracks) = search_web_videos(client, query, limit.max(8)).await {
            for t in web_tracks {
                push_scored(
                    query,
                    &mut scored,
                    &mut seen_ids,
                    &mut seen_sig,
                    &mut order_idx,
                    t,
                    0,
                );
            }
        }
    }

    if scored.is_empty() {
        return search_web_videos(client, query, limit).await;
    }

    scored.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    Ok(scored
        .into_iter()
        .take(limit)
        .map(|(_, _, t)| t)
        .collect())
}

pub async fn search_web_videos(
    client: &Client,
    query: &str,
    limit: usize,
) -> Result<Vec<Track>, String> {
    let payload = json!({
        "context": {
            "client": {
                "clientName": "WEB",
                "clientVersion": "2.20250101.00.00",
                "hl": "en",
                "gl": "US"
            }
        },
        "query": query
    });

    let res = client
        .post("https://www.youtube.com/youtubei/v1/search?prettyPrint=false")
        .timeout(Duration::from_secs(20))
        .header("User-Agent", UA_WEB)
        .json(&payload)
        .send()
        .await
        .map_err(|e| format!("YouTube web search failed: {e}"))?;

    if !res.status().is_success() {
        return Err(format!("YouTube web search HTTP {}", res.status().as_u16()));
    }

    let body: Value = res
        .json()
        .await
        .map_err(|e| format!("Invalid YouTube JSON: {e}"))?;
    let mut renderers = Vec::new();
    collect_renderers(&body, "videoRenderer", &mut renderers);

    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for vr in renderers {
        let Some(vid) = vr.get("videoId").and_then(|v| v.as_str()) else {
            continue;
        };
        if !seen.insert(vid.to_string()) {
            continue;
        }
        let title = runs_text(vr.get("title"));
        if title.is_empty() {
            continue;
        }
        let artist = crate::lyrics::strip_artist_channel_suffix(&runs_text(vr.get("ownerText")));
        let dur_txt = vr
            .pointer("/lengthText/simpleText")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let duration_ms = parse_duration_text(dur_txt);
        if !is_allowed_search_track(&title, &artist, "", duration_ms, None, Some(query)) {
            continue;
        }
        let art = vr
            .pointer("/thumbnail/thumbnails")
            .and_then(|v| v.as_array())
            .and_then(|a| a.last())
            .and_then(|t| t.get("url"))
            .and_then(|v| v.as_str())
            .unwrap_or("");

        out.push(Track {
            id: format!("yt-{vid}"),
            title,
            artist: if artist.is_empty() {
                "YouTube".into()
            } else {
                artist
            },
            album: String::new(),
            duration_ms,
            artwork_url: art.to_string(),
            provider: ProviderKind::Youtube,
            source_id: vid.to_string(),
            external_url: format!("https://www.youtube.com/watch?v={vid}"),
            played_at: None,
            platform: None,
        });
        if out.len() >= limit {
            break;
        }
    }
    Ok(out)
}

pub async fn fetch_home_feed(client: &Client) -> Result<YouTubeHomeFeed, String> {
    // Query verified official studio songs (MUSIC_VIDEO_TYPE_ATV) directly instead of IP-geolocated
    // anonymous FEmusic_explore regional viral/live video carousels.
    let (pop_rnb, indie_elec, classics) = tokio::join!(
        search_official_songs(client, "The Weeknd SZA Bruno Mars", 6),
        search_official_songs(client, "Daft Punk Tame Impala Frank Ocean", 6),
        search_official_songs(client, "Maroon 5 Coldplay Fleetwood Mac", 6),
    );

    let mut shelves = Vec::new();
    if let Ok(t) = pop_rnb {
        if !t.is_empty() {
            shelves.push(FeedShelf {
                title: "Official Pop & R&B Releases".into(),
                tracks: t,
            });
        }
    }
    if let Ok(t) = indie_elec {
        if !t.is_empty() {
            shelves.push(FeedShelf {
                title: "Indie & Electronic Essentials".into(),
                tracks: t,
            });
        }
    }
    if let Ok(t) = classics {
        if !t.is_empty() {
            shelves.push(FeedShelf {
                title: "Modern Classics & Official Tracks".into(),
                tracks: t,
            });
        }
    }

    Ok(YouTubeHomeFeed { shelves })
}

pub async fn fetch_up_next(
    client: &Client,
    video_id: &str,
    limit: usize,
) -> Result<Vec<Track>, String> {
    let payload = json!({
        "videoId": video_id,
        "playlistId": format!("RDAMVM{video_id}"),
        "isAudioOnly": true,
        "context": {
            "client": {
                "clientName": "WEB_REMIX",
                "clientVersion": "1.20250101.01.00",
                "hl": "en",
                "gl": "US"
            }
        }
    });

    let res = client
        .post("https://music.youtube.com/youtubei/v1/next?prettyPrint=false")
        .timeout(Duration::from_secs(14))
        .header("User-Agent", UA_WEB)
        .header("Origin", "https://music.youtube.com")
        .json(&payload)
        .send()
        .await
        .map_err(|e| format!("YouTube Up Next failed: {e}"))?;

    if !res.status().is_success() {
        return Err(format!("YouTube Up Next HTTP {}", res.status().as_u16()));
    }

    let body: Value = res
        .json()
        .await
        .map_err(|e| format!("Invalid Up Next JSON: {e}"))?;

    let mut items = Vec::new();
    collect_renderers(&body, "playlistPanelVideoRenderer", &mut items);

    let mut seen = HashSet::new();
    seen.insert(video_id.to_string());
    let mut out = Vec::new();

    for pv in items {
        let Some(vid) = pv.get("videoId").and_then(|v| v.as_str()) else {
            continue;
        };
        if !seen.insert(vid.to_string()) {
            continue;
        }
        let title = runs_text(pv.get("title"));
        if title.is_empty() {
            continue;
        }
        let artist_raw = runs_text(pv.get("longBylineText"));
        let artist = artist_raw
            .split('•')
            .next()
            .unwrap_or(&artist_raw)
            .trim()
            .to_string();
        let dur_txt = runs_text(pv.get("lengthText"));
        let duration_ms = parse_duration_text(&dur_txt);
        let vtype = extract_music_video_type(pv);
        if !is_official_music_track(&title, &artist, "", duration_ms, vtype, None) {
            continue;
        }
        let art = pv
            .pointer("/thumbnail/thumbnails")
            .and_then(|v| v.as_array())
            .and_then(|a| a.last())
            .and_then(|t| t.get("url"))
            .and_then(|v| v.as_str())
            .unwrap_or("");

        out.push(Track {
            id: format!("yt-{vid}"),
            title,
            artist: if artist.is_empty() {
                "YouTube Music".into()
            } else {
                artist
            },
            album: String::new(),
            duration_ms,
            artwork_url: upgrade_artwork(art),
            provider: ProviderKind::Youtube,
            source_id: vid.to_string(),
            external_url: format!("https://music.youtube.com/watch?v={vid}"),
            played_at: None,
            platform: None,
        });
        if out.len() >= limit {
            break;
        }
    }

    Ok(out)
}

pub async fn import_playlist(
    client: &Client,
    url_or_id: &str,
    limit: usize,
) -> Result<ImportedPlaylist, String> {
    let list_id = extract_playlist_id(url_or_id)
        .ok_or_else(|| "Not a valid YouTube / YouTube Music playlist URL or ID".to_string())?;

    // Try YouTube Music WEB_REMIX browse first (works great for OLAK5uy_, RDCLAK5uy_, and PL...)
    let ytm_payload = json!({
        "context": {
            "client": {
                "clientName": "WEB_REMIX",
                "clientVersion": "1.20250101.01.00",
                "hl": "en",
                "gl": "US"
            }
        },
        "browseId": format!("VL{list_id}")
    });

    if let Ok(res) = client
        .post("https://music.youtube.com/youtubei/v1/browse?prettyPrint=false")
        .timeout(Duration::from_secs(14))
        .header("User-Agent", UA_WEB)
        .header("Origin", "https://music.youtube.com")
        .json(&ytm_payload)
        .send()
        .await
    {
        if res.status().is_success() {
            if let Ok(body) = res.json::<Value>().await {
                let mut raw = Vec::new();
                collect_renderers(&body, "musicResponsiveListItemRenderer", &mut raw);
                let mut seen = HashSet::new();
                let tracks: Vec<Track> = raw
                    .into_iter()
                    .filter_map(|item| parse_music_item_opts(item, None, false))
                    .filter(|t| seen.insert(t.source_id.clone()))
                    .take(limit)
                    .collect();

                if !tracks.is_empty() {
                    let mut headers = Vec::new();
                    collect_renderers(&body, "musicResponsiveHeaderRenderer", &mut headers);
                    let mut title = headers
                        .first()
                        .map(|h| runs_text(h.get("title")))
                        .unwrap_or_default();
                    if title.is_empty() {
                        let mut detail_headers = Vec::new();
                        collect_renderers(&body, "musicDetailHeaderRenderer", &mut detail_headers);
                        title = detail_headers
                            .first()
                            .map(|h| runs_text(h.get("title")))
                            .unwrap_or_default();
                    }
                    let art = tracks
                        .first()
                        .map(|t| t.artwork_url.clone())
                        .unwrap_or_default();
                    return Ok(ImportedPlaylist {
                        name: if title.is_empty() {
                            format!("YouTube Music Playlist ({})", tracks.len())
                        } else {
                            title
                        },
                        source: "YouTube Music".into(),
                        artwork_url: art,
                        tracks,
                    });
                }
            }
        }
    }

    // Fallback to standard YouTube WEB browse
    let (pl_title, tracks) = fetch_playlist_with_title(client, &list_id, limit).await?;
    if tracks.is_empty() {
        return Err("No playable tracks found in that YouTube playlist.".into());
    }
    let art = tracks
        .first()
        .map(|t| t.artwork_url.clone())
        .unwrap_or_default();
    Ok(ImportedPlaylist {
        name: if pl_title.is_empty() {
            format!("YouTube Playlist ({})", tracks.len())
        } else {
            pl_title
        },
        source: "YouTube".into(),
        artwork_url: art,
        tracks,
    })
}

pub async fn fetch_playlist(
    client: &Client,
    list_id: &str,
    limit: usize,
) -> Result<Vec<Track>, String> {
    let (_, tracks) = fetch_playlist_with_title(client, list_id, limit).await?;
    Ok(tracks)
}

async fn fetch_playlist_with_title(
    client: &Client,
    list_id: &str,
    limit: usize,
) -> Result<(String, Vec<Track>), String> {
    let payload = json!({
        "context": {
            "client": {
                "clientName": "WEB",
                "clientVersion": "2.20250101.00.00",
                "hl": "en",
                "gl": "US"
            }
        },
        "browseId": format!("VL{list_id}")
    });

    let res = client
        .post("https://www.youtube.com/youtubei/v1/browse?prettyPrint=false")
        .timeout(Duration::from_secs(14))
        .header("User-Agent", UA_WEB)
        .json(&payload)
        .send()
        .await
        .map_err(|e| format!("YouTube playlist fetch failed: {e}"))?;

    if !res.status().is_success() {
        return Err(format!("YouTube playlist HTTP {}", res.status().as_u16()));
    }

    let body: Value = res
        .json()
        .await
        .map_err(|e| format!("Invalid playlist JSON: {e}"))?;
    let pl_title = body
        .pointer("/metadata/playlistMetadataRenderer/title")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .unwrap_or_default();
    let mut renderers = Vec::new();
    collect_renderers(&body, "playlistVideoRenderer", &mut renderers);

    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for pv in renderers {
        let Some(vid) = pv.get("videoId").and_then(|v| v.as_str()) else {
            continue;
        };
        if !seen.insert(vid.to_string()) {
            continue;
        }
        let title = runs_text(pv.get("title"));
        if title.is_empty() {
            continue;
        }
        let artist = runs_text(pv.get("shortBylineText"));
        let dur_sec = pv
            .get("lengthSeconds")
            .and_then(|v| v.as_str())
            .and_then(|s| s.parse::<u64>().ok())
            .unwrap_or(0);
        let art = pv
            .pointer("/thumbnail/thumbnails")
            .and_then(|v| v.as_array())
            .and_then(|a| a.last())
            .and_then(|t| t.get("url"))
            .and_then(|v| v.as_str())
            .unwrap_or("");

        out.push(Track {
            id: format!("yt-{vid}"),
            title,
            artist: if artist.is_empty() {
                "YouTube".into()
            } else {
                artist
            },
            album: String::new(),
            duration_ms: dur_sec * 1000,
            artwork_url: art.to_string(),
            provider: ProviderKind::Youtube,
            source_id: vid.to_string(),
            external_url: format!("https://www.youtube.com/watch?v={vid}"),
            played_at: None,
            platform: None,
        });
        if out.len() >= limit {
            break;
        }
    }

    Ok((pl_title, out))
}

pub async fn fetch_single_video_meta(client: &Client, video_id: &str) -> Result<Track, String> {
    let payload = json!({
        "videoId": video_id,
        "context": {
            "client": {
                "clientName": "IOS",
                "clientVersion": "20.10.4",
                "hl": "en",
                "gl": "US"
            }
        }
    });
    let res = client
        .post("https://www.youtube.com/youtubei/v1/player?prettyPrint=false")
        .timeout(Duration::from_secs(14))
        .header("User-Agent", UA_IOS)
        .json(&payload)
        .send()
        .await
        .map_err(|e| format!("YouTube meta error: {e}"))?;

    if !res.status().is_success() {
        return Err(format!("YouTube meta HTTP {}", res.status().as_u16()));
    }

    let body: Value = res
        .json()
        .await
        .map_err(|e| format!("YouTube meta JSON: {e}"))?;
    let vd = body
        .get("videoDetails")
        .ok_or_else(|| "Missing videoDetails".to_string())?;
    let title = vd
        .get("title")
        .and_then(|v| v.as_str())
        .unwrap_or("Unknown")
        .to_string();
    let artist = crate::lyrics::strip_artist_channel_suffix(
        vd.get("author")
            .and_then(|v| v.as_str())
            .unwrap_or("YouTube"),
    );
    let dur_sec = vd
        .get("lengthSeconds")
        .and_then(|v| v.as_str())
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(0);
    let art = vd
        .pointer("/thumbnail/thumbnails")
        .and_then(|v| v.as_array())
        .and_then(|a| a.last())
        .and_then(|t| t.get("url"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();

    Ok(Track {
        id: format!("yt-{video_id}"),
        title,
        artist,
        album: String::new(),
        duration_ms: dur_sec * 1000,
        artwork_url: art,
        provider: ProviderKind::Youtube,
        source_id: video_id.to_string(),
        external_url: format!("https://www.youtube.com/watch?v={video_id}"),
        played_at: None,
        platform: None,
    })
}

const YT_PLAYER_ENDPOINT: &str = "https://www.youtube.com/youtubei/v1/player?prettyPrint=false";

enum AndroidPlayerErr {
    HardUnplayable(String),
    Retryable(String),
}

pub(crate) fn is_hard_unplayable_status(status: &str) -> bool {
    matches!(
        status,
        "LOGIN_REQUIRED"
            | "UNPLAYABLE"
            | "ERROR"
            | "CONTENT_CHECK_REQUIRED"
            | "AGE_CHECK_REQUIRED"
    )
}

/// Distinguishes permanent blocks (private, age-gated, members-only, unavailable)
/// from transient anonymous bot-checks (`LOGIN_REQUIRED: Sign in to confirm you're not a bot`)
/// which succeed on immediate retry.
pub(crate) fn is_hard_unplayable_response(status: &str, reason: &str) -> bool {
    if status == "LOGIN_REQUIRED" {
        let r = reason.to_ascii_lowercase();
        let is_transient_bot_check = r.contains("not a bot")
            || (r.contains("confirm you") && !r.contains("age"));
        if is_transient_bot_check {
            return false;
        }
        return true;
    }
    is_hard_unplayable_status(status)
}

/// Probes open-ended Range: bytes=0- (preserving PO-token 403 detection) and captures up to
/// 96 KB + Content-Range total into a WarmedHead on `media_client` so Chromium <audio> starts
/// decoding from localhost RAM at 0ms and immediately reuses the already-warmed CDN TLS socket.
/// Header/redirect verification and head buffering use separate timeouts so a slow 96 KB read
/// never discards a verified 200/206 stream.
pub(crate) async fn probe_and_warm_open_range(
    media_client: &Client,
    url: &str,
    user_agent: &str,
    fallback_mime: &str,
    header_timeout: Duration,
) -> Option<(String, Option<WarmedHead>)> {
    let range_hdr = format!("bytes=0-{}", WARM_HEAD_CHUNK_BYTES.saturating_sub(1));
    let mut resp = tokio::time::timeout(
        header_timeout,
        media_client
            .get(url)
            .header("User-Agent", user_agent)
            .header("Range", range_hdr)
            .send(),
    )
    .await
    .ok()?
    .ok()?;

    let final_url = resp.url().to_string();
    if validate_public_http_url(&final_url).is_err() {
        return None;
    }
    let code = resp.status().as_u16();
    if code != 200 && code != 206 {
        return None;
    }
    let raw_ct = resp
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    let ct_low = raw_ct.to_ascii_lowercase();
    if ct_low.starts_with("text/") || ct_low.starts_with("application/json") {
        return None;
    }
    let content_type = if !raw_ct.is_empty() && !ct_low.starts_with("application/octet-stream") {
        raw_ct
    } else {
        fallback_mime.to_string()
    };

    let total_len = if code == 206 {
        resp.headers()
            .get("content-range")
            .and_then(|v| v.to_str().ok())
            .and_then(parse_content_range_total)
    } else {
        resp.headers()
            .get("content-length")
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.parse::<u64>().ok())
    };

    let mut buf = Vec::with_capacity(WARM_HEAD_CHUNK_BYTES);
    let mut hit_eof = false;
    let warm_deadline = tokio::time::Instant::now() + Duration::from_secs(4);
    while buf.len() < WARM_HEAD_CHUNK_BYTES {
        let Some(rem) = warm_deadline.checked_duration_since(tokio::time::Instant::now()) else {
            break;
        };
        if rem.is_zero() {
            break;
        }
        match tokio::time::timeout(rem, resp.chunk()).await {
            Ok(Ok(Some(chunk))) => {
                let remain = WARM_HEAD_CHUNK_BYTES.saturating_sub(buf.len());
                let take = chunk.len().min(remain);
                buf.extend_from_slice(&chunk[..take]);
            }
            Ok(Ok(None)) => {
                hit_eof = true;
                break;
            }
            Ok(Err(_)) | Err(_) => break,
        }
    }
    if buf.is_empty() {
        return None;
    }
    // Reject disguised HTML error pages returned with audio/octet-stream headers
    let head_str = std::str::from_utf8(&buf[..buf.len().min(64)])
        .unwrap_or("")
        .trim_start()
        .to_ascii_lowercase();
    if head_str.starts_with("<!doctype") || head_str.starts_with("<html") {
        return None;
    }
    let final_total = total_len.or(if code == 200 && hit_eof {
        Some(buf.len() as u64)
    } else {
        None
    });

    // Verify full-stream open-ended Range access past the warmed head (and past YouTube's
    // 1 MiB PO-token 403 wall) via a 1-byte open-ended tail probe `Range: bytes={total-1}-`.
    // Rejects PO-token-trapped URLs immediately instead of failing mid-song in <audio>.
    if code == 206 {
        if let Some(total) = final_total {
            if total > buf.len() as u64 {
                let tail_range = format!("bytes={}-", total - 1);
                let tail_timeout = header_timeout.min(Duration::from_secs(5));
                let tail_resp = tokio::time::timeout(
                    tail_timeout,
                    media_client
                        .get(&final_url)
                        .header("User-Agent", user_agent)
                        .header("Range", tail_range)
                        .send(),
                )
                .await
                .ok()?
                .ok()?;
                let tail_code = tail_resp.status().as_u16();
                if tail_code != 200 && tail_code != 206 {
                    return None;
                }
                let tail_ct = tail_resp
                    .headers()
                    .get("content-type")
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("")
                    .to_ascii_lowercase();
                if tail_ct.starts_with("text/") || tail_ct.starts_with("application/json") {
                    return None;
                }
            }
        }
    }

    let warmed = final_total.and_then(|total| {
        if (hit_eof || buf.len() >= 1024) && total >= buf.len() as u64 {
            Some(WarmedHead {
                url: final_url.clone(),
                content_type,
                bytes: buf,
                total_len: Some(total),
                cached_at_secs: epoch_now(),
            })
        } else {
            None
        }
    });
    Some((final_url, warmed))
}

async fn try_android_player_at(
    client: &Client,
    media_client: &Client,
    endpoint: &str,
    video_id: &str,
    accounts: &LinkedAccounts,
    allow_anon_adaptive: bool,
) -> Result<ResolvedStream, AndroidPlayerErr> {
    let mut payload = json!({
        "videoId": video_id,
        "context": {
            "client": {
                "clientName": "ANDROID",
                "clientVersion": "20.10.38",
                "androidSdkVersion": 34,
                "hl": "en",
                "gl": "US"
            }
        },
        "contentCheckOk": true,
        "racyCheckOk": true
    });

    let has_auth =
        !accounts.youtube_po_token.trim().is_empty() || !accounts.youtube_cookie.trim().is_empty();
    if !accounts.youtube_po_token.trim().is_empty() {
        payload["serviceIntegrityDimensions"] = json!({
            "poToken": accounts.youtube_po_token.trim()
        });
    }

    let mut req = client
        .post(endpoint)
        .timeout(Duration::from_secs(18))
        .header("User-Agent", UA_ANDROID);

    if !accounts.youtube_cookie.trim().is_empty() {
        req = req.header("Cookie", accounts.youtube_cookie.trim());
    }

    let resp = req
        .json(&payload)
        .send()
        .await
        .map_err(|e| AndroidPlayerErr::Retryable(format!("YouTube ANDROID request failed: {e}")))?;
    if !resp.status().is_success() {
        return Err(AndroidPlayerErr::Retryable(format!(
            "YouTube ANDROID HTTP {}",
            resp.status().as_u16()
        )));
    }
    let body: Value = resp
        .json()
        .await
        .map_err(|e| AndroidPlayerErr::Retryable(format!("YouTube ANDROID JSON invalid: {e}")))?;

    let status = body
        .pointer("/playabilityStatus/status")
        .and_then(|v| v.as_str())
        .unwrap_or("UNKNOWN");
    if status != "OK" {
        let reason = body
            .pointer("/playabilityStatus/reason")
            .and_then(|v| v.as_str())
            .unwrap_or(status);
        let msg = format!("YouTube ANDROID: {reason}");
        return if is_hard_unplayable_response(status, reason) {
            Err(AndroidPlayerErr::HardUnplayable(msg))
        } else {
            Err(AndroidPlayerErr::Retryable(msg))
        };
    }

    // 1. If user supplied a PO Token or Cookie, check high-bitrate adaptive audio FIRST (verified open-range)
    if has_auth {
        if let Some(formats) = body
            .pointer("/streamingData/adaptiveFormats")
            .and_then(|v| v.as_array())
        {
            let mut audio_cands: Vec<(u32, String, String)> = formats
                .iter()
                .filter_map(|fmt| {
                    let mime = fmt.get("mimeType").and_then(|v| v.as_str())?;
                    if !mime.starts_with("audio/") {
                        return None;
                    }
                    let url = fmt.get("url").and_then(|v| v.as_str())?;
                    if url.is_empty() {
                        return None;
                    }
                    let br = fmt.get("bitrate").and_then(|v| v.as_u64()).unwrap_or(128_000) as u32;
                    let clean_mime = mime.split(';').next().unwrap_or("audio/mp4").trim().to_string();
                    Some((br, clean_mime, url.to_string()))
                })
                .collect();
            sort_adaptive_audio_candidates(&mut audio_cands, cfg!(target_os = "macos"));
            for (bitrate, mime_type, url) in audio_cands.into_iter().take(2) {
                if let Some((final_url, warmed_head)) = probe_and_warm_open_range(
                    media_client,
                    &url,
                    UA_ANDROID,
                    &mime_type,
                    Duration::from_secs(22),
                )
                .await
                {
                    let kbps = (bitrate / 1000).max(96);
                    let codec_name = if mime_type.contains("webm") { "Opus" } else { "AAC" };
                    return Ok(ResolvedStream {
                        url: final_url,
                        mime_type,
                        bitrate,
                        is_hls: false,
                        quality_label: format!("YouTube · {codec_name} {kbps}k"),
                        user_agent: UA_ANDROID.to_string(),
                        referer: None,
                        auth_header: None,
                        provider: ProviderKind::Youtube,
                        cached_at_epoch: epoch_now(),
                        warmed_head,
                    });
                }
            }
        }
    }

    // 2. Primary reliable stream: progressive formats (itag 18 MP4 with AAC audio — unblocked full-song 206!)
    let mut had_prog_formats = false;
    if let Some(progs) = body
        .pointer("/streamingData/formats")
        .and_then(|v| v.as_array())
    {
        let mut prog_cands: Vec<(u32, String, String)> = progs
            .iter()
            .filter_map(|fmt| {
                let url = fmt.get("url").and_then(|v| v.as_str())?;
                if url.is_empty() {
                    return None;
                }
                let mime = fmt
                    .get("mimeType")
                    .and_then(|v| v.as_str())
                    .unwrap_or("video/mp4");
                let clean_mime = mime.split(';').next().unwrap_or("video/mp4").trim().to_string();
                let br = fmt.get("bitrate").and_then(|v| v.as_u64()).unwrap_or(128_000) as u32;
                Some((br, clean_mime, url.to_string()))
            })
            .collect();
        had_prog_formats = !prog_cands.is_empty();
        // Prefer standard itag 18 (lowest video overhead, full AAC audio)
        prog_cands.sort_by_key(|c| c.0);

        for (bitrate, mime_type, url) in prog_cands.into_iter().take(2) {
            if let Some((final_url, warmed_head)) = probe_and_warm_open_range(
                media_client,
                &url,
                UA_ANDROID,
                &mime_type,
                Duration::from_secs(22),
            )
            .await
            {
                return Ok(ResolvedStream {
                    url: final_url,
                    mime_type,
                    bitrate: bitrate.min(192_000).max(96_000),
                    is_hls: false,
                    quality_label: "YouTube · AAC Direct".into(),
                    user_agent: UA_ANDROID.to_string(),
                    referer: None,
                    auth_header: None,
                    provider: ProviderKind::Youtube,
                    cached_at_epoch: epoch_now(),
                    warmed_head,
                });
            }
        }
    }

    // 3. Probe top adaptive audio candidate immediately when progressive formats are absent
    // (no auth configured) so adaptive-only tracks resolve on attempt 0 instead of burning 2 wasted retries.
    let mut adaptive_probe_attempted = false;
    if !has_auth && !had_prog_formats {
        if let Some(formats) = body
            .pointer("/streamingData/adaptiveFormats")
            .and_then(|v| v.as_array())
        {
            let mut audio_cands: Vec<(u32, String, String)> = formats
                .iter()
                .filter_map(|fmt| {
                    let mime = fmt.get("mimeType").and_then(|v| v.as_str())?;
                    if !mime.starts_with("audio/") {
                        return None;
                    }
                    let url = fmt.get("url").and_then(|v| v.as_str())?;
                    if url.is_empty() {
                        return None;
                    }
                    let br = fmt.get("bitrate").and_then(|v| v.as_u64()).unwrap_or(128_000) as u32;
                    let clean_mime = mime.split(';').next().unwrap_or("audio/mp4").trim().to_string();
                    Some((br, clean_mime, url.to_string()))
                })
                .collect();
            sort_adaptive_audio_candidates(&mut audio_cands, cfg!(target_os = "macos"));
            let best_audio = audio_cands.into_iter().next();

            if let Some((bitrate, mime_type, url)) = best_audio {
                adaptive_probe_attempted = true;
                if let Some((final_url, warmed_head)) = probe_and_warm_open_range(
                    media_client,
                    &url,
                    UA_ANDROID,
                    &mime_type,
                    Duration::from_secs(6),
                )
                .await
                {
                    let kbps = (bitrate / 1000).max(96);
                    let codec_name = if mime_type.contains("webm") { "Opus" } else { "AAC" };
                    return Ok(ResolvedStream {
                        url: final_url,
                        mime_type,
                        bitrate,
                        is_hls: false,
                        quality_label: format!("YouTube · {codec_name} {kbps}k"),
                        user_agent: UA_ANDROID.to_string(),
                        referer: None,
                        auth_header: None,
                        provider: ProviderKind::Youtube,
                        cached_at_epoch: epoch_now(),
                        warmed_head,
                    });
                }
            }
        }
    }

    let _ = allow_anon_adaptive;
    // When YouTube returned valid adaptiveFormats whose tail probe failed (PO-token/session gate),
    // retrying anonymous ANDROID returns the same gate; fail fast to save ~500-900ms startup latency.
    if adaptive_probe_attempted {
        return Err(AndroidPlayerErr::HardUnplayable(
            "YouTube adaptive stream requires session/PO token".into(),
        ));
    }

    Err(AndroidPlayerErr::Retryable(
        "YouTube returned no open-range playable stream for this video ID".into(),
    ))
}

async fn try_custom_invidious(
    client: &Client,
    media_client: &Client,
    video_id: &str,
    base: &str,
) -> Result<ResolvedStream, String> {
    let clean_base = base.trim().trim_end_matches('/');
    if clean_base.is_empty() {
        return Err("No Invidious instance configured".into());
    }
    validate_public_http_url(clean_base)?;
    let url = format!("{clean_base}/api/v1/videos/{video_id}?local=true");
    let res = client
        .get(&url)
        .timeout(Duration::from_secs(8))
        .header("User-Agent", UA_WEB)
        .send()
        .await
        .map_err(|e| format!("Invidious error: {e}"))?;
    if !res.status().is_success() {
        return Err(format!("Invidious HTTP {}", res.status().as_u16()));
    }
    let body: Value = res.json().await.map_err(|e| format!("Invidious JSON: {e}"))?;
    let candidates = body
        .get("adaptiveFormats")
        .and_then(|v| v.as_array())
        .into_iter()
        .flatten()
        .chain(body.get("formatStreams").and_then(|v| v.as_array()).into_iter().flatten());

    for fmt in candidates {
        let typ = fmt.get("type").and_then(|v| v.as_str()).unwrap_or("");
        if !typ.starts_with("audio/") && !typ.starts_with("video/mp4") {
            continue;
        }
        let Some(raw_url) = fmt.get("url").and_then(|v| v.as_str()) else {
            continue;
        };
        let full_url = if raw_url.starts_with('/') {
            format!("{clean_base}{raw_url}")
        } else {
            raw_url.to_string()
        };
        if validate_public_http_url(&full_url).is_err() {
            continue;
        }
        let mime = typ.split(';').next().unwrap_or("audio/mp4").trim().to_string();
        if let Some((final_url, warmed_head)) = probe_and_warm_open_range(
            media_client,
            &full_url,
            UA_WEB,
            &mime,
            Duration::from_secs(16),
        )
        .await
        {
            return Ok(ResolvedStream {
                url: final_url,
                mime_type: mime,
                bitrate: 160_000,
                is_hls: false,
                quality_label: "YouTube · Invidious".into(),
                user_agent: UA_WEB.to_string(),
                referer: None,
                auth_header: None,
                provider: ProviderKind::Youtube,
                cached_at_epoch: epoch_now(),
                warmed_head,
            });
        }
    }
    Err("Custom Invidious instance returned no playable audio".into())
}

pub(crate) async fn resolve_audio_stream_at_endpoint_with_media(
    client: &Client,
    media_client: &Client,
    endpoint: &str,
    video_id: &str,
    accounts: &LinkedAccounts,
) -> Result<ResolvedStream, String> {
    // Up to 3 fast attempts handle intermittent bot-checks and OK-with-omitted-formats A/B responses;
    // 0 retries on permanent blocks (private/age-gated/unavailable).
    let mut last_err = format!("No unblocked YouTube stream for video {video_id}");
    for attempt in 0..3 {
        let is_final = attempt == 2;
        match try_android_player_at(client, media_client, endpoint, video_id, accounts, is_final)
            .await
        {
            Ok(stream) => return Ok(stream),
            Err(AndroidPlayerErr::HardUnplayable(msg)) => {
                last_err = msg;
                break;
            }
            Err(AndroidPlayerErr::Retryable(msg)) => {
                last_err = msg;
                if is_final {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(120)).await;
            }
        }
    }

    if !accounts.invidious_instance.trim().is_empty() {
        if let Ok(stream) =
            try_custom_invidious(client, media_client, video_id, &accounts.invidious_instance).await
        {
            return Ok(stream);
        }
    }

    Err(last_err)
}

#[cfg(test)]
pub(crate) async fn resolve_audio_stream_at_endpoint(
    client: &Client,
    endpoint: &str,
    video_id: &str,
    accounts: &LinkedAccounts,
) -> Result<ResolvedStream, String> {
    resolve_audio_stream_at_endpoint_with_media(client, client, endpoint, video_id, accounts).await
}

pub async fn resolve_audio_stream_with_media(
    client: &Client,
    media_client: &Client,
    video_id: &str,
    accounts: &LinkedAccounts,
) -> Result<ResolvedStream, String> {
    resolve_audio_stream_at_endpoint_with_media(
        client,
        media_client,
        YT_PLAYER_ENDPOINT,
        video_id,
        accounts,
    )
    .await
}

pub async fn resolve_audio_stream(
    client: &Client,
    video_id: &str,
    accounts: &LinkedAccounts,
) -> Result<ResolvedStream, String> {
    resolve_audio_stream_with_media(client, client, video_id, accounts).await
}

/// Verifies a YouTube video is public & embeddable via oEmbed and returns a loopback
/// YouTube IFrame Player fallback stream (`yt-embed:<videoId>`). Used strictly as the
/// final fallback for YouTube-exclusive tracks when all direct audio providers fail.
pub async fn resolve_embed_fallback(
    client: &Client,
    video_id: &str,
) -> Result<ResolvedStream, String> {
    let vid = video_id.trim();
    if !VIDEO_ID_RE.is_match(vid) {
        return Err("Invalid YouTube video ID for embed fallback".into());
    }
    let oembed_url = format!(
        "https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v={vid}&format=json"
    );
    let resp = client
        .get(&oembed_url)
        .timeout(Duration::from_secs(8))
        .header("User-Agent", UA_WEB)
        .send()
        .await
        .map_err(|e| format!("YouTube embed check failed: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!(
            "YouTube video is not embeddable (HTTP {})",
            resp.status().as_u16()
        ));
    }
    Ok(ResolvedStream {
        url: format!("yt-embed:{vid}"),
        mime_type: "text/html+yt-embed".to_string(),
        bitrate: 128_000,
        is_hls: false,
        quality_label: "YouTube Embed".to_string(),
        user_agent: UA_WEB.to_string(),
        referer: None,
        auth_header: None,
        provider: ProviderKind::Youtube,
        cached_at_epoch: epoch_now(),
        warmed_head: None,
    })
}
