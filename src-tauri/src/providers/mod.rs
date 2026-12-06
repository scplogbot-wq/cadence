pub mod archive;
pub mod audius;
pub mod deezer;
pub mod jamendo;
pub mod jiosaavn;
pub mod radiobrowser;
pub mod soundcloud;
pub mod spotify;
pub mod youtube;

use reqwest::Client;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::{Instant, SystemTime, UNIX_EPOCH};
use tokio::sync::RwLock;

use crate::listenbrainz;
use crate::models::{
    ImportedPlaylist, LinkedAccounts, ProviderHealth, ProviderKind, ResolvedStream, Track,
};

const STREAM_TTL_SECS: u64 = 7_200; // 2 hours

pub type StreamCache = Arc<RwLock<HashMap<String, ResolvedStream>>>;

pub fn new_stream_cache() -> StreamCache {
    Arc::new(RwLock::new(HashMap::new()))
}

fn epoch_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn is_provider_enabled(accounts: &LinkedAccounts, id: &str) -> bool {
    !accounts
        .disabled_providers
        .iter()
        .any(|d| d.eq_ignore_ascii_case(id))
}

pub fn score_candidate(
    target_title: &str,
    target_artist: &str,
    target_duration_ms: u64,
    cand: &Track,
) -> i32 {
    let t_low = target_title.to_lowercase();
    let a_low = target_artist.to_lowercase();
    let c_title = cand.title.to_lowercase();
    let c_artist = cand.artist.to_lowercase();

    let mut score: i32 = 0;

    if c_title == t_low {
        score += 65;
    } else if c_title.contains(&t_low) || t_low.contains(&c_title) {
        score += 42;
    } else {
        let t_words: HashSet<&str> = t_low.split_whitespace().filter(|w| w.len() > 2).collect();
        let c_words: HashSet<&str> = c_title.split_whitespace().collect();
        let overlap = t_words.intersection(&c_words).count() as i32;
        score += overlap * 12;
    }

    let primary_artist = a_low.split(',').next().unwrap_or("").trim();
    if !primary_artist.is_empty()
        && (c_artist.contains(primary_artist) || c_title.contains(primary_artist))
    {
        score += 34;
    }

    if target_duration_ms > 0 && cand.duration_ms > 0 {
        let diff_ms = target_duration_ms.abs_diff(cand.duration_ms);
        if diff_ms <= 5_000 {
            score += 24;
        } else if diff_ms <= 15_000 {
            score += 14;
        } else if diff_ms > 90_000 {
            score -= 22;
        }
    }

    for noisy in [
        "karaoke",
        "live",
        "cover",
        "sped up",
        "slowed",
        "nightcore",
        "8d audio",
        "instrumental",
        "bass boosted",
    ] {
        if c_title.contains(noisy) && !t_low.contains(noisy) {
            score -= 45;
        }
    }

    score
}

