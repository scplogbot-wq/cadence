/** Monotonic DP fuzzy aligner (integer-interned tokens + 64-bit Bloom skip + flat typed-array DP). */
import type { SyncedLyricLine } from "../utils/format.ts";
import type { ChordAnchor, ChordLyricSegment, ParsedChordSheet } from "./parser.ts";
import { splitLyricByChords } from "./parser.ts";

export interface AlignedSyncedLine {
  synced: SyncedLyricLine;
  sectionBefore?: string;
  chordBarBefore?: string[];
  chords: ChordAnchor[];
  segments: ChordLyricSegment[];
  matched: boolean;
}

export interface ChordAlignmentResult {
  lines: AlignedSyncedLine[];
  matchedCount: number;
  totalCount: number;
  matchRatio: number;
  recommendSynced: boolean;
}

interface SheetLyricRow {
  lyric: string;
  tokens: string[];
  chords: ChordAnchor[];
  sectionBefore?: string;
  chordBarBefore?: string[];
}

interface InternedLine {
  ids: Int32Array;
  maskLo: number;
  maskHi: number;
}

const NON_ASCII_RE = /[^\x00-\x7F]/;
const DIACRITICS_RE = /[\u0300-\u036f]/g;

function normalizeBase(text: string): string {
  const s = NON_ASCII_RE.test(text) ? text.normalize("NFD").replace(DIACRITICS_RE, "") : text;
  return s.toLowerCase().replace(/[đð]/g, "d").replace(/['’]/g, "");
}

function normalizeForMatch(text: string): string[] {
  const withoutParens = text.includes("(") ? text.replace(/\([^)]*\)/g, " ").trim() : text;
  const base = withoutParens.length >= 4 ? withoutParens : text;
  const cleaned = normalizeBase(base).replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  return cleaned ? cleaned.split(" ") : [];
}

function tokenizeSpans(text: string): Array<{ norm: string; start: number; end: number }> {
  const spans: Array<{ norm: string; start: number; end: number }> = [];
  const re = /\S+/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    spans.push({ norm: normalizeBase(m[0]).replace(/[^\p{L}\p{N}]/gu, ""), start: m.index, end: m.index + m[0].length });
  }
  return spans;
}

/** Transfers chord column anchors onto target lyric preserving leading whitespace offset (TS-CE6). */
export function transferChordsToLyric(sheetLyric: string, sheetChords: ChordAnchor[], targetLyric: string): ChordAnchor[] {
  if (sheetChords.length === 0) return [];
  const trimSheet = sheetLyric.trim();
  const trimTarget = targetLyric.trim();
  if (trimSheet === trimTarget) {
    const srcLead = sheetLyric.length - sheetLyric.trimStart().length;
    const dstLead = targetLyric.length - targetLyric.trimStart().length;
    return sheetChords.map((c) => ({
      symbol: c.symbol,
      col: Math.max(0, Math.min(targetLyric.length, c.col - srcLead + dstLead)),
    }));
  }
  const srcWords = tokenizeSpans(sheetLyric);
  const dstWords = tokenizeSpans(targetLyric);
  if (srcWords.length === 0 || dstWords.length === 0) {
    const ratio = targetLyric.length / Math.max(1, sheetLyric.length);
    return sheetChords.map((c) => ({ symbol: c.symbol, col: Math.max(0, Math.min(targetLyric.length, Math.round(c.col * ratio))) }));
  }

  const wordMap = new Int32Array(srcWords.length).fill(-1);
  let dstCursor = 0;
  for (let si = 0; si < srcWords.length; si++) {
    const sw = srcWords[si].norm;
    if (!sw) continue;
    const limit = Math.min(dstWords.length, dstCursor + 5);
    for (let di = dstCursor; di < limit; di++) {
      const dw = dstWords[di].norm;
      if (dw === sw || (sw.length >= 4 && dw.length >= 4 && (dw.startsWith(sw.slice(0, 4)) || sw.startsWith(dw.slice(0, 4))))) {
        wordMap[si] = di;
        dstCursor = di + 1;
        break;
      }
    }
  }

  const lastSrcEnd = srcWords[srcWords.length - 1].end;
  return sheetChords.map((anchor) => {
    if (anchor.col >= lastSrcEnd) return { symbol: anchor.symbol, col: targetLyric.length };
    let srcIdx = srcWords.length - 1;
    for (let i = 0; i < srcWords.length; i++) if (anchor.col < srcWords[i].end) { srcIdx = i; break; }
    const sw = srcWords[srcIdx];
    const intraFrac = anchor.col > sw.start && sw.end > sw.start ? (anchor.col - sw.start) / (sw.end - sw.start) : 0;
    const mapped = wordMap[srcIdx];
    if (mapped !== -1) {
      const dw = dstWords[mapped];
      return { symbol: anchor.symbol, col: Math.max(0, Math.min(targetLyric.length, dw.start + Math.round(intraFrac * (dw.end - dw.start)))) };
    }
    return { symbol: anchor.symbol, col: Math.max(0, Math.min(targetLyric.length, Math.round((anchor.col / Math.max(1, sheetLyric.length)) * targetLyric.length))) };
  });
}

