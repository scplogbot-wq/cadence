use regex::Regex;
use reqwest::Client;
use serde_json::Value;
use std::sync::LazyLock;

use crate::models::{ImportedPlaylist, ProviderKind, Track};

static DEEZER_URL_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)deezer\.com/(?:[a-z-]+/)?(playlist|album|track)/(\d+)").expect("regex")
});

pub fn parse_deezer_url(input: &str) -> Option<(String, String)> {
    let cap = DEEZER_URL_RE.captures(input.trim())?;
    Some((cap[1].to_ascii_lowercase(), cap[2].to_string()))
}

fn parse_deezer_track(item: &Value, fallback_album: &str, fallback_art: &str) -> Option<Track> {
    let id = item.get("id").and_then(|v| v.as_u64()).unwrap_or(0);
    if id == 0 {
        return None;
    }
    let title = item.get("title").and_then(|v| v.as_str())?.trim().to_string();
    if title.is_empty() {
        return None;
    }
    let artist = item
        .pointer("/artist/name")
        .and_then(|v| v.as_str())
        .unwrap_or("Unknown artist")
        .to_string();
    let album = item
        .pointer("/album/title")
        .and_then(|v| v.as_str())
        .unwrap_or(fallback_album)
        .to_string();
    let art = item
        .pointer("/album/cover_big")
        .and_then(|v| v.as_str())
        .or_else(|| item.pointer("/album/cover_medium").and_then(|v| v.as_str()))
        .or_else(|| item.pointer("/artist/picture_big").and_then(|v| v.as_str()))
        .unwrap_or(fallback_art)
        .to_string();
    let duration_sec = item.get("duration").and_then(|v| v.as_u64()).unwrap_or(0);
    let link = item
        .get("link")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();

    Some(Track {
        id: format!("dz-{id}"),
        title: title.clone(),
        artist: artist.clone(),
        album,
        duration_ms: duration_sec * 1000,
        artwork_url: art,
        provider: ProviderKind::Deezer,
        source_id: format!("{title} {artist}"),
        external_url: link,
        played_at: None,
        platform: Some("DEEZER".into()),
    })
}

pub async fn search(client: &Client, query: &str, limit: usize) -> Result<Vec<Track>, String> {
    let enc: String = url::form_urlencoded::byte_serialize(query.as_bytes()).collect();
    let url = format!("https://api.deezer.com/search?q={enc}&limit={limit}");
    let resp = client
        .get(&url)
        .timeout(std::time::Duration::from_secs(14))
        .header("Accept", "application/json")
        .send()
        .await
        .map_err(|e| format!("Deezer search failed: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("Deezer HTTP {}", resp.status().as_u16()));
    }
    let body: Value = resp
        .json()
        .await
        .map_err(|e| format!("Deezer JSON error: {e}"))?;
    if let Some(err_msg) = body.pointer("/error/message").and_then(|v| v.as_str()) {
        return Err(format!("Deezer: {err_msg}"));
    }
    let items = body
        .get("data")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    Ok(items
        .iter()
        .filter_map(|x| parse_deezer_track(x, "", ""))
        .collect())
}

pub async fn import_deezer_url(client: &Client, raw_url: &str) -> Result<ImportedPlaylist, String> {
    let (kind, id) = parse_deezer_url(raw_url)
        .ok_or_else(|| "Not a valid Deezer playlist or album URL".to_string())?;
    let url = format!("https://api.deezer.com/{kind}/{id}");
    let resp = client
        .get(&url)
        .timeout(std::time::Duration::from_secs(14))
        .header("Accept", "application/json")
        .send()
        .await
        .map_err(|e| format!("Deezer import failed: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("Deezer HTTP {}", resp.status().as_u16()));
    }
    let body: Value = resp
        .json()
        .await
        .map_err(|e| format!("Deezer JSON error: {e}"))?;
    if let Some(err_msg) = body.pointer("/error/message").and_then(|v| v.as_str()) {
        return Err(format!("Deezer: {err_msg}"));
    }

    if kind == "track" {
        if let Some(t) = parse_deezer_track(&body, "", "") {
            return Ok(ImportedPlaylist {
                name: t.title.clone(),
                source: "Deezer".into(),
                artwork_url: t.artwork_url.clone(),
                tracks: vec![t],
            });
        }
        return Err("Deezer track could not be parsed.".into());
    }

    let name = body
        .get("title")
        .and_then(|v| v.as_str())
        .unwrap_or("Deezer Import")
        .to_string();
    let art = body
        .get("picture_big")
        .or_else(|| body.get("cover_big"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let items = body
        .pointer("/tracks/data")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();

    let album_fallback = if kind == "album" { name.as_str() } else { "" };
    let mut tracks: Vec<Track> = items
        .iter()
        .filter_map(|x| parse_deezer_track(x, album_fallback, &art))
        .collect();

    let mut next_page = body
        .pointer("/tracks/next")
        .and_then(|v| v.as_str())
        .map(str::to_string);
    let mut page_count = 0usize;
    while let Some(next_url) = next_page.take() {
        if page_count >= 6 || tracks.len() >= 300 || !next_url.starts_with("https://api.deezer.com/") {
            break;
        }
        page_count += 1;
        let Ok(page_resp) = client
            .get(&next_url)
            .timeout(std::time::Duration::from_secs(14))
            .header("Accept", "application/json")
            .send()
            .await
        else {
            break;
        };
        if !page_resp.status().is_success() {
            break;
        }
        let Ok(page_body) = page_resp.json::<Value>().await else {
            break;
        };
        if let Some(arr) = page_body.get("data").and_then(|v| v.as_array()) {
            tracks.extend(
                arr.iter()
                    .filter_map(|x| parse_deezer_track(x, album_fallback, &art)),
            );
        }
        next_page = page_body
            .get("next")
            .and_then(|v| v.as_str())
            .map(str::to_string);
    }

    if tracks.is_empty() {
        return Err("Deezer link returned no tracks.".into());
    }

    Ok(ImportedPlaylist {
        name,
        source: "Deezer".into(),
        artwork_url: art,
        tracks,
    })
}
