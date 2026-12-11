use regex::Regex;
use reqwest::Client;
use serde_json::Value;
use std::sync::LazyLock;

use crate::models::{ImportedPlaylist, LinkedAccounts, ProviderKind, Track};

const UA_WEB: &str =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36";

static SPOTIFY_URL_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?:open\.spotify\.com/(?:intl-[a-z-]+/)?(?:embed/|user/[^/\s]+/)?|spotify:)(playlist|album|track)[/:]([A-Za-z0-9]{22})")
        .expect("spotify url regex")
});
static NEXT_DATA_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"<script id="__NEXT_DATA__" type="application/json">([\s\S]*?)</script>"#)
        .expect("next data regex")
});

pub fn parse_spotify_url(input: &str) -> Option<(String, String)> {
    let cap = SPOTIFY_URL_RE.captures(input.trim())?;
    Some((cap[1].to_string(), cap[2].to_string()))
}

fn clean_artist_subtitle(raw: &str) -> String {
    raw.replace('\u{00a0}', " ")
        .split(',')
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(", ")
}

async fn import_via_api_token(
    client: &Client,
    kind: &str,
    id: &str,
    token: &str,
) -> Result<ImportedPlaylist, String> {
    let bearer = if token.to_lowercase().starts_with("bearer ") {
        token.to_string()
    } else {
        format!("Bearer {token}")
    };

    if kind == "playlist" {
        let meta_url = format!("https://api.spotify.com/v1/playlists/{id}?fields=name,images,tracks(items(track(id,name,duration_ms,artists(name),album(name,images))),next)");
        let resp = client
            .get(&meta_url)
            .timeout(std::time::Duration::from_secs(14))
            .header("Authorization", &bearer)
            .header("User-Agent", UA_WEB)
            .send()
            .await
            .map_err(|e| format!("Spotify API error: {e}"))?;
        if !resp.status().is_success() {
            return Err(format!("Spotify API HTTP {}", resp.status().as_u16()));
        }
        let body: Value = resp
            .json()
            .await
            .map_err(|e| format!("Spotify JSON error: {e}"))?;

        let name = body
            .get("name")
            .and_then(|v| v.as_str())
            .unwrap_or("Spotify Playlist")
            .to_string();
        let art = body
            .pointer("/images/0/url")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();

        let mut tracks = Vec::new();
        let mut next_page = body.pointer("/tracks").cloned();
        let mut pages = 0;

        while let Some(page) = next_page {
            if let Some(items) = page.get("items").and_then(|v| v.as_array()) {
                for row in items {
                    let next_idx = tracks.len();
                    if let Some(t) = row.get("track").and_then(|tr| parse_api_track(tr, "", next_idx)) {
                        tracks.push(t);
                    }
                }
            }
            pages += 1;
            if pages >= 5 || tracks.len() >= 400 {
                break;
            }
            if let Some(next_url) = page.get("next").and_then(|v| v.as_str()) {
                match client
                    .get(next_url)
                    .timeout(std::time::Duration::from_secs(14))
                    .header("Authorization", &bearer)
                    .header("User-Agent", UA_WEB)
                    .send()
                    .await
                {
                    Ok(r) if r.status().is_success() => {
                        next_page = r.json::<Value>().await.ok();
                    }
                    _ => break,
                }
            } else {
                break;
            }
        }

        if !tracks.is_empty() {
            return Ok(ImportedPlaylist {
                name,
                source: "Spotify".into(),
                artwork_url: art,
                tracks,
            });
        }
    } else if kind == "album" {
        let meta_url = format!("https://api.spotify.com/v1/albums/{id}");
        let resp = client
            .get(&meta_url)
            .timeout(std::time::Duration::from_secs(14))
            .header("Authorization", &bearer)
            .header("User-Agent", UA_WEB)
            .send()
            .await
            .map_err(|e| format!("Spotify API error: {e}"))?;
        if !resp.status().is_success() {
            return Err(format!("Spotify API HTTP {}", resp.status().as_u16()));
        }
        let body: Value = resp
            .json()
            .await
            .map_err(|e| format!("Spotify JSON error: {e}"))?;
        let name = body
            .get("name")
            .and_then(|v| v.as_str())
            .unwrap_or("Spotify Album")
            .to_string();
        let art = body
            .pointer("/images/0/url")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let mut tracks = Vec::new();
        if let Some(items) = body.pointer("/tracks/items").and_then(|v| v.as_array()) {
            for tr in items {
                let idx = tracks.len();
                if let Some(mut t) = parse_api_track(tr, &art, idx) {
                    if t.album.is_empty() {
                        t.album = name.clone();
                    }
                    tracks.push(t);
                }
            }
        }
        let mut next_page = body
            .pointer("/tracks/next")
            .and_then(|v| v.as_str())
            .map(str::to_string);
        let mut page_count = 0usize;
        while let Some(next_url) = next_page.take() {
            if page_count >= 5 || tracks.len() >= 300 {
                break;
            }
            if !next_url.starts_with("https://api.spotify.com/") {
                break;
            }
            page_count += 1;
            let Ok(page_resp) = client
                .get(&next_url)
                .timeout(std::time::Duration::from_secs(14))
                .header("Authorization", &bearer)
                .header("User-Agent", UA_WEB)
                .send()
                .await
            else {
                break;
            };
            if !page_resp.status().is_success() {
                break;
            }
            let Ok(page_body) = page_resp.json::<Value>().await else {
                break;
            };
            if let Some(items) = page_body.get("items").and_then(|v| v.as_array()) {
                for tr in items {
                    let idx = tracks.len();
                    if let Some(mut t) = parse_api_track(tr, &art, idx) {
                        if t.album.is_empty() {
                            t.album = name.clone();
                        }
                        tracks.push(t);
                    }
                }
            }
            next_page = page_body
                .get("next")
                .and_then(|v| v.as_str())
                .map(str::to_string);
        }
        if !tracks.is_empty() {
            return Ok(ImportedPlaylist {
                name,
                source: "Spotify".into(),
                artwork_url: art,
                tracks,
            });
        }
    } else if kind == "track" {
        let meta_url = format!("https://api.spotify.com/v1/tracks/{id}");
        let resp = client
            .get(&meta_url)
            .timeout(std::time::Duration::from_secs(14))
            .header("Authorization", &bearer)
            .header("User-Agent", UA_WEB)
            .send()
            .await
            .map_err(|e| format!("Spotify API error: {e}"))?;
        if !resp.status().is_success() {
            return Err(format!("Spotify API HTTP {}", resp.status().as_u16()));
        }
        let body: Value = resp
            .json()
            .await
            .map_err(|e| format!("Spotify JSON error: {e}"))?;
        if let Some(t) = parse_api_track(&body, "", 0) {
            return Ok(ImportedPlaylist {
                name: t.title.clone(),
                source: "Spotify".into(),
                artwork_url: t.artwork_url.clone(),
                tracks: vec![t],
            });
        }
    }

    Err("Spotify API fallback required".into())
}

