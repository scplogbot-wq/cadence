use regex::Regex;
use reqwest::Client;
use serde_json::Value;
use std::sync::{atomic::{AtomicU64, Ordering}, LazyLock};
use std::time::Duration;
use tokio::sync::{Mutex, RwLock};

use crate::models::{ImportedPlaylist, LinkedAccounts, ProviderKind, ResolvedStream, SoundCloudLibrary, Track};
use crate::providers::{enc_q, epoch_now, UA_WEB};

static CLIENT_ID: LazyLock<RwLock<Option<String>>> = LazyLock::new(|| RwLock::new(None));
static CLIENT_ID_REFRESH_LOCK: LazyLock<Mutex<()>> = LazyLock::new(|| Mutex::new(()));
static CLIENT_ID_REFRESHED_AT: AtomicU64 = AtomicU64::new(0);
static SCRIPT_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"src="(https://a-v2\.sndcdn\.com/assets/[^"]+\.js)""#).unwrap());
static ID_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"client_id\s*[:=]\s*["']([a-zA-Z0-9]{32})["']"#).unwrap());
const SC_CLIENT_ID_TTL_SECS: u64 = 24 * 60 * 60;

fn auth_header(accounts: &LinkedAccounts) -> Option<String> {
    let tok = accounts.soundcloud_token.trim();
    if tok.is_empty() { return None; }
    let low = tok.to_ascii_lowercase();
    Some(if low.starts_with("oauth ") || low.starts_with("bearer ") { tok.into() } else { format!("OAuth {tok}") })
}

fn client_id_cache_path() -> std::path::PathBuf { crate::store::data_dir().join("sc_client_id.txt") }

fn read_disk_client_id() -> Option<String> {
    let raw = std::fs::read_to_string(client_id_cache_path()).ok()?;
    let (ts_s, cid) = raw.trim().split_once(':')?;
    let ts: u64 = ts_s.parse().ok()?;
    (epoch_now().saturating_sub(ts) < SC_CLIENT_ID_TTL_SECS && cid.len() == 32).then(|| cid.to_string())
}

fn write_disk_client_id(cid: &str) {
    let path = client_id_cache_path();
    if let Some(p) = path.parent() { let _ = std::fs::create_dir_all(p); }
    let tmp = path.with_extension(format!("txt.{}.tmp", std::process::id()));
    if std::fs::write(&tmp, format!("{}:{cid}", epoch_now())).is_ok() {
        let _ = crate::store::atomic_replace_file(&tmp, &path);
    }
}

pub async fn get_client_id(client: &Client, accounts: &LinkedAccounts, force_refresh: bool) -> Result<String, String> {
    if !accounts.soundcloud_client_id.trim().is_empty() { return Ok(accounts.soundcloud_client_id.trim().into()); }
    if !force_refresh {
        if let Some(id) = CLIENT_ID.read().await.clone() { return Ok(id); }
    }
    let _guard = CLIENT_ID_REFRESH_LOCK.lock().await;
    if let Some(id) = CLIENT_ID.read().await.clone() {
        if !force_refresh || epoch_now().saturating_sub(CLIENT_ID_REFRESHED_AT.load(Ordering::SeqCst)) <= 5 {
            return Ok(id);
        }
    }
    if !force_refresh {
        if let Ok(Some(disk_id)) = tokio::task::spawn_blocking(read_disk_client_id).await {
            *CLIENT_ID.write().await = Some(disk_id.clone());
            return Ok(disk_id);
        }
    }
    let html = tokio::time::timeout(Duration::from_secs(18), client.get("https://soundcloud.com").header("User-Agent", UA_WEB).send())
        .await.map_err(|_| "SoundCloud home timed out".to_string())?
        .map_err(|e| format!("SoundCloud home failed: {e}"))?
        .text().await.map_err(|e| format!("SoundCloud HTML error: {e}"))?;
    let candidates: Vec<String> = SCRIPT_RE.captures_iter(&html).map(|c| c[1].to_string()).collect::<Vec<_>>().into_iter().rev().take(6).collect();
    drop(html);

    for wave in candidates.chunks(3) {
        let mut set = tokio::task::JoinSet::new();
        for u in wave {
            let (c, u) = (client.clone(), u.clone());
            set.spawn(async move {
                let resp = tokio::time::timeout(Duration::from_secs(16), c.get(&u).header("User-Agent", UA_WEB).send()).await.ok()?.ok()?;
                let js = tokio::time::timeout(Duration::from_secs(8), resp.text()).await.ok()?.ok()?;
                ID_RE.captures(&js).map(|cap| cap[1].to_string())
            });
        }
        while let Some(joined) = set.join_next().await {
            if let Ok(Some(cid)) = joined {
                set.abort_all();
                *CLIENT_ID.write().await = Some(cid.clone());
                CLIENT_ID_REFRESHED_AT.store(epoch_now(), Ordering::SeqCst);
                let d = cid.clone();
                let _ = tokio::task::spawn_blocking(move || write_disk_client_id(&d)).await;
                return Ok(cid);
            }
        }
    }
    Err("Could not extract SoundCloud client_id".into())
}

