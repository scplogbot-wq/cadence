use regex::{Regex, RegexSet};
use reqwest::Client;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::sync::LazyLock;
use std::time::Duration;

use crate::models::{FeedShelf, ImportedPlaylist, LinkedAccounts, ProviderKind, ResolvedStream, Track, YouTubeHomeFeed};
use crate::providers::{epoch_now, UA_WEB};
use crate::stream_proxy::{parse_content_range_total, validate_public_http_url, WarmedHead, WARM_HEAD_CHUNK_BYTES};

static ART_SIZE_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"=w\d+-h\d+[^&\s]*").unwrap());
// CE-23 fix: enforce domain boundary (start, scheme `://`, whitespace, or query `=`) so `evil-youtube.com` never matches.
static LIST_URL_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(?:^|://|[\s=])(?:(?:www\.|m\.|music\.)?youtube\.com|youtu\.be)/[^\s]*[?&]list=([A-Za-z0-9_-]+)").unwrap()
});
static LIST_BARE_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(PL|OLAK5uy_|RDCLAK5uy_|RDAMVM|UU)[A-Za-z0-9_-]{10,}$").unwrap());
static VIDEO_URL_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(?:^|://|[\s=])(?:(?:www\.|m\.|music\.)?youtube\.com/(?:watch\?(?:[^&\s]*&)*v=|shorts/|embed/|live/)|youtu\.be/)([A-Za-z0-9_-]{11})").unwrap()
});
static VIDEO_ID_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z0-9_-]{11}$").unwrap());

const UA_ANDROID: &str = "com.google.android.youtube/20.10.38 (Linux; U; Android 14) gzip";
const UA_IOS: &str = "com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)";
const YT_PLAYER_ENDPOINT: &str = "https://www.youtube.com/youtubei/v1/player?prettyPrint=false";

pub(crate) fn sort_adaptive_audio_candidates(cands: &mut [(u32, String, String)], prefer_mp4_aac: bool) {
    cands.sort_by(|a, b| {
        if prefer_mp4_aac {
            b.1.to_ascii_lowercase().contains("mp4").cmp(&a.1.to_ascii_lowercase().contains("mp4"))
                .then_with(|| b.0.cmp(&a.0))
        } else { b.0.cmp(&a.0) }
    });
}

