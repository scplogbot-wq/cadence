# 0001 — Windows-Only Desktop Player

Cadence previously maintained separate copied forks for macOS (`player-macos/`) and Android (`player-android/`) on a parallel branch while the Windows desktop app (`player/` on `main`) advanced through v1.3.4–v1.3.7. We decided to delete the macOS and Android player ports and focus Cadence exclusively on Windows desktop, because carrying three full Tauri trees created ~44k lines of drifted duplication and forced manual hand-porting on every feature and security hardening pass without justifying the cross-platform maintenance cost.

## Considered Options

- **Unify all three OSes behind Rust and TypeScript platform seams**: Rejected because maintaining macOS notarization/CI, Android Kotlin `MediaSession` foreground services, and touch layouts still imposes ongoing testing and release overhead for platforms we are not actively shipping.
- **Keep macOS/Android frozen on the `macos` branch**: Rejected because stale copies accumulate security drift and pollute architecture and audit tooling.

## Consequences

- `player-macos/`, `player-android/`, `.github/workflows/build-macos.yml`, and macOS/Android checks in `scripts/security-audit.mjs` are retired.
- Shared backend tooling (`sync-server/`, `marketplace-plugins/`, `scripts/`) consolidates alongside the Windows player on `main`.
- Future architecture reviews should not re-suggest cross-OS platform seams or multi-target desktop/mobile ports.
