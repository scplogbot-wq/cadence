use axum::{
    body::{Body, Bytes},
    extract::{Path, Query, State},
    http::{header, HeaderMap, HeaderValue, Method, StatusCode},
    response::IntoResponse,
    routing::get,
    Router,
};
use futures_core::Stream;
use rand_core::{OsRng, RngCore};
use regex::Regex;
use serde::Deserialize;
use std::collections::{HashMap, HashSet, VecDeque};
use std::net::IpAddr;
use std::pin::Pin;
use std::sync::{Arc, LazyLock};
use std::task::{Context, Poll};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::{mpsc, RwLock};
use url::Url;

use crate::models::ResolvedStream;
use crate::plugins::PluginManager;

const MAX_PROXY_STREAMS: usize = 12;
const MAX_HLS_HOSTS: usize = 32;
pub(crate) const WARM_HEAD_CHUNK_BYTES: usize = 96 * 1024;
const WARM_HEAD_MAX_BYTES: usize = 128 * 1024;
const WARM_HEAD_TTL_SECS: u64 = 180;
const MAX_ARTWORK_CACHE_ENTRIES: usize = 4;
const MAX_ARTWORK_ENTRY_BYTES: usize = 48 * 1024;
const MAX_ARTWORK_STREAM_BYTES: usize = 5 * 1024 * 1024;

fn epoch_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn random_hex_128() -> String {
    let mut bytes = [0u8; 16];
    OsRng.fill_bytes(&mut bytes);
    let mut out = String::with_capacity(32);
    for b in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

#[derive(Debug, Clone)]
pub struct WarmedHead {
    pub url: String,
    pub content_type: String,
    pub bytes: Vec<u8>,
    pub total_len: Option<u64>,
    pub cached_at_secs: u64,
}

pub struct HlsHostCache {
    pub set: HashSet<String>,
    pub order: VecDeque<String>,
}

impl HlsHostCache {
    pub fn new() -> Self {
        Self {
            set: HashSet::with_capacity(MAX_HLS_HOSTS),
            order: VecDeque::with_capacity(MAX_HLS_HOSTS),
        }
    }

    pub fn contains(&self, host: &str) -> bool {
        self.set.contains(host)
    }

    pub fn insert(&mut self, host: String) {
        if self.set.contains(&host) {
            self.order.retain(|h| h != &host);
            self.order.push_back(host);
            return;
        }
        while self.set.len() >= MAX_HLS_HOSTS {
            if let Some(oldest) = self.order.pop_front() {
                self.set.remove(&oldest);
            } else {
                self.set.clear();
                break;
            }
        }
        self.order.push_back(host.clone());
        self.set.insert(host);
    }

    pub fn clear(&mut self) {
        self.set.clear();
        self.order.clear();
    }

    pub fn shrink_to_fit(&mut self) {
        self.set.shrink_to_fit();
        self.order.shrink_to_fit();
    }

    pub fn is_empty(&self) -> bool {
        self.set.is_empty()
    }

    pub fn len(&self) -> usize {
        self.set.len()
    }
}

pub struct ArtworkCache {
    pub map: HashMap<String, (String, Vec<u8>)>,
    pub order: VecDeque<String>,
}

impl ArtworkCache {
    fn new() -> Self {
        Self {
            map: HashMap::with_capacity(MAX_ARTWORK_CACHE_ENTRIES),
            order: VecDeque::with_capacity(MAX_ARTWORK_CACHE_ENTRIES),
        }
    }

    fn get(&mut self, key: &str) -> Option<(String, Vec<u8>)> {
        let hit = self.map.get(key).cloned()?;
        self.order.retain(|k| k != key);
        self.order.push_back(key.to_string());
        Some(hit)
    }

    fn insert(&mut self, key: String, content_type: String, bytes: Vec<u8>) {
        if bytes.len() > MAX_ARTWORK_ENTRY_BYTES {
            return;
        }
        if self.map.contains_key(&key) {
            self.order.retain(|k| k != &key);
        } else {
            while self.map.len() >= MAX_ARTWORK_CACHE_ENTRIES {
                if let Some(oldest) = self.order.pop_front() {
                    self.map.remove(&oldest);
                } else {
                    self.map.clear();
                    break;
                }
            }
        }
        self.order.push_back(key.clone());
        self.map.insert(key, (content_type, bytes));
    }
}

static HLS_URI_ATTR_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"URI="([^"]+)""#).expect("hls uri regex"));
static YT_EMBED_ID_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9_-]{11}$").expect("yt embed id regex"));

struct ChannelStream(mpsc::Receiver<Result<Bytes, std::io::Error>>);

impl Stream for ChannelStream {
    type Item = Result<Bytes, std::io::Error>;

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        self.0.poll_recv(cx)
    }
}

fn parse_content_range_bounds(header_val: &str) -> Option<(u64, u64, Option<u64>)> {
    let rest = header_val.trim().strip_prefix("bytes ")?.trim();
    let (range_part, total_part) = rest.split_once('/')?;
    let (start_s, end_s) = range_part.trim().split_once('-')?;
    let start = start_s.trim().parse::<u64>().ok()?;
    let end = end_s.trim().parse::<u64>().ok()?;
    if end < start {
        return None;
    }
    let total = if total_part.trim() == "*" {
        None
    } else {
        total_part.trim().parse::<u64>().ok()
    };
    Some((start, end, total))
}

async fn send_upstream_with_retry<F>(
    build_req: F,
    timeout: Duration,
) -> Result<reqwest::Response, &'static str>
where
    F: Fn() -> reqwest::RequestBuilder,
{
    for attempt in 0..2 {
        match tokio::time::timeout(timeout, build_req().send()).await {
            Ok(Ok(resp)) => {
                let code = resp.status().as_u16();
                if attempt == 0 && matches!(code, 502 | 503 | 504) {
                    tokio::time::sleep(Duration::from_millis(180)).await;
                    continue;
                }
                return Ok(resp);
            }
            Ok(Err(_)) => {
                if attempt == 0 {
                    tokio::time::sleep(Duration::from_millis(180)).await;
                    continue;
                }
                return Err("Upstream stream request failed");
            }
            Err(_) => return Err("Upstream stream headers timed out"),
        }
    }
    Err("Upstream stream request failed")
}

fn next_stream_token() -> String {
    random_hex_128()
}

pub struct StreamRegistry {
    pub map: HashMap<String, ResolvedStream>,
    pub order: VecDeque<String>,
}

#[derive(Clone)]
pub struct ProxyState {
    pub client: reqwest::Client,
    pub registry: Arc<RwLock<StreamRegistry>>,
    pub hls_hosts: Arc<RwLock<HlsHostCache>>,
    pub allowed_plugin_hosts: Arc<RwLock<HashSet<String>>>,
    pub plugins: Arc<RwLock<Option<Arc<PluginManager>>>>,
    pub warmed_head: Arc<RwLock<Option<WarmedHead>>>,
    pub artwork_cache: Arc<RwLock<ArtworkCache>>,
    pub origin: Arc<str>,
    pub base_url: Arc<str>,
    pub allow_loopback_upstream: bool,
}

#[derive(Deserialize)]
pub struct ArtworkQuery {
    pub url: String,
}

#[derive(Deserialize)]
pub struct SegmentQuery {
    pub u: String,
}

#[derive(Deserialize, Default)]
pub struct EmbedQuery {
    #[serde(rename = "hostOrigin", default)]
    pub host_origin: Option<String>,
}

pub struct StreamProxyHandle {
    pub base_url: String,
    pub state: ProxyState,
}

fn is_allowed_app_origin(origin: &str, proxy_origin: &str) -> bool {
    let norm = origin.trim().trim_end_matches('/').to_ascii_lowercase();
    if norm == "http://tauri.localhost"
        || norm == "https://tauri.localhost"
        || norm == "tauri://localhost"
        || norm == proxy_origin.to_ascii_lowercase()
    {
        return true;
    }
    #[cfg(debug_assertions)]
    {
        if norm == "http://localhost:1420" || norm == "http://127.0.0.1:1420" {
            return true;
        }
    }
    false
}

fn cors_headers_for(state: &ProxyState, req_headers: &HeaderMap) -> HeaderMap {
    let mut headers = HeaderMap::new();
    headers.insert(header::VARY, HeaderValue::from_static("Origin"));
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    if let Some(raw_origin) = req_headers.get(header::ORIGIN).and_then(|v| v.to_str().ok()) {
        if is_allowed_app_origin(raw_origin, state.origin.as_ref()) {
            if let Ok(hv) = HeaderValue::from_str(raw_origin.trim()) {
                headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, hv);
                headers.insert(
                    header::ACCESS_CONTROL_ALLOW_METHODS,
                    HeaderValue::from_static("GET, HEAD, OPTIONS"),
                );
                headers.insert(
                    header::ACCESS_CONTROL_ALLOW_HEADERS,
                    HeaderValue::from_static("Range, Content-Type, Accept, Origin"),
                );
                headers.insert(
                    header::ACCESS_CONTROL_EXPOSE_HEADERS,
                    HeaderValue::from_static(
                        "Content-Length, Content-Range, Accept-Ranges, Content-Type, X-Cadence-Upstream-Status",
                    ),
                );
                headers.insert(header::ACCESS_CONTROL_MAX_AGE, HeaderValue::from_static("86400"));
            }
        }
    }
    headers
}

async fn cors_preflight(
    State(state): State<ProxyState>,
    req_headers: HeaderMap,
) -> impl IntoResponse {
    if let Some(raw_origin) = req_headers.get(header::ORIGIN).and_then(|v| v.to_str().ok()) {
        if !is_allowed_app_origin(raw_origin, state.origin.as_ref()) {
            return (
                StatusCode::FORBIDDEN,
                cors_headers_for(&state, &req_headers),
                "Origin not allowed",
            )
                .into_response();
        }
    }
    (StatusCode::NO_CONTENT, cors_headers_for(&state, &req_headers)).into_response()
}