fn percent_decode_url_once(input: &str) -> String {
    if !input.contains('%') { return input.to_string(); }
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = ((bytes[i + 1] as char).to_digit(16), (bytes[i + 2] as char).to_digit(16)) {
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

/// CE-19 fix: strict segment parsing (rejects malformed middle segments) + overflow-safe saturating math.
pub(crate) fn parse_duration_text(text: &str) -> u64 {
    let mut parts = [0u64; 3];
    let mut count = 0usize;
    for seg in text.trim().split(':') {
        if count >= 3 { return 0; }
        let Ok(n) = seg.trim().parse::<u64>() else { return 0; };
        parts[count] = n;
        count += 1;
    }
    match count {
        2 if parts[1] < 60 => parts[0].saturating_mul(60).saturating_add(parts[1]).saturating_mul(1000),
        3 if parts[1] < 60 && parts[2] < 60 => parts[0].saturating_mul(3600).saturating_add(parts[1].saturating_mul(60)).saturating_add(parts[2]).saturating_mul(1000),
        _ => 0,
    }
}

fn upgrade_artwork(url: &str) -> String {
    if (url.contains("googleusercontent.com") || url.contains("yt3.ggpht.com")) && ART_SIZE_RE.is_match(url) {
        ART_SIZE_RE.replace(url, "=w240-h240-l85-rj").into_owned()
    } else { url.to_string() }
}

fn extract_with_decode(re: &Regex, trimmed: &str) -> Option<String> {
    if let Some(cap) = re.captures(trimmed) { return Some(cap[1].to_string()); }
    let decoded = percent_decode_url_once(trimmed);
    if decoded != trimmed {
        if let Some(cap) = re.captures(&decoded) { return Some(cap[1].to_string()); }
    }
    None
}

pub fn extract_playlist_id(query: &str) -> Option<String> {
    let trimmed = query.trim();
    extract_with_decode(&LIST_URL_RE, trimmed)
        .or_else(|| LIST_BARE_RE.is_match(trimmed).then(|| trimmed.to_string()))
}

pub fn extract_video_id(query: &str) -> Option<String> {
    extract_with_decode(&VIDEO_URL_RE, query.trim())
}

pub(crate) fn is_dynamic_radio_playlist(list_id: &str) -> bool {
    list_id.starts_with("RD") && !list_id.starts_with("RDCLAK5uy_") && !list_id.starts_with("OLAK5uy_")
}

const MAX_JSON_WALK_DEPTH: usize = 64;

fn collect_renderers<'a>(val: &'a Value, key: &str, out: &mut Vec<&'a Value>) {
    let mut stack = vec![(val, 0usize)];
    while let Some((node, depth)) = stack.pop() {
        if depth >= MAX_JSON_WALK_DEPTH { continue; }
        match node {
            Value::Object(map) => {
                if let Some(found) = map.get(key) { out.push(found); }
                for v in map.values() { stack.push((v, depth + 1)); }
            }
            Value::Array(arr) => {
                for v in arr.iter().rev() { stack.push((v, depth + 1)); }
            }
            _ => {}
        }
    }
}

fn runs_text(val: Option<&Value>) -> String {
    val.and_then(|v| v.get("runs")).and_then(Value::as_array)
        .map(|arr| arr.iter().filter_map(|r| r.get("text").and_then(Value::as_str)).collect::<String>())
        .unwrap_or_default()
}

fn yt_client_ctx(name: &str, ver: &str) -> Value {
    json!({ "client": { "clientName": name, "clientVersion": ver, "hl": "en", "gl": "US" } })
}

async fn post_yt_json(client: &Client, url: &str, origin: Option<&str>, ua: &str, secs: u64, payload: &Value, label: &str) -> Result<Value, String> {
    let mut req = client.post(url).timeout(Duration::from_secs(secs)).header("User-Agent", ua);
    if let Some(o) = origin { req = req.header("Origin", o); }
    let res = req.json(payload).send().await.map_err(|e| format!("{label} failed: {e}"))?;
    if !res.status().is_success() { return Err(format!("{label} HTTP {}", res.status().as_u16())); }
    res.json::<Value>().await.map_err(|e| format!("{label} JSON error: {e}"))
}

const BANNED_NON_MUSIC_TERMS: &[&str] = &[
    "musik viral", "viral ala", "dracin", "lanjutan viral", "koplo", "dangdut", "organ tunggal",
    "ft. om ", "official live", "(live)", "[live]", "live session", "live performance", "live at ",
    "live concert", "karaoke", "made famous", "in the style of", "tribute", "hitmakers",
    "string quartet", "performs ", "piano version", "lullaby", "music box", "8-bit", "ringtone",
    "sped up", "speed up", "slowed", "reverb", "nightcore", "8d audio", "bass boosted", "(cover",
    "cover)", "tradução", "legendado", "sub. español", "letra español", "canção", "em português",
    "geometry dash", "gacha", "mashup", "reaction", "podcast", "interview", "vlog", "tutorial",
    "trailer", "teaser", "1 hour", "10 hours", "nonstop", "full album", "compilation", "jedag jedug",
    "dj remix", "reimagined", "backing track", "instrumental", "#shorts",
];
const BANNED_EXACT_WORDS: &[&str] = &["amv", "shorts", "promo"];
const SEARCH_SPAM_TERMS: &[&str] = &[
    "karaoke", "made famous", "in the style of", "originally performed by", "ringtone",
    "reaction", "podcast", "interview", "vlog", "tutorial", "unboxing", "trailer", "teaser",
    "10 hours", "1 hour", "gameplay", "walkthrough", "playthrough", "#shorts",
    "instrumental", "off vocal", "no vocal", "backing track", "mr removed",
    "piano version", "piano cover", "guitar cover", "violin cover", "music box",
    "slowed", "sped up", "speed up", "nightcore", "8d audio", "bass boosted", "tribute",
];

static BANNED_NON_MUSIC_SET: LazyLock<RegexSet> = LazyLock::new(|| {
    RegexSet::new(BANNED_NON_MUSIC_TERMS.iter().map(|t| regex::escape(t))).expect("banned terms set")
});
static BANNED_EXACT_SET: LazyLock<RegexSet> = LazyLock::new(|| {
    RegexSet::new(BANNED_EXACT_WORDS.iter().map(|t| regex::escape(t))).expect("banned exact set")
});
static SEARCH_SPAM_SET: LazyLock<RegexSet> = LazyLock::new(|| {
    RegexSet::new(SEARCH_SPAM_TERMS.iter().map(|t| regex::escape(t))).expect("search spam set")
});

fn extract_music_video_type(val: &Value) -> Option<&str> {
    let mut stack = vec![(val, 0usize)];
    while let Some((node, depth)) = stack.pop() {
        if depth >= MAX_JSON_WALK_DEPTH { continue; }
        match node {
            Value::Object(map) => {
                if let Some(s) = map.get("musicVideoType").and_then(Value::as_str) { return Some(s); }
                for v in map.values() { stack.push((v, depth + 1)); }
            }
            Value::Array(arr) => {
                for v in arr.iter().rev() { stack.push((v, depth + 1)); }
            }
            _ => {}
        }
    }
    None
}

fn is_view_or_meta_count(seg: &str) -> bool {
    let low = seg.trim().to_lowercase();
    [" views", " view", " plays", " play", " watching", " subscribers"].iter().any(|s| low.ends_with(s))
        || matches!(low.as_str(), "song" | "video" | "single" | "ep" | "album")
}

fn contains_term_boundary(hay: &str, term: &str) -> bool {
    if term.chars().all(|c| c.is_alphanumeric()) {
        hay.split(|c: char| !c.is_alphanumeric()).any(|w| w == term)
    } else { hay.contains(term) }
}

pub fn is_official_music_track(
    title: &str, artist: &str, album: &str, duration_ms: u64, video_type: Option<&str>, user_query: Option<&str>,
) -> bool {
    if let Some(vt) = video_type {
        if vt != "MUSIC_VIDEO_TYPE_ATV" && vt != "MUSIC_VIDEO_TYPE_OMV" { return false; }
    }
    let q_low = user_query.unwrap_or("").to_lowercase();
    if duration_ms > 0 {
        let allow_long = ["hour", "full album", "mix", "set"].iter().any(|k| q_low.contains(k));
        if duration_ms < 30_000 || (!allow_long && duration_ms > 900_000) { return false; }
    }
    let hay = format!("{title} {artist} {album}").to_lowercase();
    for idx in BANNED_NON_MUSIC_SET.matches(&hay).iter() {
        let term = BANNED_NON_MUSIC_TERMS[idx];
        if contains_term_boundary(&hay, term) {
            let core = term.trim_matches(|c: char| !c.is_alphanumeric()).trim();
            if core.is_empty() || !q_low.contains(core) { return false; }
        }
    }
    if BANNED_EXACT_SET.is_match(&hay)
        && hay.split(|c: char| !c.is_alphanumeric()).any(|w| BANNED_EXACT_WORDS.contains(&w) && !q_low.contains(w))
    {
        return false;
    }
    true
}

pub fn is_allowed_search_track(
    title: &str, artist: &str, album: &str, duration_ms: u64, video_type: Option<&str>, user_query: Option<&str>,
) -> bool {
    if video_type == Some("MUSIC_VIDEO_TYPE_PODCAST_EPISODE") { return false; }
    let q_raw = user_query.unwrap_or("");
    let q_low = q_raw.to_lowercase();
    if duration_ms > 0 {
        let allow_long = ["hour", "full album", "ost", "mix", "set", "soundtrack"].iter().any(|k| q_low.contains(k));
        if duration_ms < 10_000 || (!allow_long && duration_ms > 1_800_000) { return false; }
    }
    let hay = format!("{title} {artist} {album}").to_lowercase();
    for idx in SEARCH_SPAM_SET.matches(&hay).iter() {
        let term = SEARCH_SPAM_TERMS[idx];
        if contains_term_boundary(&hay, term) {
            let core = term.trim_matches(|c: char| !c.is_alphanumeric()).trim();
            if core.is_empty() || !q_low.contains(core) { return false; }
        }
    }
    let q_flags = crate::text_util::detect_variant_flags(q_raw);
    let cand_flags = crate::text_util::detect_variant_flags(&hay);
    let extra = cand_flags.extra_over(q_flags);
    if extra.has(crate::text_util::VariantFlags::INSTRUMENTAL) {
        return false;
    }
    true
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum MusicVideoKind {
    Atv,
    Omv,
    Ugc,
}

impl MusicVideoKind {
    pub(crate) fn as_video_type(self) -> Option<&'static str> {
        match self {
            Self::Atv => Some("MUSIC_VIDEO_TYPE_ATV"),
            Self::Omv => Some("MUSIC_VIDEO_TYPE_OMV"),
            Self::Ugc => None,
        }
    }

    pub(crate) fn tier(self) -> u8 {
        match self {
            Self::Atv => 2,
            Self::Omv => 1,
            Self::Ugc => 0,
        }
    }
}

fn yt_track(vid: String, title: String, artist: String, album: String, duration_ms: u64, artwork_url: String, music_url: bool) -> Track {
    let default_artist = if music_url { "YouTube Music" } else { "YouTube" };
    Track {
        id: format!("yt-{vid}"),
        title,
        artist: if artist.is_empty() { default_artist.into() } else { artist },
        album, duration_ms, artwork_url,
        provider: ProviderKind::Youtube,
        external_url: format!("https://{}.youtube.com/watch?v={vid}", if music_url { "music" } else { "www" }),
        source_id: vid, played_at: None, platform: None,
    }
}

fn parse_music_item_with_type(
    item: &Value, user_query: Option<&str>, strict_official: bool, allow_ugc_search: bool,
) -> Option<(Track, MusicVideoKind)> {
    let video_type = extract_music_video_type(item);
    let kind = match video_type {
        Some("MUSIC_VIDEO_TYPE_ATV") => MusicVideoKind::Atv,
        Some("MUSIC_VIDEO_TYPE_OMV") => MusicVideoKind::Omv,
        _ => MusicVideoKind::Ugc,
    };
    let video_id = item.pointer("/playlistItemData/videoId").and_then(Value::as_str)
        .or_else(|| item.pointer("/overlay/musicItemThumbnailOverlayRenderer/content/musicPlayButtonRenderer/playNavigationEndpoint/watchEndpoint/videoId").and_then(Value::as_str))
        .or_else(|| item.pointer("/flexColumns/0/musicResponsiveListItemFlexColumnRenderer/text/runs/0/navigationEndpoint/watchEndpoint/videoId").and_then(Value::as_str))?
        .to_string();
    let title = runs_text(item.pointer("/flexColumns/0/musicResponsiveListItemFlexColumnRenderer/text"));
    if title.is_empty() { return None; }

    let (mut artist, mut album, mut duration_ms) = (String::new(), String::new(), 0u64);
    if let Some(runs) = item.pointer("/flexColumns/1/musicResponsiveListItemFlexColumnRenderer/text/runs").and_then(Value::as_array) {
        let mut segments = Vec::new();
        let mut cur = String::new();
        for run in runs {
            let raw = run.get("text").and_then(Value::as_str).unwrap_or("");
            if matches!(raw.trim(), "•" | "·") {
                if !cur.trim().is_empty() { segments.push(cur.trim().to_string()); }
                cur.clear();
            } else { cur.push_str(raw); }
        }
        if !cur.trim().is_empty() { segments.push(cur.trim().to_string()); }
        let mut clean = Vec::new();
        for seg in segments {
            let t = seg.trim();
            if t.is_empty() || is_view_or_meta_count(t) { continue; }
            if t.contains(':') && t.chars().all(|c| c.is_ascii_digit() || c == ':') { duration_ms = parse_duration_text(t); }
            else { clean.push(t.to_string()); }
        }
        if let Some(a) = clean.first() { artist = crate::text_util::strip_artist_channel_suffix(a); }
        if let Some(al) = clean.get(1) { album = al.clone(); }
    }
    if duration_ms == 0 {
        duration_ms = parse_duration_text(&runs_text(item.pointer("/fixedColumns/0/musicResponsiveListItemFixedColumnRenderer/text")));
    }
    if strict_official && !is_official_music_track(&title, &artist, &album, duration_ms, video_type, user_query) { return None; }
    if !strict_official && allow_ugc_search && !is_allowed_search_track(&title, &artist, &album, duration_ms, video_type, user_query) { return None; }
    let art = item.pointer("/thumbnail/musicThumbnailRenderer/thumbnail/thumbnails").and_then(Value::as_array)
        .and_then(|a| a.last()).and_then(|t| t.get("url")).and_then(Value::as_str).unwrap_or("");
    Some((yt_track(video_id, title, artist, album, duration_ms, upgrade_artwork(art), true), kind))
}

pub(crate) struct PreparedQuery {
    q_fold: String,
    q_flags: crate::text_util::VariantFlags,
    check_toks: Vec<(String, usize)>,
}

impl PreparedQuery {
    pub(crate) fn new(query: &str) -> Self {
        let q_fold = crate::text_util::fold_diacritics_lower(query.trim());
        let q_flags = crate::text_util::detect_variant_flags(query);
        let all_toks: Vec<(String, usize)> = q_fold
            .split(|c: char| !c.is_alphanumeric())
            .filter(|w| !w.is_empty())
            .map(|w| (w.to_string(), w.chars().count()))
            .collect();
        let sig: Vec<(String, usize)> = all_toks.iter().filter(|(_, len)| *len >= 2).cloned().collect();
        let check_toks = if sig.is_empty() { all_toks } else { sig };
        Self { q_fold, q_flags, check_toks }
    }
}

pub(crate) fn query_relevance_score_prepared(pq: &PreparedQuery, track: &Track) -> i32 {
    if pq.check_toks.is_empty() { return 0; }
    let hay = crate::text_util::fold_diacritics_lower(&format!("{} {} {}", track.title, track.artist, track.album));
    let t_fold = crate::text_util::fold_diacritics_lower(&track.title);
    let hay_toks: Vec<&str> = hay.split(|c: char| !c.is_alphanumeric()).filter(|w| !w.is_empty()).collect();
    let mut score = if t_fold == pq.q_fold {
        120
    } else if crate::text_util::contains_whole_phrase(&t_fold, &pq.q_fold)
        || crate::text_util::contains_whole_phrase(&hay, &pq.q_fold)
    {
        75
    } else {
        0
    };
    let mut matched = 0usize;
    for (qt, q_char_len) in &pq.check_toks {
        let qts = qt.as_str();
        if hay_toks.iter().any(|&ht| ht == qts) { matched += 1; score += 22; }
        else if *q_char_len >= 5 && hay.contains(qts) { matched += 1; score += 10; }
    }
    let ratio = (matched * 100) / pq.check_toks.len().max(1);
    score += if ratio == 100 { 55 } else if ratio >= 75 { 30 } else if ratio >= 50 { 12 } else if matched == 0 { -40 } else { 0 };
    // Demote unrequested instrumental / cover / slowed / remix / live variants in search rankings.
    let cand_flags = crate::text_util::detect_variant_flags(&hay);
    let extra = cand_flags.extra_over(pq.q_flags);
    if extra.has(crate::text_util::VariantFlags::INSTRUMENTAL) { score -= 120; }
    if extra.has(crate::text_util::VariantFlags::COVER) { score -= 75; }
    if extra.has(crate::text_util::VariantFlags::TEMPO) { score -= 70; }
    if extra.has(crate::text_util::VariantFlags::LIVE | crate::text_util::VariantFlags::ACOUSTIC | crate::text_util::VariantFlags::REMIX) {
        score -= 40;
    }
    score
}

#[cfg(test)]
pub(crate) fn query_relevance_score(query: &str, track: &Track) -> i32 {
    query_relevance_score_prepared(&PreparedQuery::new(query), track)
}

async fn query_ytm_search_raw(client: &Client, query: &str, params: &str) -> Result<Value, String> {
    let payload = json!({ "context": yt_client_ctx("WEB_REMIX", "1.20250501.01.00"), "query": query, "params": params });
    post_yt_json(client, "https://music.youtube.com/youtubei/v1/search?prettyPrint=false", Some("https://music.youtube.com"), UA_WEB, 16, &payload, "YouTube search").await
}

async fn search_official_songs(client: &Client, query: &str, limit: usize) -> Result<Vec<Track>, String> {
    let body = query_ytm_search_raw(client, query, "EgWKAQIIAWoKEAkQBRAKEAMQBA==").await?;
    let mut raw = Vec::new();
    collect_renderers(&body, "musicResponsiveListItemRenderer", &mut raw);
    let (mut seen_ids, mut seen_sig) = (HashSet::new(), HashSet::new());
    Ok(raw.iter().filter_map(|i| parse_music_item_with_type(i, Some(query), true, false).map(|(t, _)| t))
        .filter(|t| seen_ids.insert(t.source_id.clone()) && seen_sig.insert(format!("{}|{}", t.title.to_lowercase().trim(), t.artist.to_lowercase().trim())))
        .take(limit).collect())
}

pub(crate) async fn search_songs_with_tiers(client: &Client, query: &str, limit: usize) -> Result<Vec<(Track, u8)>, String> {
    let vid_opt = extract_video_id(query);
    if let Some(list_id) = extract_playlist_id(query) {
        if !(is_dynamic_radio_playlist(&list_id) && vid_opt.is_some()) {
            match fetch_playlist(client, &list_id, limit.max(50)).await {
                Ok(t) if !t.is_empty() => return Ok(t.into_iter().map(|tr| (tr, 1)).collect()),
                _ if vid_opt.is_some() => {}
                Err(e) => return Err(e),
                Ok(_) => return Err("No playable tracks found in that YouTube playlist.".into()),
            }
        }
    }
    if let Some(vid) = vid_opt {
        if let Ok(t) = fetch_single_video_meta(client, &vid).await { return Ok(vec![(t, 1)]); }
    }
    let (songs_res, videos_res) = tokio::join!(
        query_ytm_search_raw(client, query, "EgWKAQIIAWoKEAkQBRAKEAMQBA=="),
        query_ytm_search_raw(client, query, "EgWKAQIQAWoKEAkQBRAKEAMQBA=="),
    );
    let pq = PreparedQuery::new(query);
    let mut scored: Vec<(i32, u8, usize, Track)> = Vec::new();
    let mut seen_ids: HashSet<String> = HashSet::new();
    let mut seen_sig: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
    fn push_scored(
        pq: &PreparedQuery,
        scored: &mut Vec<(i32, u8, usize, Track)>,
        seen_ids: &mut HashSet<String>,
        seen_sig: &mut std::collections::HashMap<String, usize>,
        track: Track,
        tier: u8,
        official_bonus: i32,
    ) {
        if !seen_ids.insert(track.source_id.clone()) {
            return;
        }
        let sig = format!(
            "{}|{}",
            crate::text_util::clean_title(&track.title).to_lowercase().trim(),
            track.artist.to_lowercase().trim()
        );
        let rel = query_relevance_score_prepared(pq, &track);
        let bonus = if rel >= 40 { official_bonus } else { official_bonus / 3 };
        let total = rel + bonus;
        if let Some(&existing_idx) = seen_sig.get(&sig) {
            let (cur_score, cur_tier, cur_ord, _) = &scored[existing_idx];
            // Prefer studio ATV audio over OMV/UGC even if OMV appeared first.
            if tier > *cur_tier || (tier == *cur_tier && total > *cur_score) {
                let ord = *cur_ord;
                scored[existing_idx] = (total, tier, ord, track);
            }
            return;
        }
        let idx = scored.len();
        seen_sig.insert(sig, idx);
        scored.push((total, tier, idx, track));
    }
    for (res, is_song_tab) in [(&songs_res, true), (&videos_res, false)] {
        if let Ok(body) = res {
            let mut raw = Vec::new();
            collect_renderers(body, "musicResponsiveListItemRenderer", &mut raw);
            for item in raw {
                if let Some((t, kind)) = parse_music_item_with_type(item, Some(query), false, true) {
                    let is_official = is_official_music_track(
                        &t.title,
                        &t.artist,
                        &t.album,
                        t.duration_ms,
                        kind.as_video_type(),
                        Some(query),
                    );
                    let bonus = match (is_song_tab, kind, is_official) {
                        (true, MusicVideoKind::Atv, true) => 30,
                        (true, MusicVideoKind::Atv, false) => 16,
                        (true, MusicVideoKind::Omv, true) => 14,
                        (true, _, _) => 6,
                        (false, MusicVideoKind::Atv, true) => 22,
                        (false, MusicVideoKind::Omv, true) => 10,
                        (false, _, _) => 2,
                    };
                    push_scored(&pq, &mut scored, &mut seen_ids, &mut seen_sig, t, kind.tier(), bonus);
                }
            }
        }
    }
    if scored.iter().filter(|(s, _, _, _)| *s >= 55).count() < 2 {
        if let Ok(web) = search_web_videos(client, query, limit.max(8)).await {
            for t in web { push_scored(&pq, &mut scored, &mut seen_ids, &mut seen_sig, t, 0, 0); }
        }
    }
    if scored.is_empty() {
        return Ok(search_web_videos(client, query, limit).await?.into_iter().map(|t| (t, 0)).collect());
    }
    scored.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)).then_with(|| a.2.cmp(&b.2)));
    Ok(scored.into_iter().take(limit).map(|(_, tier, _, t)| (t, tier)).collect())
}

