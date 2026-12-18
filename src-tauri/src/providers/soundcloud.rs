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
    let tok: String = accounts.soundcloud_token.trim().chars().filter(|c| c.is_ascii() && !c.is_ascii_control()).collect();
    if tok.is_empty() { return None; }
    let low = tok.to_ascii_lowercase();
    Some(if low.starts_with("oauth ") || low.starts_with("bearer ") { tok } else { format!("OAuth {tok}") })
}

fn is_soundcloud_auth_host(url: &str) -> bool {
    url::Url::parse(url).ok()
        .filter(|u| u.scheme() == "https")
        .and_then(|u| u.host_str().map(|h| {
            let low = h.trim_end_matches('.').to_ascii_lowercase();
            low == "soundcloud.com" || low.ends_with(".soundcloud.com") || low == "sndcdn.com" || low.ends_with(".sndcdn.com")
        }))
        .unwrap_or(false)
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
    if !force_refresh {
        if let Some(id) = CLIENT_ID.read().await.clone() { return Ok(id); }
    } else if let Some(id) = CLIENT_ID.read().await.clone() {
        if epoch_now().saturating_sub(CLIENT_ID_REFRESHED_AT.load(Ordering::SeqCst)) <= 2 {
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

fn replace_trailing_sc_size(raw: &str, size: &str) -> String {
    if let Some((prefix, ext)) = raw.rsplit_once("-large.") {
        format!("{prefix}-{size}.{ext}")
    } else {
        raw.to_string()
    }
}

fn normalize_sc_art(raw: &str, is_avatar: bool) -> String {
    if raw.is_empty() || raw.contains("default_avatar") { String::new() }
    else if is_avatar { raw.to_string() }
    else { replace_trailing_sc_size(raw, "t200x200") }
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

fn sc_request_opts(client: &Client, url: &str, accounts: &LinkedAccounts, include_auth: bool) -> reqwest::RequestBuilder {
    let mut req = client.get(url).header("User-Agent", UA_WEB)
        .header("Origin", "https://soundcloud.com").header("Referer", "https://soundcloud.com/").header("Accept", "application/json");
    if include_auth && is_soundcloud_auth_host(url) {
        if let Some(auth) = auth_header(accounts) { req = req.header("Authorization", auth); }
    }
    req
}

fn sc_request(client: &Client, url: &str, accounts: &LinkedAccounts) -> reqwest::RequestBuilder {
    sc_request_opts(client, url, accounts, true)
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
    if res.status().as_u16() == 401 {
        // If an expired user OAuth token caused 401, retry anonymously before rotating client_id.
        if auth_header(accounts).is_some() {
            if let Ok(anon) = sc_request_opts(client, &url, accounts, false).timeout(Duration::from_secs(18)).send().await {
                if anon.status().is_success() { return Ok((anon, cid)); }
            }
        }
        if accounts.soundcloud_client_id.trim().is_empty() {
            let fresh = get_client_id(client, accounts, true).await?;
            let retry_url = build_url(&fresh);
            let retry = sc_request(client, &retry_url, accounts).timeout(Duration::from_secs(18)).send().await
                .map_err(|e| format!("SoundCloud retry failed: {e}"))?;
            if retry.status().as_u16() == 401 && auth_header(accounts).is_some() {
                if let Ok(anon) = sc_request_opts(client, &retry_url, accounts, false).timeout(Duration::from_secs(18)).send().await {
                    return Ok((anon, fresh));
                }
            }
            return Ok((retry, fresh));
        }
    }
    Ok((res, cid))
}

fn item_has_full_transcoding(item: &Value) -> bool {
    let policy = item.get("policy").and_then(Value::as_str).unwrap_or("");
    if matches!(policy, "BLOCK" | "SNIP" | "MONETIZE") { return false; }
    let dur = item.get("duration").and_then(Value::as_u64).unwrap_or(0);
    let full_dur = item.get("full_duration").and_then(Value::as_u64).unwrap_or(0);
    if full_dur > 45_000 && dur > 0 && dur.saturating_mul(5) < full_dur.saturating_mul(4) {
        return false;
    }
    item.pointer("/media/transcodings").and_then(Value::as_array)
        .filter(|a| !a.is_empty())
        .map(|a| {
            a.iter().any(|tr| {
                let is_snipped = tr.get("snipped").and_then(Value::as_bool).unwrap_or(true);
                let url = tr.get("url").and_then(Value::as_str).unwrap_or("");
                let is_preview = url.contains("/preview/");
                !is_snipped && !is_preview
            })
        })
        .unwrap_or(false)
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
    let tid_raw = source_id.trim_start_matches("id:").trim_start_matches("sc-").trim();
    let tid = crate::text_util::percent_encode_path_segment(tid_raw);
    if tid.is_empty() { return Err("Invalid SoundCloud track ID".into()); }
    let (resp, cid) = sc_get_with_refresh(client, accounts, |c| format!("https://api-v2.soundcloud.com/tracks/{tid}?client_id={c}")).await?;
    if !resp.status().is_success() { return Err(format!("SoundCloud track HTTP {}", resp.status().as_u16())); }
    let meta: Value = resp.json().await.map_err(|e| format!("SoundCloud meta JSON: {e}"))?;
    let track_auth = meta.get("track_authorization").and_then(Value::as_str).unwrap_or("");
    let transcodings = meta.pointer("/media/transcodings").and_then(Value::as_array)
        .ok_or_else(|| "No transcodings available for SoundCloud track".to_string())?;

    let mut ranked: Vec<(u8, bool, String, String)> = transcodings.iter().filter_map(|tr| {
        let url = tr.get("url").and_then(Value::as_str)?;
        if url.contains("/preview/") { return None; }
        let proto = tr.pointer("/format/protocol").and_then(Value::as_str).unwrap_or("");
        let mime = tr.pointer("/format/mime_type").and_then(Value::as_str).unwrap_or("audio/mpeg");
        let snipped = tr.get("snipped").and_then(Value::as_bool).unwrap_or(true);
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
        if crate::stream_proxy::validate_public_http_url(&tr_url).is_err() { continue; }
        let sep = if tr_url.contains('?') { '&' } else { '?' };
        let mut full = format!("{tr_url}{sep}client_id={cid}");
        if !track_auth.is_empty() { full.push_str(&format!("&track_authorization={}", enc_q(track_auth))); }
        let res = match sc_request(client, &full, accounts).timeout(Duration::from_secs(16)).send().await {
            Ok(r) if r.status().as_u16() == 401 && auth_hdr.is_some() => {
                match sc_request_opts(client, &full, accounts, false).timeout(Duration::from_secs(16)).send().await {
                    Ok(anon) => anon,
                    Err(_) => continue,
                }
            }
            Ok(r) => r,
            Err(_) => continue,
        };
        if !res.status().is_success() { continue; }
        let Ok(body) = res.json::<Value>().await else { continue; };
        let Some(surl) = body.get("url").and_then(Value::as_str) else { continue; };
        if crate::stream_proxy::validate_public_http_url_dns(surl).await.is_err() { continue; }

        if is_hls {
            let Ok(m3u_resp) = media_client.get(surl).timeout(Duration::from_secs(18)).header("User-Agent", UA_WEB).send().await else { continue; };
            if !m3u_resp.status().is_success() { continue; }
            if !crate::stream_proxy::is_response_public_ip(&m3u_resp) { continue; }
            let final_m3u_url = m3u_resp.url().to_string();
            let send_auth = url::Url::parse(&final_m3u_url).ok()
                .and_then(|u| u.host_str().map(|h| h.eq_ignore_ascii_case("soundcloud.com") || h.to_ascii_lowercase().ends_with(".soundcloud.com")))
                .unwrap_or(false);
            let Ok(txt) = crate::stream_proxy::read_text_capped(m3u_resp, crate::stream_proxy::MAX_HLS_PLAYLIST_BYTES, Duration::from_secs(8)).await else { continue; };
            if txt.contains("#EXTM3U") && txt.lines().any(|l| { let t = l.trim(); !t.is_empty() && !t.starts_with('#') }) {
                let aac = mime.contains("mp4");
                let now = epoch_now();
                let warmed_hls = (txt.len() <= 128 * 1024).then(|| {
                    let bytes = txt.into_bytes();
                    let len = bytes.len() as u64;
                    crate::stream_proxy::WarmedHead {
                        url: final_m3u_url.clone(),
                        content_type: "application/vnd.apple.mpegurl".into(),
                        bytes,
                        total_len: Some(len),
                        cached_at_secs: now,
                    }
                });
                return Ok(ResolvedStream {
                    url: final_m3u_url, mime_type: "application/vnd.apple.mpegurl".into(),
                    bitrate: if aac { 160_000 } else { 128_000 }, is_hls: true,
                    quality_label: if aac { "SoundCloud · HLS AAC".into() } else { "SoundCloud · HLS MP3".into() },
                    user_agent: UA_WEB.into(), referer: Some("https://soundcloud.com/".into()),
                    auth_header: if send_auth { auth_hdr } else { None }, provider: ProviderKind::Soundcloud, cached_at_epoch: now, warmed_head: warmed_hls,
                });
            }
        } else {
            if crate::stream_proxy::validate_public_http_url(surl).is_err() { continue; }
            if let Ok(probe) = media_client.get(surl).timeout(Duration::from_secs(18))
                .header("User-Agent", UA_WEB).header("Referer", "https://soundcloud.com/").header("Range", "bytes=0-1").send().await
            {
                let code = probe.status().as_u16();
                let fu = probe.url().to_string();
                let send_auth = url::Url::parse(&fu).ok()
                    .and_then(|u| u.host_str().map(|h| h.eq_ignore_ascii_case("soundcloud.com") || h.to_ascii_lowercase().ends_with(".soundcloud.com")))
                    .unwrap_or(false);
                if (code == 200 || code == 206) && crate::stream_proxy::is_response_public_ip(&probe) {
                    if code == 206 { let _ = tokio::time::timeout(Duration::from_secs(6), probe.bytes()).await; }
                    return Ok(ResolvedStream {
                        url: fu, mime_type: "audio/mpeg".into(), bitrate: 128_000, is_hls: false,
                        quality_label: "SoundCloud · MP3 128k".into(), user_agent: UA_WEB.into(),
                        referer: Some("https://soundcloud.com/".into()), auth_header: if send_auth { auth_hdr } else { None },
                        provider: ProviderKind::Soundcloud, cached_at_epoch: epoch_now(), warmed_head: None,
                    });
                }
            }
        }
    }
    Err("No full playable stream found for this SoundCloud track".into())
}

async fn hydrate_track_stubs(client: &Client, cid: &str, raw_tracks: &[Value], accounts: &LinkedAccounts) -> Vec<Track> {
    enum Slot { Ready(Track), Stub(u64) }
    let mut slots = Vec::with_capacity(raw_tracks.len());
    let mut missing = Vec::new();
    for item in raw_tracks {
        if let Some(t) = parse_track_item(item) { slots.push(Slot::Ready(t)); }
        else if let Some(id) = item.get("id").and_then(Value::as_u64).filter(|&i| i > 0) {
            slots.push(Slot::Stub(id));
            missing.push(id);
        }
    }
    let mut fetched: std::collections::HashMap<u64, Track> = std::collections::HashMap::with_capacity(missing.len());
    let chunks: Vec<String> = missing
        .chunks(45)
        .map(|chunk| chunk.iter().map(u64::to_string).collect::<Vec<_>>().join(","))
        .collect();
    if chunks.len() <= 1 {
        let mut active_cid = cid.to_string();
        for csv in chunks {
            for attempt in 0..2 {
                let url = format!("https://api-v2.soundcloud.com/tracks?ids={csv}&client_id={active_cid}");
                if let Ok(mut resp) = sc_request(client, &url, accounts).timeout(Duration::from_secs(18)).send().await {
                    if resp.status().as_u16() == 401 && auth_header(accounts).is_some() {
                        if let Ok(anon) = sc_request_opts(client, &url, accounts, false).timeout(Duration::from_secs(18)).send().await {
                            if anon.status().is_success() {
                                resp = anon;
                            }
                        }
                    }
                    if resp.status().as_u16() == 401 && attempt == 0 {
                        if let Ok(fresh) = get_client_id(client, accounts, true).await { active_cid = fresh; continue; }
                    }
                    if resp.status().is_success() {
                        if let Ok(arr) = resp.json::<Vec<Value>>().await {
                            for item in &arr {
                                if let (Some(id), Some(tr)) = (item.get("id").and_then(Value::as_u64), parse_track_item(item)) {
                                    fetched.insert(id, tr);
                                }
                            }
                        }
                    }
                }
                break;
            }
        }
    } else {
        let sem = std::sync::Arc::new(tokio::sync::Semaphore::new(4));
        let mut set: tokio::task::JoinSet<Vec<(u64, Track)>> = tokio::task::JoinSet::new();
        for csv in chunks {
            let (c, acc, sem_c) = (client.clone(), accounts.clone(), std::sync::Arc::clone(&sem));
            let mut active_cid = cid.to_string();
            set.spawn(async move {
                let _permit = sem_c.acquire().await.ok();
                let mut local = Vec::new();
                for attempt in 0..2 {
                    let url = format!("https://api-v2.soundcloud.com/tracks?ids={csv}&client_id={active_cid}");
                    if let Ok(mut resp) = sc_request(&c, &url, &acc).timeout(Duration::from_secs(18)).send().await {
                        if resp.status().as_u16() == 401 && auth_header(&acc).is_some() {
                            if let Ok(anon) = sc_request_opts(&c, &url, &acc, false).timeout(Duration::from_secs(18)).send().await {
                                if anon.status().is_success() {
                                    resp = anon;
                                }
                            }
                        }
                        if resp.status().as_u16() == 401 && attempt == 0 {
                            if let Ok(fresh) = get_client_id(&c, &acc, true).await { active_cid = fresh; continue; }
                        }
                        if resp.status().is_success() {
                            if let Ok(arr) = resp.json::<Vec<Value>>().await {
                                for item in &arr {
                                    if let (Some(id), Some(tr)) = (item.get("id").and_then(Value::as_u64), parse_track_item(item)) {
                                        local.push((id, tr));
                                    }
                                }
                            }
                        }
                    }
                    break;
                }
                local
            });
        }
        while let Some(joined) = set.join_next().await {
            if let Ok(pairs) = joined {
                for (id, tr) in pairs { fetched.insert(id, tr); }
            }
        }
    }
    let mut out = Vec::with_capacity(slots.len());
    for slot in slots {
        match slot {
            Slot::Ready(t) => out.push(t),
            Slot::Stub(id) => if let Some(t) = fetched.remove(&id) { out.push(t); },
        }
    }
    out
}

pub async fn fetch_user_library(client: &Client, handle_or_url: &str, accounts: &LinkedAccounts) -> Result<SoundCloudLibrary, String> {
    let s = handle_or_url.trim().trim_end_matches('/');
    let s_low = s.to_ascii_lowercase();
    let profile_url = if s_low.starts_with("http://") || s_low.starts_with("https://") {
        let parsed = url::Url::parse(s).map_err(|_| "Invalid SoundCloud profile URL.".to_string())?;
        let host = parsed.host_str().unwrap_or("").to_ascii_lowercase();
        if !matches!(host.as_str(), "soundcloud.com" | "www.soundcloud.com" | "m.soundcloud.com" | "on.soundcloud.com") {
            return Err("Enter a SoundCloud handle or soundcloud.com profile URL.".into());
        }
        s.to_string()
    } else {
        let mut slug = s.trim_start_matches('@');
        let slug_low = slug.to_ascii_lowercase();
        for prefix in ["www.soundcloud.com/", "m.soundcloud.com/", "soundcloud.com/"] {
            if slug_low.starts_with(prefix) {
                slug = &slug[prefix.len()..];
                break;
            }
        }
        format!("https://soundcloud.com/{}", slug.trim_start_matches('/'))
    };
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
            let raw_sets = v.get("collection").and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[]);
            let sem = std::sync::Arc::new(tokio::sync::Semaphore::new(4));
            let mut set_tasks: tokio::task::JoinSet<(usize, Option<ImportedPlaylist>)> = tokio::task::JoinSet::new();
            for (idx, set) in raw_sets.iter().enumerate() {
                let raw = set.get("tracks").and_then(Value::as_array).cloned().unwrap_or_default();
                let name = set.get("title").and_then(Value::as_str).unwrap_or("SoundCloud Set").to_string();
                let art = set.get("artwork_url").and_then(Value::as_str).map(|x| replace_trailing_sc_size(x, "t500x500")).unwrap_or_default();
                let (c, cid_c, acc, sem_c) = (client.clone(), cid.clone(), accounts.clone(), std::sync::Arc::clone(&sem));
                set_tasks.spawn(async move {
                    let _permit = sem_c.acquire().await.ok();
                    let hydrated = hydrate_track_stubs(&c, &cid_c, &raw, &acc).await;
                    let pl = if !hydrated.is_empty() {
                        Some(ImportedPlaylist {
                            name,
                            source: "SoundCloud".into(),
                            artwork_url: if art.is_empty() { hydrated[0].artwork_url.clone() } else { art },
                            tracks: hydrated,
                        })
                    } else {
                        None
                    };
                    (idx, pl)
                });
            }
            let mut indexed = Vec::with_capacity(raw_sets.len());
            while let Some(joined) = set_tasks.join_next().await {
                if let Ok((idx, Some(pl))) = joined { indexed.push((idx, pl)); }
            }
            indexed.sort_by_key(|(idx, _)| *idx);
            playlists.extend(indexed.into_iter().map(|(_, pl)| pl));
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
            let art = body.get("artwork_url").and_then(Value::as_str).map(|s| replace_trailing_sc_size(s, "t500x500")).unwrap_or_default();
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
