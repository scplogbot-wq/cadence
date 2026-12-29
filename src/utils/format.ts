import type { ProviderKind } from "../api/bridge";

const PROVIDER_LABELS: Record<string, string> = {
  youtube: "YouTube", youtube_embed: "YouTube Embed", soundcloud: "SoundCloud", audius: "Audius", jiosaavn: "JioSaavn",
  deezer: "Deezer", radio: "Live Radio", jamendo: "Jamendo", archive: "Archive.org", spotify: "Spotify",
  statsfm: "stats.fm", listenbrainz: "ListenBrainz", local: "Local", plugin: "Plugin",
};
export const providerLabel = (p: ProviderKind | string) => PROVIDER_LABELS[p] ?? p;

export function formatClock(msOrSec: number, isMs = true): string {
  if (!Number.isFinite(msOrSec)) return "0:00";
  const tot = Math.max(0, Math.floor(isMs ? msOrSec / 1000 : msOrSec)), h = Math.floor(tot / 3600), m = Math.floor((tot % 3600) / 60), s = tot % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}` : `${m}:${String(s).padStart(2, "0")}`;
}

export function formatHoursTotal(ms: number): string {
  if (ms <= 0 || !Number.isFinite(ms)) return "0 min";
  const h = ms / 3600000;
  return h >= 100 ? `${Math.round(h).toLocaleString()} hrs` : h >= 1 ? `${h.toFixed(1)} hrs` : `${Math.max(1, Math.round(ms / 60000))} min`;
}

export function formatRelativeIso(iso: string | null | undefined): string {
  if (!iso) return "";
  const t = iso.trim(), ms = /^\d{9,13}$/.test(t) ? (t.length <= 10 ? Number(t) * 1000 : Number(t)) : Date.parse(t);
  if (!Number.isFinite(ms)) return "";
  const d = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  return d < 90 ? "just now" : d < 3600 ? `${Math.floor(d / 60)}m ago` : d < 86400 ? `${Math.floor(d / 3600)}h ago` : new Date(ms).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

export interface SyncedLyricWord { text: string; startSec: number; endSec: number; }
export interface SyncedLyricLine { timeSec: number; endSec: number; text: string; words: SyncedLyricWord[]; interludeBeforeSec?: number; }

const ENHANCED_WORD_RE = /<(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?>([^<]*)/g;
const LINE_TIME_RE = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g;
const ENHANCED_TAG_RE = /<\d{1,3}:\d{2}(?:[.:]\d{1,3})?>/g;
const OFFSET_TAG_RE = /\[offset:\s*([+-]?\d+)\s*\]/i;
const VOWEL_RE = /[aeiouyáéíóúàèìòùâêîôûäëïöü]+/gi, CJK_RE = /[\u3040-\u9FFF\uAC00-\uD7AF]/g;
export const LYRIC_LEAD_SEC = 0.12, LYRIC_OFFSET_MAX_SEC = 30, LYRIC_OFFSET_STORAGE_KEY = "cadence.lyric.offsets.v1";

const parseLrcTs = (m: string, s: string, f?: string) => parseInt(m, 10) * 60 + parseInt(s, 10) + (f ? parseInt(f.length >= 3 ? f.slice(0, 3) : f.padEnd(3, "0"), 10) * 0.001 : 0);

function buildEstimatedWords(tokens: string[], startSec: number, endSec: number): SyncedLyricWord[] {
  if (!tokens.length) return [];
  const span = Math.max(0.35, endSec - startSec), ws = new Float64Array(tokens.length);
  let sum = 0;
  for (let i = 0; i < tokens.length; i++) {
    const w = tokens[i], cl = w.replace(/[^a-zA-Z0-9\u00C0-\u024F\u3040-\u9FFF\uAC00-\uD7AF]/g, ""), cjk = (cl.match(CJK_RE) || []).length;
    const syl = Math.max(1, cjk > 0 ? cjk : (cl.match(VOWEL_RE) || []).length), last = w.charCodeAt(w.length - 1);
    const pause = last === 46 || last === 33 || last === 63 || last === 8230 ? 0.65 : last === 44 || last === 59 || last === 58 || last === 45 || last === 8211 || last === 8212 ? 0.35 : 0;
    ws[i] = syl + Math.min(0.6, cl.length * 0.04) + pause; sum += ws[i];
  }
  const inv = span / (sum || tokens.length), out: SyncedLyricWord[] = new Array(tokens.length);
  let cur = startSec;
  for (let i = 0; i < tokens.length; i++) { const end = i === tokens.length - 1 ? startSec + span : cur + ws[i] * inv; out[i] = { text: tokens[i], startSec: cur, endSec: Math.max(cur + 0.08, end) }; cur = end; }
  return out;
}

function parseEnhancedWords(rawBody: string, lineStartSec: number, lrcOffsetSec = 0): SyncedLyricWord[] | null {
  if (!rawBody.includes("<")) return null;
  ENHANCED_WORD_RE.lastIndex = 0;
  const segs: Array<{ timeSec: number; words: string[] }> = [];
  let firstTag = -1, m: RegExpExecArray | null;
  while ((m = ENHANCED_WORD_RE.exec(rawBody)) !== null) {
    if (firstTag < 0) firstTag = m.index;
    const t = Math.max(lineStartSec, Math.max(0, parseLrcTs(m[1], m[2], m[3]) - lrcOffsetSec)), p = m[4].trim();
    segs.push({ timeSec: t, words: p ? p.split(/\s+/).filter(Boolean) : [] });
  }
  const raw: Array<{ text: string; startSec: number }> = [];
  if (firstTag > 0) {
    const lead = rawBody.slice(0, firstTag).trim();
    if (lead) {
      const sp = lead.split(/\s+/).filter(Boolean), ft = segs.length ? segs[0].timeSec : lineStartSec + sp.length * 0.25;
      const step = Math.max(0.05, ft - lineStartSec) / Math.max(1, sp.length);
      sp.forEach((text, i) => raw.push({ text, startSec: lineStartSec + i * step }));
    }
  }
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i]; if (!seg.words.length) continue;
    let nextT = Infinity; for (let k = i + 1; k < segs.length; k++) if (segs[k].timeSec > seg.timeSec) { nextT = segs[k].timeSec; break; }
    const base = Math.max(lineStartSec, seg.timeSec, raw.length ? raw[raw.length - 1].startSec : lineStartSec);
    const maxEnd = Number.isFinite(nextT) ? Math.max(base, nextT - 0.01) : Infinity;
    const step = Number.isFinite(maxEnd - base) && seg.words.length > 1 ? Math.min(0.16, Math.max(0, (maxEnd - base) / seg.words.length)) : 0.16;
    seg.words.forEach((text, idx) => raw.push({ text, startSec: Math.min(maxEnd, base + idx * step) }));
  }
  return raw.length ? raw.map((w, i) => ({ text: w.text, startSec: w.startSec, endSec: i + 1 < raw.length ? Math.max(w.startSec + 0.08, raw[i + 1].startSec) : w.startSec + 0.45 })) : null;
}

export function parseSyncedLyrics(lrc: string | null | undefined): SyncedLyricLine[] {
  if (!lrc) return [];
  const rawLines = lrc.split(/\r?\n/);
  let lrcOff = 0;
  for (const rl of rawLines) { const om = OFFSET_TAG_RE.exec(rl); if (om) { const ms = parseInt(om[1], 10); if (Number.isFinite(ms)) lrcOff = Math.max(-LYRIC_OFFSET_MAX_SEC, Math.min(LYRIC_OFFSET_MAX_SEC, ms / 1000)); break; } }
  const entries: Array<{ timeSec: number; rawBody: string; text: string; tokens: string[] }> = [];
  for (const rl of rawLines) {
    if (!rl.includes("[")) continue;
    LINE_TIME_RE.lastIndex = 0; const times: number[] = []; let lastEnd = 0, m: RegExpExecArray | null;
    while ((m = LINE_TIME_RE.exec(rl)) !== null) { times.push(Math.max(0, parseLrcTs(m[1], m[2], m[3]) - lrcOff)); lastEnd = LINE_TIME_RE.lastIndex; }
    if (!times.length) continue;
    const rawBody = (rl.indexOf("[", lastEnd) === -1 ? rl.slice(lastEnd) : rl.replace(LINE_TIME_RE, "")).trim();
    const cleanText = (rawBody.includes("<") ? rawBody.replace(ENHANCED_TAG_RE, "") : rawBody).replace(/\s+/g, " ").trim();
    if (!cleanText || cleanText === "♪") continue;
    const tokens = cleanText.split(" ");
    for (const t of times) entries.push({ timeSec: t, rawBody, text: cleanText, tokens });
  }
  entries.sort((a, b) => a.timeSec - b.timeSec);
  const out: SyncedLyricLine[] = new Array(entries.length);
  for (let i = 0; i < entries.length; i++) {
    const cur = entries[i], nextStart = i + 1 < entries.length ? entries[i + 1].timeSec : cur.timeSec + 4.2;
    const endSec = cur.timeSec + Math.min(Math.max(0.45, nextStart - cur.timeSec) * 0.94, Math.min(7.2, Math.max(2.2, cur.tokens.length * 0.56 + 0.9)));
    const enh = parseEnhancedWords(cur.rawBody, cur.timeSec, lrcOff), words = enh ?? buildEstimatedWords(cur.tokens, cur.timeSec, endSec);
    const gap = i > 0 ? cur.timeSec - out[i - 1].endSec : 0;
    out[i] = { timeSec: cur.timeSec, endSec: enh ? Math.max(endSec, words[words.length - 1].endSec) : endSec, text: cur.text, words, interludeBeforeSec: gap >= 8.0 ? gap : undefined };
  }
  return out;
}

export function findActiveLyricIndex(lines: SyncedLyricLine[], timeSec: number, offsetSec = 0): number {
  const n = lines.length;
  if (!n || !Number.isFinite(timeSec) || !Number.isFinite(offsetSec)) return -1;
  const target = timeSec + offsetSec + LYRIC_LEAD_SEC;
  if (target < lines[0].timeSec) return -1;
  let lo = 0, hi = n - 1, ans = 0;
  while (lo <= hi) { const mid = (lo + hi) >>> 1; if (lines[mid].timeSec <= target) { ans = mid; lo = mid + 1; } else hi = mid - 1; }
  return ans;
}

const BAD_KEYS = new Set(["__proto__", "constructor", "prototype"]);
function parseOffsetMap(raw: string | null): Record<string, number> {
  const safe: Record<string, number> = Object.create(null); if (!raw) return safe;
  const p: unknown = JSON.parse(raw); if (!p || typeof p !== "object" || Array.isArray(p)) return safe;
  for (const [k, v] of Object.entries(p as Record<string, unknown>)) if (!BAD_KEYS.has(k) && typeof v === "number" && Number.isFinite(v)) safe[k] = v;
  return safe;
}
export function readSavedLyricOffset(trackId?: string): number {
  if (!trackId || typeof window === "undefined") return 0;
  try { const m = parseOffsetMap(window.localStorage.getItem(LYRIC_OFFSET_STORAGE_KEY)); const v = Object.prototype.hasOwnProperty.call(m, trackId) ? m[trackId] : 0; return Number.isFinite(v) ? Math.max(-LYRIC_OFFSET_MAX_SEC, Math.min(LYRIC_OFFSET_MAX_SEC, v)) : 0; }
  catch { return 0; }
}
export function writeSavedLyricOffset(trackId: string | undefined, sec: number): void {
  if (!trackId || BAD_KEYS.has(trackId) || typeof window === "undefined") return;
  try {
    const m = parseOffsetMap(window.localStorage.getItem(LYRIC_OFFSET_STORAGE_KEY)); delete m[trackId];
    const c = Number.isFinite(sec) ? Math.max(-LYRIC_OFFSET_MAX_SEC, Math.min(LYRIC_OFFSET_MAX_SEC, sec)) : 0, f = Math.abs(c) >= 0.01 ? Number(c.toFixed(2)) : 0;
    if (f !== 0) { m[trackId] = f; const ks = Object.keys(m); while (ks.length > 64) delete m[ks.shift()!]; }
    window.localStorage.setItem(LYRIC_OFFSET_STORAGE_KEY, JSON.stringify(m));
    window.dispatchEvent(new CustomEvent("cadence-lyric-offset", { detail: { trackId, sec: f } }));
  } catch { /* quota */ }
}
