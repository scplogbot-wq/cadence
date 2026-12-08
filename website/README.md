# Cadence 1.2 Website

Standalone static landing and download page for Cadence (`player/website/`).

## Included

- Direct Windows installer download: `downloads/Cadence-1.2-Setup.exe` (`4,377,130` bytes / `4.17 MiB`, version `1.2.2`, SHA-256 `D69E8E9CAB08F9721FEF6755FA300890D6CAE1A47FF5CFD23AE65CDAFB089BEC`).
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
