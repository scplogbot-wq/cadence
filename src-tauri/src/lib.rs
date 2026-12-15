pub mod abc_to_mxml;
pub mod account_crypto;
pub mod account_sync;
pub mod chords;
pub mod listenbrainz;
pub mod lyrics;
pub mod midi_to_mxml;
pub mod models;
pub mod plugins;
pub mod providers;
pub mod sheet_music;
pub mod statsfm;
pub mod store;
pub mod stream_proxy;
pub mod tab_to_mxml;
pub mod win_loopback_fft;
#[cfg(test)]
mod prop_tests;
#[cfg(test)]
mod tests;

use reqwest::Client;
use std::collections::HashMap;
use std::sync::{atomic::{AtomicBool, AtomicU64, AtomicU8, Ordering}, Arc};
use std::time::Duration;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{Emitter, Manager, State, WindowEvent};
use tokio::sync::{OnceCell, RwLock as AsyncRwLock};

use crate::account_sync::{AccountManager, SyncMode};
use crate::models::{
    AccountAuthResponse, AccountStatus, AudiusLibrary, ChordChartData, ImportedPlaylist,
    LyricsData, PersistedState, PlaybackStream, ProcessMemoryEntry, ProviderHealth, ProviderKind,
    ResolvedStream, RuntimeMemoryStats, SheetMusicData, SoundCloudLibrary, StatsFmDashboard,
    SyncResult, SyncServerHealth, Track, YouTubeHomeFeed,
};
use crate::plugins::{
    InstalledPluginRecord, OfficialCatalogResponse, PluginHttpRequest, PluginHttpResponse,
    PluginManager, PluginManifest,
};
use crate::providers::{new_stream_cache, StreamCache};
use crate::store::Store;
use crate::stream_proxy::StreamProxyHandle;
use crate::win_loopback_fft::WinLoopbackFftController;

static ALLOW_EXIT: AtomicBool = AtomicBool::new(false);
#[cfg(target_os = "windows")]
static TRIM_GENERATION: AtomicU64 = AtomicU64::new(0);
#[cfg(target_os = "windows")]
static SUSPEND_GENERATION: AtomicU64 = AtomicU64::new(0);
// 0 = Active, 1 = Suspending, 2 = Suspended
#[cfg(target_os = "windows")]
static WEBVIEW_SUSPEND_STATE: AtomicU8 = AtomicU8::new(0);
#[cfg(target_os = "windows")]
static WEBVIEW_LOW_MEM: AtomicBool = AtomicBool::new(false);
#[cfg(target_os = "windows")]
static MEMORY_PRIORITY_LOWERED: AtomicBool = AtomicBool::new(false);

#[cfg(target_os = "windows")]
const WEBVIEW_ARGS_LEAN_GPU: &str = r#"--enable-features=NetworkServiceInProcess --disable-features=msWebOOUI,msPdfOOUI,msEdgeShoppingAssistant,msEdgeCollections,msEdgeWorkspaces,msEdgeSidebarV2,msEdgeDiscover,msEdgeMiniMenu,InterestFeedContentSuggestions,PasswordManager,Translate,MediaRouter,OptimizationHints,AutofillServerCommunication,BackForwardCache,Prerender2,SpareRendererForSitePerProcess,OptimizationGuideModelDownloading,OptimizationGuideOnDeviceModel,AudioServiceOutOfProcess,MetricsReporting,WebRtcHideLocalIpsWithMdns,Spellcheck --disable-breakpad --disable-crash-reporter --disable-background-networking --disable-component-update --disable-domain-reliability --disable-sync --disable-extensions --disable-speech-api --disable-notifications --disable-logging --no-pings --disable-default-apps --disable-spell-checking --disable-metrics --disable-metrics-reporting --disable-hang-monitor --disk-cache-size=4194304 --media-cache-size=67108864 --js-flags="--max-old-space-size=256 --max-semi-space-size=16 --memory-reducer""#;

#[cfg(target_os = "windows")]
fn webview_browser_args() -> String { WEBVIEW_ARGS_LEAN_GPU.to_string() }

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
    pub auth_transition: AsyncRwLock<()>,
}

impl AppRuntime {
    fn new() -> Self {
        let client = Client::builder()
            .connect_timeout(Duration::from_secs(20)).read_timeout(Duration::from_secs(25))
            .redirect(stream_proxy::build_public_redirect_policy(8))
            .tcp_nodelay(true).tcp_keepalive(Duration::from_secs(30))
            .http2_keep_alive_interval(Some(Duration::from_secs(20))).http2_keep_alive_while_idle(true)
            .pool_max_idle_per_host(6).pool_idle_timeout(Duration::from_secs(120))
            .build().expect("API HTTP client init");
        let mut sb = Client::builder()
            .connect_timeout(Duration::from_secs(20))
            .read_timeout(Duration::from_secs(20))
            .redirect(stream_proxy::build_public_redirect_policy(8))
            .tcp_nodelay(true).tcp_keepalive(Duration::from_secs(30))
            .pool_max_idle_per_host(6).pool_idle_timeout(Duration::from_secs(90));
        #[cfg(target_os = "windows")]
        { sb = sb.http1_only(); }
        #[cfg(not(target_os = "windows"))]
        { sb = sb.http2_keep_alive_interval(Some(Duration::from_secs(20))).http2_keep_alive_while_idle(true); }
        let stream_client = sb.build().expect("Stream HTTP client init");

        let store = Store::open();
        let accounts = AccountManager::open(store.dir().to_path_buf());
        let plugins = Arc::new(PluginManager::open(store.dir().to_path_buf()));
        if accounts.is_signed_in() {
            let guest = store.get();
            store.set_active_in_memory(accounts.hydrate_initial_state(&guest));
        }
        Self {
            client, stream_client, store, accounts, plugins,
            loopback_fft: WinLoopbackFftController::new(),
            cache: new_stream_cache(), proxy: OnceCell::new(), is_paused: AtomicBool::new(true),
            auth_transition: AsyncRwLock::new(()),
        }
    }

    /// Initializes loopback proxy once and wires plugin manager + allowed hosts inside `get_or_try_init`
    /// only when plugins are enabled.
    async fn get_proxy(&self) -> Result<&StreamProxyHandle, String> {
        self.proxy.get_or_try_init(|| async {
            let proxy = StreamProxyHandle::start(self.stream_client.clone()).await?;
            if plugins::PLUGINS_ENABLED {
                proxy.set_plugin_manager(Arc::clone(&self.plugins)).await;
                proxy.set_allowed_plugin_hosts(self.plugins.collect_allowed_stream_hosts()).await;
            }
            Ok(proxy)
        }).await
    }

    async fn sync_proxy_plugin_hosts(&self) {
        if !plugins::PLUGINS_ENABLED { return; }
        if let Some(proxy) = self.proxy.get() {
            proxy.set_allowed_plugin_hosts(self.plugins.collect_allowed_stream_hosts()).await;
        }
    }
}

fn sanitize_short_text(raw: &str, max_chars: usize) -> String {
    raw.chars().filter(|c| !c.is_control() || *c == ' ').take(max_chars).collect::<String>().trim().to_string()
}

fn validate_plugin_stream_mime(raw: Option<String>) -> Result<String, String> {
    let base = raw.unwrap_or_else(|| "audio/mpeg".into()).split(';').next().unwrap_or("").trim().to_ascii_lowercase();
    if matches!(base.as_str(),
        "audio/mpeg" | "audio/mp4" | "audio/aac" | "audio/ogg" | "audio/flac" | "audio/wav"
        | "audio/webm" | "audio/opus" | "application/vnd.apple.mpegurl" | "application/x-mpegurl"
    ) { Ok(base) } else { Err(format!("Unsupported plugin stream MIME type: '{base}'")) }
}

// ── State & Account Sync Commands ──
#[tauri::command] async fn get_proxy_base_url(runtime: State<'_, Arc<AppRuntime>>) -> Result<String, String> { Ok(runtime.get_proxy().await?.base_url.clone()) }
#[tauri::command] fn get_persisted_state(runtime: State<'_, Arc<AppRuntime>>) -> PersistedState { runtime.store.get() }
#[tauri::command] fn get_account_status(runtime: State<'_, Arc<AppRuntime>>) -> AccountStatus { runtime.accounts.status() }
#[tauri::command] fn get_sync_server_url(runtime: State<'_, Arc<AppRuntime>>) -> String { runtime.accounts.get_sync_server_url() }
#[tauri::command] fn set_sync_server_url(runtime: State<'_, Arc<AppRuntime>>, url: String) -> Result<AccountStatus, String> { runtime.accounts.set_sync_server_url(&url)?; Ok(runtime.accounts.status()) }
#[tauri::command] fn set_sync_config(runtime: State<'_, Arc<AppRuntime>>, mode: String, custom_url: Option<String>) -> Result<AccountStatus, String> { runtime.accounts.set_sync_config(SyncMode::parse(&mode)?, custom_url.as_deref()) }
#[tauri::command] async fn check_sync_server_health(runtime: State<'_, Arc<AppRuntime>>, url: Option<String>) -> Result<SyncServerHealth, String> { Ok(runtime.accounts.check_sync_health(&runtime.client, url.as_deref()).await) }
#[tauri::command] async fn change_account_password(runtime: State<'_, Arc<AppRuntime>>, current_password: String, new_password: String) -> Result<AccountStatus, String> { runtime.accounts.change_password(&runtime.client, &current_password, &new_password).await }

