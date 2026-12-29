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

#[cfg(target_os = "macos")] pub(crate) const UA_WEB: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
#[cfg(not(target_os = "macos"))] pub(crate) const UA_WEB: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36";

const STREAM_TTL_SECS: u64 = 7_200;
const MAX_STREAM_CACHE_ENTRIES: usize = 64;
const FULL_CASCADE_BUDGET: Duration = Duration::from_secs(90);
const YT_DIRECT_BUDGET: Duration = Duration::from_secs(30);
const YT_PROVIDER_BUDGET: Duration = Duration::from_secs(42);
const SC_PROVIDER_BUDGET: Duration = Duration::from_secs(38);
const OTHER_PROVIDER_BUDGET: Duration = Duration::from_secs(28);
const PREFETCH_CASCADE_BUDGET: Duration = Duration::from_secs(32);
const MIN_MATCH_SCORE: i32 = 24;

pub(crate) fn epoch_now() -> u64 { SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0) }

pub(crate) fn is_soundcloud_url(raw: &str) -> bool {
    let t = raw.trim();
    if let Ok(u) = url::Url::parse(t) {
        if let Some(h) = u.host_str().map(str::to_ascii_lowercase) {
            return (h == "soundcloud.com" || h.ends_with(".soundcloud.com")) && u.path().len() > 1;
        }
    }
    let low = t.to_ascii_lowercase();
    ["soundcloud.com/", "www.soundcloud.com/", "m.soundcloud.com/"].iter().any(|p| low.starts_with(p))
}

pub static PLAY_GENERATION: AtomicU64 = AtomicU64::new(0);
static PLAY_GEN_NOTIFY: LazyLock<tokio::sync::Notify> = LazyLock::new(tokio::sync::Notify::new);

pub fn next_play_generation() -> u64 { let n = PLAY_GENERATION.fetch_add(1, Ordering::SeqCst) + 1; PLAY_GEN_NOTIFY.notify_waiters(); n }
fn is_superseded(gen: Option<u64>) -> bool { gen.map(|g| PLAY_GENERATION.load(Ordering::SeqCst) != g).unwrap_or(false) }

async fn wait_until_gen_changes(gen: u64) {
    loop {
        let notified = PLAY_GEN_NOTIFY.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        if PLAY_GENERATION.load(Ordering::SeqCst) != gen { return; }
        notified.await;
    }
}

async fn race_gen<T, F: std::future::Future<Output = Result<T, String>>>(gen: Option<u64>, fut: F) -> Result<T, String> {
    match gen {
        Some(g) => tokio::select! { biased; _ = wait_until_gen_changes(g) => Err("Playback superseded by newer track".into()), r = fut => r },
        None => fut.await,
    }
}

pub type StreamCache = Arc<RwLock<HashMap<String, ResolvedStream>>>;
pub fn new_stream_cache() -> StreamCache { Arc::new(RwLock::new(HashMap::with_capacity(MAX_STREAM_CACHE_ENTRIES))) }

fn stream_url_fresh(url: &str, now: u64) -> bool {
    url::Url::parse(url).ok().and_then(|u| u.query_pairs().find(|(k, _)| k == "expire").and_then(|(_, v)| v.parse::<u64>().ok()))
        .map(|exp| exp > now.saturating_add(120)).unwrap_or(true)
}

pub async fn purge_stream_cache(cache: &StreamCache) {
    let now = epoch_now();
    let mut st = cache.write().await;
    st.retain(|_, v| now.saturating_sub(v.cached_at_epoch) < STREAM_TTL_SECS && stream_url_fresh(&v.url, now));
    st.shrink_to_fit();
}

async fn insert_stream_cache(cache: &StreamCache, key: String, stream: ResolvedStream, now: u64) {
    let mut g = cache.write().await;
    g.retain(|_, v| now.saturating_sub(v.cached_at_epoch) < STREAM_TTL_SECS && stream_url_fresh(&v.url, now));
    while g.len() >= MAX_STREAM_CACHE_ENTRIES {
        let Some(k) = g.iter().min_by_key(|(_, v)| v.cached_at_epoch).map(|(k, _)| k.clone()) else { break; };
        g.remove(&k);
    }
    g.insert(key, stream);
}

fn is_provider_enabled(accounts: &LinkedAccounts, id: &str) -> bool { !accounts.disabled_providers.iter().any(|d| d.eq_ignore_ascii_case(id)) }

pub(crate) fn should_try_direct_provider(kind: ProviderKind, accounts: &LinkedAccounts) -> bool {
    let id = match kind {
        ProviderKind::Youtube => Some("youtube"), ProviderKind::Soundcloud => Some("soundcloud"), ProviderKind::Audius => Some("audius"),
        ProviderKind::Jiosaavn => Some("jiosaavn"), ProviderKind::Jamendo => Some("jamendo"), ProviderKind::Archive => Some("archive"), _ => None,
    };
    id.map(|p| is_provider_enabled(accounts, p)).unwrap_or(true)
}

enum NormStr<'a> { Stack(&'a str), Heap(String) }
impl<'a> NormStr<'a> { #[inline] fn as_str(&self) -> &str { match self { Self::Stack(s) => s, Self::Heap(s) => s } } }

#[inline]
fn normalize_alnum_fast<'a>(raw: &str, buf: &'a mut [u8; 256]) -> NormStr<'a> {
    if raw.is_ascii() && raw.len() <= 256 {
        let (mut len, mut sp) = (0, false);
        for &b in raw.as_bytes() {
            if b.is_ascii_alphanumeric() { if sp && len > 0 { buf[len] = b' '; len += 1; } buf[len] = b.to_ascii_lowercase(); len += 1; sp = false; }
            else if len > 0 { sp = true; }
        }
        return NormStr::Stack(std::str::from_utf8(&buf[..len]).unwrap_or(""));
    }
    let folded = fold_diacritics_lower(raw);
    let (mut out, mut sp) = (String::with_capacity(folded.len()), false);
    for ch in folded.chars() {
        if ch.is_alphanumeric() { if sp && !out.is_empty() { out.push(' '); } out.push(ch); sp = false; } else if !out.is_empty() { sp = true; }
    }
    NormStr::Heap(out)
}

#[inline]
fn strip_channel_suffix_slice(artist: &str) -> &str {
    let t = artist.trim();
    ascii_lower_with(t, |low| [" - topic", " – topic", " — topic", " - official"].iter()
        .find_map(|s| (low.ends_with(s) && t.len() > s.len()).then(|| t[..t.len() - s.len()].trim())).unwrap_or(t))
}