function internLine(tokens: string[], vocab: Map<string, number>): InternedLine {
  const ids = new Int32Array(tokens.length);
  let maskLo = 0;
  let maskHi = 0;
  for (let i = 0; i < tokens.length; i++) {
    let id = vocab.get(tokens[i]);
    if (id === undefined) { id = vocab.size; vocab.set(tokens[i], id); }
    ids[i] = id;
    if ((id & 63) < 32) maskLo |= 1 << (id & 31);
    else maskHi |= 1 << (id & 31);
  }
  return { ids, maskLo, maskHi };
}

/** Exact multiset Dice similarity using zero-allocation reusable count buffer & exact length/Bloom guards. */
function fastDice(a: InternedLine, b: InternedLine, counts: Int32Array, minThreshold: number): number {
  const la = a.ids.length;
  const lb = b.ids.length;
  if (la === 0 || lb === 0) return 0;
  // Exact mathematical upper bound: 2*min(la, lb) / (la + lb) < minThreshold => impossible to reach threshold.
  const minLen = la < lb ? la : lb;
  if (2 * minLen < minThreshold * (la + lb)) return 0;
  if ((a.maskLo & b.maskLo) === 0 && (a.maskHi & b.maskHi) === 0) return 0;
  if (la === lb) {
    let eq = true;
    for (let k = 0; k < la; k++) if (a.ids[k] !== b.ids[k]) { eq = false; break; }
    if (eq) return 1;
  }
  const aIds = a.ids;
  const bIds = b.ids;
  for (let k = 0; k < la; k++) counts[aIds[k]]++;
  let inter = 0;
  for (let k = 0; k < lb; k++) {
    const id = bIds[k];
    if (counts[id] > 0) { inter++; counts[id]--; }
  }
  for (let k = 0; k < la; k++) counts[aIds[k]] = 0;
  return (2 * inter) / (la + lb);
}

