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
use std::sync::{
    atomic::{AtomicU64, Ordering},
    Arc, LazyLock,
};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::sync::RwLock;

use crate::listenbrainz;
use crate::models::{
    ImportedPlaylist, LinkedAccounts, ProviderHealth, ProviderKind, ResolvedStream, Track,
};

const STREAM_TTL_SECS: u64 = 7_200; // 2 hours
const MAX_STREAM_CACHE_ENTRIES: usize = 8;
const SEARCH_CACHE_TTL_SECS: u64 = 180; // 3 minutes
const MAX_SEARCH_CACHE_ENTRIES: usize = 10;
const FULL_CASCADE_BUDGET: Duration = Duration::from_secs(90);
const YT_DIRECT_BUDGET: Duration = Duration::from_secs(30);
const YT_PROVIDER_BUDGET: Duration = Duration::from_secs(42);
const SC_PROVIDER_BUDGET: Duration = Duration::from_secs(38);
const OTHER_PROVIDER_BUDGET: Duration = Duration::from_secs(28);
const PREFETCH_CASCADE_BUDGET: Duration = Duration::from_secs(32);
const MIN_MATCH_SCORE: i32 = 24;

pub static PLAY_GENERATION: AtomicU64 = AtomicU64::new(0);
static PLAY_GEN_NOTIFY: LazyLock<tokio::sync::Notify> = LazyLock::new(tokio::sync::Notify::new);

pub fn next_play_generation() -> u64 {
    let next = PLAY_GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
    PLAY_GEN_NOTIFY.notify_waiters();
    next
}

async fn wait_until_gen_changes(gen: u64) {
    loop {
        let notified = PLAY_GEN_NOTIFY.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        if PLAY_GENERATION.load(Ordering::SeqCst) != gen {
            return;
        }
        notified.await;
    }
}

fn is_superseded(generation: Option<u64>) -> bool {
    generation
        .map(|g| PLAY_GENERATION.load(Ordering::SeqCst) != g)
        .unwrap_or(false)
}

struct CachedSearch {
    cached_at_epoch: u64,
    tracks: Vec<Track>,
}

static SEARCH_CACHE: LazyLock<RwLock<HashMap<String, CachedSearch>>> =
    LazyLock::new(|| RwLock::new(HashMap::with_capacity(MAX_SEARCH_CACHE_ENTRIES)));

static IN_FLIGHT_RESOLVES: LazyLock<
    std::sync::Mutex<HashMap<String, Arc<tokio::sync::Notify>>>,
> = LazyLock::new(|| std::sync::Mutex::new(HashMap::new()));

struct ResolveFlightGuard {
    key: String,
    notify: Arc<tokio::sync::Notify>,
}

impl Drop for ResolveFlightGuard {
    fn drop(&mut self) {
        if let Ok(mut map) = IN_FLIGHT_RESOLVES.lock() {
            map.remove(&self.key);
        }
        self.notify.notify_waiters();
    }
}

enum FlightSlot {
    Leader(ResolveFlightGuard),
    Follower(Arc<tokio::sync::Notify>),
}

fn enter_resolve_flight(key: &str) -> FlightSlot {
    let mut map = IN_FLIGHT_RESOLVES
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if let Some(existing) = map.get(key) {
        return FlightSlot::Follower(Arc::clone(existing));
    }
    let notify = Arc::new(tokio::sync::Notify::new());
    map.insert(key.to_string(), Arc::clone(&notify));
    FlightSlot::Leader(ResolveFlightGuard {
        key: key.to_string(),
        notify,
    })
}

#[cfg(test)]
pub(crate) async fn test_coalesce_flight_count() -> usize {
    let key = "__cadence_single_flight_test__";
    let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let mut tasks = Vec::new();
    for _ in 0..4 {
        let c = Arc::clone(&calls);
        tasks.push(tokio::spawn(async move {
            match enter_resolve_flight(key) {
                FlightSlot::Leader(_guard) => {
                    c.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    tokio::time::sleep(Duration::from_millis(45)).await;
                }
                FlightSlot::Follower(notify) => {
                    notify.notified().await;
                }
            }
        }));
    }
    for t in tasks {
        let _ = t.await;
    }
    calls.load(std::sync::atomic::Ordering::SeqCst)
}

#[cfg(test)]
pub(crate) async fn test_cancelled_flight_releases_slot() -> bool {
    let key = "__cadence_cancelled_flight_test__";
    let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
    let leader = tokio::spawn(async move {
        let _guard = enter_resolve_flight(key);
        let _ = entered_tx.send(());
        tokio::time::sleep(Duration::from_secs(30)).await;
    });
    let _ = entered_rx.await;
    let follower_notify = match enter_resolve_flight(key) {
        FlightSlot::Follower(n) => n,
        FlightSlot::Leader(_) => return false,
    };
    let notified_fut = follower_notify.notified();
    leader.abort();
    let _ = leader.await;
    let woken = tokio::time::timeout(Duration::from_millis(200), notified_fut)
        .await
        .is_ok();
    let fresh_leader = matches!(enter_resolve_flight(key), FlightSlot::Leader(_));
    woken && fresh_leader
}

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

pub type StreamCache = Arc<RwLock<HashMap<String, ResolvedStream>>>;

pub fn new_stream_cache() -> StreamCache {
    Arc::new(RwLock::new(HashMap::with_capacity(MAX_STREAM_CACHE_ENTRIES)))
}

pub async fn purge_caches(cache: &StreamCache) {
    let mut sc = SEARCH_CACHE.write().await;
    sc.clear();
    sc.shrink_to_fit();
    drop(sc);

    let now = epoch_now();
    let mut st = cache.write().await;
    st.retain(|_, v| now.saturating_sub(v.cached_at_epoch) < STREAM_TTL_SECS);
    st.shrink_to_fit();
}