pub async fn search_songs(client: &Client, query: &str, limit: usize) -> Result<Vec<Track>, String> {
    Ok(search_songs_with_tiers(client, query, limit).await?.into_iter().map(|(t, _)| t).collect())
}

pub async fn search_web_videos_with_topic(client: &Client, query: &str, limit: usize) -> Result<Vec<(Track, bool)>, String> {
    let payload = json!({ "context": yt_client_ctx("WEB", "2.20250101.00.00"), "query": query });
    let body = post_yt_json(client, "https://www.youtube.com/youtubei/v1/search?prettyPrint=false", None, UA_WEB, 20, &payload, "YouTube web search").await?;
    let mut renderers = Vec::new();
    collect_renderers(&body, "videoRenderer", &mut renderers);
    let q_low = query.to_ascii_lowercase();
    let allow_live_zero = ["live", "radio", "24/7", "stream"].iter().any(|k| q_low.contains(k));
    let (mut seen, mut out) = (HashSet::new(), Vec::new());
    for vr in renderers {
        let Some(vid) = vr.get("videoId").and_then(Value::as_str) else { continue; };
        if !seen.insert(vid.to_string()) { continue; }
        let title = runs_text(vr.get("title"));
        if title.is_empty() { continue; }
        let raw_owner = runs_text(vr.get("ownerText"));
        let owner_low = raw_owner.trim().to_ascii_lowercase();
        let is_topic = owner_low.ends_with(" - topic") || owner_low.ends_with(" – topic") || owner_low.ends_with(" — topic");
        let artist = crate::text_util::strip_artist_channel_suffix(&raw_owner);
        let dur = parse_duration_text(vr.pointer("/lengthText/simpleText").and_then(Value::as_str).unwrap_or(""));
        if dur == 0 && !allow_live_zero { continue; }
        if !is_allowed_search_track(&title, &artist, "", dur, None, Some(query)) { continue; }
        let art = vr.pointer("/thumbnail/thumbnails").and_then(Value::as_array).and_then(|a| a.last())
            .and_then(|t| t.get("url")).and_then(Value::as_str).unwrap_or("").to_string();
        out.push((yt_track(vid.into(), title, artist, String::new(), dur, art, false), is_topic));
        if out.len() >= limit { break; }
    }
    Ok(out)
}

