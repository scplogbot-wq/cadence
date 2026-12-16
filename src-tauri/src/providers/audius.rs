use reqwest::Client;
use serde_json::Value;
use std::collections::HashMap;
use std::sync::LazyLock;
use std::time::{Duration, Instant};
use tokio::sync::RwLock;

use crate::models::{AudiusLibrary, ProviderKind, ResolvedStream, Track};
use crate::providers::{enc_q, epoch_now};

static NODE_HOSTS: LazyLock<RwLock<Vec<String>>> = LazyLock::new(|| {
    RwLock::new(vec!["https://api.audius.co".into(), "https://discoveryprovider.audius.co".into()])
});
static NODE_COOLDOWN: LazyLock<RwLock<HashMap<String, Instant>>> = LazyLock::new(|| RwLock::new(HashMap::new()));
const FALLBACK_NODE: &str = "https://api.audius.co";
const NODE_COOLDOWN_DURATION: Duration = Duration::from_secs(120);

async fn pick_node(client: &Client) -> String {
    let now = Instant::now();
    {
        let hosts = NODE_HOSTS.read().await;
        let cools = NODE_COOLDOWN.read().await;
        if let Some(h) = hosts.iter().find(|h| cools.get(*h).map(|until| now >= *until).unwrap_or(true)) {
            return h.clone();
        }
    }
    if let Ok(Ok(res)) = tokio::time::timeout(Duration::from_secs(8), client.get(FALLBACK_NODE).send()).await {
        if let Ok(val) = res.json::<Value>().await {
            if let Some(arr) = val.get("data").and_then(Value::as_array) {
                let hosts: Vec<String> = arr.iter().filter_map(Value::as_str)
                    .map(|s| s.trim().trim_end_matches('/').to_string())
                    .filter(|s| crate::stream_proxy::validate_public_http_url(s).is_ok())
                    .take(6).collect();
                if let Some(first) = hosts.first().cloned() {
                    *NODE_HOSTS.write().await = hosts;
                    NODE_COOLDOWN.write().await.retain(|_, until| *until > now);
                    return first;
                }
            }
        }
    }
    FALLBACK_NODE.into()
}

async fn rotate_dead_node(bad: &str) {
    NODE_COOLDOWN.write().await.insert(bad.to_string(), Instant::now() + NODE_COOLDOWN_DURATION);
    let mut hosts = NODE_HOSTS.write().await;
    if let Some(pos) = hosts.iter().position(|h| h == bad) {
        let h = hosts.remove(pos);
        hosts.push(h);
    }
}

async fn audius_get(client: &Client, path: &str) -> Result<reqwest::Response, String> {
    let mut last_err = "Audius request failed".to_string();
    for _ in 0..2 {
        let node = pick_node(client).await;
        match tokio::time::timeout(Duration::from_secs(18), client.get(format!("{node}{path}")).header("Accept", "application/json").send()).await {
            Ok(Ok(res)) if res.status().is_server_error() => { last_err = format!("Audius HTTP {}", res.status().as_u16()); rotate_dead_node(&node).await; }
            Ok(Ok(res)) => return Ok(res),
            Ok(Err(e)) => { last_err = format!("Audius request failed: {e}"); rotate_dead_node(&node).await; }
            Err(_) => { last_err = "Audius node timed out".into(); rotate_dead_node(&node).await; }
        }
    }
    Err(last_err)
}

fn parse_audius_track(item: &Value) -> Option<Track> {
    if item.get("is_streamable").and_then(Value::as_bool) == Some(false) { return None; }
    if item.get("is_unlisted").and_then(Value::as_bool) == Some(true) { return None; }
    if item.get("stream_conditions").map(|v| !v.is_null()).unwrap_or(false) { return None; }
    let tid = item.get("id").and_then(Value::as_str)?;
    Some(Track {
        id: format!("au-{tid}"),
        title: item.get("title").and_then(Value::as_str).unwrap_or("Unknown").into(),
        artist: item.pointer("/user/name").and_then(Value::as_str).unwrap_or("Audius Artist").into(),
        album: String::new(),
        duration_ms: item.get("duration").and_then(Value::as_u64).unwrap_or(0).saturating_mul(1000),
        artwork_url: item.pointer("/artwork/480x480").or_else(|| item.pointer("/artwork/150x150")).and_then(Value::as_str).unwrap_or("").into(),
        provider: ProviderKind::Audius,
        source_id: tid.into(),
        external_url: item.get("permalink").and_then(Value::as_str).map(|p| format!("https://audius.co{p}")).unwrap_or_default(),
        played_at: None, platform: None,
    })
}

async fn fetch_tracks(client: &Client, path: &str, label: &str, limit: usize) -> Result<Vec<Track>, String> {
    let res = audius_get(client, path).await?;
    if !res.status().is_success() { return Err(format!("{label} HTTP {}", res.status().as_u16())); }
    let body: Value = res.json().await.map_err(|e| format!("Audius JSON error: {e}"))?;
    Ok(body.get("data").and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[])
        .iter().filter_map(parse_audius_track).take(limit).collect())
}

pub async fn search(client: &Client, query: &str, limit: usize) -> Result<Vec<Track>, String> {
    fetch_tracks(client, &format!("/v1/tracks/search?query={}&limit={limit}&app_name=Cadence", enc_q(query)), "Audius", limit).await
}

pub async fn fetch_trending(client: &Client, limit: usize) -> Result<Vec<Track>, String> {
    fetch_tracks(client, &format!("/v1/tracks/trending?limit={limit}&app_name=Cadence"), "Audius trending", limit).await
}