fn cors_error(
    state: &ProxyState,
    req_headers: &HeaderMap,
    status: StatusCode,
    msg: &'static str,
) -> axum::response::Response {
    (status, cors_headers_for(state, req_headers), msg).into_response()
}

fn frame_ancestors_directive(proxy_origin: &str) -> String {
    #[cfg(debug_assertions)]
    {
        format!(
            "http://tauri.localhost https://tauri.localhost tauri://localhost {proxy_origin} http://localhost:1420 http://127.0.0.1:1420"
        )
    }
    #[cfg(not(debug_assertions))]
    {
        format!("http://tauri.localhost https://tauri.localhost tauri://localhost {proxy_origin}")
    }
}

fn validate_embed_host_origin(raw: Option<&str>, proxy_origin: &str) -> Option<String> {
    let trimmed = raw?.trim().trim_end_matches('/');
    if is_allowed_app_origin(trimmed, proxy_origin) {
        Some(trimmed.to_string())
    } else {
        None
    }
}

impl StreamProxyHandle {
    pub async fn start(client: reqwest::Client) -> Result<Self, String> {
        Self::start_with_loopback(client, false).await
    }

    #[cfg(test)]
    pub(crate) async fn start_allow_loopback_for_test(
        client: reqwest::Client,
    ) -> Result<Self, String> {
        Self::start_with_loopback(client, true).await
    }

    async fn start_with_loopback(
        client: reqwest::Client,
        allow_loopback_upstream: bool,
    ) -> Result<Self, String> {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .map_err(|e| format!("Failed binding loopback audio proxy: {e}"))?;
        let port = listener
            .local_addr()
            .map_err(|e| format!("Failed reading loopback port: {e}"))?
            .port();
        let origin = format!("http://127.0.0.1:{port}");
        let session_secret = random_hex_128();
        let base_url = format!("{origin}/{session_secret}");

        let state = ProxyState {
            client,
            registry: Arc::new(RwLock::new(StreamRegistry {
                map: HashMap::with_capacity(MAX_PROXY_STREAMS),
                order: VecDeque::with_capacity(MAX_PROXY_STREAMS),
            })),
            hls_hosts: Arc::new(RwLock::new(HlsHostCache::new())),
            allowed_plugin_hosts: Arc::new(RwLock::new(HashSet::new())),
            plugins: Arc::new(RwLock::new(None)),
            warmed_head: Arc::new(RwLock::new(None)),
            artwork_cache: Arc::new(RwLock::new(ArtworkCache::new())),
            origin: Arc::from(origin.as_str()),
            base_url: Arc::from(base_url.as_str()),
            allow_loopback_upstream,
        };

        let protected_routes = Router::new()
            .route(
                "/stream/{token}",
                get(serve_stream).head(serve_stream).options(cors_preflight),
            )
            .route(
                "/hls/{token}/index.m3u8",
                get(serve_hls_playlist)
                    .head(serve_hls_playlist)
                    .options(cors_preflight),
            )
            .route(
                "/hls-seg/{token}",
                get(serve_hls_segment)
                    .head(serve_hls_segment)
                    .options(cors_preflight),
            )
            .route(
                "/artwork",
                get(serve_artwork)
                    .head(serve_artwork)
                    .options(cors_preflight),
            )
            .route("/yt-embed/{video_id}", get(serve_yt_embed))
            .route("/yt-video/{video_id}", get(serve_yt_video))
            .route("/plugin-app/_bridge.js", get(serve_plugin_bridge_js))
            .route("/plugin-app/{plugin_id}/{*file_path}", get(serve_plugin_app_file));

        // Mount all operational proxy endpoints under the per-launch 128-bit session secret path.
        // Keep `/plugin-app/_bridge.js` readable at root as well because existing plugin HTML files
        // reference `<script src="/plugin-app/_bridge.js">` (static boilerplate, zero secrets).
        let app = Router::new()
            .nest(&format!("/{session_secret}"), protected_routes)
            .route("/plugin-app/_bridge.js", get(serve_plugin_bridge_js))
            .with_state(state.clone());

        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        Ok(Self { base_url, state })
    }

    pub async fn set_allowed_plugin_hosts(&self, hosts: HashSet<String>) {
        let mut guard = self.state.allowed_plugin_hosts.write().await;
        *guard = hosts;
    }

    pub async fn set_plugin_manager(&self, plugins: Arc<PluginManager>) {
        let mut guard = self.state.plugins.write().await;
        *guard = Some(plugins);
    }

    pub async fn register_stream(&self, mut stream: ResolvedStream) -> String {
        if let Some(vid) = stream.youtube_embed_id() {
            return format!("{}/yt-embed/{vid}", self.base_url);
        }
        stream.warmed_head = None;
        let token = next_stream_token();
        let is_hls = stream.is_hls;
        let mut reg = self.state.registry.write().await;
        while reg.map.len() >= MAX_PROXY_STREAMS {
            if let Some(oldest) = reg.order.pop_front() {
                reg.map.remove(&oldest);
            } else {
                reg.map.clear();
                break;
            }
        }
        reg.map.insert(token.clone(), stream);
        reg.order.push_back(token.clone());
        drop(reg);
        if is_hls {
            format!("{}/hls/{token}/index.m3u8", self.base_url)
        } else {
            format!("{}/stream/{token}", self.base_url)
        }
    }

    pub async fn seed_warmed_head(&self, head: WarmedHead) -> bool {
        if head.url.is_empty() || head.bytes.is_empty() || head.bytes.len() > WARM_HEAD_MAX_BYTES {
            return false;
        }
        if let Some(total) = head.total_len {
            if total < head.bytes.len() as u64 {
                return false;
            }
        } else {
            return false;
        }
        let mut guard = self.state.warmed_head.write().await;
        *guard = Some(head);
        true
    }

    /// Pre-fetches the first 96 KB of an upcoming progressive stream into a single bounded slot
    /// so track transitions start decoding immediately from localhost RAM.
    pub async fn warm_stream_head(&self, stream: &ResolvedStream) -> bool {
        if stream.is_hls || stream.url.is_empty() {
            return false;
        }
        if !self.state.allow_loopback_upstream
            && validate_public_http_url_dns(&stream.url).await.is_err()
        {
            return false;
        }
        {
            let guard = self.state.warmed_head.read().await;
            if let Some(existing) = guard.as_ref() {
                if existing.url == stream.url
                    && epoch_secs().saturating_sub(existing.cached_at_secs) < WARM_HEAD_TTL_SECS
                {
                    return true;
                }
            }
        }

        let range_hdr = format!("bytes=0-{}", WARM_HEAD_CHUNK_BYTES - 1);
        let mut req = self
            .state
            .client
            .get(&stream.url)
            .timeout(std::time::Duration::from_secs(10))
            .header(reqwest::header::USER_AGENT, &stream.user_agent)
            .header(reqwest::header::RANGE, range_hdr);
        if let Some(ref_url) = &stream.referer {
            req = req.header(reqwest::header::REFERER, ref_url);
        }
        if let Some(auth) = &stream.auth_header {
            req = req.header(reqwest::header::AUTHORIZATION, auth);
        }

        let Ok(resp) = req.send().await else {
            return false;
        };
        if !self.state.allow_loopback_upstream {
            if validate_public_http_url(resp.url().as_str()).is_err() {
                return false;
            }
            if let Some(remote) = resp.remote_addr() {
                if is_private_or_local_ip(remote.ip()) {
                    return false;
                }
            }
        }
        let code = resp.status().as_u16();
        if code != 200 && code != 206 {
            return false;
        }
        let ct = resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .map(str::to_string)
            .filter(|s| {
                let low = s.to_ascii_lowercase();
                !low.starts_with("text/") && !low.starts_with("application/octet-stream")
            })
            .unwrap_or_else(|| stream.mime_type.clone());

        let total_len = if code == 206 {
            resp.headers()
                .get(reqwest::header::CONTENT_RANGE)
                .and_then(|v| v.to_str().ok())
                .and_then(parse_content_range_total)
        } else {
            resp.headers()
                .get(reqwest::header::CONTENT_LENGTH)
                .and_then(|v| v.to_str().ok())
                .and_then(|s| s.parse::<u64>().ok())
        };
        if code == 200 && total_len.map(|n| n as usize > WARM_HEAD_MAX_BYTES).unwrap_or(true) {
            return false;
        }

        let Ok(chunk) = resp.bytes().await else {
            return false;
        };
        if chunk.is_empty() || chunk.len() > WARM_HEAD_MAX_BYTES {
            return false;
        }
        let final_total = total_len.or(if code == 200 {
            Some(chunk.len() as u64)
        } else {
            None
        });
        let Some(total) = final_total else {
            return false;
        };
        if total < chunk.len() as u64 {
            return false;
        }

        let mut guard = self.state.warmed_head.write().await;
        *guard = Some(WarmedHead {
            url: stream.url.clone(),
            content_type: ct,
            bytes: chunk.to_vec(),
            total_len: Some(total),
            cached_at_secs: epoch_secs(),
        });
        true
    }

    pub async fn purge_caches(&self) {
        *self.state.warmed_head.write().await = None;
        let mut art = self.state.artwork_cache.write().await;
        art.map.clear();
        art.map.shrink_to_fit();
        art.order.clear();
        art.order.shrink_to_fit();
        drop(art);

        let has_active_hls = self
            .state
            .registry
            .read()
            .await
            .map
            .values()
            .any(|s| s.is_hls);
        if !has_active_hls {
            let mut hosts = self.state.hls_hosts.write().await;
            hosts.clear();
            hosts.shrink_to_fit();
        }
    }
}

pub(crate) fn parse_content_range_total(header_val: &str) -> Option<u64> {
    let slash = header_val.rfind('/')?;
    let total_str = header_val[slash + 1..].trim();
    if total_str == "*" {
        return None;
    }
    total_str.parse::<u64>().ok()
}

