// Interactive Cadence 1.2 app-frame console (track selection, 1:1 pointer-captured EQ sliders, presets, SHA-256 copy)
const TRACKS = [
  { art: "DP", title: "Get Lucky", sub: "Daft Punk · YouTube Music · 256k Opus", dur: "04:08", lyric: "LRCLIB · 01:14" },
  { art: "TW", title: "Blinding Lights", sub: "The Weeknd · YouTube Music · 256k Opus", dur: "03:20", lyric: "LRCLIB · 00:52" },
  { art: "M8", title: "Midnight City", sub: "M83 · SoundCloud · HLS proxy", dur: "04:03", lyric: "LRCLIB · 01:08" },
  { art: "CP", title: "Yellow", sub: "Coldplay · YouTube Music · 256k Opus", dur: "04:26", lyric: "LRCLIB · 01:21" },
  { art: "HM", title: "Resonance", sub: "HOME · Audius · 320k HTTP 206", dur: "03:32", lyric: "Instrumental" },
  { art: "HZ", title: "Time", sub: "Hans Zimmer · YouTube Music · 256k Opus", dur: "04:35", lyric: "Instrumental" },
  { art: "DP", title: "Instant Crush", sub: "Daft Punk · SoundCloud · HLS proxy", dur: "05:37", lyric: "LRCLIB · 01:44" },
  { art: "AR", title: "Kesariya", sub: "Arijit Singh · JioSaavn · 320k AAC", dur: "04:28", lyric: "LRCLIB · 01:10" },
  { art: "TW", title: "Starboy", sub: "The Weeknd · YouTube Music · 256k Opus", dur: "03:50", lyric: "LRCLIB · 00:48" },
  { art: "CP", title: "Clocks", sub: "Coldplay · YouTube Music · 256k Opus", dur: "05:07", lyric: "LRCLIB · 01:36" },
];

const EQ_PRESETS = {
  "Studio Warm": [2.5, 2.0, 1.0, 0.5, 0.0, -0.5, 0.5, 1.5, 2.0, 1.5],
  "Deep Bass": [5.5, 4.5, 3.0, 1.2, 0.0, -0.5, 0.5, 1.5, 2.0, 2.0],
  "Vocal Air": [-1.5, -1.0, -0.5, 0.5, 2.0, 3.5, 3.5, 2.5, 1.5, 1.0],
  "Flat": [0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
};

function formatDb(db) {
  const rounded = Math.round(db * 2) / 2;
  if (rounded > 0) return `+${rounded.toFixed(1)}`;
  return rounded.toFixed(1);
}

function setBandVisual(bandEl, db) {
  const clamped = Math.max(-12, Math.min(12, db));
  const pct = ((clamped + 12) / 24) * 100;
  bandEl.dataset.db = clamped.toFixed(1);
  bandEl.style.setProperty("--pct", `${pct.toFixed(1)}%`);
  const out = bandEl.querySelector(".cad-band__db");
  const rail = bandEl.querySelector(".cad-band__rail");
  if (out) out.textContent = formatDb(clamped);
  if (rail) rail.setAttribute("aria-valuenow", clamped.toFixed(1));
}

function rubberband(overshoot, dim = 48, c = 0.55) {
  return (overshoot * dim * c) / (dim + c * Math.abs(overshoot));
}

function initDemoConsole() {
  const demo = document.getElementById("cadence-demo");
  if (!demo) return;

  const artEl = document.getElementById("demo-art");
  const titleEl = document.getElementById("demo-title");
  const subEl = document.getElementById("demo-sub");
  const durEl = document.getElementById("demo-dur");
  const lyricEl = document.getElementById("demo-lyric");

  const trackBtns = [...demo.querySelectorAll(".cad-track-btn")];
  trackBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      const idx = Number(btn.dataset.track);
      const t = TRACKS[idx];
      if (!t) return;
      trackBtns.forEach((b) => {
        const active = b === btn;
        b.classList.toggle("is-selected", active);
        b.setAttribute("aria-selected", String(active));
      });
      if (artEl) artEl.textContent = t.art;
      if (titleEl) titleEl.textContent = t.title;
      if (subEl) subEl.textContent = t.sub;
      if (durEl) durEl.textContent = t.dur;
      if (lyricEl) lyricEl.textContent = t.lyric;
    });
  });

  const worldBtns = [...demo.querySelectorAll(".cad-dot")];
  worldBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      demo.dataset.theme = btn.dataset.world || "ember";
      worldBtns.forEach((b) => {
        const on = b === btn;
        b.classList.toggle("is-on", on);
        b.setAttribute("aria-pressed", String(on));
      });
    });
  });

  const bands = [...demo.querySelectorAll(".cad-band")];
  const presetBtns = [...demo.querySelectorAll(".cad-preset")];

  const applyPreset = (name) => {
    const vals = EQ_PRESETS[name];
    if (!vals) return;
    bands.forEach((b, i) => setBandVisual(b, vals[i] ?? 0));
    presetBtns.forEach((p) => {
      const on = p.dataset.preset === name;
      p.classList.toggle("is-on", on);
      p.setAttribute("aria-pressed", String(on));
    });
  };

  applyPreset("Studio Warm");

  presetBtns.forEach((btn) => {
    btn.addEventListener("click", () => applyPreset(btn.dataset.preset));
  });

  bands.forEach((band) => {
    const rail = band.querySelector(".cad-band__rail");
    if (!rail) return;

    const updateFromClientY = (clientY, allowRubber = false) => {
      const rect = rail.getBoundingClientRect();
      let rel = (rect.bottom - clientY) / Math.max(rect.height, 1);
      if (allowRubber && (rel < 0 || rel > 1)) {
        const over = rel < 0 ? rel * rect.height : (rel - 1) * rect.height;
        const damped = rubberband(over, rect.height);
        rel = rel < 0 ? damped / rect.height : 1 + damped / rect.height;
      }
      const clampedRel = Math.max(0, Math.min(1, rel));
      const db = clampedRel * 24 - 12;
      setBandVisual(band, db);
      presetBtns.forEach((p) => {
        p.classList.remove("is-on");
        p.setAttribute("aria-pressed", "false");
      });
    };

    rail.addEventListener("pointerdown", (e) => {
      rail.setPointerCapture(e.pointerId);
      band.classList.add("is-dragging");
      updateFromClientY(e.clientY, true);
    });
    rail.addEventListener("pointermove", (e) => {
      if (!band.classList.contains("is-dragging")) return;
      updateFromClientY(e.clientY, true);
    });
    const endDrag = (e) => {
      if (!band.classList.contains("is-dragging")) return;
      band.classList.remove("is-dragging");
      updateFromClientY(e.clientY, false);
    };
    rail.addEventListener("pointerup", endDrag);
    rail.addEventListener("pointercancel", endDrag);

    rail.addEventListener("keydown", (e) => {
      const cur = parseFloat(band.dataset.db || "0");
      let next = cur;
      if (e.key === "ArrowUp" || e.key === "ArrowRight") next = cur + 1;
      else if (e.key === "ArrowDown" || e.key === "ArrowLeft") next = cur - 1;
      else if (e.key === "Home") next = -12;
      else if (e.key === "End") next = 12;
      else return;
      e.preventDefault();
      setBandVisual(band, next);
      presetBtns.forEach((p) => {
        p.classList.remove("is-on");
        p.setAttribute("aria-pressed", "false");
      });
    });
  });
}

function initShaCopy() {
  const btn = document.getElementById("copy-sha-btn");
  const code = document.getElementById("installer-sha");
  const status = document.getElementById("copy-sha-status");
  if (!btn || !code || !status) return;
  let timer = 0;
  btn.addEventListener("click", async () => {
    const hash = code.textContent.trim();
    try {
      await navigator.clipboard.writeText(hash);
      status.textContent = "SHA-256 checksum copied to clipboard.";
    } catch {
      status.textContent = "Select the checksum above and press Ctrl+C.";
    }
    window.clearTimeout(timer);
    timer = window.setTimeout(() => {
      status.textContent = "";
    }, 3500);
  });
}

if (window.location.hash === "#plugins") {
  window.location.replace("/marketplace");
}

initDemoConsole();
initShaCopy();

/* ------------------------------------------------------------------ Releases Hub */
const RELEASES_API = "https://api.github.com/repos/scplogbot-wq/cadence/releases?per_page=30";
const RELEASES_CACHE_KEY = "cadence_releases_cache_v13";
const RELEASES_CACHE_TTL_MS = 5 * 60 * 1000;
const LOCAL_ASSET_OVERRIDES = {
  "v1.5.1::Cadence-1.5.1-Setup.exe": "downloads/Cadence-1.5.1-Setup.exe",
};

