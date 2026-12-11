use regex::Regex;
use reqwest::Client;
use serde_json::Value;
use std::sync::{
    atomic::{AtomicU64, Ordering},
    LazyLock,
};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::{Mutex, RwLock};

use crate::models::{
    ImportedPlaylist, LinkedAccounts, ProviderKind, ResolvedStream, SoundCloudLibrary, Track,
};

const UA_WEB: &str =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36";

static CLIENT_ID: LazyLock<RwLock<Option<String>>> = LazyLock::new(|| RwLock::new(None));
static CLIENT_ID_REFRESH_LOCK: LazyLock<Mutex<()>> = LazyLock::new(|| Mutex::new(()));
static CLIENT_ID_REFRESHED_AT: AtomicU64 = AtomicU64::new(0);
static SCRIPT_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"src="(https://a-v2\.sndcdn\.com/assets/[^"]+\.js)""#).expect("regex")
});
static ID_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"client_id\s*[:=]\s*["']([a-zA-Z0-9]{32})["']"#).expect("regex"));

fn epoch_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn auth_header(accounts: &LinkedAccounts) -> Option<String> {
    let tok = accounts.soundcloud_token.trim();
    if tok.is_empty() {
        return None;
    }
    if tok.to_lowercase().starts_with("oauth ") || tok.to_lowercase().starts_with("bearer ") {
        Some(tok.to_string())
    } else {
        Some(format!("OAuth {tok}"))
    }
}

const SC_CLIENT_ID_TTL_SECS: u64 = 24 * 60 * 60;

fn client_id_cache_path() -> std::path::PathBuf {
    crate::store::data_dir().join("sc_client_id.txt")
}

fn read_disk_client_id() -> Option<String> {
    let raw = std::fs::read_to_string(client_id_cache_path()).ok()?;
    let (ts_str, cid) = raw.trim().split_once(':')?;
    let ts: u64 = ts_str.parse().ok()?;
    if epoch_now().saturating_sub(ts) < SC_CLIENT_ID_TTL_SECS && cid.len() == 32 {
        Some(cid.to_string())
    } else {
        None
    }
}

fn write_disk_client_id(cid: &str) {
    let path = client_id_cache_path();
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let tmp = path.with_extension("txt.tmp");
    if std::fs::write(&tmp, format!("{}:{cid}", epoch_now())).is_ok() {
        if std::fs::rename(&tmp, &path).is_err() {
            let _ = std::fs::remove_file(&path);
            let _ = std::fs::rename(&tmp, &path);
        }
    }
}

