use regex::{Regex, RegexSet};
use reqwest::Client;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;
use std::time::Duration;

use crate::models::{FeedShelf, ImportedPlaylist, LinkedAccounts, ProviderKind, ResolvedStream, Track, YouTubeHomeFeed};
use crate::providers::{epoch_now, UA_WEB};
use crate::stream_proxy::{parse_content_range_total, validate_public_http_url, WarmedHead, WARM_HEAD_CHUNK_BYTES};

macro_rules! re { ($p:expr) => { LazyLock::new(|| Regex::new($p).unwrap()) }; }
static ART_SIZE_RE: LazyLock<Regex> = re!(r"=w\d+-h\d+[^&\s]*");
static LIST_URL_RE: LazyLock<Regex> = re!(r"(?i)(?:^|://|[\s=])(?:(?:www\.|m\.|music\.)?youtube\.com|youtu\.be)/[^\s]*[?&]list=([A-Za-z0-9_-]+)");
static LIST_BARE_RE: LazyLock<Regex> = re!(r"^(PL|OLAK5uy_|RDCLAK5uy_|RDAMVM|UU)[A-Za-z0-9_-]{10,}$");
static VIDEO_URL_RE: LazyLock<Regex> = re!(r"(?i)(?:^|://|[\s=])(?:(?:www\.|m\.|music\.)?youtube\.com/(?:watch\?(?:[^&\s]*&)*v=|shorts/|embed/|live/)|youtu\.be/)([A-Za-z0-9_-]{11})");
static VIDEO_ID_RE: LazyLock<Regex> = re!(r"^[A-Za-z0-9_-]{11}$");

const UA_ANDROID: &str = "com.google.android.youtube/20.10.38 (Linux; U; Android 14) gzip";
const UA_ANDROID_VR: &str = "com.google.android.apps.youtube.vr.oculus/1.60.19 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip";
const UA_IOS: &str = "com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)";
const YT_PLAYER_ENDPOINT: &str = "https://www.youtube.com/youtubei/v1/player?prettyPrint=false";

pub(crate) fn sort_adaptive_audio_candidates(cands: &mut [(u32, String, String)], prefer_mp4_aac: bool) {
    cands.sort_by(|a, b| if prefer_mp4_aac {
        b.1.to_ascii_lowercase().contains("mp4").cmp(&a.1.to_ascii_lowercase().contains("mp4")).then_with(|| b.0.cmp(&a.0))
    } else { b.0.cmp(&a.0) });
}

fn percent_decode_once(input: &str) -> String {
    if !input.contains('%') { return input.into(); }
    let (b, mut out, mut i) = (input.as_bytes(), Vec::with_capacity(input.len()), 0);
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let (Some(h), Some(l)) = ((b[i + 1] as char).to_digit(16), (b[i + 2] as char).to_digit(16)) {
                out.push(((h << 4) | l) as u8); i += 3; continue;
            }
        }
        out.push(b[i]); i += 1;
    }
    String::from_utf8(out).unwrap_or_else(|_| input.into())
}

pub(crate) fn parse_duration_text(text: &str) -> u64 {
    let mut parts = [0u64; 3];
    let mut n = 0;
    for seg in text.trim().split(':') {
        if n >= 3 { return 0; }
        let Ok(v) = seg.trim().parse::<u64>() else { return 0; };
        parts[n] = v; n += 1;
    }
    match n {
        2 if parts[1] < 60 => parts[0].saturating_mul(60).saturating_add(parts[1]).saturating_mul(1000),
        3 if parts[1] < 60 && parts[2] < 60 => parts[0].saturating_mul(3600).saturating_add(parts[1].saturating_mul(60)).saturating_add(parts[2]).saturating_mul(1000),
        _ => 0,
    }
}

fn upgrade_artwork(url: &str) -> String {
    if (url.contains("googleusercontent.com") || url.contains("yt3.ggpht.com")) && ART_SIZE_RE.is_match(url) {
        ART_SIZE_RE.replace(url, "=w240-h240-l85-rj").into_owned()
    } else { url.into() }
}

fn extract_with_decode(re: &Regex, t: &str) -> Option<String> {
    if let Some(c) = re.captures(t) { return Some(c[1].to_string()); }
    let d = percent_decode_once(t);
    (d != t).then(|| re.captures(&d).map(|c| c[1].to_string())).flatten()
}

pub fn extract_playlist_id(q: &str) -> Option<String> {
    let t = q.trim();
    extract_with_decode(&LIST_URL_RE, t).or_else(|| LIST_BARE_RE.is_match(t).then(|| t.into()))
}
pub fn extract_video_id(q: &str) -> Option<String> { extract_with_decode(&VIDEO_URL_RE, q.trim()) }
pub(crate) fn is_dynamic_radio_playlist(id: &str) -> bool { id.starts_with("RD") && !id.starts_with("RDCLAK5uy_") && !id.starts_with("OLAK5uy_") }

fn collect_renderers<'a>(val: &'a Value, key: &str, out: &mut Vec<&'a Value>) {
    let mut stack = vec![(val, 0usize)];
    while let Some((node, d)) = stack.pop() {
        if d >= 64 { continue; }
        match node {
            Value::Object(m) => { if let Some(f) = m.get(key) { out.push(f); } for v in m.values() { stack.push((v, d + 1)); } }
            Value::Array(a) => for v in a.iter().rev() { stack.push((v, d + 1)); },
            _ => {}
        }
    }
}

fn runs_text(val: Option<&Value>) -> String {
    val.and_then(|v| v["runs"].as_array()).map(|a| a.iter().filter_map(|r| r["text"].as_str()).collect()).unwrap_or_default()
}
fn yt_client_ctx(name: &str, ver: &str) -> Value { json!({ "client": { "clientName": name, "clientVersion": ver, "hl": "en", "gl": "US" } }) }

async fn post_yt_json(client: &Client, url: &str, origin: Option<&str>, ua: &str, secs: u64, payload: &Value, label: &str) -> Result<Value, String> {
    let mut req = client.post(url).timeout(Duration::from_secs(secs)).header("User-Agent", ua);
    if let Some(o) = origin { req = req.header("Origin", o); }
    let res = req.json(payload).send().await.map_err(|e| format!("{label} failed: {e}"))?;
    if !res.status().is_success() { return Err(format!("{label} HTTP {}", res.status().as_u16())); }
    res.json().await.map_err(|e| format!("{label} JSON error: {e}"))
}

