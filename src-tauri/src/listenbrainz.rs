use reqwest::Client;
use serde_json::Value;

use crate::models::{ProviderKind, Track};

const BASE_URL: &str = "https://api.listenbrainz.org/1";

pub(crate) fn unix_secs_to_iso8601(secs: i64) -> String {
    let days = secs.div_euclid(86_400);
    let sod = secs.rem_euclid(86_400);
    let (hour, minute, second) = (sod / 3600, (sod % 3600) / 60, sod % 60);
    let z = days.saturating_add(719_468);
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
    let raw_u = username.trim();
    let stripped = if raw_u.get(..13).map(|p| p.eq_ignore_ascii_case("listenbrainz:")).unwrap_or(false) {
        &raw_u[13..]
    } else { raw_u };
    let user = stripped.trim().trim_start_matches('@');
    if user.is_empty() { return Err("ListenBrainz username is empty.".into()); }
    let clamped_count = count.clamp(1, 100);
    let url = format!("{BASE_URL}/user/{}/listens?count={clamped_count}", crate::lyrics::percent_encode_path_segment(user));
    let resp = client.get(&url).timeout(std::time::Duration::from_secs(14))
        .header("User-Agent", "Cadence/1.0 (ListenBrainz reader)")
        .header("Accept", "application/json")
        .send().await.map_err(|e| format!("ListenBrainz request failed: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("ListenBrainz HTTP {}", resp.status().as_u16()));
    }
    let body: Value = resp.json().await.map_err(|e| format!("Invalid ListenBrainz JSON: {e}"))?;
    let listens = body.pointer("/payload/listens").and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[]);

    Ok(listens.iter().map(|item| {
        let meta = item.get("track_metadata").unwrap_or(&Value::Null);
        let extra = meta.get("additional_info").unwrap_or(&Value::Null);
        let title = meta.get("track_name").and_then(Value::as_str).unwrap_or("Unknown").to_string();
        let artist = meta.get("artist_name").and_then(Value::as_str).unwrap_or("Unknown artist").to_string();
        let mut h: u64 = 0xcbf29ce484222325;
        for b in artist.bytes().map(|c| c.to_ascii_lowercase()).chain(std::iter::once(0))
            .chain(title.bytes().map(|c| c.to_ascii_lowercase()))
        {
            h = (h ^ b as u64).wrapping_mul(0x100000001b3);
        }
        let listened_at = item.get("listened_at").and_then(Value::as_i64);
        let id = match listened_at {
            Some(ts) => format!("lb-{user}-{h:016x}-{ts}"),
            None => format!("lb-{user}-{h:016x}"),
        };
        Track {
            id,
            source_id: format!("{title} {artist}"),
            title,
            artist,
            album: meta.get("release_name").and_then(Value::as_str).unwrap_or("").into(),
            duration_ms: extra.get("duration_ms").and_then(Value::as_u64)
                .or_else(|| extra.get("duration").and_then(Value::as_u64).map(|s| s.saturating_mul(1000)))
                .unwrap_or(0),
            artwork_url: String::new(),
            provider: ProviderKind::ListenBrainz,
            external_url: String::new(),
            played_at: listened_at.map(unix_secs_to_iso8601),
            platform: extra.get("music_service").and_then(Value::as_str).map(String::from),
        }
    }).collect())
}
