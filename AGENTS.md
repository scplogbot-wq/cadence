# AGENTS.md — Cadence (v2.0.0)

Standalone Windows desktop music player (**Tauri v2 + Rust + Edge WebView2 + React 19 + Vite 6 + WebGL2 + Web Audio**). Zero Python runtime.

## Repo Layout (`player/`)
- `src/main.tsx` — Entrypoint with top-level `AppErrorBoundary`.
- `src/App.tsx` — Root shell, queue/playback orchestration, Auto-Radio, sleep timer, adaptive WebGL2 `frameLoop`, keyboard shortcuts, modals.
- `src/audio/AudioEngine.ts` — Web Audio 10-band EQ, limiter, stereo width, mono→stereo upmix, 64-bin FFT, `hls.js`, crossfade & playbackRate persistence.
- `src/shaders/ShaderEngine.ts` + `src/shaders/glsl/*.frag` — Single WebGL2 context, 15 GLSL ES 3.00 shaders, 2-program GPU LRU cache, WebGL context-loss recovery.
- `src/components/` — `TitleBar`, `SidebarRail`, `TransportDock`, `FullscreenStage`, `CommandPalette`, `TrackList`, `ArtworkImg`.
- `src/views/` — `DiscoverView`, `StatsFmView`, `AccountsView`, `PlaylistsView`, `QueueView`, `EqualizerView`, `ThemesShadersView`.
- `src/themes/themes.ts`, `src/styles/tokens.css`, `src/styles/app.css` — Theme worlds, Liquid Glass tokens, responsive layout (`minWidth: 820px`).
- `src-tauri/src/lib.rs` — Tauri commands, DWM rounded corners, lazy Tokio/Axum loopback stream proxy, `WEBVIEW_BROWSER_ARGS`.
- `src-tauri/src/store.rs` — Serialized atomic state persistence (`MoveFileExW` + `.tmp` recovery).
- `src-tauri/src/stream_proxy.rs` — Loopback audio/HLS/artwork proxy with `IpAddr` private-network/loopback blocking and nested `.m3u8` rewriting.
- `src-tauri/src/providers/` — YouTube Music, SoundCloud, JioSaavn, Audius, Deezer, Jamendo, Archive.org, Radio-Browser, Spotify URL import.
- `src-tauri/tauri.conf.json` — Window config, NSIS installer config (`bundle.windows.nsis`), and `additionalBrowserArgs` (**must stay byte-for-byte identical** to `WEBVIEW_BROWSER_ARGS` in `src-tauri/src/lib.rs`).
- `src-tauri/nsis/` — NSIS installer hooks (`hooks.nsh`) and branded 24-bit wizard bitmaps (`sidebar.bmp`, `header.bmp`).
- `release/cadence.exe` — Standalone built executable (paired with `release/WebView2Loader.dll`).
- `release/Cadence-2.0.0-Setup.exe` (mirrored at `../Cadence-2.0.0-Setup.exe`) — Single-file per-user Windows NSIS setup installer (bundles `cadence.exe`, `WebView2Loader.dll`, and embedded WebView2 bootstrapper).

## Build, Test & Deploy (Windows / MinGW)
`src-tauri/.cargo/config.toml` sets `target = "x86_64-pc-windows-gnu"`, `jobs = 2`, and `target-dir = "C:/Users/Julio/AppData/Local/cadence-target"` (outside OneDrive so `windres` paths stay clean).

> **Low-RAM tip:** Use `-j 1` for `cargo test --lib` and `cargo build --release` on this host to avoid parallel `rustc` OOM.

```powershell
# 1. Frontend typecheck + bundle (required before Rust build; embedded into binary)
cd player
npm run build

# 2. Rust unit + live provider tests
cd src-tauri
cargo test --lib -j 1

# 3. Rust release binary (opt-level="z", thin LTO; ~3-4 min incremental link)
cargo build --release -j 1

# 4. Deploy (stop running cadence.exe first or copy fails)
Stop-Process -Name cadence -Force -ErrorAction SilentlyContinue
Copy-Item -Force "C:\Users\Julio\AppData\Local\cadence-target\x86_64-pc-windows-gnu\release\cadence.exe" "..\release\cadence.exe"

# 5. Build single-file Windows NSIS Setup installer (no extra tools required; Tauri caches NSIS in %LOCALAPPDATA%\tauri)
cd ..
npm run bundle:setup
Copy-Item -Force "C:\Users\Julio\AppData\Local\cadence-target\x86_64-pc-windows-gnu\release\bundle\nsis\Cadence_2.0.0_x64-setup.exe" "release\Cadence-2.0.0-Setup.exe"
Copy-Item -Force "release\Cadence-2.0.0-Setup.exe" "..\Cadence-2.0.0-Setup.exe"
```

## Non-Negotiable Rules
1. **Never starve Chromium's GPU tile manager:** Never add `--max-tiles-for-interest-area`, `--force-gpu-mem-available-mb`, `--skia-resource-cache-limit-mb`, `--skia-font-cache-limit-mb`, `--num-raster-threads=1`, or `--gpu-program-cache-size-kb` to `additionalBrowserArgs` / `WEBVIEW_BROWSER_ARGS`. On 1080p integrated GPUs (Intel UHD 620) with `backdrop-filter`, they blank/clip compositor tiles.
2. **No per-frame CSS paint mutations on `.app-shell`:** Pointer effects must stay on a dedicated compositor layer (`transform: translate3d(...)`, e.g. `.glass-pointer-glow`). Never mutate CSS variables used inside `background-image` across glass panels per frame.
3. **No hidden `backdrop-filter` on opaque modals:** Keep `.glass-panel.glass-panel--solid` on opaque dialogs (`CommandPalette`, Source Picker). Keep blur on translucent panels `<= 24px`.
4. **Single WebGL2 context & adaptive idle:** All 15 shaders share one canvas/context in `ShaderEngine`. Preserve `0fps` idle rest, 30fps Eco cap, and `prefers-reduced-motion` / `prefers-reduced-transparency`.
5. **Shippable product hygiene:** Do not re-add the removed Tesseract debug console/telemetry hooks or the `"Interstellar"` titlebar/window tag. Keep `"Interstellar Horizon"` only as a theme preset in `themes.ts`.
6. **Visual system:** Follow `DESIGN.md` — concentric radii (`28/24/18/14/9999px`), zero 1px hard list dividers, `>= 4.5:1` contrast across dark, light, and Chameleon themes.