#[inline]
fn primary_artist_slice(artist: &str) -> &str {
    let base = strip_channel_suffix_slice(artist);
    let end = ascii_lower_with(base, |low| [",", " & ", " feat.", " ft.", " feat ", " ft ", " x ", " / "].iter().filter_map(|s| low.find(s).filter(|&i| i > 0)).min().unwrap_or(base.len()));
    strip_channel_suffix_slice(&base[..end])
}

struct TargetScoreContext { title_key: String, artist_key: String, t_fold: String, pa_fold: String, target_flags: VariantFlags, target_mashup: bool, pa_placeholder: bool }
thread_local! { static SCORE_CTX_CACHE: std::cell::RefCell<Option<TargetScoreContext>> = const { std::cell::RefCell::new(None) }; }

fn with_target_score_ctx<R>(tt: &str, ta: &str, f: impl FnOnce(&TargetScoreContext) -> R) -> R {
    SCORE_CTX_CACHE.with(|cell| {
        let mut g = cell.borrow_mut();
        if !g.as_ref().map(|c| c.title_key == tt && c.artist_key == ta).unwrap_or(false) {
            let (mut b1, mut b2) = ([0u8; 256], [0u8; 256]);
            let (t_fold, pa_fold) = (normalize_alnum_fast(tt, &mut b1).as_str().to_string(), normalize_alnum_fast(primary_artist_slice(ta), &mut b2).as_str().to_string());
            let pa_placeholder = is_placeholder_artist(&pa_fold);
            *g = Some(TargetScoreContext { title_key: tt.into(), artist_key: ta.into(), t_fold, pa_fold, target_flags: detect_variant_flags(tt), target_mashup: detect_title_mashup_flag(tt), pa_placeholder });
        }
        f(g.as_ref().unwrap())
    })
}

#[inline]
fn score_norm_prepared(ctx: &TargetScoreContext, target_dur: u64, cand: &Track, ct: &str, ca: &str) -> i32 {
    let extra = detect_variant_flags(&cand.title).union(detect_variant_flags(&cand.artist)).union(detect_variant_flags(&cand.album)).extra_over(ctx.target_flags);
    if extra.has(VariantFlags::INSTRUMENTAL) { return -500; }
    let mut score = if detect_title_mashup_flag(&cand.title) && !ctx.target_mashup { -95 } else { 0 };
    let (tf, paf) = (ctx.t_fold.as_str(), ctx.pa_fold.as_str());
    if !tf.is_empty() && !ct.is_empty() {
        if ct == tf { score += 65; }
        else if contains_whole_phrase(ct, tf) || contains_whole_phrase(tf, ct) { score += 42; }
        else { score += tf.split(' ').filter(|tw| (if tw.is_ascii() { tw.len() } else { tw.chars().count() }) > 2 && ct.split(' ').any(|cw| cw == *tw)).count() as i32 * 12; }
    }
    if !paf.is_empty() && !ctx.pa_placeholder {
        if contains_whole_phrase(ca, paf) || (ca.chars().count() >= 3 && contains_whole_phrase(paf, ca)) { score += 38; }
        else if contains_whole_phrase(ct, paf) { score += 18; }
    }
    if target_dur > 0 && cand.duration_ms > 0 {
        let d = target_dur.abs_diff(cand.duration_ms);
        if target_dur > 30_000 && d > 35_000 { return -250; }
        score += match d { 0..=5_000 => 24, 5_001..=10_000 => 14, 10_001..=15_000 => 4, 15_001..=25_000 => -18, _ => -36 };
    }
    if extra.has(VariantFlags::COVER) { score -= 110; }
    if extra.has(VariantFlags::TEMPO) { score -= 110; }
    if extra.has(VariantFlags::LIVE) { score -= 75; }
    if extra.has(VariantFlags::ACOUSTIC) { score -= 65; }
    if extra.has(VariantFlags::REMIX) { score -= 70; }
    if extra.has(VariantFlags::LANG_JP | VariantFlags::LANG_EN | VariantFlags::LANG_KR | VariantFlags::LANG_ZH | VariantFlags::LANG_ES) { score -= 75; }
    score
}

pub fn score_candidate(tt: &str, ta: &str, dur: u64, cand: &Track) -> i32 {
    with_target_score_ctx(tt, ta, |ctx| {
        let (mut b1, mut b2) = ([0u8; 256], [0u8; 256]);
        score_norm_prepared(ctx, dur, cand, normalize_alnum_fast(&cand.title, &mut b1).as_str(), normalize_alnum_fast(strip_channel_suffix_slice(&cand.artist), &mut b2).as_str())
    })
}

#[inline]
fn passes_candidate_match_pre(clean_t: &str, paf: &str, pa_raw_len: usize, pa_ph: bool, score: i32, ct: &str, ca: &str) -> bool {
    if score < MIN_MATCH_SCORE || clean_t.is_empty() || ct.is_empty() { return false; }
    let sig_tot = clean_t.split(' ').filter(|w| w.chars().count() >= 3).count();
    let sig_hits = clean_t.split(' ').filter(|w| w.chars().count() >= 3 && ct.split(' ').any(|cw| cw == *w)).count();
    let ratio_ok = sig_tot > 0 && sig_hits * 5 >= sig_tot * 3;
    if !(contains_whole_phrase(ct, clean_t) || (ct.chars().count() >= 2 && contains_whole_phrase(clean_t, ct) && (sig_tot == 0 || ratio_ok)) || ratio_ok) { return false; }
    if pa_raw_len >= 2 && !paf.is_empty() && !pa_ph {
        return contains_whole_phrase(ca, paf) || (ca.chars().count() >= 3 && contains_whole_phrase(paf, ca)) || contains_whole_phrase(ct, paf);
    }
    true
}

#[cfg(test)] pub(crate) fn passes_candidate_match(clean_t: &str, paf: &str, len: usize, sc: i32, cand: &Track) -> bool {
    let (mut b1, mut b2) = ([0u8; 256], [0u8; 256]);
    passes_candidate_match_pre(clean_t, paf, len, is_placeholder_artist(paf), sc, normalize_alnum_fast(&cand.title, &mut b1).as_str(), normalize_alnum_fast(strip_channel_suffix_slice(&cand.artist), &mut b2).as_str())
}

struct VerifiedTargetCtx { title_key: String, artist_key: String, target_flags: VariantFlags, target_mashup: bool, clean_t: String, pa_fold: String, pa_ph: bool, target_words: usize, artist_words: usize }
thread_local! { static VERIFIED_CTX_CACHE: std::cell::RefCell<Option<VerifiedTargetCtx>> = const { std::cell::RefCell::new(None) }; }