pub async fn get_client_id(
    client: &Client,
    accounts: &LinkedAccounts,
    force_refresh: bool,
) -> Result<String, String> {
    if !accounts.soundcloud_client_id.trim().is_empty() {
        return Ok(accounts.soundcloud_client_id.trim().to_string());
    }
    if !force_refresh {
        if let Some(id) = CLIENT_ID.read().await.clone() {
            return Ok(id);
        }
    }

    // Single-flight lock prevents concurrent searches/resolves from scraping SoundCloud bundles simultaneously
    let _refresh_guard = CLIENT_ID_REFRESH_LOCK.lock().await;
    if let Some(id) = CLIENT_ID.read().await.clone() {
        let age = epoch_now().saturating_sub(CLIENT_ID_REFRESHED_AT.load(Ordering::SeqCst));
        if !force_refresh || age <= 5 {
            return Ok(id);
        }
    }
    if !force_refresh {
        if let Ok(Some(disk_id)) = tokio::task::spawn_blocking(read_disk_client_id).await {
            *CLIENT_ID.write().await = Some(disk_id.clone());
            return Ok(disk_id);
        }
    }

    let html = tokio::time::timeout(
        Duration::from_secs(18),
        client.get("https://soundcloud.com").header("User-Agent", UA_WEB).send(),
    )
    .await
    .map_err(|_| "SoundCloud home timed out".to_string())?
    .map_err(|e| format!("SoundCloud home failed: {e}"))?
    .text()
    .await
    .map_err(|e| format!("SoundCloud HTML error: {e}"))?;

    let script_urls: Vec<String> = SCRIPT_RE
        .captures_iter(&html)
        .map(|c| c[1].to_string())
        .collect();
    drop(html);

    // Fetch up to 6 trailing JS chunks in bounded parallel waves of 3 (fast cold scrape without heap spike)
    let candidates: Vec<String> = script_urls.into_iter().rev().take(6).collect();
    for wave in candidates.chunks(3) {
        let mut set = tokio::task::JoinSet::new();
        for script_url in wave {
            let c = client.clone();
            let u = script_url.clone();
            set.spawn(async move {
                let resp = tokio::time::timeout(
                    Duration::from_secs(16),
                    c.get(&u).header("User-Agent", UA_WEB).send(),
                )
                .await
                .ok()?
                .ok()?;
                let js = tokio::time::timeout(Duration::from_secs(8), resp.text())
                    .await
                    .ok()?
                    .ok()?;
                ID_RE.captures(&js).map(|cap| cap[1].to_string())
            });
        }
        while let Some(joined) = set.join_next().await {
            if let Ok(Some(cid)) = joined {
                set.abort_all();
                *CLIENT_ID.write().await = Some(cid.clone());
                CLIENT_ID_REFRESHED_AT.store(epoch_now(), Ordering::SeqCst);
                let cid_disk = cid.clone();
                let _ = tokio::task::spawn_blocking(move || write_disk_client_id(&cid_disk)).await;
                return Ok(cid);
            }
        }
    }

    Err("Could not extract SoundCloud client_id".into())
}

pub async fn warm_client_id(client: &Client, accounts: &LinkedAccounts) {
    if !accounts.soundcloud_client_id.trim().is_empty() {
        return;
    }
    if CLIENT_ID.read().await.is_some() {
        return;
    }
    // Load valid cached client_id from disk without taking the refresh lock over network I/O
    if let Ok(Some(disk_id)) = tokio::task::spawn_blocking(read_disk_client_id).await {
        *CLIENT_ID.write().await = Some(disk_id);
        return;
    }
    let _ = get_client_id(client, accounts, false).await;
}

fn normalize_sc_art(raw: &str, is_avatar: bool) -> String {
    if raw.is_empty() || raw.contains("default_avatar") {
        return String::new();
    }
    if is_avatar {
        return raw.to_string();
    }
    raw.replace("-large", "-t200x200")
}

fn parse_track_item(item: &Value) -> Option<Track> {
    let id = item.get("id").and_then(|v| v.as_u64()).unwrap_or(0);
    if id == 0 {
        return None;
    }
    let title = item.get("title").and_then(|v| v.as_str())?.trim().to_string();
    if title.is_empty() {
        return None;
    }
    let artist = item
        .pointer("/user/username")
        .and_then(|v| v.as_str())
        .unwrap_or("SoundCloud")
        .to_string();
    let duration_ms = item.get("duration").and_then(|v| v.as_u64()).unwrap_or(0);
    let art = item
        .get("artwork_url")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(|s| normalize_sc_art(s, false))
        .filter(|s| !s.is_empty())
        .or_else(|| {
            item.pointer("/user/avatar_url")
                .and_then(|v| v.as_str())
                .map(|s| normalize_sc_art(s, true))
                .filter(|s| !s.is_empty())
        })
        .unwrap_or_default();
    let permalink = item
        .get("permalink_url")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();

    // Always store `id:<numeric_id>` so resolver gets fresh transcodings + track_authorization
    Some(Track {
        id: format!("sc-{id}"),
        title,
        artist,
        album: String::new(),
        duration_ms,
        artwork_url: art,
        provider: ProviderKind::Soundcloud,
        source_id: format!("id:{id}"),
        external_url: permalink,
        played_at: None,
        platform: None,
    })
}