pub async fn search_web_videos(client: &Client, query: &str, limit: usize) -> Result<Vec<Track>, String> {
    Ok(search_web_videos_with_topic(client, query, limit).await?.into_iter().map(|(t, _)| t).collect())
}

pub async fn fetch_home_feed(client: &Client) -> Result<YouTubeHomeFeed, String> {
    let (a, b, c) = tokio::join!(
        search_official_songs(client, "The Weeknd SZA Bruno Mars", 6),
        search_official_songs(client, "Daft Punk Tame Impala Frank Ocean", 6),
        search_official_songs(client, "Maroon 5 Coldplay Fleetwood Mac", 6),
    );
    let shelves = [
        ("Official Pop & R&B Releases", a),
        ("Indie & Electronic Essentials", b),
        ("Modern Classics & Official Tracks", c),
    ].into_iter().filter_map(|(title, res)| {
        res.ok().filter(|t| !t.is_empty()).map(|tracks| FeedShelf { title: title.into(), tracks })
    }).collect();
    Ok(YouTubeHomeFeed { shelves })
}

pub async fn fetch_up_next(client: &Client, video_id: &str, limit: usize) -> Result<Vec<Track>, String> {
    let payload = json!({ "videoId": video_id, "playlistId": format!("RDAMVM{video_id}"), "isAudioOnly": true, "context": yt_client_ctx("WEB_REMIX", "1.20250101.01.00") });
    let body = post_yt_json(client, "https://music.youtube.com/youtubei/v1/next?prettyPrint=false", Some("https://music.youtube.com"), UA_WEB, 14, &payload, "YouTube Up Next").await?;
    let mut items = Vec::new();
    collect_renderers(&body, "playlistPanelVideoRenderer", &mut items);
    let mut seen = HashSet::from([video_id.to_string()]);
    let mut out = Vec::new();
    for pv in items {
        let Some(vid) = pv.get("videoId").and_then(Value::as_str) else { continue; };
        if !seen.insert(vid.to_string()) { continue; }
        let title = runs_text(pv.get("title"));
        if title.is_empty() { continue; }
        let a_raw = runs_text(pv.get("longBylineText"));
        let artist = crate::text_util::strip_artist_channel_suffix(a_raw.split('•').next().unwrap_or(&a_raw).trim());
        let dur = parse_duration_text(&runs_text(pv.get("lengthText")));
        if !is_official_music_track(&title, &artist, "", dur, extract_music_video_type(pv), None) { continue; }
        let art = pv.pointer("/thumbnail/thumbnails").and_then(Value::as_array).and_then(|a| a.last())
            .and_then(|t| t.get("url")).and_then(Value::as_str).unwrap_or("");
        out.push(yt_track(vid.into(), title, artist, String::new(), dur, upgrade_artwork(art), true));
        if out.len() >= limit { break; }
    }
    Ok(out)
}

