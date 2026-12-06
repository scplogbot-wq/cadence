pub mod listenbrainz;
pub mod lyrics;
pub mod models;
pub mod providers;
pub mod statsfm;
pub mod store;
pub mod stream_proxy;

use reqwest::Client;
use std::sync::Arc;
use tauri::{Manager, State};
use tokio::sync::OnceCell;

use crate::models::{
    AudiusLibrary, ImportedPlaylist, LyricsData, PersistedState, PlaybackStream, ProviderHealth,
    SoundCloudLibrary, StatsFmDashboard, Track, YouTubeHomeFeed,
};
use crate::providers::{new_stream_cache, StreamCache};
use crate::store::Store;
use crate::stream_proxy::StreamProxyHandle;

pub struct AppRuntime {
    pub client: Client,
    pub stream_client: Client,
    pub store: Store,
    pub cache: StreamCache,
    pub proxy: OnceCell<StreamProxyHandle>,
}

impl AppRuntime {
    fn new() -> Self {
        let client = Client::builder()
            .connect_timeout(std::time::Duration::from_secs(10))
            .timeout(std::time::Duration::from_secs(20))
            .build()
            .expect("HTTP client init");
        // Audio stream proxy uses no global total-response timeout so multi-minute songs never abort
        let stream_client = Client::builder()
            .connect_timeout(std::time::Duration::from_secs(12))
            .build()
            .expect("Stream HTTP client init");
        Self {
            client,
            stream_client,
            store: Store::open(),
            cache: new_stream_cache(),
            proxy: OnceCell::new(),
        }
    }

    async fn get_proxy(&self) -> Result<&StreamProxyHandle, String> {
        self.proxy
            .get_or_try_init(|| StreamProxyHandle::start(self.stream_client.clone()))
            .await
    }
}

#[tauri::command]
async fn get_proxy_base_url(runtime: State<'_, Arc<AppRuntime>>) -> Result<String, String> {
    let proxy = runtime.get_proxy().await?;
    Ok(proxy.base_url.clone())
}

#[tauri::command]
fn get_persisted_state(runtime: State<'_, Arc<AppRuntime>>) -> PersistedState {
    runtime.store.get()
}

#[tauri::command]
fn save_persisted_state(
    runtime: State<'_, Arc<AppRuntime>>,
    state: PersistedState,
) -> Result<(), String> {
    runtime.store.save(state)
}

#[tauri::command]
async fn search_tracks(
    runtime: State<'_, Arc<AppRuntime>>,
    query: String,
    provider_filter: Option<String>,
) -> Result<Vec<Track>, String> {
    let accounts = runtime.store.get().accounts;
    providers::search(&runtime.client, &query, provider_filter.as_deref(), &accounts).await
}

#[tauri::command]
async fn resolve_track_stream(
    runtime: State<'_, Arc<AppRuntime>>,
    track: Track,
    force_refresh: Option<bool>,
    preferred_provider: Option<String>,
) -> Result<PlaybackStream, String> {
    let accounts = runtime.store.get().accounts;
    let resolved = providers::resolve_track_stream(
        &runtime.client,
        &track,
        &runtime.cache,
        &accounts,
        force_refresh.unwrap_or(false),
        preferred_provider.as_deref(),
    )
    .await?;
    let proxy = runtime.get_proxy().await?;
    let proxy_url = proxy.register_stream(resolved.clone()).await;

    Ok(PlaybackStream {
        proxy_url,
        mime_type: resolved.mime_type,
        bitrate: resolved.bitrate,
        is_hls: resolved.is_hls,
        quality_label: resolved.quality_label,
        resolved_provider: resolved.provider,
        title: track.title,
        artist: track.artist,
    })
}

#[tauri::command]
async fn find_alternate_sources(
    runtime: State<'_, Arc<AppRuntime>>,
    track: Track,
) -> Result<Vec<Track>, String> {
    let accounts = runtime.store.get().accounts;
    providers::find_alternate_sources(&runtime.client, &track, &accounts).await
}

#[tauri::command]
async fn import_playlist_url(
    runtime: State<'_, Arc<AppRuntime>>,
    url: String,
) -> Result<ImportedPlaylist, String> {
    let accounts = runtime.store.get().accounts;
    providers::import_playlist_url(&runtime.client, &url, &accounts).await
}

