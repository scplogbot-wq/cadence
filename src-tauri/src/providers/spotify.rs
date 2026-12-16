use regex::Regex;
use reqwest::Client;
use serde_json::Value;
use std::sync::LazyLock;
use std::time::Duration;

use crate::models::{ImportedPlaylist, LinkedAccounts, ProviderKind, Track};
use crate::providers::UA_WEB;

static SPOTIFY_URL_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(?:(?:^|://|[\s=])open\.spotify\.com/(?:intl-[a-z-]+/)?(?:embed/|user/[^/\s]+/)?|(?:^|\s)spotify:)(playlist|album|track)[/:]([A-Za-z0-9]{22})").unwrap()
});
static NEXT_DATA_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"<script id="__NEXT_DATA__" type="application/json">([\s\S]*?)</script>"#).unwrap()
});

pub fn parse_spotify_url(input: &str) -> Option<(String, String)> {
    let cap = SPOTIFY_URL_RE.captures(input.trim())?;
    Some((cap[1].to_ascii_lowercase(), cap[2].to_string()))
}

fn clean_artist_subtitle(raw: &str) -> String {
    raw.replace('\u{00a0}', " ").split(',').map(str::trim).filter(|s| !s.is_empty()).collect::<Vec<_>>().join(", ")
}

fn bearer_hdr(token: &str) -> String {
    let clean: String = token.trim().chars().filter(|c| c.is_ascii() && !c.is_ascii_control()).collect();
    if clean.get(..7).map(|p| p.eq_ignore_ascii_case("bearer ")).unwrap_or(false) { clean } else { format!("Bearer {clean}") }
}

async fn spotify_api_get(client: &Client, url: &str, bearer: &str) -> Result<Value, String> {
    let resp = client.get(url).timeout(Duration::from_secs(14))
        .header("Authorization", bearer).header("User-Agent", UA_WEB)
        .send().await.map_err(|e| format!("Spotify API error: {e}"))?;
    if !resp.status().is_success() { return Err(format!("Spotify API HTTP {}", resp.status().as_u16())); }
    resp.json::<Value>().await.map_err(|e| format!("Spotify JSON error: {e}"))
}

fn parse_api_track(tr: &Value, fallback_art: &str, fallback_idx: usize) -> Option<Track> {
    let tid = tr.get("id").and_then(Value::as_str).unwrap_or("");
    let title = tr.get("name").and_then(Value::as_str)?.trim().to_string();
    if title.is_empty() { return None; }
    let artist = tr.get("artists").and_then(Value::as_array)
        .map(|a| a.iter().filter_map(|x| x.get("name").and_then(Value::as_str)).collect::<Vec<_>>().join(", "))
        .filter(|s| !s.is_empty()).unwrap_or_else(|| "Unknown artist".into());
    let track_id = if tid.is_empty() {
        format!("sp-idx-{fallback_idx}-{}", title.chars().filter(|c| c.is_alphanumeric()).take(24).collect::<String>())
    } else { format!("sp-{tid}") };
    Some(Track {
        id: track_id, source_id: format!("{title} {artist}"), title, artist,
        album: tr.pointer("/album/name").and_then(Value::as_str).unwrap_or("").into(),
        duration_ms: tr.get("duration_ms").and_then(Value::as_u64).unwrap_or(0),
        artwork_url: tr.pointer("/album/images/0/url").and_then(Value::as_str).unwrap_or(fallback_art).into(),
        provider: ProviderKind::Spotify,
        external_url: if tid.is_empty() { String::new() } else { format!("https://open.spotify.com/track/{tid}") },
        played_at: None, platform: Some("SPOTIFY".into()),
    })
}