const FALLBACK_RELEASES = [
  {
    tag_name: "v1.5.3",
    name: "Cadence v1.5.3",
    published_at: "2026-12-29T10:00:00Z",
    prerelease: false,
    html_url: "https://github.com/scplogbot-wq/cadence/releases/tag/v1.5.3",
    assets: [
      {
        name: "Cadence-1.5.3-Setup.exe",
        size: 9942940,
        browser_download_url: "https://github.com/scplogbot-wq/cadence/releases/download/v1.5.3/Cadence-1.5.3-Setup.exe",
      },
      {
        name: "cadence.exe",
        size: 13127168,
        browser_download_url: "https://github.com/scplogbot-wq/cadence/releases/download/v1.5.3/cadence.exe",
      },
    ],
    body: [
      "## Cadence v1.5.3 — 26 Full-Stack Bug Fixes, Instant Audio/Lyrics Sync, AV Remediation & -50.14% Codebase Overhaul",
      "",
      "### Streaming, Audio & Lyrics Sync Overhaul",
      "- **YouTube 3-Client InnerTube & Archive.org Cascade Fix:** Cycles `ANDROID` → `ANDROID_VR` → `IOS` InnerTube clients, prioritizes audio-only `adaptiveFormats` (Opus/M4A) ahead of progressive/HLS, and excludes slow Archive.org lookups from automatic non-Archive fallback cascades — eliminating false `No Archive.org stream match` errors.",
      "- **Instant Low-Latency Audio Startup:** Switches Web Audio to `latencyHint: \"interactive\"`, preloads audio (`preload=\"auto\"`), adds a 12s idle suspend grace window, enables `hls.js` `startFragPrefetch`, runs `ensureContextRunning()` concurrently, and pre-warms 96 KB stream heads on JioSaavn.",
      "- **Acoustic-Locked 60fps Lyrics & Notation Sync:** Compensates Web Audio output latency (`getOutputLatencySec()` / `getSyncedTime()`) across Fullscreen Stage, Queue View, and AlphaTab Sheet Music, upgrades Queue View lyrics to a 60fps `requestAnimationFrame` loop, caps embed interpolation drift to `0.25s`, and tightens LRCLIB duration matching to `2s` buckets.",
      "",
      "### Antivirus False-Positive Remediation & Security",
      "- **Trapmine `malicious.moderate.ml.score` Remediation:** Replaced `rundll32.exe` (`CREATE_NO_WINDOW`) URL opening with native `ShellExecuteW`, removed cross-process Win32 process enumeration/memory-trimmer hooks (`Process32FirstW`, `Process32NextW`, `SetProcessInformation`, cross-process `OpenProcess`), switched NSIS installer compression from `lzma` to `zlib`, and kept strict self-only working-set trimming + official `ICoreWebView2_19::SetMemoryUsageTargetLevel`.",
      "- **Zero-Plaintext Session Vault & SVG Sandbox:** Removed static RAM caching of plaintext session vaults, locked plugin SVG previews behind `Content-Security-Policy: default-src 'none'; sandbox`, and fixed pre-hydrate state overwrite & crossfade gain race bugs.",
      "",
      "### Performance & Architecture (-50.14% LOC, Zero Removed Features)",
      "- **11 Full-Stack Speedups:** Shared-read `RwLock<StreamRegistry>` + `Arc<ResolvedStream>` local proxy, zero-allocation Rust candidate scoring, isolated React root shell (`TitleBar`, `ToastHost`, `CommandPalette`), O(1) Profile Studio equality, dirty-checked WebGL2 uniforms, and zero AlphaTab SVG re-engrave storms.",
      "- **Half the Code, Same Full Feature Set:** Reduced `player/` from `51,065` to `25,463` LOC (`-50.14%`) while preserving all 19 themes, 16 WebGL2 shaders, 10 official plugins, 9 audio providers, 8/8 formal proofs, and 30/30 security checks.",
      "",
      "### Windows Checksums (SHA-256)",
      "- `Cadence-1.5.3-Setup.exe` (`9,942,940` bytes · `9.48 MiB`): `D7C077334442AE8880E8C72E8A68EF9788D432543307BA4828B823EBAA40E374`",
      "- `cadence.exe` (`13,127,168` bytes · `12.52 MiB`): `02A85A6AD6EEFFB6F6126C588982C900CD1DBB548121EEC18F73028C0A50E170`",
    ].join("\n"),
  },
  {
    tag_name: "v1.5.2",
    name: "Cadence v1.5.2",
    published_at: "",
    prerelease: false,
    html_url: "https://github.com/scplogbot-wq/cadence/releases/tag/v1.5.2",
    assets: [
      {
        name: "Cadence-1.5.2-Setup.exe",
        size: 7801979,
        browser_download_url: "https://github.com/scplogbot-wq/cadence/releases/download/v1.5.2/Cadence-1.5.2-Setup.exe",
      },
      {
        name: "cadence.exe",
        size: 13004800,
        browser_download_url: "https://github.com/scplogbot-wq/cadence/releases/download/v1.5.2/cadence.exe",
      },
    ],
    body: [
      "Cadence v1.5.2 Windows release.",
      "",
      "### Windows Checksums (SHA-256)",
      "- `Cadence-1.5.2-Setup.exe` (`7,801,979` bytes): `C0D618AC7D164171FC10AC2AB1A522857CE0D35DA86A55880767F875552093A0`",
      "- `cadence.exe` (`13,004,800` bytes): `C6AA2E20540989AF0B4BEC41C3306757A38C0E8A4CC12FEFE45D052E9CB0DAA1`",
    ].join("\n"),
  },
  {
    tag_name: "v1.5.1",
    name: "Cadence v1.5.1",
    published_at: "2026-12-16T00:25:00Z",
    prerelease: false,
    html_url: "https://github.com/scplogbot-wq/cadence/releases/tag/v1.5.1",
    assets: [
      {
        name: "Cadence-1.5.1-Setup.exe",
        size: 7774795,
        browser_download_url: "https://github.com/scplogbot-wq/cadence/releases/download/v1.5.1/Cadence-1.5.1-Setup.exe",
      },
      {
        name: "cadence.exe",
        size: 12923392,
        browser_download_url: "https://github.com/scplogbot-wq/cadence/releases/download/v1.5.1/cadence.exe",
      },
    ],
    body: [
      "## Cadence v1.5.1 (UI Precision & Layout Polish Hotfix — 16 UI Fixes)",
      "",
      "### Sidebar & Profile Studio Layout Fixes",
      "- **Sidebar Identity Card Overlap Fixed:** Switched `.profile-meta`, `.profile-meta__name`, and `.profile-meta__sub` to vertical flex/block layout with strict ellipsis and balanced padding (`5px 6px 5px 5px`) so signed-in handles and sync status never overlap the shield icon or clip the status dot.",
      "- **Profile Studio Visuals & Contrast:** Fixed inline-span collisions on pinned playlists and anthem/playlist pickers, wired `.profile-live-dot--on` so the green live dot animates during playback, styled frosted banner status badges & `.panel-title`, enabled translucent WebGL2 shader profile banners, added automatic WCAG contrast ink (`--profile-accent-ink`) for custom accents, and aligned concentric hexagon avatar frames & shape-matched hero wrappers.",
      "",
      "### Motion, Focus & App-Wide Craft",
      "- **Segmented Tabs & Disclosures:** Eliminated mount fly-in and dynamic-count pill drift on `CadenceSegmentedTabs`, and added `inert` to collapsed `CadenceDisclosure` panels so keyboard Tab never enters hidden controls.",
      "- **Account Modal, Grid Cards & Light Theme:** Removed double-padded disclosures inside Account Modal, aligned 50/50 segmented tabs, styled the full-width Profile CTA, restored colored sync status dots, eliminated every remaining inline-`<span>` ellipsis bug across the app, stretched accessible `<button class=\"media-card\">` tiles evenly, and added light-polarity borders across new surfaces.",
      "",
      "### Windows Checksums (SHA-256)",
      "- `Cadence-1.5.1-Setup.exe` (`7,774,795` bytes · `7.41 MiB`): `BE6D68263D15A6FBB999A1283783A58F70759944FB9800EBA812FFB4E2DC1AFF`",
      "- `cadence.exe` (`12,923,392` bytes · `12.32 MiB`): `1EE20A2508599052DF08704DDB3927CE073013FBC504852BC73D0E5308B049D0`",
    ].join("\n"),
  },
  {
    tag_name: "v1.5.0",
    name: "Cadence v1.5.0",
    published_at: "2026-12-16T00:00:00Z",
    prerelease: false,
    html_url: "https://github.com/scplogbot-wq/cadence/releases/tag/v1.5.0",
    assets: [
      {
        name: "Cadence-1.5.0-Setup.exe",
        size: 7774201,
        browser_download_url: "https://github.com/scplogbot-wq/cadence/releases/download/v1.5.0/Cadence-1.5.0-Setup.exe",
      },
      {
        name: "cadence.exe",
        size: 12922880,
        browser_download_url: "https://github.com/scplogbot-wq/cadence/releases/download/v1.5.0/cadence.exe",
      },
    ],
    body: [
      "## Cadence v1.5.0 (140 Bug Fixes, Emil Motion System, UI Polish & Free Signed-In Profile Studio)",
      "",
      "### Vocal Matching & Lyrics Sync Overhaul",
      "- **4-Layer Studio Vocal & Sync Fix (e.g. BTS *SWIM*):** Hardened candidate scoring & YouTube search relevance so official ATV/studio vocal tracks always beat Instrumental, Off Vocal, MR, Karaoke, Piano Cover, and Slowed+Reverb uploads.",
      "- **Strict LRCLIB Filtering & Auto-Resync:** Skips `instrumental: true` entries and duration-drifted matches for vocal tracks, automatically re-syncs lyrics when actual decoded playback duration diverges from metadata, supports LRC `[offset:±ms]` & `[mm:ss:xx]` timestamps, and expands sync offset controls to `±30s` with fine/coarse steppers.",
      "",
      "### 140 Verified Bug Fixes Across Rust, Audio, Plugins, Sync & Frontend",
      "- **Backend, Proxy, Vault & Plugins:** Resolved bugs across all audio providers, HTTP 206 stream proxy, chord/sheet converters, encrypted Argon2id + AES-256-GCM Session Vault & CRDT sync, plugin ZIP/SSRF/audio-tag parsing (MP3 ID3v2/Xing, WAV LIST/INFO, M4A, OGG/Opus), and Vercel/Cloudflare Edge sync-server lockout & proxy trust.",
      "- **Frontend Reliability:** Fixed functional favorite/playlist state updates, added a multi-playlist target picker modal, synced default shaders on theme cycling, isolated modal keyboard shortcuts, added `ArtworkImg` proxy fallback, calibrated Eco-mode shader frame targets, fixed `pointerId` drag tracking, mute-from-zero restore, and `prefers-reduced-motion` switch state.",
      "",
      "### Emil Kowalski Motion System & Clean UI Polish",
      "- **Fluid, Interruptible Motion:** Added symmetric `usePresence` enter/exit transitions on modals, popovers, selects, and toasts, sliding `CadenceSegmentedTabs`, grid-row `CadenceDisclosure` accordions, hover/visibility-pausing top-edge `ToastHost`, GPU-only `scaleY` scrub/slider rails, Play/Pause blur crossfade, favorite heart pop, and instant `0ms` Command Palette.",
      "",
      "### Free Signed-In Profile Studio (End-to-End Encrypted Sync)",
      "- **Customize Everything When Signed In:** Built a live-preview `ProfileView` Studio & sidebar identity card supporting compressed photo/emoji/gradient/initials avatars, 4 shapes, 5 frames, cover banner upload + focal-Y slider + WCAG AA scrim, custom accent with live contrast readout, 4 card styles, badges, genres, playable Signature Anthem, pinned playlists, and verified `https://` links — synced automatically inside your Argon2id + AES-256-GCM CRDT vault (Guest Mode displays a clean locked preview).",
      "",
      "### Windows Checksums (SHA-256)",
      "- `Cadence-1.5.0-Setup.exe` (`7,774,201` bytes · `7.41 MiB`): `00950ACBB8E27B95ECCCBCE667377D570683A08050574D8F019788E94712A7DF`",
      "- `cadence.exe` (`12,922,880` bytes · `12.32 MiB`): `873C7A69127B6524F33013721DF16EE2DDE63D567C5CB4373C894BD2C2A9622F`",
    ].join("\n"),
  },
  {
    tag_name: "v1.4.0",
    name: "Cadence v1.4.0",
    published_at: "2026-12-15T13:45:00Z",
    prerelease: false,
    html_url: "https://github.com/scplogbot-wq/cadence/releases/tag/v1.4.0",
    assets: [
      {
        name: "Cadence-1.4.0-Setup.exe",
        size: 7691953,
        browser_download_url: "https://github.com/scplogbot-wq/cadence/releases/download/v1.4.0/Cadence-1.4.0-Setup.exe",
      },
      {
        name: "cadence.exe",
        size: 12686848,
        browser_download_url: "https://github.com/scplogbot-wq/cadence/releases/download/v1.4.0/cadence.exe",
      },
    ],
    body: [
      "## Cadence v1.4.0 (Transparent Shader Stage, Sheet Engine Fix & Interaction Craft)",
      "",
      "### Transparent Fullscreen Stage & Live WebGL2 Shaders",
      "- **True Transparent Stage Backdrop:** Removed opaque dark scrims and the `prefers-reduced-transparency` `.stage-overlay` override so all 16 live WebGL2 shaders (such as *Silk Folds* and *Liquid Glass*) flow smoothly behind playing lyrics, chords, and sheet music.",
      "- **Shader-First Ambience & Optical Readability:** Defaulted Fullscreen Stage Ambience to `Shader` (persisted via `cadence.stage.backdrop.v1`), added soft adaptive text shadows (`--stage-text-shadow`) for effortless legibility on bright themes, and focused the stage container rather than the Library button so idle/Zen auto-fade works immediately.",
      "",
      "### Sheet Music & Tabs Engine Hardening",
      "- **Fixed AlphaTab `staves` Crash:** Resolved `Cannot read properties of undefined (reading 'staves')` in `@coderline/alphatab` 1.9.0 via pre-render `normalizeScoreStaves()` and `resolveSafeStaveProfile()` — clamping track indices strictly in-bounds, enabling standard + tab rendering on stringed instruments, and gracefully falling back to Standard Notation with a calm info pill when opening non-stringed parts in Tabs/Both mode.",
      "- **Track-Switch Score Lifecycle:** Kept the AlphaTab DOM container mounted continuously across track switches (fixing detached-DOM blank scores) and cleared stale `sheetData` immediately on track transitions in `TrackNotationController`.",
      "",
      "### App-Wide UI, Motion & Accessibility Polish",
      "- **Interruptible Motion & Tactile Craft:** Converted popovers, drawers, modals, and toasts to `@starting-style` CSS transitions with calibrated `--ease-out` / `--ease-drawer` curves, added anchor-aware `transform-origin` to `CadenceSelect` and `ChordDiagramPopover`, made `CommandPalette` open instantaneously (`0ms`), added `:active` press scale across buttons/tabs/rows, and gated decorative hover motion behind `@media (hover: hover) and (pointer: fine)`.",
      "- **Focus Traps, Inline Confirmations & Contrast Calibration:** Added `useDialogFocus` modal Tab-trapping & opener focus restoration across all dialogs, two-step inline confirmation (`useConfirmAction`) for destructive actions, calibrated polarity contrast tokens across all 20 theme worlds, and headless AlphaTab SVG regression tests.",
      "",
      "### Windows Checksums (SHA-256)",
      "- `Cadence-1.4.0-Setup.exe` (`7,691,953` bytes · `7.34 MiB`): `FE3DC9EFC06E09BE42CE11E42452BC056ABF6B60B56DB341093E4CA2F17CF8AD`",
      "- `cadence.exe` (`12,686,848` bytes · `12.10 MiB`): `9BC3E42E95443A52649556A297F085869B6889DCE4F6E90263110F8BC3491BAD`",
    ].join("\n"),
  },
  {
    tag_name: "v1.3.7.1",
    name: "Cadence v1.3.7.1",
    published_at: "2026-12-15T09:15:00Z",
    prerelease: false,
    html_url: "https://github.com/scplogbot-wq/cadence/releases/tag/v1.3.7.1",
    assets: [
      {
        name: "Cadence-1.3.7.1-Setup.exe",
        size: 7686036,
        browser_download_url: "https://github.com/scplogbot-wq/cadence/releases/download/v1.3.7.1/Cadence-1.3.7.1-Setup.exe",
      },
      {
        name: "cadence.exe",
        size: 12681728,
        browser_download_url: "https://github.com/scplogbot-wq/cadence/releases/download/v1.3.7.1/cadence.exe",
      },
    ],
    body: [
      "## Cadence v1.3.7.1 (Deep Architecture Consolidation, Session Vault & Headless Core)",
      "",
      "### Deep Session Vault & Encrypted Sync Reliability",
      "- **Deep `SessionVault` Over `VaultSyncPort`:** Absorbed boot hydration, `save_state` epoch/seq/`expected_signed_in` guards, auth-transition locking, and `DevicePrefs` preservation into one deep Rust module (`src-tauri/src/session_vault.rs`) with in-process two-device conflict tests.",
      "- **Notation Sync Hash Fix:** Fixed `PortableProfileV1::content_hash()` so changes to `notation_mode` and `sheet_zoom` are hashed and synced reliably across devices.",
      "",
      "### Unified Rust Runtime Caches & Single-Flight Coalescing",
      "- **Zero Global `LazyLock` Caches:** Replaced 5 process-global caches/flight guards with runtime-owned `RuntimeCaches` (`cache.rs`) featuring bounded LRU eviction, 2-round leader-failure handoff (no thundering herd), and unified `purge_all()`, plus shared `http_util.rs` and `text_util.rs` helpers.",
      "",
      "### Headless Frontend Controllers & Bug Fixes",
      "- **Framework-Free Core (`src/core/`):** Extracted `TrackNotationController`, `PlaybackQueueController`, and `StateSyncController` out of `App.tsx` (-728 lines) over a typed `HostTransport` seam with Node unit tests (`npm run test:core`), and removed 12 redundant pass-through plugin callbacks in `PluginsView`.",
      "- **Memory Leak & Failover Fixes:** Unified lyrics, chords, and sheet music cache purging under `TrackNotationController.purge()` (closing the idle `sheetCache` leak) and aligned `PlaybackQueueController` with canonical provider failover order (fixing Jamendo drift).",
      "",
      "### Single-Sourced Vercel Edge APIs & Windows-Only Consolidation",
      "- **Shared Edge Plumbing:** Centralized CORS/security headers, streaming body caps, distributed+local rate limiting, and Upstash REST access in `website/api/_shared/{edge,upstash}.ts`, deleted duplicate `sync-server/src/core.ts`, moved `/v1/health` & 503 readiness gates into canonical `website/api/sync/_core.ts`, and added a 4-adapter `SyncStorage` contract suite (Memory, FileBacked, Cloudflare KV, Upstash).",
      "- **Windows-Only Repo Consolidation:** Retired stale macOS/Android ports (ADR `0001-windows-only-player.md`), consolidated `sync-server/`, `marketplace-plugins/`, and scripts into `main`, and verified 30/30 security audit checks.",
      "",
      "### Windows Checksums (SHA-256)",
      "- `Cadence-1.3.7.1-Setup.exe` (`7,686,036` bytes · `7.33 MiB`): `E2706582F00937BD8B8D6493F7216C244FC87EDC3628FBF9F04AD4C389FA9367`",
      "- `cadence.exe` (`12,681,728` bytes · `12.09 MiB`): `98A92E3DB882662C326074E698B8A022A5968816D0DD5F6A544C9BCF00F7132C`",
    ].join("\n"),
  },
  {
    tag_name: "v1.3.7",
    name: "Cadence v1.3.7",
    published_at: "2026-12-15T07:55:00Z",
    prerelease: false,
    html_url: "https://github.com/scplogbot-wq/cadence/releases/tag/v1.3.7",
    assets: [
      {
        name: "Cadence-1.3.7-Setup.exe",
        size: 7687959,
        browser_download_url: "https://github.com/scplogbot-wq/cadence/releases/download/v1.3.7/Cadence-1.3.7-Setup.exe",
      },
      {
        name: "cadence.exe",
        size: 12693504,
        browser_download_url: "https://github.com/scplogbot-wq/cadence/releases/download/v1.3.7/cadence.exe",
      },
    ],
    body: [
      "## Cadence v1.3.7 (Engraved Sheet Music, Tabs ↔ Sheet Toggle, Live 1v1 Chess & Full-Stack Turbo)",
      "",
      "### Full-Stack Performance Optimization Pass",
      "- **Native & Runtime Turbo:** Switched Rust release profile to `opt-level = 3`, `lto = \"fat\"`, `codegen-units = 1`; tuned WebView2 V8 JIT (removed `--optimize-for-size`, raised nursery 4 → 16 MiB, restored GPU shader disk cache & OOP canvas rasterization); parallelized startup warmup, local/remote search, SoundCloud HLS hydration, Radio-Browser mirror racing, YouTube tail probes/metadata, JioSaavn bitrate probes, and chords/lyrics fallback lookup.",
      "- **Zero-Stall Caching & GPU Shaders:** Incremental mtime-indexed Local Music Library scanner, sharded gzipped `sheet_cache` with `spawn_blocking` MusicXML serialization, 60s TTL DNS validation cache with post-connect public-IP guards, single-flight coalesced 64-entry Artwork/Lyrics/Chords caches, zero-rerender AlphaTab playback cursor + analytical WebGL2 shader gradients, and O(1) zero-allocation Edge sync vault validation.",
      "",
      "### Engraved SMuFL Sheet Music & Instant Tabs Switching",
      "- **Lazy SMuFL Bravura Engraving (`@coderline/alphatab`):** Switch seamlessly between **Chords**, **Guitar/Bass Tabs**, **Sheet Music (Grand Staff)**, and **Score + Tab** inside Fullscreen Stage (`B`) and Queue, with Paper/Ink surfaces, part selector, transposition, zoom, live playback measure cursor, click-measure seek, and MusicXML export.",
      "- **Verified Multi-Tier Open Sources & Converters:** Parallel Rust probes across **BitMidi**, **Mutopia Project**, **TheSession.org**, and **Ultimate Guitar Guitar/Bass Tabs**, plus pure-Rust deterministic MIDI/ABC/ASCII-Tab → MusicXML 4.0 converters, honest chord lead-sheet fallback, and native local `.musicxml`/`.mxl`/`.gp3`–`.gp8`/`.mid`/`.abc` loading.",
      "",
      "### Live 1v1 Multiplayer Chess & All 10 Official Plugins Upgraded",
      "- **Cadence Chess v3.0.0 (`/api/chess/v1/*`):** Real-time 1v1 Quick Match (`1+0`, `3+2`, `5+0`, `10+0`) and Private 6-char invite rooms backed by a Vercel Edge + Upstash Redis server-authoritative FIDE engine & clock validator, with premoves, draw/takeback/rematch handshakes, preset quick chat, and automatic session reconnect.",
      "- **All 10 Official Plugins Upgraded & Re-Bundled:** Pure-Rust ID3v2/FLAC/WAV tag & duration reading in Local Library, YouTube speed/chapters/shortcuts, Hi-Fi VU visibility auto-pause + peak LEDs, Flappy Daily Seeded Run, Vinyl beat RPM & prestige milestones, Navidrome transcoding/search prefixes, UI Studio wallpaper strip & CSS linter, Shader Atelier polish, and 2 new Studio EQ curves.",
      "",
      "### 26 Verified Bug Fixes, Audit & Liquid Glass UI Craft",
      "- **App & Engine Fixes:** Isolated 1 Hz sleep timer store, unified DSP bounds & pop-free crossfades, zero-race FFT frame sharing, offline-resilient search (`Promise.allSettled`), Safe Mode radius cleanup, active-queue removal continuity, interactive permission switches on plugin import, Windows GNU `windres` short-path build fix, and refined Apple Liquid Glass visual polish.",
      "",
      "### Windows Checksums (SHA-256)",
      "- `Cadence-1.3.7-Setup.exe` (`7,687,959` bytes · `7.33 MiB`): `332F3128577C7FEE906AF35796291CC293B94E097E359EEB945E869254E927D3`",
      "- `cadence.exe` (`12,693,504` bytes · `12.11 MiB`): `A84651CDB1347B6D9D22D61304459831EAD142D8E53CBF92FC9A645DC62CE63C`",
    ].join("\n"),
  },
  {
    tag_name: "v1.3.6",
    name: "Cadence v1.3.6",
    published_at: "2026-12-14T09:30:00Z",
    prerelease: false,
    html_url: "https://github.com/scplogbot-wq/cadence/releases/tag/v1.3.6",
    assets: [
      {
        name: "Cadence-1.3.6-Setup.exe",
        size: 6020429,
        browser_download_url: "https://github.com/scplogbot-wq/cadence/releases/download/v1.3.6/Cadence-1.3.6-Setup.exe",
      },
      {
        name: "cadence.exe",
        size: 9348608,
        browser_download_url: "https://github.com/scplogbot-wq/cadence/releases/download/v1.3.6/cadence.exe",
      },
    ],
    body: [
      "## Cadence v1.3.6 (Plugin Ecosystem v2, Live UI Customization & Real-Life Assets)",
      "",
      "### Full UI Editing, Free Customization & Chrome Widgets",
      "- **UI Customization Engine (`ui:customize` & `ui:widget`):** Plugins and users can now reshape Cadence's layout (sidebar position/mode/width, floating/attached/minimal dock & titlebar, card radii, content max-width), typography, architectural wallpapers, sandboxed chrome widgets, and sanitized custom CSS (strips `@import`, remote URLs, and script vectors while protecting window controls and `Ctrl+Shift+0` Safe Mode recovery).",
      "- **UI Studio — Live Customizer (`cadence.ui-studio`):** New flagship visual studio for live layout, typography, bundled CC0 architectural wallpapers or local image uploads, live CSS editing with recipes, skin layering, and standalone `.cadence-plugin` skin exporting.",
      "- **Hi-Fi Studio Console (`cadence.hifi-console-skin`):** New machined brushed-aluminum & anodized-graphite hardware skin paired with a live dual-needle ballistic **Analog VU Meter** transport dock widget.",
      "",
      "### Instant Offline-First Plugins & Real-Life Assets Across All 10 Official Plugins",
      "- **Zero-Lag Loading & Bug Fixes:** Re-enabled the plugin system (`PLUGINS_ENABLED = true`), fixed the broken `/plugin-app/_bridge.js` 404 bridge path across all interactive apps, pre-bundled all 10 SHA-256-verified official plugins inside the Windows installer for instant `<50 ms` offline installs, added LRU keep-alive stage pooling with `visibility` auto-pause, ETag asset caching, native Windows folder browsing, and live Navidrome/Subsonic `Test Connection`.",
      "- **Overhauled Games & Utilities:** Upgraded **Vinyl Clicker** (walnut/aluminum turntable with live playing Cadence album art on the vinyl center label, articulated chrome tonearm cutout, needle-drop & crackle foley), **Flappy Bird** (4 real CC0 sky panoramas, brushed titanium/brass pipes, 3-frame bird cutout, acoustic foley), **Cadence Chess** (Poly Haven walnut/slate/marble boards, tournament Staunton SVGs, Lichess wooden foley), **YouTube Player**, **Shader & Theme Atelier** (`Velvet Atelier Glass` skin), **Studio EQ Pack**, **Local Library**, and **Subsonic/Navidrome**.",
      "",
      "### Windows Checksums (SHA-256)",
      "- `Cadence-1.3.6-Setup.exe` (`6,020,429` bytes · `5.74 MiB`): `D7C0322B99FE85489827B61A1A5714E56DDC5A26924915823CB45AB4C31E160D`",
      "- `cadence.exe` (`9,348,608` bytes · `8.92 MiB`): `B435E5EF89D5B49A3D2DD87F18AED076DA4FEAD434B710A55D58AC7E7F742586`",
    ].join("\n"),
  },
  {
    tag_name: "v1.3.5",
    name: "Cadence v1.3.5",
    published_at: "2026-12-14T04:04:00Z",
    prerelease: false,
    html_url: "https://github.com/scplogbot-wq/cadence/releases/tag/v1.3.5",
    assets: [
      {
        name: "Cadence-1.3.5-Setup.exe",
        size: 4696601,
        browser_download_url: "https://github.com/scplogbot-wq/cadence/releases/download/v1.3.5/Cadence-1.3.5-Setup.exe",
      },
      {
        name: "cadence.exe",
        size: 9093632,
        browser_download_url: "https://github.com/scplogbot-wq/cadence/releases/download/v1.3.5/cadence.exe",
      },
    ],
    body: [
      "## Cadence v1.3.5 (Full-Stack Security, Stability & Concurrency Audit Release)",
      "",
      "### 76 Verified Audit Fixes Across Rust, WebGL2, Web Audio & React UI",
      "- **Rust Backend, Proxy & Sync Hardening:** Added an async auth-transition lock preventing concurrent login/logout races, eliminated WebView2 suspend/resume state races via an explicit atomic state machine, raised V8 heap limits while restoring full Chromium renderer isolation, hardened SSRF/proxy header validation & error sanitization, fixed HTTP Range/HLS proxy edge cases, and tightened DPAPI/Argon2id/atomic file persistence.",
      "- **Web Audio DSP & Playback Reliability:** Eliminated overlapping HLS/audio teardown races, fixed preamp/headroom gain transitions and compressor stability, hardened seek/queue transition cancellation, and prevented stale async track/lyrics/chords callbacks from overwriting active playback state.",
      "- **WebGL2 Shader Engine & UI Polish:** Hardened all 16 GLSL ES 3.00 shaders against division-by-zero/NaN artifacts, improved WebGL context loss/restore recovery and idle frame gating, and fixed React state leaks, keyboard focus traps, virtual/list edge cases, and theme/CSS contrast glitches.",
      "",
      "### Temporary Plugin System Pause",
      "- **Plugins Temporarily Disabled:** Disabled the Plugin Manager, Marketplace UI, worker sandbox boot, and backend plugin routes behind a single reversible flag (`PLUGINS_ENABLED = false`) while the plugin runtime undergoes stabilization.",
      "",
      "### Windows Checksums (SHA-256)",
      "- `Cadence-1.3.5-Setup.exe` (`4,696,601` bytes · `4.48 MiB`): `C7A178F3335C4D37618057ED72F20B06B7AC6362D113474EE1C1D82B24A95EA9`",
      "- `cadence.exe` (`9,093,632` bytes · `8.67 MiB`): `416F75203C17FE363ADD163D4D5ADE9B747488C1EDF51366C865490A946DD4A4`",
    ].join("\n"),
  },
  {
    tag_name: "v1.3.4",
    name: "Cadence v1.3.4",
    published_at: "2026-12-14T00:35:00Z",
    prerelease: false,
    html_url: "https://github.com/scplogbot-wq/cadence/releases/tag/v1.3.4",
    assets: [
      {
        name: "Cadence-1.3.4-Setup.exe",
        size: 4679421,
        browser_download_url: "https://github.com/scplogbot-wq/cadence/releases/download/v1.3.4/Cadence-1.3.4-Setup.exe",
      },
      {
        name: "cadence.exe",
        size: 9042432,
        browser_download_url: "https://github.com/scplogbot-wq/cadence/releases/download/v1.3.4/cadence.exe",
      },
    ],
    body: [
      "## Cadence v1.3.4 (Performance, Lean Architecture & Formal Verification Release)",
      "",
      "### Speedups & Leaner Architecture",
      "- **52.5% Leaner Windows Codebase:** Consolidated the Windows Rust, React/TypeScript, CSS, and GLSL production codebase from `50,147` to `23,840` lines (`-26,307` lines) while preserving 100% of features, all 55 Tauri commands, 19 exact themes, and 16 WebGL2 shaders.",
      "- **Rust `opt-level = 3` + ThinLTO Hot-Path Speedups:** Eliminated redundant NTFS stat/DPAPI work on no-op state saves (`363.6x` faster), replaced 13-pass candidate penalty scans with a single-pass scanner (`56.0x`), compacted stack-buffered SHA-256 sync hashing (`62.1x`), and accelerated lyrics (`43.2x`), chords (`38.5x`), and WASAPI FFT (`28.6x`).",
      "- **Frontend Speedups:** Eliminated chord symbol regex catastrophic backtracking (`>4,040x` faster on adversarial input), accelerated chord-to-lyric alignment (`5.8x`), `O(1)` theme lookup (`5.0x`), and LRC parsing (`1.8x`), plus fixed `fetchChordsCached` skipping `forceRefresh` during in-flight requests.",
      "",
      "### Shrinking Property Tests, 12 Formal Proofs & 42 Resolved Counterexamples",
      "- **Deterministic Property Testing & Verification:** Added shrinking property tests in Rust (`prop_tests.rs`) and TypeScript (`npm run test:props`), plus an automated cross-layer formal verifier (`npm run verify:formal`) proving 12 invariants including CRDT join-semilattice commutativity/associativity/idempotence, RFC 6890/6666/NAT64/6to4/Teredo SSRF CIDR lattice, RFC 9110 `Content-Range`, analytical Lyapunov spring stability, Z_12 chord transposition group, ukulele chord-tone membership, and IPC/CSP/CSS parity.",
      "- **42 Edge-Case Fixes:** Fixed CRDT equal-timestamp tie-breaking, RFC 6666/5180/NAT64/6to4/Class-E/trailing-dot SSRF edge cases, embedded URL credentials in stream & chord URLs, disk-load CRLF secret sanitization, Windows reserved filename space tricks (`CON .txt`), YouTube/Spotify/Deezer host-boundary matching, strict `MM:SS` duration bounds, Unicode whitespace collapsing in `clean_title`, single-pass HTML entity decoding, `M`/`m` chord quality case sensitivity, and flat-EQ preamp rounding continuity.",
      "",
      "### Windows Checksums (SHA-256)",
      "- `Cadence-1.3.4-Setup.exe` (`4,679,421` bytes · `4.46 MiB`): `E30DA4469E31CDE982657EE588F1E8D8D26BADB4768659AC4D6046DD5B2BD8B2`",
      "- `cadence.exe` (`9,042,432` bytes · `8.62 MiB`): `CFC99A68432F8D592B37AB6AD45564856BD2FC67A8D1666C6A0A6B02A7AF7844`",
    ].join("\n"),
  },
  {
    tag_name: "v1.3.3",
    name: "Cadence v1.3.3",
    published_at: "2026-12-13T07:57:32Z",
    prerelease: false,
    html_url: "https://github.com/scplogbot-wq/cadence/releases/tag/v1.3.3",
    assets: [
      {
        name: "Cadence-1.3.3-Setup.exe",
        size: 4682926,
        browser_download_url: "https://github.com/scplogbot-wq/cadence/releases/download/v1.3.3/Cadence-1.3.3-Setup.exe",
      },
      {
        name: "cadence.exe",
        size: 9092608,
        browser_download_url: "https://github.com/scplogbot-wq/cadence/releases/download/v1.3.3/cadence.exe",
      },
    ],
    body: [
      "## Cadence v1.3.3 (Security Hardening Release)",
      "",
      "### Desktop Player & WebView2 Security",
      "- **Strict CSP & Release Lockdown:** Enabled non-null Tauri CSP (`script-src 'self'`, zero `'unsafe-eval'`), locked down WebView2 DevTools, status bar, context menu, and accelerator keys in release builds, restricted main/auth window navigation to trusted origins, and restored SmartScreen and Chromium site isolation.",
      "- **Authenticated Local Proxy & SSRF Defense:** Mounted loopback proxy routes under a per-launch 128-bit `OsRng` session secret with random 128-bit stream tokens, strict Origin CORS (zero wildcard `*` and zero Private Network Access headers), DNS + redirect-hop public-IP validation, and raster-only artwork proxying (rejects SVG/HTML).",
      "- **Stronger Auth, DPAPI Secrets & Input Sanitization:** Upgraded Argon2id vault derivation to 48 MiB with a 10-character non-trivial password policy, zeroized decrypted secret buffers, encrypted SoundCloud/Jamendo client IDs and secret plugin settings via Windows DPAPI, and sanitized all forms and IPC inputs.",
      "",
      "### Plugin Sandbox & Official Plugins (`v1.0.1`)",
      "- **Zero-Default Permissions & Package Integrity:** Local `.cadence-plugin` packages and developer folders are inspected before showing consent prompts, empty approvals grant zero permissions, ZIP extraction verifies CRC32 integrity and blocks Windows reserved names/symlinks, and worker sandboxes remove `new Function` and lock down worker/network globals before loading plugin code.",
      "- **Hardened Official Plugins:** Removed all `innerHTML` sinks in `cadence.youtube-player` (`v1.0.1`) and migrated `cadence.subsonic-navidrome` (`v1.0.1`) from plaintext passwords to Subsonic 1.16.1 salted MD5 token auth.",
      "",
      "### Website & Edge API Security (`/api/sync` & `/api/marketplace`)",
      "- **Headers, CSP & XSS Fixes:** Deployed strict `vercel.json` CSP, HSTS, `X-Frame-Options`, `X-Content-Type-Options`, and `Permissions-Policy`, extracted inline scripts, eliminated DOM/SVG XSS sinks, and pinned GitHub release URLs.",
      "- **Auth, Lockouts & Distributed Rate Limiting:** Enforced `>= 32`-char `SYNC_PEPPER` and `MARKETPLACE_ADMIN_TOKEN` (fail-closed `503`), upgraded sync auth to HMAC-peppered v2 hashes with transparent v1 migration, added distributed Redis rate limits, account/admin lockouts, disabled CORS on admin routes, and converted multi-key Redis mutations to atomic Lua scripts.",
      "",
      "### Windows Checksums (SHA-256)",
      "- `Cadence-1.3.3-Setup.exe` (`4,682,926` bytes · `4.47 MiB`): `EB5F0FADE70F82D433E9C66B1A40A8345EA8CC52331DE6A598D68F6E764D14DD`",
      "- `cadence.exe` (`9,092,608` bytes · `8.67 MiB`): `D360D70C0D1C1A3DD43FC0359A75C0C5B97442F810347433E9090845D86BA375`",
    ].join("\n"),
  },
  {
    tag_name: "v1.3.2",
    name: "Cadence v1.3.2",
    published_at: "2026-12-13T05:46:21Z",
    prerelease: false,
    html_url: "https://github.com/scplogbot-wq/cadence/releases/tag/v1.3.2",
    assets: [
      {
        name: "Cadence-1.3.2-Setup.exe",
        size: 4659695,
        browser_download_url: "https://github.com/scplogbot-wq/cadence/releases/download/v1.3.2/Cadence-1.3.2-Setup.exe",
      },
      {
        name: "cadence.exe",
        size: 8996352,
        browser_download_url: "https://github.com/scplogbot-wq/cadence/releases/download/v1.3.2/cadence.exe",
      },
    ],
    body: [
      "## Cadence v1.3.2 (Windows)",
      "",
      "### Liquid Glass Studio UI Polish",
      "- **Calibrated Optical Glass & Theme Polarity:** Replaced heavy 4-sided inset rings and hazy diagonal sheen with subtle top specular highlights and polarity-calibrated `--ok` / `--warn` / `--danger` semantic status tokens meeting `>= 4.5:1` contrast across all 20 dark, light, and adaptive Chameleon worlds.",
      "- **Unified Custom Controls (`CadenceControls`):** Replaced raw browser selects, range bars, and checkboxes across every view with custom hairline `CadenceSlider`, portaled `CadenceSelect` menus, and crisp `CadenceSwitch` toggles.",
      "- **Refined Navigation, Track Rows & Quick Appearance:** Added a TitleBar Quick Appearance Popover (theme world + ambient shader + glass opacity), semantic `Browse / Library / Studio` sidebar groups with collapsed tooltips, hover artwork play overlays with progressive action reveal on track rows, warm vinyl placeholder artwork, and a cleaner 4-column editorial Featured gallery.",
      "",
      "### Live Official Plugin Marketplace & Interactive Plugin Apps",
      "- **Database-Backed Marketplace (`/api/marketplace`):** Upstash Redis catalog & SHA-256 verified `.cadence-plugin` package streaming with live download counts and 1-click installs directly inside Cadence.",
      "- **Sandboxed Interactive Plugin Views (`ui:app`):** Dedicated loopback `/plugin-app/*` & `/yt-video/*` proxy routes with isolated per-plugin storage for interactive apps including **Chess**, **YouTube Player**, **Flappy Bird**, and **Vinyl Clicker**, alongside **Local Music Library**, **Audiophile EQ Pack**, **Shader Atelier**, and **Subsonic / Navidrome**.",
      "",
      "### Windows Checksums (SHA-256)",
      "- `Cadence-1.3.2-Setup.exe` (`4,659,695` bytes · `4.44 MiB`): `162BB18FC5ADF9A3750251E5973105A8CF32E5784C506D6B4964EB8CE4B70CCC`",
      "- `cadence.exe` (`8,996,352` bytes · `8.58 MiB`): `89BA857B566BAF0D8E115D889B83AA759001BFB45994DA4BD1CFF45494D8D40C`",
    ].join("\n"),
  },
  {
    tag_name: "v1.3.1",
    name: "Cadence v1.3.1",
    published_at: "2026-12-12T06:16:15Z",
    prerelease: false,
    html_url: "https://github.com/scplogbot-wq/cadence/releases/tag/v1.3.1",
    assets: [
      {
        name: "Cadence-1.3.1-Setup.exe",
        size: 4645358,
        browser_download_url: "https://github.com/scplogbot-wq/cadence/releases/download/v1.3.1/Cadence-1.3.1-Setup.exe",
      },
      {
        name: "cadence.exe",
        size: 8961024,
        browser_download_url: "https://github.com/scplogbot-wq/cadence/releases/download/v1.3.1/cadence.exe",
      },
    ],
    body: [
      "## Cadence v1.3.1 (Windows)",
      "",
      "### Built-In Zero-Setup Cadence Cloud Sync",
      "- **Just Username + Password:** Cadence now connects to built-in zero-knowledge **Cadence Cloud** (`https://cadence-self-omega.vercel.app/api/sync`) by default — no server hosting or URL pasting required to sync across devices.",
      "- **Still 100% Zero-Knowledge & Guest-First:** Opens directly in offline Guest Mode with zero network calls on boot. Encrypted accounts still derive keys strictly client-side with **Argon2id + HKDF-SHA256 + AES-256-GCM** so passwords, playlists, themes, EQ, plugins, and tokens never leave your device in plaintext.",
      "- **Clean Sign-In Modal & Advanced Sync Modes:** Server configuration is tucked inside a collapsed **Advanced · Sync Mode** selector (`Cadence Cloud` · `This Device Only` · `Custom Server` with live connection test).",
      "- **Seamless Local-Vault Upgrade:** Existing local-only `.cvlt` accounts get a 1-click **Enable Cross-Device Sync** prompt (and automatic cloud promotion + CRDT merge when signing in online). Existing custom/self-hosted servers migrate cleanly to `Custom Server` mode, and explicit `This Device Only` persists across restarts.",
      "- **Edge Sync Reliability:** Hardened Vercel `/api/sync` with Upstash Redis atomic Lua CAS, `SYNC_PEPPER`, CORS, and friendly offline/503 error messages.",
      "",
      "### Windows Checksums (SHA-256)",
      "- `Cadence-1.3.1-Setup.exe` (`4,645,358` bytes · `4.43 MiB`): `A22E03D14792DC6976577A5DE7A19FBF86425C067395A5197DEF05213C2DD7CE`",
      "- `cadence.exe` (`8,961,024` bytes · `8.55 MiB`): `F9322D3135D086633408FD984D83363B6DCE3FEF3BDADF3EE5ABD52E6BF09AD9`",
    ].join("\n"),
  },
  {
    tag_name: "v1.3.0",
    name: "Cadence v1.3.0",
    published_at: "2026-12-12T05:11:56Z",
    prerelease: false,
    html_url: "https://github.com/scplogbot-wq/cadence/releases/tag/v1.3.0",
    assets: [
      {
        name: "Cadence-1.3.0-Setup.exe",
        size: 4635617,
        browser_download_url: "https://github.com/scplogbot-wq/cadence/releases/download/v1.3.0/Cadence-1.3.0-Setup.exe",
      },
      {
        name: "cadence.exe",
        size: 8908288,
        browser_download_url: "https://github.com/scplogbot-wq/cadence/releases/download/v1.3.0/cadence.exe",
      },
    ],
    body: [
      "## Cadence v1.3.0 (Windows)",
      "",
      "### Equalizer & Audio DSP",
      "- Persistent Web Audio DSP pipeline across all direct streams (fixes mid-playback EQ activation, zero-gain init bug, suspended-context automation stacking, and stale detach timers).",
      "- Added **Preamp (-12 to +6 dB) + Auto Headroom Compensation** so the 12:1 mastering limiter no longer squashes EQ boosts.",
      "- Honest **YouTube Embed** DSP status banner with 1-click Alternate Source, Accounts (YouTube/Invidious), and Local Library Plugin actions, plus optional read-only Windows WASAPI loopback 64-bin FFT visualizer during embed playback.",
      "- Fixed MediaSession embed seek handlers, premature embed playback status, and stale FFT bars on stream transitions.",
      "",
      "### Official Cadence Plugin System (v1)",
      "- New **Plugins** view with Official Catalog, Installed Manager, permission consent review, `.cadence-plugin` (`.zip`) & `.json` package installer, optional remote HTTPS catalog URL, and Developer Mode folder loader.",
      "- 4 verified official starter plugins: **Local Music Library** (FLAC/MP3/WAV/OGG/M4A/Opus with full 10-band EQ), **Studio & Headphone EQ Pack** (8 calibrated curves), **Shader & Theme Atelier** (2 WebGL2 shaders + 2 themes), and **Subsonic / Navidrome** (sandboxed worker provider).",
      "- Security: zero-JS declarative packs, isolated Web Worker sandbox, zip-slip / size / SHA-256 verification, and Rust SSRF-protected `plugin_http_fetch` host allowlist.",
      "",
      "### Bug Fixes & Performance Optimizations",
      "- Fixed permanent 30 fps throttle deadlock (added 60 fps recovery probe) and eliminated 60 fps absent-row DOM queries on non-list views.",
      "- Cached FullscreenStage 2D spectrum context/dimensions via `ResizeObserver` (0 layout reads/frame) and added CSS layout containment.",
      "- Eliminated 2 wasted YouTube Innertube retries on adaptive-only videos, hardened fail-closed secret encryption, fixed signed-in vault save sequencing, added `sync_lock` on password change/delete, replaced JSON-serialization diffing with `PartialEq`, and added HTTP 5xx/429 offline vault fallback.",
      "",
      "### Windows Checksums (SHA-256)",
      "- `Cadence-1.3.0-Setup.exe` (`4,635,617` bytes · `4.42 MiB`): `A60D6A280ACBE741406A94513E7987C83AD80382C4A006FC73290F21505E81C8`",
      "- `cadence.exe` (`8,908,288` bytes · `8.50 MiB`): `9B757A286DA95879CA4AD90499162C0C5E96AE6611331F21D6857BC639CA0479`",
    ].join("\n"),
  },
  {
    tag_name: "v1.2.4",
    name: "Cadence v1.2.4",
    published_at: "2026-12-11T14:41:58Z",
    prerelease: false,
    html_url: "https://github.com/scplogbot-wq/cadence/releases/tag/v1.2.4",
    assets: [
      {
        name: "Cadence-1.2.4-Setup.exe",
        size: 4538999,
        browser_download_url: "https://github.com/scplogbot-wq/cadence/releases/download/v1.2.4/Cadence-1.2.4-Setup.exe",
      },
    ],
    body: [
      "## Cadence v1.2.4",
      "",
      "### Highlights",
      "- **Windows Buffering & Stream Interruption Fix:** Eliminates the Windows-only *\"Stream interrupted while buffering\"* error on PO-token-gated YouTube streams.",
      "  - Added 1-byte open-ended tail probing on YouTube adaptive formats to detect and fail over away from 403 PO-token boundaries immediately before playback starts.",
      "  - Forced HTTP/1.1 on Windows media sockets to eliminate SChannel HTTP/2 mid-stream resets, raised WebView2 media cache to 64 MB, and gated low-memory/suspension trims behind paused state so active background audio is never throttled.",
      "  - Added transparent byte-range auto-resume (up to 3 reconnects) on mid-body drops and `Range`/`206` forwarding for fMP4 HLS segments (SoundCloud AAC).",
      "  - Upgraded mid-song error recovery to fail over across up to 3 enabled providers while preserving playback position.",
      "- **Indie OSTs, Fan Songs & Wrapped URLs:**",
      "  - Broadened search filtering and concurrent YTM Songs + YTM Videos + web fallback + extended SoundCloud streaming merge window so indie game OSTs, UTAU/Vocaloid tracks, and fan songs show up reliably.",
      "  - Added wrapped URL decoding (`pie.yt/?v=...`), `/live/`, case-insensitive URL parsing, and `&list=RD...` dynamic radio fallback.",
      "  - Added loopback YouTube IFrame Player API embed fallback (`/yt-embed/{video_id}`) for YouTube-exclusive tracks with no alternate audio mirror.",
      "  - Fixed punctuation and `\" - Topic\"` normalization in cross-provider matching and lyrics lookup.",
      "- **Sync, Provider, UI & Cross-Platform Fixes:**",
      "  - Hardened zero-knowledge account sync (guest-merge default protection, serialized `sync_now`, in-flight local edit CRDT merge, atomic device key creation, streamed 2 MiB body cap, IP/account rate limiting on `DELETE /v1/account`, and persistent rate-limit buckets on Workers & Vercel Edge).",
      "  - Fixed graceful tray/menu quit flush, React 19 state updater purity, dynamic Source Switcher preserving playback time, recent searches pills, `(G)I-DLE` chord artist parsing, Audius/Archive/Radio-Browser probe validation, and Spotify/Deezer pagination.",
      "  - Synced all fixes to **macOS** (`player-macos/` v1.2.4) and **Android Beta** (`player-android/` v1.2.4-beta.1), including Android Kotlin buffering-safe `onPause()`, real `playbackRate` reporting, and public-host artwork redirect validation.",
      "",
      "### Windows Installer Verification",
      "- **File:** `Cadence-1.2.4-Setup.exe`",
      "- **Size:** `4,538,999` bytes (`4.33 MiB`)",
      "- **SHA-256:** `BE9B20902A9FD679F2699F104970261AF84A10951D21AC0D5FED13D25A1E46F5`",
    ].join("\n"),
  },
  {
    tag_name: "v1.2.3",
    name: "Cadence v1.2.3",
    published_at: "2026-12-10T13:48:48Z",
    prerelease: false,
    html_url: "https://github.com/scplogbot-wq/cadence/releases/tag/v1.2.3",
    assets: [
      {
        name: "Cadence-1.2.3-Setup.exe",
        size: 4498350,
        browser_download_url: "https://github.com/scplogbot-wq/cadence/releases/download/v1.2.3/Cadence-1.2.3-Setup.exe",
      },
    ],
    body: [
      "## Cadence v1.2.3",
      "",
      "### Highlights",
      "- **Optional Encrypted Accounts & Cross-Device Sync (Guest-Mode-First):** Cadence always opens straight into full offline Guest Mode with zero login walls. Optional Cadence accounts encrypt favorites, playlists, themes, custom themes, shaders, 10-band EQ/DSP, Lyrics Chord Mode settings, `stats.fm` & linked source handles client-side with **Argon2id + HKDF-SHA256 + AES-256-GCM** and sync conflict-free across Windows, macOS, and Android via CRDT merge.",
      "- **Zero-Knowledge Sync Relay (`sync-server/` & Vercel `/api/sync`):** Stateless Cloudflare Workers + KV and Vercel Edge sync endpoints storing only opaque ciphertext blobs and server-salted verifier hashes.",
      "- **31 Bug Fixes & 8 Performance Optimizations:** Fixed HLS startup error masking, graceful quit state+sync flush, tray/visibility playback cache preservation, Web Audio `AudioContext` resume, Repeat-One expired stream recovery, `stats.fm` reactive re-hydration, stale closure mutations, proxy SSRF/LRU/HEAD/size-cap hardening, GLSL `pow()` NaN guards, WebGL2 context restore + real rAF frame-delta governor, sidebar overflow layout, zero-re-render scrub tooltips, and rAF-coalesced EQ faders.",
      "",
      "### Windows Installer (`x86_64`)",
      "- File: `Cadence-1.2.3-Setup.exe` (`4,498,350` bytes / `4.29 MiB`)",
      "- SHA-256: `CB2B8C5A024D2EFD805C3DB2EAEC1C375EDC51248065AFA0B4EBA57E1D8A89A5`",
    ].join("\n"),
  },
  {
    tag_name: "CadenceV1.2.2",
    name: "Cadence V1.2.2",
    published_at: "2026-12-10T13:23:34Z",
    prerelease: false,
    html_url: "https://github.com/scplogbot-wq/cadence/releases/tag/CadenceV1.2.2",
    assets: [
      {
        name: "Cadence-1.2.2-Setup.1.exe",
        size: 4499836,
        browser_download_url: "https://github.com/scplogbot-wq/cadence/releases/download/CadenceV1.2.2/Cadence-1.2.2-Setup.1.exe",
      },
    ],
    body: [
      "Cadence V1.2.2",
      "",
      "_What's new?_",
      "",
      "- Better Lyrics!",
      "- Guest Account",
      "- Fixed up to 32 bugs!",
    ].join("\n"),
  },
  {
    tag_name: "musicplayerv1.2.1",
    name: "Cadence V1.2.1",
    published_at: "2026-12-07T09:17:48Z",
    prerelease: false,
    html_url: "https://github.com/scplogbot-wq/cadence/releases/tag/musicplayerv1.2.1",
    assets: [
      {
        name: "Cadence-1.2-Setup.2.exe",
        size: 4123175,
        browser_download_url: "https://github.com/scplogbot-wq/cadence/releases/download/musicplayerv1.2.1/Cadence-1.2-Setup.2.exe",
      },
    ],
    body: [
      "Minor bug fix",
      "",
      "_What's fixed?_",
      "- Archive bug fixed",
      "- Fixed other bugs",
      "- Fixed memory leak",
    ].join("\n"),
  },
  {
    tag_name: "musicplayerv2",
    name: "Cadence V1.2",
    published_at: "2026-12-06T16:24:49Z",
    prerelease: false,
    html_url: "https://github.com/scplogbot-wq/cadence/releases/tag/musicplayerv2",
    assets: [
      {
        name: "Cadence-1.2-Setup.exe",
        size: 4157188,
        browser_download_url: "https://github.com/scplogbot-wq/cadence/releases/download/musicplayerv2/Cadence-1.2-Setup.exe",
      },
    ],
    body: [
      "Cadence V1.2",
      "",
      "_What's New?_",
      "",
      "- Closing now minimizes to your system tray",
      "- Added more themes and Liquid Glass shader",
      "- More memory efficient — fixed memory and GPU leaks",
      "- Faster loading times (~1 ms cached)",
      "- Bug fixes and a simple single-file setup installer",
    ].join("\n"),
  },
  {
    tag_name: "musicplayer",
    name: "Cadence V1.1",
    published_at: "2026-12-06T14:03:24Z",
    prerelease: false,
    html_url: "https://github.com/scplogbot-wq/cadence/releases/tag/musicplayer",
    assets: [],
    body: [
      "First version of Cadence! V1.1",
      "",
      "_What's in Cadence?_",
      "- Themes!",
      "- stats.fm compatibility",
      "- Lyrics",
      "- Equalizer",
      "- Playlists",
      "- Low RAM footprint",
      "- Free and ad-free",
      "",
      "**Full Changelog**: https://github.com/scplogbot-wq/cadence/commits/musicplayer",
    ].join("\n"),
  },
];

