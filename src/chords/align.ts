import type { SyncedLyricLine } from "../utils/format.ts";
import type { ChordAnchor, ChordLyricSegment, ParsedChordSheet } from "./parser.ts";
import { splitLyricByChords } from "./parser.ts";

export interface AlignedSyncedLine { synced: SyncedLyricLine; sectionBefore?: string; chordBarBefore?: string[]; chords: ChordAnchor[]; segments: ChordLyricSegment[]; matched: boolean; }
export interface ChordAlignmentResult { lines: AlignedSyncedLine[]; matchedCount: number; totalCount: number; matchRatio: number; recommendSynced: boolean; }
interface SheetLyricRow { lyric: string; tokens: string[]; chords: ChordAnchor[]; sectionBefore?: string; chordBarBefore?: string[]; }
interface InternedLine { ids: Int32Array; maskLo: number; maskHi: number; }

const normalizeBase = (t: string) => (/[^\x00-\x7F]/.test(t) ? t.normalize("NFD").replace(/[\u0300-\u036f]/g, "") : t).toLowerCase().replace(/[đð]/g, "d").replace(/['’]/g, "");
const normalizeForMatch = (t: string): string[] => {
  const noP = t.includes("(") ? t.replace(/\([^)]*\)/g, " ").trim() : t;
  const c = normalizeBase(noP.length >= 4 ? noP : t).replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  return c ? c.split(" ") : [];
};
const tokenizeSpans = (t: string) => {
  const out: Array<{ norm: string; start: number; end: number }> = [], re = /\S+/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(t)) !== null) out.push({ norm: normalizeBase(m[0]).replace(/[^\p{L}\p{N}]/gu, ""), start: m.index, end: m.index + m[0].length });
  return out;
};

export function transferChordsToLyric(sheetLyric: string, sheetChords: ChordAnchor[], targetLyric: string): ChordAnchor[] {
  if (!sheetChords.length) return [];
  if (sheetLyric.trim() === targetLyric.trim()) {
    const d = (targetLyric.length - targetLyric.trimStart().length) - (sheetLyric.length - sheetLyric.trimStart().length);
    return sheetChords.map((c) => ({ symbol: c.symbol, col: Math.max(0, Math.min(targetLyric.length, c.col + d)) }));
  }
  const sw = tokenizeSpans(sheetLyric), dw = tokenizeSpans(targetLyric);
  if (!sw.length || !dw.length) {
    const r = targetLyric.length / Math.max(1, sheetLyric.length);
    return sheetChords.map((c) => ({ symbol: c.symbol, col: Math.max(0, Math.min(targetLyric.length, Math.round(c.col * r))) }));
  }
  const wmap = new Int32Array(sw.length).fill(-1);
  for (let si = 0, dc = 0; si < sw.length; si++) {
    const a = sw[si].norm; if (!a) continue;
    for (let di = dc, lim = Math.min(dw.length, dc + 5); di < lim; di++) {
      const b = dw[di].norm;
      if (b === a || (a.length >= 4 && b.length >= 4 && (b.startsWith(a.slice(0, 4)) || a.startsWith(b.slice(0, 4))))) { wmap[si] = di; dc = di + 1; break; }
    }
  }
  const lastEnd = sw[sw.length - 1].end;
  return sheetChords.map((a) => {
    if (a.col >= lastEnd) return { symbol: a.symbol, col: targetLyric.length };
    let si = sw.length - 1; for (let i = 0; i < sw.length; i++) if (a.col < sw[i].end) { si = i; break; }
    const s = sw[si], frac = a.col > s.start && s.end > s.start ? (a.col - s.start) / (s.end - s.start) : 0, mapped = wmap[si];
    const col = mapped !== -1 ? dw[mapped].start + Math.round(frac * (dw[mapped].end - dw[mapped].start)) : Math.round((a.col / Math.max(1, sheetLyric.length)) * targetLyric.length);
    return { symbol: a.symbol, col: Math.max(0, Math.min(targetLyric.length, col)) };
  });
}

function internLine(tokens: string[], vocab: Map<string, number>): InternedLine {
  const ids = new Int32Array(tokens.length); let maskLo = 0, maskHi = 0;
  for (let i = 0; i < tokens.length; i++) {
    let id = vocab.get(tokens[i]); if (id === undefined) { id = vocab.size; vocab.set(tokens[i], id); }
    ids[i] = id; if ((id & 63) < 32) maskLo |= 1 << (id & 31); else maskHi |= 1 << (id & 31);
  }
  return { ids, maskLo, maskHi };
}

