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
use std::sync::{atomic::{AtomicU64, Ordering}, Arc, LazyLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::sync::RwLock;

use crate::cache::{FlightSlot, SingleFlight, SingleFlightCache};
pub(crate) use crate::http_util::enc_query as enc_q;
use crate::listenbrainz;
use crate::models::{ImportedPlaylist, LinkedAccounts, ProviderHealth, ProviderKind, ResolvedStream, Track};
use crate::text_util::{
    ascii_lower_with, base_title_without_version, contains_whole_phrase, detect_title_mashup_flag,
    detect_variant_flags, fold_diacritics_lower, is_placeholder_artist, VariantFlags,
};

#[cfg(target_os = "macos")]
pub(crate) const UA_WEB: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
#[cfg(not(target_os = "macos"))]
pub(crate) const UA_WEB: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36";

const STREAM_TTL_SECS: u64 = 7_200;
const MAX_STREAM_CACHE_ENTRIES: usize = 64;
const FULL_CASCADE_BUDGET: Duration = Duration::from_secs(90);
const YT_DIRECT_BUDGET: Duration = Duration::from_secs(30);
const YT_PROVIDER_BUDGET: Duration = Duration::from_secs(42);
const SC_PROVIDER_BUDGET: Duration = Duration::from_secs(38);
const OTHER_PROVIDER_BUDGET: Duration = Duration::from_secs(28);
const PREFETCH_CASCADE_BUDGET: Duration = Duration::from_secs(32);
const MIN_MATCH_SCORE: i32 = 24;

pub(crate) fn epoch_now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

pub(crate) fn is_soundcloud_url(raw: &str) -> bool {
    let trimmed = raw.trim();
    if let Ok(u) = url::Url::parse(trimmed) {
        if let Some(h) = u.host_str() {
            let hl = h.to_ascii_lowercase();
            return (hl == "soundcloud.com" || hl.ends_with(".soundcloud.com")) && u.path().len() > 1;
        }
    }
    let low = trimmed.to_ascii_lowercase();
    low.starts_with("soundcloud.com/") || low.starts_with("www.soundcloud.com/") || low.starts_with("m.soundcloud.com/")
}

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
        if PLAY_GENERATION.load(Ordering::SeqCst) != gen { return; }
        notified.await;
    }
}

fn is_superseded(generation: Option<u64>) -> bool {
    generation.map(|g| PLAY_GENERATION.load(Ordering::SeqCst) != g).unwrap_or(false)
}

pub type StreamCache = Arc<RwLock<HashMap<String, ResolvedStream>>>;
pub fn new_stream_cache() -> StreamCache { Arc::new(RwLock::new(HashMap::with_capacity(MAX_STREAM_CACHE_ENTRIES))) }

pub async fn purge_stream_cache(cache: &StreamCache) {
    let now = epoch_now();
    let mut st = cache.write().await;
    st.retain(|_, v| now.saturating_sub(v.cached_at_epoch) < STREAM_TTL_SECS);
    st.shrink_to_fit();
}

async fn insert_stream_cache(cache: &StreamCache, key: String, mut stream: ResolvedStream, now: u64) {
    stream.warmed_head = None;
    let mut g = cache.write().await;
    g.retain(|_, v| now.saturating_sub(v.cached_at_epoch) < STREAM_TTL_SECS);
    while g.len() >= MAX_STREAM_CACHE_ENTRIES {
        let Some(k) = g.iter().min_by_key(|(_, v)| v.cached_at_epoch).map(|(k, _)| k.clone()) else { break; };
        g.remove(&k);
    }
    g.insert(key, stream);
}

fn is_provider_enabled(accounts: &LinkedAccounts, id: &str) -> bool {
    !accounts.disabled_providers.iter().any(|d| d.eq_ignore_ascii_case(id))
}

pub(crate) fn should_try_direct_provider(kind: ProviderKind, accounts: &LinkedAccounts) -> bool {
    let id = match kind {
        ProviderKind::Youtube => Some("youtube"),
        ProviderKind::Soundcloud => Some("soundcloud"),
        ProviderKind::Audius => Some("audius"),
        ProviderKind::Jiosaavn => Some("jiosaavn"),
        ProviderKind::Jamendo => Some("jamendo"),
        ProviderKind::Archive => Some("archive"),
        _ => None,
    };
    id.map(|p| is_provider_enabled(accounts, p)).unwrap_or(true)
}

/// Zero-allocation stack ASCII alnum-word normalizer; falls back to owned String only for non-ASCII or >256B.
enum NormStr<'a> { Stack(&'a str), Heap(String) }
impl<'a> NormStr<'a> {
    #[inline] fn as_str(&self) -> &str { match self { Self::Stack(s) => s, Self::Heap(s) => s } }
}

#[inline]
fn normalize_alnum_fast<'a>(raw: &str, buf: &'a mut [u8; 256]) -> NormStr<'a> {
    if raw.is_ascii() && raw.len() <= 256 {
        let mut len = 0usize;
        let mut need_space = false;
        for &b in raw.as_bytes() {
            if b.is_ascii_alphanumeric() {
                if need_space && len > 0 { buf[len] = b' '; len += 1; }
                buf[len] = b.to_ascii_lowercase();
                len += 1;
                need_space = false;
            } else if len > 0 {
                need_space = true;
            }
        }
        return NormStr::Stack(std::str::from_utf8(&buf[..len]).unwrap_or(""));
    }
    let folded = fold_diacritics_lower(raw);
    let mut out = String::with_capacity(folded.len());
    let mut need_space = false;
    for ch in folded.chars() {
        if ch.is_alphanumeric() {
            if need_space && !out.is_empty() { out.push(' '); }
            out.push(ch);
            need_space = false;
        } else if !out.is_empty() {
            need_space = true;
        }
    }
    NormStr::Heap(out)
}

#[inline]
fn strip_channel_suffix_slice(artist: &str) -> &str {
    let trimmed = artist.trim();
    ascii_lower_with(trimmed, |low| {
        for suffix in [" - topic", " – topic", " — topic", " - official"] {
            if low.ends_with(suffix) && trimmed.len() > suffix.len() {
                return trimmed[..trimmed.len() - suffix.len()].trim();
            }
        }
        trimmed
    })
}

#[inline]
fn primary_artist_slice(artist: &str) -> &str {
    let base = strip_channel_suffix_slice(artist);
    let end = ascii_lower_with(base, |low| {
        let mut end = base.len();
        for sep in [",", " & ", " feat.", " ft.", " feat ", " ft ", " x ", " / "] {
            if let Some(idx) = low[..end].find(sep) {
                if idx > 0 { end = idx; }
            }
        }
        end
    });
    strip_channel_suffix_slice(&base[..end])
}