pub(crate) fn is_verified_studio_cross_match(track: &Track, cand: &Track) -> bool {
    VERIFIED_CTX_CACHE.with(|cell| {
        let mut g = cell.borrow_mut();
        if !g.as_ref().map(|c| c.title_key == track.title && c.artist_key == track.artist).unwrap_or(false) {
            let (mut b1, mut b2) = ([0u8; 256], [0u8; 256]);
            let (clean_t, pa_fold) = (normalize_alnum_fast(&base_title_without_version(&track.title), &mut b1).as_str().to_string(), normalize_alnum_fast(primary_artist_slice(&track.artist), &mut b2).as_str().to_string());
            let (pa_ph, tw, aw) = (is_placeholder_artist(&pa_fold), clean_t.split_whitespace().count(), pa_fold.split_whitespace().count());
            *g = Some(VerifiedTargetCtx { title_key: track.title.clone(), artist_key: track.artist.clone(), target_flags: detect_variant_flags(&track.title), target_mashup: detect_title_mashup_flag(&track.title), clean_t, pa_fold, pa_ph, target_words: tw, artist_words: aw });
        }
        let ctx = g.as_ref().unwrap();
        if detect_variant_flags(&cand.title).union(detect_variant_flags(&cand.artist)).union(detect_variant_flags(&cand.album)).extra_over(ctx.target_flags).0 != 0 { return false; }
        if detect_title_mashup_flag(&cand.title) && !ctx.target_mashup { return false; }
        if track.duration_ms > 0 && (cand.duration_ms == 0 || track.duration_ms.abs_diff(cand.duration_ms) > 4_000) { return false; }
        let (mut b1, mut b2) = ([0u8; 256], [0u8; 256]);
        let (ct_n, ca_n) = (normalize_alnum_fast(&cand.title, &mut b1), normalize_alnum_fast(strip_channel_suffix_slice(&cand.artist), &mut b2));
        let (clean_t, paf, ct, ca) = (ctx.clean_t.as_str(), ctx.pa_fold.as_str(), ct_n.as_str(), ca_n.as_str());
        if clean_t.is_empty() || ct.is_empty() { return false; }
        if !paf.is_empty() && !ctx.pa_ph && (ca.is_empty() || is_placeholder_artist(ca) || !(contains_whole_phrase(ca, paf) || (ca.chars().count() >= 3 && contains_whole_phrase(paf, ca)))) { return false; }
        (ct == clean_t || contains_whole_phrase(ct, clean_t)) && ct.split_whitespace().count() <= ctx.target_words + ctx.artist_words + 4
    })
}

fn merge_search_buckets(pq: &youtube::PreparedQuery, buckets: &[(&[Track], i32)]) -> Vec<Track> {
    let mut all = Vec::with_capacity(buckets.iter().map(|(b, _)| b.len()).sum());
    let mut seq = 0usize;
    for (bucket, ptie) in buckets {
        for (i, t) in bucket.iter().enumerate() {
            let rel = youtube::query_relevance_score_prepared(pq, t);
            all.push((rel + (6i32 - i as i32).max(0) * 2 + if rel >= 40 { *ptie } else { 0 }, seq, t.clone()));
            seq += 1;
        }
    }
    all.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    all.into_iter().map(|(_, _, t)| t).collect()
}

pub async fn search(client: &Client, cache: &SingleFlightCache<Vec<Track>>, q: &str, filter: Option<&str>, acc: &LinkedAccounts) -> Result<Vec<Track>, String> {
    search_streaming(client, cache, q, filter, acc, |_| {}).await
}

async fn timeout_search<F: std::future::Future<Output = Result<Vec<Track>, String>>>(secs: u64, label: &str, fut: F) -> Result<Vec<Track>, String> {
    tokio::time::timeout(Duration::from_secs(secs), fut).await.unwrap_or_else(|_| Err(format!("{label} search timed out.")))
}