fn sc_request(client: &Client, url: &str, accounts: &LinkedAccounts) -> reqwest::RequestBuilder {
    let mut req = client
        .get(url)
        .header("User-Agent", UA_WEB)
        .header("Origin", "https://soundcloud.com")
        .header("Referer", "https://soundcloud.com/")
        .header("Accept", "application/json");
    if let Some(auth) = auth_header(accounts) {
        req = req.header("Authorization", auth);
    }
    req
}

/// Sends a SoundCloud API v2 GET request with 1 transient transport retry and automatic 401 client_id refresh.
async fn sc_get_with_refresh<F>(
    client: &Client,
    accounts: &LinkedAccounts,
    build_url: F,
) -> Result<(reqwest::Response, String), String>
where
    F: Fn(&str) -> String,
{
    let cid = get_client_id(client, accounts, false).await?;
    let url = build_url(&cid);
    let res = match sc_request(client, &url, accounts)
        .timeout(Duration::from_secs(18))
        .send()
        .await
    {
        Ok(r) => r,
        Err(first_err) if first_err.is_timeout() => {
            return Err(format!("SoundCloud request timed out: {first_err}"));
        }
        Err(_) => sc_request(client, &url, accounts)
            .timeout(Duration::from_secs(18))
            .send()
            .await
            .map_err(|e| format!("SoundCloud request failed: {e}"))?,
    };

    if res.status().as_u16() == 401 && accounts.soundcloud_client_id.trim().is_empty() {
        let fresh = get_client_id(client, accounts, true).await?;
        let retry_url = build_url(&fresh);
        let retry_res = sc_request(client, &retry_url, accounts)
            .timeout(Duration::from_secs(18))
            .send()
            .await
            .map_err(|e| format!("SoundCloud retry failed: {e}"))?;
        return Ok((retry_res, fresh));
    }
    Ok((res, cid))
}

fn item_has_full_transcoding(item: &Value) -> bool {
    let policy = item.get("policy").and_then(|v| v.as_str()).unwrap_or("ALLOW");
    if policy == "BLOCK" || policy == "SNIP" {
        return false;
    }
    if let Some(arr) = item.pointer("/media/transcodings").and_then(|v| v.as_array()) {
        if !arr.is_empty() {
            return arr
                .iter()
                .any(|tr| !tr.get("snipped").and_then(|v| v.as_bool()).unwrap_or(false));
        }
    }
    true
}

pub async fn search_with_policy(
    client: &Client,
    query: &str,
    limit: usize,
    accounts: &LinkedAccounts,
    full_only: bool,
) -> Result<Vec<Track>, String> {
    let encoded: String = url::form_urlencoded::byte_serialize(query.as_bytes()).collect();
    let (res, _) = sc_get_with_refresh(client, accounts, |cid| {
        format!("https://api-v2.soundcloud.com/search/tracks?q={encoded}&client_id={cid}&limit={limit}")
    })
    .await?;

    if !res.status().is_success() {
        return Err(format!("SoundCloud HTTP {}", res.status().as_u16()));
    }

    let body: Value = res
        .json()
        .await
        .map_err(|e| format!("SoundCloud JSON error: {e}"))?;
    let items = body
        .get("collection")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();

    // Filter out SNIP-only Go+ preview-only tracks when full tracks are required
    let mut full_tracks = Vec::new();
    let mut fallback_tracks = Vec::new();
    for item in items {
        let policy = item.get("policy").and_then(|v| v.as_str()).unwrap_or("ALLOW");
        if policy == "BLOCK" {
            continue;
        }
        if let Some(t) = parse_track_item(&item) {
            if item_has_full_transcoding(&item) {
                full_tracks.push(t);
            } else if !full_only {
                fallback_tracks.push(t);
            }
        }
    }
    if !full_only {
        full_tracks.extend(fallback_tracks);
    }
    Ok(full_tracks)
}