const BANNED_NON_MUSIC_TERMS: &[&str] = &[
    "musik viral", "viral ala", "dracin", "lanjutan viral", "koplo", "dangdut", "organ tunggal", "ft. om ",
    "official live", "(live)", "[live]", "live session", "live performance", "live at ", "live concert",
    "karaoke", "made famous", "in the style of", "tribute", "hitmakers", "string quartet", "performs ",
    "piano version", "lullaby", "music box", "8-bit", "ringtone", "sped up", "speed up", "slowed", "reverb",
    "nightcore", "8d audio", "bass boosted", "(cover", "cover)", "tradução", "legendado", "sub. español",
    "letra español", "canção", "em português", "geometry dash", "gacha", "mashup", "reaction", "podcast",
    "interview", "vlog", "tutorial", "trailer", "teaser", "1 hour", "10 hours", "nonstop", "full album",
    "compilation", "jedag jedug", "dj remix", "reimagined", "backing track", "instrumental", "#shorts",
];
const BANNED_EXACT_WORDS: &[&str] = &["amv", "shorts", "promo"];
const SEARCH_SPAM_TERMS: &[&str] = &[
    "karaoke", "made famous", "in the style of", "originally performed by", "ringtone", "reaction", "podcast",
    "interview", "vlog", "tutorial", "unboxing", "trailer", "teaser", "10 hours", "1 hour", "gameplay",
    "walkthrough", "playthrough", "#shorts", "instrumental", "off vocal", "no vocal", "backing track",
    "mr removed", "piano version", "piano cover", "guitar cover", "violin cover", "music box", "slowed",
    "sped up", "speed up", "nightcore", "8d audio", "bass boosted", "tribute",
];
static BANNED_NON_MUSIC_SET: LazyLock<RegexSet> = LazyLock::new(|| RegexSet::new(BANNED_NON_MUSIC_TERMS.iter().map(|t| regex::escape(t))).unwrap());
static BANNED_EXACT_SET: LazyLock<RegexSet> = LazyLock::new(|| RegexSet::new(BANNED_EXACT_WORDS.iter().map(|t| regex::escape(t))).unwrap());
static SEARCH_SPAM_SET: LazyLock<RegexSet> = LazyLock::new(|| RegexSet::new(SEARCH_SPAM_TERMS.iter().map(|t| regex::escape(t))).unwrap());

fn extract_music_video_type(val: &Value) -> Option<&str> {
    let mut stack = vec![(val, 0usize)];
    while let Some((node, d)) = stack.pop() {
        if d >= 64 { continue; }
        match node {
            Value::Object(m) => { if let Some(s) = m.get("musicVideoType").and_then(Value::as_str) { return Some(s); } for v in m.values() { stack.push((v, d + 1)); } }
            Value::Array(a) => for v in a.iter().rev() { stack.push((v, d + 1)); },
            _ => {}
        }
    }
    None
}

fn contains_term_boundary(hay: &str, term: &str) -> bool {
    if term.chars().all(|c| c.is_alphanumeric()) { hay.split(|c: char| !c.is_alphanumeric()).any(|w| w == term) } else { hay.contains(term) }
}

fn banned_hit(set: &RegexSet, terms: &[&str], hay: &str, q_low: &str) -> bool {
    set.matches(hay).iter().any(|i| {
        let t = terms[i];
        contains_term_boundary(hay, t) && { let core = t.trim_matches(|c: char| !c.is_alphanumeric()).trim(); core.is_empty() || !q_low.contains(core) }
    })
}

pub fn is_official_music_track(title: &str, artist: &str, album: &str, dur: u64, vt: Option<&str>, q: Option<&str>) -> bool {
    if vt.map(|v| v != "MUSIC_VIDEO_TYPE_ATV" && v != "MUSIC_VIDEO_TYPE_OMV").unwrap_or(false) { return false; }
    let q_low = q.unwrap_or("").to_lowercase();
    if dur > 0 && (dur < 30_000 || (dur > 900_000 && !["hour", "full album", "mix", "set"].iter().any(|k| q_low.contains(k)))) { return false; }
    let hay = format!("{title} {artist} {album}").to_lowercase();
    if banned_hit(&BANNED_NON_MUSIC_SET, BANNED_NON_MUSIC_TERMS, &hay, &q_low) { return false; }
    !(BANNED_EXACT_SET.is_match(&hay) && hay.split(|c: char| !c.is_alphanumeric()).any(|w| BANNED_EXACT_WORDS.contains(&w) && !q_low.contains(w)))
}

pub fn is_allowed_search_track(title: &str, artist: &str, album: &str, dur: u64, vt: Option<&str>, q: Option<&str>) -> bool {
    let qr = q.unwrap_or("");
    is_allowed_search_track_pre(title, artist, album, dur, vt, &qr.to_lowercase(), crate::text_util::detect_variant_flags(qr))
}