#[tauri::command]
async fn save_persisted_state(
    runtime: State<'_, Arc<AppRuntime>>, mut state: PersistedState, expected_signed_in: Option<bool>,
) -> Result<(), String> {
    if state.appearance.performance_mode.eq_ignore_ascii_case("feather") { state.appearance.performance_mode = "balanced".into(); }
    // Preserve existing plugin sync entries untouched while plugins are temporarily disabled.
    if !plugins::PLUGINS_ENABLED && state.plugins.is_empty() {
        let existing_plugins = runtime.store.get().plugins;
        if !existing_plugins.is_empty() {
            state.plugins = existing_plugins;
        }
    }
    let _auth_read = runtime.auth_transition.read().await;
    let rt = Arc::clone(&*runtime);
    let seq = rt.store.next_save_seq();
    let store_epoch = rt.store.current_session_epoch();
    let acct_sess_id = rt.accounts.active_session_id();
    let is_signed_in = acct_sess_id != 0;
    if let Some(expected) = expected_signed_in {
        if expected != is_signed_in {
            return Ok(());
        }
    }
    if is_signed_in {
        tokio::task::spawn_blocking(move || {
            let _ = rt.accounts.record_signed_in_save_with_seq_and_session(seq, acct_sess_id, &state)?;
            rt.store.save_device_local_fields_checked(seq, store_epoch, &state)?;
            Ok::<(), String>(())
        })
            .await.map_err(|e| format!("Encrypted vault save task failed: {e}"))?
    } else {
        tokio::task::spawn_blocking(move || rt.store.save_with_seq_epoch(seq, store_epoch, state))
            .await.map_err(|e| format!("State save task failed: {e}"))?
    }
}

#[tauri::command]
async fn connect_account_sync(runtime: State<'_, Arc<AppRuntime>>, password: String) -> Result<AccountAuthResponse, String> {
    let _auth_write = runtime.auth_transition.write().await;
    let res = runtime.accounts.connect_active_account_to_sync(&runtime.client, &password, &runtime.store.get()).await?;
    runtime.store.set_active_in_memory(res.state.clone());
    Ok(res)
}

#[tauri::command]
async fn register_account(
    runtime: State<'_, Arc<AppRuntime>>, username: String, password: String, include_guest_data: bool,
    remember_device: bool, sync_mode: Option<String>, sync_server_url: Option<String>,
) -> Result<AccountAuthResponse, String> {
    let _auth_write = runtime.auth_transition.write().await;
    let guest = runtime.store.read_guest_from_disk();
    let res = runtime.accounts.register(&runtime.client, &username, &password, &guest, include_guest_data, remember_device, sync_mode.as_deref(), sync_server_url.as_deref()).await?;
    runtime.store.set_active_in_memory(res.state.clone());
    Ok(res)
}

#[tauri::command]
async fn sign_in_account(
    runtime: State<'_, Arc<AppRuntime>>, username: String, password: String, merge_guest_data: bool,
    remember_device: bool, sync_mode: Option<String>, sync_server_url: Option<String>,
) -> Result<AccountAuthResponse, String> {
    let _auth_write = runtime.auth_transition.write().await;
    let guest = runtime.store.read_guest_from_disk();
    let res = runtime.accounts.sign_in(&runtime.client, &username, &password, &guest, merge_guest_data, remember_device, sync_mode.as_deref(), sync_server_url.as_deref()).await?;
    runtime.store.set_active_in_memory(res.state.clone());
    Ok(res)
}

#[tauri::command]
async fn sign_out_account(runtime: State<'_, Arc<AppRuntime>>) -> Result<AccountAuthResponse, String> {
    let _auth_write = runtime.auth_transition.write().await;
    runtime.store.bump_session_epoch();
    let res = runtime.accounts.sign_out(&runtime.client, runtime.store.read_guest_from_disk()).await?;
    runtime.store.set_active_in_memory(res.state.clone());
    Ok(res)
}

#[tauri::command]
async fn sync_account_now(runtime: State<'_, Arc<AppRuntime>>) -> Result<SyncResult, String> {
    let mut res = runtime.accounts.sync_now(&runtime.client, &runtime.store.get()).await?;
    if let Some(ref mut st) = res.state {
        // Re-apply latest device-local fields so adjustments made during sync round-trips are never reverted.
        let (vol, muted, perf) = runtime.store.device_local_snapshot();
        st.volume = vol;
        st.muted = muted;
        st.appearance.performance_mode = perf;
        runtime.store.set_active_in_memory(st.clone());
    }
    Ok(res)
}

#[tauri::command]
async fn delete_account(runtime: State<'_, Arc<AppRuntime>>, password: String) -> Result<AccountAuthResponse, String> {
    let _auth_write = runtime.auth_transition.write().await;
    runtime.store.bump_session_epoch();
    let res = runtime.accounts.delete_account(&runtime.client, &password, runtime.store.read_guest_from_disk()).await?;
    runtime.store.set_active_in_memory(res.state.clone());
    Ok(res)
}

// ── Search, Playback, Lyrics, Chords & Stats.fm Commands ──
#[tauri::command]
async fn search_tracks(
    app: tauri::AppHandle, runtime: State<'_, Arc<AppRuntime>>, query: String,
    provider_filter: Option<String>, search_id: Option<u64>,
) -> Result<Vec<Track>, String> {
    let query = sanitize_short_text(&query, 200);
    if query.is_empty() { return Ok(Vec::new()); }
    if provider_filter.as_deref().map(|p| p.eq_ignore_ascii_case("local") || p.eq_ignore_ascii_case("plugin")).unwrap_or(false) {
        if !plugins::PLUGINS_ENABLED {
            return Ok(Vec::new());
        }
        if provider_filter.as_deref().map(|p| p.eq_ignore_ascii_case("local")).unwrap_or(false) {
            let rt = Arc::clone(&*runtime);
            return tokio::task::spawn_blocking(move || rt.plugins.scan_local_library(Some(&query)))
                .await.map_err(|e| format!("Local library scan failed: {e}"))?;
        }
    }
    let accounts = runtime.store.get_accounts();
    let include_local = plugins::PLUGINS_ENABLED
        && provider_filter.as_deref().map(|f| f.is_empty() || f.eq_ignore_ascii_case("all")).unwrap_or(true);
    let local_fut = async {
        if !include_local {
            return Vec::new();
        }
        let (rt, q_local) = (Arc::clone(&*runtime), query.clone());
        tokio::task::spawn_blocking(move || rt.plugins.scan_local_library(Some(&q_local)))
            .await
            .ok()
            .and_then(Result::ok)
            .unwrap_or_default()
    };
    let remote_fut = providers::search_streaming(&runtime.client, &query, provider_filter.as_deref(), &accounts, move |partial| {
        if let Some(sid) = search_id { let _ = app.emit("cadence://search-partial", serde_json::json!({ "searchId": sid, "tracks": partial })); }
    });
    let (remote_res, local_hits) = tokio::join!(remote_fut, local_fut);
    let mut results = remote_res?;
    if !local_hits.is_empty() {
        let mut merged: Vec<Track> = local_hits.into_iter().take(12).collect();
        merged.extend(results);
        results = merged;
    }
    Ok(results)
}

#[tauri::command]
async fn resolve_track_stream(
    runtime: State<'_, Arc<AppRuntime>>, track: Track, force_refresh: Option<bool>, preferred_provider: Option<String>,
) -> Result<PlaybackStream, String> {
    let use_local_direct = track.provider == ProviderKind::Local
        && preferred_provider.as_deref().map(|p| p.trim().is_empty() || p.eq_ignore_ascii_case("local")).unwrap_or(true);
    if use_local_direct || (!plugins::PLUGINS_ENABLED && track.provider == ProviderKind::Plugin && preferred_provider.as_deref().map(|p| p.trim().is_empty()).unwrap_or(true)) {
        if !plugins::PLUGINS_ENABLED {
            return Err("Plugins and local library tracks are temporarily disabled.".into());
        }
        let (rt, sid) = (Arc::clone(&*runtime), track.source_id.clone());
        let resolved = tokio::task::spawn_blocking(move || rt.plugins.resolve_local_track(&sid))
            .await.map_err(|e| format!("Local track resolve failed: {e}"))??;
        let proxy_url = runtime.get_proxy().await?.register_stream(resolved.clone()).await;
        return Ok(PlaybackStream {
            proxy_url, mime_type: resolved.mime_type, bitrate: resolved.bitrate, is_hls: false, is_embed: false,
            quality_label: resolved.quality_label, resolved_provider: ProviderKind::Local, title: track.title, artist: track.artist,
        });
    }
    let gen = providers::next_play_generation();
    let accounts = runtime.store.get_accounts();
    let mut resolved = providers::resolve_track_stream_with_gen(
        &runtime.client, &runtime.stream_client, &track, &runtime.cache, &accounts,
        force_refresh.unwrap_or(false), preferred_provider.as_deref(), Some(gen),
    ).await?;
    let is_embed = resolved.youtube_embed_id().is_some();
    let warmed = resolved.warmed_head.take();
    let proxy = runtime.get_proxy().await?;
    if !is_embed { if let Some(h) = warmed { proxy.seed_warmed_head(h).await; } }
    let proxy_url = proxy.register_stream(resolved.clone()).await;
    Ok(PlaybackStream {
        proxy_url, mime_type: resolved.mime_type, bitrate: resolved.bitrate, is_hls: resolved.is_hls, is_embed,
        quality_label: resolved.quality_label, resolved_provider: resolved.provider, title: track.title, artist: track.artist,
    })
}

