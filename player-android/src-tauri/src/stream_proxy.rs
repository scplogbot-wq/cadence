use axum::{
    body::Body,
    extract::{Path, Query, State},
    http::{header, HeaderMap, HeaderValue, Method, StatusCode},
    response::IntoResponse,
    routing::get,
    Router,
};
use regex::Regex;
use serde::Deserialize;
use std::collections::{HashMap, HashSet, VecDeque};
use std::net::IpAddr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock};
use std::time::{SystemTime, UNIX_EPOCH};
use tokio::sync::RwLock;
use url::Url;

use crate::models::ResolvedStream;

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
static TOKEN_SEQ: AtomicU64 = AtomicU64::new(1);

fn next_stream_token() -> String {
    let seq = TOKEN_SEQ.fetch_add(1, Ordering::Relaxed);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0);
    format!("{:x}-{:x}", nanos, seq)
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
    pub warmed_head: Arc<RwLock<Option<WarmedHead>>>,
    pub artwork_cache: Arc<RwLock<ArtworkCache>>,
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

pub struct StreamProxyHandle {
    pub base_url: String,
    pub state: ProxyState,
}

fn cors_headers() -> HeaderMap {
    let mut headers = HeaderMap::new();
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_ORIGIN,
        HeaderValue::from_static("*"),
    );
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
        HeaderValue::from_static("Content-Length, Content-Range, Accept-Ranges, Content-Type"),
    );
    headers.insert(header::ACCESS_CONTROL_MAX_AGE, HeaderValue::from_static("86400"));
    headers.insert(
        header::HeaderName::from_static("access-control-allow-private-network"),
        HeaderValue::from_static("true"),
    );
    headers
}

async fn cors_preflight() -> impl IntoResponse {
    (StatusCode::NO_CONTENT, cors_headers())
}

