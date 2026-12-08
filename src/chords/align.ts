/**
 * Monotonic DP fuzzy aligner fusing verified chord sheet lines onto LRCLIB synced lyrics.
 * Maps chord columns onto exact words/syllables in each timestamped lyric line,
 * preserves section headers & intro/interlude chord bars, and recovers repeated choruses.
 */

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
  normTokens: string[];
  chords: ChordAnchor[];
  sectionBefore?: string;
  chordBarBefore?: string[];
}

interface WordSpan {
  norm: string;
  start: number;
  end: number;
}

function normalizeForMatch(text: string): string[] {
  // Strip parenthetical backing vocals only when outer text remains non-empty
  const withoutParens = text.replace(/\([^)]*\)/g, " ").trim();
  const base = withoutParens.length >= 4 ? withoutParens : text;
  const cleaned = base
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9\u3040-\u9fff\uac00-\ud7af]+/g, " ")
    .trim();
  return cleaned ? cleaned.split(/\s+/) : [];
}

function diceSimilarity(a: string[], b: string[]): number {
  if (a.length === 0 || b.length === 0) return 0;
  if (a.length === b.length && a.every((v, i) => v === b[i])) return 1;
  const counts = new Map<string, number>();
  for (const tok of a) counts.set(tok, (counts.get(tok) ?? 0) + 1);
  let inter = 0;
  for (const tok of b) {
    const c = counts.get(tok) ?? 0;
    if (c > 0) {
      inter += 1;
      counts.set(tok, c - 1);
    }
  }
  return (2 * inter) / (a.length + b.length);
}

function tokenizeSpans(text: string): WordSpan[] {
  const spans: WordSpan[] = [];
  const re = /\S+/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const norm = m[0]
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/['’]/g, "")
      .replace(/[^a-z0-9\u3040-\u9fff\uac00-\ud7af]/g, "");
    spans.push({ norm, start: m.index, end: m.index + m[0].length });
  }
  return spans;
}

/**
 * Transfers chord column anchors from a chord-sheet lyric onto a slightly differently
 * punctuated or spelled LRCLIB lyric line via monotonic word alignment.
 */
export function transferChordsToLyric(
  sheetLyric: string,
  sheetChords: ChordAnchor[],
  targetLyric: string,
): ChordAnchor[] {
  if (sheetChords.length === 0) return [];
  const trimSheet = sheetLyric.trim();
  const trimTarget = targetLyric.trim();
  if (trimSheet === trimTarget) {
    const leadShift = sheetLyric.length - sheetLyric.trimStart().length;
    return sheetChords.map((c) => ({
      symbol: c.symbol,
      col: Math.max(0, Math.min(trimTarget.length, c.col - leadShift)),
    }));
  }

  const srcWords = tokenizeSpans(sheetLyric);
  const dstWords = tokenizeSpans(targetLyric);
  if (srcWords.length === 0 || dstWords.length === 0) {
    const ratio = targetLyric.length / Math.max(1, sheetLyric.length);
    return sheetChords.map((c) => ({
      symbol: c.symbol,
      col: Math.max(0, Math.min(targetLyric.length, Math.round(c.col * ratio))),
    }));
  }

  // Map each source word index to its best monotonic destination word index
  const wordMap = new Map<number, number>();
  let dstCursor = 0;
  for (let si = 0; si < srcWords.length; si++) {
    const sw = srcWords[si].norm;
    if (!sw) continue;
    let found = -1;
    const limit = Math.min(dstWords.length, dstCursor + 5);
    for (let di = dstCursor; di < limit; di++) {
      const dw = dstWords[di].norm;
      if (dw === sw || (sw.length >= 4 && dw.length >= 4 && (dw.startsWith(sw.slice(0, 4)) || sw.startsWith(dw.slice(0, 4))))) {
        found = di;
        break;
      }
    }
    if (found !== -1) {
      wordMap.set(si, found);
      dstCursor = found + 1;
    }
  }

  return sheetChords.map((anchor) => {
    // Trailing chord past last source word
    const lastSrc = srcWords[srcWords.length - 1];
    if (anchor.col >= lastSrc.end) {
      return { symbol: anchor.symbol, col: targetLyric.length };
    }

    // Find the source word containing or immediately following anchor.col
    let srcIdx = srcWords.findIndex((w) => anchor.col < w.end);
    if (srcIdx === -1) srcIdx = srcWords.length - 1;
    const sw = srcWords[srcIdx];
    const intraFrac =
      anchor.col > sw.start && sw.end > sw.start
        ? (anchor.col - sw.start) / (sw.end - sw.start)
        : 0;

    const mappedDst = wordMap.get(srcIdx);
    if (mappedDst !== undefined) {
      const dw = dstWords[mappedDst];
      const offset = Math.round(intraFrac * (dw.end - dw.start));
      return {
        symbol: anchor.symbol,
        col: Math.max(0, Math.min(targetLyric.length, dw.start + offset)),
      };
    }

    // Proportional fallback when a word didn't match verbatim
    const frac = anchor.col / Math.max(1, sheetLyric.length);
    return {
      symbol: anchor.symbol,
      col: Math.max(0, Math.min(targetLyric.length, Math.round(frac * targetLyric.length))),
    };
  });
}

