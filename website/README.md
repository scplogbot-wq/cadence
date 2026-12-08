# Cadence 1.2 Website

Standalone static landing and download page for Cadence (`player/website/`).

## Included

- Direct Windows installer download: `downloads/Cadence-1.2-Setup.exe` (`4,373,235` bytes / `4.17 MiB`, version `1.2.2`, SHA-256 `8F6A528A1A29E34BF8E215025EA7CEDB96B0D218AB6E613CC4F33AD1F142DAF9`).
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
