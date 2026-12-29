pub mod abc_to_mxml;
pub mod account_crypto;
pub mod account_sync;
pub mod cache;
pub mod chords;
pub mod http_util;
pub mod listenbrainz;
pub mod lyrics;
pub mod midi_to_mxml;
pub mod models;
pub mod mxml;
pub mod plugins;
pub mod providers;
pub mod session_vault;
pub mod sheet_music;
pub mod statsfm;
pub mod store;
pub mod stream_proxy;
pub mod tab_to_mxml;
pub mod text_util;
pub mod win_loopback_fft;
#[cfg(test)] mod prop_tests;
#[cfg(test)] mod tests;

use reqwest::Client;
use std::collections::HashMap;
use std::sync::{atomic::{AtomicBool, AtomicU64, Ordering}, Arc};
use std::time::Duration;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{Emitter, Manager, State, WindowEvent};
use tokio::sync::OnceCell;

use crate::account_sync::{ReqwestVaultSync, SyncMode};
use crate::cache::RuntimeCaches;
use crate::models::*;
use crate::plugins::{InstalledPluginRecord, OfficialCatalogResponse, PluginHttpRequest, PluginHttpResponse, PluginManager, PluginManifest};
use crate::session_vault::SessionVault;
use crate::stream_proxy::StreamProxyHandle;
use crate::win_loopback_fft::WinLoopbackFftController;

static ALLOW_EXIT: AtomicBool = AtomicBool::new(false);
#[cfg(target_os = "windows")] static TRIM_GENERATION: AtomicU64 = AtomicU64::new(0);
#[cfg(target_os = "windows")] static WEBVIEW_LOW_MEM: AtomicBool = AtomicBool::new(false);

#[cfg(target_os = "windows")]
const WEBVIEW_ARGS_LEAN_GPU: &str = r#"--enable-features=NetworkServiceInProcess --disable-features=msWebOOUI,msPdfOOUI,msEdgeShoppingAssistant,msEdgeCollections,msEdgeWorkspaces,msEdgeSidebarV2,msEdgeDiscover,msEdgeMiniMenu,InterestFeedContentSuggestions,PasswordManager,Translate,MediaRouter,OptimizationHints,AutofillServerCommunication,BackForwardCache,Prerender2,SpareRendererForSitePerProcess,OptimizationGuideModelDownloading,OptimizationGuideOnDeviceModel,AudioServiceOutOfProcess,MetricsReporting,WebRtcHideLocalIpsWithMdns,Spellcheck --disable-breakpad --disable-crash-reporter --disable-background-networking --disable-component-update --disable-domain-reliability --disable-sync --disable-extensions --disable-speech-api --disable-notifications --disable-logging --no-pings --disable-default-apps --disable-spell-checking --disable-metrics --disable-metrics-reporting --disable-hang-monitor --disk-cache-size=33554432 --media-cache-size=67108864 --js-flags="--max-old-space-size=1024 --max-semi-space-size=32""#;
#[cfg(target_os = "windows")] fn webview_browser_args() -> &'static str { WEBVIEW_ARGS_LEAN_GPU }

pub struct AppRuntime {
    pub client: Client, pub stream_client: Client, pub vault: SessionVault,
    pub plugins: Arc<PluginManager>, pub loopback_fft: WinLoopbackFftController,
    pub caches: RuntimeCaches, pub proxy: OnceCell<StreamProxyHandle>, pub is_paused: AtomicBool,
}

impl AppRuntime {
    fn new() -> Self {
        let client = Client::builder().connect_timeout(Duration::from_secs(20)).read_timeout(Duration::from_secs(25))
            .redirect(stream_proxy::build_public_redirect_policy(8)).tcp_nodelay(true).tcp_keepalive(Duration::from_secs(30))
            .http2_keep_alive_interval(Some(Duration::from_secs(20))).http2_keep_alive_while_idle(true)
            .pool_max_idle_per_host(6).pool_idle_timeout(Duration::from_secs(120)).build().expect("API HTTP client init");
        let mut sb = Client::builder().connect_timeout(Duration::from_secs(20)).read_timeout(Duration::from_secs(20))
            .redirect(stream_proxy::build_public_redirect_policy(8)).tcp_nodelay(true).tcp_keepalive(Duration::from_secs(30))
            .pool_max_idle_per_host(16).pool_idle_timeout(Duration::from_secs(90));
        #[cfg(target_os = "windows")] { sb = sb.http1_only(); }
        #[cfg(not(target_os = "windows"))] { sb = sb.http2_keep_alive_interval(Some(Duration::from_secs(20))).http2_keep_alive_while_idle(true); }
        let vault = SessionVault::open(Arc::new(ReqwestVaultSync::new(client.clone())));
        let plugins = Arc::new(PluginManager::open(vault.dir().to_path_buf()));
        Self { client, stream_client: sb.build().expect("Stream HTTP client init"), vault, plugins, loopback_fft: WinLoopbackFftController::new(), caches: RuntimeCaches::new(), proxy: OnceCell::new(), is_paused: AtomicBool::new(true) }
    }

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
        if plugins::PLUGINS_ENABLED {
            if let Some(p) = self.proxy.get() { p.set_allowed_plugin_hosts(self.plugins.collect_allowed_stream_hosts()).await; }
        }
    }
}

fn sanitize_short_text(raw: &str, max: usize) -> String { raw.chars().filter(|c| !c.is_control() || *c == ' ').take(max).collect::<String>().trim().into() }

fn validate_plugin_stream_mime(raw: Option<String>) -> Result<String, String> {
    let base = raw.unwrap_or_else(|| "audio/mpeg".into()).split(';').next().unwrap_or("").trim().to_ascii_lowercase();
    match base.as_str() {
        "audio/mpeg" | "audio/mp3" | "audio/x-mpeg" => Ok("audio/mpeg".into()),
        "audio/mp4" | "audio/x-m4a" | "audio/m4a" => Ok("audio/mp4".into()),
        "audio/aac" | "audio/x-aac" | "audio/aacp" => Ok("audio/aac".into()),
        "audio/ogg" | "audio/x-ogg" => Ok("audio/ogg".into()),
        "audio/flac" | "audio/x-flac" => Ok("audio/flac".into()),
        "audio/wav" | "audio/x-wav" | "audio/vnd.wave" => Ok("audio/wav".into()),
        "audio/webm" => Ok("audio/webm".into()), "audio/opus" => Ok("audio/opus".into()),
        "application/vnd.apple.mpegurl" => Ok("application/vnd.apple.mpegurl".into()),
        "application/x-mpegurl" => Ok("application/x-mpegurl".into()),
        _ => Err(format!("Unsupported plugin stream MIME type: '{base}'")),
    }
}

async fn blocking<T: Send + 'static>(label: &'static str, f: impl FnOnce() -> T + Send + 'static) -> Result<T, String> {
    tokio::task::spawn_blocking(f).await.map_err(|e| format!("{label} failed: {e}"))
}

