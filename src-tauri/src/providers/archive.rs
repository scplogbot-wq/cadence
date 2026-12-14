use reqwest::Client;
use serde_json::Value;
use std::time::Duration;

use crate::models::{ProviderKind, ResolvedStream, Track};
use crate::providers::{enc_q, epoch_now};

pub async fn search(client: &Client, query: &str, limit: usize) -> Result<Vec<Track>, String> {
    let clean: String = query.trim().chars()
        .map(|c| if matches!(c, '"' | ':' | '(' | ')' | '[' | ']' | '{' | '}' | '^' | '~' | '*' | '?' | '\\' | '!') { ' ' } else { c })
        .collect::<String>().split_whitespace().collect::<Vec<_>>().join(" ");
    if clean.is_empty() { return Ok(Vec::new()); }
    let lucene = format!("mediatype:audio AND (collection:etree OR collection:audio_music OR collection:opensource_audio) AND NOT collection:inlibrary AND ({clean})");
    let url = format!("https://archive.org/advancedsearch.php?q={}&fl[]=identifier,title,creator&sort[]=downloads+desc&rows={limit}&output=json", enc_q(&lucene));
    let resp = client.get(&url).timeout(Duration::from_secs(14)).header("User-Agent", "Cadence/1.0")
        .send().await.map_err(|e| format!("Archive.org search failed: {e}"))?;
    if !resp.status().is_success() { return Err(format!("Archive.org HTTP {}", resp.status().as_u16())); }
    let body: Value = resp.json().await.map_err(|e| format!("Archive.org JSON error: {e}"))?;
    Ok(body.pointer("/response/docs").and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[])
        .iter().filter_map(|doc| {
            let ident = doc.get("identifier").and_then(Value::as_str)?;
            let artist = doc.get("creator").and_then(|v| v.as_str().or_else(|| v.as_array()?.first()?.as_str()))
                .unwrap_or("Internet Archive").into();
            Some(Track {
                id: format!("ia-{ident}"),
                title: doc.get("title").and_then(Value::as_str).unwrap_or(ident).into(),
                artist, album: "Internet Archive".into(), duration_ms: 0,
                artwork_url: format!("https://archive.org/services/img/{ident}"),
                provider: ProviderKind::Archive, source_id: ident.into(),
                external_url: format!("https://archive.org/details/{ident}"),
                played_at: None, platform: None,
            })
        }).collect())
}

pub async fn resolve_audio_stream(client: &Client, identifier: &str) -> Result<ResolvedStream, String> {
    resolve_audio_stream_with_media(client, client, identifier).await
}

pub async fn resolve_audio_stream_with_media(client: &Client, media_client: &Client, identifier: &str) -> Result<ResolvedStream, String> {
    let enc_id = crate::lyrics::percent_encode_path_segment(identifier.trim());
    let resp = client.get(format!("https://archive.org/metadata/{enc_id}")).timeout(Duration::from_secs(14))
        .header("User-Agent", "Cadence/1.0").send().await.map_err(|e| format!("Archive metadata error: {e}"))?;
    if !resp.status().is_success() { return Err(format!("Archive HTTP {}", resp.status().as_u16())); }
    let body: Value = resp.json().await.map_err(|e| format!("Archive JSON error: {e}"))?;
    let files = body.get("files").and_then(Value::as_array).ok_or_else(|| "Archive item has no audio files".to_string())?;
    let mut cands: Vec<(u8, &str, &'static str)> = files.iter().filter_map(|f| {
        let name = f.get("name").and_then(Value::as_str)?;
        let low = name.to_ascii_lowercase();
        let (prio, mime) = if low.ends_with(".mp3") { (0, "audio/mpeg") }
            else if low.ends_with(".m4a") { (1, "audio/mp4") }
            else if low.ends_with(".ogg") { (2, "audio/ogg") }
            else { return None; };
        Some((prio, name, mime))
    }).collect();
    cands.sort_by_key(|c| c.0);

    for (_, name, mime) in cands.into_iter().take(5) {
        let enc_name: String = name.split('/').map(crate::lyrics::percent_encode_path_segment).collect::<Vec<_>>().join("/");
        let dl = format!("https://archive.org/download/{enc_id}/{enc_name}");
        if let Ok(probe) = media_client.get(&dl).timeout(Duration::from_secs(14)).header("User-Agent", "Cadence/1.0").header("Range", "bytes=0-1").send().await {
            let code = probe.status().as_u16();
            let fu = probe.url().to_string();
            let ct = probe.headers().get("content-type").and_then(|v| v.to_str().ok()).unwrap_or("").to_ascii_lowercase();
            if (code == 200 || code == 206) && !ct.starts_with("text/") && !ct.starts_with("application/json")
                && crate::stream_proxy::validate_public_http_url(&fu).is_ok()
            {
                if code == 206 { let _ = tokio::time::timeout(Duration::from_secs(5), probe.bytes()).await; }
                return Ok(ResolvedStream {
                    url: fu, mime_type: mime.into(), bitrate: 192_000, is_hls: false,
                    quality_label: "Archive.org · Open MP3".into(), user_agent: "Cadence/1.0".into(),
                    referer: None, auth_header: None, provider: ProviderKind::Archive,
                    cached_at_epoch: epoch_now(), warmed_head: None,
                });
            }
        }
    }
    Err("No open-access MP3 found in Archive.org item".into())
}