pub async fn search(
    client: &Client,
    query: &str,
    provider_filter: Option<&str>,
    accounts: &LinkedAccounts,
) -> Result<Vec<Track>, String> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }

    // Legacy ListenBrainz prefix
    if let Some(rest) = trimmed
        .strip_prefix("listenbrainz:")
        .or_else(|| trimmed.strip_prefix("LISTENBRAINZ:"))
    {
        return listenbrainz::fetch_recent_listens(client, rest, 50).await;
    }

    // Direct Spotify, SoundCloud, Deezer, or YouTube URL
    if spotify::parse_spotify_url(trimmed).is_some() {
        return Ok(spotify::import_spotify_url(client, trimmed, accounts).await?.tracks);
    }
    if deezer::parse_deezer_url(trimmed).is_some() {
        return Ok(deezer::import_deezer_url(client, trimmed).await?.tracks);
    }
    if trimmed.contains("soundcloud.com/") {
        return Ok(soundcloud::import_playlist_url(client, trimmed, accounts).await?.tracks);
    }
    if youtube::extract_playlist_id(trimmed).is_some() || youtube::extract_video_id(trimmed).is_some() {
        return youtube::search_songs(client, trimmed, 50).await;
    }

    match provider_filter.unwrap_or("all") {
        "youtube" => youtube::search_songs(client, trimmed, 24).await,
        "soundcloud" => soundcloud::search(client, trimmed, 20, accounts).await,
        "jiosaavn" => jiosaavn::search(client, trimmed, 20).await,
        "audius" => audius::search(client, trimmed, 20).await,
        "deezer" => deezer::search(client, trimmed, 20).await,
        "radio" => radiobrowser::search(client, trimmed, 20).await,
        "archive" => archive::search(client, trimmed, 16).await,
        "jamendo" => {
            if accounts.jamendo_client_id.trim().is_empty() {
                return Err(
                    "Link a free Jamendo Client ID in Sources & Accounts to search Jamendo.".into(),
                );
            }
            jamendo::search(client, trimmed, 20, accounts).await
        }
        _ => {
            let (yt_res, sc_res, js_res, au_res, dz_res, jm_res) = tokio::join!(
                async {
                    if is_provider_enabled(accounts, "youtube") {
                        youtube::search_songs(client, trimmed, 14).await
                    } else {
                        Ok(Vec::new())
                    }
                },
                async {
                    if is_provider_enabled(accounts, "soundcloud") {
                        soundcloud::search(client, trimmed, 10, accounts).await
                    } else {
                        Ok(Vec::new())
                    }
                },
                async {
                    if is_provider_enabled(accounts, "jiosaavn") {
                        jiosaavn::search(client, trimmed, 8).await
                    } else {
                        Ok(Vec::new())
                    }
                },
                async {
                    if is_provider_enabled(accounts, "audius") {
                        audius::search(client, trimmed, 8).await
                    } else {
                        Ok(Vec::new())
                    }
                },
                async {
                    if is_provider_enabled(accounts, "deezer") {
                        deezer::search(client, trimmed, 6).await
                    } else {
                        Ok(Vec::new())
                    }
                },
                async {
                    if is_provider_enabled(accounts, "jamendo")
                        && !accounts.jamendo_client_id.trim().is_empty()
                    {
                        jamendo::search(client, trimmed, 6, accounts).await
                    } else {
                        Ok(Vec::new())
                    }
                }
            );

            let yt = yt_res.unwrap_or_default();
            let sc = sc_res.unwrap_or_default();
            let js = js_res.unwrap_or_default();
            let au = au_res.unwrap_or_default();
            let dz = dz_res.unwrap_or_default();
            let jm = jm_res.unwrap_or_default();

            let mut out = Vec::with_capacity(
                yt.len() + sc.len() + js.len() + au.len() + dz.len() + jm.len(),
            );
            // Lead with top 6 YouTube Music matches, then interleave SoundCloud, JioSaavn, Audius, Deezer, Jamendo
            out.extend(yt.iter().take(6).cloned());
            let mut idx = 0;
            loop {
                let mut added = false;
                for list in [
                    yt.get(6 + idx),
                    sc.get(idx),
                    js.get(idx),
                    au.get(idx),
                    dz.get(idx),
                    jm.get(idx),
                ] {
                    if let Some(item) = list {
                        out.push(item.clone());
                        added = true;
                    }
                }
                if !added {
                    break;
                }
                idx += 1;
            }

            if out.is_empty() {
                return Err(
                    "No tracks returned by any enabled provider. Check Sources & Accounts or your connection."
                        .into(),
                );
            }
            Ok(out)
        }
    }
}

pub async fn import_playlist_url(
    client: &Client,
    raw_url: &str,
    accounts: &LinkedAccounts,
) -> Result<ImportedPlaylist, String> {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() {
        return Err("Paste a Spotify, YouTube Music, SoundCloud, or Deezer link.".into());
    }

    if spotify::parse_spotify_url(trimmed).is_some() {
        return spotify::import_spotify_url(client, trimmed, accounts).await;
    }
    if trimmed.contains("soundcloud.com/") {
        return soundcloud::import_playlist_url(client, trimmed, accounts).await;
    }
    if deezer::parse_deezer_url(trimmed).is_some() {
        return deezer::import_deezer_url(client, trimmed).await;
    }
    if youtube::extract_playlist_id(trimmed).is_some() {
        return youtube::import_playlist(client, trimmed, 120).await;
    }
    if let Some(vid) = youtube::extract_video_id(trimmed) {
        let tracks = youtube::search_songs(client, &vid, 1).await?;
        if let Some(first) = tracks.first() {
            return Ok(ImportedPlaylist {
                name: first.title.clone(),
                source: "YouTube".into(),
                artwork_url: first.artwork_url.clone(),
                tracks,
            });
        }
    }

    Err("Unrecognized link — paste a Spotify playlist/album, YouTube Music playlist, SoundCloud set/profile, or Deezer playlist URL.".into())
}

