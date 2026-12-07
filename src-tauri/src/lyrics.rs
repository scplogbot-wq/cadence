use reqwest::Client;
use serde_json::Value;

use crate::models::LyricsData;

pub(crate) fn clean_title(raw: &str) -> String {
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
        // ASCII-only lowercasing preserves byte length and UTF-8 char boundaries
        if let Some(idx) = s.to_ascii_lowercase().find(&marker.to_ascii_lowercase()) {
            s.truncate(idx);
        }
    }
    s.trim().to_string()
}

pub(crate) fn primary_artist_name(artist: &str) -> String {
    let mut s = artist.trim().to_string();
    for sep in [",", " & ", " feat.", " ft.", " feat ", " ft ", " x "] {
        if let Some(idx) = s.to_ascii_lowercase().find(sep) {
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
    let primary_artist = primary_artist_name(artist);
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
        .header("User-Agent", "Cadence/2.0 (https://cadence.app)")
        .send()
        .await
    {
        if resp.status().is_success() {
            if let Ok(val) = resp.json::<Value>().await {
                let parsed = parse_lrclib_item(&val);
                if parsed.synced_lyrics.is_some() || parsed.plain_lyrics.is_some() || parsed.instrumental {
                    return Ok(parsed);
                }
            }
        }
    }

    // Fallback fuzzy search on LRCLIB (preferring matching artist + synced lyrics, skipping remixes)
    let q = format!("{clean_t} {primary_artist}");
    let enc_q: String = url::form_urlencoded::byte_serialize(q.trim().as_bytes()).collect();
    let search_url = format!("https://lrclib.net/api/search?q={enc_q}");
    let resp = client
        .get(&search_url)
        .header("User-Agent", "Cadence/2.0 (https://cadence.app)")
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

    let artist_low = primary_artist.to_ascii_lowercase();
    let has_synced = |item: &&Value| {
        item.get("syncedLyrics")
            .and_then(|v| v.as_str())
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false)
    };
    let matches_artist = |item: &&Value| {
        let a = item
            .get("artistName")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        let t = item
            .get("trackName")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        !t.contains("remix") && !artist_low.is_empty() && (a.contains(&artist_low) || artist_low.contains(&a))
    };

    let best = arr
        .iter()
        .find(|item| matches_artist(item) && has_synced(item))
        .or_else(|| arr.iter().find(|item| matches_artist(item)))
        .or_else(|| arr.iter().find(has_synced))
        .or_else(|| arr.first());

    if let Some(hit) = best {
        let parsed = parse_lrclib_item(hit);
        if parsed.synced_lyrics.is_some() || parsed.plain_lyrics.is_some() || parsed.instrumental {
            return Ok(parsed);
        }
    }

    // Step 3: Title-only fallback for worship/traditional covers indexed under another vocalist
    // Strictly requires normalized title match so unrelated titles are never returned.
    let enc_title_only: String = url::form_urlencoded::byte_serialize(clean_t.as_bytes()).collect();
    let title_url = format!("https://lrclib.net/api/search?q={enc_title_only}");
    if let Ok(t_resp) = client
        .get(&title_url)
        .header("User-Agent", "Cadence/2.0 (https://cadence.app)")
        .send()
        .await
    {
        if t_resp.status().is_success() {
            if let Ok(t_arr) = t_resp.json::<Vec<Value>>().await {
                let norm_target = clean_t.to_ascii_lowercase();
                let title_matches = |item: &&Value| {
                    let tn = item
                        .get("trackName")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_ascii_lowercase();
                    !tn.contains("remix") && (tn == norm_target || tn.contains(&norm_target))
                };
                if let Some(hit) = t_arr
                    .iter()
                    .find(|item| title_matches(item) && has_synced(item))
                    .or_else(|| t_arr.iter().find(title_matches))
                {
                    return Ok(parse_lrclib_item(hit));
                }
            }
        }
    }

    Err("No lyrics found for this track.".to_string())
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