fn parse_head_range_request(range_hdr: Option<&str>) -> Option<Option<usize>> {
    let Some(raw) = range_hdr else {
        return Some(None);
    };
    let spec = raw.strip_prefix("bytes=")?.trim();
    if spec.contains(',') {
        return None;
    }
    let (start_s, end_s) = spec.split_once('-')?;
    if start_s.trim() != "0" {
        return None;
    }
    let end_trim = end_s.trim();
    if end_trim.is_empty() {
        return Some(Some(usize::MAX));
    }
    let end = end_trim.parse::<usize>().ok()?;
    Some(Some(end))
}

async fn serve_local_file(
    state: &ProxyState,
    req_headers: &HeaderMap,
    local_path: &str,
    mime_type: &str,
    method: Method,
    range_hdr: Option<&str>,
) -> axum::response::Response {
    use std::io::{Read, Seek, SeekFrom};

    let path = std::path::PathBuf::from(local_path);
    let Ok(meta) = std::fs::metadata(&path) else {
        return cors_error(state, req_headers, StatusCode::NOT_FOUND, "Local audio file not found");
    };
    if !meta.is_file() {
        return cors_error(state, req_headers, StatusCode::FORBIDDEN, "Not a regular audio file");
    }
    let total = meta.len();
    if total == 0 {
        return cors_error(state, req_headers, StatusCode::NO_CONTENT, "Empty audio file");
    }

    let (start, end_incl, is_partial) = if let Some(raw_range) = range_hdr {
        if let Some(rest) = raw_range.trim().strip_prefix("bytes=") {
            let first = rest.split(',').next().unwrap_or("").trim();
            if let Some((a, b)) = first.split_once('-') {
                let a = a.trim();
                let b = b.trim();
                if a.is_empty() {
                    let suffix = b.parse::<u64>().unwrap_or(0);
                    if suffix == 0 {
                        return cors_error(
                            state,
                            req_headers,
                            StatusCode::RANGE_NOT_SATISFIABLE,
                            "Invalid suffix range",
                        );
                    }
                    let s = total.saturating_sub(suffix);
                    (s, total - 1, true)
                } else {
                    let Ok(s) = a.parse::<u64>() else {
                        return cors_error(
                            state,
                            req_headers,
                            StatusCode::RANGE_NOT_SATISFIABLE,
                            "Invalid range start",
                        );
                    };
                    if s >= total {
                        return cors_error(
                            state,
                            req_headers,
                            StatusCode::RANGE_NOT_SATISFIABLE,
                            "Range out of bounds",
                        );
                    }
                    let e = if b.is_empty() {
                        total - 1
                    } else {
                        b.parse::<u64>().unwrap_or(total - 1).min(total - 1)
                    };
                    if e < s {
                        return cors_error(
                            state,
                            req_headers,
                            StatusCode::RANGE_NOT_SATISFIABLE,
                            "Invalid range end",
                        );
                    }
                    (s, e, true)
                }
            } else {
                (0, total - 1, false)
            }
        } else {
            (0, total - 1, false)
        }
    } else {
        (0, total - 1, false)
    };

    let content_len = end_incl - start + 1;
    let mut out_headers = cors_headers_for(state, req_headers);
    if let Ok(hv) = HeaderValue::from_str(mime_type) {
        out_headers.insert(header::CONTENT_TYPE, hv);
    }
    if let Ok(hv) = HeaderValue::from_str(&content_len.to_string()) {
        out_headers.insert(header::CONTENT_LENGTH, hv);
    }
    if is_partial {
        if let Ok(hv) = HeaderValue::from_str(&format!("bytes {start}-{end_incl}/{total}")) {
            out_headers.insert(header::CONTENT_RANGE, hv);
        }
    }
    out_headers.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    out_headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));

    let status = if is_partial {
        StatusCode::PARTIAL_CONTENT
    } else {
        StatusCode::OK
    };
    if method == Method::HEAD {
        return (status, out_headers, Body::empty()).into_response();
    }

    let (tx, rx) = mpsc::channel::<Result<Bytes, std::io::Error>>(8);
    tokio::task::spawn_blocking(move || {
        let Ok(mut file) = std::fs::File::open(&path) else {
            let _ = tx.blocking_send(Err(std::io::Error::new(
                std::io::ErrorKind::NotFound,
                "Failed opening local audio file",
            )));
            return;
        };
        if start > 0 && file.seek(SeekFrom::Start(start)).is_err() {
            return;
        }
        let mut remaining = content_len;
        let mut buf = vec![0u8; 64 * 1024];
        while remaining > 0 {
            let to_read = (remaining as usize).min(buf.len());
            match file.read(&mut buf[..to_read]) {
                Ok(0) => break,
                Ok(n) => {
                    remaining = remaining.saturating_sub(n as u64);
                    if tx.blocking_send(Ok(Bytes::copy_from_slice(&buf[..n]))).is_err() {
                        break;
                    }
                }
                Err(e) => {
                    let _ = tx.blocking_send(Err(e));
                    break;
                }
            }
        }
    });

    (status, out_headers, Body::from_stream(ChannelStream(rx))).into_response()
}

async fn is_allowed_plugin_host(state: &ProxyState, url_str: &str) -> bool {
    let Ok(parsed) = Url::parse(url_str) else {
        return false;
    };
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return false;
    }
    let h = parsed.host_str().unwrap_or("").to_ascii_lowercase();
    !h.is_empty() && state.allowed_plugin_hosts.read().await.contains(&h)
}

