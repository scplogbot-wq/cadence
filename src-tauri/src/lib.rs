pub mod account_crypto;
pub mod account_sync;
pub mod chords;
pub mod listenbrainz;
pub mod lyrics;
pub mod models;
pub mod plugins;
pub mod providers;
pub mod statsfm;
pub mod store;
pub mod stream_proxy;
pub mod win_loopback_fft;

use reqwest::Client;
use std::sync::{
    atomic::{AtomicBool, AtomicU64, Ordering},
    Arc,
};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{Emitter, Manager, State, WindowEvent};
use tokio::sync::OnceCell;

static ALLOW_EXIT: AtomicBool = AtomicBool::new(false);
#[cfg(target_os = "windows")]
static TRIM_GENERATION: AtomicU64 = AtomicU64::new(0);
#[cfg(target_os = "windows")]
static WEBVIEW_SUSPENDED: AtomicBool = AtomicBool::new(false);
#[cfg(target_os = "windows")]
static WEBVIEW_LOW_MEM: AtomicBool = AtomicBool::new(false);
#[cfg(target_os = "windows")]
static MEMORY_PRIORITY_LOWERED: AtomicBool = AtomicBool::new(false);

use crate::account_sync::{AccountManager, SyncMode};
use crate::models::{
    AccountAuthResponse, AccountStatus, AudiusLibrary, ChordChartData, ImportedPlaylist,
    LyricsData, PersistedState, PlaybackStream, ProcessMemoryEntry, ProviderHealth, ProviderKind,
    ResolvedStream, RuntimeMemoryStats, SoundCloudLibrary, StatsFmDashboard, SyncResult,
    SyncServerHealth, Track, YouTubeHomeFeed,
};
use crate::plugins::{
    InstalledPluginRecord, OfficialCatalogResponse, PluginHttpRequest, PluginHttpResponse,
    PluginManager, PluginManifest,
};
use crate::providers::{new_stream_cache, StreamCache};
use crate::store::Store;
use crate::stream_proxy::StreamProxyHandle;
use crate::win_loopback_fft::WinLoopbackFftController;

#[cfg(target_os = "windows")]
const WEBVIEW_ARGS_LEAN_GPU: &str = r#"--enable-features=NetworkServiceInProcess --disable-features=msWebOOUI,msPdfOOUI,msEdgeShoppingAssistant,msEdgeCollections,msEdgeWorkspaces,msEdgeSidebarV2,msEdgeDiscover,msEdgeMiniMenu,InterestFeedContentSuggestions,PasswordManager,Translate,MediaRouter,OptimizationHints,AutofillServerCommunication,BackForwardCache,Prerender2,SpareRendererForSitePerProcess,OptimizationGuideModelDownloading,OptimizationGuideOnDeviceModel,AudioServiceOutOfProcess,MetricsReporting,WebRtcHideLocalIpsWithMdns,Spellcheck,CanvasOopRasterization --disable-breakpad --disable-crash-reporter --renderer-process-limit=1 --disable-gpu-shader-disk-cache --disable-background-networking --disable-component-update --disable-domain-reliability --disable-sync --disable-extensions --disable-speech-api --disable-notifications --disable-logging --no-pings --disable-default-apps --disable-spell-checking --disable-metrics --disable-metrics-reporting --disable-hang-monitor --disk-cache-size=4194304 --media-cache-size=67108864 --js-flags="--max-old-space-size=96 --max-semi-space-size=2 --optimize-for-size --memory-reducer""#;

#[cfg(target_os = "windows")]
fn webview_browser_args() -> String {
    WEBVIEW_ARGS_LEAN_GPU.to_string()
}

pub struct AppRuntime {
    pub client: Client,
    pub stream_client: Client,
    pub store: Store,
    pub accounts: AccountManager,
    pub plugins: Arc<PluginManager>,
    pub loopback_fft: WinLoopbackFftController,
    pub cache: StreamCache,
    pub proxy: OnceCell<StreamProxyHandle>,
    pub is_paused: AtomicBool,
}

impl AppRuntime {
    fn new() -> Self {
        let client = Client::builder()
            .connect_timeout(std::time::Duration::from_secs(20))
            .read_timeout(std::time::Duration::from_secs(25))
            .redirect(stream_proxy::build_public_redirect_policy(8))
            .tcp_nodelay(true)
            .tcp_keepalive(std::time::Duration::from_secs(30))
            .http2_keep_alive_interval(Some(std::time::Duration::from_secs(20)))
            .http2_keep_alive_while_idle(true)
            .pool_max_idle_per_host(6)
            .pool_idle_timeout(std::time::Duration::from_secs(120))
            .build()
            .expect("API HTTP client init");
        // Dedicated proxy & media-probe client without short read_timeout so paused streams survive >20s pause.
        // On Windows, force HTTP/1.1 on media connections to avoid SChannel HTTP/2 RST_STREAM mid-song drops.
        let mut stream_builder = Client::builder()
            .connect_timeout(std::time::Duration::from_secs(20))
            .redirect(stream_proxy::build_public_redirect_policy(8))
            .tcp_nodelay(true)
            .tcp_keepalive(std::time::Duration::from_secs(30))
            .pool_max_idle_per_host(6)
            .pool_idle_timeout(std::time::Duration::from_secs(90));
        #[cfg(target_os = "windows")]
        {
            stream_builder = stream_builder.http1_only();
        }
        #[cfg(not(target_os = "windows"))]
        {
            stream_builder = stream_builder
                .http2_keep_alive_interval(Some(std::time::Duration::from_secs(20)))
                .http2_keep_alive_while_idle(true);
        }
        let stream_client = stream_builder.build().expect("Stream HTTP client init");
        let store = Store::open();
        let accounts = AccountManager::open(store.dir().to_path_buf());
        let plugins = Arc::new(PluginManager::open(store.dir().to_path_buf()));
        if accounts.is_signed_in() {
            let guest_snapshot = store.get();
            store.set_active_in_memory(accounts.hydrate_initial_state(&guest_snapshot));
        }
        Self {
            client,
            stream_client,
            store,
            accounts,
            plugins,
            loopback_fft: WinLoopbackFftController::new(),
            cache: new_stream_cache(),
            proxy: OnceCell::new(),
            is_paused: AtomicBool::new(true),
        }
    }

