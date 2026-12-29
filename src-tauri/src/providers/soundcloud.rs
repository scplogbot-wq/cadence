use regex::Regex;
use reqwest::Client;
use serde_json::Value;
use std::collections::HashMap;
use std::sync::{atomic::{AtomicU64, Ordering}, Arc, LazyLock};
use std::time::Duration;
use tokio::sync::{Mutex, RwLock};

use crate::http_util::{read_json_capped, read_text_capped};
use crate::models::{ImportedPlaylist, LinkedAccounts, ProviderKind, ResolvedStream, SoundCloudLibrary, Track};
use crate::providers::{enc_q, epoch_now, UA_WEB};

const SC_MAX_HTML_BYTES: usize = 2 * 1024 * 1024;
const SC_MAX_JS_BYTES: usize = 6 * 1024 * 1024;
const SC_MAX_JSON_BYTES: usize = 4 * 1024 * 1024;
const SC_CLIENT_ID_TTL_SECS: u64 = 24 * 60 * 60;

static CLIENT_ID: LazyLock<RwLock<Option<String>>> = LazyLock::new(|| RwLock::new(None));
static CLIENT_ID_REFRESH_LOCK: LazyLock<Mutex<()>> = LazyLock::new(|| Mutex::new(()));
static CLIENT_ID_REFRESHED_AT: AtomicU64 = AtomicU64::new(0);
static SCRIPT_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"src="(https://a-v2\.sndcdn\.com/assets/[^"]+\.js)""#).unwrap());
static ID_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"client_id\s*[:=]\s*["']([a-zA-Z0-9]{32})["']"#).unwrap());

fn auth_header(acc: &LinkedAccounts) -> Option<String> {
    let tok: String = acc.soundcloud_token.trim().chars().filter(|c| c.is_ascii() && !c.is_ascii_control()).collect();
    if tok.is_empty() { return None; }
    let low = tok.to_ascii_lowercase();
    Some(if low.starts_with("oauth ") || low.starts_with("bearer ") { tok } else { format!("OAuth {tok}") })
}

fn is_sc_domain(url: &str, include_cdn: bool) -> bool {
    url::Url::parse(url).ok().filter(|u| u.scheme() == "https").and_then(|u| u.host_str().map(|h| {
        let l = h.trim_end_matches('.').to_ascii_lowercase();
        l == "soundcloud.com" || l.ends_with(".soundcloud.com") || (include_cdn && (l == "sndcdn.com" || l.ends_with(".sndcdn.com")))
    })).unwrap_or(false)
}

fn client_id_cache_path() -> std::path::PathBuf { crate::store::data_dir().join("sc_client_id.txt") }
fn read_disk_client_id() -> Option<String> {
    let raw = std::fs::read_to_string(client_id_cache_path()).ok()?;
    let (ts, cid) = raw.trim().split_once(':')?;
    (epoch_now().saturating_sub(ts.parse::<u64>().ok()?) < SC_CLIENT_ID_TTL_SECS && cid.len() == 32).then(|| cid.into())
}
fn write_disk_client_id(cid: &str) { let _ = crate::store::write_atomic_bytes(&client_id_cache_path(), format!("{}:{cid}", epoch_now()).as_bytes()); }

