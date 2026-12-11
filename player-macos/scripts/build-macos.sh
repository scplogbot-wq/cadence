#!/usr/bin/env bash
set -euo pipefail

# Cadence 1.2.4 macOS Builder
# Usage: ./scripts/build-macos.sh [arm64|x64|universal]

ARCH="${1:-universal}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
VERSION="1.2.4"

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "Error: macOS .app/.dmg bundles require macOS (Xcode Command Line Tools)." >&2
  echo "Tip: Push to the macos branch on GitHub to run .github/workflows/build-macos.yml." >&2
  exit 1
fi

command -v node >/dev/null 2>&1 || { echo "Error: Node.js is required." >&2; exit 1; }
command -v npm >/dev/null 2>&1 || { echo "Error: npm is required." >&2; exit 1; }
command -v cargo >/dev/null 2>&1 || { echo "Error: Rust (rustup/cargo) is required." >&2; exit 1; }
command -v rustup >/dev/null 2>&1 || { echo "Error: rustup is required." >&2; exit 1; }
command -v hdiutil >/dev/null 2>&1 || { echo "Error: hdiutil is required." >&2; exit 1; }
command -v codesign >/dev/null 2>&1 || { echo "Error: codesign is required." >&2; exit 1; }

# Unset empty Apple signing/notarization variables (GitHub Actions exports unset secrets as "")
if [[ -z "${APPLE_SIGNING_IDENTITY:-}" ]]; then
  unset APPLE_SIGNING_IDENTITY
fi
if [[ -z "${APPLE_ID:-}" ]]; then
  unset APPLE_ID
fi
if [[ -z "${APPLE_PASSWORD:-}" ]]; then
  unset APPLE_PASSWORD
fi
if [[ -z "${APPLE_TEAM_ID:-}" ]]; then
  unset APPLE_TEAM_ID
fi

case "$ARCH" in
  arm64|aarch64)
    TARGET="aarch64-apple-darwin"
    APP_SCRIPT_CMD="bundle:app:arm64"
    OUT_TAG="arm64"
    rustup target add aarch64-apple-darwin
    ;;
  x64|x86_64|intel)
    TARGET="x86_64-apple-darwin"
    APP_SCRIPT_CMD="bundle:app:x64"
    OUT_TAG="x64"
    rustup target add x86_64-apple-darwin
    ;;
  universal)
    TARGET="universal-apple-darwin"
    APP_SCRIPT_CMD="bundle:app:universal"
    OUT_TAG="Universal"
    rustup target add aarch64-apple-darwin x86_64-apple-darwin
    ;;
  *)
    echo "Usage: $0 [arm64|x64|universal]" >&2
    exit 1
    ;;
esac

cd "$PROJECT_DIR"

if [[ "${CI_SKIP_PRECHECKS:-0}" != "1" ]]; then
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
fi

echo "==> Building Cadence ${VERSION} .app bundle for macOS (${TARGET})"
npm run "$APP_SCRIPT_CMD"

BUNDLE_DIR="${PROJECT_DIR}/src-tauri/target/${TARGET}/release/bundle"
APP_SRC="${BUNDLE_DIR}/macos/Cadence.app"
RELEASE_DIR="${PROJECT_DIR}/release"
mkdir -p "$RELEASE_DIR"

if [[ ! -d "$APP_SRC" ]]; then
  echo "Error: Expected Cadence.app at ${APP_SRC}" >&2
  exit 1
fi

echo "==> Verifying Mach-O binary architectures"
lipo -info "${APP_SRC}/Contents/MacOS/cadence"

# Ensure valid ad-hoc signature for Apple Silicon when no Developer ID certificate is configured
if [[ -z "${APPLE_SIGNING_IDENTITY:-}" ]]; then
  echo "==> Applying ad-hoc code signature for Apple Silicon & Intel compatibility"
  codesign --force --deep --sign - "$APP_SRC"
fi
codesign --verify --deep --strict --verbose=2 "$APP_SRC"

echo "==> Staging Cadence.app to ${RELEASE_DIR}/Cadence.app"
rm -rf "${RELEASE_DIR}/Cadence.app"
cp -R "$APP_SRC" "${RELEASE_DIR}/Cadence.app"

# Build a deterministic compressed UDZO .dmg with /Applications drop target (no GUI Finder/AppleScript dependency)
DMG_STAGE="$(mktemp -d "${TMPDIR:-/tmp}/cadence-dmg.XXXXXX")"
trap 'rm -rf "$DMG_STAGE"' EXIT
cp -R "${RELEASE_DIR}/Cadence.app" "${DMG_STAGE}/Cadence.app"
ln -s /Applications "${DMG_STAGE}/Applications"

DMG_DST="${RELEASE_DIR}/Cadence-${VERSION}-macOS-${OUT_TAG}.dmg"
rm -f "$DMG_DST"
echo "==> Creating compressed DMG at ${DMG_DST}"
hdiutil create \
  -volname "Cadence ${VERSION}" \
  -srcfolder "$DMG_STAGE" \
  -ov \
  -format UDZO \
  -imagekey zlib-level=9 \
  "$DMG_DST"

if [[ -n "${APPLE_SIGNING_IDENTITY:-}" ]]; then
  codesign --force --sign "$APPLE_SIGNING_IDENTITY" "$DMG_DST"
fi

echo "==> Verifying DMG integrity"
hdiutil verify "$DMG_DST"
ls -lh "$DMG_DST"
shasum -a 256 "$DMG_DST"

echo "==> Done."