fn cors_error(status: StatusCode, msg: &'static str) -> axum::response::Response {
    (status, cors_headers(), msg).into_response()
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
        let base_url = format!("http://127.0.0.1:{port}");

        let state = ProxyState {
            client,
            registry: Arc::new(RwLock::new(StreamRegistry {
                map: HashMap::with_capacity(MAX_PROXY_STREAMS),
                order: VecDeque::with_capacity(MAX_PROXY_STREAMS),
            })),
            hls_hosts: Arc::new(RwLock::new(HlsHostCache::new())),
            warmed_head: Arc::new(RwLock::new(None)),
            artwork_cache: Arc::new(RwLock::new(ArtworkCache::new())),
            base_url: Arc::from(base_url.as_str()),
            allow_loopback_upstream,
        };

        let app = Router::new()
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
            .with_state(state.clone());

        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        Ok(Self { base_url, state })
    }

    pub async fn register_stream(&self, mut stream: ResolvedStream) -> String {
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

    /// Pre-fetches the first 192 KB of an upcoming progressive stream into a single bounded slot
    /// (<= 256 KB total RAM) so track transitions start decoding immediately from localhost RAM.
    pub async fn warm_stream_head(&self, stream: &ResolvedStream) -> bool {
        if stream.is_hls || stream.url.is_empty() {
            return false;
        }
        if !self.state.allow_loopback_upstream && validate_public_http_url(&stream.url).is_err() {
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
        if !self.state.allow_loopback_upstream
            && validate_public_http_url(resp.url().as_str()).is_err()
        {
            return false;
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
            // Upstream ignored Range header and tried sending a large full file; abort immediately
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

        // Preserve dynamically discovered HLS CDN hosts while any registered HLS stream is active
        // so background trims never cause 403 mid-playback.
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

async fn serve_stream(
    method: Method,
    State(state): State<ProxyState>,
    Path(token): Path<String>,
    headers: HeaderMap,
) -> impl IntoResponse {
    let Some(spec) = state.registry.read().await.map.get(&token).cloned() else {
        return cors_error(StatusCode::NOT_FOUND, "Unknown stream token");
    };
    if !state.allow_loopback_upstream && validate_public_http_url(&spec.url).is_err() {
        return cors_error(StatusCode::FORBIDDEN, "Disallowed stream host");
    }

    let range_hdr = headers
        .get(header::RANGE)
        .and_then(|v| v.to_str().ok())
        .map(str::trim);

    // Fast path: serve pre-warmed initial bytes directly from RAM on open `bytes=0-`,
    // bounded head `bytes=0-N` (where N < warmed len), or full un-ranged small response.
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
                let mut out_headers = cors_headers();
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

    let mut req = state
        .client
        .request(req_method, &spec.url)
        .header(reqwest::header::USER_AGENT, &spec.user_agent);

    if let Some(ref_url) = &spec.referer {
        req = req.header(reqwest::header::REFERER, ref_url);
    }
    if let Some(auth) = &spec.auth_header {
        req = req.header(reqwest::header::AUTHORIZATION, auth);
    }
    if let Some(range_val) = range_hdr {
        req = req.header(reqwest::header::RANGE, range_val);
    }

    let upstream = match tokio::time::timeout(std::time::Duration::from_secs(20), req.send()).await {
        Ok(Ok(r)) => r,
        Ok(Err(_)) => return cors_error(StatusCode::BAD_GATEWAY, "Upstream stream request failed"),
        Err(_) => return cors_error(StatusCode::GATEWAY_TIMEOUT, "Upstream stream headers timed out"),
    };
    if !state.allow_loopback_upstream
        && validate_public_http_url(upstream.url().as_str()).is_err()
    {
        return cors_error(StatusCode::FORBIDDEN, "Disallowed stream redirect host");
    }

    let raw_status = upstream.status().as_u16();
    if raw_status == 403 || raw_status == 404 || raw_status == 410 {
        return cors_error(StatusCode::BAD_GATEWAY, "Upstream stream expired");
    }

    let status = StatusCode::from_u16(raw_status).unwrap_or(StatusCode::OK);
    let mut out_headers = cors_headers();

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

    if !out_headers.contains_key(header::ACCEPT_RANGES) {
        out_headers.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    }
    out_headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));

    if method == Method::HEAD {
        return (status, out_headers, Body::empty()).into_response();
    }

    let body = Body::from_stream(upstream.bytes_stream());
    (status, out_headers, body).into_response()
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
) -> impl IntoResponse {
    let Some(spec) = state.registry.read().await.map.get(&token).cloned() else {
        return cors_error(StatusCode::NOT_FOUND, "Unknown HLS token");
    };
    if !state.allow_loopback_upstream && validate_public_http_url(&spec.url).is_err() {
        return cors_error(StatusCode::FORBIDDEN, "Disallowed HLS playlist host");
    }
    if method == Method::HEAD {
        let mut out = cors_headers();
        out.insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/vnd.apple.mpegurl"),
        );
        out.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        return (StatusCode::OK, out, Body::empty()).into_response();
    }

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

    let upstream = match tokio::time::timeout(std::time::Duration::from_secs(20), req.send()).await {
        Ok(Ok(r)) => r,
        Ok(Err(_)) => return cors_error(StatusCode::BAD_GATEWAY, "HLS playlist fetch failed"),
        Err(_) => return cors_error(StatusCode::GATEWAY_TIMEOUT, "HLS playlist fetch timed out"),
    };
    if !state.allow_loopback_upstream
        && validate_public_http_url(upstream.url().as_str()).is_err()
    {
        return cors_error(StatusCode::FORBIDDEN, "Disallowed HLS redirect host");
    }
    if !upstream.status().is_success() {
        return cors_error(StatusCode::BAD_GATEWAY, "HLS playlist upstream error");
    }

    let final_url = upstream.url().clone();
    let Ok(manifest) = upstream.text().await else {
        return cors_error(StatusCode::BAD_GATEWAY, "HLS playlist read failed");
    };

    let (rewritten, discovered_hosts) =
        rewrite_hls_manifest(&manifest, &final_url, &state.base_url, &token);
    register_discovered_hosts(&state, discovered_hosts).await;

    let mut out = cors_headers();
    out.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/vnd.apple.mpegurl"),
    );
    out.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    (StatusCode::OK, out, rewritten).into_response()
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

pub(crate) fn is_private_or_local_host(host: &str) -> bool {
    let h = host.trim().trim_start_matches('[').trim_end_matches(']').to_ascii_lowercase();
    if h.is_empty()
        || h == "localhost"
        || h.ends_with(".localhost")
        || h.ends_with(".local")
        || h.ends_with(".internal")
    {
        return true;
    }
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
    if let Ok(ip) = h.parse::<IpAddr>() {
        return match ip {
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
        };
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
) -> impl IntoResponse {
    let Some(spec) = state.registry.read().await.map.get(&token).cloned() else {
        return cors_error(StatusCode::NOT_FOUND, "Unknown HLS token");
    };
    if !state.allow_loopback_upstream && validate_public_http_url(&spec.url).is_err() {
        return cors_error(StatusCode::FORBIDDEN, "Disallowed HLS playlist host");
    }
    let Ok(parsed) = Url::parse(&q.u) else {
        return cors_error(StatusCode::BAD_REQUEST, "Invalid segment URL");
    };
    let host = parsed.host_str().unwrap_or("");
    let allowed = {
        let dyn_hosts = state.hls_hosts.read().await;
        (parsed.scheme() == "https" || parsed.scheme() == "http")
            && (state.allow_loopback_upstream || is_allowed_hls_host(host, &dyn_hosts))
    };
    if !allowed {
        return cors_error(StatusCode::FORBIDDEN, "Disallowed segment host");
    }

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

    let upstream = match tokio::time::timeout(std::time::Duration::from_secs(20), req.send()).await {
        Ok(Ok(r)) => r,
        Ok(Err(_)) => return cors_error(StatusCode::BAD_GATEWAY, "HLS segment fetch failed"),
        Err(_) => return cors_error(StatusCode::GATEWAY_TIMEOUT, "HLS segment fetch timed out"),
    };
    if !state.allow_loopback_upstream
        && validate_public_http_url(upstream.url().as_str()).is_err()
    {
        return cors_error(StatusCode::FORBIDDEN, "Disallowed segment redirect host");
    }
    if !upstream.status().is_success() {
        return cors_error(StatusCode::BAD_GATEWAY, "HLS segment upstream error");
    }

    let ct_raw = upstream
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    if method == Method::HEAD {
        let mut out = cors_headers();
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
        out.insert(header::CACHE_CONTROL, HeaderValue::from_static("private, max-age=300"));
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
            let mut out = cors_headers();
            out.insert(
                header::CONTENT_TYPE,
                HeaderValue::from_static("application/vnd.apple.mpegurl"),
            );
            out.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
            return (StatusCode::OK, out, rewritten).into_response();
        }
        return cors_error(StatusCode::BAD_GATEWAY, "Nested HLS playlist read failed");
    }

    let mut out = cors_headers();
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
    out.insert(header::CACHE_CONTROL, HeaderValue::from_static("private, max-age=300"));
    (StatusCode::OK, out, Body::from_stream(upstream.bytes_stream())).into_response()
}

fn is_allowed_artwork_host(host: &str) -> bool {
    !host.is_empty() && !is_private_or_local_host(host)
}

async fn serve_artwork(
    State(state): State<ProxyState>,
    method: Method,
    Query(q): Query<ArtworkQuery>,
) -> impl IntoResponse {
    let Ok(parsed) = Url::parse(&q.url) else {
        return cors_error(StatusCode::BAD_REQUEST, "Invalid URL");
    };
    let host = parsed.host_str().unwrap_or("");
    if (parsed.scheme() != "https" && parsed.scheme() != "http") || !is_allowed_artwork_host(host) {
        return cors_error(StatusCode::FORBIDDEN, "Disallowed artwork host");
    }

    // Fast path: 0ms loopback LRU hit for recently loaded thumbnails (Living Album Mesh + Chameleon)
    let cache_key = parsed.as_str().to_string();
    if let Some((ct, bytes)) = state.artwork_cache.write().await.get(&cache_key) {
        let mut out = cors_headers();
        if let Ok(hv) = HeaderValue::from_str(&ct) {
            out.insert(header::CONTENT_TYPE, hv);
        }
        if let Ok(hv) = HeaderValue::from_str(&bytes.len().to_string()) {
            out.insert(header::CONTENT_LENGTH, hv);
        }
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
        return cors_error(StatusCode::BAD_GATEWAY, "Artwork fetch failed");
    };
    if !state.allow_loopback_upstream
        && validate_public_http_url(upstream.url().as_str()).is_err()
    {
        return cors_error(StatusCode::FORBIDDEN, "Disallowed artwork redirect host");
    }

    if !upstream.status().is_success() {
        return cors_error(StatusCode::BAD_GATEWAY, "Artwork upstream error");
    }

    let ct = upstream
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("image/jpeg")
        .to_string();
    if !ct.to_lowercase().starts_with("image/") {
        return cors_error(StatusCode::UNSUPPORTED_MEDIA_TYPE, "Not an image");
    }
    let cl_num = upstream
        .headers()
        .get(reqwest::header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse::<usize>().ok());
    if cl_num.map(|n| n > MAX_ARTWORK_STREAM_BYTES).unwrap_or(false) {
        return cors_error(StatusCode::PAYLOAD_TOO_LARGE, "Artwork exceeds size limit");
    }

    let mut out = cors_headers();
    if let Ok(hv) = HeaderValue::from_str(&ct) {
        out.insert(header::CONTENT_TYPE, hv);
    }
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

    // Cache compact thumbnails (<= 48 KB) and enforce hard 5 MB cap even when Content-Length is omitted
    if cl_num.map(|n| n <= MAX_ARTWORK_ENTRY_BYTES).unwrap_or(true) {
        let mut vec = Vec::with_capacity(cl_num.unwrap_or(16 * 1024).min(MAX_ARTWORK_STREAM_BYTES));
        loop {
            match upstream.chunk().await {
                Ok(Some(chunk)) => {
                    if vec.len() + chunk.len() > MAX_ARTWORK_STREAM_BYTES {
                        return cors_error(StatusCode::PAYLOAD_TOO_LARGE, "Artwork exceeds size limit");
                    }
                    vec.extend_from_slice(&chunk);
                }
                Ok(None) => break,
                Err(_) => return cors_error(StatusCode::BAD_GATEWAY, "Artwork read failed"),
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
        cache.insert(format!("https://img.example/{i}.jpg"), "image/jpeg".into(), vec![1u8; 1024]);
    }
    // Touch key 0 so it becomes MRU, then insert one more — key 1 must evict while key 0 survives
    let _ = cache.get("https://img.example/0.jpg");
    cache.insert("https://img.example/new.jpg".into(), "image/jpeg".into(), vec![1u8; 1024]);
    let lru_preserved = cache.get("https://img.example/0.jpg").is_some()
        && cache.get("https://img.example/1.jpg").is_none();
    // Oversized image (> 48 KB) must be ignored
    cache.insert("https://img.example/huge.jpg".into(), "image/jpeg".into(), vec![2u8; MAX_ARTWORK_ENTRY_BYTES + 1]);
    (cache.map.len(), lru_preserved && cache.get("https://img.example/huge.jpg").is_none())
}