async fn resolve_direct(
    client: &Client,
    track: &Track,
    accounts: &LinkedAccounts,
) -> Result<ResolvedStream, String> {
    match track.provider {
        ProviderKind::Youtube => {
            youtube::resolve_audio_stream(client, &track.source_id, accounts).await
        }
        ProviderKind::Soundcloud => {
            soundcloud::resolve_audio_stream(client, &track.source_id, accounts).await
        }
        ProviderKind::Audius => audius::resolve_audio_stream(client, &track.source_id).await,
        ProviderKind::Jiosaavn => {
            jiosaavn::resolve_audio_stream(client, &track.source_id).await
        }
        ProviderKind::Radio => {
            radiobrowser::resolve_audio_stream(client, &track.source_id).await
        }
        ProviderKind::Jamendo => jamendo::resolve_audio_stream(client, &track.source_id).await,
        ProviderKind::Archive => archive::resolve_audio_stream(client, &track.source_id).await,
        ProviderKind::Spotify
        | ProviderKind::Deezer
        | ProviderKind::StatsFm
        | ProviderKind::ListenBrainz => {
            Err("Catalog track requires cross-provider audio matching".into())
        }
    }
}

async fn resolve_via_provider(
    client: &Client,
    provider_id: &str,
    track: &Track,
    accounts: &LinkedAccounts,
) -> Result<ResolvedStream, String> {
    let query = format!("{} {}", track.title, track.artist).trim().to_string();

    match provider_id {
        "youtube" => {
            // Pass 1: YouTube Music song search
            let mut tried_ids = HashSet::new();
            if track.provider == ProviderKind::Youtube {
                tried_ids.insert(track.source_id.clone());
            }

            if let Ok(candidates) = youtube::search_songs(client, &query, 8).await {
                let mut ranked: Vec<(i32, Track)> = candidates
                    .into_iter()
                    .filter(|c| !tried_ids.contains(&c.source_id))
                    .map(|c| {
                        (
                            score_candidate(&track.title, &track.artist, track.duration_ms, &c),
                            c,
                        )
                    })
                    .collect();
                ranked.sort_by(|a, b| b.0.cmp(&a.0));
                for (_, cand) in ranked.into_iter().take(3) {
                    tried_ids.insert(cand.source_id.clone());
                    if let Ok(stream) =
                        youtube::resolve_audio_stream(client, &cand.source_id, accounts).await
                    {
                        return Ok(stream);
                    }
                }
            }

            // Pass 2: Standard YouTube video search ("<title> <artist> audio") — unlocks tracks where official topic video is age-gated or omits progressive itag=18!
            let audio_q = format!("{query} audio");
            if let Ok(candidates) = youtube::search_web_videos(client, &audio_q, 8).await {
                let mut ranked: Vec<(i32, Track)> = candidates
                    .into_iter()
                    .filter(|c| !tried_ids.contains(&c.source_id))
                    .map(|c| {
                        (
                            score_candidate(&track.title, &track.artist, track.duration_ms, &c),
                            c,
                        )
                    })
                    .collect();
                ranked.sort_by(|a, b| b.0.cmp(&a.0));
                for (_, cand) in ranked.into_iter().take(4) {
                    if let Ok(stream) =
                        youtube::resolve_audio_stream(client, &cand.source_id, accounts).await
                    {
                        return Ok(stream);
                    }
                }
            }
            Err("No unlocked YouTube stream matched".into())
        }
        "soundcloud" => {
            let candidates = soundcloud::search(client, &query, 8, accounts).await?;
            let mut ranked: Vec<(i32, Track)> = candidates
                .into_iter()
                .map(|c| {
                    (
                        score_candidate(&track.title, &track.artist, track.duration_ms, &c),
                        c,
                    )
                })
                .collect();
            ranked.sort_by(|a, b| b.0.cmp(&a.0));
            for (_, cand) in ranked.into_iter().take(4) {
                if let Ok(stream) =
                    soundcloud::resolve_audio_stream(client, &cand.source_id, accounts).await
                {
                    return Ok(stream);
                }
            }
            Err("No full SoundCloud stream matched".into())
        }
        "jiosaavn" => {
            let candidates = jiosaavn::search(client, &query, 6).await?;
            let mut ranked: Vec<(i32, Track)> = candidates
                .into_iter()
                .map(|c| {
                    (
                        score_candidate(&track.title, &track.artist, track.duration_ms, &c),
                        c,
                    )
                })
                .collect();
            ranked.sort_by(|a, b| b.0.cmp(&a.0));
            for (_, cand) in ranked.into_iter().take(2) {
                if let Ok(stream) = jiosaavn::resolve_audio_stream(client, &cand.source_id).await {
                    return Ok(stream);
                }
            }
            Err("No JioSaavn stream matched".into())
        }
        "audius" => {
            let candidates = audius::search(client, &query, 6).await?;
            let mut ranked: Vec<(i32, Track)> = candidates
                .into_iter()
                .map(|c| {
                    (
                        score_candidate(&track.title, &track.artist, track.duration_ms, &c),
                        c,
                    )
                })
                .collect();
            ranked.sort_by(|a, b| b.0.cmp(&a.0));
            for (_, cand) in ranked.into_iter().take(2) {
                if let Ok(stream) = audius::resolve_audio_stream(client, &cand.source_id).await {
                    return Ok(stream);
                }
            }
            Err("No Audius stream matched".into())
        }
        "jamendo" => {
            let candidates = jamendo::search(client, &query, 5, accounts).await?;
            if let Some(best) = candidates
                .into_iter()
                .max_by_key(|c| score_candidate(&track.title, &track.artist, track.duration_ms, c))
            {
                return jamendo::resolve_audio_stream(client, &best.source_id).await;
            }
            Err("No Jamendo stream matched".into())
        }
        "archive" => {
            let candidates = archive::search(client, &query, 4).await?;
            if let Some(best) = candidates
                .into_iter()
                .max_by_key(|c| score_candidate(&track.title, &track.artist, track.duration_ms, c))
            {
                return archive::resolve_audio_stream(client, &best.source_id).await;
            }
            Err("No Archive.org stream matched".into())
        }
        _ => Err(format!("Unsupported provider: {provider_id}")),
    }
}