pub async fn search(
    client: &Client,
    query: &str,
    limit: usize,
    accounts: &LinkedAccounts,
) -> Result<Vec<Track>, String> {
    search_with_policy(client, query, limit, accounts, false).await
}

pub async fn resolve_audio_stream(
    client: &Client,
    source_id: &str,
    accounts: &LinkedAccounts,
) -> Result<ResolvedStream, String> {
    resolve_audio_stream_with_media(client, client, source_id, accounts).await
}

pub async fn resolve_audio_stream_with_media(
    client: &Client,
    media_client: &Client,
    source_id: &str,
    accounts: &LinkedAccounts,
) -> Result<ResolvedStream, String> {
    let track_id = source_id
        .trim_start_matches("id:")
        .trim_start_matches("sc-");

    let (meta_resp, cid) = sc_get_with_refresh(client, accounts, |c| {
        format!("https://api-v2.soundcloud.com/tracks/{track_id}?client_id={c}")
    })
    .await?;
    if !meta_resp.status().is_success() {
        return Err(format!(
            "SoundCloud track HTTP {}",
            meta_resp.status().as_u16()
        ));
    }
    let meta: Value = meta_resp
        .json()
        .await
        .map_err(|e| format!("SoundCloud meta JSON: {e}"))?;

    let track_auth = meta
        .get("track_authorization")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let transcodings = meta
        .pointer("/media/transcodings")
        .and_then(|v| v.as_array())
        .ok_or_else(|| "No transcodings available for SoundCloud track".to_string())?;

    // Order candidates:
    // 1. Progressive MP3 (unsnipped) — instant direct seek
    // 2. HLS MP4 AAC (unsnipped) — full-length high-quality AAC via our HLS proxy + hls.js
    // 3. HLS MP3 (unsnipped) — full-length MP3 via our HLS proxy + hls.js
    // 4. Any remaining progressive/HLS
    let mut ranked: Vec<(u8, bool, String, String)> = Vec::new();
    for tr in transcodings {
        let Some(url) = tr.get("url").and_then(|v| v.as_str()) else {
            continue;
        };
        let proto = tr
            .pointer("/format/protocol")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let mime = tr
            .pointer("/format/mime_type")
            .and_then(|v| v.as_str())
            .unwrap_or("audio/mpeg");
        let snipped = tr.get("snipped").and_then(|v| v.as_bool()).unwrap_or(false);

        let is_hls = proto == "hls";
        let priority = match (snipped, proto, mime.contains("mp4")) {
            (false, "progressive", _) => 0,
            (false, "hls", true) => 1,
            (false, "hls", false) => 2,
            (true, "progressive", _) => 3,
            _ => 4,
        };
        ranked.push((priority, is_hls, mime.to_string(), url.to_string()));
    }
    ranked.sort_by_key(|r| r.0);

    let auth_hdr = auth_header(accounts);

    for (prio, is_hls, mime, tr_url) in ranked {
        // Skip snipped 30s previews unless nothing else exists? Actually skip snipped previews when resolving cross-provider!
        if prio >= 3 {
            continue;
        }
        let sep = if tr_url.contains('?') { '&' } else { '?' };
        let mut full = format!("{tr_url}{sep}client_id={cid}");
        if !track_auth.is_empty() {
            let ta_enc: String =
                url::form_urlencoded::byte_serialize(track_auth.as_bytes()).collect();
            full.push_str(&format!("&track_authorization={ta_enc}"));
        }

        let mut req = client
            .get(&full)
            .timeout(Duration::from_secs(16))
            .header("User-Agent", UA_WEB)
            .header("Origin", "https://soundcloud.com")
            .header("Referer", "https://soundcloud.com/");
        if let Some(a) = &auth_hdr {
            req = req.header("Authorization", a);
        }

        let Ok(res) = req.send().await else {
            continue;
        };
        if !res.status().is_success() {
            continue;
        }
        let Ok(body) = res.json::<Value>().await else {
            continue;
        };
        let Some(stream_url) = body.get("url").and_then(|v| v.as_str()) else {
            continue;
        };

        if is_hls {
            // Verify HLS playlist on media_client so hls.js reuses the already-warmed CDN TLS socket
            if let Ok(m3u_resp) = media_client
                .get(stream_url)
                .timeout(Duration::from_secs(18))
                .header("User-Agent", UA_WEB)
                .send()
                .await
            {
                if m3u_resp.status().is_success() {
                    if let Ok(Ok(m3u_txt)) =
                        tokio::time::timeout(Duration::from_secs(8), m3u_resp.text()).await
                    {
                        let has_segment = m3u_txt
                            .lines()
                            .any(|l| {
                                let t = l.trim();
                                !t.is_empty() && !t.starts_with('#')
                            });
                        if m3u_txt.contains("#EXTM3U") && has_segment {
                            let is_aac = mime.contains("mp4");
                            return Ok(ResolvedStream {
                                url: stream_url.to_string(),
                                mime_type: "application/vnd.apple.mpegurl".into(),
                                bitrate: if is_aac { 160_000 } else { 128_000 },
                                is_hls: true,
                                quality_label: if is_aac {
                                    "SoundCloud · HLS AAC".into()
                                } else {
                                    "SoundCloud · HLS MP3".into()
                                },
                                user_agent: UA_WEB.to_string(),
                                referer: Some("https://soundcloud.com/".into()),
                                auth_header: auth_hdr,
                                provider: ProviderKind::Soundcloud,
                                cached_at_epoch: epoch_now(),
                                warmed_head: None,
                            });
                        }
                    }
                }
            }
        } else {
            // Verify direct progressive stream on media_client with SSRF check + 2-byte drain on 206
            if crate::stream_proxy::validate_public_http_url(stream_url).is_err() {
                continue;
            }
            if let Ok(probe) = media_client
                .get(stream_url)
                .timeout(Duration::from_secs(18))
                .header("User-Agent", UA_WEB)
                .header("Referer", "https://soundcloud.com/")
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
                    if code == 206 {
                        let _ = tokio::time::timeout(Duration::from_secs(6), probe.bytes()).await;
                    }
                    return Ok(ResolvedStream {
                        url: final_url,
                        mime_type: "audio/mpeg".into(),
                        bitrate: 128_000,
                        is_hls: false,
                        quality_label: "SoundCloud · MP3 128k".into(),
                        user_agent: UA_WEB.to_string(),
                        referer: Some("https://soundcloud.com/".into()),
                        auth_header: auth_hdr,
                        provider: ProviderKind::Soundcloud,
                        cached_at_epoch: epoch_now(),
                        warmed_head: None,
                    });
                }
            }
        }
    }

    Err("No full playable stream found for this SoundCloud track".into())
}