#[inline]
fn score_norm_with_target_raw(
    target_raw: &str, t_fold: &str, pa_fold: &str, target_duration_ms: u64, cand: &Track,
) -> i32 {
    let (mut cb1, mut cb2) = ([0u8; 256], [0u8; 256]);
    let ct_n = normalize_alnum_fast(&cand.title, &mut cb1);
    let ca_n = normalize_alnum_fast(strip_channel_suffix_slice(&cand.artist), &mut cb2);
    let (c_title, c_artist) = (ct_n.as_str(), ca_n.as_str());

    // Strict variant gate across candidate title, artist, and album (Bugs #1, #2, #3):
    // Hard-reject undesired instrumentals / off-vocals / karaoke / piano covers / backing tracks.
    let target_flags = detect_variant_flags(target_raw);
    let cand_flags = detect_variant_flags(&cand.title)
        .union(detect_variant_flags(&cand.artist))
        .union(detect_variant_flags(&cand.album));
    let extra = cand_flags.extra_over(target_flags);
    if extra.has(VariantFlags::INSTRUMENTAL) {
        return -500;
    }

    let mut score: i32 = 0;
    let target_mashup = detect_title_mashup_flag(target_raw);
    let cand_mashup = detect_title_mashup_flag(&cand.title);
    if cand_mashup && !target_mashup {
        score -= 95;
    }

    if !t_fold.is_empty() && !c_title.is_empty() {
        if c_title == t_fold {
            score += 65;
        } else if contains_whole_phrase(c_title, t_fold) || contains_whole_phrase(t_fold, c_title) {
            score += 42;
        } else {
            let mut overlap = 0i32;
            for tw in t_fold.split(' ') {
                if (if tw.is_ascii() { tw.len() } else { tw.chars().count() }) > 2
                    && c_title.split(' ').any(|cw| cw == tw)
                {
                    overlap += 1;
                }
            }
            score += overlap * 12;
        }
    }
    if !pa_fold.is_empty() && !is_placeholder_artist(pa_fold) {
        let artist_field_match = contains_whole_phrase(c_artist, pa_fold)
            || (c_artist.chars().count() >= 3 && contains_whole_phrase(pa_fold, c_artist));
        if artist_field_match {
            score += 38;
        } else if contains_whole_phrase(c_title, pa_fold) {
            score += 18;
        }
    }
    if target_duration_ms > 0 && cand.duration_ms > 0 {
        let diff = target_duration_ms.abs_diff(cand.duration_ms);
        if diff <= 5_000 {
            score += 24;
        } else if diff <= 10_000 {
            score += 14;
        } else if diff <= 15_000 {
            score += 4;
        } else if diff <= 25_000 {
            score -= 18;
        } else if target_duration_ms > 30_000 && diff > 35_000 {
            // Hard-reject candidates whose duration diverges drastically (>35s) from known studio duration.
            return -250;
        } else {
            score -= 36;
        }
    }
    if extra.has(VariantFlags::COVER) { score -= 110; }
    if extra.has(VariantFlags::TEMPO) { score -= 110; }
    if extra.has(VariantFlags::LIVE) { score -= 75; }
    if extra.has(VariantFlags::ACOUSTIC) { score -= 65; }
    if extra.has(VariantFlags::REMIX) { score -= 70; }
    if extra.has(
        VariantFlags::LANG_JP
            | VariantFlags::LANG_EN
            | VariantFlags::LANG_KR
            | VariantFlags::LANG_ZH
            | VariantFlags::LANG_ES,
    ) {
        score -= 75;
    }
    score
}

pub fn score_candidate(target_title: &str, target_artist: &str, target_duration_ms: u64, cand: &Track) -> i32 {
    let (mut tb1, mut tb2) = ([0u8; 256], [0u8; 256]);
    let t_fold = normalize_alnum_fast(target_title, &mut tb1);
    let pa_fold = normalize_alnum_fast(primary_artist_slice(target_artist), &mut tb2);
    score_norm_with_target_raw(target_title, t_fold.as_str(), pa_fold.as_str(), target_duration_ms, cand)
}

pub(crate) fn passes_candidate_match(clean_t: &str, pa_fold: &str, primary_raw_len: usize, score: i32, cand: &Track) -> bool {
    if score < MIN_MATCH_SCORE { return false; }
    let (mut cb1, mut cb2) = ([0u8; 256], [0u8; 256]);
    let ct_n = normalize_alnum_fast(&cand.title, &mut cb1);
    let ca_n = normalize_alnum_fast(strip_channel_suffix_slice(&cand.artist), &mut cb2);
    let (c_title, c_artist) = (ct_n.as_str(), ca_n.as_str());
    let sig_total = clean_t.split(' ').filter(|w| w.chars().count() >= 3).count();
    let sig_hits = clean_t
        .split(' ')
        .filter(|w| w.chars().count() >= 3 && c_title.split(' ').any(|cw| cw == *w))
        .count();
    let token_ratio_ok = sig_total > 0 && sig_hits * 5 >= sig_total * 3;
    let title_ok = !clean_t.is_empty() && !c_title.is_empty() && (
        contains_whole_phrase(c_title, clean_t)
            || (c_title.chars().count() >= 2 && contains_whole_phrase(clean_t, c_title) && (sig_total == 0 || token_ratio_ok))
            || token_ratio_ok
    );
    if !title_ok { return false; }
    if primary_raw_len >= 2
        && !pa_fold.is_empty()
        && !is_placeholder_artist(pa_fold)
    {
        let artist_ok = contains_whole_phrase(c_artist, pa_fold)
            || (c_artist.chars().count() >= 3 && contains_whole_phrase(pa_fold, c_artist))
            || contains_whole_phrase(c_title, pa_fold);
        if !artist_ok {
            return false;
        }
    }
    true
}

/// Strict pre-embed cross-provider verification: allows a third-party direct stream
/// (SoundCloud / JioSaavn / Audius) to preempt official YouTube Embed only when the
/// candidate uploader/artist field matches the target artist, no extra variant/mashup
/// flags exist, and the duration matches within 4 seconds.
pub(crate) fn is_verified_studio_cross_match(track: &Track, cand: &Track) -> bool {
    let target_flags = detect_variant_flags(&track.title);
    let cand_flags = detect_variant_flags(&cand.title)
        .union(detect_variant_flags(&cand.artist))
        .union(detect_variant_flags(&cand.album));
    if cand_flags.extra_over(target_flags).0 != 0 {
        return false;
    }
    if detect_title_mashup_flag(&cand.title) && !detect_title_mashup_flag(&track.title) {
        return false;
    }
    if track.duration_ms > 0 {
        if cand.duration_ms == 0 || track.duration_ms.abs_diff(cand.duration_ms) > 4_000 {
            return false;
        }
    }
    let (mut tb1, mut tb2, mut cb1, mut cb2) = ([0u8; 256], [0u8; 256], [0u8; 256], [0u8; 256]);
    let base_t = base_title_without_version(&track.title);
    let clean_t_n = normalize_alnum_fast(&base_t, &mut tb1);
    let pa_raw = primary_artist_slice(&track.artist);
    let pa_fold_n = normalize_alnum_fast(pa_raw, &mut tb2);
    let c_title_n = normalize_alnum_fast(&cand.title, &mut cb1);
    let c_artist_n = normalize_alnum_fast(strip_channel_suffix_slice(&cand.artist), &mut cb2);
    let (clean_t, pa_fold, c_title, c_artist) = (
        clean_t_n.as_str(),
        pa_fold_n.as_str(),
        c_title_n.as_str(),
        c_artist_n.as_str(),
    );

    if clean_t.is_empty() || c_title.is_empty() {
        return false;
    }
    if !pa_fold.is_empty() && !is_placeholder_artist(pa_fold) {
        if c_artist.is_empty() || is_placeholder_artist(c_artist) {
            return false;
        }
        let artist_field_ok = contains_whole_phrase(c_artist, pa_fold)
            || (c_artist.chars().count() >= 3 && contains_whole_phrase(pa_fold, c_artist));
        if !artist_field_ok {
            return false;
        }
    }
    let exact_or_phrase = c_title == clean_t || contains_whole_phrase(c_title, clean_t);
    if !exact_or_phrase {
        return false;
    }
    let target_words = clean_t.split_whitespace().count();
    let artist_words = pa_fold.split_whitespace().count();
    let cand_words = c_title.split_whitespace().count();
    cand_words <= target_words + artist_words + 4
}

