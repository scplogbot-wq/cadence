import type { ProviderKind } from "../api/bridge";

const PROVIDER_LABELS: Record<string, string> = {
  youtube: "YouTube", youtube_embed: "YouTube Embed", soundcloud: "SoundCloud", audius: "Audius",
  jiosaavn: "JioSaavn", deezer: "Deezer", radio: "Live Radio", jamendo: "Jamendo",
  archive: "Archive.org", spotify: "Spotify", statsfm: "stats.fm", listenbrainz: "ListenBrainz",
  local: "Local", plugin: "Plugin",
};

export function formatClock(msOrSec: number, isMs = true): string {
  if (!Number.isFinite(msOrSec)) return "0:00";
  const totalSec = Math.max(0, Math.floor(isMs ? msOrSec / 1000 : msOrSec));
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  return hrs > 0
    ? `${hrs}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`
    : `${mins}:${String(secs).padStart(2, "0")}`;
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
  const time = /^\d{9,13}$/.test(trimmed) ? (trimmed.length <= 10 ? Number(trimmed) * 1000 : Number(trimmed)) : Date.parse(trimmed);
  if (!Number.isFinite(time)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - time) / 1000));
  if (diffSec < 90) return "just now";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  return new Date(time).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

export function providerLabel(provider: ProviderKind | string): string {
  return PROVIDER_LABELS[provider] ?? provider;
}

export interface SyncedLyricWord { text: string; startSec: number; endSec: number; }
export interface SyncedLyricLine {
  timeSec: number;
  endSec: number;
  text: string;
  words: SyncedLyricWord[];
  interludeBeforeSec?: number;
}

