import type { ProviderKind } from "../api/bridge";

export function formatClock(msOrSec: number, isMs = true): string {
  if (!Number.isFinite(msOrSec)) return "0:00";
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
    case "youtube_embed":
      return "YouTube Embed";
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
    case "local":
      return "Local";
    case "plugin":
      return "Plugin";
    default:
      return provider;
  }
}

export interface SyncedLyricWord {
  text: string;
  startSec: number;
  endSec: number;
}

export interface SyncedLyricLine {
  timeSec: number;
  endSec: number;
  text: string;
  words: SyncedLyricWord[];
  /** Non-zero when a >= 8s instrumental break precedes this sung line. */
  interludeBeforeSec?: number;
}

const ENHANCED_WORD_RE = /<(\d{1,3}):(\d{2})(?:\.(\d{1,3}))?>([^<]*)/g;
const LINE_TIME_RE = /\[(\d{1,3}):(\d{2})(?:\.(\d{1,3}))?\]/g;
const VOWEL_CLUSTER_RE = /[aeiouyáéíóúàèìòùâêîôûäëïöü]+/gi;

function parseLrcTimestamp(minsStr: string, secsStr: string, fracStr?: string): number {
  const mins = parseInt(minsStr, 10);
  const secs = parseInt(secsStr, 10);
  const frac = parseInt((fracStr || "0").padEnd(3, "0").slice(0, 3), 10) / 1000;
  return mins * 60 + secs + frac;
}

function estimateWordWeight(word: string): number {
  const clean = word.replace(/[^a-zA-Z0-9\u00C0-\u024F\u3040-\u9FFF\uAC00-\uD7AF]/g, "");
  // CJK/Hangul characters each map roughly to 1 syllable; Latin uses vowel clusters
  const cjkCount = (clean.match(/[\u3040-\u9FFF\uAC00-\uD7AF]/g) || []).length;
  const vowelClusters = (clean.match(VOWEL_CLUSTER_RE) || []).length;
  const syllables = Math.max(1, cjkCount > 0 ? cjkCount : vowelClusters);
  const tailPause = /[.!?…]$/.test(word) ? 0.65 : /[,;:—–-]$/.test(word) ? 0.35 : 0;
  return syllables + Math.min(0.6, clean.length * 0.04) + tailPause;
}

function buildEstimatedWords(text: string, startSec: number, endSec: number): SyncedLyricWord[] {
  const tokens = text.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return [];
  const totalSpan = Math.max(0.35, endSec - startSec);
  const weights = tokens.map(estimateWordWeight);
  const weightSum = weights.reduce((a, b) => a + b, 0) || tokens.length;

  let cursor = startSec;
  return tokens.map((tok, i) => {
    const dur = (weights[i] / weightSum) * totalSpan;
    const wStart = cursor;
    const wEnd = i === tokens.length - 1 ? startSec + totalSpan : cursor + dur;
    cursor = wEnd;
    return { text: tok, startSec: wStart, endSec: Math.max(wStart + 0.08, wEnd) };
  });
}

function parseEnhancedWords(rawBody: string, lineStartSec: number): SyncedLyricWord[] | null {
  const matches = [...rawBody.matchAll(ENHANCED_WORD_RE)];
  if (matches.length === 0) return null;
  const rawWords: Array<{ text: string; startSec: number }> = [];
  for (const m of matches) {
    const t = parseLrcTimestamp(m[1], m[2], m[3]);
    const piece = m[4].trim();
    if (!piece) continue;
    const split = piece.split(/\s+/).filter(Boolean);
    split.forEach((tok, idx) => {
      rawWords.push({ text: tok, startSec: Math.max(lineStartSec, t + idx * 0.16) });
    });
  }
  if (rawWords.length === 0) return null;
  return rawWords.map((w, i) => ({
    text: w.text,
    startSec: w.startSec,
    endSec:
      i + 1 < rawWords.length
        ? Math.max(w.startSec + 0.08, rawWords[i + 1].startSec)
        : w.startSec + 0.45,
  }));
}

export function parseSyncedLyrics(lrc: string | null | undefined): SyncedLyricLine[] {
  if (!lrc) return [];
  const rawEntries: Array<{ timeSec: number; rawBody: string; text: string }> = [];

  for (const rawLine of lrc.split(/\r?\n/)) {
    const matches = [...rawLine.matchAll(LINE_TIME_RE)];
    if (matches.length === 0) continue;
    const rawBody = rawLine.replace(LINE_TIME_RE, "").trim();
    const cleanText = rawBody.replace(/<\d{1,3}:\d{2}(?:\.\d{1,3})?>/g, "").replace(/\s+/g, " ").trim();
    if (!cleanText || cleanText === "♪") continue;
    for (const m of matches) {
      rawEntries.push({
        timeSec: parseLrcTimestamp(m[1], m[2], m[3]),
        rawBody,
        text: cleanText,
      });
    }
  }

  rawEntries.sort((a, b) => a.timeSec - b.timeSec);
  if (rawEntries.length === 0) return [];

  const out: SyncedLyricLine[] = [];
  for (let i = 0; i < rawEntries.length; i++) {
    const cur = rawEntries[i];
    const nextStart = i + 1 < rawEntries.length ? rawEntries[i + 1].timeSec : cur.timeSec + 4.2;
    const rawGap = Math.max(0.45, nextStart - cur.timeSec);
    // Cap estimated vocal duration so long instrumental tails never stretch words artificially slow
    const wordCount = cur.text.split(/\s+/).filter(Boolean).length;
    const naturalCap = Math.min(7.2, Math.max(2.2, wordCount * 0.56 + 0.9));
    const endSec = cur.timeSec + Math.min(rawGap * 0.94, naturalCap);

    const enhanced = parseEnhancedWords(cur.rawBody, cur.timeSec);
    const words = enhanced ?? buildEstimatedWords(cur.text, cur.timeSec, endSec);
    const finalEnd = enhanced ? Math.max(endSec, words[words.length - 1].endSec) : endSec;

    const prevEnd = i > 0 ? out[i - 1].endSec : 0;
    const gapBefore = i > 0 ? cur.timeSec - prevEnd : 0;

    out.push({
      timeSec: cur.timeSec,
      endSec: finalEnd,
      text: cur.text,
      words,
      interludeBeforeSec: gapBefore >= 8.0 ? gapBefore : undefined,
    });
  }
  return out;
}

/** O(log n) lookup for the active lyric line at `timeSec` with optional user offset. */
export function findActiveLyricIndex(
  lines: SyncedLyricLine[],
  timeSec: number,
  offsetSec = 0,
): number {
  const n = lines.length;
  if (n === 0) return -1;
  const target = timeSec + offsetSec + 0.12;
  if (target < lines[0].timeSec) return -1;
  let lo = 0;
  let hi = n - 1;
  let ans = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (lines[mid].timeSec <= target) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans;
}