function fastDice(a: InternedLine, b: InternedLine, counts: Int32Array, minThr: number): number {
  const la = a.ids.length, lb = b.ids.length;
  if (!la || !lb || 2 * Math.min(la, lb) < minThr * (la + lb) || ((a.maskLo & b.maskLo) === 0 && (a.maskHi & b.maskHi) === 0)) return 0;
  if (la === lb && a.ids.every((v, k) => v === b.ids[k])) return 1;
  for (let k = 0; k < la; k++) counts[a.ids[k]]++;
  let inter = 0;
  for (let k = 0; k < lb; k++) { const id = b.ids[k]; if (counts[id] > 0) { inter++; counts[id]--; } }
  for (let k = 0; k < la; k++) counts[a.ids[k]] = 0;
  return (2 * inter) / (la + lb);
}

export function alignChordsToSyncedLyrics(syncedLines: SyncedLyricLine[], sheet: ParsedChordSheet): ChordAlignmentResult {
  const n = syncedLines.length;
  if (!n) return { lines: [], matchedCount: 0, totalCount: 0, matchRatio: 0, recommendSynced: false };
  const rows: SheetLyricRow[] = [];
  let pSec: string | undefined, pBar: string[] | undefined;
  for (const l of sheet.lines) {
    if (l.kind === "section" && l.section) pSec = l.section;
    else if (l.kind === "chords-only" && l.chords.length) pBar = (pBar ? [...pBar, ...l.chords.map((c) => c.symbol)] : l.chords.map((c) => c.symbol)).slice(0, 12);
    else if (l.kind === "lyric" && l.lyric.trim()) {
      const tokens = normalizeForMatch(l.lyric);
      if (tokens.length) { rows.push({ lyric: l.lyric, tokens, chords: l.chords, sectionBefore: pSec, chordBarBefore: pBar }); pSec = pBar = undefined; }
    }
  }
  if (!rows.length) return { lines: syncedLines.map((s) => ({ synced: s, chords: [], segments: [{ text: s.text }], matched: false })), matchedCount: 0, totalCount: n, matchRatio: 0, recommendSynced: false };

  const dpN = Math.min(n, 600), dpM = Math.min(rows.length, 600), vocab = new Map<string, number>();
  const lrcInt = Array.from({ length: dpN }, (_, i) => internLine(normalizeForMatch(syncedLines[i].text), vocab));
  const shInt = Array.from({ length: dpM }, (_, j) => internLine(rows[j].tokens, vocab));
  const bonus = Float32Array.from({ length: dpM }, (_, j) => (rows[j].chords.length ? 0.08 : 0));
  const counts = new Int32Array(vocab.size), cols = dpM + 1, dp = new Float32Array((dpN + 1) * cols), tr = new Uint8Array((dpN + 1) * cols);

  for (let i = 1; i <= dpN; i++) {
    const a = lrcInt[i - 1], ro = i * cols, po = (i - 1) * cols;
    for (let j = 1; j <= dpM; j++) {
      let best = dp[po + j], dir = 1;
      if (dp[ro + j - 1] > best) { best = dp[ro + j - 1]; dir = 2; }
      const sim = fastDice(a, shInt[j - 1], counts, 0.56);
      if (sim >= 0.56 && dp[po + j - 1] + sim + bonus[j - 1] > best) { best = dp[po + j - 1] + sim + bonus[j - 1]; dir = 3; }
      dp[ro + j] = best; tr[ro + j] = dir;
    }
  }

  const match = new Int32Array(n).fill(-1);
  for (let ci = dpN, cj = dpM; ci > 0 && cj > 0; ) {
    const d = tr[ci * cols + cj];
    if (d === 3) { match[ci - 1] = cj - 1; ci--; cj--; } else if (d === 1) ci--; else cj--;
  }
  for (let i = 0; i < dpN; i++) {
    if (match[i] !== -1 || lrcInt[i].ids.length < 2) continue;
    let bj = -1, bs = 0.79;
    for (let j = 0; j < dpM; j++) if (rows[j].chords.length) { const s = fastDice(lrcInt[i], shInt[j], counts, bs); if (s > bs) { bs = s; bj = j; } }
    if (bj !== -1) match[i] = bj;
  }

  const usedSec = new Set<number>(); let matchedCount = 0;
  const lines: AlignedSyncedLine[] = syncedLines.map((synced, i) => {
    const j = match[i];
    if (j === -1) return { synced, chords: [], segments: [{ text: synced.text }], matched: false };
    matchedCount++;
    const row = rows[j], chords = transferChordsToLyric(row.lyric, row.chords, synced.text), first = !usedSec.has(j);
    if (first) usedSec.add(j);
    return { synced, sectionBefore: first ? row.sectionBefore : undefined, chordBarBefore: first ? row.chordBarBefore : undefined, chords, segments: splitLyricByChords(synced.text, chords), matched: true };
  });
  const matchRatio = matchedCount / Math.max(1, n);
  return { lines, matchedCount, totalCount: n, matchRatio, recommendSynced: matchRatio >= 0.45 && matchedCount >= 3 };
}