const ENHANCED_WORD_RE = /<(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?>([^<]*)/g;
const LINE_TIME_RE = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g;
const ENHANCED_TAG_RE = /<\d{1,3}:\d{2}(?:[.:]\d{1,3})?>/g;
const OFFSET_TAG_RE = /\[offset:\s*([+-]?\d+)\s*\]/i;
export const LYRIC_LEAD_SEC = 0.12;
export const LYRIC_OFFSET_MAX_SEC = 30;
const VOWEL_CLUSTER_RE = /[aeiouyáéíóúàèìòùâêîôûäëïöü]+/gi;
const CJK_RE = /[\u3040-\u9FFF\uAC00-\uD7AF]/g;

function parseLrcTimestamp(minsStr: string, secsStr: string, fracStr?: string): number {
  const frac = fracStr ? parseInt(fracStr.length >= 3 ? fracStr.slice(0, 3) : fracStr.padEnd(3, "0"), 10) * 0.001 : 0;
  return parseInt(minsStr, 10) * 60 + parseInt(secsStr, 10) + frac;
}

function estimateWordWeight(word: string): number {
  const clean = word.replace(/[^a-zA-Z0-9\u00C0-\u024F\u3040-\u9FFF\uAC00-\uD7AF]/g, "");
  const cjk = (clean.match(CJK_RE) || []).length;
  const syllables = Math.max(1, cjk > 0 ? cjk : (clean.match(VOWEL_CLUSTER_RE) || []).length);
  const last = word.charCodeAt(word.length - 1);
  const tailPause = (last === 46 || last === 33 || last === 63 || last === 8230) ? 0.65
    : (last === 44 || last === 59 || last === 58 || last === 45 || last === 8211 || last === 8212) ? 0.35 : 0;
  return syllables + Math.min(0.6, clean.length * 0.04) + tailPause;
}

function buildEstimatedWords(tokens: string[], startSec: number, endSec: number): SyncedLyricWord[] {
  if (tokens.length === 0) return [];
  const totalSpan = Math.max(0.35, endSec - startSec);
  const weights = new Float64Array(tokens.length);
  let weightSum = 0;
  for (let i = 0; i < tokens.length; i++) { const w = estimateWordWeight(tokens[i]); weights[i] = w; weightSum += w; }
  const invSum = totalSpan / (weightSum || tokens.length);
  const out: SyncedLyricWord[] = new Array(tokens.length);
  let cursor = startSec;
  for (let i = 0; i < tokens.length; i++) {
    const wEnd = i === tokens.length - 1 ? startSec + totalSpan : cursor + weights[i] * invSum;
    out[i] = { text: tokens[i], startSec: cursor, endSec: Math.max(cursor + 0.08, wEnd) };
    cursor = wEnd;
  }
  return out;
}

function parseEnhancedWords(rawBody: string, lineStartSec: number, lrcOffsetSec = 0): SyncedLyricWord[] | null {
  if (!rawBody.includes("<")) return null;
  ENHANCED_WORD_RE.lastIndex = 0;
  const segments: Array<{ timeSec: number; words: string[] }> = [];
  let firstTagStart = -1;
  let m: RegExpExecArray | null;
  while ((m = ENHANCED_WORD_RE.exec(rawBody)) !== null) {
    if (firstTagStart < 0) firstTagStart = m.index;
    const rawT = parseLrcTimestamp(m[1], m[2], m[3]);
    const t = Math.max(lineStartSec, Math.max(0, rawT - lrcOffsetSec));
    const piece = m[4].trim();
    const words = piece ? piece.split(/\s+/).filter(Boolean) : [];
    segments.push({ timeSec: t, words });
  }
  const rawWords: Array<{ text: string; startSec: number }> = [];
  if (firstTagStart > 0) {
    const leading = rawBody.slice(0, firstTagStart).trim();
    if (leading) {
      const leadSplit = leading.split(/\s+/).filter(Boolean);
      const firstTaggedTime = segments.length > 0 ? segments[0].timeSec : lineStartSec + leadSplit.length * 0.25;
      const leadSpan = Math.max(0.05, firstTaggedTime - lineStartSec);
      const step = leadSpan / Math.max(1, leadSplit.length);
      for (let idx = 0; idx < leadSplit.length; idx++) {
        rawWords.push({ text: leadSplit[idx], startSec: lineStartSec + idx * step });
      }
    }
  }
  for (let sIdx = 0; sIdx < segments.length; sIdx++) {
    const seg = segments[sIdx];
    if (seg.words.length === 0) continue;
    let nextTagTime = Number.POSITIVE_INFINITY;
    for (let k = sIdx + 1; k < segments.length; k++) {
      if (segments[k].timeSec > seg.timeSec) {
        nextTagTime = segments[k].timeSec;
        break;
      }
    }
    const prevStart = rawWords.length > 0 ? rawWords[rawWords.length - 1].startSec : lineStartSec;
    const baseStart = Math.max(lineStartSec, seg.timeSec, prevStart);
    const maxEnd = Number.isFinite(nextTagTime) ? Math.max(baseStart, nextTagTime - 0.01) : Number.POSITIVE_INFINITY;
    const avail = maxEnd - baseStart;
    const step = Number.isFinite(avail) && seg.words.length > 1
      ? Math.min(0.16, Math.max(0, avail / seg.words.length))
      : 0.16;
    for (let idx = 0; idx < seg.words.length; idx++) {
      const startSec = Math.min(maxEnd, baseStart + idx * step);
      rawWords.push({ text: seg.words[idx], startSec });
    }
  }
  if (rawWords.length === 0) return null;
  return rawWords.map((w, i) => ({
    text: w.text, startSec: w.startSec,
    endSec: i + 1 < rawWords.length ? Math.max(w.startSec + 0.08, rawWords[i + 1].startSec) : w.startSec + 0.45,
  }));
}

export function parseSyncedLyrics(lrc: string | null | undefined): SyncedLyricLine[] {
  if (!lrc) return [];
  const rawLines = lrc.split(/\r?\n/);
  // Per LRC spec, [offset:+500] shifts timestamps 500ms earlier (timeSec - offsetSec).
  let lrcOffsetSec = 0;
  for (const rawLine of rawLines) {
    const om = OFFSET_TAG_RE.exec(rawLine);
    if (om) {
      const ms = parseInt(om[1], 10);
      if (Number.isFinite(ms)) {
        lrcOffsetSec = Math.max(-LYRIC_OFFSET_MAX_SEC, Math.min(LYRIC_OFFSET_MAX_SEC, ms / 1000));
      }
      break;
    }
  }
  const rawEntries: Array<{ timeSec: number; rawBody: string; text: string; tokens: string[] }> = [];
  for (const rawLine of rawLines) {
    if (!rawLine.includes("[")) continue;
    LINE_TIME_RE.lastIndex = 0;
    const times: number[] = [];
    let lastEnd = 0;
    let m: RegExpExecArray | null;
    while ((m = LINE_TIME_RE.exec(rawLine)) !== null) {
      const rawSec = parseLrcTimestamp(m[1], m[2], m[3]);
      times.push(Math.max(0, rawSec - lrcOffsetSec));
      lastEnd = LINE_TIME_RE.lastIndex;
    }
    if (times.length === 0) continue;
    const rawBody = (rawLine.indexOf("[", lastEnd) === -1 ? rawLine.slice(lastEnd) : rawLine.replace(LINE_TIME_RE, "")).trim();
    const cleanText = (rawBody.includes("<") ? rawBody.replace(ENHANCED_TAG_RE, "") : rawBody).replace(/\s+/g, " ").trim();
    if (!cleanText || cleanText === "♪") continue;
    const tokens = cleanText.split(" ");
    for (let k = 0; k < times.length; k++) rawEntries.push({ timeSec: times[k], rawBody, text: cleanText, tokens });
  }
  rawEntries.sort((a, b) => a.timeSec - b.timeSec);
  const out: SyncedLyricLine[] = new Array(rawEntries.length);
  for (let i = 0; i < rawEntries.length; i++) {
    const cur = rawEntries[i];
    const nextStart = i + 1 < rawEntries.length ? rawEntries[i + 1].timeSec : cur.timeSec + 4.2;
    const rawGap = Math.max(0.45, nextStart - cur.timeSec);
    const naturalCap = Math.min(7.2, Math.max(2.2, cur.tokens.length * 0.56 + 0.9));
    const endSec = cur.timeSec + Math.min(rawGap * 0.94, naturalCap);
    const enhanced = parseEnhancedWords(cur.rawBody, cur.timeSec, lrcOffsetSec);
    const words = enhanced ?? buildEstimatedWords(cur.tokens, cur.timeSec, endSec);
    const finalEnd = enhanced ? Math.max(endSec, words[words.length - 1].endSec) : endSec;
    const gapBefore = i > 0 ? cur.timeSec - out[i - 1].endSec : 0;
    out[i] = { timeSec: cur.timeSec, endSec: finalEnd, text: cur.text, words, interludeBeforeSec: gapBefore >= 8.0 ? gapBefore : undefined };
  }
  return out;
}

/** O(log n) active lyric index (TS-CE9 fix: NaN/Infinity always returns -1). */
export function findActiveLyricIndex(lines: SyncedLyricLine[], timeSec: number, offsetSec = 0): number {
  const n = lines.length;
  if (n === 0 || !Number.isFinite(timeSec) || !Number.isFinite(offsetSec)) return -1;
  const target = timeSec + offsetSec + LYRIC_LEAD_SEC;
  if (target < lines[0].timeSec) return -1;
  let lo = 0, hi = n - 1, ans = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (lines[mid].timeSec <= target) { ans = mid; lo = mid + 1; }
    else hi = mid - 1;
  }
  return ans;
}