#[tauri::command]
async fn youtube_home_feed(runtime: State<'_, Arc<AppRuntime>>) -> Result<YouTubeHomeFeed, String> {
    providers::youtube::fetch_home_feed(&runtime.client).await
}

#[tauri::command]
async fn youtube_up_next(
    runtime: State<'_, Arc<AppRuntime>>,
    track: Track,
    limit: Option<usize>,
) -> Result<Vec<Track>, String> {
    let vid = if track.provider == crate::models::ProviderKind::Youtube
        && track.source_id.len() == 11
    {
        track.source_id.clone()
    } else {
        let q = format!("{} {}", track.title, track.artist);
        let found = providers::youtube::search_songs(&runtime.client, &q, 1).await?;
        found
            .first()
            .map(|t| t.source_id.clone())
            .ok_or_else(|| "Could not seed YouTube Auto-Radio for this track".to_string())?
    };
    providers::youtube::fetch_up_next(&runtime.client, &vid, limit.unwrap_or(12)).await
}

#[tauri::command]
async fn audius_trending(
    runtime: State<'_, Arc<AppRuntime>>,
    limit: Option<usize>,
) -> Result<Vec<Track>, String> {
    providers::audius::fetch_trending(&runtime.client, limit.unwrap_or(18)).await
}

#[tauri::command]
async fn audius_user_library(
    runtime: State<'_, Arc<AppRuntime>>,
    handle: String,
) -> Result<AudiusLibrary, String> {
    providers::audius::fetch_user_library(&runtime.client, &handle).await
}

#[tauri::command]
async fn radio_featured(
    runtime: State<'_, Arc<AppRuntime>>,
    limit: Option<usize>,
) -> Result<Vec<Track>, String> {
    providers::radiobrowser::fetch_featured_stations(&runtime.client, limit.unwrap_or(16)).await
}

#[tauri::command]
async fn soundcloud_user_library(
    runtime: State<'_, Arc<AppRuntime>>,
    handle: String,
) -> Result<SoundCloudLibrary, String> {
    let accounts = runtime.store.get().accounts;
    providers::soundcloud::fetch_user_library(&runtime.client, &handle, &accounts).await
}

#[tauri::command]
async fn spotify_user_playlists(
    runtime: State<'_, Arc<AppRuntime>>,
    token: Option<String>,
) -> Result<Vec<ImportedPlaylist>, String> {
    let saved = runtime.store.get().accounts.spotify_token;
    let tok = token.unwrap_or(saved);
    providers::spotify::fetch_user_playlists(&runtime.client, &tok).await
}

#[tauri::command]
async fn fetch_lyrics(
    runtime: State<'_, Arc<AppRuntime>>,
    title: String,
    artist: String,
    album: Option<String>,
    duration_ms: Option<u64>,
) -> Result<LyricsData, String> {
    lyrics::fetch_lyrics(&runtime.client, &title, &artist, album.as_deref(), duration_ms).await
}

#[tauri::command]
async fn check_providers_health(
    runtime: State<'_, Arc<AppRuntime>>,
) -> Result<Vec<ProviderHealth>, String> {
    let accounts = runtime.store.get().accounts;
    Ok(providers::check_providers_health(&runtime.client, &accounts).await)
}

#[tauri::command]
async fn statsfm_charts(
    runtime: State<'_, Arc<AppRuntime>>,
    limit: Option<usize>,
) -> Result<Vec<Track>, String> {
    statsfm::fetch_global_charts(&runtime.client, limit.unwrap_or(30)).await
}

#[tauri::command]
async fn statsfm_dashboard(
    runtime: State<'_, Arc<AppRuntime>>,
    handle: String,
    range: Option<String>,
    token: Option<String>,
) -> Result<StatsFmDashboard, String> {
    statsfm::fetch_dashboard(
        &runtime.client,
        &handle,
        range.as_deref().unwrap_or("weeks"),
        token.as_deref(),
    )
    .await
}