fn is_allowed_search_track_pre(title: &str, artist: &str, album: &str, dur: u64, vt: Option<&str>, q_low: &str, q_flags: crate::text_util::VariantFlags) -> bool {
    if vt == Some("MUSIC_VIDEO_TYPE_PODCAST_EPISODE") { return false; }
    if dur > 0 && (dur < 10_000 || (dur > 1_800_000 && !["hour", "full album", "ost", "mix", "set", "soundtrack"].iter().any(|k| q_low.contains(k)))) { return false; }
    let hay = format!("{title} {artist} {album}").to_lowercase();
    !banned_hit(&SEARCH_SPAM_SET, SEARCH_SPAM_TERMS, &hay, q_low)
        && !crate::text_util::detect_variant_flags_folded(&hay).extra_over(q_flags).has(crate::text_util::VariantFlags::INSTRUMENTAL)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum MusicVideoKind { Atv, Omv, Ugc }
impl MusicVideoKind {
    pub(crate) fn as_video_type(self) -> Option<&'static str> { match self { Self::Atv => Some("MUSIC_VIDEO_TYPE_ATV"), Self::Omv => Some("MUSIC_VIDEO_TYPE_OMV"), Self::Ugc => None } }
    pub(crate) fn tier(self) -> u8 { match self { Self::Atv => 2, Self::Omv => 1, Self::Ugc => 0 } }
}

fn yt_track(vid: String, title: String, artist: String, album: String, duration_ms: u64, artwork_url: String, music: bool) -> Track {
    Track {
        id: format!("yt-{vid}"), title, artist: if artist.is_empty() { (if music { "YouTube Music" } else { "YouTube" }).into() } else { artist },
        album, duration_ms, artwork_url, provider: ProviderKind::Youtube,
        external_url: format!("https://{}.youtube.com/watch?v={vid}", if music { "music" } else { "www" }),
        source_id: vid, played_at: None, platform: None,
    }
}

fn last_thumb(v: Option<&Value>) -> &str { v.and_then(Value::as_array).and_then(|a| a.last()).and_then(|t| t["url"].as_str()).unwrap_or("") }

fn parse_music_item_with_type(item: &Value, q: Option<&str>, strict: bool, allow_ugc: bool) -> Option<(Track, MusicVideoKind)> {
    let vt = extract_music_video_type(item);
    let kind = match vt { Some("MUSIC_VIDEO_TYPE_ATV") => MusicVideoKind::Atv, Some("MUSIC_VIDEO_TYPE_OMV") => MusicVideoKind::Omv, _ => MusicVideoKind::Ugc };
    let vid = item.pointer("/playlistItemData/videoId").and_then(Value::as_str)
        .or_else(|| item.pointer("/overlay/musicItemThumbnailOverlayRenderer/content/musicPlayButtonRenderer/playNavigationEndpoint/watchEndpoint/videoId").and_then(Value::as_str))
        .or_else(|| item.pointer("/flexColumns/0/musicResponsiveListItemFlexColumnRenderer/text/runs/0/navigationEndpoint/watchEndpoint/videoId").and_then(Value::as_str))?.to_string();
    let title = runs_text(item.pointer("/flexColumns/0/musicResponsiveListItemFlexColumnRenderer/text"));
    if title.is_empty() { return None; }
    let (mut artist, mut album, mut dur) = (String::new(), String::new(), 0u64);
    if let Some(runs) = item.pointer("/flexColumns/1/musicResponsiveListItemFlexColumnRenderer/text/runs").and_then(Value::as_array) {
        let (mut segs, mut cur) = (Vec::new(), String::new());
        for r in runs {
            let raw = r["text"].as_str().unwrap_or("");
            if matches!(raw.trim(), "•" | "·") { if !cur.trim().is_empty() { segs.push(cur.trim().to_string()); } cur.clear(); } else { cur.push_str(raw); }
        }
        if !cur.trim().is_empty() { segs.push(cur.trim().to_string()); }
        let mut clean = Vec::new();
        for seg in segs {
            let (t, low) = (seg.trim(), seg.trim().to_lowercase());
            if t.is_empty() || [" views", " view", " plays", " play", " watching", " subscribers"].iter().any(|s| low.ends_with(s)) || matches!(low.as_str(), "song" | "video" | "single" | "ep" | "album") { continue; }
            if t.contains(':') && t.chars().all(|c| c.is_ascii_digit() || c == ':') { dur = parse_duration_text(t); } else { clean.push(t.to_string()); }
        }
        if let Some(a) = clean.first() { artist = crate::text_util::strip_artist_channel_suffix(a); }
        if let Some(al) = clean.get(1) { album = al.clone(); }
    }
    if dur == 0 { dur = parse_duration_text(&runs_text(item.pointer("/fixedColumns/0/musicResponsiveListItemFixedColumnRenderer/text"))); }
    if strict && !is_official_music_track(&title, &artist, &album, dur, vt, q) { return None; }
    if !strict && allow_ugc && !is_allowed_search_track(&title, &artist, &album, dur, vt, q) { return None; }
    let art = upgrade_artwork(last_thumb(item.pointer("/thumbnail/musicThumbnailRenderer/thumbnail/thumbnails")));
    Some((yt_track(vid, title, artist, album, dur, art, true), kind))
}

pub(crate) struct PreparedQuery { q_fold: String, q_flags: crate::text_util::VariantFlags, check_toks: Vec<(String, usize)> }
impl PreparedQuery {
    pub(crate) fn new(query: &str) -> Self {
        let q_fold = crate::text_util::fold_diacritics_lower(query.trim());
        let all: Vec<_> = q_fold.split(|c: char| !c.is_alphanumeric()).filter(|w| !w.is_empty()).map(|w| (w.to_string(), w.chars().count())).collect();
        let sig: Vec<_> = all.iter().filter(|(_, l)| *l >= 2).cloned().collect();
        Self { q_fold, q_flags: crate::text_util::detect_variant_flags(query), check_toks: if sig.is_empty() { all } else { sig } }
    }
}

pub(crate) fn query_relevance_score_prepared(pq: &PreparedQuery, track: &Track) -> i32 {
    if pq.check_toks.is_empty() { return 0; }
    let (hay, tf) = (crate::text_util::fold_diacritics_lower(&format!("{} {} {}", track.title, track.artist, track.album)), crate::text_util::fold_diacritics_lower(&track.title));
    let hay_toks: Vec<&str> = hay.split(|c: char| !c.is_alphanumeric()).filter(|w| !w.is_empty()).collect();
    let mut score = if tf == pq.q_fold { 120 } else if crate::text_util::contains_whole_phrase(&tf, &pq.q_fold) || crate::text_util::contains_whole_phrase(&hay, &pq.q_fold) { 75 } else { 0 };
    let mut matched = 0usize;
    for (qt, len) in &pq.check_toks {
        if hay_toks.iter().any(|&ht| ht == qt.as_str()) { matched += 1; score += 22; } else if *len >= 5 && hay.contains(qt.as_str()) { matched += 1; score += 10; }
    }
    let ratio = (matched * 100) / pq.check_toks.len().max(1);
    score += if ratio == 100 { 55 } else if ratio >= 75 { 30 } else if ratio >= 50 { 12 } else if matched == 0 { -40 } else { 0 };
    let extra = crate::text_util::detect_variant_flags_folded(&hay).extra_over(pq.q_flags);
    use crate::text_util::VariantFlags as VF;
    if extra.has(VF::INSTRUMENTAL) { score -= 120; }
    if extra.has(VF::COVER) { score -= 75; }
    if extra.has(VF::TEMPO) { score -= 70; }
    if extra.has(VF::LIVE | VF::ACOUSTIC | VF::REMIX) { score -= 40; }
    score
}

#[cfg(test)] pub(crate) fn query_relevance_score(q: &str, t: &Track) -> i32 { query_relevance_score_prepared(&PreparedQuery::new(q), t) }

async fn query_ytm_search_raw(client: &Client, query: &str, params: &str) -> Result<Value, String> {
    post_yt_json(client, "https://music.youtube.com/youtubei/v1/search?prettyPrint=false", Some("https://music.youtube.com"), UA_WEB, 16,
        &json!({ "context": yt_client_ctx("WEB_REMIX", "1.20250501.01.00"), "query": query, "params": params }), "YouTube search").await
}

async fn search_official_songs(client: &Client, query: &str, limit: usize) -> Result<Vec<Track>, String> {
    let body = query_ytm_search_raw(client, query, "EgWKAQIIAWoKEAkQBRAKEAMQBA==").await?;
    let (mut raw, mut seen_ids, mut seen_sig) = (Vec::new(), HashSet::new(), HashSet::new());
    collect_renderers(&body, "musicResponsiveListItemRenderer", &mut raw);
    Ok(raw.iter().filter_map(|i| parse_music_item_with_type(i, Some(query), true, false).map(|(t, _)| t))
        .filter(|t| seen_ids.insert(t.source_id.clone()) && seen_sig.insert(format!("{}|{}", t.title.to_lowercase().trim(), t.artist.to_lowercase().trim())))
        .take(limit).collect())
}

pub(crate) async fn search_songs_with_tiers(client: &Client, query: &str, limit: usize) -> Result<Vec<(Track, u8)>, String> {
    let vid_opt = extract_video_id(query);
    if let Some(lid) = extract_playlist_id(query) {
        if !(is_dynamic_radio_playlist(&lid) && vid_opt.is_some()) {
            match fetch_playlist(client, &lid, limit.max(50)).await {
                Ok(t) if !t.is_empty() => return Ok(t.into_iter().map(|tr| (tr, 1)).collect()),
                _ if vid_opt.is_some() => {}
                Err(e) => return Err(e),
                Ok(_) => return Err("No playable tracks found in that YouTube playlist.".into()),
            }
        }
    }
    if let Some(vid) = vid_opt { if let Ok(t) = fetch_single_video_meta(client, &vid).await { return Ok(vec![(t, 1)]); } }
    let (songs_res, videos_res) = tokio::join!(
        query_ytm_search_raw(client, query, "EgWKAQIIAWoKEAkQBRAKEAMQBA=="),
        query_ytm_search_raw(client, query, "EgWKAQIQAWoKEAkQBRAKEAMQBA=="),
    );
    let (pq, mut scored, mut seen_ids, mut seen_sig): (PreparedQuery, Vec<(i32, u8, usize, Track)>, HashSet<String>, HashMap<String, usize>) =
        (PreparedQuery::new(query), Vec::new(), HashSet::new(), HashMap::new());
    let push_scored = |scored: &mut Vec<(i32, u8, usize, Track)>, seen_ids: &mut HashSet<String>, seen_sig: &mut HashMap<String, usize>, track: Track, tier: u8, off_bonus: i32| {
        if !seen_ids.insert(track.source_id.clone()) { return; }
        let sig = format!("{}|{}", crate::text_util::clean_title(&track.title).to_lowercase().trim(), track.artist.to_lowercase().trim());
        let rel = query_relevance_score_prepared(&pq, &track);
        let total = rel + if rel >= 40 { off_bonus } else { off_bonus / 3 };
        if let Some(&ei) = seen_sig.get(&sig) {
            let (cs, ct, co, _) = &scored[ei];
            if tier > *ct || (tier == *ct && total > *cs) { scored[ei] = (total, tier, *co, track); }
            return;
        }
        seen_sig.insert(sig, scored.len());
        scored.push((total, tier, scored.len(), track));
    };
    for (res, is_song) in [(&songs_res, true), (&videos_res, false)] {
        if let Ok(body) = res {
            let mut raw = Vec::new();
            collect_renderers(body, "musicResponsiveListItemRenderer", &mut raw);
            for item in raw {
                if let Some((t, kind)) = parse_music_item_with_type(item, Some(query), false, true) {
                    let off = is_official_music_track(&t.title, &t.artist, &t.album, t.duration_ms, kind.as_video_type(), Some(query));
                    let bonus = match (is_song, kind, off) {
                        (true, MusicVideoKind::Atv, true) => 30, (true, MusicVideoKind::Atv, false) => 16,
                        (true, MusicVideoKind::Omv, true) => 14, (true, _, _) => 6,
                        (false, MusicVideoKind::Atv, true) => 22, (false, MusicVideoKind::Omv, true) => 10, _ => 2,
                    };
                    push_scored(&mut scored, &mut seen_ids, &mut seen_sig, t, kind.tier(), bonus);
                }
            }
        }
    }
    let mut web_fb = None;
    if scored.iter().filter(|(s, _, _, _)| *s >= 55).count() < 2 {
        if let Ok(w) = search_web_videos(client, query, limit.max(8)).await {
            for t in &w { push_scored(&mut scored, &mut seen_ids, &mut seen_sig, t.clone(), 0, 0); }
            web_fb = Some(w);
        }
    }
    if scored.is_empty() {
        let web = match web_fb { Some(w) => w, None => search_web_videos(client, query, limit.max(8)).await? };
        return Ok(web.into_iter().take(limit).map(|t| (t, 0)).collect());
    }
    scored.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)).then_with(|| a.2.cmp(&b.2)));
    Ok(scored.into_iter().take(limit).map(|(_, tier, _, t)| (t, tier)).collect())
}