#[tauri::command] async fn find_alternate_sources(runtime: State<'_, Arc<AppRuntime>>, track: Track) -> Result<Vec<Track>, String> { providers::find_alternate_sources(&runtime.client, &track, &runtime.store.get_accounts()).await }
#[tauri::command] async fn youtube_home_feed(runtime: State<'_, Arc<AppRuntime>>) -> Result<YouTubeHomeFeed, String> { providers::youtube::fetch_home_feed(&runtime.client).await }
#[tauri::command] async fn audius_trending(runtime: State<'_, Arc<AppRuntime>>, limit: Option<usize>) -> Result<Vec<Track>, String> { providers::audius::fetch_trending(&runtime.client, limit.unwrap_or(18)).await }
#[tauri::command] async fn audius_user_library(runtime: State<'_, Arc<AppRuntime>>, handle: String) -> Result<AudiusLibrary, String> { providers::audius::fetch_user_library(&runtime.client, &handle).await }
#[tauri::command] async fn radio_featured(runtime: State<'_, Arc<AppRuntime>>, limit: Option<usize>) -> Result<Vec<Track>, String> { providers::radiobrowser::fetch_featured_stations(&runtime.client, limit.unwrap_or(16)).await }
#[tauri::command] async fn soundcloud_user_library(runtime: State<'_, Arc<AppRuntime>>, handle: String) -> Result<SoundCloudLibrary, String> { providers::soundcloud::fetch_user_library(&runtime.client, &handle, &runtime.store.get_accounts()).await }
#[tauri::command] async fn spotify_user_playlists(runtime: State<'_, Arc<AppRuntime>>, token: Option<String>) -> Result<Vec<ImportedPlaylist>, String> { providers::spotify::fetch_user_playlists(&runtime.client, &token.unwrap_or_else(|| runtime.store.get_spotify_token())).await }
#[tauri::command] async fn fetch_lyrics(runtime: State<'_, Arc<AppRuntime>>, title: String, artist: String, album: Option<String>, duration_ms: Option<u64>) -> Result<LyricsData, String> { lyrics::fetch_lyrics(&runtime.client, &title, &artist, album.as_deref(), duration_ms).await }
#[tauri::command] async fn fetch_chords(runtime: State<'_, Arc<AppRuntime>>, title: String, artist: String, preferred_url: Option<String>, query_override: Option<String>) -> Result<ChordChartData, String> { chords::fetch_chords(&runtime.client, &title, &artist, preferred_url.as_deref(), query_override.as_deref()).await }
#[tauri::command] async fn fetch_sheet_music(runtime: State<'_, Arc<AppRuntime>>, title: String, artist: String, preferred_url: Option<String>, query_override: Option<String>) -> Result<SheetMusicData, String> { sheet_music::fetch_sheet_music(&runtime.client, &title, &artist, preferred_url.as_deref(), query_override.as_deref()).await }
#[tauri::command]
async fn pick_local_score_file() -> Result<Option<SheetMusicData>, String> {
    let handle = rfd::AsyncFileDialog::new()
        .set_title("Open Sheet Music or Tablature File")
        .add_filter("Music Scores", &["musicxml", "xml", "mxl", "gp", "gp3", "gp4", "gp5", "gpx", "gp7", "gp8", "mid", "midi", "abc"])
        .pick_file()
        .await;
    let Some(file) = handle else { return Ok(None); };
    let path = file.path().to_path_buf();
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("score.xml").to_string();
    let loaded = tokio::task::spawn_blocking(move || {
        let bytes = std::fs::read(&path).map_err(|e| format!("Failed reading score file: {e}"))?;
        sheet_music::load_local_score_bytes(&name, &bytes)
    })
    .await
    .map_err(|e| format!("Local score load task failed: {e}"))??;
    Ok(Some(loaded))
}
#[tauri::command] async fn check_providers_health(runtime: State<'_, Arc<AppRuntime>>) -> Result<Vec<ProviderHealth>, String> { Ok(providers::check_providers_health(&runtime.client, &runtime.store.get_accounts()).await) }
#[tauri::command] async fn statsfm_charts(runtime: State<'_, Arc<AppRuntime>>, limit: Option<usize>) -> Result<Vec<Track>, String> { statsfm::fetch_global_charts(&runtime.client, limit.unwrap_or(30)).await }

#[tauri::command]
async fn import_playlist_url(runtime: State<'_, Arc<AppRuntime>>, url: String) -> Result<ImportedPlaylist, String> {
    let clean = sanitize_short_text(&url, 2048);
    if providers::spotify::parse_spotify_url(&clean).is_none() {
        stream_proxy::validate_public_http_url(&clean)?;
    }
    providers::import_playlist_url(&runtime.client, &clean, &runtime.store.get_accounts()).await
}

#[tauri::command]
async fn youtube_up_next(runtime: State<'_, Arc<AppRuntime>>, track: Track, limit: Option<usize>) -> Result<Vec<Track>, String> {
    let valid_yt_id = track.provider == ProviderKind::Youtube
        && track.source_id.len() == 11
        && track.source_id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
    let vid = if valid_yt_id { track.source_id }
    else {
        providers::youtube::search_songs(&runtime.client, &format!("{} {}", track.title, track.artist), 1).await?
            .first().map(|t| t.source_id.clone()).ok_or_else(|| "Could not seed YouTube Auto-Radio for this track".to_string())?
    };
    providers::youtube::fetch_up_next(&runtime.client, &vid, limit.unwrap_or(12)).await
}

#[tauri::command]
async fn statsfm_dashboard(runtime: State<'_, Arc<AppRuntime>>, handle: String, range: Option<String>, token: Option<String>) -> Result<StatsFmDashboard, String> {
    let clean_h = sanitize_short_text(&handle, 100);
    if clean_h.is_empty() { return Err("Enter a stats.fm username first.".into()); }
    let clean_t = token.map(|t| sanitize_short_text(&t, 4096));
    statsfm::fetch_dashboard(&runtime.client, &clean_h, range.as_deref().unwrap_or("weeks"), clean_t.as_deref()).await
}

#[tauri::command]
fn open_auth_window(_app: tauri::AppHandle, service: String) -> Result<(), String> {
    let target_url = match service.as_str() {
        "statsfm" => "https://stats.fm/login",
        "soundcloud" => "https://soundcloud.com/signin",
        "youtube" => "https://music.youtube.com/",
        "spotify" => "https://open.spotify.com/",
        "audius" => "https://audius.co/signin",
        "jamendo" => "https://devportal.jamendo.com/",
        _ => return Err(format!("Unknown service: {service}")),
    };
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        std::process::Command::new("rundll32.exe")
            .args(["url.dll,FileProtocolHandler", target_url])
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map_err(|e| format!("Could not open browser for {service}: {e}"))?;
        return Ok(());
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open").arg(target_url).spawn().map_err(|e| format!("Could not open browser: {e}"))?;
        return Ok(());
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open").arg(target_url).spawn().map_err(|e| format!("Could not open browser: {e}"))?;
        return Ok(());
    }
}

#[tauri::command] fn open_statsfm_auth_window(app: tauri::AppHandle) -> Result<(), String> { open_auth_window(app, "statsfm".into()) }

#[tauri::command]
async fn prefetch_track_stream(runtime: State<'_, Arc<AppRuntime>>, track: Track) -> Result<bool, String> {
    let mut resolved = providers::resolve_track_stream_prefetch(
        &runtime.client, &runtime.stream_client, &track, &runtime.cache, &runtime.store.get_accounts(),
    ).await?;
    if !resolved.is_hls && resolved.youtube_embed_id().is_none() {
        if let Ok(proxy) = runtime.get_proxy().await {
            if let Some(h) = resolved.warmed_head.take() { proxy.seed_warmed_head(h).await; }
            else { let _ = proxy.warm_stream_head(&resolved).await; }
        }
    }
    Ok(true)
}

// ── Windows WebView2 & Process Memory Management ──
#[cfg(target_os = "windows")] fn cancel_pending_trim() { TRIM_GENERATION.fetch_add(1, Ordering::SeqCst); }

#[cfg(target_os = "windows")]
fn set_webview_memory_level(app: &tauri::AppHandle, low: bool) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{ICoreWebView2_19, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL};
    use windows_core::Interface;
    let prev = WEBVIEW_LOW_MEM.swap(low, Ordering::SeqCst);
    if !low && !prev { return; }
    if let Some(win) = app.get_webview_window("main") {
        let level = if low { COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW } else { COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL };
        let _ = win.with_webview(move |wv| unsafe {
            if let Ok(core) = wv.controller().CoreWebView2() {
                if let Ok(wv19) = core.cast::<ICoreWebView2_19>() { let _ = wv19.SetMemoryUsageTargetLevel(level); }
            }
        });
    }
}