async fn serve_stream(
    method: Method,
    State(state): State<ProxyState>,
    Path(token): Path<String>,
    headers: HeaderMap,
) -> impl IntoResponse {
    let Some(spec) = state.registry.read().await.map.get(&token).cloned() else {
        return cors_error(&state, &headers, StatusCode::NOT_FOUND, "Unknown stream token");
    };
    let range_hdr = headers
        .get(header::RANGE)
        .and_then(|v| v.to_str().ok())
        .map(str::trim);

    if let Some(local_path) = spec.url.strip_prefix("local-file:") {
        return serve_local_file(&state, &headers, local_path, &spec.mime_type, method, range_hdr)
            .await;
    }

    let explicit_plugin_host = is_allowed_plugin_host(&state, &spec.url).await;
    let url_allowed = if state.allow_loopback_upstream || explicit_plugin_host {
        true
    } else {
        validate_public_http_url_dns(&spec.url).await.is_ok()
    };
    if !url_allowed {
        return cors_error(&state, &headers, StatusCode::FORBIDDEN, "Disallowed stream host");
    }

    if method == Method::GET {
        if let Some(req_end_opt) = parse_head_range_request(range_hdr) {
            let hit = {
                let guard = state.warmed_head.read().await;
                guard.as_ref().and_then(|w| {
                    if w.url == spec.url
                        && epoch_secs().saturating_sub(w.cached_at_secs) < WARM_HEAD_TTL_SECS
                        && !w.bytes.is_empty()
                    {
                        let total = w.total_len?;
                        match req_end_opt {
                            None => {
                                if total == w.bytes.len() as u64 {
                                    Some((w.content_type.clone(), w.bytes.clone(), total, false))
                                } else {
                                    None
                                }
                            }
                            Some(usize::MAX) => {
                                Some((w.content_type.clone(), w.bytes.clone(), total, true))
                            }
                            Some(end_idx) if end_idx < w.bytes.len() => Some((
                                w.content_type.clone(),
                                w.bytes[0..=end_idx].to_vec(),
                                total,
                                true,
                            )),
                            _ => None,
                        }
                    } else {
                        None
                    }
                })
            };
            if let Some((ct, bytes, total, is_partial)) = hit {
                let len = bytes.len();
                let mut out_headers = cors_headers_for(&state, &headers);
                if let Ok(hv) = HeaderValue::from_str(&ct) {
                    out_headers.insert(header::CONTENT_TYPE, hv);
                }
                if is_partial {
                    if let Ok(hv) = HeaderValue::from_str(&format!("bytes 0-{}/{total}", len - 1)) {
                        out_headers.insert(header::CONTENT_RANGE, hv);
                    }
                }
                if let Ok(hv) = HeaderValue::from_str(&len.to_string()) {
                    out_headers.insert(header::CONTENT_LENGTH, hv);
                }
                out_headers.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
                out_headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
                let status = if is_partial {
                    StatusCode::PARTIAL_CONTENT
                } else {
                    StatusCode::OK
                };
                return (status, out_headers, Body::from(bytes)).into_response();
            }
        }
    }

    let req_method = if method == Method::HEAD {
        reqwest::Method::HEAD
    } else {
        reqwest::Method::GET
    };

    let build_upstream = |range_override: Option<&str>| {
        let mut req = state
            .client
            .request(req_method.clone(), &spec.url)
            .header(reqwest::header::USER_AGENT, &spec.user_agent);
        if let Some(ref_url) = &spec.referer {
            req = req.header(reqwest::header::REFERER, ref_url);
        }
        if let Some(auth) = &spec.auth_header {
            req = req.header(reqwest::header::AUTHORIZATION, auth);
        }
        if let Some(range_val) = range_override {
            req = req.header(reqwest::header::RANGE, range_val);
        }
        req
    };

    let upstream = match send_upstream_with_retry(
        || build_upstream(range_hdr),
        Duration::from_secs(20),
    )
    .await
    {
        Ok(r) => r,
        Err(msg) if msg.contains("timed out") => {
            return cors_error(&state, &headers, StatusCode::GATEWAY_TIMEOUT, msg)
        }
        Err(msg) => return cors_error(&state, &headers, StatusCode::BAD_GATEWAY, msg),
    };
    let redirect_plugin_ok = is_allowed_plugin_host(&state, upstream.url().as_str()).await;
    let upstream_redirect_allowed = if state.allow_loopback_upstream || redirect_plugin_ok {
        true
    } else {
        let url_ok = validate_public_http_url(upstream.url().as_str()).is_ok();
        let ip_ok = upstream
            .remote_addr()
            .map(|a| !is_private_or_local_ip(a.ip()))
            .unwrap_or(true);
        url_ok && ip_ok
    };
    if !upstream_redirect_allowed {
        return cors_error(
            &state,
            &headers,
            StatusCode::FORBIDDEN,
            "Disallowed stream redirect host",
        );
    }

    let raw_status = upstream.status().as_u16();
    if raw_status == 403 || raw_status == 404 || raw_status == 410 {
        let mut hdrs = cors_headers_for(&state, &headers);
        if let Ok(hv) = HeaderValue::from_str(&raw_status.to_string()) {
            hdrs.insert(
                header::HeaderName::from_static("x-cadence-upstream-status"),
                hv,
            );
        }
        return (StatusCode::BAD_GATEWAY, hdrs, "Upstream stream expired").into_response();
    }

    let status = StatusCode::from_u16(raw_status).unwrap_or(StatusCode::OK);
    let mut out_headers = cors_headers_for(&state, &headers);

    if let Some(ct) = upstream
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
    {
        let ct_low = ct.to_ascii_lowercase();
        if !ct_low.starts_with("text/") && !ct_low.starts_with("application/octet-stream") {
            if let Ok(hv) = HeaderValue::from_str(ct) {
                out_headers.insert(header::CONTENT_TYPE, hv);
            }
        }
    }
    if !out_headers.contains_key(header::CONTENT_TYPE) {
        if let Ok(hv) = HeaderValue::from_str(&spec.mime_type) {
            out_headers.insert(header::CONTENT_TYPE, hv);
        }
    }

    let content_range_str = upstream
        .headers()
        .get(reqwest::header::CONTENT_RANGE)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let content_length_num = upstream
        .headers()
        .get(reqwest::header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse::<u64>().ok());
    let accept_ranges_bytes = upstream
        .headers()
        .get(reqwest::header::ACCEPT_RANGES)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.eq_ignore_ascii_case("bytes"))
        .unwrap_or(false);

    for key in [
        reqwest::header::CONTENT_LENGTH,
        reqwest::header::CONTENT_RANGE,
        reqwest::header::ACCEPT_RANGES,
    ] {
        if let Some(val) = upstream.headers().get(&key).and_then(|v| v.to_str().ok()) {
            if let (Ok(ax_name), Ok(ax_val)) = (
                header::HeaderName::from_bytes(key.as_str().as_bytes()),
                HeaderValue::from_str(val),
            ) {
                out_headers.insert(ax_name, ax_val);
            }
        }
    }

    if !out_headers.contains_key(header::ACCEPT_RANGES)
        && (raw_status == 206 || content_length_num.is_some())
    {
        out_headers.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    }
    out_headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));

    if method == Method::HEAD {
        return (status, out_headers, Body::empty()).into_response();
    }

    let resume_bounds: Option<(u64, u64)> = if raw_status == 206 {
        content_range_str
            .as_deref()
            .and_then(parse_content_range_bounds)
            .map(|(s, e, _)| (s, e))
    } else if raw_status == 200 && accept_ranges_bytes {
        content_length_num
            .filter(|&cl| cl > 0)
            .map(|cl| (0, cl - 1))
    } else {
        None
    };

    let Some((start_offset, end_incl)) = resume_bounds else {
        let body = Body::from_stream(upstream.bytes_stream());
        return (status, out_headers, body).into_response();
    };

    let resume_url = upstream.url().to_string();
    let client_clone = state.client.clone();
    let allow_lb = state.allow_loopback_upstream || redirect_plugin_ok;
    let spec_clone = spec.clone();
    let (tx, rx) = mpsc::channel::<Result<Bytes, std::io::Error>>(8);

    tokio::spawn(async move {
        let mut resp = upstream;
        let mut cursor = start_offset;
        let mut retries_left = 3u8;
        let backoffs_ms = [200u64, 500, 1000];

        loop {
            loop {
                match resp.chunk().await {
                    Ok(Some(chunk)) => {
                        if chunk.is_empty() {
                            continue;
                        }
                        let remaining = end_incl.saturating_sub(cursor).saturating_add(1) as usize;
                        let piece = if chunk.len() > remaining {
                            chunk.slice(0..remaining)
                        } else {
                            chunk
                        };
                        cursor = cursor.saturating_add(piece.len() as u64);
                        if tx.send(Ok(piece)).await.is_err() {
                            return;
                        }
                        if cursor > end_incl {
                            return;
                        }
                    }
                    Ok(None) => {
                        if cursor > end_incl {
                            return;
                        }
                        break;
                    }
                    Err(_) => {
                        if cursor > end_incl {
                            return;
                        }
                        break;
                    }
                }
            }

            if retries_left == 0 {
                let _ = tx
                    .send(Err(std::io::Error::new(
                        std::io::ErrorKind::UnexpectedEof,
                        "Upstream stream interrupted",
                    )))
                    .await;
                return;
            }

            let attempt_idx = (3 - retries_left) as usize;
            retries_left -= 1;
            tokio::time::sleep(Duration::from_millis(
                backoffs_ms.get(attempt_idx).copied().unwrap_or(1000),
            ))
            .await;

            if tx.is_closed() {
                return;
            }

            let range_val = format!("bytes={cursor}-{end_incl}");
            let mut next_req = client_clone
                .get(&resume_url)
                .header(reqwest::header::USER_AGENT, &spec_clone.user_agent)
                .header(reqwest::header::RANGE, &range_val);
            if let Some(ref_url) = &spec_clone.referer {
                next_req = next_req.header(reqwest::header::REFERER, ref_url);
            }
            if let Some(auth) = &spec_clone.auth_header {
                next_req = next_req.header(reqwest::header::AUTHORIZATION, auth);
            }

            let Ok(Ok(next_resp)) =
                tokio::time::timeout(Duration::from_secs(15), next_req.send()).await
            else {
                continue;
            };
            if !allow_lb {
                if validate_public_http_url(next_resp.url().as_str()).is_err() {
                    break;
                }
                if let Some(remote) = next_resp.remote_addr() {
                    if is_private_or_local_ip(remote.ip()) {
                        break;
                    }
                }
            }
            if next_resp.status().as_u16() != 206 {
                break;
            }
            let aligned = next_resp
                .headers()
                .get(reqwest::header::CONTENT_RANGE)
                .and_then(|v| v.to_str().ok())
                .and_then(parse_content_range_bounds)
                .map(|(s, _, _)| s == cursor)
                .unwrap_or(false);
            if !aligned {
                break;
            }
            resp = next_resp;
        }

        let _ = tx
            .send(Err(std::io::Error::new(
                std::io::ErrorKind::UnexpectedEof,
                "Upstream stream reconnect failed",
            )))
            .await;
    });

    (status, out_headers, Body::from_stream(ChannelStream(rx))).into_response()
}

fn rewrite_hls_target(base_manifest: &Url, raw: &str, proxy_base: &str, token: &str) -> String {
    let resolved = base_manifest
        .join(raw.trim())
        .map(|u| u.to_string())
        .unwrap_or_else(|_| raw.trim().to_string());
    let encoded: String = url::form_urlencoded::byte_serialize(resolved.as_bytes()).collect();
    format!("{proxy_base}/hls-seg/{token}?u={encoded}")
}

fn rewrite_hls_manifest(
    manifest: &str,
    final_url: &Url,
    proxy_base: &str,
    token: &str,
) -> (String, Vec<String>) {
    let mut rewritten = String::with_capacity(manifest.len() + 2048);
    let mut discovered_hosts: Vec<String> = Vec::new();

    for line in manifest.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            rewritten.push('\n');
        } else if trimmed.starts_with('#') {
            let replaced = HLS_URI_ATTR_RE.replace_all(trimmed, |caps: &regex::Captures| {
                let raw_uri = &caps[1];
                if let Ok(u) = final_url.join(raw_uri.trim()) {
                    if let Some(h) = u.host_str() {
                        discovered_hosts.push(h.to_lowercase());
                    }
                }
                let proxied = rewrite_hls_target(final_url, raw_uri, proxy_base, token);
                format!(r#"URI="{proxied}""#)
            });
            rewritten.push_str(&replaced);
            rewritten.push('\n');
        } else {
            if let Ok(u) = final_url.join(trimmed) {
                if let Some(h) = u.host_str() {
                    discovered_hosts.push(h.to_lowercase());
                }
            }
            let proxied = rewrite_hls_target(final_url, trimmed, proxy_base, token);
            rewritten.push_str(&proxied);
            rewritten.push('\n');
        }
    }
    (rewritten, discovered_hosts)
}

async fn register_discovered_hosts(state: &ProxyState, discovered_hosts: Vec<String>) {
    if discovered_hosts.is_empty() {
        return;
    }
    let mut guard = state.hls_hosts.write().await;
    for h in discovered_hosts {
        if state.allow_loopback_upstream || !is_private_or_local_host(&h) {
            guard.insert(h);
        }
    }
}

