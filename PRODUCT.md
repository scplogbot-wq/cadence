# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Stack

Tauri v2 (Rust backend targeting x86_64-pc-windows-gnu + Edge WebView2 + React 19 + TypeScript + Vite 6 + WebGL2 + Web Audio API)

## Users

Desktop music listeners on Windows who want an album-art and shader-driven standalone player without terminal setup, Python runtimes, or fragmented external players, and who track their listening history on stats.fm (or ListenBrainz).

## Product Purpose

Deliver a fast, zero-Python standalone `.exe` music player (**Cadence**) that connects a user's `stats.fm` listening profile and global charts directly to multi-provider audio streaming (YouTube Music InnerTube, SoundCloud, JioSaavn, Audius, plus ListenBrainz feeds), wrapped in tactile Apple-style spring physics, 12 curated rounded theme worlds, 12 audio-reactive GLSL shaders, and a real-time 10-band parametric equalizer.

## Positioning

Unlike terminal-bound players or web wrappers dependent on external Python scripts (`yt-dlp` + `mpv`), Cadence embeds native Rust stream resolution, an HTTP Range loopback proxy, hardware-accelerated WebGL2 shaders, and native `stats.fm` integration inside a single standalone Windows executable.

## Operating Context

- Borderless rounded desktop window (`1280×820` default, `860×620` minimum) running locally on Windows 10/11 via WebView2.
- Primary daily mode (`Operate`): searching artists/songs/YouTube playlists, linking a `stats.fm` handle or private token, browsing top tracks/artists/albums/recents, managing queue and saved playlists, tuning the 10-band EQ, and switching themes/shaders without breaking playback.
- Secondary immersive mode (`Experience`): expanding the fullscreen audio-reactive shader stage with breathing concentric cover art, live harmonic spectrum, and pointer-driven drag-to-dismiss gestures.

## Capabilities and Constraints

- Zero Python runtime, zero `yt-dlp`, zero `mpv` dependencies; builds cleanly under `x86_64-pc-windows-gnu`.
- Legacy Python files in the repository root remain untouched; all new code resides under `player/`.
- Instant `stats.fm` linking via public handle/`customId` or optional private token, supporting `Today`, `4 Weeks`, `6 Months`, and `Lifetime` ranges.
- Resilient multi-provider Rust scraping and playback failover across YouTube Music InnerTube, SoundCloud, JioSaavn, and Audius, plus `listenbrainz:<user>` feeds.
- Zero sharp corners (`--r-shell: 28px`, `--r-panel: 24px`, `--r-card: 18px`, `--r-row: 14px`, `--r-pill: 9999px`) and zero 1px hard grid borders; scroll edges feather via gradient alpha masks.
- Real-time 60fps WebGL2 shaders driven by Web Audio `AnalyserNode` (`uBass`, `uMid`, `uTreble`, `uEnergy`, `uBeatPulse`, `uFftTex`), with explicit motion pause and `prefers-reduced-motion` support.

## Brand Commitments

- **Product Name:** Cadence (`cadence.exe`).
- **Design Bar:** Zero sharp corners, translucent concentric layering, Apple-inspired interruptible spring physics, and high-legibility typography (`Figtree` + `JetBrains Mono`).
- **Visual Restraint:** Avoid generic purple-on-black neon defaults; support 11 curated theme worlds plus adaptive album-art **Chameleon** theming.

## Evidence on Hand

- Live verified `https://api.stats.fm/api/v1` endpoints (`users`, `streams/recent`, `streams/current`, `streams/stats`, `top/tracks`, `top/artists`, `top/albums`, `charts/top/tracks`).
- Live verified YouTube Music `WEB_REMIX` search and `ANDROID`/`IOS` direct audio HTTP 206 streams plus Audius HTTP 206 streams.
- Legacy reference files in parent directory (`musicplayer.py`, `musicplayer_mobile.py`, `musicplayer_standalone.html`).

## Product Principles

1. **Zero friction to music:** Any chart row, `stats.fm` history item, YouTube playlist URL, or search query resolves and plays in one click without external setup.
2. **Every edge is soft and tactile:** Concentric curvature, gradient-masked scroll bounds, and pointer-velocity springs replace rigid boxes and linear tweens.
3. **Atmosphere never obscures reading:** Audio-reactive GPU shaders dynamically calm beneath interactive controls and text lists to guarantee ≥ 4.5:1 legibility across dark, light, and Chameleon themes.
4. **Resilience across providers:** Stream extraction, track matching, and HTTP Range buffering fail over cleanly without dropping playback or freezing the UI.
