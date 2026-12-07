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

const MAX_PROXY_STREAMS: usize = 16;
const MAX_HLS_HOSTS: usize = 24;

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
    pub hls_hosts: Arc<RwLock<HashSet<String>>>,
    pub base_url: Arc<str>,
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
            hls_hosts: Arc::new(RwLock::new(HashSet::with_capacity(MAX_HLS_HOSTS))),
            base_url: Arc::from(base_url.as_str()),
        };

        let app = Router::new()
            .route(
                "/stream/{token}",
                get(serve_stream).head(serve_stream).options(cors_preflight),
            )
            .route(
                "/hls/{token}/index.m3u8",
                get(serve_hls_playlist).options(cors_preflight),
            )
            .route(
                "/hls-seg/{token}",
                get(serve_hls_segment).options(cors_preflight),
            )
            .route("/artwork", get(serve_artwork).options(cors_preflight))
            .with_state(state.clone());

        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        Ok(Self { base_url, state })
    }

    pub async fn register_stream(&self, stream: ResolvedStream) -> String {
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
    if let Some(range_val) = headers.get(header::RANGE).and_then(|v| v.to_str().ok()) {
        req = req.header(reqwest::header::RANGE, range_val);
    }

    let Ok(upstream) = req.send().await else {
        return cors_error(StatusCode::BAD_GATEWAY, "Upstream stream request failed");
    };

    let raw_status = upstream.status().as_u16();
    if raw_status == 403 || raw_status == 410 {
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
    if guard.len() >= MAX_HLS_HOSTS {
        guard.clear();
    }
    for h in discovered_hosts {
        if !is_private_or_local_host(&h) {
            guard.insert(h);
        }
    }
}

async fn serve_hls_playlist(
    State(state): State<ProxyState>,
    Path(token): Path<String>,
) -> impl IntoResponse {
    let Some(spec) = state.registry.read().await.map.get(&token).cloned() else {
        return cors_error(StatusCode::NOT_FOUND, "Unknown HLS token");
    };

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

    let Ok(upstream) = req.send().await else {
        return cors_error(StatusCode::BAD_GATEWAY, "HLS playlist fetch failed");
    };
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
    if let Ok(ip) = h.parse::<IpAddr>() {
        return match ip {
            IpAddr::V4(v4) => {
                let oct = v4.octets();
                v4.is_loopback()
                    || v4.is_private()
                    || v4.is_link_local()
                    || v4.is_unspecified()
                    || v4.is_broadcast()
                    || v4.is_multicast()
                    || (oct[0] == 100 && (oct[1] & 0b1100_0000) == 64)
            }
            IpAddr::V6(v6) => {
                if let Some(mapped) = v6.to_ipv4_mapped() {
                    let oct = mapped.octets();
                    return mapped.is_loopback()
                        || mapped.is_private()
                        || mapped.is_link_local()
                        || mapped.is_unspecified()
                        || (oct[0] == 100 && (oct[1] & 0b1100_0000) == 64);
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

fn is_allowed_hls_host(host: &str, dynamic_hosts: &HashSet<String>) -> bool {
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
    }) || h.contains("creatornode")
}

async fn serve_hls_segment(
    State(state): State<ProxyState>,
    Path(token): Path<String>,
    Query(q): Query<SegmentQuery>,
) -> impl IntoResponse {
    let Some(spec) = state.registry.read().await.map.get(&token).cloned() else {
        return cors_error(StatusCode::NOT_FOUND, "Unknown HLS token");
    };
    let Ok(parsed) = Url::parse(&q.u) else {
        return cors_error(StatusCode::BAD_REQUEST, "Invalid segment URL");
    };
    let host = parsed.host_str().unwrap_or("");
    let allowed = {
        let dyn_hosts = state.hls_hosts.read().await;
        (parsed.scheme() == "https" || parsed.scheme() == "http")
            && is_allowed_hls_host(host, &dyn_hosts)
    };
    if !allowed {
        return cors_error(StatusCode::FORBIDDEN, "Disallowed segment host");
    }

    let mut req = state
        .client
        .get(parsed.as_str())
        .header(reqwest::header::USER_AGENT, &spec.user_agent);
    if let Some(ref_url) = &spec.referer {
        req = req.header(reqwest::header::REFERER, ref_url);
    }

    let Ok(upstream) = req.send().await else {
        return cors_error(StatusCode::BAD_GATEWAY, "HLS segment fetch failed");
    };
    if !upstream.status().is_success() {
        return cors_error(StatusCode::BAD_GATEWAY, "HLS segment upstream error");
    }

    let ct_raw = upstream
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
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
    Query(q): Query<ArtworkQuery>,
) -> impl IntoResponse {
    let Ok(parsed) = Url::parse(&q.url) else {
        return cors_error(StatusCode::BAD_REQUEST, "Invalid URL");
    };
    let host = parsed.host_str().unwrap_or("");
    if (parsed.scheme() != "https" && parsed.scheme() != "http") || !is_allowed_artwork_host(host) {
        return cors_error(StatusCode::FORBIDDEN, "Disallowed artwork host");
    }

    let Ok(upstream) = state
        .client
        .get(parsed.as_str())
        .header(reqwest::header::USER_AGENT, "Cadence/1.0")
        .send()
        .await
    else {
        return cors_error(StatusCode::BAD_GATEWAY, "Artwork fetch failed");
    };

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
    let cl = upstream
        .headers()
        .get(reqwest::header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .map(String::from);

    let mut out = cors_headers();
    if let Ok(hv) = HeaderValue::from_str(&ct) {
        out.insert(header::CONTENT_TYPE, hv);
    }
    if let Some(len_str) = cl {
        if let Ok(hv) = HeaderValue::from_str(&len_str) {
            out.insert(header::CONTENT_LENGTH, hv);
        }
    }
    out.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("public, max-age=86400"),
    );

    // Stream artwork directly without buffering full image payloads on the Rust heap
    (StatusCode::OK, out, Body::from_stream(upstream.bytes_stream())).into_response()
}