async fn serve_hls_playlist(
    State(state): State<ProxyState>,
    method: Method,
    Path(token): Path<String>,
    req_headers: HeaderMap,
) -> impl IntoResponse {
    let Some(spec) = state.registry.read().await.map.get(&token).cloned() else {
        return cors_error(&state, &req_headers, StatusCode::NOT_FOUND, "Unknown HLS token");
    };
    let plugin_ok = is_allowed_plugin_host(&state, &spec.url).await;
    if !state.allow_loopback_upstream && !plugin_ok && validate_public_http_url_dns(&spec.url).await.is_err() {
        return cors_error(
            &state,
            &req_headers,
            StatusCode::FORBIDDEN,
            "Disallowed HLS playlist host",
        );
    }
    if method == Method::HEAD {
        let mut out = cors_headers_for(&state, &req_headers);
        out.insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/vnd.apple.mpegurl"),
        );
        out.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        return (StatusCode::OK, out, Body::empty()).into_response();
    }

    let upstream = match send_upstream_with_retry(
        || {
            let mut req = state
                .client
                .get(&spec.url)
                .header(reqwest::header::USER_AGENT, &spec.user_agent);
            if let Some(ref_url) = &spec.referer {
                req = req.header(reqwest::header::REFERER, ref_url);
            }
            if let Some(auth) = &spec.auth_header {
                req = req.header(reqwest::header::AUTHORIZATION, auth);
            }
            req
        },
        Duration::from_secs(20),
    )
    .await
    {
        Ok(r) => r,
        Err(msg) if msg.contains("timed out") => {
            return cors_error(
                &state,
                &req_headers,
                StatusCode::GATEWAY_TIMEOUT,
                "HLS playlist fetch timed out",
            )
        }
        Err(_) => {
            return cors_error(
                &state,
                &req_headers,
                StatusCode::BAD_GATEWAY,
                "HLS playlist fetch failed",
            )
        }
    };
    let redir_plugin_ok = is_allowed_plugin_host(&state, upstream.url().as_str()).await;
    if !state.allow_loopback_upstream && !redir_plugin_ok {
        let url_ok = validate_public_http_url(upstream.url().as_str()).is_ok();
        let ip_ok = upstream
            .remote_addr()
            .map(|a| !is_private_or_local_ip(a.ip()))
            .unwrap_or(true);
        if !url_ok || !ip_ok {
            return cors_error(
                &state,
                &req_headers,
                StatusCode::FORBIDDEN,
                "Disallowed HLS redirect host",
            );
        }
    }
    if !upstream.status().is_success() {
        return cors_error(
            &state,
            &req_headers,
            StatusCode::BAD_GATEWAY,
            "HLS playlist upstream error",
        );
    }

    let final_url = upstream.url().clone();
    let Ok(manifest) = upstream.text().await else {
        return cors_error(
            &state,
            &req_headers,
            StatusCode::BAD_GATEWAY,
            "HLS playlist read failed",
        );
    };

    let (rewritten, discovered_hosts) =
        rewrite_hls_manifest(&manifest, &final_url, &state.base_url, &token);
    register_discovered_hosts(&state, discovered_hosts).await;

    let mut out = cors_headers_for(&state, &req_headers);
    out.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/vnd.apple.mpegurl"),
    );
    out.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    (StatusCode::OK, out, rewritten).into_response()
}

pub(crate) fn is_private_or_local_ip(ip: IpAddr) -> bool {
    fn is_non_public_v4(v4: std::net::Ipv4Addr) -> bool {
        let oct = v4.octets();
        v4.is_loopback()
            || v4.is_private()
            || v4.is_link_local()
            || v4.is_unspecified()
            || v4.is_broadcast()
            || v4.is_multicast()
            || oct[0] == 0 // 0.0.0.0/8 "this network"
            || (oct[0] == 100 && (oct[1] & 0b1100_0000) == 64) // 100.64.0.0/10 CGNAT
            || (oct[0] == 198 && (oct[1] & 0xfe) == 18) // 198.18.0.0/15 benchmark
    }
    match ip {
        IpAddr::V4(v4) => is_non_public_v4(v4),
        IpAddr::V6(v6) => {
            if let Some(mapped) = v6.to_ipv4_mapped().or_else(|| v6.to_ipv4()) {
                return is_non_public_v4(mapped);
            }
            let seg0 = v6.segments()[0];
            v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_multicast()
                || (seg0 & 0xfe00) == 0xfc00 // fc00::/7 ULA
                || (seg0 & 0xffc0) == 0xfe80 // fe80::/10 link-local
        }
    }
}

pub(crate) fn validate_public_http_url(raw: &str) -> Result<Url, String> {
    let parsed = Url::parse(raw.trim()).map_err(|_| "Invalid stream URL".to_string())?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Err("Unsupported stream URL scheme".to_string());
    }
    let host = parsed.host_str().unwrap_or("");
    if host.is_empty() || is_private_or_local_host(host) {
        return Err("Disallowed private or local stream host".to_string());
    }
    Ok(parsed)
}

pub(crate) async fn validate_public_http_url_dns(raw: &str) -> Result<Url, String> {
    let parsed = validate_public_http_url(raw)?;
    let host = parsed.host_str().unwrap_or("");
    let clean_host = host.trim_start_matches('[').trim_end_matches(']');
    if let Ok(ip) = clean_host.parse::<IpAddr>() {
        if is_private_or_local_ip(ip) {
            return Err("Disallowed private or local IP".to_string());
        }
        return Ok(parsed);
    }
    let port = parsed.port_or_known_default().unwrap_or(443);
    if let Ok(addrs) = tokio::net::lookup_host((clean_host, port)).await {
        for addr in addrs {
            if is_private_or_local_ip(addr.ip()) {
                return Err("Resolved host points to a private or local IP".to_string());
            }
        }
    }
    Ok(parsed)
}

pub(crate) fn build_public_redirect_policy(max_hops: usize) -> reqwest::redirect::Policy {
    reqwest::redirect::Policy::custom(move |attempt| {
        if attempt.previous().len() >= max_hops {
            return attempt.error("Too many redirects");
        }
        let target = attempt.url();
        if target.scheme() != "http" && target.scheme() != "https" {
            return attempt.error("Disallowed redirect URL scheme");
        }
        let host = target.host_str().unwrap_or("");
        if host.is_empty() {
            return attempt.error("Missing redirect host");
        }
        if is_private_or_local_host(host) {
            let same_initial_host = attempt
                .previous()
                .first()
                .and_then(|u| u.host_str())
                .map(|prev| prev.eq_ignore_ascii_case(host))
                .unwrap_or(false);
            if !same_initial_host {
                return attempt.error("Disallowed private or local redirect target");
            }
        }
        attempt.follow()
    })
}

pub(crate) fn is_private_or_local_host(host: &str) -> bool {
    let h = host
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_ascii_lowercase();
    if h.is_empty()
        || h == "localhost"
        || h.ends_with(".localhost")
        || h.ends_with(".local")
        || h.ends_with(".internal")
    {
        return true;
    }
    if let Ok(ip) = h.parse::<IpAddr>() {
        return is_private_or_local_ip(ip);
    }
    false
}

pub(crate) fn is_allowed_hls_host(host: &str, dynamic_hosts: &HlsHostCache) -> bool {
    let h = host.to_lowercase();
    if is_private_or_local_host(&h) {
        return false;
    }
    if dynamic_hosts.contains(&h) {
        return true;
    }
    const ALLOWED: &[&str] = &[
        "sndcdn.com",
        "soundcloud.com",
        "soundcloud.cloud",
        "googlevideo.com",
        "akamaized.net",
        "cloudfront.net",
        "fastly.net",
        "audius.co",
        "audius.org",
        "saavncdn.com",
        "bcbits.com",
        "jamendo.com",
        "archive.org",
    ];
    ALLOWED.iter().any(|s| {
        h == *s
            || (h.len() > s.len()
                && h.ends_with(s)
                && h.as_bytes()[h.len() - s.len() - 1] == b'.')
    })
}

pub(crate) fn should_forward_segment_auth(spec_url: &str, seg_host: &str) -> bool {
    let sh = seg_host.to_ascii_lowercase();
    if sh.is_empty() {
        return false;
    }
    if sh == "soundcloud.com" || sh.ends_with(".soundcloud.com") {
        return true;
    }
    Url::parse(spec_url)
        .ok()
        .and_then(|u| u.host_str().map(|h| h.eq_ignore_ascii_case(&sh)))
        .unwrap_or(false)
}