pub async fn warm_client_id(client: &Client, accounts: &LinkedAccounts) {
    if !accounts.soundcloud_client_id.trim().is_empty() || CLIENT_ID.read().await.is_some() { return; }
    if let Ok(Some(disk_id)) = tokio::task::spawn_blocking(read_disk_client_id).await {
        *CLIENT_ID.write().await = Some(disk_id);
        return;
    }
    let _ = get_client_id(client, accounts, false).await;
}

fn normalize_sc_art(raw: &str, is_avatar: bool) -> String {
    if raw.is_empty() || raw.contains("default_avatar") { String::new() }
    else if is_avatar { raw.to_string() }
    else { raw.replace("-large", "-t200x200") }
}

fn parse_track_item(item: &Value) -> Option<Track> {
    let id = item.get("id").and_then(Value::as_u64).filter(|&i| i > 0)?;
    let title = item.get("title").and_then(Value::as_str)?.trim().to_string();
    if title.is_empty() { return None; }
    let art = item.get("artwork_url").and_then(Value::as_str).filter(|s| !s.is_empty())
        .map(|s| normalize_sc_art(s, false)).filter(|s| !s.is_empty())
        .or_else(|| item.pointer("/user/avatar_url").and_then(Value::as_str).map(|s| normalize_sc_art(s, true)).filter(|s| !s.is_empty()))
        .unwrap_or_default();
    Some(Track {
        id: format!("sc-{id}"), title,
        artist: item.pointer("/user/username").and_then(Value::as_str).unwrap_or("SoundCloud").into(),
        album: String::new(),
        duration_ms: item.get("duration").and_then(Value::as_u64).unwrap_or(0),
        artwork_url: art, provider: ProviderKind::Soundcloud,
        source_id: format!("id:{id}"),
        external_url: item.get("permalink_url").and_then(Value::as_str).unwrap_or("").into(),
        played_at: None, platform: None,
    })
}

fn sc_request(client: &Client, url: &str, accounts: &LinkedAccounts) -> reqwest::RequestBuilder {
    let mut req = client.get(url).header("User-Agent", UA_WEB)
        .header("Origin", "https://soundcloud.com").header("Referer", "https://soundcloud.com/").header("Accept", "application/json");
    if let Some(auth) = auth_header(accounts) { req = req.header("Authorization", auth); }
    req
}

async fn sc_get_with_refresh<F: Fn(&str) -> String>(client: &Client, accounts: &LinkedAccounts, build_url: F) -> Result<(reqwest::Response, String), String> {
    let cid = get_client_id(client, accounts, false).await?;
    let url = build_url(&cid);
    let res = match sc_request(client, &url, accounts).timeout(Duration::from_secs(18)).send().await {
        Ok(r) => r,
        Err(e) if e.is_timeout() => return Err(format!("SoundCloud request timed out: {e}")),
        Err(_) => sc_request(client, &url, accounts).timeout(Duration::from_secs(18)).send().await
            .map_err(|e| format!("SoundCloud request failed: {e}"))?,
    };
    if res.status().as_u16() == 401 && accounts.soundcloud_client_id.trim().is_empty() {
        let fresh = get_client_id(client, accounts, true).await?;
        let retry = sc_request(client, &build_url(&fresh), accounts).timeout(Duration::from_secs(18)).send().await
            .map_err(|e| format!("SoundCloud retry failed: {e}"))?;
        return Ok((retry, fresh));
    }
    Ok((res, cid))
}

fn item_has_full_transcoding(item: &Value) -> bool {
    let policy = item.get("policy").and_then(Value::as_str).unwrap_or("ALLOW");
    if matches!(policy, "BLOCK" | "SNIP") { return false; }
    item.pointer("/media/transcodings").and_then(Value::as_array)
        .filter(|a| !a.is_empty())
        .map(|a| a.iter().any(|tr| !tr.get("snipped").and_then(Value::as_bool).unwrap_or(false)))
        .unwrap_or(true)
}

