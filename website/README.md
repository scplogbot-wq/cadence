# Cadence website

A standalone static landing page in `website/`, separate from the desktop app frontend.

## Included

- Four scrollable scenes with pointer-responsive visuals and three switchable modes (`1`–`3`).
- A user-initiated embed of Creo's official “Flow” video. The site does not redistribute the audio.
- The supplied installer, `downloads/Cadence-1.2-Setup.exe`.
- Local Figtree and JetBrains Mono fonts.

## Deploy without GitHub Pages

Deploy this directory directly with Vercel's CLI. Sign in to Vercel once, then run from this folder:

```powershell
npx vercel deploy --prod
```

When prompted, create a new Vercel project and keep this folder as the project root. This uploads the static site directly; it does not need a GitHub integration. Vercel will return a public `*.vercel.app` URL. The local download link works from that URL as well.

## Installer provenance

The supplied file's local filename is `Cadence-1.2-Setup.exe` (4,157,188 bytes; SHA-256 `77C802252945E921A9BC6677D9F13CAFF02D88AD14946771DDFFA9A3EC7F54A9`). Its Windows metadata reports product/file version `2.0.0`; the requested filename is preserved.