pub async fn search_songs(client: &Client, query: &str, limit: usize) -> Result<Vec<Track>, String> {
    Ok(search_songs_with_tiers(client, query, limit).await?.into_iter().map(|(t, _)| t).collect())
}

pub async fn search_web_videos_with_topic(client: &Client, query: &str, limit: usize) -> Result<Vec<(Track, bool)>, String> {
    let body = post_yt_json(client, "https://www.youtube.com/youtubei/v1/search?prettyPrint=false", None, UA_WEB, 20, &json!({ "context": yt_client_ctx("WEB", "2.20250101.00.00"), "query": query }), "YouTube web search").await?;
    let (mut rends, q_low, q_flags, mut seen, mut out) = (Vec::new(), query.to_lowercase(), crate::text_util::detect_variant_flags(query), HashSet::new(), Vec::new());
    collect_renderers(&body, "videoRenderer", &mut rends);
    let allow_live = ["live", "radio", "24/7", "stream"].iter().any(|k| q_low.contains(k));
    for vr in rends {
        let Some(vid) = vr["videoId"].as_str() else { continue; };
        if !seen.insert(vid.to_string()) { continue; }
        let title = runs_text(vr.get("title"));
        if title.is_empty() { continue; }
        let raw_owner = runs_text(vr.get("ownerText"));
        let ol = raw_owner.trim().to_ascii_lowercase();
        let is_topic = ol.ends_with(" - topic") || ol.ends_with(" – topic") || ol.ends_with(" — topic");
        let artist = crate::text_util::strip_artist_channel_suffix(&raw_owner);
        let dur = parse_duration_text(vr.pointer("/lengthText/simpleText").and_then(Value::as_str).unwrap_or(""));
        if (dur == 0 && !allow_live) || !is_allowed_search_track_pre(&title, &artist, "", dur, None, &q_low, q_flags) { continue; }
        out.push((yt_track(vid.into(), title, artist, String::new(), dur, last_thumb(vr.pointer("/thumbnail/thumbnails")).into(), false), is_topic));
        if out.len() >= limit { break; }
    }
    Ok(out)
}