#[cfg(target_os = "windows")]
fn set_webview_suspended(app: &tauri::AppHandle, suspend: bool) {
    use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2_3;
    use webview2_com::TrySuspendCompletedHandler;
    use windows_core::Interface;
    if !suspend {
        SUSPEND_GENERATION.fetch_add(1, Ordering::SeqCst);
        if WEBVIEW_SUSPEND_STATE.swap(0, Ordering::SeqCst) == 0 { return; }
        let Some(win) = app.get_webview_window("main") else { return; };
        let _ = win.with_webview(move |wv| unsafe {
            if let Ok(wv3) = wv.controller().CoreWebView2().and_then(|c| c.cast::<ICoreWebView2_3>()) {
                let _ = wv3.Resume();
            }
        });
        return;
    }
    if WEBVIEW_SUSPEND_STATE.compare_exchange(0, 1, Ordering::SeqCst, Ordering::SeqCst).is_err() {
        return;
    }
    let Some(win) = app.get_webview_window("main") else {
        WEBVIEW_SUSPEND_STATE.store(0, Ordering::SeqCst);
        return;
    };
    let gen = SUSPEND_GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
    let res = win.with_webview(move |wv| unsafe {
        if let Ok(wv3) = wv.controller().CoreWebView2().and_then(|c| c.cast::<ICoreWebView2_3>()) {
            let cb = wv3.clone();
            let handler = TrySuspendCompletedHandler::create(Box::new(move |hr, ok| {
                if hr.is_ok() && ok {
                    if SUSPEND_GENERATION.load(Ordering::SeqCst) != gen {
                        WEBVIEW_SUSPEND_STATE.store(0, Ordering::SeqCst);
                        let _ = cb.Resume();
                    } else {
                        WEBVIEW_SUSPEND_STATE.store(2, Ordering::SeqCst);
                    }
                } else {
                    WEBVIEW_SUSPEND_STATE.store(0, Ordering::SeqCst);
                }
                Ok(())
            }));
            if wv3.TrySuspend(&handler).is_err() {
                WEBVIEW_SUSPEND_STATE.store(0, Ordering::SeqCst);
            }
        } else {
            WEBVIEW_SUSPEND_STATE.store(0, Ordering::SeqCst);
        }
    });
    if res.is_err() {
        WEBVIEW_SUSPEND_STATE.store(0, Ordering::SeqCst);
    }
}

#[cfg(target_os = "windows")]
async fn query_webview_process_infos(app: &tauri::AppHandle) -> Vec<(u32, String)> {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2Environment8, ICoreWebView2_2, COREWEBVIEW2_PROCESS_KIND,
        COREWEBVIEW2_PROCESS_KIND_BROWSER, COREWEBVIEW2_PROCESS_KIND_GPU, COREWEBVIEW2_PROCESS_KIND_PPAPI_BROKER,
        COREWEBVIEW2_PROCESS_KIND_PPAPI_PLUGIN, COREWEBVIEW2_PROCESS_KIND_RENDERER,
        COREWEBVIEW2_PROCESS_KIND_SANDBOX_HELPER, COREWEBVIEW2_PROCESS_KIND_UTILITY,
    };
    use windows_core::Interface;
    let Some(win) = app.get_webview_window("main") else { return Vec::new(); };
    let (tx, rx) = tokio::sync::oneshot::channel();
    if win.with_webview(move |wv| unsafe {
        let mut out = Vec::new();
        if let Ok(list) = wv.controller().CoreWebView2().and_then(|c| c.cast::<ICoreWebView2_2>())
            .and_then(|w| w.Environment()).and_then(|e| e.cast::<ICoreWebView2Environment8>()).and_then(|e| e.GetProcessInfos())
        {
            let mut count = 0u32;
            if list.Count(&mut count).is_ok() {
                for i in 0..count {
                    if let Ok(info) = list.GetValueAtIndex(i) {
                        let (mut pid, mut kind) = (0i32, COREWEBVIEW2_PROCESS_KIND(0));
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
        let _ = tx.send(out);
    }).is_err() { return Vec::new(); }
    tokio::time::timeout(Duration::from_millis(450), rx).await.ok().and_then(Result::ok).unwrap_or_default()
}

#[cfg(target_os = "windows")]
fn collect_child_pids(root_pid: u32) -> Vec<u32> {
    use std::collections::{HashSet, VecDeque};
    use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS};
    let mut out = Vec::new();
    unsafe {
        let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snap == INVALID_HANDLE_VALUE || snap.is_null() { return out; }
        let mut e: PROCESSENTRY32W = std::mem::zeroed();
        e.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        let mut pairs = Vec::with_capacity(128);
        if Process32FirstW(snap, &mut e) != 0 {
            loop { pairs.push((e.th32ProcessID, e.th32ParentProcessID)); if Process32NextW(snap, &mut e) == 0 { break; } }
        }
        CloseHandle(snap);
        let (mut visited, mut q) = (HashSet::from([root_pid]), VecDeque::from([root_pid]));
        while let Some(parent) = q.pop_front() {
            for &(pid, ppid) in &pairs {
                if ppid == parent && visited.insert(pid) { q.push_back(pid); out.push(pid); }
            }
        }
    }
    out
}

#[cfg(target_os = "windows")]
fn query_pid_memory_bytes(pid: u32) -> Option<(u64, u64)> {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::ProcessStatus::{K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS, PROCESS_MEMORY_COUNTERS_EX2};
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, GetCurrentProcessId, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};
    unsafe {
        let is_self = pid == GetCurrentProcessId();
        let h = if is_self { GetCurrentProcess() } else { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
        if h.is_null() { return None; }
        let mut c: PROCESS_MEMORY_COUNTERS_EX2 = std::mem::zeroed();
        c.cb = std::mem::size_of::<PROCESS_MEMORY_COUNTERS_EX2>() as u32;
        let ok = K32GetProcessMemoryInfo(h, &mut c as *mut _ as *mut PROCESS_MEMORY_COUNTERS, c.cb);
        if !is_self { CloseHandle(h); }
        (ok != 0).then(|| (if c.PrivateWorkingSetSize > 0 { c.PrivateWorkingSetSize as u64 } else { c.WorkingSetSize as u64 }, c.WorkingSetSize as u64))
    }
}

#[cfg(target_os = "windows")]
fn update_process_tree_memory(extra_pids: Vec<u32>, trim: bool, set_prio: Option<u32>) {
    use std::collections::HashSet;
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Memory::{GetProcessHeap, HeapCompact};
    use windows_sys::Win32::System::ProcessStatus::K32EmptyWorkingSet;
    use windows_sys::Win32::System::Threading::{
        GetCurrentProcess, GetCurrentProcessId, OpenProcess, ProcessMemoryPriority, SetProcessInformation,
        MEMORY_PRIORITY_INFORMATION, PROCESS_QUERY_INFORMATION, PROCESS_SET_INFORMATION, PROCESS_SET_QUOTA,
    };
    unsafe {
        if trim {
            let heap = GetProcessHeap();
            if !heap.is_null() { HeapCompact(heap, 0); }
            K32EmptyWorkingSet(GetCurrentProcess());
        }
        let root = GetCurrentProcessId();
        let mut targets: HashSet<u32> = collect_child_pids(root).into_iter().collect();
        targets.extend(extra_pids.into_iter().filter(|&p| p != root));
        let desired = if trim { PROCESS_QUERY_INFORMATION | PROCESS_SET_QUOTA } else { 0 }
            | if set_prio.is_some() { PROCESS_SET_INFORMATION } else { 0 };
        for pid in targets {
            let mut h = OpenProcess(desired, 0, pid);
            if h.is_null() && trim && set_prio.is_some() { h = OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_SET_QUOTA, 0, pid); }
            if !h.is_null() {
                if let Some(p) = set_prio {
                    let info = MEMORY_PRIORITY_INFORMATION { MemoryPriority: p };
                    let _ = SetProcessInformation(h, ProcessMemoryPriority, &info as *const _ as *const _, std::mem::size_of::<MEMORY_PRIORITY_INFORMATION>() as u32);
                }
                if trim { K32EmptyWorkingSet(h); }
                CloseHandle(h);
            }
        }
    }
}

#[cfg(target_os = "windows")]
fn trim_process_tree_memory(extra: Vec<u32>, lower_priority: bool) {
    use windows_sys::Win32::System::Threading::MEMORY_PRIORITY_LOW;
    update_process_tree_memory(extra, true, lower_priority.then_some(MEMORY_PRIORITY_LOW));
    if lower_priority { MEMORY_PRIORITY_LOWERED.store(true, Ordering::SeqCst); }
}

#[cfg(target_os = "windows")]
fn restore_runtime_memory_priority(app: &tauri::AppHandle) {
    use windows_sys::Win32::System::Threading::MEMORY_PRIORITY_NORMAL;
    if !MEMORY_PRIORITY_LOWERED.swap(false, Ordering::SeqCst) { return; }
    let app_clone = app.clone();
    tauri::async_runtime::spawn(async move {
        let extra: Vec<u32> = query_webview_process_infos(&app_clone).await.into_iter().map(|(p, _)| p).collect();
        let _ = tokio::task::spawn_blocking(move || update_process_tree_memory(extra, false, Some(MEMORY_PRIORITY_NORMAL))).await;
    });
}

#[cfg(target_os = "windows")]
fn wake_webview(app: &tauri::AppHandle) {
    cancel_pending_trim();
    set_webview_suspended(app, false);
    set_webview_memory_level(app, false);
    restore_runtime_memory_priority(app);
}

async fn purge_runtime_caches(runtime: &Arc<AppRuntime>) {
    providers::purge_caches(&runtime.cache).await;
    chords::purge_cache().await;
    lyrics::purge_cache().await;
    sheet_music::purge_cache().await;
    if let Some(p) = runtime.proxy.get() { p.purge_caches().await; }
}

#[cfg(target_os = "windows")]
fn schedule_tray_memory_trim(app: tauri::AppHandle, runtime: Arc<AppRuntime>) {
    let gen = TRIM_GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(4200)).await;
        if TRIM_GENERATION.load(Ordering::SeqCst) != gen { return; }
        if !app.get_webview_window("main").map(|w| !w.is_visible().unwrap_or(true) || w.is_minimized().unwrap_or(false)).unwrap_or(false) { return; }
        let is_paused = runtime.is_paused.load(Ordering::Relaxed);
        if is_paused {
            set_webview_memory_level(&app, true);
            tokio::time::sleep(Duration::from_millis(400)).await;
            if TRIM_GENERATION.load(Ordering::SeqCst) != gen { return; }
        }
        let extra: Vec<u32> = query_webview_process_infos(&app).await.into_iter().map(|(p, _)| p).collect();
        let _ = tokio::task::spawn_blocking(move || trim_process_tree_memory(extra, is_paused)).await;
    });
}