pub async fn get_client_id(client: &Client, acc: &LinkedAccounts, force: bool) -> Result<String, String> {
    if !acc.soundcloud_client_id.trim().is_empty() { return Ok(acc.soundcloud_client_id.trim().into()); }
    if !force { if let Some(id) = CLIENT_ID.read().await.clone() { return Ok(id); } }
    let _g = CLIENT_ID_REFRESH_LOCK.lock().await;
    if let Some(id) = CLIENT_ID.read().await.clone() {
        if !force || epoch_now().saturating_sub(CLIENT_ID_REFRESHED_AT.load(Ordering::SeqCst)) <= 2 { return Ok(id); }
    }
    if !force { if let Ok(Some(d)) = tokio::task::spawn_blocking(read_disk_client_id).await { *CLIENT_ID.write().await = Some(d.clone()); return Ok(d); } }
    let resp = tokio::time::timeout(Duration::from_secs(18), client.get("https://soundcloud.com").header("User-Agent", UA_WEB).send()).await
        .map_err(|_| "SoundCloud home timed out")?.map_err(|e| format!("SoundCloud home failed: {e}"))?;
    let html = read_text_capped(resp, SC_MAX_HTML_BYTES, Duration::from_secs(12)).await.map_err(|e| format!("SoundCloud HTML error: {e}"))?;
    let cands: Vec<String> = SCRIPT_RE.captures_iter(&html).map(|c| c[1].to_string()).collect::<Vec<_>>().into_iter().rev().take(6).collect();
    for wave in cands.chunks(3) {
        let mut set = tokio::task::JoinSet::new();
        for u in wave {
            let (c, u) = (client.clone(), u.clone());
            set.spawn(async move {
                let r = tokio::time::timeout(Duration::from_secs(16), c.get(&u).header("User-Agent", UA_WEB).send()).await.ok()?.ok()?;
                let js = read_text_capped(r, SC_MAX_JS_BYTES, Duration::from_secs(10)).await.ok()?;
                ID_RE.captures(&js).map(|cap| cap[1].to_string())
            });
        }
        while let Some(j) = set.join_next().await {
            if let Ok(Some(cid)) = j {
                set.abort_all(); *CLIENT_ID.write().await = Some(cid.clone()); CLIENT_ID_REFRESHED_AT.store(epoch_now(), Ordering::SeqCst);
                let d = cid.clone(); let _ = tokio::task::spawn_blocking(move || write_disk_client_id(&d)).await;
                return Ok(cid);
            }
        }
    }
    Err("Could not extract SoundCloud client_id".into())
}

pub async fn warm_client_id(client: &Client, acc: &LinkedAccounts) {
    if !acc.soundcloud_client_id.trim().is_empty() || CLIENT_ID.read().await.is_some() { return; }
    if let Ok(Some(d)) = tokio::task::spawn_blocking(read_disk_client_id).await { *CLIENT_ID.write().await = Some(d); return; }
    let _ = get_client_id(client, acc, false).await;
}

fn replace_sc_size(raw: &str, size: &str) -> String { raw.rsplit_once("-large.").map(|(p, e)| format!("{p}-{size}.{e}")).unwrap_or_else(|| raw.into()) }
fn norm_art(raw: &str, avatar: bool) -> String { if raw.is_empty() || raw.contains("default_avatar") { String::new() } else if avatar { raw.into() } else { replace_sc_size(raw, "t200x200") } }

fn parse_track_item(item: &Value) -> Option<Track> {
    let id = item["id"].as_u64().filter(|&i| i > 0)?;
    let title = item["title"].as_str()?.trim().to_string();
    if title.is_empty() { return None; }
    let art = item["artwork_url"].as_str().filter(|s| !s.is_empty()).map(|s| norm_art(s, false)).filter(|s| !s.is_empty())
        .or_else(|| item.pointer("/user/avatar_url").and_then(Value::as_str).map(|s| norm_art(s, true)).filter(|s| !s.is_empty())).unwrap_or_default();
    Some(Track {
        id: format!("sc-{id}"), title, artist: item.pointer("/user/username").and_then(Value::as_str).unwrap_or("SoundCloud").into(),
        album: String::new(), duration_ms: item["duration"].as_u64().unwrap_or(0), artwork_url: art,
        provider: ProviderKind::Soundcloud, source_id: format!("id:{id}"), external_url: item["permalink_url"].as_str().unwrap_or("").into(),
        played_at: None, platform: None,
    })
}

fn sc_req(client: &Client, url: &str, acc: &LinkedAccounts, inc_auth: bool) -> reqwest::RequestBuilder {
    let mut r = client.get(url).header("User-Agent", UA_WEB).header("Origin", "https://soundcloud.com").header("Referer", "https://soundcloud.com/").header("Accept", "application/json");
    if inc_auth && is_sc_domain(url, true) { if let Some(a) = auth_header(acc) { r = r.header("Authorization", a); } }
    r
}

