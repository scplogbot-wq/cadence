use axum::{
    body::{Body, Bytes},
    extract::{Path, Query, State},
    http::{header, HeaderMap, HeaderValue, Method, StatusCode},
    response::IntoResponse,
    routing::get,
    Router,
};
use futures_core::Stream;
use regex::Regex;
use serde::Deserialize;
use std::collections::{HashMap, HashSet, VecDeque};
use std::net::{IpAddr, Ipv4Addr};
use std::pin::Pin;
use std::sync::{Arc, LazyLock};
use std::task::{Context, Poll};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::sync::{mpsc, RwLock};
use url::Url;

use crate::account_crypto::random_hex_128;
use crate::cache::{FlightSlot, SingleFlight};
pub(crate) use crate::http_util::{read_body_capped, read_text_capped};
use crate::models::ResolvedStream;
use crate::plugins::PluginManager;

const MAX_PROXY_STREAMS: usize = 16;
const MAX_HLS_HOSTS: usize = 32;
pub(crate) const WARM_HEAD_CHUNK_BYTES: usize = 96 * 1024;
const WARM_HEAD_MAX_BYTES: usize = 128 * 1024;
const WARM_HEAD_TTL_SECS: u64 = 180;
pub(crate) const MAX_ARTWORK_CACHE_ENTRIES: usize = 64;
const MAX_ARTWORK_ENTRY_BYTES: usize = 128 * 1024;
const MAX_ARTWORK_TOTAL_BYTES: usize = 6 * 1024 * 1024;
const MAX_ARTWORK_STREAM_BYTES: usize = 5 * 1024 * 1024;
pub(crate) const MAX_HLS_PLAYLIST_BYTES: usize = 1024 * 1024;
const DNS_CACHE_TTL: Duration = Duration::from_secs(60);
const MAX_DNS_CACHE_ENTRIES: usize = 256;

static DNS_PUBLIC_CACHE: LazyLock<std::sync::RwLock<HashMap<String, Instant>>> =
    LazyLock::new(|| std::sync::RwLock::new(HashMap::with_capacity(64)));

static HLS_URI_ATTR_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"URI="([^"]+)""#).expect("hls uri regex"));
static YT_EMBED_ID_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z0-9_-]{11}$").expect("yt embed id regex"));

fn epoch_secs() -> u64 { SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0) }

#[derive(Debug, Clone)]
pub struct WarmedHead {
    pub url: String,
    pub content_type: String,
    pub bytes: Vec<u8>,
    pub total_len: Option<u64>,
    pub cached_at_secs: u64,
}

#[derive(Clone)]
struct StoredWarmedHead {
    url: String,
    content_type: String,
    bytes: Bytes,
    total_len: u64,
    cached_at_secs: u64,
}

/// Generic bounded LRU map backing stream registry, HLS host cache, and zero-copy artwork cache.
pub struct BoundedLru<V> {
    pub map: HashMap<String, V>,
    pub order: VecDeque<String>,
    cap: usize,
}

impl<V> BoundedLru<V> {
    pub fn with_capacity(cap: usize) -> Self {
        Self { map: HashMap::with_capacity(cap), order: VecDeque::with_capacity(cap), cap }
    }
    pub fn contains(&self, key: &str) -> bool { self.map.contains_key(key) }
    pub fn len(&self) -> usize { self.map.len() }
    pub fn is_empty(&self) -> bool { self.map.is_empty() }
    pub fn clear(&mut self) { self.map.clear(); self.order.clear(); }
    pub fn shrink_to_fit(&mut self) { self.map.shrink_to_fit(); self.order.shrink_to_fit(); }
    pub fn get_cloned(&mut self, key: &str) -> Option<V> where V: Clone {
        let hit = self.map.get(key)?.clone();
        self.order.retain(|k| k != key);
        self.order.push_back(key.to_string());
        Some(hit)
    }
    pub fn insert_val(&mut self, key: String, val: V) {
        if self.map.contains_key(&key) {
            self.order.retain(|k| k != &key);
        } else {
            while self.map.len() >= self.cap {
                if let Some(oldest) = self.order.pop_front() { self.map.remove(&oldest); }
                else { self.map.clear(); break; }
            }
        }
        self.order.push_back(key.clone());
        self.map.insert(key, val);
    }
}

pub struct HlsHostCache(BoundedLru<()>);
impl HlsHostCache {
    pub fn new() -> Self { Self(BoundedLru::with_capacity(MAX_HLS_HOSTS)) }
    pub fn contains(&self, host: &str) -> bool { self.0.contains(host) }
    pub fn insert(&mut self, host: String) { self.0.insert_val(host, ()); }
    pub fn clear(&mut self) { self.0.clear(); }
    pub fn shrink_to_fit(&mut self) { self.0.shrink_to_fit(); }
    pub fn is_empty(&self) -> bool { self.0.is_empty() }
    pub fn len(&self) -> usize { self.0.len() }
}

pub struct ArtworkCache {
    inner: BoundedLru<(String, Bytes)>,
    total_bytes: usize,
}
impl ArtworkCache {
    pub(crate) fn new() -> Self { Self { inner: BoundedLru::with_capacity(MAX_ARTWORK_CACHE_ENTRIES), total_bytes: 0 } }
    pub(crate) fn peek(&self, key: &str) -> Option<(String, Bytes)> { self.inner.map.get(key).cloned() }
    pub(crate) fn get(&mut self, key: &str) -> Option<(String, Bytes)> { self.inner.get_cloned(key) }
    pub(crate) fn insert(&mut self, key: String, ct: String, bytes: Bytes) {
        let len = bytes.len();
        if len > MAX_ARTWORK_ENTRY_BYTES { return; }
        if let Some((_, prev)) = self.inner.map.remove(&key) {
            self.total_bytes = self.total_bytes.saturating_sub(prev.len());
            self.inner.order.retain(|k| k != &key);
        }
        while self.inner.map.len() >= self.inner.cap || self.total_bytes.saturating_add(len) > MAX_ARTWORK_TOTAL_BYTES {
            if let Some(oldest) = self.inner.order.pop_front() {
                if let Some((_, old_b)) = self.inner.map.remove(&oldest) {
                    self.total_bytes = self.total_bytes.saturating_sub(old_b.len());
                }
            } else {
                self.inner.clear();
                self.total_bytes = 0;
                break;
            }
        }
        self.inner.order.push_back(key.clone());
        self.inner.map.insert(key, (ct, bytes));
        self.total_bytes = self.total_bytes.saturating_add(len);
    }
    pub(crate) fn clear_and_shrink(&mut self) {
        self.inner.clear();
        self.inner.shrink_to_fit();
        self.total_bytes = 0;
    }
    #[cfg(test)]
    pub(crate) fn len(&self) -> usize { self.inner.len() }
}

struct ChannelStream(mpsc::Receiver<Result<Bytes, std::io::Error>>);
impl Stream for ChannelStream {
    type Item = Result<Bytes, std::io::Error>;
    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        self.0.poll_recv(cx)
    }
}

/// Strictly parses RFC 9110 `Content-Range: bytes <start>-<end>/<total|*>` enforcing `start <= end < total`.
pub(crate) fn parse_content_range_bounds(header_val: &str) -> Option<(u64, u64, Option<u64>)> {
    let trimmed = header_val.trim();
    let prefix = trimmed.get(..6)?;
    if !prefix.eq_ignore_ascii_case("bytes ") { return None; }
    let (range_part, total_part) = trimmed.get(6..)?.trim().split_once('/')?;
    let (start_s, end_s) = range_part.trim().split_once('-')?;
    let start = start_s.trim().parse::<u64>().ok()?;
    let end = end_s.trim().parse::<u64>().ok()?;
    if end < start { return None; }
    let tp = total_part.trim();
    let total = if tp == "*" {
        None
    } else {
        let t = tp.parse::<u64>().ok()?;
        if end >= t { return None; }
        Some(t)
    };
    Some((start, end, total))
}

pub(crate) fn parse_content_range_total(header_val: &str) -> Option<u64> {
    parse_content_range_bounds(header_val).and_then(|(_, _, t)| t)
}

async fn send_upstream_with_retry<F>(build_req: F, timeout: Duration) -> Result<reqwest::Response, &'static str>
where F: Fn() -> reqwest::RequestBuilder {
    for attempt in 0..2 {
        match tokio::time::timeout(timeout, build_req().send()).await {
            Ok(Ok(resp)) => {
                if attempt == 0 && matches!(resp.status().as_u16(), 502 | 503 | 504) {
                    tokio::time::sleep(Duration::from_millis(180)).await;
                    continue;
                }
                return Ok(resp);
            }
            Ok(Err(_)) if attempt == 0 => tokio::time::sleep(Duration::from_millis(180)).await,
            Ok(Err(_)) => return Err("Upstream stream request failed"),
            Err(_) => return Err("Upstream stream headers timed out"),
        }
    }
    Err("Upstream stream request failed")
}

pub type StreamRegistry = BoundedLru<ResolvedStream>;

#[derive(Clone)]
pub struct ProxyState {
    pub client: reqwest::Client,
    pub registry: Arc<RwLock<StreamRegistry>>,
    pub hls_hosts: Arc<RwLock<HlsHostCache>>,
    pub allowed_plugin_hosts: Arc<RwLock<HashSet<String>>>,
    pub plugins: Arc<RwLock<Option<Arc<PluginManager>>>>,
    warmed_head: Arc<RwLock<Option<StoredWarmedHead>>>,
    pub artwork_cache: Arc<RwLock<ArtworkCache>>,
    artwork_flight: SingleFlight,
    pub origin: Arc<str>,
    pub base_url: Arc<str>,
    pub allow_loopback_upstream: bool,
}

#[derive(Deserialize)] pub struct ArtworkQuery { pub url: String }
#[derive(Deserialize)] pub struct SegmentQuery { pub u: String }
#[derive(Deserialize, Default)]
pub struct EmbedQuery {
    #[serde(rename = "hostOrigin", default)]
    pub host_origin: Option<String>,
    #[serde(default)]
    pub start: Option<u32>,
    #[serde(default)]
    pub vol: Option<u8>,
    #[serde(default)]
    pub muted: Option<u8>,
}

pub struct StreamProxyHandle { pub base_url: String, pub state: ProxyState }

fn is_allowed_app_origin(origin: &str, proxy_origin: &str) -> bool {
    let norm = origin.trim().trim_end_matches('/');
    if norm.eq_ignore_ascii_case("http://tauri.localhost")
        || norm.eq_ignore_ascii_case("https://tauri.localhost")
        || norm.eq_ignore_ascii_case("tauri://localhost")
        || norm.eq_ignore_ascii_case(proxy_origin)
    { return true; }
    #[cfg(debug_assertions)]
    if norm.eq_ignore_ascii_case("http://localhost:1420") || norm.eq_ignore_ascii_case("http://127.0.0.1:1420") {
        return true;
    }
    false
}