fn normalize_sc_profile_url(raw: &str) -> String {
    let s = raw.trim().trim_end_matches('/');
    if s.starts_with("http://") || s.starts_with("https://") {
        s.to_string()
    } else {
        let handle = s.trim_start_matches('@').trim_start_matches("soundcloud.com/");
        format!("https://soundcloud.com/{handle}")
    }
}

async fn hydrate_track_stubs(
    client: &Client,
    cid: &str,
    raw_tracks: &[Value],
    accounts: &LinkedAccounts,
) -> Vec<Track> {
    let mut hydrated = Vec::new();
    let mut missing_ids: Vec<u64> = Vec::new();

    for item in raw_tracks {
        if let Some(t) = parse_track_item(item) {
            hydrated.push(t);
        } else if let Some(id) = item.get("id").and_then(|v| v.as_u64()) {
            missing_ids.push(id);
        }
    }

    // Batch-fetch stub IDs in chunks of 45 (SoundCloud /tracks?ids=... limit is 50)
    let mut active_cid = cid.to_string();
    for chunk in missing_ids.chunks(45) {
        let id_csv = chunk
            .iter()
            .map(|id| id.to_string())
            .collect::<Vec<_>>()
            .join(",");
        for attempt in 0..2 {
            let url = format!("https://api-v2.soundcloud.com/tracks?ids={id_csv}&client_id={active_cid}");
            let mut req = client
                .get(&url)
                .timeout(Duration::from_secs(18))
                .header("User-Agent", UA_WEB)
                .header("Origin", "https://soundcloud.com")
                .header("Referer", "https://soundcloud.com/");
            if let Some(auth) = auth_header(accounts) {
                req = req.header("Authorization", auth);
            }
            if let Ok(resp) = req.send().await {
                if resp.status().as_u16() == 401 && attempt == 0 {
                    if let Ok(fresh) = get_client_id(client, accounts, true).await {
                        active_cid = fresh;
                        continue;
                    }
                }
                if let Ok(arr) = resp.json::<Vec<Value>>().await {
                    for item in arr {
                        if let Some(t) = parse_track_item(&item) {
                            hydrated.push(t);
                        }
                    }
                }
            }
            break;
        }
    }

    hydrated
}