#[tauri::command]
async fn get_memory_stats(app: tauri::AppHandle) -> RuntimeMemoryStats {
    #[cfg(target_os = "windows")]
    {
        use windows_sys::Win32::System::Threading::GetCurrentProcessId;
        let root_pid = unsafe { GetCurrentProcessId() };
        let wv_infos = query_webview_process_infos(&app).await;
        return tokio::task::spawn_blocking(move || {
            let mut roles = HashMap::from([(root_pid, "Rust Core".to_string())]);
            roles.extend(wv_infos);
            for child in collect_child_pids(root_pid) { roles.entry(child).or_insert_with(|| "WebView2 Helper".into()); }
            let (mut entries, mut tot_p, mut tot_ws, mut rust_p) = (Vec::with_capacity(roles.len()), 0u64, 0u64, 0u64);
            let mb = |b: u64| (b as f64 / 1_048_576.0 * 10.0).round() / 10.0;
            for (pid, role) in roles {
                if let Some((pb, wb)) = query_pid_memory_bytes(pid) {
                    tot_p += pb; tot_ws += wb;
                    if pid == root_pid { rust_p = pb; }
                    entries.push(ProcessMemoryEntry { pid, role, private_ws_mb: mb(pb), working_set_mb: mb(wb) });
                }
            }
            entries.sort_by(|a, b| b.private_ws_mb.partial_cmp(&a.private_ws_mb).unwrap_or(std::cmp::Ordering::Equal));
            RuntimeMemoryStats {
                total_private_ws_mb: mb(tot_p), total_working_set_mb: mb(tot_ws),
                rust_mb: mb(rust_p), webview_mb: mb(tot_p.saturating_sub(rust_p)),
                process_count: entries.len(), processes: entries,
            }
        }).await.unwrap_or(RuntimeMemoryStats { total_private_ws_mb: 0.0, total_working_set_mb: 0.0, rust_mb: 0.0, webview_mb: 0.0, process_count: 0, processes: Vec::new() });
    }
    #[cfg(not(target_os = "windows"))]
    { let _ = app; RuntimeMemoryStats { total_private_ws_mb: 0.0, total_working_set_mb: 0.0, rust_mb: 0.0, webview_mb: 0.0, process_count: 0, processes: Vec::new() } }
}

#[tauri::command]
async fn trim_runtime_memory(
    app: tauri::AppHandle, runtime: State<'_, Arc<AppRuntime>>, hidden: bool, paused: Option<bool>, purge_caches: Option<bool>,
) -> Result<(), String> {
    if let Some(p) = paused { runtime.is_paused.store(p, Ordering::Relaxed); }
    let is_paused = paused.unwrap_or_else(|| runtime.is_paused.load(Ordering::Relaxed));
    let do_purge = purge_caches.unwrap_or(hidden);
    if do_purge { purge_runtime_caches(&runtime).await; }
    #[cfg(target_os = "windows")]
    {
        use windows_sys::Win32::System::Threading::MEMORY_PRIORITY_NORMAL;
        if hidden {
            let gen = TRIM_GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
            set_webview_memory_level(&app, is_paused);
            if do_purge && is_paused {
                set_webview_suspended(&app, true);
            }
            tokio::time::sleep(Duration::from_millis(300)).await;
            if TRIM_GENERATION.load(Ordering::SeqCst) != gen { return Ok(()); }
            let extra: Vec<u32> = query_webview_process_infos(&app).await.into_iter().map(|(p, _)| p).collect();
            let _ = tokio::task::spawn_blocking(move || trim_process_tree_memory(extra, is_paused)).await;
        } else if do_purge {
            let gen = TRIM_GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
            set_webview_memory_level(&app, true);
            tokio::time::sleep(Duration::from_millis(250)).await;
            if TRIM_GENERATION.load(Ordering::SeqCst) != gen { return Ok(()); }
            let extra: Vec<u32> = query_webview_process_infos(&app).await.into_iter().map(|(p, _)| p).collect();
            let restore = MEMORY_PRIORITY_LOWERED.swap(false, Ordering::SeqCst);
            let _ = tokio::task::spawn_blocking(move || {
                trim_process_tree_memory(extra.clone(), false);
                if restore { update_process_tree_memory(extra, false, Some(MEMORY_PRIORITY_NORMAL)); }
            }).await;
            set_webview_memory_level(&app, false);
        } else { wake_webview(&app); }
    }
    #[cfg(not(target_os = "windows"))] { let _ = (app, hidden, paused); }
    Ok(())
}

fn emit_tray_action(app: &tauri::AppHandle, action: &'static str) {
    #[cfg(target_os = "windows")]
    {
        cancel_pending_trim();
        SUSPEND_GENERATION.fetch_add(1, Ordering::SeqCst);
        set_webview_memory_level(app, false);
        restore_runtime_memory_priority(app);
        let was_suspended = WEBVIEW_SUSPEND_STATE.swap(0, Ordering::SeqCst) != 0;
        if was_suspended {
            if let Some(win) = app.get_webview_window("main") {
                let app_c = app.clone();
                let res = win.with_webview(move |wv| unsafe {
                    use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2_3;
                    use windows_core::Interface;
                    if let Ok(wv3) = wv.controller().CoreWebView2().and_then(|c| c.cast::<ICoreWebView2_3>()) {
                        let _ = wv3.Resume();
                    }
                    tauri::async_runtime::spawn(async move {
                        tokio::time::sleep(Duration::from_millis(65)).await;
                        let _ = app_c.emit("cadence://tray-action", action);
                    });
                });
                if res.is_ok() { return; }
            }
        }
    }
    let _ = app.emit("cadence://tray-action", action);
}

fn restore_main_window(app: &tauri::AppHandle) {
    #[cfg(target_os = "windows")] wake_webview(app);
    if let Some(win) = app.get_webview_window("main") { let _ = win.unminimize(); let _ = win.show(); let _ = win.set_focus(); }
}

fn exit_app(app: &tauri::AppHandle) {
    ALLOW_EXIT.store(true, Ordering::SeqCst);
    if let Some(rt) = app.try_state::<Arc<AppRuntime>>() {
        rt.loopback_fft.set_active(false, app.clone());
    }
    let _ = app.remove_tray_by_id("cadence-tray");
    app.exit(0);
}

// ── Plugin Commands (Temporarily Gated by plugins::PLUGINS_ENABLED) ──
const PLUGINS_DISABLED_MSG: &str = "Plugins are temporarily disabled.";