    async fn get_proxy(&self) -> Result<&StreamProxyHandle, String> {
        let proxy = self
            .proxy
            .get_or_try_init(|| StreamProxyHandle::start(self.stream_client.clone()))
            .await?;
        proxy.set_plugin_manager(Arc::clone(&self.plugins)).await;
        proxy
            .set_allowed_plugin_hosts(self.plugins.collect_allowed_stream_hosts())
            .await;
        Ok(proxy)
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
async fn save_persisted_state(
    runtime: State<'_, Arc<AppRuntime>>,
    mut state: PersistedState,
) -> Result<(), String> {
    if state
        .appearance
        .performance_mode
        .eq_ignore_ascii_case("feather")
    {
        state.appearance.performance_mode = "balanced".into();
    }
    let rt = Arc::clone(&*runtime);
    if rt.accounts.is_signed_in() {
        let seq = rt.store.next_save_seq();
        tokio::task::spawn_blocking(move || {
            rt.store.save_device_local_fields(&state)?;
            let _ = rt.accounts.record_signed_in_save_with_seq(seq, &state)?;
            Ok::<(), String>(())
        })
        .await
        .map_err(|e| format!("Encrypted vault save task failed: {e}"))?
    } else {
        let seq = rt.store.next_save_seq();
        tokio::task::spawn_blocking(move || rt.store.save_with_seq(seq, state))
            .await
            .map_err(|e| format!("State save task failed: {e}"))?
    }
}

#[tauri::command]
fn get_account_status(runtime: State<'_, Arc<AppRuntime>>) -> AccountStatus {
    runtime.accounts.status()
}

#[tauri::command]
fn get_sync_server_url(runtime: State<'_, Arc<AppRuntime>>) -> String {
    runtime.accounts.get_sync_server_url()
}

#[tauri::command]
fn set_sync_server_url(
    runtime: State<'_, Arc<AppRuntime>>,
    url: String,
) -> Result<AccountStatus, String> {
    runtime.accounts.set_sync_server_url(&url)?;
    Ok(runtime.accounts.status())
}

#[tauri::command]
fn set_sync_config(
    runtime: State<'_, Arc<AppRuntime>>,
    mode: String,
    custom_url: Option<String>,
) -> Result<AccountStatus, String> {
    let parsed = SyncMode::parse(&mode)?;
    runtime
        .accounts
        .set_sync_config(parsed, custom_url.as_deref())
}

#[tauri::command]
async fn check_sync_server_health(
    runtime: State<'_, Arc<AppRuntime>>,
    url: Option<String>,
) -> Result<SyncServerHealth, String> {
    Ok(runtime
        .accounts
        .check_sync_health(&runtime.client, url.as_deref())
        .await)
}

#[tauri::command]
async fn connect_account_sync(
    runtime: State<'_, Arc<AppRuntime>>,
    password: String,
) -> Result<AccountAuthResponse, String> {
    let cur = runtime.store.get();
    let res = runtime
        .accounts
        .connect_active_account_to_sync(&runtime.client, &password, &cur)
        .await?;
    runtime.store.set_active_in_memory(res.state.clone());
    Ok(res)
}

#[tauri::command]
async fn register_account(
    runtime: State<'_, Arc<AppRuntime>>,
    username: String,
    password: String,
    include_guest_data: bool,
    remember_device: bool,
    sync_mode: Option<String>,
    sync_server_url: Option<String>,
) -> Result<AccountAuthResponse, String> {
    let guest_state = runtime.store.read_guest_from_disk();
    let res = runtime
        .accounts
        .register(
            &runtime.client,
            &username,
            &password,
            &guest_state,
            include_guest_data,
            remember_device,
            sync_mode.as_deref(),
            sync_server_url.as_deref(),
        )
        .await?;
    runtime.store.set_active_in_memory(res.state.clone());
    Ok(res)
}

#[tauri::command]
async fn sign_in_account(
    runtime: State<'_, Arc<AppRuntime>>,
    username: String,
    password: String,
    merge_guest_data: bool,
    remember_device: bool,
    sync_mode: Option<String>,
    sync_server_url: Option<String>,
) -> Result<AccountAuthResponse, String> {
    let guest_state = runtime.store.read_guest_from_disk();
    let res = runtime
        .accounts
        .sign_in(
            &runtime.client,
            &username,
            &password,
            &guest_state,
            merge_guest_data,
            remember_device,
            sync_mode.as_deref(),
            sync_server_url.as_deref(),
        )
        .await?;
    runtime.store.set_active_in_memory(res.state.clone());
    Ok(res)
}

#[tauri::command]
async fn sign_out_account(
    runtime: State<'_, Arc<AppRuntime>>,
) -> Result<AccountAuthResponse, String> {
    let guest_state = runtime.store.read_guest_from_disk();
    let res = runtime.accounts.sign_out(&runtime.client, guest_state).await?;
    runtime.store.set_active_in_memory(res.state.clone());
    Ok(res)
}

#[tauri::command]
async fn sync_account_now(runtime: State<'_, Arc<AppRuntime>>) -> Result<SyncResult, String> {
    let cur = runtime.store.get();
    let res = runtime.accounts.sync_now(&runtime.client, &cur).await?;
    if let Some(ref next_state) = res.state {
        runtime.store.set_active_in_memory(next_state.clone());
    }
    Ok(res)
}

#[tauri::command]
async fn change_account_password(
    runtime: State<'_, Arc<AppRuntime>>,
    current_password: String,
    new_password: String,
) -> Result<AccountStatus, String> {
    runtime
        .accounts
        .change_password(&runtime.client, &current_password, &new_password)
        .await
}

#[tauri::command]
async fn delete_account(
    runtime: State<'_, Arc<AppRuntime>>,
    password: String,
) -> Result<AccountAuthResponse, String> {
    let guest_state = runtime.store.read_guest_from_disk();
    let res = runtime
        .accounts
        .delete_account(&runtime.client, &password, guest_state)
        .await?;
    runtime.store.set_active_in_memory(res.state.clone());
    Ok(res)
}

fn sanitize_short_text(raw: &str, max_chars: usize) -> String {
    raw.chars()
        .filter(|c| !c.is_control() || *c == ' ')
        .take(max_chars)
        .collect::<String>()
        .trim()
        .to_string()
}

fn validate_plugin_stream_mime(raw: Option<String>) -> Result<String, String> {
    let candidate = raw.unwrap_or_else(|| "audio/mpeg".into());
    let base = candidate
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let allowed = matches!(
        base.as_str(),
        "audio/mpeg"
            | "audio/mp4"
            | "audio/aac"
            | "audio/ogg"
            | "audio/flac"
            | "audio/wav"
            | "audio/webm"
            | "audio/opus"
            | "application/vnd.apple.mpegurl"
            | "application/x-mpegurl"
    );
    if !allowed {
        return Err(format!("Unsupported plugin stream MIME type: '{base}'"));
    }
    Ok(base)
}

#[tauri::command]
async fn search_tracks(
    app: tauri::AppHandle,
    runtime: State<'_, Arc<AppRuntime>>,
    query: String,
    provider_filter: Option<String>,
    search_id: Option<u64>,
) -> Result<Vec<Track>, String> {
    let query = sanitize_short_text(&query, 200);
    if query.is_empty() {
        return Ok(Vec::new());
    }
    if provider_filter
        .as_deref()
        .map(|p| p.eq_ignore_ascii_case("local"))
        .unwrap_or(false)
    {
        let rt = Arc::clone(&*runtime);
        let q = query.clone();
        return tokio::task::spawn_blocking(move || rt.plugins.scan_local_library(Some(&q)))
            .await
            .map_err(|e| format!("Local library scan failed: {e}"))?;
    }
    let accounts = runtime.store.get_accounts();
    let mut results = providers::search_streaming(
        &runtime.client,
        &query,
        provider_filter.as_deref(),
        &accounts,
        move |partial| {
            if let Some(sid) = search_id {
                let _ = app.emit(
                    "cadence://search-partial",
                    serde_json::json!({ "searchId": sid, "tracks": partial }),
                );
            }
        },
    )
    .await?;
    // Merge matching Local Music Library plugin tracks when searching "all"
    let include_local = provider_filter
        .as_deref()
        .map(|f| f.is_empty() || f.eq_ignore_ascii_case("all"))
        .unwrap_or(true);
    if include_local {
        let rt = Arc::clone(&*runtime);
        let q = query.clone();
        if let Ok(Ok(local_hits)) =
            tokio::task::spawn_blocking(move || rt.plugins.scan_local_library(Some(&q))).await
        {
            if !local_hits.is_empty() {
                let mut merged = local_hits.into_iter().take(12).collect::<Vec<_>>();
                merged.extend(results);
                results = merged;
            }
        }
    }
    Ok(results)
}

#[tauri::command]
async fn resolve_track_stream(
    runtime: State<'_, Arc<AppRuntime>>,
    track: Track,
    force_refresh: Option<bool>,
    preferred_provider: Option<String>,
) -> Result<PlaybackStream, String> {
    if track.provider == ProviderKind::Local {
        let rt = Arc::clone(&*runtime);
        let src_id = track.source_id.clone();
        let resolved = tokio::task::spawn_blocking(move || rt.plugins.resolve_local_track(&src_id))
            .await
            .map_err(|e| format!("Local track resolve failed: {e}"))??;
        let proxy = runtime.get_proxy().await?;
        let proxy_url = proxy.register_stream(resolved.clone()).await;
        runtime.is_paused.store(false, Ordering::Relaxed);
        return Ok(PlaybackStream {
            proxy_url,
            mime_type: resolved.mime_type,
            bitrate: resolved.bitrate,
            is_hls: false,
            is_embed: false,
            quality_label: resolved.quality_label,
            resolved_provider: ProviderKind::Local,
            title: track.title,
            artist: track.artist,
        });
    }
    let gen = providers::next_play_generation();
    let accounts = runtime.store.get_accounts();
    let mut resolved = providers::resolve_track_stream_with_gen(
        &runtime.client,
        &runtime.stream_client,
        &track,
        &runtime.cache,
        &accounts,
        force_refresh.unwrap_or(false),
        preferred_provider.as_deref(),
        Some(gen),
    )
    .await?;
    let is_embed = resolved.youtube_embed_id().is_some();
    let warmed = resolved.warmed_head.take();
    let proxy = runtime.get_proxy().await?;
    if !is_embed {
        if let Some(head) = warmed {
            proxy.seed_warmed_head(head).await;
        }
    }
    let proxy_url = proxy.register_stream(resolved.clone()).await;
    runtime.is_paused.store(false, Ordering::Relaxed);

    Ok(PlaybackStream {
        proxy_url,
        mime_type: resolved.mime_type,
        bitrate: resolved.bitrate,
        is_hls: resolved.is_hls,
        is_embed,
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
    let accounts = runtime.store.get_accounts();
    providers::find_alternate_sources(&runtime.client, &track, &accounts).await
}

#[tauri::command]
async fn import_playlist_url(
    runtime: State<'_, Arc<AppRuntime>>,
    url: String,
) -> Result<ImportedPlaylist, String> {
    let clean_url = sanitize_short_text(&url, 2048);
    stream_proxy::validate_public_http_url(&clean_url)?;
    let accounts = runtime.store.get_accounts();
    providers::import_playlist_url(&runtime.client, &clean_url, &accounts).await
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
    let accounts = runtime.store.get_accounts();
    providers::soundcloud::fetch_user_library(&runtime.client, &handle, &accounts).await
}

#[tauri::command]
async fn spotify_user_playlists(
    runtime: State<'_, Arc<AppRuntime>>,
    token: Option<String>,
) -> Result<Vec<ImportedPlaylist>, String> {
    let tok = token.unwrap_or_else(|| runtime.store.get_spotify_token());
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
async fn fetch_chords(
    runtime: State<'_, Arc<AppRuntime>>,
    title: String,
    artist: String,
    preferred_url: Option<String>,
    query_override: Option<String>,
) -> Result<ChordChartData, String> {
    chords::fetch_chords(
        &runtime.client,
        &title,
        &artist,
        preferred_url.as_deref(),
        query_override.as_deref(),
    )
    .await
}

#[tauri::command]
async fn check_providers_health(
    runtime: State<'_, Arc<AppRuntime>>,
) -> Result<Vec<ProviderHealth>, String> {
    let accounts = runtime.store.get_accounts();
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
    let clean_handle = sanitize_short_text(&handle, 100);
    if clean_handle.is_empty() {
        return Err("Enter a stats.fm username first.".into());
    }
    let clean_token = token.map(|t| sanitize_short_text(&t, 4096));
    statsfm::fetch_dashboard(
        &runtime.client,
        &clean_handle,
        range.as_deref().unwrap_or("weeks"),
        clean_token.as_deref(),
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
        let _ = existing.unminimize();
        let _ = existing.show();
        let _ = existing.set_focus();
        return Ok(());
    }
    let url = target_url
        .parse()
        .map_err(|e| format!("Invalid URL: {e}"))?;
    let builder = tauri::WebviewWindowBuilder::new(&app, label, tauri::WebviewUrl::External(url))
        .title(title)
        .inner_size(560.0, 760.0)
        .on_navigation(|nav_url| {
            nav_url.scheme() == "https" || nav_url.as_str() == "about:blank"
        })
        .center();
    #[cfg(target_os = "windows")]
    let builder = builder.additional_browser_args(&webview_browser_args());
    let win = builder
        .build()
        .map_err(|e| format!("Could not open {title} window: {e}"))?;
    #[cfg(all(target_os = "windows", not(debug_assertions)))]
    harden_webview_release_settings(&win, false);
    let _ = win;
    Ok(())
}

#[tauri::command]
async fn prefetch_track_stream(
    runtime: State<'_, Arc<AppRuntime>>,
    track: Track,
) -> Result<bool, String> {
    let accounts = runtime.store.get_accounts();
    let mut resolved = providers::resolve_track_stream_prefetch(
        &runtime.client,
        &runtime.stream_client,
        &track,
        &runtime.cache,
        &accounts,
    )
    .await?;
    if !resolved.is_hls && resolved.youtube_embed_id().is_none() {
        if let Ok(proxy) = runtime.get_proxy().await {
            if let Some(head) = resolved.warmed_head.take() {
                proxy.seed_warmed_head(head).await;
            } else {
                let _ = proxy.warm_stream_head(&resolved).await;
            }
        }
    }
    Ok(true)
}

#[tauri::command]
fn open_statsfm_auth_window(app: tauri::AppHandle) -> Result<(), String> {
    open_auth_window(app, "statsfm".into())
}

#[cfg(target_os = "windows")]
fn cancel_pending_trim() {
    TRIM_GENERATION.fetch_add(1, Ordering::SeqCst);
}

#[cfg(target_os = "windows")]
fn set_webview_memory_level(app: &tauri::AppHandle, low: bool) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2_19, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW,
        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
    };
    use windows_core::Interface;

    let prev = WEBVIEW_LOW_MEM.swap(low, Ordering::SeqCst);
    if !low && !prev {
        return;
    }

    if let Some(win) = app.get_webview_window("main") {
        let level = if low {
            COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW
        } else {
            COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL
        };
        let _ = win.with_webview(move |wv| unsafe {
            if let Ok(core) = wv.controller().CoreWebView2() {
                if let Ok(wv19) = core.cast::<ICoreWebView2_19>() {
                    let _ = wv19.SetMemoryUsageTargetLevel(level);
                }
            }
        });
    }
}

#[cfg(target_os = "windows")]
fn set_webview_suspended(app: &tauri::AppHandle, suspend: bool) {
    use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2_3;
    use webview2_com::TrySuspendCompletedHandler;
    use windows_core::Interface;

    if !suspend && !WEBVIEW_SUSPENDED.swap(false, Ordering::SeqCst) {
        return;
    }

    if let Some(win) = app.get_webview_window("main") {
        let gen = TRIM_GENERATION.load(Ordering::SeqCst);
        let _ = win.with_webview(move |wv| unsafe {
            if let Ok(core) = wv.controller().CoreWebView2() {
                if let Ok(wv3) = core.cast::<ICoreWebView2_3>() {
                    if suspend {
                        if !WEBVIEW_SUSPENDED.load(Ordering::SeqCst) {
                            let wv3_cb = wv3.clone();
                            let handler = TrySuspendCompletedHandler::create(Box::new(
                                move |hr, is_successful| {
                                    if hr.is_ok() && is_successful {
                                        if TRIM_GENERATION.load(Ordering::SeqCst) != gen {
                                            WEBVIEW_SUSPENDED.store(false, Ordering::SeqCst);
                                            let _ = wv3_cb.Resume();
                                        } else {
                                            WEBVIEW_SUSPENDED.store(true, Ordering::SeqCst);
                                        }
                                    } else {
                                        WEBVIEW_SUSPENDED.store(false, Ordering::SeqCst);
                                    }
                                    Ok(())
                                },
                            ));
                            if wv3.TrySuspend(&handler).is_err() {
                                WEBVIEW_SUSPENDED.store(false, Ordering::SeqCst);
                            }
                        }
                    } else {
                        WEBVIEW_SUSPENDED.store(false, Ordering::SeqCst);
                        let _ = wv3.Resume();
                    }
                }
            }
        });
    }
}

#[cfg(target_os = "windows")]
async fn query_webview_process_infos(app: &tauri::AppHandle) -> Vec<(u32, String)> {
    use tokio::sync::oneshot;
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2Environment8, ICoreWebView2_2, COREWEBVIEW2_PROCESS_KIND,
        COREWEBVIEW2_PROCESS_KIND_BROWSER, COREWEBVIEW2_PROCESS_KIND_GPU,
        COREWEBVIEW2_PROCESS_KIND_PPAPI_BROKER, COREWEBVIEW2_PROCESS_KIND_PPAPI_PLUGIN,
        COREWEBVIEW2_PROCESS_KIND_RENDERER, COREWEBVIEW2_PROCESS_KIND_SANDBOX_HELPER,
        COREWEBVIEW2_PROCESS_KIND_UTILITY,
    };
    use windows_core::Interface;

    let Some(win) = app.get_webview_window("main") else {
        return Vec::new();
    };
    let (tx, rx) = oneshot::channel::<Vec<(u32, String)>>();
    let dispatched = win.with_webview(move |wv| unsafe {
        let mut out = Vec::new();
        if let Ok(core) = wv.controller().CoreWebView2() {
            if let Ok(wv2) = core.cast::<ICoreWebView2_2>() {
                if let Ok(env) = wv2.Environment() {
                    if let Ok(env8) = env.cast::<ICoreWebView2Environment8>() {
                        if let Ok(list) = env8.GetProcessInfos() {
                            let mut count = 0u32;
                            if list.Count(&mut count).is_ok() {
                                for idx in 0..count {
                                    if let Ok(info) = list.GetValueAtIndex(idx) {
                                        let mut pid = 0i32;
                                        let mut kind = COREWEBVIEW2_PROCESS_KIND(0);
                                        if info.ProcessId(&mut pid).is_ok() && pid > 0 {
                                            let _ = info.Kind(&mut kind);
                                            let label = match kind {
                                                COREWEBVIEW2_PROCESS_KIND_BROWSER => "WebView2 Browser",
                                                COREWEBVIEW2_PROCESS_KIND_RENDERER => "WebView2 Renderer",
                                                COREWEBVIEW2_PROCESS_KIND_GPU => "WebView2 GPU",
                                                COREWEBVIEW2_PROCESS_KIND_UTILITY => "WebView2 Utility",
                                                COREWEBVIEW2_PROCESS_KIND_SANDBOX_HELPER => "WebView2 Helper",
                                                COREWEBVIEW2_PROCESS_KIND_PPAPI_PLUGIN => "WebView2 Plugin",
                                                COREWEBVIEW2_PROCESS_KIND_PPAPI_BROKER => "WebView2 Broker",
                                                _ => "WebView2",
                                            };
                                            out.push((pid as u32, label.to_string()));
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        let _ = tx.send(out);
    });
    if dispatched.is_err() {
        return Vec::new();
    }
    tokio::time::timeout(std::time::Duration::from_millis(450), rx)
        .await
        .ok()
        .and_then(|r| r.ok())
        .unwrap_or_default()
}

#[cfg(target_os = "windows")]
fn collect_child_pids(root_pid: u32) -> Vec<u32> {
    use std::collections::{HashSet, VecDeque};
    use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };

    let mut out = Vec::new();
    unsafe {
        let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snap == INVALID_HANDLE_VALUE || snap.is_null() {
            return out;
        }
        let mut entry: PROCESSENTRY32W = std::mem::zeroed();
        entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        let mut pairs: Vec<(u32, u32)> = Vec::with_capacity(128);
        if Process32FirstW(snap, &mut entry) != 0 {
            loop {
                pairs.push((entry.th32ProcessID, entry.th32ParentProcessID));
                if Process32NextW(snap, &mut entry) == 0 {
                    break;
                }
            }
        }
        CloseHandle(snap);

        let mut visited = HashSet::new();
        let mut queue = VecDeque::new();
        visited.insert(root_pid);
        queue.push_back(root_pid);

        while let Some(parent) = queue.pop_front() {
            for &(pid, ppid) in &pairs {
                if ppid == parent && visited.insert(pid) {
                    queue.push_back(pid);
                    out.push(pid);
                }
            }
        }
    }
    out
}

#[cfg(target_os = "windows")]
fn query_pid_memory_bytes(pid: u32) -> Option<(u64, u64)> {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::ProcessStatus::{
        K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS, PROCESS_MEMORY_COUNTERS_EX2,
    };
    use windows_sys::Win32::System::Threading::{
        GetCurrentProcess, GetCurrentProcessId, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };

    unsafe {
        let is_self = pid == GetCurrentProcessId();
        let h = if is_self {
            GetCurrentProcess()
        } else {
            OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid)
        };
        if h.is_null() {
            return None;
        }
        let mut counters: PROCESS_MEMORY_COUNTERS_EX2 = std::mem::zeroed();
        counters.cb = std::mem::size_of::<PROCESS_MEMORY_COUNTERS_EX2>() as u32;
        let ok = K32GetProcessMemoryInfo(
            h,
            &mut counters as *mut PROCESS_MEMORY_COUNTERS_EX2 as *mut PROCESS_MEMORY_COUNTERS,
            counters.cb,
        );
        if !is_self {
            CloseHandle(h);
        }
        if ok != 0 {
            let priv_ws = if counters.PrivateWorkingSetSize > 0 {
                counters.PrivateWorkingSetSize as u64
            } else {
                counters.WorkingSetSize as u64
            };
            Some((priv_ws, counters.WorkingSetSize as u64))
        } else {
            None
        }
    }
}

#[cfg(target_os = "windows")]
fn trim_process_tree_memory(extra_pids: Vec<u32>, lower_priority: bool) {
    use std::collections::HashSet;
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Memory::{GetProcessHeap, HeapCompact};
    use windows_sys::Win32::System::ProcessStatus::K32EmptyWorkingSet;
    use windows_sys::Win32::System::Threading::{
        GetCurrentProcess, GetCurrentProcessId, OpenProcess, ProcessMemoryPriority,
        SetProcessInformation, MEMORY_PRIORITY_INFORMATION, MEMORY_PRIORITY_LOW,
        PROCESS_QUERY_INFORMATION, PROCESS_SET_INFORMATION, PROCESS_SET_QUOTA,
    };

    unsafe {
        let heap = GetProcessHeap();
        if !heap.is_null() {
            HeapCompact(heap, 0);
        }
        K32EmptyWorkingSet(GetCurrentProcess());

        let root_pid = GetCurrentProcessId();
        let mut targets: HashSet<u32> = collect_child_pids(root_pid).into_iter().collect();
        for pid in extra_pids {
            if pid != root_pid {
                targets.insert(pid);
            }
        }

        let prio = MEMORY_PRIORITY_INFORMATION {
            MemoryPriority: MEMORY_PRIORITY_LOW,
        };
        let desired = PROCESS_QUERY_INFORMATION
            | PROCESS_SET_QUOTA
            | if lower_priority { PROCESS_SET_INFORMATION } else { 0 };

        for pid in targets {
            let mut h = OpenProcess(desired, 0, pid);
            if h.is_null() && lower_priority {
                h = OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_SET_QUOTA, 0, pid);
            }
            if !h.is_null() {
                if lower_priority {
                    let _ = SetProcessInformation(
                        h,
                        ProcessMemoryPriority,
                        &prio as *const MEMORY_PRIORITY_INFORMATION as *const _,
                        std::mem::size_of::<MEMORY_PRIORITY_INFORMATION>() as u32,
                    );
                }
                K32EmptyWorkingSet(h);
                CloseHandle(h);
            }
        }
        if lower_priority {
            MEMORY_PRIORITY_LOWERED.store(true, Ordering::SeqCst);
        }
    }
}

#[cfg(target_os = "windows")]
fn restore_process_tree_memory_priority(extra_pids: Vec<u32>) {
    use std::collections::HashSet;
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{
        GetCurrentProcessId, OpenProcess, ProcessMemoryPriority, SetProcessInformation,
        MEMORY_PRIORITY_INFORMATION, MEMORY_PRIORITY_NORMAL, PROCESS_SET_INFORMATION,
    };

    unsafe {
        let root_pid = GetCurrentProcessId();
        let mut targets: HashSet<u32> = collect_child_pids(root_pid).into_iter().collect();
        for pid in extra_pids {
            if pid != root_pid {
                targets.insert(pid);
            }
        }
        let prio = MEMORY_PRIORITY_INFORMATION {
            MemoryPriority: MEMORY_PRIORITY_NORMAL,
        };
        for pid in targets {
            let h = OpenProcess(PROCESS_SET_INFORMATION, 0, pid);
            if !h.is_null() {
                let _ = SetProcessInformation(
                    h,
                    ProcessMemoryPriority,
                    &prio as *const MEMORY_PRIORITY_INFORMATION as *const _,
                    std::mem::size_of::<MEMORY_PRIORITY_INFORMATION>() as u32,
                );
                CloseHandle(h);
            }
        }
    }
}

#[cfg(target_os = "windows")]
fn restore_runtime_memory_priority(app: &tauri::AppHandle) {
    if !MEMORY_PRIORITY_LOWERED.swap(false, Ordering::SeqCst) {
        return;
    }
    let app_clone = app.clone();
    tauri::async_runtime::spawn(async move {
        let extra: Vec<u32> = query_webview_process_infos(&app_clone)
            .await
            .into_iter()
            .map(|(pid, _)| pid)
            .collect();
        let _ =
            tokio::task::spawn_blocking(move || restore_process_tree_memory_priority(extra)).await;
    });
}

async fn purge_runtime_caches(runtime: &Arc<AppRuntime>) {
    providers::purge_caches(&runtime.cache).await;
    chords::purge_cache().await;
    if let Some(proxy) = runtime.proxy.get() {
        proxy.purge_caches().await;
    }
}

#[cfg(target_os = "windows")]
fn schedule_tray_memory_trim(app: tauri::AppHandle, runtime: Arc<AppRuntime>) {
    // Gentle working-set fallback if JS visibilitychange didn't already run; preserves active stream caches
    // and NEVER lowers WebView2 memory target level while audio is actively playing.
    let gen = TRIM_GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(4200)).await;
        if TRIM_GENERATION.load(Ordering::SeqCst) != gen {
            return;
        }
        let still_background = app
            .get_webview_window("main")
            .map(|w| !w.is_visible().unwrap_or(true) || w.is_minimized().unwrap_or(false))
            .unwrap_or(false);
        if !still_background {
            return;
        }
        let is_paused = runtime.is_paused.load(Ordering::Relaxed);
        if is_paused {
            set_webview_memory_level(&app, true);
            tokio::time::sleep(std::time::Duration::from_millis(400)).await;
            if TRIM_GENERATION.load(Ordering::SeqCst) != gen {
                return;
            }
        }
        let extra: Vec<u32> = query_webview_process_infos(&app)
            .await
            .into_iter()
            .map(|(pid, _)| pid)
            .collect();
        let _ =
            tokio::task::spawn_blocking(move || trim_process_tree_memory(extra, is_paused)).await;
    });
}

#[tauri::command]
async fn get_memory_stats(app: tauri::AppHandle) -> RuntimeMemoryStats {
    #[cfg(target_os = "windows")]
    {
        use std::collections::HashMap;
        use windows_sys::Win32::System::Threading::GetCurrentProcessId;

        let root_pid = unsafe { GetCurrentProcessId() };
        let wv_infos = query_webview_process_infos(&app).await;
        let stats = tokio::task::spawn_blocking(move || {
            let mut roles: HashMap<u32, String> = HashMap::new();
            roles.insert(root_pid, "Rust Core".to_string());
            for (pid, role) in wv_infos {
                roles.insert(pid, role);
            }
            for child in collect_child_pids(root_pid) {
                roles.entry(child).or_insert_with(|| "WebView2 Helper".to_string());
            }

            let mut entries = Vec::with_capacity(roles.len());
            let mut total_priv = 0u64;
            let mut total_ws = 0u64;
            let mut rust_priv = 0u64;

            for (pid, role) in roles {
                if let Some((priv_b, ws_b)) = query_pid_memory_bytes(pid) {
                    total_priv += priv_b;
                    total_ws += ws_b;
                    if pid == root_pid {
                        rust_priv = priv_b;
                    }
                    entries.push(ProcessMemoryEntry {
                        pid,
                        role,
                        private_ws_mb: (priv_b as f64 / 1_048_576.0 * 10.0).round() / 10.0,
                        working_set_mb: (ws_b as f64 / 1_048_576.0 * 10.0).round() / 10.0,
                    });
                }
            }
            entries.sort_by(|a, b| {
                b.private_ws_mb
                    .partial_cmp(&a.private_ws_mb)
                    .unwrap_or(std::cmp::Ordering::Equal)
            });
            let total_mb = (total_priv as f64 / 1_048_576.0 * 10.0).round() / 10.0;
            let total_ws_mb = (total_ws as f64 / 1_048_576.0 * 10.0).round() / 10.0;
            let rust_mb = (rust_priv as f64 / 1_048_576.0 * 10.0).round() / 10.0;
            let webview_mb = ((total_priv.saturating_sub(rust_priv)) as f64 / 1_048_576.0 * 10.0).round() / 10.0;
            RuntimeMemoryStats {
                total_private_ws_mb: total_mb,
                total_working_set_mb: total_ws_mb,
                rust_mb,
                webview_mb,
                process_count: entries.len(),
                processes: entries,
            }
        })
        .await;

        stats.unwrap_or(RuntimeMemoryStats {
            total_private_ws_mb: 0.0,
            total_working_set_mb: 0.0,
            rust_mb: 0.0,
            webview_mb: 0.0,
            process_count: 0,
            processes: Vec::new(),
        })
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = app;
        RuntimeMemoryStats {
            total_private_ws_mb: 0.0,
            total_working_set_mb: 0.0,
            rust_mb: 0.0,
            webview_mb: 0.0,
            process_count: 0,
            processes: Vec::new(),
        }
    }
}

#[tauri::command]
async fn trim_runtime_memory(
    app: tauri::AppHandle,
    runtime: State<'_, Arc<AppRuntime>>,
    hidden: bool,
    paused: Option<bool>,
    purge_caches: Option<bool>,
) -> Result<(), String> {
    if let Some(p) = paused {
        runtime.is_paused.store(p, Ordering::Relaxed);
    }
    let is_paused = paused.unwrap_or_else(|| runtime.is_paused.load(Ordering::Relaxed));
    let do_purge = purge_caches.unwrap_or(hidden);
    if do_purge {
        purge_runtime_caches(&runtime).await;
    }
    #[cfg(target_os = "windows")]
    {
        if hidden {
            let gen = TRIM_GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
            if is_paused {
                set_webview_memory_level(&app, true);
                set_webview_suspended(&app, true);
            } else {
                // Keep WebView2 NetworkService & audio buffers at NORMAL priority while playing
                set_webview_suspended(&app, false);
                set_webview_memory_level(&app, false);
            }
            tokio::time::sleep(std::time::Duration::from_millis(300)).await;
            if TRIM_GENERATION.load(Ordering::SeqCst) != gen {
                return Ok(());
            }
            let extra: Vec<u32> = query_webview_process_infos(&app)
                .await
                .into_iter()
                .map(|(pid, _)| pid)
                .collect();
            let _ = tokio::task::spawn_blocking(move || {
                trim_process_tree_memory(extra, is_paused)
            })
            .await;
        } else if do_purge {
            // Manual "Trim RAM Now" while visible: reclaim idle pages, then immediately restore NORMAL target & priority
            let gen = TRIM_GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
            set_webview_memory_level(&app, true);
            tokio::time::sleep(std::time::Duration::from_millis(250)).await;
            if TRIM_GENERATION.load(Ordering::SeqCst) != gen {
                return Ok(());
            }
            let extra: Vec<u32> = query_webview_process_infos(&app)
                .await
                .into_iter()
                .map(|(pid, _)| pid)
                .collect();
            let restore_extra = extra.clone();
            let need_restore = MEMORY_PRIORITY_LOWERED.swap(false, Ordering::SeqCst);
            let _ = tokio::task::spawn_blocking(move || {
                trim_process_tree_memory(extra, false);
                if need_restore {
                    restore_process_tree_memory_priority(restore_extra);
                }
            })
            .await;
            set_webview_memory_level(&app, false);
        } else {
            cancel_pending_trim();
            set_webview_suspended(&app, false);
            set_webview_memory_level(&app, false);
            restore_runtime_memory_priority(&app);
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (app, hidden, paused);
    }
    Ok(())
}

fn emit_tray_action(app: &tauri::AppHandle, action: &'static str) {
    #[cfg(target_os = "windows")]
    {
        cancel_pending_trim();
        set_webview_suspended(app, false);
        set_webview_memory_level(app, false);
        restore_runtime_memory_priority(app);
    }
    let _ = app.emit("cadence://tray-action", action);
}

fn restore_main_window(app: &tauri::AppHandle) {
    #[cfg(target_os = "windows")]
    {
        cancel_pending_trim();
        set_webview_suspended(app, false);
        set_webview_memory_level(app, false);
        restore_runtime_memory_priority(app);
    }
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
}

fn exit_app(app: &tauri::AppHandle) {
    ALLOW_EXIT.store(true, Ordering::SeqCst);
    let _ = app.remove_tray_by_id("cadence-tray");
    app.exit(0);
}

#[tauri::command]
fn list_installed_plugins(runtime: State<'_, Arc<AppRuntime>>) -> Vec<InstalledPluginRecord> {
    runtime.plugins.list_installed()
}

#[tauri::command]
async fn get_official_plugin_catalog(
    runtime: State<'_, Arc<AppRuntime>>,
) -> Result<OfficialCatalogResponse, String> {
    Ok(runtime.plugins.get_official_catalog(&runtime.client).await)
}

#[tauri::command]
fn get_plugin_catalog_url(runtime: State<'_, Arc<AppRuntime>>) -> String {
    runtime.plugins.get_catalog_url()
}

#[tauri::command]
fn set_plugin_catalog_url(
    runtime: State<'_, Arc<AppRuntime>>,
    url: String,
) -> Result<String, String> {
    runtime.plugins.set_catalog_url(&url)
}

#[tauri::command]
async fn install_official_plugin(
    runtime: State<'_, Arc<AppRuntime>>,
    plugin_id: String,
    approved_permissions: Vec<String>,
) -> Result<InstalledPluginRecord, String> {
    let rec = runtime
        .plugins
        .install_official(&runtime.client, &plugin_id, approved_permissions)
        .await?;
    if let Some(proxy) = runtime.proxy.get() {
        proxy
            .set_allowed_plugin_hosts(runtime.plugins.collect_allowed_stream_hosts())
            .await;
    }
    Ok(rec)
}

#[tauri::command]
async fn inspect_plugin_package_b64(
    runtime: State<'_, Arc<AppRuntime>>,
    data_b64: String,
) -> Result<PluginManifest, String> {
    let bytes = crate::account_crypto::b64url_decode(&data_b64)?;
    let rt = Arc::clone(&*runtime);
    tokio::task::spawn_blocking(move || rt.plugins.inspect_package_bytes(&bytes))
        .await
        .map_err(|e| format!("Plugin inspection task failed: {e}"))?
}

#[tauri::command]
async fn inspect_plugin_folder(
    runtime: State<'_, Arc<AppRuntime>>,
    folder_path: String,
) -> Result<PluginManifest, String> {
    let rt = Arc::clone(&*runtime);
    tokio::task::spawn_blocking(move || rt.plugins.inspect_local_folder(&folder_path))
        .await
        .map_err(|e| format!("Plugin folder inspection failed: {e}"))?
}

#[tauri::command]
async fn install_plugin_package_b64(
    runtime: State<'_, Arc<AppRuntime>>,
    data_b64: String,
    approved_permissions: Vec<String>,
) -> Result<InstalledPluginRecord, String> {
    let bytes = crate::account_crypto::b64url_decode(&data_b64)?;
    let rt = Arc::clone(&*runtime);
    let rec = tokio::task::spawn_blocking(move || {
        rt.plugins
            .install_package_bytes(&bytes, "local-package", approved_permissions)
    })
    .await
    .map_err(|e| format!("Plugin install task failed: {e}"))??;
    if let Some(proxy) = runtime.proxy.get() {
        proxy
            .set_allowed_plugin_hosts(runtime.plugins.collect_allowed_stream_hosts())
            .await;
    }
    Ok(rec)
}

#[tauri::command]
async fn install_plugin_from_folder(
    runtime: State<'_, Arc<AppRuntime>>,
    folder_path: String,
    approved_permissions: Vec<String>,
) -> Result<InstalledPluginRecord, String> {
    let rt = Arc::clone(&*runtime);
    let rec = tokio::task::spawn_blocking(move || {
        rt.plugins
            .install_from_local_folder(&folder_path, approved_permissions)
    })
    .await
    .map_err(|e| format!("Plugin folder load failed: {e}"))??;
    if let Some(proxy) = runtime.proxy.get() {
        proxy
            .set_allowed_plugin_hosts(runtime.plugins.collect_allowed_stream_hosts())
            .await;
    }
    Ok(rec)
}

#[tauri::command]
async fn uninstall_plugin(
    runtime: State<'_, Arc<AppRuntime>>,
    plugin_id: String,
) -> Result<(), String> {
    runtime.plugins.uninstall(&plugin_id)?;
    if let Some(proxy) = runtime.proxy.get() {
        proxy
            .set_allowed_plugin_hosts(runtime.plugins.collect_allowed_stream_hosts())
            .await;
    }
    Ok(())
}

#[tauri::command]
async fn set_plugin_enabled(
    runtime: State<'_, Arc<AppRuntime>>,
    plugin_id: String,
    enabled: bool,
) -> Result<(), String> {
    runtime.plugins.set_enabled(&plugin_id, enabled)?;
    if let Some(proxy) = runtime.proxy.get() {
        proxy
            .set_allowed_plugin_hosts(runtime.plugins.collect_allowed_stream_hosts())
            .await;
    }
    Ok(())
}

#[tauri::command]
async fn update_plugin_settings(
    runtime: State<'_, Arc<AppRuntime>>,
    plugin_id: String,
    settings: std::collections::HashMap<String, serde_json::Value>,
) -> Result<(), String> {
    runtime.plugins.update_settings(&plugin_id, settings)?;
    if let Some(proxy) = runtime.proxy.get() {
        proxy
            .set_allowed_plugin_hosts(runtime.plugins.collect_allowed_stream_hosts())
            .await;
    }
    Ok(())
}

#[tauri::command]
async fn plugin_http_fetch(
    runtime: State<'_, Arc<AppRuntime>>,
    plugin_id: String,
    request: PluginHttpRequest,
) -> Result<PluginHttpResponse, String> {
    runtime
        .plugins
        .http_fetch(&runtime.client, &plugin_id, request)
        .await
}

#[tauri::command]
fn plugin_storage_get(
    runtime: State<'_, Arc<AppRuntime>>,
    plugin_id: String,
) -> Result<serde_json::Value, String> {
    runtime.plugins.get_plugin_storage(&plugin_id)
}

#[tauri::command]
fn plugin_storage_set(
    runtime: State<'_, Arc<AppRuntime>>,
    plugin_id: String,
    data: serde_json::Value,
) -> Result<(), String> {
    runtime.plugins.set_plugin_storage(&plugin_id, data)
}

#[tauri::command]
async fn scan_local_library_tracks(
    runtime: State<'_, Arc<AppRuntime>>,
    query: Option<String>,
) -> Result<Vec<Track>, String> {
    let rt = Arc::clone(&*runtime);
    tokio::task::spawn_blocking(move || rt.plugins.scan_local_library(query.as_deref()))
        .await
        .map_err(|e| format!("Local library scan failed: {e}"))?
}

#[tauri::command]
async fn register_plugin_stream(
    runtime: State<'_, Arc<AppRuntime>>,
    plugin_id: String,
    url: String,
    mime_type: Option<String>,
    bitrate: Option<u32>,
    quality_label: Option<String>,
    title: String,
    artist: String,
) -> Result<PlaybackStream, String> {
    let allow_local = runtime
        .plugins
        .validate_plugin_stream_registration(&plugin_id, &url)?;
    if !allow_local {
        stream_proxy::validate_public_http_url_dns(&url).await?;
    }
    let parsed = url::Url::parse(url.trim()).map_err(|_| "Invalid plugin stream URL.".to_string())?;
    let mime = validate_plugin_stream_mime(mime_type)?;
    let installed = runtime.plugins.list_installed();
    let rec = installed
        .into_iter()
        .find(|p| p.manifest.id == plugin_id && p.enabled)
        .ok_or_else(|| format!("Plugin '{plugin_id}' is not installed or enabled."))?;
    let proxy = runtime.get_proxy().await?;
    let q_label = sanitize_short_text(
        &quality_label.unwrap_or_else(|| format!("{} · Direct", rec.manifest.name)),
        80,
    );
    let clean_title = sanitize_short_text(&title, 240);
    let clean_artist = sanitize_short_text(&artist, 240);
    let resolved = ResolvedStream {
        url: parsed.to_string(),
        mime_type: mime.clone(),
        bitrate: bitrate.unwrap_or(192_000),
        is_hls: mime.contains("mpegurl") || parsed.path().to_ascii_lowercase().ends_with(".m3u8"),
        quality_label: q_label.clone(),
        user_agent: format!("Cadence-Plugin/{}", rec.manifest.version),
        referer: None,
        auth_header: None,
        provider: ProviderKind::Plugin,
        cached_at_epoch: 0,
        warmed_head: None,
    };
    let is_hls = resolved.is_hls;
    let proxy_url = proxy.register_stream(resolved).await;
    runtime.is_paused.store(false, Ordering::Relaxed);
    Ok(PlaybackStream {
        proxy_url,
        mime_type: mime,
        bitrate: bitrate.unwrap_or(192_000),
        is_hls,
        is_embed: false,
        quality_label: q_label,
        resolved_provider: ProviderKind::Plugin,
        title: clean_title,
        artist: clean_artist,
    })
}

#[tauri::command]
fn set_embed_fft_active(
    app: tauri::AppHandle,
    runtime: State<'_, Arc<AppRuntime>>,
    active: bool,
) {
    runtime.loopback_fft.set_active(active, app);
}

#[tauri::command]
fn quit_app(app: tauri::AppHandle, runtime: State<'_, Arc<AppRuntime>>) {
    runtime.loopback_fft.set_active(false, app.clone());
    exit_app(&app);
}

#[cfg(target_os = "windows")]
struct SingleInstanceGuard {
    mutex: windows_sys::Win32::Foundation::HANDLE,
    wake_event: usize,
}

#[cfg(target_os = "windows")]
impl Drop for SingleInstanceGuard {
    fn drop(&mut self) {
        use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
        unsafe {
            if !self.mutex.is_null() {
                CloseHandle(self.mutex);
            }
            if self.wake_event != 0 {
                CloseHandle(self.wake_event as HANDLE);
            }
        }
    }
}

#[cfg(target_os = "windows")]
fn acquire_single_instance() -> Option<SingleInstanceGuard> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, ERROR_ALREADY_EXISTS};
    use windows_sys::Win32::System::Threading::{
        CreateEventW, CreateMutexW, OpenEventW, SetEvent, EVENT_MODIFY_STATE,
    };

    let mutex_name: Vec<u16> = OsStr::new("Local\\app.cadence.player.singleinstance")
        .encode_wide()
        .chain(Some(0))
        .collect();
    let event_name: Vec<u16> = OsStr::new("Local\\app.cadence.player.show")
        .encode_wide()
        .chain(Some(0))
        .collect();

    unsafe {
        let mutex = CreateMutexW(std::ptr::null(), 0, mutex_name.as_ptr());
        if !mutex.is_null() && GetLastError() == ERROR_ALREADY_EXISTS {
            let ev = OpenEventW(EVENT_MODIFY_STATE, 0, event_name.as_ptr());
            if !ev.is_null() {
                SetEvent(ev);
                CloseHandle(ev);
            }
            CloseHandle(mutex);
            return None;
        }
        let wake_event = CreateEventW(std::ptr::null(), 0, 0, event_name.as_ptr()) as usize;
        Some(SingleInstanceGuard { mutex, wake_event })
    }
}

#[cfg(target_os = "windows")]
fn spawn_wake_listener(wake_event: usize, handle: tauri::AppHandle) {
    if wake_event == 0 {
        return;
    }
    std::thread::spawn(move || {
        use windows_sys::Win32::Foundation::HANDLE;
        use windows_sys::Win32::System::Threading::{WaitForSingleObject, INFINITE};
        loop {
            let res = unsafe { WaitForSingleObject(wake_event as HANDLE, INFINITE) };
            if res != 0 {
                break;
            }
            restore_main_window(&handle);
        }
    });
}

#[cfg(all(target_os = "windows", not(debug_assertions)))]
fn harden_webview_release_settings(window: &tauri::WebviewWindow, lock_context_menu: bool) {
    use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Settings3;
    use windows_core::Interface;

    let _ = window.with_webview(move |wv| unsafe {
        if let Ok(core) = wv.controller().CoreWebView2() {
            if let Ok(settings) = core.Settings() {
                let _ = settings.SetAreDevToolsEnabled(false);
                let _ = settings.SetIsStatusBarEnabled(false);
                if lock_context_menu {
                    let _ = settings.SetAreDefaultContextMenusEnabled(false);
                    if let Ok(s3) = settings.cast::<ICoreWebView2Settings3>() {
                        let _ = s3.SetAreBrowserAcceleratorKeysEnabled(false);
                    }
                }
            }
        }
    });
}

fn is_allowed_main_navigation(url: &url::Url) -> bool {
    let scheme = url.scheme();
    let host = url.host_str().unwrap_or("");
    if scheme == "tauri" && host.eq_ignore_ascii_case("localhost") {
        return true;
    }
    if (scheme == "http" || scheme == "https") && host.eq_ignore_ascii_case("tauri.localhost") {
        return true;
    }
    #[cfg(debug_assertions)]
    {
        if scheme == "http"
            && (host.eq_ignore_ascii_case("localhost") || host == "127.0.0.1")
            && url.port() == Some(1420)
        {
            return true;
        }
    }
    false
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
    #[cfg(target_os = "windows")]
    let instance_guard = match acquire_single_instance() {
        Some(guard) => guard,
        None => return,
    };
    #[cfg(target_os = "windows")]
    let wake_event = instance_guard.wake_event;

    // Balanced Tokio pool: 4 workers + up to 8 auto-reclaiming blocking threads ends DNS/IO starvation
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(4)
        .max_blocking_threads(8)
        .thread_keep_alive(std::time::Duration::from_secs(10))
        .thread_stack_size(512 * 1024)
        .enable_all()
        .build()
        .expect("tokio runtime init");
    tauri::async_runtime::set(rt.handle().clone());

    let runtime = Arc::new(AppRuntime::new());
    let event_runtime = Arc::clone(&runtime);
    let warm_runtime = Arc::clone(&runtime);

    // Staggered post-boot TLS/HTTP2 pool warmup (2 hosts per wave so routers/firewalls never
    // rate-limit cold SYN bursts) so the very first track & lyrics resolve from hot sockets.
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(600)).await;
        let accounts = warm_runtime.store.get_accounts();
        let c = &warm_runtime.client;
        let _ = tokio::join!(
            async {
                let _ = c
                    .get("https://music.youtube.com/generate_204")
                    .timeout(std::time::Duration::from_secs(20))
                    .send()
                    .await;
            },
            async {
                let _ = c
                    .get("https://www.youtube.com/generate_204")
                    .timeout(std::time::Duration::from_secs(20))
                    .send()
                    .await;
            },
        );
        let _ = tokio::join!(
            async {
                let _ = c
                    .head("https://api-v2.soundcloud.com/")
                    .timeout(std::time::Duration::from_secs(20))
                    .send()
                    .await;
            },
            async {
                let _ = c
                    .head("https://lrclib.net/api/get")
                    .timeout(std::time::Duration::from_secs(20))
                    .send()
                    .await;
            },
        );
        providers::soundcloud::warm_client_id(c, &accounts).await;
    });

    tauri::Builder::default()
        .manage(runtime)
        .setup(move |app| {
            // Create the main window with lean GPU-enabled Chromium arguments (full hardware WebGL2 & Liquid Glass)
            let builder = tauri::WebviewWindowBuilder::new(
                app,
                "main",
                tauri::WebviewUrl::App("index.html".into()),
            )
            .title("Cadence")
            .inner_size(1160.0, 656.0)
            .min_inner_size(820.0, 560.0)
            .decorations(false)
            .transparent(false)
            .shadow(true)
            .on_navigation(is_allowed_main_navigation)
            .center();
            #[cfg(target_os = "windows")]
            let builder = builder.additional_browser_args(&webview_browser_args());
            let win = builder.build()?;

            #[cfg(target_os = "windows")]
            {
                apply_rounded_corners(&win);
                #[cfg(not(debug_assertions))]
                harden_webview_release_settings(&win, true);
                spawn_wake_listener(wake_event, app.handle().clone());
                // One-shot post-boot working-set trim (normal priority, zero GPU/shader throttling)
                let trim_app = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_millis(5200)).await;
                    let extra: Vec<u32> = query_webview_process_infos(&trim_app)
                        .await
                        .into_iter()
                        .map(|(pid, _)| pid)
                        .collect();
                    let _ = tokio::task::spawn_blocking(move || {
                        trim_process_tree_memory(extra, false)
                    })
                    .await;
                });
            }

