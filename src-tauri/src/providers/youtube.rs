use once_cell::sync::Lazy;
use regex::Regex;
use reqwest::Client;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::time::{SystemTime, UNIX_EPOCH};

use crate::models::{
    FeedShelf, ImportedPlaylist, LinkedAccounts, ProviderKind, ResolvedStream, Track,
    YouTubeHomeFeed,
};

static ART_SIZE_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"=w\d+-h\d+[^&\s]*").expect("regex"));
static LIST_URL_RE: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"[?&]list=([A-Za-z0-9_-]+)").expect("regex"));
static LIST_BARE_RE: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"^(PL|OL|RD|UU)[A-Za-z0-9_-]{8,}$").expect("regex"));
static VIDEO_URL_RE: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?:[?&]v=|youtu\.be/|music\.youtube\.com/watch\?v=)([A-Za-z0-9_-]{11})")
        .expect("regex")
});
static VIDEO_BARE_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"^[A-Za-z0-9_-]{11}$").expect("regex"));

const UA_ANDROID: &str = "com.google.android.youtube/20.10.38 (Linux; U; Android 14) gzip";
const UA_IOS: &str = "com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)";
const UA_WEB: &str =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36";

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
        return ART_SIZE_RE.replace(url, "=w544-h544-l90-rj").to_string();
    }
    url.to_string()
}

