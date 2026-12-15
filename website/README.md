# Cadence 1.3.7.1 Website

Standalone landing, download page, built-in zero-knowledge `/api/sync` Edge relay, Upstash-backed `/api/marketplace` Official Plugin Marketplace, and server-authoritative `/api/chess` 1v1 Multiplayer Chess API (`player/website/`).

## Included

- Direct Windows installer download: `downloads/Cadence-1.3.7.1-Setup.exe` (`7,686,036` bytes / `7.33 MiB`, version `1.3.7.1` / SemVer `1.3.7+1`, SHA-256 `E2706582F00937BD8B8D6493F7216C244FC87EDC3628FBF9F04AD4C389FA9367`).
- Hardened static headers (`vercel.json` CSP, HSTS, `X-Frame-Options`, `X-Content-Type-Options`, `Permissions-Policy`) and exposed-file blocking (`.vercelignore`).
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
2. Set strong `>= 32`-character random secrets in Vercel (`Production` & `Preview`): `SYNC_PEPPER` (for `/api/sync`) and `MARKETPLACE_ADMIN_TOKEN` (for `/api/marketplace/v1/admin/*`). Both endpoints fail closed (`503`) if missing or weak.
3. Redeploy (`npx vercel deploy --prod`) and check `/api/sync/v1/health` returns `{"ok":true,"version":1,"zeroKnowledge":true,"storageConfigured":true}`.

## Live 1v1 Multiplayer Chess (`/api/chess`)

Server-authoritative FIDE rules & clock matchmaking API backed by Upstash Redis:

- `GET /api/chess/v1/health` — live Redis readiness, online players, and active room counters
- `POST /api/chess/v1/matchmaking/join`, `GET /api/chess/v1/matchmaking/poll`, `DELETE /api/chess/v1/matchmaking/leave` — atomic Quick Match pairing (`1+0`, `3+2`, `5+0`, `10+0`)
- `POST /api/chess/v1/rooms`, `POST /api/chess/v1/rooms/:code/join`, `GET /api/chess/v1/rooms/:code/poll`, `POST /api/chess/v1/rooms/:code/move`, `POST /api/chess/v1/rooms/:code/action` — Private 6-char invite rooms, live long-poll move push, premoves, draw/takeback/rematch handshakes, and preset quick chat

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