#[tauri::command]
fn list_installed_plugins(runtime: State<'_, Arc<AppRuntime>>) -> Vec<InstalledPluginRecord> {
    if !plugins::PLUGINS_ENABLED { return Vec::new(); }
    runtime.plugins.list_installed()
}
#[tauri::command]
fn get_plugin_catalog_fast(runtime: State<'_, Arc<AppRuntime>>) -> OfficialCatalogResponse {
    if !plugins::PLUGINS_ENABLED {
        return OfficialCatalogResponse {
            entries: Vec::new(), source: "disabled".into(),
            catalog_url: String::new(), error: Some(PLUGINS_DISABLED_MSG.into()),
        };
    }
    runtime.plugins.get_cached_or_bundled_catalog()
}
#[tauri::command]
async fn sync_official_plugin_catalog(runtime: State<'_, Arc<AppRuntime>>, force: Option<bool>) -> Result<OfficialCatalogResponse, String> {
    if !plugins::PLUGINS_ENABLED {
        return Ok(OfficialCatalogResponse {
            entries: Vec::new(), source: "disabled".into(),
            catalog_url: String::new(), error: Some(PLUGINS_DISABLED_MSG.into()),
        });
    }
    Ok(runtime.plugins.sync_official_catalog(&runtime.client, force.unwrap_or(false)).await)
}
#[tauri::command]
async fn get_official_plugin_catalog(runtime: State<'_, Arc<AppRuntime>>) -> Result<OfficialCatalogResponse, String> {
    if !plugins::PLUGINS_ENABLED {
        return Ok(OfficialCatalogResponse {
            entries: Vec::new(), source: "disabled".into(),
            catalog_url: String::new(), error: Some(PLUGINS_DISABLED_MSG.into()),
        });
    }
    Ok(runtime.plugins.get_official_catalog(&runtime.client).await)
}
#[tauri::command]
async fn update_plugin_permissions(runtime: State<'_, Arc<AppRuntime>>, plugin_id: String, approved_permissions: Vec<String>) -> Result<Vec<String>, String> {
    if !plugins::PLUGINS_ENABLED { return Err(PLUGINS_DISABLED_MSG.into()); }
    let res = runtime.plugins.update_approved_permissions(&plugin_id, approved_permissions)?;
    runtime.sync_proxy_plugin_hosts().await;
    Ok(res)
}
#[tauri::command]
fn read_plugin_skin_css(runtime: State<'_, Arc<AppRuntime>>, plugin_id: String, css_rel_path: String) -> Result<String, String> {
    if !plugins::PLUGINS_ENABLED { return Err(PLUGINS_DISABLED_MSG.into()); }
    runtime.plugins.read_plugin_skin_css(&plugin_id, &css_rel_path)
}
#[tauri::command]
async fn pick_local_folder(title: Option<String>) -> Result<Option<String>, String> {
    let dialog_title = title.as_deref().map(|s| sanitize_short_text(s, 80)).filter(|s| !s.is_empty()).unwrap_or_else(|| "Select Folder".to_string());
    let picked = rfd::AsyncFileDialog::new().set_title(&dialog_title).pick_folder().await;
    Ok(picked.map(|h| h.path().to_string_lossy().into_owned()))
}
#[tauri::command]
async fn export_plugin_skin_package(
    runtime: State<'_, Arc<AppRuntime>>,
    manifest_json: String,
    css_text: String,
    suggested_name: Option<String>,
) -> Result<Option<String>, String> {
    if !plugins::PLUGINS_ENABLED { return Err(PLUGINS_DISABLED_MSG.into()); }
    let manifest: PluginManifest = serde_json::from_str(&manifest_json).map_err(|e| format!("Invalid skin manifest JSON: {e}"))?;
    plugins::validate_manifest(&manifest)?;
    let _ = &runtime;
    let pretty_manifest = serde_json::to_vec_pretty(&manifest).map_err(|e| format!("Failed formatting manifest: {e}"))?;
    let mut entries: Vec<(&str, &[u8])> = vec![("cadence-plugin.json", &pretty_manifest)];
    let css_bytes = css_text.as_bytes();
    if !css_text.trim().is_empty() {
        entries.push(("skin.css", css_bytes));
    }
    let zip_bytes = plugins::build_zip_package(&entries)?;
    let safe_file: String = suggested_name
        .as_deref()
        .unwrap_or(&manifest.id)
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
        .take(64)
        .collect();
    let fname = if safe_file.is_empty() { "cadence-skin.cadence-plugin".to_string() }
        else if safe_file.ends_with(".cadence-plugin") { safe_file }
        else { format!("{safe_file}.cadence-plugin") };
    let handle = rfd::AsyncFileDialog::new()
        .set_title("Export Cadence UI Skin Package")
        .add_filter("Cadence Plugin", &["cadence-plugin"])
        .set_file_name(&fname)
        .save_file()
        .await;
    let Some(target) = handle else { return Ok(None); };
    let path = target.path().to_path_buf();
    let path_str = path.to_string_lossy().into_owned();
    tokio::task::spawn_blocking(move || std::fs::write(&path, &zip_bytes).map_err(|e| format!("Failed saving plugin package: {e}")))
        .await
        .map_err(|e| format!("Export task failed: {e}"))??;
    Ok(Some(path_str))
}
#[tauri::command]
fn get_plugin_catalog_url(runtime: State<'_, Arc<AppRuntime>>) -> String {
    if !plugins::PLUGINS_ENABLED { return String::new(); }
    runtime.plugins.get_catalog_url()
}
#[tauri::command]
fn set_plugin_catalog_url(runtime: State<'_, Arc<AppRuntime>>, url: String) -> Result<String, String> {
    if !plugins::PLUGINS_ENABLED { return Err(PLUGINS_DISABLED_MSG.into()); }
    runtime.plugins.set_catalog_url(&url)
}
#[tauri::command]
async fn plugin_http_fetch(runtime: State<'_, Arc<AppRuntime>>, plugin_id: String, request: PluginHttpRequest) -> Result<PluginHttpResponse, String> {
    if !plugins::PLUGINS_ENABLED { return Err(PLUGINS_DISABLED_MSG.into()); }
    runtime.plugins.http_fetch(&runtime.client, &plugin_id, request).await
}
#[tauri::command]
fn plugin_storage_get(runtime: State<'_, Arc<AppRuntime>>, plugin_id: String) -> Result<serde_json::Value, String> {
    if !plugins::PLUGINS_ENABLED { return Err(PLUGINS_DISABLED_MSG.into()); }
    runtime.plugins.get_plugin_storage(&plugin_id)
}
#[tauri::command]
fn plugin_storage_set(runtime: State<'_, Arc<AppRuntime>>, plugin_id: String, data: serde_json::Value) -> Result<(), String> {
    if !plugins::PLUGINS_ENABLED { return Err(PLUGINS_DISABLED_MSG.into()); }
    runtime.plugins.set_plugin_storage(&plugin_id, data)
}

#[tauri::command]
async fn install_official_plugin(runtime: State<'_, Arc<AppRuntime>>, plugin_id: String, approved_permissions: Vec<String>) -> Result<InstalledPluginRecord, String> {
    if !plugins::PLUGINS_ENABLED { return Err(PLUGINS_DISABLED_MSG.into()); }
    let rec = runtime.plugins.install_official(&runtime.client, &plugin_id, approved_permissions).await?;
    runtime.sync_proxy_plugin_hosts().await;
    Ok(rec)
}

#[tauri::command]
async fn inspect_plugin_package_b64(runtime: State<'_, Arc<AppRuntime>>, data_b64: String) -> Result<PluginManifest, String> {
    if !plugins::PLUGINS_ENABLED { return Err(PLUGINS_DISABLED_MSG.into()); }
    let bytes = crate::account_crypto::b64url_decode(&data_b64)?;
    let rt = Arc::clone(&*runtime);
    tokio::task::spawn_blocking(move || rt.plugins.inspect_package_bytes(&bytes)).await.map_err(|e| format!("Plugin inspection task failed: {e}"))?
}

#[tauri::command]
async fn inspect_plugin_folder(runtime: State<'_, Arc<AppRuntime>>, folder_path: String) -> Result<PluginManifest, String> {
    if !plugins::PLUGINS_ENABLED { return Err(PLUGINS_DISABLED_MSG.into()); }
    let rt = Arc::clone(&*runtime);
    tokio::task::spawn_blocking(move || rt.plugins.inspect_local_folder(&folder_path)).await.map_err(|e| format!("Plugin folder inspection failed: {e}"))?
}

#[tauri::command]
async fn install_plugin_package_b64(runtime: State<'_, Arc<AppRuntime>>, data_b64: String, approved_permissions: Vec<String>) -> Result<InstalledPluginRecord, String> {
    if !plugins::PLUGINS_ENABLED { return Err(PLUGINS_DISABLED_MSG.into()); }
    let bytes = crate::account_crypto::b64url_decode(&data_b64)?;
    let rt = Arc::clone(&*runtime);
    let rec = tokio::task::spawn_blocking(move || rt.plugins.install_package_bytes(&bytes, "local-package", approved_permissions))
        .await.map_err(|e| format!("Plugin install task failed: {e}"))??;
    runtime.sync_proxy_plugin_hosts().await;
    Ok(rec)
}

#[tauri::command]
async fn install_plugin_from_folder(runtime: State<'_, Arc<AppRuntime>>, folder_path: String, approved_permissions: Vec<String>) -> Result<InstalledPluginRecord, String> {
    if !plugins::PLUGINS_ENABLED { return Err(PLUGINS_DISABLED_MSG.into()); }
    let rt = Arc::clone(&*runtime);
    let rec = tokio::task::spawn_blocking(move || rt.plugins.install_from_local_folder(&folder_path, approved_permissions))
        .await.map_err(|e| format!("Plugin folder load failed: {e}"))??;
    runtime.sync_proxy_plugin_hosts().await;
    Ok(rec)
}

#[tauri::command]
async fn uninstall_plugin(runtime: State<'_, Arc<AppRuntime>>, plugin_id: String) -> Result<(), String> {
    if !plugins::PLUGINS_ENABLED { return Err(PLUGINS_DISABLED_MSG.into()); }
    runtime.plugins.uninstall(&plugin_id)?;
    runtime.sync_proxy_plugin_hosts().await;
    Ok(())
}

#[tauri::command]
async fn set_plugin_enabled(runtime: State<'_, Arc<AppRuntime>>, plugin_id: String, enabled: bool) -> Result<(), String> {
    if !plugins::PLUGINS_ENABLED { return Err(PLUGINS_DISABLED_MSG.into()); }
    runtime.plugins.set_enabled(&plugin_id, enabled)?;
    runtime.sync_proxy_plugin_hosts().await;
    Ok(())
}