pub async fn search_with_policy(client: &Client, query: &str, limit: usize, accounts: &LinkedAccounts, full_only: bool) -> Result<Vec<Track>, String> {
    let enc = enc_q(query);
    let (res, _) = sc_get_with_refresh(client, accounts, |cid| format!("https://api-v2.soundcloud.com/search/tracks?q={enc}&client_id={cid}&limit={limit}")).await?;
    if !res.status().is_success() { return Err(format!("SoundCloud HTTP {}", res.status().as_u16())); }
    let body: Value = res.json().await.map_err(|e| format!("SoundCloud JSON error: {e}"))?;
    let (mut full, mut fallback) = (Vec::new(), Vec::new());
    for item in body.get("collection").and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[]) {
        if item.get("policy").and_then(Value::as_str).unwrap_or("ALLOW") == "BLOCK" { continue; }
        if let Some(t) = parse_track_item(item) {
            if item_has_full_transcoding(item) { full.push(t); }
            else if !full_only { fallback.push(t); }
        }
    }
    if !full_only { full.extend(fallback); }
    Ok(full)
}

pub async fn search(client: &Client, query: &str, limit: usize, accounts: &LinkedAccounts) -> Result<Vec<Track>, String> {
    search_with_policy(client, query, limit, accounts, false).await
}

pub async fn resolve_audio_stream(client: &Client, source_id: &str, accounts: &LinkedAccounts) -> Result<ResolvedStream, String> {
    resolve_audio_stream_with_media(client, client, source_id, accounts).await
}

pub async fn resolve_audio_stream_with_media(client: &Client, media_client: &Client, source_id: &str, accounts: &LinkedAccounts) -> Result<ResolvedStream, String> {
    let tid = source_id.trim_start_matches("id:").trim_start_matches("sc-");
    let (resp, cid) = sc_get_with_refresh(client, accounts, |c| format!("https://api-v2.soundcloud.com/tracks/{tid}?client_id={c}")).await?;
    if !resp.status().is_success() { return Err(format!("SoundCloud track HTTP {}", resp.status().as_u16())); }
    let meta: Value = resp.json().await.map_err(|e| format!("SoundCloud meta JSON: {e}"))?;
    let track_auth = meta.get("track_authorization").and_then(Value::as_str).unwrap_or("");
    let transcodings = meta.pointer("/media/transcodings").and_then(Value::as_array)
        .ok_or_else(|| "No transcodings available for SoundCloud track".to_string())?;

    let mut ranked: Vec<(u8, bool, String, String)> = transcodings.iter().filter_map(|tr| {
        let url = tr.get("url").and_then(Value::as_str)?;
        let proto = tr.pointer("/format/protocol").and_then(Value::as_str).unwrap_or("");
        let mime = tr.pointer("/format/mime_type").and_then(Value::as_str).unwrap_or("audio/mpeg");
        let snipped = tr.get("snipped").and_then(Value::as_bool).unwrap_or(false);
        let prio = match (snipped, proto, mime.contains("mp4")) {
            (false, "progressive", _) => 0, (false, "hls", true) => 1, (false, "hls", false) => 2,
            (true, "progressive", _) => 3, _ => 4,
        };
        Some((prio, proto == "hls", mime.to_string(), url.to_string()))
    }).collect();
    ranked.sort_by_key(|r| r.0);

    let auth_hdr = auth_header(accounts);
    for (prio, is_hls, mime, tr_url) in ranked {
        if prio >= 3 { continue; }
        let sep = if tr_url.contains('?') { '&' } else { '?' };
        let mut full = format!("{tr_url}{sep}client_id={cid}");
        if !track_auth.is_empty() { full.push_str(&format!("&track_authorization={}", enc_q(track_auth))); }
        let Ok(res) = sc_request(client, &full, accounts).timeout(Duration::from_secs(16)).send().await else { continue; };
        if !res.status().is_success() { continue; }
        let Ok(body) = res.json::<Value>().await else { continue; };
        let Some(surl) = body.get("url").and_then(Value::as_str) else { continue; };

        if is_hls {
            let Ok(m3u_resp) = media_client.get(surl).timeout(Duration::from_secs(18)).header("User-Agent", UA_WEB).send().await else { continue; };
            if !m3u_resp.status().is_success() { continue; }
            let Ok(Ok(txt)) = tokio::time::timeout(Duration::from_secs(8), m3u_resp.text()).await else { continue; };
            if txt.contains("#EXTM3U") && txt.lines().any(|l| { let t = l.trim(); !t.is_empty() && !t.starts_with('#') }) {
                let aac = mime.contains("mp4");
                return Ok(ResolvedStream {
                    url: surl.into(), mime_type: "application/vnd.apple.mpegurl".into(),
                    bitrate: if aac { 160_000 } else { 128_000 }, is_hls: true,
                    quality_label: if aac { "SoundCloud · HLS AAC".into() } else { "SoundCloud · HLS MP3".into() },
                    user_agent: UA_WEB.into(), referer: Some("https://soundcloud.com/".into()),
                    auth_header: auth_hdr, provider: ProviderKind::Soundcloud, cached_at_epoch: epoch_now(), warmed_head: None,
                });
            }
        } else {
            if crate::stream_proxy::validate_public_http_url(surl).is_err() { continue; }
            if let Ok(probe) = media_client.get(surl).timeout(Duration::from_secs(18))
                .header("User-Agent", UA_WEB).header("Referer", "https://soundcloud.com/").header("Range", "bytes=0-1").send().await
            {
                let code = probe.status().as_u16();
                let fu = probe.url().to_string();
                if (code == 200 || code == 206) && crate::stream_proxy::validate_public_http_url(&fu).is_ok() {
                    if code == 206 { let _ = tokio::time::timeout(Duration::from_secs(6), probe.bytes()).await; }
                    return Ok(ResolvedStream {
                        url: fu, mime_type: "audio/mpeg".into(), bitrate: 128_000, is_hls: false,
                        quality_label: "SoundCloud · MP3 128k".into(), user_agent: UA_WEB.into(),
                        referer: Some("https://soundcloud.com/".into()), auth_header: auth_hdr,
                        provider: ProviderKind::Soundcloud, cached_at_epoch: epoch_now(), warmed_head: None,
                    });
                }
            }
        }
    }
    Err("No full playable stream found for this SoundCloud track".into())
}

