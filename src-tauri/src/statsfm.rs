use reqwest::{header, Client, StatusCode};
use serde_json::Value;
use std::time::Duration;

use crate::http_util::{read_body_capped, read_json_capped};
use crate::models::{
    ProviderKind, StatsFmDashboard, StatsFmProfile, StatsFmRecentItem, StatsFmSummary,
    StatsFmTopAlbum, StatsFmTopArtist, StatsFmTopTrack, Track,
};

const API_BASE: &str = "https://api.stats.fm/api/v1";

pub fn normalize_handle(raw: &str) -> String {
    let mut s = raw.trim().trim_end_matches('/');
    if let Some(pos) = s.to_ascii_lowercase().find("stats.fm/") {
        if let Some(rest) = s.get(pos + 9..) { s = rest; }
    }
    if s.get(..5).map(|p| p.eq_ignore_ascii_case("user/")).unwrap_or(false) { s = &s[5..]; }
    for sep in ['?', '#', '/'] { if let Some((first, _)) = s.split_once(sep) { s = first; } }
    s.trim_start_matches('@').trim().to_string()
}

async fn api_get(client: &Client, path: &str, token: Option<&str>, secs: u64) -> Result<Value, (u16, String)> {
    let timeout = Duration::from_secs(secs);
    let mut req = client.get(format!("{API_BASE}{path}")).timeout(timeout)
        .header(header::ACCEPT, "application/json").header(header::USER_AGENT, "Cadence/1.0");
    if let Some(tok) = token.map(|s| s.trim().chars().filter(|c| c.is_ascii() && !c.is_ascii_control()).collect::<String>()).filter(|s| !s.is_empty()) {
        let bearer = if tok.get(..7).map(|p| p.eq_ignore_ascii_case("bearer ")).unwrap_or(false) { tok } else { format!("Bearer {tok}") };
        req = req.header(header::AUTHORIZATION, bearer);
    }
    let res = req.send().await.map_err(|e| (0, format!("Request error: {e}")))?;
    if !res.status().is_success() {
        let code = res.status().as_u16();
        let bytes = read_body_capped(res, 64 * 1024, timeout).await.unwrap_or_default();
        return Err((code, format!("stats.fm HTTP {code}: {}", String::from_utf8_lossy(&bytes).chars().take(180).collect::<String>())));
    }
    read_json_capped(res, 2 * 1024 * 1024, timeout).await.map_err(|e| (0, format!("stats.fm error: {e}")))
}

fn parse_track_node(node: &Value, id_prefix: &str, played_at: Option<String>, platform: Option<String>) -> Track {
    let id_num = node.get("id").and_then(Value::as_u64).unwrap_or(0);
    let title: String = node.get("name").and_then(Value::as_str).unwrap_or("Unknown").into();
    let artists = node.get("artists").and_then(Value::as_array)
        .map(|a| a.iter().filter_map(|x| x.get("name").and_then(Value::as_str)).collect::<Vec<_>>().join(", "))
        .filter(|s| !s.is_empty()).unwrap_or_else(|| "Unknown artist".into());
    let first_album = node.get("albums").and_then(Value::as_array).and_then(|a| a.first());
    let artwork_url = first_album.and_then(|a| a.get("image")).and_then(Value::as_str)
        .or_else(|| node.pointer("/artists/0/image").and_then(Value::as_str)).unwrap_or("").to_string();
    let base_key = if id_num > 0 { id_num.to_string() } else {
        let mut h = 0xcbf29ce484222325u64;
        for b in artists.bytes().map(|c| c.to_ascii_lowercase()).chain([0]).chain(title.bytes().map(|c| c.to_ascii_lowercase())) {
            h = (h ^ b as u64).wrapping_mul(0x100000001b3);
        }
        format!("h{h:012x}")
    };
    Track {
        id: match played_at.as_deref().filter(|s| !s.is_empty()) { Some(ts) => format!("{id_prefix}-{base_key}-{ts}"), None => format!("{id_prefix}-{base_key}") },
        title, artist: artists, album: first_album.and_then(|a| a.get("name")).and_then(Value::as_str).unwrap_or("").into(),
        duration_ms: node.get("durationMs").and_then(Value::as_u64).unwrap_or(0), artwork_url, provider: ProviderKind::StatsFm,
        source_id: id_num.to_string(), external_url: if id_num > 0 { format!("https://stats.fm/track/{id_num}") } else { String::new() },
        played_at, platform,
    }
}

