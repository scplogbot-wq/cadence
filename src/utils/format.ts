import { ProviderKind } from "../api/bridge";

export function formatClock(msOrSec: number, isMs = true): string {
  const totalSec = Math.max(0, Math.floor(isMs ? msOrSec / 1000 : msOrSec));
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

export function formatHoursTotal(ms: number): string {
  if (ms <= 0 || !Number.isFinite(ms)) return "0 min";
  const hours = ms / 3600000;
  if (hours >= 100) return `${Math.round(hours).toLocaleString()} hrs`;
  if (hours >= 1) return `${hours.toFixed(1)} hrs`;
  return `${Math.max(1, Math.round(ms / 60000))} min`;
}

export function formatRelativeIso(iso: string | null | undefined): string {
  if (!iso) return "";
  const trimmed = iso.trim();
  const time = /^\d{9,13}$/.test(trimmed)
    ? trimmed.length <= 10
      ? Number(trimmed) * 1000
      : Number(trimmed)
    : Date.parse(trimmed);
  if (!Number.isFinite(time)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - time) / 1000));
  if (diffSec < 90) return "just now";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  return new Date(time).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
  });
}

export function providerLabel(provider: ProviderKind | string): string {
  switch (provider) {
    case "youtube":
      return "YouTube";
    case "soundcloud":
      return "SoundCloud";
    case "audius":
      return "Audius";
    case "jiosaavn":
      return "JioSaavn";
    case "deezer":
      return "Deezer";
    case "radio":
      return "Live Radio";
    case "jamendo":
      return "Jamendo";
    case "archive":
      return "Archive.org";
    case "spotify":
      return "Spotify";
    case "statsfm":
      return "stats.fm";
    case "listenbrainz":
      return "ListenBrainz";
    default:
      return provider;
  }
}

export interface SyncedLyricLine {
  timeSec: number;
  text: string;
}

export function parseSyncedLyrics(lrc: string | null | undefined): SyncedLyricLine[] {
  if (!lrc) return [];
  const out: SyncedLyricLine[] = [];
  for (const rawLine of lrc.split(/\r?\n/)) {
    const matches = [...rawLine.matchAll(/\[(\d{1,3}):(\d{2})(?:\.(\d{1,3}))?\]/g)];
    if (matches.length === 0) continue;
    const text = rawLine.replace(/\[\d{1,3}:\d{2}(?:\.\d{1,3})?\]/g, "").trim();
    for (const m of matches) {
      const mins = parseInt(m[1], 10);
      const secs = parseInt(m[2], 10);
      const fracRaw = m[3] || "0";
      const frac = parseInt(fracRaw.padEnd(3, "0").slice(0, 3), 10) / 1000;
      out.push({ timeSec: mins * 60 + secs + frac, text: text || "♪" });
    }
  }
  out.sort((a, b) => a.timeSec - b.timeSec);
  return out;
}