#[tauri::command]
async fn update_plugin_settings(runtime: State<'_, Arc<AppRuntime>>, plugin_id: String, settings: HashMap<String, serde_json::Value>) -> Result<(), String> {
    if !plugins::PLUGINS_ENABLED { return Err(PLUGINS_DISABLED_MSG.into()); }
    runtime.plugins.update_settings(&plugin_id, settings)?;
    runtime.sync_proxy_plugin_hosts().await;
    Ok(())
}

#[tauri::command]
async fn scan_local_library_tracks(runtime: State<'_, Arc<AppRuntime>>, query: Option<String>) -> Result<Vec<Track>, String> {
    if !plugins::PLUGINS_ENABLED { return Ok(Vec::new()); }
    let rt = Arc::clone(&*runtime);
    tokio::task::spawn_blocking(move || rt.plugins.scan_local_library(query.as_deref())).await.map_err(|e| format!("Local library scan failed: {e}"))?
}

#[tauri::command]
async fn register_plugin_stream(
    runtime: State<'_, Arc<AppRuntime>>, plugin_id: String, url: String, mime_type: Option<String>,
    bitrate: Option<u32>, quality_label: Option<String>, title: String, artist: String,
) -> Result<PlaybackStream, String> {
    if !plugins::PLUGINS_ENABLED { return Err(PLUGINS_DISABLED_MSG.into()); }
    let allow_local = runtime.plugins.validate_plugin_stream_registration(&plugin_id, &url)?;
    if !allow_local { stream_proxy::validate_public_http_url_dns(&url).await?; }
    let parsed = url::Url::parse(url.trim()).map_err(|_| "Invalid plugin stream URL.".to_string())?;
    let mime = validate_plugin_stream_mime(mime_type)?;
    let rec = runtime.plugins.list_installed().into_iter().find(|p| p.manifest.id == plugin_id && p.enabled)
        .ok_or_else(|| format!("Plugin '{plugin_id}' is not installed or enabled."))?;
    let q_label = sanitize_short_text(&quality_label.unwrap_or_else(|| format!("{} · Direct", rec.manifest.name)), 80);
    // Sanitize manifest.version to visible ASCII only before embedding in HTTP User-Agent header.
    let safe_ver: String = rec.manifest.version.chars().filter(|c| c.is_ascii_graphic()).take(32).collect();
    let safe_ver = if safe_ver.is_empty() { "1.0".to_string() } else { safe_ver };
    let is_hls = mime.contains("mpegurl") || parsed.path().to_ascii_lowercase().ends_with(".m3u8");
    let resolved = ResolvedStream {
        url: parsed.to_string(), mime_type: mime.clone(), bitrate: bitrate.unwrap_or(192_000), is_hls,
        quality_label: q_label.clone(), user_agent: format!("Cadence-Plugin/{safe_ver}"),
        referer: None, auth_header: None, provider: ProviderKind::Plugin, cached_at_epoch: 0, warmed_head: None,
    };
    let proxy_url = runtime.get_proxy().await?.register_stream(resolved).await;
    Ok(PlaybackStream {
        proxy_url, mime_type: mime, bitrate: bitrate.unwrap_or(192_000), is_hls, is_embed: false,
        quality_label: q_label, resolved_provider: ProviderKind::Plugin,
        title: sanitize_short_text(&title, 240), artist: sanitize_short_text(&artist, 240),
    })
}

#[tauri::command] fn set_embed_fft_active(app: tauri::AppHandle, runtime: State<'_, Arc<AppRuntime>>, active: bool) { runtime.loopback_fft.set_active(active, app); }
#[tauri::command] fn quit_app(app: tauri::AppHandle, runtime: State<'_, Arc<AppRuntime>>) { runtime.loopback_fft.set_active(false, app.clone()); exit_app(&app); }

// ── Single Instance, WebView2 Hardening & App Bootstrap ──
#[cfg(target_os = "windows")]
struct SingleInstanceGuard {
    mutex: windows_sys::Win32::Foundation::HANDLE,
    wake_event: usize,
    shutdown: Arc<AtomicBool>,
    listener: std::sync::Mutex<Option<std::thread::JoinHandle<()>>>,
}
#[cfg(target_os = "windows")]
impl Drop for SingleInstanceGuard {
    fn drop(&mut self) {
        use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
        use windows_sys::Win32::System::Threading::SetEvent;
        self.shutdown.store(true, Ordering::SeqCst);
        unsafe {
            if self.wake_event != 0 {
                let _ = SetEvent(self.wake_event as HANDLE);
            }
        }
        if let Some(handle) = self.listener.lock().unwrap_or_else(|e| e.into_inner()).take() {
            let _ = handle.join();
        }
        unsafe {
            if self.wake_event != 0 { CloseHandle(self.wake_event as HANDLE); }
            if !self.mutex.is_null() { CloseHandle(self.mutex); }
        }
    }
}

#[cfg(target_os = "windows")]
fn acquire_single_instance() -> Option<SingleInstanceGuard> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, ERROR_ALREADY_EXISTS};
    use windows_sys::Win32::System::Threading::{CreateEventW, CreateMutexW, OpenEventW, SetEvent, EVENT_MODIFY_STATE};
    let wide = |s: &str| OsStr::new(s).encode_wide().chain(Some(0)).collect::<Vec<u16>>();
    let (m_name, e_name) = (wide("Local\\app.cadence.player.singleinstance"), wide("Local\\app.cadence.player.show"));
    unsafe {
        // Create wake event before mutex so a second instance's OpenEventW never races a missing event.
        let wake_ev = CreateEventW(std::ptr::null(), 0, 0, e_name.as_ptr());
        let mutex = CreateMutexW(std::ptr::null(), 0, m_name.as_ptr());
        let last_err = GetLastError();
        if !mutex.is_null() && last_err == ERROR_ALREADY_EXISTS {
            let ev = OpenEventW(EVENT_MODIFY_STATE, 0, e_name.as_ptr());
            if !ev.is_null() { SetEvent(ev); CloseHandle(ev); }
            if !wake_ev.is_null() { CloseHandle(wake_ev); }
            CloseHandle(mutex);
            return None;
        }
        if mutex.is_null() {
            // Fallback when ACL denies mutex creation: allow startup without leaking wake_ev.
            if !wake_ev.is_null() { CloseHandle(wake_ev); }
            return Some(SingleInstanceGuard {
                mutex: std::ptr::null_mut(), wake_event: 0,
                shutdown: Arc::new(AtomicBool::new(false)), listener: std::sync::Mutex::new(None),
            });
        }
        Some(SingleInstanceGuard {
            mutex, wake_event: wake_ev as usize,
            shutdown: Arc::new(AtomicBool::new(false)), listener: std::sync::Mutex::new(None),
        })
    }
}

#[cfg(target_os = "windows")]
fn spawn_wake_listener(wake_event: usize, shutdown: Arc<AtomicBool>, handle: tauri::AppHandle) -> Option<std::thread::JoinHandle<()>> {
    if wake_event == 0 { return None; }
    std::thread::Builder::new().name("cadence-wake-listener".into()).spawn(move || {
        use windows_sys::Win32::Foundation::HANDLE;
        use windows_sys::Win32::System::Threading::{WaitForSingleObject, INFINITE};
        while unsafe { WaitForSingleObject(wake_event as HANDLE, INFINITE) } == 0 {
            if shutdown.load(Ordering::SeqCst) { break; }
            restore_main_window(&handle);
        }
    }).ok()
}

#[cfg(all(target_os = "windows", not(debug_assertions)))]
fn harden_webview_release_settings(window: &tauri::WebviewWindow, lock_context_menu: bool) {
    use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Settings3;
    use windows_core::Interface;
    let _ = window.with_webview(move |wv| unsafe {
        if let Ok(settings) = wv.controller().CoreWebView2().and_then(|c| c.Settings()) {
            let _ = settings.SetAreDevToolsEnabled(false);
            let _ = settings.SetIsStatusBarEnabled(false);
            if lock_context_menu {
                let _ = settings.SetAreDefaultContextMenusEnabled(false);
                if let Ok(s3) = settings.cast::<ICoreWebView2Settings3>() { let _ = s3.SetAreBrowserAcceleratorKeysEnabled(false); }
            }
        }
    });
}

fn is_allowed_main_navigation(url: &url::Url) -> bool {
    let (scheme, host) = (url.scheme(), url.host_str().unwrap_or(""));
    if (scheme == "tauri" && host.eq_ignore_ascii_case("localhost"))
        || ((scheme == "http" || scheme == "https") && host.eq_ignore_ascii_case("tauri.localhost"))
    { return true; }
    #[cfg(debug_assertions)]
    if scheme == "http" && (host.eq_ignore_ascii_case("localhost") || host == "127.0.0.1") && url.port() == Some(1420) { return true; }
    false
}