pub async fn search_streaming<F: FnMut(Vec<Track>)>(client: &Client, cache: &SingleFlightCache<Vec<Track>>, query: &str, filter: Option<&str>, acc: &LinkedAccounts, mut on_partial: F) -> Result<Vec<Track>, String> {
    let t = query.trim();
    if t.is_empty() { return Ok(Vec::new()); }
    if t.get(..13).map(|p| p.eq_ignore_ascii_case("listenbrainz:")).unwrap_or(false) && t.len() > 13 { return listenbrainz::fetch_recent_listens(client, &t[13..], 50).await; }
    if spotify::parse_spotify_url(t).is_some() { return Ok(spotify::import_spotify_url(client, t, acc).await?.tracks); }
    if deezer::parse_deezer_url(t).is_some() { return Ok(deezer::import_deezer_url(client, t).await?.tracks); }
    if is_soundcloud_url(t) { return Ok(soundcloud::import_playlist_url(client, t, acc).await?.tracks); }
    if youtube::extract_playlist_id(t).is_some() || youtube::extract_video_id(t).is_some() { return youtube::search_songs(client, t, 50).await; }

    let filter = filter.unwrap_or("all");
    let has_jm = !acc.jamendo_client_id.trim().is_empty();
    let cache_key = format!("{filter}|{}|{}|jm:{has_jm}", t.to_lowercase(), acc.disabled_providers.join(","));
    if let Some(c) = cache.get(&cache_key).await { return Ok(c); }

    let result: Result<Vec<Track>, String> = match filter {
        "youtube" => timeout_search(12, "YouTube Music", youtube::search_songs(client, t, 24)).await,
        "soundcloud" => timeout_search(12, "SoundCloud", soundcloud::search(client, t, 20, acc)).await,
        "jiosaavn" => timeout_search(12, "JioSaavn", jiosaavn::search(client, t, 20)).await,
        "audius" => timeout_search(12, "Audius", audius::search(client, t, 20)).await,
        "deezer" => timeout_search(12, "Deezer", deezer::search(client, t, 20)).await,
        "radio" => timeout_search(12, "Radio", radiobrowser::search(client, t, 20)).await,
        "archive" => timeout_search(12, "Archive.org", archive::search(client, t, 16)).await,
        "jamendo" => if !has_jm { return Err("Link a free Jamendo Client ID in Sources & Accounts to search Jamendo.".into()); } else { timeout_search(12, "Jamendo", jamendo::search(client, t, 20, acc)).await },
        _ => {
            let mut set: tokio::task::JoinSet<(usize, Option<Vec<Track>>)> = tokio::task::JoinSet::new();
            let q = t.to_string();
            macro_rules! fan { ($idx:expr, $id:expr, $ms:expr, |$c:ident, $q:ident, $a:ident| $f:expr) => {
                if is_provider_enabled(acc, $id) { let ($c, $q, $a) = (client.clone(), q.clone(), acc.clone()); set.spawn(async move { let _ = &$a; ($idx, tokio::time::timeout(Duration::from_millis($ms), $f).await.ok().and_then(Result::ok)) }); }
            }; }
            fan!(0, "youtube", 10000, |c, q, _a| youtube::search_songs(&c, &q, 14));
            fan!(1, "soundcloud", 8000, |c, q, a| soundcloud::search(&c, &q, 10, &a));
            fan!(2, "jiosaavn", 8000, |c, q, _a| jiosaavn::search(&c, &q, 8));
            fan!(3, "audius", 8000, |c, q, _a| audius::search(&c, &q, 8));
            fan!(4, "deezer", 8000, |c, q, _a| deezer::search(&c, &q, 6));
            if has_jm { fan!(5, "jamendo", 8000, |c, q, a| jamendo::search(&c, &q, 6, &a)); }

            let (q_low, q_flags, pq) = (t.to_lowercase(), detect_variant_flags(t), youtube::PreparedQuery::new(t));
            let clean_non_yt = |list: Vec<Track>| list.into_iter().filter(|tr| {
                let hay = format!("{} {} {}", tr.title, tr.artist, tr.album).to_lowercase();
                !["karaoke", "ringtone", "originally performed by", "in the style of"].iter().any(|s| hay.contains(s) && !q_low.contains(s))
                    && !detect_variant_flags(&hay).extra_over(q_flags).has(VariantFlags::INSTRUMENTAL | VariantFlags::TEMPO)
            }).collect::<Vec<_>>();
            let (mut b, mut sc_done, mut any_ok, mut grace): ([Vec<Track>; 6], bool, bool, Option<tokio::time::Instant>) = (Default::default(), !is_provider_enabled(acc, "soundcloud"), false, None);
            let ties = [12, 10, 8, 6, 4, 2];
            while !set.is_empty() {
                let next = match grace { Some(dl) => match tokio::time::timeout_at(dl, set.join_next()).await { Ok(x) => x, Err(_) => { set.abort_all(); break; } }, None => set.join_next().await };
                let Some(Ok((idx, opt))) = next else { if next.is_none() { break; } continue; };
                let tracks = match opt { Some(v) => { any_ok = true; v } None => Vec::new() };
                b[idx] = if idx == 0 { tracks } else { clean_non_yt(tracks) };
                if idx == 1 { sc_done = true; }
                let added = b[idx].len();
                if idx == 0 && added > 0 && !set.is_empty() {
                    let strong = b[0].iter().filter(|tr| youtube::query_relevance_score_prepared(&pq, tr) >= 60).count();
                    grace = Some(tokio::time::Instant::now() + Duration::from_millis(if strong >= 2 && sc_done { 450 } else { 1400 }));
                } else if idx == 1 && !b[0].is_empty() && !set.is_empty() && b[0].iter().chain(&b[1]).filter(|tr| youtube::query_relevance_score_prepared(&pq, tr) >= 60).count() >= 2 {
                    let tight = tokio::time::Instant::now() + Duration::from_millis(350);
                    grace = Some(grace.map_or(tight, |g| g.min(tight)));
                }
                if added > 0 && !set.is_empty() {
                    if grace.is_none() && added >= 6 { grace = Some(tokio::time::Instant::now() + Duration::from_millis(if sc_done { 500 } else { 1400 })); }
                    on_partial(merge_search_buckets(&pq, &[(&b[0], ties[0]), (&b[1], ties[1]), (&b[2], ties[2]), (&b[3], ties[3]), (&b[4], ties[4]), (&b[5], ties[5])]));
                }
            }
            let out = merge_search_buckets(&pq, &[(&b[0], ties[0]), (&b[1], ties[1]), (&b[2], ties[2]), (&b[3], ties[3]), (&b[4], ties[4]), (&b[5], ties[5])]);
            if out.is_empty() && !any_ok { Err("No tracks returned by any enabled provider. Check Sources & Accounts or your connection.".into()) } else { Ok(out) }
        }
    };
    if let Ok(ref trs) = result { if !trs.is_empty() { cache.insert(cache_key, trs.clone()).await; } }
    result
}

pub async fn import_playlist_url(client: &Client, raw_url: &str, acc: &LinkedAccounts) -> Result<ImportedPlaylist, String> {
    let t = raw_url.trim();
    if t.is_empty() { return Err("Paste a Spotify, YouTube Music, SoundCloud, or Deezer link.".into()); }
    if spotify::parse_spotify_url(t).is_some() { return spotify::import_spotify_url(client, t, acc).await; }
    if is_soundcloud_url(t) { return soundcloud::import_playlist_url(client, t, acc).await; }
    if deezer::parse_deezer_url(t).is_some() { return deezer::import_deezer_url(client, t).await; }
    let yt_vid = youtube::extract_video_id(t);
    if let Some(lid) = youtube::extract_playlist_id(t) {
        if !(youtube::is_dynamic_radio_playlist(&lid) && yt_vid.is_some()) {
            match youtube::import_playlist(client, t, 120).await { Ok(pl) => return Ok(pl), Err(_) if yt_vid.is_some() => {} Err(e) => return Err(e) }
        }
    }
    if let Some(vid) = yt_vid {
        let tr = youtube::fetch_single_video_meta(client, &vid).await?;
        return Ok(ImportedPlaylist { name: tr.title.clone(), source: "YouTube".into(), artwork_url: tr.artwork_url.clone(), tracks: vec![tr] });
    }
    Err("Unrecognized link — paste a Spotify playlist/album, YouTube Music playlist, SoundCloud set/profile, or Deezer playlist URL.".into())
}

async fn resolve_direct(client: &Client, mc: &Client, track: &Track, acc: &LinkedAccounts) -> Result<ResolvedStream, String> {
    match track.provider {
        ProviderKind::Youtube => youtube::resolve_audio_stream_with_media(client, mc, &track.source_id, acc).await,
        ProviderKind::Soundcloud => soundcloud::resolve_audio_stream_with_media(client, mc, &track.source_id, acc).await,
        ProviderKind::Audius => audius::resolve_audio_stream(mc, &track.source_id).await,
        ProviderKind::Jiosaavn => jiosaavn::resolve_audio_stream(mc, &track.source_id).await,
        ProviderKind::Radio => radiobrowser::resolve_audio_stream(mc, &track.source_id).await,
        ProviderKind::Jamendo => jamendo::resolve_audio_stream(mc, &track.source_id).await,
        ProviderKind::Archive => archive::resolve_audio_stream_with_media(client, mc, &track.source_id).await,
        _ => Err("Catalog or plugin track requires dedicated stream resolver".into()),
    }
}