            let show_i = MenuItem::with_id(app, "show", "Open Cadence", true, None::<&str>)?;
            let toggle_i =
                MenuItem::with_id(app, "toggle-play", "Play / Pause", true, None::<&str>)?;
            let next_i = MenuItem::with_id(app, "next", "Next Track", true, None::<&str>)?;
            let prev_i = MenuItem::with_id(app, "prev", "Previous Track", true, None::<&str>)?;
            let sep = PredefinedMenuItem::separator(app)?;
            let quit_i = MenuItem::with_id(app, "quit", "Quit Cadence", true, None::<&str>)?;
            let tray_menu =
                Menu::with_items(app, &[&show_i, &toggle_i, &next_i, &prev_i, &sep, &quit_i])?;

            let mut tray_builder = TrayIconBuilder::with_id("cadence-tray")
                .menu(&tray_menu)
                .tooltip("Cadence")
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "show" => restore_main_window(app),
                    "toggle-play" => emit_tray_action(app, "toggle-play"),
                    "next" => emit_tray_action(app, "next"),
                    "prev" => emit_tray_action(app, "prev"),
                    "quit" => {
                        emit_tray_action(app, "quit");
                        let fallback_app = app.clone();
                        tauri::async_runtime::spawn(async move {
                            tokio::time::sleep(std::time::Duration::from_millis(1500)).await;
                            if !ALLOW_EXIT.load(Ordering::SeqCst) {
                                exit_app(&fallback_app);
                            }
                        });
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| match event {
                    TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    }
                    | TrayIconEvent::DoubleClick {
                        button: MouseButton::Left,
                        ..
                    } => {
                        restore_main_window(tray.app_handle());
                    }
                    _ => {}
                });
            if let Some(icon) = app.default_window_icon() {
                tray_builder = tray_builder.icon(icon.clone());
            }
            tray_builder.build(app)?;
            Ok(())
        })
        .on_window_event(move |window, event| {
            if window.label() == "main" {
                match event {
                    WindowEvent::CloseRequested { api, .. } => {
                        if !ALLOW_EXIT.load(Ordering::SeqCst) {
                            api.prevent_close();
                            let _ = window.hide();
                            #[cfg(target_os = "windows")]
                            schedule_tray_memory_trim(
                                window.app_handle().clone(),
                                Arc::clone(&event_runtime),
                            );
                        }
                    }
                    WindowEvent::Resized(_) => {
                        #[cfg(target_os = "windows")]
                        if window.is_minimized().unwrap_or(false) {
                            schedule_tray_memory_trim(
                                window.app_handle().clone(),
                                Arc::clone(&event_runtime),
                            );
                        }
                    }
                    WindowEvent::Focused(true) => {
                        #[cfg(target_os = "windows")]
                        if window.is_visible().unwrap_or(false)
                            && !window.is_minimized().unwrap_or(false)
                        {
                            cancel_pending_trim();
                            set_webview_suspended(window.app_handle(), false);
                            set_webview_memory_level(window.app_handle(), false);
                            restore_runtime_memory_priority(window.app_handle());
                        }
                    }
                    _ => {}
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            get_proxy_base_url,
            get_persisted_state,
            save_persisted_state,
            get_account_status,
            get_sync_server_url,
            set_sync_server_url,
            set_sync_config,
            check_sync_server_health,
            connect_account_sync,
            register_account,
            sign_in_account,
            sign_out_account,
            sync_account_now,
            change_account_password,
            delete_account,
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
            fetch_chords,
            check_providers_health,
            statsfm_charts,
            statsfm_dashboard,
            open_auth_window,
            open_statsfm_auth_window,
            prefetch_track_stream,
            get_memory_stats,
            trim_runtime_memory,
            list_installed_plugins,
            get_official_plugin_catalog,
            get_plugin_catalog_url,
            set_plugin_catalog_url,
            install_official_plugin,
            inspect_plugin_package_b64,
            inspect_plugin_folder,
            install_plugin_package_b64,
            install_plugin_from_folder,
            uninstall_plugin,
            set_plugin_enabled,
            update_plugin_settings,
            plugin_http_fetch,
            plugin_storage_get,
            plugin_storage_set,
            scan_local_library_tracks,
            register_plugin_stream,
            set_embed_fft_active,
            quit_app,
        ])
        .run(tauri::generate_context!())
        .expect("error while running cadence");

    #[cfg(target_os = "windows")]
    drop(instance_guard);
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
    fn test_official_music_filter_blocks_viral_live_and_ugc() {
        assert!(!providers::youtube::is_official_music_track(
            "PUNDHUTNA REMBULAN (Live)",
            "Denny Caknan",
            "",
            240_000,
            Some("MUSIC_VIDEO_TYPE_OMV"),
            None,
        ));
        assert!(!providers::youtube::is_official_music_track(
            "MUSIK VIRAL ALA DRACIN! Dike Sabrina",
            "Sahli Himawan",
            "",
            0,
            Some("MUSIC_VIDEO_TYPE_UGC"),
            None,
        ));
        assert!(!providers::youtube::is_official_music_track(
            "AMNESIA - AJENG FEBRIA ft. OM NIRWANA",
            "Warna Warni Musik",
            "",
            250_000,
            Some("MUSIC_VIDEO_TYPE_OMV"),
            None,
        ));
        assert!(!providers::youtube::is_official_music_track(
            "Misery (Karaoke) (In the style of Maroon 5)",
            "2010s Karaoke Band",
            "",
            218_000,
            Some("MUSIC_VIDEO_TYPE_ATV"),
            Some("misery"),
        ));
        assert!(providers::youtube::is_official_music_track(
            "Stop The Wedding!",
            "Ashe",
            "The Girl Of Your Dreams",
            200_000,
            Some("MUSIC_VIDEO_TYPE_ATV"),
            Some("stop the wedding"),
        ));
        assert!(providers::youtube::is_official_music_track(
            "Misery",
            "Maroon 5",
            "Hands All Over",
            217_000,
            Some("MUSIC_VIDEO_TYPE_ATV"),
            Some("misery"),
        ));
    }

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
        assert!(!charts.is_empty() && charts.len() <= 5, "Expected 1..=5 live stats.fm charts, got {}", charts.len());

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
        let mut stream =
            providers::resolve_track_stream(&client, &swim, &cache, &accounts, true, None)
                .await
                .unwrap();
        assert!(stream.url.starts_with("http"));

        let proxy = StreamProxyHandle::start(client.clone()).await.unwrap();
        if let Some(head) = stream.warmed_head.take() {
            proxy.seed_warmed_head(head).await;
        }
        let proxied = proxy.register_stream(stream.clone()).await;
        let resp = client
            .get(&proxied)
            .header(reqwest::header::ORIGIN, "http://tauri.localhost")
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
            Some("http://tauri.localhost")
        );
        if !stream.is_hls {
            let cont = client
                .get(&proxied)
                .header(reqwest::header::RANGE, "bytes=98304-131071")
                .send()
                .await
                .unwrap();
            let cont_code = cont.status().as_u16();
            assert!(
                cont_code == 200 || cont_code == 206,
                "Continuation range after warmed head MUST succeed (200/206), got {cont_code}"
            );
        }

        // Test YouTube Music Home Feed (must be clean official studio tracks, zero viral/live/views spam)
        let home = providers::youtube::fetch_home_feed(&client).await.unwrap();
        assert!(!home.shelves.is_empty(), "Expected YouTube Music home shelves");
        for shelf in &home.shelves {
            for t in &shelf.tracks {
                let low = t.title.to_lowercase();
                assert!(!low.contains("viral") && !low.contains("dracin") && !low.contains("(live)"), "Unexpected non-official home track: {}", t.title);
                assert!(!t.album.to_lowercase().contains("views"), "Unexpected views text in album: {}", t.album);
            }
        }
        // Verify official music search for user's exact examples ("stop the wedding", "misery")
        let stw = providers::youtube::search_songs(&client, "stop the wedding", 6).await.unwrap();
        assert!(!stw.is_empty(), "Expected clean official tracks for 'stop the wedding'");
        assert!(stw.iter().all(|t| !t.title.to_lowercase().contains("sped up") && !t.title.to_lowercase().contains("karaoke")));
        let mis = providers::youtube::search_songs(&client, "misery maroon 5", 6).await.unwrap();
        assert!(!mis.is_empty(), "Expected clean official tracks for 'misery maroon 5'");
        assert!(mis.iter().all(|t| !t.title.to_lowercase().contains("karaoke") && !t.artist.to_lowercase().contains("karaoke")));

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
        let proxy = StreamProxyHandle::start_allow_loopback_for_test(client.clone())
            .await
            .unwrap();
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
                warmed_head: None,
            })
            .await;

        let res = client
            .get(&proxy_url)
            .header(reqwest::header::ORIGIN, "http://tauri.localhost")
            .header(reqwest::header::RANGE, "bytes=0-3")
            .send()
            .await
            .unwrap();

        assert_eq!(res.status().as_u16(), 206);
        assert_eq!(
            res.headers()
                .get("access-control-allow-origin")
                .and_then(|v| v.to_str().ok()),
            Some("http://tauri.localhost")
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
            Some("http://tauri.localhost")
        );
        assert_eq!(
            opt.headers()
                .get("access-control-allow-private-network")
                .and_then(|v| v.to_str().ok()),
            None
        );

        let head = client.head(&proxy_url).send().await.unwrap();
        assert_eq!(head.status().as_u16(), 200);
    }

    #[test]
    fn test_bug_regressions_unicode_url_ssrf_store() {
        // 1. lyrics::clean_title must not panic when multi-byte Unicode changes length on lowercase
        assert_eq!(
            lyrics::clean_title("İstanbul Night (Official Video)"),
            "İstanbul Night"
        );
        assert_eq!(
            lyrics::clean_title("İİİ Test (feat. Guest)"),
            "İİİ Test"
        );

        // 2. 11-letter single-word search queries must NEVER be misclassified as YouTube video IDs
        assert_eq!(providers::youtube::extract_video_id("Unstoppable"), None);
        assert_eq!(providers::youtube::extract_video_id("Imagination"), None);
        assert_eq!(providers::youtube::extract_video_id("Butterflies"), None);
        assert_eq!(
            providers::youtube::extract_video_id("https://music.youtube.com/watch?v=4D7u5KF7SP8"),
            Some("4D7u5KF7SP8".to_string())
        );
        assert_eq!(
            providers::youtube::extract_video_id("https://youtu.be/MV_3Dpw-BRY?si=abc"),
            Some("MV_3Dpw-BRY".to_string())
        );

        // 3. Private / local IP SSRF guard covers RFC1918, CGNAT, IPv6 ULA & IPv4-mapped loopback
        assert!(stream_proxy::is_private_or_local_host("127.0.0.1"));
        assert!(stream_proxy::is_private_or_local_host("172.16.0.1"));
        assert!(stream_proxy::is_private_or_local_host("172.31.255.254"));
        assert!(stream_proxy::is_private_or_local_host("100.64.0.1"));
        assert!(stream_proxy::is_private_or_local_host("[::ffff:127.0.0.1]"));
        assert!(stream_proxy::is_private_or_local_host("fe80::1"));
        assert!(stream_proxy::is_private_or_local_host("fd12:3456::1"));
        assert!(!stream_proxy::is_private_or_local_host("172.32.0.1"));
        assert!(!stream_proxy::is_private_or_local_host("cf-hls-media.sndcdn.com"));

        // 4. ListenBrainz timestamp formats to valid ISO-8601 UTC
        assert_eq!(listenbrainz::unix_secs_to_iso8601(0), "1970-01-01T00:00:00Z");
        assert_eq!(
            listenbrainz::unix_secs_to_iso8601(1_704_067_200),
            "2024-01-01T00:00:00Z"
        );

        // 5. Store atomic save/load roundtrip + partial ShaderConfig default resilience
        let tmp_path = std::env::temp_dir().join(format!(
            "cadence_store_test_{}.json",
            std::process::id()
        ));
        let _ = std::fs::remove_file(&tmp_path);
        let store = Store::open_at(tmp_path.clone());
        let mut st = PersistedState::default();
        st.volume = 0.42;
        st.theme_id = "cobalt-studio".into();
        store.save(st).unwrap();
        let reopened = Store::open_at(tmp_path.clone());
        assert!((reopened.get().volume - 0.42).abs() < 1e-5);
        assert_eq!(reopened.get().theme_id, "cobalt-studio");
        // Verify partial shader JSON doesn't wipe saved playlists
        std::fs::write(
            &tmp_path,
            r#"{"themeId":"kyoto-moss","shader":{"id":"silk-folds"}}"#,
        )
        .unwrap();
        let partial = Store::open_at(tmp_path.clone());
        assert_eq!(partial.get().theme_id, "kyoto-moss");
        assert_eq!(partial.get().shader.id, "silk-folds");
        assert_eq!(partial.get().shader.frost, 18);
        let _ = std::fs::remove_file(&tmp_path);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn test_fast_streaming_search_and_cache_live() {
        let client = Client::builder()
            .connect_timeout(std::time::Duration::from_secs(10))
            .read_timeout(std::time::Duration::from_secs(15))
            .tcp_nodelay(true)
            .pool_max_idle_per_host(4)
            .pool_idle_timeout(std::time::Duration::from_secs(60))
            .build()
            .unwrap();
        let accounts = LinkedAccounts::default();

        let t0 = std::time::Instant::now();
        let mut first_partial_ms: Option<u128> = None;
        let mut first_partial_count: usize = 0;
        let res = providers::search_streaming(&client, "the weeknd", Some("all"), &accounts, |batch| {
            if first_partial_ms.is_none() && !batch.is_empty() {
                first_partial_ms = Some(t0.elapsed().as_millis());
                first_partial_count = batch.len();
            }
        })
        .await
        .expect("streaming search should succeed");
        let total_ms = t0.elapsed().as_millis();
        assert!(!res.is_empty(), "expected search results");

        // Second fresh query on warm pools
        let t1 = std::time::Instant::now();
        let mut second_partial_ms: Option<u128> = None;
        let res2 = providers::search_streaming(&client, "coldplay", Some("all"), &accounts, |batch| {
            if second_partial_ms.is_none() && !batch.is_empty() {
                second_partial_ms = Some(t1.elapsed().as_millis());
            }
        })
        .await
        .expect("second streaming search should succeed");
        let second_total_ms = t1.elapsed().as_millis();
        assert!(!res2.is_empty(), "expected second search results");

        // Repeat query must hit the in-memory TTL SearchCache instantaneously
        let t_cache = std::time::Instant::now();
        let cached = providers::search(&client, "the weeknd", Some("all"), &accounts)
            .await
            .expect("cached search should succeed");
        let cache_ms = t_cache.elapsed().as_millis();
        assert_eq!(cached.len(), res.len());
        assert!(cache_ms < 25, "expected <25ms cached hit, got {cache_ms}ms");
        println!(
            "fast_search: q1 first_partial={first_partial_ms:?}ms({first_partial_count}) total={total_ms}ms({} tracks) | q2 first_partial={second_partial_ms:?}ms total={second_total_ms}ms({} tracks) | cached={cache_ms}ms",
            res.len(),
            res2.len(),
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_single_flight_and_warm_head_and_artwork_lru() {
        // 1. Single-flight coalescing must collapse 4 concurrent waiters into 1 leader execution
        assert_eq!(providers::test_coalesce_flight_count().await, 1);

        // 2. Artwork LRU must cap entries at 4 and skip blobs > 48 KB
        let (lru_len, skipped_huge) = stream_proxy::test_artwork_lru_helper();
        assert_eq!(lru_len, 4);
        assert!(skipped_huge);

        // 3. Warm head buffer serves Range: bytes=0- from RAM with valid Content-Range,
        // and subsequent continuation Range seamlessly completes the payload.
        let payload: Vec<u8> = (0..(260 * 1024)).map(|i| (i % 251) as u8).collect();
        let payload_arc = Arc::new(payload.clone());
        let upstream_hits = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let hits_clone = Arc::clone(&upstream_hits);
        let p_clone = Arc::clone(&payload_arc);

        let app = Router::new().route(
            "/audio",
            get(move |headers: HeaderMap| {
                let data = Arc::clone(&p_clone);
                let hits = Arc::clone(&hits_clone);
                async move {
                    hits.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    let total = data.len();
                    if let Some(r) = headers.get(header::RANGE).and_then(|v| v.to_str().ok()) {
                        let spec = r.trim_start_matches("bytes=");
                        let mut parts = spec.split('-');
                        let start: usize = parts.next().and_then(|s| s.parse().ok()).unwrap_or(0);
                        let end: usize = parts
                            .next()
                            .filter(|s| !s.is_empty())
                            .and_then(|s| s.parse().ok())
                            .unwrap_or(total - 1)
                            .min(total - 1);
                        let slice = data[start..=end].to_vec();
                        (
                            StatusCode::PARTIAL_CONTENT,
                            [
                                (header::CONTENT_TYPE, "audio/mp4".to_string()),
                                (header::ACCEPT_RANGES, "bytes".to_string()),
                                (header::CONTENT_RANGE, format!("bytes {start}-{end}/{total}")),
                                (header::CONTENT_LENGTH, slice.len().to_string()),
                            ],
                            slice,
                        )
                            .into_response()
                    } else {
                        (
                            StatusCode::OK,
                            [
                                (header::CONTENT_TYPE, "audio/mp4".to_string()),
                                (header::ACCEPT_RANGES, "bytes".to_string()),
                            ],
                            (*data).clone(),
                        )
                            .into_response()
                    }
                }
            }),
        );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let client = Client::new();
        let proxy = StreamProxyHandle::start_allow_loopback_for_test(client.clone())
            .await
            .unwrap();
        let spec = ResolvedStream {
            url: format!("http://{addr}/audio"),
            mime_type: "audio/mp4".into(),
            bitrate: 128_000,
            is_hls: false,
            quality_label: "Test".into(),
            user_agent: "CadenceTest".into(),
            referer: None,
            auth_header: None,
            provider: ProviderKind::Youtube,
            cached_at_epoch: 0,
            warmed_head: None,
        };
        assert!(proxy.warm_stream_head(&spec).await);
        assert_eq!(upstream_hits.load(std::sync::atomic::Ordering::SeqCst), 1);

        let proxy_url = proxy.register_stream(spec).await;

        // Request 1: Range: bytes=0- must hit RAM (upstream_hits stays 1!)
        let r1 = client
            .get(&proxy_url)
            .header(reqwest::header::RANGE, "bytes=0-")
            .send()
            .await
            .unwrap();
        assert_eq!(r1.status().as_u16(), 206);
        assert_eq!(upstream_hits.load(std::sync::atomic::Ordering::SeqCst), 1);
        let part1 = r1.bytes().await.unwrap();
        assert_eq!(part1.len(), 96 * 1024);

        // Request 2: Continuation Range: bytes=196608- completes the exact payload
        let r2 = client
            .get(&proxy_url)
            .header(reqwest::header::RANGE, format!("bytes={}-", part1.len()))
            .send()
            .await
            .unwrap();
        assert_eq!(r2.status().as_u16(), 206);
        let part2 = r2.bytes().await.unwrap();
        let mut combined = Vec::with_capacity(part1.len() + part2.len());
        combined.extend_from_slice(&part1);
        combined.extend_from_slice(&part2);
        assert_eq!(combined, payload);
    }

    #[test]
    fn test_chords_ug_ranking_applicature_guitaretab_and_state_compat() {
        // 1. Strict UG ranking must pick Lady Gaga - Die With A Smile and reject Eraserheads - With A Smile
        let search_store = serde_json::json!({
            "store": {
                "page": {
                    "data": {
                        "results": [
                            {
                                "id": 124395,
                                "song_name": "With A Smile",
                                "artist_name": "Eraserheads",
                                "type": "Chords",
                                "rating": 4.86,
                                "votes": 612,
                                "tab_url": "https://tabs.ultimate-guitar.com/tab/eraserheads/with-a-smile-chords-124395"
                            },
                            {
                                "id": 5389398,
                                "song_name": "Die With A Smile",
                                "artist_name": "Lady Gaga",
                                "type": "Chords",
                                "rating": 4.87,
                                "votes": 2889,
                                "tab_url": "https://tabs.ultimate-guitar.com/tab/lady-gaga/die-with-a-smile-chords-5389398"
                            },
                            {
                                "id": 9999999,
                                "song_name": "Die With A Smile",
                                "artist_name": "Lady Gaga",
                                "type": "Bass Tabs",
                                "rating": 5.0,
                                "votes": 5000,
                                "tab_url": "https://tabs.ultimate-guitar.com/tab/lady-gaga/die-with-a-smile-bass-9999999"
                            }
                        ]
                    }
                }
            }
        });
        let ranked = chords::rank_ug_search_results(&search_store, "Die With A Smile", "Lady Gaga, Bruno Mars", false);
        assert_eq!(ranked.len(), 1, "must filter out Bass Tabs and mismatched Eraserheads song");
        assert_eq!(ranked[0].version.artist, "Lady Gaga");
        assert_eq!(ranked[0].version.title, "Die With A Smile");

        // 2. Exact-title cover/traditional match allowed for Joy To The World under Misc Christmas
        let hymn_store = serde_json::json!({
            "store": {
                "page": {
                    "data": {
                        "results": [
                            {
                                "id": 277200,
                                "song_name": "Joy To The World",
                                "artist_name": "Misc Christmas",
                                "type": "Chords",
                                "rating": 4.81,
                                "votes": 2429,
                                "tab_url": "https://tabs.ultimate-guitar.com/tab/misc-christmas/joy-to-the-world-chords-277200"
                            }
                        ]
                    }
                }
            }
        });
        let hymn_ranked = chords::rank_ug_search_results(&hymn_store, "Joy To The World", "Pentatonix", false);
        assert_eq!(hymn_ranked.len(), 1);
        assert_eq!(hymn_ranked[0].version.artist, "Misc Christmas");

        // 3. UG applicature reverses high-e..low-E frets into standard low-E..high-e order
        let tab_store = serde_json::json!({
            "store": {
                "page": {
                    "data": {
                        "tab": { "artist_name": "Misc Christmas", "song_name": "Joy To The World", "rating": 4.81, "votes": 2429 },
                        "tab_view": {
                            "meta": { "tonality": "G", "capo": 2, "tuning": { "value": "E A D G B E" } },
                            "wiki_tab": { "content": "[Verse 1]\n[tab][ch]G[/ch]  [ch]D[/ch]\nJoy to the world[/tab]" },
                            "applicature": {
                                "C": [{ "frets": [0, 1, 0, 2, 3, -1], "fingers": [0, 1, 0, 2, 3, 0], "fret": 0, "listCapos": [] }]
                            }
                        }
                    }
                }
            }
        });
        let parsed = chords::parse_ug_tab_page(&tab_store, "https://tabs.ultimate-guitar.com/tab/misc-christmas/joy-to-the-world-chords-277200", "cover", vec![]).unwrap();
        assert_eq!(parsed.key.as_deref(), Some("G"));
        assert_eq!(parsed.capo, 2);
        assert_eq!(parsed.voicings.get("C").unwrap()[0].frets, vec![-1, 3, 2, 0, 1, 0]);
        assert_eq!(parsed.voicings.get("C").unwrap()[0].fingers, vec![0, 3, 2, 0, 1, 0]);

        // 4. GuitareTab HTML parser converts paired js-text-tab blocks into unified [tab][ch] markup
        let gt_html = r#"<pre><span class="js-tab-row">Capo on 2</span><div class="js-text-tab"><span class="js-tab-row"><span class="gt-chord">Em7</span>      <span class="gt-chord">G</span></span><span class="js-tab-row">Today is gonna be the day</span></div></pre>"#;
        let gt = chords::parse_guitaretab_html(gt_html, "Wonderwall", "Oasis", "https://www.guitaretab.com/o/oasis/274688.html", "exact", vec![]).unwrap();
        assert_eq!(gt.capo, 2);
        assert!(gt.content.contains("[tab][ch]Em7[/ch]      [ch]G[/ch]\nToday is gonna be the day[/tab]"));

        // 5. ChordsEasy search ranking + HTML parser (multi-artist reversal + falling_chars dedup + homonym guard)
        let ce_search_html = r#"
          <div class="song-title-singers">
            <a href="https://chordseasy.com/song/37791/die-with-a-smile/?s=1" class="song-title">Die With a Smile</a>
            <span class="song-singers"> - <a class="author-item">Bruno Mars</a>, <a class="author-item">Lady Gaga</a></span>
          </div>
          <div class="song-title-singers">
            <a href="https://chordseasy.com/song/29746/normal/?s=1" class="song-title">Normal</a>
            <span class="song-singers"> - <a class="author-item">Sasha Sloan</a></span>
          </div>
        "#;
        let ce_smile = chords::rank_chordseasy_search_html(ce_search_html, "Die With A Smile", "Lady Gaga, Bruno Mars", false);
        assert_eq!(ce_smile.len(), 1);
        assert_eq!(ce_smile[0].version.url, "https://chordseasy.com/song/37791/die-with-a-smile/");
        assert_eq!(ce_smile[0].match_confidence, "exact");
        let ce_normal_bts = chords::rank_chordseasy_search_html(ce_search_html, "NORMAL", "BTS", false);
        assert!(ce_normal_bts.is_empty(), "single-word homonym by unrelated artist must be rejected");

        let ce_song_html = r#"
          <a class="song-key-badge" data-key="Em7"></a>
          <div id="song-lyric"><div class="pre">
            <div class="song-lyric-note"><div class="chord_lyric_line"><span class="hopamchuan_lyric">Tone: </span><span class="hopamchuan_chord_inline"><i>[</i><span class="hopamchuan_chord">Em7</span><i>]</i></span></div></div>
            <div class="chord_lyric_line text_only">(Put lyrics and chords here)</div>
            <div class="chord_lyric_line text_only">Capo 2</div>
            <div class="chord_lyric_line text_only">Verse 1</div>
            <div class="chord_lyric_line"><span class="hopamchuan_lyric">You&#039;re my </span><span class="hopamchuan_chord_inline"><i>[</i><span class="hopamchuan_chord">Em7</span><i>]</i></span><span class="hopamchuan_lyric falling_chars_before">wonder</span><span class="hopamchuan_chord_inline"><i>[</i><span class="hopamchuan_chord">Cadd9</span><i>]</i></span><span class="hopamchuan_lyric falling_chars_after">wonder</span><span class="hopamchuan_lyric">wall.</span></div>
          </div></div>
        "#;
        let ce_parsed = chords::parse_chordseasy_html(ce_song_html, "Wonderwall", "Oasis", "https://chordseasy.com/song/28022/wonderwall/", "exact", vec![]).unwrap();
        assert_eq!(ce_parsed.key.as_deref(), Some("Em7"));
        assert_eq!(ce_parsed.capo, 2);
        assert!(ce_parsed.content.contains("[Verse 1]"));
        assert!(ce_parsed.content.contains("You're my [Em7]wonder[Cadd9]wall."));
        assert!(!ce_parsed.content.contains("wonderwonder"));
        assert!(!ce_parsed.content.contains("Put lyrics and chords here"));

        // 6. Gitagram search ranking + <pre data-key> parser
        let gg_search_html = r#"<tr><td><a href="https://www.gitagram.com/chords/wonderwall-oasis/"> <span class="title is-6">Wonderwall</span></a><br /><span class="subtitle is-6">&#8227; Oasis</span></td><td><span class="title is-7">Chords</span></td></tr>"#;
        let gg_ranked = chords::rank_gitagram_search_html(gg_search_html, "Wonderwall", "Oasis", false);
        assert_eq!(gg_ranked.len(), 1);
        assert_eq!(gg_ranked[0].version.artist, "Oasis");
        let gg_song_html = "<pre data-key=\"G\">\n[Verse 1]\nEm       G\nToday is gonna be the day\n</pre>";
        let gg_parsed = chords::parse_gitagram_html(gg_song_html, "Wonderwall", "Oasis", "https://www.gitagram.com/chords/wonderwall-oasis/", "exact", vec![]).unwrap();
        assert_eq!(gg_parsed.key.as_deref(), Some("G"));
        assert!(gg_parsed.content.contains("Em       G"));

        // 7. URL allowlist blocks SSRF hosts while allowing all verified chord providers
        assert!(chords::validate_chord_url("https://tabs.ultimate-guitar.com/tab/oasis/wonderwall-chords-39144").is_ok());
        assert!(chords::validate_chord_url("https://chordseasy.com/song/28022/wonderwall/").is_ok());
        assert!(chords::validate_chord_url("https://www.gitagram.com/chords/wonderwall-oasis/").is_ok());
        assert!(chords::validate_chord_url("http://127.0.0.1/secret").is_err());
        assert!(chords::validate_chord_url("https://evil.example.com/tab").is_err());

        // 8. PersistedState JSON without lyricsChords defaults safely to disabled
        let legacy: PersistedState = serde_json::from_str(r#"{"themeId":"obsidian-ember"}"#).unwrap();
        assert!(!legacy.lyrics_chords.enabled);
        assert_eq!(legacy.lyrics_chords.instrument, "guitar");
        assert_eq!(legacy.lyrics_chords.pitch_mode, "capo");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_feather_removal_ssrf_hls_purge_lyrics_and_disabled_providers() {
        let dir = std::env::temp_dir().join(format!(
            "cadence-ram-test-{}",
            std::process::id()
        ));
        let _ = std::fs::create_dir_all(&dir);
        let state_path = dir.join("state.json");

        // 1. Persisted legacy "feather" state (with old ramProfileMigrated key) downgrades cleanly to "balanced"
        let legacy_feather = r#"{"themeId":"kyoto-moss","appearance":{"performanceMode":"feather","ramProfileMigrated":true}}"#;
        std::fs::write(&state_path, legacy_feather).unwrap();
        let store1 = Store::open_at(state_path.clone());
        let migrated = store1.get();
        assert_eq!(migrated.appearance.performance_mode, "balanced");
        let saved_raw = std::fs::read_to_string(&state_path).unwrap();
        assert!(saved_raw.contains("\"performanceMode\":\"balanced\""));

        // 2. Subsequent explicit user switch to "ultra" persists cleanly across reopens
        let mut custom = migrated;
        custom.appearance.performance_mode = "ultra".into();
        store1.save(custom).unwrap();
        let store2 = Store::open_at(state_path.clone());
        assert_eq!(store2.get().appearance.performance_mode, "ultra");
        let _ = std::fs::remove_dir_all(&dir);

        // 3. Lean GPU-enabled WebView2 args keep lossless RAM flags and never disable GPU/WebGL2
        #[cfg(target_os = "windows")]
        {
            let gpu_args = webview_browser_args();
            assert!(gpu_args.contains("--enable-features=NetworkServiceInProcess"));
            assert!(gpu_args.contains("--renderer-process-limit=1"));
            assert!(gpu_args.contains("--max-old-space-size=96"));
            assert!(gpu_args.contains("--media-cache-size=67108864"));
            assert!(!gpu_args.contains("--single-process"));
            assert!(!gpu_args.contains("--in-process-gpu"));
            assert!(!gpu_args.contains("--disable-gpu "));
            assert!(!gpu_args.contains("--disable-webgl"));
            assert!(!gpu_args.contains("--use-gl=disabled"));
            assert!(!gpu_args.contains("--lite-mode"));
        }

        // 4. validate_public_http_url blocks private/local/non-http URLs and allows public audio CDNs
        assert!(stream_proxy::validate_public_http_url("https://aac.saavncdn.com/123/test_320.mp4").is_ok());
        assert!(stream_proxy::validate_public_http_url("http://127.0.0.1:8080/internal").is_err());
        assert!(stream_proxy::validate_public_http_url("http://localhost/secret").is_err());
        assert!(stream_proxy::validate_public_http_url("http://192.168.1.10/audio.mp3").is_err());
        assert!(stream_proxy::validate_public_http_url("http://169.254.169.254/latest/meta-data").is_err());
        assert!(stream_proxy::validate_public_http_url("file:///C:/Windows/win.ini").is_err());

        // 5. Production StreamProxyHandle rejects private/loopback upstream in serve_stream with 403
        let client = Client::new();
        let proxy = StreamProxyHandle::start(client.clone()).await.unwrap();
        let blocked_url = proxy
            .register_stream(ResolvedStream {
                url: "http://127.0.0.1:9/secret".into(),
                mime_type: "audio/mpeg".into(),
                bitrate: 128_000,
                is_hls: false,
                quality_label: "Blocked".into(),
                user_agent: "CadenceTest".into(),
                referer: None,
                auth_header: None,
                provider: ProviderKind::Radio,
                cached_at_epoch: 0,
                warmed_head: None,
            })
            .await;
        let resp = client.get(&blocked_url).send().await.unwrap();
        assert_eq!(resp.status().as_u16(), 403);

        // 6. purge_caches preserves dynamically discovered HLS hosts while an HLS stream is active
        let _hls_url = proxy
            .register_stream(ResolvedStream {
                url: "https://cf-hls-media.sndcdn.com/playlist.m3u8".into(),
                mime_type: "application/vnd.apple.mpegurl".into(),
                bitrate: 128_000,
                is_hls: true,
                quality_label: "SoundCloud HLS".into(),
                user_agent: "CadenceTest".into(),
                referer: None,
                auth_header: None,
                provider: ProviderKind::Soundcloud,
                cached_at_epoch: 0,
                warmed_head: None,
            })
            .await;
        proxy
            .state
            .hls_hosts
            .write()
            .await
            .insert("stream.radio-cdn.example".into());
        proxy.purge_caches().await;
        assert!(
            proxy
                .state
                .hls_hosts
                .read()
                .await
                .contains("stream.radio-cdn.example"),
            "hls_hosts must stay intact while an HLS stream is active"
        );
        // Once no HLS streams remain in registry, purge_caches clears hls_hosts
        proxy.state.registry.write().await.map.clear();
        proxy.purge_caches().await;
        assert!(proxy.state.hls_hosts.read().await.is_empty());

        // 7. LRCLIB empty artistName and empty norm_target must never false-match
        let empty_artist_item = serde_json::json!({
            "artistName": "",
            "trackName": "Some Track"
        });
        assert!(!lyrics::matches_artist_item(&empty_artist_item, "daft punk"));
        let valid_item = serde_json::json!({
            "artistName": "Daft Punk",
            "trackName": "Get Lucky"
        });
        assert!(lyrics::matches_artist_item(&valid_item, "daft punk"));
        assert!(!lyrics::matches_title_item(&valid_item, ""));
        assert!(lyrics::matches_title_item(&valid_item, "get lucky"));

        // 8. disabled_providers skips direct playback on disabled native provider (excluding Radio)
        let mut acc = LinkedAccounts::default();
        acc.disabled_providers = vec!["youtube".into(), "radio".into()];
        assert!(!providers::should_try_direct_provider(ProviderKind::Youtube, &acc));
        assert!(providers::should_try_direct_provider(ProviderKind::Soundcloud, &acc));
        assert!(providers::should_try_direct_provider(ProviderKind::Radio, &acc));

        // 9. Cancelled single-flight leader releases IN_FLIGHT_RESOLVES immediately via RAII Drop guard
        assert!(providers::test_cancelled_flight_releases_slot().await);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_fetch_chords_live_accuracy() {
        let client = Client::builder()
            .connect_timeout(std::time::Duration::from_secs(10))
            .read_timeout(std::time::Duration::from_secs(14))
            .build()
            .unwrap();

        let has_chord = |content: &str, sym: &str| {
            content.contains(&format!("[ch]{sym}[/ch]"))
                || content.contains(&format!("[{sym}]"))
                || content.split_whitespace().any(|tok| tok == sym)
        };

        // 1. Joy To The World (resolves via UG or ChordsEasy/Gitagram)
        let joy = chords::fetch_chords(&client, "Joy To The World", "Pentatonix", None, None)
            .await
            .expect("Joy To The World chords should resolve");
        assert!(
            (has_chord(&joy.content, "G") && has_chord(&joy.content, "D") && has_chord(&joy.content, "C"))
                || (has_chord(&joy.content, "C") && has_chord(&joy.content, "F") && has_chord(&joy.content, "G")),
            "unexpected Joy To The World chords from {}",
            joy.source
        );
        assert!(joy.content.to_ascii_lowercase().contains("joy to the"));

        // 2. Lady Gaga & Bruno Mars - Die With A Smile (must NOT return Eraserheads)
        let smile = chords::fetch_chords(&client, "Die With A Smile", "Lady Gaga, Bruno Mars", None, None)
            .await
            .expect("Die With A Smile chords should resolve");
        assert!(smile.artist.to_ascii_lowercase().contains("lady gaga"));
        assert!(has_chord(&smile.content, "Amaj7") && has_chord(&smile.content, "Dmaj7"));

        // 3. Oasis - Wonderwall (verifies Capo 2 & real chords)
        let ww = chords::fetch_chords(&client, "Wonderwall (Remastered)", "Oasis", None, None)
            .await
            .expect("Wonderwall chords should resolve");
        assert_eq!(ww.capo, 2);
        assert!(has_chord(&ww.content, "Em7") && has_chord(&ww.content, "Dsus4"));

        // 4. BTS - SWIM (2026 ARIRANG track — resolves cleanly even on networks blocking UG/GuitareTab)
        let swim = chords::fetch_chords(&client, "SWIM", "BTS", None, None)
            .await
            .expect("BTS SWIM chords should resolve");
        assert!(swim.artist.to_ascii_lowercase().contains("bts"));
        assert!(has_chord(&swim.content, "Dmaj7") || has_chord(&swim.content, "Gbm"));

        // 5. BTS - NORMAL (must NOT leak raw reqwest/URL errors or return unrelated Sasha Sloan chart)
        match chords::fetch_chords(&client, "NORMAL", "BTS", None, None).await {
            Ok(chart) => {
                assert!(
                    chart.artist.to_ascii_lowercase().contains("bts"),
                    "NORMAL chart must belong to BTS, got {}",
                    chart.artist
                );
            }
            Err(err) => {
                assert!(
                    !err.contains("http://") && !err.contains("https://") && !err.contains("error sending request"),
                    "must never leak raw URL/reqwest error into UI: {err}"
                );
            }
        }
    }

    #[test]
    fn test_v121_matcher_word_boundaries_and_strict_lyrics() {
        let make = |title: &str, artist: &str| Track {
            id: format!("t-{title}"),
            title: title.into(),
            artist: artist.into(),
            album: String::new(),
            duration_ms: 210_000,
            artwork_url: String::new(),
            provider: ProviderKind::Youtube,
            source_id: "vid".into(),
            external_url: String::new(),
            played_at: None,
            platform: None,
        };

        // Must NOT penalize substrings inside real words ("Alive", "Deliver", "Discover", "Recovery")
        for word_title in ["Alive", "Deliver", "Discover", "Recovery"] {
            let studio = make(word_title, "Artist A");
            let live_ver = make(&format!("{word_title} (Live)"), "Artist A");
            let cover_ver = make(&format!("{word_title} (Cover)"), "Artist A");
            let s_studio = providers::score_candidate(word_title, "Artist A", 210_000, &studio);
            let s_live = providers::score_candidate(word_title, "Artist A", 210_000, &live_ver);
            let s_cover = providers::score_candidate(word_title, "Artist A", 210_000, &cover_ver);
            assert!(
                s_studio >= 120,
                "Expected full studio score for '{word_title}', got {s_studio}"
            );
            assert!(
                s_studio > s_live + 40 && s_studio > s_cover + 40,
                "Expected '{word_title}' studio ({s_studio}) >> live ({s_live}) & cover ({s_cover})"
            );
        }

        // Strict LRCLIB candidate selection must reject unrelated titles even if they have synced lyrics
        let unrelated = vec![
            serde_json::json!({
                "trackName": "Completely Different Song",
                "artistName": "BTS",
                "duration": 180.0,
                "syncedLyrics": "[00:01.00] Wrong lyrics"
            }),
            serde_json::json!({
                "trackName": "Random Remix",
                "artistName": "Other Artist",
                "duration": 180.0,
                "plainLyrics": "Wrong plain"
            }),
        ];
        assert!(
            lyrics::select_best_lrclib_candidate(&unrelated, "NORMAL", "BTS", Some(178_000))
                .is_none(),
            "Must never return unrelated LRCLIB entries"
        );

        // Should prefer matching artist + synced + close duration over non-synced or wrong artist
        let mixed = vec![
            serde_json::json!({
                "trackName": "NORMAL",
                "artistName": "Other Band",
                "duration": 178.0,
                "syncedLyrics": "[00:01.00] Cover"
            }),
            serde_json::json!({
                "trackName": "NORMAL",
                "artistName": "BTS",
                "duration": 240.0,
                "plainLyrics": "Plain only"
            }),
            serde_json::json!({
                "trackName": "NORMAL",
                "artistName": "BTS",
                "duration": 179.0,
                "syncedLyrics": "[00:01.00] Exact synced"
            }),
        ];
        let (picked, high_conf) =
            lyrics::select_best_lrclib_candidate(&mixed, "NORMAL", "BTS", Some(178_000))
                .expect("should pick exact synced BTS entry");
        assert!(high_conf);
        assert_eq!(
            picked.get("syncedLyrics").and_then(|v| v.as_str()),
            Some("[00:01.00] Exact synced")
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_v121_proxy_ssrf_redirect_warmed_head_hls_fifo_auth_and_yt_retries() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        // 1. HLS host FIFO/LRU cache capacity 32 preserves active recent hosts instead of bulk-clearing
        let mut hls_cache = stream_proxy::HlsHostCache::new();
        for i in 0..32 {
            hls_cache.insert(format!("cdn-{i}.sndcdn.com"));
        }
        assert_eq!(hls_cache.len(), 32);
        // Touch cdn-0 so it moves to the most-recent end, then insert cdn-32 (should evict cdn-1, NOT cdn-0)
        hls_cache.insert("cdn-0.sndcdn.com".into());
        hls_cache.insert("cdn-32.sndcdn.com".into());
        assert_eq!(hls_cache.len(), 32);
        assert!(hls_cache.contains("cdn-0.sndcdn.com"));
        assert!(hls_cache.contains("cdn-32.sndcdn.com"));
        assert!(!hls_cache.contains("cdn-1.sndcdn.com"));

        // 2. Mock upstream for: redirect-to-loopback SSRF, HLS segment Authorization forwarding,
        //    seed_warmed_head 0ms RAM serving, and YouTube player hard-unplayable 0-retry verification.
        let secret_hits = Arc::new(AtomicUsize::new(0));
        let yt_hard_hits = Arc::new(AtomicUsize::new(0));
        let yt_ab_hits = Arc::new(AtomicUsize::new(0));
        let upstream_stream_hits = Arc::new(AtomicUsize::new(0));

        let secret_hits_c = Arc::clone(&secret_hits);
        let yt_hard_c = Arc::clone(&yt_hard_hits);
        let yt_ab_c = Arc::clone(&yt_ab_hits);
        let stream_hits_c = Arc::clone(&upstream_stream_hits);

        let mock_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mock_addr = mock_listener.local_addr().unwrap();
        let redirect_target = format!("http://127.0.0.1:{}/secret", mock_addr.port());

        let mock_app = Router::new()
            .route(
                "/redir",
                get(move || {
                    let target = redirect_target.clone();
                    async move { (StatusCode::FOUND, [(header::LOCATION, target)]).into_response() }
                }),
            )
            .route(
                "/secret",
                get(move || {
                    let c = Arc::clone(&secret_hits_c);
                    async move {
                        c.fetch_add(1, Ordering::SeqCst);
                        (
                            StatusCode::OK,
                            [(header::CONTENT_TYPE, "audio/mpeg")],
                            b"SECRET".to_vec(),
                        )
                            .into_response()
                    }
                }),
            )
            .route(
                "/hls-seg-auth",
                get(|headers: HeaderMap| async move {
                    let auth = headers
                        .get(header::AUTHORIZATION)
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("");
                    if auth == "OAuth secret-go-token" {
                        (
                            StatusCode::OK,
                            [(header::CONTENT_TYPE, "video/MP2T")],
                            b"SEGMENT_BYTES_OK".to_vec(),
                        )
                            .into_response()
                    } else {
                        (StatusCode::UNAUTHORIZED, "missing auth").into_response()
                    }
                }),
            )
            .route(
                "/warmed-upstream",
                get(move || {
                    let c = Arc::clone(&stream_hits_c);
                    async move {
                        c.fetch_add(1, Ordering::SeqCst);
                        (StatusCode::OK, b"FALLBACK".to_vec()).into_response()
                    }
                }),
            )
            .route(
                "/yt-hard",
                axum::routing::post(move || {
                    let c = Arc::clone(&yt_hard_c);
                    async move {
                        c.fetch_add(1, Ordering::SeqCst);
                        axum::Json(serde_json::json!({
                            "playabilityStatus": {
                                "status": "LOGIN_REQUIRED",
                                "reason": "Sign in to confirm your age"
                            }
                        }))
                    }
                }),
            )
            .route(
                "/yt-ab",
                axum::routing::post(move || {
                    let c = Arc::clone(&yt_ab_c);
                    async move {
                        c.fetch_add(1, Ordering::SeqCst);
                        axum::Json(serde_json::json!({
                            "playabilityStatus": { "status": "OK" },
                            "streamingData": {}
                        }))
                    }
                }),
            );

        tokio::spawn(async move {
            let _ = axum::serve(mock_listener, mock_app).await;
        });

        // 2a. Production proxy rejects redirect from public hostname to 127.0.0.1 with 403
        let ssrf_client = Client::builder()
            .resolve("public.cadence.test", mock_addr)
            .build()
            .unwrap();
        let prod_proxy = StreamProxyHandle::start(ssrf_client.clone()).await.unwrap();
        let redir_stream_url = prod_proxy
            .register_stream(ResolvedStream {
                url: format!("http://public.cadence.test:{}/redir", mock_addr.port()),
                mime_type: "audio/mpeg".into(),
                bitrate: 128_000,
                is_hls: false,
                quality_label: "Test".into(),
                user_agent: "CadenceTest".into(),
                referer: None,
                auth_header: None,
                provider: ProviderKind::Radio,
                cached_at_epoch: 0,
                warmed_head: None,
            })
            .await;
        let plain_client = Client::new();
        let ssrf_resp = plain_client.get(&redir_stream_url).send().await.unwrap();
        assert_eq!(
            ssrf_resp.status().as_u16(),
            403,
            "Redirect to loopback must be blocked with 403"
        );
        let art_ssrf_url = format!(
            "{}/artwork?url={}",
            prod_proxy.base_url,
            url::form_urlencoded::byte_serialize(
                format!("http://public.cadence.test:{}/redir", mock_addr.port()).as_bytes()
            )
            .collect::<String>()
        );
        let art_resp = plain_client.get(&art_ssrf_url).send().await.unwrap();
        assert_eq!(
            art_resp.status().as_u16(),
            403,
            "Artwork redirect to loopback must be blocked with 403"
        );

        // 2b. seed_warmed_head serves both open `bytes=0-` AND bounded `bytes=0-15` from RAM (0 upstream hits!)
        let lb_proxy = StreamProxyHandle::start_allow_loopback_for_test(plain_client.clone())
            .await
            .unwrap();
        let warmed_url = format!("http://{mock_addr}/warmed-upstream");
        let head_bytes: Vec<u8> = (0u8..128u8).collect();
        assert!(
            lb_proxy
                .seed_warmed_head(stream_proxy::WarmedHead {
                    url: warmed_url.clone(),
                    content_type: "audio/mp4".into(),
                    bytes: head_bytes.clone(),
                    total_len: Some(4096),
                    cached_at_secs: std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .unwrap()
                        .as_secs(),
                })
                .await
        );
        let reg_warmed = lb_proxy
            .register_stream(ResolvedStream {
                url: warmed_url,
                mime_type: "audio/mp4".into(),
                bitrate: 128_000,
                is_hls: false,
                quality_label: "Warmed".into(),
                user_agent: "CadenceTest".into(),
                referer: None,
                auth_header: None,
                provider: ProviderKind::Youtube,
                cached_at_epoch: 0,
                warmed_head: None,
            })
            .await;

        let open_r = plain_client
            .get(&reg_warmed)
            .header(reqwest::header::RANGE, "bytes=0-")
            .send()
            .await
            .unwrap();
        assert_eq!(open_r.status().as_u16(), 206);
        assert_eq!(
            open_r.headers().get("content-range").and_then(|v| v.to_str().ok()),
            Some("bytes 0-127/4096")
        );
        assert_eq!(open_r.bytes().await.unwrap().as_ref(), &head_bytes[..]);

        let bounded_r = plain_client
            .get(&reg_warmed)
            .header(reqwest::header::RANGE, "bytes=0-15")
            .send()
            .await
            .unwrap();
        assert_eq!(bounded_r.status().as_u16(), 206);
        assert_eq!(
            bounded_r.headers().get("content-range").and_then(|v| v.to_str().ok()),
            Some("bytes 0-15/4096")
        );
        assert_eq!(bounded_r.bytes().await.unwrap().as_ref(), &head_bytes[0..=15]);
        assert_eq!(
            upstream_stream_hits.load(Ordering::SeqCst),
            0,
            "Both open and bounded head requests must hit RAM with 0 upstream requests"
        );

        // 2c. serve_hls_segment forwards Authorization header from spec.auth_header
        let hls_playlist_url = lb_proxy
            .register_stream(ResolvedStream {
                url: format!("http://{mock_addr}/playlist.m3u8"),
                mime_type: "application/vnd.apple.mpegurl".into(),
                bitrate: 160_000,
                is_hls: true,
                quality_label: "SC Auth HLS".into(),
                user_agent: "CadenceTest".into(),
                referer: None,
                auth_header: Some("OAuth secret-go-token".into()),
                provider: ProviderKind::Soundcloud,
                cached_at_epoch: 0,
                warmed_head: None,
            })
            .await;
        let token = hls_playlist_url
            .split("/hls/")
            .nth(1)
            .unwrap()
            .split('/')
            .next()
            .unwrap();
        let seg_target: String = url::form_urlencoded::byte_serialize(
            format!("http://{mock_addr}/hls-seg-auth").as_bytes(),
        )
        .collect();
        let seg_resp = plain_client
            .get(format!("{}/hls-seg/{token}?u={seg_target}", lb_proxy.base_url))
            .send()
            .await
            .unwrap();
        assert_eq!(
            seg_resp.status().as_u16(),
            200,
            "HLS segment must forward Authorization header"
        );
        assert_eq!(seg_resp.bytes().await.unwrap().as_ref(), b"SEGMENT_BYTES_OK");

        // 2d. YouTube resolver performs 0 retries on hard unplayable states, max 2 on OK-omitted-formats
        let acc = LinkedAccounts::default();
        let hard_res = providers::youtube::resolve_audio_stream_at_endpoint(
            &plain_client,
            &format!("http://{mock_addr}/yt-hard"),
            "dQw4w9WgXcQ",
            &acc,
        )
        .await;
        assert!(hard_res.is_err());
        assert_eq!(
            yt_hard_hits.load(Ordering::SeqCst),
            1,
            "Hard unplayable playabilityStatus must not retry"
        );

        let ab_res = providers::youtube::resolve_audio_stream_at_endpoint(
            &plain_client,
            &format!("http://{mock_addr}/yt-ab"),
            "dQw4w9WgXcQ",
            &acc,
        )
        .await;
        assert!(ab_res.is_err());
        assert_eq!(
            yt_ab_hits.load(Ordering::SeqCst),
            3,
            "OK status with omitted formats must cap at 3 fast attempts"
        );

        // 2e. lyrics::fetch_lyrics distinguishes authoritative LYRICS_NOT_FOUND from transient network errors
        let empty_err = lyrics::fetch_lyrics(&plain_client, "   ", "BTS", None, None)
            .await
            .unwrap_err();
        assert!(
            empty_err.starts_with(lyrics::LYRICS_NOT_FOUND_PREFIX),
            "Expected LYRICS_NOT_FOUND prefix, got: {empty_err}"
        );
        let dead_client = Client::builder()
            .resolve(
                "lrclib.net",
                std::net::SocketAddr::from(([127, 0, 0, 1], 1)),
            )
            .connect_timeout(std::time::Duration::from_millis(250))
            .build()
            .unwrap();
        let net_err = lyrics::fetch_lyrics(&dead_client, "NORMAL", "BTS", None, None)
            .await
            .unwrap_err();
        assert!(
            !net_err.starts_with(lyrics::LYRICS_NOT_FOUND_PREFIX),
            "Transient network errors must NOT carry LYRICS_NOT_FOUND prefix, got: {net_err}"
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn test_v121_normal_by_bts_live_stream_and_synced_lyrics() {
        let client = Client::builder()
            .connect_timeout(std::time::Duration::from_secs(20))
            .read_timeout(std::time::Duration::from_secs(25))
            .tcp_nodelay(true)
            .tcp_keepalive(std::time::Duration::from_secs(30))
            .http2_keep_alive_interval(Some(std::time::Duration::from_secs(20)))
            .http2_keep_alive_while_idle(true)
            .pool_max_idle_per_host(6)
            .pool_idle_timeout(std::time::Duration::from_secs(120))
            .build()
            .unwrap();
        let stream_client = Client::builder()
            .connect_timeout(std::time::Duration::from_secs(20))
            .tcp_nodelay(true)
            .tcp_keepalive(std::time::Duration::from_secs(30))
            .http2_keep_alive_interval(Some(std::time::Duration::from_secs(20)))
            .http2_keep_alive_while_idle(true)
            .pool_max_idle_per_host(6)
            .pool_idle_timeout(std::time::Duration::from_secs(120))
            .build()
            .unwrap();
        let accounts = LinkedAccounts::default();
        let cache = providers::new_stream_cache();

        let normal_bts = Track {
            id: "sfm-live-normal-bts".into(),
            title: "NORMAL".into(),
            artist: "BTS".into(),
            album: "ARIRANG".into(),
            duration_ms: 178_000,
            artwork_url: String::new(),
            provider: ProviderKind::StatsFm,
            source_id: "0".into(),
            external_url: String::new(),
            played_at: None,
            platform: None,
        };

        let t0 = std::time::Instant::now();
        let (stream_res, lyrics_res) = tokio::join!(
            providers::resolve_track_stream_with_gen(
                &client,
                &stream_client,
                &normal_bts,
                &cache,
                &accounts,
                true,
                None,
                None
            ),
            lyrics::fetch_lyrics(&client, "NORMAL", "BTS", Some("ARIRANG"), Some(178_000)),
        );
        let elapsed_ms = t0.elapsed().as_millis();

        let mut stream = stream_res.expect("NORMAL by BTS should resolve cleanly");
        let lyr = lyrics_res.expect("NORMAL by BTS lyrics should resolve cleanly");
        assert!(
            lyr.synced_lyrics.is_some(),
            "Expected synced lyrics for NORMAL by BTS"
        );
        assert!(
            elapsed_ms < 55_000,
            "Expected concurrent stream + lyrics resolution under 55s, got {elapsed_ms}ms"
        );

        let proxy = StreamProxyHandle::start(stream_client).await.unwrap();
        let had_warmed = if let Some(head) = stream.warmed_head.take() {
            proxy.seed_warmed_head(head).await
        } else {
            false
        };
        let proxy_url = proxy.register_stream(stream).await;

        let t_head = std::time::Instant::now();
        let resp = client
            .get(&proxy_url)
            .header(reqwest::header::RANGE, "bytes=0-")
            .send()
            .await
            .unwrap();
        let code = resp.status().as_u16();
        assert!(code == 200 || code == 206, "Expected 200/206, got {code}");
        let head_ms = t_head.elapsed().as_millis();
        println!(
            "NORMAL by BTS live check: total={elapsed_ms}ms | warmed_head={had_warmed} | first_range_ms={head_ms}ms | synced_len={}",
            lyr.synced_lyrics.as_ref().map(|s| s.len()).unwrap_or(0)
        );
    }

    #[test]
    fn test_v122_bug_predator_regressions() {
        // 1. Transient YouTube bot-check is Retryable; permanent age/private blocks remain HardUnplayable
        assert!(
            !providers::youtube::is_hard_unplayable_response(
                "LOGIN_REQUIRED",
                "Sign in to confirm you’re not a bot"
            ),
            "Transient bot-check LOGIN_REQUIRED must be retryable"
        );
        assert!(
            !providers::youtube::is_hard_unplayable_response(
                "LOGIN_REQUIRED",
                "Sign in to confirm you're not a bot"
            )
        );
        assert!(
            providers::youtube::is_hard_unplayable_response(
                "LOGIN_REQUIRED",
                "Sign in to confirm your age"
            ),
            "Age-gated LOGIN_REQUIRED must remain hard unplayable"
        );
        assert!(providers::youtube::is_hard_unplayable_response("UNPLAYABLE", "Video unavailable"));

        // 2. Remix + Remaster + Diacritic + Collab lyrics matching & wrong-artist rejection
        let remix_items = vec![serde_json::json!({
            "trackName": "The Weekend - Funk Wav Remix",
            "artistName": "SZA, Calvin Harris, Funk Wav",
            "duration": 171.0,
            "syncedLyrics": "[00:10.00] You say you got a girl"
        })];
        let (hit, high) = lyrics::select_best_lrclib_candidate(
            &remix_items,
            "The Weekend (Funk Wav Remix)",
            "SZA, Calvin Harris",
            Some(171_000),
        )
        .expect("Must match Funk Wav Remix synced lyrics");
        assert!(high);
        assert_eq!(hit["trackName"], "The Weekend - Funk Wav Remix");

        assert_eq!(
            lyrics::clean_title("Bohemian Rhapsody - Remastered 2011"),
            "Bohemian Rhapsody"
        );
        assert_eq!(
            lyrics::base_title_without_version("The Weekend (Funk Wav Remix)"),
            "The Weekend"
        );

        let diacritic_items = vec![serde_json::json!({
            "trackName": "APT",
            "artistName": "ROSÉ, Bruno Mars",
            "duration": 170.0,
            "syncedLyrics": "[00:05.00] Apateu apateu"
        })];
        assert!(
            lyrics::select_best_lrclib_candidate(
                &diacritic_items,
                "APT.",
                "ROSE, Bruno Mars",
                Some(170_000),
            )
            .is_some(),
            "Diacritic-folded artist match ROSÉ <-> ROSE must succeed"
        );

        let wrong_artist_items = vec![serde_json::json!({
            "trackName": "Home",
            "artistName": "Michael Bublé",
            "duration": 225.0,
            "syncedLyrics": "[00:10.00] Another summer day"
        })];
        assert!(
            lyrics::select_best_lrclib_candidate(
                &wrong_artist_items,
                "Home",
                "BTS",
                Some(234_000),
            )
            .is_none(),
            "Short generic title must NOT match unrelated artist"
        );

        // 3. JioSaavn / knockoff instrumental penalty
        let knockoff = Track {
            id: "js-knockoff".into(),
            title: "The Weekend (Originally Performed by SZA) [Instrumental]".into(),
            artist: "Karaoke Band".into(),
            album: String::new(),
            duration_ms: 171_000,
            artwork_url: String::new(),
            provider: ProviderKind::Jiosaavn,
            source_id: "x".into(),
            external_url: String::new(),
            played_at: None,
            platform: None,
        };
        let real_sc = Track {
            id: "sc-real".into(),
            title: "The Weekend (Funk Wav Remix)".into(),
            artist: "SZA".into(),
            album: String::new(),
            duration_ms: 171_000,
            artwork_url: String::new(),
            provider: ProviderKind::Soundcloud,
            source_id: "id:123".into(),
            external_url: String::new(),
            played_at: None,
            platform: None,
        };
        let k_score = providers::score_candidate("The Weekend (Funk Wav Remix)", "SZA", 171_000, &knockoff);
        let r_score = providers::score_candidate("The Weekend (Funk Wav Remix)", "SZA", 171_000, &real_sc);
        assert!(k_score < 0, "Expected knockoff negative score, got {k_score}");
        assert!(r_score > 100, "Expected real SoundCloud match > 100, got {r_score}");

        // 4. Word-boundary check does not reject legitimate words containing banned substrings
        assert!(providers::youtube::is_official_music_track(
            "Reverberation",
            "The 13th Floor Elevators",
            "Easter Everywhere",
            180_000,
            Some("MUSIC_VIDEO_TYPE_ATV"),
            None,
        ));
        assert!(!providers::youtube::is_official_music_track(
            "The Weekend (Slowed + Reverb)",
            "Random User",
            "",
            180_000,
            None,
            None,
        ));

        // 5. HLS segment auth forwarding stays scoped to origin/SoundCloud hosts (never leaks to S3/CloudFront)
        assert!(stream_proxy::should_forward_segment_auth(
            "https://cf-hls-media.sndcdn.com/playlist.m3u8",
            "cf-hls-media.sndcdn.com"
        ));
        assert!(stream_proxy::should_forward_segment_auth(
            "https://cf-hls-media.sndcdn.com/playlist.m3u8",
            "api-v2.soundcloud.com"
        ));
        assert!(!stream_proxy::should_forward_segment_auth(
            "https://cf-hls-media.sndcdn.com/playlist.m3u8",
            "d12345.cloudfront.net"
        ));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn test_v122_ten_track_playback_and_lyrics_stress_live() {
        let client = Client::builder()
            .connect_timeout(std::time::Duration::from_secs(20))
            .read_timeout(std::time::Duration::from_secs(25))
            .tcp_nodelay(true)
            .tcp_keepalive(std::time::Duration::from_secs(30))
            .http2_keep_alive_interval(Some(std::time::Duration::from_secs(20)))
            .http2_keep_alive_while_idle(true)
            .pool_max_idle_per_host(6)
            .pool_idle_timeout(std::time::Duration::from_secs(120))
            .build()
            .unwrap();
        let accounts = LinkedAccounts::default();
        let cache = providers::new_stream_cache();

        let suite: &[(&str, &str, ProviderKind, &str, u64)] = &[
            ("The Weekend (Funk Wav Remix)", "SZA, Calvin Harris", ProviderKind::Youtube, "JPorwNZZoY4", 171_000),
            ("Blinding Lights", "The Weeknd", ProviderKind::Youtube, "4NRXx6U8ABQ", 200_000),
            ("Die With A Smile", "Lady Gaga, Bruno Mars", ProviderKind::Youtube, "kPa7bsKwL-c", 251_000),
            ("APT.", "ROSÉ, Bruno Mars", ProviderKind::Youtube, "ekr2nIex040", 170_000),
            ("Bohemian Rhapsody - Remastered 2011", "Queen", ProviderKind::StatsFm, "0", 354_000),
            ("Get Lucky", "Daft Punk", ProviderKind::Spotify, "Get Lucky Daft Punk", 248_000),
            ("Nights", "Frank Ocean", ProviderKind::StatsFm, "0", 307_000),
            ("Levitating", "Dua Lipa", ProviderKind::StatsFm, "0", 203_000),
            ("Starboy", "The Weeknd, Daft Punk", ProviderKind::StatsFm, "0", 230_000),
            ("As It Was", "Harry Styles", ProviderKind::StatsFm, "0", 167_000),
        ];

        let mut stream_ok = 0usize;
        let mut lyrics_ok = 0usize;
        for (idx, (title, artist, prov, sid, dur)) in suite.iter().enumerate() {
            let tr = Track {
                id: format!("stress-{idx}"),
                title: (*title).into(),
                artist: (*artist).into(),
                album: String::new(),
                duration_ms: *dur,
                artwork_url: String::new(),
                provider: *prov,
                source_id: (*sid).into(),
                external_url: String::new(),
                played_at: None,
                platform: None,
            };
            let t0 = std::time::Instant::now();
            let (s_res, l_res) = tokio::join!(
                providers::resolve_track_stream(&client, &tr, &cache, &accounts, true, None),
                lyrics::fetch_lyrics(&client, title, artist, None, Some(*dur)),
            );
            let ms = t0.elapsed().as_millis();
            match &s_res {
                Ok(st) => {
                    stream_ok += 1;
                    println!("[OK stream {ms}ms] {title} -> {:?} ({})", st.provider, st.quality_label);
                }
                Err(e) => println!("[FAIL stream {ms}ms] {title} -> {e}"),
            }
            match &l_res {
                Ok(ly) => {
                    lyrics_ok += 1;
                    println!(
                        "  [OK lyrics] {title} -> {} (synced={} plain={})",
                        ly.source,
                        ly.synced_lyrics.is_some(),
                        ly.plain_lyrics.is_some()
                    );
                }
                Err(e) => println!("  [FAIL lyrics] {title} -> {e}"),
            }
        }
        assert_eq!(stream_ok, suite.len(), "All {}/{} tracks must resolve playable audio", stream_ok, suite.len());
        assert_eq!(lyrics_ok, suite.len(), "All {}/{} tracks must resolve lyrics", lyrics_ok, suite.len());
    }

    #[tokio::test]
    async fn test_v123_prefetch_cancel_partial_warm_and_diacritic_scoring() {
        use std::io::{Read, Write};

        // 1. Partial warm-head read must NOT discard a verified 206 stream
        let mock_listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let mock_addr = mock_listener.local_addr().unwrap();
        std::thread::spawn(move || {
            for stream in mock_listener.incoming().flatten() {
                std::thread::spawn(move || {
                    let mut sock = stream;
                    let mut req_buf = [0u8; 1024];
                    let _ = sock.read(&mut req_buf);
                    let hdrs = concat!(
                        "HTTP/1.1 206 Partial Content\r\n",
                        "Content-Type: audio/mp4\r\n",
                        "Content-Range: bytes 0-199999/200000\r\n",
                        "Content-Length: 200000\r\n",
                        "Connection: close\r\n\r\n"
                    );
                    let _ = sock.write_all(hdrs.as_bytes());
                    let _ = sock.write_all(&[0x41u8; 2048]);
                    let _ = sock.flush();
                    std::thread::sleep(std::time::Duration::from_secs(6));
                });
            }
        });

        let media_client = Client::builder()
            .resolve("media.cadence.test", mock_addr)
            .build()
            .unwrap();
        let probed = providers::youtube::probe_and_warm_open_range(
            &media_client,
            &format!("http://media.cadence.test:{}/slow-body", mock_addr.port()),
            "CadenceTest",
            "audio/mp4",
            std::time::Duration::from_secs(5),
        )
        .await;
        let (final_url, warmed) = probed.expect("Verified 206 stream must survive slow body read");
        assert!(final_url.contains("/slow-body"));
        let head = warmed.expect("Initial 2 KB prefix should still populate WarmedHead");
        assert_eq!(head.bytes.len(), 2048);
        assert_eq!(head.total_len, Some(200_000));

        // 2. Background prefetch cancels immediately (<400ms) when next_play_generation() fires
        let hold_listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let hold_addr = hold_listener.local_addr().unwrap();
        std::thread::spawn(move || {
            for sock in hold_listener.incoming().flatten() {
                std::thread::spawn(move || {
                    let _keep = sock;
                    std::thread::sleep(std::time::Duration::from_secs(10));
                });
            }
        });
        let blackhole = Client::builder()
            .resolve("music.youtube.com", hold_addr)
            .resolve("www.youtube.com", hold_addr)
            .resolve("api-v2.soundcloud.com", hold_addr)
            .resolve("soundcloud.com", hold_addr)
            .build()
            .unwrap();
        let slow_track = Track {
            id: "v123-prefetch-cancel".into(),
            title: "Cancel Me Fast".into(),
            artist: "Test Artist".into(),
            album: String::new(),
            duration_ms: 180_000,
            artwork_url: String::new(),
            provider: ProviderKind::StatsFm,
            source_id: "0".into(),
            external_url: String::new(),
            played_at: None,
            platform: None,
        };
        let cache = providers::new_stream_cache();
        let accounts = LinkedAccounts::default();
        let pf_task = tokio::spawn({
            let c = blackhole.clone();
            let cache = cache.clone();
            async move {
                providers::resolve_track_stream_prefetch(&c, &c, &slow_track, &cache, &accounts)
                    .await
            }
        });
        tokio::time::sleep(std::time::Duration::from_millis(30)).await;
        let t_cancel = std::time::Instant::now();
        let _ = providers::next_play_generation();
        let pf_res = tokio::time::timeout(std::time::Duration::from_secs(1), pf_task)
            .await
            .expect("Prefetch must cancel promptly on next_play_generation()")
            .unwrap();
        assert!(
            pf_res.is_err() && t_cancel.elapsed() < std::time::Duration::from_millis(400),
            "Expected fast superseded cancel, got {:?} in {:?}",
            pf_res,
            t_cancel.elapsed()
        );

        // 3. Diacritic-folded candidate scoring matches accented <-> ASCII titles and artists equally
        let accented = Track {
            id: "yt-rose".into(),
            title: "APT.".into(),
            artist: "ROSÉ & Bruno Mars".into(),
            album: String::new(),
            duration_ms: 170_000,
            artwork_url: String::new(),
            provider: ProviderKind::Youtube,
            source_id: "ekr2nIex040".into(),
            external_url: String::new(),
            played_at: None,
            platform: None,
        };
        let s_ascii = providers::score_candidate("APT.", "ROSE", 170_000, &accented);
        let s_accent = providers::score_candidate("APT.", "ROSÉ", 170_000, &accented);
        assert_eq!(s_ascii, s_accent, "Diacritic-folded score must match ASCII score");
        assert!(s_ascii >= 100, "Expected strong match score, got {s_ascii}");
    }

    #[test]
    fn test_encrypted_vault_crypto_guest_migration_and_crdt_merge() {
        use crate::account_crypto::{
            derive_keys, normalize_username, open_vault_bytes, random_salt_16, seal_vault_bytes,
            validate_password, KdfParams, SECRET_FIELD_PREFIX,
        };
        use crate::account_sync::{merge_portable_profiles, PortableProfileV1};
        use crate::models::{PersistedState, Playlist};

        assert_eq!(normalize_username("  Julio.Music  ").unwrap(), "julio.music");
        assert!(normalize_username("ab").is_err());
        assert!(normalize_username("bad user!").is_err());
        assert!(validate_password("short").is_err());
        assert!(validate_password("CorrectHorseBatteryStaple").is_ok());

        // 1. Argon2id + HKDF dual-key split & AES-256-GCM AAD verification
        let salt = random_salt_16();
        let params = KdfParams::default();
        let keys = derive_keys("julio.music", "SuperSecretPass99!", &salt, &params).unwrap();
        assert_ne!(&*keys.vault_key, &*keys.auth_secret);

        let payload = br#"{"favorites":["secret-song"],"spotifyToken":"tok_super_secret"}"#;
        let (nonce, ct) = seal_vault_bytes(&keys.vault_key, "julio.music", 1, payload).unwrap();
        assert!(!ct.contains("secret-song"));
        assert!(!ct.contains("tok_super_secret"));
        let opened = open_vault_bytes(&keys.vault_key, "julio.music", 1, &nonce, &ct).unwrap();
        assert_eq!(opened, payload);

        // Wrong revision AAD or wrong password must fail authentication tag
        assert!(open_vault_bytes(&keys.vault_key, "julio.music", 2, &nonce, &ct).is_err());
        let bad_keys = derive_keys("julio.music", "WrongPassword99!", &salt, &params).unwrap();
        assert!(open_vault_bytes(&bad_keys.vault_key, "julio.music", 1, &nonce, &ct).is_err());

        // 2. Guest state.json plaintext token auto-migration to enc:v1:
        let tmp_dir = std::env::temp_dir().join(format!(
            "cadence-vault-test-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let _ = std::fs::create_dir_all(&tmp_dir);
        let state_path = tmp_dir.join("state.json");
        let mut legacy = PersistedState::default();
        legacy.statsfm_token = "sfm_live_bearer_xyz".into();
        legacy.accounts.spotify_token = "sp_secret_abc".into();
        std::fs::write(&state_path, serde_json::to_vec(&legacy).unwrap()).unwrap();

        let store = Store::open_at(state_path.clone());
        let loaded = store.get();
        assert_eq!(loaded.statsfm_token, "sfm_live_bearer_xyz");
        assert_eq!(loaded.accounts.spotify_token, "sp_secret_abc");
        let raw_on_disk = std::fs::read_to_string(&state_path).unwrap();
        assert!(
            !raw_on_disk.contains("sfm_live_bearer_xyz") && !raw_on_disk.contains("sp_secret_abc"),
            "Plaintext secrets must not remain on disk after auto-migration"
        );
        assert!(raw_on_disk.contains(SECRET_FIELD_PREFIX));

        // 3. CRDT merge: offline playlist additions on both clients + favorite tombstone + per-device volume isolation
        let track = |id: &str| Track {
            id: id.into(),
            title: format!("Song {id}"),
            artist: "Artist".into(),
            album: String::new(),
            duration_ms: 180_000,
            artwork_url: String::new(),
            provider: ProviderKind::Youtube,
            source_id: id.into(),
            external_url: String::new(),
            played_at: None,
            platform: None,
        };
        let mut base_state = PersistedState::default();
        base_state.favorites = vec![track("t1"), track("t2")];
        base_state.volume = 0.45;
        let base_prof = PortableProfileV1::from_persisted(&base_state, 1000);

        // Client A (Windows) removes t1, adds playlist A, sets theme midnight
        let mut state_a = base_state.clone();
        state_a.favorites = vec![track("t2")];
        state_a.playlists.push(Playlist {
            id: "pl-win".into(),
            name: "Windows Mix".into(),
            created_at: "2026-12-10T00:00:00Z".into(),
            updated_at_ms: 2000,
            source: String::new(),
            artwork_url: String::new(),
            tracks: vec![track("t2")],
        });
        state_a.theme_id = "midnight-aurora".into();
        let (prof_a, _) = base_prof.apply_local_mutation(&state_a, 2000);

        // Client B (Android) keeps t1/t2, adds t3, adds playlist B, sets different EQ
        let mut state_b = base_state.clone();
        state_b.favorites = vec![track("t1"), track("t2"), track("t3")];
        state_b.playlists.push(Playlist {
            id: "pl-android".into(),
            name: "Android Commute".into(),
            created_at: "2026-12-10T00:00:01Z".into(),
            updated_at_ms: 2100,
            source: String::new(),
            artwork_url: String::new(),
            tracks: vec![track("t3")],
        });
        state_b.eq.preset = "Deep Bass".into();
        state_b.volume = 1.0;
        state_b.appearance.performance_mode = "eco".into();
        let (prof_b, _) = base_prof.apply_local_mutation(&state_b, 2100);

        let merged_ab = merge_portable_profiles(&prof_a, &prof_b, 2200);
        let merged_ba = merge_portable_profiles(&prof_b, &prof_a, 2200);
        let fav_ids_ab: Vec<&str> = merged_ab.favorites.iter().map(|t| t.id.as_str()).collect();
        let fav_ids_ba: Vec<&str> = merged_ba.favorites.iter().map(|t| t.id.as_str()).collect();
        assert_eq!(fav_ids_ab, fav_ids_ba, "CRDT merge must be commutative");
        assert!(!fav_ids_ab.contains(&"t1"), "Deleted favorite tombstone must hold");
        assert!(fav_ids_ab.contains(&"t2") && fav_ids_ab.contains(&"t3"));
        assert_eq!(merged_ab.playlists.len(), 2, "Both offline playlists must survive");
        assert_eq!(merged_ab.theme_id, "midnight-aurora");
        assert_eq!(merged_ab.eq.preset, "Deep Bass");

        // Device-local fields on Android (volume 1.0, eco) must stay untouched when applying merged profile
        let applied_android = merged_ab.apply_to_device_state(&state_b);
        assert!((applied_android.volume - 1.0).abs() < 0.001);
        assert_eq!(applied_android.appearance.performance_mode, "eco");

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn test_bug_fixes_lyrics_statsfm_chords_listenbrainz() {
        assert_eq!(lyrics::primary_artist_name(", Leading Comma"), ", Leading Comma");
        assert_eq!(
            statsfm::normalize_handle("https://STATS.FM/user/Sjoerd/?tab=top"),
            "Sjoerd"
        );
        assert_eq!(chords::clean_chord_title("(Official Audio)"), "(Official Audio)");
    }

    #[tokio::test]
    async fn test_live_two_client_encrypted_sync_e2e() {
        use crate::account_sync::AccountManager;
        use crate::models::{PersistedState, Playlist};
        use std::io::{BufRead, BufReader};
        use std::process::{Command, Stdio};

        let server_script = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("sync-server")
            .join("dev-server.mjs");
        assert!(
            server_script.exists(),
            "sync-server/dev-server.mjs must exist at {:?}",
            server_script
        );

        let base_tmp = std::env::temp_dir().join(format!(
            "cadence-e2e-sync-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let dir_a = base_tmp.join("client-a");
        let dir_b = base_tmp.join("client-b");
        let dir_c = base_tmp.join("client-c");
        let server_data = base_tmp.join("server-data.json");
        std::fs::create_dir_all(&dir_a).unwrap();
        std::fs::create_dir_all(&dir_b).unwrap();
        std::fs::create_dir_all(&dir_c).unwrap();

        struct ChildGuard(std::process::Child);
        impl Drop for ChildGuard {
            fn drop(&mut self) {
                let _ = self.0.kill();
                let _ = self.0.wait();
            }
        }

        let mut child = Command::new("node")
            .arg(&server_script)
            .env("PORT", "0")
            .env("SYNC_DATA_FILE", &server_data)
            .env("SYNC_DISABLE_RATE_LIMIT", "1")
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn node sync-server/dev-server.mjs");

        let stdout = child.stdout.take().expect("capture server stdout");
        let _guard = ChildGuard(child);
        let mut reader = BufReader::new(stdout);
        let mut line = String::new();
        reader.read_line(&mut line).expect("read server listen banner");
        let server_url = line
            .split_whitespace()
            .find(|tok| tok.starts_with("http://127.0.0.1:"))
            .expect("extract loopback URL from banner")
            .to_string();

        let client = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(10))
            .build()
            .unwrap();

        let mk_track = |id: &str, title: &str| Track {
            id: id.into(),
            title: title.into(),
            artist: "Cadence Artist".into(),
            album: "Vault Sessions".into(),
            duration_ms: 210_000,
            artwork_url: String::new(),
            provider: ProviderKind::Youtube,
            source_id: id.into(),
            external_url: String::new(),
            played_at: None,
            platform: None,
        };

        // 1. Client A registers with Guest data migrated into encrypted vault
        let mgr_a = AccountManager::open(dir_a.clone());
        let mut guest_a = PersistedState::default();
        guest_a.favorites.push(mk_track("fav-secret-1", "SecretStarlightSong"));
        guest_a.statsfm_token = "sfm_ultra_secret_token_999".into();
        guest_a.theme_id = "solar-silk".into();
        guest_a.volume = 0.42;

        let reg = mgr_a
            .register(
                &client,
                "e2e_user",
                "InitialVaultPass#2026",
                &guest_a,
                true,
                true,
                None,
                Some(&server_url),
            )
            .await
            .expect("Client A register");
        assert!(reg.status.signed_in);
        assert_eq!(reg.status.sync_state, "synced");
        assert_eq!(reg.status.revision, 1);

        // 2. Zero-plaintext scan across EVERY file in Client A's data dir AND sync-server persistence JSON
        fn collect_files(dir: &std::path::Path, out: &mut Vec<std::path::PathBuf>) {
            if let Ok(entries) = std::fs::read_dir(dir) {
                for entry in entries.flatten() {
                    let p = entry.path();
                    if p.is_dir() {
                        collect_files(&p, out);
                    } else {
                        out.push(p);
                    }
                }
            }
        }
        let mut client_files = Vec::new();
        collect_files(&dir_a, &mut client_files);
        assert!(
            client_files
                .iter()
                .any(|p| p.extension().and_then(|e| e.to_str()) == Some("cvlt")),
            "Client A must persist an encrypted .cvlt vault file (found: {:?})",
            client_files
        );
        let server_bytes = std::fs::read(&server_data).unwrap();
        let needles = [
            "SecretStarlightSong",
            "sfm_ultra_secret_token_999",
            "InitialVaultPass#2026",
            "solar-silk",
        ];
        for file_path in &client_files {
            let bytes = std::fs::read(file_path).unwrap();
            let lossy = String::from_utf8_lossy(&bytes);
            for needle in needles {
                assert!(
                    !lossy.contains(needle),
                    "Client file {:?} leaked plaintext {needle}",
                    file_path
                );
            }
        }
        let server_lossy = String::from_utf8_lossy(&server_bytes);
        for needle in needles {
            assert!(
                !server_lossy.contains(needle),
                "Sync server storage leaked plaintext {needle}"
            );
        }

        // 3. Client B (Android-like local volume=1.0, eco, distinct untouched Guest library) signs in
        let mgr_b = AccountManager::open(dir_b.clone());
        let mut guest_b = PersistedState::default();
        guest_b.favorites.push(mk_track("guest-b-only", "LocalGuestAnthem"));
        guest_b.volume = 1.0;
        guest_b.appearance.performance_mode = "eco".into();

        let sign_b = mgr_b
            .sign_in(
                &client,
                "e2e_user",
                "InitialVaultPass#2026",
                &guest_b,
                false,
                true,
                None,
                Some(&server_url),
            )
            .await
            .expect("Client B sign in");
        assert_eq!(sign_b.state.favorites.len(), 1);
        assert_eq!(sign_b.state.favorites[0].title, "SecretStarlightSong");
        assert_eq!(sign_b.state.statsfm_token, "sfm_ultra_secret_token_999");
        assert_eq!(sign_b.state.theme_id, "solar-silk");
        // Device-local fields preserved on Client B
        assert!((sign_b.state.volume - 1.0).abs() < 0.001);
        assert_eq!(sign_b.state.appearance.performance_mode, "eco");

        // 4. Offline concurrent edits on Client A & Client B -> 409 Conflict + CRDT merge convergence
        let mut next_a = reg.state.clone();
        next_a.favorites.push(mk_track("fav-from-a", "DesktopTrackA"));
        next_a.playlists.push(Playlist {
            id: "pl-desktop".into(),
            name: "Desktop Playlist".into(),
            created_at: "2026-12-10T00:00:00Z".into(),
            updated_at_ms: 5000,
            source: String::new(),
            artwork_url: String::new(),
            tracks: vec![mk_track("fav-from-a", "DesktopTrackA")],
        });
        mgr_a.record_signed_in_save(&next_a).unwrap();

        let mut next_b = sign_b.state.clone();
        next_b.favorites.push(mk_track("fav-from-b", "MobileTrackB"));
        next_b.playlists.push(Playlist {
            id: "pl-mobile".into(),
            name: "Mobile Playlist".into(),
            created_at: "2026-12-10T00:00:01Z".into(),
            updated_at_ms: 5100,
            source: String::new(),
            artwork_url: String::new(),
            tracks: vec![mk_track("fav-from-b", "MobileTrackB")],
        });
        mgr_b.record_signed_in_save(&next_b).unwrap();

        // Client A syncs first -> rev 2
        let sync_a1 = mgr_a.sync_now(&client, &next_a).await.expect("Client A sync 1");
        assert_eq!(sync_a1.status.revision, 2);

        // Client B syncs next -> hits 409 Conflict, auto-merges CRDT, pushes rev 3
        let sync_b1 = mgr_b.sync_now(&client, &next_b).await.expect("Client B sync 1 (409 merge)");
        assert_eq!(sync_b1.status.revision, 3);
        let merged_b = sync_b1.state.expect("Client B merged state");
        assert_eq!(merged_b.favorites.len(), 3);
        assert_eq!(merged_b.playlists.len(), 2);

        // Client A pulls rev 3 -> converges identically
        let sync_a2 = mgr_a.sync_now(&client, &next_a).await.expect("Client A sync 2");
        assert_eq!(sync_a2.status.revision, 3);
        let merged_a = sync_a2.state.expect("Client A converged state");
        assert_eq!(merged_a.favorites.len(), 3);
        assert_eq!(merged_a.playlists.len(), 2);

        // 5. Password rotation on Client A -> old password rejected on Client C, new password unlocks rev 4
        let rot = mgr_a
            .change_password(&client, "InitialVaultPass#2026", "RotatedVaultPass#2027")
            .await
            .expect("rotate password");
        assert_eq!(rot.revision, 4);

        let mgr_c = AccountManager::open(dir_c.clone());
        assert!(
            mgr_c
                .sign_in(
                    &client,
                    "e2e_user",
                    "InitialVaultPass#2026",
                    &PersistedState::default(),
                    false,
                    false,
                    None,
                    Some(&server_url),
                )
                .await
                .is_err(),
            "Old password must fail after rotation"
        );
        let sign_c = mgr_c
            .sign_in(
                &client,
                "e2e_user",
                "RotatedVaultPass#2027",
                &PersistedState::default(),
                false,
                false,
                None,
                Some(&server_url),
            )
            .await
            .expect("Client C sign in with rotated password");
        assert_eq!(sign_c.state.favorites.len(), 3);
        assert_eq!(sign_c.state.playlists.len(), 2);

        // 6. Client B signs out -> restores untouched local Guest library
        let out_b = mgr_b
            .sign_out(&client, guest_b.clone())
            .await
            .expect("Client B sign out");
        assert!(!out_b.status.signed_in);
        assert_eq!(out_b.status.mode, "guest");
        assert_eq!(out_b.state.favorites.len(), 1);
        assert_eq!(out_b.state.favorites[0].title, "LocalGuestAnthem");

        // 7. Client A deletes account -> server removes account, Client A returns to Guest Mode
        let del_a = mgr_a
            .delete_account(&client, "RotatedVaultPass#2027", guest_a.clone())
            .await
            .expect("Client A delete account");
        assert!(!del_a.status.signed_in);
        assert_eq!(del_a.status.mode, "guest");

        let _ = std::fs::remove_dir_all(&base_tmp);
    }

    #[tokio::test]
    async fn test_v124_po_token_tail_reject_proxy_auto_resume_and_embed_route() {
        use std::io::{Read, Write};
        use std::sync::atomic::{AtomicUsize, Ordering};

        // 1. PO-token-gated upstream: 206 on bytes=0-98303, 403 on open-ended tail range -> MUST reject
        let po_listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let po_addr = po_listener.local_addr().unwrap();
        std::thread::spawn(move || {
            for stream in po_listener.incoming().flatten() {
                std::thread::spawn(move || {
                    let mut sock = stream;
                    let mut buf = [0u8; 2048];
                    let n = sock.read(&mut buf).unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]);
                    if req.contains("bytes=0-98303") {
                        let body = vec![0x55u8; 98304];
                        let hdrs = format!(
                            "HTTP/1.1 206 Partial Content\r\nContent-Type: audio/mp4\r\nContent-Range: bytes 0-98303/1050000\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            body.len()
                        );
                        let _ = sock.write_all(hdrs.as_bytes());
                        let _ = sock.write_all(&body);
                    } else {
                        let _ = sock.write_all(
                            b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                        );
                    }
                    let _ = sock.flush();
                });
            }
        });

        let media_client = Client::builder()
            .resolve("po-test.cadence.test", po_addr)
            .build()
            .unwrap();
        let po_res = providers::youtube::probe_and_warm_open_range(
            &media_client,
            &format!("http://po-test.cadence.test:{}/gated", po_addr.port()),
            "CadenceTest",
            "audio/mp4",
            std::time::Duration::from_secs(5),
        )
        .await;
        assert!(
            po_res.is_none(),
            "PO-token-gated 403 tail range must be rejected immediately so failover triggers"
        );

        // 2. Mid-body upstream TCP drop auto-resumes transparently inside StreamProxy
        let full_body: Vec<u8> = (0..100_000usize).map(|i| ((i * 31) % 251) as u8).collect();
        let full_body_srv = full_body.clone();
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_srv = hits.clone();
        let drop_listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let drop_addr = drop_listener.local_addr().unwrap();
        std::thread::spawn(move || {
            for stream in drop_listener.incoming().flatten() {
                let data = full_body_srv.clone();
                let counter = hits_srv.clone();
                std::thread::spawn(move || {
                    let mut sock = stream;
                    let mut buf = [0u8; 2048];
                    let n = sock.read(&mut buf).unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let attempt = counter.fetch_add(1, Ordering::SeqCst);

                    // Parse requested Range start if present
                    let start: usize = req
                        .lines()
                        .find_map(|line| {
                            let low = line.to_ascii_lowercase();
                            let rest = low.strip_prefix("range: bytes=")?;
                            rest.split('-').next()?.trim().parse::<usize>().ok()
                        })
                        .unwrap_or(0);
                    let end_incl = data.len() - 1;
                    let slice = &data[start..=end_incl];
                    let hdrs = format!(
                        "HTTP/1.1 206 Partial Content\r\nContent-Type: audio/mp4\r\nAccept-Ranges: bytes\r\nContent-Range: bytes {}-{}/{}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        start,
                        end_incl,
                        data.len(),
                        slice.len()
                    );
                    let _ = sock.write_all(hdrs.as_bytes());
                    if attempt == 0 {
                        // Drop socket abruptly after 12 KB to simulate Windows SChannel / CDN mid-body reset
                        let _ = sock.write_all(&slice[..12_000]);
                        let _ = sock.flush();
                    } else {
                        let _ = sock.write_all(slice);
                        let _ = sock.flush();
                    }
                });
            }
        });

        let client = Client::new();
        let proxy = StreamProxyHandle::start_allow_loopback_for_test(client.clone())
            .await
            .unwrap();
        let spec = ResolvedStream {
            url: format!("http://{drop_addr}/flaky"),
            mime_type: "audio/mp4".into(),
            bitrate: 128_000,
            is_hls: false,
            quality_label: "Test".into(),
            user_agent: "CadenceTest".into(),
            referer: None,
            auth_header: None,
            provider: ProviderKind::Youtube,
            cached_at_epoch: 0,
            warmed_head: None,
        };
        let proxy_url = proxy.register_stream(spec).await;
        let resp = client
            .get(&proxy_url)
            .header(reqwest::header::RANGE, "bytes=0-")
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status().as_u16(), 206);
        let received = resp.bytes().await.unwrap();
        assert_eq!(received.len(), full_body.len(), "Auto-resume must deliver full byte range");
        assert_eq!(&received[..], &full_body[..], "Resumed bytes must be bit-exact");
        assert!(hits.load(Ordering::SeqCst) >= 2, "Expected at least 1 transparent reconnect");

        // 3. /yt-embed/{video_id} route validation & registration
        let embed_spec = ResolvedStream {
            url: "yt-embed:hVAZas6BKY8".into(),
            mime_type: "text/html".into(),
            bitrate: 128_000,
            is_hls: false,
            quality_label: "YouTube Embed".into(),
            user_agent: "CadenceTest".into(),
            referer: None,
            auth_header: None,
            provider: ProviderKind::Youtube,
            cached_at_epoch: 0,
            warmed_head: None,
        };
        assert_eq!(embed_spec.youtube_embed_id(), Some("hVAZas6BKY8"));
        let embed_url = proxy.register_stream(embed_spec).await;
        assert!(embed_url.ends_with("/yt-embed/hVAZas6BKY8"));
        let embed_html = client.get(&embed_url).send().await.unwrap();
        assert_eq!(embed_html.status().as_u16(), 200);
        let html_text = embed_html.text().await.unwrap();
        assert!(html_text.contains("youtube.com/iframe_api"));
        assert!(html_text.contains("hVAZas6BKY8"));

        let bad_embed = client
            .get(format!("{}/yt-embed/bad!id", proxy.base_url))
            .send()
            .await
            .unwrap();
        assert_eq!(bad_embed.status().as_u16(), 400);
    }

    #[test]
    fn test_v124_search_filters_url_parsing_scoring_lyrics_chords_sync() {
        use crate::account_sync::{merge_portable_profiles, PortableProfileV1};
        use crate::models::PersistedState;

        // 1. Wrapped pie.yt, uppercase /LIVE/, and dynamic list=RD... URL handling
        assert_eq!(
            providers::youtube::extract_video_id(
                "https://pie.yt/?v=https://youtu.be/uWYjyxDtXps?si=wp329Dtv6ZZ2iW7n&pieshare=1"
            )
            .as_deref(),
            Some("uWYjyxDtXps")
        );
        assert_eq!(
            providers::youtube::extract_video_id(
                "https://YOUTUBE.COM/LIVE/hVAZas6BKY8?feature=share"
            )
            .as_deref(),
            Some("hVAZas6BKY8")
        );
        let rd_id = providers::youtube::extract_playlist_id(
            "https://www.youtube.com/watch?v=qJKcADiAuAw&list=RDqJKcADiAuAw",
        )
        .expect("dynamic radio list id should extract");
        assert!(providers::youtube::is_dynamic_radio_playlist(&rd_id));
        assert!(!providers::youtube::is_dynamic_radio_playlist("RDCLAK5uy_curated123"));

        // 2. Indie OST / fan song / UTAU search filter permits genuine music while rejecting spam
        assert!(providers::youtube::is_allowed_search_track(
            "In My Wishings",
            "Neon Milkbox OST",
            "",
            184_000,
            Some("MUSIC_VIDEO_TYPE_UGC"),
            Some("neon milkbox ost in my wishings"),
        ));
        assert!(providers::youtube::is_allowed_search_track(
            "Horse Race Tests Fan Song (UTAU)",
            "Indie Creator",
            "",
            199_000,
            Some("MUSIC_VIDEO_TYPE_UGC"),
            Some("horse race tests fan songs"),
        ));
        assert!(!providers::youtube::is_allowed_search_track(
            "10 Hours Rain Sleep Sounds",
            "Relax Channel",
            "",
            36_000_000,
            Some("MUSIC_VIDEO_TYPE_UGC"),
            Some("rain"),
        ));
        assert!(!providers::youtube::is_allowed_search_track(
            "Misery (Karaoke Version)",
            "Karaoke Backing Tracks",
            "",
            166_000,
            Some("MUSIC_VIDEO_TYPE_UGC"),
            Some("misery pupsies"),
        ));

        // 3. Punctuation-normalized & "- Topic" stripped scoring matches Misery by pupsies on SoundCloud
        let sc_misery = Track {
            id: "sc-2285257661".into(),
            title: "misery . . . (prod. pupsies & elujjin/goetia)".into(),
            artist: "pupsies".into(),
            album: String::new(),
            duration_ms: 166_000,
            artwork_url: String::new(),
            provider: ProviderKind::Soundcloud,
            source_id: "2285257661".into(),
            external_url: String::new(),
            played_at: None,
            platform: None,
        };
        let score = providers::score_candidate("misery.", "pupsies - Topic", 166_000, &sc_misery);
        assert!(
            score >= 100,
            "Expected strong cross-provider match for misery. / pupsies - Topic, got {score}"
        );

        // 4. Lyrics path encoding (%20) & "- Topic" stripping + Chords (G)I-DLE preservation
        assert_eq!(
            lyrics::percent_encode_path_segment("My Song/Live"),
            "My%20Song%2FLive"
        );
        assert_eq!(lyrics::primary_artist_name("pupsies - Topic"), "pupsies");
        assert_eq!(chords::strip_artist_qualifiers("(G)I-DLE"), "(G)I-DLE");

        // 5. Guest-merge sign-in must not overwrite cloud theme with untouched guest defaults
        let mut cloud_state = PersistedState::default();
        cloud_state.theme_id = "solar-silk".into();
        let cloud_prof = PortableProfileV1::from_persisted(&cloud_state, 1000);

        let mut guest_state = PersistedState::default();
        guest_state.favorites.push(sc_misery);
        let guest_prof = PortableProfileV1::from_guest_merge(&guest_state, 5000);
        assert_eq!(guest_prof.section_timestamps.theme, 0);
        let merged = merge_portable_profiles(&guest_prof, &cloud_prof, 6000);
        assert_eq!(
            merged.theme_id, "solar-silk",
            "Untouched guest default theme must not clobber cloud theme"
        );
        assert_eq!(merged.favorites.len(), 1, "Guest favorites must still merge");
    }

    #[tokio::test]
    async fn test_v124_live_user_reported_songs() {
        let client = Client::builder()
            .timeout(std::time::Duration::from_secs(20))
            .build()
            .unwrap();
        let accounts = LinkedAccounts::default();
        let cache = providers::new_stream_cache();

        // 1. Misery by pupsies -> must resolve clean full stream (SoundCloud failover, never PO-403 YouTube wall)
        let misery_hits = providers::search(&client, "Misery pupsies", Some("all"), &accounts)
            .await
            .expect("search Misery pupsies");
        assert!(!misery_hits.is_empty(), "Misery pupsies must return results");
        let misery_track = misery_hits
            .iter()
            .find(|t| t.title.to_lowercase().contains("misery") && t.artist.to_lowercase().contains("pupsies"))
            .unwrap_or(&misery_hits[0]);
        let misery_stream = providers::resolve_track_stream(
            &client,
            misery_track,
            &cache,
            &accounts,
            true,
            None,
        )
        .await
        .expect("Misery by pupsies must resolve cleanly");
        println!(
            "[LIVE v124] Misery -> {:?} ({}) is_hls={} is_embed={}",
            misery_stream.provider,
            misery_stream.quality_label,
            misery_stream.is_hls,
            misery_stream.youtube_embed_id().is_some()
        );

        // 2. Neon Milkbox OST - In My Wishings -> must appear in search and resolve (direct or yt-embed)
        let neon_hits = providers::search(
            &client,
            "neon milkbox ost in my wishings",
            Some("all"),
            &accounts,
        )
        .await
        .expect("search Neon Milkbox OST");
        let neon_track = neon_hits
            .iter()
            .find(|t| t.source_id == "hVAZas6BKY8" || t.title.to_lowercase().contains("wishings"))
            .expect("Neon Milkbox OST - In My Wishings must appear in search results");
        let neon_stream = providers::resolve_track_stream(
            &client,
            neon_track,
            &cache,
            &accounts,
            true,
            None,
        )
        .await
        .expect("Neon Milkbox OST must resolve cleanly");
        println!(
            "[LIVE v124] Neon Milkbox -> {:?} ({}) is_embed={}",
            neon_stream.provider,
            neon_stream.quality_label,
            neon_stream.youtube_embed_id().is_some()
        );

        // 3. Horse Race Tests fan song pie.yt URL + text search
        let pie_hits = providers::search(
            &client,
            "https://pie.yt/?v=https://youtu.be/uWYjyxDtXps?si=wp329Dtv6ZZ2iW7n&pieshare=1",
            Some("all"),
            &accounts,
        )
        .await
        .expect("search pie.yt horse race tests URL");
        assert!(
            pie_hits.iter().any(|t| t.source_id == "uWYjyxDtXps"),
            "Wrapped pie.yt URL must resolve exact video uWYjyxDtXps"
        );
        let hrt_stream = providers::resolve_track_stream(
            &client,
            &pie_hits[0],
            &cache,
            &accounts,
            true,
            None,
        )
        .await
        .expect("uWYjyxDtXps must resolve cleanly");
        println!(
            "[LIVE v124] Horse Race Tests URL -> {:?} ({}) is_embed={}",
            hrt_stream.provider,
            hrt_stream.quality_label,
            hrt_stream.youtube_embed_id().is_some()
        );

        let hrt_text_hits = providers::search(
            &client,
            "horse race tests fan songs",
            Some("all"),
            &accounts,
        )
        .await
        .expect("search horse race tests fan songs");
        assert!(
            hrt_text_hits.iter().any(|t| {
                let hay = format!("{} {}", t.title, t.artist).to_lowercase();
                hay.contains("horse race")
            }),
            "Text search 'horse race tests fan songs' must return actual Horse Race Tests fan songs"
        );
        println!(
            "[LIVE v124] Horse Race Tests search top 3: {:?}",
            hrt_text_hits
                .iter()
                .take(3)
                .map(|t| format!("{} — {} ({:?})", t.title, t.artist, t.provider))
                .collect::<Vec<_>>()
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_v130_plugins_local_proxy_sync_and_fft() {
        let tmp_root = std::env::temp_dir().join(format!(
            "cadence-v130-test-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let _ = std::fs::create_dir_all(&tmp_root);

        // 1. Remote database-backed marketplace catalog, SHA-256 verification, and zip-slip protection
        let pm = Arc::new(plugins::PluginManager::open(tmp_root.clone()));
        pm.set_allow_loopback_catalog(true);
        let client = Client::new();

        // Build deterministic stored ZIP helper before spinning up loopback mock marketplace DB
        let make_zip = |entries: &[(&str, &[u8])]| -> Vec<u8> {
            let mut out = Vec::new();
            let mut cd = Vec::new();
            for (name, data) in entries {
                let lfh_off = out.len() as u32;
                let nb = name.as_bytes();
                let mut crc = flate2::Crc::new();
                crc.update(data);
                let crc_sum = crc.sum();
                out.extend_from_slice(&[0x50, 0x4b, 0x03, 0x04]);
                out.extend_from_slice(&20u16.to_le_bytes());
                out.extend_from_slice(&0u16.to_le_bytes());
                out.extend_from_slice(&0u16.to_le_bytes());
                out.extend_from_slice(&0u16.to_le_bytes());
                out.extend_from_slice(&0u16.to_le_bytes());
                out.extend_from_slice(&crc_sum.to_le_bytes());
                out.extend_from_slice(&(data.len() as u32).to_le_bytes());
                out.extend_from_slice(&(data.len() as u32).to_le_bytes());
                out.extend_from_slice(&(nb.len() as u16).to_le_bytes());
                out.extend_from_slice(&0u16.to_le_bytes());
                out.extend_from_slice(nb);
                out.extend_from_slice(data);

                cd.extend_from_slice(&[0x50, 0x4b, 0x01, 0x02]);
                cd.extend_from_slice(&20u16.to_le_bytes());
                cd.extend_from_slice(&20u16.to_le_bytes());
                cd.extend_from_slice(&0u16.to_le_bytes());
                cd.extend_from_slice(&0u16.to_le_bytes());
                cd.extend_from_slice(&0u16.to_le_bytes());
                cd.extend_from_slice(&0u16.to_le_bytes());
                cd.extend_from_slice(&crc_sum.to_le_bytes());
                cd.extend_from_slice(&(data.len() as u32).to_le_bytes());
                cd.extend_from_slice(&(data.len() as u32).to_le_bytes());
                cd.extend_from_slice(&(nb.len() as u16).to_le_bytes());
                cd.extend_from_slice(&0u16.to_le_bytes());
                cd.extend_from_slice(&0u16.to_le_bytes());
                cd.extend_from_slice(&0u16.to_le_bytes());
                cd.extend_from_slice(&0u16.to_le_bytes());
                cd.extend_from_slice(&0u32.to_le_bytes());
                cd.extend_from_slice(&lfh_off.to_le_bytes());
                cd.extend_from_slice(nb);
            }
            let cd_off = out.len() as u32;
            let cd_size = cd.len() as u32;
            out.extend_from_slice(&cd);
            out.extend_from_slice(&[0x50, 0x4b, 0x05, 0x06]);
            out.extend_from_slice(&0u16.to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes());
            out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
            out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
            out.extend_from_slice(&cd_size.to_le_bytes());
            out.extend_from_slice(&cd_off.to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes());
            out
        };

        let eq_manifest = serde_json::json!({
            "schemaVersion": 1,
            "id": "cadence.audiophile-eq-pack",
            "name": "Studio & Headphone EQ Pack",
            "version": "1.0.0",
            "author": "Cadence Official",
            "description": "Calibrated curves",
            "official": true,
            "category": "audio",
            "permissions": ["eq-presets"],
            "contributions": {
                "eqPresets": [
                    { "name": "Harman", "bands": [3,2,1,0,0,0,1,2,1,0] },
                    { "name": "Studio", "bands": [0,0,0,0,0,0,0,0,0,0] }
                ]
            }
        });
        let local_manifest = serde_json::json!({
            "schemaVersion": 1,
            "id": "cadence.local-library",
            "name": "Local Music Library",
            "version": "1.0.0",
            "author": "Cadence Official",
            "description": "Local folder scanner",
            "official": true,
            "category": "providers",
            "permissions": ["provider:search", "provider:stream", "local-folders", "commands"],
            "contributions": {
                "providers": [{ "id": "local", "label": "Local Files", "badge": "LOCAL", "kind": "local-folder" }]
            }
        });
        let chess_manifest = serde_json::json!({
            "schemaVersion": 1,
            "id": "cadence.chess",
            "name": "Cadence Chess",
            "version": "1.0.0",
            "author": "Cadence Official",
            "description": "In-app chess",
            "official": true,
            "category": "apps",
            "permissions": ["ui:app", "storage", "commands"],
            "contributions": {
                "apps": [{ "id": "chess", "title": "Chess", "icon": "crown", "entryHtml": "app.html" }]
            }
        });

        let eq_zip = make_zip(&[("cadence-plugin.json", eq_manifest.to_string().as_bytes())]);
        let local_zip = make_zip(&[("cadence-plugin.json", local_manifest.to_string().as_bytes())]);
        let chess_html = b"<!doctype html><html><body><h1>Chess</h1></body></html>";
        let chess_zip = make_zip(&[
            ("cadence-plugin.json", chess_manifest.to_string().as_bytes()),
            ("app.html", chess_html),
        ]);
        let eq_sha = account_crypto::sha256_hex(&eq_zip);
        let local_sha = account_crypto::sha256_hex(&local_zip);
        let chess_sha = account_crypto::sha256_hex(&chess_zip);

        // Spin up loopback mock marketplace database server
        let mkt_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mkt_port = mkt_listener.local_addr().unwrap().port();
        let mkt_origin = format!("http://127.0.0.1:{mkt_port}");
        let catalog_payload = serde_json::json!({
            "schemaVersion": 1,
            "plugins": [
                {
                    "manifest": eq_manifest,
                    "downloadUrl": format!("{mkt_origin}/pkg/eq"),
                    "sha256": eq_sha,
                    "packageSize": eq_zip.len(),
                    "downloads": 42
                },
                {
                    "manifest": local_manifest,
                    "downloadUrl": format!("{mkt_origin}/pkg/local"),
                    "sha256": local_sha,
                    "packageSize": local_zip.len(),
                    "downloads": 19
                },
                {
                    "manifest": chess_manifest,
                    "downloadUrl": format!("{mkt_origin}/pkg/chess"),
                    "sha256": chess_sha,
                    "packageSize": chess_zip.len(),
                    "downloads": 88,
                    "featured": true
                },
                {
                    "manifest": {
                        "schemaVersion": 1,
                        "id": "cadence.tampered",
                        "name": "Tampered",
                        "version": "1.0.0",
                        "official": true,
                        "category": "apps",
                        "permissions": ["eq-presets"],
                        "contributions": {}
                    },
                    "downloadUrl": format!("{mkt_origin}/pkg/eq"),
                    "sha256": "0000000000000000000000000000000000000000000000000000000000000000",
                    "packageSize": eq_zip.len()
                }
            ]
        })
        .to_string();

        let eq_zip_c = eq_zip.clone();
        let local_zip_c = local_zip.clone();
        let chess_zip_c = chess_zip.clone();
        let mkt_router = Router::new()
            .route(
                "/catalog",
                get(move || {
                    let body = catalog_payload.clone();
                    async move {
                        ([(header::CONTENT_TYPE, "application/json")], body)
                    }
                }),
            )
            .route(
                "/pkg/eq",
                get(move || {
                    let b = eq_zip_c.clone();
                    async move { b }
                }),
            )
            .route(
                "/pkg/local",
                get(move || {
                    let b = local_zip_c.clone();
                    async move { b }
                }),
            )
            .route(
                "/pkg/chess",
                get(move || {
                    let b = chess_zip_c.clone();
                    async move { b }
                }),
            );
        tokio::spawn(async move {
            let _ = axum::serve(mkt_listener, mkt_router).await;
        });

        pm.set_catalog_url(&format!("{mkt_origin}/catalog")).unwrap();
        let catalog_res = pm.get_official_catalog(&client).await;
        assert_eq!(catalog_res.source, "live");
        assert_eq!(catalog_res.entries.len(), 4);
        assert!(catalog_res.entries.iter().all(|e| !e.bundled), "No hardcoded bundled plugins");

        // Tampered SHA-256 package MUST be rejected
        let tampered_err = pm
            .install_official(&client, "cadence.tampered", vec!["eq-presets".into()])
            .await;
        assert!(tampered_err.is_err(), "SHA-256 mismatch must fail install");

        // Install official EQ pack & interactive Chess app from remote marketplace DB
        let eq_rec = pm
            .install_official(&client, "cadence.audiophile-eq-pack", vec!["eq-presets".into()])
            .await
            .expect("install official EQ pack from remote DB");
        assert_eq!(eq_rec.manifest.contributions.eq_presets.len(), 2);
        assert!(eq_rec.enabled);

        let chess_rec = pm
            .install_official(&client, "cadence.chess", vec!["ui:app".into(), "storage".into(), "commands".into()])
            .await
            .expect("install official Chess app from remote DB");
        assert_eq!(chess_rec.manifest.contributions.apps.len(), 1);

        // Isolated per-plugin storage round-trip + permission enforcement
        pm.set_plugin_storage("cadence.chess", serde_json::json!({ "wins": 7 }))
            .expect("write chess storage");
        assert_eq!(
            pm.get_plugin_storage("cadence.chess").unwrap()["wins"],
            serde_json::json!(7)
        );
        assert!(
            pm.get_plugin_storage("cadence.audiophile-eq-pack").is_err(),
            "Plugin without storage permission must be denied"
        );

        // Manifest validation rejects bad IDs, path traversal entries, and unknown permissions
        let bad_id = plugins::PluginManifest {
            schema_version: 1,
            id: "../bad".into(),
            name: "Bad".into(),
            version: "1.0.0".into(),
            ..Default::default()
        };
        assert!(plugins::validate_manifest(&bad_id).is_err());

        let bad_perm = plugins::PluginManifest {
            schema_version: 1,
            id: "test.badperm".into(),
            name: "BadPerm".into(),
            version: "1.0.0".into(),
            permissions: vec!["shell:exec".into()],
            ..Default::default()
        };
        assert!(plugins::validate_manifest(&bad_perm).is_err());

        // Minimal stored-ZIP builder to verify zip-slip rejection AND valid zip extraction
        fn build_stored_zip(entries: &[(&str, &[u8])]) -> Vec<u8> {
            let mut out = Vec::new();
            let mut cd = Vec::new();
            for (name, data) in entries {
                let lfh_off = out.len() as u32;
                let nb = name.as_bytes();
                let mut crc_calc = flate2::Crc::new();
                crc_calc.update(data);
                let crc = crc_calc.sum();
                // Local file header
                out.extend_from_slice(&[0x50, 0x4b, 0x03, 0x04]);
                out.extend_from_slice(&20u16.to_le_bytes()); // version
                out.extend_from_slice(&0u16.to_le_bytes()); // flags
                out.extend_from_slice(&0u16.to_le_bytes()); // store
                out.extend_from_slice(&0u16.to_le_bytes()); // time
                out.extend_from_slice(&0u16.to_le_bytes()); // date
                out.extend_from_slice(&crc.to_le_bytes()); // crc
                out.extend_from_slice(&(data.len() as u32).to_le_bytes());
                out.extend_from_slice(&(data.len() as u32).to_le_bytes());
                out.extend_from_slice(&(nb.len() as u16).to_le_bytes());
                out.extend_from_slice(&0u16.to_le_bytes());
                out.extend_from_slice(nb);
                out.extend_from_slice(data);
                // Central directory entry
                cd.extend_from_slice(&[0x50, 0x4b, 0x01, 0x02]);
                cd.extend_from_slice(&20u16.to_le_bytes());
                cd.extend_from_slice(&20u16.to_le_bytes());
                cd.extend_from_slice(&0u16.to_le_bytes());
                cd.extend_from_slice(&0u16.to_le_bytes());
                cd.extend_from_slice(&0u16.to_le_bytes());
                cd.extend_from_slice(&0u16.to_le_bytes());
                cd.extend_from_slice(&crc.to_le_bytes());
                cd.extend_from_slice(&(data.len() as u32).to_le_bytes());
                cd.extend_from_slice(&(data.len() as u32).to_le_bytes());
                cd.extend_from_slice(&(nb.len() as u16).to_le_bytes());
                cd.extend_from_slice(&0u16.to_le_bytes());
                cd.extend_from_slice(&0u16.to_le_bytes());
                cd.extend_from_slice(&0u16.to_le_bytes());
                cd.extend_from_slice(&0u16.to_le_bytes());
                cd.extend_from_slice(&0u32.to_le_bytes());
                cd.extend_from_slice(&lfh_off.to_le_bytes());
                cd.extend_from_slice(nb);
            }
            let cd_off = out.len() as u32;
            let cd_size = cd.len() as u32;
            out.extend_from_slice(&cd);
            // EOCD
            out.extend_from_slice(&[0x50, 0x4b, 0x05, 0x06]);
            out.extend_from_slice(&0u16.to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes());
            out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
            out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
            out.extend_from_slice(&cd_size.to_le_bytes());
            out.extend_from_slice(&cd_off.to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes());
            out
        }

        let evil_zip = build_stored_zip(&[("../escape.txt", b"nope")]);
        assert!(
            plugins::extract_zip_package(&evil_zip, &tmp_root.join("evil")).is_err(),
            "Zip-slip traversal entry must be rejected"
        );

        let good_manifest = serde_json::json!({
            "schemaVersion": 1,
            "id": "community.warm-preset",
            "name": "Warm Preset",
            "version": "1.0.0",
            "author": "Tester",
            "description": "Test zip package",
            "permissions": ["eq-presets"],
            "contributions": {
                "eqPresets": [{ "name": "Test Warm", "bands": [2,1,0,0,0,0,0,0,1,2] }]
            }
        })
        .to_string();
        let good_zip = build_stored_zip(&[("cadence-plugin.json", good_manifest.as_bytes())]);
        let zip_rec = pm
            .install_package_bytes(&good_zip, "local-package", vec!["eq-presets".into()])
            .expect("valid .cadence-plugin zip must install");
        assert_eq!(zip_rec.manifest.id, "community.warm-preset");

        // 2. Plugin HTTP SSRF check: plugin without network:local cannot hit 127.0.0.1
        let ssrf_err = pm
            .http_fetch(
                &client,
                "community.warm-preset",
                plugins::PluginHttpRequest {
                    url: "http://127.0.0.1:8080/secret".into(),
                    method: Some("GET".into()),
                    headers: None,
                    body: None,
                },
            )
            .await;
        assert!(ssrf_err.is_err(), "Plugin lacking network permission must be denied");

        // 3. Local Music Library plugin scan + stream_proxy local-file 206 Range seeking
        let music_dir = tmp_root.join("music");
        std::fs::create_dir_all(&music_dir).unwrap();
        let sample_audio: Vec<u8> = (0u8..=255u8).cycle().take(2048).collect();
        std::fs::write(music_dir.join("01 - Neon Milkbox - In My Wishings.mp3"), &sample_audio)
            .unwrap();

        pm.install_official(
            &client,
            "cadence.local-library",
            vec![
                "provider:search".into(),
                "provider:stream".into(),
                "local-folders".into(),
                "commands".into(),
            ],
        )
        .await
        .expect("install local-library");
        let mut local_settings = std::collections::HashMap::new();
        local_settings.insert(
            "folderPath".into(),
            serde_json::json!(music_dir.to_string_lossy().to_string()),
        );
        local_settings.insert("recursive".into(), serde_json::json!(true));
        pm.update_settings("cadence.local-library", local_settings)
            .unwrap();

        let local_tracks = pm.scan_local_library(Some("wishings")).unwrap();
        assert_eq!(local_tracks.len(), 1);
        assert_eq!(local_tracks[0].title, "In My Wishings");
        assert_eq!(local_tracks[0].artist, "Neon Milkbox");

        let local_stream = pm.resolve_local_track(&local_tracks[0].source_id).unwrap();
        let proxy = StreamProxyHandle::start(client.clone()).await.unwrap();
        proxy.set_plugin_manager(Arc::clone(&pm)).await;
        let proxy_url = proxy.register_stream(local_stream).await;
        let range_resp = client
            .get(&proxy_url)
            .header(reqwest::header::RANGE, "bytes=100-199")
            .send()
            .await
            .unwrap();
        assert_eq!(range_resp.status().as_u16(), 206);
        assert_eq!(
            range_resp.headers().get("content-range").and_then(|v| v.to_str().ok()),
            Some("bytes 100-199/2048")
        );
        assert_eq!(range_resp.bytes().await.unwrap().as_ref(), &sample_audio[100..200]);

        // 3b. Loopback /plugin-app/{id}/{file}, /plugin-app/_bridge.js, CSP lock, and /yt-video/{id}
        let app_resp = client
            .get(format!("{}/plugin-app/cadence.chess/app.html", proxy.base_url))
            .send()
            .await
            .unwrap();
        assert_eq!(app_resp.status().as_u16(), 200);
        let csp = app_resp
            .headers()
            .get("content-security-policy")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        assert!(csp.contains("connect-src 'none'"), "Plugin app CSP must lock direct connect-src: {csp}");
        assert!(csp.contains("frame-src 'none'"), "Non-video plugin CSP must block frames: {csp}");
        assert!(app_resp.text().await.unwrap().contains("<h1>Chess</h1>"));

        let bridge_resp = client
            .get(format!("{}/plugin-app/_bridge.js", proxy.base_url))
            .send()
            .await
            .unwrap();
        assert_eq!(bridge_resp.status().as_u16(), 200);
        assert!(bridge_resp.text().await.unwrap().contains("window.cadenceApp"));

        let trav_resp = client
            .get(format!("{}/plugin-app/cadence.chess/../registry.json", proxy.base_url))
            .send()
            .await
            .unwrap();
        assert_eq!(trav_resp.status().as_u16(), 404);

        let ytv_resp = client
            .get(format!("{}/yt-video/dQw4w9WgXcQ", proxy.base_url))
            .send()
            .await
            .unwrap();
        assert_eq!(ytv_resp.status().as_u16(), 200);
        let ytv_html = ytv_resp.text().await.unwrap();
        assert!(ytv_html.contains("controls: 1") && ytv_html.contains("cadence-yt-video"));

        // 4. EqConfig preamp/auto_headroom + plugins CRDT sync merge
        let mut s_local = PersistedState::default();
        s_local.eq.preamp_db = -3.0;
        s_local.eq.auto_headroom = true;
        s_local.plugins = pm.export_sync_entries();
        let p_local = account_sync::PortableProfileV1::from_persisted(&s_local, 2000);
        let p_remote = account_sync::PortableProfileV1::from_persisted(&PersistedState::default(), 1000);
        let merged = account_sync::merge_portable_profiles(&p_local, &p_remote, 2500);
        assert_eq!(merged.eq.preamp_db, -3.0);
        assert!(merged.plugins.iter().any(|p| p.id == "cadence.audiophile-eq-pack"));

        // 5. Windows WASAPI 128-pt radix-2 FFT math produces distinct peak for a pure sine wave
        let mut ring = [0.0f32; 128];
        for i in 0..128 {
            ring[i] = (2.0 * std::f32::consts::PI * 8.0 * (i as f32) / 128.0).sin() * 0.8;
        }
        let mut smoothed = [0.0f32; 64];
        let bins = win_loopback_fft::compute_64_bins(&ring, 0, &mut smoothed);
        assert!(
            bins[8] > bins[2] && bins[8] > bins[30],
            "FFT bin 8 ({}) must dominate non-signal bins ({}, {})",
            bins[8],
            bins[2],
            bins[30]
        );

        let _ = std::fs::remove_dir_all(&tmp_root);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_live_official_marketplace_db_e2e() {
        let tmp_root = std::env::temp_dir().join(format!(
            "cadence-live-mkt-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let _ = std::fs::create_dir_all(&tmp_root);
        let pm = Arc::new(plugins::PluginManager::open(tmp_root.clone()));
        let client = Client::new();

        assert_eq!(pm.effective_catalog_url(), plugins::BUILTIN_MARKETPLACE_URL);
        let res = pm.get_official_catalog(&client).await;
        assert_eq!(res.source, "live", "Live Vercel Upstash marketplace must be reachable: {:?}", res.error);
        assert!(res.entries.len() >= 8, "Expected all 8 published plugins, got {}", res.entries.len());
        assert!(res.entries.iter().all(|e| !e.bundled), "No marketplace plugin should be bundled locally");

        // Download, SHA-256 verify, and install all 4 new interactive plugins straight from the live database
        let targets = [
            ("cadence.chess", vec!["ui:app", "storage", "commands"]),
            ("cadence.youtube-player", vec!["ui:app", "ui:embed-video", "network", "audio:control", "storage", "commands"]),
            ("cadence.flappy-bird", vec!["ui:app", "audio:reactive", "storage", "commands"]),
            ("cadence.vinyl-clicker", vec!["ui:app", "audio:reactive", "storage", "commands"]),
        ];
        let proxy = StreamProxyHandle::start(client.clone()).await.unwrap();
        proxy.set_plugin_manager(Arc::clone(&pm)).await;

        for (id, perms) in targets {
            let rec = pm
                .install_official(&client, id, perms.into_iter().map(String::from).collect())
                .await
                .unwrap_or_else(|e| panic!("Failed installing live plugin {id}: {e}"));
            assert_eq!(rec.manifest.id, id);
            assert_eq!(rec.manifest.contributions.apps.len(), 1);
            let entry = &rec.manifest.contributions.apps[0].entry_html;
            let resp = client
                .get(format!("{}/plugin-app/{id}/{entry}", proxy.base_url))
                .send()
                .await
                .unwrap();
            assert_eq!(resp.status().as_u16(), 200, "{id} app.html must serve 200");
            let csp = resp
                .headers()
                .get("content-security-policy")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .to_string();
            if id == "cadence.youtube-player" {
                assert!(csp.contains("https://www.youtube.com"), "YouTube plugin CSP must allow YouTube frames: {csp}");
            } else {
                assert!(csp.contains("frame-src 'none'"), "{id} CSP must block frames: {csp}");
            }
            let html = resp.text().await.unwrap();
            assert!(html.contains("/plugin-app/_bridge.js"), "{id} must load bridge script");
        }

        // Offline cache fallback when pointing to an unreachable HTTPS endpoint
        pm.set_catalog_url("https://nonexistent.invalid/catalog.json").unwrap();
        let cached = pm.get_official_catalog(&client).await;
        assert_eq!(cached.source, "cache");
        assert!(cached.entries.len() >= 8);

        let _ = std::fs::remove_dir_all(&tmp_root);
    }

    #[test]
    fn test_default_cloud_sync_mode_and_local_persistence() {
        use crate::account_sync::{default_cloud_sync_url, AccountManager, SyncMode};

        let tmp = std::env::temp_dir().join(format!(
            "cadence-sync-mode-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&tmp).unwrap();

        // Fresh install defaults to built-in Cadence Cloud
        let mgr1 = AccountManager::open(tmp.clone());
        let st1 = mgr1.status();
        assert_eq!(st1.sync_mode, "cloud");
        assert_eq!(st1.sync_server_url, default_cloud_sync_url());
        assert_eq!(st1.custom_sync_server_url, "");
        assert!(!st1.needs_cloud_link);

        // Explicit local-only mode persists across restarts (never silently reverts to cloud)
        let st_local = mgr1.set_sync_config(SyncMode::Local, None).unwrap();
        assert_eq!(st_local.sync_mode, "local");
        assert_eq!(st_local.sync_server_url, "");
        drop(mgr1);

        let mgr2 = AccountManager::open(tmp.clone());
        let st2 = mgr2.status();
        assert_eq!(st2.sync_mode, "local");
        assert_eq!(st2.sync_server_url, "");

        // Switching to custom mode validates URL and persists across restarts
        assert!(mgr2.set_sync_config(SyncMode::Custom, Some("")).is_err());
        let st_custom = mgr2
            .set_sync_config(SyncMode::Custom, Some("https://sync.example.org/api/"))
            .unwrap();
        assert_eq!(st_custom.sync_mode, "custom");
        assert_eq!(st_custom.sync_server_url, "https://sync.example.org/api");
        assert_eq!(st_custom.custom_sync_server_url, "https://sync.example.org/api");
        drop(mgr2);

        let mgr3 = AccountManager::open(tmp.clone());
        assert_eq!(mgr3.status().sync_mode, "custom");
        assert_eq!(mgr3.status().sync_server_url, "https://sync.example.org/api");

        // Switching back to cloud clears custom URL and uses built-in default
        let st_cloud = mgr3.set_sync_config(SyncMode::Cloud, None).unwrap();
        assert_eq!(st_cloud.sync_mode, "cloud");
        assert_eq!(st_cloud.sync_server_url, default_cloud_sync_url());
        assert_eq!(st_cloud.custom_sync_server_url, "");

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_legacy_sync_config_migration() {
        use crate::account_sync::{default_cloud_sync_url, AccountManager};

        let base = std::env::temp_dir().join(format!(
            "cadence-legacy-sync-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));

        // 1. Legacy blank sync_config.json upgrades to Cadence Cloud
        let d_blank = base.join("blank");
        std::fs::create_dir_all(d_blank.join("accounts")).unwrap();
        std::fs::write(
            d_blank.join("accounts/sync_config.json"),
            r#"{"syncServerUrl":""}"#,
        )
        .unwrap();
        let mgr_blank = AccountManager::open(d_blank);
        assert_eq!(mgr_blank.status().sync_mode, "cloud");
        assert_eq!(mgr_blank.status().sync_server_url, default_cloud_sync_url());

        // 2. Legacy custom server URL stays on Custom mode
        let d_custom = base.join("custom");
        std::fs::create_dir_all(d_custom.join("accounts")).unwrap();
        std::fs::write(
            d_custom.join("accounts/sync_config.json"),
            r#"{"syncServerUrl":"https://selfhosted.music.dev"}"#,
        )
        .unwrap();
        let mgr_custom = AccountManager::open(d_custom);
        assert_eq!(mgr_custom.status().sync_mode, "custom");
        assert_eq!(mgr_custom.status().sync_server_url, "https://selfhosted.music.dev");
        assert_eq!(
            mgr_custom.status().custom_sync_server_url,
            "https://selfhosted.music.dev"
        );

        let _ = std::fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn test_local_account_promotion_and_auto_sign_in_upgrade() {
        use crate::account_sync::{AccountManager, SyncMode};
        use std::io::{BufRead, BufReader};
        use std::process::{Command, Stdio};

        let server_script = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("sync-server")
            .join("dev-server.mjs");

        let base_tmp = std::env::temp_dir().join(format!(
            "cadence-promo-sync-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let dir_a = base_tmp.join("device-a");
        let dir_b = base_tmp.join("device-b");
        let dir_c = base_tmp.join("device-c");
        let server_data = base_tmp.join("server-data.json");
        std::fs::create_dir_all(&dir_a).unwrap();
        std::fs::create_dir_all(&dir_b).unwrap();
        std::fs::create_dir_all(&dir_c).unwrap();

        struct ChildGuard(std::process::Child);
        impl Drop for ChildGuard {
            fn drop(&mut self) {
                let _ = self.0.kill();
                let _ = self.0.wait();
            }
        }

        let mut child = Command::new("node")
            .arg(&server_script)
            .env("PORT", "0")
            .env("SYNC_DATA_FILE", &server_data)
            .env("SYNC_DISABLE_RATE_LIMIT", "1")
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn node sync-server/dev-server.mjs");
        let stdout = child.stdout.take().unwrap();
        let _guard = ChildGuard(child);
        let mut reader = BufReader::new(stdout);
        let mut line = String::new();
        reader.read_line(&mut line).unwrap();
        let server_url = line
            .split_whitespace()
            .find(|tok| tok.starts_with("http://127.0.0.1:"))
            .unwrap()
            .to_string();

        let client = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(10))
            .build()
            .unwrap();

        let mk_track = |id: &str, title: &str| Track {
            id: id.into(),
            title: title.into(),
            artist: "Cadence".into(),
            album: "Promo".into(),
            duration_ms: 180_000,
            artwork_url: String::new(),
            provider: ProviderKind::Youtube,
            source_id: id.into(),
            external_url: String::new(),
            played_at: None,
            platform: None,
        };

        // 1. Device A creates a Local-Only account first
        let mgr_a = AccountManager::open(dir_a.clone());
        let mut guest_a = PersistedState::default();
        guest_a.favorites.push(mk_track("local-fav-1", "LocalVaultSong"));
        guest_a.theme_id = "midnight-ink".into();
        let reg_local = mgr_a
            .register(
                &client,
                "promo_user",
                "LocalUpgradePass#2026",
                &guest_a,
                true,
                true,
                Some("local"),
                None,
            )
            .await
            .expect("register local-only account");
        assert_eq!(reg_local.status.sync_mode, "local");
        assert_eq!(reg_local.status.sync_state, "local_only");
        assert!(!reg_local.status.needs_cloud_link);

        // 2. Device A switches to remote sync server -> needs_cloud_link becomes true
        let switched = mgr_a
            .set_sync_config(SyncMode::Custom, Some(&server_url))
            .expect("switch to custom server");
        assert!(switched.needs_cloud_link);
        assert_eq!(switched.sync_state, "local_only");

        // Health check succeeds on loopback server
        let health = mgr_a.check_sync_health(&client, Some(&server_url)).await;
        assert!(health.ok && health.storage_configured && health.zero_knowledge);

        // Wrong password rejected; correct password promotes local vault to cloud
        assert!(mgr_a
            .connect_active_account_to_sync(&client, "WrongPassword#99", &reg_local.state)
            .await
            .is_err());
        let promoted = mgr_a
            .connect_active_account_to_sync(&client, "LocalUpgradePass#2026", &reg_local.state)
            .await
            .expect("promote local vault to sync server");
        assert!(!promoted.status.needs_cloud_link);
        assert_eq!(promoted.status.sync_state, "synced");

        // 3. Device B signs in with same username + password and gets Device A's local favorite
        let mgr_b = AccountManager::open(dir_b.clone());
        let sign_b = mgr_b
            .sign_in(
                &client,
                "promo_user",
                "LocalUpgradePass#2026",
                &PersistedState::default(),
                false,
                true,
                Some("custom"),
                Some(&server_url),
            )
            .await
            .expect("device B sign in after promotion");
        assert_eq!(sign_b.state.favorites.len(), 1);
        assert_eq!(sign_b.state.favorites[0].title, "LocalVaultSong");
        assert_eq!(sign_b.state.theme_id, "midnight-ink");

        // 4. Device C creates a separate local-only account, signs out, switches to sync server,
        //    then signs back in -> auto-promotes local vault transparently without false 401!
        let mgr_c = AccountManager::open(dir_c.clone());
        let mut guest_c = PersistedState::default();
        guest_c.favorites.push(mk_track("auto-fav-1", "AutoPromotedTrack"));
        mgr_c
            .register(
                &client,
                "auto_promo",
                "AutoPromoPass#2026",
                &guest_c,
                true,
                false,
                Some("local"),
                None,
            )
            .await
            .expect("device C local register");
        mgr_c
            .sign_out(&client, PersistedState::default())
            .await
            .expect("device C sign out");
        let signed_c = mgr_c
            .sign_in(
                &client,
                "auto_promo",
                "AutoPromoPass#2026",
                &PersistedState::default(),
                false,
                true,
                Some("custom"),
                Some(&server_url),
            )
            .await
            .expect("device C auto-promote on sign in");
        assert_eq!(signed_c.status.sync_state, "synced");
        assert!(!signed_c.status.needs_cloud_link);
        assert_eq!(signed_c.state.favorites.len(), 1);
        assert_eq!(signed_c.state.favorites[0].title, "AutoPromotedTrack");

        let _ = std::fs::remove_dir_all(&base_tmp);
    }

    #[tokio::test]
    async fn test_storage_not_configured_503_friendly_error() {
        use crate::account_sync::AccountManager;
        use std::io::{Read, Write};

        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = std::thread::spawn(move || {
            for _ in 0..2 {
                if let Ok((mut stream, _)) = listener.accept() {
                    let mut buf = [0u8; 2048];
                    let n = stream.read(&mut buf).unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]);
                    if req.starts_with("GET /v1/health") {
                        let body = r#"{"ok":true,"version":1,"zeroKnowledge":true,"storageConfigured":false}"#;
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            body.len(),
                            body
                        );
                        let _ = stream.write_all(resp.as_bytes());
                    } else {
                        let body = r#"{"error":"Sync storage env vars (KV_REST_API_URL / KV_REST_API_TOKEN) not configured","code":"STORAGE_NOT_CONFIGURED"}"#;
                        let resp = format!(
                            "HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            body.len(),
                            body
                        );
                        let _ = stream.write_all(resp.as_bytes());
                    }
                }
            }
        });

        let tmp = std::env::temp_dir().join(format!(
            "cadence-503-sync-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&tmp).unwrap();
        let mgr = AccountManager::open(tmp.clone());
        let client = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(5))
            .build()
            .unwrap();
        let url = format!("http://{addr}");

        let health = mgr.check_sync_health(&client, Some(&url)).await;
        assert!(!health.ok);
        assert!(!health.storage_configured);

        let err = mgr
            .register(
                &client,
                "user_503",
                "StrongPass#2026",
                &PersistedState::default(),
                false,
                false,
                Some("custom"),
                Some(&url),
            )
            .await
            .expect_err("503 must return friendly error");
        assert!(
            !err.contains("KV_REST_API_URL"),
            "Friendly error must never leak raw env var names: {err}"
        );

        let _ = handle.join();
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn test_security_hardening_v133_controls() {
        use crate::account_crypto::{validate_new_password, DEFAULT_ARGON2_MEM_KIB, SECRET_FIELD_PREFIX};
        use crate::store::Store;

        // 1. Password strength & OWASP Argon2id memory floor
        assert!(DEFAULT_ARGON2_MEM_KIB >= 49_152);
        assert!(validate_new_password("julio", "short9chr").is_err());
        assert!(validate_new_password("julio", "julio").is_err());
        assert!(validate_new_password("julio", "aaaaaaaaaa").is_err());
        assert!(validate_new_password("julio", "1234567890").is_err());
        assert!(validate_new_password("julio", "CorrectHorse#2026").is_ok());

        // 2. Store encrypts client IDs and strips CRLF on secret tokens
        let tmp = std::env::temp_dir().join(format!(
            "cadence-sec-v133-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&tmp).unwrap();
        let state_path = tmp.join("state.json");
        let st = Store::open_at(state_path.clone());
        let mut s = PersistedState::default();
        s.accounts.soundcloud_client_id = "sc-secret-id-xyz\r\nInjected: 1".into();
        s.accounts.jamendo_client_id = "jam-secret-id-999".into();
        st.save(s).unwrap();
        let disk_raw = std::fs::read_to_string(&state_path).unwrap();
        assert!(!disk_raw.contains("sc-secret-id-xyz"), "soundcloudClientId must be encrypted on disk");
        assert!(!disk_raw.contains("jam-secret-id-999"), "jamendoClientId must be encrypted on disk");
        assert!(disk_raw.contains(SECRET_FIELD_PREFIX));
        let st2 = Store::open_at(state_path);
        assert_eq!(st2.get().accounts.soundcloud_client_id, "sc-secret-id-xyzInjected: 1");
        assert_eq!(st2.get().accounts.jamendo_client_id, "jam-secret-id-999");

        // 3. StreamProxy session-secret mount, strict Origin CORS, zero PNA, SVG rejection, random tokens
        let svg_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let svg_addr = svg_listener.local_addr().unwrap();
        let svg_app = Router::new().route(
            "/img.svg",
            get(|| async {
                (
                    StatusCode::OK,
                    [(header::CONTENT_TYPE, "image/svg+xml")],
                    "<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>",
                )
            }),
        );
        tokio::spawn(async move {
            let _ = axum::serve(svg_listener, svg_app).await;
        });

        let test_client = Client::builder()
            .resolve("art.cadence.test", svg_addr)
            .build()
            .unwrap();
        let proxy = StreamProxyHandle::start_allow_loopback_for_test(test_client.clone())
            .await
            .unwrap();
        let origin_only = proxy.state.origin.as_ref().to_string();
        assert!(proxy.base_url.starts_with(&format!("{origin_only}/")));
        assert!(proxy.base_url.len() > origin_only.len() + 20);

        // Unauthenticated root route without session secret must 404
        let unauth_art = test_client
            .get(format!("{origin_only}/artwork?url=https://example.com/a.jpg"))
            .send()
            .await
            .unwrap();
        assert_eq!(unauth_art.status().as_u16(), 404);

        // Disallowed Origin on OPTIONS must return 403 and no ACAO / PNA
        let bad_opt = test_client
            .request(reqwest::Method::OPTIONS, format!("{}/artwork", proxy.base_url))
            .header("Origin", "https://evil.example")
            .send()
            .await
            .unwrap();
        assert_eq!(bad_opt.status().as_u16(), 403);
        assert!(bad_opt.headers().get("access-control-allow-origin").is_none());
        assert!(bad_opt.headers().get("access-control-allow-private-network").is_none());

        // Allowed Tauri origin gets exact ACAO and Vary: Origin
        let ok_opt = test_client
            .request(reqwest::Method::OPTIONS, format!("{}/artwork", proxy.base_url))
            .header("Origin", "https://tauri.localhost")
            .send()
            .await
            .unwrap();
        assert_eq!(ok_opt.status().as_u16(), 204);
        assert_eq!(
            ok_opt.headers().get("access-control-allow-origin").and_then(|v| v.to_str().ok()),
            Some("https://tauri.localhost")
        );
        assert!(ok_opt.headers().get("access-control-allow-private-network").is_none());

        // /artwork rejects image/svg+xml with 415
        let svg_url = format!(
            "{}/artwork?url={}",
            proxy.base_url,
            url::form_urlencoded::byte_serialize(
                format!("http://art.cadence.test:{}/img.svg", svg_addr.port()).as_bytes()
            )
            .collect::<String>()
        );
        let svg_resp = test_client.get(&svg_url).send().await.unwrap();
        assert_eq!(svg_resp.status().as_u16(), 415);

        // Stream token must be 32-char random hex (no timestamp-counter dash)
        let reg_url = proxy
            .register_stream(ResolvedStream {
                url: "https://example.com/song.mp3".into(),
                mime_type: "audio/mpeg".into(),
                bitrate: 192_000,
                is_hls: false,
                quality_label: "Test".into(),
                user_agent: "CadenceTest".into(),
                referer: None,
                auth_header: None,
                provider: ProviderKind::Radio,
                cached_at_epoch: 0,
                warmed_head: None,
            })
            .await;
        let tok = reg_url.rsplit('/').next().unwrap();
        assert_eq!(tok.len(), 32);
        assert!(tok.chars().all(|c| c.is_ascii_hexdigit()));

        // 4. Plugin permission intersection (empty approval grants ZERO permissions) + secret settings + stream validation
        let pm = PluginManager::open(tmp.clone());
        let manifest_json = serde_json::json!({
            "schemaVersion": 1,
            "id": "test.sec.plugin",
            "name": "Sec Plugin",
            "version": "1.0.0",
            "permissions": ["provider:stream", "network", "storage"],
            "allowedHosts": ["audio.example.com"],
            "settingsSchema": [
                { "key": "apiKey", "type": "string", "label": "API Key", "default": "", "secret": true }
            ]
        })
        .to_string();
        let rec_empty = pm
            .install_package_bytes(manifest_json.as_bytes(), "local-package", vec![])
            .unwrap();
        assert!(
            rec_empty.approved_permissions.is_empty(),
            "Empty approval must grant zero permissions"
        );
        // Without provider:stream approval, stream registration must fail
        assert!(pm
            .validate_plugin_stream_registration("test.sec.plugin", "https://audio.example.com/a.mp3")
            .is_err());

        // Re-install with explicit approval, then verify local-file: and disallowed hosts are rejected
        pm.install_package_bytes(
            manifest_json.as_bytes(),
            "local-package",
            vec!["provider:stream".into()],
        )
        .unwrap();
        assert!(pm
            .validate_plugin_stream_registration("test.sec.plugin", "local-file:C:/Windows/win.ini")
            .is_err());
        assert!(pm
            .validate_plugin_stream_registration("test.sec.plugin", "https://evil.example.org/a.mp3")
            .is_err());
        assert!(pm
            .validate_plugin_stream_registration("test.sec.plugin", "https://audio.example.com/a.mp3")
            .is_ok());

        // Secret plugin setting encrypted on disk and decrypted on read
        let mut pset = std::collections::HashMap::new();
        pset.insert("apiKey".into(), serde_json::json!("my-top-secret-key"));
        pm.update_settings("test.sec.plugin", pset).unwrap();
        let reg_disk = std::fs::read_to_string(tmp.join("plugins").join("registry.json")).unwrap();
        assert!(!reg_disk.contains("my-top-secret-key"), "Plugin secret setting must be encrypted on disk");
        let listed = pm.list_installed();
        let found = listed.iter().find(|p| p.manifest.id == "test.sec.plugin").unwrap();
        assert_eq!(
            found.settings.get("apiKey").and_then(|v| v.as_str()),
            Some("my-top-secret-key")
        );

        // MIME allowlist rejects text/html and image/svg+xml
        assert!(validate_plugin_stream_mime(Some("text/html".into())).is_err());
        assert!(validate_plugin_stream_mime(Some("image/svg+xml".into())).is_err());
        assert_eq!(
            validate_plugin_stream_mime(Some("audio/mpeg; charset=binary".into())).unwrap(),
            "audio/mpeg"
        );

        // Windows reserved filename in relative plugin subpath rejected
        assert!(plugins::validate_relative_subpath("CON.txt").is_err());
        assert!(plugins::validate_relative_subpath("sub/NUL").is_err());

        let _ = std::fs::remove_dir_all(&tmp);
    }
}