pub async fn import_playlist(client: &Client, url_or_id: &str, limit: usize) -> Result<ImportedPlaylist, String> {
    let list_id = extract_playlist_id(url_or_id)
        .ok_or_else(|| "Not a valid YouTube / YouTube Music playlist URL or ID".to_string())?;
    let ytm_payload = json!({ "context": yt_client_ctx("WEB_REMIX", "1.20250101.01.00"), "browseId": format!("VL{list_id}") });
    if let Ok(body) = post_yt_json(client, "https://music.youtube.com/youtubei/v1/browse?prettyPrint=false", Some("https://music.youtube.com"), UA_WEB, 14, &ytm_payload, "YTM browse").await {
        let mut raw = Vec::new();
        collect_renderers(&body, "musicResponsiveListItemRenderer", &mut raw);
        let mut seen = HashSet::new();
        let tracks: Vec<Track> = raw.into_iter().filter_map(|i| parse_music_item_with_type(i, None, false, false).map(|(t, _)| t))
            .filter(|t| seen.insert(t.source_id.clone())).take(limit).collect();
        if !tracks.is_empty() {
            let mut h = Vec::new();
            collect_renderers(&body, "musicResponsiveHeaderRenderer", &mut h);
            if h.is_empty() { collect_renderers(&body, "musicDetailHeaderRenderer", &mut h); }
            let title = h.first().map(|x| runs_text(x.get("title"))).unwrap_or_default();
            let art = tracks[0].artwork_url.clone();
            return Ok(ImportedPlaylist {
                name: if title.is_empty() { format!("YouTube Music Playlist ({})", tracks.len()) } else { title },
                source: "YouTube Music".into(), artwork_url: art, tracks,
            });
        }
    }
    let (pl_title, tracks) = fetch_playlist_with_title(client, &list_id, limit).await?;
    if tracks.is_empty() { return Err("No playable tracks found in that YouTube playlist.".into()); }
    let art = tracks[0].artwork_url.clone();
    Ok(ImportedPlaylist {
        name: if pl_title.is_empty() { format!("YouTube Playlist ({})", tracks.len()) } else { pl_title },
        source: "YouTube".into(), artwork_url: art, tracks,
    })
}

pub async fn fetch_playlist(client: &Client, list_id: &str, limit: usize) -> Result<Vec<Track>, String> {
    Ok(fetch_playlist_with_title(client, list_id, limit).await?.1)
}