fn cors_headers_for(state: &ProxyState, req_headers: &HeaderMap) -> HeaderMap {
    let mut h = HeaderMap::new();
    h.insert(header::VARY, HeaderValue::from_static("Origin"));
    h.insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    if let Some(raw) = req_headers.get(header::ORIGIN).and_then(|v| v.to_str().ok()) {
        if is_allowed_app_origin(raw, &state.origin) {
            if let Ok(hv) = HeaderValue::from_str(raw.trim()) {
                h.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, hv);
                h.insert(header::ACCESS_CONTROL_ALLOW_METHODS, HeaderValue::from_static("GET, HEAD, OPTIONS"));
                h.insert(header::ACCESS_CONTROL_ALLOW_HEADERS, HeaderValue::from_static("Range, Content-Type, Accept, Origin"));
                h.insert(header::ACCESS_CONTROL_EXPOSE_HEADERS, HeaderValue::from_static("Content-Length, Content-Range, Accept-Ranges, Content-Type, X-Cadence-Upstream-Status"));
                h.insert(header::ACCESS_CONTROL_MAX_AGE, HeaderValue::from_static("86400"));
            }
        }
    }
    h
}

async fn cors_preflight(State(state): State<ProxyState>, req_headers: HeaderMap) -> impl IntoResponse {
    if let Some(raw) = req_headers.get(header::ORIGIN).and_then(|v| v.to_str().ok()) {
        if !is_allowed_app_origin(raw, &state.origin) {
            return (StatusCode::FORBIDDEN, cors_headers_for(&state, &req_headers), "Origin not allowed").into_response();
        }
    }
    (StatusCode::NO_CONTENT, cors_headers_for(&state, &req_headers)).into_response()
}

fn cors_error(state: &ProxyState, req_headers: &HeaderMap, status: StatusCode, msg: &'static str) -> axum::response::Response {
    (status, cors_headers_for(state, req_headers), msg).into_response()
}

fn frame_ancestors_directive(proxy_origin: &str) -> String {
    #[cfg(debug_assertions)]
    { format!("http://tauri.localhost https://tauri.localhost tauri://localhost {proxy_origin} http://localhost:1420 http://127.0.0.1:1420") }
    #[cfg(not(debug_assertions))]
    { format!("http://tauri.localhost https://tauri.localhost tauri://localhost {proxy_origin}") }
}

pub(crate) fn is_response_public_ip(resp: &reqwest::Response) -> bool {
    validate_public_http_url(resp.url().as_str()).is_ok()
        && resp.remote_addr().map(|a| !is_private_or_local_ip(a.ip())).unwrap_or(false)
}

fn check_redirect_safe(resp: &reqwest::Response, allow_local: bool) -> bool {
    if allow_local { return true; }
    is_response_public_ip(resp)
}

fn copy_header_str(dst: &mut HeaderMap, name: header::HeaderName, val: &str) {
    if let Ok(hv) = HeaderValue::from_str(val) { dst.insert(name, hv); }
}

impl StreamProxyHandle {
    pub async fn start(client: reqwest::Client) -> Result<Self, String> { Self::start_with_loopback(client, false).await }

    #[cfg(test)]
    pub(crate) async fn start_allow_loopback_for_test(client: reqwest::Client) -> Result<Self, String> {
        Self::start_with_loopback(client, true).await
    }

    async fn start_with_loopback(client: reqwest::Client, allow_loopback_upstream: bool) -> Result<Self, String> {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.map_err(|e| format!("Failed binding loopback audio proxy: {e}"))?;
        let port = listener.local_addr().map_err(|e| format!("Failed reading loopback port: {e}"))?.port();
        let origin = format!("http://127.0.0.1:{port}");
        let session_secret = random_hex_128();
        let base_url = format!("{origin}/{session_secret}");
        let state = ProxyState {
            client, registry: Arc::new(RwLock::new(StreamRegistry::with_capacity(MAX_PROXY_STREAMS))),
            hls_hosts: Arc::new(RwLock::new(HlsHostCache::new())),
            allowed_plugin_hosts: Arc::new(RwLock::new(HashSet::new())),
            plugins: Arc::new(RwLock::new(None)), warmed_head: Arc::new(RwLock::new(None)),
            artwork_cache: Arc::new(RwLock::new(ArtworkCache::new())),
            artwork_flight: SingleFlight::new(),
            origin: Arc::from(origin.as_str()), base_url: Arc::from(base_url.as_str()), allow_loopback_upstream,
        };
        let protected = Router::new()
            .route("/stream/{token}", get(serve_stream).head(serve_stream).options(cors_preflight))
            .route("/hls/{token}/index.m3u8", get(serve_hls_playlist).head(serve_hls_playlist).options(cors_preflight))
            .route("/hls-seg/{token}", get(serve_hls_segment).head(serve_hls_segment).options(cors_preflight))
            .route("/artwork", get(serve_artwork).head(serve_artwork).options(cors_preflight))
            .route("/yt-embed/{video_id}", get(serve_yt_embed))
            .route("/yt-video/{video_id}", get(serve_yt_video))
            .route("/plugin-app/_bridge.js", get(serve_plugin_bridge_js))
            .route("/plugin-app/{plugin_id}/{*file_path}", get(serve_plugin_app_file))
            .route("/plugin-preview/{plugin_id}/{*file_path}", get(serve_plugin_preview_file));
        let app = Router::new()
            .nest(&format!("/{session_secret}"), protected)
            .with_state(state.clone());
        tokio::spawn(async move { let _ = axum::serve(listener, app).await; });
        Ok(Self { base_url, state })
    }

    pub async fn set_allowed_plugin_hosts(&self, hosts: HashSet<String>) { *self.state.allowed_plugin_hosts.write().await = hosts; }
    pub async fn set_plugin_manager(&self, plugins: Arc<PluginManager>) { *self.state.plugins.write().await = Some(plugins); }

    pub async fn register_stream(&self, mut stream: ResolvedStream) -> String {
        if let Some(vid) = stream.youtube_embed_id() { return format!("{}/yt-embed/{vid}", self.base_url); }
        stream.warmed_head = None;
        let (token, is_hls) = (random_hex_128(), stream.is_hls);
        self.state.registry.write().await.insert_val(token.clone(), stream);
        if is_hls { format!("{}/hls/{token}/index.m3u8", self.base_url) } else { format!("{}/stream/{token}", self.base_url) }
    }

    pub async fn seed_warmed_head(&self, head: WarmedHead) -> bool {
        let Some(total) = head.total_len else { return false; };
        if head.url.is_empty() || head.bytes.is_empty() || head.bytes.len() > WARM_HEAD_MAX_BYTES || total < head.bytes.len() as u64 {
            return false;
        }
        *self.state.warmed_head.write().await = Some(StoredWarmedHead {
            url: head.url, content_type: head.content_type, bytes: Bytes::from(head.bytes),
            total_len: total, cached_at_secs: head.cached_at_secs,
        });
        true
    }

    pub async fn warm_stream_head(&self, stream: &ResolvedStream) -> bool {
        if stream.is_hls || stream.url.is_empty() { return false; }
        if !self.state.allow_loopback_upstream && validate_public_http_url_dns(&stream.url).await.is_err() { return false; }
        if let Some(w) = self.state.warmed_head.read().await.as_ref() {
            if w.url == stream.url && epoch_secs().saturating_sub(w.cached_at_secs) < WARM_HEAD_TTL_SECS { return true; }
        }
        let mut req = self.state.client.get(&stream.url).timeout(Duration::from_secs(10))
            .header(reqwest::header::USER_AGENT, &stream.user_agent)
            .header(reqwest::header::RANGE, format!("bytes=0-{}", WARM_HEAD_CHUNK_BYTES - 1));
        if let Some(r) = &stream.referer { req = req.header(reqwest::header::REFERER, r); }
        if let Some(a) = &stream.auth_header { req = req.header(reqwest::header::AUTHORIZATION, a); }
        let Ok(resp) = req.send().await else { return false; };
        if !check_redirect_safe(&resp, self.state.allow_loopback_upstream) { return false; }
        let code = resp.status().as_u16();
        if code != 200 && code != 206 { return false; }
        let ct = resp.headers().get(reqwest::header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).map(str::to_string)
            .filter(|s| { let l = s.to_ascii_lowercase(); !l.starts_with("text/") && !l.starts_with("application/octet-stream") })
            .unwrap_or_else(|| stream.mime_type.clone());
        let total_len = if code == 206 {
            resp.headers().get(reqwest::header::CONTENT_RANGE).and_then(|v| v.to_str().ok()).and_then(parse_content_range_total)
        } else {
            resp.headers().get(reqwest::header::CONTENT_LENGTH).and_then(|v| v.to_str().ok()).and_then(|s| s.parse::<u64>().ok())
        };
        if code == 200 && total_len.map(|n| n as usize > WARM_HEAD_MAX_BYTES).unwrap_or(true) { return false; }
        let Ok(raw_chunk) = read_body_capped(resp, WARM_HEAD_MAX_BYTES, Duration::from_secs(10)).await else { return false; };
        let chunk = Bytes::from(raw_chunk);
        if chunk.is_empty() || chunk.len() > WARM_HEAD_MAX_BYTES { return false; }
        let Some(total) = total_len.or(if code == 200 { Some(chunk.len() as u64) } else { None }) else { return false; };
        if total < chunk.len() as u64 { return false; }
        *self.state.warmed_head.write().await = Some(StoredWarmedHead {
            url: stream.url.clone(), content_type: ct, bytes: chunk, total_len: total, cached_at_secs: epoch_secs(),
        });
        true
    }

    pub async fn purge_caches(&self) {
        *self.state.warmed_head.write().await = None;
        self.state.artwork_cache.write().await.clear_and_shrink();
        if !self.state.registry.read().await.map.values().any(|s| s.is_hls) {
            let mut h = self.state.hls_hosts.write().await;
            h.clear(); h.shrink_to_fit();
        }
    }
}

fn parse_head_range_request(range_hdr: Option<&str>) -> Option<Option<usize>> {
    let Some(raw) = range_hdr else { return Some(None); };
    let spec = raw.strip_prefix("bytes=")?.trim();
    if spec.contains(',') { return None; }
    let (start_s, end_s) = spec.split_once('-')?;
    if start_s.trim() != "0" { return None; }
    let end_t = end_s.trim();
    if end_t.is_empty() { Some(Some(usize::MAX)) } else { Some(Some(end_t.parse::<usize>().ok()?)) }
}