pub async fn search_web_videos(client: &Client, q: &str, lim: usize) -> Result<Vec<Track>, String> {
    Ok(search_web_videos_with_topic(client, q, lim).await?.into_iter().map(|(t, _)| t).collect())
}

pub async fn fetch_home_feed(client: &Client) -> Result<YouTubeHomeFeed, String> {
    let (a, b, c) = tokio::join!(
        search_official_songs(client, "The Weeknd SZA Bruno Mars", 6),
        search_official_songs(client, "Daft Punk Tame Impala Frank Ocean", 6),
        search_official_songs(client, "Maroon 5 Coldplay Fleetwood Mac", 6),
    );
    let shelves = [("Official Pop & R&B Releases", a), ("Indie & Electronic Essentials", b), ("Modern Classics & Official Tracks", c)]
        .into_iter().filter_map(|(t, r)| r.ok().filter(|v| !v.is_empty()).map(|tracks| FeedShelf { title: t.into(), tracks })).collect();
    Ok(YouTubeHomeFeed { shelves })
}

pub async fn fetch_up_next(client: &Client, vid: &str, limit: usize) -> Result<Vec<Track>, String> {
    let body = post_yt_json(client, "https://music.youtube.com/youtubei/v1/next?prettyPrint=false", Some("https://music.youtube.com"), UA_WEB, 14,
        &json!({ "videoId": vid, "playlistId": format!("RDAMVM{vid}"), "isAudioOnly": true, "context": yt_client_ctx("WEB_REMIX", "1.20250101.01.00") }), "YouTube Up Next").await?;
    let (mut items, mut seen, mut out) = (Vec::new(), HashSet::from([vid.to_string()]), Vec::new());
    collect_renderers(&body, "playlistPanelVideoRenderer", &mut items);
    for pv in items {
        let Some(v) = pv["videoId"].as_str() else { continue; };
        if !seen.insert(v.to_string()) { continue; }
        let title = runs_text(pv.get("title"));
        if title.is_empty() { continue; }
        let raw_a = runs_text(pv.get("longBylineText"));
        let artist = crate::text_util::strip_artist_channel_suffix(raw_a.split('•').next().unwrap_or(&raw_a).trim());
        let dur = parse_duration_text(&runs_text(pv.get("lengthText")));
        if !is_official_music_track(&title, &artist, "", dur, extract_music_video_type(pv), None) { continue; }
        out.push(yt_track(v.into(), title, artist, String::new(), dur, upgrade_artwork(last_thumb(pv.pointer("/thumbnail/thumbnails"))), true));
        if out.len() >= limit { break; }
    }
    Ok(out)
}

pub async fn import_playlist(client: &Client, url_or_id: &str, limit: usize) -> Result<ImportedPlaylist, String> {
    let lid = extract_playlist_id(url_or_id).ok_or("Not a valid YouTube / YouTube Music playlist URL or ID")?;
    if let Ok(body) = post_yt_json(client, "https://music.youtube.com/youtubei/v1/browse?prettyPrint=false", Some("https://music.youtube.com"), UA_WEB, 14,
        &json!({ "context": yt_client_ctx("WEB_REMIX", "1.20250101.01.00"), "browseId": format!("VL{lid}") }), "YTM browse").await
    {
        let (mut raw, mut seen) = (Vec::new(), HashSet::new());
        collect_renderers(&body, "musicResponsiveListItemRenderer", &mut raw);
        let tracks: Vec<Track> = raw.into_iter().filter_map(|i| parse_music_item_with_type(i, None, false, false).map(|(t, _)| t)).filter(|t| seen.insert(t.source_id.clone())).take(limit).collect();
        if !tracks.is_empty() {
            let mut h = Vec::new();
            collect_renderers(&body, "musicResponsiveHeaderRenderer", &mut h);
            if h.is_empty() { collect_renderers(&body, "musicDetailHeaderRenderer", &mut h); }
            let title = h.first().map(|x| runs_text(x.get("title"))).unwrap_or_default();
            return Ok(ImportedPlaylist { name: if title.is_empty() { format!("YouTube Music Playlist ({})", tracks.len()) } else { title }, source: "YouTube Music".into(), artwork_url: tracks[0].artwork_url.clone(), tracks });
        }
    }
    let (pl_title, tracks) = fetch_playlist_with_title(client, &lid, limit).await?;
    if tracks.is_empty() { return Err("No playable tracks found in that YouTube playlist.".into()); }
    Ok(ImportedPlaylist { name: if pl_title.is_empty() { format!("YouTube Playlist ({})", tracks.len()) } else { pl_title }, source: "YouTube".into(), artwork_url: tracks[0].artwork_url.clone(), tracks })
}

pub async fn fetch_playlist(client: &Client, lid: &str, limit: usize) -> Result<Vec<Track>, String> { Ok(fetch_playlist_with_title(client, lid, limit).await?.1) }