fn build_search_query(tr: &Track) -> String {
    let a = strip_channel_suffix_slice(&tr.artist);
    if !a.is_empty() && !is_placeholder_artist(a) { format!("{} {a}", tr.title.trim()).trim().into() } else { tr.title.trim().into() }
}

fn build_clean_fallback_query(tr: &Track) -> Option<String> {
    let (bt, pa) = (base_title_without_version(&tr.title), primary_artist_slice(&tr.artist));
    let cq: String = if !pa.is_empty() && !is_placeholder_artist(pa) { format!("{bt} {pa}").trim().into() } else { bt.trim().into() };
    (!cq.is_empty() && !cq.eq_ignore_ascii_case(&build_search_query(tr))).then_some(cq)
}

pub(crate) fn rank_matching_candidates(cands: Vec<Track>, track: &Track, skip: Option<&HashSet<String>>) -> Vec<Track> {
    rank_matching_candidates_with_bonus(cands.into_iter().map(|c| (c, 0)).collect(), track, skip)
}

fn rank_matching_candidates_with_bonus(cands: Vec<(Track, i32)>, track: &Track, skip: Option<&HashSet<String>>) -> Vec<Track> {
    let (pa_raw, base_t, mut b3) = (primary_artist_slice(&track.artist), base_title_without_version(&track.title), [0u8; 256]);
    let clean_t = normalize_alnum_fast(&base_t, &mut b3);
    with_target_score_ctx(&track.title, &track.artist, |ctx| {
        let mut seen = HashSet::new();
        let mut ranked: Vec<(i32, Track)> = cands.into_iter()
            .filter(|(c, _)| skip.map(|s| !s.contains(&c.source_id)).unwrap_or(true) && seen.insert(c.source_id.clone()))
            .filter_map(|(c, bonus)| {
                let (mut b1, mut b2) = ([0u8; 256], [0u8; 256]);
                let (ct, ca) = (normalize_alnum_fast(&c.title, &mut b1), normalize_alnum_fast(strip_channel_suffix_slice(&c.artist), &mut b2));
                let sc = score_norm_prepared(ctx, track.duration_ms, &c, ct.as_str(), ca.as_str());
                passes_candidate_match_pre(clean_t.as_str(), ctx.pa_fold.as_str(), pa_raw.len(), ctx.pa_placeholder, sc, ct.as_str(), ca.as_str()).then_some((sc + bonus, c))
            }).collect();
        ranked.sort_by(|a, b| b.0.cmp(&a.0));
        ranked.into_iter().map(|(_, t)| t).collect()
    })
}

async fn resolve_via_provider_inner(client: &Client, mc: &Client, pid: &str, track: &Track, acc: &LinkedAccounts, gen: Option<u64>, verified_only: bool) -> Result<ResolvedStream, String> {
    if is_superseded(gen) { return Err("Playback superseded by newer track".into()); }
    let (query, clean_q) = (build_search_query(track), build_clean_fallback_query(track));
    let filt = |v: Vec<Track>| if verified_only { v.into_iter().filter(|c| is_verified_studio_cross_match(track, c)).collect() } else { v };
    match pid.trim().to_ascii_lowercase().as_str() {
        "youtube_embed" => {
            if track.provider == ProviderKind::Youtube { return youtube::resolve_embed_fallback(client, &track.source_id).await; }
            if let Some(best) = youtube::search_songs(client, &query, 5).await.ok().and_then(|c| rank_matching_candidates(c, track, None).into_iter().next()) {
                return youtube::resolve_embed_fallback(client, &best.source_id).await;
            }
            Err("No embeddable YouTube video matched".into())
        }
        "youtube" => {
            let mut tried = HashSet::new();
            if track.provider == ProviderKind::Youtube { tried.insert(track.source_id.clone()); }
            let aq = format!("{query} audio");
            let (s_res, w_res) = tokio::join!(
                tokio::time::timeout(Duration::from_secs(20), youtube::search_songs_with_tiers(client, &query, 8)),
                tokio::time::timeout(Duration::from_secs(20), youtube::search_web_videos_with_topic(client, &aq, 6)),
            );
            let (mut comb, mut err) = (Vec::new(), None);
            match s_res {
                Ok(Ok(items)) => comb.extend(items.into_iter().map(|(t, tier)| (t, match tier { 2 => 24, 1 => 4, _ => -18 }))),
                Ok(Err(e)) => err = Some(e), Err(_) => err = Some("YouTube Music search timed out".into()),
            }
            match w_res {
                Ok(Ok(items)) => comb.extend(items.into_iter().map(|(t, top)| (t, if top { 16 } else { -18 }))),
                Ok(Err(e)) if err.is_none() => err = Some(e), Err(_) if err.is_none() => err = Some("YouTube web search timed out".into()), _ => {}
            }
            let mut ranked = rank_matching_candidates_with_bonus(comb, track, Some(&tried));
            if ranked.is_empty() {
                if let Some(ref cq) = clean_q {
                    if let Ok(Ok(c)) = tokio::time::timeout(Duration::from_secs(12), youtube::search_songs_with_tiers(client, cq, 6)).await {
                        ranked = rank_matching_candidates_with_bonus(c.into_iter().map(|(t, tier)| (t, if tier == 2 { 24 } else if tier == 1 { 4 } else { -18 })).collect(), track, Some(&tried));
                    }
                }
            }
            if ranked.is_empty() { return Err(err.unwrap_or_else(|| "No YouTube search candidates matched".into())); }
            let mut last = "No unlocked YouTube stream matched".to_string();
            for (idx, cand) in ranked.into_iter().take(2).enumerate() {
                if is_superseded(gen) { return Err("Playback superseded by newer track".into()); }
                tried.insert(cand.source_id.clone());
                match tokio::time::timeout(Duration::from_secs(if idx == 0 { 28 } else { 18 }), youtube::resolve_audio_stream_with_media(client, mc, &cand.source_id, acc)).await {
                    Ok(Ok(s)) => return Ok(s), Ok(Err(e)) => last = e, Err(_) => last = "YouTube stream probe timed out".into(),
                }
            }
            Err(last)
        }
        pk @ ("soundcloud" | "jiosaavn" | "audius" | "jamendo" | "archive") => {
            let (kind, plim, flim, max_try, msg) = match pk {
                "soundcloud" => (ProviderKind::Soundcloud, 10, 8, 3, "No full SoundCloud stream matched"),
                "jiosaavn" => (ProviderKind::Jiosaavn, 6, 6, 2, "No JioSaavn stream matched"),
                "audius" => (ProviderKind::Audius, 6, 6, 2, "No Audius stream matched"),
                "jamendo" => (ProviderKind::Jamendo, 5, 5, 1, "No Jamendo stream matched"),
                _ => (ProviderKind::Archive, 4, 4, 1, "No Archive.org stream matched"),
            };
            let mut tried = HashSet::new();
            if track.provider == kind { tried.insert(track.source_id.clone()); }
            let skip = (!tried.is_empty()).then_some(&tried);
            let run = |qs: String, lim: usize| async move {
                match kind {
                    ProviderKind::Soundcloud => soundcloud::search_with_policy(client, &qs, lim, acc, true).await,
                    ProviderKind::Jiosaavn => jiosaavn::search(client, &qs, lim).await,
                    ProviderKind::Audius => audius::search(client, &qs, lim).await,
                    ProviderKind::Jamendo => jamendo::search(client, &qs, lim, acc).await,
                    _ => archive::search(client, &qs, lim).await,
                }
            };
            let mut ranked = filt(rank_matching_candidates(run(query.clone(), plim).await?, track, skip));
            if ranked.is_empty() { if let Some(ref cq) = clean_q { if let Ok(c) = run(cq.clone(), flim).await { ranked = filt(rank_matching_candidates(c, track, skip)); } } }
            for cand in ranked.into_iter().take(max_try) {
                if is_superseded(gen) { return Err("Playback superseded by newer track".into()); }
                let res = match kind {
                    ProviderKind::Soundcloud => soundcloud::resolve_audio_stream_with_media(client, mc, &cand.source_id, acc).await,
                    ProviderKind::Jiosaavn => jiosaavn::resolve_audio_stream(mc, &cand.source_id).await,
                    ProviderKind::Audius => audius::resolve_audio_stream(mc, &cand.source_id).await,
                    ProviderKind::Jamendo => jamendo::resolve_audio_stream(mc, &cand.source_id).await,
                    _ => archive::resolve_audio_stream_for_title(client, mc, &cand.source_id, Some(&track.title)).await,
                };
                if let Ok(s) = res { return Ok(s); }
            }
            Err(msg.into())
        }
        _ => Err(format!("Unsupported provider: {pid}")),
    }
}

