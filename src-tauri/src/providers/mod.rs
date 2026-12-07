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
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::{Arc, LazyLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::sync::RwLock;

use crate::listenbrainz;
use crate::models::{
    ImportedPlaylist, LinkedAccounts, ProviderHealth, ProviderKind, ResolvedStream, Track,
};

const STREAM_TTL_SECS: u64 = 7_200; // 2 hours
const MAX_STREAM_CACHE_ENTRIES: usize = 24;
const SEARCH_CACHE_TTL_SECS: u64 = 300; // 5 minutes
const MAX_SEARCH_CACHE_ENTRIES: usize = 64;

struct CachedSearch {
    cached_at_epoch: u64,
    tracks: Vec<Track>,
}

static SEARCH_CACHE: LazyLock<RwLock<HashMap<String, CachedSearch>>> =
    LazyLock::new(|| RwLock::new(HashMap::with_capacity(MAX_SEARCH_CACHE_ENTRIES)));

async fn get_cached_search(key: &str) -> Option<Vec<Track>> {
    let now = epoch_now();
    let guard = SEARCH_CACHE.read().await;
    guard
        .get(key)
        .filter(|e| now.saturating_sub(e.cached_at_epoch) < SEARCH_CACHE_TTL_SECS)
        .map(|e| e.tracks.clone())
}

async fn put_cached_search(key: String, tracks: Vec<Track>) {
    if tracks.is_empty() {
        return;
    }
    let now = epoch_now();
    let mut guard = SEARCH_CACHE.write().await;
    guard.retain(|_, v| now.saturating_sub(v.cached_at_epoch) < SEARCH_CACHE_TTL_SECS);
    while guard.len() >= MAX_SEARCH_CACHE_ENTRIES {
        let oldest = guard
            .iter()
            .min_by_key(|(_, v)| v.cached_at_epoch)
            .map(|(k, _)| k.clone());
        match oldest {
            Some(k) => {
                guard.remove(&k);
            }
            None => break,
        }
    }
    guard.insert(
        key,
        CachedSearch {
            cached_at_epoch: now,
            tracks,
        },
    );
}

/// Pre-warms SoundCloud client_id (scraping 6 JS bundles concurrently) and Audius discovery nodes
/// right after boot so the very first user search skips multi-second discovery & JS scraping.
pub async fn warm_search_connections(client: Client, accounts: LinkedAccounts) {
    let sc_enabled = is_provider_enabled(&accounts, "soundcloud");
    let au_enabled = is_provider_enabled(&accounts, "audius");
    tokio::join!(
        async {
            if sc_enabled {
                soundcloud::warm_client_id(&client, &accounts).await;
            }
        },
        async {
            if au_enabled {
                audius::warm_nodes(&client).await;
            }
        }
    );
}

pub type StreamCache = Arc<RwLock<HashMap<String, ResolvedStream>>>;

pub fn new_stream_cache() -> StreamCache {
    Arc::new(RwLock::new(HashMap::with_capacity(MAX_STREAM_CACHE_ENTRIES)))
}

async fn insert_stream_cache(cache: &StreamCache, key: String, stream: ResolvedStream, now: u64) {
    let mut guard = cache.write().await;
    guard.retain(|_, v| now.saturating_sub(v.cached_at_epoch) < STREAM_TTL_SECS);
    while guard.len() >= MAX_STREAM_CACHE_ENTRIES {
        let oldest = guard
            .iter()
            .min_by_key(|(_, v)| v.cached_at_epoch)
            .map(|(k, _)| k.clone());
        match oldest {
            Some(k) => {
                guard.remove(&k);
            }
            None => break,
        }
    }
    guard.insert(key, stream);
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

fn score_candidate_prepared(
    t_low: &str,
    primary_artist: &str,
    target_duration_ms: u64,
    cand: &Track,
) -> i32 {
    let c_title = cand.title.to_lowercase();
    let c_artist = cand.artist.to_lowercase();

    let mut score: i32 = 0;

    if c_title == t_low {
        score += 65;
    } else if c_title.contains(t_low) || t_low.contains(&c_title) {
        score += 42;
    } else {
        // Zero-allocation word overlap (track titles are short; avoids 2 HashSet heap allocs per candidate)
        let mut overlap: i32 = 0;
        for tw in t_low.split_whitespace().filter(|w| w.len() > 2) {
            if c_title.split_whitespace().any(|cw| cw == tw) {
                overlap += 1;
            }
        }
        score += overlap * 12;
    }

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

pub fn score_candidate(
    target_title: &str,
    target_artist: &str,
    target_duration_ms: u64,
    cand: &Track,
) -> i32 {
    let t_low = target_title.to_lowercase();
    let a_low = target_artist.to_lowercase();
    let primary_artist = a_low.split(',').next().unwrap_or("").trim();
    score_candidate_prepared(&t_low, primary_artist, target_duration_ms, cand)
}

fn merge_search_buckets(
    yt_in: &[Track],
    sc_in: &[Track],
    js_in: &[Track],
    au_in: &[Track],
    dz_in: &[Track],
    jm_in: &[Track],
) -> Vec<Track> {
    let mut yt: VecDeque<Track> = yt_in.iter().cloned().collect();
    let mut sc: VecDeque<Track> = sc_in.iter().cloned().collect();
    let mut js: VecDeque<Track> = js_in.iter().cloned().collect();
    let mut au: VecDeque<Track> = au_in.iter().cloned().collect();
    let mut dz: VecDeque<Track> = dz_in.iter().cloned().collect();
    let mut jm: VecDeque<Track> = jm_in.iter().cloned().collect();

    let mut out = Vec::with_capacity(yt.len() + sc.len() + js.len() + au.len() + dz.len() + jm.len());
    // Lead with top 6 YouTube Music matches, then interleave remaining providers
    for _ in 0..6 {
        if let Some(item) = yt.pop_front() {
            out.push(item);
        } else {
            break;
        }
    }
    loop {
        let mut added = false;
        for q in [&mut yt, &mut sc, &mut js, &mut au, &mut dz, &mut jm] {
            if let Some(item) = q.pop_front() {
                out.push(item);
                added = true;
            }
        }
        if !added {
            break;
        }
    }
    out
}

pub async fn search(
    client: &Client,
    query: &str,
    provider_filter: Option<&str>,
    accounts: &LinkedAccounts,
) -> Result<Vec<Track>, String> {
    search_streaming(client, query, provider_filter, accounts, |_| {}).await
}

pub async fn search_streaming<F>(
    client: &Client,
    query: &str,
    provider_filter: Option<&str>,
    accounts: &LinkedAccounts,
    mut on_partial: F,
) -> Result<Vec<Track>, String>
where
    F: FnMut(Vec<Track>),
{
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }

    // Legacy ListenBrainz prefix (case-insensitive)
    if trimmed.len() > "listenbrainz:".len()
        && trimmed[.."listenbrainz:".len()].eq_ignore_ascii_case("listenbrainz:")
    {
        return listenbrainz::fetch_recent_listens(client, &trimmed["listenbrainz:".len()..], 50)
            .await;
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

    let filter = provider_filter.unwrap_or("all");
    let cache_key = format!(
        "{filter}|{}|{}",
        trimmed.to_lowercase(),
        accounts.disabled_providers.join(",")
    );
    if let Some(cached) = get_cached_search(&cache_key).await {
        return Ok(cached);
    }

    let result: Result<Vec<Track>, String> = match filter {
        "youtube" => tokio::time::timeout(
            Duration::from_secs(5),
            youtube::search_songs(client, trimmed, 24),
        )
        .await
        .unwrap_or_else(|_| Err("YouTube Music search timed out.".into())),
        "soundcloud" => tokio::time::timeout(
            Duration::from_secs(5),
            soundcloud::search(client, trimmed, 20, accounts),
        )
        .await
        .unwrap_or_else(|_| Err("SoundCloud search timed out.".into())),
        "jiosaavn" => tokio::time::timeout(
            Duration::from_secs(5),
            jiosaavn::search(client, trimmed, 20),
        )
        .await
        .unwrap_or_else(|_| Err("JioSaavn search timed out.".into())),
        "audius" => tokio::time::timeout(
            Duration::from_secs(5),
            audius::search(client, trimmed, 20),
        )
        .await
        .unwrap_or_else(|_| Err("Audius search timed out.".into())),
        "deezer" => tokio::time::timeout(
            Duration::from_secs(5),
            deezer::search(client, trimmed, 20),
        )
        .await
        .unwrap_or_else(|_| Err("Deezer search timed out.".into())),
        "radio" => tokio::time::timeout(
            Duration::from_secs(5),
            radiobrowser::search(client, trimmed, 20),
        )
        .await
        .unwrap_or_else(|_| Err("Radio search timed out.".into())),
        "archive" => tokio::time::timeout(
            Duration::from_secs(5),
            archive::search(client, trimmed, 16),
        )
        .await
        .unwrap_or_else(|_| Err("Archive.org search timed out.".into())),
        "jamendo" => {
            if accounts.jamendo_client_id.trim().is_empty() {
                return Err(
                    "Link a free Jamendo Client ID in Sources & Accounts to search Jamendo.".into(),
                );
            }
            tokio::time::timeout(
                Duration::from_secs(5),
                jamendo::search(client, trimmed, 20, accounts),
            )
            .await
            .unwrap_or_else(|_| Err("Jamendo search timed out.".into()))
        }
        _ => {
            // Fast-first multi-provider fan-out with tight per-provider timeouts,
            // immediate partial emission on first fast arrival, and a 350ms straggler grace cutoff.
            let mut set: tokio::task::JoinSet<(&'static str, Vec<Track>)> =
                tokio::task::JoinSet::new();
            let q_owned = trimmed.to_string();

            if is_provider_enabled(accounts, "youtube") {
                let c = client.clone();
                let q = q_owned.clone();
                set.spawn(async move {
                    let res = tokio::time::timeout(
                        Duration::from_millis(5500),
                        youtube::search_songs(&c, &q, 14),
                    )
                    .await
                    .ok()
                    .and_then(|r| r.ok())
                    .unwrap_or_default();
                    ("youtube", res)
                });
            }
            if is_provider_enabled(accounts, "soundcloud") {
                let c = client.clone();
                let q = q_owned.clone();
                let acc = accounts.clone();
                set.spawn(async move {
                    let res = tokio::time::timeout(
                        Duration::from_millis(2200),
                        soundcloud::search(&c, &q, 10, &acc),
                    )
                    .await
                    .ok()
                    .and_then(|r| r.ok())
                    .unwrap_or_default();
                    ("soundcloud", res)
                });
            }
            if is_provider_enabled(accounts, "jiosaavn") {
                let c = client.clone();
                let q = q_owned.clone();
                set.spawn(async move {
                    let res = tokio::time::timeout(
                        Duration::from_millis(2200),
                        jiosaavn::search(&c, &q, 8),
                    )
                    .await
                    .ok()
                    .and_then(|r| r.ok())
                    .unwrap_or_default();
                    ("jiosaavn", res)
                });
            }
            if is_provider_enabled(accounts, "audius") {
                let c = client.clone();
                let q = q_owned.clone();
                set.spawn(async move {
                    let res = tokio::time::timeout(
                        Duration::from_millis(2200),
                        audius::search(&c, &q, 8),
                    )
                    .await
                    .ok()
                    .and_then(|r| r.ok())
                    .unwrap_or_default();
                    ("audius", res)
                });
            }
            if is_provider_enabled(accounts, "deezer") {
                let c = client.clone();
                let q = q_owned.clone();
                set.spawn(async move {
                    let res = tokio::time::timeout(
                        Duration::from_millis(1500),
                        deezer::search(&c, &q, 6),
                    )
                    .await
                    .ok()
                    .and_then(|r| r.ok())
                    .unwrap_or_default();
                    ("deezer", res)
                });
            }
            if is_provider_enabled(accounts, "jamendo")
                && !accounts.jamendo_client_id.trim().is_empty()
            {
                let c = client.clone();
                let q = q_owned.clone();
                let acc = accounts.clone();
                set.spawn(async move {
                    let res = tokio::time::timeout(
                        Duration::from_millis(1800),
                        jamendo::search(&c, &q, 6, &acc),
                    )
                    .await
                    .ok()
                    .and_then(|r| r.ok())
                    .unwrap_or_default();
                    ("jamendo", res)
                });
            }

            let filter_clean = |list: Vec<Track>| -> Vec<Track> {
                list.into_iter()
                    .filter(|t| {
                        youtube::is_official_music_track(
                            &t.title,
                            &t.artist,
                            &t.album,
                            t.duration_ms,
                            None,
                            Some(trimmed),
                        )
                    })
                    .collect()
            };

            let mut yt: Vec<Track> = Vec::new();
            let mut sc: Vec<Track> = Vec::new();
            let mut js: Vec<Track> = Vec::new();
            let mut au: Vec<Track> = Vec::new();
            let mut dz: Vec<Track> = Vec::new();
            let mut jm: Vec<Track> = Vec::new();

            let mut grace_deadline: Option<tokio::time::Instant> = None;

            while !set.is_empty() {
                let next_res = if let Some(deadline) = grace_deadline {
                    match tokio::time::timeout_at(deadline, set.join_next()).await {
                        Ok(Some(item)) => Some(item),
                        Ok(None) => None,
                        Err(_) => {
                            // Grace window elapsed after YouTube Music arrived — drop stragglers
                            set.abort_all();
                            break;
                        }
                    }
                } else {
                    set.join_next().await
                };

                let Some(joined) = next_res else {
                    break;
                };
                if let Ok((kind, tracks)) = joined {
                    let added_count = match kind {
                        "youtube" => {
                            yt = tracks;
                            if !yt.is_empty() && !set.is_empty() {
                                let has_secondary = !sc.is_empty()
                                    || !js.is_empty()
                                    || !au.is_empty()
                                    || !dz.is_empty()
                                    || !jm.is_empty();
                                let grace_ms = if has_secondary { 150 } else { 250 };
                                grace_deadline = Some(
                                    tokio::time::Instant::now() + Duration::from_millis(grace_ms),
                                );
                            }
                            yt.len()
                        }
                        "soundcloud" => {
                            sc = filter_clean(tracks);
                            sc.len()
                        }
                        "jiosaavn" => {
                            js = filter_clean(tracks);
                            js.len()
                        }
                        "audius" => {
                            au = filter_clean(tracks);
                            au.len()
                        }
                        "deezer" => {
                            dz = filter_clean(tracks);
                            dz.len()
                        }
                        "jamendo" => {
                            jm = filter_clean(tracks);
                            jm.len()
                        }
                        _ => 0,
                    };

                    // Stream progressive hits to the UI whenever a provider lands non-empty tracks
                    if added_count > 0 && !set.is_empty() {
                        on_partial(merge_search_buckets(&yt, &sc, &js, &au, &dz, &jm));
                    }
                }
            }

            let out = merge_search_buckets(&yt, &sc, &js, &au, &dz, &jm);
            if out.is_empty() {
                Err(
                    "No tracks returned by any enabled provider. Check Sources & Accounts or your connection."
                        .into(),
                )
            } else {
                Ok(out)
            }
        }
    };

    if let Ok(ref tracks) = result {
        put_cached_search(cache_key, tracks.clone()).await;
    }
    result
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
        let track = youtube::fetch_single_video_meta(client, &vid).await?;
        return Ok(ImportedPlaylist {
            name: track.title.clone(),
            source: "YouTube".into(),
            artwork_url: track.artwork_url.clone(),
            tracks: vec![track],
        });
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

fn build_search_query(track: &Track) -> String {
    let artist = track.artist.trim();
    let include_artist = !artist.is_empty()
        && !artist.eq_ignore_ascii_case("unknown artist")
        && !artist.eq_ignore_ascii_case("unknown")
        && !artist.eq_ignore_ascii_case("youtube")
        && !artist.eq_ignore_ascii_case("youtube music");
    if include_artist {
        format!("{} {}", track.title.trim(), artist).trim().to_string()
    } else {
        track.title.trim().to_string()
    }
}

async fn resolve_via_provider(
    client: &Client,
    provider_id: &str,
    track: &Track,
    accounts: &LinkedAccounts,
) -> Result<ResolvedStream, String> {
    let query = build_search_query(track);
    let t_low = track.title.to_lowercase();
    let a_low = track.artist.to_lowercase();
    let primary_artist = a_low.split(',').next().unwrap_or("").trim();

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
                            score_candidate_prepared(&t_low, primary_artist, track.duration_ms, &c),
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
                            score_candidate_prepared(&t_low, primary_artist, track.duration_ms, &c),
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
                        score_candidate_prepared(&t_low, primary_artist, track.duration_ms, &c),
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
                        score_candidate_prepared(&t_low, primary_artist, track.duration_ms, &c),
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
                        score_candidate_prepared(&t_low, primary_artist, track.duration_ms, &c),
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
                .max_by_key(|c| score_candidate_prepared(&t_low, primary_artist, track.duration_ms, c))
            {
                return jamendo::resolve_audio_stream(client, &best.source_id).await;
            }
            Err("No Jamendo stream matched".into())
        }
        "archive" => {
            let candidates = archive::search(client, &query, 4).await?;
            if let Some(best) = candidates
                .into_iter()
                .max_by_key(|c| score_candidate_prepared(&t_low, primary_artist, track.duration_ms, c))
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
            insert_stream_cache(cache, cache_key, resolved.clone(), now).await;
            return Ok(resolved);
        }
    }

    // Try direct playback on track's native provider first
    if let Ok(stream) = resolve_direct(client, track, accounts).await {
        insert_stream_cache(cache, cache_key, stream.clone(), now).await;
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
                insert_stream_cache(cache, cache_key, stream.clone(), now).await;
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
    let query = build_search_query(track);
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

    let t_low = track.title.to_lowercase();
    let a_low = track.artist.to_lowercase();
    let primary_artist = a_low.split(',').next().unwrap_or("").trim();
    let mut seen = HashSet::new();
    let mut ranked: Vec<(i32, Track)> = all
        .into_iter()
        .filter(|t| seen.insert(t.id.clone()))
        .map(|t| (score_candidate_prepared(&t_low, primary_artist, track.duration_ms, &t), t))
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
