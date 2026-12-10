# Cadence 1.2.3 Website

Standalone landing, download page, and optional zero-knowledge `/api/sync` Edge relay for Cadence (`player/website/`).

## Included

- Direct Windows installer download: `downloads/Cadence-1.2.3-Setup.exe` (`4,498,350` bytes / `4.29 MiB`, version `1.2.3`, SHA-256 `CB2B8C5A024D2EFD805C3DB2EAEC1C375EDC51248065AFA0B4EBA57E1D8A89A5`).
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