async fn resolve_via_provider(client: &Client, mc: &Client, pid: &str, tr: &Track, acc: &LinkedAccounts, gen: Option<u64>, max_b: Duration, ver: bool) -> Result<ResolvedStream, String> {
    let b = match pid.trim().to_ascii_lowercase().as_str() { "youtube" => YT_PROVIDER_BUDGET, "soundcloud" => SC_PROVIDER_BUDGET, _ => OTHER_PROVIDER_BUDGET }.min(max_b);
    if b.is_zero() { return Err(format!("{pid} skipped: cascade deadline reached")); }
    tokio::time::timeout(b, resolve_via_provider_inner(client, mc, pid, tr, acc, gen, ver)).await.unwrap_or_else(|_| Err(format!("{pid} timed out")))
}

pub async fn resolve_track_stream(client: &Client, tr: &Track, cache: &StreamCache, fl: &SingleFlight, acc: &LinkedAccounts, refresh: bool, pref: Option<&str>) -> Result<ResolvedStream, String> {
    resolve_track_stream_internal(client, client, tr, cache, fl, acc, refresh, pref, None, FULL_CASCADE_BUDGET).await
}
pub async fn resolve_track_stream_prefetch(client: &Client, mc: &Client, tr: &Track, cache: &StreamCache, fl: &SingleFlight, acc: &LinkedAccounts) -> Result<ResolvedStream, String> {
    let gen = PLAY_GENERATION.load(Ordering::SeqCst);
    race_gen(Some(gen), resolve_track_stream_internal(client, mc, tr, cache, fl, acc, false, None, Some(gen), PREFETCH_CASCADE_BUDGET)).await
}
pub async fn resolve_track_stream_with_gen(client: &Client, mc: &Client, tr: &Track, cache: &StreamCache, fl: &SingleFlight, acc: &LinkedAccounts, refresh: bool, pref: Option<&str>, gen: Option<u64>) -> Result<ResolvedStream, String> {
    resolve_track_stream_internal(client, mc, tr, cache, fl, acc, refresh, pref, gen, FULL_CASCADE_BUDGET).await
}

