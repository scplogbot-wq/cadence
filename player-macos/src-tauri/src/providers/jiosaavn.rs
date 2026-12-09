use base64::{engine::general_purpose::STANDARD, Engine};
use cipher::{block_padding::Pkcs7, BlockDecryptMut, KeyInit};
use reqwest::Client;
use serde_json::Value;
use std::time::{SystemTime, UNIX_EPOCH};

use crate::models::{ProviderKind, ResolvedStream, Track};

const DES_KEY: &[u8; 8] = b"38346591";
const UA_WEB: &str =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

fn epoch_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn decode_html_entities(raw: &str) -> String {
    raw.replace("&quot;", "\"")
        .replace("&amp;", "&")
        .replace("&#039;", "'")
        .replace("&#39;", "'")
        .replace("&#x27;", "'")
        .replace("&#8217;", "'")
        .replace("&#8216;", "'")
        .replace("&apos;", "'")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
}

pub fn decrypt_media_url(encrypted_b64: &str) -> Result<String, String> {
    let mut raw = STANDARD
        .decode(encrypted_b64.trim())
        .map_err(|e| format!("Base64 decode failed: {e}"))?;
    let dec = ecb::Decryptor::<des::Des>::new_from_slice(DES_KEY)
        .map_err(|e| format!("DES init error: {e}"))?;
    let plain = dec
        .decrypt_padded_mut::<Pkcs7>(&mut raw)
        .map_err(|e| format!("DES decrypt failed: {e}"))?;
    let mut url =
        String::from_utf8(plain.to_vec()).map_err(|e| format!("UTF-8 decode failed: {e}"))?;
    for suf in ["_48.mp4", "_96.mp4", "_160.mp4"] {
        if url.contains(suf) {
            url = url.replace(suf, "_320.mp4");
            break;
        }
    }
    Ok(url)
}

pub async fn search(client: &Client, query: &str, limit: usize) -> Result<Vec<Track>, String> {
    let encoded: String = url::form_urlencoded::byte_serialize(query.as_bytes()).collect();
    let url = format!(
        "https://www.jiosaavn.com/api.php?__call=search.getResults&_format=json&_marker=0&api_version=4&ctx=web6dot0&q={encoded}&n={limit}"
    );

    let res = match client
        .get(&url)
        .timeout(std::time::Duration::from_secs(20))
        .header("User-Agent", UA_WEB)
        .send()
        .await
    {
        Ok(r) => r,
        Err(first_err) if first_err.is_timeout() => {
            return Err(format!("JioSaavn search timed out: {first_err}"));
        }
        Err(_) => client
            .get(&url)
            .timeout(std::time::Duration::from_secs(20))
            .header("User-Agent", UA_WEB)
            .send()
            .await
            .map_err(|e| format!("JioSaavn search failed: {e}"))?,
    };

    if !res.status().is_success() {
        return Err(format!("JioSaavn HTTP {}", res.status().as_u16()));
    }

    let body: Value = res
        .json()
        .await
        .map_err(|e| format!("JioSaavn JSON error: {e}"))?;
    let results = body
        .get("results")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();

    let mut tracks = Vec::new();
    for item in results {
        let sid = item.get("id").and_then(|v| v.as_str()).unwrap_or("");
        let encrypted = item
            .pointer("/more_info/encrypted_media_url")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if sid.is_empty() || encrypted.is_empty() {
            continue;
        }
        let Ok(decrypted_url) = decrypt_media_url(encrypted) else {
            continue;
        };

        let title = decode_html_entities(
            item.get("title")
                .and_then(|v| v.as_str())
                .unwrap_or("Unknown"),
        );
        let artist = decode_html_entities(
            &item
                .pointer("/more_info/artistMap/primary_artists")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|a| a.get("name").and_then(|n| n.as_str()))
                        .collect::<Vec<_>>()
                        .join(", ")
                })
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| {
                    item.get("subtitle")
                        .and_then(|v| v.as_str())
                        .unwrap_or("JioSaavn")
                        .to_string()
                }),
        );
        let album = decode_html_entities(
            item.pointer("/more_info/album")
                .and_then(|v| v.as_str())
                .unwrap_or(""),
        );
        let dur_sec = item
            .pointer("/more_info/duration")
            .and_then(|v| v.as_str())
            .and_then(|s| s.parse::<u64>().ok())
            .unwrap_or(0);
        let art = item
            .get("image")
            .and_then(|v| v.as_str())
            .map(|s| s.replace("150x150", "500x500"))
            .unwrap_or_default();
        let permalink = item
            .get("perma_url")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();

        tracks.push(Track {
            id: format!("js-{sid}"),
            title,
            artist,
            album,
            duration_ms: dur_sec * 1000,
            artwork_url: art,
            provider: ProviderKind::Jiosaavn,
            source_id: decrypted_url,
            external_url: permalink,
            played_at: None,
            platform: None,
        });
    }
    Ok(tracks)
}

pub async fn resolve_audio_stream(
    client: &Client,
    source_url: &str,
) -> Result<ResolvedStream, String> {
    crate::stream_proxy::validate_public_http_url(source_url)?;

    // Try 320 kbps -> 160 kbps -> 96 kbps with live open-range verification (deduplicated)
    let mut candidates: Vec<(String, u32, &'static str)> = Vec::with_capacity(3);
    for (url, bitrate, label) in [
        (source_url.to_string(), 320_000u32, "JioSaavn · AAC 320k"),
        (
            source_url.replace("_320.mp4", "_160.mp4"),
            160_000u32,
            "JioSaavn · AAC 160k",
        ),
        (
            source_url.replace("_320.mp4", "_96.mp4"),
            96_000u32,
            "JioSaavn · AAC 96k",
        ),
    ] {
        if !candidates.iter().any(|(u, _, _)| u == &url) {
            candidates.push((url, bitrate, label));
        }
    }

    for (idx, (url, bitrate, label)) in candidates.into_iter().enumerate() {
        if crate::stream_proxy::validate_public_http_url(&url).is_err() {
            continue;
        }
        let probe_timeout = if idx == 0 {
            std::time::Duration::from_secs(18)
        } else {
            std::time::Duration::from_secs(10)
        };
        if let Ok(resp) = client
            .get(&url)
            .timeout(probe_timeout)
            .header("User-Agent", UA_WEB)
            .header("Range", "bytes=0-1")
            .send()
            .await
        {
            let code = resp.status().as_u16();
            let final_url = resp.url().to_string();
            let ct_low = resp
                .headers()
                .get("content-type")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .to_ascii_lowercase();
            let is_valid_ct = !ct_low.starts_with("text/") && !ct_low.starts_with("application/json");
            if (code == 200 || code == 206)
                && is_valid_ct
                && crate::stream_proxy::validate_public_http_url(&final_url).is_ok()
            {
                if code == 206 {
                    let _ = tokio::time::timeout(
                        std::time::Duration::from_secs(5),
                        resp.bytes(),
                    )
                    .await;
                }
                return Ok(ResolvedStream {
                    url: final_url,
                    mime_type: "audio/mp4".into(),
                    bitrate,
                    is_hls: false,
                    quality_label: label.into(),
                    user_agent: UA_WEB.to_string(),
                    referer: None,
                    auth_header: None,
                    provider: ProviderKind::Jiosaavn,
                    cached_at_epoch: epoch_now(),
                    warmed_head: None,
                });
            }
        }
    }

    Err("JioSaavn stream unavailable in this region".into())
}