async fn sc_get_with_refresh<F: Fn(&str) -> String>(client: &Client, acc: &LinkedAccounts, build_url: F) -> Result<(reqwest::Response, String), String> {
    let cid = get_client_id(client, acc, false).await?;
    let url = build_url(&cid);
    let res = match sc_req(client, &url, acc, true).timeout(Duration::from_secs(18)).send().await {
        Ok(r) => r,
        Err(e) if e.is_timeout() => return Err(format!("SoundCloud request timed out: {e}")),
        Err(_) => sc_req(client, &url, acc, true).timeout(Duration::from_secs(18)).send().await.map_err(|e| format!("SoundCloud request failed: {e}"))?,
    };
    if res.status().as_u16() == 401 {
        if auth_header(acc).is_some() {
            if let Ok(a) = sc_req(client, &url, acc, false).timeout(Duration::from_secs(18)).send().await { if a.status().is_success() { return Ok((a, cid)); } }
        }
        if acc.soundcloud_client_id.trim().is_empty() {
            let fresh = get_client_id(client, acc, true).await?;
            let ru = build_url(&fresh);
            let retry = sc_req(client, &ru, acc, true).timeout(Duration::from_secs(18)).send().await.map_err(|e| format!("SoundCloud retry failed: {e}"))?;
            if retry.status().as_u16() == 401 && auth_header(acc).is_some() {
                if let Ok(a) = sc_req(client, &ru, acc, false).timeout(Duration::from_secs(18)).send().await { return Ok((a, fresh)); }
            }
            return Ok((retry, fresh));
        }
    }
    Ok((res, cid))
}

fn item_has_full_transcoding(it: &Value) -> bool {
    if matches!(it["policy"].as_str().unwrap_or(""), "BLOCK" | "SNIP" | "MONETIZE") { return false; }
    let (dur, fdur) = (it["duration"].as_u64().unwrap_or(0), it["full_duration"].as_u64().unwrap_or(0));
    if fdur > 45_000 && dur > 0 && dur.saturating_mul(5) < fdur.saturating_mul(4) { return false; }
    it.pointer("/media/transcodings").and_then(Value::as_array).map(|a| a.iter().any(|tr| !tr["snipped"].as_bool().unwrap_or(true) && !tr["url"].as_str().unwrap_or("").contains("/preview/"))).unwrap_or(false)
}

pub async fn search_with_policy(client: &Client, query: &str, limit: usize, acc: &LinkedAccounts, full_only: bool) -> Result<Vec<Track>, String> {
    let enc = enc_q(query);
    let (res, _) = sc_get_with_refresh(client, acc, |c| format!("https://api-v2.soundcloud.com/search/tracks?q={enc}&client_id={c}&limit={limit}")).await?;
    if !res.status().is_success() { return Err(format!("SoundCloud HTTP {}", res.status().as_u16())); }
    let body: Value = read_json_capped(res, SC_MAX_JSON_BYTES, Duration::from_secs(12)).await.map_err(|e| format!("SoundCloud JSON error: {e}"))?;
    let (mut full, mut fb) = (Vec::new(), Vec::new());
    for it in body["collection"].as_array().map(Vec::as_slice).unwrap_or(&[]) {
        if it["policy"].as_str().unwrap_or("ALLOW") == "BLOCK" { continue; }
        if let Some(t) = parse_track_item(it) { if item_has_full_transcoding(it) { full.push(t); } else if !full_only { fb.push(t); } }
    }
    if !full_only { full.extend(fb); }
    Ok(full)
}

pub async fn search(c: &Client, q: &str, lim: usize, a: &LinkedAccounts) -> Result<Vec<Track>, String> { search_with_policy(c, q, lim, a, false).await }
pub async fn resolve_audio_stream(c: &Client, sid: &str, a: &LinkedAccounts) -> Result<ResolvedStream, String> { resolve_audio_stream_with_media(c, c, sid, a).await }