async fn fetch_playlist_with_title(client: &Client, lid: &str, limit: usize) -> Result<(String, Vec<Track>), String> {
    let body = post_yt_json(client, "https://www.youtube.com/youtubei/v1/browse?prettyPrint=false", None, UA_WEB, 14, &json!({ "context": yt_client_ctx("WEB", "2.20250101.00.00"), "browseId": format!("VL{lid}") }), "YouTube playlist").await?;
    let pl_title = body.pointer("/metadata/playlistMetadataRenderer/title").and_then(Value::as_str).map(str::trim).unwrap_or("").to_string();
    let (mut rends, mut seen, mut out) = (Vec::new(), HashSet::new(), Vec::new());
    collect_renderers(&body, "playlistVideoRenderer", &mut rends);
    for pv in rends {
        let Some(vid) = pv["videoId"].as_str() else { continue; };
        if !seen.insert(vid.to_string()) { continue; }
        let title = runs_text(pv.get("title"));
        if title.is_empty() { continue; }
        let dur_ms = pv["lengthSeconds"].as_str().and_then(|s| s.parse::<u64>().ok()).unwrap_or(0).saturating_mul(1000);
        out.push(yt_track(vid.into(), title, crate::text_util::strip_artist_channel_suffix(&runs_text(pv.get("shortBylineText"))), String::new(), dur_ms, last_thumb(pv.pointer("/thumbnail/thumbnails")).into(), false));
        if out.len() >= limit { break; }
    }
    Ok((pl_title, out))
}

pub async fn fetch_single_video_meta(client: &Client, video_id: &str) -> Result<Track, String> {
    let mut set: tokio::task::JoinSet<Option<Track>> = tokio::task::JoinSet::new();
    for (cname, cver, ua) in [("IOS", "20.10.4", UA_IOS), ("ANDROID", "20.10.38", UA_ANDROID), ("WEB", "2.20250101.00.00", UA_WEB)] {
        let (c, vid) = (client.clone(), video_id.to_string());
        set.spawn(async move {
            let body = post_yt_json(&c, YT_PLAYER_ENDPOINT, None, ua, 10, &json!({ "videoId": vid, "context": yt_client_ctx(cname, cver) }), "YouTube meta").await.ok()?;
            let vd = body.get("videoDetails")?;
            let title = vd["title"].as_str().map(str::trim).filter(|s| !s.is_empty())?.to_string();
            let dur_ms = vd["lengthSeconds"].as_str().and_then(|s| s.parse::<u64>().ok()).unwrap_or(0).saturating_mul(1000);
            Some(yt_track(vid, title, crate::text_util::strip_artist_channel_suffix(vd["author"].as_str().unwrap_or("YouTube")), String::new(), dur_ms, last_thumb(vd.pointer("/thumbnail/thumbnails")).into(), false))
        });
    }
    while let Some(j) = set.join_next().await { if let Ok(Some(t)) = j { set.abort_all(); return Ok(t); } }
    let resp = client.get(format!("https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v={video_id}&format=json")).timeout(Duration::from_secs(10)).header("User-Agent", UA_WEB).send().await.map_err(|e| format!("YouTube metadata lookup failed: {e}"))?;
    if !resp.status().is_success() { return Err(format!("YouTube video metadata unavailable (HTTP {})", resp.status().as_u16())); }
    let o: Value = resp.json().await.map_err(|e| format!("YouTube oEmbed JSON error: {e}"))?;
    let title = o["title"].as_str().map(str::trim).filter(|s| !s.is_empty()).ok_or("Missing title in YouTube metadata")?.to_string();
    Ok(yt_track(video_id.into(), title, crate::text_util::strip_artist_channel_suffix(o["author_name"].as_str().unwrap_or("YouTube")), String::new(), 0, o["thumbnail_url"].as_str().unwrap_or("").into(), false))
}

enum AndroidPlayerErr { HardUnplayable(String), Retryable(String) }

pub(crate) fn is_hard_unplayable_response(status: &str, reason: &str) -> bool {
    if status == "LOGIN_REQUIRED" {
        let r = reason.to_ascii_lowercase();
        return !(r.contains("not a bot") || (r.contains("confirm you") && !r.contains("age")));
    }
    matches!(status, "UNPLAYABLE" | "ERROR" | "CONTENT_CHECK_REQUIRED" | "AGE_CHECK_REQUIRED")
}

async fn probe_tail_byte(mc: &Client, url: &str, ua: &str, total: u64, timeout: Duration) -> bool {
    let Ok(Ok(r)) = tokio::time::timeout(timeout.min(Duration::from_secs(5)), mc.get(url).header("User-Agent", ua).header("Range", format!("bytes={}-", total - 1)).send()).await else { return false; };
    #[cfg(not(test))] if !crate::stream_proxy::is_response_public_ip(&r) { return false; }
    #[cfg(test)] if validate_public_http_url(r.url().as_str()).is_err() { return false; }
    let tc = r.status().as_u16();
    let tct = r.headers().get("content-type").and_then(|v| v.to_str().ok()).unwrap_or("").to_ascii_lowercase();
    let ok = (tc == 200 || tc == 206) && !tct.starts_with("text/") && !tct.starts_with("application/json");
    if ok && tc == 206 && r.content_length().map(|n| n <= 64).unwrap_or(true) { let _ = tokio::time::timeout(Duration::from_millis(800), r.bytes()).await; }
    ok
}

