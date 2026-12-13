---
name: Cadence
description: Concentric rounded translucent music desk powered by live audio-reactive WebGL2 shaders and Apple spring motion.
colors:
  ember-accent: "#e87a3e"
  ember-ink-on-accent: "#160d07"
  charcoal-ground: "#0c0b0a"
  charcoal-elevated: "#151311"
  bone-ink: "#f6efe7"
  warm-ash-muted: "#bcaea0"
  porcelain-ground: "#f6f3ee"
  vermilion-accent: "#c84b28"
  espresso-ink: "#1b1815"
  status-ok-dark: "#4ec982"
  status-ok-light: "#1b8048"
  status-warn-dark: "#e8a43e"
  status-warn-light: "#a6620a"
  close-danger: "#e25555"
  status-danger-light: "#b82c2c"
  specular-bright: "rgba(255, 255, 255, 0.14)"
  specular-badge: "rgba(255, 255, 255, 0.22)"
typography:
  display:
    fontFamily: "Figtree, system-ui, sans-serif"
    fontSize: "1.625rem"
    fontWeight: 800
    lineHeight: 1.15
    letterSpacing: "-0.025em"
  stage-display:
    fontFamily: "Figtree, system-ui, sans-serif"
    fontSize: "24px"
    fontWeight: 800
    lineHeight: 1.12
    letterSpacing: "-0.025em"
  stage-display-max:
    fontFamily: "Figtree, system-ui, sans-serif"
    fontSize: "38px"
    fontWeight: 800
    lineHeight: 1.12
    letterSpacing: "-0.025em"
  headline:
    fontFamily: "Figtree, system-ui, sans-serif"
    fontSize: "1.25rem"
    fontWeight: 800
    lineHeight: 1.2
    letterSpacing: "-0.02em"
  title:
    fontFamily: "Figtree, system-ui, sans-serif"
    fontSize: "1rem"
    fontWeight: 700
    lineHeight: 1.3
    letterSpacing: "-0.015em"
  body:
    fontFamily: "Figtree, system-ui, sans-serif"
    fontSize: "0.875rem"
    fontWeight: 400
    lineHeight: 1.45
    letterSpacing: "0em"
  ui-compact:
    fontFamily: "Figtree, system-ui, sans-serif"
    fontSize: "13px"
    fontWeight: 600
    lineHeight: 1.35
    letterSpacing: "0em"
  label:
    fontFamily: "JetBrains Mono, ui-monospace, monospace"
    fontSize: "0.75rem"
    fontWeight: 600
    lineHeight: 1.2
    letterSpacing: "-0.01em"
  micro:
    fontFamily: "JetBrains Mono, ui-monospace, monospace"
    fontSize: "11px"
    fontWeight: 600
    lineHeight: 1.2
    letterSpacing: "0em"
rounded:
  stage-art: "32px"
  shell: "28px"
  panel: "24px"
  card: "18px"
  canvas: "16px"
  art: "15px"
  row: "14px"
  avatar: "12px"
  track-art: "11px"
  badge: "10px"
  pill: "9999px"
spacing:
  shell-gap: "10px"
  panel-pad: "22px"
  card-pad: "14px"
  row-pad: "8px 12px"
components:
  button-primary:
    backgroundColor: "{colors.ember-accent}"
    textColor: "{colors.ember-ink-on-accent}"
    rounded: "{rounded.pill}"
    padding: "9px 16px"
  button-surface:
    backgroundColor: "{colors.charcoal-elevated}"
    textColor: "{colors.bone-ink}"
    rounded: "{rounded.pill}"
    padding: "9px 16px"
  card-world:
    backgroundColor: "{colors.charcoal-elevated}"
    rounded: "{rounded.card}"
    padding: "14px"
  input-search:
    backgroundColor: "{colors.charcoal-elevated}"
    textColor: "{colors.bone-ink}"
    rounded: "{rounded.pill}"
    padding: "0 16px"
    height: "38px"
  nav-item:
    backgroundColor: "transparent"
    textColor: "{colors.warm-ash-muted}"
    rounded: "{rounded.pill}"
    padding: "10px 14px"
---

# Design System: Cadence

## Overview

**Creative North Star: "Tactile Hi-Fi Studio & Reactive Glass Shell"**

Cadence treats desktop music playback as a warm, concentrically rounded instrument rather than a flat spreadsheet or terminal grid. Twelve curated dark and light Theme Worlds (plus live album-art **Chameleon** color extraction) sit over a single shared WebGL2 canvas running 12 audio-reactive GLSL ES 3.00 shaders.

The daily **Operate** shell protects reading clarity through frosted structural islands and dynamic shader calm attenuation, while the expandable **Experience** stage lets the live shader and breathing squircle album artwork fill the entire frame with interruptible Apple-style spring physics.

**Key Characteristics:**
- **Zero sharp edges:** Every window, floating panel, track row, artwork tile, slider, and button follows a strict concentric curvature scale ending in full capsules.
- **No-Line separation:** Zero 1px horizontal list dividers; scrolling areas feather softly via vertical alpha gradient masks.
- **Instant tactile response:** Controls scale smoothly on `pointerdown`, and gesture sheets project momentum exponentially on release.

## Colors

