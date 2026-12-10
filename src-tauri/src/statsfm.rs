use reqwest::{header, Client, StatusCode};
use serde_json::Value;

use crate::models::{
    ProviderKind, StatsFmDashboard, StatsFmProfile, StatsFmRecentItem, StatsFmSummary,
    StatsFmTopAlbum, StatsFmTopArtist, StatsFmTopTrack, Track,
};

const API_BASE: &str = "https://api.stats.fm/api/v1";

pub fn normalize_handle(raw: &str) -> String {
    let mut s = raw.trim().trim_end_matches('/').to_string();
    if let Some(pos) = s.to_ascii_lowercase().find("stats.fm/") {
        s = s[pos + "stats.fm/".len()..].to_string();
    }
    if s.len() >= 5 && s[..5].eq_ignore_ascii_case("user/") {
        s = s[5..].to_string();
    }
    if let Some((first, _)) = s.split_once('?') {
        s = first.to_string();
    }
    if let Some((first, _)) = s.split_once('#') {
        s = first.to_string();
    }
    if let Some((first, _)) = s.split_once('/') {
        s = first.to_string();
    }
    s.trim_start_matches('@').trim().to_string()
}

fn enc_segment(seg: &str) -> String {
    url::form_urlencoded::byte_serialize(seg.as_bytes()).collect()
}

async fn api_get_timeout(
    client: &Client,
    path: &str,
    token: Option<&str>,
    timeout_secs: u64,
) -> Result<Value, (u16, String)> {
    let url = format!("{API_BASE}{path}");
    let mut req = client
        .get(&url)
        .timeout(std::time::Duration::from_secs(timeout_secs))
        .header(header::ACCEPT, "application/json")
        .header(header::USER_AGENT, "Cadence/1.0");

    if let Some(tok) = token {
        let clean = tok.trim();
        if !clean.is_empty() {
            let bearer = if clean.to_lowercase().starts_with("bearer ") {
                clean.to_string()
            } else {
                format!("Bearer {clean}")
            };
            req = req.header(header::AUTHORIZATION, bearer);
        }
    }

    let res = req.send().await.map_err(|e| (0, format!("Request error: {e}")))?;
    let status = res.status();
    if !status.is_success() {
        let code = status.as_u16();
        let text = res.text().await.unwrap_or_default();
        return Err((code, format!("stats.fm HTTP {code}: {}", &text.chars().take(180).collect::<String>())));
    }

    res.json::<Value>()
        .await
        .map_err(|e| (0, format!("Invalid stats.fm JSON: {e}")))
}

async fn api_get(client: &Client, path: &str, token: Option<&str>) -> Result<Value, (u16, String)> {
    api_get_timeout(client, path, token, 15).await
}