#[tauri::command]
fn open_auth_window(app: tauri::AppHandle, service: String) -> Result<(), String> {
    let (label, title, target_url) = match service.as_str() {
        "statsfm" => ("auth-statsfm", "Sign in to stats.fm", "https://stats.fm/login"),
        "soundcloud" => ("auth-soundcloud", "Sign in to SoundCloud", "https://soundcloud.com/signin"),
        "youtube" => ("auth-youtube", "Sign in to YouTube Music", "https://music.youtube.com/"),
        "spotify" => ("auth-spotify", "Sign in to Spotify", "https://open.spotify.com/"),
        "audius" => ("auth-audius", "Sign in to Audius", "https://audius.co/signin"),
        "jamendo" => ("auth-jamendo", "Jamendo Developer Portal", "https://devportal.jamendo.com/"),
        _ => return Err(format!("Unknown service: {service}")),
    };

    if let Some(existing) = app.get_webview_window(label) {
        let _ = existing.set_focus();
        return Ok(());
    }
    let url = target_url
        .parse()
        .map_err(|e| format!("Invalid URL: {e}"))?;
    tauri::WebviewWindowBuilder::new(&app, label, tauri::WebviewUrl::External(url))
        .title(title)
        .inner_size(560.0, 760.0)
        .center()
        .build()
        .map_err(|e| format!("Could not open {title} window: {e}"))?;
    Ok(())
}

#[tauri::command]
fn open_statsfm_auth_window(app: tauri::AppHandle) -> Result<(), String> {
    open_auth_window(app, "statsfm".into())
}