async fn hydrate_track_stubs(client: &Client, cid: &str, raw_tracks: &[Value], accounts: &LinkedAccounts) -> Vec<Track> {
    let (mut hydrated, mut missing) = (Vec::new(), Vec::new());
    for item in raw_tracks {
        if let Some(t) = parse_track_item(item) { hydrated.push(t); }
        else if let Some(id) = item.get("id").and_then(Value::as_u64) { missing.push(id); }
    }
    let mut active_cid = cid.to_string();
    for chunk in missing.chunks(45) {
        let csv: String = chunk.iter().map(u64::to_string).collect::<Vec<_>>().join(",");
        for attempt in 0..2 {
            let url = format!("https://api-v2.soundcloud.com/tracks?ids={csv}&client_id={active_cid}");
            if let Ok(resp) = sc_request(client, &url, accounts).timeout(Duration::from_secs(18)).send().await {
                if resp.status().as_u16() == 401 && attempt == 0 {
                    if let Ok(fresh) = get_client_id(client, accounts, true).await { active_cid = fresh; continue; }
                }
                if let Ok(arr) = resp.json::<Vec<Value>>().await {
                    hydrated.extend(arr.iter().filter_map(parse_track_item));
                }
            }
            break;
        }
    }
    hydrated
}

pub async fn fetch_user_library(client: &Client, handle_or_url: &str, accounts: &LinkedAccounts) -> Result<SoundCloudLibrary, String> {
    let s = handle_or_url.trim().trim_end_matches('/');
    let profile_url = if s.starts_with("http://") || s.starts_with("https://") { s.to_string() }
        else { format!("https://soundcloud.com/{}", s.trim_start_matches('@').trim_start_matches("soundcloud.com/")) };
    let enc = enc_q(&profile_url);
    let (resp, cid) = sc_get_with_refresh(client, accounts, |c| format!("https://api-v2.soundcloud.com/resolve?url={enc}&client_id={c}")).await?;
    if !resp.status().is_success() { return Err(format!("SoundCloud user not found (HTTP {})", resp.status().as_u16())); }
    let user: Value = resp.json().await.map_err(|e| format!("SoundCloud user JSON error: {e}"))?;
    let uid = user.get("id").and_then(Value::as_u64).ok_or_else(|| "Could not find SoundCloud user ID at that handle/URL".to_string())?;
    let (likes_r, tracks_r, sets_r) = tokio::join!(
        sc_get_with_refresh(client, accounts, |c| format!("https://api-v2.soundcloud.com/users/{uid}/track_likes?client_id={c}&limit=50")),
        sc_get_with_refresh(client, accounts, |c| format!("https://api-v2.soundcloud.com/users/{uid}/tracks?client_id={c}&limit=50")),
        sc_get_with_refresh(client, accounts, |c| format!("https://api-v2.soundcloud.com/users/{uid}/playlists?client_id={c}&limit=16")),
    );
    let mut likes = Vec::new();
    if let Ok((r, _)) = likes_r {
        if let Ok(v) = r.json::<Value>().await {
            if let Some(arr) = v.get("collection").and_then(Value::as_array) {
                likes.extend(arr.iter().filter_map(|row| row.get("track").and_then(parse_track_item)));
            }
        }
    }
    let mut tracks = Vec::new();
    if let Ok((r, _)) = tracks_r {
        if let Ok(v) = r.json::<Value>().await {
            if let Some(arr) = v.get("collection").and_then(Value::as_array) {
                tracks.extend(arr.iter().filter_map(parse_track_item));
            }
        }
    }
    let mut playlists = Vec::new();
    if let Ok((r, _)) = sets_r {
        if let Ok(v) = r.json::<Value>().await {
            for set in v.get("collection").and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[]) {
                let raw = set.get("tracks").and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[]);
                let hydrated = hydrate_track_stubs(client, &cid, raw, accounts).await;
                if !hydrated.is_empty() {
                    let art = set.get("artwork_url").and_then(Value::as_str).map(|x| x.replace("-large", "-t500x500")).unwrap_or_default();
                    playlists.push(ImportedPlaylist {
                        name: set.get("title").and_then(Value::as_str).unwrap_or("SoundCloud Set").into(),
                        source: "SoundCloud".into(),
                        artwork_url: if art.is_empty() { hydrated[0].artwork_url.clone() } else { art },
                        tracks: hydrated,
                    });
                }
            }
        }
    }
    Ok(SoundCloudLibrary {
        username: user.get("username").and_then(Value::as_str).unwrap_or("SoundCloud User").into(),
        permalink: user.get("permalink_url").and_then(Value::as_str).unwrap_or(&profile_url).into(),
        avatar_url: user.get("avatar_url").and_then(Value::as_str).map(|x| normalize_sc_art(x, true)).unwrap_or_default(),
        followers: user.get("followers_count").and_then(Value::as_u64).unwrap_or(0),
        likes, tracks, playlists,
    })
}