pub(crate) async fn probe_and_warm_open_range(mc: &Client, url: &str, ua: &str, fallback_mime: &str, timeout: Duration) -> Option<(String, Option<WarmedHead>)> {
    let mut resp = tokio::time::timeout(timeout, mc.get(url).header("User-Agent", ua).header("Range", format!("bytes=0-{}", WARM_HEAD_CHUNK_BYTES - 1)).send()).await.ok()?.ok()?;
    let final_url = resp.url().to_string();
    validate_public_http_url(&final_url).ok()?;
    #[cfg(not(test))] if !crate::stream_proxy::is_response_public_ip(&resp) { return None; }
    let code = resp.status().as_u16();
    if code != 200 && code != 206 { return None; }
    let raw_ct = resp.headers().get("content-type").and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
    let ct_low = raw_ct.to_ascii_lowercase();
    if ct_low.starts_with("text/") || ct_low.starts_with("application/json") { return None; }
    let content_type = if !raw_ct.is_empty() && !ct_low.starts_with("application/octet-stream") { raw_ct } else { fallback_mime.into() };
    let total_len = if code == 206 { resp.headers().get("content-range").and_then(|v| v.to_str().ok()).and_then(parse_content_range_total) }
        else { resp.headers().get("content-length").and_then(|v| v.to_str().ok()).and_then(|s| s.parse().ok()) };
    let overlap_total = (code == 206).then(|| total_len.filter(|&t| t > WARM_HEAD_CHUNK_BYTES as u64)).flatten();
    let tail_fut = async { match overlap_total { Some(t) => probe_tail_byte(mc, &final_url, ua, t, timeout).await, None => true } };
    let head_fut = async {
        let (mut buf, mut eof, dl) = (Vec::with_capacity(WARM_HEAD_CHUNK_BYTES), false, tokio::time::Instant::now() + Duration::from_secs(4));
        while buf.len() < WARM_HEAD_CHUNK_BYTES {
            let Some(rem) = dl.checked_duration_since(tokio::time::Instant::now()).filter(|d| !d.is_zero()) else { break; };
            match tokio::time::timeout(rem, resp.chunk()).await {
                Ok(Ok(Some(c))) => buf.extend_from_slice(&c[..c.len().min(WARM_HEAD_CHUNK_BYTES - buf.len())]),
                Ok(Ok(None)) => { eof = true; break; }
                _ => break,
            }
        }
        (buf, eof)
    };
    let ((buf, eof), tail_ok) = tokio::join!(head_fut, tail_fut);
    if buf.is_empty() { return None; }
    let head = String::from_utf8_lossy(&buf[..buf.len().min(256)]).trim_start().to_ascii_lowercase();
    if head.starts_with("<!doctype") || head.starts_with("<html") { return None; }
    let final_total = total_len.or((code == 200 && eof).then_some(buf.len() as u64));
    if overlap_total.is_some() { if !tail_ok { return None; } }
    else if code == 206 { if let Some(t) = final_total.filter(|&t| t > buf.len() as u64) { if !probe_tail_byte(mc, &final_url, ua, t, timeout).await { return None; } } }
    let warmed = final_total.filter(|&t| (eof || buf.len() >= 1024) && t >= buf.len() as u64).map(|t| WarmedHead { url: final_url.clone(), content_type, bytes: buf, total_len: Some(t), cached_at_secs: epoch_now() });
    Some((final_url, warmed))
}

fn collect_adaptive_audio(body: &Value) -> Vec<(u32, String, String)> {
    let mut cands: Vec<_> = body.pointer("/streamingData/adaptiveFormats").and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[]).iter().filter_map(|f| {
        let mime = f["mimeType"].as_str().filter(|m| m.starts_with("audio/"))?;
        let url = f["url"].as_str().filter(|u| !u.is_empty())?;
        Some((f["bitrate"].as_u64().unwrap_or(128_000) as u32, mime.split(';').next().unwrap_or("audio/mp4").trim().into(), url.into()))
    }).collect();
    sort_adaptive_audio_candidates(&mut cands, cfg!(target_os = "macos"));
    cands
}

fn yt_resolved(url: String, mime_type: String, bitrate: u32, quality_label: String, ua: &str, warmed_head: Option<WarmedHead>) -> ResolvedStream {
    ResolvedStream { url, mime_type, bitrate, is_hls: false, quality_label, user_agent: ua.into(), referer: None, auth_header: None, provider: ProviderKind::Youtube, cached_at_epoch: epoch_now(), warmed_head }
}

#[derive(Clone, Copy)]
enum PlayerProfile { Android, AndroidVr, Ios }
impl PlayerProfile {
    fn tag(self) -> &'static str { match self { Self::Android => "ANDROID", Self::AndroidVr => "ANDROID_VR", Self::Ios => "IOS" } }
    fn ua(self) -> &'static str { match self { Self::Android => UA_ANDROID, Self::AndroidVr => UA_ANDROID_VR, Self::Ios => UA_IOS } }
    fn context(self) -> Value {
        match self {
            Self::Android => json!({ "client": { "clientName": "ANDROID", "clientVersion": "20.10.38", "androidSdkVersion": 34, "hl": "en", "gl": "US" } }),
            Self::AndroidVr => json!({ "client": { "clientName": "ANDROID_VR", "clientVersion": "1.60.19", "androidSdkVersion": 32, "hl": "en", "gl": "US" } }),
            Self::Ios => json!({ "client": { "clientName": "IOS", "clientVersion": "20.10.4", "deviceMake": "Apple", "deviceModel": "iPhone16,2", "hl": "en", "gl": "US" } }),
        }
    }
}

async fn try_innertube_player_at(client: &Client, mc: &Client, endpoint: &str, vid: &str, acc: &LinkedAccounts, prof: PlayerProfile) -> Result<ResolvedStream, AndroidPlayerErr> {
    let (tag, ua) = (prof.tag(), prof.ua());
    let mut payload = json!({ "videoId": vid, "context": prof.context(), "contentCheckOk": true, "racyCheckOk": true });
    let (po, ck): (&str, String) = (acc.youtube_po_token.trim(), acc.youtube_cookie.trim().chars().filter(|c| c.is_ascii() && !c.is_ascii_control()).collect());
    if !po.is_empty() { payload["serviceIntegrityDimensions"] = json!({ "poToken": po }); }
    let mut req = client.post(endpoint).timeout(Duration::from_secs(14)).header("User-Agent", ua);
    if !ck.is_empty() { req = req.header("Cookie", ck.as_str()); }
    let resp = req.json(&payload).send().await.map_err(|e| AndroidPlayerErr::Retryable(format!("YouTube {tag} request failed: {e}")))?;
    if !resp.status().is_success() { return Err(AndroidPlayerErr::Retryable(format!("YouTube {tag} HTTP {}", resp.status().as_u16()))); }
    let body: Value = resp.json().await.map_err(|e| AndroidPlayerErr::Retryable(format!("YouTube {tag} JSON invalid: {e}")))?;
    let status = body.pointer("/playabilityStatus/status").and_then(Value::as_str).unwrap_or("UNKNOWN");
    if status != "OK" {
        let reason = body.pointer("/playabilityStatus/reason").and_then(Value::as_str).unwrap_or(status);
        let msg = format!("YouTube {tag}: {reason}");
        return Err(if is_hard_unplayable_response(status, reason) { AndroidPlayerErr::HardUnplayable(msg) } else { AndroidPlayerErr::Retryable(msg) });
    }
    // Audio-only adaptive formats first (5x smaller & faster start than muxed video/mp4)
    for (br, mime, url) in collect_adaptive_audio(&body).into_iter().take(2) {
        if let Some((fu, wh)) = probe_and_warm_open_range(mc, &url, ua, &mime, Duration::from_secs(14)).await {
            return Ok(yt_resolved(fu, mime.clone(), br, format!("YouTube · {} {}k", if mime.contains("webm") { "Opus" } else { "AAC" }, (br / 1000).max(96)), ua, wh));
        }
    }
    let mut progs: Vec<_> = body.pointer("/streamingData/formats").and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[]).iter().filter_map(|f| {
        let url = f["url"].as_str().filter(|u| !u.is_empty())?;
        Some((f["bitrate"].as_u64().unwrap_or(128_000) as u32, f["mimeType"].as_str().unwrap_or("video/mp4").split(';').next().unwrap_or("video/mp4").trim().to_string(), url.to_string()))
    }).collect();
    progs.sort_by(|a, b| b.0.cmp(&a.0));
    for (br, mime, url) in progs.into_iter().take(2) {
        if let Some((fu, wh)) = probe_and_warm_open_range(mc, &url, ua, &mime, Duration::from_secs(16)).await {
            return Ok(yt_resolved(fu, mime, br.clamp(96_000, 192_000), "YouTube · AAC Direct".into(), ua, wh));
        }
    }
    if let Some(hls) = body.pointer("/streamingData/hlsManifestUrl").and_then(Value::as_str).filter(|u| !u.is_empty()) {
        if validate_public_http_url(hls).is_ok() {
            return Ok(ResolvedStream { url: hls.into(), mime_type: "application/vnd.apple.mpegurl".into(), bitrate: 128_000, is_hls: true, quality_label: "YouTube · HLS AAC".into(), user_agent: ua.into(), referer: None, auth_header: None, provider: ProviderKind::Youtube, cached_at_epoch: epoch_now(), warmed_head: None });
        }
    }
    Err(AndroidPlayerErr::Retryable(format!("YouTube {tag} returned no playable audio stream")))
}

