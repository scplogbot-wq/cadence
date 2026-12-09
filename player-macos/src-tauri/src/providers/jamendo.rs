use reqwest::Client;
use serde_json::Value;
use std::time::{SystemTime, UNIX_EPOCH};

use crate::models::{LinkedAccounts, ProviderKind, ResolvedStream, Track};

fn epoch_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

pub async fn search(
    client: &Client,
    query: &str,
    limit: usize,
    accounts: &LinkedAccounts,
) -> Result<Vec<Track>, String> {
    let cid = accounts.jamendo_client_id.trim();
    if cid.is_empty() {
        return Ok(Vec::new());
    }
    let enc: String = url::form_urlencoded::byte_serialize(query.trim().as_bytes()).collect();
    let url = format!(
        "https://api.jamendo.com/v3.0/tracks/?client_id={cid}&format=json&limit={limit}&search={enc}&audioformat=mp32"
    );
    let resp = client
        .get(&url)
        .timeout(std::time::Duration::from_secs(14))
        .header("User-Agent", "Cadence/1.0")
        .send()
        .await
        .map_err(|e| format!("Jamendo search failed: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("Jamendo HTTP {}", resp.status().as_u16()));
    }
    let body: Value = resp
        .json()
        .await
        .map_err(|e| format!("Jamendo JSON error: {e}"))?;
    let items = body
        .get("results")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();

    let mut out = Vec::new();
    for item in items {
        let Some(id) = item.get("id").and_then(|v| v.as_str()) else {
            continue;
        };
        let Some(audio) = item.get("audio").and_then(|v| v.as_str()) else {
            continue;
        };
        if !audio.starts_with("http") {
            continue;
        }
        let title = item
            .get("name")
            .and_then(|v| v.as_str())
            .unwrap_or("Unknown")
            .to_string();
        let artist = item
            .get("artist_name")
            .and_then(|v| v.as_str())
            .unwrap_or("Jamendo Artist")
            .to_string();
        let album = item
            .get("album_name")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let dur_sec = item.get("duration").and_then(|v| v.as_u64()).unwrap_or(0);
        let art = item
            .get("image")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let share = item
            .get("shareurl")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();

        out.push(Track {
            id: format!("jm-{id}"),
            title,
            artist,
            album,
            duration_ms: dur_sec * 1000,
            artwork_url: art,
            provider: ProviderKind::Jamendo,
            source_id: audio.to_string(),
            external_url: share,
            played_at: None,
            platform: None,
        });
    }
    Ok(out)
}

pub async fn resolve_audio_stream(
    client: &Client,
    audio_url: &str,
) -> Result<ResolvedStream, String> {
    crate::stream_proxy::validate_public_http_url(audio_url)?;
    let resp = client
        .get(audio_url)
        .timeout(std::time::Duration::from_secs(14))
        .header("User-Agent", "Cadence/1.0")
        .header("Range", "bytes=0-1")
        .send()
        .await
        .map_err(|e| format!("Jamendo stream error: {e}"))?;
    let code = resp.status().as_u16();
    if code != 200 && code != 206 {
        return Err(format!("Jamendo HTTP {code}"));
    }
    let final_url = resp.url().to_string();
    crate::stream_proxy::validate_public_http_url(&final_url)?;
    if code == 206 {
        let _ = tokio::time::timeout(std::time::Duration::from_secs(5), resp.bytes()).await;
    }
    Ok(ResolvedStream {
        url: final_url,
        mime_type: "audio/mpeg".into(),
        bitrate: 192_000,
        is_hls: false,
        quality_label: "Jamendo · MP3 192k".into(),
        user_agent: "Cadence/1.0".into(),
        referer: None,
        auth_header: None,
        provider: ProviderKind::Jamendo,
        cached_at_epoch: epoch_now(),
        warmed_head: None,
    })
}