pub async fn resolve_audio_stream_with_media(client: &Client, mc: &Client, source_id: &str, acc: &LinkedAccounts) -> Result<ResolvedStream, String> {
    let tid = crate::text_util::percent_encode_path_segment(source_id.trim_start_matches("id:").trim_start_matches("sc-").trim());
    if tid.is_empty() { return Err("Invalid SoundCloud track ID".into()); }
    let (resp, cid) = sc_get_with_refresh(client, acc, |c| format!("https://api-v2.soundcloud.com/tracks/{tid}?client_id={c}")).await?;
    if !resp.status().is_success() { return Err(format!("SoundCloud track HTTP {}", resp.status().as_u16())); }
    let meta: Value = read_json_capped(resp, SC_MAX_JSON_BYTES, Duration::from_secs(12)).await.map_err(|e| format!("SoundCloud meta JSON: {e}"))?;
    let track_auth = meta["track_authorization"].as_str().unwrap_or("");
    let mut ranked: Vec<_> = meta.pointer("/media/transcodings").and_then(Value::as_array).ok_or("No transcodings available for SoundCloud track")?.iter().filter_map(|tr| {
        let url = tr["url"].as_str().filter(|u| !u.contains("/preview/"))?;
        let (proto, mime, snip) = (tr.pointer("/format/protocol").and_then(Value::as_str).unwrap_or(""), tr.pointer("/format/mime_type").and_then(Value::as_str).unwrap_or("audio/mpeg"), tr["snipped"].as_bool().unwrap_or(true));
        let prio = match (snip, proto, mime.contains("mp4")) { (false, "progressive", _) => 0, (false, "hls", true) => 1, (false, "hls", false) => 2, _ => 3 };
        (prio < 3).then(|| (prio, proto == "hls", mime.to_string(), url.to_string()))
    }).collect();
    ranked.sort_by_key(|r| r.0);

    let auth_hdr = auth_header(acc);
    for (_, is_hls, mime, tr_url) in ranked {
        if crate::stream_proxy::validate_public_http_url(&tr_url).is_err() { continue; }
        let mut full = format!("{tr_url}{}client_id={cid}", if tr_url.contains('?') { '&' } else { '?' });
        if !track_auth.is_empty() { full.push_str(&format!("&track_authorization={}", enc_q(track_auth))); }
        let res = match sc_req(client, &full, acc, true).timeout(Duration::from_secs(16)).send().await {
            Ok(r) if r.status().as_u16() == 401 && auth_hdr.is_some() => match sc_req(client, &full, acc, false).timeout(Duration::from_secs(16)).send().await { Ok(a) => a, Err(_) => continue },
            Ok(r) => r, Err(_) => continue,
        };
        if !res.status().is_success() { continue; }
        let Ok(body) = read_json_capped::<Value>(res, 256 * 1024, Duration::from_secs(10)).await else { continue; };
        let Some(surl) = body["url"].as_str() else { continue; };
        if crate::stream_proxy::validate_public_http_url_dns(surl).await.is_err() { continue; }
        if is_hls {
            let Ok(m3u) = mc.get(surl).timeout(Duration::from_secs(18)).header("User-Agent", UA_WEB).send().await else { continue; };
            if !m3u.status().is_success() || !crate::stream_proxy::is_response_public_ip(&m3u) { continue; }
            let fu = m3u.url().to_string();
            let Ok(txt) = read_text_capped(m3u, crate::stream_proxy::MAX_HLS_PLAYLIST_BYTES, Duration::from_secs(8)).await else { continue; };
            if txt.contains("#EXTM3U") && txt.lines().any(|l| { let t = l.trim(); !t.is_empty() && !t.starts_with('#') }) {
                let (aac, now) = (mime.contains("mp4"), epoch_now());
                let wh = (txt.len() <= 128 * 1024).then(|| { let b = txt.into_bytes(); let l = b.len() as u64; crate::stream_proxy::WarmedHead { url: fu.clone(), content_type: "application/vnd.apple.mpegurl".into(), bytes: b, total_len: Some(l), cached_at_secs: now } });
                return Ok(ResolvedStream {
                    url: fu.clone(), mime_type: "application/vnd.apple.mpegurl".into(), bitrate: if aac { 160_000 } else { 128_000 }, is_hls: true,
                    quality_label: if aac { "SoundCloud · HLS AAC".into() } else { "SoundCloud · HLS MP3".into() }, user_agent: UA_WEB.into(),
                    referer: Some("https://soundcloud.com/".into()), auth_header: is_sc_domain(&fu, false).then(|| auth_hdr).flatten(),
                    provider: ProviderKind::Soundcloud, cached_at_epoch: now, warmed_head: wh,
                });
            }
        } else if let Ok(probe) = mc.get(surl).timeout(Duration::from_secs(18)).header("User-Agent", UA_WEB).header("Referer", "https://soundcloud.com/").header("Range", "bytes=0-1").send().await {
            let (code, fu) = (probe.status().as_u16(), probe.url().to_string());
            if (code == 200 || code == 206) && crate::stream_proxy::is_response_public_ip(&probe) {
                if code == 206 { let _ = tokio::time::timeout(Duration::from_secs(6), probe.bytes()).await; }
                return Ok(ResolvedStream {
                    url: fu.clone(), mime_type: "audio/mpeg".into(), bitrate: 128_000, is_hls: false, quality_label: "SoundCloud · MP3 128k".into(),
                    user_agent: UA_WEB.into(), referer: Some("https://soundcloud.com/".into()), auth_header: is_sc_domain(&fu, false).then(|| auth_hdr).flatten(),
                    provider: ProviderKind::Soundcloud, cached_at_epoch: epoch_now(), warmed_head: None,
                });
            }
        }
    }
    Err("No full playable stream found for this SoundCloud track".into())
}

