export const CADENCE_VERSION = "1.2.4-beta.1";
export const CADENCE_CHANNEL = "BETA";

export interface AndroidDeviceInfo {
  sdkInt: number;
  release: string;
  model: string;
  manufacturer: string;
}

export interface CadenceAndroidBridge {
  updatePlayback: (
    title: string,
    artist: string,
    album: string,
    artworkUrl: string,
    playing: boolean,
    positionMs: number,
    durationMs: number,
    playbackRate: number,
  ) => void;
  stopPlaybackService: () => void;
  setSystemBarAppearance: (isLight: boolean) => void;
  openExternalUrl: (url: string) => void;
  moveToBackground: () => void;
  getSafeAreaInsets?: () => string;
  getDeviceInfo: () => string;
}

declare global {
  interface Window {
    CadenceAndroid?: CadenceAndroidBridge;
    __cadenceNativeMediaAction?: (action: string, value?: number) => void;
    __cadenceHandleBack?: () => boolean;
  }
}

export const IS_ANDROID =
  typeof navigator !== "undefined" && /android/i.test(navigator.userAgent);

export function getAndroidBridge(): CadenceAndroidBridge | null {
  if (typeof window === "undefined") return null;
  return window.CadenceAndroid ?? null;
}

export function syncNativePlayback(opts: {
  title: string;
  artist: string;
  album?: string;
  artworkUrl?: string;
  playing: boolean;
  positionMs: number;
  durationMs: number;
  playbackRate?: number;
}): void {
  try {
    const pos = Number.isFinite(opts.positionMs) && opts.positionMs > 0 ? Math.round(opts.positionMs) : 0;
    const dur = Number.isFinite(opts.durationMs) && opts.durationMs > 0 ? Math.round(opts.durationMs) : 0;
    const rate =
      typeof opts.playbackRate === "number" && Number.isFinite(opts.playbackRate) && opts.playbackRate > 0
        ? opts.playbackRate
        : 1.0;
    getAndroidBridge()?.updatePlayback(
      opts.title,
      opts.artist,
      opts.album || "Cadence Beta",
      opts.artworkUrl || "",
      opts.playing,
      pos,
      dur,
      rate,
    );
  } catch {
    // Non-fatal bridge sync error
  }
}

export function stopNativePlaybackService(): void {
  try {
    getAndroidBridge()?.stopPlaybackService();
  } catch {
    // Ignore
  }
}

export function syncSystemBars(isLight: boolean): void {
  try {
    getAndroidBridge()?.setSystemBarAppearance(isLight);
  } catch {
    // Ignore
  }
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (meta) {
    meta.content = isLight ? "#f4f1ec" : "#0c0b0a";
  }
}

export function openNativeExternalUrl(url: string): boolean {
  try {
    const bridge = getAndroidBridge();
    if (bridge) {
      bridge.openExternalUrl(url);
      return true;
    }
  } catch {
    // Fallback
  }
  return false;
}

export function moveAppToBackground(): void {
  try {
    getAndroidBridge()?.moveToBackground();
  } catch {
    // Ignore
  }
}

export function applyNativeSafeAreaInsets(): void {
  try {
    const raw = getAndroidBridge()?.getSafeAreaInsets?.();
    if (!raw) return;
    const parsed = JSON.parse(raw) as {
      top?: number;
      bottom?: number;
      left?: number;
      right?: number;
      imeBottom?: number;
    };
    const s = document.documentElement.style;
    if (typeof parsed.top === "number" && Number.isFinite(parsed.top)) {
      s.setProperty("--safe-top", `${parsed.top.toFixed(1)}px`);
    }
    if (typeof parsed.bottom === "number" && Number.isFinite(parsed.bottom)) {
      s.setProperty("--safe-bottom", `${parsed.bottom.toFixed(1)}px`);
    }
    if (typeof parsed.left === "number" && Number.isFinite(parsed.left)) {
      s.setProperty("--safe-left", `${parsed.left.toFixed(1)}px`);
    }
    if (typeof parsed.right === "number" && Number.isFinite(parsed.right)) {
      s.setProperty("--safe-right", `${parsed.right.toFixed(1)}px`);
    }
    if (typeof parsed.imeBottom === "number" && Number.isFinite(parsed.imeBottom)) {
      s.setProperty("--ime-bottom", `${parsed.imeBottom.toFixed(1)}px`);
    }
  } catch {
    // Non-fatal
  }
}

const backHandlers: Array<() => boolean> = [];

export function registerBackHandler(handler: () => boolean): () => void {
  backHandlers.push(handler);
  return () => {
    const idx = backHandlers.lastIndexOf(handler);
    if (idx !== -1) backHandlers.splice(idx, 1);
  };
}

export function runRegisteredBackHandlers(): boolean {
  for (let i = backHandlers.length - 1; i >= 0; i--) {
    if (backHandlers[i]()) return true;
  }
  return false;
}

export function getAndroidDeviceInfo(): AndroidDeviceInfo | null {
  try {
    const raw = getAndroidBridge()?.getDeviceInfo();
    if (!raw) return null;
    return JSON.parse(raw) as AndroidDeviceInfo;
  } catch {
    return null;
  }
}