function isSafeHttpUrl(url) {
  try {
    const parsed = new URL(String(url));
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

const ALLOWED_RELEASE_HOSTS = new Set([
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
]);

function isTrustedReleaseUrl(url) {
  try {
    const parsed = new URL(String(url));
    if (parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    if (!ALLOWED_RELEASE_HOSTS.has(host)) return false;
    if (host === "github.com") {
      return parsed.pathname.toLowerCase().startsWith("/scplogbot-wq/cadence/");
    }
    return true;
  } catch {
    return false;
  }
}

function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return "";
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MiB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${n} B`;
}

function formatReleaseDate(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  }).format(d);
}

function parseVersionNumber(rel) {
  const src = `${rel.name || ""} ${rel.tag_name || ""}`;
  const m = src.match(/v?(\d+\.\d+(?:\.\d+){0,2})/i);
  return m ? m[1] : null;
}

function getVersionSeries(rel) {
  const ver = parseVersionNumber(rel);
  if (!ver) return "other";
  const parts = ver.split(".");
  return `${parts[0]}.${parts[1]}`;
}

function getShortVersionLabel(rel) {
  const ver = parseVersionNumber(rel);
  if (ver) return `v${ver}`;
  return rel.name || rel.tag_name || "Release";
}

function describeAsset(name) {
  const lower = String(name || "").toLowerCase();
  if (/setup.*\.exe$|\.msi$/i.test(lower)) return { label: "Windows Installer (NSIS)", kind: "windows", primary: true };
  if (/\.exe$/i.test(lower)) return { label: "Windows Portable Binary", kind: "windows", primary: false };
  if (/\.dmg$|\.pkg$/i.test(lower)) return { label: "macOS Disk Image", kind: "macos", primary: true };
  if (/\.apk$|\.aab$/i.test(lower)) return { label: "Android Package", kind: "android", primary: true };
  if (/\.appimage$|\.deb$|\.rpm$/i.test(lower)) return { label: "Linux Package", kind: "linux", primary: true };
  if (/\.zip$|\.tar\.gz$/i.test(lower)) return { label: "Compressed Archive", kind: "file", primary: false };
  return { label: "Release Asset", kind: "file", primary: false };
}

function buildAssetIcon(kind) {
  if (kind === "windows") {
    const img = document.createElement("img");
    img.src = "assets/icons/windows.svg";
    img.alt = "";
    img.width = 20;
    img.height = 20;
    return img;
  }
  const wrap = document.createElement("span");
  wrap.className = "cad-rel-asset__icon";
  wrap.setAttribute("aria-hidden", "true");
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("width", "16");
  svg.setAttribute("height", "16");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.5");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  const p = document.createElementNS("http://www.w3.org/2000/svg", "path");
  if (kind === "android") {
    p.setAttribute("d", "M4.5 6.5h7v5.5a1.5 1.5 0 0 1-1.5 1.5H6A1.5 1.5 0 0 1 4.5 12V6.5ZM5.5 6.5a2.5 2.5 0 0 1 5 0M5.5 3.5l1 1.2M10.5 3.5l-1 1.2");
  } else if (kind === "macos") {
    p.setAttribute("d", "M3 4.5A1.5 1.5 0 0 1 4.5 3h7A1.5 1.5 0 0 1 13 4.5v5A1.5 1.5 0 0 1 11.5 11h-7A1.5 1.5 0 0 1 3 9.5v-5ZM6 13h4");
  } else {
    p.setAttribute("d", "M8 2.5v7.5m0 0L5.2 7.2M8 10l2.8-2.8M3 12.5h10");
  }
  svg.append(p);
  wrap.append(svg);
  return wrap;
}

function extractChecksums(body, assets) {
  const lines = String(body || "").split(/\r?\n/);
  const found = [];
  const seen = new Set();
  let lastFile = "";
  for (const line of lines) {
    const fileMatch = line.match(/`([^`]+\.(?:exe|msi|dmg|apk|aab|zip|tar\.gz|deb|AppImage))`/i);
    if (fileMatch) lastFile = fileMatch[1];
    const hashMatch = line.match(/\b([A-Fa-f0-9]{64})\b/);
    if (hashMatch) {
      const sha = hashMatch[1].toUpperCase();
      if (seen.has(sha)) continue;
      seen.add(sha);
      const file = (fileMatch && fileMatch[1]) || lastFile || (assets?.[0]?.name) || "Installer";
      found.push({ file, sha });
    }
  }
  return found;
}

function stripInlineMd(str) {
  return String(str || "")
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/(^|\s)[*_]([^*_]+)[*_](?=\s|$|[.,!?])/g, "$1$2")
    .replace(/<[^>]+>/g, "")
    .trim();
}

function summarizeRelease(rel) {
  const lines = String(rel.body || "").split(/\r?\n/);
  const genericHeading = /^(?:highlights?|what'?s\s+(?:new|fixed|changed|in\s+cadence)\??|changelog|changes|release\s+notes|summary|updates?)$/i;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || /^##\s/.test(line) || /^###\s*(?:Windows Checksums|Windows Installer|Checksums)/i.test(line)) continue;
    if (/^###\s+/.test(line)) {
      const h = stripInlineMd(line.replace(/^###\s+/, ""));
      if (!genericHeading.test(h)) return h;
      continue;
    }
    if (/^[-*]\s+/.test(line)) {
      const item = stripInlineMd(line.replace(/^[-*]\s+/, ""));
      const lead = item.split(/:\s+/)[0];
      return lead && lead.length >= 10 && lead.length <= 56 ? lead : item;
    }
  }
  return rel.name || rel.tag_name;
}

function appendInlineMarkdown(parent, text) {
  const tokenRe = /(\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|\*\*([^*]+)\*\*|`([^`]+)`|(?<![A-Za-z0-9_])\*([^*]+)\*(?![A-Za-z0-9_])|(?<![A-Za-z0-9_])_([^_]+)_(?![A-Za-z0-9_])|(https?:\/\/[^\s)<>]+))/g;
  let last = 0;
  let match;
  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > last) {
      parent.append(document.createTextNode(text.slice(last, match.index)));
    }
    if (match[2] && match[3] && isSafeHttpUrl(match[3])) {
      const a = document.createElement("a");
      a.href = match[3];
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      a.textContent = match[2];
      parent.append(a);
    } else if (match[4]) {
      const strong = document.createElement("strong");
      appendInlineMarkdown(strong, match[4]);
      parent.append(strong);
    } else if (match[5]) {
      const code = document.createElement("code");
      code.textContent = match[5];
      parent.append(code);
    } else if (match[6] || match[7]) {
      const em = document.createElement("em");
      em.textContent = (match[6] || match[7]).trim();
      parent.append(em);
    } else if (match[8] && isSafeHttpUrl(match[8])) {
      const url = match[8].replace(/[.,;:]+$/, "");
      const trail = match[8].slice(url.length);
      const a = document.createElement("a");
      a.href = url;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      a.textContent = url.replace(/^https?:\/\//, "");
      parent.append(a);
      if (trail) parent.append(document.createTextNode(trail));
    } else {
      parent.append(document.createTextNode(match[0]));
    }
    last = tokenRe.lastIndex;
  }
  if (last < text.length) {
    parent.append(document.createTextNode(text.slice(last)));
  }
}

function renderReleaseNotes(container, body, hasChecksumCard) {
  container.replaceChildren();
  const lines = String(body || "").split(/\r?\n/);
  let skipChecksumSection = false;
  let currentList = null;
  let currentSubList = null;
  let lastTopLi = null;

  const closeLists = () => {
    currentList = null;
    currentSubList = null;
    lastTopLi = null;
  };

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const trimmed = raw.trim();

    if (!trimmed) {
      closeLists();
      continue;
    }

    if (/^###?\s+/.test(trimmed)) {
      closeLists();
      const level2 = /^##\s+/.test(trimmed);
      const headingText = stripInlineMd(trimmed.replace(/^#{2,4}\s+/, ""));
      if (hasChecksumCard && /(?:checksum|sha-?256|installer verification|^windows installer)/i.test(headingText)) {
        skipChecksumSection = true;
        continue;
      }
      skipChecksumSection = false;
      if (level2 && i <= 2 && /^cadence\b/i.test(headingText)) continue;
      const h4 = document.createElement("h4");
      h4.textContent = headingText;
      container.append(h4);
      continue;
    }

    if (skipChecksumSection) continue;

    // Handle raw HTML <img> tags safely as external GitHub preview links
    const imgMatch = trimmed.match(/<img[^>]+src=["'](https?:\/\/[^"']+)["'][^>]*>/i);
    if (imgMatch && isSafeHttpUrl(imgMatch[1])) {
      closeLists();
      const p = document.createElement("p");
      const a = document.createElement("a");
      a.href = imgMatch[1];
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      a.textContent = "Open release preview screenshot";
      p.append(a);
      container.append(p);
      continue;
    }

    // Nested bullet (`  - ` or `\t- `)
    const nestedBullet = raw.match(/^(?: {2,}|\t+)[-*]\s+(.*)$/);
    if (nestedBullet && lastTopLi) {
      if (!currentSubList) {
        currentSubList = document.createElement("ul");
        lastTopLi.append(currentSubList);
      }
      const li = document.createElement("li");
      appendInlineMarkdown(li, nestedBullet[1].trim());
      currentSubList.append(li);
      continue;
    }

    // Top-level bullet
    const topBullet = trimmed.match(/^[-*]\s+(.*)$/);
    if (topBullet) {
      if (!currentList) {
        currentList = document.createElement("ul");
        container.append(currentList);
      }
      currentSubList = null;
      const li = document.createElement("li");
      appendInlineMarkdown(li, topBullet[1].trim());
      currentList.append(li);
      lastTopLi = li;
      continue;
    }

    closeLists();
    // Skip duplicate plain title line at the very top (e.g. "Cadence V1.2")
    if (i === 0 && /^cadence\s+v?\d/i.test(trimmed)) continue;

    // Italicized standalone subheader (e.g. "_What's New?_")
    const soloEm = trimmed.match(/^_([^_]+)_$/);
    if (soloEm) {
      const h4 = document.createElement("h4");
      h4.textContent = soloEm[1].trim();
      container.append(h4);
      continue;
    }

    const p = document.createElement("p");
    appendInlineMarkdown(p, trimmed.replace(/<[^>]+>/g, ""));
    container.append(p);
  }

  if (!container.childNodes.length) {
    const p = document.createElement("p");
    p.className = "muted";
    p.textContent = "No additional release notes attached to this tag.";
    container.append(p);
  }
}

function normalizeReleases(rawList) {
  if (!Array.isArray(rawList)) return [];
  return rawList
    .filter((r) => r && !r.draft && r.tag_name)
    .map((r) => ({
      tag_name: String(r.tag_name),
      name: String(r.name || r.tag_name),
      published_at: String(r.published_at || r.created_at || ""),
      prerelease: Boolean(r.prerelease),
      html_url: isTrustedReleaseUrl(r.html_url) ? String(r.html_url) : `https://github.com/scplogbot-wq/cadence/releases/tag/${encodeURIComponent(r.tag_name)}`,
      body: String(r.body || ""),
      assets: Array.isArray(r.assets)
        ? r.assets
            .filter((a) => a && a.name && isTrustedReleaseUrl(a.browser_download_url))
            .map((a) => ({
              name: String(a.name),
              size: Number(a.size || 0),
              browser_download_url: String(a.browser_download_url),
            }))
        : [],
    }));
}