async fn fetch_stub_chunk(client: &Client, acc: &LinkedAccounts, mut cid: String, csv: &str) -> Vec<(u64, Track)> {
    let mut out = Vec::new();
    for attempt in 0..2 {
        let url = format!("https://api-v2.soundcloud.com/tracks?ids={csv}&client_id={cid}");
        if let Ok(mut resp) = sc_req(client, &url, acc, true).timeout(Duration::from_secs(18)).send().await {
            if resp.status().as_u16() == 401 && auth_header(acc).is_some() {
                if let Ok(a) = sc_req(client, &url, acc, false).timeout(Duration::from_secs(18)).send().await { if a.status().is_success() { resp = a; } }
            }
            if resp.status().as_u16() == 401 && attempt == 0 { if let Ok(f) = get_client_id(client, acc, true).await { cid = f; continue; } }
            if resp.status().is_success() {
                if let Ok(arr) = read_json_capped::<Vec<Value>>(resp, SC_MAX_JSON_BYTES, Duration::from_secs(12)).await {
                    out.extend(arr.iter().filter_map(|it| Some((it["id"].as_u64()?, parse_track_item(it)?))));
                }
            }
        }
        break;
    }
    out
}

async fn hydrate_track_stubs(client: &Client, cid: &str, raw_tracks: &[Value], acc: &LinkedAccounts) -> Vec<Track> {
    enum Slot { Ready(Track), Stub(u64) }
    let (mut slots, mut missing) = (Vec::with_capacity(raw_tracks.len()), Vec::new());
    for it in raw_tracks {
        if let Some(t) = parse_track_item(it) { slots.push(Slot::Ready(t)); }
        else if let Some(id) = it["id"].as_u64().filter(|&i| i > 0) { slots.push(Slot::Stub(id)); missing.push(id); }
    }
    let mut fetched = HashMap::with_capacity(missing.len());
    let chunks: Vec<String> = missing.chunks(45).map(|c| c.iter().map(u64::to_string).collect::<Vec<_>>().join(",")).collect();
    if chunks.len() <= 1 {
        if let Some(csv) = chunks.first() { fetched.extend(fetch_stub_chunk(client, acc, cid.into(), csv).await); }
    } else {
        let (sem, mut set) = (Arc::new(tokio::sync::Semaphore::new(4)), tokio::task::JoinSet::new());
        for csv in chunks {
            let (c, a, s, cc) = (client.clone(), acc.clone(), Arc::clone(&sem), cid.to_string());
            set.spawn(async move { let _p = s.acquire().await.ok(); fetch_stub_chunk(&c, &a, cc, &csv).await });
        }
        while let Some(j) = set.join_next().await { if let Ok(p) = j { fetched.extend(p); } }
    }
    slots.into_iter().filter_map(|s| match s { Slot::Ready(t) => Some(t), Slot::Stub(id) => fetched.remove(&id) }).collect()
}

