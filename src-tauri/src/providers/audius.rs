use reqwest::Client;
use serde_json::Value;
use std::sync::LazyLock;
use std::time::{SystemTime, UNIX_EPOCH};
use tokio::sync::RwLock;

use crate::models::{AudiusLibrary, ProviderKind, ResolvedStream, Track};

static NODE_HOSTS: LazyLock<RwLock<Vec<String>>> = LazyLock::new(|| {
    RwLock::new(vec![
        "https://api.audius.co".to_string(),
        "https://discoveryprovider.audius.co".to_string(),
    ])
});
const FALLBACK_NODE: &str = "https://api.audius.co";

fn epoch_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

async fn pick_node(client: &Client) -> String {
    if let Some(first) = NODE_HOSTS.read().await.first().cloned() {
        return first;
    }
    if let Ok(Ok(res)) = tokio::time::timeout(
        std::time::Duration::from_secs(8),
        client.get("https://api.audius.co").send(),
    )
    .await
    {
        if let Ok(val) = res.json::<Value>().await {
            if let Some(arr) = val.get("data").and_then(|d| d.as_array()) {
                let hosts: Vec<String> = arr
                    .iter()
                    .filter_map(|v| v.as_str())
                    .map(|s| s.trim_end_matches('/').to_string())
                    .filter(|s| s.starts_with("http"))
                    .take(6)
                    .collect();
                if let Some(first) = hosts.first().cloned() {
                    *NODE_HOSTS.write().await = hosts;
                    return first;
                }
            }
        }
    }
    FALLBACK_NODE.to_string()
}

async fn rotate_dead_node(bad_node: &str) {
    let mut guard = NODE_HOSTS.write().await;
    guard.retain(|h| h != bad_node);
}

async fn audius_get(client: &Client, path_and_query: &str) -> Result<reqwest::Response, String> {
    let mut last_err = String::from("Audius request failed");
    for _ in 0..2 {
        let node = pick_node(client).await;
        let url = format!("{node}{path_and_query}");
        match tokio::time::timeout(
            std::time::Duration::from_secs(18),
            client
                .get(&url)
                .header("Accept", "application/json")
                .send(),
        )
        .await
        {
            Ok(Ok(res)) if res.status().is_server_error() => {
                last_err = format!("Audius HTTP {}", res.status().as_u16());
                rotate_dead_node(&node).await;
            }
            Ok(Ok(res)) => return Ok(res),
            Ok(Err(e)) => {
                last_err = format!("Audius request failed: {e}");
                rotate_dead_node(&node).await;
            }
            Err(_) => {
                last_err = "Audius node timed out".into();
                rotate_dead_node(&node).await;
            }
        }
    }
    Err(last_err)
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
    let encoded: String = url::form_urlencoded::byte_serialize(query.as_bytes()).collect();
    let path = format!("/v1/tracks/search?query={encoded}&limit={limit}&app_name=Cadence");

    let res = audius_get(client, &path).await?;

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
    let path = format!("/v1/tracks/trending?limit={limit}&app_name=Cadence");
    let res = audius_get(client, &path).await?;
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
    let clean_raw = raw_handle
        .trim()
        .split('?')
        .next()
        .unwrap_or("")
        .split('#')
        .next()
        .unwrap_or("")
        .trim_end_matches('/');
    let handle = clean_raw
        .rsplit('/')
        .next()
        .unwrap_or("")
        .trim_start_matches('@')
        .to_string();
    if handle.is_empty() {
        return Err("Enter an Audius handle (e.g. skrillex or deadmau5).".into());
    }

    let enc = crate::lyrics::percent_encode_path_segment(&handle);
    let resp = audius_get(client, &format!("/v1/users/handle/{enc}?app_name=Cadence")).await?;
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

    let tracks_path = format!("/v1/users/{uid}/tracks?limit=40&app_name=Cadence");
    let favs_path = format!("/v1/users/{uid}/favorites?limit=40&app_name=Cadence");

    let (tracks_res, favs_res) = tokio::join!(
        audius_get(client, &tracks_path),
        audius_get(client, &favs_path),
    );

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
                let fav_ids: Vec<String> = arr
                    .iter()
                    .take(25)
                    .filter_map(|fav| {
                        fav.get("favorite_item_id")
                            .and_then(|x| x.as_str())
                            .map(String::from)
                    })
                    .collect();
                for chunk in fav_ids.chunks(5) {
                    let mut set = tokio::task::JoinSet::new();
                    for (pos, fid) in chunk.iter().enumerate() {
                        let c = client.clone();
                        let t_path = format!("/v1/tracks/{fid}?app_name=Cadence");
                        set.spawn(async move {
                            let tr = audius_get(&c, &t_path).await.ok()?;
                            let tv = tr.json::<Value>().await.ok()?;
                            let t = tv.get("data").and_then(parse_audius_track)?;
                            Some((pos, t))
                        });
                    }
                    let mut batch: Vec<(usize, Track)> = Vec::new();
                    while let Some(res) = set.join_next().await {
                        if let Ok(Some(item)) = res {
                            batch.push(item);
                        }
                    }
                    batch.sort_by_key(|(pos, _)| *pos);
                    favorites.extend(batch.into_iter().map(|(_, t)| t));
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
    let enc_track_id = crate::lyrics::percent_encode_path_segment(track_id.trim());
    let mut last_err = String::from("Audius stream probe failed");
    for _ in 0..2 {
        let node = pick_node(client).await;
        let url = format!("{node}/v1/tracks/{enc_track_id}/stream?app_name=Cadence");
        match client
            .get(&url)
            .timeout(std::time::Duration::from_secs(18))
            .header("Range", "bytes=0-1")
            .send()
            .await
        {
            Ok(probe) if probe.status().is_success() || probe.status().as_u16() == 206 => {
                let final_url = probe.url().to_string();
                if crate::stream_proxy::validate_public_http_url(&final_url).is_err() {
                    last_err = "Audius stream redirected to disallowed host".into();
                    rotate_dead_node(&node).await;
                    continue;
                }
                let ct_low = probe
                    .headers()
                    .get("content-type")
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("")
                    .to_ascii_lowercase();
                if ct_low.starts_with("text/") || ct_low.starts_with("application/json") {
                    last_err = "Audius node returned non-audio payload".into();
                    rotate_dead_node(&node).await;
                    continue;
                }
                if probe.status().as_u16() == 206 {
                    let _ = tokio::time::timeout(
                        std::time::Duration::from_secs(6),
                        probe.bytes(),
                    )
                    .await;
                }
                return Ok(ResolvedStream {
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
                    warmed_head: None,
                });
            }
            Ok(probe) if probe.status().is_server_error() => {
                last_err = format!("Audius stream HTTP {}", probe.status().as_u16());
                rotate_dead_node(&node).await;
            }
            Ok(probe) => {
                return Err(format!("Audius stream HTTP {}", probe.status().as_u16()));
            }
            Err(e) => {
                last_err = format!("Audius stream probe failed: {e}");
                rotate_dead_node(&node).await;
            }
        }
    }
    Err(last_err)
}