pub fn extract_playlist_id(query: &str) -> Option<String> {
    let trimmed = query.trim();
    if let Some(cap) = LIST_URL_RE.captures(trimmed) {
        return Some(cap[1].to_string());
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
    if VIDEO_BARE_RE.is_match(trimmed) {
        return Some(trimmed.to_string());
    }
    None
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

fn parse_music_item(item: &Value) -> Option<Track> {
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

    if let Some(runs) = meta_runs {
        let mut parts: Vec<String> = Vec::new();
        for run in runs {
            let txt = run.get("text").and_then(|v| v.as_str()).unwrap_or("").trim();
            if txt.is_empty() || txt == "•" || txt == "·" || txt == "Song" || txt == "Video" {
                continue;
            }
            if txt.contains(':') && txt.chars().all(|c| c.is_ascii_digit() || c == ':') {
                duration_ms = parse_duration_text(txt);
            } else {
                parts.push(txt.to_string());
            }
        }
        if !parts.is_empty() {
            artist = parts[0].clone();
        }
        if parts.len() >= 2 {
            album = parts[parts.len() - 1].clone();
        }
    }

    if duration_ms == 0 {
        let fixed_txt = runs_text(
            item.pointer("/fixedColumns/0/musicResponsiveListItemFixedColumnRenderer/text"),
        );
        duration_ms = parse_duration_text(&fixed_txt);
    }

    let art_raw = item
        .pointer("/thumbnail/musicThumbnailRenderer/thumbnail/thumbnails")
        .and_then(|v| v.as_array())
        .and_then(|arr| arr.last())
        .and_then(|t| t.get("url"))
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let artwork_url = upgrade_artwork(art_raw);

    Some(Track {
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
    })
}

fn parse_two_row_item(item: &Value) -> Option<Track> {
    let video_id = item
        .pointer("/navigationEndpoint/watchEndpoint/videoId")
        .and_then(|v| v.as_str())
        .or_else(|| {
            item.pointer("/thumbnailOverlay/musicItemThumbnailOverlayRenderer/content/musicPlayButtonRenderer/playNavigationEndpoint/watchEndpoint/videoId")
                .and_then(|v| v.as_str())
        })?
        .to_string();

    let title = runs_text(item.get("title"));
    if title.is_empty() {
        return None;
    }
    let subtitle = runs_text(item.get("subtitle"));
    let artist = subtitle
        .split('•')
        .next()
        .unwrap_or("YouTube Music")
        .trim()
        .to_string();

    let art_raw = item
        .pointer("/thumbnailRenderer/musicThumbnailRenderer/thumbnail/thumbnails")
        .and_then(|v| v.as_array())
        .and_then(|arr| arr.last())
        .and_then(|t| t.get("url"))
        .and_then(|v| v.as_str())
        .unwrap_or("");

    Some(Track {
        id: format!("yt-{video_id}"),
        title,
        artist: if artist.is_empty() {
            "YouTube Music".into()
        } else {
            artist
        },
        album: String::new(),
        duration_ms: 0,
        artwork_url: upgrade_artwork(art_raw),
        provider: ProviderKind::Youtube,
        source_id: video_id.clone(),
        external_url: format!("https://music.youtube.com/watch?v={video_id}"),
        played_at: None,
        platform: None,
    })
}

pub async fn search_songs(client: &Client, query: &str, limit: usize) -> Result<Vec<Track>, String> {
    if let Some(list_id) = extract_playlist_id(query) {
        return fetch_playlist(client, &list_id, limit.max(50)).await;
    }

    if let Some(vid) = extract_video_id(query) {
        if let Ok(track) = fetch_single_video_meta(client, &vid).await {
            return Ok(vec![track]);
        }
    }

    let payload = json!({
        "context": {
            "client": {
                "clientName": "WEB_REMIX",
                "clientVersion": "1.20250101.01.00",
                "hl": "en",
                "gl": "US"
            }
        },
        "query": query,
        "params": "EgWKAQIIAWoKEAkQBRAKEAMQBA%3D%3D"
    });

    let res = client
        .post("https://music.youtube.com/youtubei/v1/search?prettyPrint=false")
        .header("User-Agent", UA_WEB)
        .header("Origin", "https://music.youtube.com")
        .json(&payload)
        .send()
        .await
        .map_err(|e| format!("YouTube search failed: {e}"))?;

    if res.status().is_success() {
        let json_body: Value = res
            .json()
            .await
            .map_err(|e| format!("YouTube JSON error: {e}"))?;
        let mut raw_items = Vec::new();
        collect_renderers(&json_body, "musicResponsiveListItemRenderer", &mut raw_items);

        let mut seen = HashSet::new();
        let mut tracks: Vec<Track> = raw_items
            .into_iter()
            .filter_map(parse_music_item)
            .filter(|t| seen.insert(t.source_id.clone()))
            .take(limit)
            .collect();

        if !tracks.is_empty() {
            return Ok(tracks);
        }

        tracks = search_web_videos(client, query, limit)
            .await
            .unwrap_or_default();
        if !tracks.is_empty() {
            return Ok(tracks);
        }
    }

    search_web_videos(client, query, limit).await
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
        .header("User-Agent", UA_WEB)
        .json(&payload)
        .send()
        .await
        .map_err(|e| format!("YouTube web search failed: {e}"))?;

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
        let artist = runs_text(vr.get("ownerText"));
        let dur_txt = vr
            .pointer("/lengthText/simpleText")
            .and_then(|v| v.as_str())
            .unwrap_or("");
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
            duration_ms: parse_duration_text(dur_txt),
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
    let mut shelves = Vec::new();

    // Try both FEmusic_home and FEmusic_explore for rich native YouTube Music carousels
    for browse_id in ["FEmusic_home", "FEmusic_explore"] {
        let payload = json!({
            "browseId": browse_id,
            "context": {
                "client": {
                    "clientName": "WEB_REMIX",
                    "clientVersion": "1.20250101.01.00",
                    "hl": "en",
                    "gl": "US"
                }
            }
        });

        let Ok(res) = client
            .post("https://music.youtube.com/youtubei/v1/browse?prettyPrint=false")
            .header("User-Agent", UA_WEB)
            .header("Origin", "https://music.youtube.com")
            .json(&payload)
            .send()
            .await
        else {
            continue;
        };
        if !res.status().is_success() {
            continue;
        }
        let Ok(body) = res.json::<Value>().await else {
            continue;
        };

        let mut carousels = Vec::new();
        collect_renderers(&body, "musicCarouselShelfRenderer", &mut carousels);
        for shelf in carousels {
            let title = runs_text(
                shelf.pointer("/header/musicCarouselShelfBasicHeaderRenderer/title"),
            );
            if title.is_empty() {
                continue;
            }
            let mut tracks = Vec::new();
            let mut seen = HashSet::new();

            let mut list_items = Vec::new();
            collect_renderers(shelf, "musicResponsiveListItemRenderer", &mut list_items);
            for item in list_items {
                if let Some(t) = parse_music_item(item) {
                    if seen.insert(t.source_id.clone()) {
                        tracks.push(t);
                    }
                }
            }

            let mut card_items = Vec::new();
            collect_renderers(shelf, "musicTwoRowItemRenderer", &mut card_items);
            for item in card_items {
                if let Some(t) = parse_two_row_item(item) {
                    if seen.insert(t.source_id.clone()) {
                        tracks.push(t);
                    }
                }
            }

            if !tracks.is_empty() {
                shelves.push(FeedShelf {
                    title,
                    tracks: tracks.into_iter().take(12).collect(),
                });
            }
        }
    }

    // If anonymous FEmusic_home only returned playlist cards, populate Quick Picks & Mood shelves directly via YouTube Music songs!
    if shelves.is_empty() {
        let (picks, lofi, chill) = tokio::join!(
            search_songs(client, "top hits 2026 official audio", 10),
            search_songs(client, "lofi chill hip hop beats", 8),
            search_songs(client, "synthwave electronic night drive", 8),
        );
        if let Ok(t) = picks {
            if !t.is_empty() {
                shelves.push(FeedShelf {
                    title: "Quick Picks · YouTube Music".into(),
                    tracks: t,
                });
            }
        }
        if let Ok(t) = lofi {
            if !t.is_empty() {
                shelves.push(FeedShelf {
                    title: "Focus & Lo-Fi Beats".into(),
                    tracks: t,
                });
            }
        }
        if let Ok(t) = chill {
            if !t.is_empty() {
                shelves.push(FeedShelf {
                    title: "Late Night Electronic".into(),
                    tracks: t,
                });
            }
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
            duration_ms: parse_duration_text(&dur_txt),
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
                    .filter_map(parse_music_item)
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
    let tracks = fetch_playlist(client, &list_id, limit).await?;
    if tracks.is_empty() {
        return Err("No playable tracks found in that YouTube playlist.".into());
    }
    let art = tracks
        .first()
        .map(|t| t.artwork_url.clone())
        .unwrap_or_default();
    Ok(ImportedPlaylist {
        name: format!("YouTube Playlist ({})", tracks.len()),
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

    Ok(out)
}

async fn fetch_single_video_meta(client: &Client, video_id: &str) -> Result<Track, String> {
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
        .header("User-Agent", UA_IOS)
        .json(&payload)
        .send()
        .await
        .map_err(|e| format!("YouTube meta error: {e}"))?;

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
    let artist = vd
        .get("author")
        .and_then(|v| v.as_str())
        .unwrap_or("YouTube")
        .to_string();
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

/// Probes open-ended Range: bytes=0- (exactly what Chromium <audio> sends) so we NEVER
/// hand back a PO-token-gated URL that 403s on playback!
async fn probe_open_range_playable(client: &Client, url: &str, user_agent: &str) -> bool {
    let Ok(resp) = client
        .get(url)
        .header("User-Agent", user_agent)
        .header("Range", "bytes=0-")
        .send()
        .await
    else {
        return false;
    };
    let code = resp.status().as_u16();
    if code != 200 && code != 206 {
        return false;
    }
    let ct = resp
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if ct.starts_with("text/") || ct.starts_with("application/json") {
        return false;
    }
    true
}

async fn try_android_player(
    client: &Client,
    video_id: &str,
    accounts: &LinkedAccounts,
) -> Result<ResolvedStream, String> {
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

    if !accounts.youtube_po_token.trim().is_empty() {
        payload["serviceIntegrityDimensions"] = json!({
            "poToken": accounts.youtube_po_token.trim()
        });
    }

    let mut req = client
        .post("https://www.youtube.com/youtubei/v1/player?prettyPrint=false")
        .header("User-Agent", UA_ANDROID);

    if !accounts.youtube_cookie.trim().is_empty() {
        req = req.header("Cookie", accounts.youtube_cookie.trim());
    }

    let resp = req
        .json(&payload)
        .send()
        .await
        .map_err(|e| format!("YouTube ANDROID request failed: {e}"))?;
    let body: Value = resp
        .json()
        .await
        .map_err(|e| format!("YouTube ANDROID JSON invalid: {e}"))?;

    let status = body
        .pointer("/playabilityStatus/status")
        .and_then(|v| v.as_str())
        .unwrap_or("UNKNOWN");
    if status != "OK" {
        let reason = body
            .pointer("/playabilityStatus/reason")
            .and_then(|v| v.as_str())
            .unwrap_or(status);
        return Err(format!("YouTube ANDROID: {reason}"));
    }

    // 1. If user supplied a PO Token or Cookie, check high-bitrate adaptive audio FIRST (verified open-range)
    if !accounts.youtube_po_token.trim().is_empty() || !accounts.youtube_cookie.trim().is_empty() {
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
            audio_cands.sort_by(|a, b| b.0.cmp(&a.0));
            for (bitrate, mime_type, url) in audio_cands.into_iter().take(2) {
                if probe_open_range_playable(client, &url, UA_ANDROID).await {
                    let kbps = (bitrate / 1000).max(96);
                    let codec_name = if mime_type.contains("webm") { "Opus" } else { "AAC" };
                    return Ok(ResolvedStream {
                        url,
                        mime_type,
                        bitrate,
                        is_hls: false,
                        quality_label: format!("YouTube · {codec_name} {kbps}k"),
                        user_agent: UA_ANDROID.to_string(),
                        referer: None,
                        auth_header: None,
                        provider: ProviderKind::Youtube,
                        cached_at_epoch: epoch_now(),
                    });
                }
            }
        }
    }

    // 2. Primary reliable 2026 stream: progressive formats (itag 18 MP4 with AAC audio — unblocked full-song 206!)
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
        // Prefer standard itag 18 (lowest video overhead, full AAC audio)
        prog_cands.sort_by_key(|c| c.0);

        for (bitrate, mime_type, url) in prog_cands {
            if probe_open_range_playable(client, &url, UA_ANDROID).await {
                return Ok(ResolvedStream {
                    url,
                    mime_type,
                    bitrate: bitrate.min(192_000).max(96_000),
                    is_hls: false,
                    quality_label: "YouTube · AAC Direct".into(),
                    user_agent: UA_ANDROID.to_string(),
                    referer: None,
                    auth_header: None,
                    provider: ProviderKind::Youtube,
                    cached_at_epoch: epoch_now(),
                });
            }
        }
    }

    // 3. Opportunistically check if adaptive audio is open on this IP/video (verified via open-range!)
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
        audio_cands.sort_by(|a, b| b.0.cmp(&a.0));
        if let Some((bitrate, mime_type, url)) = audio_cands.into_iter().next() {
            if probe_open_range_playable(client, &url, UA_ANDROID).await {
                let kbps = (bitrate / 1000).max(96);
                let codec_name = if mime_type.contains("webm") { "Opus" } else { "AAC" };
                return Ok(ResolvedStream {
                    url,
                    mime_type,
                    bitrate,
                    is_hls: false,
                    quality_label: format!("YouTube · {codec_name} {kbps}k"),
                    user_agent: UA_ANDROID.to_string(),
                    referer: None,
                    auth_header: None,
                    provider: ProviderKind::Youtube,
                    cached_at_epoch: epoch_now(),
                });
            }
        }
    }

    Err("YouTube returned no open-range playable stream for this video ID".into())
}

async fn try_custom_invidious(
    client: &Client,
    video_id: &str,
    base: &str,
) -> Result<ResolvedStream, String> {
    let clean_base = base.trim().trim_end_matches('/');
    if clean_base.is_empty() {
        return Err("No Invidious instance configured".into());
    }
    let url = format!("{clean_base}/api/v1/videos/{video_id}?local=true");
    let res = client
        .get(&url)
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
        if probe_open_range_playable(client, &full_url, UA_WEB).await {
            let mime = typ.split(';').next().unwrap_or("audio/mp4").trim().to_string();
            return Ok(ResolvedStream {
                url: full_url,
                mime_type: mime,
                bitrate: 160_000,
                is_hls: false,
                quality_label: "YouTube · Invidious".into(),
                user_agent: UA_WEB.to_string(),
                referer: None,
                auth_header: None,
                provider: ProviderKind::Youtube,
                cached_at_epoch: epoch_now(),
            });
        }
    }
    Err("Custom Invidious instance returned no playable audio".into())
}

pub async fn resolve_audio_stream(
    client: &Client,
    video_id: &str,
    accounts: &LinkedAccounts,
) -> Result<ResolvedStream, String> {
    // Attempt 1: ANDROID player (progressive itag=18 + verified adaptive if linked)
    if let Ok(stream) = try_android_player(client, video_id, accounts).await {
        return Ok(stream);
    }

    // Attempt 2: Retry once (YouTube intermittently A/B omits progressive `formats` on first call)
    if let Ok(stream) = try_android_player(client, video_id, accounts).await {
        return Ok(stream);
    }

    // Attempt 3: Optional custom Invidious instance linked by user
    if !accounts.invidious_instance.trim().is_empty() {
        if let Ok(stream) =
            try_custom_invidious(client, video_id, &accounts.invidious_instance).await
        {
            return Ok(stream);
        }
    }

    Err(format!(
        "No unblocked YouTube stream for video {video_id}"
    ))
}