pub async fn fetch_user_library(client: &Client, handle_or_url: &str, acc: &LinkedAccounts) -> Result<SoundCloudLibrary, String> {
    let s = handle_or_url.trim().trim_end_matches('/');
    let profile_url = if s.to_ascii_lowercase().starts_with("http://") || s.to_ascii_lowercase().starts_with("https://") {
        let parsed = url::Url::parse(s).map_err(|_| "Invalid SoundCloud profile URL.")?;
        if !matches!(parsed.host_str().unwrap_or("").to_ascii_lowercase().as_str(), "soundcloud.com" | "www.soundcloud.com" | "m.soundcloud.com" | "on.soundcloud.com") {
            return Err("Enter a SoundCloud handle or soundcloud.com profile URL.".into());
        }
        s.to_string()
    } else {
        let mut slug = s.trim_start_matches('@');
        for p in ["www.soundcloud.com/", "m.soundcloud.com/", "soundcloud.com/"] { if slug.to_ascii_lowercase().starts_with(p) { slug = &slug[p.len()..]; break; } }
        format!("https://soundcloud.com/{}", slug.trim_start_matches('/'))
    };
    let enc = enc_q(&profile_url);
    let (resp, cid) = sc_get_with_refresh(client, acc, |c| format!("https://api-v2.soundcloud.com/resolve?url={enc}&client_id={c}")).await?;
    if !resp.status().is_success() { return Err(format!("SoundCloud user not found (HTTP {})", resp.status().as_u16())); }
    let user: Value = read_json_capped(resp, SC_MAX_JSON_BYTES, Duration::from_secs(12)).await.map_err(|e| format!("SoundCloud user JSON error: {e}"))?;
    let uid = user["id"].as_u64().ok_or("Could not find SoundCloud user ID at that handle/URL")?;
    let (lr, tr, sr) = tokio::join!(
        sc_get_with_refresh(client, acc, |c| format!("https://api-v2.soundcloud.com/users/{uid}/track_likes?client_id={c}&limit=50")),
        sc_get_with_refresh(client, acc, |c| format!("https://api-v2.soundcloud.com/users/{uid}/tracks?client_id={c}&limit=50")),
        sc_get_with_refresh(client, acc, |c| format!("https://api-v2.soundcloud.com/users/{uid}/playlists?client_id={c}&limit=16")),
    );
    let likes = match lr {
        Ok((r, _)) => read_json_capped::<Value>(r, SC_MAX_JSON_BYTES, Duration::from_secs(12)).await.ok()
            .and_then(|v| v["collection"].as_array().map(|a| a.iter().filter_map(|row| row.get("track").and_then(parse_track_item)).collect())).unwrap_or_default(),
        Err(_) => Vec::new(),
    };
    let tracks = match tr {
        Ok((r, _)) => read_json_capped::<Value>(r, SC_MAX_JSON_BYTES, Duration::from_secs(12)).await.ok()
            .and_then(|v| v["collection"].as_array().map(|a| a.iter().filter_map(parse_track_item).collect())).unwrap_or_default(),
        Err(_) => Vec::new(),
    };
    let mut playlists = Vec::new();
    if let Ok((r, _)) = sr {
        if let Ok(v) = read_json_capped::<Value>(r, SC_MAX_JSON_BYTES, Duration::from_secs(12)).await {
            let (sem, mut tasks) = (Arc::new(tokio::sync::Semaphore::new(4)), tokio::task::JoinSet::new());
            for (idx, set) in v["collection"].as_array().map(Vec::as_slice).unwrap_or(&[]).iter().enumerate() {
                let (raw, name, art, c, cc, a, s) = (set["tracks"].as_array().cloned().unwrap_or_default(), set["title"].as_str().unwrap_or("SoundCloud Set").to_string(), set["artwork_url"].as_str().map(|x| replace_sc_size(x, "t500x500")).unwrap_or_default(), client.clone(), cid.clone(), acc.clone(), Arc::clone(&sem));
                tasks.spawn(async move {
                    let _p = s.acquire().await.ok();
                    let hyd = hydrate_track_stubs(&c, &cc, &raw, &a).await;
                    (idx, (!hyd.is_empty()).then(|| ImportedPlaylist { name, source: "SoundCloud".into(), artwork_url: if art.is_empty() { hyd[0].artwork_url.clone() } else { art }, tracks: hyd }))
                });
            }
            let mut indexed = Vec::new();
            while let Some(j) = tasks.join_next().await { if let Ok((i, Some(pl))) = j { indexed.push((i, pl)); } }
            indexed.sort_by_key(|(i, _)| *i);
            playlists.extend(indexed.into_iter().map(|(_, pl)| pl));
        }
    }
    Ok(SoundCloudLibrary {
        username: user["username"].as_str().unwrap_or("SoundCloud User").into(),
        permalink: user["permalink_url"].as_str().unwrap_or(&profile_url).into(),
        avatar_url: user["avatar_url"].as_str().map(|x| norm_art(x, true)).unwrap_or_default(),
        followers: user["followers_count"].as_u64().unwrap_or(0), likes, tracks, playlists,
    })
}