async fn serve_local_file(state: &ProxyState, req_headers: &HeaderMap, local_path: &str, mime_type: &str, method: Method, range_hdr: Option<&str>) -> axum::response::Response {
    use std::io::{Read, Seek, SeekFrom};
    let path = std::path::PathBuf::from(local_path);
    let Ok(meta) = tokio::fs::metadata(&path).await else { return cors_error(state, req_headers, StatusCode::NOT_FOUND, "Local audio file not found"); };
    if !meta.is_file() { return cors_error(state, req_headers, StatusCode::FORBIDDEN, "Not a regular audio file"); }
    let total = meta.len();
    if total == 0 { return cors_error(state, req_headers, StatusCode::NO_CONTENT, "Empty audio file"); }
    let (start, end_incl, is_partial) = if let Some(raw_range) = range_hdr {
        let Some(rest) = raw_range.trim().strip_prefix("bytes=") else {
            return cors_error(state, req_headers, StatusCode::RANGE_NOT_SATISFIABLE, "Unsupported range unit");
        };
        if rest.contains(',') {
            return cors_error(state, req_headers, StatusCode::RANGE_NOT_SATISFIABLE, "Multi-range not supported");
        }
        let Some((a, b)) = rest.trim().split_once('-') else {
            return cors_error(state, req_headers, StatusCode::RANGE_NOT_SATISFIABLE, "Malformed range header");
        };
        let (a, b) = (a.trim(), b.trim());
        if a.is_empty() {
            let Ok(suf) = b.parse::<u64>() else {
                return cors_error(state, req_headers, StatusCode::RANGE_NOT_SATISFIABLE, "Invalid suffix range");
            };
            if suf == 0 { return cors_error(state, req_headers, StatusCode::RANGE_NOT_SATISFIABLE, "Invalid suffix range"); }
            (total.saturating_sub(suf), total - 1, true)
        } else {
            let Ok(s) = a.parse::<u64>() else { return cors_error(state, req_headers, StatusCode::RANGE_NOT_SATISFIABLE, "Invalid range start"); };
            if s >= total { return cors_error(state, req_headers, StatusCode::RANGE_NOT_SATISFIABLE, "Range out of bounds"); }
            let e = if b.is_empty() {
                total - 1
            } else {
                let Ok(parsed_e) = b.parse::<u64>() else {
                    return cors_error(state, req_headers, StatusCode::RANGE_NOT_SATISFIABLE, "Invalid range end");
                };
                parsed_e.min(total - 1)
            };
            if e < s { return cors_error(state, req_headers, StatusCode::RANGE_NOT_SATISFIABLE, "Invalid range end"); }
            (s, e, true)
        }
    } else { (0, total - 1, false) };

    let content_len = end_incl - start + 1;
    let mut out = cors_headers_for(state, req_headers);
    copy_header_str(&mut out, header::CONTENT_TYPE, mime_type);
    copy_header_str(&mut out, header::CONTENT_LENGTH, &content_len.to_string());
    if is_partial { copy_header_str(&mut out, header::CONTENT_RANGE, &format!("bytes {start}-{end_incl}/{total}")); }
    out.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    out.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    let status = if is_partial { StatusCode::PARTIAL_CONTENT } else { StatusCode::OK };
    if method == Method::HEAD { return (status, out, Body::empty()).into_response(); }

    let (tx, rx) = mpsc::channel::<Result<Bytes, std::io::Error>>(8);
    tokio::task::spawn_blocking(move || {
        let Ok(mut file) = std::fs::File::open(&path) else {
            let _ = tx.blocking_send(Err(std::io::Error::new(std::io::ErrorKind::NotFound, "Failed opening local audio file")));
            return;
        };
        if start > 0 {
            if let Err(e) = file.seek(SeekFrom::Start(start)) {
                let _ = tx.blocking_send(Err(e));
                return;
            }
        }
        let mut rem = content_len;
        while rem > 0 {
            let to_read = (rem as usize).min(64 * 1024);
            let mut chunk = vec![0u8; to_read];
            match file.read(&mut chunk) {
                Ok(0) => break,
                Ok(n) => {
                    chunk.truncate(n);
                    rem = rem.saturating_sub(n as u64);
                    if tx.blocking_send(Ok(Bytes::from(chunk))).is_err() { break; }
                }
                Err(e) => { let _ = tx.blocking_send(Err(e)); break; }
            }
        }
    });
    (status, out, Body::from_stream(ChannelStream(rx))).into_response()
}

async fn is_allowed_plugin_host(state: &ProxyState, url_str: &str) -> bool {
    let Ok(p) = Url::parse(url_str) else { return false; };
    if p.scheme() != "http" && p.scheme() != "https" { return false; }
    let h = p.host_str().unwrap_or("").to_ascii_lowercase();
    if h.is_empty() { return false; }
    state.allowed_plugin_hosts.read().await.iter().any(|pat| crate::plugins::host_matches_pattern(&h, pat))
}

async fn serve_stream(method: Method, State(state): State<ProxyState>, Path(token): Path<String>, headers: HeaderMap) -> impl IntoResponse {
    let Some(spec) = state.registry.read().await.map.get(&token).cloned() else {
        return cors_error(&state, &headers, StatusCode::NOT_FOUND, "Unknown stream token");
    };
    let range_hdr = headers.get(header::RANGE).and_then(|v| v.to_str().ok()).map(str::trim);
    if let Some(local_path) = spec.url.strip_prefix("local-file:") {
        return serve_local_file(&state, &headers, local_path, &spec.mime_type, method, range_hdr).await;
    }
    let explicit_plugin = is_allowed_plugin_host(&state, &spec.url).await;
    if !state.allow_loopback_upstream && !explicit_plugin && validate_public_http_url_dns(&spec.url).await.is_err() {
        return cors_error(&state, &headers, StatusCode::FORBIDDEN, "Disallowed stream host");
    }

    if method == Method::GET {
        if let Some(req_end_opt) = parse_head_range_request(range_hdr) {
            let hit = state.warmed_head.read().await.as_ref().and_then(|w| {
                if w.url != spec.url || epoch_secs().saturating_sub(w.cached_at_secs) >= WARM_HEAD_TTL_SECS || w.bytes.is_empty() {
                    return None;
                }
                let full_in_ram = w.total_len == w.bytes.len() as u64;
                match req_end_opt {
                    None if full_in_ram => Some((w.content_type.clone(), w.bytes.clone(), w.total_len, false)),
                    Some(usize::MAX) => Some((w.content_type.clone(), w.bytes.clone(), w.total_len, true)),
                    Some(end_idx) if end_idx < w.bytes.len() => Some((w.content_type.clone(), w.bytes.slice(0..=end_idx), w.total_len, true)),
                    Some(_) if full_in_ram => Some((w.content_type.clone(), w.bytes.clone(), w.total_len, true)),
                    _ => None,
                }
            });
            if let Some((ct, bytes, total, is_partial)) = hit {
                let len = bytes.len();
                let mut out = cors_headers_for(&state, &headers);
                copy_header_str(&mut out, header::CONTENT_TYPE, &ct);
                if is_partial { copy_header_str(&mut out, header::CONTENT_RANGE, &format!("bytes 0-{}/{total}", len - 1)); }
                copy_header_str(&mut out, header::CONTENT_LENGTH, &len.to_string());
                out.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
                out.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
                return (if is_partial { StatusCode::PARTIAL_CONTENT } else { StatusCode::OK }, out, Body::from(bytes)).into_response();
            }
        }
    }

    let req_method = if method == Method::HEAD { reqwest::Method::HEAD } else { reqwest::Method::GET };
    let build_upstream = |range_ov: Option<&str>| {
        let mut req = state.client.request(req_method.clone(), &spec.url).header(reqwest::header::USER_AGENT, &spec.user_agent);
        if let Some(r) = &spec.referer { req = req.header(reqwest::header::REFERER, r); }
        if let Some(a) = &spec.auth_header { req = req.header(reqwest::header::AUTHORIZATION, a); }
        if let Some(rv) = range_ov { req = req.header(reqwest::header::RANGE, rv); }
        req
    };
    let upstream = match send_upstream_with_retry(|| build_upstream(range_hdr), Duration::from_secs(20)).await {
        Ok(r) => r,
        Err(msg) if msg.contains("timed out") => return cors_error(&state, &headers, StatusCode::GATEWAY_TIMEOUT, msg),
        Err(msg) => return cors_error(&state, &headers, StatusCode::BAD_GATEWAY, msg),
    };
    let redir_plugin = is_allowed_plugin_host(&state, upstream.url().as_str()).await;
    if !check_redirect_safe(&upstream, state.allow_loopback_upstream || redir_plugin) {
        return cors_error(&state, &headers, StatusCode::FORBIDDEN, "Disallowed stream redirect host");
    }
    let raw_status = upstream.status().as_u16();
    if matches!(raw_status, 401 | 403 | 404 | 410) {
        let mut hdrs = cors_headers_for(&state, &headers);
        copy_header_str(&mut hdrs, header::HeaderName::from_static("x-cadence-upstream-status"), &raw_status.to_string());
        return (StatusCode::BAD_GATEWAY, hdrs, "Upstream stream expired").into_response();
    }
    let status = StatusCode::from_u16(raw_status).unwrap_or(StatusCode::OK);
    let mut out = cors_headers_for(&state, &headers);
    if let Some(ct) = upstream.headers().get(reqwest::header::CONTENT_TYPE).and_then(|v| v.to_str().ok()) {
        let low = ct.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
        if (low.starts_with("text/") || low == "application/json" || low == "application/xml" || low == "text/xml")
            && !low.contains("mpegurl")
        {
            let mut hdrs = cors_headers_for(&state, &headers);
            hdrs.insert(header::HeaderName::from_static("x-cadence-upstream-error"), HeaderValue::from_static("non-audio"));
            return (StatusCode::BAD_GATEWAY, hdrs, "Upstream returned non-audio content").into_response();
        }
        if !low.starts_with("application/octet-stream") { copy_header_str(&mut out, header::CONTENT_TYPE, ct); }
    }
    if !out.contains_key(header::CONTENT_TYPE) { copy_header_str(&mut out, header::CONTENT_TYPE, &spec.mime_type); }
    let cr_str = upstream.headers().get(reqwest::header::CONTENT_RANGE).and_then(|v| v.to_str().ok()).map(str::to_string);
    let cl_num = upstream.headers().get(reqwest::header::CONTENT_LENGTH).and_then(|v| v.to_str().ok()).and_then(|s| s.parse::<u64>().ok());
    let accept_bytes = upstream.headers().get(reqwest::header::ACCEPT_RANGES).and_then(|v| v.to_str().ok()).map(|s| s.eq_ignore_ascii_case("bytes")).unwrap_or(false);
    for (rk, ak) in [
        (reqwest::header::CONTENT_LENGTH, header::CONTENT_LENGTH),
        (reqwest::header::CONTENT_RANGE, header::CONTENT_RANGE),
        (reqwest::header::ACCEPT_RANGES, header::ACCEPT_RANGES),
    ] {
        if let Some(v) = upstream.headers().get(rk).and_then(|v| v.to_str().ok()) { copy_header_str(&mut out, ak, v); }
    }
    if !out.contains_key(header::ACCEPT_RANGES) && (raw_status == 206 || cl_num.is_some()) {
        out.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    }
    out.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    if method == Method::HEAD { return (status, out, Body::empty()).into_response(); }

    let resume_bounds = if raw_status == 206 {
        cr_str.as_deref().and_then(parse_content_range_bounds).map(|(s, e, _)| (s, e))
    } else if raw_status == 200 && accept_bytes {
        cl_num.filter(|&cl| cl > 0).map(|cl| (0, cl - 1))
    } else { None };
    let Some((start_offset, end_incl)) = resume_bounds else {
        return (status, out, Body::from_stream(upstream.bytes_stream())).into_response();
    };

    let (resume_url, state_c, spec_c) = (upstream.url().to_string(), state.clone(), spec.clone());
    let (tx, rx) = mpsc::channel::<Result<Bytes, std::io::Error>>(8);
    tokio::spawn(async move {
        let (mut resp, mut cursor, mut retries_left) = (upstream, start_offset, 3u8);
        let backoffs = [200u64, 500, 1000];
        loop {
            loop {
                let next = tokio::select! {
                    biased;
                    _ = tx.closed() => return,
                    res = tokio::time::timeout(Duration::from_secs(18), resp.chunk()) => res,
                };
                match next {
                    Ok(Ok(Some(chunk))) if chunk.is_empty() => continue,
                    Ok(Ok(Some(chunk))) => {
                        if cursor > end_incl { return; }
                        let rem = end_incl.saturating_sub(cursor).saturating_add(1) as usize;
                        let piece = if chunk.len() > rem { chunk.slice(0..rem) } else { chunk };
                        cursor = cursor.saturating_add(piece.len() as u64);
                        if tx.send(Ok(piece)).await.is_err() || cursor > end_incl { return; }
                    }
                    Ok(Ok(None)) | Ok(Err(_)) | Err(_) => { if cursor > end_incl { return; } break; }
                }
            }
            let mut reconnected = false;
            while !reconnected {
                if retries_left == 0 {
                    let _ = tx.send(Err(std::io::Error::new(std::io::ErrorKind::UnexpectedEof, "Upstream stream interrupted"))).await;
                    return;
                }
                let idx = (3 - retries_left) as usize;
                retries_left -= 1;
                let delay = Duration::from_millis(backoffs.get(idx).copied().unwrap_or(1000));
                tokio::select! {
                    biased;
                    _ = tx.closed() => return,
                    _ = tokio::time::sleep(delay) => {}
                }
                if tx.is_closed() { return; }
                let resume_plugin = is_allowed_plugin_host(&state_c, &resume_url).await;
                if !state_c.allow_loopback_upstream && !resume_plugin && validate_public_http_url_dns(&resume_url).await.is_err() {
                    let _ = tx.send(Err(std::io::Error::new(std::io::ErrorKind::UnexpectedEof, "Upstream stream reconnect failed"))).await;
                    return;
                }
                let resume_host = Url::parse(&resume_url).ok().and_then(|u| u.host_str().map(str::to_string)).unwrap_or_default();
                let mut next_req = state_c.client.get(&resume_url)
                    .header(reqwest::header::USER_AGENT, &spec_c.user_agent)
                    .header(reqwest::header::RANGE, format!("bytes={cursor}-{end_incl}"));
                if let Some(r) = &spec_c.referer { next_req = next_req.header(reqwest::header::REFERER, r); }
                if let Some(a) = &spec_c.auth_header {
                    if should_forward_segment_auth(&spec_c.url, &resume_host) {
                        next_req = next_req.header(reqwest::header::AUTHORIZATION, a);
                    }
                }
                let Ok(Ok(nr)) = tokio::time::timeout(Duration::from_secs(15), next_req.send()).await else { continue; };
                let reconn_plugin = is_allowed_plugin_host(&state_c, nr.url().as_str()).await;
                if !check_redirect_safe(&nr, state_c.allow_loopback_upstream || reconn_plugin) {
                    let _ = tx.send(Err(std::io::Error::new(std::io::ErrorKind::UnexpectedEof, "Upstream stream reconnect blocked"))).await;
                    return;
                }
                let nr_code = nr.status().as_u16();
                if matches!(nr_code, 429 | 500 | 502 | 503 | 504) { continue; }
                if matches!(nr_code, 401 | 403 | 410) {
                    let _ = tx.send(Err(std::io::Error::new(
                        std::io::ErrorKind::PermissionDenied,
                        format!("Upstream stream expired (HTTP {nr_code})"),
                    ))).await;
                    return;
                }
                if nr_code != 206 {
                    let _ = tx.send(Err(std::io::Error::new(std::io::ErrorKind::UnexpectedEof, "Upstream stream reconnect failed"))).await;
                    return;
                }
                let aligned = nr.headers().get(reqwest::header::CONTENT_RANGE).and_then(|v| v.to_str().ok())
                    .and_then(parse_content_range_bounds).map(|(s, e, _)| s == cursor && e >= cursor).unwrap_or(false);
                if !aligned {
                    let _ = tx.send(Err(std::io::Error::new(std::io::ErrorKind::UnexpectedEof, "Upstream stream reconnect misaligned"))).await;
                    return;
                }
                resp = nr;
                reconnected = true;
            }
        }
    });
    (status, out, Body::from_stream(ChannelStream(rx))).into_response()
}