async fn fetch_playlist_with_title(client: &Client, list_id: &str, limit: usize) -> Result<(String, Vec<Track>), String> {
    let payload = json!({ "context": yt_client_ctx("WEB", "2.20250101.00.00"), "browseId": format!("VL{list_id}") });
    let body = post_yt_json(client, "https://www.youtube.com/youtubei/v1/browse?prettyPrint=false", None, UA_WEB, 14, &payload, "YouTube playlist").await?;
    let pl_title = body.pointer("/metadata/playlistMetadataRenderer/title").and_then(Value::as_str).map(|s| s.trim().to_string()).unwrap_or_default();
    let mut renderers = Vec::new();
    collect_renderers(&body, "playlistVideoRenderer", &mut renderers);
    let (mut seen, mut out) = (HashSet::new(), Vec::new());
    for pv in renderers {
        let Some(vid) = pv.get("videoId").and_then(Value::as_str) else { continue; };
        if !seen.insert(vid.to_string()) { continue; }
        let title = runs_text(pv.get("title"));
        if title.is_empty() { continue; }
        let dur_ms = pv.get("lengthSeconds").and_then(Value::as_str).and_then(|s| s.parse::<u64>().ok()).unwrap_or(0).saturating_mul(1000);
        let art = pv.pointer("/thumbnail/thumbnails").and_then(Value::as_array).and_then(|a| a.last())
            .and_then(|t| t.get("url")).and_then(Value::as_str).unwrap_or("").to_string();
        let artist = crate::text_util::strip_artist_channel_suffix(&runs_text(pv.get("shortBylineText")));
        out.push(yt_track(vid.into(), title, artist, String::new(), dur_ms, art, false));
        if out.len() >= limit { break; }
    }
    Ok((pl_title, out))
}

pub async fn fetch_single_video_meta(client: &Client, video_id: &str) -> Result<Track, String> {
    let mut set: tokio::task::JoinSet<Option<Track>> = tokio::task::JoinSet::new();
    for (cname, cver, ua) in [
        ("IOS", "20.10.4", UA_IOS),
        ("ANDROID", "20.10.38", UA_ANDROID),
        ("WEB", "2.20250101.00.00", UA_WEB),
    ] {
        let c = client.clone();
        let vid = video_id.to_string();
        set.spawn(async move {
            let body_req = json!({ "videoId": vid, "context": yt_client_ctx(cname, cver) });
            let body = post_yt_json(&c, YT_PLAYER_ENDPOINT, None, ua, 10, &body_req, "YouTube meta").await.ok()?;
            let vd = body.get("videoDetails")?;
            let title = vd.get("title").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty())?.to_string();
            let artist = crate::text_util::strip_artist_channel_suffix(vd.get("author").and_then(Value::as_str).unwrap_or("YouTube"));
            let dur_ms = vd.get("lengthSeconds").and_then(Value::as_str).and_then(|s| s.parse::<u64>().ok()).unwrap_or(0).saturating_mul(1000);
            let art = vd.pointer("/thumbnail/thumbnails").and_then(Value::as_array).and_then(|a| a.last())
                .and_then(|t| t.get("url")).and_then(Value::as_str).unwrap_or("").to_string();
            Some(yt_track(vid, title, artist, String::new(), dur_ms, art, false))
        });
    }
    while let Some(joined) = set.join_next().await {
        if let Ok(Some(track)) = joined {
            set.abort_all();
            return Ok(track);
        }
    }

    // Resilient oEmbed fallback when Innertube player endpoints are throttled or updated
    let oembed_url = format!("https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v={video_id}&format=json");
    let resp = client.get(&oembed_url).timeout(Duration::from_secs(10)).header("User-Agent", UA_WEB)
        .send().await.map_err(|e| format!("YouTube metadata lookup failed: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("YouTube video metadata unavailable (HTTP {})", resp.status().as_u16()));
    }
    let o: Value = resp.json().await.map_err(|e| format!("YouTube oEmbed JSON error: {e}"))?;
    let title = o.get("title").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty())
        .ok_or_else(|| "Missing title in YouTube metadata".to_string())?.to_string();
    let artist = crate::text_util::strip_artist_channel_suffix(o.get("author_name").and_then(Value::as_str).unwrap_or("YouTube"));
    let art = o.get("thumbnail_url").and_then(Value::as_str).unwrap_or("").to_string();
    Ok(yt_track(video_id.into(), title, artist, String::new(), 0, art, false))
}

enum AndroidPlayerErr { HardUnplayable(String), Retryable(String) }

pub(crate) fn is_hard_unplayable_response(status: &str, reason: &str) -> bool {
    if status == "LOGIN_REQUIRED" {
        let r = reason.to_ascii_lowercase();
        return !(r.contains("not a bot") || (r.contains("confirm you") && !r.contains("age")));
    }
    matches!(status, "UNPLAYABLE" | "ERROR" | "CONTENT_CHECK_REQUIRED" | "AGE_CHECK_REQUIRED")
}