async fn serve_hls_segment(
    State(state): State<ProxyState>,
    method: Method,
    Path(token): Path<String>,
    Query(q): Query<SegmentQuery>,
    headers: HeaderMap,
) -> impl IntoResponse {
    let Some(spec) = state.registry.read().await.map.get(&token).cloned() else {
        return cors_error(&state, &headers, StatusCode::NOT_FOUND, "Unknown HLS token");
    };
    let spec_plugin_ok = is_allowed_plugin_host(&state, &spec.url).await;
    if !state.allow_loopback_upstream && !spec_plugin_ok && validate_public_http_url(&spec.url).is_err() {
        return cors_error(
            &state,
            &headers,
            StatusCode::FORBIDDEN,
            "Disallowed HLS playlist host",
        );
    }
    let Ok(parsed) = Url::parse(&q.u) else {
        return cors_error(&state, &headers, StatusCode::BAD_REQUEST, "Invalid segment URL");
    };
    let host = parsed.host_str().unwrap_or("");
    let seg_plugin_ok = is_allowed_plugin_host(&state, parsed.as_str()).await;
    let allowed = {
        let dyn_hosts = state.hls_hosts.read().await;
        (parsed.scheme() == "https" || parsed.scheme() == "http")
            && (state.allow_loopback_upstream || seg_plugin_ok || is_allowed_hls_host(host, &dyn_hosts))
    };
    if !allowed {
        return cors_error(&state, &headers, StatusCode::FORBIDDEN, "Disallowed segment host");
    }
    if !state.allow_loopback_upstream
        && !seg_plugin_ok
        && validate_public_http_url_dns(parsed.as_str()).await.is_err()
    {
        return cors_error(&state, &headers, StatusCode::FORBIDDEN, "Disallowed segment host");
    }

    let range_hdr = headers
        .get(header::RANGE)
        .and_then(|v| v.to_str().ok())
        .map(str::trim);

    let upstream = match send_upstream_with_retry(
        || {
            let mut req = if method == Method::HEAD {
                state.client.head(parsed.as_str())
            } else {
                state.client.get(parsed.as_str())
            }
            .header(reqwest::header::USER_AGENT, &spec.user_agent);
            if let Some(ref_url) = &spec.referer {
                req = req.header(reqwest::header::REFERER, ref_url);
            }
            if let Some(auth) = &spec.auth_header {
                if should_forward_segment_auth(&spec.url, host) {
                    req = req.header(reqwest::header::AUTHORIZATION, auth);
                }
            }
            if let Some(range_val) = range_hdr {
                req = req.header(reqwest::header::RANGE, range_val);
            }
            req
        },
        Duration::from_secs(20),
    )
    .await
    {
        Ok(r) => r,
        Err(msg) if msg.contains("timed out") => {
            return cors_error(
                &state,
                &headers,
                StatusCode::GATEWAY_TIMEOUT,
                "HLS segment fetch timed out",
            )
        }
        Err(_) => {
            return cors_error(
                &state,
                &headers,
                StatusCode::BAD_GATEWAY,
                "HLS segment fetch failed",
            )
        }
    };
    let redir_plugin_ok = is_allowed_plugin_host(&state, upstream.url().as_str()).await;
    if !state.allow_loopback_upstream && !redir_plugin_ok {
        let url_ok = validate_public_http_url(upstream.url().as_str()).is_ok();
        let ip_ok = upstream
            .remote_addr()
            .map(|a| !is_private_or_local_ip(a.ip()))
            .unwrap_or(true);
        if !url_ok || !ip_ok {
            return cors_error(
                &state,
                &headers,
                StatusCode::FORBIDDEN,
                "Disallowed segment redirect host",
            );
        }
    }
    let raw_status = upstream.status().as_u16();
    if !upstream.status().is_success() {
        return cors_error(
            &state,
            &headers,
            StatusCode::BAD_GATEWAY,
            "HLS segment upstream error",
        );
    }
    let status = StatusCode::from_u16(raw_status).unwrap_or(StatusCode::OK);

    let ct_raw = upstream
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    if method == Method::HEAD {
        let mut out = cors_headers_for(&state, &headers);
        if !ct_raw.is_empty() {
            if let Ok(hv) = HeaderValue::from_str(&ct_raw) {
                out.insert(header::CONTENT_TYPE, hv);
            }
        }
        if let Some(cl) = upstream
            .headers()
            .get(reqwest::header::CONTENT_LENGTH)
            .and_then(|v| v.to_str().ok())
        {
            if let Ok(hv) = HeaderValue::from_str(cl) {
                out.insert(header::CONTENT_LENGTH, hv);
            }
        }
        out.insert(
            header::CACHE_CONTROL,
            HeaderValue::from_static("private, max-age=300"),
        );
        return (StatusCode::OK, out, Body::empty()).into_response();
    }
    let is_nested_manifest = ct_raw.to_ascii_lowercase().contains("mpegurl")
        || parsed.path().to_ascii_lowercase().ends_with(".m3u8");
    if is_nested_manifest {
        let final_url = upstream.url().clone();
        if let Ok(manifest) = upstream.text().await {
            let (rewritten, discovered_hosts) =
                rewrite_hls_manifest(&manifest, &final_url, &state.base_url, &token);
            register_discovered_hosts(&state, discovered_hosts).await;
            let mut out = cors_headers_for(&state, &headers);
            out.insert(
                header::CONTENT_TYPE,
                HeaderValue::from_static("application/vnd.apple.mpegurl"),
            );
            out.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
            return (StatusCode::OK, out, rewritten).into_response();
        }
        return cors_error(
            &state,
            &headers,
            StatusCode::BAD_GATEWAY,
            "Nested HLS playlist read failed",
        );
    }

    let mut out = cors_headers_for(&state, &headers);
    if !ct_raw.is_empty() {
        if let Ok(hv) = HeaderValue::from_str(&ct_raw) {
            out.insert(header::CONTENT_TYPE, hv);
        }
    }
    if let Some(cl) = upstream
        .headers()
        .get(reqwest::header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
    {
        if let Ok(hv) = HeaderValue::from_str(cl) {
            out.insert(header::CONTENT_LENGTH, hv);
        }
    }
    if let Some(cr) = upstream
        .headers()
        .get(reqwest::header::CONTENT_RANGE)
        .and_then(|v| v.to_str().ok())
    {
        if let Ok(hv) = HeaderValue::from_str(cr) {
            out.insert(header::CONTENT_RANGE, hv);
        }
    }
    out.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, max-age=300"),
    );
    (status, out, Body::from_stream(upstream.bytes_stream())).into_response()
}

/// Loopback YouTube IFrame Player bridge page for YouTube-exclusive tracks when no direct
/// audio provider has the song. Served over `http://127.0.0.1:{port}/{session_secret}` so YouTube
/// receives a valid HTTP Origin & Referer (preventing Error 153 on custom `tauri://` / `https://tauri.localhost` origins).
async fn serve_yt_embed(
    State(state): State<ProxyState>,
    Path(video_id): Path<String>,
    Query(q): Query<EmbedQuery>,
) -> impl IntoResponse {
    if !YT_EMBED_ID_RE.is_match(&video_id) {
        return (StatusCode::BAD_REQUEST, "Invalid video ID").into_response();
    }
    let host_origin = validate_embed_host_origin(q.host_origin.as_deref(), state.origin.as_ref())
        .unwrap_or_default();
    let host_origin_js = serde_json::to_string(&host_origin).unwrap_or_else(|_| "\"\"".into());
    let html = format!(
        r#"<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="referrer" content="strict-origin-when-cross-origin">
<style>html,body,#p{{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:#000}}</style>
</head>
<body>
<div id="p"></div>
<script>
(function(){{
  var VIDEO_ID = "{video_id}";
  var HOST_ORIGIN = {host_origin_js};
  var ALLOWED_ORIGINS = ["http://tauri.localhost","https://tauri.localhost","tauri://localhost","http://localhost:1420","http://127.0.0.1:1420"];
  var player = null;
  var ready = false;
  var pending = [];
  var tickId = 0;

  function targetOrigin() {{
    return HOST_ORIGIN || "*";
  }}

  function isAllowedOrigin(o) {{
    if (!o) return false;
    var norm = String(o).replace(/\/+$/, "").toLowerCase();
    return ALLOWED_ORIGINS.indexOf(norm) !== -1;
  }}

  function emit(kind, data) {{
    try {{
      window.parent.postMessage(Object.assign({{ source: "cadence-yt-embed", videoId: VIDEO_ID, kind: kind }}, data || {{}}), targetOrigin());
    }} catch (_) {{}}
  }}

  function startTick() {{
    if (tickId) return;
    tickId = setInterval(function() {{
      if (!player || !ready) return;
      try {{
        var cur = Number(player.getCurrentTime()) || 0;
        var dur = Number(player.getDuration()) || 0;
        emit("time", {{ currentTime: cur, duration: dur }});
      }} catch (_) {{}}
    }}, 250);
  }}

  function stopTick() {{
    if (tickId) {{ clearInterval(tickId); tickId = 0; }}
  }}

  function runCmd(cmd) {{
    if (!player || !ready) {{ pending.push(cmd); return; }}
    try {{
      if (cmd.action === "play") {{ player.playVideo(); }}
      else if (cmd.action === "pause") {{ player.pauseVideo(); }}
      else if (cmd.action === "stop") {{ stopTick(); player.stopVideo(); }}
      else if (cmd.action === "seek") {{ player.seekTo(Math.max(0, Number(cmd.seconds) || 0), true); }}
      else if (cmd.action === "volume") {{ player.setVolume(Math.max(0, Math.min(100, Math.round(Number(cmd.volume) || 0)))); }}
      else if (cmd.action === "mute") {{ if (cmd.muted) player.mute(); else player.unMute(); }}
      else if (cmd.action === "rate") {{ player.setPlaybackRate(Number(cmd.rate) || 1); }}
    }} catch (_) {{}}
  }}

  window.addEventListener("message", function(ev) {{
    if (ev.source !== window.parent) return;
    if (HOST_ORIGIN && ev.origin !== HOST_ORIGIN) return;
    if (!HOST_ORIGIN && !isAllowedOrigin(ev.origin)) return;
    if (!HOST_ORIGIN && ev.origin) HOST_ORIGIN = ev.origin;
    var d = ev && ev.data;
    if (!d || d.target !== "cadence-yt-embed") return;
    runCmd(d);
  }});

  window.onYouTubeIframeAPIReady = function() {{
    player = new YT.Player("p", {{
      width: "100%",
      height: "100%",
      videoId: VIDEO_ID,
      playerVars: {{
        autoplay: 1,
        controls: 0,
        disablekb: 1,
        fs: 0,
        modestbranding: 1,
        playsinline: 1,
        rel: 0,
        enablejsapi: 1,
        origin: window.location.origin
      }},
      events: {{
        onReady: function(ev) {{
          ready = true;
          var dur = 0;
          try {{ dur = Number(ev.target.getDuration()) || 0; }} catch (_) {{}}
          emit("ready", {{ duration: dur }});
          while (pending.length) runCmd(pending.shift());
          try {{ ev.target.playVideo(); }} catch (_) {{}}
          startTick();
        }},
        onStateChange: function(ev) {{
          var st = ev.data;
          var cur = 0, dur = 0;
          try {{ cur = Number(player.getCurrentTime()) || 0; dur = Number(player.getDuration()) || 0; }} catch (_) {{}}
          if (st === 0) {{
            stopTick();
            emit("ended", {{ currentTime: cur, duration: dur }});
          }} else {{
            if (st === 1) startTick();
            else if (st === 2) stopTick();
            emit("state", {{ state: st, playing: st === 1, buffering: st === 3, currentTime: cur, duration: dur }});
          }}
        }},
        onError: function(ev) {{
          stopTick();
          emit("error", {{ code: ev.data }});
        }}
      }}
    }});
  }};

  var s = document.createElement("script");
  s.src = "https://www.youtube.com/iframe_api";
  s.onerror = function() {{ emit("error", {{ code: -1 }}); }};
  document.head.appendChild(s);
}})();
</script>
</body>
</html>"#
    );
    let ancestors = frame_ancestors_directive(state.origin.as_ref());
    let csp = format!(
        "default-src 'none'; script-src 'unsafe-inline' https://www.youtube.com https://s.ytimg.com; style-src 'unsafe-inline'; frame-src https://www.youtube.com https://www.youtube-nocookie.com; img-src https:; connect-src https://www.youtube.com https://*.googlevideo.com; frame-ancestors {ancestors}"
    );
    let mut headers = HeaderMap::new();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/html; charset=utf-8"),
    );
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    if let Ok(hv) = HeaderValue::from_str(&csp) {
        headers.insert(header::CONTENT_SECURITY_POLICY, hv);
    }
    headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("strict-origin-when-cross-origin"),
    );
    (StatusCode::OK, headers, html).into_response()
}