fn rewrite_hls_target(base: &Url, raw: &str, proxy_base: &str, token: &str) -> String {
    let resolved = base.join(raw.trim()).map(|u| u.to_string()).unwrap_or_else(|_| raw.trim().to_string());
    let enc: String = url::form_urlencoded::byte_serialize(resolved.as_bytes()).collect();
    format!("{proxy_base}/hls-seg/{token}?u={enc}")
}

fn rewrite_hls_manifest(manifest: &str, final_url: &Url, proxy_base: &str, token: &str) -> (String, Vec<String>) {
    let (mut out, mut hosts) = (String::with_capacity(manifest.len() + 2048), Vec::new());
    let mut record = |raw: &str| {
        if let Ok(u) = final_url.join(raw.trim()) {
            if let Some(h) = u.host_str() { hosts.push(h.to_ascii_lowercase()); }
        }
    };
    for line in manifest.lines() {
        let t = line.trim();
        if t.is_empty() { out.push('\n'); }
        else if t.starts_with('#') {
            let rep = HLS_URI_ATTR_RE.replace_all(t, |caps: &regex::Captures| {
                record(&caps[1]);
                format!(r#"URI="{}""#, rewrite_hls_target(final_url, &caps[1], proxy_base, token))
            });
            out.push_str(&rep); out.push('\n');
        } else {
            record(t);
            out.push_str(&rewrite_hls_target(final_url, t, proxy_base, token)); out.push('\n');
        }
    }
    (out, hosts)
}

async fn register_discovered_hosts(state: &ProxyState, hosts: Vec<String>) {
    if hosts.is_empty() { return; }
    let mut g = state.hls_hosts.write().await;
    for h in hosts { if state.allow_loopback_upstream || !is_private_or_local_host(&h) { g.insert(h); } }
}

async fn serve_hls_playlist(State(state): State<ProxyState>, method: Method, Path(token): Path<String>, req_headers: HeaderMap) -> impl IntoResponse {
    let Some(spec) = state.registry.read().await.map.get(&token).cloned() else {
        return cors_error(&state, &req_headers, StatusCode::NOT_FOUND, "Unknown HLS token");
    };
    let plugin_ok = is_allowed_plugin_host(&state, &spec.url).await;
    if !state.allow_loopback_upstream && !plugin_ok && validate_public_http_url_dns(&spec.url).await.is_err() {
        return cors_error(&state, &req_headers, StatusCode::FORBIDDEN, "Disallowed HLS playlist host");
    }
    let m3u8_headers = || {
        let mut o = cors_headers_for(&state, &req_headers);
        o.insert(header::CONTENT_TYPE, HeaderValue::from_static("application/vnd.apple.mpegurl"));
        o.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        o
    };
    if method == Method::HEAD { return (StatusCode::OK, m3u8_headers(), Body::empty()).into_response(); }
    // Serve warmed HLS playlist already fetched during SoundCloud/provider stream resolution (eliminates duplicate RTT).
    let warmed_manifest = state.warmed_head.read().await.as_ref().and_then(|w| {
        if w.url == spec.url
            && w.content_type == "application/vnd.apple.mpegurl"
            && epoch_secs().saturating_sub(w.cached_at_secs) < 90
        {
            std::str::from_utf8(&w.bytes).ok().map(str::to_string)
        } else {
            None
        }
    });
    if let Some(manifest) = warmed_manifest {
        if let Ok(final_url) = Url::parse(&spec.url) {
            let (rewritten, hosts) = rewrite_hls_manifest(&manifest, &final_url, &state.base_url, &token);
            register_discovered_hosts(&state, hosts).await;
            return (StatusCode::OK, m3u8_headers(), rewritten).into_response();
        }
    }
    let upstream = match send_upstream_with_retry(|| {
        let mut req = state.client.get(&spec.url).header(reqwest::header::USER_AGENT, &spec.user_agent);
        if let Some(r) = &spec.referer { req = req.header(reqwest::header::REFERER, r); }
        if let Some(a) = &spec.auth_header { req = req.header(reqwest::header::AUTHORIZATION, a); }
        req
    }, Duration::from_secs(20)).await {
        Ok(r) => r,
        Err(m) if m.contains("timed out") => return cors_error(&state, &req_headers, StatusCode::GATEWAY_TIMEOUT, "HLS playlist fetch timed out"),
        Err(_) => return cors_error(&state, &req_headers, StatusCode::BAD_GATEWAY, "HLS playlist fetch failed"),
    };
    let redir_ok = is_allowed_plugin_host(&state, upstream.url().as_str()).await;
    if !check_redirect_safe(&upstream, state.allow_loopback_upstream || redir_ok) {
        return cors_error(&state, &req_headers, StatusCode::FORBIDDEN, "Disallowed HLS redirect host");
    }
    if !upstream.status().is_success() { return cors_error(&state, &req_headers, StatusCode::BAD_GATEWAY, "HLS playlist upstream error"); }
    let final_url = upstream.url().clone();
    let Ok(manifest) = read_text_capped(upstream, MAX_HLS_PLAYLIST_BYTES, Duration::from_secs(15)).await else {
        return cors_error(&state, &req_headers, StatusCode::BAD_GATEWAY, "HLS playlist read failed");
    };
    let (rewritten, hosts) = rewrite_hls_manifest(&manifest, &final_url, &state.base_url, &token);
    register_discovered_hosts(&state, hosts).await;
    (StatusCode::OK, m3u8_headers(), rewritten).into_response()
}

/// Complete IANA RFC 6890 / RFC 5737 / NAT64 / 6to4 / Teredo non-public IP guard.
pub(crate) fn is_private_or_local_ip(ip: IpAddr) -> bool {
    fn is_non_public_v4(v4: Ipv4Addr) -> bool {
        let o = v4.octets();
        v4.is_loopback() || v4.is_private() || v4.is_link_local() || v4.is_unspecified()
            || v4.is_broadcast() || v4.is_multicast()
            || o[0] == 0                                      // 0.0.0.0/8
            || (o[0] == 100 && (o[1] & 0b1100_0000) == 64)    // 100.64.0.0/10 CGNAT
            || (o[0] == 192 && o[1] == 0 && (o[2] == 0 || o[2] == 2)) // 192.0.0.0/24 & TEST-NET-1
            || (o[0] == 198 && (o[1] & 0xfe) == 18)           // 198.18.0.0/15 benchmark
            || (o[0] == 198 && o[1] == 51 && o[2] == 100)     // 198.51.100.0/24 TEST-NET-2
            || (o[0] == 203 && o[1] == 0 && o[2] == 113)      // 203.0.113.0/24 TEST-NET-3
            || o[0] >= 240                                    // 240.0.0.0/4 Class E reserved
    }
    match ip {
        IpAddr::V4(v4) => is_non_public_v4(v4),
        IpAddr::V6(v6) => {
            if let Some(m) = v6.to_ipv4_mapped().or_else(|| v6.to_ipv4()) { return is_non_public_v4(m); }
            let seg = v6.segments();
            // NAT64 well-known prefix 64:ff9b::/96 -> embedded IPv4 in last 32 bits
            if seg[0] == 0x0064 && seg[1] == 0xff9b && seg[2] == 0 && seg[3] == 0 && seg[4] == 0 && seg[5] == 0 {
                let b = v6.octets();
                return is_non_public_v4(Ipv4Addr::new(b[12], b[13], b[14], b[15]));
            }
            // 6to4 2002::/16 -> embedded IPv4 in bits 16..48
            if seg[0] == 0x2002 {
                let b = v6.octets();
                if is_non_public_v4(Ipv4Addr::new(b[2], b[3], b[4], b[5])) { return true; }
            }
            v6.is_loopback() || v6.is_unspecified() || v6.is_multicast()
                || (seg[0] & 0xfe00) == 0xfc00                       // fc00::/7 ULA
                || (seg[0] & 0xffc0) == 0xfe80                       // fe80::/10 link-local
                || (seg[0] & 0xffc0) == 0xfec0                       // fec0::/10 deprecated site-local
                || (seg[0] == 0x0064 && seg[1] == 0xff9b && seg[2] == 0x0001) // 64:ff9b:1::/48 RFC 8215 local-use NAT64
                || (seg[0] == 0x0100 && seg[1] == 0 && seg[2] == 0 && seg[3] == 0) // 100::/64 RFC 6666 discard-only
                || (seg[0] == 0x2001 && seg[1] == 0x0002 && seg[2] == 0) // 2001:2::/48 RFC 5180 benchmark
                || (seg[0] == 0x2001 && seg[1] == 0x0db8)            // 2001:db8::/32 documentation
                || (seg[0] == 0x2001 && seg[1] == 0x0000)            // 2001::/32 Teredo
        }
    }
}

pub(crate) fn is_private_or_local_host(host: &str) -> bool {
    let h = host.trim().trim_start_matches('[').trim_end_matches(']').trim_end_matches('.').to_ascii_lowercase();
    if h.is_empty()
        || h == "localhost"
        || h == "home.arpa"
        || h.ends_with(".localhost")
        || h.ends_with(".local")
        || h.ends_with(".internal")
        || h.ends_with(".home.arpa")
    {
        return true;
    }
    h.parse::<IpAddr>().map(is_private_or_local_ip).unwrap_or(false)
}

pub(crate) fn validate_public_http_url(raw: &str) -> Result<Url, String> {
    let parsed = Url::parse(raw.trim()).map_err(|_| "Invalid stream URL".to_string())?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" { return Err("Unsupported stream URL scheme".into()); }
    if !parsed.username().is_empty() || parsed.password().is_some() { return Err("Stream URL cannot contain embedded credentials".into()); }
    let host = parsed.host_str().unwrap_or("");
    if host.is_empty() || is_private_or_local_host(host) { return Err("Disallowed private or local stream host".into()); }
    Ok(parsed)
}

pub(crate) async fn validate_public_http_url_dns(raw: &str) -> Result<Url, String> {
    let parsed = validate_public_http_url(raw)?;
    let clean_host = parsed.host_str().unwrap_or("").trim_start_matches('[').trim_end_matches(']').trim_end_matches('.');
    if let Ok(ip) = clean_host.parse::<IpAddr>() {
        return if is_private_or_local_ip(ip) { Err("Disallowed private or local IP".into()) } else { Ok(parsed) };
    }
    let host_key = clean_host.to_ascii_lowercase();
    if let Ok(cache) = DNS_PUBLIC_CACHE.read() {
        if let Some(at) = cache.get(&host_key) {
            if at.elapsed() < DNS_CACHE_TTL {
                return Ok(parsed);
            }
        }
    }
    let port = parsed.port_or_known_default().unwrap_or(443);
    let addrs: Vec<_> = tokio::net::lookup_host((clean_host, port))
        .await
        .map_err(|_| "Could not resolve host DNS".to_string())?
        .collect();
    if addrs.is_empty() {
        return Err("Host DNS resolved to no addresses".into());
    }
    for a in addrs {
        if is_private_or_local_ip(a.ip()) { return Err("Resolved host points to a private or local IP".into()); }
    }
    if let Ok(mut cache) = DNS_PUBLIC_CACHE.write() {
        if cache.len() >= MAX_DNS_CACHE_ENTRIES {
            cache.retain(|_, ts| ts.elapsed() < DNS_CACHE_TTL);
            if cache.len() >= MAX_DNS_CACHE_ENTRIES {
                if let Some(oldest) = cache.iter().min_by_key(|(_, ts)| **ts).map(|(k, _)| k.clone()) {
                    cache.remove(&oldest);
                }
            }
        }
        cache.insert(host_key, Instant::now());
    }
    Ok(parsed)
}

pub(crate) fn build_public_redirect_policy(max_hops: usize) -> reqwest::redirect::Policy {
    reqwest::redirect::Policy::custom(move |attempt| {
        if attempt.previous().len() >= max_hops { return attempt.error("Too many redirects"); }
        let target = attempt.url();
        if target.scheme() != "http" && target.scheme() != "https" { return attempt.error("Disallowed redirect URL scheme"); }
        let host = target.host_str().unwrap_or("");
        if host.is_empty() { return attempt.error("Missing redirect host"); }
        if is_private_or_local_host(host) {
            let same = attempt.previous().first().map(|u| {
                u.host_str().map(|p| p.eq_ignore_ascii_case(host)).unwrap_or(false)
                    && u.port_or_known_default() == target.port_or_known_default()
            }).unwrap_or(false);
            if !same { return attempt.error("Disallowed private or local redirect target"); }
        }
        attempt.follow()
    })
}

pub(crate) fn is_allowed_hls_host(host: &str, dynamic_hosts: &HlsHostCache) -> bool {
    let h = host.trim_end_matches('.').to_ascii_lowercase();
    if is_private_or_local_host(&h) { return false; }
    if dynamic_hosts.contains(&h) { return true; }
    const ALLOWED: &[&str] = &[
        "sndcdn.com", "soundcloud.com", "soundcloud.cloud", "googlevideo.com", "akamaized.net",
        "cloudfront.net", "fastly.net", "audius.co", "audius.org", "saavncdn.com", "bcbits.com", "jamendo.com", "archive.org",
    ];
    ALLOWED.iter().any(|s| h == *s || (h.len() > s.len() && h.ends_with(s) && h.as_bytes()[h.len() - s.len() - 1] == b'.'))
}

pub(crate) fn should_forward_segment_auth(spec_url: &str, seg_host: &str) -> bool {
    let sh = seg_host.trim_end_matches('.').to_ascii_lowercase();
    if sh.is_empty() { return false; }
    if sh == "soundcloud.com" || sh.ends_with(".soundcloud.com") { return true; }
    Url::parse(spec_url).ok().and_then(|u| u.host_str().map(|h| h.eq_ignore_ascii_case(&sh))).unwrap_or(false)
}

async fn serve_hls_segment(State(state): State<ProxyState>, method: Method, Path(token): Path<String>, Query(q): Query<SegmentQuery>, headers: HeaderMap) -> impl IntoResponse {
    let Some(spec) = state.registry.read().await.map.get(&token).cloned() else {
        return cors_error(&state, &headers, StatusCode::NOT_FOUND, "Unknown HLS token");
    };
    let spec_plugin = is_allowed_plugin_host(&state, &spec.url).await;
    if !state.allow_loopback_upstream && !spec_plugin && validate_public_http_url(&spec.url).is_err() {
        return cors_error(&state, &headers, StatusCode::FORBIDDEN, "Disallowed HLS playlist host");
    }
    let Ok(parsed) = Url::parse(&q.u) else { return cors_error(&state, &headers, StatusCode::BAD_REQUEST, "Invalid segment URL"); };
    let host = parsed.host_str().unwrap_or("");
    let seg_plugin = is_allowed_plugin_host(&state, parsed.as_str()).await;
    let allowed = (parsed.scheme() == "https" || parsed.scheme() == "http")
        && (state.allow_loopback_upstream || seg_plugin || is_allowed_hls_host(host, &*state.hls_hosts.read().await));
    if !allowed || (!state.allow_loopback_upstream && !seg_plugin && validate_public_http_url_dns(parsed.as_str()).await.is_err()) {
        return cors_error(&state, &headers, StatusCode::FORBIDDEN, "Disallowed segment host");
    }
    let range_hdr = headers.get(header::RANGE).and_then(|v| v.to_str().ok()).map(str::trim);
    let upstream = match send_upstream_with_retry(|| {
        let mut req = if method == Method::HEAD { state.client.head(parsed.as_str()) } else { state.client.get(parsed.as_str()) }
            .header(reqwest::header::USER_AGENT, &spec.user_agent);
        if let Some(r) = &spec.referer { req = req.header(reqwest::header::REFERER, r); }
        if let Some(a) = &spec.auth_header { if should_forward_segment_auth(&spec.url, host) { req = req.header(reqwest::header::AUTHORIZATION, a); } }
        if let Some(rv) = range_hdr { req = req.header(reqwest::header::RANGE, rv); }
        req
    }, Duration::from_secs(20)).await {
        Ok(r) => r,
        Err(m) if m.contains("timed out") => return cors_error(&state, &headers, StatusCode::GATEWAY_TIMEOUT, "HLS segment fetch timed out"),
        Err(_) => return cors_error(&state, &headers, StatusCode::BAD_GATEWAY, "HLS segment fetch failed"),
    };
    let redir_plugin = is_allowed_plugin_host(&state, upstream.url().as_str()).await;
    if !check_redirect_safe(&upstream, state.allow_loopback_upstream || redir_plugin) {
        return cors_error(&state, &headers, StatusCode::FORBIDDEN, "Disallowed segment redirect host");
    }
    let raw_status = upstream.status().as_u16();
    if !upstream.status().is_success() { return cors_error(&state, &headers, StatusCode::BAD_GATEWAY, "HLS segment upstream error"); }
    let status = StatusCode::from_u16(raw_status).unwrap_or(StatusCode::OK);
    let ct_raw = upstream.headers().get(reqwest::header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).unwrap_or("").to_string();

    if method != Method::HEAD && (ct_raw.to_ascii_lowercase().contains("mpegurl") || parsed.path().to_ascii_lowercase().ends_with(".m3u8")) {
        let final_url = upstream.url().clone();
        let Ok(manifest) = read_text_capped(upstream, MAX_HLS_PLAYLIST_BYTES, Duration::from_secs(15)).await else {
            return cors_error(&state, &headers, StatusCode::BAD_GATEWAY, "Nested HLS playlist read failed");
        };
        let (rewritten, hosts) = rewrite_hls_manifest(&manifest, &final_url, &state.base_url, &token);
        register_discovered_hosts(&state, hosts).await;
        let mut out = cors_headers_for(&state, &headers);
        out.insert(header::CONTENT_TYPE, HeaderValue::from_static("application/vnd.apple.mpegurl"));
        out.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        return (StatusCode::OK, out, rewritten).into_response();
    }
    let mut out = cors_headers_for(&state, &headers);
    if !ct_raw.is_empty() { copy_header_str(&mut out, header::CONTENT_TYPE, &ct_raw); }
    for (rk, ak) in [(reqwest::header::CONTENT_LENGTH, header::CONTENT_LENGTH), (reqwest::header::CONTENT_RANGE, header::CONTENT_RANGE)] {
        if let Some(v) = upstream.headers().get(rk).and_then(|v| v.to_str().ok()) { copy_header_str(&mut out, ak, v); }
    }
    out.insert(header::CACHE_CONTROL, HeaderValue::from_static("private, max-age=300"));
    if method == Method::HEAD { return (StatusCode::OK, out, Body::empty()).into_response(); }
    (status, out, Body::from_stream(upstream.bytes_stream())).into_response()
}

fn yt_embed_response(state: &ProxyState, html: String) -> axum::response::Response {
    let ancestors = frame_ancestors_directive(&state.origin);
    let csp = format!("default-src 'none'; script-src 'unsafe-inline' https://www.youtube.com https://s.ytimg.com; style-src 'unsafe-inline'; frame-src https://www.youtube.com https://www.youtube-nocookie.com; img-src https:; connect-src https://www.youtube.com https://*.googlevideo.com; frame-ancestors {ancestors}");
    let mut h = HeaderMap::new();
    h.insert(header::CONTENT_TYPE, HeaderValue::from_static("text/html; charset=utf-8"));
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    h.insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    copy_header_str(&mut h, header::CONTENT_SECURITY_POLICY, &csp);
    h.insert(header::REFERRER_POLICY, HeaderValue::from_static("strict-origin-when-cross-origin"));
    (StatusCode::OK, h, html).into_response()
}

fn allowed_origins_js() -> &'static str {
    #[cfg(debug_assertions)]
    { r#"["http://tauri.localhost","https://tauri.localhost","tauri://localhost","http://localhost:1420","http://127.0.0.1:1420"]"# }
    #[cfg(not(debug_assertions))]
    { r#"["http://tauri.localhost","https://tauri.localhost","tauri://localhost"]"# }
}

async fn serve_yt_embed(State(state): State<ProxyState>, Path(video_id): Path<String>, Query(q): Query<EmbedQuery>) -> impl IntoResponse {
    if !YT_EMBED_ID_RE.is_match(&video_id) { return (StatusCode::BAD_REQUEST, "Invalid video ID").into_response(); }
    let host_origin = q.host_origin.as_deref().map(|s| s.trim().trim_end_matches('/')).filter(|s| is_allowed_app_origin(s, &state.origin)).unwrap_or("");
    let host_js = serde_json::to_string(host_origin).unwrap_or_else(|_| "\"\"".into());
    let allowed_js = allowed_origins_js();
    let start_sec = q.start.unwrap_or(0).min(86_400);
    let init_vol: i32 = q.vol.map(|v| v.min(100) as i32).unwrap_or(-1);
    let init_muted: i32 = q.muted.map(|m| if m != 0 { 1 } else { 0 }).unwrap_or(-1);
    let html = format!(r#"<!doctype html><html><head><meta charset="utf-8"><meta name="referrer" content="strict-origin-when-cross-origin"><style>html,body,#p{{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:#000}}</style></head><body><div id="p"></div><script>(function(){{
var VIDEO_ID="{video_id}",HOST_ORIGIN={host_js},START_SEC={start_sec},INIT_VOL={init_vol},INIT_MUTED={init_muted},ALLOWED={allowed_js},player=null,ready=false,pausedByHost=false,pending=[],tickId=0;
function okO(o){{return !!o&&ALLOWED.indexOf(String(o).replace(/\/+$/,"").toLowerCase())!==-1}}
function emit(k,d){{if(!HOST_ORIGIN)return;try{{window.parent.postMessage(Object.assign({{source:"cadence-yt-embed",videoId:VIDEO_ID,kind:k}},d||{{}}),HOST_ORIGIN)}}catch(_){{}}}}
function startTick(){{if(tickId)return;tickId=setInterval(function(){{if(!player||!ready)return;try{{var st=typeof player.getPlayerState==="function"?player.getPlayerState():1;emit("time",{{currentTime:Number(player.getCurrentTime())||0,duration:Number(player.getDuration())||0,playing:st===1,buffering:st===3}})}}catch(_){{}}}},100)}}
function stopTick(){{if(tickId){{clearInterval(tickId);tickId=0}}}}
function emitNowTime(){{if(!player||!ready)return;try{{var st=typeof player.getPlayerState==="function"?player.getPlayerState():2;emit("time",{{currentTime:Number(player.getCurrentTime())||0,duration:Number(player.getDuration())||0,playing:st===1,buffering:st===3}})}}catch(_){{}}}}
function runCmd(c){{if(c.action==="pause"||c.action==="stop")pausedByHost=true;else if(c.action==="play")pausedByHost=false;if(!player||!ready){{pending.push(c);return}}try{{if(c.action==="play")player.playVideo();else if(c.action==="pause")player.pauseVideo();else if(c.action==="stop"){{stopTick();player.stopVideo()}}else if(c.action==="seek"){{var s=Number(c.seconds);if(Number.isFinite(s)&&s>=0){{var st=typeof player.getPlayerState==="function"?player.getPlayerState():-1;player.seekTo(s,true);emit("time",{{currentTime:s,duration:Number(player.getDuration())||0,playing:st===1,buffering:st===3}});setTimeout(emitNowTime,80)}}}}else if(c.action==="volume")player.setVolume(Math.max(0,Math.min(100,Math.round(Number(c.volume)||0))));else if(c.action==="mute"){{if(c.muted)player.mute();else player.unMute()}}else if(c.action==="rate"){{var r=Number(c.rate);if(Number.isFinite(r)&&r>0)player.setPlaybackRate(r)}}}}catch(_){{}}}}
window.addEventListener("message",function(ev){{if(ev.source!==window.parent)return;if(HOST_ORIGIN&&ev.origin!==HOST_ORIGIN)return;if(!HOST_ORIGIN&&!okO(ev.origin))return;if(!HOST_ORIGIN&&ev.origin)HOST_ORIGIN=ev.origin;var d=ev&&ev.data;if(d&&d.target==="cadence-yt-embed")runCmd(d)}});
window.onYouTubeIframeAPIReady=function(){{var pVars={{autoplay:1,controls:0,disablekb:1,fs:0,modestbranding:1,playsinline:1,rel:0,enablejsapi:1,origin:window.location.origin}};if(START_SEC>0)pVars.start=START_SEC;player=new YT.Player("p",{{width:"100%",height:"100%",videoId:VIDEO_ID,playerVars:pVars,events:{{
onReady:function(ev){{ready=true;try{{if(INIT_VOL>=0)ev.target.setVolume(INIT_VOL);if(INIT_MUTED===1)ev.target.mute();else if(INIT_MUTED===0)ev.target.unMute()}}catch(_){{}}while(pending.length)runCmd(pending.shift());var dur=0;try{{dur=Number(ev.target.getDuration())||0}}catch(_){{}}emit("ready",{{duration:dur}});if(pausedByHost){{try{{ev.target.pauseVideo()}}catch(_){{}}stopTick()}}else{{try{{ev.target.playVideo()}}catch(_){{}}startTick()}}}},
onStateChange:function(ev){{var st=ev.data,cur=0,dur=0;try{{cur=Number(player.getCurrentTime())||0;dur=Number(player.getDuration())||0}}catch(_){{}}if(st===1&&pausedByHost){{try{{player.pauseVideo()}}catch(_){{}}stopTick();emit("state",{{state:2,playing:false,buffering:false,currentTime:cur,duration:dur}});return}}if(st===0){{stopTick();emit("ended",{{currentTime:cur,duration:dur}})}}else{{if(st===1)startTick();else if(st===2)stopTick();emit("state",{{state:st,playing:st===1,buffering:st===3,currentTime:cur,duration:dur}})}}}},
onError:function(ev){{stopTick();emit("error",{{code:ev.data}})}}}}}})}};
var s=document.createElement("script");s.src="https://www.youtube.com/iframe_api";s.onerror=function(){{emit("error",{{code:-1}})}};document.head.appendChild(s);
}})();</script></body></html>"#);
    yt_embed_response(&state, html)
}