// ── State & Account Sync Commands ──
#[tauri::command] async fn get_proxy_base_url(rt: State<'_, Arc<AppRuntime>>) -> Result<String, String> { Ok(rt.get_proxy().await?.base_url.clone()) }
#[tauri::command] async fn get_persisted_state(rt: State<'_, Arc<AppRuntime>>) -> Result<PersistedState, String> { let r = Arc::clone(&*rt); blocking("State load task", move || r.vault.get_state()).await }
#[tauri::command] fn get_account_status(rt: State<'_, Arc<AppRuntime>>) -> AccountStatus { rt.vault.status() }
#[tauri::command] fn get_sync_server_url(rt: State<'_, Arc<AppRuntime>>) -> String { rt.vault.get_sync_server_url() }
#[tauri::command] async fn set_sync_server_url(rt: State<'_, Arc<AppRuntime>>, url: String) -> Result<AccountStatus, String> { let r = Arc::clone(&*rt); blocking("Sync URL update task", move || r.vault.set_sync_server_url(&url)).await? }
#[tauri::command] async fn set_sync_config(rt: State<'_, Arc<AppRuntime>>, mode: String, custom_url: Option<String>) -> Result<AccountStatus, String> { let p = SyncMode::parse(&mode)?; let r = Arc::clone(&*rt); blocking("Sync config update task", move || r.vault.set_sync_config(p, custom_url.as_deref())).await? }
#[tauri::command] async fn check_sync_server_health(rt: State<'_, Arc<AppRuntime>>, url: Option<String>) -> Result<SyncServerHealth, String> { Ok(rt.vault.check_sync_health(url.as_deref()).await) }
#[tauri::command] async fn change_account_password(rt: State<'_, Arc<AppRuntime>>, current_password: String, new_password: String) -> Result<AccountStatus, String> { rt.vault.change_password(&current_password, &new_password).await }
#[tauri::command] async fn save_persisted_state(rt: State<'_, Arc<AppRuntime>>, state: PersistedState, expected_signed_in: Option<bool>) -> Result<(), String> { rt.vault.save_state(state, expected_signed_in).await }
#[tauri::command] async fn connect_account_sync(rt: State<'_, Arc<AppRuntime>>, password: String) -> Result<AccountAuthResponse, String> { rt.vault.connect_sync(&password).await }
#[tauri::command] async fn register_account(rt: State<'_, Arc<AppRuntime>>, username: String, password: String, include_guest_data: bool, remember_device: bool, sync_mode: Option<String>, sync_server_url: Option<String>) -> Result<AccountAuthResponse, String> { rt.vault.register(&username, &password, include_guest_data, remember_device, sync_mode.as_deref(), sync_server_url.as_deref()).await }
#[tauri::command] async fn sign_in_account(rt: State<'_, Arc<AppRuntime>>, username: String, password: String, merge_guest_data: bool, remember_device: bool, sync_mode: Option<String>, sync_server_url: Option<String>) -> Result<AccountAuthResponse, String> { rt.vault.sign_in(&username, &password, merge_guest_data, remember_device, sync_mode.as_deref(), sync_server_url.as_deref()).await }
#[tauri::command] async fn sign_out_account(rt: State<'_, Arc<AppRuntime>>) -> Result<AccountAuthResponse, String> { rt.vault.sign_out().await }
#[tauri::command] async fn sync_account_now(rt: State<'_, Arc<AppRuntime>>) -> Result<SyncResult, String> { rt.vault.sync_now().await }
#[tauri::command] async fn delete_account(rt: State<'_, Arc<AppRuntime>>, password: String) -> Result<AccountAuthResponse, String> { rt.vault.delete_account(&password).await }

// ── Search, Playback, Lyrics, Chords, Sheet Music & Stats.fm ──
#[tauri::command]
async fn search_tracks(app: tauri::AppHandle, rt: State<'_, Arc<AppRuntime>>, query: String, provider_filter: Option<String>, search_id: Option<u64>) -> Result<Vec<Track>, String> {
    let query = sanitize_short_text(&query, 200);
    if query.is_empty() || provider_filter.as_deref().map(|p| p.eq_ignore_ascii_case("plugin")).unwrap_or(false) { return Ok(Vec::new()); }
    if provider_filter.as_deref().map(|p| p.eq_ignore_ascii_case("local")).unwrap_or(false) {
        if !plugins::PLUGINS_ENABLED { return Ok(Vec::new()); }
        let r = Arc::clone(&*rt);
        return blocking("Local library scan", move || r.plugins.scan_local_library(Some(&query))).await?;
    }
    let accounts = rt.vault.get_accounts();
    let inc_local = plugins::PLUGINS_ENABLED && provider_filter.as_deref().map(|f| f.is_empty() || f.eq_ignore_ascii_case("all")).unwrap_or(true);
    let local_fut = async {
        if !inc_local { return Vec::new(); }
        let (r, ql) = (Arc::clone(&*rt), query.clone());
        blocking("Local scan", move || r.plugins.scan_local_library(Some(&ql))).await.ok().and_then(Result::ok).unwrap_or_default()
    };
    #[derive(serde::Serialize, Clone)] struct Partial<'a> { #[serde(rename = "searchId")] search_id: u64, tracks: &'a [Track] }
    let remote_fut = providers::search_streaming(&rt.client, &rt.caches.search, &query, provider_filter.as_deref(), &accounts, move |tracks: Vec<Track>| {
        if let Some(sid) = search_id { let _ = app.emit("cadence://search-partial", Partial { search_id: sid, tracks: &tracks }); }
    });
    let (remote_res, local_hits) = tokio::join!(remote_fut, local_fut);
    let mut results = match remote_res { Ok(r) => r, Err(e) => if local_hits.is_empty() { return Err(e); } else { Vec::new() } };
    if !local_hits.is_empty() { let mut merged: Vec<Track> = local_hits.into_iter().take(12).collect(); merged.extend(results); results = merged; }
    Ok(results)
}

#[tauri::command]
async fn resolve_track_stream(rt: State<'_, Arc<AppRuntime>>, track: Track, force_refresh: Option<bool>, preferred_provider: Option<String>) -> Result<PlaybackStream, String> {
    let use_local = track.provider == ProviderKind::Local && preferred_provider.as_deref().map(|p| p.trim().is_empty() || p.eq_ignore_ascii_case("local")).unwrap_or(true);
    if use_local || (!plugins::PLUGINS_ENABLED && track.provider == ProviderKind::Plugin && preferred_provider.as_deref().map(|p| p.trim().is_empty()).unwrap_or(true)) {
        if !plugins::PLUGINS_ENABLED { return Err("Plugins and local library tracks are temporarily disabled.".into()); }
        let (r, sid) = (Arc::clone(&*rt), track.source_id.clone());
        let res = blocking("Local track resolve", move || r.plugins.resolve_local_track(&sid)).await??;
        let proxy_url = rt.get_proxy().await?.register_stream(res.clone()).await;
        return Ok(PlaybackStream { proxy_url, mime_type: res.mime_type, bitrate: res.bitrate, is_hls: false, is_embed: false, quality_label: res.quality_label, resolved_provider: ProviderKind::Local, title: track.title, artist: track.artist });
    }
    let gen = providers::next_play_generation();
    let mut res = providers::resolve_track_stream_with_gen(&rt.client, &rt.stream_client, &track, &rt.caches.streams, &rt.caches.resolve_flight, &rt.vault.get_accounts(), force_refresh.unwrap_or(false), preferred_provider.as_deref(), Some(gen)).await?;
    let (is_embed, warmed, proxy) = (res.youtube_embed_id().is_some(), res.warmed_head.take(), rt.get_proxy().await?);
    if !is_embed { if let Some(h) = warmed { proxy.seed_warmed_head(h).await; } }
    let proxy_url = proxy.register_stream(res.clone()).await;
    Ok(PlaybackStream { proxy_url, mime_type: res.mime_type, bitrate: res.bitrate, is_hls: res.is_hls, is_embed, quality_label: res.quality_label, resolved_provider: res.provider, title: track.title, artist: track.artist })
}

