use reqwest::Client;
use serde_json::Value;
use std::time::Duration;

use crate::models::{LinkedAccounts, ProviderKind, ResolvedStream, Track};
use crate::providers::{enc_q, epoch_now};

pub async fn search(client: &Client, query: &str, limit: usize, acc: &LinkedAccounts) -> Result<Vec<Track>, String> {
    let cid = acc.jamendo_client_id.trim();
    if cid.is_empty() { return Ok(Vec::new()); }
    let r = client.get(format!("https://api.jamendo.com/v3.0/tracks/?client_id={}&format=json&limit={limit}&search={}&audioformat=mp32", enc_q(cid), enc_q(query.trim())))
        .timeout(Duration::from_secs(14)).header("User-Agent", "Cadence/1.0").send().await.map_err(|e| format!("Jamendo search failed: {e}"))?;
    if !r.status().is_success() { return Err(format!("Jamendo HTTP {}", r.status().as_u16())); }
    let body: Value = r.json().await.map_err(|e| format!("Jamendo JSON error: {e}"))?;
    Ok(body["results"].as_array().map(Vec::as_slice).unwrap_or(&[]).iter().filter_map(|it| {
        let id = it.get("id").and_then(|v| v.as_str().map(String::from).or_else(|| v.as_u64().map(|n| n.to_string())))?;
        let audio = it["audio"].as_str().filter(|s| s.starts_with("http://") || s.starts_with("https://"))?;
        Some(Track { id: format!("jm-{id}"), title: it["name"].as_str().unwrap_or("Unknown").into(), artist: it["artist_name"].as_str().unwrap_or("Jamendo Artist").into(), album: it["album_name"].as_str().unwrap_or("").into(), duration_ms: it["duration"].as_u64().unwrap_or(0).saturating_mul(1000), artwork_url: it["image"].as_str().unwrap_or("").into(), provider: ProviderKind::Jamendo, source_id: audio.into(), external_url: it["shareurl"].as_str().unwrap_or("").into(), played_at: None, platform: None })
    }).collect())
}

pub async fn resolve_audio_stream(client: &Client, url: &str) -> Result<ResolvedStream, String> {
    crate::stream_proxy::validate_public_http_url_dns(url).await?;
    let r = client.get(url).timeout(Duration::from_secs(14)).header("User-Agent", "Cadence/1.0").header("Range", "bytes=0-1").send().await.map_err(|e| format!("Jamendo stream error: {e}"))?;
    let code = r.status().as_u16();
    if code != 200 && code != 206 { return Err(format!("Jamendo HTTP {code}")); }
    let ct = r.headers().get("content-type").and_then(|v| v.to_str().ok()).unwrap_or("").to_ascii_lowercase();
    if ct.starts_with("text/") || ct.starts_with("application/json") || ct.starts_with("application/xml") { return Err("Jamendo returned non-audio content".into()); }
    if !crate::stream_proxy::is_response_public_ip(&r) { return Err("Jamendo redirected to disallowed private host".into()); }
    let fu = r.url().to_string();
    crate::stream_proxy::validate_public_http_url(&fu)?;
    if code == 206 { let _ = tokio::time::timeout(Duration::from_secs(5), r.bytes()).await; }
    let mime = ct.split(';').next().map(str::trim).filter(|s| s.starts_with("audio/")).unwrap_or("audio/mpeg");
    Ok(ResolvedStream { url: fu, mime_type: mime.into(), bitrate: 192_000, is_hls: false, quality_label: "Jamendo · MP3 192k".into(), user_agent: "Cadence/1.0".into(), referer: None, auth_header: None, provider: ProviderKind::Jamendo, cached_at_epoch: epoch_now(), warmed_head: None })
}
