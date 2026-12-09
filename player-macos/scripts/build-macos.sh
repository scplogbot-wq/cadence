#!/usr/bin/env bash
set -euo pipefail

# Cadence 1.2.2 macOS Builder
# Usage: ./scripts/build-macos.sh [arm64|x64|universal]

ARCH="${1:-universal}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
VERSION="1.2.2"

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "Error: macOS .app/.dmg bundles require macOS (Xcode Command Line Tools)." >&2
  echo "Tip: Push player-macos/ to GitHub and run .github/workflows/build-macos.yml on macos-14." >&2
  exit 1
fi

command -v node >/dev/null 2>&1 || { echo "Error: Node.js is required." >&2; exit 1; }
command -v npm >/dev/null 2>&1 || { echo "Error: npm is required." >&2; exit 1; }
command -v cargo >/dev/null 2>&1 || { echo "Error: Rust (rustup/cargo) is required." >&2; exit 1; }
command -v rustup >/dev/null 2>&1 || { echo "Error: rustup is required." >&2; exit 1; }

case "$ARCH" in
  arm64|aarch64)
    TARGET="aarch64-apple-darwin"
    SCRIPT_CMD="bundle:arm64"
    OUT_TAG="arm64"
    rustup target add aarch64-apple-darwin
    ;;
  x64|x86_64|intel)
    TARGET="x86_64-apple-darwin"
    SCRIPT_CMD="bundle:x64"
    OUT_TAG="x64"
    rustup target add x86_64-apple-darwin
    ;;
  universal)
    TARGET="universal-apple-darwin"
    SCRIPT_CMD="bundle:universal"
    OUT_TAG="Universal"
    rustup target add aarch64-apple-darwin x86_64-apple-darwin
    ;;
  *)
    echo "Usage: $0 [arm64|x64|universal]" >&2
    exit 1
    ;;
esac

cd "$PROJECT_DIR"

echo "==> Installing frontend dependencies"
if [[ -f package-lock.json ]]; then
  npm ci
else
  npm install
fi

echo "==> Building frontend dist and running chord unit tests"
npm run build
npm run test:chords

echo "==> Running Rust offline unit tests"
(cd src-tauri && cargo test --lib -- --skip _live)

echo "==> Building Cadence ${VERSION} for macOS (${TARGET})"
npm run "$SCRIPT_CMD"

BUNDLE_DIR="${PROJECT_DIR}/src-tauri/target/${TARGET}/release/bundle"
RELEASE_DIR="${PROJECT_DIR}/release"
mkdir -p "$RELEASE_DIR"

DMG_SRC="$(find "${BUNDLE_DIR}/dmg" -maxdepth 1 -name '*.dmg' | head -n 1 || true)"
APP_SRC="${BUNDLE_DIR}/macos/Cadence.app"

if [[ -n "$DMG_SRC" && -f "$DMG_SRC" ]]; then
  DMG_DST="${RELEASE_DIR}/Cadence-${VERSION}-macOS-${OUT_TAG}.dmg"
  cp -f "$DMG_SRC" "$DMG_DST"
  echo "==> DMG ready: ${DMG_DST}"
  shasum -a 256 "$DMG_DST"
fi

if [[ -d "$APP_SRC" ]]; then
  rm -rf "${RELEASE_DIR}/Cadence.app"
  cp -R "$APP_SRC" "${RELEASE_DIR}/Cadence.app"
  echo "==> App bundle ready: ${RELEASE_DIR}/Cadence.app"
fi

echo "==> Done."