async fn import_via_api_token(client: &Client, kind: &str, id: &str, token: &str) -> Result<ImportedPlaylist, String> {
    let bearer = bearer_hdr(token);
    if kind == "track" {
        let body = spotify_api_get(client, &format!("https://api.spotify.com/v1/tracks/{id}"), &bearer).await?;
        if let Some(t) = parse_api_track(&body, "", 0) {
            return Ok(ImportedPlaylist { name: t.title.clone(), source: "Spotify".into(), artwork_url: t.artwork_url.clone(), tracks: vec![t] });
        }
        return Err("Spotify API fallback required".into());
    }
    let is_pl = kind == "playlist";
    let url = if is_pl {
        format!("https://api.spotify.com/v1/playlists/{id}?fields=name,images,tracks(items(track(id,name,duration_ms,artists(name),album(name,images))),next)")
    } else if kind == "album" {
        format!("https://api.spotify.com/v1/albums/{id}")
    } else { return Err("Spotify API fallback required".into()); };

    let body = spotify_api_get(client, &url, &bearer).await?;
    let name = body.get("name").and_then(Value::as_str).unwrap_or(if is_pl { "Spotify Playlist" } else { "Spotify Album" }).to_string();
    let art = body.pointer("/images/0/url").and_then(Value::as_str).unwrap_or("").to_string();
    let max_tracks = if is_pl { 400 } else { 300 };
    let mut tracks = Vec::new();
    let mut page_opt = body.pointer("/tracks").cloned();
    let mut pages = 0usize;
    while let Some(page) = page_opt.take() {
        for row in page.get("items").and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[]) {
            if tracks.len() >= max_tracks { break; }
            let tr = if is_pl { row.get("track") } else { Some(row) };
            if let Some(mut t) = tr.and_then(|v| parse_api_track(v, if is_pl { "" } else { &art }, tracks.len())) {
                if !is_pl && t.album.is_empty() { t.album = name.clone(); }
                tracks.push(t);
            }
        }
        pages += 1;
        if pages >= 5 || tracks.len() >= max_tracks { break; }
        let Some(next) = page.get("next").and_then(Value::as_str).filter(|u| u.starts_with("https://api.spotify.com/")) else { break; };
        page_opt = spotify_api_get(client, next, &bearer).await.ok();
    }
    if tracks.is_empty() { Err("Spotify API fallback required".into()) }
    else { Ok(ImportedPlaylist { name, source: "Spotify".into(), artwork_url: art, tracks }) }
}

pub async fn import_spotify_url(client: &Client, raw_url: &str, accounts: &LinkedAccounts) -> Result<ImportedPlaylist, String> {
    let (kind, id) = parse_spotify_url(raw_url).ok_or_else(|| "Not a valid Spotify playlist, album, or track URL".to_string())?;
    if !accounts.spotify_token.trim().is_empty() {
        if let Ok(pl) = import_via_api_token(client, &kind, &id, accounts.spotify_token.trim()).await { return Ok(pl); }
    }
    let resp = client.get(format!("https://open.spotify.com/embed/{kind}/{id}")).timeout(Duration::from_secs(14))
        .header("User-Agent", UA_WEB).header("Accept", "text/html,application/xhtml+xml")
        .send().await.map_err(|e| format!("Spotify embed fetch failed: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("Spotify returned HTTP {} — make sure the playlist/album is Public.", resp.status().as_u16()));
    }
    let html = resp.text().await.map_err(|e| format!("Spotify HTML error: {e}"))?;
    let cap = NEXT_DATA_RE.captures(&html).ok_or_else(|| "Could not locate Spotify embed payload — playlist may be private.".to_string())?;
    let data: Value = serde_json::from_str(&cap[1]).map_err(|e| format!("Invalid Spotify JSON payload: {e}"))?;
    let entity = data.pointer("/props/pageProps/state/data/entity").ok_or_else(|| "Spotify embed contained no entity data.".to_string())?;
    let name = entity.get("name").or_else(|| entity.get("title")).and_then(Value::as_str).unwrap_or("Spotify Import").to_string();
    let cover_art = entity.pointer("/coverArt/sources/0/url").or_else(|| entity.pointer("/visualIdentity/image/0/url"))
        .and_then(Value::as_str).unwrap_or("").to_string();

    let mut tracks = Vec::new();
    if kind == "track" {
        let artists = entity.get("artists").and_then(Value::as_array)
            .map(|a| a.iter().filter_map(|x| x.get("name").and_then(Value::as_str)).collect::<Vec<_>>().join(", "))
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| clean_artist_subtitle(entity.get("subtitle").and_then(Value::as_str).unwrap_or("Unknown artist")));
        tracks.push(Track {
            id: format!("sp-{id}"), source_id: format!("{name} {artists}"), title: name.clone(), artist: artists,
            album: String::new(), duration_ms: entity.get("duration").and_then(Value::as_u64).unwrap_or(0),
            artwork_url: cover_art.clone(), provider: ProviderKind::Spotify,
            external_url: format!("https://open.spotify.com/track/{id}"), played_at: None, platform: Some("SPOTIFY".into()),
        });
    } else if let Some(list) = entity.get("trackList").and_then(Value::as_array) {
        for (idx, item) in list.iter().enumerate() {
            let title = item.get("title").and_then(Value::as_str).unwrap_or("").trim().to_string();
            if title.is_empty() { continue; }
            let artist = clean_artist_subtitle(item.get("subtitle").and_then(Value::as_str).unwrap_or("Unknown artist"));
            let uri = item.get("uri").and_then(Value::as_str).unwrap_or("");
            let tid = uri.rsplit(':').next().unwrap_or("");
            let track_id = if !tid.is_empty() && uri.contains("track") {
                format!("sp-{tid}")
            } else {
                format!("sp-{id}-{idx}")
            };
            tracks.push(Track {
                id: track_id,
                source_id: format!("{title} {artist}"), title, artist,
                album: if kind == "album" { name.clone() } else { String::new() },
                duration_ms: item.get("duration").and_then(Value::as_u64).unwrap_or(0),
                artwork_url: cover_art.clone(), provider: ProviderKind::Spotify,
                external_url: if !tid.is_empty() && uri.contains("track") { format!("https://open.spotify.com/track/{tid}") } else { String::new() },
                played_at: None, platform: Some("SPOTIFY".into()),
            });
        }
    }
    if tracks.is_empty() { return Err("Spotify embed returned 0 tracks — ensure the link is public.".into()); }
    Ok(ImportedPlaylist { name, source: "Spotify".into(), artwork_url: cover_art, tracks })
}

