# Cadence website

A standalone, responsive GitHub Pages landing page for Cadence. It lives in `website/` so it does not get mixed into the desktop app's Vite entry point.

## What is included

- Four scrollable scenes with pointer-reactive glass artwork and three keyboard-accessible visual modes (keys `1`–`3`).
- A compact audio dock that loads Creo's official **“Flow”** YouTube video after the visitor presses play. The site embeds the official video instead of redistributing the audio file.
- The Windows setup file supplied by the project owner at `website/downloads/Cadence-2.0.0-Setup.exe`.
- A GitHub Actions workflow that deploys the static `website/` folder to GitHub Pages after changes land on `main`.

## Publish

Merge the website change to `main`. In the repository's **Settings → Pages**, select **GitHub Actions** as the Pages source if it is not already selected. The workflow then publishes the project site at `https://scplogbot-wq.github.io/cadence/`.

The download link is a relative path within the published site, so it serves the bundled setup file from the same GitHub Pages origin.

## Installer provenance

The setup executable is copied from the project owner's Downloads folder. Its local filename is `Cadence-2.0.0-Setup.exe` (4,157,188 bytes; SHA-256 `77C802252945E921A9BC6677D9F13CAFF02D88AD14946771DDFFA9A3EC7F54A9`). Windows file metadata reports product/file version `2.0.0`; the site therefore describes it as the Windows setup and does not promise a semantic version.
