use reqwest::Client;
use serde_json::Value;
use std::time::{SystemTime, UNIX_EPOCH};

use crate::models::{ProviderKind, ResolvedStream, Track};

const RADIO_HOSTS: &[&str] = &[
    "https://de1.api.radio-browser.info",
    "https://fi1.api.radio-browser.info",
    "https://nl1.api.radio-browser.info",
];

fn epoch_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn parse_station(item: &Value) -> Option<Track> {
    let uuid = item.get("stationuuid").and_then(|v| v.as_str())?;
    let name = item.get("name").and_then(|v| v.as_str())?.trim().to_string();
    let url = item
        .get("url_resolved")
        .and_then(|v| v.as_str())
        .filter(|s| s.starts_with("http"))?
        .to_string();
    let tags = item
        .get("tags")
        .and_then(|v| v.as_str())
        .unwrap_or("Live Radio")
        .split(',')
        .take(3)
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(" · ");
    let country = item
        .get("country")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let bitrate = item.get("bitrate").and_then(|v| v.as_u64()).unwrap_or(128);
    let codec = item
        .get("codec")
        .and_then(|v| v.as_str())
        .unwrap_or("MP3");
    let favicon = item
        .get("favicon")
        .and_then(|v| v.as_str())
        .filter(|s| s.starts_with("http"))
        .unwrap_or("")
        .to_string();

    Some(Track {
        id: format!("radio-{uuid}"),
        title: name,
        artist: if tags.is_empty() {
            "24/7 Live Radio".into()
        } else {
            tags
        },
        album: if country.is_empty() {
            format!("{codec} {bitrate}k Live")
        } else {
            format!("{country} · {codec} {bitrate}k")
        },
        duration_ms: 0,
        artwork_url: favicon,
        provider: ProviderKind::Radio,
        source_id: url.clone(),
        external_url: url,
        played_at: None,
        platform: Some("LIVE".into()),
    })
}

async fn query_radio_endpoint(client: &Client, path: &str) -> Result<Vec<Track>, String> {
    let mut last_err = String::from("Radio-Browser mirrors unreachable");
    for host in RADIO_HOSTS {
        let url = format!("{host}{path}");
        match client
            .get(&url)
            .timeout(std::time::Duration::from_secs(8))
            .header("User-Agent", "Cadence/1.0 (Desktop Music Player)")
            .header("Accept", "application/json")
            .send()
            .await
        {
            Ok(resp) if resp.status().is_success() => {
                if let Ok(items) = resp.json::<Vec<Value>>().await {
                    let tracks: Vec<Track> = items
                        .iter()
                        .filter(|s| s.get("hls").and_then(|v| v.as_i64()).unwrap_or(0) == 0)
                        .filter_map(parse_station)
                        .collect();
                    if !tracks.is_empty() {
                        return Ok(tracks);
                    }
                }
            }
            Ok(resp) => last_err = format!("Radio HTTP {}", resp.status().as_u16()),
            Err(e) => last_err = format!("Radio error: {e}"),
        }
    }
    Err(last_err)
}

pub async fn search(client: &Client, query: &str, limit: usize) -> Result<Vec<Track>, String> {
    let enc: String = url::form_urlencoded::byte_serialize(query.trim().as_bytes()).collect();
    let by_tag = format!(
        "/json/stations/search?tag={enc}&order=clickcount&reverse=true&hidebroken=true&limit={limit}"
    );
    if let Ok(list) = query_radio_endpoint(client, &by_tag).await {
        if !list.is_empty() {
            return Ok(list);
        }
    }
    let by_name = format!(
        "/json/stations/search?name={enc}&order=clickcount&reverse=true&hidebroken=true&limit={limit}"
    );
    query_radio_endpoint(client, &by_name).await
}

pub async fn fetch_featured_stations(client: &Client, limit: usize) -> Result<Vec<Track>, String> {
    let path = format!(
        "/json/stations/search?tag=lofi,synthwave,jazz,chillout,electronic,classical&order=clickcount&reverse=true&hidebroken=true&limit={limit}"
    );
    if let Ok(list) = query_radio_endpoint(client, &path).await {
        if !list.is_empty() {
            return Ok(list);
        }
    }
    let fallback = format!("/json/stations/topclick/{limit}?hidebroken=true");
    query_radio_endpoint(client, &fallback).await
}

pub async fn resolve_audio_stream(
    client: &Client,
    stream_url: &str,
) -> Result<ResolvedStream, String> {
    crate::stream_proxy::validate_public_http_url(stream_url)?;
    let head_resp = client
        .head(stream_url)
        .timeout(std::time::Duration::from_secs(5))
        .header("User-Agent", "Cadence/1.0")
        .send()
        .await;
    let resp = match head_resp {
        Ok(r) if r.status().is_success() => r,
        _ => client
            .get(stream_url)
            .timeout(std::time::Duration::from_secs(8))
            .header("User-Agent", "Cadence/1.0")
            .header("Range", "bytes=0-1")
            .send()
            .await
            .map_err(|e| format!("Radio station unreachable: {e}"))?,
    };
    let code = resp.status().as_u16();
    if !resp.status().is_success() && code != 206 {
        return Err(format!("Radio station HTTP {code}"));
    }
    let mut final_url = resp.url().to_string();
    crate::stream_proxy::validate_public_http_url(&final_url)?;
    let mut ct = resp
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("audio/mpeg")
        .split(';')
        .next()
        .unwrap_or("audio/mpeg")
        .trim()
        .to_string();
    let ct_low = ct.to_ascii_lowercase();
    if ct_low.starts_with("text/html") || ct_low.starts_with("application/json") {
        return Err("Radio station returned non-audio page".into());
    }
    let url_low = final_url.to_ascii_lowercase();
    let is_plain_m3u = (url_low.ends_with(".m3u") || ct_low == "audio/x-mpegurl")
        && !url_low.contains(".m3u8")
        && !ct_low.contains("vnd.apple.mpegurl");
    drop(resp);

    // Unwrap plain Icecast .m3u playlists to their underlying progressive stream URL instead of feeding to hls.js
    if is_plain_m3u {
        if let Ok(m3u_resp) = client
            .get(&final_url)
            .timeout(std::time::Duration::from_secs(6))
            .header("User-Agent", "Cadence/1.0")
            .send()
            .await
        {
            if let Ok(body) = m3u_resp.text().await {
                if !body.contains("#EXT-X-") {
                    if let Some(target) = body
                        .lines()
                        .map(str::trim)
                        .find(|l| !l.is_empty() && !l.starts_with('#') && (l.starts_with("http://") || l.starts_with("https://")))
                    {
                        if crate::stream_proxy::validate_public_http_url(target).is_ok() {
                            final_url = target.to_string();
                            ct = "audio/mpeg".to_string();
                        }
                    }
                }
            }
        }
    }

    let final_low = final_url.to_ascii_lowercase();
    let is_hls = ct.to_ascii_lowercase().contains("vnd.apple.mpegurl")
        || stream_url.to_ascii_lowercase().contains(".m3u8")
        || final_low.contains(".m3u8");

    Ok(ResolvedStream {
        url: final_url,
        mime_type: ct,
        bitrate: 128_000,
        is_hls,
        quality_label: "Live Radio · Stream".into(),
        user_agent: "Cadence/1.0".into(),
        referer: None,
        auth_header: None,
        provider: ProviderKind::Radio,
        cached_at_epoch: epoch_now(),
        warmed_head: None,
    })
}
