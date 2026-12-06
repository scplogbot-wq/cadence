use once_cell::sync::Lazy;
use reqwest::Client;
use serde_json::Value;
use std::time::{SystemTime, UNIX_EPOCH};
use tokio::sync::RwLock;

use crate::models::{AudiusLibrary, ProviderKind, ResolvedStream, Track};

static NODE_HOST: Lazy<RwLock<Option<String>>> = Lazy::new(|| RwLock::new(None));
const FALLBACK_NODE: &str = "https://discoveryprovider.audius.co";

fn epoch_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

async fn pick_node(client: &Client) -> String {
    if let Some(cached) = NODE_HOST.read().await.clone() {
        return cached;
    }
    if let Ok(res) = client.get("https://api.audius.co").send().await {
        if let Ok(val) = res.json::<Value>().await {
            if let Some(first) = val
                .get("data")
                .and_then(|d| d.as_array())
                .and_then(|arr| arr.first())
                .and_then(|v| v.as_str())
            {
                let clean = first.trim_end_matches('/').to_string();
                *NODE_HOST.write().await = Some(clean.clone());
                return clean;
            }
        }
    }
    FALLBACK_NODE.to_string()
}

fn parse_audius_track(item: &Value) -> Option<Track> {
    let tid = item.get("id").and_then(|v| v.as_str())?;
    let title = item
        .get("title")
        .and_then(|v| v.as_str())
        .unwrap_or("Unknown")
        .to_string();
    let artist = item
        .pointer("/user/name")
        .and_then(|v| v.as_str())
        .unwrap_or("Audius Artist")
        .to_string();
    let duration_sec = item.get("duration").and_then(|v| v.as_u64()).unwrap_or(0);
    let art = item
        .pointer("/artwork/480x480")
        .and_then(|v| v.as_str())
        .or_else(|| item.pointer("/artwork/150x150").and_then(|v| v.as_str()))
        .unwrap_or("")
        .to_string();
    let permalink = item
        .get("permalink")
        .and_then(|v| v.as_str())
        .map(|p| format!("https://audius.co{p}"))
        .unwrap_or_default();

    Some(Track {
        id: format!("au-{tid}"),
        title,
        artist,
        album: String::new(),
        duration_ms: duration_sec * 1000,
        artwork_url: art,
        provider: ProviderKind::Audius,
        source_id: tid.to_string(),
        external_url: permalink,
        played_at: None,
        platform: None,
    })
}

pub async fn search(client: &Client, query: &str, limit: usize) -> Result<Vec<Track>, String> {
    let node = pick_node(client).await;
    let encoded: String = url::form_urlencoded::byte_serialize(query.as_bytes()).collect();
    let url = format!("{node}/v1/tracks/search?query={encoded}&limit={limit}&app_name=Cadence");

    let res = client
        .get(&url)
        .header("Accept", "application/json")
        .send()
        .await
        .map_err(|e| format!("Audius search failed: {e}"))?;

    if !res.status().is_success() {
        return Err(format!("Audius HTTP {}", res.status().as_u16()));
    }

    let body: Value = res
        .json()
        .await
        .map_err(|e| format!("Audius JSON error: {e}"))?;
    let items = body
        .get("data")
        .and_then(|d| d.as_array())
        .cloned()
        .unwrap_or_default();

    Ok(items.iter().filter_map(parse_audius_track).collect())
}

pub async fn fetch_trending(client: &Client, limit: usize) -> Result<Vec<Track>, String> {
    let node = pick_node(client).await;
    let url = format!("{node}/v1/tracks/trending?limit={limit}&app_name=Cadence");
    let res = client
        .get(&url)
        .header("Accept", "application/json")
        .send()
        .await
        .map_err(|e| format!("Audius trending failed: {e}"))?;
    if !res.status().is_success() {
        return Err(format!("Audius trending HTTP {}", res.status().as_u16()));
    }
    let body: Value = res
        .json()
        .await
        .map_err(|e| format!("Audius JSON error: {e}"))?;
    let items = body
        .get("data")
        .and_then(|d| d.as_array())
        .cloned()
        .unwrap_or_default();
    Ok(items
        .iter()
        .filter_map(parse_audius_track)
        .take(limit)
        .collect())
}