async fn serve_yt_video(State(state): State<ProxyState>, Path(video_id): Path<String>) -> impl IntoResponse {
    if state.plugins.read().await.is_none() {
        return (StatusCode::NOT_FOUND, "Plugin host disabled").into_response();
    }
    if !YT_EMBED_ID_RE.is_match(&video_id) { return (StatusCode::BAD_REQUEST, "Invalid video ID").into_response(); }
    let html = format!(r#"<!doctype html><html><head><meta charset="utf-8"><meta name="referrer" content="strict-origin-when-cross-origin"><style>html,body,#p{{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:#000}}</style></head><body><div id="p"></div><script>(function(){{
var VIDEO_ID="{video_id}";
function emit(k,d){{try{{window.parent.postMessage(Object.assign({{source:"cadence-yt-video",videoId:VIDEO_ID,kind:k}},d||{{}}),window.location.origin)}}catch(_){{}}}}
window.onYouTubeIframeAPIReady=function(){{new YT.Player("p",{{width:"100%",height:"100%",videoId:VIDEO_ID,playerVars:{{autoplay:1,controls: 1,disablekb:0,fs:1,modestbranding:1,playsinline:1,rel:0,enablejsapi:1,origin:window.location.origin}},events:{{
onReady:function(){{emit("ready")}},onStateChange:function(ev){{if(ev.data===1)emit("playing");else if(ev.data===2)emit("paused");else if(ev.data===0)emit("ended")}},onError:function(ev){{emit("error",{{code:ev.data}})}}}}}})}};
var s=document.createElement("script");s.src="https://www.youtube.com/iframe_api";s.onerror=function(){{emit("error",{{code:-1}})}};document.head.appendChild(s);
}})();</script></body></html>"#);
    yt_embed_response(&state, html)
}