/// Interactive loopback YouTube video embed for plugins (controls enabled, fullscreen allowed,
/// valid http://127.0.0.1 origin to prevent WebView2 Error 153).
async fn serve_yt_video(
    State(state): State<ProxyState>,
    Path(video_id): Path<String>,
) -> impl IntoResponse {
    if !YT_EMBED_ID_RE.is_match(&video_id) {
        return (StatusCode::BAD_REQUEST, "Invalid video ID").into_response();
    }
    let html = format!(
        r#"<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="referrer" content="strict-origin-when-cross-origin">
<style>html,body,#p{{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:#000}}</style>
</head>
<body>
<div id="p"></div>
<script>
(function(){{
  var VIDEO_ID = "{video_id}";
  var player = null;
  function emit(kind, data) {{
    try {{
      window.parent.postMessage(Object.assign({{ source: "cadence-yt-video", videoId: VIDEO_ID, kind: kind }}, data || {{}}), window.location.origin);
    }} catch (_) {{}}
  }}
  window.onYouTubeIframeAPIReady = function() {{
    player = new YT.Player("p", {{
      width: "100%",
      height: "100%",
      videoId: VIDEO_ID,
      playerVars: {{
        autoplay: 1,
        controls: 1,
        disablekb: 0,
        fs: 1,
        modestbranding: 1,
        playsinline: 1,
        rel: 0,
        enablejsapi: 1,
        origin: window.location.origin
      }},
      events: {{
        onReady: function() {{ emit("ready"); }},
        onStateChange: function(ev) {{
          if (ev.data === 1) emit("playing");
          else if (ev.data === 2) emit("paused");
          else if (ev.data === 0) emit("ended");
        }},
        onError: function(ev) {{ emit("error", {{ code: ev.data }}); }}
      }}
    }});
  }};
  var s = document.createElement("script");
  s.src = "https://www.youtube.com/iframe_api";
  s.onerror = function() {{ emit("error", {{ code: -1 }}); }};
  document.head.appendChild(s);
}})();
</script>
</body>
</html>"#
    );
    let ancestors = frame_ancestors_directive(state.origin.as_ref());
    let csp = format!(
        "default-src 'none'; script-src 'unsafe-inline' https://www.youtube.com https://s.ytimg.com; style-src 'unsafe-inline'; frame-src https://www.youtube.com https://www.youtube-nocookie.com; img-src https:; connect-src https://www.youtube.com https://*.googlevideo.com; frame-ancestors {ancestors}"
    );
    let mut headers = HeaderMap::new();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/html; charset=utf-8"),
    );
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    if let Ok(hv) = HeaderValue::from_str(&csp) {
        headers.insert(header::CONTENT_SECURITY_POLICY, hv);
    }
    headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("strict-origin-when-cross-origin"),
    );
    (StatusCode::OK, headers, html).into_response()
}

const PLUGIN_APP_BRIDGE_JS: &str = r#"(function(){
  "use strict";
  var params = new URLSearchParams(window.location.search);
  var TOKEN = String(params.get("token") || "").trim();
  var ALLOWED_HOST_ORIGINS = [
    "http://tauri.localhost",
    "https://tauri.localhost",
    "tauri://localhost",
    "http://localhost:1420",
    "http://127.0.0.1:1420"
  ];
  function isAllowedHostOrigin(origin) {
    if (!origin) return false;
    var norm = String(origin).replace(/\/+$/, "").toLowerCase();
    return ALLOWED_HOST_ORIGINS.indexOf(norm) !== -1;
  }
  var rawHostOrigin = String(params.get("hostOrigin") || "").trim().replace(/\/+$/, "");
  var HOST_ORIGIN = isAllowedHostOrigin(rawHostOrigin) ? rawHostOrigin : "";

  function deriveProxyBase() {
    var href = String(window.location.href || "");
    var m = href.match(/^(https?:\/\/127\.0\.0\.1:\d+\/[a-f0-9]+)\/plugin-app\//i);
    if (m && m[1]) return m[1];
    return String(window.location.origin || "").replace(/\/+$/, "");
  }
  var PROXY_BASE = deriveProxyBase();
  var seq = 1;
  var pending = new Map();
  var themeListeners = new Set();
  var energyListeners = new Set();
  var currentTheme = {};
  var currentAudio = { playing: false, title: "", artist: "", album: "", bass: 0, mid: 0, treble: 0, beatPulse: 0 };
  var readyResolve = null;
  var readyDone = false;
  var readyPromise = new Promise(function(resolve){ readyResolve = resolve; });

  function postToHost(payload) {
    if (!TOKEN || !window.parent || window.parent === window) return;
    var target = HOST_ORIGIN || "*";
    window.parent.postMessage(payload, target);
  }

  function applyThemeVars(tokens) {
    if (!tokens || typeof tokens !== "object") return;
    currentTheme = tokens;
    var root = document.documentElement.style;
    for (var k in tokens) {
      if (Object.prototype.hasOwnProperty.call(tokens, k) && k.indexOf("--") === 0) {
        root.setProperty(k, String(tokens[k]));
      }
    }
    themeListeners.forEach(function(fn){ try { fn(tokens); } catch (_) {} });
  }

  function rpc(method, payload, timeoutMs) {
    return new Promise(function(resolve, reject){
      if (!TOKEN) {
        reject(new Error("Missing Cadence bridge session token"));
        return;
      }
      var id = seq++;
      var timer = setTimeout(function(){
        pending.delete(id);
        reject(new Error("Cadence bridge timeout: " + method));
      }, timeoutMs || 18000);
      pending.set(id, { resolve: resolve, reject: reject, timer: timer });
      postToHost({
        source: "cadence-plugin-app",
        token: TOKEN,
        kind: "rpc",
        id: id,
        method: method,
        params: payload || {}
      });
    });
  }

  window.addEventListener("message", function(ev){
    if (!TOKEN || ev.source !== window.parent) return;
    if (HOST_ORIGIN && ev.origin !== HOST_ORIGIN) return;
    if (!HOST_ORIGIN && !isAllowedHostOrigin(ev.origin)) return;
    var msg = ev && ev.data;
    if (!msg || msg.source !== "cadence-host" || msg.token !== TOKEN) return;
    if (!HOST_ORIGIN && ev.origin) HOST_ORIGIN = ev.origin;
    if (msg.kind === "rpc-reply") {
      var entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) entry.reject(new Error(String(msg.error)));
      else entry.resolve(msg.result);
    } else if (msg.kind === "ready-ack") {
      if (msg.theme) applyThemeVars(msg.theme);
      if (msg.audio) currentAudio = msg.audio;
      if (typeof msg.proxyBase === "string") {
        var nextBase = msg.proxyBase.replace(/\/+$/, "");
        var expectedPrefix = String(window.location.origin || "").replace(/\/+$/, "") + "/";
        if (nextBase.indexOf(expectedPrefix) === 0) {
          PROXY_BASE = nextBase;
        }
      }
      if (!readyDone) {
        readyDone = true;
        readyResolve({ theme: currentTheme, audio: currentAudio, proxyBase: PROXY_BASE });
      }
    } else if (msg.kind === "theme") {
      applyThemeVars(msg.theme);
    } else if (msg.kind === "audio-energy") {
      currentAudio = msg.frame || currentAudio;
      energyListeners.forEach(function(fn){ try { fn(currentAudio); } catch (_) {} });
    }
  });

  if (TOKEN) {
    postToHost({ source: "cadence-plugin-app", token: TOKEN, kind: "ready" });
  }
  setTimeout(function(){
    if (!readyDone) {
      readyDone = true;
      readyResolve({ theme: currentTheme, audio: currentAudio, proxyBase: PROXY_BASE });
    }
  }, 1500);

  window.cadenceApp = Object.freeze({
    ready: function() { return readyPromise; },
    storage: Object.freeze({
      get: function() { return rpc("storage.get", {}); },
      set: function(data) { return rpc("storage.set", { data: data }); }
    }),
    http: Object.freeze({
      fetch: function(req) { return rpc("http.fetch", req, 22000); }
    }),
    audio: Object.freeze({
      getState: function() { return rpc("audio.getState", {}); },
      pause: function() { return rpc("audio.pause", {}); },
      playYouTubeTrack: function(video) { return rpc("audio.playYouTubeTrack", video); },
      onEnergy: function(fn) {
        energyListeners.add(fn);
        return function() { energyListeners.delete(fn); };
      }
    }),
    theme: Object.freeze({
      get: function() { return currentTheme; },
      onChange: function(fn) {
        themeListeners.add(fn);
        return function() { themeListeners.delete(fn); };
      }
    }),
    youtube: Object.freeze({
      embedUrl: function(videoId) {
        return PROXY_BASE + "/yt-video/" + encodeURIComponent(String(videoId || "").trim());
      }
    }),
    toast: function(message) {
      postToHost({
        source: "cadence-plugin-app",
        token: TOKEN,
        kind: "toast",
        message: String(message || "")
      });
    }
  });
})();
"#;

async fn serve_plugin_bridge_js(
    State(state): State<ProxyState>,
    req_headers: HeaderMap,
) -> impl IntoResponse {
    let mut headers = cors_headers_for(&state, &req_headers);
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/javascript; charset=utf-8"),
    );
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    (StatusCode::OK, headers, PLUGIN_APP_BRIDGE_JS).into_response()
}

