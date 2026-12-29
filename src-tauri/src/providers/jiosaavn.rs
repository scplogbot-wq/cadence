use base64::{engine::general_purpose::STANDARD, Engine};
use cipher::{block_padding::Pkcs7, BlockDecryptMut, KeyInit};
use reqwest::Client;
use serde_json::Value;
use std::time::Duration;

use crate::models::{ProviderKind, ResolvedStream, Track};
use crate::providers::{enc_q, epoch_now, UA_WEB};
use crate::text_util::decode_html_entities;

const DES_KEY: &[u8; 8] = b"38346591";

pub fn decrypt_media_url(enc: &str) -> Result<String, String> { decrypt_media_url_q(enc, true) }

fn decrypt_media_url_q(enc: &str, allow_320: bool) -> Result<String, String> {
    let mut raw = STANDARD.decode(enc.trim()).map_err(|e| format!("Base64 decode failed: {e}"))?;
    if raw.is_empty() || raw.len() % 8 != 0 { return Err("Malformed encrypted media URL length".into()); }
    let plain = ecb::Decryptor::<des::Des>::new_from_slice(DES_KEY).map_err(|e| format!("DES init error: {e}"))?
        .decrypt_padded_mut::<Pkcs7>(&mut raw).map_err(|e| format!("DES decrypt failed: {e}"))?;
    let mut url = String::from_utf8(plain.to_vec()).map_err(|e| format!("UTF-8 decode failed: {e}"))?;
    if allow_320 { for s in ["_48.mp4", "_96.mp4", "_160.mp4"] { if url.contains(s) { url = url.replace(s, "_320.mp4"); break; } } }
    else if url.contains("_48.mp4") || url.contains("_96.mp4") { url = url.replace("_48.mp4", "_160.mp4").replace("_96.mp4", "_160.mp4"); }
    Ok(url)
}

pub async fn search(client: &Client, query: &str, limit: usize) -> Result<Vec<Track>, String> {
    let url = format!("https://www.jiosaavn.com/api.php?__call=search.getResults&_format=json&_marker=0&api_version=4&ctx=web6dot0&q={}&n={limit}", enc_q(query));
    let res = match client.get(&url).timeout(Duration::from_secs(20)).header("User-Agent", UA_WEB).send().await {
        Ok(r) => r,
        Err(e) if e.is_timeout() => return Err(format!("JioSaavn search timed out: {e}")),
        Err(_) => client.get(&url).timeout(Duration::from_secs(20)).header("User-Agent", UA_WEB).send().await.map_err(|e| format!("JioSaavn search failed: {e}"))?,
    };
    if !res.status().is_success() { return Err(format!("JioSaavn HTTP {}", res.status().as_u16())); }
    let body: Value = res.json().await.map_err(|e| format!("JioSaavn JSON error: {e}"))?;
    Ok(body["results"].as_array().map(Vec::as_slice).unwrap_or(&[]).iter().filter_map(|it| {
        let (sid, enc) = (it["id"].as_str().unwrap_or(""), it.pointer("/more_info/encrypted_media_url").and_then(Value::as_str).unwrap_or(""));
        if sid.is_empty() || enc.is_empty() { return None; }
        let has_320 = it.pointer("/more_info/320kbps").map(|v| v.as_bool().unwrap_or_else(|| v.as_str().map(|s| s.eq_ignore_ascii_case("true")).unwrap_or(true))).unwrap_or(true);
        let decrypted = decrypt_media_url_q(enc, has_320).ok()?;
        let artist = it.pointer("/more_info/artistMap/primary_artists").and_then(Value::as_array)
            .map(|a| a.iter().filter_map(|x| x["name"].as_str()).collect::<Vec<_>>().join(", ")).filter(|s| !s.is_empty())
            .unwrap_or_else(|| it["subtitle"].as_str().unwrap_or("JioSaavn").into());
        let dur = it.pointer("/more_info/duration").and_then(|v| v.as_u64().or_else(|| v.as_str().and_then(|s| s.parse().ok()))).unwrap_or(0);
        Some(Track {
            id: format!("js-{sid}"), title: decode_html_entities(it["title"].as_str().unwrap_or("Unknown")), artist: decode_html_entities(&artist),
            album: decode_html_entities(it.pointer("/more_info/album").and_then(Value::as_str).unwrap_or("")), duration_ms: dur.saturating_mul(1000),
            artwork_url: it["image"].as_str().map(|s| s.replace("150x150", "500x500")).unwrap_or_default(),
            provider: ProviderKind::Jiosaavn, source_id: decrypted, external_url: it["perma_url"].as_str().unwrap_or("").into(), played_at: None, platform: None,
        })
    }).collect())
}

