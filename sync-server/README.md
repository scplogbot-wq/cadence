# Cadence Zero-Knowledge Sync Server

Stateless encrypted vault sync relay for Cadence (`player/`, `player-macos/`, `player-android/`).
The server never sees plaintext passwords, encryption keys, playlists, or third-party tokens — only Argon2id KDF metadata, server-salted auth verifier hashes, and AES-256-GCM ciphertext blobs.

## Deploy on Cloudflare Workers (Free Tier: 100k req/day)
```bash
cd sync-server
npx wrangler kv namespace create CADENCE_SYNC
# Paste namespace id into wrangler.toml
npx wrangler secret put SYNC_PEPPER
npx wrangler deploy
```

## Deploy on Vercel (Alongside `player/website/`)
Set `KV_REST_API_URL`, `KV_REST_API_TOKEN` (Upstash Redis / Vercel KV), and `SYNC_PEPPER` in your Vercel project settings, then:
```bash
cd player/website
npx vercel deploy --prod
```
Your sync server URL will be `https://<your-domain>/api/sync`.

## Local Development & Automated Tests
```bash
node --test sync-server/test/sync.test.mjs
node sync-server/dev-server.mjs
```
