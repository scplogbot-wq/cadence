/** Music theory engine: strict O(n) chord parser, key-aware transposition, voicings & previewer. */
import type { ChordInstrument, ChordVoicing } from "../api/bridge";

const SHARP_NOTES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"] as const;
const FLAT_NOTES = ["C", "Db", "D", "Eb", "E", "F", "Gb", "G", "Ab", "A", "Bb", "B"] as const;
const NOTE_TO_PC: Record<string, number> = {
  C: 0, "B#": 0, "C#": 1, Db: 1, D: 2, "D#": 3, Eb: 3, E: 4, Fb: 4,
  "E#": 5, F: 5, "F#": 6, Gb: 6, G: 7, "G#": 8, Ab: 8, A: 9, "A#": 10, Bb: 10, B: 11, Cb: 11,
};
const FLAT_MAJOR_PCS = new Set([5, 10, 3, 8, 1, 6]);
const FLAT_MINOR_PCS = new Set([2, 7, 0, 5, 10, 3]);
const NC_RE = /^N\.?C\.?$/i;
const CHORD_SPLIT_RE = /^([A-G][#b]?)((?:6\/9|[^/])*)(?:\/([A-G][#b]?))?$/;
// Strictly LL(1) disjoint-prefix quality regex — zero catastrophic backtracking (O(n) worst-case).
const QUALITY_TOK_RE = /^(?:6\/9|m(?:aj|in)?|dim|a(?:ug|dd)|sus|M|Δ|°|ø|\+|-|[#b]\d|\d|\([^()]{1,10}\))+$/;
const VALID_EXT_RE = /^(?:m(?:aj|in)?|dim|a(?:ug|dd)|sus|M|Δ|°|ø|\+|-)?(?:6\/9|11|13|[245679])?(?:(?:m(?:aj|in)?|dim|a(?:ug|dd)|sus|[#b+-])?(?:11|13|[245679]))*\+?(?:\([^()]{1,10}\))?$/;

export interface ParsedChord {
  raw: string;
  root: string;
  rootPc: number;
  quality: string;
  bass?: string;
  bassPc?: number;
}

/** Case-sensitive minor check: `"M"`/`"M7"`/`"M9"`/`"maj"` are MAJOR, `"m"`/`"min"`/`"-"` are minor (TS-CE1/2/3). */
export function isMinorQuality(quality: string): boolean {
  if (!quality) return false;
  if (quality.startsWith("M") || quality.startsWith("Δ")) return false;
  const low = quality.toLowerCase();
  if (low.startsWith("maj")) return false;
  return quality.startsWith("m") || low.startsWith("min") || quality.startsWith("-");
}

export function isValidChordSymbol(token: string): boolean {
  const clean = token.trim();
  if (!clean || clean.length > 18) return false;
  if (NC_RE.test(clean)) return true;
  const parsed = parseChordSymbol(clean);
  if (!parsed) return false;
  return !parsed.quality || VALID_EXT_RE.test(parsed.quality);
}

export function parseChordSymbol(symbol: string): ParsedChord | null {
  const clean = symbol.trim();
  if (!clean || clean.length > 24 || NC_RE.test(clean)) return null;
  const m = CHORD_SPLIT_RE.exec(clean);
  if (!m) return null;
  const root = m[1];
  const rootPc = NOTE_TO_PC[root];
  if (rootPc === undefined) return null;
  const quality = (m[2] || "").trim();
  if (quality && !QUALITY_TOK_RE.test(quality)) return null;
  const bass = m[3];
  return { raw: clean, root, rootPc, quality, bass, bassPc: bass ? NOTE_TO_PC[bass] : undefined };
}

export function pcToNote(pc: number, preferFlats = false): string {
  const norm = ((Math.trunc(pc) % 12) + 12) % 12;
  return preferFlats ? FLAT_NOTES[norm] : SHARP_NOTES[norm];
}

export function shouldUseFlatsForKey(key: string | null | undefined, semitones = 0): boolean {
  if (!key) return false;
  const parsed = parseChordSymbol(key);
  if (!parsed) return false;
  const targetPc = (((parsed.rootPc + Math.trunc(semitones)) % 12) + 12) % 12;
  return isMinorQuality(parsed.quality) ? FLAT_MINOR_PCS.has(targetPc) : FLAT_MAJOR_PCS.has(targetPc);
}

export function transposeChord(symbol: string, semitones: number, preferFlats = false): string {
  const clean = symbol.trim();
  if (semitones === 0 || NC_RE.test(clean)) return clean;
  const parsed = parseChordSymbol(clean);
  if (!parsed) return clean;
  const nextRoot = pcToNote(parsed.rootPc + semitones, preferFlats);
  const nextBass = parsed.bassPc !== undefined ? `/${pcToNote(parsed.bassPc + semitones, preferFlats)}` : "";
  return `${nextRoot}${parsed.quality}${nextBass}`;
}

const EXACT_INTERVALS: Record<string, number[]> = {
  "": [0, 4, 7], M: [0, 4, 7], maj: [0, 4, 7],
  m: [0, 3, 7], min: [0, 3, 7], "-": [0, 3, 7],
  "7": [0, 4, 7, 10], "7+": [0, 4, 8, 10], "5": [0, 7], "6": [0, 4, 7, 9], M6: [0, 4, 7, 9], m6: [0, 3, 7, 9],
  "6/9": [0, 4, 7, 9, 14], "m6/9": [0, 3, 7, 9, 14],
  maj7: [0, 4, 7, 11], M7: [0, 4, 7, 11], "Δ7": [0, 4, 7, 11], "Δ": [0, 4, 7, 11],
  "m7+": [0, 3, 7, 11], mmaj7: [0, 3, 7, 11], "m(maj7)": [0, 3, 7, 11], minmaj7: [0, 3, 7, 11],
  m7: [0, 3, 7, 10], min7: [0, 3, 7, 10], "-7": [0, 3, 7, 10],
  sus2: [0, 2, 7], sus4: [0, 5, 7], sus: [0, 5, 7], "7sus4": [0, 5, 7, 10], "9sus4": [0, 5, 7, 10],
  add9: [0, 4, 7, 14], add2: [0, 4, 7, 14], Madd9: [0, 4, 7, 14], madd9: [0, 3, 7, 14],
  dim: [0, 3, 6], "°": [0, 3, 6], dim7: [0, 3, 6, 9], "°7": [0, 3, 6, 9],
  m7b5: [0, 3, 6, 10], "m7(b5)": [0, 3, 6, 10], "ø": [0, 3, 6, 10], "ø7": [0, 3, 6, 10],
  aug: [0, 4, 8], "+": [0, 4, 8],
  "9": [0, 4, 7, 10, 14], m9: [0, 3, 7, 10, 14], min9: [0, 3, 7, 10, 14],
  maj9: [0, 4, 7, 11, 14], M9: [0, 4, 7, 11, 14], "Δ9": [0, 4, 7, 11, 14],
  "13": [0, 4, 7, 10, 21],
};

export function getChordIntervals(quality: string): number[] {
  // Check exact case-sensitive match first so M / M7 / M9 never collide with m / m7 / m9 (TS-CE1/2).
  if (EXACT_INTERVALS[quality]) return EXACT_INTERVALS[quality];
  if (!quality.startsWith("M")) {
    const low = quality.toLowerCase();
    if (EXACT_INTERVALS[low]) return EXACT_INTERVALS[low];
  }
  return isMinorQuality(quality) ? [0, 3, 7] : [0, 4, 7];
}

export function getChordNoteNames(symbol: string, preferFlats = false): string[] {
  const parsed = parseChordSymbol(symbol);
  if (!parsed) return [];
  const seen = new Set<number>();
  const out: string[] = [];
  if (parsed.bassPc !== undefined && parsed.bassPc !== parsed.rootPc) {
    seen.add(parsed.bassPc);
    out.push(pcToNote(parsed.bassPc, preferFlats));
  }
  for (const iv of getChordIntervals(parsed.quality)) {
    const pc = (parsed.rootPc + iv) % 12;
    if (!seen.has(pc)) { seen.add(pc); out.push(pcToNote(pc, preferFlats)); }
  }
  return out;
}

export function getChordMidiNotes(symbol: string, octaveBase = 48): number[] {
  const parsed = parseChordSymbol(symbol);
  if (!parsed) return [60, 64, 67];
  const notes = getChordIntervals(parsed.quality).map((iv) => octaveBase + parsed.rootPc + iv);
  if (parsed.bassPc !== undefined && parsed.bassPc !== parsed.rootPc) notes.unshift(octaveBase - 12 + parsed.bassPc);
  return notes;
}

const GUITAR_OPEN: Record<string, number[]> = {
  C: [-1, 3, 2, 0, 1, 0], Cmaj7: [-1, 3, 2, 0, 0, 0], Cadd9: [-1, 3, 2, 0, 3, 3], C7: [-1, 3, 2, 3, 1, 0],
  D: [-1, -1, 0, 2, 3, 2], Dm: [-1, -1, 0, 2, 3, 1], D7: [-1, -1, 0, 2, 1, 2], Dsus4: [-1, -1, 0, 2, 3, 3],
  Dsus2: [-1, -1, 0, 2, 3, 0], Dmaj7: [-1, -1, 0, 2, 2, 2], "D/F#": [2, 0, 0, 2, 3, 2], Dm7: [-1, -1, 0, 2, 1, 1],
  E: [0, 2, 2, 1, 0, 0], Em: [0, 2, 2, 0, 0, 0], Em7: [0, 2, 2, 0, 3, 3], E7: [0, 2, 0, 1, 0, 0],
  Emaj7: [0, 2, 1, 1, 0, 0], "E/G#": [4, 2, 2, 1, 0, 0], F: [1, 3, 3, 2, 1, 1], Fmaj7: [-1, -1, 3, 2, 1, 0],
  Fm: [1, 3, 3, 1, 1, 1], Fm7: [1, 3, 1, 1, 1, 1], G: [3, 2, 0, 0, 0, 3], G7: [3, 2, 0, 0, 0, 1],
  "G/B": [-1, 2, 0, 0, 3, 3], "G/F#": [2, -1, 0, 0, 3, 3], G6: [3, 2, 0, 0, 0, 0], Gmaj7: [3, 2, 0, 0, 0, 2],
  Gm: [3, 5, 5, 3, 3, 3], Gm7: [3, 5, 3, 3, 3, 3], A: [-1, 0, 2, 2, 2, 0], Am: [-1, 0, 2, 2, 1, 0],
  Am7: [-1, 0, 2, 0, 1, 0], A7: [-1, 0, 2, 0, 2, 0], A7sus4: [-1, 0, 2, 0, 3, 3], Amaj7: [-1, 0, 2, 1, 2, 0],
  Asus4: [-1, 0, 2, 2, 3, 0], B: [-1, 2, 4, 4, 4, 2], Bm: [-1, 2, 4, 4, 3, 2], B7: [-1, 2, 1, 2, 0, 2],
  Bm7: [-1, 2, 4, 2, 3, 2], "F#": [2, 4, 4, 3, 2, 2], "F#m": [2, 4, 4, 2, 2, 2], "F#m7": [2, 4, 2, 2, 2, 2],
  "F#sus4": [2, 4, 4, 4, 2, 2], "C#m": [-1, 4, 6, 6, 5, 4], "C#m7": [-1, 4, 6, 4, 5, 4], "C#7": [-1, 4, 6, 4, 6, 4],
  Bb: [-1, 1, 3, 3, 3, 1], Bbmaj7: [-1, 1, 3, 2, 3, 1], Bbm: [-1, 1, 3, 3, 2, 1], Eb: [-1, 6, 8, 8, 8, 6],
  Ebmaj7: [-1, 6, 8, 7, 8, 6], Ab: [4, 6, 6, 5, 4, 4], Abmaj7: [4, 6, 5, 5, 4, 4], Db: [-1, 4, 6, 6, 6, 4],
  Gb: [2, 4, 4, 3, 2, 2], Cm: [-1, 3, 5, 5, 4, 3], Cm7: [-1, 3, 5, 3, 4, 3],
};

const UKULELE_OPEN: Record<string, number[]> = {
  C: [0, 0, 0, 3], Cmaj7: [0, 0, 0, 2], Cadd9: [0, 2, 0, 3], D: [2, 2, 2, 0], Dm: [2, 2, 1, 0],
  D7: [2, 2, 2, 3], Dsus4: [0, 2, 3, 0], Dmaj7: [2, 2, 2, 4], E: [4, 4, 4, 2], Em: [0, 4, 3, 2],
  Em7: [0, 2, 0, 2], E7: [1, 2, 0, 2], F: [2, 0, 1, 0], Fmaj7: [2, 4, 1, 3], Fm: [1, 0, 1, 3],
  G: [0, 2, 3, 2], G7: [0, 2, 1, 2], A: [2, 1, 0, 0], Am: [2, 0, 0, 0], Am7: [0, 0, 0, 0],
  A7: [0, 1, 0, 0], A7sus4: [0, 2, 0, 0], Amaj7: [1, 1, 0, 0], B: [4, 3, 2, 2], Bm: [4, 2, 2, 2],
  Bm7: [2, 2, 2, 2], Bb: [3, 2, 1, 1], "F#m": [2, 1, 2, 0], "C#m": [6, 4, 4, 4],
};

export function resolveGuitarVoicing(symbol: string, chartVoicings?: Record<string, ChordVoicing[]>, useChartVoicing = true): ChordVoicing {
  const direct = useChartVoicing ? chartVoicings?.[symbol] : undefined;
  if (direct && direct.length > 0 && direct[0].frets.length === 6) return direct[0];
  const frets = getGuitarFrets(symbol);
  const pos = frets.filter((f) => f > 0);
  const maxFret = pos.length ? Math.max(...pos) : 3;
  const minFret = pos.length ? Math.min(...pos) : 1;
  return { frets, fingers: [0, 0, 0, 0, 0, 0], baseFret: maxFret > 4 ? minFret : 1, barres: [] };
}

export function getGuitarFrets(symbol: string): number[] {
  if (GUITAR_OPEN[symbol]) return GUITAR_OPEN[symbol];
  const parsed = parseChordSymbol(symbol);
  if (!parsed) return [-1, 3, 2, 0, 1, 0];
  const hit = GUITAR_OPEN[`${pcToNote(parsed.rootPc, false)}${parsed.quality}`]
    ?? GUITAR_OPEN[`${pcToNote(parsed.rootPc, true)}${parsed.quality}`];
  if (hit) return hit;

  const qRaw = parsed.quality;
  const qLow = qRaw.toLowerCase();
  const isHalfDim = qLow.includes("m7b5") || qLow.includes("m7(b5)") || qRaw.includes("ø");
  const isDim7 = !isHalfDim && (qLow.includes("dim7") || qRaw.includes("°7"));
  const isDim = !isHalfDim && !isDim7 && (qLow.includes("dim") || qRaw.includes("°"));
  const minor = isMinorQuality(qRaw);
  const isAug = qLow.includes("aug") || (qRaw.includes("+") && !minor);
  const isSus2 = qLow.includes("sus2");
  const isSus4 = !isSus2 && (qLow.includes("sus4") || qLow === "sus");
  const maj7 = qLow.includes("maj7") || qRaw.includes("M7") || qRaw.includes("Δ");
  const dom7 = qRaw.includes("7") && !maj7 && !isDim7 && !isHalfDim;

  if (isSus2) {
    const fA = (parsed.rootPc - 9 + 12) % 12;
    const fD = (parsed.rootPc - 2 + 12) % 12;
    if (fA <= fD) return [-1, fA, fA + 2, fA + 2, fA, fA];
    return [-1, -1, fD, fD + 2, fD + 3, fD];
  }

  const fretE = (parsed.rootPc - 4 + 12) % 12 || 12;
  const fretA = (parsed.rootPc - 9 + 12) % 12 || 12;
  if (fretA < fretE && fretA <= 7) {
    const f = fretA;
    if (isHalfDim) return [-1, f, f + 1, f, f + 1, -1];
    if (isDim7) return [-1, f, f + 1, f - 1, f + 1, -1];
    if (isDim) return [-1, f, f + 1, f + 2, f + 1, -1];
    if (isAug) return [-1, f, f + 3, f + 2, f + 2, -1];
    if (isSus4 && dom7) return [-1, f, f + 2, f, f + 3, f];
    if (isSus4) return [-1, f, f + 2, f + 2, f + 3, f];
    if (minor && dom7) return [-1, f, f + 2, f, f + 1, f];
    if (minor) return [-1, f, f + 2, f + 2, f + 1, f];
    if (maj7) return [-1, f, f + 2, f + 1, f + 2, f];
    if (dom7) return [-1, f, f + 2, f, f + 2, f];
    return [-1, f, f + 2, f + 2, f + 2, f];
  }
  const f = fretE;
  if (isHalfDim) return [f, -1, f, f, f - 1, -1];
  if (isDim7) return [f, -1, f - 1, f, f - 1, -1];
  if (isDim) return [f, f + 1, f + 2, f, -1, -1];
  if (isAug) return [f, -1, f + 2, f + 1, f + 1, -1];
  if (isSus4 && dom7) return [f, f + 2, f, f + 2, f, f];
  if (isSus4) return [f, f + 2, f + 2, f + 2, f, f];
  if (minor && dom7) return [f, f + 2, f, f, f, f];
  if (minor) return [f, f + 2, f + 2, f, f, f];
  if (maj7) return [f, f + 2, f + 1, f + 1, f, f];
  if (dom7) return [f, f + 2, f, f + 1, f, f];
  return [f, f + 2, f + 2, f + 1, f, f];
}

export function getPianoChordKeys(symbol: string): number[] {
  const parsed = parseChordSymbol(symbol);
  if (!parsed) return [0, 4, 7];
  const pcs = new Set(getChordIntervals(parsed.quality).map((iv) => (parsed.rootPc + iv) % 12));
  if (parsed.bassPc !== undefined) pcs.add(parsed.bassPc % 12);
  return Array.from(pcs).sort((a, b) => a - b);
}

const UKE_OPEN_PCS = [7, 0, 4, 9] as const;

/** TS-CE4 / Bug #80: searches chromatic frets 0..11 with ergonomic scoring so every string sounds a chord tone while covering root + 3rd + 7th. */
export function getUkuleleVoicing(symbol: string): number[] {
  if (UKULELE_OPEN[symbol]) return UKULELE_OPEN[symbol];
  const parsed = parseChordSymbol(symbol);
  if (!parsed) return [0, 0, 0, 3];
  const openHit = UKULELE_OPEN[`${pcToNote(parsed.rootPc, false)}${parsed.quality}`]
    ?? UKULELE_OPEN[`${pcToNote(parsed.rootPc, true)}${parsed.quality}`];
  if (openHit) return openHit;

  const intervals = getChordIntervals(parsed.quality);
  const intervalMod = new Set(intervals.map((iv) => ((iv % 12) + 12) % 12));
  const chordPcs = new Set(intervals.map((iv) => (parsed.rootPc + iv) % 12));
  const rootPc = parsed.rootPc;
  const thirdPc = intervalMod.has(3)
    ? (rootPc + 3) % 12
    : intervalMod.has(4)
      ? (rootPc + 4) % 12
      : intervalMod.has(2)
        ? (rootPc + 2) % 12
        : intervalMod.has(5)
          ? (rootPc + 5) % 12
          : null;
  const seventhPc = intervalMod.has(10)
    ? (rootPc + 10) % 12
    : intervalMod.has(11)
      ? (rootPc + 11) % 12
      : intervalMod.has(9)
        ? (rootPc + 9) % 12
        : null;
  const alteredFifthPc = intervalMod.has(6)
    ? (rootPc + 6) % 12
    : intervalMod.has(8)
      ? (rootPc + 8) % 12
      : null;
  const fifthPc = intervalMod.has(7) ? (rootPc + 7) % 12 : null;

  const candidates: number[][] = UKE_OPEN_PCS.map((openPc) => {
    const frets: number[] = [];
    for (let fret = 0; fret < 12; fret++) {
      if (chordPcs.has((openPc + fret) % 12)) frets.push(fret);
    }
    return frets.length > 0 ? frets : [-1];
  });

  let best: number[] = [candidates[0][0], candidates[1][0], candidates[2][0], candidates[3][0]];
  let bestScore = -Infinity;

  for (const f0 of candidates[0]) {
    for (const f1 of candidates[1]) {
      for (const f2 of candidates[2]) {
        for (const f3 of candidates[3]) {
          let minPos = Infinity;
          let maxPos = 0;
          let maxFret = 0;
          let openCount = 0;
          let fretSum = 0;
          const sounded = new Set<number>();
          const fs = [f0, f1, f2, f3];
          for (let s = 0; s < 4; s++) {
            const f = fs[s];
            if (f >= 0) {
              sounded.add((UKE_OPEN_PCS[s] + f) % 12);
              fretSum += f;
              if (f > maxFret) maxFret = f;
              if (f === 0) openCount++;
              else {
                if (f < minPos) minPos = f;
                if (f > maxPos) maxPos = f;
              }
            }
          }
          const span = minPos === Infinity ? 0 : maxPos - minPos;
          let score = sounded.size * 12 + openCount * 2 - maxFret * 2.5 - span * 3 - fretSum * 0.4;
          if (span > 4) score -= 120 * (span - 4);
          if (sounded.has(rootPc)) score += 42;
          if (thirdPc !== null && sounded.has(thirdPc)) score += 40;
          if (seventhPc !== null && sounded.has(seventhPc)) score += 38;
          if (alteredFifthPc !== null && sounded.has(alteredFifthPc)) score += 32;
          if (fifthPc !== null && sounded.has(fifthPc)) score += 10;
          if (score > bestScore) {
            bestScore = score;
            best = fs;
          }
        }
      }
    }
  }
  return best;
}

let previewCtx: AudioContext | null = null;
let previewSuspendTimer: number | null = null;
let previewVolume = 0.85;
let previewMuted = false;

export function setChordPreviewAudioPrefs(volume: number, muted: boolean): void {
  previewVolume = Number.isFinite(volume) ? Math.max(0, Math.min(1, volume)) : 0.85;
  previewMuted = Boolean(muted);
}

export function closeChordPreviewAudio(): void {
  if (previewSuspendTimer !== null) { window.clearTimeout(previewSuspendTimer); previewSuspendTimer = null; }
  if (previewCtx && previewCtx.state !== "closed") void previewCtx.close().catch(() => {});
  previewCtx = null;
}

export function previewChordAudio(symbol: string, instrument: ChordInstrument): void {
  if (typeof window === "undefined" || NC_RE.test(symbol.trim()) || previewMuted || previewVolume <= 0.001) return;
  const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) return;
  if (!previewCtx || previewCtx.state === "closed") {
    try { previewCtx = new AudioCtx(); } catch { return; }
  }
  const ctx = previewCtx;
  const schedule = () => {
    if (ctx.state === "closed") return;
    const now = ctx.currentTime;
    const midiNotes = getChordMidiNotes(symbol, instrument === "ukulele" ? 60 : 48);
    const stagger = instrument === "piano" ? 0.008 : 0.024;
    const peakGain = (0.11 / Math.sqrt(midiNotes.length)) * previewVolume;
    midiNotes.forEach((midi, idx) => {
      const start = now + idx * stagger;
      const osc = ctx.createOscillator();
      const filter = ctx.createBiquadFilter();
      const gain = ctx.createGain();
      osc.type = instrument === "piano" ? "triangle" : "sawtooth";
      osc.frequency.value = 440 * Math.pow(2, (midi - 69) / 12);
      filter.type = "lowpass";
      filter.frequency.setValueAtTime(instrument === "piano" ? 2400 : 1800, start);
      filter.frequency.exponentialRampToValueAtTime(420, start + 1.1);
      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.linearRampToValueAtTime(Math.max(0.0002, peakGain), start + 0.014);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + 1.35);
      osc.connect(filter); filter.connect(gain); gain.connect(ctx.destination);
      osc.onended = () => {
        try { osc.disconnect(); filter.disconnect(); gain.disconnect(); } catch { /* ignore */ }
      };
      osc.start(start); osc.stop(start + 1.4);
    });
    if (previewSuspendTimer !== null) window.clearTimeout(previewSuspendTimer);
    previewSuspendTimer = window.setTimeout(() => {
      previewSuspendTimer = null;
      if (previewCtx && previewCtx.state === "running") void previewCtx.suspend().catch(() => {});
    }, 3000);
  };
  if (ctx.state === "suspended") void ctx.resume().then(schedule).catch(() => {});
  else schedule();
}
