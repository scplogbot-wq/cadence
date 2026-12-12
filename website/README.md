# Cadence 1.3.0 Website

Standalone landing, download page, and optional zero-knowledge `/api/sync` Edge relay for Cadence (`player/website/`).

## Included

- Direct Windows installer download: `downloads/Cadence-1.3.0-Setup.exe` (`4,635,617` bytes / `4.42 MiB`, version `1.3.0`, SHA-256 `A60D6A280ACBE741406A94513E7987C83AD80382C4A006FC73290F21505E81C8`).
- Interactive Cadence app preview (track switching, pointer-captured 10-band equalizer sliders, studio presets, and world swatch preview).
- Multi-source audio routing diagram with local full-colour SVG marks (`assets/icons/`).
- Self-hosted `Figtree` and `JetBrains Mono` variable WOFF2 fonts (`fonts/`).

## Preview locally

```powershell
cd player/website
npx serve .
```

## Deploy

```powershell
cd player/website
npx vercel deploy --prod
```