fn parse_api_track(tr: &Value, fallback_art: &str, fallback_idx: usize) -> Option<Track> {
    let tid = tr.get("id").and_then(|v| v.as_str()).unwrap_or("");
    let title = tr.get("name").and_then(|v| v.as_str())?.trim().to_string();
    if title.is_empty() {
        return None;
    }
    let artist = tr
        .get("artists")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|a| a.get("name").and_then(|n| n.as_str()))
                .collect::<Vec<_>>()
                .join(", ")
        })
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "Unknown artist".into());
    let album = tr
        .pointer("/album/name")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let art = tr
        .pointer("/album/images/0/url")
        .and_then(|v| v.as_str())
        .unwrap_or(fallback_art)
        .to_string();
    let duration_ms = tr.get("duration_ms").and_then(|v| v.as_u64()).unwrap_or(0);

    let track_id = if tid.is_empty() {
        let slug: String = title
            .chars()
            .filter(|c| c.is_alphanumeric())
            .take(24)
            .collect();
        format!("sp-idx-{fallback_idx}-{slug}")
    } else {
        format!("sp-{tid}")
    };

    Some(Track {
        id: track_id,
        title: title.clone(),
        artist: artist.clone(),
        album,
        duration_ms,
        artwork_url: art,
        provider: ProviderKind::Spotify,
        source_id: format!("{title} {artist}"),
        external_url: if tid.is_empty() {
            String::new()
        } else {
            format!("https://open.spotify.com/track/{tid}")
        },
        played_at: None,
        platform: Some("SPOTIFY".into()),
    })
}