pub async fn resolve_track_stream(
    client: &Client,
    track: &Track,
    cache: &StreamCache,
    accounts: &LinkedAccounts,
    force_refresh: bool,
    preferred_provider: Option<&str>,
) -> Result<ResolvedStream, String> {
    let pref_key = preferred_provider.unwrap_or("auto");
    let cache_key = format!("{:?}:{}:{pref_key}", track.provider, track.id);
    let now = epoch_now();

    if !force_refresh {
        if let Some(hit) = cache.read().await.get(&cache_key).cloned() {
            if now.saturating_sub(hit.cached_at_epoch) < STREAM_TTL_SECS {
                return Ok(hit);
            }
        }
    }

    // If user explicitly picked a provider from Source Switcher
    if let Some(pref) = preferred_provider {
        if !pref.is_empty() && pref != "auto" {
            let resolved = resolve_via_provider(client, pref, track, accounts).await?;
            cache.write().await.insert(cache_key, resolved.clone());
            return Ok(resolved);
        }
    }

    // Try direct playback on track's native provider first
    if let Ok(stream) = resolve_direct(client, track, accounts).await {
        cache.write().await.insert(cache_key, stream.clone());
        return Ok(stream);
    }

    // Cascade across user-configured provider order
    let order: Vec<String> = if accounts.provider_order.is_empty() {
        LinkedAccounts::default().provider_order
    } else {
        accounts.provider_order.clone()
    };

    let mut errors = Vec::new();
    for prov_id in &order {
        if !is_provider_enabled(accounts, prov_id) {
            continue;
        }
        if prov_id == "jamendo" && accounts.jamendo_client_id.trim().is_empty() {
            continue;
        }
        match resolve_via_provider(client, prov_id, track, accounts).await {
            Ok(stream) => {
                cache.write().await.insert(cache_key, stream.clone());
                return Ok(stream);
            }
            Err(e) => errors.push(format!("{prov_id}: {e}")),
        }
    }

    Err(format!(
        "No playable stream found for \"{}\" ({}). Open Sources & Accounts to link SoundCloud or try an alternate source.",
        track.title,
        errors.into_iter().take(3).collect::<Vec<_>>().join(" | ")
    ))
}

