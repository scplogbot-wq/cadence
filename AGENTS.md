# Cadence Desktop (`player/`) — Agent Instructions

> **MANDATORY FIRST STEP:** Always read the Obsidian Knowledge Vault at [`../vault/00-Home.md`](../vault/00-Home.md) and [`../vault/01-Architecture/Invariants-And-Guardrails.md`](../vault/01-Architecture/Invariants-And-Guardrails.md) before modifying code in `player/`. Keep the vault updated after every meaningful change.

## Identity & Scope

- **Product:** Cadence Desktop for Windows (`v1.5.3`) — Tauri v2 + Rust + React 19 + TypeScript + WebGL2 + AlphaTab + Local HTTP Stream Proxy + Zero-Knowledge E2EE Cloud Sync + Sandboxed Plugin Ecosystem.
- **Platform Scope (ADR-0001):** Windows-only (`x86_64-pc-windows-gnu` / `x86_64-pc-windows-msvc`). Never re-add Android/macOS ports or legacy conditional branches.
- **Repo / Live Site / Discord:** `https://github.com/scplogbot-wq/cadence` · Vercel project `cadence` (`player/website/`) · `https://discord.gg/txJDMPeE4P`.

## Non-Negotiable Product & Performance Invariants

1. **WebView2 GPU Safety (`src-tauri/src/lib.rs` & `tauri.conf.json`):**
   - Windows MUST be created programmatically in `lib.rs` (`tauri.conf.json` `app.windows: []`) so hardened `WEBVIEW_ARGS_LEAN_GPU`, `SetAreDevToolsEnabled`, and `on_navigation(is_allowed_main_navigation)` apply.
   - NEVER add tile-starving or security-weakening Chromium flags (`--num-raster-threads=1`, `--gpu-program-cache-size-kb`, `--disable-gpu-vsync`, `msSmartScreenProtection`, `--disable-site-isolation-trials`, `--disable-client-side-phishing-detection`).
   - Strict CSP in `tauri.conf.json`: `script-src 'self'`, `object-src 'none'`, `frame-ancestors 'none'`, zero `'unsafe-eval'`.
2. **Compositor & Liquid Glass Rules (`src/styles/app.css`):**
   - NEVER reintroduce per-frame CSS paint mutations (`--mx`, `--my`, radial-gradient repaints) on `.app-shell`. Keep pointer glow purely on the compositor layer (`transform: translate3d(...)`).
   - Keep `blur(min(var(--frost), 24px))` GPU blur ceiling on translucent surfaces and `.glass-panel.glass-panel--solid` on opaque modals.
   - Keep single WebGL2 context (`ShaderEngine.ts`), `0fps` idle rest, 30fps Eco cap, and full `prefers-reduced-motion` / `prefers-reduced-transparency` respect.
3. **Zero Regressed Removals:**
   - Never re-add the removed Tesseract debug menu or Interstellar titlebar badge.
   - Preserve all 19 built-in themes (exact ID order), all 16 GLSL shaders, all 10 bundled marketplace plugins, and all 9 audio/radio providers.
4. **Low-RAM Build Rule:**
   - Always pass `-j 1` to Cargo commands: `cargo test --manifest-path src-tauri/Cargo.toml --lib -j 1` and `cargo build --manifest-path src-tauri/Cargo.toml --release -j 1`.

## Required Verification Suite (`cd player`)

```bash
npx tsc --noEmit
npm run build
npm run test:chords
npm run test:sheet
npm run test:dsp
npm run test:core
npm run test:props
node scripts/formal-verify.mjs
node scripts/security-audit.mjs
cargo test --manifest-path src-tauri/Cargo.toml --lib -j 1
```
