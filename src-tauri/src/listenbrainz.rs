use reqwest::Client;
use serde_json::Value;

use crate::models::{ProviderKind, Track};

const BASE_URL: &str = "https://api.listenbrainz.org/1";

pub async fn fetch_recent_listens(client: &Client, username: &str, count: usize) -> Result<Vec<Track>, String> {
    let user = username.trim();
    if user.is_empty() {
        return Err("ListenBrainz username is empty.".into());
    }
    let url = format!("{BASE_URL}/user/{user}/listens?count={count}");
    let resp = client
        .get(&url)
        .header("User-Agent", "Cadence/1.0 (ListenBrainz reader)")
        .header("Accept", "application/json")
        .send()
        .await
        .map_err(|e| format!("ListenBrainz request failed: {e}"))?;

    if !resp.status().is_success() {
        return Err(format!("ListenBrainz HTTP {}", resp.status().as_u16()));
    }

    let body: Value = resp
        .json()
        .await
        .map_err(|e| format!("Invalid ListenBrainz JSON: {e}"))?;

    let listens = body
        .pointer("/payload/listens")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();

    let mut tracks = Vec::with_capacity(listens.len());
    for (idx, item) in listens.iter().enumerate() {
        let meta = item.get("track_metadata").unwrap_or(&Value::Null);
        let extra = meta.get("additional_info").unwrap_or(&Value::Null);

        let title = meta
            .get("track_name")
            .and_then(|v| v.as_str())
            .unwrap_or("Unknown")
            .to_string();
        let artist = meta
            .get("artist_name")
            .and_then(|v| v.as_str())
            .unwrap_or("Unknown artist")
            .to_string();
        let album = meta
            .get("release_name")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let duration_ms = extra
            .get("duration_ms")
            .and_then(|v| v.as_u64())
            .unwrap_or(0);
        let service = extra
            .get("music_service")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());
        let played_at = item
            .get("listened_at")
            .and_then(|v| v.as_i64())
            .map(|ts| format!("{ts}"));

        tracks.push(Track {
            id: format!("lb-{user}-{idx}-{}", title.len()),
            title: title.clone(),
            artist: artist.clone(),
            album,
            duration_ms,
            artwork_url: String::new(),
            provider: ProviderKind::ListenBrainz,
            source_id: format!("{title} {artist}"),
            external_url: String::new(),
            played_at,
            platform: service,
        });
    }

    Ok(tracks)
}
