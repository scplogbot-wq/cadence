# Cadence 1.3.1 Website

Standalone landing, download page, and built-in zero-knowledge `/api/sync` Edge relay for Cadence (`player/website/`).

## Included

- Direct Windows installer download: `downloads/Cadence-1.3.1-Setup.exe` (`4,645,358` bytes / `4.43 MiB`, version `1.3.1`, SHA-256 `A22E03D14792DC6976577A5DE7A19FBF86425C067395A5197DEF05213C2DD7CE`).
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

## Cadence Cloud Sync (`/api/sync`)

Cadence ships with built-in zero-knowledge cloud sync pointing to `https://cadence-self-omega.vercel.app/api/sync`. To enable or verify storage on Vercel:

1. Attach an **Upstash for Redis** database in Vercel Dashboard → Storage (injects `KV_REST_API_URL` & `KV_REST_API_TOKEN`).
2. Set a random 32-byte `SYNC_PEPPER` environment variable in Vercel (`Production` & `Preview`).
3. Redeploy (`npx vercel deploy --prod`) and check `/api/sync/v1/health` returns `{"ok":true,"version":1,"zeroKnowledge":true,"storageConfigured":true}`.