export function alignChordsToSyncedLyrics(
  syncedLines: SyncedLyricLine[],
  sheet: ParsedChordSheet,
): ChordAlignmentResult {
  if (syncedLines.length === 0) {
    return { lines: [], matchedCount: 0, totalCount: 0, matchRatio: 0, recommendSynced: false };
  }

  // Flatten lyric rows from parsed sheet, carrying preceding section headers and chord-only bars
  const sheetRows: SheetLyricRow[] = [];
  let pendingSection: string | undefined;
  let pendingChordBar: string[] | undefined;

  for (const line of sheet.lines) {
    if (line.kind === "section" && line.section) {
      pendingSection = line.section;
    } else if (line.kind === "chords-only" && line.chords.length > 0) {
      const syms = line.chords.map((c) => c.symbol);
      pendingChordBar = pendingChordBar ? [...pendingChordBar, ...syms].slice(0, 12) : syms;
    } else if (line.kind === "lyric" && line.lyric.trim()) {
      const normTokens = normalizeForMatch(line.lyric);
      if (normTokens.length > 0) {
        sheetRows.push({
          lyric: line.lyric,
          normTokens,
          chords: line.chords,
          sectionBefore: pendingSection,
          chordBarBefore: pendingChordBar,
        });
        pendingSection = undefined;
        pendingChordBar = undefined;
      }
    }
  }

  if (sheetRows.length === 0) {
    return {
      lines: syncedLines.map((s) => ({
        synced: s,
        chords: [],
        segments: [{ text: s.text }],
        matched: false,
      })),
      matchedCount: 0,
      totalCount: syncedLines.length,
      matchRatio: 0,
      recommendSynced: false,
    };
  }

  const lrcTokens = syncedLines.map((l) => normalizeForMatch(l.text));
  const n = syncedLines.length;
  const m = sheetRows.length;

  // Monotonic DP alignment (O(n*m); song lengths are ~40-120 lines so <1ms)
  // shortcut: O(n*m) DP is <1ms for songs under ~250 lines; band-limit if ever used on long operas.
  const dp = Array.from({ length: n + 1 }, () => new Float32Array(m + 1));
  const trace = Array.from({ length: n + 1 }, () => new Uint8Array(m + 1)); // 1=up(skip lrc), 2=left(skip sheet), 3=diag(match)

  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      const skipLrc = dp[i - 1][j];
      const skipSheet = dp[i][j - 1];
      let best = skipLrc;
      let dir = 1;
      if (skipSheet > best) {
        best = skipSheet;
        dir = 2;
      }
      const sim = diceSimilarity(lrcTokens[i - 1], sheetRows[j - 1].normTokens);
      if (sim >= 0.56) {
        const matchScore = dp[i - 1][j - 1] + sim + (sheetRows[j - 1].chords.length > 0 ? 0.08 : 0);
        if (matchScore > best) {
          best = matchScore;
          dir = 3;
        }
      }
      dp[i][j] = best;
      trace[i][j] = dir;
    }
  }

  const matchForLrc = new Int32Array(n).fill(-1);
  let ci = n;
  let cj = m;
  while (ci > 0 && cj > 0) {
    const d = trace[ci][cj];
    if (d === 3) {
      matchForLrc[ci - 1] = cj - 1;
      ci -= 1;
      cj -= 1;
    } else if (d === 1) {
      ci -= 1;
    } else {
      cj -= 1;
    }
  }

  // Repeated-section recovery: recover unmatched lines (e.g. second Chorus abbreviated on chart)
  // only when text similarity >= 0.80 against a chorded row in the sheet.
  for (let i = 0; i < n; i++) {
    if (matchForLrc[i] !== -1 || lrcTokens[i].length < 2) continue;
    let bestJ = -1;
    let bestSim = 0.79;
    for (let j = 0; j < m; j++) {
      if (sheetRows[j].chords.length === 0) continue;
      const sim = diceSimilarity(lrcTokens[i], sheetRows[j].normTokens);
      if (sim > bestSim) {
        bestSim = sim;
        bestJ = j;
      }
    }
    if (bestJ !== -1) {
      matchForLrc[i] = bestJ;
    }
  }

  const usedSectionRows = new Set<number>();
  let matchedCount = 0;
  const aligned: AlignedSyncedLine[] = syncedLines.map((synced, i) => {
    const j = matchForLrc[i];
    if (j === -1) {
      return {
        synced,
        chords: [],
        segments: [{ text: synced.text }],
        matched: false,
      };
    }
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
  return {
    lines: aligned,
    matchedCount,
    totalCount: n,
    matchRatio,
    recommendSynced: matchRatio >= 0.45 && matchedCount >= 3,
  };
}
