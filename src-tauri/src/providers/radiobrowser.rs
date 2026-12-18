use reqwest::Client;
use serde_json::Value;
use std::sync::{LazyLock, RwLock};
use std::time::{Duration, Instant};

use crate::models::{ProviderKind, ResolvedStream, Track};
use crate::providers::{enc_q, epoch_now};

const RADIO_HOSTS: &[&str] = &[
    "https://de1.api.radio-browser.info",
    "https://fi1.api.radio-browser.info",
    "https://nl1.api.radio-browser.info",
];
const BEST_HOST_TTL: Duration = Duration::from_secs(600);
static BEST_RADIO_HOST: LazyLock<RwLock<Option<(&'static str, Instant)>>> = LazyLock::new(|| RwLock::new(None));

fn parse_station(item: &Value) -> Option<Track> {
    let uuid = item.get("stationuuid").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty())?;
    let name = item.get("name").and_then(Value::as_str)?.trim().to_string();
    if name.is_empty() { return None; }
    let url = item.get("url_resolved").and_then(Value::as_str)
        .filter(|s| (s.starts_with("http://") || s.starts_with("https://")) && crate::stream_proxy::validate_public_http_url(s).is_ok())?.to_string();
    let tags = item.get("tags").and_then(Value::as_str).unwrap_or("Live Radio")
        .split(',').take(3).map(str::trim).filter(|s| !s.is_empty()).collect::<Vec<_>>().join(" · ");
    let country = item.get("country").and_then(Value::as_str).unwrap_or("");
    let bitrate = item.get("bitrate").and_then(Value::as_u64).unwrap_or(128);
    let codec = item.get("codec").and_then(Value::as_str).unwrap_or("MP3");
    Some(Track {
        id: format!("radio-{uuid}"), title: name,
        artist: if tags.is_empty() { "24/7 Live Radio".into() } else { tags },
        album: if country.is_empty() { format!("{codec} {bitrate}k Live") } else { format!("{country} · {codec} {bitrate}k") },
        duration_ms: 0,
        artwork_url: item.get("favicon").and_then(Value::as_str).filter(|s| s.starts_with("http://") || s.starts_with("https://")).unwrap_or("").into(),
        provider: ProviderKind::Radio, source_id: url.clone(), external_url: url,
        played_at: None, platform: Some("LIVE".into()),
    })
}