pub async fn fetch_user_playlists(client: &Client, token: &str) -> Result<Vec<ImportedPlaylist>, String> {
    let clean = token.trim();
    if clean.is_empty() { return Err("Paste a Spotify access token to load your personal Spotify playlists.".into()); }
    let bearer = bearer_hdr(clean);
    let mut pids: Vec<String> = Vec::new();
    let mut next_url: Option<String> = Some("https://api.spotify.com/v1/me/playlists?limit=50".into());
    while let Some(url) = next_url.take() {
        let body = spotify_api_get(client, &url, &bearer).await
            .map_err(|e| if e.contains("HTTP 401") || e.contains("HTTP 403") {
                format!("Spotify rejected the token ({e}). Refresh your Spotify token.")
            } else { e })?;
        for pl in body.get("items").and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[]) {
            if pids.len() >= 50 { break; }
            if let Some(id) = pl.get("id").and_then(Value::as_str) {
                pids.push(id.to_string());
            }
        }
        if pids.len() < 50 {
            next_url = body.get("next").and_then(Value::as_str)
                .filter(|u| u.starts_with("https://api.spotify.com/"))
                .map(String::from);
        }
    }
    let mut out = Vec::new();
    let mut first_err: Option<String> = None;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    for chunk in pids.chunks(4) {
        if tokio::time::Instant::now() >= deadline { break; }
        let mut set = tokio::task::JoinSet::new();
        for (pos, pid) in chunk.iter().enumerate() {
            let (c, p, t) = (client.clone(), pid.clone(), clean.to_string());
            set.spawn(async move { (pos, import_via_api_token(&c, "playlist", &p, &t).await) });
        }
        let mut batch = Vec::new();
        while let Ok(Some(joined)) = tokio::time::timeout_at(deadline, set.join_next()).await {
            if let Ok((pos, res)) = joined {
                match res {
                    Ok(imp) => batch.push((pos, imp)),
                    Err(e) if e.contains("HTTP 401") || e.contains("HTTP 403") || e.contains("HTTP 429") || e.contains("HTTP 5") => {
                        if first_err.is_none() { first_err = Some(e); }
                    }
                    Err(_) => {}
                }
            }
        }
        batch.sort_by_key(|(p, _)| *p);
        out.extend(batch.into_iter().map(|(_, imp)| imp));
    }
    if out.is_empty() {
        if let Some(err) = first_err {
            return Err(format!("Spotify playlist fetch failed ({err})."));
        }
    }
    Ok(out)
}
