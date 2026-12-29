import type { ChordInstrument, ChordVoicing } from "../api/bridge";

const SHARP_NOTES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"] as const;
const FLAT_NOTES = ["C", "Db", "D", "Eb", "E", "F", "Gb", "G", "Ab", "A", "Bb", "B"] as const;
const NOTE_TO_PC: Record<string, number> = { C: 0, "B#": 0, "C#": 1, Db: 1, D: 2, "D#": 3, Eb: 3, E: 4, Fb: 4, "E#": 5, F: 5, "F#": 6, Gb: 6, G: 7, "G#": 8, Ab: 8, A: 9, "A#": 10, Bb: 10, B: 11, Cb: 11 };
const FLAT_MAJOR = new Set([5, 10, 3, 8, 1, 6]), FLAT_MINOR = new Set([2, 7, 0, 5, 10, 3]);
const NC_RE = /^N\.?C\.?$/i;
const CHORD_SPLIT_RE = /^([A-G][#b]?)((?:6\/9|[^/])*)(?:\/([A-G][#b]?))?$/;
const QUALITY_TOK_RE = /^(?:6\/9|m(?:aj|in)?|dim|a(?:ug|dd)|sus|M|Δ|°|ø|\+|-|[#b]\d|\d|\([^()]{1,10}\))+$/;
const VALID_EXT_RE = /^(?:m(?:aj|in)?|dim|a(?:ug|dd)|sus|M|Δ|°|ø|\+|-)?(?:6\/9|11|13|[245679])?(?:(?:m(?:aj|in)?|dim|a(?:ug|dd)|sus|[#b+-])?(?:11|13|[245679]))*\+?(?:\([^()]{1,10}\))?$/;

export interface ParsedChord { raw: string; root: string; rootPc: number; quality: string; bass?: string; bassPc?: number; }

export function isMinorQuality(q: string): boolean {
  if (!q || q.startsWith("M") || q.startsWith("Δ")) return false;
  const l = q.toLowerCase();
  return !l.startsWith("maj") && (q.startsWith("m") || l.startsWith("min") || q.startsWith("-"));
}

export function isValidChordSymbol(token: string): boolean {
  const c = token.trim();
  if (!c || c.length > 18) return false;
  if (NC_RE.test(c)) return true;
  const p = parseChordSymbol(c);
  return Boolean(p && (!p.quality || VALID_EXT_RE.test(p.quality)));
}

export function parseChordSymbol(symbol: string): ParsedChord | null {
  const c = symbol.trim();
  if (!c || c.length > 24 || NC_RE.test(c)) return null;
  const m = CHORD_SPLIT_RE.exec(c); if (!m) return null;
  const root = m[1], rootPc = NOTE_TO_PC[root], quality = (m[2] || "").trim(), bass = m[3];
  if (rootPc === undefined || (quality && !QUALITY_TOK_RE.test(quality))) return null;
  return { raw: c, root, rootPc, quality, bass, bassPc: bass ? NOTE_TO_PC[bass] : undefined };
}

export const pcToNote = (pc: number, flat = false) => (flat ? FLAT_NOTES : SHARP_NOTES)[((Math.trunc(pc) % 12) + 12) % 12];
export function shouldUseFlatsForKey(key: string | null | undefined, semitones = 0): boolean {
  const p = key ? parseChordSymbol(key) : null; if (!p) return false;
  const pc = (((p.rootPc + Math.trunc(semitones)) % 12) + 12) % 12;
  return (isMinorQuality(p.quality) ? FLAT_MINOR : FLAT_MAJOR).has(pc);
}
export function transposeChord(symbol: string, semitones: number, preferFlats = false): string {
  const c = symbol.trim(); if (semitones === 0 || NC_RE.test(c)) return c;
  const p = parseChordSymbol(c); if (!p) return c;
  return `${pcToNote(p.rootPc + semitones, preferFlats)}${p.quality}${p.bassPc !== undefined ? `/${pcToNote(p.bassPc + semitones, preferFlats)}` : ""}`;
}

const EXACT_IV: Record<string, number[]> = {
  "": [0, 4, 7], M: [0, 4, 7], maj: [0, 4, 7], m: [0, 3, 7], min: [0, 3, 7], "-": [0, 3, 7],
  "7": [0, 4, 7, 10], "7+": [0, 4, 8, 10], "5": [0, 7], "6": [0, 4, 7, 9], M6: [0, 4, 7, 9], m6: [0, 3, 7, 9],
  "6/9": [0, 4, 7, 9, 14], "m6/9": [0, 3, 7, 9, 14], maj7: [0, 4, 7, 11], M7: [0, 4, 7, 11], "Δ7": [0, 4, 7, 11], "Δ": [0, 4, 7, 11],
  "m7+": [0, 3, 7, 11], mmaj7: [0, 3, 7, 11], "m(maj7)": [0, 3, 7, 11], minmaj7: [0, 3, 7, 11],
  m7: [0, 3, 7, 10], min7: [0, 3, 7, 10], "-7": [0, 3, 7, 10], sus2: [0, 2, 7], sus4: [0, 5, 7], sus: [0, 5, 7],
  "7sus4": [0, 5, 7, 10], "9sus4": [0, 5, 7, 10], add9: [0, 4, 7, 14], add2: [0, 4, 7, 14], Madd9: [0, 4, 7, 14], madd9: [0, 3, 7, 14],
  dim: [0, 3, 6], "°": [0, 3, 6], dim7: [0, 3, 6, 9], "°7": [0, 3, 6, 9], m7b5: [0, 3, 6, 10], "m7(b5)": [0, 3, 6, 10], "ø": [0, 3, 6, 10], "ø7": [0, 3, 6, 10],
  aug: [0, 4, 8], "+": [0, 4, 8], "9": [0, 4, 7, 10, 14], m9: [0, 3, 7, 10, 14], min9: [0, 3, 7, 10, 14],
  maj9: [0, 4, 7, 11, 14], M9: [0, 4, 7, 11, 14], "Δ9": [0, 4, 7, 11, 14], "13": [0, 4, 7, 10, 21],
};
export const getChordIntervals = (q: string) => EXACT_IV[q] ?? (!q.startsWith("M") ? EXACT_IV[q.toLowerCase()] : undefined) ?? (isMinorQuality(q) ? [0, 3, 7] : [0, 4, 7]);

export function getChordNoteNames(symbol: string, preferFlats = false): string[] {
  const p = parseChordSymbol(symbol); if (!p) return [];
  const seen = new Set<number>(), out: string[] = [];
  if (p.bassPc !== undefined && p.bassPc !== p.rootPc) { seen.add(p.bassPc); out.push(pcToNote(p.bassPc, preferFlats)); }
  for (const iv of getChordIntervals(p.quality)) { const pc = (p.rootPc + iv) % 12; if (!seen.has(pc)) { seen.add(pc); out.push(pcToNote(pc, preferFlats)); } }
  return out;
}

export function getChordMidiNotes(symbol: string, base = 48): number[] {
  const p = parseChordSymbol(symbol); if (!p) return [60, 64, 67];
  const notes = getChordIntervals(p.quality).map((iv) => base + p.rootPc + iv);
  if (p.bassPc !== undefined && p.bassPc !== p.rootPc) notes.unshift(base - 12 + p.bassPc);
  return notes;
}

const GUITAR_OPEN: Record<string, number[]> = {
  C: [-1,3,2,0,1,0], Cmaj7: [-1,3,2,0,0,0], Cadd9: [-1,3,2,0,3,3], C7: [-1,3,2,3,1,0], D: [-1,-1,0,2,3,2], Dm: [-1,-1,0,2,3,1], D7: [-1,-1,0,2,1,2], Dsus4: [-1,-1,0,2,3,3], Dsus2: [-1,-1,0,2,3,0], Dmaj7: [-1,-1,0,2,2,2], "D/F#": [2,0,0,2,3,2], Dm7: [-1,-1,0,2,1,1],
  E: [0,2,2,1,0,0], Em: [0,2,2,0,0,0], Em7: [0,2,2,0,3,3], E7: [0,2,0,1,0,0], Emaj7: [0,2,1,1,0,0], "E/G#": [4,2,2,1,0,0], F: [1,3,3,2,1,1], Fmaj7: [-1,-1,3,2,1,0], Fm: [1,3,3,1,1,1], Fm7: [1,3,1,1,1,1], G: [3,2,0,0,0,3], G7: [3,2,0,0,0,1],
  "G/B": [-1,2,0,0,3,3], "G/F#": [2,-1,0,0,3,3], G6: [3,2,0,0,0,0], Gmaj7: [3,2,0,0,0,2], Gm: [3,5,5,3,3,3], Gm7: [3,5,3,3,3,3], A: [-1,0,2,2,2,0], Am: [-1,0,2,2,1,0], Am7: [-1,0,2,0,1,0], A7: [-1,0,2,0,2,0], A7sus4: [-1,0,2,0,3,3], Amaj7: [-1,0,2,1,2,0],
  Asus4: [-1,0,2,2,3,0], B: [-1,2,4,4,4,2], Bm: [-1,2,4,4,3,2], B7: [-1,2,1,2,0,2], Bm7: [-1,2,4,2,3,2], "F#": [2,4,4,3,2,2], "F#m": [2,4,4,2,2,2], "F#m7": [2,4,2,2,2,2], "F#sus4": [2,4,4,4,2,2], "C#m": [-1,4,6,6,5,4], "C#m7": [-1,4,6,4,5,4], "C#7": [-1,4,6,4,6,4],
  Bb: [-1,1,3,3,3,1], Bbmaj7: [-1,1,3,2,3,1], Bbm: [-1,1,3,3,2,1], Eb: [-1,6,8,8,8,6], Ebmaj7: [-1,6,8,7,8,6], Ab: [4,6,6,5,4,4], Abmaj7: [4,6,5,5,4,4], Db: [-1,4,6,6,6,4], Gb: [2,4,4,3,2,2], Cm: [-1,3,5,5,4,3], Cm7: [-1,3,5,3,4,3],
};
const UKULELE_OPEN: Record<string, number[]> = {
  C: [0,0,0,3], Cmaj7: [0,0,0,2], Cadd9: [0,2,0,3], D: [2,2,2,0], Dm: [2,2,1,0], D7: [2,2,2,3], Dsus4: [0,2,3,0], Dmaj7: [2,2,2,4], E: [4,4,4,2], Em: [0,4,3,2], Em7: [0,2,0,2], E7: [1,2,0,2],
  F: [2,0,1,0], Fmaj7: [2,4,1,3], Fm: [1,0,1,3], G: [0,2,3,2], G7: [0,2,1,2], A: [2,1,0,0], Am: [2,0,0,0], Am7: [0,0,0,0], A7: [0,1,0,0], A7sus4: [0,2,0,0], Amaj7: [1,1,0,0], B: [4,3,2,2], Bm: [4,2,2,2], Bm7: [2,2,2,2], Bb: [3,2,1,1], "F#m": [2,1,2,0], "C#m": [6,4,4,4],
};

export function resolveGuitarVoicing(symbol: string, chartVoicings?: Record<string, ChordVoicing[]>, useChart = true): ChordVoicing {
  const direct = useChart ? chartVoicings?.[symbol] : undefined;
  if (direct?.length && direct[0].frets.length === 6) return direct[0];
  const frets = getGuitarFrets(symbol), pos = frets.filter((f) => f > 0);
  return { frets, fingers: [0, 0, 0, 0, 0, 0], baseFret: (pos.length ? Math.max(...pos) : 3) > 4 ? Math.min(...pos) : 1, barres: [] };
}

export function getGuitarFrets(symbol: string): number[] {
  if (GUITAR_OPEN[symbol]) return GUITAR_OPEN[symbol];
  const p = parseChordSymbol(symbol); if (!p) return [-1, 3, 2, 0, 1, 0];
  const hit = GUITAR_OPEN[`${pcToNote(p.rootPc, false)}${p.quality}`] ?? GUITAR_OPEN[`${pcToNote(p.rootPc, true)}${p.quality}`];
  if (hit) return hit;
  const qr = p.quality, ql = qr.toLowerCase();
  const hDim = ql.includes("m7b5") || ql.includes("m7(b5)") || qr.includes("ø"), d7 = !hDim && (ql.includes("dim7") || qr.includes("°7"));
  const dim = !hDim && !d7 && (ql.includes("dim") || qr.includes("°")), min = isMinorQuality(qr);
  const aug = ql.includes("aug") || (qr.includes("+") && !min), s2 = ql.includes("sus2"), s4 = !s2 && (ql.includes("sus4") || ql === "sus");
  const m7 = ql.includes("maj7") || qr.includes("M7") || qr.includes("Δ"), dom7 = qr.includes("7") && !m7 && !d7 && !hDim;
  if (s2) { const fA = (p.rootPc + 3) % 12, fD = (p.rootPc + 10) % 12; return fA <= fD ? [-1, fA, fA + 2, fA + 2, fA, fA] : [-1, -1, fD, fD + 2, fD + 3, fD]; }
  const fE = (p.rootPc + 8) % 12 || 12, fA = (p.rootPc + 3) % 12 || 12;
  if (fA < fE && fA <= 7) {
    const f = fA;
    if (hDim) return [-1, f, f + 1, f, f + 1, -1]; if (d7) return [-1, f, f + 1, f - 1, f + 1, -1]; if (dim) return [-1, f, f + 1, f + 2, f + 1, -1];
    if (aug) return [-1, f, f + 3, f + 2, f + 2, -1]; if (s4) return [-1, f, f + 2, dom7 ? f : f + 2, f + 3, f];
    if (min) return [-1, f, f + 2, dom7 ? f : f + 2, f + 1, f]; if (m7) return [-1, f, f + 2, f + 1, f + 2, f];
    return [-1, f, f + 2, dom7 ? f : f + 2, f + 2, f];
  }
  const f = fE;
  if (hDim) return [f, -1, f, f, f - 1, -1]; if (d7) return [f, -1, f - 1, f, f - 1, -1]; if (dim) return [f, f + 1, f + 2, f, -1, -1];
  if (aug) return [f, -1, f + 2, f + 1, f + 1, -1]; if (s4) return [f, f + 2, dom7 ? f : f + 2, f + 2, f, f];
  if (min) return [f, f + 2, dom7 ? f : f + 2, f, f, f]; if (m7) return [f, f + 2, f + 1, f + 1, f, f];
  return [f, f + 2, dom7 ? f : f + 2, f + 1, f, f];
}

export function getPianoChordKeys(symbol: string): number[] {
  const p = parseChordSymbol(symbol); if (!p) return [0, 4, 7];
  const pcs = new Set(getChordIntervals(p.quality).map((iv) => (p.rootPc + iv) % 12));
  if (p.bassPc !== undefined) pcs.add(p.bassPc % 12);
  return Array.from(pcs).sort((a, b) => a - b);
}

const UKE_OPEN = [7, 0, 4, 9] as const;
export function getUkuleleVoicing(symbol: string): number[] {
  if (UKULELE_OPEN[symbol]) return UKULELE_OPEN[symbol];
  const p = parseChordSymbol(symbol); if (!p) return [0, 0, 0, 3];
  const hit = UKULELE_OPEN[`${pcToNote(p.rootPc, false)}${p.quality}`] ?? UKULELE_OPEN[`${pcToNote(p.rootPc, true)}${p.quality}`];
  if (hit) return hit;
  const ivs = getChordIntervals(p.quality), im = new Set(ivs.map((iv) => ((iv % 12) + 12) % 12)), pcs = new Set(ivs.map((iv) => (p.rootPc + iv) % 12)), r = p.rootPc;
  const third = [3, 4, 2, 5].find((x) => im.has(x)), seventh = [10, 11, 9].find((x) => im.has(x)), alt5 = [6, 8].find((x) => im.has(x));
  const cands = UKE_OPEN.map((op) => { const fs: number[] = []; for (let f = 0; f < 12; f++) if (pcs.has((op + f) % 12)) fs.push(f); return fs.length ? fs : [-1]; });
  let best = [cands[0][0], cands[1][0], cands[2][0], cands[3][0]], bestScore = -Infinity;
  for (const f0 of cands[0]) for (const f1 of cands[1]) for (const f2 of cands[2]) for (const f3 of cands[3]) {
    const fs = [f0, f1, f2, f3], sounded = new Set<number>();
    let lo = Infinity, hi = 0, maxF = 0, open = 0, sum = 0;
    for (let s = 0; s < 4; s++) {
      const f = fs[s]; if (f < 0) continue;
      sounded.add((UKE_OPEN[s] + f) % 12); sum += f; if (f > maxF) maxF = f;
      if (f === 0) open++; else { if (f < lo) lo = f; if (f > hi) hi = f; }
    }
    const span = lo === Infinity ? 0 : hi - lo;
    let sc = sounded.size * 12 + open * 2 - maxF * 2.5 - span * 3 - sum * 0.4 - (span > 4 ? 120 * (span - 4) : 0);
    if (sounded.has(r)) sc += 42;
    if (third !== undefined && sounded.has((r + third) % 12)) sc += 40;
    if (seventh !== undefined && sounded.has((r + seventh) % 12)) sc += 38;
    if (alt5 !== undefined && sounded.has((r + alt5) % 12)) sc += 32;
    if (im.has(7) && sounded.has((r + 7) % 12)) sc += 10;
    if (sc > bestScore) { bestScore = sc; best = fs; }
  }
  return best;
}

let previewCtx: AudioContext | null = null, previewSuspendTimer: number | null = null, previewVolume = 0.85, previewMuted = false;
export function setChordPreviewAudioPrefs(v: number, muted: boolean) { previewVolume = Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0.85; previewMuted = Boolean(muted); }
export function closeChordPreviewAudio() { if (previewSuspendTimer !== null) { window.clearTimeout(previewSuspendTimer); previewSuspendTimer = null; } if (previewCtx && previewCtx.state !== "closed") void previewCtx.close().catch(() => {}); previewCtx = null; }
export function previewChordAudio(symbol: string, instrument: ChordInstrument): void {
  if (typeof window === "undefined" || NC_RE.test(symbol.trim()) || previewMuted || previewVolume <= 0.001) return;
  const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  if (!Ctx) return;
  if (!previewCtx || previewCtx.state === "closed") { try { previewCtx = new Ctx(); } catch { return; } }
  const ctx = previewCtx;
  const run = () => {
    if (ctx.state === "closed") return;
    const now = ctx.currentTime, notes = getChordMidiNotes(symbol, instrument === "ukulele" ? 60 : 48), peak = (0.11 / Math.sqrt(notes.length)) * previewVolume;
    notes.forEach((m, i) => {
      const s = now + i * (instrument === "piano" ? 0.008 : 0.024), osc = ctx.createOscillator(), flt = ctx.createBiquadFilter(), g = ctx.createGain();
      osc.type = instrument === "piano" ? "triangle" : "sawtooth"; osc.frequency.value = 440 * Math.pow(2, (m - 69) / 12);
      flt.type = "lowpass"; flt.frequency.setValueAtTime(instrument === "piano" ? 2400 : 1800, s); flt.frequency.exponentialRampToValueAtTime(420, s + 1.1);
      g.gain.setValueAtTime(0.0001, s); g.gain.linearRampToValueAtTime(Math.max(0.0002, peak), s + 0.014); g.gain.exponentialRampToValueAtTime(0.0001, s + 1.35);
      osc.connect(flt); flt.connect(g); g.connect(ctx.destination);
      osc.onended = () => { try { osc.disconnect(); flt.disconnect(); g.disconnect(); } catch { /* ignore */ } };
      osc.start(s); osc.stop(s + 1.4);
    });
    if (previewSuspendTimer !== null) window.clearTimeout(previewSuspendTimer);
    previewSuspendTimer = window.setTimeout(() => { previewSuspendTimer = null; if (previewCtx?.state === "running") void previewCtx.suspend().catch(() => {}); }, 3000);
  };
  if (ctx.state === "suspended") void ctx.resume().then(run).catch(() => {}); else run();
}
