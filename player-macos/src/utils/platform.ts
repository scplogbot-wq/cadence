/**
 * Platform detection for macOS native chrome, keyboard labels, and telemetry wording.
 */
export const IS_MACOS: boolean =
  typeof navigator !== "undefined"
    ? /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent)
    : true;

export function formatShortcut(key: string): string {
  return IS_MACOS ? `⌘${key}` : `Ctrl+${key}`;
}