fn merge_search_buckets(pq: &youtube::PreparedQuery, buckets: &[(&[Track], i32)]) -> Vec<Track> {
    let cap: usize = buckets.iter().map(|(b, _)| b.len()).sum();
    let mut all = Vec::with_capacity(cap);
    let mut seq = 0usize;
    for (bucket, prov_tie) in buckets {
        for (idx, t) in bucket.iter().enumerate() {
            let rel = youtube::query_relevance_score_prepared(pq, t);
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
    search_cache: &SingleFlightCache<Vec<Track>>,
    query: &str,
    provider_filter: Option<&str>,
    accounts: &LinkedAccounts,
) -> Result<Vec<Track>, String> {
    search_streaming(client, search_cache, query, provider_filter, accounts, |_| {}).await
}

async fn timeout_search<F>(secs: u64, label: &str, fut: F) -> Result<Vec<Track>, String>
where F: std::future::Future<Output = Result<Vec<Track>, String>> {
    tokio::time::timeout(Duration::from_secs(secs), fut).await
        .unwrap_or_else(|_| Err(format!("{label} search timed out.")))
}

pub async fn search_streaming<F>(
    client: &Client,
    search_cache: &SingleFlightCache<Vec<Track>>,
    query: &str,
    provider_filter: Option<&str>,
    accounts: &LinkedAccounts,
    mut on_partial: F,
) -> Result<Vec<Track>, String> where F: FnMut(Vec<Track>) {
    let trimmed = query.trim();
    if trimmed.is_empty() { return Ok(Vec::new()); }
    if trimmed.get(..13).map(|p| p.eq_ignore_ascii_case("listenbrainz:")).unwrap_or(false) && trimmed.len() > 13 {
        return listenbrainz::fetch_recent_listens(client, &trimmed[13..], 50).await;
    }
    if spotify::parse_spotify_url(trimmed).is_some() { return Ok(spotify::import_spotify_url(client, trimmed, accounts).await?.tracks); }
    if deezer::parse_deezer_url(trimmed).is_some() { return Ok(deezer::import_deezer_url(client, trimmed).await?.tracks); }
    if is_soundcloud_url(trimmed) { return Ok(soundcloud::import_playlist_url(client, trimmed, accounts).await?.tracks); }
    if youtube::extract_playlist_id(trimmed).is_some() || youtube::extract_video_id(trimmed).is_some() {
        return youtube::search_songs(client, trimmed, 50).await;
    }

    let filter = provider_filter.unwrap_or("all");
    let has_jamendo = !accounts.jamendo_client_id.trim().is_empty();
    let cache_key = format!("{filter}|{}|{}|jm:{has_jamendo}", trimmed.to_lowercase(), accounts.disabled_providers.join(","));
    if let Some(cached) = search_cache.get(&cache_key).await { return Ok(cached); }

    let result: Result<Vec<Track>, String> = match filter {
        "youtube" => timeout_search(12, "YouTube Music", youtube::search_songs(client, trimmed, 24)).await,
        "soundcloud" => timeout_search(12, "SoundCloud", soundcloud::search(client, trimmed, 20, accounts)).await,
        "jiosaavn" => timeout_search(12, "JioSaavn", jiosaavn::search(client, trimmed, 20)).await,
        "audius" => timeout_search(12, "Audius", audius::search(client, trimmed, 20)).await,
        "deezer" => timeout_search(12, "Deezer", deezer::search(client, trimmed, 20)).await,
        "radio" => timeout_search(12, "Radio", radiobrowser::search(client, trimmed, 20)).await,
        "archive" => timeout_search(12, "Archive.org", archive::search(client, trimmed, 16)).await,
        "jamendo" => {
            if accounts.jamendo_client_id.trim().is_empty() {
                return Err("Link a free Jamendo Client ID in Sources & Accounts to search Jamendo.".into());
            }
            timeout_search(12, "Jamendo", jamendo::search(client, trimmed, 20, accounts)).await
        }
        _ => {
            let mut set: tokio::task::JoinSet<(&'static str, Option<Vec<Track>>)> = tokio::task::JoinSet::new();
            let q = trimmed.to_string();
            macro_rules! fan {
                ($id:expr, $ms:expr, |$c:ident, $q:ident, $a:ident| $fut:expr) => {
                    if is_provider_enabled(accounts, $id) {
                        let $c = client.clone(); let $q = q.clone(); let $a = accounts.clone();
                        set.spawn(async move {
                            let _ = &$a;
                            let r = tokio::time::timeout(Duration::from_millis($ms), $fut).await
                                .ok().and_then(Result::ok);
                            ($id, r)
                        });
                    }
                };
            }
            fan!("youtube", 10000, |c, q, _a| youtube::search_songs(&c, &q, 14));
            fan!("soundcloud", 8000, |c, q, a| soundcloud::search(&c, &q, 10, &a));
            fan!("jiosaavn", 8000, |c, q, _a| jiosaavn::search(&c, &q, 8));
            fan!("audius", 8000, |c, q, _a| audius::search(&c, &q, 8));
            fan!("deezer", 8000, |c, q, _a| deezer::search(&c, &q, 6));
            if !accounts.jamendo_client_id.trim().is_empty() {
                fan!("jamendo", 8000, |c, q, a| jamendo::search(&c, &q, 6, &a));
            }

            let q_low = trimmed.to_lowercase();
            let q_flags = detect_variant_flags(trimmed);
            let prepared_q = youtube::PreparedQuery::new(trimmed);
            let filter_non_yt = |list: Vec<Track>| -> Vec<Track> {
                list.into_iter().filter(|t| {
                    let hay = format!("{} {} {}", t.title, t.artist, t.album).to_lowercase();
                    if ["karaoke", "ringtone", "originally performed by", "in the style of"]
                        .iter().any(|spam| hay.contains(spam) && !q_low.contains(spam))
                    {
                        return false;
                    }
                    let extra = detect_variant_flags(&hay).extra_over(q_flags);
                    !extra.has(VariantFlags::INSTRUMENTAL)
                        && !extra.has(VariantFlags::TEMPO)
                }).collect()
            };
            let (mut yt, mut sc, mut js, mut au, mut dz, mut jm) = (Vec::new(), Vec::new(), Vec::new(), Vec::new(), Vec::new(), Vec::new());
            let mut sc_done = !is_provider_enabled(accounts, "soundcloud");
            let mut any_provider_ok = false;
            let mut grace: Option<tokio::time::Instant> = None;

            while !set.is_empty() {
                let next = if let Some(dl) = grace {
                    match tokio::time::timeout_at(dl, set.join_next()).await {
                        Ok(item) => item,
                        Err(_) => { set.abort_all(); break; }
                    }
                } else { set.join_next().await };
                let Some(joined) = next else { break; };
                if let Ok((kind, res_opt)) = joined {
                    let tracks = match res_opt {
                        Some(t) => { any_provider_ok = true; t }
                        None => Vec::new(),
                    };
                    let added = match kind {
                        "youtube" => {
                            yt = tracks;
                            if !yt.is_empty() && !set.is_empty() {
                                let strong = yt.iter().filter(|t| youtube::query_relevance_score_prepared(&prepared_q, t) >= 60).count();
                                grace = Some(tokio::time::Instant::now() + Duration::from_millis(if strong >= 2 && sc_done { 450 } else { 1400 }));
                            }
                            yt.len()
                        }
                        "soundcloud" => {
                            sc_done = true;
                            sc = filter_non_yt(tracks);
                            if !yt.is_empty() && !set.is_empty() {
                                let strong = yt.iter().chain(sc.iter()).filter(|t| youtube::query_relevance_score_prepared(&prepared_q, t) >= 60).count();
                                if strong >= 2 {
                                    let tight = tokio::time::Instant::now() + Duration::from_millis(350);
                                    grace = Some(grace.map_or(tight, |g| g.min(tight)));
                                }
                            }
                            sc.len()
                        }
                        "jiosaavn" => { js = filter_non_yt(tracks); js.len() }
                        "audius" => { au = filter_non_yt(tracks); au.len() }
                        "deezer" => { dz = filter_non_yt(tracks); dz.len() }
                        "jamendo" => { jm = filter_non_yt(tracks); jm.len() }
                        _ => 0,
                    };
                    if added > 0 && !set.is_empty() {
                        if grace.is_none() && added >= 6 {
                            grace = Some(tokio::time::Instant::now() + Duration::from_millis(if sc_done { 500 } else { 1400 }));
                        }
                        on_partial(merge_search_buckets(&prepared_q, &[(&yt, 12), (&sc, 10), (&js, 8), (&au, 6), (&dz, 4), (&jm, 2)]));
                    }
                }
            }
            let out = merge_search_buckets(&prepared_q, &[(&yt, 12), (&sc, 10), (&js, 8), (&au, 6), (&dz, 4), (&jm, 2)]);
            if out.is_empty() && !any_provider_ok {
                Err("No tracks returned by any enabled provider. Check Sources & Accounts or your connection.".into())
            } else { Ok(out) }
        }
    };
    if let Ok(ref tracks) = result {
        if !tracks.is_empty() {
            search_cache.insert(cache_key, tracks.clone()).await;
        }
    }
    result
}

pub async fn import_playlist_url(client: &Client, raw_url: &str, accounts: &LinkedAccounts) -> Result<ImportedPlaylist, String> {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() { return Err("Paste a Spotify, YouTube Music, SoundCloud, or Deezer link.".into()); }
    if spotify::parse_spotify_url(trimmed).is_some() { return spotify::import_spotify_url(client, trimmed, accounts).await; }
    if is_soundcloud_url(trimmed) { return soundcloud::import_playlist_url(client, trimmed, accounts).await; }
    if deezer::parse_deezer_url(trimmed).is_some() { return deezer::import_deezer_url(client, trimmed).await; }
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
        return Ok(ImportedPlaylist { name: track.title.clone(), source: "YouTube".into(), artwork_url: track.artwork_url.clone(), tracks: vec![track] });
    }
    Err("Unrecognized link — paste a Spotify playlist/album, YouTube Music playlist, SoundCloud set/profile, or Deezer playlist URL.".into())
}

async fn resolve_direct(client: &Client, media_client: &Client, track: &Track, accounts: &LinkedAccounts) -> Result<ResolvedStream, String> {
    match track.provider {
        ProviderKind::Youtube => youtube::resolve_audio_stream_with_media(client, media_client, &track.source_id, accounts).await,
        ProviderKind::Soundcloud => soundcloud::resolve_audio_stream_with_media(client, media_client, &track.source_id, accounts).await,
        ProviderKind::Audius => audius::resolve_audio_stream(media_client, &track.source_id).await,
        ProviderKind::Jiosaavn => jiosaavn::resolve_audio_stream(media_client, &track.source_id).await,
        ProviderKind::Radio => radiobrowser::resolve_audio_stream(media_client, &track.source_id).await,
        ProviderKind::Jamendo => jamendo::resolve_audio_stream(media_client, &track.source_id).await,
        ProviderKind::Archive => archive::resolve_audio_stream_with_media(client, media_client, &track.source_id).await,
        _ => Err("Catalog or plugin track requires dedicated stream resolver".into()),
    }
}

fn is_real_artist(a: &str) -> bool {
    !a.is_empty() && !is_placeholder_artist(a)
}

fn build_search_query(track: &Track) -> String {
    let a = strip_channel_suffix_slice(&track.artist);
    if is_real_artist(a) { format!("{} {a}", track.title.trim()).trim().into() } else { track.title.trim().into() }
}

fn build_clean_fallback_query(track: &Track) -> Option<String> {
    let base_t = base_title_without_version(&track.title);
    let pa = primary_artist_slice(&track.artist);
    let clean_q: String = if is_real_artist(pa) { format!("{base_t} {pa}").trim().into() } else { base_t.trim().into() };
    (!clean_q.is_empty() && !clean_q.eq_ignore_ascii_case(&build_search_query(track))).then_some(clean_q)
}

pub(crate) fn rank_matching_candidates(candidates: Vec<Track>, track: &Track, skip_ids: Option<&HashSet<String>>) -> Vec<Track> {
    let tagged: Vec<(Track, i32)> = candidates.into_iter().map(|c| (c, 0)).collect();
    rank_matching_candidates_with_bonus(tagged, track, skip_ids)
}

fn rank_matching_candidates_with_bonus(candidates: Vec<(Track, i32)>, track: &Track, skip_ids: Option<&HashSet<String>>) -> Vec<Track> {
    let (mut tb1, mut tb2, mut tb3) = ([0u8; 256], [0u8; 256], [0u8; 256]);
    let t_fold = normalize_alnum_fast(&track.title, &mut tb1);
    let pa_raw = primary_artist_slice(&track.artist);
    let pa_fold = normalize_alnum_fast(pa_raw, &mut tb2);
    let base_t = base_title_without_version(&track.title);
    let clean_t = normalize_alnum_fast(&base_t, &mut tb3);

    let mut seen = HashSet::new();
    let mut ranked: Vec<(i32, Track)> = candidates.into_iter()
        .filter(|(c, _)| skip_ids.map(|s| !s.contains(&c.source_id)).unwrap_or(true) && seen.insert(c.source_id.clone()))
        .filter_map(|(c, bonus)| {
            let base_score = score_norm_with_target_raw(&track.title, t_fold.as_str(), pa_fold.as_str(), track.duration_ms, &c);
            if !passes_candidate_match(clean_t.as_str(), pa_fold.as_str(), pa_raw.len(), base_score, &c) {
                return None;
            }
            Some((base_score + bonus, c))
        })
        .collect();
    ranked.sort_by(|a, b| b.0.cmp(&a.0));
    ranked.into_iter().map(|(_, t)| t).collect()
}

async fn resolve_via_provider_inner(
    client: &Client, media_client: &Client, provider_id: &str, track: &Track,
    accounts: &LinkedAccounts, generation: Option<u64>, verified_only: bool,
) -> Result<ResolvedStream, String> {
    if is_superseded(generation) { return Err("Playback superseded by newer track".into()); }
    let query = build_search_query(track);
    let clean_q = build_clean_fallback_query(track);
    let filter_verified = |v: Vec<Track>| -> Vec<Track> {
        if verified_only {
            v.into_iter().filter(|c| is_verified_studio_cross_match(track, c)).collect()
        } else {
            v
        }
    };
    match provider_id.trim().to_ascii_lowercase().as_str() {
        "youtube_embed" => {
            if track.provider == ProviderKind::Youtube { return youtube::resolve_embed_fallback(client, &track.source_id).await; }
            if let Ok(cands) = youtube::search_songs(client, &query, 5).await {
                if let Some(best) = rank_matching_candidates(cands, track, None).into_iter().next() {
                    return youtube::resolve_embed_fallback(client, &best.source_id).await;
                }
            }
            Err("No embeddable YouTube video matched".into())
        }
        "youtube" => {
            let mut tried = HashSet::new();
            if track.provider == ProviderKind::Youtube { tried.insert(track.source_id.clone()); }
            let audio_q = format!("{query} audio");
            let (s_res, w_res) = tokio::join!(
                tokio::time::timeout(Duration::from_secs(20), youtube::search_songs_with_tiers(client, &query, 8)),
                tokio::time::timeout(Duration::from_secs(20), youtube::search_web_videos_with_topic(client, &audio_q, 6)),
            );
            let mut combined: Vec<(Track, i32)> = Vec::new();
            let mut err: Option<String> = None;
            match s_res {
                Ok(Ok(items)) => {
                    for (t, tier) in items {
                        // Prefer official studio audio (ATV) over music videos (OMV with long intros) and UGC.
                        let bonus = match tier {
                            2 => 24,
                            1 => 4,
                            _ => -18,
                        };
                        combined.push((t, bonus));
                    }
                }
                Ok(Err(e)) => if err.is_none() { err = Some(e); },
                Err(_) => if err.is_none() { err = Some("YouTube Music search timed out".into()); },
            }
            match w_res {
                Ok(Ok(items)) => {
                    for (t, is_topic) in items {
                        let bonus = if is_topic { 16 } else { -18 };
                        combined.push((t, bonus));
                    }
                }
                Ok(Err(e)) => if err.is_none() { err = Some(e); },
                Err(_) => if err.is_none() { err = Some("YouTube web search timed out".into()); },
            }
            let mut ranked = rank_matching_candidates_with_bonus(combined, track, Some(&tried));
            if ranked.is_empty() {
                if let Some(ref cq) = clean_q {
                    if let Ok(Ok(c)) = tokio::time::timeout(Duration::from_secs(12), youtube::search_songs_with_tiers(client, cq, 6)).await {
                        let tagged = c.into_iter().map(|(t, tier)| (t, if tier == 2 { 24 } else if tier == 1 { 4 } else { -18 })).collect();
                        ranked = rank_matching_candidates_with_bonus(tagged, track, Some(&tried));
                    }
                }
            }
            if ranked.is_empty() { return Err(err.unwrap_or_else(|| "No YouTube search candidates matched".into())); }
            let mut last_err = "No unlocked YouTube stream matched".to_string();
            for (idx, cand) in ranked.into_iter().take(2).enumerate() {
                if is_superseded(generation) { return Err("Playback superseded by newer track".into()); }
                tried.insert(cand.source_id.clone());
                let cap = Duration::from_secs(if idx == 0 { 28 } else { 18 });
                match tokio::time::timeout(cap, youtube::resolve_audio_stream_with_media(client, media_client, &cand.source_id, accounts)).await {
                    Ok(Ok(s)) => return Ok(s),
                    Ok(Err(e)) => last_err = e,
                    Err(_) => last_err = "YouTube stream probe timed out".into(),
                }
            }
            Err(last_err)
        }
        "soundcloud" => {
            let mut tried = HashSet::new();
            if track.provider == ProviderKind::Soundcloud { tried.insert(track.source_id.clone()); }
            let skip_opt = (!tried.is_empty()).then_some(&tried);
            let mut ranked = filter_verified(rank_matching_candidates(soundcloud::search_with_policy(client, &query, 10, accounts, true).await?, track, skip_opt));
            if ranked.is_empty() {
                if let Some(ref cq) = clean_q {
                    if let Ok(c) = soundcloud::search_with_policy(client, cq, 8, accounts, true).await { ranked = filter_verified(rank_matching_candidates(c, track, skip_opt)); }
                }
            }
            for cand in ranked.into_iter().take(3) {
                if is_superseded(generation) { return Err("Playback superseded by newer track".into()); }
                if let Ok(s) = soundcloud::resolve_audio_stream_with_media(client, media_client, &cand.source_id, accounts).await { return Ok(s); }
            }
            Err("No full SoundCloud stream matched".into())
        }
        "jiosaavn" => {
            let mut tried = HashSet::new();
            if track.provider == ProviderKind::Jiosaavn { tried.insert(track.source_id.clone()); }
            let skip_opt = (!tried.is_empty()).then_some(&tried);
            let mut ranked = filter_verified(rank_matching_candidates(jiosaavn::search(client, &query, 6).await?, track, skip_opt));
            if ranked.is_empty() {
                if let Some(ref cq) = clean_q {
                    if let Ok(c) = jiosaavn::search(client, cq, 6).await { ranked = filter_verified(rank_matching_candidates(c, track, skip_opt)); }
                }
            }
            for cand in ranked.into_iter().take(2) {
                if is_superseded(generation) { return Err("Playback superseded by newer track".into()); }
                if let Ok(s) = jiosaavn::resolve_audio_stream(media_client, &cand.source_id).await { return Ok(s); }
            }
            Err("No JioSaavn stream matched".into())
        }
        "audius" => {
            let mut tried = HashSet::new();
            if track.provider == ProviderKind::Audius { tried.insert(track.source_id.clone()); }
            let skip_opt = (!tried.is_empty()).then_some(&tried);
            let mut ranked = filter_verified(rank_matching_candidates(audius::search(client, &query, 6).await?, track, skip_opt));
            if ranked.is_empty() {
                if let Some(ref cq) = clean_q {
                    if let Ok(c) = audius::search(client, cq, 6).await { ranked = filter_verified(rank_matching_candidates(c, track, skip_opt)); }
                }
            }
            for cand in ranked.into_iter().take(2) {
                if is_superseded(generation) { return Err("Playback superseded by newer track".into()); }
                if let Ok(s) = audius::resolve_audio_stream(media_client, &cand.source_id).await { return Ok(s); }
            }
            Err("No Audius stream matched".into())
        }
        "jamendo" => {
            let mut tried = HashSet::new();
            if track.provider == ProviderKind::Jamendo { tried.insert(track.source_id.clone()); }
            let skip_opt = (!tried.is_empty()).then_some(&tried);
            let mut ranked = filter_verified(rank_matching_candidates(jamendo::search(client, &query, 5, accounts).await?, track, skip_opt));
            if ranked.is_empty() {
                if let Some(ref cq) = clean_q {
                    if let Ok(c) = jamendo::search(client, cq, 5, accounts).await {
                        ranked = filter_verified(rank_matching_candidates(c, track, skip_opt));
                    }
                }
            }
            if let Some(best) = ranked.into_iter().next() { return jamendo::resolve_audio_stream(media_client, &best.source_id).await; }
            Err("No Jamendo stream matched".into())
        }
        "archive" => {
            let mut tried = HashSet::new();
            if track.provider == ProviderKind::Archive { tried.insert(track.source_id.clone()); }
            let skip_opt = (!tried.is_empty()).then_some(&tried);
            let mut ranked = filter_verified(rank_matching_candidates(archive::search(client, &query, 4).await?, track, skip_opt));
            if ranked.is_empty() {
                if let Some(ref cq) = clean_q {
                    if let Ok(c) = archive::search(client, cq, 4).await {
                        ranked = filter_verified(rank_matching_candidates(c, track, skip_opt));
                    }
                }
            }
            if let Some(best) = ranked.into_iter().next() {
                return archive::resolve_audio_stream_for_title(client, media_client, &best.source_id, Some(&track.title)).await;
            }
            Err("No Archive.org stream matched".into())
        }
        _ => Err(format!("Unsupported provider: {provider_id}")),
    }
}

async fn resolve_via_provider(
    client: &Client, media_client: &Client, provider_id: &str, track: &Track,
    accounts: &LinkedAccounts, generation: Option<u64>, max_budget: Duration, verified_only: bool,
) -> Result<ResolvedStream, String> {
    let budget = match provider_id.trim().to_ascii_lowercase().as_str() {
        "youtube" => YT_PROVIDER_BUDGET,
        "soundcloud" => SC_PROVIDER_BUDGET,
        _ => OTHER_PROVIDER_BUDGET,
    }.min(max_budget);
    if budget.is_zero() { return Err(format!("{provider_id} skipped: cascade deadline reached")); }
    tokio::time::timeout(
        budget,
        resolve_via_provider_inner(client, media_client, provider_id, track, accounts, generation, verified_only),
    )
    .await
    .unwrap_or_else(|_| Err(format!("{provider_id} timed out")))
}

pub async fn resolve_track_stream(
    client: &Client, track: &Track, cache: &StreamCache, flight: &SingleFlight, accounts: &LinkedAccounts,
    force_refresh: bool, preferred_provider: Option<&str>,
) -> Result<ResolvedStream, String> {
    resolve_track_stream_internal(client, client, track, cache, flight, accounts, force_refresh, preferred_provider, None, FULL_CASCADE_BUDGET).await
}

pub async fn resolve_track_stream_prefetch(
    client: &Client, media_client: &Client, track: &Track, cache: &StreamCache, flight: &SingleFlight, accounts: &LinkedAccounts,
) -> Result<ResolvedStream, String> {
    let gen = PLAY_GENERATION.load(Ordering::SeqCst);
    tokio::select! {
        biased;
        _ = wait_until_gen_changes(gen) => Err("Playback superseded by newer track".into()),
        res = resolve_track_stream_internal(client, media_client, track, cache, flight, accounts, false, None, Some(gen), PREFETCH_CASCADE_BUDGET) => res,
    }
}

pub async fn resolve_track_stream_with_gen(
    client: &Client, media_client: &Client, track: &Track, cache: &StreamCache, flight: &SingleFlight,
    accounts: &LinkedAccounts, force_refresh: bool, preferred_provider: Option<&str>, generation: Option<u64>,
) -> Result<ResolvedStream, String> {
    resolve_track_stream_internal(client, media_client, track, cache, flight, accounts, force_refresh, preferred_provider, generation, FULL_CASCADE_BUDGET).await
}

async fn resolve_track_stream_internal(
    client: &Client, media_client: &Client, track: &Track, cache: &StreamCache, flight: &SingleFlight,
    accounts: &LinkedAccounts, force_refresh: bool, preferred_provider: Option<&str>,
    generation: Option<u64>, total_budget: Duration,
) -> Result<ResolvedStream, String> {
    let raw_order_for_key = if accounts.provider_order.is_empty() {
        LinkedAccounts::default().provider_order
    } else {
        accounts.provider_order.clone()
    };
    let enabled_sig: String = raw_order_for_key
        .iter()
        .filter(|p| is_provider_enabled(accounts, p))
        .map(|p| p.to_ascii_lowercase())
        .collect::<Vec<_>>()
        .join(",");
    let cache_key = format!(
        "{:?}:{}:{}:{enabled_sig}",
        track.provider,
        track.id,
        preferred_provider.unwrap_or("auto")
    );
    let now = epoch_now();
    if force_refresh {
        cache.write().await.remove(&cache_key);
    } else if let Some(hit) = cache.read().await.get(&cache_key).cloned() {
        if now.saturating_sub(hit.cached_at_epoch) < STREAM_TTL_SECS { return Ok(hit); }
    }

    let _leader_guard = if !force_refresh {
        let mut rounds = 0u8;
        loop {
            if is_superseded(generation) { return Err("Playback superseded by newer track".into()); }
            match flight.enter(&cache_key) {
                FlightSlot::Leader(g) => break Some(g),
                FlightSlot::Follower(rx) => {
                    if let Some(gen) = generation {
                        tokio::select! {
                            biased;
                            _ = wait_until_gen_changes(gen) => return Err("Playback superseded by newer track".into()),
                            _ = tokio::time::timeout(Duration::from_secs(5), SingleFlight::wait_done(rx)) => {}
                        }
                    } else {
                        let _ = tokio::time::timeout(Duration::from_secs(5), SingleFlight::wait_done(rx)).await;
                    }
                    if is_superseded(generation) { return Err("Playback superseded by newer track".into()); }
                    if let Some(hit) = cache.read().await.get(&cache_key).cloned() {
                        if epoch_now().saturating_sub(hit.cached_at_epoch) < STREAM_TTL_SECS { return Ok(hit); }
                    }
                    rounds += 1;
                    if rounds >= 2 {
                        if let FlightSlot::Leader(g) = flight.enter(&cache_key) { break Some(g); }
                        return Err("Stream resolution busy; please retry".into());
                    }
                }
            }
        }
    } else { None };

    let deadline = Instant::now() + total_budget;
    let rem = || deadline.saturating_duration_since(Instant::now());

    if let Some(pref) = preferred_provider.filter(|p| !p.is_empty() && *p != "auto") {
        let resolved = resolve_via_provider(client, media_client, pref, track, accounts, generation, rem(), false).await?;
        insert_stream_cache(cache, cache_key, resolved.clone(), now).await;
        return Ok(resolved);
    }

    if track.provider == ProviderKind::Radio {
        let db = OTHER_PROVIDER_BUDGET.min(rem());
        if db.is_zero() { return Err("Live radio station timed out".into()); }
        let stream = tokio::time::timeout(db, resolve_direct(client, media_client, track, accounts))
            .await
            .map_err(|_| "Live radio station timed out".to_string())??;
        insert_stream_cache(cache, cache_key, stream.clone(), now).await;
        return Ok(stream);
    }

    if should_try_direct_provider(track.provider, accounts) && !is_superseded(generation) {
        let db = match track.provider {
            ProviderKind::Youtube => YT_DIRECT_BUDGET,
            ProviderKind::Soundcloud => SC_PROVIDER_BUDGET,
            _ => OTHER_PROVIDER_BUDGET,
        }.min(rem());
        if !db.is_zero() {
            let direct_res = if let Some(gen) = generation {
                tokio::select! {
                    biased;
                    _ = wait_until_gen_changes(gen) => return Err("Playback superseded by newer track".into()),
                    r = tokio::time::timeout(db, resolve_direct(client, media_client, track, accounts)) => r,
                }
            } else {
                tokio::time::timeout(db, resolve_direct(client, media_client, track, accounts)).await
            };
            if let Ok(Ok(stream)) = direct_res {
                insert_stream_cache(cache, cache_key, stream.clone(), now).await;
                return Ok(stream);
            }
        }
    }

    let raw_order = if accounts.provider_order.is_empty() { LinkedAccounts::default().provider_order } else { accounts.provider_order.clone() };
    let order: Vec<String> = raw_order.into_iter()
        .filter(|p| is_provider_enabled(accounts, p) && !(p.eq_ignore_ascii_case("jamendo") && accounts.jamendo_client_id.trim().is_empty()))
        .collect();
    let mut errors = Vec::new();
    let yt_enabled = is_provider_enabled(accounts, "youtube");

    // Pass 1: When YouTube is enabled, restrict cross-provider direct fallbacks (SoundCloud, JioSaavn,
    // Audius, etc.) to verified studio matches (real artist field + <=4s duration diff + no extra variant
    // flags) so unverified fan uploads never preempt official YouTube studio audio via youtube_embed.
    // When `track.provider == ProviderKind::Youtube`, `resolve_direct` already probed the exact video ID,
    // so skip re-probing alternate YouTube videos via Innertube before falling back to `youtube_embed`
    // on the exact studio video ID (prevents a 30-40s playback delay when YouTube requires PO tokens).
    let pass1_order: Vec<String> = if yt_enabled && track.provider == ProviderKind::Youtube {
        order.iter().filter(|p| !p.eq_ignore_ascii_case("youtube")).cloned().collect()
    } else {
        order.clone()
    };
    if let Some(stream) = run_provider_cascade(
        client, media_client, track, accounts, &pass1_order, generation, deadline, yt_enabled, &mut errors,
    ).await? {
        insert_stream_cache(cache, cache_key, stream.clone(), now).await;
        return Ok(stream);
    }

    // Pass 2: Official YouTube Embed for YouTube tracks or verified official ATV studio matches.
    if yt_enabled && !is_superseded(generation) {
        let embed_fut = async {
            let embed_vid = if track.provider == ProviderKind::Youtube {
                Some(track.source_id.clone())
            } else if let Ok(Ok(cands)) = tokio::time::timeout(
                Duration::from_secs(8),
                youtube::search_songs_with_tiers(client, &build_search_query(track), 6),
            ).await {
                let official_atvs: Vec<Track> = cands
                    .iter()
                    .filter(|(_, tier)| *tier == 2)
                    .map(|(t, _)| t.clone())
                    .collect();
                let pool = if !official_atvs.is_empty() {
                    official_atvs
                } else {
                    cands.into_iter().map(|(t, _)| t).collect()
                };
                rank_matching_candidates(pool, track, None).into_iter().next().map(|c| c.source_id)
            } else {
                None
            };
            if let Some(vid) = embed_vid {
                youtube::resolve_embed_fallback(client, &vid).await.ok()
            } else {
                None
            }
        };
        let embed_res = if let Some(gen) = generation {
            tokio::select! {
                biased;
                _ = wait_until_gen_changes(gen) => return Err("Playback superseded by newer track".into()),
                res = embed_fut => res,
            }
        } else {
            embed_fut.await
        };
        if let Some(s) = embed_res {
            insert_stream_cache(cache, cache_key, s.clone(), now).await;
            return Ok(s);
        }
    }

    // Pass 3: If YouTube Embed also failed (e.g. embedding disabled on video), allow relaxed non-YouTube fallbacks.
    if yt_enabled && !is_superseded(generation) {
        let non_yt: Vec<String> = order.into_iter().filter(|p| !p.eq_ignore_ascii_case("youtube")).collect();
        if let Some(stream) = run_provider_cascade(
            client, media_client, track, accounts, &non_yt, generation, deadline, false, &mut errors,
        ).await? {
            insert_stream_cache(cache, cache_key, stream.clone(), now).await;
            return Ok(stream);
        }
    }

    Err(format!(
        "No playable stream found for \"{}\" ({}). Open Sources & Accounts to link SoundCloud or try an alternate source.",
        track.title, errors.into_iter().take(6).collect::<Vec<_>>().join(" | ")
    ))
}

async fn run_provider_cascade(
    client: &Client,
    media_client: &Client,
    track: &Track,
    accounts: &LinkedAccounts,
    order: &[String],
    generation: Option<u64>,
    deadline: Instant,
    verified_only: bool,
    errors: &mut Vec<String>,
) -> Result<Option<ResolvedStream>, String> {
    let rem = || deadline.saturating_duration_since(Instant::now());
    let mut skip = HashSet::new();

    if order.len() >= 2 && order[0].eq_ignore_ascii_case("youtube") && order[1].eq_ignore_ascii_case("soundcloud") && !is_superseded(generation) {
        let r = rem();
        if !r.is_zero() {
            skip.insert("youtube".to_string());
            skip.insert("soundcloud".to_string());
            let hedged_fut = async {
                let yt_f = resolve_via_provider(client, media_client, "youtube", track, accounts, generation, r, verified_only);
                let sc_f = resolve_via_provider(client, media_client, "soundcloud", track, accounts, generation, r, verified_only);
                tokio::pin!(yt_f, sc_f);
                tokio::select! {
                    y = &mut yt_f => match y { Ok(s) => Ok(s), Err(ye) => sc_f.await.map_err(|se| (ye, se)) },
                    s = &mut sc_f => match s {
                        Ok(sc_s) => match tokio::time::timeout(Duration::from_millis(1_400), &mut yt_f).await {
                            Ok(Ok(yt_s)) => Ok(yt_s),
                            _ => Ok(sc_s),
                        },
                        Err(se) => yt_f.await.map_err(|ye| (ye, se)),
                    },
                }
            };
            let hedged = if let Some(gen) = generation {
                tokio::select! {
                    biased;
                    _ = wait_until_gen_changes(gen) => return Err("Playback superseded by newer track".into()),
                    res = hedged_fut => res,
                }
            } else {
                hedged_fut.await
            };
            match hedged {
                Ok(s) => return Ok(Some(s)),
                Err((ye, se)) => {
                    errors.push(format!("youtube: {ye}"));
                    errors.push(format!("soundcloud: {se}"));
                }
            }
        }
    }

    let remaining_provs: Vec<String> = order
        .iter()
        .filter(|p| !skip.contains(&p.to_ascii_lowercase()))
        .cloned()
        .collect();
    if remaining_provs.len() == 1 {
        let prov = &remaining_provs[0];
        if is_superseded(generation) { return Err("Playback superseded by newer track".into()); }
        let r = rem();
        if r.is_zero() {
            errors.push("cascade deadline reached".into());
        } else {
            let fut = resolve_via_provider(client, media_client, prov, track, accounts, generation, r, verified_only);
            let res = if let Some(gen) = generation {
                tokio::select! {
                    biased;
                    _ = wait_until_gen_changes(gen) => return Err("Playback superseded by newer track".into()),
                    out = fut => out,
                }
            } else {
                fut.await
            };
            match res {
                Ok(s) => return Ok(Some(s)),
                Err(e) => errors.push(format!("{prov}: {e}")),
            }
        }
    } else if remaining_provs.len() > 1 {
        if is_superseded(generation) { return Err("Playback superseded by newer track".into()); }
        let r = rem();
        if r.is_zero() {
            errors.push("cascade deadline reached".into());
        } else {
            let mut set: tokio::task::JoinSet<(usize, String, Result<ResolvedStream, String>)> = tokio::task::JoinSet::new();
            let mut pending_mask: u32 = 0;
            for (idx, prov) in remaining_provs.into_iter().enumerate() {
                if idx < 32 { pending_mask |= 1u32 << idx; }
                let (c, mc, tr, acc) = (client.clone(), media_client.clone(), track.clone(), accounts.clone());
                set.spawn(async move {
                    let res = resolve_via_provider(&c, &mc, &prov, &tr, &acc, generation, r, verified_only).await;
                    (idx, prov, res)
                });
            }
            let mut best: Option<(usize, ResolvedStream)> = None;
            let mut grace: Option<tokio::time::Instant> = None;
            while !set.is_empty() {
                let next = if let Some(gen) = generation {
                    if let Some(dl) = grace {
                        tokio::select! {
                            biased;
                            _ = wait_until_gen_changes(gen) => {
                                set.abort_all();
                                return Err("Playback superseded by newer track".into());
                            }
                            res = tokio::time::timeout_at(dl, set.join_next()) => match res {
                                Ok(item) => item,
                                Err(_) => { set.abort_all(); break; }
                            }
                        }
                    } else {
                        tokio::select! {
                            biased;
                            _ = wait_until_gen_changes(gen) => {
                                set.abort_all();
                                return Err("Playback superseded by newer track".into());
                            }
                            item = set.join_next() => item,
                        }
                    }
                } else if let Some(dl) = grace {
                    match tokio::time::timeout_at(dl, set.join_next()).await {
                        Ok(item) => item,
                        Err(_) => { set.abort_all(); break; }
                    }
                } else {
                    set.join_next().await
                };
                let Some(joined) = next else { break; };
                if let Ok((idx, prov, res)) = joined {
                    if idx < 32 { pending_mask &= !(1u32 << idx); }
                    match res {
                        Ok(s) => {
                            if best.as_ref().map(|(bi, _)| idx < *bi).unwrap_or(true) {
                                best = Some((idx, s));
                            }
                        }
                        Err(e) => errors.push(format!("{prov}: {e}")),
                    }
                    if let Some((best_idx, _)) = best {
                        let higher_mask = if best_idx < 32 { (1u32 << best_idx) - 1 } else { u32::MAX };
                        if (pending_mask & higher_mask) == 0 {
                            set.abort_all();
                            break;
                        }
                        if grace.is_none() {
                            grace = Some(tokio::time::Instant::now() + Duration::from_millis(450));
                        }
                    }
                }
            }
            if let Some((_, s)) = best {
                return Ok(Some(s));
            }
        }
    }
    Ok(None)
}

pub async fn find_alternate_sources(client: &Client, track: &Track, accounts: &LinkedAccounts) -> Result<Vec<Track>, String> {
    let q = build_search_query(track);
    let aq = format!("{q} audio");
    async fn run_if<F>(en: bool, f: F) -> Vec<Track> where F: std::future::Future<Output = Result<Vec<Track>, String>> {
        if !en { return Vec::new(); }
        tokio::time::timeout(Duration::from_secs(9), f).await.ok().and_then(Result::ok).unwrap_or_default()
    }
    let (a, b, c, d, e) = tokio::join!(
        run_if(is_provider_enabled(accounts, "youtube"), youtube::search_songs(client, &q, 4)),
        run_if(is_provider_enabled(accounts, "youtube"), youtube::search_web_videos(client, &aq, 4)),
        run_if(is_provider_enabled(accounts, "soundcloud"), soundcloud::search(client, &q, 5, accounts)),
        run_if(is_provider_enabled(accounts, "jiosaavn"), jiosaavn::search(client, &q, 4)),
        run_if(is_provider_enabled(accounts, "audius"), audius::search(client, &q, 4)),
    );
    let raw_cands: Vec<Track> = a.into_iter().chain(b).chain(c).chain(d).chain(e).collect();
    Ok(rank_matching_candidates(raw_cands, track, None).into_iter().take(16).collect())
}

async fn probe_vec<F>(id: &str, name: &str, ok_msg: String, empty_msg: &str, fut: F) -> ProviderHealth
where F: std::future::Future<Output = Result<Vec<Track>, String>> {
    let t0 = Instant::now();
    let (ok, detail) = match tokio::time::timeout(Duration::from_secs(20), fut).await {
        Ok(Ok(v)) if !v.is_empty() => (true, ok_msg),
        Ok(Ok(_)) => (false, empty_msg.into()),
        Ok(Err(e)) => (false, e),
        Err(_) => (false, "Timed out after 20s".into()),
    };
    ProviderHealth { id: id.into(), name: name.into(), ok, latency_ms: t0.elapsed().as_millis() as u64, detail }
}

pub async fn check_providers_health(client: &Client, accounts: &LinkedAccounts) -> Vec<ProviderHealth> {
    let sc_ok = if accounts.soundcloud_handle.is_empty() { "Full HLS streaming ready".into() }
        else { format!("Linked: {}", accounts.soundcloud_handle) };
    let sp_fut = async {
        let t0 = Instant::now();
        let (ok, detail) = match tokio::time::timeout(Duration::from_secs(20),
            spotify::import_spotify_url(client, "https://open.spotify.com/album/4m2880jivSbbyEGAKfITCa", accounts)).await
        {
            Ok(Ok(pl)) => (true, format!("Embed scraper ready ({} tracks verified)", pl.tracks.len())),
            Ok(Err(e)) => (false, e),
            Err(_) => (false, "Timed out after 20s".into()),
        };
        ProviderHealth { id: "spotify".into(), name: "Spotify Importer".into(), ok, latency_ms: t0.elapsed().as_millis() as u64, detail }
    };
    let (yt, sc, js, au, rad, dz, sp) = tokio::join!(
        probe_vec("youtube", "YouTube Music", "Direct AAC + Up Next Auto-Radio active".into(), "Search returned empty", youtube::search_songs(client, "Daft Punk", 1)),
        probe_vec("soundcloud", "SoundCloud", sc_ok, "No tracks returned", soundcloud::search(client, "HOME Resonance", 1, accounts)),
        probe_vec("jiosaavn", "JioSaavn", "320/160/96k AAC ready".into(), "Empty response", jiosaavn::search(client, "Weeknd", 1)),
        probe_vec("audius", "Audius", "320k MP3 decentralized nodes online".into(), "No tracks returned", audius::fetch_trending(client, 1)),
        probe_vec("radio", "Live Radio", "24/7 global stations online".into(), "No stations returned", radiobrowser::fetch_featured_stations(client, 1)),
        probe_vec("deezer", "Deezer Catalog", "Catalog & playlist importer ready".into(), "No matches", deezer::search(client, "Daft Punk", 1)),
        sp_fut,
    );
    vec![yt, sc, js, au, rad, dz, sp]
}