async fn query_single_mirror(client: &Client, host: &'static str, path: &str) -> Result<Vec<Track>, String> {
    let resp = client
        .get(format!("{host}{path}"))
        .timeout(Duration::from_secs(8))
        .header("User-Agent", "Cadence/1.0 (Desktop Music Player)")
        .header("Accept", "application/json")
        .send()
        .await
        .map_err(|e| format!("Radio error: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("Radio HTTP {}", resp.status().as_u16()));
    }
    let items = resp.json::<Vec<Value>>().await.map_err(|e| format!("Radio JSON error: {e}"))?;
    if items.is_empty() {
        return Ok(Vec::new());
    }
    let tracks: Vec<Track> = items
        .iter()
        .filter(|s| s.get("hls").and_then(Value::as_i64).unwrap_or(0) == 0)
        .filter_map(parse_station)
        .collect();
    if tracks.is_empty() {
        Err("Radio mirror returned no playable stations".into())
    } else {
        Ok(tracks)
    }
}

async fn query_radio_endpoint(client: &Client, path: &str) -> Result<Vec<Track>, String> {
    // Fast path: try recently verified fastest mirror first.
    let cached_host = BEST_RADIO_HOST
        .read()
        .ok()
        .and_then(|g| g.filter(|(_, ts)| ts.elapsed() < BEST_HOST_TTL).map(|(h, _)| h));
    if let Some(host) = cached_host {
        if let Ok(tracks) = query_single_mirror(client, host, path).await {
            return Ok(tracks);
        }
        if let Ok(mut g) = BEST_RADIO_HOST.write() {
            if g.map(|(h, _)| h) == Some(host) {
                *g = None;
            }
        }
    }
    // Race all remaining mirrors concurrently and remember the winner.
    let mut set: tokio::task::JoinSet<(&'static str, Result<Vec<Track>, String>)> = tokio::task::JoinSet::new();
    for &host in RADIO_HOSTS {
        if cached_host == Some(host) { continue; }
        let (c, p) = (client.clone(), path.to_string());
        set.spawn(async move { (host, query_single_mirror(&c, host, &p).await) });
    }
    let mut last_err = "Radio-Browser mirrors unreachable".to_string();
    while let Some(joined) = set.join_next().await {
        if let Ok((host, res)) = joined {
            match res {
                Ok(tracks) => {
                    set.abort_all();
                    if let Ok(mut g) = BEST_RADIO_HOST.write() {
                        *g = Some((host, Instant::now()));
                    }
                    return Ok(tracks);
                }
                Err(e) => last_err = e,
            }
        }
    }
    Err(last_err)
}

pub async fn search(client: &Client, query: &str, limit: usize) -> Result<Vec<Track>, String> {
    let enc = enc_q(query.trim());
    let by_tag = format!("/json/stations/search?tag={enc}&order=clickcount&reverse=true&hidebroken=true&limit={limit}");
    let by_name = format!("/json/stations/search?name={enc}&order=clickcount&reverse=true&hidebroken=true&limit={limit}");
    let tag_fut = query_radio_endpoint(client, &by_tag);
    let name_fut = query_radio_endpoint(client, &by_name);
    tokio::pin!(tag_fut, name_fut);
    tokio::select! {
        tag_res = &mut tag_fut => {
            if let Ok(list) = tag_res {
                if !list.is_empty() { return Ok(list); }
            }
            name_fut.await
        }
        name_res = &mut name_fut => {
            match name_res {
                Ok(name_list) if !name_list.is_empty() => {
                    if let Ok(Ok(tag_list)) = tokio::time::timeout(Duration::from_millis(500), &mut tag_fut).await {
                        if !tag_list.is_empty() { return Ok(tag_list); }
                    }
                    Ok(name_list)
                }
                err_or_empty => match tag_fut.await {
                    Ok(tag_list) if !tag_list.is_empty() => Ok(tag_list),
                    _ => err_or_empty,
                }
            }
        }
    }
}

pub async fn fetch_featured_stations(client: &Client, limit: usize) -> Result<Vec<Track>, String> {
    let path = format!("/json/stations/search?tag=lofi,synthwave,jazz,chillout,electronic,classical&order=clickcount&reverse=true&hidebroken=true&limit={limit}");
    if let Ok(list) = query_radio_endpoint(client, &path).await { if !list.is_empty() { return Ok(list); } }
    query_radio_endpoint(client, &format!("/json/stations/topclick/{limit}?hidebroken=true")).await
}

pub async fn resolve_audio_stream(client: &Client, stream_url: &str) -> Result<ResolvedStream, String> {
    crate::stream_proxy::validate_public_http_url_dns(stream_url).await?;
    let resp = match client.head(stream_url).timeout(Duration::from_secs(5)).header("User-Agent", "Cadence/1.0").send().await {
        Ok(r) if r.status().is_success() => r,
        _ => client.get(stream_url).timeout(Duration::from_secs(8)).header("User-Agent", "Cadence/1.0")
            .header("Range", "bytes=0-1").send().await.map_err(|e| format!("Radio station unreachable: {e}"))?,
    };
    let code = resp.status().as_u16();
    if !resp.status().is_success() && code != 206 { return Err(format!("Radio station HTTP {code}")); }
    if !crate::stream_proxy::is_response_public_ip(&resp) {
        return Err("Radio station redirected to disallowed private host".into());
    }
    let mut final_url = resp.url().to_string();
    crate::stream_proxy::validate_public_http_url(&final_url)?;
    let mut ct = resp.headers().get("content-type").and_then(|v| v.to_str().ok()).unwrap_or("audio/mpeg")
        .split(';').next().unwrap_or("audio/mpeg").trim().to_string();
    let ct_low = ct.to_ascii_lowercase();
    if ct_low.starts_with("text/html") || ct_low.starts_with("application/json") {
        return Err("Radio station returned non-audio page".into());
    }
    let path_low = url::Url::parse(&final_url)
        .map(|u| u.path().to_ascii_lowercase())
        .unwrap_or_else(|_| final_url.to_ascii_lowercase());
    let is_plain_m3u = (path_low.ends_with(".m3u") || ct_low == "audio/x-mpegurl")
        && !path_low.ends_with(".m3u8") && !ct_low.contains("vnd.apple.mpegurl");
    let is_pls = path_low.ends_with(".pls") || ct_low == "audio/x-scpls";
    drop(resp);

    if is_plain_m3u || is_pls {
        if let Ok(r) = client.get(&final_url).timeout(Duration::from_secs(6)).header("User-Agent", "Cadence/1.0").send().await {
            if r.status().is_success() && crate::stream_proxy::is_response_public_ip(&r) {
                if let Ok(body) = crate::stream_proxy::read_text_capped(r, 64 * 1024, Duration::from_secs(5)).await {
                    if !body.contains("#EXT-X-") {
                        let target = if is_pls {
                            body.lines().map(str::trim).find_map(|l| {
                                let low = l.to_ascii_lowercase();
                                if low.starts_with("file") {
                                    l.split_once('=').map(|(_, v)| v.trim()).filter(|v| v.starts_with("http://") || v.starts_with("https://"))
                                } else { None }
                            })
                        } else {
                            body.lines().map(str::trim)
                                .find(|l| !l.is_empty() && !l.starts_with('#') && (l.starts_with("http://") || l.starts_with("https://")))
                        };
                        if let Some(target) = target {
                            if crate::stream_proxy::validate_public_http_url_dns(target).await.is_ok() {
                                final_url = target.into();
                                ct = "audio/mpeg".into();
                            }
                        }
                    }
                }
            }
        }
    }
    let final_path_low = url::Url::parse(&final_url)
        .map(|u| u.path().to_ascii_lowercase())
        .unwrap_or_else(|_| final_url.to_ascii_lowercase());
    let is_hls = ct.to_ascii_lowercase().contains("vnd.apple.mpegurl")
        || final_path_low.ends_with(".m3u8");
    Ok(ResolvedStream {
        url: final_url, mime_type: ct, bitrate: 128_000, is_hls,
        quality_label: "Live Radio · Stream".into(), user_agent: "Cadence/1.0".into(),
        referer: None, auth_header: None, provider: ProviderKind::Radio,
        cached_at_epoch: epoch_now(), warmed_head: None,
    })
}