#[tauri::command] async fn find_alternate_sources(rt: State<'_, Arc<AppRuntime>>, track: Track) -> Result<Vec<Track>, String> { providers::find_alternate_sources(&rt.client, &track, &rt.vault.get_accounts()).await }
#[tauri::command] async fn youtube_home_feed(rt: State<'_, Arc<AppRuntime>>) -> Result<YouTubeHomeFeed, String> { providers::youtube::fetch_home_feed(&rt.client).await }
#[tauri::command] async fn audius_trending(rt: State<'_, Arc<AppRuntime>>, limit: Option<usize>) -> Result<Vec<Track>, String> { providers::audius::fetch_trending(&rt.client, limit.unwrap_or(18)).await }
#[tauri::command] async fn audius_user_library(rt: State<'_, Arc<AppRuntime>>, handle: String) -> Result<AudiusLibrary, String> { providers::audius::fetch_user_library(&rt.client, &handle).await }
#[tauri::command] async fn radio_featured(rt: State<'_, Arc<AppRuntime>>, limit: Option<usize>) -> Result<Vec<Track>, String> { providers::radiobrowser::fetch_featured_stations(&rt.client, limit.unwrap_or(16)).await }
#[tauri::command] async fn soundcloud_user_library(rt: State<'_, Arc<AppRuntime>>, handle: String) -> Result<SoundCloudLibrary, String> { providers::soundcloud::fetch_user_library(&rt.client, &handle, &rt.vault.get_accounts()).await }
#[tauri::command] async fn spotify_user_playlists(rt: State<'_, Arc<AppRuntime>>, token: Option<String>) -> Result<Vec<ImportedPlaylist>, String> { providers::spotify::fetch_user_playlists(&rt.client, &token.unwrap_or_else(|| rt.vault.get_spotify_token())).await }
#[tauri::command] async fn fetch_lyrics(rt: State<'_, Arc<AppRuntime>>, title: String, artist: String, album: Option<String>, duration_ms: Option<u64>) -> Result<LyricsData, String> { lyrics::fetch_lyrics(&rt.client, &rt.caches.lyrics, &title, &artist, album.as_deref(), duration_ms).await }
#[tauri::command] async fn fetch_chords(rt: State<'_, Arc<AppRuntime>>, title: String, artist: String, preferred_url: Option<String>, query_override: Option<String>) -> Result<ChordChartData, String> { chords::fetch_chords(&rt.client, &rt.caches.chords, &title, &artist, preferred_url.as_deref(), query_override.as_deref()).await }
#[tauri::command] async fn fetch_sheet_music(rt: State<'_, Arc<AppRuntime>>, title: String, artist: String, preferred_url: Option<String>, query_override: Option<String>) -> Result<SheetMusicData, String> { sheet_music::fetch_sheet_music(&rt.client, &rt.caches.sheet, &title, &artist, preferred_url.as_deref(), query_override.as_deref()).await }
#[tauri::command] async fn check_providers_health(rt: State<'_, Arc<AppRuntime>>) -> Result<Vec<ProviderHealth>, String> { Ok(providers::check_providers_health(&rt.client, &rt.vault.get_accounts()).await) }
#[tauri::command] async fn statsfm_charts(rt: State<'_, Arc<AppRuntime>>, limit: Option<usize>) -> Result<Vec<Track>, String> { statsfm::fetch_global_charts(&rt.client, limit.unwrap_or(30)).await }

#[tauri::command]
async fn pick_local_score_file() -> Result<Option<SheetMusicData>, String> {
    let Some(file) = rfd::AsyncFileDialog::new().set_title("Open Sheet Music or Tablature File")
        .add_filter("Music Scores", &["musicxml", "xml", "mxl", "gp", "gp3", "gp4", "gp5", "gpx", "gp7", "gp8", "mid", "midi", "abc"]).pick_file().await else { return Ok(None); };
    let path = file.path().to_path_buf();
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("score.xml").to_string();
    Ok(Some(blocking("Local score load task", move || {
        if std::fs::metadata(&path).map_err(|e| format!("Failed inspecting score file: {e}"))?.len() > 8 * 1024 * 1024 { return Err("Score file exceeds the 8 MiB size limit.".into()); }
        sheet_music::load_local_score_bytes(&name, &std::fs::read(&path).map_err(|e| format!("Failed reading score file: {e}"))?)
    }).await??))
}

#[tauri::command]
async fn import_playlist_url(rt: State<'_, Arc<AppRuntime>>, url: String) -> Result<ImportedPlaylist, String> {
    let clean = sanitize_short_text(&url, 2048);
    if providers::spotify::parse_spotify_url(&clean).is_none() { stream_proxy::validate_public_http_url(&clean)?; }
    providers::import_playlist_url(&rt.client, &clean, &rt.vault.get_accounts()).await
}

#[tauri::command]
async fn youtube_up_next(rt: State<'_, Arc<AppRuntime>>, track: Track, limit: Option<usize>) -> Result<Vec<Track>, String> {
    let vid = if track.provider == ProviderKind::Youtube && track.source_id.len() == 11 && track.source_id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-')) {
        track.source_id
    } else {
        let cands = providers::youtube::search_songs(&rt.client, &format!("{} {}", track.title, track.artist), 6).await?;
        providers::rank_matching_candidates(cands, &track, None).into_iter().next().map(|t| t.source_id).ok_or("Could not seed YouTube Auto-Radio for this track")?
    };
    providers::youtube::fetch_up_next(&rt.client, &vid, limit.unwrap_or(12)).await
}

#[tauri::command]
async fn statsfm_dashboard(rt: State<'_, Arc<AppRuntime>>, handle: String, range: Option<String>, token: Option<String>) -> Result<StatsFmDashboard, String> {
    let clean_h = sanitize_short_text(&handle, 100);
    if clean_h.is_empty() { return Err("Enter a stats.fm username first.".into()); }
    let clean_t = token.map(|t| sanitize_short_text(&t, 4096));
    statsfm::fetch_dashboard(&rt.client, &clean_h, range.as_deref().unwrap_or("weeks"), clean_t.as_deref()).await
}