pub async fn import_playlist_url(client: &Client, url: &str, acc: &LinkedAccounts) -> Result<ImportedPlaylist, String> {
    let clean = url.trim();
    let parsed = url::Url::parse(clean).map_err(|_| "Invalid SoundCloud URL.")?;
    if !matches!(parsed.scheme(), "http" | "https") || !matches!(parsed.host_str().unwrap_or("").to_ascii_lowercase().as_str(), "soundcloud.com" | "www.soundcloud.com" | "m.soundcloud.com" | "on.soundcloud.com") {
        return Err("Enter a valid soundcloud.com playlist, track, or profile URL.".into());
    }
    let enc = enc_q(clean);
    let (resp, cid) = sc_get_with_refresh(client, acc, |c| format!("https://api-v2.soundcloud.com/resolve?url={enc}&client_id={c}")).await?;
    if !resp.status().is_success() { return Err(format!("SoundCloud URL could not be resolved (HTTP {})", resp.status().as_u16())); }
    let body: Value = read_json_capped(resp, SC_MAX_JSON_BYTES, Duration::from_secs(12)).await.map_err(|e| format!("SoundCloud JSON error: {e}"))?;
    match body["kind"].as_str().unwrap_or("") {
        "playlist" => {
            let tracks = hydrate_track_stubs(client, &cid, body["tracks"].as_array().map(Vec::as_slice).unwrap_or(&[]), acc).await;
            if tracks.is_empty() { return Err("That SoundCloud playlist has no visible tracks.".into()); }
            let art = body["artwork_url"].as_str().map(|s| replace_sc_size(s, "t500x500")).unwrap_or_default();
            Ok(ImportedPlaylist { name: body["title"].as_str().unwrap_or("SoundCloud Playlist").into(), source: "SoundCloud".into(), artwork_url: if art.is_empty() { tracks[0].artwork_url.clone() } else { art }, tracks })
        }
        "track" => parse_track_item(&body).map(|t| ImportedPlaylist { name: t.title.clone(), source: "SoundCloud".into(), artwork_url: t.artwork_url.clone(), tracks: vec![t] })
            .ok_or_else(|| "Unsupported SoundCloud link — paste a playlist (/sets/...), track, or profile URL.".into()),
        "user" => {
            let lib = fetch_user_library(client, clean, acc).await?;
            let combined = if !lib.likes.is_empty() { lib.likes } else { lib.tracks };
            if combined.is_empty() { return Err("No public tracks or likes found for that SoundCloud user.".into()); }
            Ok(ImportedPlaylist { name: format!("{} · SoundCloud", lib.username), source: "SoundCloud".into(), artwork_url: lib.avatar_url, tracks: combined })
        }
        _ => Err("Unsupported SoundCloud link — paste a playlist (/sets/...), track, or profile URL.".into()),
    }
}