pub async fn import_spotify_url(
    client: &Client,
    raw_url: &str,
    accounts: &LinkedAccounts,
) -> Result<ImportedPlaylist, String> {
    let (kind, id) = parse_spotify_url(raw_url)
        .ok_or_else(|| "Not a valid Spotify playlist, album, or track URL".to_string())?;

    // If user linked a Spotify OAuth token, prefer the official paginated API (>100 tracks!)
    if !accounts.spotify_token.trim().is_empty() {
        if let Ok(pl) =
            import_via_api_token(client, &kind, &id, accounts.spotify_token.trim()).await
        {
            return Ok(pl);
        }
    }

    // Zero-auth Spotify embed scraper (works for public playlists, albums, and tracks!)
    let embed_url = format!("https://open.spotify.com/embed/{kind}/{id}");
    let resp = client
        .get(&embed_url)
        .timeout(std::time::Duration::from_secs(14))
        .header("User-Agent", UA_WEB)
        .header("Accept", "text/html,application/xhtml+xml")
        .send()
        .await
        .map_err(|e| format!("Spotify embed fetch failed: {e}"))?;

    if !resp.status().is_success() {
        return Err(format!(
            "Spotify returned HTTP {} — make sure the playlist/album is Public.",
            resp.status().as_u16()
        ));
    }

    let html = resp
        .text()
        .await
        .map_err(|e| format!("Spotify HTML error: {e}"))?;

    let cap = NEXT_DATA_RE
        .captures(&html)
        .ok_or_else(|| "Could not locate Spotify embed payload — playlist may be private.".to_string())?;

    let data: Value = serde_json::from_str(&cap[1])
        .map_err(|e| format!("Invalid Spotify JSON payload: {e}"))?;

    let entity = data
        .pointer("/props/pageProps/state/data/entity")
        .ok_or_else(|| "Spotify embed contained no entity data.".to_string())?;

    let name = entity
        .get("name")
        .or_else(|| entity.get("title"))
        .and_then(|v| v.as_str())
        .unwrap_or("Spotify Import")
        .to_string();

    let cover_art = entity
        .pointer("/coverArt/sources/0/url")
        .or_else(|| entity.pointer("/visualIdentity/image/0/url"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();

    let mut tracks = Vec::new();

    if kind == "track" {
        let artists = entity
            .get("artists")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|a| a.get("name").and_then(|n| n.as_str()))
                    .collect::<Vec<_>>()
                    .join(", ")
            })
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| {
                clean_artist_subtitle(
                    entity
                        .get("subtitle")
                        .and_then(|v| v.as_str())
                        .unwrap_or("Unknown artist"),
                )
            });
        let dur = entity.get("duration").and_then(|v| v.as_u64()).unwrap_or(0);
        tracks.push(Track {
            id: format!("sp-{id}"),
            title: name.clone(),
            artist: artists.clone(),
            album: String::new(),
            duration_ms: dur,
            artwork_url: cover_art.clone(),
            provider: ProviderKind::Spotify,
            source_id: format!("{name} {artists}"),
            external_url: format!("https://open.spotify.com/track/{id}"),
            played_at: None,
            platform: Some("SPOTIFY".into()),
        });
    } else if let Some(list) = entity.get("trackList").and_then(|v| v.as_array()) {
        for (idx, item) in list.iter().enumerate() {
            let title = item
                .get("title")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            if title.is_empty() {
                continue;
            }
            let artist = clean_artist_subtitle(
                item.get("subtitle")
                    .and_then(|v| v.as_str())
                    .unwrap_or("Unknown artist"),
            );
            let dur = item.get("duration").and_then(|v| v.as_u64()).unwrap_or(0);
            let uri = item.get("uri").and_then(|v| v.as_str()).unwrap_or("");
            let tid = uri.rsplit(':').next().unwrap_or("");
            let ext_url = if !tid.is_empty() && uri.contains("track") {
                format!("https://open.spotify.com/track/{tid}")
            } else {
                String::new()
            };

            tracks.push(Track {
                id: format!(
                    "sp-{}-{}",
                    if tid.is_empty() { id.as_str() } else { tid },
                    idx
                ),
                title: title.clone(),
                artist: artist.clone(),
                album: if kind == "album" {
                    name.clone()
                } else {
                    String::new()
                },
                duration_ms: dur,
                artwork_url: cover_art.clone(),
                provider: ProviderKind::Spotify,
                source_id: format!("{title} {artist}"),
                external_url: ext_url,
                played_at: None,
                platform: Some("SPOTIFY".into()),
            });
        }
    }

    if tracks.is_empty() {
        return Err("Spotify embed returned 0 tracks — ensure the link is public.".into());
    }

    Ok(ImportedPlaylist {
        name,
        source: "Spotify".into(),
        artwork_url: cover_art,
        tracks,
    })
}

pub async fn fetch_user_playlists(
    client: &Client,
    token: &str,
) -> Result<Vec<ImportedPlaylist>, String> {
    let clean = token.trim();
    if clean.is_empty() {
        return Err("Paste a Spotify access token to load your personal Spotify playlists.".into());
    }
    let bearer = if clean.to_lowercase().starts_with("bearer ") {
        clean.to_string()
    } else {
        format!("Bearer {clean}")
    };

    let resp = client
        .get("https://api.spotify.com/v1/me/playlists?limit=25")
        .timeout(std::time::Duration::from_secs(14))
        .header("Authorization", &bearer)
        .header("User-Agent", UA_WEB)
        .send()
        .await
        .map_err(|e| format!("Spotify request failed: {e}"))?;

    if !resp.status().is_success() {
        return Err(format!(
            "Spotify rejected the token (HTTP {}). Refresh your Spotify token.",
            resp.status().as_u16()
        ));
    }

    let body: Value = resp
        .json()
        .await
        .map_err(|e| format!("Spotify JSON error: {e}"))?;
    let items = body
        .get("items")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();

    let mut out = Vec::new();
    for pl in items.into_iter().take(12) {
        let Some(pid) = pl.get("id").and_then(|v| v.as_str()) else {
            continue;
        };
        if let Ok(imported) = import_via_api_token(client, "playlist", pid, clean).await {
            out.push(imported);
        }
    }
    Ok(out)
}