#[cfg(target_os = "windows")]
fn apply_rounded_corners(window: &tauri::WebviewWindow) {
    use windows_sys::Win32::Graphics::Dwm::DwmSetWindowAttribute;
    const DWMWA_WINDOW_CORNER_PREFERENCE: u32 = 33;
    const DWMWCP_ROUND: u32 = 2;
    if let Ok(hwnd) = window.hwnd() {
        unsafe {
            DwmSetWindowAttribute(
                hwnd.0 as _,
                DWMWA_WINDOW_CORNER_PREFERENCE,
                &DWMWCP_ROUND as *const u32 as *const _,
                std::mem::size_of::<u32>() as u32,
            );
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let runtime = Arc::new(AppRuntime::new());
    let runtime_setup = runtime.clone();

    tauri::Builder::default()
        .manage(runtime)
        .setup(move |app| {
            let rt = runtime_setup.clone();
            tauri::async_runtime::spawn(async move {
                let _ = rt.get_proxy().await;
            });

            if let Some(win) = app.get_webview_window("main") {
                #[cfg(target_os = "windows")]
                apply_rounded_corners(&win);
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_proxy_base_url,
            get_persisted_state,
            save_persisted_state,
            search_tracks,
            resolve_track_stream,
            find_alternate_sources,
            import_playlist_url,
            youtube_home_feed,
            youtube_up_next,
            audius_trending,
            audius_user_library,
            radio_featured,
            soundcloud_user_library,
            spotify_user_playlists,
            fetch_lyrics,
            check_providers_health,
            statsfm_charts,
            statsfm_dashboard,
            open_auth_window,
            open_statsfm_auth_window,
        ])
        .run(tauri::generate_context!())
        .expect("error while running cadence");
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{LinkedAccounts, ProviderKind, ResolvedStream, Track};
    use axum::{
        http::{header, HeaderMap, StatusCode},
        response::IntoResponse,
        routing::get,
        Router,
    };

    #[test]
    fn test_matcher_prefers_studio_over_karaoke() {
        let studio = Track {
            id: "1".into(),
            title: "Get Lucky".into(),
            artist: "Daft Punk".into(),
            album: "Random Access Memories".into(),
            duration_ms: 248_000,
            artwork_url: String::new(),
            provider: ProviderKind::Youtube,
            source_id: "x".into(),
            external_url: String::new(),
            played_at: None,
            platform: None,
        };
        let karaoke = Track {
            id: "2".into(),
            title: "Get Lucky (Karaoke Version)".into(),
            artist: "Karaoke Band".into(),
            album: String::new(),
            duration_ms: 245_000,
            artwork_url: String::new(),
            provider: ProviderKind::Youtube,
            source_id: "y".into(),
            external_url: String::new(),
            played_at: None,
            platform: None,
        };

        let s1 = providers::score_candidate("Get Lucky", "Daft Punk", 248_000, &studio);
        let s2 = providers::score_candidate("Get Lucky", "Daft Punk", 248_000, &karaoke);
        assert!(s1 > s2 + 50, "Expected studio ({s1}) >> karaoke ({s2})");
    }

    #[test]
    fn test_jiosaavn_des_ecb_decrypt() {
        use base64::{engine::general_purpose::STANDARD, Engine};
        use cipher::{block_padding::Pkcs7, BlockEncryptMut, KeyInit};
        let sample = "https://aac.saavncdn.com/123/test_96.mp4";
        let mut buf = [0u8; 64];
        let msg_len = sample.len();
        buf[..msg_len].copy_from_slice(sample.as_bytes());
        let enc = ecb::Encryptor::<des::Des>::new_from_slice(b"38346591")
            .unwrap()
            .encrypt_padded_mut::<Pkcs7>(&mut buf, msg_len)
            .unwrap();
        let b64 = STANDARD.encode(enc);
        let out = providers::jiosaavn::decrypt_media_url(&b64).unwrap();
        assert_eq!(out, "https://aac.saavncdn.com/123/test_320.mp4");
    }

    #[tokio::test]
    async fn test_statsfm_live_and_charts() {
        let client = Client::new();
        let charts = statsfm::fetch_global_charts(&client, 5).await.unwrap();
        assert!(!charts.is_empty(), "Expected live stats.fm charts");

        let dash = statsfm::fetch_dashboard(&client, "https://stats.fm/user/sjoerd", "weeks", None)
            .await
            .unwrap();
        assert_eq!(dash.profile.custom_id.to_lowercase(), "sjoerd");
        assert!(!dash.top_tracks.is_empty() || !dash.recent.is_empty());
    }

    #[tokio::test]
    async fn test_youtube_open_range_and_cascade_live() {
        let client = Client::new();
        let accounts = LinkedAccounts::default();
        let cache = providers::new_stream_cache();

        // Test resolving a stats.fm metadata-only track (SWIM by BTS) end-to-end with OPEN Range: bytes=0-!
        let swim = Track {
            id: "sfm-test-swim".into(),
            title: "SWIM".into(),
            artist: "BTS".into(),
            album: "ARIRANG".into(),
            duration_ms: 159_000,
            artwork_url: String::new(),
            provider: ProviderKind::StatsFm,
            source_id: "0".into(),
            external_url: String::new(),
            played_at: None,
            platform: None,
        };
        let stream = providers::resolve_track_stream(&client, &swim, &cache, &accounts, true, None)
            .await
            .unwrap();
        assert!(stream.url.starts_with("http"));

        let proxy = StreamProxyHandle::start(client.clone()).await.unwrap();
        let proxied = proxy.register_stream(stream).await;
        let resp = client
            .get(&proxied)
            .header(reqwest::header::RANGE, "bytes=0-")
            .send()
            .await
            .unwrap();
        let code = resp.status().as_u16();
        assert!(
            code == 200 || code == 206,
            "Open Range bytes=0- MUST succeed (200/206) for Chromium <audio>, got {code}"
        );
        assert_eq!(
            resp.headers()
                .get("access-control-allow-origin")
                .and_then(|v| v.to_str().ok()),
            Some("*")
        );

        // Test YouTube Music Home Feed + Up Next Auto-Radio
        let home = providers::youtube::fetch_home_feed(&client).await.unwrap();
        assert!(!home.shelves.is_empty(), "Expected YouTube Music home shelves");
        let up_next = providers::youtube::fetch_up_next(&client, "qZTVU04UOO4", 8)
            .await
            .unwrap();
        assert!(!up_next.is_empty(), "Expected YouTube Music Up Next related tracks");
    }

    #[tokio::test]
    async fn test_soundcloud_hls_proxy_and_user_library_live() {
        let client = Client::new();
        let accounts = LinkedAccounts::default();
        let results = providers::soundcloud::search(&client, "HOME Resonance", 5, &accounts)
            .await
            .unwrap();
        assert!(!results.is_empty(), "SoundCloud search returned tracks");

        let stream =
            providers::soundcloud::resolve_audio_stream(&client, &results[0].source_id, &accounts)
                .await
                .unwrap();
        let proxy = StreamProxyHandle::start(client.clone()).await.unwrap();
        let proxied = proxy.register_stream(stream.clone()).await;

        let resp = client.get(&proxied).send().await.unwrap();
        assert_eq!(resp.status().as_u16(), 200);
        if stream.is_hls {
            let m3u = resp.text().await.unwrap();
            assert!(m3u.contains("#EXTM3U"));
            assert!(m3u.contains("/hls-seg/"), "HLS segments should be rewritten through local CORS proxy");
            let first_seg = m3u.lines().find(|l| l.starts_with("http://127.0.0.1")).unwrap();
            let seg_resp = client.get(first_seg).send().await.unwrap();
            assert_eq!(seg_resp.status().as_u16(), 200);
            let seg_bytes = seg_resp.bytes().await.unwrap();
            assert!(seg_bytes.len() > 2048, "Expected real SoundCloud audio segment bytes");
        }

        // Verify SoundCloud user library linking
        let lib = providers::soundcloud::fetch_user_library(&client, "monstercat", &accounts)
            .await
            .unwrap();
        assert!(!lib.username.is_empty());
        assert!(!lib.tracks.is_empty() || !lib.likes.is_empty());
    }

    #[tokio::test]
    async fn test_spotify_import_and_lyrics_live() {
        let client = Client::new();
        let accounts = LinkedAccounts::default();

        let pl = providers::import_playlist_url(
            &client,
            "https://open.spotify.com/album/4m2880jivSbbyEGAKfITCa",
            &accounts,
        )
        .await
        .unwrap();
        assert_eq!(pl.source, "Spotify");
        assert!(pl.tracks.len() >= 10, "Expected Random Access Memories tracks, got {}", pl.tracks.len());

        let lyr = lyrics::fetch_lyrics(&client, "Get Lucky", "Daft Punk", None, None)
            .await
            .unwrap();
        assert!(lyr.synced_lyrics.is_some() || lyr.plain_lyrics.is_some());

        let stations = providers::radiobrowser::fetch_featured_stations(&client, 5)
            .await
            .unwrap();
        assert!(!stations.is_empty(), "Expected live Radio-Browser stations");
    }

    #[tokio::test]
    async fn test_proxy_range_206_and_cors() {
        let mock_app = Router::new().route(
            "/audio",
            get(|headers: HeaderMap| async move {
                let data = b"0123456789ABCDEF";
                let range = headers
                    .get(header::RANGE)
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("");
                if range == "bytes=0-3" {
                    (
                        StatusCode::PARTIAL_CONTENT,
                        [
                            (header::CONTENT_TYPE, "audio/mpeg"),
                            (header::CONTENT_RANGE, "bytes 0-3/16"),
                            (header::CONTENT_LENGTH, "4"),
                        ],
                        data[0..4].to_vec(),
                    )
                        .into_response()
                } else {
                    (StatusCode::OK, data.to_vec()).into_response()
                }
            }),
        );

        let mock_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mock_port = mock_listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let _ = axum::serve(mock_listener, mock_app).await;
        });

        let client = Client::new();
        let proxy = StreamProxyHandle::start(client.clone()).await.unwrap();
        let proxy_url = proxy
            .register_stream(ResolvedStream {
                url: format!("http://127.0.0.1:{mock_port}/audio"),
                mime_type: "audio/mpeg".into(),
                bitrate: 320_000,
                is_hls: false,
                quality_label: "Audius · MP3 320k".into(),
                user_agent: "CadenceTest/1.0".into(),
                referer: None,
                auth_header: None,
                provider: ProviderKind::Audius,
                cached_at_epoch: 0,
            })
            .await;

        let res = client
            .get(&proxy_url)
            .header(reqwest::header::RANGE, "bytes=0-3")
            .send()
            .await
            .unwrap();

        assert_eq!(res.status().as_u16(), 206);
        assert_eq!(
            res.headers()
                .get("access-control-allow-origin")
                .and_then(|v| v.to_str().ok()),
            Some("*")
        );
        let bytes = res.bytes().await.unwrap();
        assert_eq!(&bytes[..], b"0123");

        let opt = client
            .request(reqwest::Method::OPTIONS, &proxy_url)
            .header(reqwest::header::ORIGIN, "http://tauri.localhost")
            .header(reqwest::header::ACCESS_CONTROL_REQUEST_METHOD, "GET")
            .header(reqwest::header::ACCESS_CONTROL_REQUEST_HEADERS, "range")
            .send()
            .await
            .unwrap();
        assert_eq!(opt.status().as_u16(), 204);
        assert_eq!(
            opt.headers()
                .get("access-control-allow-origin")
                .and_then(|v| v.to_str().ok()),
            Some("*")
        );

        let head = client.head(&proxy_url).send().await.unwrap();
        assert_eq!(head.status().as_u16(), 200);
    }
}