pub async fn find_alternate_sources(
    client: &Client,
    track: &Track,
    accounts: &LinkedAccounts,
) -> Result<Vec<Track>, String> {
    let query = format!("{} {}", track.title, track.artist).trim().to_string();
    let audio_q = format!("{query} audio");
    let (yt_m, yt_v, sc, js, au) = tokio::join!(
        youtube::search_songs(client, &query, 4),
        youtube::search_web_videos(client, &audio_q, 4),
        soundcloud::search(client, &query, 5, accounts),
        jiosaavn::search(client, &query, 4),
        audius::search(client, &query, 4),
    );

    let mut all = Vec::new();
    all.extend(yt_m.unwrap_or_default());
    all.extend(yt_v.unwrap_or_default());
    all.extend(sc.unwrap_or_default());
    all.extend(js.unwrap_or_default());
    all.extend(au.unwrap_or_default());

    let mut seen = HashSet::new();
    let mut ranked: Vec<(i32, Track)> = all
        .into_iter()
        .filter(|t| seen.insert(t.id.clone()))
        .map(|t| (score_candidate(&track.title, &track.artist, track.duration_ms, &t), t))
        .collect();
    ranked.sort_by(|a, b| b.0.cmp(&a.0));
    Ok(ranked.into_iter().take(16).map(|(_, t)| t).collect())
}