#[cfg(target_os = "windows")]
fn apply_rounded_corners(window: &tauri::WebviewWindow) {
    use windows_sys::Win32::Graphics::Dwm::DwmSetWindowAttribute;
    let round: u32 = 2;
    if let Ok(hwnd) = window.hwnd() {
        unsafe { DwmSetWindowAttribute(hwnd.0 as _, 33, &round as *const u32 as *const _, 4); }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(target_os = "windows")]
    let Some(instance_guard) = acquire_single_instance() else { return; };
    #[cfg(target_os = "windows")]
    let (wake_event, wake_shutdown, wake_slot) = (
        instance_guard.wake_event,
        Arc::clone(&instance_guard.shutdown),
        Arc::new(std::sync::Mutex::new(None::<std::thread::JoinHandle<()>>)),
    );
    #[cfg(target_os = "windows")]
    let wake_slot_setup = Arc::clone(&wake_slot);

    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(4).max_blocking_threads(8).thread_keep_alive(Duration::from_secs(10))
        .thread_stack_size(1024 * 1024).enable_all().build().expect("tokio runtime init");
    tauri::async_runtime::set(rt.handle().clone());

    let runtime = Arc::new(AppRuntime::new());
    let (event_rt, warm_rt, setup_rt) = (Arc::clone(&runtime), Arc::clone(&runtime), Arc::clone(&runtime));

    tauri::async_runtime::spawn(async move {
        // Pre-warm loopback proxy, TLS pools, SoundCloud client_id, and local library index concurrently.
        let (accounts, c) = (warm_rt.store.get_accounts(), &warm_rt.client);
        let proxy_fut = async {
            if plugins::PLUGINS_ENABLED {
                let _ = warm_rt.get_proxy().await;
            }
        };
        let local_warm_fut = async {
            if plugins::PLUGINS_ENABLED {
                let rt = Arc::clone(&warm_rt);
                let _ = tokio::task::spawn_blocking(move || { let _ = rt.plugins.scan_local_library(None); }).await;
            }
        };
        let _ = tokio::join!(
            proxy_fut,
            local_warm_fut,
            async { let _ = c.get("https://music.youtube.com/generate_204").timeout(Duration::from_secs(12)).send().await; },
            async { let _ = c.get("https://www.youtube.com/generate_204").timeout(Duration::from_secs(12)).send().await; },
            async { let _ = c.head("https://api-v2.soundcloud.com/").timeout(Duration::from_secs(12)).send().await; },
            async { let _ = c.head("https://lrclib.net/api/get").timeout(Duration::from_secs(12)).send().await; },
            providers::soundcloud::warm_client_id(c, &accounts),
        );
    });

    tauri::Builder::default()
        .manage(runtime)
        .setup(move |app| {
            // Wire bundled official plugin packages (release resource dir, portable exe sibling, or dev manifest fallback).
            let mut bundled_found = false;
            if let Ok(res_dir) = app.path().resource_dir() {
                let candidate = res_dir.join("bundled-plugins");
                if candidate.join("catalog.json").is_file() {
                    setup_rt.plugins.set_bundled_dir(candidate);
                    bundled_found = true;
                }
            }
            if !bundled_found {
                if let Ok(exe_path) = std::env::current_exe() {
                    if let Some(exe_dir) = exe_path.parent() {
                        let candidate = exe_dir.join("bundled-plugins");
                        if candidate.join("catalog.json").is_file() {
                            setup_rt.plugins.set_bundled_dir(candidate);
                            bundled_found = true;
                        }
                    }
                }
            }
            #[cfg(debug_assertions)]
            if !bundled_found {
                let dev_candidate = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("bundled-plugins");
                if dev_candidate.join("catalog.json").is_file() {
                    setup_rt.plugins.set_bundled_dir(dev_candidate);
                }
            }
            let builder = tauri::WebviewWindowBuilder::new(app, "main", tauri::WebviewUrl::App("index.html".into()))
                .title("Cadence").inner_size(1160.0, 656.0).min_inner_size(820.0, 560.0)
                .decorations(false).transparent(false).shadow(true)
                .on_navigation(is_allowed_main_navigation).center();
            #[cfg(target_os = "windows")]
            let builder = builder.additional_browser_args(&webview_browser_args());
            let win = builder.build()?;

            #[cfg(target_os = "windows")]
            {
                apply_rounded_corners(&win);
                #[cfg(not(debug_assertions))]
                harden_webview_release_settings(&win, true);
                if let Some(h) = spawn_wake_listener(wake_event, Arc::clone(&wake_shutdown), app.handle().clone()) {
                    *wake_slot_setup.lock().unwrap_or_else(|e| e.into_inner()) = Some(h);
                }
                let trim_app = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(Duration::from_millis(5200)).await;
                    let is_hidden = trim_app.get_webview_window("main")
                        .map(|w| !w.is_visible().unwrap_or(true) || w.is_minimized().unwrap_or(false))
                        .unwrap_or(false);
                    if !is_hidden { return; }
                    let extra: Vec<u32> = query_webview_process_infos(&trim_app).await.into_iter().map(|(p, _)| p).collect();
                    let _ = tokio::task::spawn_blocking(move || trim_process_tree_memory(extra, false)).await;
                });
            }

            let tray_menu = Menu::with_items(app, &[
                &MenuItem::with_id(app, "show", "Open Cadence", true, None::<&str>)?,
                &MenuItem::with_id(app, "toggle-play", "Play / Pause", true, None::<&str>)?,
                &MenuItem::with_id(app, "next", "Next Track", true, None::<&str>)?,
                &MenuItem::with_id(app, "prev", "Previous Track", true, None::<&str>)?,
                &PredefinedMenuItem::separator(app)?,
                &MenuItem::with_id(app, "quit", "Quit Cadence", true, None::<&str>)?,
            ])?;
            let mut tray = TrayIconBuilder::with_id("cadence-tray").menu(&tray_menu).tooltip("Cadence")
                .show_menu_on_left_click(false)
                .on_menu_event(|app, ev| match ev.id.as_ref() {
                    "show" => restore_main_window(app),
                    "toggle-play" => emit_tray_action(app, "toggle-play"),
                    "next" => emit_tray_action(app, "next"),
                    "prev" => emit_tray_action(app, "prev"),
                    "quit" => {
                        emit_tray_action(app, "quit");
                        let fb = app.clone();
                        tauri::async_runtime::spawn(async move {
                            tokio::time::sleep(Duration::from_millis(3500)).await;
                            if !ALLOW_EXIT.load(Ordering::SeqCst) { exit_app(&fb); }
                        });
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, ev| {
                    if matches!(ev,
                        TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. }
                        | TrayIconEvent::DoubleClick { button: MouseButton::Left, .. }
                    ) { restore_main_window(tray.app_handle()); }
                });
            if let Some(icon) = app.default_window_icon() { tray = tray.icon(icon.clone()); }
            tray.build(app)?;
            Ok(())
        })
        .on_window_event(move |window, event| {
            if window.label() != "main" { return; }
            match event {
                WindowEvent::CloseRequested { api, .. } if !ALLOW_EXIT.load(Ordering::SeqCst) => {
                    api.prevent_close();
                    let _ = window.hide();
                    #[cfg(target_os = "windows")] schedule_tray_memory_trim(window.app_handle().clone(), Arc::clone(&event_rt));
                }
                WindowEvent::Resized(_) => {
                    #[cfg(target_os = "windows")]
                    if window.is_minimized().unwrap_or(false) {
                        schedule_tray_memory_trim(window.app_handle().clone(), Arc::clone(&event_rt));
                    } else if window.is_visible().unwrap_or(false) {
                        wake_webview(window.app_handle());
                    }
                }
                WindowEvent::Focused(true) => {
                    #[cfg(target_os = "windows")]
                    if window.is_visible().unwrap_or(false) && !window.is_minimized().unwrap_or(false) { wake_webview(window.app_handle()); }
                }
                _ => {}
            }
        })
        .invoke_handler(tauri::generate_handler![
            get_proxy_base_url, get_persisted_state, save_persisted_state,
            get_account_status, get_sync_server_url, set_sync_server_url, set_sync_config,
            check_sync_server_health, connect_account_sync, register_account, sign_in_account,
            sign_out_account, sync_account_now, change_account_password, delete_account,
            search_tracks, resolve_track_stream, find_alternate_sources, import_playlist_url,
            youtube_home_feed, youtube_up_next, audius_trending, audius_user_library,
            radio_featured, soundcloud_user_library, spotify_user_playlists,
            fetch_lyrics, fetch_chords, fetch_sheet_music, pick_local_score_file, check_providers_health, statsfm_charts, statsfm_dashboard,
            open_auth_window, open_statsfm_auth_window, prefetch_track_stream,
            get_memory_stats, trim_runtime_memory,
            list_installed_plugins, get_plugin_catalog_fast, sync_official_plugin_catalog,
            get_official_plugin_catalog, get_plugin_catalog_url,
            set_plugin_catalog_url, install_official_plugin, inspect_plugin_package_b64,
            inspect_plugin_folder, install_plugin_package_b64, install_plugin_from_folder,
            uninstall_plugin, set_plugin_enabled, update_plugin_settings, update_plugin_permissions,
            read_plugin_skin_css, pick_local_folder, export_plugin_skin_package,
            plugin_http_fetch, plugin_storage_get, plugin_storage_set,
            scan_local_library_tracks, register_plugin_stream, set_embed_fft_active, quit_app,
        ])
        .run(tauri::generate_context!())
        .expect("error while running cadence");

    #[cfg(target_os = "windows")]
    {
        if let Some(h) = wake_slot.lock().unwrap_or_else(|e| e.into_inner()).take() {
            *instance_guard.listener.lock().unwrap_or_else(|e| e.into_inner()) = Some(h);
        }
        drop(instance_guard);
    }
}