fn spawn_external_browser(target_url: &str, label: &str) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::UI::Shell::ShellExecuteW;
        let wide = |s: &str| std::ffi::OsStr::new(s).encode_wide().chain(Some(0)).collect::<Vec<u16>>();
        let (op, target) = (wide("open"), wide(target_url));
        let res = unsafe { ShellExecuteW(std::ptr::null_mut(), op.as_ptr(), target.as_ptr(), std::ptr::null(), std::ptr::null(), 1) } as isize;
        if res <= 32 { return Err(format!("Could not open browser for {label} (code {res})")); }
        Ok(())
    }
    #[cfg(not(target_os = "windows"))] { let _ = (target_url, label); Err("External browser launch is supported on Windows desktop only.".into()) }
}

#[tauri::command]
fn open_auth_window(_app: tauri::AppHandle, service: String) -> Result<(), String> {
    let target = match service.as_str() {
        "statsfm" => "https://stats.fm/login", "soundcloud" => "https://soundcloud.com/signin",
        "youtube" => "https://music.youtube.com/", "spotify" => "https://open.spotify.com/",
        "audius" => "https://audius.co/signin", "jamendo" => "https://devportal.jamendo.com/",
        _ => return Err(format!("Unknown service: {service}")),
    };
    spawn_external_browser(target, &service)
}

#[tauri::command]
fn open_external_url(url: String) -> Result<(), String> {
    let t = url.trim();
    if t.is_empty() || t.len() > 2048 || t.chars().any(|c| c.is_control()) { return Err("Invalid external URL.".into()); }
    let parsed = stream_proxy::validate_public_http_url(t)?;
    if parsed.scheme() != "https" { return Err("External links must use https://.".into()); }
    spawn_external_browser(parsed.as_str(), "external link")
}

#[tauri::command]
async fn prefetch_track_stream(rt: State<'_, Arc<AppRuntime>>, track: Track) -> Result<bool, String> {
    let mut res = providers::resolve_track_stream_prefetch(&rt.client, &rt.stream_client, &track, &rt.caches.streams, &rt.caches.resolve_flight, &rt.vault.get_accounts()).await?;
    if !res.is_hls && res.youtube_embed_id().is_none() {
        if let Ok(proxy) = rt.get_proxy().await {
            if let Some(h) = res.warmed_head.take() { proxy.seed_warmed_head(h).await; } else { let _ = proxy.warm_stream_head(&res).await; }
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
            if let Ok(wv19) = wv.controller().CoreWebView2().and_then(|c| c.cast::<ICoreWebView2_19>()) { let _ = wv19.SetMemoryUsageTargetLevel(level); }
        });
    }
}