const PLUGIN_APP_BRIDGE_JS_BODY: &str = r#"function okO(o){return !!o&&ALLOWED.indexOf(String(o).replace(/\/+$/,"").toLowerCase())!==-1}
var rawH=String(params.get("hostOrigin")||"").trim().replace(/\/+$/,""),HOST_ORIGIN=okO(rawH)?rawH:"";
var m=String(window.location.href||"").match(/^(https?:\/\/127\.0\.0\.1:\d+\/[a-f0-9]+)\/plugin-app\//i);
var PROXY_BASE=(m&&m[1])||"";
var seq=1,pending=new Map(),queuedRpcs=[],themeLs=new Set(),energyLs=new Set(),trackLs=new Set(),visLs=new Set(),curTheme={},curAudio={playing:false,title:"",artist:"",album:"",artworkUrl:"",bass:0,mid:0,treble:0,beatPulse:0},curTrack={playing:false,title:"",artist:"",album:"",artworkUrl:""},curVisible=true,readyRes=null,readyDone=false,handshakeVerified=false;
var readyPromise=new Promise(function(r){readyRes=r});
function post(p){if(!TOKEN||!HOST_ORIGIN||!window.parent||window.parent===window)return;window.parent.postMessage(p,HOST_ORIGIN)}
function flushQueuedRpcs(){if(!HOST_ORIGIN||!queuedRpcs.length)return;var q=queuedRpcs.splice(0,queuedRpcs.length);for(var i=0;i<q.length;i++)post(q[i])}
function applyTheme(t){if(!t||typeof t!=="object")return;curTheme=t;var root=document.documentElement,r=root.style;for(var k in t)if(Object.prototype.hasOwnProperty.call(t,k)&&k.indexOf("--")===0)r.setProperty(k,String(t[k]));if(t["--polarity"])root.dataset.polarity=String(t["--polarity"]);themeLs.forEach(function(fn){try{fn(t)}catch(_){}})}
function applyTrack(tr){if(!tr||typeof tr!=="object")return;curTrack=tr;trackLs.forEach(function(fn){try{fn(tr)}catch(_){}})}
function rpc(method,payload,ms){return new Promise(function(resolve,reject){if(!TOKEN){reject(new Error("Missing Cadence bridge session token"));return}var id=seq++,timer=setTimeout(function(){pending.delete(id);reject(new Error("Cadence bridge timeout: "+method))},ms||18000);pending.set(id,{resolve:resolve,reject:reject,timer:timer});var frame={source:"cadence-plugin-app",token:TOKEN,kind:"rpc",id:id,method:method,params:payload||{}};if(HOST_ORIGIN&&handshakeVerified)post(frame);else queuedRpcs.push(frame)})}
window.addEventListener("message",function(ev){
  if(!TOKEN||ev.source!==window.parent)return;if(HOST_ORIGIN&&ev.origin!==HOST_ORIGIN)return;if(!HOST_ORIGIN&&!okO(ev.origin))return;
  var msg=ev&&ev.data;if(!msg||msg.source!=="cadence-host"||msg.token!==TOKEN)return;if(!HOST_ORIGIN&&ev.origin)HOST_ORIGIN=ev.origin;
  if(msg.kind==="host-hello"){handshakeVerified=true;flushQueuedRpcs();if(!readyDone)post({source:"cadence-plugin-app",token:TOKEN,kind:"ready"});return}
  if(msg.kind==="rpc-reply"){var e=pending.get(msg.id);if(!e)return;pending.delete(msg.id);clearTimeout(e.timer);if(msg.error)e.reject(new Error(String(msg.error)));else e.resolve(msg.result)}
  else if(msg.kind==="ready-ack"){handshakeVerified=true;flushQueuedRpcs();if(msg.theme)applyTheme(msg.theme);if(msg.audio)curAudio=msg.audio;if(msg.track)applyTrack(msg.track);if(typeof msg.visible==="boolean")curVisible=msg.visible;if(typeof msg.proxyBase==="string"){var nb=msg.proxyBase.trim().replace(/\/+$/,"");if(/^http:\/\/127\.0\.0\.1:\d+\/[a-f0-9]+$/i.test(nb))PROXY_BASE=nb}if(!readyDone){readyDone=true;readyRes({theme:curTheme,audio:curAudio,track:curTrack,visible:curVisible,proxyBase:PROXY_BASE,verified:true})}}
  else if(msg.kind==="theme")applyTheme(msg.theme);
  else if(msg.kind==="track")applyTrack(msg.track);
  else if(msg.kind==="visibility"){var nv=!!msg.visible;if(nv!==curVisible){curVisible=nv;visLs.forEach(function(fn){try{fn(curVisible)}catch(_){}})}}
  else if(msg.kind==="audio-energy"){curAudio=msg.frame||curAudio;energyLs.forEach(function(fn){try{fn(curAudio)}catch(_){}})}
});
var readyTries=0;
function sendReady(){if(readyDone||!TOKEN)return;if(HOST_ORIGIN)post({source:"cadence-plugin-app",token:TOKEN,kind:"ready"});readyTries++;var delay=readyTries<10?120:readyTries<20?300:1000;if(readyTries<40)setTimeout(sendReady,delay)}
if(TOKEN)sendReady();
setTimeout(function(){if(!readyDone){readyDone=true;readyRes({theme:curTheme,audio:curAudio,track:curTrack,visible:curVisible,proxyBase:PROXY_BASE,verified:handshakeVerified})}},8000);
function normalizeHttpReq(a,b){if(typeof a==="string"){var o=b&&typeof b==="object"?Object.assign({},b):{};o.url=a;return o}return a&&typeof a==="object"?a:{}}
window.cadenceApp=Object.freeze({
  ready:function(){return readyPromise},
  storage:Object.freeze({get:function(){return rpc("storage.get",{},5000)},set:function(d){return rpc("storage.set",{data:d},5000)}}),
  http:Object.freeze({fetch:function(a,b){var r=normalizeHttpReq(a,b);var t=Math.min(35000,Math.max(22000,(Number(r.timeoutMs)||15000)+6000));return rpc("http.fetch",r,t)}}),
  account:Object.freeze({getPublicIdentity:function(){return rpc("account.getPublicIdentity",{},5000)}}),
  audio:Object.freeze({
    getState:function(){return rpc("audio.getState",{},5000)},
    getTrack:function(){return curTrack},
    pause:function(){return rpc("audio.pause",{},5000)},
    playYouTubeTrack:function(v){return rpc("audio.playYouTubeTrack",v,10000)},
    onEnergy:function(fn){energyLs.add(fn);return function(){energyLs.delete(fn)}},
    onTrack:function(fn){trackLs.add(fn);return function(){trackLs.delete(fn)}}
  }),
  visibility:Object.freeze({
    isVisible:function(){return curVisible},
    onChange:function(fn){visLs.add(fn);return function(){visLs.delete(fn)}}
  }),
  ui:Object.freeze({
    getState:function(){return rpc("ui.getState",{},5000)},
    applyOverrides:function(patch){return rpc("ui.applyOverrides",{patch:patch},5000)},
    resetOverrides:function(){return rpc("ui.resetOverrides",{},5000)},
    setSkinActive:function(skinKey,enabled){return rpc("ui.setSkinActive",{skinKey:skinKey,enabled:!!enabled},5000)},
    setSafeMode:function(enabled){return rpc("ui.setSafeMode",{enabled:!!enabled},5000)},
    exportSkin:function(payload){return rpc("ui.exportSkin",{payload:payload},30000)}
  }),
  widget:Object.freeze({
    resize:function(w,h){post({source:"cadence-plugin-app",token:TOKEN,kind:"widget-resize",width:Number(w)||0,height:Number(h)||0})}
  }),
  theme:Object.freeze({get:function(){return curTheme},onChange:function(fn){themeLs.add(fn);return function(){themeLs.delete(fn)}}}),
  youtube:Object.freeze({embedUrl:function(vid){return PROXY_BASE+"/yt-video/"+encodeURIComponent(String(vid||"").trim())}}),
  toast:function(m){post({source:"cadence-plugin-app",token:TOKEN,kind:"toast",message:String(m||"")})}
});
})();"#;

