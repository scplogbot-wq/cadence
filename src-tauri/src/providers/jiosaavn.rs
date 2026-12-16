use base64::{engine::general_purpose::STANDARD, Engine};
use cipher::{block_padding::Pkcs7, BlockDecryptMut, KeyInit};
use reqwest::Client;
use serde_json::Value;
use std::time::Duration;

use crate::text_util::decode_html_entities;
use crate::models::{ProviderKind, ResolvedStream, Track};
use crate::providers::{enc_q, epoch_now, UA_WEB};

const DES_KEY: &[u8; 8] = b"38346591";

pub fn decrypt_media_url(encrypted_b64: &str) -> Result<String, String> {
    decrypt_media_url_with_quality(encrypted_b64, true)
}

fn decrypt_media_url_with_quality(encrypted_b64: &str, allow_320: bool) -> Result<String, String> {
    let mut raw = STANDARD.decode(encrypted_b64.trim()).map_err(|e| format!("Base64 decode failed: {e}"))?;
    if raw.is_empty() || raw.len() % 8 != 0 { return Err("Malformed encrypted media URL length".into()); }
    let dec = ecb::Decryptor::<des::Des>::new_from_slice(DES_KEY).map_err(|e| format!("DES init error: {e}"))?;
    let plain = dec.decrypt_padded_mut::<Pkcs7>(&mut raw).map_err(|e| format!("DES decrypt failed: {e}"))?;
    let mut url = String::from_utf8(plain.to_vec()).map_err(|e| format!("UTF-8 decode failed: {e}"))?;
    if allow_320 {
        for suf in ["_48.mp4", "_96.mp4", "_160.mp4"] {
            if url.contains(suf) { url = url.replace(suf, "_320.mp4"); break; }
        }
    } else if url.contains("_48.mp4") || url.contains("_96.mp4") {
        url = url.replace("_48.mp4", "_160.mp4").replace("_96.mp4", "_160.mp4");
    }
    Ok(url)
}

pub async fn search(client: &Client, query: &str, limit: usize) -> Result<Vec<Track>, String> {
    let url = format!(
        "https://www.jiosaavn.com/api.php?__call=search.getResults&_format=json&_marker=0&api_version=4&ctx=web6dot0&q={}&n={limit}",
        enc_q(query)
    );
    let res = match client.get(&url).timeout(Duration::from_secs(20)).header("User-Agent", UA_WEB).send().await {
        Ok(r) => r,
        Err(e) if e.is_timeout() => return Err(format!("JioSaavn search timed out: {e}")),
        Err(_) => client.get(&url).timeout(Duration::from_secs(20)).header("User-Agent", UA_WEB).send().await
            .map_err(|e| format!("JioSaavn search failed: {e}"))?,
    };
    if !res.status().is_success() { return Err(format!("JioSaavn HTTP {}", res.status().as_u16())); }
    let body: Value = res.json().await.map_err(|e| format!("JioSaavn JSON error: {e}"))?;

    let mut tracks = Vec::new();
    for item in body.get("results").and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[]) {
        let sid = item.get("id").and_then(Value::as_str).unwrap_or("");
        let enc = item.pointer("/more_info/encrypted_media_url").and_then(Value::as_str).unwrap_or("");
        if sid.is_empty() || enc.is_empty() { continue; }
        let has_320 = item.pointer("/more_info/320kbps")
            .map(|v| v.as_bool().unwrap_or_else(|| v.as_str().map(|s| s.eq_ignore_ascii_case("true")).unwrap_or(true)))
            .unwrap_or(true);
        let Ok(decrypted_url) = decrypt_media_url_with_quality(enc, has_320) else { continue; };
        let artist_raw = item.pointer("/more_info/artistMap/primary_artists").and_then(Value::as_array)
            .map(|a| a.iter().filter_map(|x| x.get("name").and_then(Value::as_str)).collect::<Vec<_>>().join(", "))
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| item.get("subtitle").and_then(Value::as_str).unwrap_or("JioSaavn").into());
        let dur_sec = item.pointer("/more_info/duration")
            .and_then(|v| v.as_u64().or_else(|| v.as_str().and_then(|s| s.parse::<u64>().ok())))
            .unwrap_or(0);
        tracks.push(Track {
            id: format!("js-{sid}"),
            title: decode_html_entities(item.get("title").and_then(Value::as_str).unwrap_or("Unknown")),
            artist: decode_html_entities(&artist_raw),
            album: decode_html_entities(item.pointer("/more_info/album").and_then(Value::as_str).unwrap_or("")),
            duration_ms: dur_sec.saturating_mul(1000),
            artwork_url: item.get("image").and_then(Value::as_str).map(|s| s.replace("150x150", "500x500")).unwrap_or_default(),
            provider: ProviderKind::Jiosaavn,
            source_id: decrypted_url,
            external_url: item.get("perma_url").and_then(Value::as_str).unwrap_or("").into(),
            played_at: None, platform: None,
        });
    }
    Ok(tracks)
}

