# HANDOFF.md — Cadence v2.0.0 (2026-12-06)

## Current State
- **App root:** `player/` (uncommitted working tree on top of initial commit `4b050b7`).
- **Build status:** Frontend (`player/dist`) and Rust release binary (`player/release/cadence.exe`) are freshly built, synced, and verified.
  - Binary: `player/release/cadence.exe` (`6.72 MiB`, SHA-256 `D718A7253CDB4F068F40003F406362BF452544F30E61324029CDAD5260929304`).
  - Sidecar DLL: `player/release/WebView2Loader.dll` present alongside `cadence.exe` (SHA-256 `86545B66CDB0603BC26B626FB9AD610CB6E71F28D468F5EA66DF23B03DDA96D5`).
  - Setup installer: `Cadence-2.0.0-Setup.exe` & `player/release/Cadence-2.0.0-Setup.exe` (`3.96 MiB`, SHA-256 `77C802252945E921A9BC6677D9F13CAFF02D88AD14946771DDFFA9A3EC7F54A9`).
- **Tests:** `npm run build` (`tsc --noEmit && vite build`) passed (0 errors); `cargo build --release -j 1` exited 0 (0 Rust source warnings, 0 MinGW DLL runtime deps); NSIS setup installer live-verified (silent install -> SHA-256 check -> live launch -> `WM_CLOSE` hides main window to system tray while keeping `cadence.exe` + 6 WebView2 processes alive -> second launch restores original tray window and exits cleanly -> silent uninstall).

## Completed in Last Session
1. **Removed Tesseract debug menu & Interstellar titlebar/window tag:**
   - Deleted `src/components/TesseractDebugModal.tsx` and stripped all triggers (`Ctrl+Shift+Alt+D`, passphrase buffer, 7× click counter, `__CADENCE_VERIFY_SHADERS__`, `get_debug_telemetry`, `flush_runtime_caches`, `setTestTone`).
   - Removed the `"Interstellar"` titlebar pill, window title suffix, Command Palette labels, and crate codename (`"Interstellar Horizon"` remains as a theme preset and `"Event Horizon"` as a shader).
2. **Frontend & shader bug sweep:**
   - `AudioEngine.ts`: fixed booted-muted silence/squared volume, mono-only left channel, `playbackRate` reset across tracks/HLS, `playStream` HLS async race, idle suspend during buffering, premature crossfade fade-in, and closed `AudioContext` guards.
   - `App.tsx` & views/components: fixed Auto-Radio React 19 state bug + duplicate/stale races, `queueIndexRef` sync, Sleep Timer `formatClock` ms/sec bug (`0:00`), EQ ArrowUp/Down volume leak, `TrackList` Space/Enter bubbling, `TitleBar` search clear & maximize sync & `820px` clipping, `FullscreenStage` spring dismiss & lyric auto-scroll, `ArtworkImg` 1-frame stale art flash, immediate account persistence before backend sync, `AppErrorBoundary`, and `--beat` idle reset.
   - `ShaderEngine.ts` & GLSL: fixed WebGL context-loss listener leaks/recovery, `pow(negative, 2.0)` NaN in `event-horizon.frag`, `atan(0,0)` / zero-div guards, `boundR` clipping in `orb-sphere.frag`, and `aurora-curtains.frag` clamp.
3. **Rust backend & provider hardening:**
   - `store.rs` & `models.rs`: `Mutex` write serialization, Windows atomic `MoveFileExW` replace, `.tmp` recovery, `#[serde(default)]` on `ShaderConfig`.
   - `stream_proxy.rs`: `IpAddr`-based private/loopback host blocking + nested `.m3u8` rewriting.
   - `providers/`: fixed YouTube 11-char single-word search hijack (`"Unstoppable"`, etc.), SoundCloud 401 `client_id` auto-refresh + auth headers on user library, Audius dead-node failover + concurrent favorites, JioSaavn HTML entity decode + bitrate dedupe, Deezer error/track handling, Archive Lucene escaping, Spotify embed/user URLs.
   - `lyrics.rs` / `listenbrainz.rs` / `statsfm.rs`: fixed UTF-8 slice panic in `clean_title`, ISO-8601 ListenBrainz timestamps, URL encoding, and added `test_bug_regressions_unicode_url_ssrf_store`.

4. **Single-file Windows Setup Installer (`Cadence-2.0.0-Setup.exe`):**
   - Configured Tauri v2 NSIS bundling in `src-tauri/tauri.conf.json` (`installMode: "currentUser"` for zero UAC prompts, `embedBootstrapper` for automatic WebView2 fallback without external tools, LZMA solid compression, Cadence icon & publisher metadata) and added `npm run bundle:setup` in `package.json`.
   - Added `src-tauri/nsis/hooks.nsh` (auto-advances straight to Finish page with Launch + Desktop Shortcut pre-checked; cleans `%APPDATA%\Cadence` when "Delete application data" is chosen on uninstall) and generated branded 24-bit wizard bitmaps (`src-tauri/nsis/sidebar.bmp`, `src-tauri/nsis/header.bmp`).
   - Built and staged `Cadence-2.0.0-Setup.exe` (`3.96 MiB`, LZMA) at workspace root and `player/release/Cadence-2.0.0-Setup.exe`, verified byte-exact extraction of `cadence.exe` + `WebView2Loader.dll`, Desktop + Start Menu shortcuts, HKCU Add/Remove Programs registration, live launch, and clean silent uninstall.
5. **Close-to-System-Tray & Background Playback:**
   - Enabled `tauri` `tray-icon` feature (`Cargo.toml`) and wired `cadence-tray` in `src-tauri/src/lib.rs`: closing `"main"` (`X` or `Alt+F4`) intercepts `CloseRequested` and hides the window to the system tray (auth popups still close normally).
   - Tray left-click/double-click restores Cadence; right-click menu provides **Open Cadence**, **Play / Pause**, **Next Track**, **Previous Track**, and **Quit Cadence** (also available via Command Palette `Ctrl+P` → `Quit Cadence`).
   - Added Win32 single-instance mutex + named wake event (`Local\app.cadence.player.singleinstance` / `.show`) so re-opening the Desktop/Start Menu shortcut brings the background tray window straight back to front instead of spawning a duplicate.
   - `App.tsx` flushes persisted state when hiding (`document.hidden`), listens to `cadence://tray-action`, and keeps WebGL2 shaders paused at 0fps while audio continues in the background.

## Not Yet Verified
- Manual interactive GUI smoke test of the deployed `player/release/cadence.exe` (window launch, playback, shaders, themes, resizing down to `820px`).

## Next Steps for Next AI
1. Ask the user for feedback after they launch `player/release/cadence.exe` and fix any visual or runtime edge cases they spot.
2. When ready to ship/version, commit the working tree in `player/` (or tag a clean release build / MSI/NSIS bundle if requested).
3. Keep `-j 1` on Cargo builds on this machine to prevent `rustc` OOM, and preserve all WebView2 / compositor rules in `AGENTS.md`.