fn plugin_asset_mime(path: &std::path::Path) -> &'static str {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "html" | "htm" => "text/html; charset=utf-8",
        "js" | "mjs" => "application/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "json" => "application/json; charset=utf-8",
        "woff2" => "font/woff2",
        _ => "application/octet-stream",
    }
}

async fn serve_plugin_app_file(
    State(state): State<ProxyState>,
    Path((plugin_id, file_path)): Path<(String, String)>,
    req_headers: HeaderMap,
) -> impl IntoResponse {
    let plugins_opt = state.plugins.read().await.clone();
    let Some(plugins) = plugins_opt else {
        return cors_error(
            &state,
            &req_headers,
            StatusCode::SERVICE_UNAVAILABLE,
            "Plugin host unavailable",
        );
    };
    let resolved = tokio::task::spawn_blocking(move || {
        plugins.resolve_plugin_app_file(&plugin_id, &file_path)
    })
    .await;
    let (canon_path, allow_embed_video) = match resolved {
        Ok(Ok(pair)) => pair,
        Ok(Err(_)) => {
            return cors_error(
                &state,
                &req_headers,
                StatusCode::NOT_FOUND,
                "Plugin asset not found",
            )
        }
        Err(_) => {
            return cors_error(
                &state,
                &req_headers,
                StatusCode::INTERNAL_SERVER_ERROR,
                "Plugin asset error",
            )
        }
    };
    let mime = plugin_asset_mime(&canon_path);
    let bytes = match tokio::fs::read(&canon_path).await {
        Ok(b) => b,
        Err(_) => {
            return cors_error(
                &state,
                &req_headers,
                StatusCode::NOT_FOUND,
                "Plugin asset unreadable",
            )
        }
    };
    let origin = state.origin.as_ref();
    let ancestors = frame_ancestors_directive(origin);
    let csp = if allow_embed_video {
        format!(
            "default-src {origin} 'unsafe-inline' data: blob:; img-src {origin} data: blob: https://i.ytimg.com https://yt3.ggpht.com; frame-src {origin} https://www.youtube.com https://www.youtube-nocookie.com; connect-src 'none'; object-src 'none'; base-uri 'none'; frame-ancestors {ancestors}"
        )
    } else {
        format!(
            "default-src {origin} 'unsafe-inline' data: blob:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; frame-ancestors {ancestors}"
        )
    };
    let mut headers = cors_headers_for(&state, &req_headers);
    headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(mime));
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    if let Ok(hv) = HeaderValue::from_str(&csp) {
        headers.insert(header::CONTENT_SECURITY_POLICY, hv);
    }
    headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("strict-origin-when-cross-origin"),
    );
    (StatusCode::OK, headers, bytes).into_response()
}

fn is_allowed_artwork_host(host: &str) -> bool {
    !host.is_empty() && !is_private_or_local_host(host)
}

fn is_allowed_raster_image_mime(content_type: &str) -> bool {
    let base = content_type
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    matches!(
        base.as_str(),
        "image/jpeg"
            | "image/jpg"
            | "image/png"
            | "image/webp"
            | "image/gif"
            | "image/avif"
            | "image/bmp"
            | "image/x-icon"
            | "image/vnd.microsoft.icon"
    )
}

async fn serve_artwork(
    State(state): State<ProxyState>,
    method: Method,
    Query(q): Query<ArtworkQuery>,
    req_headers: HeaderMap,
) -> impl IntoResponse {
    let Ok(parsed) = Url::parse(&q.url) else {
        return cors_error(&state, &req_headers, StatusCode::BAD_REQUEST, "Invalid URL");
    };
    let host = parsed.host_str().unwrap_or("");
    if (parsed.scheme() != "https" && parsed.scheme() != "http") || !is_allowed_artwork_host(host) {
        return cors_error(
            &state,
            &req_headers,
            StatusCode::FORBIDDEN,
            "Disallowed artwork host",
        );
    }
    if !state.allow_loopback_upstream && validate_public_http_url_dns(parsed.as_str()).await.is_err() {
        return cors_error(
            &state,
            &req_headers,
            StatusCode::FORBIDDEN,
            "Disallowed artwork host",
        );
    }

    let cache_key = parsed.as_str().to_string();
    if let Some((ct, bytes)) = state.artwork_cache.write().await.get(&cache_key) {
        let mut out = cors_headers_for(&state, &req_headers);
        if let Ok(hv) = HeaderValue::from_str(&ct) {
            out.insert(header::CONTENT_TYPE, hv);
        }
        if let Ok(hv) = HeaderValue::from_str(&bytes.len().to_string()) {
            out.insert(header::CONTENT_LENGTH, hv);
        }
        out.insert(
            header::CONTENT_SECURITY_POLICY,
            HeaderValue::from_static("default-src 'none'; sandbox"),
        );
        out.insert(
            header::CACHE_CONTROL,
            HeaderValue::from_static("public, max-age=86400"),
        );
        let body = if method == Method::HEAD {
            Body::empty()
        } else {
            Body::from(bytes)
        };
        return (StatusCode::OK, out, body).into_response();
    }

    let req = if method == Method::HEAD {
        state.client.head(parsed.as_str())
    } else {
        state.client.get(parsed.as_str())
    };
    let Ok(mut upstream) = req
        .timeout(std::time::Duration::from_secs(14))
        .header(reqwest::header::USER_AGENT, "Cadence/1.0")
        .send()
        .await
    else {
        return cors_error(
            &state,
            &req_headers,
            StatusCode::BAD_GATEWAY,
            "Artwork fetch failed",
        );
    };
    if !state.allow_loopback_upstream {
        let url_ok = validate_public_http_url(upstream.url().as_str()).is_ok();
        let ip_ok = upstream
            .remote_addr()
            .map(|a| !is_private_or_local_ip(a.ip()))
            .unwrap_or(true);
        if !url_ok || !ip_ok {
            return cors_error(
                &state,
                &req_headers,
                StatusCode::FORBIDDEN,
                "Disallowed artwork redirect host",
            );
        }
    }

    if !upstream.status().is_success() {
        return cors_error(
            &state,
            &req_headers,
            StatusCode::BAD_GATEWAY,
            "Artwork upstream error",
        );
    }

    let ct = upstream
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("image/jpeg")
        .to_string();
    if !is_allowed_raster_image_mime(&ct) {
        return cors_error(
            &state,
            &req_headers,
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "Unsupported artwork media type",
        );
    }
    let cl_num = upstream
        .headers()
        .get(reqwest::header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse::<usize>().ok());
    if cl_num.map(|n| n > MAX_ARTWORK_STREAM_BYTES).unwrap_or(false) {
        return cors_error(
            &state,
            &req_headers,
            StatusCode::PAYLOAD_TOO_LARGE,
            "Artwork exceeds size limit",
        );
    }

    let mut out = cors_headers_for(&state, &req_headers);
    if let Ok(hv) = HeaderValue::from_str(&ct) {
        out.insert(header::CONTENT_TYPE, hv);
    }
    out.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static("default-src 'none'; sandbox"),
    );
    out.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("public, max-age=86400"),
    );

    if method == Method::HEAD {
        if let Some(len) = cl_num {
            if let Ok(hv) = HeaderValue::from_str(&len.to_string()) {
                out.insert(header::CONTENT_LENGTH, hv);
            }
        }
        return (StatusCode::OK, out, Body::empty()).into_response();
    }

    if cl_num.map(|n| n <= MAX_ARTWORK_ENTRY_BYTES).unwrap_or(true) {
        let mut vec = Vec::with_capacity(cl_num.unwrap_or(16 * 1024).min(MAX_ARTWORK_STREAM_BYTES));
        loop {
            match upstream.chunk().await {
                Ok(Some(chunk)) => {
                    if vec.len() + chunk.len() > MAX_ARTWORK_STREAM_BYTES {
                        return cors_error(
                            &state,
                            &req_headers,
                            StatusCode::PAYLOAD_TOO_LARGE,
                            "Artwork exceeds size limit",
                        );
                    }
                    vec.extend_from_slice(&chunk);
                }
                Ok(None) => break,
                Err(_) => {
                    return cors_error(
                        &state,
                        &req_headers,
                        StatusCode::BAD_GATEWAY,
                        "Artwork read failed",
                    )
                }
            }
        }
        if let Ok(hv) = HeaderValue::from_str(&vec.len().to_string()) {
            out.insert(header::CONTENT_LENGTH, hv);
        }
        if vec.len() <= MAX_ARTWORK_ENTRY_BYTES {
            state
                .artwork_cache
                .write()
                .await
                .insert(cache_key, ct, vec.clone());
        }
        return (StatusCode::OK, out, Body::from(vec)).into_response();
    }

    if let Some(len) = cl_num {
        if let Ok(hv) = HeaderValue::from_str(&len.to_string()) {
            out.insert(header::CONTENT_LENGTH, hv);
        }
    }
    (StatusCode::OK, out, Body::from_stream(upstream.bytes_stream())).into_response()
}

#[cfg(test)]
pub(crate) fn test_artwork_lru_helper() -> (usize, bool) {
    let mut cache = ArtworkCache::new();
    for i in 0..MAX_ARTWORK_CACHE_ENTRIES {
        cache.insert(
            format!("https://img.example/{i}.jpg"),
            "image/jpeg".into(),
            vec![1u8; 1024],
        );
    }
    let _ = cache.get("https://img.example/0.jpg");
    cache.insert(
        "https://img.example/new.jpg".into(),
        "image/jpeg".into(),
        vec![1u8; 1024],
    );
    let lru_preserved = cache.get("https://img.example/0.jpg").is_some()
        && cache.get("https://img.example/1.jpg").is_none();
    cache.insert(
        "https://img.example/huge.jpg".into(),
        "image/jpeg".into(),
        vec![2u8; MAX_ARTWORK_ENTRY_BYTES + 1],
    );
    (
        cache.map.len(),
        lru_preserved && cache.get("https://img.example/huge.jpg").is_none(),
    )
}