async fn serve_plugin_bridge_js(State(state): State<ProxyState>, req_headers: HeaderMap) -> impl IntoResponse {
    if state.plugins.read().await.is_none() {
        return cors_error(&state, &req_headers, StatusCode::NOT_FOUND, "Plugin host disabled");
    }
    let mut h = cors_headers_for(&state, &req_headers);
    h.insert(header::CONTENT_TYPE, HeaderValue::from_static("application/javascript; charset=utf-8"));
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("private, max-age=300"));
    let script = format!(
        "(function(){{\"use strict\";\nvar params=new URLSearchParams(window.location.search),TOKEN=String(params.get(\"token\")||\"\").trim();\nvar ALLOWED={};\n{}",
        allowed_origins_js(),
        PLUGIN_APP_BRIDGE_JS_BODY
    );
    (StatusCode::OK, h, script).into_response()
}

fn plugin_asset_mime(path: &std::path::Path) -> &'static str {
    match path.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase().as_str() {
        "html" | "htm" => "text/html; charset=utf-8",
        "js" | "mjs" => "application/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "gif" => "image/gif",
        "mp3" => "audio/mpeg",
        "ogg" => "audio/ogg",
        "wav" => "audio/wav",
        "m4a" => "audio/mp4",
        "json" => "application/json; charset=utf-8",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        "wasm" => "application/wasm",
        _ => "application/octet-stream",
    }
}

fn is_cacheable_plugin_asset(path: &std::path::Path) -> bool {
    !matches!(path.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase().as_str(), "html" | "htm")
}