#[cfg(target_os = "windows")]
async fn query_webview_process_infos(app: &tauri::AppHandle) -> Vec<(u32, String)> {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2Environment8, ICoreWebView2_2, COREWEBVIEW2_PROCESS_KIND,
        COREWEBVIEW2_PROCESS_KIND_BROWSER, COREWEBVIEW2_PROCESS_KIND_GPU, COREWEBVIEW2_PROCESS_KIND_PPAPI_BROKER,
        COREWEBVIEW2_PROCESS_KIND_PPAPI_PLUGIN, COREWEBVIEW2_PROCESS_KIND_RENDERER, COREWEBVIEW2_PROCESS_KIND_SANDBOX_HELPER, COREWEBVIEW2_PROCESS_KIND_UTILITY,
    };
    use windows_core::Interface;
    let Some(win) = app.get_webview_window("main") else { return Vec::new(); };
    let (tx, rx) = tokio::sync::oneshot::channel();
    if win.with_webview(move |wv| unsafe {
        let mut out = Vec::new();
        if let Ok(list) = wv.controller().CoreWebView2().and_then(|c| c.cast::<ICoreWebView2_2>()).and_then(|w| w.Environment()).and_then(|e| e.cast::<ICoreWebView2Environment8>()).and_then(|e| e.GetProcessInfos()) {
            let mut count = 0u32;
            if list.Count(&mut count).is_ok() {
                for i in 0..count {
                    if let Ok(info) = list.GetValueAtIndex(i) {
                        let (mut pid, mut kind) = (0i32, COREWEBVIEW2_PROCESS_KIND(0));
                        if info.ProcessId(&mut pid).is_ok() && pid > 0 {
                            let _ = info.Kind(&mut kind);
                            let label = match kind {
                                COREWEBVIEW2_PROCESS_KIND_BROWSER => "WebView2 Browser", COREWEBVIEW2_PROCESS_KIND_RENDERER => "WebView2 Renderer",
                                COREWEBVIEW2_PROCESS_KIND_GPU => "WebView2 GPU", COREWEBVIEW2_PROCESS_KIND_UTILITY => "WebView2 Utility",
                                COREWEBVIEW2_PROCESS_KIND_SANDBOX_HELPER => "WebView2 Helper", COREWEBVIEW2_PROCESS_KIND_PPAPI_PLUGIN => "WebView2 Plugin",
                                COREWEBVIEW2_PROCESS_KIND_PPAPI_BROKER => "WebView2 Broker", _ => "WebView2",
                            };
                            out.push((pid as u32, label.into()));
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
fn query_pid_memory_bytes(pid: u32) -> Option<(u64, u64)> {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::ProcessStatus::{K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS, PROCESS_MEMORY_COUNTERS_EX2};
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, GetCurrentProcessId, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};
    unsafe {
        let is_self = pid == GetCurrentProcessId();
        let h = if is_self { GetCurrentProcess() } else { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
        if h.is_null() { return None; }
        let mut c: PROCESS_MEMORY_COUNTERS_EX2 = std::mem::zeroed(); c.cb = std::mem::size_of::<PROCESS_MEMORY_COUNTERS_EX2>() as u32;
        let ok = K32GetProcessMemoryInfo(h, &mut c as *mut _ as *mut PROCESS_MEMORY_COUNTERS, c.cb);
        if !is_self { CloseHandle(h); }
        (ok != 0).then(|| (if c.PrivateWorkingSetSize > 0 { c.PrivateWorkingSetSize as u64 } else { c.WorkingSetSize as u64 }, c.WorkingSetSize as u64))
    }
}

#[cfg(target_os = "windows")]
fn trim_self_memory() {
    use windows_sys::Win32::System::Memory::{GetProcessHeap, HeapCompact};
    use windows_sys::Win32::System::ProcessStatus::K32EmptyWorkingSet;
    use windows_sys::Win32::System::Threading::GetCurrentProcess;
    unsafe {
        let heap = GetProcessHeap();
        if !heap.is_null() { HeapCompact(heap, 0); }
        K32EmptyWorkingSet(GetCurrentProcess());
    }
}

#[cfg(target_os = "windows")]
fn wake_webview(app: &tauri::AppHandle) {
    cancel_pending_trim();
    set_webview_memory_level(app, false);
}

#[cfg(target_os = "windows")]
fn schedule_tray_memory_trim(app: tauri::AppHandle, runtime: Arc<AppRuntime>) {
    let gen = TRIM_GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(4200)).await;
        if TRIM_GENERATION.load(Ordering::SeqCst) != gen { return; }
        if !app.get_webview_window("main").map(|w| !w.is_visible().unwrap_or(true) || w.is_minimized().unwrap_or(false)).unwrap_or(false) { return; }
        if runtime.is_paused.load(Ordering::Relaxed) { set_webview_memory_level(&app, true); }
        let _ = tokio::task::spawn_blocking(trim_self_memory).await;
    });
}

#[tauri::command]
async fn get_memory_stats(app: tauri::AppHandle) -> RuntimeMemoryStats {
    #[cfg(target_os = "windows")]
    {
        let root_pid = unsafe { windows_sys::Win32::System::Threading::GetCurrentProcessId() };
        let wv = query_webview_process_infos(&app).await;
        return tokio::task::spawn_blocking(move || {
            let mut roles = HashMap::from([(root_pid, "Rust Core".to_string())]);
            roles.extend(wv);
            let (mut entries, mut tot_p, mut tot_ws, mut rust_p) = (Vec::with_capacity(roles.len()), 0u64, 0u64, 0u64);
            let mb = |b: u64| (b as f64 / 1_048_576.0 * 10.0).round() / 10.0;
            for (pid, role) in roles {
                if let Some((pb, wb)) = query_pid_memory_bytes(pid) {
                    tot_p += pb; tot_ws += wb; if pid == root_pid { rust_p = pb; }
                    entries.push(ProcessMemoryEntry { pid, role, private_ws_mb: mb(pb), working_set_mb: mb(wb) });
                }
            }
            entries.sort_by(|a, b| b.private_ws_mb.partial_cmp(&a.private_ws_mb).unwrap_or(std::cmp::Ordering::Equal));
            RuntimeMemoryStats { total_private_ws_mb: mb(tot_p), total_working_set_mb: mb(tot_ws), rust_mb: mb(rust_p), webview_mb: mb(tot_p.saturating_sub(rust_p)), process_count: entries.len(), processes: entries }
        }).await.unwrap_or(RuntimeMemoryStats { total_private_ws_mb: 0.0, total_working_set_mb: 0.0, rust_mb: 0.0, webview_mb: 0.0, process_count: 0, processes: Vec::new() });
    }
    #[cfg(not(target_os = "windows"))] { let _ = app; RuntimeMemoryStats { total_private_ws_mb: 0.0, total_working_set_mb: 0.0, rust_mb: 0.0, webview_mb: 0.0, process_count: 0, processes: Vec::new() } }
}

#[tauri::command]
async fn trim_runtime_memory(app: tauri::AppHandle, rt: State<'_, Arc<AppRuntime>>, hidden: bool, paused: Option<bool>, purge_caches: Option<bool>) -> Result<(), String> {
    if let Some(p) = paused { rt.is_paused.store(p, Ordering::Relaxed); }
    let (is_paused, do_purge) = (paused.unwrap_or_else(|| rt.is_paused.load(Ordering::Relaxed)), purge_caches.unwrap_or(hidden));
    if do_purge { rt.caches.purge_all().await; if let Some(p) = rt.proxy.get() { p.purge_caches().await; } }
    #[cfg(target_os = "windows")]
    {
        if hidden || do_purge {
            let gen = TRIM_GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
            set_webview_memory_level(&app, if hidden { is_paused } else { true });
            tokio::time::sleep(Duration::from_millis(if hidden { 300 } else { 250 })).await;
            if TRIM_GENERATION.load(Ordering::SeqCst) != gen { return Ok(()); }
            let _ = tokio::task::spawn_blocking(trim_self_memory).await;
            if !hidden { set_webview_memory_level(&app, false); }
        } else { wake_webview(&app); }
    }
    #[cfg(not(target_os = "windows"))] { let _ = (app, hidden, paused); }
    Ok(())
}

fn emit_tray_action(app: &tauri::AppHandle, action: &'static str) { #[cfg(target_os = "windows")] wake_webview(app); let _ = app.emit("cadence://tray-action", action); }
fn restore_main_window(app: &tauri::AppHandle) { #[cfg(target_os = "windows")] wake_webview(app); if let Some(w) = app.get_webview_window("main") { let _ = w.unminimize(); let _ = w.show(); let _ = w.set_focus(); } }
fn exit_app(app: &tauri::AppHandle) {
    ALLOW_EXIT.store(true, Ordering::SeqCst);
    if let Some(rt) = app.try_state::<Arc<AppRuntime>>() { rt.loopback_fft.set_active(false, app.clone()); }
    let _ = app.remove_tray_by_id("cadence-tray");
    app.exit(0);
}

// ── Plugin Commands ──
const PLUGINS_DISABLED_MSG: &str = "Plugins are temporarily disabled.";
fn disabled_catalog() -> OfficialCatalogResponse { OfficialCatalogResponse { entries: Vec::new(), source: "disabled".into(), catalog_url: String::new(), error: Some(PLUGINS_DISABLED_MSG.into()) } }

#[tauri::command] async fn list_installed_plugins(rt: State<'_, Arc<AppRuntime>>) -> Result<Vec<InstalledPluginRecord>, String> { if !plugins::PLUGINS_ENABLED { return Ok(Vec::new()); } let r = Arc::clone(&*rt); blocking("Plugin list task", move || r.plugins.list_installed()).await }
#[tauri::command] async fn get_plugin_catalog_fast(rt: State<'_, Arc<AppRuntime>>) -> Result<OfficialCatalogResponse, String> { if !plugins::PLUGINS_ENABLED { return Ok(disabled_catalog()); } let r = Arc::clone(&*rt); blocking("Catalog task", move || r.plugins.get_cached_or_bundled_catalog()).await }
#[tauri::command] async fn sync_official_plugin_catalog(rt: State<'_, Arc<AppRuntime>>, force: Option<bool>) -> Result<OfficialCatalogResponse, String> { if !plugins::PLUGINS_ENABLED { return Ok(disabled_catalog()); } Ok(rt.plugins.sync_official_catalog(&rt.client, force.unwrap_or(false)).await) }
#[tauri::command] async fn update_plugin_permissions(rt: State<'_, Arc<AppRuntime>>, plugin_id: String, approved_permissions: Vec<String>) -> Result<Vec<String>, String> { if !plugins::PLUGINS_ENABLED { return Err(PLUGINS_DISABLED_MSG.into()); } let r = Arc::clone(&*rt); let res = blocking("Permission update task", move || r.plugins.update_approved_permissions(&plugin_id, approved_permissions)).await??; rt.sync_proxy_plugin_hosts().await; Ok(res) }
#[tauri::command] async fn read_plugin_skin_css(rt: State<'_, Arc<AppRuntime>>, plugin_id: String, css_rel_path: String) -> Result<String, String> { if !plugins::PLUGINS_ENABLED { return Err(PLUGINS_DISABLED_MSG.into()); } let r = Arc::clone(&*rt); blocking("Skin CSS read task", move || r.plugins.read_plugin_skin_css(&plugin_id, &css_rel_path)).await? }
#[tauri::command] async fn pick_local_folder(title: Option<String>) -> Result<Option<String>, String> { let t = title.as_deref().map(|s| sanitize_short_text(s, 80)).filter(|s| !s.is_empty()).unwrap_or_else(|| "Select Folder".into()); Ok(rfd::AsyncFileDialog::new().set_title(&t).pick_folder().await.map(|h| h.path().to_string_lossy().into_owned())) }
#[tauri::command] fn get_plugin_catalog_url(rt: State<'_, Arc<AppRuntime>>) -> String { if !plugins::PLUGINS_ENABLED { String::new() } else { rt.plugins.get_catalog_url() } }
#[tauri::command] async fn set_plugin_catalog_url(rt: State<'_, Arc<AppRuntime>>, url: String) -> Result<String, String> { if !plugins::PLUGINS_ENABLED { return Err(PLUGINS_DISABLED_MSG.into()); } let r = Arc::clone(&*rt); blocking("Catalog URL update task", move || r.plugins.set_catalog_url(&url)).await? }
#[tauri::command] async fn plugin_http_fetch(rt: State<'_, Arc<AppRuntime>>, plugin_id: String, request: PluginHttpRequest) -> Result<PluginHttpResponse, String> { if !plugins::PLUGINS_ENABLED { return Err(PLUGINS_DISABLED_MSG.into()); } rt.plugins.http_fetch(&rt.client, &plugin_id, request).await }
#[tauri::command] async fn plugin_storage_get(rt: State<'_, Arc<AppRuntime>>, plugin_id: String) -> Result<serde_json::Value, String> { if !plugins::PLUGINS_ENABLED { return Err(PLUGINS_DISABLED_MSG.into()); } let r = Arc::clone(&*rt); blocking("Plugin storage task", move || r.plugins.get_plugin_storage(&plugin_id)).await? }
#[tauri::command] async fn plugin_storage_set(rt: State<'_, Arc<AppRuntime>>, plugin_id: String, data: serde_json::Value) -> Result<(), String> { if !plugins::PLUGINS_ENABLED { return Err(PLUGINS_DISABLED_MSG.into()); } let r = Arc::clone(&*rt); blocking("Plugin storage task", move || r.plugins.set_plugin_storage(&plugin_id, data)).await? }
#[tauri::command] async fn install_official_plugin(rt: State<'_, Arc<AppRuntime>>, plugin_id: String, approved_permissions: Vec<String>) -> Result<InstalledPluginRecord, String> { if !plugins::PLUGINS_ENABLED { return Err(PLUGINS_DISABLED_MSG.into()); } let rec = rt.plugins.install_official(&rt.client, &plugin_id, approved_permissions).await?; rt.sync_proxy_plugin_hosts().await; Ok(rec) }
#[tauri::command] async fn inspect_plugin_package_b64(rt: State<'_, Arc<AppRuntime>>, data_b64: String) -> Result<PluginManifest, String> { if !plugins::PLUGINS_ENABLED { return Err(PLUGINS_DISABLED_MSG.into()); } let b = crate::account_crypto::b64url_decode(&data_b64)?; let r = Arc::clone(&*rt); blocking("Plugin inspection task", move || r.plugins.inspect_package_bytes(&b)).await? }
#[tauri::command] async fn inspect_plugin_folder(rt: State<'_, Arc<AppRuntime>>, folder_path: String) -> Result<PluginManifest, String> { if !plugins::PLUGINS_ENABLED { return Err(PLUGINS_DISABLED_MSG.into()); } let r = Arc::clone(&*rt); blocking("Plugin folder inspection", move || r.plugins.inspect_local_folder(&folder_path)).await? }
#[tauri::command] async fn install_plugin_package_b64(rt: State<'_, Arc<AppRuntime>>, data_b64: String, approved_permissions: Vec<String>) -> Result<InstalledPluginRecord, String> { if !plugins::PLUGINS_ENABLED { return Err(PLUGINS_DISABLED_MSG.into()); } let b = crate::account_crypto::b64url_decode(&data_b64)?; let r = Arc::clone(&*rt); let rec = blocking("Plugin install task", move || r.plugins.install_package_bytes(&b, "local-package", approved_permissions)).await??; rt.sync_proxy_plugin_hosts().await; Ok(rec) }
#[tauri::command] async fn install_plugin_from_folder(rt: State<'_, Arc<AppRuntime>>, folder_path: String, approved_permissions: Vec<String>) -> Result<InstalledPluginRecord, String> { if !plugins::PLUGINS_ENABLED { return Err(PLUGINS_DISABLED_MSG.into()); } let r = Arc::clone(&*rt); let rec = blocking("Plugin folder load", move || r.plugins.install_from_local_folder(&folder_path, approved_permissions)).await??; rt.sync_proxy_plugin_hosts().await; Ok(rec) }
#[tauri::command] async fn uninstall_plugin(rt: State<'_, Arc<AppRuntime>>, plugin_id: String) -> Result<(), String> { if !plugins::PLUGINS_ENABLED { return Err(PLUGINS_DISABLED_MSG.into()); } let r = Arc::clone(&*rt); blocking("Uninstall task", move || r.plugins.uninstall(&plugin_id)).await??; rt.sync_proxy_plugin_hosts().await; Ok(()) }
#[tauri::command] async fn set_plugin_enabled(rt: State<'_, Arc<AppRuntime>>, plugin_id: String, enabled: bool) -> Result<(), String> { if !plugins::PLUGINS_ENABLED { return Err(PLUGINS_DISABLED_MSG.into()); } let r = Arc::clone(&*rt); blocking("Enable/disable task", move || r.plugins.set_enabled(&plugin_id, enabled)).await??; rt.sync_proxy_plugin_hosts().await; Ok(()) }
#[tauri::command] async fn update_plugin_settings(rt: State<'_, Arc<AppRuntime>>, plugin_id: String, settings: HashMap<String, serde_json::Value>) -> Result<(), String> { if !plugins::PLUGINS_ENABLED { return Err(PLUGINS_DISABLED_MSG.into()); } let r = Arc::clone(&*rt); blocking("Settings update task", move || r.plugins.update_settings(&plugin_id, settings)).await??; rt.sync_proxy_plugin_hosts().await; Ok(()) }
#[tauri::command] async fn scan_local_library_tracks(rt: State<'_, Arc<AppRuntime>>, query: Option<String>) -> Result<Vec<Track>, String> { if !plugins::PLUGINS_ENABLED { return Ok(Vec::new()); } let r = Arc::clone(&*rt); blocking("Local library scan", move || r.plugins.scan_local_library(query.as_deref())).await? }
#[tauri::command] async fn set_embed_fft_active(app: tauri::AppHandle, rt: State<'_, Arc<AppRuntime>>, active: bool) -> Result<(), String> { let r = Arc::clone(&*rt); blocking("FFT toggle task", move || r.loopback_fft.set_active(active, app)).await }
#[tauri::command] fn quit_app(app: tauri::AppHandle, rt: State<'_, Arc<AppRuntime>>) { rt.loopback_fft.set_active(false, app.clone()); exit_app(&app); }

#[tauri::command]
async fn export_plugin_skin_package(_rt: State<'_, Arc<AppRuntime>>, manifest_json: String, css_text: String, suggested_name: Option<String>) -> Result<Option<String>, String> {
    if !plugins::PLUGINS_ENABLED { return Err(PLUGINS_DISABLED_MSG.into()); }
    let manifest: PluginManifest = serde_json::from_str(&manifest_json).map_err(|e| format!("Invalid skin manifest JSON: {e}"))?;
    plugins::validate_manifest(&manifest)?;
    let safe: String = suggested_name.as_deref().unwrap_or(&manifest.id).chars().filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_')).take(64).collect();
    let fname = if safe.is_empty() { "cadence-skin.cadence-plugin".into() } else if safe.ends_with(".cadence-plugin") { safe } else { format!("{safe}.cadence-plugin") };
    let Some(target) = rfd::AsyncFileDialog::new().set_title("Export Cadence UI Skin Package").add_filter("Cadence Plugin", &["cadence-plugin"]).set_file_name(&fname).save_file().await else { return Ok(None); };
    let path = target.path().to_path_buf();
    let path_str = path.to_string_lossy().into_owned();
    blocking("Export task", move || {
        let pm = serde_json::to_vec_pretty(&manifest).map_err(|e| format!("Failed formatting manifest: {e}"))?;
        let mut entries: Vec<(&str, &[u8])> = vec![("cadence-plugin.json", &pm)];
        if !css_text.trim().is_empty() { entries.push(("skin.css", css_text.as_bytes())); }
        std::fs::write(&path, &plugins::build_zip_package(&entries)?).map_err(|e| format!("Failed saving plugin package: {e}"))
    }).await??;
    Ok(Some(path_str))
}

#[tauri::command]
async fn register_plugin_stream(
    rt: State<'_, Arc<AppRuntime>>, plugin_id: String, url: String, mime_type: Option<String>,
    bitrate: Option<u32>, quality_label: Option<String>, title: String, artist: String,
) -> Result<PlaybackStream, String> {
    if !plugins::PLUGINS_ENABLED { return Err(PLUGINS_DISABLED_MSG.into()); }
    let (rv, pid_v, url_v) = (Arc::clone(&*rt), plugin_id.clone(), url.clone());
    let (allow_local, plugin_name, plugin_ver) = blocking("Plugin stream validation task", move || -> Result<(bool, String, String), String> {
        let allow_local = rv.plugins.validate_plugin_stream_registration(&pid_v, &url_v)?;
        let rec = rv.plugins.list_installed().into_iter().find(|p| p.manifest.id == pid_v && p.enabled).ok_or_else(|| format!("Plugin '{pid_v}' is not installed or enabled."))?;
        Ok((allow_local, rec.manifest.name, rec.manifest.version))
    }).await??;
    if !allow_local { stream_proxy::validate_public_http_url_dns(&url).await?; }
    let parsed = url::Url::parse(url.trim()).map_err(|_| "Invalid plugin stream URL.")?;
    let mime = validate_plugin_stream_mime(mime_type)?;
    let q_label = sanitize_short_text(&quality_label.unwrap_or_else(|| format!("{plugin_name} · Direct")), 80);
    let sv: String = plugin_ver.chars().filter(|c| c.is_ascii_graphic()).take(32).collect();
    let is_hls = mime.contains("mpegurl") || parsed.path().to_ascii_lowercase().ends_with(".m3u8");
    let resolved = ResolvedStream {
        url: parsed.to_string(), mime_type: mime.clone(), bitrate: bitrate.unwrap_or(192_000), is_hls,
        quality_label: q_label.clone(), user_agent: format!("Cadence-Plugin/{}", if sv.is_empty() { "1.0" } else { &sv }),
        referer: None, auth_header: None, provider: ProviderKind::Plugin, cached_at_epoch: 0, warmed_head: None,
    };
    let proxy_url = rt.get_proxy().await?.register_stream(resolved).await;
    Ok(PlaybackStream { proxy_url, mime_type: mime, bitrate: bitrate.unwrap_or(192_000), is_hls, is_embed: false, quality_label: q_label, resolved_provider: ProviderKind::Plugin, title: sanitize_short_text(&title, 240), artist: sanitize_short_text(&artist, 240) })
}

// ── Single Instance, WebView2 Hardening & Bootstrap ──
#[cfg(target_os = "windows")]
struct SingleInstanceGuard { mutex: windows_sys::Win32::Foundation::HANDLE, wake_event: usize, shutdown: Arc<AtomicBool>, listener: std::sync::Mutex<Option<std::thread::JoinHandle<()>>> }
#[cfg(target_os = "windows")]
impl Drop for SingleInstanceGuard {
    fn drop(&mut self) {
        use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
        self.shutdown.store(true, Ordering::SeqCst);
        unsafe { if self.wake_event != 0 { let _ = windows_sys::Win32::System::Threading::SetEvent(self.wake_event as HANDLE); } }
        if let Some(h) = self.listener.lock().unwrap_or_else(|e| e.into_inner()).take() { let _ = h.join(); }
        unsafe { if self.wake_event != 0 { CloseHandle(self.wake_event as HANDLE); } if !self.mutex.is_null() { CloseHandle(self.mutex); } }
    }
}

#[cfg(target_os = "windows")]
fn acquire_single_instance() -> Option<SingleInstanceGuard> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, ERROR_ALREADY_EXISTS};
    use windows_sys::Win32::System::Threading::{CreateEventW, CreateMutexW, OpenEventW, SetEvent, EVENT_MODIFY_STATE};
    let wide = |s: &str| std::ffi::OsStr::new(s).encode_wide().chain(Some(0)).collect::<Vec<u16>>();
    let (mn, en) = (wide("Local\\app.cadence.player.singleinstance"), wide("Local\\app.cadence.player.show"));
    unsafe {
        let wake_ev = CreateEventW(std::ptr::null(), 0, 0, en.as_ptr());
        let mutex = CreateMutexW(std::ptr::null(), 0, mn.as_ptr());
        if !mutex.is_null() && GetLastError() == ERROR_ALREADY_EXISTS {
            let ev = OpenEventW(EVENT_MODIFY_STATE, 0, en.as_ptr());
            if !ev.is_null() { SetEvent(ev); CloseHandle(ev); }
            if !wake_ev.is_null() { CloseHandle(wake_ev); }
            CloseHandle(mutex);
            return None;
        }
        let we = if mutex.is_null() { if !wake_ev.is_null() { CloseHandle(wake_ev); } 0 } else { wake_ev as usize };
        Some(SingleInstanceGuard { mutex, wake_event: we, shutdown: Arc::new(AtomicBool::new(false)), listener: std::sync::Mutex::new(None) })
    }
}

#[cfg(all(target_os = "windows", not(debug_assertions)))]
fn harden_webview_release_settings(window: &tauri::WebviewWindow) {
    use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Settings3;
    use windows_core::Interface;
    let _ = window.with_webview(move |wv| unsafe {
        if let Ok(s) = wv.controller().CoreWebView2().and_then(|c| c.Settings()) {
            let _ = s.SetAreDevToolsEnabled(false); let _ = s.SetIsStatusBarEnabled(false);
            let _ = s.SetAreDefaultContextMenusEnabled(false);
            if let Ok(s3) = s.cast::<ICoreWebView2Settings3>() { let _ = s3.SetAreBrowserAcceleratorKeysEnabled(false); }
        }
    });
}

fn is_allowed_main_navigation(url: &url::Url) -> bool {
    let (sc, h) = (url.scheme(), url.host_str().unwrap_or(""));
    if (sc == "tauri" && h.eq_ignore_ascii_case("localhost")) || (matches!(sc, "http" | "https") && h.eq_ignore_ascii_case("tauri.localhost")) { return true; }
    #[cfg(debug_assertions)] if sc == "http" && (h.eq_ignore_ascii_case("localhost") || h == "127.0.0.1") && url.port() == Some(1420) { return true; }
    false
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(target_os = "windows")] let Some(instance_guard) = acquire_single_instance() else { return; };
    #[cfg(target_os = "windows")] let (wake_event, wake_shutdown, wake_slot) = (instance_guard.wake_event, Arc::clone(&instance_guard.shutdown), Arc::new(std::sync::Mutex::new(None::<std::thread::JoinHandle<()>>)));
    #[cfg(target_os = "windows")] let wake_slot_setup = Arc::clone(&wake_slot);

    let rt = tokio::runtime::Builder::new_multi_thread().worker_threads(4).max_blocking_threads(64).thread_keep_alive(Duration::from_secs(10))
        .thread_stack_size(1024 * 1024).enable_all().build().expect("tokio runtime init");
    tauri::async_runtime::set(rt.handle().clone());

    let runtime = Arc::new(AppRuntime::new());
    let (event_rt, warm_rt, setup_rt) = (Arc::clone(&runtime), Arc::clone(&runtime), Arc::clone(&runtime));
    tauri::async_runtime::spawn(async move {
        if plugins::PLUGINS_ENABLED { let _ = warm_rt.get_proxy().await; }
        tokio::time::sleep(Duration::from_millis(400)).await;
        let (accounts, c) = (warm_rt.vault.get_accounts(), &warm_rt.client);
        let _ = tokio::join!(
            async { if plugins::PLUGINS_ENABLED { let r = Arc::clone(&warm_rt); let _ = tokio::task::spawn_blocking(move || { let _ = r.plugins.scan_local_library(None); }).await; } },
            async { let _ = c.get("https://music.youtube.com/generate_204").timeout(Duration::from_secs(12)).send().await; },
            async { let _ = c.get("https://www.youtube.com/generate_204").timeout(Duration::from_secs(12)).send().await; },
            async { let _ = c.head("https://api-v2.soundcloud.com/").timeout(Duration::from_secs(12)).send().await; },
            async { let _ = c.head("https://lrclib.net/api/get").timeout(Duration::from_secs(12)).send().await; },
            providers::soundcloud::warm_client_id(c, &accounts),
        );
    });

    tauri::Builder::default().manage(runtime)
        .setup(move |app| {
            let candidates = [
                app.path().resource_dir().ok().map(|d| d.join("bundled-plugins")),
                std::env::current_exe().ok().and_then(|p| p.parent().map(|d| d.join("bundled-plugins"))),
                #[cfg(debug_assertions)] Some(std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("bundled-plugins")),
            ];
            if let Some(dir) = candidates.into_iter().flatten().find(|d| d.join("catalog.json").is_file()) { setup_rt.plugins.set_bundled_dir(dir); }

            let builder = tauri::WebviewWindowBuilder::new(app, "main", tauri::WebviewUrl::App("index.html".into()))
                .title("Cadence").inner_size(1160.0, 656.0).min_inner_size(820.0, 560.0)
                .decorations(false).transparent(false).shadow(true).on_navigation(is_allowed_main_navigation).center();
            #[cfg(target_os = "windows")] let builder = builder.additional_browser_args(WEBVIEW_ARGS_LEAN_GPU);
            let win = builder.build()?;

            #[cfg(target_os = "windows")]
            {
                if let Ok(hwnd) = win.hwnd() { let round: u32 = 2; unsafe { windows_sys::Win32::Graphics::Dwm::DwmSetWindowAttribute(hwnd.0 as _, 33, &round as *const u32 as *const _, 4); } }
                #[cfg(not(debug_assertions))] harden_webview_release_settings(&win);
                if wake_event != 0 {
                    let (sh, ah) = (Arc::clone(&wake_shutdown), app.handle().clone());
                    if let Ok(h) = std::thread::Builder::new().name("cadence-wake-listener".into()).spawn(move || {
                        while unsafe { windows_sys::Win32::System::Threading::WaitForSingleObject(wake_event as windows_sys::Win32::Foundation::HANDLE, windows_sys::Win32::System::Threading::INFINITE) } == 0 {
                            if sh.load(Ordering::SeqCst) { break; }
                            restore_main_window(&ah);
                        }
                    }) { *wake_slot_setup.lock().unwrap_or_else(|e| e.into_inner()) = Some(h); }
                }
                let trim_app = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(Duration::from_millis(5200)).await;
                    if trim_app.get_webview_window("main").map(|w| !w.is_visible().unwrap_or(true) || w.is_minimized().unwrap_or(false)).unwrap_or(false) {
                        let _ = tokio::task::spawn_blocking(trim_self_memory).await;
                    }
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
            let mut tray = TrayIconBuilder::with_id("cadence-tray").menu(&tray_menu).tooltip("Cadence").show_menu_on_left_click(false)
                .on_menu_event(|app, ev| match ev.id.as_ref() {
                    "show" => restore_main_window(app),
                    "toggle-play" => emit_tray_action(app, "toggle-play"),
                    "next" => emit_tray_action(app, "next"),
                    "prev" => emit_tray_action(app, "prev"),
                    "quit" => {
                        emit_tray_action(app, "quit");
                        let fb = app.clone();
                        tauri::async_runtime::spawn(async move { tokio::time::sleep(Duration::from_millis(3500)).await; if !ALLOW_EXIT.load(Ordering::SeqCst) { exit_app(&fb); } });
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, ev| {
                    if matches!(ev, TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } | TrayIconEvent::DoubleClick { button: MouseButton::Left, .. }) {
                        restore_main_window(tray.app_handle());
                    }
                });
            if let Some(icon) = app.default_window_icon() { tray = tray.icon(icon.clone()); }
            tray.build(app)?;
            Ok(())
        })
        .on_window_event(move |window, event| {
            if window.label() != "main" { return; }
            match event {
                WindowEvent::CloseRequested { api, .. } if !ALLOW_EXIT.load(Ordering::SeqCst) => {
                    api.prevent_close(); let _ = window.hide();
                    #[cfg(target_os = "windows")] schedule_tray_memory_trim(window.app_handle().clone(), Arc::clone(&event_rt));
                }
                WindowEvent::Resized(_) => {
                    #[cfg(target_os = "windows")]
                    if window.is_minimized().unwrap_or(false) { schedule_tray_memory_trim(window.app_handle().clone(), Arc::clone(&event_rt)); }
                    else if window.is_visible().unwrap_or(false) { wake_webview(window.app_handle()); }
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
            open_auth_window, open_external_url, prefetch_track_stream,
            get_memory_stats, trim_runtime_memory,
            list_installed_plugins, get_plugin_catalog_fast, sync_official_plugin_catalog,
            get_plugin_catalog_url, set_plugin_catalog_url, install_official_plugin, inspect_plugin_package_b64,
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
        if let Some(h) = wake_slot.lock().unwrap_or_else(|e| e.into_inner()).take() { *instance_guard.listener.lock().unwrap_or_else(|e| e.into_inner()) = Some(h); }
        drop(instance_guard);
    }
}