pub async fn fetch_user_library(
    client: &Client,
    handle_or_url: &str,
    accounts: &LinkedAccounts,
) -> Result<SoundCloudLibrary, String> {
    let profile_url = normalize_sc_profile_url(handle_or_url);
    let enc_url: String = url::form_urlencoded::byte_serialize(profile_url.as_bytes()).collect();

    let (resp, cid) = sc_get_with_refresh(client, accounts, |c| {
        format!("https://api-v2.soundcloud.com/resolve?url={enc_url}&client_id={c}")
    })
    .await?;
    if !resp.status().is_success() {
        return Err(format!(
            "SoundCloud user not found (HTTP {})",
            resp.status().as_u16()
        ));
    }
    let user: Value = resp
        .json()
        .await
        .map_err(|e| format!("SoundCloud user JSON error: {e}"))?;

    let uid = user
        .get("id")
        .and_then(|v| v.as_u64())
        .ok_or_else(|| "Could not find SoundCloud user ID at that handle/URL".to_string())?;
    let username = user
        .get("username")
        .and_then(|v| v.as_str())
        .unwrap_or("SoundCloud User")
        .to_string();
    let permalink = user
        .get("permalink_url")
        .and_then(|v| v.as_str())
        .unwrap_or(&profile_url)
        .to_string();
    let avatar_url = user
        .get("avatar_url")
        .and_then(|v| v.as_str())
        .map(|s| normalize_sc_art(s, true))
        .unwrap_or_default();
    let followers = user
        .get("followers_count")
        .and_then(|v| v.as_u64())
        .unwrap_or(0);

    let (likes_res, tracks_res, sets_res) = tokio::join!(
        sc_get_with_refresh(client, accounts, |c| {
            format!("https://api-v2.soundcloud.com/users/{uid}/track_likes?client_id={c}&limit=50")
        }),
        sc_get_with_refresh(client, accounts, |c| {
            format!("https://api-v2.soundcloud.com/users/{uid}/tracks?client_id={c}&limit=50")
        }),
        sc_get_with_refresh(client, accounts, |c| {
            format!("https://api-v2.soundcloud.com/users/{uid}/playlists?client_id={c}&limit=16")
        }),
    );

    let mut likes = Vec::new();
    if let Ok((r, _)) = likes_res {
        if let Ok(v) = r.json::<Value>().await {
            if let Some(arr) = v.get("collection").and_then(|c| c.as_array()) {
                for row in arr {
                    if let Some(t) = row.get("track").and_then(parse_track_item) {
                        likes.push(t);
                    }
                }
            }
        }
    }

    let mut tracks = Vec::new();
    if let Ok((r, _)) = tracks_res {
        if let Ok(v) = r.json::<Value>().await {
            if let Some(arr) = v.get("collection").and_then(|c| c.as_array()) {
                for row in arr {
                    if let Some(t) = parse_track_item(row) {
                        tracks.push(t);
                    }
                }
            }
        }
    }

    let mut playlists = Vec::new();
    if let Ok((r, _)) = sets_res {
        if let Ok(v) = r.json::<Value>().await {
            if let Some(arr) = v.get("collection").and_then(|c| c.as_array()) {
                for set in arr {
                    let name = set
                        .get("title")
                        .and_then(|x| x.as_str())
                        .unwrap_or("SoundCloud Set")
                        .to_string();
                    let art = set
                        .get("artwork_url")
                        .and_then(|x| x.as_str())
                        .map(|s| s.replace("-large", "-t500x500"))
                        .unwrap_or_default();
                    let raw_list = set
                        .get("tracks")
                        .and_then(|x| x.as_array())
                        .cloned()
                        .unwrap_or_default();
                    let hydrated = hydrate_track_stubs(client, &cid, &raw_list, accounts).await;
                    if !hydrated.is_empty() {
                        playlists.push(ImportedPlaylist {
                            name,
                            source: "SoundCloud".into(),
                            artwork_url: if art.is_empty() {
                                hydrated[0].artwork_url.clone()
                            } else {
                                art
                            },
                            tracks: hydrated,
                        });
                    }
                }
            }
        }
    }

    Ok(SoundCloudLibrary {
        username,
        permalink,
        avatar_url,
        followers,
        likes,
        tracks,
        playlists,
    })
}

