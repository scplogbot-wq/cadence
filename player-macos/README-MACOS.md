# Cadence 1.2.3 — macOS Port (`player-macos/`)

Standalone native macOS port of **Cadence** (Tauri v2 + React 19 + WebGL2 + Rust), separated from the Windows build in `player/`.

## macOS-Specific Adaptations
- **Native Window Chrome**: Uses `TitleBarStyle::Overlay` with native left-side traffic lights, native rounded corners, Mission Control Spaces support, and dynamic traffic-light padding that collapses smoothly in macOS Fullscreen.
- **Native macOS App Menu Bar**: Registers `Cadence`, `Edit` (enabling `⌘C`/`⌘V`/`⌘X`/`⌘A`/`⌘Z` in WKWebView inputs), `Playback`, and `Window` menus plus `⌘,` Settings, `⌘K` Search, `⌘P` Command Palette, and `⌘Q` Quit.
- **Dock & Menu Bar Lifecycle**: Closing the window keeps music playing in the background; clicking the Dock icon reopens the window (`RunEvent::Reopen`), and the monochrome template menu-bar icon adapts automatically to Light and Dark Mode.
- **CoreAudio / WKWebView Playback**:
  - `Info.plist` enables `NSAllowsLocalNetworking` so WKWebView loads streams and artwork from the local loopback proxy (`http://127.0.0.1`).
  - YouTube adaptive selection prioritizes hardware-decoded `audio/mp4` (AAC) ahead of `audio/webm` (Opus).
  - Local proxy supports `HEAD` + `OPTIONS` CORS preflight on progressive streams, HLS playlists, and HLS segments.
  - Native Safari HLS fallback safely bypasses `MediaElementAudioSourceNode` only when MSE/`ManagedMediaSource` is unavailable.
- **Activity Monitor Memory Telemetry**: Uses Mach/BSD `proc_pidinfo(PROC_PIDTASKINFO)` and `proc_listchildpids` to report resident memory for Rust Core and WebKit helper processes (`WebContent`, `GPU`, `Networking`).

## Build Locally on macOS

Prerequisites: macOS 12+ (Monterey or newer), Xcode Command Line Tools (`xcode-select --install`), Node.js 20+, and Rust (`rustup`).

```bash
cd player-macos
chmod +x scripts/build-macos.sh

# Universal binary (Apple Silicon + Intel)
./scripts/build-macos.sh universal

# Or single-architecture for faster local builds
./scripts/build-macos.sh arm64
./scripts/build-macos.sh x64
```

Outputs are copied to:
- `player-macos/release/Cadence-1.2.3-macOS-Universal.dmg`
- `player-macos/release/Cadence.app`

### First Launch (Unsigned / Ad-Hoc Builds)
If built without an Apple Developer ID signing certificate, clear the quarantine attribute after dragging `Cadence.app` into `/Applications`:

```bash
xattr -cr /Applications/Cadence.app
```

### Optional Code Signing & Notarization
Export Apple Developer credentials before running `./scripts/build-macos.sh`:

```bash
export APPLE_SIGNING_IDENTITY="Developer ID Application: Your Name (TEAMID)"
export APPLE_ID="you@example.com"
export APPLE_PASSWORD="app-specific-password"
export APPLE_TEAM_ID="TEAMID"
```

## Build Automatically via GitHub Actions (No Mac Required)
Copy `.github/workflows/build-macos.yml` into your repository root `.github/workflows/` and trigger **Actions -> Build Cadence macOS (.dmg & .app)** to produce downloadable `Cadence-1.2.3-macOS-Universal.dmg` and `Cadence-1.2.3-macOS-App.zip` artifacts on `macos-14`.
