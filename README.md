# Cadence
https://cadence-self-omega.vercel.app/


Zero-Python standalone Windows desktop music player built with **Tauri v2**, **Rust**, **Edge WebView2**, **React 19**, **TypeScript**, **Web Audio API**, **`hls.js`**, and **WebGL2** audio-reactive shaders.

## Features

- **Verified Full-Stack Bug Audit (`v1.5.2`):** Fixed the blank Play/Pause icon; validated BTS “SWIM” and Horror Skunx “It’s me, It’s Verity” stream and lyric matching; corrected audio, queue, sleep timer, Windows WASAPI format layout and PE manifest, sync/storage, accessibility, sheet-music conversion, plugin sandbox/CSS, and local-library root/search issues. Regression checks include 61 passing Rust tests, 46 passing frontend tests across five suites, formal invariant verification, and live audio/lyrics checks for both reported songs.
- **UI Precision & Layout Polish Hotfix (`v1.5.1`):** Fixed 16 UI & layout bugs discovered in post-release inspection — including the signed-in sidebar identity card text stacking & shield-icon overlap fix (`.profile-meta` flex column + clean status-dot spacing), Profile Studio inline-span truncation fixes on pinned playlists & track pickers, live playing dot class parity, frosted banner status badges & `.panel-title` typography, translucent WebGL2 shader profile banners, automatic WCAG contrast ink for custom profile accents, concentric hexagon avatar frames & shape-matched hero wrappers, mount-snap & dynamic-count re-measurement on `CadenceSegmentedTabs`, `inert` keyboard isolation on collapsed `CadenceDisclosure` panels, Account Modal double-padding & colored sync dot fixes, zero remaining inline-ellipsis glitches across the app, aligned grid `<button className="media-card">` stretching, and light-theme surface borders.
- **140-Bug Full-Stack Sweep, Emil Motion System, Clean UI Polish & Signed-In Profile Studio (`v1.5.0`):** Resolved **140 verified bugs** across streaming, lyrics sync, audio DSP, shaders, plugins, sync server, and UI — including a 4-layer fix for tracks (e.g. BTS *SWIM*) previously picking instrumentals/covers or drifting out of sync with lyrics (strict studio/ATV scoring rejecting Instrumental/Off Vocal/MR/Karaoke/Piano Cover/Slowed+Reverb, strict LRCLIB vocal & duration-drift filtering, automatic lyrics resync on decoded playback duration, and LRC `[offset:±ms]` + `[mm:ss:xx]` + `±30s` sync controls); introduced a full **Emil Kowalski design-engineering motion system** (`usePresence` symmetric interruptible enter/exit transitions, sliding `CadenceSegmentedTabs`, grid-row `CadenceDisclosure`, hover/visibility-pausing top-edge `ToastHost`, GPU-only `scaleY` scrub/slider rails, Play/Pause blur crossfade, heart micro-pop, and `0ms` Command Palette); and launched **Free Signed-In Profile Customization (`ProfileView` Studio)** unlocked when signed into a Cadence account (avatar photo/emoji/gradient/initials with 4 shapes & 5 frames, banner photo + focal-Y slider + WCAG AA scrim, custom profile accent with live contrast meter, 4 card styles, badges, genres, playable Signature Anthem, pinned playlists, and verified `https://` links synced end-to-end via Argon2id + AES-256-GCM CRDT vault).
- **Transparent Shader Fullscreen Stage, Sheet Music Engine Fix & UI Polish (`v1.4.0`):** Made Fullscreen Stage truly transparent over all 16 live WebGL2 shaders (defaulting Ambience to `Shader` with optical `--stage-text-shadow` contrast, working even under Windows Reduced Transparency, and fixing idle/Zen auto-fade focus handling); eliminated AlphaTab 1.9.0 `Cannot read properties of undefined (reading 'staves')` crashes via `normalizeScoreStaves()` & `resolveSafeStaveProfile()` with graceful non-stringed fallback, persistent DOM mounting across track switches, and immediate stale-score clearing in `TrackNotationController`; executed a full design-engineering UI & motion polish pass (`@starting-style` interruptible transitions, anchor-aware popover `transform-origin`, `0ms` Command Palette, `:active` tactile feedback, pointer-only hover guards); and added reusable `useDialogFocus` modal focus traps, `useConfirmAction` two-step inline confirmations, and calibrated contrast tokens across all 20 theme worlds.
- **Deep Architecture Consolidation, Session Vault & Headless Core (`v1.3.7.1`):** Consolidated the repository around Windows desktop (retiring stale macOS/Android ports; ADR `docs/adr/0001-windows-only-player.md` + `GLOSSARY.md`); deepened `SessionVault` behind a `VaultSyncPort` seam (`src-tauri/src/session_vault.rs`) and fixed `PortableProfileV1::content_hash()` so `notation_mode` & `sheet_zoom` sync reliably across devices; unified all 5 process-global Rust caches into runtime-owned `RuntimeCaches` with 2-round single-flight leader handoff (`cache.rs`, `http_util.rs`, `text_util.rs`); unified Vercel Edge plumbing (`website/api/_shared/{edge,upstash}.ts`) and single-sourced `website/api/sync/_core.ts` across Vercel & Cloudflare Workers with a 4-adapter `SyncStorage` contract suite; and extracted framework-free `TrackNotationController`, `PlaybackQueueController`, and `StateSyncController` (`src/core/`) from `App.tsx` (-728 lines), closing the idle `sheetCache` memory leak and fixing Jamendo failover order drift.
- **Engraved Sheet Music, Tabs ↔ Sheet Toggle, 1v1 Multiplayer Chess, 26 Core Fixes & Full-Stack Turbo (`v1.3.7`):** Added publication-grade SMuFL Bravura grand-staff sheet music engraving (lazy-loaded `@coderline/alphatab`) with instant **Chords | Tabs | Sheet | Both** toggling across Fullscreen Stage and Queue, multi-tier verified open score sources (BitMidi JSON API, Mutopia Project, TheSession ABC, Ultimate Guitar Guitar/Bass Tabs, local `.musicxml`/`.mxl`/`.gp3`–`.gp8`/`.mid`/`.abc` loader, and honest chord lead-sheet fallback), deterministic Rust MIDI/ABC/ASCII-Tab → MusicXML 4.0 converters, live playback bar cursor & click-measure seek; launched **Live 1v1 Multiplayer Chess (`cadence.chess` v3.0)** backed by a Vercel Edge + Upstash Redis FIDE-validated matchmaking & private room API (`/api/chess/v1/*`); upgraded all 10 official plugins (including pure-Rust ID3v2/FLAC/WAV tag & duration reading for Local Library); executed a full-stack optimization pass (`opt-level = 3` + fat LTO + single codegen unit, WebView2 V8 JIT + persistent GPU shader disk cache, indexed local library & sharded gzipped sheet caches, 60s TTL DNS + 64-entry single-flight artwork/lyrics/chords caches, concurrent provider failover & Radio mirror racing, zero-rerender sheet playback cursor + analytical WebGL2 shader gradients, and O(1) Edge sync vault validation); resolved 26 verified bugs across `AudioEngine`, `App.tsx`, `PluginHost`, `UiCustomizationEngine`, and `build.rs`; and elevated Liquid Glass UI craft.
- **Plugin Ecosystem v2, Live UI Customization & Real-Life Assets (`v1.3.6`):** Re-enabled and rebuilt the plugin ecosystem end-to-end: pre-bundled all 10 SHA-256-verified official plugins for instant offline installs, fixed the legacy bridge script path & added LRU keep-alive stage pooling + `visibility` auto-pause, introduced full UI editing (`ui:customize` & `ui:widget`) for layout, typography, architectural wallpapers, chrome widget slots, and sanitized custom CSS with instant `Ctrl+Shift+0` Safe Mode recovery, redesigned the Plugins Hub with `16:10` preview cards & slide-over permission/settings sheet (native Windows folder picker + worker `Test Connection`), launched **UI Studio** (live visual customizer + `.cadence-plugin` exporter) and **Hi-Fi Studio Console** (machined aluminum skin + live ballistic Analog VU Meter dock widget), and overhauled **Vinyl Clicker** (live playing album art on the turntable label), **Flappy Bird**, **Cadence Chess**, **YouTube Player**, and **Shader Atelier** with verified real-life CC0 photography, PBR textures, Staunton vectors, and acoustic foley audio.
- **Full-Stack Security, Stability & Concurrency Audit (`v1.3.5`):** Resolved 76 grouped verified audit issues across the Rust backend (auth transition locking, atomic crash-safe encrypted sync saves, WebView2 suspend state machine, SSRF & DNS-rebinding guards, loop/proxy bounds, zeroize & DPAPI hardening, WASAPI loopback lifecycle), WebGL2 shaders & canvas (`ShaderEngine` context-loss recovery, NaN/division-by-zero guards across all 16 GLSL shaders, DPR/idle throttling), Web Audio DSP engine (headroom & preamp continuity, crossfade/HLS teardown races, audio context resume guards), and React/TypeScript UI & CSS (accessibility, modal focus traps, lyrics/chords race cancellation, playlist/queue consistency).
- **Core Architecture, Speed & Formal Verification (`v1.3.4`):** Cut Windows production codebase by **52.5%** (`50,147 -> 23,840` lines) with zero feature loss, switched Rust release profile to `opt-level = 3` + ThinLTO, accelerated hot paths up to **363x** in Rust (zero-syscall store no-op saves, single-pass candidate scoring, stack-buffered SHA-256 sync hashing, faster FFT/lyrics/chords) and **>4,040x** on adversarial chord parsing (ReDoS eliminated), added deterministic shrinking property tests (`prop_tests.rs`, `npm run test:props`), and formally proved 12 core invariants (`npm run verify:formal`) after resolving 42 counterexamples (CRDT join-semilattice commutativity/associativity, RFC 6890/6666/NAT64/6to4 SSRF lattice, RFC 9110 `Content-Range`, analytical Lyapunov spring physics, $\mathbb{Z}_{12}$ chord group & ukulele voicings).
- **Full Security Hardening (`v1.3.3`):** Strict non-null Tauri CSP (zero `'unsafe-eval'`), release WebView2 DevTools/navigation lockdown, session-secret authenticated local proxy with strict Origin CORS and DNS/redirect SSRF protection, Argon2id 48 MiB + 10-char password floor, DPAPI-encrypted API keys and plugin secrets, zero-default plugin permission consent with ZIP CRC32 verification, locked worker sandboxes, and hardened website + Edge APIs (strict CSP/HSTS, distributed Redis rate limits, account/admin lockouts, constant-time admin auth, atomic Lua mutations).
- **Liquid Glass Polish & Interactive Official Marketplace (`v1.3.2`):** Calibrated optical specular glass surfaces, custom `CadenceSlider`/`CadenceSelect`/`CadenceSwitch` controls, Quick Appearance Popover, grouped navigation rail, hover-reveal track controls, polarity-calibrated contrast tokens, plus a live Upstash-backed **Official Plugin Marketplace** (`/api/marketplace`) with sandboxed interactive in-app plugins (`ui:app`, e.g. Chess, YouTube Player, Flappy Bird, Vinyl Clicker).
- **Official Plugin System (`v1.3.0`):** Built-in Official Plugin Manager with verified starter packs (**Local Music Library** for FLAC/MP3/WAV/OGG/M4A with full 10-band EQ, **Studio & Headphone EQ Pack**, **Shader & Theme Atelier**, and **Subsonic / Navidrome**), sandboxed worker runtime, explicit permission consent, `.cadence-plugin` (`.zip`) / `.json` installer, and Developer Mode folder loading.
- **Persistent 10-Band Equalizer & Preamp Headroom:** Persistent Web Audio DSP pipeline with manual Preamp + automatic headroom compensation, live YouTube Embed DSP diagnostics, optional Windows WASAPI loopback FFT visualization for embed tracks, and mastering peak limiter.
- **Zero-Setup Encrypted Accounts & Cadence Cloud Sync (`v1.3.1`, Guest-Mode-First):** Opens directly in full offline Guest Mode with zero login walls. Optional Cadence accounts sign in with just a username & password and automatically sync favorites, playlists, themes, shaders, 10-band EQ, plugins, lyrics chord prefs, and linked handles across devices via built-in zero-knowledge **Cadence Cloud** (**Argon2id + HKDF-SHA256 + AES-256-GCM**), with optional **This Device Only** and **Custom Server** modes under Advanced.
- **Pure-Rust Multi-Provider Audio Engine & Failover:** Streams full-length tracks across **YouTube Music**, **SoundCloud (HLS proxy + `hls.js`)**, **JioSaavn (DES-ECB 320/160/96 kbps)**, **Audius (320 kbps MP3)**, **Deezer**, **Jamendo**, **Archive.org**, and **24/7 Live Radio (Radio-Browser)** with automatic provider fallback and a live Source Switcher.
- **`stats.fm` & Account Linking Hub:** Link public or token-authenticated `stats.fm` profiles (Top Tracks, Recently Played, Artists, Albums, Global Charts), SoundCloud profiles (Likes, Uploads, Playlists), Spotify links/tokens, YouTube Music sessions/custom Invidious instances, Audius handles, Jamendo keys, and ListenBrainz feeds.
- **Universal Playlist Importer:** Import playlists and albums directly from Spotify, YouTube Music, YouTube, SoundCloud sets/profiles, and Deezer URLs.
- **Auto-Radio & Live Synced Lyrics:** YouTube Music `Up Next` automatic radio queuing and live time-synced lyrics via LRCLIB (click any lyric line to seek).
- **Zero-Sharp-Edge Glass UI & 16 WebGL2 Shaders:** 20 curated theme worlds (including cover-art adaptive **Chameleon** theming), 16 single-context GLSL ES 3.00 shaders driven by 64 FFT frequency bins, 10-band parametric EQ, and Apple-style interruptible spring gestures.