async fn probe_jiosaavn_candidate(
    client: &Client, url: String, bitrate: u32, label: &'static str, timeout_secs: u64,
) -> Option<ResolvedStream> {
    let resp = client
        .get(&url)
        .timeout(Duration::from_secs(timeout_secs))
        .header("User-Agent", UA_WEB)
        .header("Range", "bytes=0-1")
        .send()
        .await
        .ok()?;
    let code = resp.status().as_u16();
    let fu = resp.url().to_string();
    let ct = resp.headers().get("content-type").and_then(|v| v.to_str().ok()).unwrap_or("").to_ascii_lowercase();
    if (code == 200 || code == 206)
        && !ct.starts_with("text/")
        && !ct.starts_with("application/json")
        && crate::stream_proxy::is_response_public_ip(&resp)
    {
        if code == 206 { let _ = tokio::time::timeout(Duration::from_secs(4), resp.bytes()).await; }
        return Some(ResolvedStream {
            url: fu, mime_type: "audio/mp4".into(), bitrate, is_hls: false,
            quality_label: label.into(), user_agent: UA_WEB.into(),
            referer: None, auth_header: None, provider: ProviderKind::Jiosaavn,
            cached_at_epoch: epoch_now(), warmed_head: None,
        });
    }
    None
}

pub async fn resolve_audio_stream(client: &Client, source_url: &str) -> Result<ResolvedStream, String> {
    crate::stream_proxy::validate_public_http_url_dns(source_url).await?;
    let mut cands: Vec<(String, u32, &'static str)> = Vec::with_capacity(3);
    let pairs: Vec<(String, u32, &'static str)> = if source_url.contains("_320.mp4") {
        vec![
            (source_url.to_string(), 320_000, "JioSaavn · AAC 320k"),
            (source_url.replace("_320.mp4", "_160.mp4"), 160_000, "JioSaavn · AAC 160k"),
            (source_url.replace("_320.mp4", "_96.mp4"), 96_000, "JioSaavn · AAC 96k"),
        ]
    } else if source_url.contains("_160.mp4") {
        vec![
            (source_url.to_string(), 160_000, "JioSaavn · AAC 160k"),
            (source_url.replace("_160.mp4", "_96.mp4"), 96_000, "JioSaavn · AAC 96k"),
        ]
    } else {
        vec![(source_url.to_string(), 160_000, "JioSaavn · AAC Direct")]
    };
    for (u, br, lbl) in pairs {
        if !cands.iter().any(|(x, _, _)| x == &u) { cands.push((u, br, lbl)); }
    }
    if cands.len() == 1 {
        let (u, br, lbl) = cands.remove(0);
        return probe_jiosaavn_candidate(client, u, br, lbl, 14).await
            .ok_or_else(|| "JioSaavn stream unavailable in this region".into());
    }
    // Probe all bitrates concurrently (same host — DNS already validated & cached) and pick highest valid bitrate.
    let mut set: tokio::task::JoinSet<(usize, Option<ResolvedStream>)> = tokio::task::JoinSet::new();
    for (idx, (url, bitrate, label)) in cands.into_iter().enumerate() {
        let c = client.clone();
        set.spawn(async move { (idx, probe_jiosaavn_candidate(&c, url, bitrate, label, if idx == 0 { 12 } else { 9 }).await) });
    }
    let mut best: Option<(usize, ResolvedStream)> = None;
    let mut grace: Option<tokio::time::Instant> = None;
    while !set.is_empty() {
        let next = if let Some(dl) = grace {
            match tokio::time::timeout_at(dl, set.join_next()).await {
                Ok(item) => item,
                Err(_) => { set.abort_all(); break; }
            }
        } else {
            set.join_next().await
        };
        let Some(joined) = next else { break; };
        if let Ok((idx, Some(stream))) = joined {
            if idx == 0 {
                set.abort_all();
                return Ok(stream);
            }
            if best.as_ref().map(|(bidx, _)| idx < *bidx).unwrap_or(true) {
                best = Some((idx, stream));
            }
            if grace.is_none() {
                grace = Some(tokio::time::Instant::now() + Duration::from_millis(800));
            }
        }
    }
    best.map(|(_, s)| s).ok_or_else(|| "JioSaavn stream unavailable in this region".into())
}