#[allow(clippy::too_many_arguments)]
async fn resolve_track_stream_internal(client: &Client, mc: &Client, tr: &Track, cache: &StreamCache, fl: &SingleFlight, acc: &LinkedAccounts, refresh: bool, pref: Option<&str>, gen: Option<u64>, total_b: Duration) -> Result<ResolvedStream, String> {
    let raw_order = if acc.provider_order.is_empty() { LinkedAccounts::default().provider_order } else { acc.provider_order.clone() };
    let enabled_sig: String = raw_order.iter().filter(|p| is_provider_enabled(acc, p)).map(|p| p.to_ascii_lowercase()).collect::<Vec<_>>().join(",");
    let cache_key = format!("{:?}:{}:{}:{enabled_sig}", tr.provider, tr.id, pref.unwrap_or("auto"));
    let now = epoch_now();
    if refresh { cache.write().await.remove(&cache_key); }
    else if let Some(hit) = cache.read().await.get(&cache_key).cloned().filter(|h| now.saturating_sub(h.cached_at_epoch) < STREAM_TTL_SECS && stream_url_fresh(&h.url, now)) { return Ok(hit); }

    let fl_dl = Instant::now() + total_b;
    let _guard = if !refresh {
        loop {
            if is_superseded(gen) { return Err("Playback superseded by newer track".into()); }
            match fl.enter(&cache_key) {
                FlightSlot::Leader(g) => break Some(g),
                FlightSlot::Follower(rx) => {
                    let wb = fl_dl.saturating_duration_since(Instant::now()).max(Duration::from_millis(1));
                    let _ = race_gen(gen, async { let _ = tokio::time::timeout(wb, SingleFlight::wait_done(rx)).await; Ok::<(), String>(()) }).await?;
                    if let Some(hit) = cache.read().await.get(&cache_key).cloned().filter(|h| { let nc = epoch_now(); nc.saturating_sub(h.cached_at_epoch) < STREAM_TTL_SECS && stream_url_fresh(&h.url, nc) }) { return Ok(hit); }
                    if Instant::now() >= fl_dl { break None; }
                }
            }
        }
    } else { None };

    let deadline = Instant::now() + total_b;
    let rem = || deadline.saturating_duration_since(Instant::now());
    if let Some(p) = pref.filter(|p| !p.is_empty() && *p != "auto") {
        let s = resolve_via_provider(client, mc, p, tr, acc, gen, rem(), false).await?;
        insert_stream_cache(cache, cache_key, s.clone(), now).await; return Ok(s);
    }
    if tr.provider == ProviderKind::Radio {
        let db = OTHER_PROVIDER_BUDGET.min(rem());
        if db.is_zero() { return Err("Live radio station timed out".into()); }
        let s = tokio::time::timeout(db, resolve_direct(client, mc, tr, acc)).await.map_err(|_| "Live radio station timed out")??;
        insert_stream_cache(cache, cache_key, s.clone(), now).await; return Ok(s);
    }
    let mut errors = Vec::new();
    if should_try_direct_provider(tr.provider, acc) && !is_superseded(gen) {
        let db = match tr.provider { ProviderKind::Youtube => YT_DIRECT_BUDGET, ProviderKind::Soundcloud => SC_PROVIDER_BUDGET, _ => OTHER_PROVIDER_BUDGET }.min(rem());
        if !db.is_zero() {
            let direct = race_gen(gen, async { Ok(tokio::time::timeout(db, resolve_direct(client, mc, tr, acc)).await) }).await?;
            match direct {
                Ok(Ok(s)) => { insert_stream_cache(cache, cache_key, s.clone(), now).await; return Ok(s); }
                Ok(Err(e)) => errors.push(e),
                Err(_) => errors.push(format!("{:?} direct stream timed out", tr.provider)),
            }
        }
    }

    let raw_enabled: Vec<String> = raw_order.into_iter().filter(|p| is_provider_enabled(acc, p) && !(p.eq_ignore_ascii_case("jamendo") && acc.jamendo_client_id.trim().is_empty())).collect();
    // Skip slow Archive.org lookup during automatic non-Archive cascades unless Archive is the only enabled source
    let order: Vec<String> = if tr.provider != ProviderKind::Archive && raw_enabled.iter().any(|p| !p.eq_ignore_ascii_case("archive")) {
        raw_enabled.into_iter().filter(|p| !p.eq_ignore_ascii_case("archive")).collect()
    } else { raw_enabled };
    let yt_en = is_provider_enabled(acc, "youtube");
    let p1: Vec<String> = if yt_en && tr.provider == ProviderKind::Youtube { order.iter().filter(|p| !p.eq_ignore_ascii_case("youtube")).cloned().collect() } else { order.clone() };
    if let Some(s) = run_provider_cascade(client, mc, tr, acc, &p1, gen, deadline, yt_en, &mut errors).await? {
        insert_stream_cache(cache, cache_key, s.clone(), now).await; return Ok(s);
    }
    if yt_en && !is_superseded(gen) {
        let embed_opt = race_gen(gen, async {
            let vid = if tr.provider == ProviderKind::Youtube { Some(tr.source_id.clone()) }
                else if let Ok(Ok(cands)) = tokio::time::timeout(Duration::from_secs(8), youtube::search_songs_with_tiers(client, &build_search_query(tr), 6)).await {
                    let atvs: Vec<Track> = cands.iter().filter(|(_, tier)| *tier == 2).map(|(t, _)| t.clone()).collect();
                    let pool = if !atvs.is_empty() { atvs } else { cands.into_iter().map(|(t, _)| t).collect() };
                    rank_matching_candidates(pool, tr, None).into_iter().next().map(|c| c.source_id)
                } else { None };
            Ok(match vid { Some(v) => youtube::resolve_embed_fallback(client, &v).await.ok(), None => None })
        }).await?;
        if let Some(s) = embed_opt { insert_stream_cache(cache, cache_key, s.clone(), now).await; return Ok(s); }
        let non_yt: Vec<String> = order.into_iter().filter(|p| !p.eq_ignore_ascii_case("youtube")).collect();
        if let Some(s) = run_provider_cascade(client, mc, tr, acc, &non_yt, gen, deadline, false, &mut errors).await? {
            insert_stream_cache(cache, cache_key, s.clone(), now).await; return Ok(s);
        }
    }
    Err(format!("No playable stream found for \"{}\" ({}). Open Sources & Accounts to link SoundCloud or try an alternate source.", tr.title, errors.into_iter().take(6).collect::<Vec<_>>().join(" | ")))
}

