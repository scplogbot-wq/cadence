pub mod listenbrainz;
pub mod lyrics;
pub mod models;
pub mod providers;
pub mod statsfm;
pub mod store;
pub mod stream_proxy;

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

use crate::models::{
    AudiusLibrary, ImportedPlaylist, LyricsData, PersistedState, PlaybackStream, ProviderHealth,
    SoundCloudLibrary, StatsFmDashboard, Track, YouTubeHomeFeed,
};
use crate::providers::{new_stream_cache, StreamCache};
use crate::store::Store;
use crate::stream_proxy::StreamProxyHandle;

#[cfg(target_os = "windows")]
const WEBVIEW_BROWSER_ARGS: &str = r#"--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection,msEdgeSmartScreen,msEdgeShoppingAssistant,msEdgeCollections,msEdgeWorkspaces,msEdgeSidebarV2,msEdgeDiscover,msEdgeMiniMenu,InterestFeedContentSuggestions,PasswordManager,Translate,MediaRouter,OptimizationHints,AutofillServerCommunication,BackForwardCache,Prerender2,SpareRendererForSitePerProcess,OptimizationGuideModelDownloading --disable-breakpad --disable-crash-reporter --disable-site-isolation-trials --renderer-process-limit=1 --disable-background-networking --disable-component-update --disable-domain-reliability --disable-sync --disable-extensions --disable-speech-api --disable-notifications --disable-logging --no-pings --disable-default-apps --disable-spell-checking --disable-client-side-phishing-detection --disable-metrics --disable-metrics-reporting --disable-hang-monitor --disk-cache-size=12582912 --media-cache-size=8388608 --js-flags="--max-old-space-size=96 --optimize-for-size""#;

pub struct AppRuntime {
    pub client: Client,
    pub store: Store,
    pub cache: StreamCache,
    pub proxy: OnceCell<StreamProxyHandle>,
}

impl AppRuntime {
    fn new() -> Self {
        // Unified HTTP/TLS connection pool: keeps YouTube/SoundCloud/JioSaavn/Audius sockets hot across searches
        let client = Client::builder()
            .connect_timeout(std::time::Duration::from_secs(6))
            .read_timeout(std::time::Duration::from_secs(20))
            .tcp_nodelay(true)
            .pool_max_idle_per_host(4)
            .pool_idle_timeout(std::time::Duration::from_secs(30))
            .build()
            .expect("HTTP client init");
        Self {
            client,
            store: Store::open(),
            cache: new_stream_cache(),
            proxy: OnceCell::new(),
        }
    }

    async fn get_proxy(&self) -> Result<&StreamProxyHandle, String> {
        self.proxy
            .get_or_try_init(|| StreamProxyHandle::start(self.client.clone()))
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
async fn save_persisted_state(
    runtime: State<'_, Arc<AppRuntime>>,
    state: PersistedState,
) -> Result<(), String> {
    let rt = Arc::clone(&*runtime);
    tokio::task::spawn_blocking(move || rt.store.save(state))
        .await
        .map_err(|e| format!("State save task failed: {e}"))?
}

#[tauri::command]
async fn search_tracks(
    app: tauri::AppHandle,
    runtime: State<'_, Arc<AppRuntime>>,
    query: String,
    provider_filter: Option<String>,
    search_id: Option<u64>,
) -> Result<Vec<Track>, String> {
    let accounts = runtime.store.get_accounts();
    providers::search_streaming(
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
    .await
}

#[tauri::command]
async fn resolve_track_stream(
    runtime: State<'_, Arc<AppRuntime>>,
    track: Track,
    force_refresh: Option<bool>,
    preferred_provider: Option<String>,
) -> Result<PlaybackStream, String> {
    let accounts = runtime.store.get_accounts();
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
    let accounts = runtime.store.get_accounts();
    providers::find_alternate_sources(&runtime.client, &track, &accounts).await
}

#[tauri::command]
async fn import_playlist_url(
    runtime: State<'_, Arc<AppRuntime>>,
    url: String,
) -> Result<ImportedPlaylist, String> {
    let accounts = runtime.store.get_accounts();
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
    let builder = tauri::WebviewWindowBuilder::new(&app, label, tauri::WebviewUrl::External(url))
        .title(title)
        .inner_size(560.0, 760.0)
        .center();
    #[cfg(target_os = "windows")]
    let builder = builder.additional_browser_args(WEBVIEW_BROWSER_ARGS);
    builder
        .build()
        .map_err(|e| format!("Could not open {title} window: {e}"))?;
    Ok(())
}

#[tauri::command]
async fn prefetch_track_stream(
    runtime: State<'_, Arc<AppRuntime>>,
    track: Track,
) -> Result<bool, String> {
    let accounts = runtime.store.get_accounts();
    providers::resolve_track_stream(&runtime.client, &track, &runtime.cache, &accounts, false, None)
        .await
        .map(|_| true)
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
fn trim_process_tree_memory() {
    use std::collections::{HashSet, VecDeque};
    use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };
    use windows_sys::Win32::System::Memory::{GetProcessHeap, HeapCompact};
    use windows_sys::Win32::System::ProcessStatus::K32EmptyWorkingSet;
    use windows_sys::Win32::System::Threading::{
        GetCurrentProcess, GetCurrentProcessId, OpenProcess, PROCESS_QUERY_INFORMATION,
        PROCESS_SET_QUOTA,
    };

    unsafe {
        let heap = GetProcessHeap();
        if !heap.is_null() {
            HeapCompact(heap, 0);
        }
        K32EmptyWorkingSet(GetCurrentProcess());

        let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snap == INVALID_HANDLE_VALUE || snap.is_null() {
            return;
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

        let root_pid = GetCurrentProcessId();
        let mut visited = HashSet::new();
        let mut queue = VecDeque::new();
        visited.insert(root_pid);
        queue.push_back(root_pid);

        while let Some(parent) = queue.pop_front() {
            for &(pid, ppid) in &pairs {
                if ppid == parent && visited.insert(pid) {
                    queue.push_back(pid);
                    let h = OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_SET_QUOTA, 0, pid);
                    if !h.is_null() {
                        K32EmptyWorkingSet(h);
                        CloseHandle(h);
                    }
                }
            }
        }
    }
}

#[cfg(target_os = "windows")]
fn schedule_tray_memory_trim(app: tauri::AppHandle) {
    let gen = TRIM_GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(3200)).await;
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
        set_webview_memory_level(&app, true);
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        if TRIM_GENERATION.load(Ordering::SeqCst) != gen {
            return;
        }
        let _ = tokio::task::spawn_blocking(trim_process_tree_memory).await;
    });
}