pub async fn fetch_user_library(client: &Client, raw_handle: &str) -> Result<AudiusLibrary, String> {
    let clean = raw_handle.trim().split('?').next().unwrap_or("").split('#').next().unwrap_or("").trim_end_matches('/');
    let handle = clean.rsplit('/').next().unwrap_or("").trim_start_matches('@').to_string();
    if handle.is_empty() { return Err("Enter an Audius handle (e.g. skrillex or deadmau5).".into()); }
    let enc = crate::text_util::percent_encode_path_segment(&handle);
    let resp = audius_get(client, &format!("/v1/users/handle/{enc}?app_name=Cadence")).await?;
    if !resp.status().is_success() { return Err(format!("Audius user '@{handle}' not found.")); }
    let body: Value = resp.json().await.map_err(|e| format!("Audius JSON: {e}"))?;
    let u = body.get("data").ok_or_else(|| "Audius profile missing data".to_string())?;
    let uid_raw = u.get("id").and_then(Value::as_str).ok_or_else(|| "Audius user ID missing".to_string())?;
    let uid = crate::text_util::percent_encode_path_segment(uid_raw);
    let tracks_p = format!("/v1/users/{uid}/tracks?limit=40&app_name=Cadence");
    let favs_p = format!("/v1/users/{uid}/favorites?limit=40&app_name=Cadence");
    let (tracks_res, favs_res) = tokio::join!(audius_get(client, &tracks_p), audius_get(client, &favs_p));
    let tracks = match tracks_res {
        Ok(r) => r.json::<Value>().await.ok().and_then(|v| v.get("data").and_then(Value::as_array).cloned())
            .map(|a| a.iter().filter_map(parse_audius_track).collect()).unwrap_or_default(),
        Err(_) => Vec::new(),
    };
    let mut favorites = Vec::new();
    if let Ok(r) = favs_res {
        if let Ok(v) = r.json::<Value>().await {
            let fav_ids: Vec<String> = v.get("data").and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[])
                .iter().take(25).filter_map(|f| f.get("favorite_item_id").and_then(Value::as_str).map(String::from)).collect();
            for chunk in fav_ids.chunks(5) {
                let mut set = tokio::task::JoinSet::new();
                for (pos, fid) in chunk.iter().enumerate() {
                    let enc_fid = crate::text_util::percent_encode_path_segment(fid);
                    let (c, path) = (client.clone(), format!("/v1/tracks/{enc_fid}?app_name=Cadence"));
                    set.spawn(async move {
                        let tv = audius_get(&c, &path).await.ok()?.json::<Value>().await.ok()?;
                        Some((pos, tv.get("data").and_then(parse_audius_track)?))
                    });
                }
                let mut batch = Vec::new();
                while let Some(res) = set.join_next().await { if let Ok(Some(item)) = res { batch.push(item); } }
                batch.sort_by_key(|(p, _)| *p);
                favorites.extend(batch.into_iter().map(|(_, t)| t));
            }
        }
    }
    Ok(AudiusLibrary {
        name: u.get("name").and_then(Value::as_str).unwrap_or(&handle).into(),
        handle,
        avatar_url: u.pointer("/profile_picture/480x480").or_else(|| u.pointer("/profile_picture/150x150")).and_then(Value::as_str).unwrap_or("").into(),
        followers: u.get("follower_count").and_then(Value::as_u64).unwrap_or(0),
        favorites, tracks,
    })
}

pub async fn resolve_audio_stream(client: &Client, track_id: &str) -> Result<ResolvedStream, String> {
    let enc_id = crate::text_util::percent_encode_path_segment(track_id.trim());
    let mut last_err = "Audius stream probe failed".to_string();
    for _ in 0..2 {
        let node = pick_node(client).await;
        let url = format!("{node}/v1/tracks/{enc_id}/stream?app_name=Cadence");
        if crate::stream_proxy::validate_public_http_url_dns(&url).await.is_err() {
            last_err = "Audius node failed DNS safety check".into(); rotate_dead_node(&node).await; continue;
        }
        match client.get(&url).timeout(Duration::from_secs(18)).header("Range", "bytes=0-1").send().await {
            Ok(probe) if probe.status().is_success() || probe.status().as_u16() == 206 => {
                let fu = probe.url().to_string();
                let raw_ct = probe.headers().get("content-type").and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
                let ct = raw_ct.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
                if crate::stream_proxy::validate_public_http_url(&fu).is_err()
                    || !crate::stream_proxy::is_response_public_ip(&probe)
                {
                    last_err = "Audius stream redirected to disallowed host".into(); rotate_dead_node(&node).await; continue;
                }
                if ct.starts_with("text/") || ct.starts_with("application/json") {
                    last_err = "Audius node returned non-audio payload".into(); rotate_dead_node(&node).await; continue;
                }
                let mime_type = if ct.starts_with("audio/") { ct } else { "audio/mpeg".into() };
                if probe.status().as_u16() == 206 { let _ = tokio::time::timeout(Duration::from_secs(6), probe.bytes()).await; }
                return Ok(ResolvedStream {
                    url: fu, mime_type, bitrate: 320_000, is_hls: false,
                    quality_label: "Audius · MP3 320k".into(), user_agent: "Cadence/1.0".into(),
                    referer: None, auth_header: None, provider: ProviderKind::Audius,
                    cached_at_epoch: epoch_now(), warmed_head: None,
                });
            }
            Ok(p) if p.status().is_server_error() => { last_err = format!("Audius stream HTTP {}", p.status().as_u16()); rotate_dead_node(&node).await; }
            Ok(p) => return Err(format!("Audius stream HTTP {}", p.status().as_u16())),
            Err(e) => { last_err = format!("Audius stream probe failed: {e}"); rotate_dead_node(&node).await; }
        }
    }
    Err(last_err)
}