pub async fn fetch_user_library(
    client: &Client,
    raw_handle: &str,
) -> Result<AudiusLibrary, String> {
    let handle = raw_handle
        .trim()
        .trim_end_matches('/')
        .rsplit('/')
        .next()
        .unwrap_or("")
        .trim_start_matches('@')
        .to_string();
    if handle.is_empty() {
        return Err("Enter an Audius handle (e.g. skrillex or deadmau5).".into());
    }

    let node = pick_node(client).await;
    let enc: String = url::form_urlencoded::byte_serialize(handle.as_bytes()).collect();
    let user_url = format!("{node}/v1/users/handle/{enc}?app_name=Cadence");
    let resp = client
        .get(&user_url)
        .send()
        .await
        .map_err(|e| format!("Audius profile error: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("Audius user '@{handle}' not found."));
    }
    let body: Value = resp.json().await.map_err(|e| format!("Audius JSON: {e}"))?;
    let u = body
        .get("data")
        .ok_or_else(|| "Audius profile missing data".to_string())?;
    let uid = u
        .get("id")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "Audius user ID missing".to_string())?;
    let name = u
        .get("name")
        .and_then(|v| v.as_str())
        .unwrap_or(&handle)
        .to_string();
    let avatar_url = u
        .pointer("/profile_picture/480x480")
        .and_then(|v| v.as_str())
        .or_else(|| u.pointer("/profile_picture/150x150").and_then(|v| v.as_str()))
        .unwrap_or("")
        .to_string();
    let followers = u.get("follower_count").and_then(|v| v.as_u64()).unwrap_or(0);

    let tracks_url = format!("{node}/v1/users/{uid}/tracks?limit=40&app_name=Cadence");
    let favs_url = format!("{node}/v1/users/{uid}/favorites?limit=40&app_name=Cadence");

    let (tracks_res, favs_res) = tokio::join!(client.get(&tracks_url).send(), client.get(&favs_url).send());

    let tracks = if let Ok(r) = tracks_res {
        r.json::<Value>()
            .await
            .ok()
            .and_then(|v| v.get("data").and_then(|d| d.as_array()).cloned())
            .map(|arr| arr.iter().filter_map(parse_audius_track).collect())
            .unwrap_or_default()
    } else {
        Vec::new()
    };

    let mut favorites = Vec::new();
    if let Ok(r) = favs_res {
        if let Ok(v) = r.json::<Value>().await {
            if let Some(arr) = v.get("data").and_then(|d| d.as_array()) {
                for fav in arr.iter().take(25) {
                    if let Some(fid) = fav.get("favorite_item_id").and_then(|x| x.as_str()) {
                        let t_url = format!("{node}/v1/tracks/{fid}?app_name=Cadence");
                        if let Ok(tr) = client.get(&t_url).send().await {
                            if let Ok(tv) = tr.json::<Value>().await {
                                if let Some(t) = tv.get("data").and_then(parse_audius_track) {
                                    favorites.push(t);
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    Ok(AudiusLibrary {
        handle,
        name,
        avatar_url,
        followers,
        favorites,
        tracks,
    })
}

pub async fn resolve_audio_stream(
    client: &Client,
    track_id: &str,
) -> Result<ResolvedStream, String> {
    let node = pick_node(client).await;
    let url = format!("{node}/v1/tracks/{track_id}/stream?app_name=Cadence");

    let probe = client
        .get(&url)
        .header("Range", "bytes=0-")
        .send()
        .await
        .map_err(|e| format!("Audius stream probe failed: {e}"))?;

    if !probe.status().is_success() && probe.status().as_u16() != 206 {
        return Err(format!("Audius stream HTTP {}", probe.status().as_u16()));
    }

    let final_url = probe.url().to_string();

    Ok(ResolvedStream {
        url: final_url,
        mime_type: "audio/mpeg".into(),
        bitrate: 320_000,
        is_hls: false,
        quality_label: "Audius · MP3 320k".into(),
        user_agent: "Cadence/1.0".into(),
        referer: None,
        auth_header: None,
        provider: ProviderKind::Audius,
        cached_at_epoch: epoch_now(),
    })
}
