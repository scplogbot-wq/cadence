# Cadence 1.2.4 Website

Standalone landing, download page, and optional zero-knowledge `/api/sync` Edge relay for Cadence (`player/website/`).

## Included

- Direct Windows installer download: `downloads/Cadence-1.2.4-Setup.exe` (`4,538,999` bytes / `4.33 MiB`, version `1.2.4`, SHA-256 `BE9B20902A9FD679F2699F104970261AF84A10951D21AC0D5FED13D25A1E46F5`).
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