async fn insert_stream_cache(cache: &StreamCache, key: String, mut stream: ResolvedStream, now: u64) {
    stream.warmed_head = None;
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

pub(crate) fn should_try_direct_provider(kind: ProviderKind, accounts: &LinkedAccounts) -> bool {
    let id = match kind {
        ProviderKind::Youtube => Some("youtube"),
        ProviderKind::Soundcloud => Some("soundcloud"),
        ProviderKind::Audius => Some("audius"),
        ProviderKind::Jiosaavn => Some("jiosaavn"),
        ProviderKind::Jamendo => Some("jamendo"),
        ProviderKind::Archive => Some("archive"),
        ProviderKind::Deezer
        | ProviderKind::Radio
        | ProviderKind::Spotify
        | ProviderKind::StatsFm
        | ProviderKind::ListenBrainz
        | ProviderKind::Local
        | ProviderKind::Plugin => None,
    };
    id.map(|p| is_provider_enabled(accounts, p)).unwrap_or(true)
}

fn has_standalone_word(hay: &str, word: &str) -> bool {
    hay.split(|c: char| !c.is_alphanumeric())
        .any(|tok| tok == word)
}

fn normalize_alnum_words(s: &str) -> String {
    crate::lyrics::fold_diacritics_lower(s)
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| !w.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

fn score_candidate_prepared(
    t_low: &str,
    primary_artist: &str,
    target_duration_ms: u64,
    cand: &Track,
) -> i32 {
    let t_fold = normalize_alnum_words(t_low);
    let pa_fold = normalize_alnum_words(primary_artist);
    let c_title = normalize_alnum_words(&cand.title);
    let c_artist = normalize_alnum_words(&crate::lyrics::strip_artist_channel_suffix(&cand.artist));

    let mut score: i32 = 0;

    if !t_fold.is_empty() && c_title == t_fold {
        score += 65;
    } else if !t_fold.is_empty() && (c_title.contains(&t_fold) || t_fold.contains(&c_title)) {
        score += 42;
    } else if !t_fold.is_empty() {
        let mut overlap: i32 = 0;
        for tw in t_fold.split_whitespace().filter(|w| w.chars().count() > 2) {
            if c_title.split_whitespace().any(|cw| cw == tw) {
                overlap += 1;
            }
        }
        score += overlap * 12;
    }

    if !pa_fold.is_empty() && (c_artist.contains(&pa_fold) || c_title.contains(&pa_fold)) {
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

    for word in [
        "karaoke",
        "live",
        "cover",
        "slowed",
        "nightcore",
        "instrumental",
        "tribute",
    ] {
        if has_standalone_word(&c_title, word) && !has_standalone_word(t_low, word) {
            score -= 55;
        }
    }
    for phrase in [
        "sped up",
        "8d audio",
        "bass boosted",
        "originally performed by",
        "in the style of",
        "made famous by",
    ] {
        if c_title.contains(phrase) && !t_low.contains(phrase) {
            score -= 75;
        }
    }

    score
}

fn passes_candidate_match(t_low: &str, primary_artist: &str, score: i32, cand: &Track) -> bool {
    if score < MIN_MATCH_SCORE {
        return false;
    }
    let clean_t = normalize_alnum_words(&crate::lyrics::base_title_without_version(t_low));
    let c_title = normalize_alnum_words(&cand.title);
    let c_artist = normalize_alnum_words(&crate::lyrics::strip_artist_channel_suffix(&cand.artist));

    let title_ok = !clean_t.is_empty()
        && (c_title.contains(&clean_t)
            || clean_t.contains(&c_title)
            || clean_t
                .split_whitespace()
                .filter(|w| w.chars().count() >= 3)
                .any(|tw| c_title.split_whitespace().any(|cw| cw == tw)));
    if !title_ok {
        return false;
    }
    if primary_artist.len() >= 2 && score < 55 {
        let pa = normalize_alnum_words(primary_artist);
        if !pa.is_empty() && !c_artist.contains(&pa) && !c_title.contains(&pa) {
            return false;
        }
    }
    true
}

pub fn score_candidate(
    target_title: &str,
    target_artist: &str,
    target_duration_ms: u64,
    cand: &Track,
) -> i32 {
    let t_low = target_title.to_lowercase();
    let primary_artist_owned = crate::lyrics::primary_artist_name(target_artist).to_lowercase();
    let primary_artist = primary_artist_owned.trim();
    score_candidate_prepared(&t_low, primary_artist, target_duration_ms, cand)
}

fn merge_search_buckets(
    query: &str,
    yt_in: &[Track],
    sc_in: &[Track],
    js_in: &[Track],
    au_in: &[Track],
    dz_in: &[Track],
    jm_in: &[Track],
) -> Vec<Track> {
    let mut all: Vec<(i32, usize, Track)> = Vec::with_capacity(
        yt_in.len() + sc_in.len() + js_in.len() + au_in.len() + dz_in.len() + jm_in.len(),
    );
    let buckets: &[(&[Track], i32)] = &[
        (yt_in, 12),
        (sc_in, 10),
        (js_in, 8),
        (au_in, 6),
        (dz_in, 4),
        (jm_in, 2),
    ];
    let mut seq = 0usize;
    for (bucket, prov_tie) in buckets {
        for (idx, t) in bucket.iter().enumerate() {
            let rel = youtube::query_relevance_score(query, t);
            // Slight rank-position bonus within each provider so top provider matches beat distant ones
            let pos_bonus = (6i32 - idx as i32).max(0) * 2;
            let tie = if rel >= 40 { *prov_tie } else { 0 };
            all.push((rel + pos_bonus + tie, seq, t.clone()));
            seq += 1;
        }
    }
    all.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    all.into_iter().map(|(_, _, t)| t).collect()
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
    if trimmed.to_ascii_lowercase().contains("soundcloud.com/") {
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
            Duration::from_secs(12),
            youtube::search_songs(client, trimmed, 24),
        )
        .await
        .unwrap_or_else(|_| Err("YouTube Music search timed out.".into())),
        "soundcloud" => tokio::time::timeout(
            Duration::from_secs(12),
            soundcloud::search(client, trimmed, 20, accounts),
        )
        .await
        .unwrap_or_else(|_| Err("SoundCloud search timed out.".into())),
        "jiosaavn" => tokio::time::timeout(
            Duration::from_secs(12),
            jiosaavn::search(client, trimmed, 20),
        )
        .await
        .unwrap_or_else(|_| Err("JioSaavn search timed out.".into())),
        "audius" => tokio::time::timeout(
            Duration::from_secs(12),
            audius::search(client, trimmed, 20),
        )
        .await
        .unwrap_or_else(|_| Err("Audius search timed out.".into())),
        "deezer" => tokio::time::timeout(
            Duration::from_secs(12),
            deezer::search(client, trimmed, 20),
        )
        .await
        .unwrap_or_else(|_| Err("Deezer search timed out.".into())),
        "radio" => tokio::time::timeout(
            Duration::from_secs(12),
            radiobrowser::search(client, trimmed, 20),
        )
        .await
        .unwrap_or_else(|_| Err("Radio search timed out.".into())),
        "archive" => tokio::time::timeout(
            Duration::from_secs(12),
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
                Duration::from_secs(12),
                jamendo::search(client, trimmed, 20, accounts),
            )
            .await
            .unwrap_or_else(|_| Err("Jamendo search timed out.".into()))
        }
        _ => {
            // Fast-first multi-provider fan-out with cold-TLS-safe timeouts,
            // immediate partial emission on first fast arrival, and a 350ms straggler grace cutoff.
            let mut set: tokio::task::JoinSet<(&'static str, Vec<Track>)> =
                tokio::task::JoinSet::new();
            let q_owned = trimmed.to_string();

            if is_provider_enabled(accounts, "youtube") {
                let c = client.clone();
                let q = q_owned.clone();
                set.spawn(async move {
                    let res = tokio::time::timeout(
                        Duration::from_millis(10000),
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
                        Duration::from_millis(8000),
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
                        Duration::from_millis(8000),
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
                        Duration::from_millis(8000),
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
                        Duration::from_millis(8000),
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
                        Duration::from_millis(8000),
                        jamendo::search(&c, &q, 6, &acc),
                    )
                    .await
                    .ok()
                    .and_then(|r| r.ok())
                    .unwrap_or_default();
                    ("jamendo", res)
                });
            }

            let q_low_search = trimmed.to_lowercase();
            let filter_non_yt = |list: Vec<Track>| -> Vec<Track> {
                list.into_iter()
                    .filter(|t| {
                        let hay = format!("{} {}", t.title, t.artist).to_lowercase();
                        for spam in ["karaoke", "ringtone", "originally performed by", "in the style of"] {
                            if hay.contains(spam) && !q_low_search.contains(spam) {
                                return false;
                            }
                        }
                        true
                    })
                    .collect()
            };

            let mut yt: Vec<Track> = Vec::new();
            let mut sc: Vec<Track> = Vec::new();
            let mut js: Vec<Track> = Vec::new();
            let mut au: Vec<Track> = Vec::new();
            let mut dz: Vec<Track> = Vec::new();
            let mut jm: Vec<Track> = Vec::new();

            let mut sc_done = !is_provider_enabled(accounts, "soundcloud");
            let mut grace_deadline: Option<tokio::time::Instant> = None;

            while !set.is_empty() {
                let next_res = if let Some(deadline) = grace_deadline {
                    match tokio::time::timeout_at(deadline, set.join_next()).await {
                        Ok(Some(item)) => Some(item),
                        Ok(None) => None,
                        Err(_) => {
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
                                let strong_yt = yt
                                    .iter()
                                    .filter(|t| youtube::query_relevance_score(trimmed, t) >= 60)
                                    .count();
                                let grace_ms = if strong_yt >= 2 && sc_done {
                                    450
                                } else {
                                    1400
                                };
                                grace_deadline = Some(
                                    tokio::time::Instant::now() + Duration::from_millis(grace_ms),
                                );
                            }
                            yt.len()
                        }
                        "soundcloud" => {
                            sc_done = true;
                            sc = filter_non_yt(tracks);
                            if !yt.is_empty() && !set.is_empty() {
                                let strong_any = yt
                                    .iter()
                                    .chain(sc.iter())
                                    .filter(|t| youtube::query_relevance_score(trimmed, t) >= 60)
                                    .count();
                                if strong_any >= 2 {
                                    let tight = tokio::time::Instant::now()
                                        + Duration::from_millis(350);
                                    grace_deadline = Some(match grace_deadline {
                                        Some(existing) => existing.min(tight),
                                        None => tight,
                                    });
                                }
                            }
                            sc.len()
                        }
                        "jiosaavn" => {
                            js = filter_non_yt(tracks);
                            js.len()
                        }
                        "audius" => {
                            au = filter_non_yt(tracks);
                            au.len()
                        }
                        "deezer" => {
                            dz = filter_non_yt(tracks);
                            dz.len()
                        }
                        "jamendo" => {
                            jm = filter_non_yt(tracks);
                            jm.len()
                        }
                        _ => 0,
                    };

                    // Stream progressive hits to the UI whenever a provider lands non-empty tracks
                    if added_count > 0 && !set.is_empty() {
                        if grace_deadline.is_none() && added_count >= 6 {
                            let grace_ms = if sc_done { 500 } else { 1400 };
                            grace_deadline = Some(
                                tokio::time::Instant::now() + Duration::from_millis(grace_ms),
                            );
                        }
                        on_partial(merge_search_buckets(trimmed, &yt, &sc, &js, &au, &dz, &jm));
                    }
                }
            }

            let out = merge_search_buckets(trimmed, &yt, &sc, &js, &au, &dz, &jm);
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
    if trimmed.to_ascii_lowercase().contains("soundcloud.com/") {
        return soundcloud::import_playlist_url(client, trimmed, accounts).await;
    }
    if deezer::parse_deezer_url(trimmed).is_some() {
        return deezer::import_deezer_url(client, trimmed).await;
    }
    let yt_vid = youtube::extract_video_id(trimmed);
    if let Some(list_id) = youtube::extract_playlist_id(trimmed) {
        if !(youtube::is_dynamic_radio_playlist(&list_id) && yt_vid.is_some()) {
            match youtube::import_playlist(client, trimmed, 120).await {
                Ok(pl) => return Ok(pl),
                Err(_) if yt_vid.is_some() => {}
                Err(e) => return Err(e),
            }
        }
    }
    if let Some(vid) = yt_vid {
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
    media_client: &Client,
    track: &Track,
    accounts: &LinkedAccounts,
) -> Result<ResolvedStream, String> {
    match track.provider {
        ProviderKind::Youtube => {
            youtube::resolve_audio_stream_with_media(client, media_client, &track.source_id, accounts)
                .await
        }
        ProviderKind::Soundcloud => {
            soundcloud::resolve_audio_stream_with_media(
                client,
                media_client,
                &track.source_id,
                accounts,
            )
            .await
        }
        ProviderKind::Audius => audius::resolve_audio_stream(media_client, &track.source_id).await,
        ProviderKind::Jiosaavn => {
            jiosaavn::resolve_audio_stream(media_client, &track.source_id).await
        }
        ProviderKind::Radio => {
            radiobrowser::resolve_audio_stream(media_client, &track.source_id).await
        }
        ProviderKind::Jamendo => {
            jamendo::resolve_audio_stream(media_client, &track.source_id).await
        }
        ProviderKind::Archive => {
            archive::resolve_audio_stream_with_media(client, media_client, &track.source_id).await
        }
        ProviderKind::Spotify
        | ProviderKind::Deezer
        | ProviderKind::StatsFm
        | ProviderKind::ListenBrainz
        | ProviderKind::Local
        | ProviderKind::Plugin => {
            Err("Catalog or plugin track requires dedicated stream resolver".into())
        }
    }
}

fn build_search_query(track: &Track) -> String {
    let artist_clean = crate::lyrics::strip_artist_channel_suffix(&track.artist);
    let artist = artist_clean.trim();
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

fn build_clean_fallback_query(track: &Track) -> Option<String> {
    let base_t = crate::lyrics::base_title_without_version(&track.title);
    let primary_a = crate::lyrics::primary_artist_name(&track.artist);
    let include_artist = !primary_a.is_empty()
        && !primary_a.eq_ignore_ascii_case("unknown artist")
        && !primary_a.eq_ignore_ascii_case("unknown")
        && !primary_a.eq_ignore_ascii_case("youtube")
        && !primary_a.eq_ignore_ascii_case("youtube music");
    let clean_q = if include_artist {
        format!("{base_t} {primary_a}").trim().to_string()
    } else {
        base_t.trim().to_string()
    };
    let full_q = build_search_query(track);
    if !clean_q.is_empty() && !clean_q.eq_ignore_ascii_case(&full_q) {
        Some(clean_q)
    } else {
        None
    }
}

fn rank_matching_candidates(
    candidates: Vec<Track>,
    t_low: &str,
    primary_artist: &str,
    duration_ms: u64,
    skip_ids: Option<&HashSet<String>>,
) -> Vec<Track> {
    let mut seen = HashSet::new();
    let mut ranked: Vec<(i32, Track)> = candidates
        .into_iter()
        .filter(|c| {
            let not_skipped = skip_ids.map(|s| !s.contains(&c.source_id)).unwrap_or(true);
            not_skipped && seen.insert(c.source_id.clone())
        })
        .filter_map(|c| {
            let s = score_candidate_prepared(t_low, primary_artist, duration_ms, &c);
            if passes_candidate_match(t_low, primary_artist, s, &c) {
                Some((s, c))
            } else {
                None
            }
        })
        .collect();
    ranked.sort_by(|a, b| b.0.cmp(&a.0));
    ranked.into_iter().map(|(_, t)| t).collect()
}

async fn resolve_via_provider_inner(
    client: &Client,
    media_client: &Client,
    provider_id: &str,
    track: &Track,
    accounts: &LinkedAccounts,
    generation: Option<u64>,
) -> Result<ResolvedStream, String> {
    if is_superseded(generation) {
        return Err("Playback superseded by newer track".into());
    }
    let query = build_search_query(track);
    let clean_fallback_q = build_clean_fallback_query(track);
    let t_low = track.title.to_lowercase();
    let primary_artist_owned = crate::lyrics::primary_artist_name(&track.artist).to_lowercase();
    let primary_artist = primary_artist_owned.trim();

    let prov_norm = provider_id.trim().to_ascii_lowercase();
    match prov_norm.as_str() {
        "youtube_embed" => {
            if track.provider == ProviderKind::Youtube {
                return youtube::resolve_embed_fallback(client, &track.source_id).await;
            }
            if let Ok(cands) = youtube::search_songs(client, &query, 5).await {
                let ranked = rank_matching_candidates(
                    cands,
                    &t_low,
                    primary_artist,
                    track.duration_ms,
                    None,
                );
                if let Some(best) = ranked.into_iter().next() {
                    return youtube::resolve_embed_fallback(client, &best.source_id).await;
                }
            }
            Err("No embeddable YouTube video matched".into())
        }
        "youtube" => {
            let mut tried_ids = HashSet::new();
            if track.provider == ProviderKind::Youtube {
                tried_ids.insert(track.source_id.clone());
            }

            // Query YouTube Music songs and YouTube web audio concurrently instead of burning 2 sequential waits
            let audio_q = format!("{query} audio");
            let (songs_res, web_res) = tokio::join!(
                tokio::time::timeout(Duration::from_secs(20), youtube::search_songs(client, &query, 6)),
                tokio::time::timeout(Duration::from_secs(20), youtube::search_web_videos(client, &audio_q, 6)),
            );
            let mut combined = Vec::new();
            let mut search_err: Option<String> = None;
            match songs_res {
                Ok(Ok(cands)) => combined.extend(cands),
                Ok(Err(e)) => search_err = Some(e),
                Err(_) => search_err = Some("YouTube Music search timed out".into()),
            }
            match web_res {
                Ok(Ok(cands)) => combined.extend(cands),
                Ok(Err(e)) => {
                    if search_err.is_none() {
                        search_err = Some(e);
                    }
                }
                Err(_) => {
                    if search_err.is_none() {
                        search_err = Some("YouTube web search timed out".into());
                    }
                }
            }
            let mut ranked = rank_matching_candidates(
                combined,
                &t_low,
                primary_artist,
                track.duration_ms,
                Some(&tried_ids),
            );

            if ranked.is_empty() {
                if let Some(ref cq) = clean_fallback_q {
                    if let Ok(Ok(cands)) =
                        tokio::time::timeout(Duration::from_secs(12), youtube::search_songs(client, cq, 6)).await
                    {
                        ranked = rank_matching_candidates(
                            cands,
                            &t_low,
                            primary_artist,
                            track.duration_ms,
                            Some(&tried_ids),
                        );
                    }
                }
            }

            if ranked.is_empty() {
                return Err(search_err.unwrap_or_else(|| "No YouTube search candidates matched".into()));
            }

            let mut last_err = String::from("No unlocked YouTube stream matched");
            for (idx, cand) in ranked.into_iter().take(2).enumerate() {
                if is_superseded(generation) {
                    return Err("Playback superseded by newer track".into());
                }
                tried_ids.insert(cand.source_id.clone());
                let cand_cap = if idx == 0 {
                    Duration::from_secs(28)
                } else {
                    Duration::from_secs(18)
                };
                match tokio::time::timeout(
                    cand_cap,
                    youtube::resolve_audio_stream_with_media(
                        client,
                        media_client,
                        &cand.source_id,
                        accounts,
                    ),
                )
                .await
                {
                    Ok(Ok(stream)) => return Ok(stream),
                    Ok(Err(e)) => last_err = e,
                    Err(_) => last_err = "YouTube stream probe timed out".into(),
                }
            }
            Err(last_err)
        }
        "soundcloud" => {
            let candidates =
                soundcloud::search_with_policy(client, &query, 10, accounts, true).await?;
            let mut ranked = rank_matching_candidates(
                candidates,
                &t_low,
                primary_artist,
                track.duration_ms,
                None,
            );
            if ranked.is_empty() {
                if let Some(ref cq) = clean_fallback_q {
                    if let Ok(cands) =
                        soundcloud::search_with_policy(client, cq, 8, accounts, true).await
                    {
                        ranked = rank_matching_candidates(
                            cands,
                            &t_low,
                            primary_artist,
                            track.duration_ms,
                            None,
                        );
                    }
                }
            }
            for cand in ranked.into_iter().take(3) {
                if is_superseded(generation) {
                    return Err("Playback superseded by newer track".into());
                }
                if let Ok(stream) = soundcloud::resolve_audio_stream_with_media(
                    client,
                    media_client,
                    &cand.source_id,
                    accounts,
                )
                .await
                {
                    return Ok(stream);
                }
            }
            Err("No full SoundCloud stream matched".into())
        }
        "jiosaavn" => {
            let candidates = jiosaavn::search(client, &query, 6).await?;
            let mut ranked = rank_matching_candidates(
                candidates,
                &t_low,
                primary_artist,
                track.duration_ms,
                None,
            );
            if ranked.is_empty() {
                if let Some(ref cq) = clean_fallback_q {
                    if let Ok(cands) = jiosaavn::search(client, cq, 6).await {
                        ranked = rank_matching_candidates(
                            cands,
                            &t_low,
                            primary_artist,
                            track.duration_ms,
                            None,
                        );
                    }
                }
            }
            for cand in ranked.into_iter().take(2) {
                if is_superseded(generation) {
                    return Err("Playback superseded by newer track".into());
                }
                if let Ok(stream) = jiosaavn::resolve_audio_stream(media_client, &cand.source_id).await {
                    return Ok(stream);
                }
            }
            Err("No JioSaavn stream matched".into())
        }
        "audius" => {
            let candidates = audius::search(client, &query, 6).await?;
            let mut ranked = rank_matching_candidates(
                candidates,
                &t_low,
                primary_artist,
                track.duration_ms,
                None,
            );
            if ranked.is_empty() {
                if let Some(ref cq) = clean_fallback_q {
                    if let Ok(cands) = audius::search(client, cq, 6).await {
                        ranked = rank_matching_candidates(
                            cands,
                            &t_low,
                            primary_artist,
                            track.duration_ms,
                            None,
                        );
                    }
                }
            }
            for cand in ranked.into_iter().take(2) {
                if is_superseded(generation) {
                    return Err("Playback superseded by newer track".into());
                }
                if let Ok(stream) = audius::resolve_audio_stream(media_client, &cand.source_id).await {
                    return Ok(stream);
                }
            }
            Err("No Audius stream matched".into())
        }
        "jamendo" => {
            let candidates = jamendo::search(client, &query, 5, accounts).await?;
            let ranked = rank_matching_candidates(
                candidates,
                &t_low,
                primary_artist,
                track.duration_ms,
                None,
            );
            if let Some(best) = ranked.into_iter().next() {
                return jamendo::resolve_audio_stream(media_client, &best.source_id).await;
            }
            Err("No Jamendo stream matched".into())
        }
        "archive" => {
            let candidates = archive::search(client, &query, 4).await?;
            let ranked = rank_matching_candidates(
                candidates,
                &t_low,
                primary_artist,
                track.duration_ms,
                None,
            );
            if let Some(best) = ranked.into_iter().next() {
                return archive::resolve_audio_stream_with_media(
                    client,
                    media_client,
                    &best.source_id,
                )
                .await;
            }
            Err("No Archive.org stream matched".into())
        }
        _ => Err(format!("Unsupported provider: {provider_id}")),
    }
}

async fn resolve_via_provider(
    client: &Client,
    media_client: &Client,
    provider_id: &str,
    track: &Track,
    accounts: &LinkedAccounts,
    generation: Option<u64>,
    max_budget: Duration,
) -> Result<ResolvedStream, String> {
    let provider_budget = match provider_id.trim().to_ascii_lowercase().as_str() {
        "youtube" => YT_PROVIDER_BUDGET,
        "soundcloud" => SC_PROVIDER_BUDGET,
        _ => OTHER_PROVIDER_BUDGET,
    }
    .min(max_budget);
    if provider_budget.is_zero() {
        return Err(format!("{provider_id} skipped: cascade deadline reached"));
    }
    tokio::time::timeout(
        provider_budget,
        resolve_via_provider_inner(client, media_client, provider_id, track, accounts, generation),
    )
    .await
    .unwrap_or_else(|_| Err(format!("{provider_id} timed out")))
}

pub async fn resolve_track_stream(
    client: &Client,
    track: &Track,
    cache: &StreamCache,
    accounts: &LinkedAccounts,
    force_refresh: bool,
    preferred_provider: Option<&str>,
) -> Result<ResolvedStream, String> {
    resolve_track_stream_internal(
        client,
        client,
        track,
        cache,
        accounts,
        force_refresh,
        preferred_provider,
        None,
        FULL_CASCADE_BUDGET,
    )
    .await
}

pub async fn resolve_track_stream_prefetch(
    client: &Client,
    media_client: &Client,
    track: &Track,
    cache: &StreamCache,
    accounts: &LinkedAccounts,
) -> Result<ResolvedStream, String> {
    let gen = PLAY_GENERATION.load(Ordering::SeqCst);
    tokio::select! {
        biased;
        _ = wait_until_gen_changes(gen) => {
            Err("Playback superseded by newer track".into())
        }
        res = resolve_track_stream_internal(
            client,
            media_client,
            track,
            cache,
            accounts,
            false,
            None,
            Some(gen),
            PREFETCH_CASCADE_BUDGET,
        ) => res
    }
}

pub async fn resolve_track_stream_with_gen(
    client: &Client,
    media_client: &Client,
    track: &Track,
    cache: &StreamCache,
    accounts: &LinkedAccounts,
    force_refresh: bool,
    preferred_provider: Option<&str>,
    generation: Option<u64>,
) -> Result<ResolvedStream, String> {
    resolve_track_stream_internal(
        client,
        media_client,
        track,
        cache,
        accounts,
        force_refresh,
        preferred_provider,
        generation,
        FULL_CASCADE_BUDGET,
    )
    .await
}

async fn resolve_track_stream_internal(
    client: &Client,
    media_client: &Client,
    track: &Track,
    cache: &StreamCache,
    accounts: &LinkedAccounts,
    force_refresh: bool,
    preferred_provider: Option<&str>,
    generation: Option<u64>,
    total_budget: Duration,
) -> Result<ResolvedStream, String> {
    let pref_key = preferred_provider.unwrap_or("auto");
    let cache_key = format!("{:?}:{}:{pref_key}", track.provider, track.id);
    let now = epoch_now();

    if force_refresh {
        cache.write().await.remove(&cache_key);
    } else if let Some(hit) = cache.read().await.get(&cache_key).cloned() {
        if now.saturating_sub(hit.cached_at_epoch) < STREAM_TTL_SECS {
            return Ok(hit);
        }
    }

    // Single-flight coalescing with tight superseded checks so slow prefetch never traps active playback.
    let _leader_guard = if !force_refresh {
        let mut wait_rounds = 0u8;
        loop {
            if is_superseded(generation) {
                return Err("Playback superseded by newer track".into());
            }
            match enter_resolve_flight(&cache_key) {
                FlightSlot::Leader(guard) => break Some(guard),
                FlightSlot::Follower(notify) => {
                    let _ = tokio::time::timeout(Duration::from_secs(5), notify.notified()).await;
                    if is_superseded(generation) {
                        return Err("Playback superseded by newer track".into());
                    }
                    let now_after = epoch_now();
                    if let Some(hit) = cache.read().await.get(&cache_key).cloned() {
                        if now_after.saturating_sub(hit.cached_at_epoch) < STREAM_TTL_SECS {
                            return Ok(hit);
                        }
                    }
                    wait_rounds += 1;
                    if wait_rounds >= 2 {
                        if let FlightSlot::Leader(guard) = enter_resolve_flight(&cache_key) {
                            break Some(guard);
                        }
                        return Err("Stream resolution busy; please retry".into());
                    }
                }
            }
        }
    } else {
        None
    };

    resolve_track_stream_uncached(
        client,
        media_client,
        track,
        cache,
        accounts,
        preferred_provider,
        &cache_key,
        now,
        generation,
        total_budget,
    )
    .await
}

async fn resolve_track_stream_uncached(
    client: &Client,
    media_client: &Client,
    track: &Track,
    cache: &StreamCache,
    accounts: &LinkedAccounts,
    preferred_provider: Option<&str>,
    cache_key: &str,
    now: u64,
    generation: Option<u64>,
    total_budget: Duration,
) -> Result<ResolvedStream, String> {
    let deadline = Instant::now() + total_budget;
    let remaining = || deadline.saturating_duration_since(Instant::now());

    // If user explicitly picked a provider from Source Switcher
    if let Some(pref) = preferred_provider {
        if !pref.is_empty() && pref != "auto" {
            let resolved = resolve_via_provider(
                client,
                media_client,
                pref,
                track,
                accounts,
                generation,
                remaining(),
            )
            .await?;
            insert_stream_cache(cache, cache_key.to_string(), resolved.clone(), now).await;
            return Ok(resolved);
        }
    }

    // Try direct playback on track's native provider first (strictly capped so fallback always gets full time)
    if should_try_direct_provider(track.provider, accounts) && !is_superseded(generation) {
        let direct_budget = if track.provider == ProviderKind::Youtube {
            YT_DIRECT_BUDGET
        } else if track.provider == ProviderKind::Soundcloud {
            SC_PROVIDER_BUDGET
        } else {
            OTHER_PROVIDER_BUDGET
        }
        .min(remaining());
        if !direct_budget.is_zero() {
            if let Ok(Ok(stream)) = tokio::time::timeout(
                direct_budget,
                resolve_direct(client, media_client, track, accounts),
            )
            .await
            {
                insert_stream_cache(cache, cache_key.to_string(), stream.clone(), now).await;
                return Ok(stream);
            }
        }
    }

    // Build enabled provider order (guaranteed slices; never let YouTube starve SoundCloud/JioSaavn/Audius)
    let raw_order: Vec<String> = if accounts.provider_order.is_empty() {
        LinkedAccounts::default().provider_order
    } else {
        accounts.provider_order.clone()
    };
    let order: Vec<String> = raw_order
        .into_iter()
        .filter(|p| {
            is_provider_enabled(accounts, p)
                && !(p.eq_ignore_ascii_case("jamendo")
                    && accounts.jamendo_client_id.trim().is_empty())
        })
        .collect();

    let mut errors = Vec::new();
    let mut skip_providers: HashSet<String> = HashSet::new();

    // Fast hedged failover: when both YouTube and SoundCloud are enabled at the top of the cascade,
    // race YouTube search and SoundCloud concurrently (preferring YouTube within a brief 450ms grace).
    if order.len() >= 2
        && order[0].eq_ignore_ascii_case("youtube")
        && order[1].eq_ignore_ascii_case("soundcloud")
        && !is_superseded(generation)
    {
        let rem = remaining();
        if !rem.is_zero() {
            skip_providers.insert("youtube".into());
            skip_providers.insert("soundcloud".into());

            let yt_fut =
                resolve_via_provider(client, media_client, "youtube", track, accounts, generation, rem);
            let sc_fut = resolve_via_provider(
                client,
                media_client,
                "soundcloud",
                track,
                accounts,
                generation,
                rem,
            );
            tokio::pin!(yt_fut, sc_fut);

            let hedged = tokio::select! {
                y = &mut yt_fut => {
                    match y {
                        Ok(stream) => Ok(stream),
                        Err(ye) => match sc_fut.await {
                            Ok(stream) => Ok(stream),
                            Err(se) => Err((ye, se)),
                        },
                    }
                }
                s = &mut sc_fut => {
                    match s {
                        Ok(sc_stream) => {
                            if let Ok(Ok(yt_stream)) = tokio::time::timeout(Duration::from_millis(450), &mut yt_fut).await {
                                Ok(yt_stream)
                            } else {
                                Ok(sc_stream)
                            }
                        }
                        Err(se) => match yt_fut.await {
                            Ok(stream) => Ok(stream),
                            Err(ye) => Err((ye, se)),
                        },
                    }
                }
            };

            match hedged {
                Ok(stream) => {
                    insert_stream_cache(cache, cache_key.to_string(), stream.clone(), now).await;
                    return Ok(stream);
                }
                Err((ye, se)) => {
                    errors.push(format!("youtube: {ye}"));
                    errors.push(format!("soundcloud: {se}"));
                }
            }
        }
    }

    for prov_id in &order {
        if skip_providers.contains(&prov_id.to_ascii_lowercase()) {
            continue;
        }
        if is_superseded(generation) {
            return Err("Playback superseded by newer track".into());
        }
        let rem = remaining();
        if rem.is_zero() {
            errors.push("cascade deadline reached".into());
            break;
        }
        match resolve_via_provider(
            client,
            media_client,
            prov_id,
            track,
            accounts,
            generation,
            rem,
        )
        .await
        {
            Ok(stream) => {
                insert_stream_cache(cache, cache_key.to_string(), stream.clone(), now).await;
                return Ok(stream);
            }
            Err(e) => errors.push(format!("{prov_id}: {e}")),
        }
    }

    // Final fallback for YouTube-exclusive tracks (indie game OSTs, UTAU/Vocaloid originals, fan songs)
    // when no direct audio provider matched or passed full-stream verification.
    if is_provider_enabled(accounts, "youtube") && !is_superseded(generation) {
        let embed_vid = if track.provider == ProviderKind::Youtube {
            Some(track.source_id.clone())
        } else {
            let query = build_search_query(track);
            let t_low = track.title.to_lowercase();
            let pa_owned = crate::lyrics::primary_artist_name(&track.artist).to_lowercase();
            let pa = pa_owned.trim();
            if let Ok(Ok(cands)) =
                tokio::time::timeout(Duration::from_secs(8), youtube::search_songs(client, &query, 5)).await
            {
                rank_matching_candidates(cands, &t_low, pa, track.duration_ms, None)
                    .into_iter()
                    .next()
                    .map(|c| c.source_id)
            } else {
                None
            }
        };
        if let Some(vid) = embed_vid {
            if let Ok(embed_stream) = youtube::resolve_embed_fallback(client, &vid).await {
                insert_stream_cache(cache, cache_key.to_string(), embed_stream.clone(), now).await;
                return Ok(embed_stream);
            }
        }
    }

    Err(format!(
        "No playable stream found for \"{}\" ({}). Open Sources & Accounts to link SoundCloud or try an alternate source.",
        track.title,
        errors.into_iter().take(6).collect::<Vec<_>>().join(" | ")
    ))
}

pub async fn find_alternate_sources(
    client: &Client,
    track: &Track,
    accounts: &LinkedAccounts,
) -> Result<Vec<Track>, String> {
    let query = build_search_query(track);
    let audio_q = format!("{query} audio");
    let yt_enabled = is_provider_enabled(accounts, "youtube");
    let sc_enabled = is_provider_enabled(accounts, "soundcloud");
    let js_enabled = is_provider_enabled(accounts, "jiosaavn");
    let au_enabled = is_provider_enabled(accounts, "audius");

    let (yt_m, yt_v, sc, js, au) = tokio::join!(
        async {
            if !yt_enabled {
                return Vec::new();
            }
            tokio::time::timeout(Duration::from_secs(9), youtube::search_songs(client, &query, 4))
                .await
                .ok()
                .and_then(|r| r.ok())
                .unwrap_or_default()
        },
        async {
            if !yt_enabled {
                return Vec::new();
            }
            tokio::time::timeout(
                Duration::from_secs(9),
                youtube::search_web_videos(client, &audio_q, 4),
            )
            .await
            .ok()
            .and_then(|r| r.ok())
            .unwrap_or_default()
        },
        async {
            if !sc_enabled {
                return Vec::new();
            }
            tokio::time::timeout(
                Duration::from_secs(9),
                soundcloud::search(client, &query, 5, accounts),
            )
            .await
            .ok()
            .and_then(|r| r.ok())
            .unwrap_or_default()
        },
        async {
            if !js_enabled {
                return Vec::new();
            }
            tokio::time::timeout(Duration::from_secs(9), jiosaavn::search(client, &query, 4))
                .await
                .ok()
                .and_then(|r| r.ok())
                .unwrap_or_default()
        },
        async {
            if !au_enabled {
                return Vec::new();
            }
            tokio::time::timeout(Duration::from_secs(9), audius::search(client, &query, 4))
                .await
                .ok()
                .and_then(|r| r.ok())
                .unwrap_or_default()
        },
    );

    let mut all = Vec::new();
    all.extend(yt_m);
    all.extend(yt_v);
    all.extend(sc);
    all.extend(js);
    all.extend(au);

    let t_low = track.title.to_lowercase();
    let pa_owned = crate::lyrics::primary_artist_name(&track.artist).to_lowercase();
    let primary_artist = pa_owned.trim();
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
    let probe_timeout = Duration::from_secs(20);
    let timeout_detail = format!("Timed out after {}s", probe_timeout.as_secs());

    let probe_yt = async {
        let t0 = Instant::now();
        match tokio::time::timeout(probe_timeout, youtube::search_songs(client, "Daft Punk", 1)).await
        {
            Ok(Ok(v)) if !v.is_empty() => ProviderHealth {
                id: "youtube".into(),
                name: "YouTube Music".into(),
                ok: true,
                latency_ms: t0.elapsed().as_millis() as u64,
                detail: "Direct AAC + Up Next Auto-Radio active".into(),
            },
            Ok(Ok(_)) => ProviderHealth {
                id: "youtube".into(),
                name: "YouTube Music".into(),
                ok: false,
                latency_ms: t0.elapsed().as_millis() as u64,
                detail: "Search returned empty".into(),
            },
            Ok(Err(e)) => ProviderHealth {
                id: "youtube".into(),
                name: "YouTube Music".into(),
                ok: false,
                latency_ms: t0.elapsed().as_millis() as u64,
                detail: e,
            },
            Err(_) => ProviderHealth {
                id: "youtube".into(),
                name: "YouTube Music".into(),
                ok: false,
                latency_ms: t0.elapsed().as_millis() as u64,
                detail: timeout_detail.clone(),
            },
        }
    };

    let probe_sc = async {
        let t0 = Instant::now();
        match tokio::time::timeout(
            probe_timeout,
            soundcloud::search(client, "HOME Resonance", 1, accounts),
        )
        .await
        {
            Ok(Ok(v)) if !v.is_empty() => ProviderHealth {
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
            Ok(Ok(_)) => ProviderHealth {
                id: "soundcloud".into(),
                name: "SoundCloud".into(),
                ok: false,
                latency_ms: t0.elapsed().as_millis() as u64,
                detail: "No tracks returned".into(),
            },
            Ok(Err(e)) => ProviderHealth {
                id: "soundcloud".into(),
                name: "SoundCloud".into(),
                ok: false,
                latency_ms: t0.elapsed().as_millis() as u64,
                detail: e,
            },
            Err(_) => ProviderHealth {
                id: "soundcloud".into(),
                name: "SoundCloud".into(),
                ok: false,
                latency_ms: t0.elapsed().as_millis() as u64,
                detail: timeout_detail.clone(),
            },
        }
    };

    let probe_js = async {
        let t0 = Instant::now();
        match tokio::time::timeout(probe_timeout, jiosaavn::search(client, "Weeknd", 1)).await {
            Ok(Ok(v)) if !v.is_empty() => ProviderHealth {
                id: "jiosaavn".into(),
                name: "JioSaavn".into(),
                ok: true,
                latency_ms: t0.elapsed().as_millis() as u64,
                detail: "320/160/96k AAC ready".into(),
            },
            Ok(Ok(_)) => ProviderHealth {
                id: "jiosaavn".into(),
                name: "JioSaavn".into(),
                ok: false,
                latency_ms: t0.elapsed().as_millis() as u64,
                detail: "Empty response".into(),
            },
            Ok(Err(e)) => ProviderHealth {
                id: "jiosaavn".into(),
                name: "JioSaavn".into(),
                ok: false,
                latency_ms: t0.elapsed().as_millis() as u64,
                detail: e,
            },
            Err(_) => ProviderHealth {
                id: "jiosaavn".into(),
                name: "JioSaavn".into(),
                ok: false,
                latency_ms: t0.elapsed().as_millis() as u64,
                detail: timeout_detail.clone(),
            },
        }
    };

    let probe_au = async {
        let t0 = Instant::now();
        match tokio::time::timeout(probe_timeout, audius::fetch_trending(client, 1)).await {
            Ok(Ok(v)) if !v.is_empty() => ProviderHealth {
                id: "audius".into(),
                name: "Audius".into(),
                ok: true,
                latency_ms: t0.elapsed().as_millis() as u64,
                detail: "320k MP3 decentralized nodes online".into(),
            },
            Ok(Ok(_)) => ProviderHealth {
                id: "audius".into(),
                name: "Audius".into(),
                ok: false,
                latency_ms: t0.elapsed().as_millis() as u64,
                detail: "No tracks returned".into(),
            },
            Ok(Err(e)) => ProviderHealth {
                id: "audius".into(),
                name: "Audius".into(),
                ok: false,
                latency_ms: t0.elapsed().as_millis() as u64,
                detail: e,
            },
            Err(_) => ProviderHealth {
                id: "audius".into(),
                name: "Audius".into(),
                ok: false,
                latency_ms: t0.elapsed().as_millis() as u64,
                detail: timeout_detail.clone(),
            },
        }
    };

    let probe_radio = async {
        let t0 = Instant::now();
        match tokio::time::timeout(probe_timeout, radiobrowser::fetch_featured_stations(client, 1))
            .await
        {
            Ok(Ok(v)) if !v.is_empty() => ProviderHealth {
                id: "radio".into(),
                name: "Live Radio".into(),
                ok: true,
                latency_ms: t0.elapsed().as_millis() as u64,
                detail: "24/7 global stations online".into(),
            },
            Ok(Ok(_)) => ProviderHealth {
                id: "radio".into(),
                name: "Live Radio".into(),
                ok: false,
                latency_ms: t0.elapsed().as_millis() as u64,
                detail: "No stations returned".into(),
            },
            Ok(Err(e)) => ProviderHealth {
                id: "radio".into(),
                name: "Live Radio".into(),
                ok: false,
                latency_ms: t0.elapsed().as_millis() as u64,
                detail: e,
            },
            Err(_) => ProviderHealth {
                id: "radio".into(),
                name: "Live Radio".into(),
                ok: false,
                latency_ms: t0.elapsed().as_millis() as u64,
                detail: timeout_detail.clone(),
            },
        }
    };

    let probe_dz = async {
        let t0 = Instant::now();
        match tokio::time::timeout(probe_timeout, deezer::search(client, "Daft Punk", 1)).await {
            Ok(Ok(v)) if !v.is_empty() => ProviderHealth {
                id: "deezer".into(),
                name: "Deezer Catalog".into(),
                ok: true,
                latency_ms: t0.elapsed().as_millis() as u64,
                detail: "Catalog & playlist importer ready".into(),
            },
            Ok(Ok(_)) => ProviderHealth {
                id: "deezer".into(),
                name: "Deezer Catalog".into(),
                ok: false,
                latency_ms: t0.elapsed().as_millis() as u64,
                detail: "No matches".into(),
            },
            Ok(Err(e)) => ProviderHealth {
                id: "deezer".into(),
                name: "Deezer Catalog".into(),
                ok: false,
                latency_ms: t0.elapsed().as_millis() as u64,
                detail: e,
            },
            Err(_) => ProviderHealth {
                id: "deezer".into(),
                name: "Deezer Catalog".into(),
                ok: false,
                latency_ms: t0.elapsed().as_millis() as u64,
                detail: timeout_detail.clone(),
            },
        }
    };

    let probe_sp = async {
        let t0 = Instant::now();
        match tokio::time::timeout(
            probe_timeout,
            spotify::import_spotify_url(
                client,
                "https://open.spotify.com/album/4m2880jivSbbyEGAKfITCa",
                accounts,
            ),
        )
        .await
        {
            Ok(Ok(pl)) => ProviderHealth {
                id: "spotify".into(),
                name: "Spotify Importer".into(),
                ok: true,
                latency_ms: t0.elapsed().as_millis() as u64,
                detail: format!("Embed scraper ready ({} tracks verified)", pl.tracks.len()),
            },
            Ok(Err(e)) => ProviderHealth {
                id: "spotify".into(),
                name: "Spotify Importer".into(),
                ok: false,
                latency_ms: t0.elapsed().as_millis() as u64,
                detail: e,
            },
            Err(_) => ProviderHealth {
                id: "spotify".into(),
                name: "Spotify Importer".into(),
                ok: false,
                latency_ms: t0.elapsed().as_millis() as u64,
                detail: timeout_detail.clone(),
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