#[tauri::command]
async fn trim_runtime_memory(app: tauri::AppHandle, hidden: bool) {
    #[cfg(target_os = "windows")]
    {
        if hidden {
            let gen = TRIM_GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
            set_webview_memory_level(&app, true);
            tokio::time::sleep(std::time::Duration::from_millis(350)).await;
            if TRIM_GENERATION.load(Ordering::SeqCst) != gen {
                return;
            }
            let _ = tokio::task::spawn_blocking(trim_process_tree_memory).await;
        } else {
            cancel_pending_trim();
            set_webview_memory_level(&app, false);
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (app, hidden);
    }
}

fn restore_main_window(app: &tauri::AppHandle) {
    #[cfg(target_os = "windows")]
    {
        cancel_pending_trim();
        set_webview_memory_level(app, false);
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
fn quit_app(app: tauri::AppHandle) {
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

    // Lean 2-worker Tokio runtime (512 KB stack) cuts idle OS threads and commit RAM
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .max_blocking_threads(2)
        .thread_stack_size(512 * 1024)
        .enable_all()
        .build()
        .expect("tokio runtime init");
    tauri::async_runtime::set(rt.handle().clone());

    let runtime = Arc::new(AppRuntime::new());
    let warm_runtime = Arc::clone(&runtime);

    tauri::Builder::default()
        .manage(runtime)
        .setup(move |app| {
            // Audio proxy starts lazily on first track play or Chameleon extraction
            if let Some(win) = app.get_webview_window("main") {
                #[cfg(target_os = "windows")]
                apply_rounded_corners(&win);
            }

            // Pre-warm YouTube TLS, SoundCloud client_id & Audius nodes shortly after boot for fast first search
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_millis(1200)).await;
                let accounts = warm_runtime.store.get_accounts();
                providers::warm_search_connections(warm_runtime.client.clone(), accounts).await;
            });

            #[cfg(target_os = "windows")]
            {
                spawn_wake_listener(wake_event, app.handle().clone());
                // One-time post-boot trim once cold initialization settles (reclaims dead startup pages)
                tauri::async_runtime::spawn(async {
                    tokio::time::sleep(std::time::Duration::from_millis(5500)).await;
                    let _ = tokio::task::spawn_blocking(trim_process_tree_memory).await;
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
                    "toggle-play" => {
                        let _ = app.emit("cadence://tray-action", "toggle-play");
                    }
                    "next" => {
                        let _ = app.emit("cadence://tray-action", "next");
                    }
                    "prev" => {
                        let _ = app.emit("cadence://tray-action", "prev");
                    }
                    "quit" => exit_app(app),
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
        .on_window_event(|window, event| {
            if window.label() == "main" {
                match event {
                    WindowEvent::CloseRequested { api, .. } => {
                        if !ALLOW_EXIT.load(Ordering::SeqCst) {
                            api.prevent_close();
                            let _ = window.hide();
                            #[cfg(target_os = "windows")]
                            schedule_tray_memory_trim(window.app_handle().clone());
                        }
                    }
                    WindowEvent::Resized(_) => {
                        #[cfg(target_os = "windows")]
                        if window.is_minimized().unwrap_or(false) {
                            schedule_tray_memory_trim(window.app_handle().clone());
                        }
                    }
                    WindowEvent::Focused(true) => {
                        #[cfg(target_os = "windows")]
                        if window.is_visible().unwrap_or(false)
                            && !window.is_minimized().unwrap_or(false)
                        {
                            cancel_pending_trim();
                            set_webview_memory_level(window.app_handle(), false);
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
            prefetch_track_stream,
            trim_runtime_memory,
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
        assert_eq!(
            opt.headers()
                .get("access-control-allow-private-network")
                .and_then(|v| v.to_str().ok()),
            Some("true")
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
            .connect_timeout(std::time::Duration::from_secs(6))
            .read_timeout(std::time::Duration::from_secs(15))
            .tcp_nodelay(true)
            .pool_max_idle_per_host(4)
            .pool_idle_timeout(std::time::Duration::from_secs(30))
            .build()
            .unwrap();
        let accounts = LinkedAccounts::default();

        let t_warm = std::time::Instant::now();
        providers::warm_search_connections(client.clone(), accounts.clone()).await;
        let warm_ms = t_warm.elapsed().as_millis();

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
            "fast_search: warm={warm_ms}ms | q1 first_partial={first_partial_ms:?}ms({first_partial_count}) total={total_ms}ms({} tracks) | q2 first_partial={second_partial_ms:?}ms total={second_total_ms}ms({} tracks) | cached={cache_ms}ms",
            res.len(),
            res2.len(),
        );
    }
}