pub async fn fetch_global_charts(client: &Client, limit: usize) -> Result<Vec<Track>, String> {
    let clamped = limit.clamp(1, 100);
    let val = api_get(client, &format!("/charts/top/tracks?limit={clamped}"), None, 15).await.map_err(|(_, m)| m)?;
    Ok(val.get("items").and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[]).iter()
        .filter_map(|r| r.get("track").filter(|v| v.is_object()).map(|t| parse_track_node(t, "sfm-chart", None, None))).take(clamped).collect())
}

fn items_arr(res: &Result<Value, (u16, String)>) -> &[Value] {
    res.as_ref().ok().and_then(|v| v.get("items")).and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[])
}

pub async fn fetch_dashboard(client: &Client, raw_handle: &str, range: &str, token: Option<&str>) -> Result<StatsFmDashboard, String> {
    let handle = normalize_handle(raw_handle);
    if handle.is_empty() { return Err("Please enter a valid stats.fm username or profile URL.".into()); }
    let enc_h = crate::text_util::percent_encode_path_segment(&handle);
    let profile_val = api_get(client, &format!("/users/{enc_h}"), token, 15).await
        .map_err(|(code, msg)| if code == StatusCode::NOT_FOUND.as_u16() { format!("No stats.fm user found for '{handle}'.") } else { msg })?;
    let uitem = profile_val.get("item").filter(|v| !v.is_null()).ok_or_else(|| format!("No stats.fm user found for '{handle}'."))?;
    let uid = uitem.get("id").and_then(|v| v.as_str().map(String::from).or_else(|| v.as_u64().map(|n| n.to_string()))).filter(|s| !s.is_empty()).unwrap_or_else(|| handle.clone());
    let enc_uid = crate::text_util::percent_encode_path_segment(&uid);
    let custom_id = uitem.get("customId").and_then(Value::as_str).unwrap_or(&uid).to_string();
    let profile = StatsFmProfile {
        id: uid.clone(), display_name: uitem.get("displayName").and_then(Value::as_str).unwrap_or(&custom_id).into(),
        custom_id, image: uitem.get("image").and_then(Value::as_str).map(String::from),
        is_plus: uitem.get("isPlus").and_then(Value::as_bool).unwrap_or(false),
        bio: uitem.pointer("/profile/bio").and_then(Value::as_str).map(String::from), privacy_summary: None,
    };

    let vr = match range { "today" | "weeks" | "months" | "lifetime" => range, _ => "weeks" };
    let (p_cur, p_stats, p_rec, p_tt, p_ta, p_tal) = (
        format!("/users/{enc_uid}/streams/current"),
        format!("/users/{enc_uid}/streams/stats?range={vr}"),
        format!("/users/{enc_uid}/streams/recent?limit=30"),
        format!("/users/{enc_uid}/top/tracks?range={vr}&limit=30"),
        format!("/users/{enc_uid}/top/artists?range={vr}&limit=20"),
        format!("/users/{enc_uid}/top/albums?range={vr}&limit=20"),
    );
    let (cur_res, stats_res, recent_res, tt_res, ta_res, tal_res) = tokio::join!(
        api_get(client, &p_cur, token, 4),
        api_get(client, &p_stats, token, 15),
        api_get(client, &p_rec, token, 15),
        api_get(client, &p_tt, token, 15),
        api_get(client, &p_ta, token, 15),
        api_get(client, &p_tal, token, 15),
    );
    let mut warnings: Vec<String> = Vec::new();
    let cur_401 = matches!(cur_res, Err((401, _)));
    let currently_playing = cur_res.ok().and_then(|v| v.pointer("/item/track").filter(|n| n.is_object()).map(|t| parse_track_node(t, "sfm-live", None, v.pointer("/item/platform").and_then(Value::as_str).map(String::from))));
    let summary = match &stats_res {
        Ok(v) => {
            let it = v.get("items").unwrap_or(&Value::Null);
            let (count, duration_ms) = (it.get("count").and_then(Value::as_u64).unwrap_or(0), it.get("durationMs").and_then(Value::as_u64).unwrap_or(0));
            StatsFmSummary { count, duration_ms, avg_track_ms: duration_ms.checked_div(count).unwrap_or(0), range: vr.into(), privacy_restricted: false }
        }
        Err((401, _)) => { warnings.push("Your stats.fm private token was rejected or expired (HTTP 401)".into()); StatsFmSummary { count: 0, duration_ms: 0, avg_track_ms: 0, range: vr.into(), privacy_restricted: true } }
        Err((403, _)) => { warnings.push("Stream stats are private on this stats.fm profile".into()); StatsFmSummary { count: 0, duration_ms: 0, avg_track_ms: 0, range: vr.into(), privacy_restricted: true } }
        Err(_) => StatsFmSummary { count: 0, duration_ms: 0, avg_track_ms: 0, range: vr.into(), privacy_restricted: false },
    };
    let core = [&stats_res, &recent_res, &tt_res, &ta_res, &tal_res];
    if (cur_401 || core.iter().any(|r| matches!(r, Err((401, _))))) && !warnings.iter().any(|w| w.contains("401")) {
        warnings.push("Your stats.fm private token was rejected or expired (HTTP 401)".into());
    }
    for (r, msg) in [(&recent_res, "Recent streams"), (&tt_res, "Top tracks"), (&ta_res, "Top artists"), (&tal_res, "Top albums")] {
        if matches!(r, Err((403, _))) { warnings.push(format!("{msg} are set to private")); }
    }
    let (mut non_auth, mut had_429, mut first_msg) = (0usize, false, None::<String>);
    for r in core {
        if let Err((code, msg)) = r {
            if *code != 401 && *code != 403 {
                non_auth += 1; if *code == 429 { had_429 = true; }
                if first_msg.is_none() { first_msg = Some(msg.clone()); }
            }
        }
    }
    if non_auth == core.len() { return Err(first_msg.unwrap_or_else(|| "stats.fm API is currently unavailable".into())); }
    if had_429 { warnings.push("stats.fm rate-limited some requests (HTTP 429) — try refreshing shortly".into()); }
    else if let Some(msg) = first_msg { warnings.push(format!("Some stats.fm sections could not be loaded: {msg}")); }

    let u = |v: &Value, k| v.get(k).and_then(Value::as_u64).unwrap_or(0);
    let recent = items_arr(&recent_res).iter().filter_map(|it| {
        let t = it.get("track").filter(|v| v.is_object())?;
        let (et, pl) = (it.get("endTime").and_then(Value::as_str).unwrap_or("").to_string(), it.get("platform").and_then(Value::as_str).unwrap_or("").to_string());
        Some(StatsFmRecentItem { track: parse_track_node(t, "sfm-recent", Some(et.clone()), (!pl.is_empty()).then(|| pl.clone())), end_time: et, platform: pl })
    }).take(30).collect();
    let top_tracks = items_arr(&tt_res).iter().filter_map(|it| Some(StatsFmTopTrack {
        position: u(it, "position") as u32, streams: u(it, "streams"), played_ms: u(it, "playedMs"),
        track: parse_track_node(it.get("track").filter(|v| v.is_object())?, "sfm-top", None, None),
    })).take(30).collect();
    let top_artists = items_arr(&ta_res).iter().filter_map(|it| {
        let a = it.get("artist").filter(|v| v.is_object())?;
        Some(StatsFmTopArtist {
            position: u(it, "position") as u32, streams: u(it, "streams"), played_ms: u(it, "playedMs"),
            name: a.get("name").and_then(Value::as_str).unwrap_or("Artist").into(), image: a.get("image").and_then(Value::as_str).map(String::from),
            genres: a.get("genres").and_then(Value::as_array).map(|g| g.iter().filter_map(|x| x.as_str().map(String::from)).collect()).unwrap_or_default(),
        })
    }).take(20).collect();
    let top_albums = items_arr(&tal_res).iter().filter_map(|it| {
        let al = it.get("album").filter(|v| v.is_object())?;
        Some(StatsFmTopAlbum {
            position: u(it, "position") as u32, streams: u(it, "streams"), played_ms: u(it, "playedMs"),
            name: al.get("name").and_then(Value::as_str).unwrap_or("Album").into(),
            artist: al.pointer("/artists/0/name").and_then(Value::as_str).unwrap_or("").into(), image: al.get("image").and_then(Value::as_str).map(String::from),
        })
    }).take(20).collect();
    Ok(StatsFmDashboard { profile, currently_playing, summary, recent, top_tracks, top_artists, top_albums, warnings })
}