async fn try_custom_invidious(client: &Client, mc: &Client, vid: &str, base: &str) -> Result<ResolvedStream, String> {
    let vid = vid.trim();
    if !VIDEO_ID_RE.is_match(vid) { return Err("Invalid YouTube video ID".into()); }
    let clean = base.trim().trim_end_matches('/');
    if clean.is_empty() { return Err("No Invidious instance configured".into()); }
    crate::stream_proxy::validate_public_http_url_dns(clean).await?;
    let res = client.get(format!("{clean}/api/v1/videos/{vid}?local=true")).timeout(Duration::from_secs(8)).header("User-Agent", UA_WEB).send().await.map_err(|e| format!("Invidious error: {e}"))?;
    if !res.status().is_success() { return Err(format!("Invidious HTTP {}", res.status().as_u16())); }
    let body: Value = crate::http_util::read_json_capped(res, 8 * 1024 * 1024, Duration::from_secs(8)).await.map_err(|e| format!("Invidious JSON: {e}"))?;
    for fmt in body["adaptiveFormats"].as_array().into_iter().flatten().chain(body["formatStreams"].as_array().into_iter().flatten()) {
        let typ = fmt["type"].as_str().unwrap_or("");
        if !typ.starts_with("audio/") && !typ.starts_with("video/mp4") { continue; }
        let Some(raw) = fmt["url"].as_str() else { continue; };
        let full = if raw.starts_with('/') { format!("{clean}{raw}") } else { raw.into() };
        if crate::stream_proxy::validate_public_http_url_dns(&full).await.is_err() { continue; }
        let mime = typ.split(';').next().unwrap_or("audio/mp4").trim().to_string();
        if let Some((fu, wh)) = probe_and_warm_open_range(mc, &full, UA_WEB, &mime, Duration::from_secs(16)).await {
            return Ok(yt_resolved(fu, mime, 160_000, "YouTube · Invidious".into(), UA_WEB, wh));
        }
    }
    Err("Custom Invidious instance returned no playable audio".into())
}

pub(crate) async fn resolve_audio_stream_at_endpoint_with_media(client: &Client, mc: &Client, endpoint: &str, vid: &str, acc: &LinkedAccounts) -> Result<ResolvedStream, String> {
    let mut last = format!("No unblocked YouTube stream for video {vid}");
    for (i, prof) in [PlayerProfile::Android, PlayerProfile::AndroidVr, PlayerProfile::Ios].into_iter().enumerate() {
        match try_innertube_player_at(client, mc, endpoint, vid, acc, prof).await {
            Ok(s) => return Ok(s),
            Err(AndroidPlayerErr::HardUnplayable(m)) => { last = m; break; }
            Err(AndroidPlayerErr::Retryable(m)) => { last = m; if i < 2 { tokio::time::sleep(Duration::from_millis(80)).await; } }
        }
    }
    if !acc.invidious_instance.trim().is_empty() { if let Ok(s) = try_custom_invidious(client, mc, vid, &acc.invidious_instance).await { return Ok(s); } }
    Err(last)
}

#[cfg(test)] pub(crate) async fn resolve_audio_stream_at_endpoint(c: &Client, ep: &str, v: &str, a: &LinkedAccounts) -> Result<ResolvedStream, String> { resolve_audio_stream_at_endpoint_with_media(c, c, ep, v, a).await }
pub async fn resolve_audio_stream_with_media(c: &Client, mc: &Client, v: &str, a: &LinkedAccounts) -> Result<ResolvedStream, String> { resolve_audio_stream_at_endpoint_with_media(c, mc, YT_PLAYER_ENDPOINT, v, a).await }
pub async fn resolve_audio_stream(c: &Client, v: &str, a: &LinkedAccounts) -> Result<ResolvedStream, String> { resolve_audio_stream_with_media(c, c, v, a).await }

pub async fn resolve_embed_fallback(client: &Client, video_id: &str) -> Result<ResolvedStream, String> {
    let vid = video_id.trim();
    if !VIDEO_ID_RE.is_match(vid) { return Err("Invalid YouTube video ID for embed fallback".into()); }
    let resp = client.get(format!("https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v={vid}&format=json")).timeout(Duration::from_secs(8)).header("User-Agent", UA_WEB).send().await.map_err(|e| format!("YouTube embed check failed: {e}"))?;
    if !resp.status().is_success() { return Err(format!("YouTube video is not embeddable (HTTP {})", resp.status().as_u16())); }
    Ok(yt_resolved(format!("yt-embed:{vid}"), "text/html+yt-embed".into(), 128_000, "YouTube Embed".into(), UA_WEB, None))
}