async fn serve_plugin_app_file(State(state): State<ProxyState>, Path((plugin_id, file_path)): Path<(String, String)>, req_headers: HeaderMap) -> impl IntoResponse {
    let Some(plugins) = state.plugins.read().await.clone() else {
        return cors_error(&state, &req_headers, StatusCode::NOT_FOUND, "Plugin host disabled");
    };
    let (canon_path, allow_embed) = match tokio::task::spawn_blocking(move || plugins.resolve_plugin_app_file(&plugin_id, &file_path)).await {
        Ok(Ok(pair)) => pair,
        Ok(Err(_)) => return cors_error(&state, &req_headers, StatusCode::NOT_FOUND, "Plugin asset not found"),
        Err(_) => return cors_error(&state, &req_headers, StatusCode::INTERNAL_SERVER_ERROR, "Plugin asset error"),
    };
    let Ok(meta) = tokio::fs::metadata(&canon_path).await else {
        return cors_error(&state, &req_headers, StatusCode::NOT_FOUND, "Plugin asset unreadable");
    };
    let mtime_ns = meta.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_nanos()).unwrap_or(0);
    let etag = format!("\"p-{:x}-{:x}\"", meta.len(), mtime_ns);
    let cacheable = is_cacheable_plugin_asset(&canon_path);
    if cacheable {
        if let Some(inm) = req_headers.get(header::IF_NONE_MATCH).and_then(|v| v.to_str().ok()) {
            if inm.trim() == etag {
                let mut h = cors_headers_for(&state, &req_headers);
                copy_header_str(&mut h, header::ETAG, &etag);
                h.insert(header::CACHE_CONTROL, HeaderValue::from_static("private, max-age=3600"));
                return (StatusCode::NOT_MODIFIED, h, Body::empty()).into_response();
            }
        }
    }
    let Ok(bytes) = tokio::fs::read(&canon_path).await else {
        return cors_error(&state, &req_headers, StatusCode::NOT_FOUND, "Plugin asset unreadable");
    };
    let (origin, ancestors) = (state.origin.as_ref(), frame_ancestors_directive(&state.origin));
    let csp = if allow_embed {
        format!("default-src {origin} 'unsafe-inline' data: blob:; style-src {origin} 'unsafe-inline' data:; font-src {origin} data:; media-src {origin} data: blob:; img-src {origin} data: blob: https://*.ytimg.com https://*.ggpht.com https://lh3.googleusercontent.com; frame-src {origin} https://www.youtube.com https://www.youtube-nocookie.com; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors {ancestors}")
    } else {
        format!("default-src {origin} 'unsafe-inline' data: blob:; style-src {origin} 'unsafe-inline' data:; font-src {origin} data:; media-src {origin} data: blob:; img-src {origin} data: blob:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors {ancestors}")
    };
    let mut h = cors_headers_for(&state, &req_headers);
    h.insert(header::CONTENT_TYPE, HeaderValue::from_static(plugin_asset_mime(&canon_path)));
    if cacheable {
        h.insert(header::CACHE_CONTROL, HeaderValue::from_static("private, max-age=3600"));
        copy_header_str(&mut h, header::ETAG, &etag);
    } else {
        h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    }
    copy_header_str(&mut h, header::CONTENT_SECURITY_POLICY, &csp);
    h.insert(header::REFERRER_POLICY, HeaderValue::from_static("strict-origin-when-cross-origin"));
    (StatusCode::OK, h, bytes).into_response()
}

async fn serve_plugin_preview_file(State(state): State<ProxyState>, Path((plugin_id, file_path)): Path<(String, String)>, req_headers: HeaderMap) -> impl IntoResponse {
    let Some(plugins) = state.plugins.read().await.clone() else {
        return cors_error(&state, &req_headers, StatusCode::NOT_FOUND, "Plugin host disabled");
    };
    let canon_path = match tokio::task::spawn_blocking(move || plugins.resolve_preview_file(&plugin_id, &file_path)).await {
        Ok(Ok(p)) => p,
        Ok(Err(_)) => return cors_error(&state, &req_headers, StatusCode::NOT_FOUND, "Plugin preview not found"),
        Err(_) => return cors_error(&state, &req_headers, StatusCode::INTERNAL_SERVER_ERROR, "Plugin preview error"),
    };
    let Ok(bytes) = tokio::fs::read(&canon_path).await else {
        return cors_error(&state, &req_headers, StatusCode::NOT_FOUND, "Plugin preview unreadable");
    };
    let mut h = cors_headers_for(&state, &req_headers);
    h.insert(header::CONTENT_TYPE, HeaderValue::from_static(plugin_asset_mime(&canon_path)));
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("private, max-age=3600"));
    (StatusCode::OK, h, bytes).into_response()
}

fn is_allowed_raster_image_mime(ct: &str) -> bool {
    matches!(ct.split(';').next().unwrap_or("").trim().to_ascii_lowercase().as_str(),
        "image/jpeg" | "image/jpg" | "image/png" | "image/webp" | "image/gif" | "image/avif" | "image/bmp" | "image/x-icon" | "image/vnd.microsoft.icon")
}

async fn serve_artwork(State(state): State<ProxyState>, method: Method, Query(q): Query<ArtworkQuery>, req_headers: HeaderMap) -> impl IntoResponse {
    let Ok(parsed) = Url::parse(&q.url) else { return cors_error(&state, &req_headers, StatusCode::BAD_REQUEST, "Invalid URL"); };
    let host = parsed.host_str().unwrap_or("");
    let allow_plugin_local = is_allowed_plugin_host(&state, parsed.as_str()).await;
    if (parsed.scheme() != "https" && parsed.scheme() != "http")
        || (!state.allow_loopback_upstream && !allow_plugin_local && (host.is_empty() || is_private_or_local_host(host)))
    {
        return cors_error(&state, &req_headers, StatusCode::FORBIDDEN, "Disallowed artwork host");
    }
    let art_headers = |ct: &str, len: Option<usize>| {
        let mut o = cors_headers_for(&state, &req_headers);
        copy_header_str(&mut o, header::CONTENT_TYPE, ct);
        if let Some(n) = len { copy_header_str(&mut o, header::CONTENT_LENGTH, &n.to_string()); }
        o.insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_static("default-src 'none'; sandbox"));
        o.insert(header::CACHE_CONTROL, HeaderValue::from_static("public, max-age=86400"));
        o
    };
    let cache_key = parsed.as_str().to_string();
    // Only validated URLs enter artwork_cache, so a cache hit skips DNS validation safely.
    if let Some((ct, bytes)) = state.artwork_cache.write().await.get(&cache_key) {
        let out = art_headers(&ct, Some(bytes.len()));
        return (StatusCode::OK, out, if method == Method::HEAD { Body::empty() } else { Body::from(bytes) }).into_response();
    }
    if !state.allow_loopback_upstream && !allow_plugin_local && validate_public_http_url_dns(parsed.as_str()).await.is_err() {
        return cors_error(&state, &req_headers, StatusCode::FORBIDDEN, "Disallowed artwork host");
    }
    // Single-flight coalesce concurrent GETs for the same cover URL.
    let _flight_guard = if method == Method::GET {
        let mut rounds = 0u8;
        loop {
            match state.artwork_flight.enter(&cache_key) {
                FlightSlot::Leader(g) => break Some(g),
                FlightSlot::Follower(rx) => {
                    let _ = tokio::time::timeout(Duration::from_secs(15), SingleFlight::wait_done(rx)).await;
                    if let Some((ct, bytes)) = state.artwork_cache.read().await.peek(&cache_key) {
                        let out = art_headers(&ct, Some(bytes.len()));
                        return (StatusCode::OK, out, Body::from(bytes)).into_response();
                    }
                    rounds += 1;
                    if rounds >= 2 {
                        break None;
                    }
                }
            }
        }
    } else {
        None
    };
    let req = if method == Method::HEAD { state.client.head(parsed.as_str()) } else { state.client.get(parsed.as_str()) };
    let Ok(upstream) = req.timeout(Duration::from_secs(14)).header(reqwest::header::USER_AGENT, "Cadence/1.0").send().await else {
        return cors_error(&state, &req_headers, StatusCode::BAD_GATEWAY, "Artwork fetch failed");
    };
    let redir_plugin_local = is_allowed_plugin_host(&state, upstream.url().as_str()).await;
    if !check_redirect_safe(&upstream, state.allow_loopback_upstream || redir_plugin_local) {
        return cors_error(&state, &req_headers, StatusCode::FORBIDDEN, "Disallowed artwork redirect host");
    }
    if !upstream.status().is_success() { return cors_error(&state, &req_headers, StatusCode::BAD_GATEWAY, "Artwork upstream error"); }
    let ct = upstream.headers().get(reqwest::header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
    if !is_allowed_raster_image_mime(&ct) { return cors_error(&state, &req_headers, StatusCode::UNSUPPORTED_MEDIA_TYPE, "Unsupported artwork media type"); }
    let cl_num = upstream.headers().get(reqwest::header::CONTENT_LENGTH).and_then(|v| v.to_str().ok()).and_then(|s| s.parse::<usize>().ok());
    if cl_num.map(|n| n > MAX_ARTWORK_STREAM_BYTES).unwrap_or(false) {
        return cors_error(&state, &req_headers, StatusCode::PAYLOAD_TOO_LARGE, "Artwork exceeds size limit");
    }
    if method == Method::HEAD { return (StatusCode::OK, art_headers(&ct, cl_num), Body::empty()).into_response(); }
    if cl_num.map(|n| n <= MAX_ARTWORK_ENTRY_BYTES).unwrap_or(true) {
        let vec = match read_body_capped(upstream, MAX_ARTWORK_STREAM_BYTES, Duration::from_secs(14)).await {
            Ok(v) => v,
            Err(msg) if msg.contains("size limit") => {
                return cors_error(&state, &req_headers, StatusCode::PAYLOAD_TOO_LARGE, "Artwork exceeds size limit");
            }
            Err(_) => return cors_error(&state, &req_headers, StatusCode::BAD_GATEWAY, "Artwork read failed"),
        };
        let bytes = Bytes::from(vec);
        let out = art_headers(&ct, Some(bytes.len()));
        if bytes.len() <= MAX_ARTWORK_ENTRY_BYTES {
            state.artwork_cache.write().await.insert(cache_key, ct, bytes.clone());
        }
        return (StatusCode::OK, out, Body::from(bytes)).into_response();
    }
    (StatusCode::OK, art_headers(&ct, cl_num), Body::from_stream(upstream.bytes_stream())).into_response()
}

#[cfg(test)]
pub(crate) fn test_artwork_lru_helper() -> (usize, bool) {
    let mut cache = ArtworkCache::new();
    for i in 0..MAX_ARTWORK_CACHE_ENTRIES {
        cache.insert(format!("https://img.example/{i}.jpg"), "image/jpeg".into(), Bytes::from(vec![1u8; 1024]));
    }
    let _ = cache.get("https://img.example/0.jpg");
    cache.insert("https://img.example/new.jpg".into(), "image/jpeg".into(), Bytes::from(vec![1u8; 1024]));
    // Overwriting an existing key at capacity must NOT evict an unrelated entry.
    cache.insert("https://img.example/0.jpg".into(), "image/jpeg".into(), Bytes::from(vec![3u8; 2048]));
    let lru_ok = cache.get("https://img.example/0.jpg").is_some()
        && cache.get("https://img.example/1.jpg").is_none()
        && cache.get("https://img.example/2.jpg").is_some()
        && cache.total_bytes == (MAX_ARTWORK_CACHE_ENTRIES - 1) * 1024 + 2048;
    cache.insert("https://img.example/huge.jpg".into(), "image/jpeg".into(), Bytes::from(vec![2u8; MAX_ARTWORK_ENTRY_BYTES + 1]));
    (cache.len(), lru_ok && cache.get("https://img.example/huge.jpg").is_none())
}
