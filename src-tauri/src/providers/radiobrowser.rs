use reqwest::Client;
use serde_json::Value;
use std::sync::{LazyLock, RwLock};
use std::time::{Duration, Instant};

use crate::models::{ProviderKind, ResolvedStream, Track};
use crate::providers::{enc_q, epoch_now};

const RADIO_HOSTS: &[&str] = &["https://de1.api.radio-browser.info", "https://fi1.api.radio-browser.info", "https://nl1.api.radio-browser.info"];
static BEST_RADIO_HOST: LazyLock<RwLock<Option<(&'static str, Instant)>>> = LazyLock::new(|| RwLock::new(None));

fn parse_station(it: &Value) -> Option<Track> {
    let (uuid, name) = (it["stationuuid"].as_str().map(str::trim).filter(|s| !s.is_empty())?, it["name"].as_str()?.trim().to_string());
    if name.is_empty() { return None; }
    let url = it["url_resolved"].as_str().filter(|s| (s.starts_with("http://") || s.starts_with("https://")) && crate::stream_proxy::validate_public_http_url(s).is_ok())?.to_string();
    let tags = it["tags"].as_str().unwrap_or("Live Radio").split(',').take(3).map(str::trim).filter(|s| !s.is_empty()).collect::<Vec<_>>().join(" · ");
    let (country, br, codec) = (it["country"].as_str().unwrap_or(""), it["bitrate"].as_u64().unwrap_or(128), it["codec"].as_str().unwrap_or("MP3"));
    Some(Track {
        id: format!("radio-{uuid}"), title: name, artist: if tags.is_empty() { "24/7 Live Radio".into() } else { tags },
        album: if country.is_empty() { format!("{codec} {br}k Live") } else { format!("{country} · {codec} {br}k") }, duration_ms: 0,
        artwork_url: it["favicon"].as_str().filter(|s| s.starts_with("http://") || s.starts_with("https://")).unwrap_or("").into(),
        provider: ProviderKind::Radio, source_id: url.clone(), external_url: url, played_at: None, platform: Some("LIVE".into()),
    })
}

async fn query_mirror(client: &Client, host: &'static str, path: &str) -> Result<Vec<Track>, String> {
    let r = client.get(format!("{host}{path}")).timeout(Duration::from_secs(8)).header("User-Agent", "Cadence/1.0 (Desktop Music Player)").header("Accept", "application/json").send().await.map_err(|e| format!("Radio error: {e}"))?;
    if !r.status().is_success() { return Err(format!("Radio HTTP {}", r.status().as_u16())); }
    let items: Vec<Value> = r.json().await.map_err(|e| format!("Radio JSON error: {e}"))?;
    if items.is_empty() { return Ok(Vec::new()); }
    let tracks: Vec<_> = items.iter().filter(|s| s["hls"].as_i64().unwrap_or(0) == 0).filter_map(parse_station).collect();
    if tracks.is_empty() { Err("Radio mirror returned no playable stations".into()) } else { Ok(tracks) }
}

async fn query_radio_endpoint(client: &Client, path: &str) -> Result<Vec<Track>, String> {
    let cached = BEST_RADIO_HOST.read().ok().and_then(|g| g.filter(|(_, t)| t.elapsed() < Duration::from_secs(600)).map(|(h, _)| h));
    if let Some(h) = cached {
        if let Ok(t) = query_mirror(client, h, path).await { return Ok(t); }
        if let Ok(mut g) = BEST_RADIO_HOST.write() { if g.map(|(x, _)| x) == Some(h) { *g = None; } }
    }
    let mut set = tokio::task::JoinSet::new();
    for &h in RADIO_HOSTS { if cached != Some(h) { let (c, p) = (client.clone(), path.to_string()); set.spawn(async move { (h, query_mirror(&c, h, &p).await) }); } }
    let mut last = "Radio-Browser mirrors unreachable".to_string();
    while let Some(Ok((h, res))) = set.join_next().await {
        match res {
            Ok(t) => { set.abort_all(); if let Ok(mut g) = BEST_RADIO_HOST.write() { *g = Some((h, Instant::now())); } return Ok(t); }
            Err(e) => last = e,
        }
    }
    Err(last)
}

pub async fn search(client: &Client, query: &str, limit: usize) -> Result<Vec<Track>, String> {
    let enc = enc_q(query.trim());
    let (bt, bn) = (format!("/json/stations/search?tag={enc}&order=clickcount&reverse=true&hidebroken=true&limit={limit}"), format!("/json/stations/search?name={enc}&order=clickcount&reverse=true&hidebroken=true&limit={limit}"));
    let (tf, nf) = (query_radio_endpoint(client, &bt), query_radio_endpoint(client, &bn));
    tokio::pin!(tf, nf);
    tokio::select! {
        tr = &mut tf => match tr { Ok(l) if !l.is_empty() => Ok(l), _ => nf.await },
        nr = &mut nf => match nr {
            Ok(nl) if !nl.is_empty() => Ok(tokio::time::timeout(Duration::from_millis(500), &mut tf).await.ok().and_then(Result::ok).filter(|l| !l.is_empty()).unwrap_or(nl)),
            other => match tf.await { Ok(tl) if !tl.is_empty() => Ok(tl), _ => other }
        }
    }
}

pub async fn fetch_featured_stations(client: &Client, limit: usize) -> Result<Vec<Track>, String> {
    if let Ok(l) = query_radio_endpoint(client, &format!("/json/stations/search?tag=lofi,synthwave,jazz,chillout,electronic,classical&order=clickcount&reverse=true&hidebroken=true&limit={limit}")).await { if !l.is_empty() { return Ok(l); } }
    query_radio_endpoint(client, &format!("/json/stations/topclick/{limit}?hidebroken=true")).await
}

pub async fn resolve_audio_stream(client: &Client, stream_url: &str) -> Result<ResolvedStream, String> {
    crate::stream_proxy::validate_public_http_url_dns(stream_url).await?;
    let resp = match client.head(stream_url).timeout(Duration::from_secs(5)).header("User-Agent", "Cadence/1.0").send().await {
        Ok(r) if r.status().is_success() => r,
        _ => client.get(stream_url).timeout(Duration::from_secs(8)).header("User-Agent", "Cadence/1.0").header("Range", "bytes=0-1").send().await.map_err(|e| format!("Radio station unreachable: {e}"))?,
    };
    let code = resp.status().as_u16();
    if !resp.status().is_success() && code != 206 { return Err(format!("Radio station HTTP {code}")); }
    if !crate::stream_proxy::is_response_public_ip(&resp) { return Err("Radio station redirected to disallowed private host".into()); }
    let mut final_url = resp.url().to_string();
    crate::stream_proxy::validate_public_http_url(&final_url)?;
    let mut ct = resp.headers().get("content-type").and_then(|v| v.to_str().ok()).unwrap_or("audio/mpeg").split(';').next().unwrap_or("audio/mpeg").trim().to_string();
    let ctl = ct.to_ascii_lowercase();
    if ctl.starts_with("text/html") || ctl.starts_with("application/json") { return Err("Radio station returned non-audio page".into()); }
    let path_low = |u: &str| url::Url::parse(u).map(|p| p.path().to_ascii_lowercase()).unwrap_or_else(|_| u.to_ascii_lowercase());
    let pl = path_low(&final_url);
    let (is_m3u, is_pls) = ((pl.ends_with(".m3u") || ctl == "audio/x-mpegurl") && !pl.ends_with(".m3u8") && !ctl.contains("vnd.apple.mpegurl"), pl.ends_with(".pls") || ctl == "audio/x-scpls");
    drop(resp);
    if is_m3u || is_pls {
        if let Ok(r) = client.get(&final_url).timeout(Duration::from_secs(6)).header("User-Agent", "Cadence/1.0").send().await {
            if r.status().is_success() && crate::stream_proxy::is_response_public_ip(&r) {
                if let Some(body) = crate::stream_proxy::read_text_capped(r, 64 * 1024, Duration::from_secs(5)).await.ok().filter(|b| !b.contains("#EXT-X-")) {
                    let target = body.lines().map(str::trim).find_map(|l| if is_pls {
                        l.to_ascii_lowercase().starts_with("file").then(|| l.split_once('=').map(|(_, v)| v.trim())).flatten()
                    } else { (!l.is_empty() && !l.starts_with('#')).then_some(l) }.filter(|v| v.starts_with("http://") || v.starts_with("https://")));
                    if let Some(t) = target { if crate::stream_proxy::validate_public_http_url_dns(t).await.is_ok() { final_url = t.into(); ct = "audio/mpeg".into(); } }
                }
            }
        }
    }
    let is_hls = ct.to_ascii_lowercase().contains("vnd.apple.mpegurl") || path_low(&final_url).ends_with(".m3u8");
    Ok(ResolvedStream { url: final_url, mime_type: ct, bitrate: 128_000, is_hls, quality_label: "Live Radio · Stream".into(), user_agent: "Cadence/1.0".into(), referer: None, auth_header: None, provider: ProviderKind::Radio, cached_at_epoch: epoch_now(), warmed_head: None })
}