#[allow(clippy::too_many_arguments)]
async fn run_provider_cascade(client: &Client, mc: &Client, tr: &Track, acc: &LinkedAccounts, order: &[String], gen: Option<u64>, deadline: Instant, ver: bool, errors: &mut Vec<String>) -> Result<Option<ResolvedStream>, String> {
    let rem = || deadline.saturating_duration_since(Instant::now());
    let mut skip: HashSet<String> = HashSet::new();
    if order.len() >= 2 && order[0].eq_ignore_ascii_case("youtube") && order[1].eq_ignore_ascii_case("soundcloud") && !is_superseded(gen) {
        let r = rem();
        if !r.is_zero() {
            skip.extend(["youtube".into(), "soundcloud".into()]);
            let hedged = race_gen(gen, async {
                let (yf, sf) = (resolve_via_provider(client, mc, "youtube", tr, acc, gen, r, ver), resolve_via_provider(client, mc, "soundcloud", tr, acc, gen, r, ver));
                tokio::pin!(yf, sf);
                Ok(tokio::select! {
                    y = &mut yf => match y { Ok(s) => Ok(s), Err(ye) => sf.await.map_err(|se| (ye, se)) },
                    s = &mut sf => match s { Ok(sc) => match tokio::time::timeout(Duration::from_millis(1_400), &mut yf).await { Ok(Ok(yt)) => Ok(yt), _ => Ok(sc) }, Err(se) => yf.await.map_err(|ye| (ye, se)) },
                })
            }).await?;
            match hedged { Ok(s) => return Ok(Some(s)), Err((ye, se)) => { errors.push(format!("youtube: {ye}")); errors.push(format!("soundcloud: {se}")); } }
        }
    }
    let rest: Vec<String> = order.iter().filter(|p| !skip.contains(&p.to_ascii_lowercase())).cloned().collect();
    if rest.is_empty() { return Ok(None); }
    if is_superseded(gen) { return Err("Playback superseded by newer track".into()); }
    let r = rem();
    if r.is_zero() { errors.push("cascade deadline reached".into()); return Ok(None); }
    if rest.len() == 1 {
        let prov = &rest[0];
        return match race_gen(gen, async { Ok(resolve_via_provider(client, mc, prov, tr, acc, gen, r, ver).await) }).await? {
            Ok(s) => Ok(Some(s)), Err(e) => { errors.push(format!("{prov}: {e}")); Ok(None) }
        };
    }
    let mut set: tokio::task::JoinSet<(usize, String, Result<ResolvedStream, String>)> = tokio::task::JoinSet::new();
    let mut pending: u32 = 0;
    for (idx, prov) in rest.into_iter().enumerate() {
        if idx < 32 { pending |= 1u32 << idx; }
        let (c, m, t, a) = (client.clone(), mc.clone(), tr.clone(), acc.clone());
        set.spawn(async move { let res = resolve_via_provider(&c, &m, &prov, &t, &a, gen, r, ver).await; (idx, prov, res) });
    }
    let (mut best, mut grace): (Option<(usize, ResolvedStream)>, Option<tokio::time::Instant>) = (None, None);
    while !set.is_empty() {
        let next = race_gen(gen, async {
            Ok(match grace { Some(dl) => tokio::time::timeout_at(dl, set.join_next()).await.ok().flatten(), None => set.join_next().await })
        }).await;
        let next = match next { Ok(v) => v, Err(e) => { set.abort_all(); return Err(e); } };
        let Some(Ok((idx, prov, res))) = next else { set.abort_all(); break; };
        if idx < 32 { pending &= !(1u32 << idx); }
        match res { Ok(s) => if best.as_ref().map(|(bi, _)| idx < *bi).unwrap_or(true) { best = Some((idx, s)); }, Err(e) => errors.push(format!("{prov}: {e}")) }
        if let Some((bi, _)) = best {
            if (pending & if bi < 32 { (1u32 << bi) - 1 } else { u32::MAX }) == 0 { set.abort_all(); break; }
            if grace.is_none() { grace = Some(tokio::time::Instant::now() + Duration::from_millis(450)); }
        }
    }
    Ok(best.map(|(_, s)| s))
}

pub async fn find_alternate_sources(client: &Client, track: &Track, acc: &LinkedAccounts) -> Result<Vec<Track>, String> {
    let (q, aq) = (build_search_query(track), format!("{} audio", build_search_query(track)));
    async fn run_if<F: std::future::Future<Output = Result<Vec<Track>, String>>>(en: bool, f: F) -> Vec<Track> {
        if !en { return Vec::new(); }
        tokio::time::timeout(Duration::from_secs(9), f).await.ok().and_then(Result::ok).unwrap_or_default()
    }
    let (a, b, c, d, e) = tokio::join!(
        run_if(is_provider_enabled(acc, "youtube"), youtube::search_songs(client, &q, 4)),
        run_if(is_provider_enabled(acc, "youtube"), youtube::search_web_videos(client, &aq, 4)),
        run_if(is_provider_enabled(acc, "soundcloud"), soundcloud::search(client, &q, 5, acc)),
        run_if(is_provider_enabled(acc, "jiosaavn"), jiosaavn::search(client, &q, 4)),
        run_if(is_provider_enabled(acc, "audius"), audius::search(client, &q, 4)),
    );
    Ok(rank_matching_candidates(a.into_iter().chain(b).chain(c).chain(d).chain(e).collect(), track, None).into_iter().take(16).collect())
}

async fn probe_vec<F: std::future::Future<Output = Result<Vec<Track>, String>>>(id: &str, name: &str, ok_msg: String, empty: &str, fut: F) -> ProviderHealth {
    let t0 = Instant::now();
    let (ok, detail) = match tokio::time::timeout(Duration::from_secs(20), fut).await {
        Ok(Ok(v)) if !v.is_empty() => (true, ok_msg), Ok(Ok(_)) => (false, empty.into()), Ok(Err(e)) => (false, e), Err(_) => (false, "Timed out after 20s".into()),
    };
    ProviderHealth { id: id.into(), name: name.into(), ok, latency_ms: t0.elapsed().as_millis() as u64, detail }
}

pub async fn check_providers_health(client: &Client, acc: &LinkedAccounts) -> Vec<ProviderHealth> {
    let sc_ok = if acc.soundcloud_handle.is_empty() { "Full HLS streaming ready".into() } else { format!("Linked: {}", acc.soundcloud_handle) };
    let sp_fut = async {
        let t0 = Instant::now();
        let (ok, detail) = match tokio::time::timeout(Duration::from_secs(20), spotify::import_spotify_url(client, "https://open.spotify.com/album/4m2880jivSbbyEGAKfITCa", acc)).await {
            Ok(Ok(pl)) => (true, format!("Embed scraper ready ({} tracks verified)", pl.tracks.len())), Ok(Err(e)) => (false, e), Err(_) => (false, "Timed out after 20s".into()),
        };
        ProviderHealth { id: "spotify".into(), name: "Spotify Importer".into(), ok, latency_ms: t0.elapsed().as_millis() as u64, detail }
    };
    let (yt, sc, js, au, rad, dz, sp) = tokio::join!(
        probe_vec("youtube", "YouTube Music", "Direct AAC + Up Next Auto-Radio active".into(), "Search returned empty", youtube::search_songs(client, "Daft Punk", 1)),
        probe_vec("soundcloud", "SoundCloud", sc_ok, "No tracks returned", soundcloud::search(client, "HOME Resonance", 1, acc)),
        probe_vec("jiosaavn", "JioSaavn", "320/160/96k AAC ready".into(), "Empty response", jiosaavn::search(client, "Weeknd", 1)),
        probe_vec("audius", "Audius", "320k MP3 decentralized nodes online".into(), "No tracks returned", audius::fetch_trending(client, 1)),
        probe_vec("radio", "Live Radio", "24/7 global stations online".into(), "No stations returned", radiobrowser::fetch_featured_stations(client, 1)),
        probe_vec("deezer", "Deezer Catalog", "Catalog & playlist importer ready".into(), "No matches", deezer::search(client, "Daft Punk", 1)),
        sp_fut,
    );
    vec![yt, sc, js, au, rad, dz, sp]
}