pub(crate) async fn probe_and_warm_open_range(
    media_client: &Client, url: &str, user_agent: &str, fallback_mime: &str, header_timeout: Duration,
) -> Option<(String, Option<WarmedHead>)> {
    let range_hdr = format!("bytes=0-{}", WARM_HEAD_CHUNK_BYTES.saturating_sub(1));
    let mut resp = tokio::time::timeout(
        header_timeout,
        media_client.get(url).header("User-Agent", user_agent).header("Range", range_hdr).send(),
    ).await.ok()?.ok()?;
    let final_url = resp.url().to_string();
    validate_public_http_url(&final_url).ok()?;
    #[cfg(not(test))]
    if !crate::stream_proxy::is_response_public_ip(&resp) { return None; }
    let code = resp.status().as_u16();
    if code != 200 && code != 206 { return None; }
    let raw_ct = resp.headers().get("content-type").and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
    let ct_low = raw_ct.to_ascii_lowercase();
    if ct_low.starts_with("text/") || ct_low.starts_with("application/json") { return None; }
    let content_type = if !raw_ct.is_empty() && !ct_low.starts_with("application/octet-stream") { raw_ct } else { fallback_mime.to_string() };
    let total_len = if code == 206 {
        resp.headers().get("content-range").and_then(|v| v.to_str().ok()).and_then(parse_content_range_total)
    } else {
        resp.headers().get("content-length").and_then(|v| v.to_str().ok()).and_then(|s| s.parse::<u64>().ok())
    };
    let overlap_tail_total = (code == 206).then(|| total_len.filter(|&t| t > WARM_HEAD_CHUNK_BYTES as u64)).flatten();
    let tail_fut = async {
        let Some(total) = overlap_tail_total else { return Some(true); };
        let tail_resp = tokio::time::timeout(
            header_timeout.min(Duration::from_secs(5)),
            media_client.get(&final_url).header("User-Agent", user_agent).header("Range", format!("bytes={}-", total - 1)).send(),
        ).await.ok()?.ok()?;
        #[cfg(not(test))]
        if !crate::stream_proxy::is_response_public_ip(&tail_resp) { return Some(false); }
        #[cfg(test)]
        if validate_public_http_url(tail_resp.url().as_str()).is_err() { return Some(false); }
        let tc = tail_resp.status().as_u16();
        let tct = tail_resp.headers().get("content-type").and_then(|v| v.to_str().ok()).unwrap_or("").to_ascii_lowercase();
        Some((tc == 200 || tc == 206) && !tct.starts_with("text/") && !tct.starts_with("application/json"))
    };
    let head_fut = async {
        let mut buf = Vec::with_capacity(WARM_HEAD_CHUNK_BYTES);
        let mut hit_eof = false;
        let dl = tokio::time::Instant::now() + Duration::from_secs(4);
        while buf.len() < WARM_HEAD_CHUNK_BYTES {
            let Some(rem) = dl.checked_duration_since(tokio::time::Instant::now()).filter(|d| !d.is_zero()) else { break; };
            match tokio::time::timeout(rem, resp.chunk()).await {
                Ok(Ok(Some(chunk))) => {
                    let take = chunk.len().min(WARM_HEAD_CHUNK_BYTES - buf.len());
                    buf.extend_from_slice(&chunk[..take]);
                }
                Ok(Ok(None)) => { hit_eof = true; break; }
                _ => break,
            }
        }
        (buf, hit_eof)
    };
    let ((buf, hit_eof), tail_ok_opt) = tokio::join!(head_fut, tail_fut);
    if buf.is_empty() { return None; }
    let head = String::from_utf8_lossy(&buf[..buf.len().min(256)]).trim_start().to_ascii_lowercase();
    if head.starts_with("<!doctype") || head.starts_with("<html") { return None; }
    let final_total = total_len.or((code == 200 && hit_eof).then_some(buf.len() as u64));

    if overlap_tail_total.is_some() {
        if tail_ok_opt != Some(true) { return None; }
    } else if code == 206 {
        if let Some(total) = final_total.filter(|&t| t > buf.len() as u64) {
            let tail_resp = tokio::time::timeout(
                header_timeout.min(Duration::from_secs(5)),
                media_client.get(&final_url).header("User-Agent", user_agent).header("Range", format!("bytes={}-", total - 1)).send(),
            ).await.ok()?.ok()?;
            #[cfg(not(test))]
            if !crate::stream_proxy::is_response_public_ip(&tail_resp) { return None; }
            #[cfg(test)]
            if validate_public_http_url(tail_resp.url().as_str()).is_err() { return None; }
            let tc = tail_resp.status().as_u16();
            let tct = tail_resp.headers().get("content-type").and_then(|v| v.to_str().ok()).unwrap_or("").to_ascii_lowercase();
            if (tc != 200 && tc != 206) || tct.starts_with("text/") || tct.starts_with("application/json") { return None; }
        }
    }
    let warmed = final_total.filter(|&t| (hit_eof || buf.len() >= 1024) && t >= buf.len() as u64).map(|total| WarmedHead {
        url: final_url.clone(), content_type, bytes: buf, total_len: Some(total), cached_at_secs: epoch_now(),
    });
    Some((final_url, warmed))
}

fn collect_adaptive_audio(body: &Value) -> Vec<(u32, String, String)> {
    let mut cands: Vec<(u32, String, String)> = body.pointer("/streamingData/adaptiveFormats").and_then(Value::as_array)
        .map(|arr| arr.iter().filter_map(|fmt| {
            let mime = fmt.get("mimeType").and_then(Value::as_str).filter(|m| m.starts_with("audio/"))?;
            let url = fmt.get("url").and_then(Value::as_str).filter(|u| !u.is_empty())?;
            let br = fmt.get("bitrate").and_then(Value::as_u64).unwrap_or(128_000) as u32;
            Some((br, mime.split(';').next().unwrap_or("audio/mp4").trim().to_string(), url.to_string()))
        }).collect()).unwrap_or_default();
    sort_adaptive_audio_candidates(&mut cands, cfg!(target_os = "macos"));
    cands
}

fn yt_resolved(url: String, mime_type: String, bitrate: u32, quality_label: String, ua: &str, warmed_head: Option<WarmedHead>) -> ResolvedStream {
    ResolvedStream {
        url, mime_type, bitrate, is_hls: false, quality_label, user_agent: ua.into(),
        referer: None, auth_header: None, provider: ProviderKind::Youtube, cached_at_epoch: epoch_now(), warmed_head,
    }
}

async fn try_android_player_at(
    client: &Client, media_client: &Client, endpoint: &str, video_id: &str, accounts: &LinkedAccounts,
) -> Result<ResolvedStream, AndroidPlayerErr> {
    let mut payload = json!({
        "videoId": video_id,
        "context": { "client": { "clientName": "ANDROID", "clientVersion": "20.10.38", "androidSdkVersion": 34, "hl": "en", "gl": "US" } },
        "contentCheckOk": true, "racyCheckOk": true
    });
    let po = accounts.youtube_po_token.trim();
    let ck: String = accounts.youtube_cookie.trim().chars().filter(|c| c.is_ascii() && !c.is_ascii_control()).collect();
    let has_auth = !po.is_empty() || !ck.is_empty();
    if !po.is_empty() { payload["serviceIntegrityDimensions"] = json!({ "poToken": po }); }
    let mut req = client.post(endpoint).timeout(Duration::from_secs(18)).header("User-Agent", UA_ANDROID);
    if !ck.is_empty() { req = req.header("Cookie", ck.as_str()); }
    let resp = req.json(&payload).send().await.map_err(|e| AndroidPlayerErr::Retryable(format!("YouTube ANDROID request failed: {e}")))?;
    if !resp.status().is_success() { return Err(AndroidPlayerErr::Retryable(format!("YouTube ANDROID HTTP {}", resp.status().as_u16()))); }
    let body: Value = resp.json().await.map_err(|e| AndroidPlayerErr::Retryable(format!("YouTube ANDROID JSON invalid: {e}")))?;
    let status = body.pointer("/playabilityStatus/status").and_then(Value::as_str).unwrap_or("UNKNOWN");
    if status != "OK" {
        let reason = body.pointer("/playabilityStatus/reason").and_then(Value::as_str).unwrap_or(status);
        let msg = format!("YouTube ANDROID: {reason}");
        return Err(if is_hard_unplayable_response(status, reason) { AndroidPlayerErr::HardUnplayable(msg) } else { AndroidPlayerErr::Retryable(msg) });
    }

    if has_auth {
        for (br, mime, url) in collect_adaptive_audio(&body).into_iter().take(2) {
            if let Some((fu, wh)) = probe_and_warm_open_range(media_client, &url, UA_ANDROID, &mime, Duration::from_secs(22)).await {
                let codec = if mime.contains("webm") { "Opus" } else { "AAC" };
                return Ok(yt_resolved(fu, mime, br, format!("YouTube · {codec} {}k", (br / 1000).max(96)), UA_ANDROID, wh));
            }
        }
    }

    if let Some(progs) = body.pointer("/streamingData/formats").and_then(Value::as_array) {
        let mut cands: Vec<(u32, String, String)> = progs.iter().filter_map(|fmt| {
            let url = fmt.get("url").and_then(Value::as_str).filter(|u| !u.is_empty())?;
            let mime = fmt.get("mimeType").and_then(Value::as_str).unwrap_or("video/mp4").split(';').next().unwrap_or("video/mp4").trim().to_string();
            Some((fmt.get("bitrate").and_then(Value::as_u64).unwrap_or(128_000) as u32, mime, url.to_string()))
        }).collect();
        cands.sort_by(|a, b| b.0.cmp(&a.0));
        for (br, mime, url) in cands.into_iter().take(2) {
            if let Some((fu, wh)) = probe_and_warm_open_range(media_client, &url, UA_ANDROID, &mime, Duration::from_secs(22)).await {
                return Ok(yt_resolved(fu, mime, br.clamp(96_000, 192_000), "YouTube · AAC Direct".into(), UA_ANDROID, wh));
            }
        }
    }

    if !has_auth {
        if let Some((br, mime, url)) = collect_adaptive_audio(&body).into_iter().next() {
            if let Some((fu, wh)) = probe_and_warm_open_range(media_client, &url, UA_ANDROID, &mime, Duration::from_secs(6)).await {
                let codec = if mime.contains("webm") { "Opus" } else { "AAC" };
                return Ok(yt_resolved(fu, mime, br, format!("YouTube · {codec} {}k", (br / 1000).max(96)), UA_ANDROID, wh));
            }
            return Err(AndroidPlayerErr::HardUnplayable("YouTube adaptive stream requires session/PO token".into()));
        }
    }
    Err(AndroidPlayerErr::Retryable("YouTube returned no open-range playable stream for this video ID".into()))
}