pub async fn check_providers_health(
    client: &Client,
    accounts: &LinkedAccounts,
) -> Vec<ProviderHealth> {
    let probe_yt = async {
        let t0 = Instant::now();
        match youtube::search_songs(client, "Daft Punk", 1).await {
            Ok(v) if !v.is_empty() => ProviderHealth {
                id: "youtube".into(),
                name: "YouTube Music".into(),
                ok: true,
                latency_ms: t0.elapsed().as_millis() as u64,
                detail: "Direct AAC + Up Next Auto-Radio active".into(),
            },
            Ok(_) => ProviderHealth {
                id: "youtube".into(),
                name: "YouTube Music".into(),
                ok: false,
                latency_ms: t0.elapsed().as_millis() as u64,
                detail: "Search returned empty".into(),
            },
            Err(e) => ProviderHealth {
                id: "youtube".into(),
                name: "YouTube Music".into(),
                ok: false,
                latency_ms: t0.elapsed().as_millis() as u64,
                detail: e,
            },
        }
    };

    let probe_sc = async {
        let t0 = Instant::now();
        match soundcloud::search(client, "HOME Resonance", 1, accounts).await {
            Ok(v) if !v.is_empty() => ProviderHealth {
                id: "soundcloud".into(),
                name: "SoundCloud".into(),
                ok: true,
                latency_ms: t0.elapsed().as_millis() as u64,
                detail: if accounts.soundcloud_handle.is_empty() {
                    "Full HLS streaming ready".into()
                } else {
                    format!("Linked: {}", accounts.soundcloud_handle)
                },
            },
            Ok(_) => ProviderHealth {
                id: "soundcloud".into(),
                name: "SoundCloud".into(),
                ok: false,
                latency_ms: t0.elapsed().as_millis() as u64,
                detail: "No tracks returned".into(),
            },
            Err(e) => ProviderHealth {
                id: "soundcloud".into(),
                name: "SoundCloud".into(),
                ok: false,
                latency_ms: t0.elapsed().as_millis() as u64,
                detail: e,
            },
        }
    };

    let probe_js = async {
        let t0 = Instant::now();
        match jiosaavn::search(client, "Weeknd", 1).await {
            Ok(v) if !v.is_empty() => ProviderHealth {
                id: "jiosaavn".into(),
                name: "JioSaavn".into(),
                ok: true,
                latency_ms: t0.elapsed().as_millis() as u64,
                detail: "320/160/96k AAC ready".into(),
            },
            Ok(_) => ProviderHealth {
                id: "jiosaavn".into(),
                name: "JioSaavn".into(),
                ok: false,
                latency_ms: t0.elapsed().as_millis() as u64,
                detail: "Empty response".into(),
            },
            Err(e) => ProviderHealth {
                id: "jiosaavn".into(),
                name: "JioSaavn".into(),
                ok: false,
                latency_ms: t0.elapsed().as_millis() as u64,
                detail: e,
            },
        }
    };

    let probe_au = async {
        let t0 = Instant::now();
        match audius::fetch_trending(client, 1).await {
            Ok(v) if !v.is_empty() => ProviderHealth {
                id: "audius".into(),
                name: "Audius".into(),
                ok: true,
                latency_ms: t0.elapsed().as_millis() as u64,
                detail: "320k MP3 decentralized nodes online".into(),
            },
            Ok(_) => ProviderHealth {
                id: "audius".into(),
                name: "Audius".into(),
                ok: false,
                latency_ms: t0.elapsed().as_millis() as u64,
                detail: "No tracks returned".into(),
            },
            Err(e) => ProviderHealth {
                id: "audius".into(),
                name: "Audius".into(),
                ok: false,
                latency_ms: t0.elapsed().as_millis() as u64,
                detail: e,
            },
        }
    };

    let probe_radio = async {
        let t0 = Instant::now();
        match radiobrowser::fetch_featured_stations(client, 1).await {
            Ok(v) if !v.is_empty() => ProviderHealth {
                id: "radio".into(),
                name: "Live Radio".into(),
                ok: true,
                latency_ms: t0.elapsed().as_millis() as u64,
                detail: "24/7 global stations online".into(),
            },
            Ok(_) => ProviderHealth {
                id: "radio".into(),
                name: "Live Radio".into(),
                ok: false,
                latency_ms: t0.elapsed().as_millis() as u64,
                detail: "No stations returned".into(),
            },
            Err(e) => ProviderHealth {
                id: "radio".into(),
                name: "Live Radio".into(),
                ok: false,
                latency_ms: t0.elapsed().as_millis() as u64,
                detail: e,
            },
        }
    };

    let probe_dz = async {
        let t0 = Instant::now();
        match deezer::search(client, "Daft Punk", 1).await {
            Ok(v) if !v.is_empty() => ProviderHealth {
                id: "deezer".into(),
                name: "Deezer Catalog".into(),
                ok: true,
                latency_ms: t0.elapsed().as_millis() as u64,
                detail: "Catalog & playlist importer ready".into(),
            },
            Ok(_) => ProviderHealth {
                id: "deezer".into(),
                name: "Deezer Catalog".into(),
                ok: false,
                latency_ms: t0.elapsed().as_millis() as u64,
                detail: "No matches".into(),
            },
            Err(e) => ProviderHealth {
                id: "deezer".into(),
                name: "Deezer Catalog".into(),
                ok: false,
                latency_ms: t0.elapsed().as_millis() as u64,
                detail: e,
            },
        }
    };

    let probe_sp = async {
        let t0 = Instant::now();
        match spotify::import_spotify_url(
            client,
            "https://open.spotify.com/album/4m2880jivSbbyEGAKfITCa",
            accounts,
        )
        .await
        {
            Ok(pl) => ProviderHealth {
                id: "spotify".into(),
                name: "Spotify Importer".into(),
                ok: true,
                latency_ms: t0.elapsed().as_millis() as u64,
                detail: format!("Embed scraper ready ({} tracks verified)", pl.tracks.len()),
            },
            Err(e) => ProviderHealth {
                id: "spotify".into(),
                name: "Spotify Importer".into(),
                ok: false,
                latency_ms: t0.elapsed().as_millis() as u64,
                detail: e,
            },
        }
    };

    let (yt, sc, js, au, rad, dz, sp) = tokio::join!(
        probe_yt,
        probe_sc,
        probe_js,
        probe_au,
        probe_radio,
        probe_dz,
        probe_sp
    );
    vec![yt, sc, js, au, rad, dz, sp]
}
