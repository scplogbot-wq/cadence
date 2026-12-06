use reqwest::Client;
use serde_json::Value;

use crate::models::LyricsData;

fn clean_title(raw: &str) -> String {
    let mut s = raw.trim().to_string();
    for marker in [
        "(Official",
        "[Official",
        "(Lyrics",
        "[Lyrics",
        "(Audio",
        "[Audio",
        "(Music Video",
        "[Music Video",
        "(feat.",
        "(ft.",
    ] {
        if let Some(idx) = s.to_lowercase().find(&marker.to_lowercase()) {
            s.truncate(idx);
        }
    }
    s.trim().to_string()
}

pub async fn fetch_lyrics(
    client: &Client,
    title: &str,
    artist: &str,
    album: Option<&str>,
    duration_ms: Option<u64>,
) -> Result<LyricsData, String> {
    let clean_t = clean_title(title);
    let primary_artist = artist.split(',').next().unwrap_or(artist).trim();
    let enc_t: String = url::form_urlencoded::byte_serialize(clean_t.as_bytes()).collect();
    let enc_a: String = url::form_urlencoded::byte_serialize(primary_artist.as_bytes()).collect();

    let mut url = format!("https://lrclib.net/api/get?artist_name={enc_a}&track_name={enc_t}");
    if let Some(alb) = album {
        if !alb.trim().is_empty() {
            let enc_alb: String =
                url::form_urlencoded::byte_serialize(alb.trim().as_bytes()).collect();
            url.push_str(&format!("&album_name={enc_alb}"));
        }
    }
    if let Some(dur) = duration_ms {
        if dur > 10_000 {
            url.push_str(&format!("&duration={}", dur / 1000));
        }
    }

    if let Ok(resp) = client
        .get(&url)
        .header("User-Agent", "Cadence/1.0 (https://cadence.app)")
        .send()
        .await
    {
        if resp.status().is_success() {
            if let Ok(val) = resp.json::<Value>().await {
                return Ok(parse_lrclib_item(&val));
            }
        }
    }

    // Fallback fuzzy search on LRCLIB
    let q = format!("{clean_t} {primary_artist}");
    let enc_q: String = url::form_urlencoded::byte_serialize(q.trim().as_bytes()).collect();
    let search_url = format!("https://lrclib.net/api/search?q={enc_q}");
    let resp = client
        .get(&search_url)
        .header("User-Agent", "Cadence/1.0 (https://cadence.app)")
        .send()
        .await
        .map_err(|e| format!("Lyrics lookup failed: {e}"))?;

    if !resp.status().is_success() {
        return Err("No lyrics found for this track.".into());
    }

    let arr: Vec<Value> = resp
        .json()
        .await
        .map_err(|e| format!("Lyrics JSON error: {e}"))?;
    let best = arr
        .iter()
        .find(|item| {
            item.get("syncedLyrics")
                .and_then(|v| v.as_str())
                .map(|s| !s.trim().is_empty())
                .unwrap_or(false)
        })
        .or_else(|| arr.first())
        .ok_or_else(|| "No lyrics found for this track.".to_string())?;

    Ok(parse_lrclib_item(best))
}

fn parse_lrclib_item(val: &Value) -> LyricsData {
    let synced = val
        .get("syncedLyrics")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let plain = val
        .get("plainLyrics")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let instrumental = val
        .get("instrumental")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    LyricsData {
        synced_lyrics: synced,
        plain_lyrics: plain,
        instrumental,
        source: "LRCLIB".into(),
    }
}
