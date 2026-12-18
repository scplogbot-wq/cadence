use reqwest::Client;
use serde_json::Value;
use std::time::Duration;

use crate::models::{ProviderKind, ResolvedStream, Track};
use crate::providers::{enc_q, epoch_now};

pub async fn search(client: &Client, query: &str, limit: usize) -> Result<Vec<Track>, String> {
    let clean: String = query.trim().chars()
        .map(|c| if matches!(c, '"' | ':' | '(' | ')' | '[' | ']' | '{' | '}' | '^' | '~' | '*' | '?' | '\\' | '!' | '+' | '-') { ' ' } else { c })
        .collect::<String>()
        .split_whitespace()
        .filter(|w| !matches!(*w, "AND" | "OR" | "NOT"))
        .collect::<Vec<_>>()
        .join(" ");
    if clean.is_empty() { return Ok(Vec::new()); }
    let lucene = format!("mediatype:audio AND (collection:etree OR collection:audio_music OR collection:opensource_audio) AND NOT collection:inlibrary AND ({clean})");
    let url = format!("https://archive.org/advancedsearch.php?q={}&fl[]=identifier,title,creator&sort[]=downloads+desc&rows={limit}&output=json", enc_q(&lucene));
    let resp = client.get(&url).timeout(Duration::from_secs(14)).header("User-Agent", "Cadence/1.0")
        .send().await.map_err(|e| format!("Archive.org search failed: {e}"))?;
    if !resp.status().is_success() { return Err(format!("Archive.org HTTP {}", resp.status().as_u16())); }
    let body: Value = resp.json().await.map_err(|e| format!("Archive.org JSON error: {e}"))?;
    Ok(body.pointer("/response/docs").and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[])
        .iter().filter_map(|doc| {
            let ident = doc.get("identifier").and_then(Value::as_str).map(str::trim)
                .filter(|s| !s.is_empty() && !s.contains('/') && !s.contains(".."))?;
            let artist = doc.get("creator").and_then(|v| v.as_str().or_else(|| v.as_array()?.first()?.as_str()))
                .unwrap_or("Internet Archive").into();
            let title = doc.get("title").and_then(|v| v.as_str().or_else(|| v.as_array()?.first()?.as_str()))
                .unwrap_or(ident).into();
            Some(Track {
                id: format!("ia-{ident}"),
                title,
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
    resolve_audio_stream_for_title(client, media_client, identifier, None).await
}

pub async fn resolve_audio_stream_for_title(
    client: &Client, media_client: &Client, identifier: &str, target_title: Option<&str>,
) -> Result<ResolvedStream, String> {
    let trimmed = identifier.trim();
    if trimmed.is_empty() || trimmed.contains('/') || trimmed.contains("..") {
        return Err("Invalid Archive.org item identifier".into());
    }
    let enc_id = crate::text_util::percent_encode_path_segment(trimmed);
    let resp = client.get(format!("https://archive.org/metadata/{enc_id}")).timeout(Duration::from_secs(14))
        .header("User-Agent", "Cadence/1.0").send().await.map_err(|e| format!("Archive metadata error: {e}"))?;
    if !resp.status().is_success() { return Err(format!("Archive HTTP {}", resp.status().as_u16())); }
    let body: Value = resp.json().await.map_err(|e| format!("Archive JSON error: {e}"))?;
    let files = body.get("files").and_then(Value::as_array).ok_or_else(|| "Archive item has no audio files".to_string())?;
    let target_tokens: Vec<String> = target_title
        .map(|t| crate::text_util::fold_diacritics_lower(t).split(|c: char| !c.is_alphanumeric()).filter(|w| w.len() >= 2).map(String::from).collect())
        .unwrap_or_default();
    let mut cands: Vec<(i32, u8, &str, &'static str, &'static str)> = files.iter().filter_map(|f| {
        let name = f.get("name").and_then(Value::as_str)?;
        let low = name.to_ascii_lowercase();
        let (prio, mime, lbl) = if low.ends_with(".flac") { (0, "audio/flac", "Archive.org · Lossless FLAC") }
            else if low.ends_with(".mp3") { (1, "audio/mpeg", "Archive.org · Open MP3") }
            else if low.ends_with(".m4a") { (2, "audio/mp4", "Archive.org · Open AAC") }
            else if low.ends_with(".ogg") { (3, "audio/ogg", "Archive.org · Open OGG") }
            else { return None; };
        let ftitle = f.get("title").and_then(Value::as_str).unwrap_or("");
        let hay = crate::text_util::fold_diacritics_lower(&format!("{name} {ftitle}"));
        let title_hits = target_tokens.iter().filter(|tok| crate::text_util::contains_whole_phrase(&hay, tok)).count() as i32;
        Some((title_hits, prio, name, mime, lbl))
    }).collect();
    cands.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    let unique_stems: std::collections::HashSet<&str> = cands
        .iter()
        .map(|(_, _, n, _, _)| n.rsplit_once('.').map_or(*n, |(stem, _)| stem))
        .collect();
    if !target_tokens.is_empty() && unique_stems.len() > 1 {
        cands.retain(|(hits, _, _, _, _)| *hits > 0);
    }

    for (_, _, name, mime, label) in cands.into_iter().take(5) {
        let enc_name: String = name.split('/').map(crate::text_util::percent_encode_path_segment).collect::<Vec<_>>().join("/");
        let dl = format!("https://archive.org/download/{enc_id}/{enc_name}");
        if let Ok(probe) = media_client.get(&dl).timeout(Duration::from_secs(14)).header("User-Agent", "Cadence/1.0").header("Range", "bytes=0-1").send().await {
            let code = probe.status().as_u16();
            let fu = probe.url().to_string();
            let ct = probe.headers().get("content-type").and_then(|v| v.to_str().ok()).unwrap_or("").to_ascii_lowercase();
            if (code == 200 || code == 206) && !ct.starts_with("text/") && !ct.starts_with("application/json")
                && crate::stream_proxy::validate_public_http_url(&fu).is_ok()
                && crate::stream_proxy::is_response_public_ip(&probe)
            {
                if code == 206 { let _ = tokio::time::timeout(Duration::from_secs(5), probe.bytes()).await; }
                return Ok(ResolvedStream {
                    url: fu, mime_type: mime.into(), bitrate: 192_000, is_hls: false,
                    quality_label: label.into(), user_agent: "Cadence/1.0".into(),
                    referer: None, auth_header: None, provider: ProviderKind::Archive,
                    cached_at_epoch: epoch_now(), warmed_head: None,
                });
            }
        }
    }
    Err("No open-access audio stream found in Archive.org item".into())
}
