# Cadence 1.3.2 Website

Standalone landing, download page, built-in zero-knowledge `/api/sync` Edge relay, and Upstash-backed `/api/marketplace` Official Plugin Marketplace for Cadence (`player/website/`).

## Included

- Direct Windows installer download: `downloads/Cadence-1.3.2-Setup.exe` (`4,659,695` bytes / `4.44 MiB`, version `1.3.2`, SHA-256 `162BB18FC5ADF9A3750251E5973105A8CF32E5784C506D6B4964EB8CE4B70CCC`).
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

## Official Plugin Marketplace (`/api/marketplace`)

Cadence fetches official plugins and `.cadence-plugin` ZIP packages from `https://cadence-self-omega.vercel.app/api/marketplace/v1/catalog` backed by the same Upstash Redis database:

- `GET /api/marketplace/v1/health` — database readiness and published plugin count
- `GET /api/marketplace/v1/catalog` — official plugin catalog JSON with SHA-256 digests and live download counters
- `GET /api/marketplace/v1/packages/:pluginId` — streams the `.cadence-plugin` ZIP package from Redis
- `POST /api/marketplace/v1/admin/publish` — Bearer `MARKETPLACE_ADMIN_TOKEN` protected publisher endpoint

Publish or update all official plugins from the repo root:

```powershell
$env:MARKETPLACE_ADMIN_TOKEN = "<your-token>"
node scripts/publish-marketplace.mjs --publish
```
