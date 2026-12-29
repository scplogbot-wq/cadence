use reqwest::Client;
use serde_json::Value;

use crate::models::{ProviderKind, Track};
use crate::text_util::{percent_encode_path_segment, unix_secs_to_iso8601};

pub async fn fetch_recent_listens(client: &Client, username: &str, count: usize) -> Result<Vec<Track>, String> {
    let raw = username.trim();
    let stripped = if raw.get(..13).map(|p| p.eq_ignore_ascii_case("listenbrainz:")).unwrap_or(false) { &raw[13..] } else { raw };
    let user = stripped.trim().trim_start_matches('@');
    if user.is_empty() { return Err("ListenBrainz username is empty.".into()); }
    let r = client.get(format!("https://api.listenbrainz.org/1/user/{}/listens?count={}", percent_encode_path_segment(user), count.clamp(1, 100)))
        .timeout(std::time::Duration::from_secs(14)).header("User-Agent", "Cadence/1.0 (ListenBrainz reader)").header("Accept", "application/json")
        .send().await.map_err(|e| format!("ListenBrainz request failed: {e}"))?;
    if !r.status().is_success() { return Err(format!("ListenBrainz HTTP {}", r.status().as_u16())); }
    let body: Value = r.json().await.map_err(|e| format!("Invalid ListenBrainz JSON: {e}"))?;
    Ok(body.pointer("/payload/listens").and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[]).iter().map(|it| {
        let meta = it.get("track_metadata").unwrap_or(&Value::Null);
        let extra = meta.get("additional_info").unwrap_or(&Value::Null);
        let (title, artist) = (meta["track_name"].as_str().unwrap_or("Unknown").to_string(), meta["artist_name"].as_str().unwrap_or("Unknown artist").to_string());
        let h = artist.bytes().map(|c| c.to_ascii_lowercase()).chain(Some(0)).chain(title.bytes().map(|c| c.to_ascii_lowercase())).fold(0xcbf29ce484222325u64, |acc, b| (acc ^ b as u64).wrapping_mul(0x100000001b3));
        let ts = it["listened_at"].as_i64();
        let id = match ts { Some(t) => format!("lb-{user}-{h:016x}-{t}"), None => format!("lb-{user}-{h:016x}") };
        Track {
            id, source_id: format!("{title} {artist}"), title, artist, album: meta["release_name"].as_str().unwrap_or("").into(),
            duration_ms: extra["duration_ms"].as_u64().or_else(|| extra["duration"].as_u64().map(|s| s.saturating_mul(1000))).unwrap_or(0),
            artwork_url: String::new(), provider: ProviderKind::ListenBrainz, external_url: String::new(),
            played_at: ts.map(unix_secs_to_iso8601), platform: extra["music_service"].as_str().map(String::from),
        }
    }).collect())
}