async fn try_custom_invidious(client: &Client, media_client: &Client, video_id: &str, base: &str) -> Result<ResolvedStream, String> {
    let vid = video_id.trim();
    if !VIDEO_ID_RE.is_match(vid) { return Err("Invalid YouTube video ID".into()); }
    let clean = base.trim().trim_end_matches('/');
    if clean.is_empty() { return Err("No Invidious instance configured".into()); }
    crate::stream_proxy::validate_public_http_url_dns(clean).await?;
    let res = client.get(format!("{clean}/api/v1/videos/{vid}?local=true")).timeout(Duration::from_secs(8))
        .header("User-Agent", UA_WEB).send().await.map_err(|e| format!("Invidious error: {e}"))?;
    if !res.status().is_success() { return Err(format!("Invidious HTTP {}", res.status().as_u16())); }
    let body: Value = res.json().await.map_err(|e| format!("Invidious JSON: {e}"))?;
    let cands = body.get("adaptiveFormats").and_then(Value::as_array).into_iter().flatten()
        .chain(body.get("formatStreams").and_then(Value::as_array).into_iter().flatten());
    for fmt in cands {
        let typ = fmt.get("type").and_then(Value::as_str).unwrap_or("");
        if !typ.starts_with("audio/") && !typ.starts_with("video/mp4") { continue; }
        let Some(raw) = fmt.get("url").and_then(Value::as_str) else { continue; };
        let full = if raw.starts_with('/') { format!("{clean}{raw}") } else { raw.to_string() };
        if crate::stream_proxy::validate_public_http_url_dns(&full).await.is_err() { continue; }
        let mime = typ.split(';').next().unwrap_or("audio/mp4").trim().to_string();
        if let Some((fu, wh)) = probe_and_warm_open_range(media_client, &full, UA_WEB, &mime, Duration::from_secs(16)).await {
            return Ok(yt_resolved(fu, mime, 160_000, "YouTube · Invidious".into(), UA_WEB, wh));
        }
    }
    Err("Custom Invidious instance returned no playable audio".into())
}

pub(crate) async fn resolve_audio_stream_at_endpoint_with_media(
    client: &Client, media_client: &Client, endpoint: &str, video_id: &str, accounts: &LinkedAccounts,
) -> Result<ResolvedStream, String> {
    let mut last_err = format!("No unblocked YouTube stream for video {video_id}");
    for attempt in 0..3 {
        match try_android_player_at(client, media_client, endpoint, video_id, accounts).await {
            Ok(s) => return Ok(s),
            Err(AndroidPlayerErr::HardUnplayable(m)) => { last_err = m; break; }
            Err(AndroidPlayerErr::Retryable(m)) => {
                last_err = m;
                if attempt < 2 { tokio::time::sleep(Duration::from_millis(120)).await; }
            }
        }
    }
    if !accounts.invidious_instance.trim().is_empty() {
        if let Ok(s) = try_custom_invidious(client, media_client, video_id, &accounts.invidious_instance).await { return Ok(s); }
    }
    Err(last_err)
}

#[cfg(test)]
pub(crate) async fn resolve_audio_stream_at_endpoint(client: &Client, endpoint: &str, video_id: &str, accounts: &LinkedAccounts) -> Result<ResolvedStream, String> {
    resolve_audio_stream_at_endpoint_with_media(client, client, endpoint, video_id, accounts).await
}

pub async fn resolve_audio_stream_with_media(client: &Client, media_client: &Client, video_id: &str, accounts: &LinkedAccounts) -> Result<ResolvedStream, String> {
    resolve_audio_stream_at_endpoint_with_media(client, media_client, YT_PLAYER_ENDPOINT, video_id, accounts).await
}

pub async fn resolve_audio_stream(client: &Client, video_id: &str, accounts: &LinkedAccounts) -> Result<ResolvedStream, String> {
    resolve_audio_stream_with_media(client, client, video_id, accounts).await
}

pub async fn resolve_embed_fallback(client: &Client, video_id: &str) -> Result<ResolvedStream, String> {
    let vid = video_id.trim();
    if !VIDEO_ID_RE.is_match(vid) { return Err("Invalid YouTube video ID for embed fallback".into()); }
    let url = format!("https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v={vid}&format=json");
    let resp = client.get(&url).timeout(Duration::from_secs(8)).header("User-Agent", UA_WEB)
        .send().await.map_err(|e| format!("YouTube embed check failed: {e}"))?;
    if !resp.status().is_success() { return Err(format!("YouTube video is not embeddable (HTTP {})", resp.status().as_u16())); }
    Ok(yt_resolved(format!("yt-embed:{vid}"), "text/html+yt-embed".into(), 128_000, "YouTube Embed".into(), UA_WEB, None))
}