Each of the 12 Theme Worlds defines four shader luminance anchors alongside surface, ink, and accent tokens clamped to maintain at least 4.5:1 text contrast.

### Primary
- **Burnt Amber (`ember-accent`)**: Primary play capsule, active range pill, scrubber progress fill, and focus ring on the default Obsidian Ember dark world.
- **Vermilion Studio (`vermilion-accent`)**: Primary accent for the Alabaster Studio daylight world.

### Neutral
- **Warm Charcoal (`charcoal-ground`, `charcoal-elevated`)**: Deep grounded base layer (`#0c0b0a` / `#151311`) preventing cold blue-black cast.
- **Bone Ink (`bone-ink`, `warm-ash-muted`)**: Hue-tinted foreground and muted secondary metadata (`#f6efe7` / `#bcaea0`), never un-tinted grey.
- **Porcelain (`porcelain-ground`, `espresso-ink`)**: Warm paper ground and dark espresso ink for daylight studio reading.

**The Calm-Zone Contrast Rule.** Shaders must attenuate behind reading islands (`uCalm = 0.72` in Operate mode) and only open to full intensity (`uCalm = 0.08`) inside the Fullscreen Experience Stage.

## Typography

**Display & UI Font:** `Figtree` (self-hosted variable WOFF2, optical sizing enabled)
**Tabular / Technical Font:** `JetBrains Mono` (self-hosted variable WOFF2, `tabular-nums`)

**Character:** Figtree carries headings, navigation, artists, and controls with clean geometric warmth, while JetBrains Mono is strictly reserved for track durations, clock scrubbers, stream counts, and EQ Hertz labels so counters never jitter horizontally during playback.

### Hierarchy
- **Display** (`800`, `26px`, `1.15`, `-0.025em`): Page view headers (`Discover Music`, `stats.fm Account`).
- **Headline** (`800`, `20px–38px`, `1.12`, `-0.02em`): Profile display name and fullscreen stage track title.
- **Title** (`700`, `16px`, `1.3`, `-0.015em`): Section headers (`Global stats.fm Top Tracks`).
- **Body** (`400/600`, `13.5px–14px`, `1.45`, `0em`): Track rows, subtitles, and interactive controls.
- **Label** (`600`, `11px–12px`, `1.2`, `-0.01em`): Tabular durations, provider pills, and keyboard hints.

## Layout

A three-part floating shell inside a borderless rounded Windows 11 frame (`1280×820` default, `860×620` minimum):
- Top 46px draggable pill titlebar housing brand badge, centered search capsule (`Ctrl+K`), theme/shader cycle pills, and rounded window buttons.
- Horizontal workspace row pairing a 224px floating navigation island (collapsing smoothly to a 72px icon rail below `1000px`) beside the scrollable content island.
- Bottom 82px floating translucent transport dock with pointer-captured scrub bar and volume capsule.

## Elevation & Depth

Cadence builds depth across three distinct material layers rather than stacking opaque grey boxes:
- **Layer 0 (Live Shader Ground):** Single WebGL2 full-bleed canvas reacting to 64-bin FFT frequencies.
- **Layer 1 (Structural Frost):** Translucent surfaces (`backdrop-filter: blur(28px) saturate(175%)`) with subtle top-edge specular catchlights (`inset 0 1px 0 var(--specular)`) and soft ambient shadows.
- **Layer 2 (Interactive Capsules):** Solid/high-opacity primary controls and active pills that remain legible over any moving color fold.

**The Single-Frost Rule.** Never layer one light translucent surface directly atop another translucent surface without a crisp solid or raised contrast step.

## Shapes

Every element obeys concentric nesting (`--r-shell: 28px` → `--r-panel: 24px` → `--r-card: 18px` → `--r-row: 14px` → `--r-pill: 9999px`) paired with native Windows 11 DWM rounded window corners (`DWMWCP_ROUND`). Zero `0px` square edges appear anywhere in the interface.

## Components

### Buttons
- **Shape:** Full capsule (`9999px`) on every primary, secondary, and icon-circle button.
- **Feedback:** Instant `scale(0.965)` response on `:active` (`pointerdown`), never delayed until `click`.

### Track Rows
- **Style:** Borderless `14px` rounded rows with subtle raised highlight on hover, tinted accent wash when active, 44px rounded square cover art, provider pill, and live 3-bar equalizer pulse on the playing track.

### Fullscreen Experience Stage
- **Behavior:** Interruptible Apple spring sheet (`dampingRatio: 1.0`, `response: 0.34`) supporting pointer-captured drag-to-dismiss with exponential momentum projection (`0.996`) and progressive rubber-band boundary resistance.

## Do's and Don'ts

### Do:
- **Do** keep all corner radii concentric (`28px / 24px / 18px / 14px / 9999px`).
- **Do** clamp dynamic Chameleon album-art accents to maintain ≥ 4.5:1 contrast.
- **Do** preserve `prefers-reduced-motion` and `prefers-reduced-transparency` fallbacks plus explicit shader pause.

### Don't:
- **Don't** add 1px horizontal rules between track rows or headers — use subtle fill steps and scroll alpha masks.
- **Don't** use gradient text, eyebrows/kickers above headings, or emoji glyphs as UI icons.
- **Don't** open multiple WebGL contexts; all 12 shaders share one single GPU context.
