use reqwest::Client;
use serde_json::Value;
use std::time::{SystemTime, UNIX_EPOCH};

use crate::models::{ProviderKind, ResolvedStream, Track};

fn epoch_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

pub async fn search(client: &Client, query: &str, limit: usize) -> Result<Vec<Track>, String> {
    let clean: String = query
        .trim()
        .chars()
        .map(|c| {
            if matches!(c, '"' | ':' | '(' | ')' | '[' | ']' | '{' | '}' | '^' | '~' | '*' | '?' | '\\' | '!') {
                ' '
            } else {
                c
            }
        })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if clean.is_empty() {
        return Ok(Vec::new());
    }
    let lucene = format!(
        "mediatype:audio AND (collection:etree OR collection:audio_music OR collection:opensource_audio) AND NOT collection:inlibrary AND ({clean})"
    );
    let enc: String = url::form_urlencoded::byte_serialize(lucene.as_bytes()).collect();
    let url = format!(
        "https://archive.org/advancedsearch.php?q={enc}&fl[]=identifier,title,creator&sort[]=downloads+desc&rows={limit}&output=json"
    );

    let resp = client
        .get(&url)
        .timeout(std::time::Duration::from_secs(14))
        .header("User-Agent", "Cadence/1.0")
        .send()
        .await
        .map_err(|e| format!("Archive.org search failed: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("Archive.org HTTP {}", resp.status().as_u16()));
    }
    let body: Value = resp
        .json()
        .await
        .map_err(|e| format!("Archive.org JSON error: {e}"))?;
    let docs = body
        .pointer("/response/docs")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();

    let mut out = Vec::new();
    for doc in docs {
        let Some(ident) = doc.get("identifier").and_then(|v| v.as_str()) else {
            continue;
        };
        let title = doc
            .get("title")
            .and_then(|v| v.as_str())
            .unwrap_or(ident)
            .to_string();
        let artist = doc
            .get("creator")
            .and_then(|v| {
                v.as_str()
                    .map(String::from)
                    .or_else(|| v.as_array().and_then(|a| a.first()).and_then(|x| x.as_str()).map(String::from))
            })
            .unwrap_or_else(|| "Internet Archive".into());

        out.push(Track {
            id: format!("ia-{ident}"),
            title,
            artist,
            album: "Internet Archive".into(),
            duration_ms: 0,
            artwork_url: format!("https://archive.org/services/img/{ident}"),
            provider: ProviderKind::Archive,
            source_id: ident.to_string(),
            external_url: format!("https://archive.org/details/{ident}"),
            played_at: None,
            platform: None,
        });
    }
    Ok(out)
}

pub async fn resolve_audio_stream(
    client: &Client,
    identifier: &str,
) -> Result<ResolvedStream, String> {
    resolve_audio_stream_with_media(client, client, identifier).await
}

pub async fn resolve_audio_stream_with_media(
    client: &Client,
    media_client: &Client,
    identifier: &str,
) -> Result<ResolvedStream, String> {
    let enc_id = crate::lyrics::percent_encode_path_segment(identifier.trim());
    let meta_url = format!("https://archive.org/metadata/{enc_id}");
    let resp = client
        .get(&meta_url)
        .timeout(std::time::Duration::from_secs(14))
        .header("User-Agent", "Cadence/1.0")
        .send()
        .await
        .map_err(|e| format!("Archive metadata error: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("Archive HTTP {}", resp.status().as_u16()));
    }
    let body: Value = resp
        .json()
        .await
        .map_err(|e| format!("Archive JSON error: {e}"))?;
    let files = body
        .get("files")
        .and_then(|v| v.as_array())
        .ok_or_else(|| "Archive item has no audio files".to_string())?;

    let mut candidates: Vec<(u8, &str, String)> = files
        .iter()
        .filter_map(|file| {
            let name = file.get("name").and_then(|v| v.as_str())?;
            let low = name.to_lowercase();
            let prio = if low.ends_with(".mp3") {
                0
            } else if low.ends_with(".m4a") {
                1
            } else if low.ends_with(".ogg") {
                2
            } else {
                return None;
            };
            Some((prio, name, low))
        })
        .collect();
    candidates.sort_by_key(|c| c.0);

    for (_, name, low) in candidates.into_iter().take(5) {
        let encoded_name: String = name
            .split('/')
            .map(crate::lyrics::percent_encode_path_segment)
            .collect::<Vec<_>>()
            .join("/");
        let dl = format!("https://archive.org/download/{enc_id}/{encoded_name}");
        if let Ok(probe) = media_client
            .get(&dl)
            .timeout(std::time::Duration::from_secs(14))
            .header("User-Agent", "Cadence/1.0")
            .header("Range", "bytes=0-1")
            .send()
            .await
        {
            let code = probe.status().as_u16();
            if code == 200 || code == 206 {
                let final_url = probe.url().to_string();
                if crate::stream_proxy::validate_public_http_url(&final_url).is_err() {
                    continue;
                }
                let ct_low = probe
                    .headers()
                    .get("content-type")
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("")
                    .to_ascii_lowercase();
                if ct_low.starts_with("text/") || ct_low.starts_with("application/json") {
                    continue;
                }
                if code == 206 {
                    let _ = tokio::time::timeout(
                        std::time::Duration::from_secs(5),
                        probe.bytes(),
                    )
                    .await;
                }
                let mime = if low.ends_with(".ogg") {
                    "audio/ogg"
                } else if low.ends_with(".m4a") {
                    "audio/mp4"
                } else {
                    "audio/mpeg"
                };
                return Ok(ResolvedStream {
                    url: final_url,
                    mime_type: mime.into(),
                    bitrate: 192_000,
                    is_hls: false,
                    quality_label: "Archive.org · Open MP3".into(),
                    user_agent: "Cadence/1.0".into(),
                    referer: None,
                    auth_header: None,
                    provider: ProviderKind::Archive,
                    cached_at_epoch: epoch_now(),
                    warmed_head: None,
                });
            }
        }
    }

    Err("No open-access MP3 found in Archive.org item".into())
}
