use reqwest::Client;
use serde_json::Value;

use crate::models::{ProviderKind, Track};

const BASE_URL: &str = "https://api.listenbrainz.org/1";

pub(crate) fn unix_secs_to_iso8601(secs: i64) -> String {
    let days = secs.div_euclid(86_400);
    let secs_of_day = secs.rem_euclid(86_400);
    let hour = secs_of_day / 3600;
    let minute = (secs_of_day % 3600) / 60;
    let second = secs_of_day % 60;

    // Civil date from Unix days (Howard Hinnant algorithm)
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if month <= 2 { y + 1 } else { y };
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}Z")
}

pub async fn fetch_recent_listens(client: &Client, username: &str, count: usize) -> Result<Vec<Track>, String> {
    let user = username.trim();
    if user.is_empty() {
        return Err("ListenBrainz username is empty.".into());
    }
    let enc_user: String = url::form_urlencoded::byte_serialize(user.as_bytes()).collect();
    let url = format!("{BASE_URL}/user/{enc_user}/listens?count={count}");
    let resp = client
        .get(&url)
        .timeout(std::time::Duration::from_secs(14))
        .header("User-Agent", "Cadence/1.0 (ListenBrainz reader)")
        .header("Accept", "application/json")
        .send()
        .await
        .map_err(|e| format!("ListenBrainz request failed: {e}"))?;

    if !resp.status().is_success() {
        return Err(format!("ListenBrainz HTTP {}", resp.status().as_u16()));
    }

    let body: Value = resp
        .json()
        .await
        .map_err(|e| format!("Invalid ListenBrainz JSON: {e}"))?;

    let listens = body
        .pointer("/payload/listens")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();

    let mut tracks = Vec::with_capacity(listens.len());
    for item in &listens {
        let meta = item.get("track_metadata").unwrap_or(&Value::Null);
        let extra = meta.get("additional_info").unwrap_or(&Value::Null);

        let title = meta
            .get("track_name")
            .and_then(|v| v.as_str())
            .unwrap_or("Unknown")
            .to_string();
        let artist = meta
            .get("artist_name")
            .and_then(|v| v.as_str())
            .unwrap_or("Unknown artist")
            .to_string();
        let album = meta
            .get("release_name")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let duration_ms = extra
            .get("duration_ms")
            .and_then(|v| v.as_u64())
            .unwrap_or(0);
        let service = extra
            .get("music_service")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());
        let played_at = item
            .get("listened_at")
            .and_then(|v| v.as_i64())
            .map(unix_secs_to_iso8601);

        let mut h: u64 = 0xcbf29ce484222325;
        for b in format!("{}\0{}", artist.to_ascii_lowercase(), title.to_ascii_lowercase()).bytes() {
            h ^= b as u64;
            h = h.wrapping_mul(0x100000001b3);
        }
        tracks.push(Track {
            id: format!("lb-{user}-{h:016x}"),
            title: title.clone(),
            artist: artist.clone(),
            album,
            duration_ms,
            artwork_url: String::new(),
            provider: ProviderKind::ListenBrainz,
            source_id: format!("{title} {artist}"),
            external_url: String::new(),
            played_at,
            platform: service,
        });
    }

    Ok(tracks)
}