async fn probe_cand(client: &Client, url: String, br: u32, lbl: &'static str, secs: u64) -> Option<ResolvedStream> {
    let (fu, warmed_head) = crate::providers::youtube::probe_and_warm_open_range(client, &url, UA_WEB, "audio/mp4", Duration::from_secs(secs)).await?;
    Some(ResolvedStream { url: fu, mime_type: "audio/mp4".into(), bitrate: br, is_hls: false, quality_label: lbl.into(), user_agent: UA_WEB.into(), referer: None, auth_header: None, provider: ProviderKind::Jiosaavn, cached_at_epoch: epoch_now(), warmed_head })
}

pub async fn resolve_audio_stream(client: &Client, src: &str) -> Result<ResolvedStream, String> {
    crate::stream_proxy::validate_public_http_url_dns(src).await?;
    let pairs: Vec<(String, u32, &'static str)> = if src.contains("_320.mp4") {
        vec![(src.into(), 320_000, "JioSaavn · AAC 320k"), (src.replace("_320.mp4", "_160.mp4"), 160_000, "JioSaavn · AAC 160k"), (src.replace("_320.mp4", "_96.mp4"), 96_000, "JioSaavn · AAC 96k")]
    } else if src.contains("_160.mp4") {
        vec![(src.into(), 160_000, "JioSaavn · AAC 160k"), (src.replace("_160.mp4", "_96.mp4"), 96_000, "JioSaavn · AAC 96k")]
    } else { vec![(src.into(), 160_000, "JioSaavn · AAC Direct")] };
    let mut cands = Vec::with_capacity(3);
    for p in pairs { if !cands.iter().any(|(x, _, _)| x == &p.0) { cands.push(p); } }
    if cands.len() == 1 {
        let (u, b, l) = cands.remove(0);
        return probe_cand(client, u, b, l, 14).await.ok_or_else(|| "JioSaavn stream unavailable in this region".into());
    }
    let mut set = tokio::task::JoinSet::new();
    for (idx, (u, br, l)) in cands.into_iter().enumerate() { let c = client.clone(); set.spawn(async move { (idx, probe_cand(&c, u, br, l, if idx == 0 { 12 } else { 9 }).await) }); }
    let (mut best, mut grace): (Option<(usize, ResolvedStream)>, Option<tokio::time::Instant>) = (None, None);
    while !set.is_empty() {
        let next = match grace { Some(dl) => match tokio::time::timeout_at(dl, set.join_next()).await { Ok(x) => x, Err(_) => { set.abort_all(); break; } }, None => set.join_next().await };
        let Some(Ok((idx, Some(s)))) = next else { if next.is_none() { break; } continue; };
        if idx == 0 { set.abort_all(); return Ok(s); }
        if best.as_ref().map(|(bi, _)| idx < *bi).unwrap_or(true) { best = Some((idx, s)); }
        if grace.is_none() { grace = Some(tokio::time::Instant::now() + Duration::from_millis(800)); }
    }
    best.map(|(_, s)| s).ok_or_else(|| "JioSaavn stream unavailable in this region".into())
}