export const LYRIC_OFFSET_STORAGE_KEY = "cadence.lyric.offsets.v1";

function parseLyricOffsetMap(raw: string | null): Record<string, number> {
  const safe: Record<string, number> = Object.create(null);
  if (!raw) return safe;
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return safe;
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
    if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
    if (typeof v === "number" && Number.isFinite(v)) safe[k] = v;
  }
  return safe;
}

export function readSavedLyricOffset(trackId?: string): number {
  if (!trackId || typeof window === "undefined") return 0;
  try {
    const map = parseLyricOffsetMap(window.localStorage.getItem(LYRIC_OFFSET_STORAGE_KEY));
    if (!Object.prototype.hasOwnProperty.call(map, trackId)) return 0;
    const v = map[trackId];
    return typeof v === "number" && Number.isFinite(v)
      ? Math.max(-LYRIC_OFFSET_MAX_SEC, Math.min(LYRIC_OFFSET_MAX_SEC, v))
      : 0;
  } catch { return 0; }
}

export function writeSavedLyricOffset(trackId: string | undefined, sec: number): void {
  if (!trackId || trackId === "__proto__" || trackId === "constructor" || trackId === "prototype" || typeof window === "undefined") return;
  try {
    const map = parseLyricOffsetMap(window.localStorage.getItem(LYRIC_OFFSET_STORAGE_KEY));
    delete map[trackId];
    const clamped = Number.isFinite(sec) ? Math.max(-LYRIC_OFFSET_MAX_SEC, Math.min(LYRIC_OFFSET_MAX_SEC, sec)) : 0;
    if (Math.abs(clamped) >= 0.01) {
      map[trackId] = Number(clamped.toFixed(2));
      const keys = Object.keys(map);
      while (keys.length > 64) delete map[keys.shift()!];
    }
    window.localStorage.setItem(LYRIC_OFFSET_STORAGE_KEY, JSON.stringify(map));
    window.dispatchEvent(new CustomEvent("cadence-lyric-offset", { detail: { trackId, sec: Math.abs(clamped) >= 0.01 ? Number(clamped.toFixed(2)) : 0 } }));
  } catch { /* quota */ }
}