pub async fn import_playlist_url(client: &Client, url: &str, accounts: &LinkedAccounts) -> Result<ImportedPlaylist, String> {
    let clean = url.trim();
    let enc = enc_q(clean);
    let (resp, cid) = sc_get_with_refresh(client, accounts, |c| format!("https://api-v2.soundcloud.com/resolve?url={enc}&client_id={c}")).await?;
    if !resp.status().is_success() { return Err(format!("SoundCloud URL could not be resolved (HTTP {})", resp.status().as_u16())); }
    let body: Value = resp.json().await.map_err(|e| format!("SoundCloud JSON error: {e}"))?;
    match body.get("kind").and_then(Value::as_str).unwrap_or("") {
        "playlist" => {
            let raw = body.get("tracks").and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[]);
            let tracks = hydrate_track_stubs(client, &cid, raw, accounts).await;
            if tracks.is_empty() { return Err("That SoundCloud playlist has no visible tracks.".into()); }
            let art = body.get("artwork_url").and_then(Value::as_str).map(|s| s.replace("-large", "-t500x500")).unwrap_or_default();
            Ok(ImportedPlaylist {
                name: body.get("title").and_then(Value::as_str).unwrap_or("SoundCloud Playlist").into(),
                source: "SoundCloud".into(),
                artwork_url: if art.is_empty() { tracks[0].artwork_url.clone() } else { art },
                tracks,
            })
        }
        "track" => parse_track_item(&body).map(|t| ImportedPlaylist {
            name: t.title.clone(), source: "SoundCloud".into(), artwork_url: t.artwork_url.clone(), tracks: vec![t],
        }).ok_or_else(|| "Unsupported SoundCloud link — paste a playlist (/sets/...), track, or profile URL.".into()),
        "user" => {
            let lib = fetch_user_library(client, clean, accounts).await?;
            let combined = if !lib.likes.is_empty() { lib.likes } else { lib.tracks };
            if combined.is_empty() { return Err("No public tracks or likes found for that SoundCloud user.".into()); }
            Ok(ImportedPlaylist { name: format!("{} · SoundCloud", lib.username), source: "SoundCloud".into(), artwork_url: lib.avatar_url, tracks: combined })
        }
        _ => Err("Unsupported SoundCloud link — paste a playlist (/sets/...), track, or profile URL.".into()),
    }
}