export function alignChordsToSyncedLyrics(syncedLines: SyncedLyricLine[], sheet: ParsedChordSheet): ChordAlignmentResult {
  const n = syncedLines.length;
  if (n === 0) return { lines: [], matchedCount: 0, totalCount: 0, matchRatio: 0, recommendSynced: false };

  const sheetRows: SheetLyricRow[] = [];
  let pendingSection: string | undefined;
  let pendingChordBar: string[] | undefined;
  for (const line of sheet.lines) {
    if (line.kind === "section" && line.section) pendingSection = line.section;
    else if (line.kind === "chords-only" && line.chords.length > 0) {
      const syms = line.chords.map((c) => c.symbol);
      pendingChordBar = pendingChordBar ? [...pendingChordBar, ...syms].slice(0, 12) : syms;
    } else if (line.kind === "lyric" && line.lyric.trim()) {
      const tokens = normalizeForMatch(line.lyric);
      if (tokens.length > 0) {
        sheetRows.push({ lyric: line.lyric, tokens, chords: line.chords, sectionBefore: pendingSection, chordBarBefore: pendingChordBar });
        pendingSection = undefined;
        pendingChordBar = undefined;
      }
    }
  }

  const m = sheetRows.length;
  if (m === 0) {
    return {
      lines: syncedLines.map((s) => ({ synced: s, chords: [], segments: [{ text: s.text }], matched: false })),
      matchedCount: 0, totalCount: n, matchRatio: 0, recommendSynced: false,
    };
  }

  const MAX_ALIGN_LINES = 600;
  const dpN = Math.min(n, MAX_ALIGN_LINES);
  const dpM = Math.min(m, MAX_ALIGN_LINES);

  const vocab = new Map<string, number>();
  const lrcInt: InternedLine[] = new Array(dpN);
  for (let i = 0; i < dpN; i++) lrcInt[i] = internLine(normalizeForMatch(syncedLines[i].text), vocab);
  const sheetInt: InternedLine[] = new Array(dpM);
  const sheetBonus = new Float32Array(dpM);
  for (let j = 0; j < dpM; j++) {
    sheetInt[j] = internLine(sheetRows[j].tokens, vocab);
    sheetBonus[j] = sheetRows[j].chords.length > 0 ? 0.08 : 0;
  }

  const counts = new Int32Array(vocab.size);
  const cols = dpM + 1;
  const dp = new Float32Array((dpN + 1) * cols);
  const trace = new Uint8Array((dpN + 1) * cols);

  for (let i = 1; i <= dpN; i++) {
    const a = lrcInt[i - 1];
    const rowOff = i * cols;
    const prevOff = (i - 1) * cols;
    for (let j = 1; j <= dpM; j++) {
      let best = dp[prevOff + j];
      let dir = 1;
      const skipSheet = dp[rowOff + j - 1];
      if (skipSheet > best) { best = skipSheet; dir = 2; }
      const sim = fastDice(a, sheetInt[j - 1], counts, 0.56);
      if (sim >= 0.56) {
        const matchScore = dp[prevOff + j - 1] + sim + sheetBonus[j - 1];
        if (matchScore > best) { best = matchScore; dir = 3; }
      }
      dp[rowOff + j] = best;
      trace[rowOff + j] = dir;
    }
  }

  const matchForLrc = new Int32Array(n).fill(-1);
  for (let ci = dpN, cj = dpM; ci > 0 && cj > 0; ) {
    const d = trace[ci * cols + cj];
    if (d === 3) { matchForLrc[ci - 1] = cj - 1; ci--; cj--; }
    else if (d === 1) ci--;
    else cj--;
  }

  for (let i = 0; i < dpN; i++) {
    if (matchForLrc[i] !== -1 || lrcInt[i].ids.length < 2) continue;
    let bestJ = -1;
    let bestSim = 0.79;
    for (let j = 0; j < dpM; j++) {
      if (sheetRows[j].chords.length === 0) continue;
      const sim = fastDice(lrcInt[i], sheetInt[j], counts, bestSim);
      if (sim > bestSim) { bestSim = sim; bestJ = j; }
    }
    if (bestJ !== -1) matchForLrc[i] = bestJ;
  }

  const usedSectionRows = new Set<number>();
  let matchedCount = 0;
  const aligned: AlignedSyncedLine[] = syncedLines.map((synced, i) => {
    const j = matchForLrc[i];
    if (j === -1) return { synced, chords: [], segments: [{ text: synced.text }], matched: false };
    matchedCount += 1;
    const row = sheetRows[j];
    const transferred = transferChordsToLyric(row.lyric, row.chords, synced.text);
    const firstUse = !usedSectionRows.has(j);
    if (firstUse) usedSectionRows.add(j);
    return {
      synced,
      sectionBefore: firstUse ? row.sectionBefore : undefined,
      chordBarBefore: firstUse ? row.chordBarBefore : undefined,
      chords: transferred,
      segments: splitLyricByChords(synced.text, transferred),
      matched: true,
    };
  });

  const matchRatio = matchedCount / Math.max(1, n);
  return { lines: aligned, matchedCount, totalCount: n, matchRatio, recommendSynced: matchRatio >= 0.45 && matchedCount >= 3 };
}