fn parse_track_node(node: &Value, id_prefix: &str, played_at: Option<String>, platform: Option<String>) -> Track {
    let id_num = node.get("id").and_then(|v| v.as_u64()).unwrap_or(0);
    let title = node
        .get("name")
        .and_then(|v| v.as_str())
        .unwrap_or("Unknown")
        .to_string();

    let artists: Vec<String> = node
        .get("artists")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|a| a.get("name").and_then(|n| n.as_str()).map(String::from))
                .collect()
        })
        .unwrap_or_default();
    let artist = if artists.is_empty() {
        "Unknown artist".to_string()
    } else {
        artists.join(", ")
    };

    let first_album = node
        .get("albums")
        .and_then(|v| v.as_array())
        .and_then(|a| a.first());

    let album = first_album
        .and_then(|a| a.get("name"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();

    let artwork_url = first_album
        .and_then(|a| a.get("image"))
        .and_then(|v| v.as_str())
        .or_else(|| {
            node.get("artists")
                .and_then(|v| v.as_array())
                .and_then(|a| a.first())
                .and_then(|a| a.get("image"))
                .and_then(|v| v.as_str())
        })
        .unwrap_or("")
        .to_string();

    let duration_ms = node.get("durationMs").and_then(|v| v.as_u64()).unwrap_or(0);

    Track {
        id: format!("{id_prefix}-{id_num}"),
        title,
        artist,
        album,
        duration_ms,
        artwork_url,
        provider: ProviderKind::StatsFm,
        source_id: id_num.to_string(),
        external_url: if id_num > 0 {
            format!("https://stats.fm/track/{id_num}")
        } else {
            String::new()
        },
        played_at,
        platform,
    }
}

pub async fn fetch_global_charts(client: &Client, limit: usize) -> Result<Vec<Track>, String> {
    let val = api_get(client, &format!("/charts/top/tracks?limit={limit}"), None)
        .await
        .map_err(|(_, msg)| msg)?;

    let items = val
        .get("items")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();

    Ok(items
        .iter()
        .filter_map(|row| row.get("track").map(|t| parse_track_node(t, "sfm-chart", None, None)))
        .take(limit)
        .collect())
}

pub async fn fetch_dashboard(
    client: &Client,
    raw_handle: &str,
    range: &str,
    token: Option<&str>,
) -> Result<StatsFmDashboard, String> {
    let handle = normalize_handle(raw_handle);
    if handle.is_empty() {
        return Err("Please enter a valid stats.fm username or profile URL.".into());
    }

    let enc_handle = enc_segment(&handle);
    let profile_val = api_get(client, &format!("/users/{enc_handle}"), token)
        .await
        .map_err(|(code, msg)| {
            if code == StatusCode::NOT_FOUND.as_u16() {
                format!("No stats.fm user found for '{handle}'.")
            } else {
                msg
            }
        })?;

    let user_item = profile_val.get("item").unwrap_or(&Value::Null);
    if user_item.is_null() {
        return Err(format!("No stats.fm user found for '{handle}'."));
    }
    let uid = user_item
        .get("id")
        .and_then(|v| v.as_str())
        .unwrap_or(&handle)
        .to_string();
    let enc_uid = enc_segment(&uid);
    let custom_id = user_item
        .get("customId")
        .and_then(|v| v.as_str())
        .unwrap_or(&uid)
        .to_string();

    let profile = StatsFmProfile {
        id: uid.clone(),
        custom_id: custom_id.clone(),
        display_name: user_item
            .get("displayName")
            .and_then(|v| v.as_str())
            .unwrap_or(&custom_id)
            .to_string(),
        image: user_item.get("image").and_then(|v| v.as_str()).map(String::from),
        is_plus: user_item.get("isPlus").and_then(|v| v.as_bool()).unwrap_or(false),
        bio: user_item
            .pointer("/profile/bio")
            .and_then(|v| v.as_str())
            .map(String::from),
        privacy_summary: None,
    };

    let valid_range = match range {
        "today" | "weeks" | "months" | "lifetime" => range,
        _ => "weeks",
    };

    let cur_path = format!("/users/{enc_uid}/streams/current");
    let stats_path = format!("/users/{enc_uid}/streams/stats?range={valid_range}");
    let recent_path = format!("/users/{enc_uid}/streams/recent?limit=30");
    let tt_path = format!("/users/{enc_uid}/top/tracks?range={valid_range}&limit=30");
    let ta_path = format!("/users/{enc_uid}/top/artists?range={valid_range}&limit=20");
    let tal_path = format!("/users/{enc_uid}/top/albums?range={valid_range}&limit=20");

    let (cur_res, stats_res, recent_res, tt_res, ta_res, tal_res) = tokio::join!(
        api_get_timeout(client, &cur_path, token, 4),
        api_get(client, &stats_path, token),
        api_get(client, &recent_path, token),
        api_get(client, &tt_path, token),
        api_get(client, &ta_path, token),
        api_get(client, &tal_path, token)
    );

    let mut warnings = Vec::new();

    let currently_playing = match cur_res {
        Ok(val) => val
            .pointer("/item/track")
            .map(|t| {
                let plat = val
                    .pointer("/item/platform")
                    .and_then(|v| v.as_str())
                    .map(String::from);
                parse_track_node(t, "sfm-live", None, plat)
            }),
        Err((403, _)) => None,
        Err(_) => None,
    };

    let summary = match stats_res {
        Ok(val) => {
            let items = val.get("items").unwrap_or(&Value::Null);
            let count = items.get("count").and_then(|v| v.as_u64()).unwrap_or(0);
            let duration_ms = items.get("durationMs").and_then(|v| v.as_u64()).unwrap_or(0);
            let avg_track_ms = if count > 0 { duration_ms / count } else { 0 };
            StatsFmSummary {
                count,
                duration_ms,
                avg_track_ms,
                range: valid_range.to_string(),
                privacy_restricted: false,
            }
        }
        Err((403, _)) => {
            warnings.push("Stream stats are private on this stats.fm profile".into());
            StatsFmSummary {
                count: 0,
                duration_ms: 0,
                avg_track_ms: 0,
                range: valid_range.to_string(),
                privacy_restricted: true,
            }
        }
        Err((_, _)) => StatsFmSummary {
            count: 0,
            duration_ms: 0,
            avg_track_ms: 0,
            range: valid_range.to_string(),
            privacy_restricted: false,
        },
    };

    let recent = match recent_res {
        Ok(val) => val
            .get("items")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|item| {
                        let t = item.get("track")?;
                        let end_time = item
                            .get("endTime")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string();
                        let platform = item
                            .get("platform")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string();
                        let track = parse_track_node(
                            t,
                            "sfm-recent",
                            Some(end_time.clone()),
                            if platform.is_empty() {
                                None
                            } else {
                                Some(platform.clone())
                            },
                        );
                        Some(StatsFmRecentItem {
                            end_time,
                            platform,
                            track,
                        })
                    })
                    .take(30)
                    .collect()
            })
            .unwrap_or_default(),
        Err((403, _)) => {
            warnings.push("Recent streams are set to private".into());
            Vec::new()
        }
        Err(_) => Vec::new(),
    };

    let top_tracks = match tt_res {
        Ok(val) => val
            .get("items")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|item| {
                        let t = item.get("track")?;
                        Some(StatsFmTopTrack {
                            position: item.get("position").and_then(|v| v.as_u64()).unwrap_or(0) as u32,
                            streams: item.get("streams").and_then(|v| v.as_u64()).unwrap_or(0),
                            played_ms: item.get("playedMs").and_then(|v| v.as_u64()).unwrap_or(0),
                            track: parse_track_node(t, "sfm-top", None, None),
                        })
                    })
                    .take(30)
                    .collect()
            })
            .unwrap_or_default(),
        Err((403, _)) => {
            warnings.push("Top tracks are set to private".into());
            Vec::new()
        }
        Err(_) => Vec::new(),
    };

    let top_artists = match ta_res {
        Ok(val) => val
            .get("items")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|item| {
                        let a = item.get("artist")?;
                        Some(StatsFmTopArtist {
                            position: item.get("position").and_then(|v| v.as_u64()).unwrap_or(0) as u32,
                            streams: item.get("streams").and_then(|v| v.as_u64()).unwrap_or(0),
                            played_ms: item.get("playedMs").and_then(|v| v.as_u64()).unwrap_or(0),
                            name: a.get("name").and_then(|v| v.as_str()).unwrap_or("Artist").to_string(),
                            image: a.get("image").and_then(|v| v.as_str()).map(String::from),
                            genres: a
                                .get("genres")
                                .and_then(|g| g.as_array())
                                .map(|gs| gs.iter().filter_map(|x| x.as_str().map(String::from)).collect())
                                .unwrap_or_default(),
                        })
                    })
                    .take(20)
                    .collect()
            })
            .unwrap_or_default(),
        Err(_) => Vec::new(),
    };

    let top_albums = match tal_res {
        Ok(val) => val
            .get("items")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|item| {
                        let al = item.get("album")?;
                        let artist = al
                            .get("artists")
                            .and_then(|v| v.as_array())
                            .and_then(|a| a.first())
                            .and_then(|a| a.get("name"))
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string();
                        Some(StatsFmTopAlbum {
                            position: item.get("position").and_then(|v| v.as_u64()).unwrap_or(0) as u32,
                            streams: item.get("streams").and_then(|v| v.as_u64()).unwrap_or(0),
                            played_ms: item.get("playedMs").and_then(|v| v.as_u64()).unwrap_or(0),
                            name: al.get("name").and_then(|v| v.as_str()).unwrap_or("Album").to_string(),
                            artist,
                            image: al.get("image").and_then(|v| v.as_str()).map(String::from),
                        })
                    })
                    .take(20)
                    .collect()
            })
            .unwrap_or_default(),
        Err(_) => Vec::new(),
    };

    Ok(StatsFmDashboard {
        profile,
        currently_playing,
        summary,
        recent,
        top_tracks,
        top_artists,
        top_albums,
        warnings,
    })
}
