use regex::Regex;
use reqwest::Client;
use serde_json::Value;
use std::sync::LazyLock;
use std::time::Duration;

use crate::models::{ImportedPlaylist, ProviderKind, Track};
use crate::providers::enc_q;

static DEEZER_URL_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)(?:^|://|[\s=])(?:www\.)?deezer\.com/(?:[a-z-]+/)?(playlist|album|track)/(\d+)").unwrap());

pub fn parse_deezer_url(input: &str) -> Option<(String, String)> { let c = DEEZER_URL_RE.captures(input.trim())?; Some((c[1].to_ascii_lowercase(), c[2].into())) }

fn parse_track(it: &Value, fb_alb: &str, fb_art: &str) -> Option<Track> {
    let (id, title) = (it["id"].as_u64().filter(|&i| i > 0)?, it["title"].as_str()?.trim().to_string());
    if title.is_empty() { return None; }
    let artist = it.pointer("/artist/name").and_then(Value::as_str).unwrap_or("Unknown artist").to_string();
    let art = it.pointer("/album/cover_big").or_else(|| it.pointer("/album/cover_medium")).or_else(|| it.pointer("/artist/picture_big")).and_then(Value::as_str).unwrap_or(fb_art).into();
    Some(Track { id: format!("dz-{id}"), source_id: format!("{title} {artist}"), title, artist, album: it.pointer("/album/title").and_then(Value::as_str).unwrap_or(fb_alb).into(), duration_ms: it["duration"].as_u64().unwrap_or(0).saturating_mul(1000), artwork_url: art, provider: ProviderKind::Deezer, external_url: it["link"].as_str().unwrap_or("").into(), played_at: None, platform: Some("DEEZER".into()) })
}

async fn deezer_get(client: &Client, url: &str, label: &str) -> Result<Value, String> {
    let r = client.get(url).timeout(Duration::from_secs(14)).header("Accept", "application/json").send().await.map_err(|e| format!("Deezer {label} failed: {e}"))?;
    if !r.status().is_success() { return Err(format!("Deezer HTTP {}", r.status().as_u16())); }
    let body: Value = r.json().await.map_err(|e| format!("Deezer JSON error: {e}"))?;
    if let Some(m) = body.pointer("/error/message").and_then(Value::as_str) { return Err(format!("Deezer: {m}")); }
    Ok(body)
}

pub async fn search(client: &Client, query: &str, limit: usize) -> Result<Vec<Track>, String> {
    let body = deezer_get(client, &format!("https://api.deezer.com/search?q={}&limit={limit}", enc_q(query)), "search").await?;
    Ok(body["data"].as_array().map(Vec::as_slice).unwrap_or(&[]).iter().filter_map(|x| parse_track(x, "", "")).collect())
}

pub async fn import_deezer_url(client: &Client, raw_url: &str) -> Result<ImportedPlaylist, String> {
    let (kind, id) = parse_deezer_url(raw_url).ok_or("Not a valid Deezer playlist or album URL")?;
    let body = deezer_get(client, &format!("https://api.deezer.com/{kind}/{id}"), "import").await?;
    if kind == "track" {
        return parse_track(&body, "", "").map(|t| ImportedPlaylist { name: t.title.clone(), source: "Deezer".into(), artwork_url: t.artwork_url.clone(), tracks: vec![t] }).ok_or_else(|| "Deezer track could not be parsed.".into());
    }
    let (name, art) = (body["title"].as_str().unwrap_or("Deezer Import").to_string(), body.get("picture_big").or_else(|| body.get("cover_big")).and_then(Value::as_str).unwrap_or("").to_string());
    let alb_fb = if kind == "album" { name.as_str() } else { "" };
    let mut tracks: Vec<Track> = body.pointer("/tracks/data").and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[]).iter().filter_map(|x| parse_track(x, alb_fb, &art)).collect();
    let (mut next_p, mut pages) = (body.pointer("/tracks/next").and_then(Value::as_str).map(str::to_string), 0usize);
    while let Some(u) = next_p.take() {
        if pages >= 6 || tracks.len() >= 300 || !u.starts_with("https://api.deezer.com/") { break; }
        pages += 1;
        let Ok(pb) = deezer_get(client, &u, "page").await else { break; };
        tracks.extend(pb["data"].as_array().map(Vec::as_slice).unwrap_or(&[]).iter().filter_map(|x| parse_track(x, alb_fb, &art)));
        next_p = pb["next"].as_str().map(str::to_string);
    }
    if tracks.is_empty() { Err("Deezer link returned no tracks.".into()) } else { Ok(ImportedPlaylist { name, source: "Deezer".into(), artwork_url: art, tracks }) }
}