## Tech Stack

- **Backend (`src-tauri/`):** Rust, Tauri v2, Tokio, Reqwest (`native-tls`), Axum loopback HTTP Range + HLS CORS proxy.
- **Frontend (`src/`):** React 19, TypeScript, Vite 6, `hls.js`, WebGL2, Web Audio `BiquadFilterNode` + `AnalyserNode`.

## Development & Build

### Prerequisites

- Node.js 20+ (and npm)
- Rust toolchain (`rustup`)
- On Windows without MSVC: `x86_64-pc-windows-gnu` target + MinGW-W64 GCC/UCRT + Edge WebView2 Runtime

### Frontend Dev / Build

```bash
npm install
npm run build
```

### Desktop Run & Release Binary

```bash
cd src-tauri
cargo test
cargo build --release --features custom-protocol
```
> **Windows MinGW / Low-Memory Tip:** If building with `x86_64-pc-windows-gnu`, create `src-tauri/.cargo/config.toml` with `jobs = 2`, `target = "x86_64-pc-windows-gnu"`, and a space-free `target-dir` outside OneDrive paths so `windres` handles include directories cleanly.

### Install Via Winget

```bash
winget install scplogbot-wq.Cadence
```

## Website

The public project site is maintained under [`website/`](./website/) and can be deployed directly to Vercel without a GitHub Pages integration.

## Extras
- https://github.com/Pythonern/Experimental-Cadence/
- https://github.com/Pythonern/Cadence-Mobile
- https://github.com/Pythonern/Cadence-Web

## License

MIT