pub async fn import_playlist_url(
    client: &Client,
    url: &str,
    accounts: &LinkedAccounts,
) -> Result<ImportedPlaylist, String> {
    let clean = url.trim();
    let enc_url: String = url::form_urlencoded::byte_serialize(clean.as_bytes()).collect();

    let (resp, cid) = sc_get_with_refresh(client, accounts, |c| {
        format!("https://api-v2.soundcloud.com/resolve?url={enc_url}&client_id={c}")
    })
    .await?;
    if !resp.status().is_success() {
        return Err(format!(
            "SoundCloud URL could not be resolved (HTTP {})",
            resp.status().as_u16()
        ));
    }
    let body: Value = resp
        .json()
        .await
        .map_err(|e| format!("SoundCloud JSON error: {e}"))?;

    let kind = body.get("kind").and_then(|v| v.as_str()).unwrap_or("");
    if kind == "playlist" {
        let name = body
            .get("title")
            .and_then(|v| v.as_str())
            .unwrap_or("SoundCloud Playlist")
            .to_string();
        let art = body
            .get("artwork_url")
            .and_then(|v| v.as_str())
            .map(|s| s.replace("-large", "-t500x500"))
            .unwrap_or_default();
        let raw_list = body
            .get("tracks")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        let tracks = hydrate_track_stubs(client, &cid, &raw_list, accounts).await;
        if tracks.is_empty() {
            return Err("That SoundCloud playlist has no visible tracks.".into());
        }
        return Ok(ImportedPlaylist {
            name,
            source: "SoundCloud".into(),
            artwork_url: if art.is_empty() {
                tracks[0].artwork_url.clone()
            } else {
                art
            },
            tracks,
        });
    } else if kind == "track" {
        if let Some(t) = parse_track_item(&body) {
            return Ok(ImportedPlaylist {
                name: t.title.clone(),
                source: "SoundCloud".into(),
                artwork_url: t.artwork_url.clone(),
                tracks: vec![t],
            });
        }
    } else if kind == "user" {
        let lib = fetch_user_library(client, clean, accounts).await?;
        let combined: Vec<Track> = if !lib.likes.is_empty() {
            lib.likes
        } else {
            lib.tracks
        };
        if combined.is_empty() {
            return Err("No public tracks or likes found for that SoundCloud user.".into());
        }
        return Ok(ImportedPlaylist {
            name: format!("{} · SoundCloud", lib.username),
            source: "SoundCloud".into(),
            artwork_url: lib.avatar_url,
            tracks: combined,
        });
    }

    Err("Unsupported SoundCloud link — paste a playlist (/sets/...), track, or profile URL.".into())
}