function compareReleaseVersions(a, b) {
  const av = parseVersionNumber(a)?.split(".").map(Number) || [];
  const bv = parseVersionNumber(b)?.split(".").map(Number) || [];
  const length = Math.max(av.length, bv.length);
  for (let i = 0; i < length; i++) {
    const diff = (av[i] || 0) - (bv[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function mergeReleases(remote, fallback) {
  const seen = new Set(remote.map((r) => r.tag_name.toLowerCase()));
  const missingFromRemote = fallback.filter((r) => !seen.has(r.tag_name.toLowerCase()));
  return [...missingFromRemote, ...remote].sort((a, b) => {
    const versionOrder = compareReleaseVersions(b, a);
    if (versionOrder !== 0) return versionOrder;
    const ta = Date.parse(a.published_at || "") || 0;
    const tb = Date.parse(b.published_at || "") || 0;
    return tb - ta;
  });
}

function readCachedReleases() {
  try {
    const raw = window.sessionStorage.getItem(RELEASES_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.releases) || Date.now() - Number(parsed.ts || 0) > RELEASES_CACHE_TTL_MS) {
      return null;
    }
    return parsed.releases;
  } catch {
    return null;
  }
}

function writeCachedReleases(releases) {
  try {
    window.sessionStorage.setItem(RELEASES_CACHE_KEY, JSON.stringify({ ts: Date.now(), releases }));
  } catch {
    /* storage unavailable */
  }
}

function initReleases() {
  const root = document.getElementById("cadence-releases");
  const listEl = document.getElementById("rel-list");
  const detailEl = document.getElementById("rel-detail");
  const filtersEl = document.getElementById("rel-filters");
  const syncPill = document.getElementById("rel-sync-pill");
  const syncText = document.getElementById("rel-sync-text");
  const refreshBtn = document.getElementById("rel-refresh-btn");
  const countLabel = document.getElementById("rel-count-label");
  const barTag = document.getElementById("rel-bar-tag");
  const barMeta = document.getElementById("rel-bar-meta");

  if (!root || !listEl || !detailEl || !filtersEl) return;

  const fallbackList = normalizeReleases(FALLBACK_RELEASES);
  let releases = fallbackList;
  let activeSeries = "all";
  let selectedTag = releases[0]?.tag_name || "";
  let isLive = false;

  const getLatestStableTag = () => (releases.find((r) => !r.prerelease) || releases[0])?.tag_name || "";

  const getFiltered = () =>
    activeSeries === "all" ? releases : releases.filter((r) => getVersionSeries(r) === activeSeries);

  const updateSyncStatus = (text, live) => {
    isLive = Boolean(live);
    if (syncText) syncText.textContent = text;
    if (syncPill) syncPill.classList.toggle("is-live", isLive);
  };

  const renderFilters = () => {
    const buckets = new Map();
    for (const rel of releases) {
      const s = getVersionSeries(rel);
      buckets.set(s, (buckets.get(s) || 0) + 1);
    }
    if (activeSeries !== "all" && !buckets.has(activeSeries)) activeSeries = "all";

    filtersEl.replaceChildren();
    const makeBtn = (key, label, count) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "cad-rel-filter" + (activeSeries === key ? " is-on" : "");
      btn.dataset.series = key;
      btn.setAttribute("aria-pressed", String(activeSeries === key));
      btn.append(document.createTextNode(`${label} `));
      const span = document.createElement("span");
      span.textContent = String(count);
      btn.append(span);
      btn.addEventListener("click", () => {
        if (activeSeries === key) return;
        activeSeries = key;
        const visible = getFiltered();
        if (visible.length && !visible.some((r) => r.tag_name === selectedTag)) {
          selectedTag = visible[0].tag_name;
        }
        renderAll(true);
      });
      return btn;
    };

    filtersEl.append(makeBtn("all", "All", releases.length));
    for (const [series, count] of buckets.entries()) {
      const label = series === "other" ? "Other" : `v${series}`;
      filtersEl.append(makeBtn(series, label, count));
    }
  };

  const renderDetail = (rel, animate) => {
    if (!rel) return;
    const latestTag = getLatestStableTag();
    const isLatest = rel.tag_name === latestTag;

    if (barTag) barTag.textContent = getShortVersionLabel(rel);
    if (barMeta) {
      const fileCount = rel.assets.length;
      const filesText = fileCount === 0 ? "Notes only" : `${fileCount} ${fileCount === 1 ? "file" : "files"}`;
      barMeta.textContent = `${isLatest ? "Latest" : rel.prerelease ? "Pre-release" : formatReleaseDate(rel.published_at)} · ${filesText}`;
    }

    detailEl.replaceChildren();

    // Header
    const head = document.createElement("header");
    head.className = "cad-rel-detail__head";

    const titleWrap = document.createElement("div");
    titleWrap.className = "cad-rel-detail__title-wrap";

    const badges = document.createElement("div");
    badges.className = "cad-rel-detail__badges";
    if (isLatest) {
      const b = document.createElement("span");
      b.className = "cad-rel-badge cad-rel-badge--latest";
      b.textContent = "Latest";
      badges.append(b);
    } else if (rel.prerelease) {
      const b = document.createElement("span");
      b.className = "cad-rel-badge cad-rel-badge--pre";
      b.textContent = "Pre-release";
      badges.append(b);
    }
    const tagChip = document.createElement("span");
    tagChip.className = "cad-rel-tag mono";
    tagChip.textContent = rel.tag_name;
    badges.append(tagChip);

    const formattedDate = formatReleaseDate(rel.published_at);
    if (formattedDate) {
      const time = document.createElement("time");
      time.className = "t-small muted mono";
      time.dateTime = rel.published_at;
      time.textContent = formattedDate;
      badges.append(time);
    }

    const h3 = document.createElement("h3");
    h3.textContent = rel.name;
    titleWrap.append(badges, h3);

    const ghLink = document.createElement("a");
    ghLink.className = "btn btn--secondary btn--sm";
    ghLink.href = rel.html_url;
    ghLink.target = "_blank";
    ghLink.rel = "noopener noreferrer";
    ghLink.textContent = "View on GitHub";

    head.append(titleWrap, ghLink);
    detailEl.append(head);

    // Downloads block
    const assetsWrap = document.createElement("div");
    assetsWrap.className = "cad-rel-assets";
    const assetsSub = document.createElement("div");
    assetsSub.className = "cad-rel-subhead";
    const assetsLbl = document.createElement("span");
    assetsLbl.className = "t-label muted";
    assetsLbl.textContent = "Downloads";
    const assetsCount = document.createElement("span");
    assetsCount.className = "t-small muted mono";
    assetsCount.textContent =
      rel.assets.length === 0 ? "No binary assets" : `${rel.assets.length} ${rel.assets.length === 1 ? "asset" : "assets"}`;
    assetsSub.append(assetsLbl, assetsCount);
    assetsWrap.append(assetsSub);

    if (rel.assets.length) {
      const grid = document.createElement("div");
      grid.className = "cad-rel-asset-grid";
      rel.assets.forEach((asset, idx) => {
        const info = describeAsset(asset.name);
        const card = document.createElement("div");
        card.className = "cad-rel-asset";

        const left = document.createElement("div");
        left.className = "cad-rel-asset__info";
        left.append(buildAssetIcon(info.kind));

        const copy = document.createElement("div");
        copy.className = "cad-rel-asset__copy";
        const b = document.createElement("b");
        b.className = "mono";
        b.textContent = asset.name;
        b.title = asset.name;
        const meta = document.createElement("span");
        const sizeStr = formatBytes(asset.size);
        meta.textContent = sizeStr ? `${info.label} · ${sizeStr}` : info.label;
        copy.append(b, meta);
        left.append(copy);

        const localOverride = LOCAL_ASSET_OVERRIDES[`${rel.tag_name}::${asset.name}`];
        const dl = document.createElement("a");
        dl.className = `btn ${info.primary || idx === 0 ? "btn--primary" : "btn--secondary"} btn--sm`;
        if (localOverride) {
          dl.href = localOverride;
          dl.setAttribute("download", "");
        } else {
          dl.href = asset.browser_download_url;
          dl.target = "_blank";
          dl.rel = "noopener noreferrer";
        }
        dl.textContent = "Download";

        card.append(left, dl);
        grid.append(card);
      });
      assetsWrap.append(grid);
    } else {
      const empty = document.createElement("p");
      empty.className = "cad-rel-empty-assets";
      empty.textContent = "No packaged installer attached to this release tag. Use View on GitHub above to inspect source commits and archived links.";
      assetsWrap.append(empty);
    }
    detailEl.append(assetsWrap);

    // Checksums + Notes
    const checksums = extractChecksums(rel.body, rel.assets);

    const notesEl = document.createElement("div");
    notesEl.className = "cad-rel-notes";
    renderReleaseNotes(notesEl, rel.body, checksums.length > 0);
    detailEl.append(notesEl);

    if (checksums.length) {
      const hashBox = document.createElement("div");
      hashBox.className = "cad-rel-hashes";

      const sub = document.createElement("div");
      sub.className = "cad-rel-subhead";
      const lbl = document.createElement("span");
      lbl.className = "t-label muted";
      lbl.textContent = "SHA-256 verification";
      const hint = document.createElement("span");
      hint.className = "t-small muted mono";
      hint.textContent = "Get-FileHash";
      sub.append(lbl, hint);
      hashBox.append(sub);

      const hList = document.createElement("div");
      hList.className = "cad-rel-hash-list";

      checksums.forEach(({ file, sha }) => {
        const row = document.createElement("div");
        row.className = "cad-rel-hash-row";

        const meta = document.createElement("div");
        meta.className = "cad-rel-hash-meta";
        const fSpan = document.createElement("span");
        fSpan.className = "cad-rel-hash-file mono";
        fSpan.textContent = file;
        const code = document.createElement("code");
        code.className = "cad-rel-hash-val mono";
        code.textContent = sha;
        meta.append(fSpan, code);

        const copyBtn = document.createElement("button");
        copyBtn.type = "button";
        copyBtn.className = "cad-rel-copy-btn";
        copyBtn.textContent = "Copy";
        copyBtn.setAttribute("aria-label", `Copy SHA-256 for ${file}`);
        let resetTimer = 0;
        copyBtn.addEventListener("click", async () => {
          try {
            await navigator.clipboard.writeText(sha);
            copyBtn.textContent = "Copied";
            copyBtn.classList.add("is-copied");
          } catch {
            copyBtn.textContent = "Select hash";
          }
          window.clearTimeout(resetTimer);
          resetTimer = window.setTimeout(() => {
            copyBtn.textContent = "Copy";
            copyBtn.classList.remove("is-copied");
          }, 2200);
        });

        row.append(meta, copyBtn);
        hList.append(row);
      });

      hashBox.append(hList);
      detailEl.append(hashBox);
    }

    if (animate) {
      detailEl.classList.remove("is-switching");
      void detailEl.offsetWidth;
      detailEl.classList.add("is-switching");
      detailEl.scrollTop = 0;
    }
  };

  const renderList = () => {
    const visible = getFiltered();
    const latestTag = getLatestStableTag();
    if (countLabel) countLabel.textContent = `${visible.length} shown`;

    listEl.replaceChildren();
    visible.forEach((rel, idx) => {
      const li = document.createElement("li");
      const btn = document.createElement("button");
      const selected = rel.tag_name === selectedTag;
      btn.type = "button";
      btn.className = "cad-rel-item" + (selected ? " is-selected" : "");
      btn.dataset.tag = rel.tag_name;
      btn.setAttribute("role", "option");
      btn.setAttribute("aria-selected", String(selected));
      btn.tabIndex = selected ? 0 : -1;

      const top = document.createElement("span");
      top.className = "cad-rel-item__top";
      const ver = document.createElement("b");
      ver.textContent = getShortVersionLabel(rel);
      top.append(ver);
      if (rel.tag_name === latestTag) {
        const b = document.createElement("span");
        b.className = "cad-rel-badge cad-rel-badge--latest";
        b.textContent = "Latest";
        top.append(b);
      } else if (rel.prerelease) {
        const b = document.createElement("span");
        b.className = "cad-rel-badge cad-rel-badge--pre";
        b.textContent = "Beta";
        top.append(b);
      }

      const sub = document.createElement("span");
      sub.className = "cad-rel-item__sub";
      sub.textContent = summarizeRelease(rel);

      const meta = document.createElement("span");
      meta.className = "cad-rel-item__meta mono";
      const dateSpan = document.createElement("span");
      dateSpan.textContent = formatReleaseDate(rel.published_at) || rel.tag_name;
      const fileSpan = document.createElement("span");
      fileSpan.textContent =
        rel.assets.length === 0 ? "Notes" : `${rel.assets.length} ${rel.assets.length === 1 ? "file" : "files"}`;
      meta.append(dateSpan, fileSpan);

      btn.append(top, sub, meta);

      btn.addEventListener("click", () => {
        if (selectedTag === rel.tag_name) return;
        selectedTag = rel.tag_name;
        renderList();
        renderDetail(rel, true);
      });

      btn.addEventListener("keydown", (e) => {
        let nextIdx = -1;
        if (e.key === "ArrowDown" || e.key === "ArrowRight") nextIdx = (idx + 1) % visible.length;
        else if (e.key === "ArrowUp" || e.key === "ArrowLeft") nextIdx = (idx - 1 + visible.length) % visible.length;
        else if (e.key === "Home") nextIdx = 0;
        else if (e.key === "End") nextIdx = visible.length - 1;
        if (nextIdx < 0) return;
        e.preventDefault();
        const target = visible[nextIdx];
        if (!target) return;
        selectedTag = target.tag_name;
        renderList();
        renderDetail(target, true);
        listEl.querySelector(`.cad-rel-item[data-tag="${CSS.escape(target.tag_name)}"]`)?.focus();
      });

      li.append(btn);
      listEl.append(li);
    });
  };

  const renderAll = (animateDetail = false) => {
    renderFilters();
    const visible = getFiltered();
    if (!visible.some((r) => r.tag_name === selectedTag) && visible[0]) {
      selectedTag = visible[0].tag_name;
    }
    renderList();
    const current = visible.find((r) => r.tag_name === selectedTag) || visible[0];
    if (current) renderDetail(current, animateDetail);
  };

  const applyDeepLink = () => {
    const params = new URLSearchParams(window.location.search);
    const wanted = params.get("release") || (window.location.hash.startsWith("#release-") ? window.location.hash.slice("#release-".length) : "");
    if (!wanted) return;
    const match = releases.find(
      (r) =>
        r.tag_name.toLowerCase() === wanted.toLowerCase() ||
        getShortVersionLabel(r).toLowerCase() === wanted.toLowerCase()
    );
    if (match) {
      activeSeries = "all";
      selectedTag = match.tag_name;
    }
  };

  const syncFromGitHub = async (force = false) => {
    if (!force) {
      const cached = readCachedReleases();
      if (cached && cached.length) {
        const prevFirst = releases[0]?.tag_name;
        releases = mergeReleases(cached, fallbackList);
        if (!releases.some((r) => r.tag_name === selectedTag) || (selectedTag === prevFirst && releases[0]?.tag_name !== prevFirst)) {
          selectedTag = releases[0]?.tag_name || "";
        }
        applyDeepLink();
        renderAll(false);
        updateSyncStatus(`Live from GitHub · ${releases.length} releases`, true);
        return;
      }
    }

    if (refreshBtn) {
      refreshBtn.disabled = true;
      refreshBtn.textContent = "Checking...";
    }
    try {
      const res = await fetch(RELEASES_API, {
        headers: { Accept: "application/vnd.github+json" },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      const parsed = normalizeReleases(json);
      if (parsed.length) {
        const prevFirst = releases[0]?.tag_name;
        releases = mergeReleases(parsed, fallbackList);
        writeCachedReleases(releases);
        if (!releases.some((r) => r.tag_name === selectedTag) || (selectedTag === prevFirst && releases[0]?.tag_name !== prevFirst)) {
          selectedTag = releases[0].tag_name;
        }
        applyDeepLink();
        renderAll(false);
        updateSyncStatus(`Live from GitHub · ${releases.length} releases`, true);
      } else {
        updateSyncStatus(`Cached snapshot · ${releases.length} releases`, false);
      }
    } catch {
      updateSyncStatus(`Cached snapshot · ${releases.length} releases`, false);
    } finally {
      if (refreshBtn) {
        refreshBtn.disabled = false;
        refreshBtn.textContent = "Check GitHub";
      }
    }
  };

  if (refreshBtn) {
    refreshBtn.addEventListener("click", () => syncFromGitHub(true));
  }

  applyDeepLink();
  renderAll(false);
  updateSyncStatus(`${releases.length} releases · ${getShortVersionLabel(releases[0])} latest`, false);
  syncFromGitHub(false);
}

initReleases();
