/**
 * Music theory engine for Cadence Lyrics Chord Mode:
 * - Strict chord symbol parser & validator
 * - Key-aware enharmonic transposition (sharp vs flat key signatures)
 * - Guitar (6-string), Ukulele (4-string), and Piano chord voicing resolution
 * - Lightweight isolated Web Audio chord previewer (never touches main AudioEngine)
 */

import type { ChordInstrument, ChordVoicing } from "../api/bridge";

const SHARP_NOTES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"] as const;
const FLAT_NOTES = ["C", "Db", "D", "Eb", "E", "F", "Gb", "G", "Ab", "A", "Bb", "B"] as const;

const NOTE_TO_PC: Record<string, number> = {
  C: 0, "B#": 0, "C#": 1, Db: 1, D: 2, "D#": 3, Eb: 3, E: 4, Fb: 4,
  "E#": 5, F: 5, "F#": 6, Gb: 6, G: 7, "G#": 8, Ab: 8, A: 9, "A#": 10, Bb: 10, B: 11, Cb: 11,
};

// Keys whose diatonic spelling prefers flats (F, Bb, Eb, Ab, Db, Gb major; Dm, Gm, Cm, Fm, Bbm, Ebm minor)
const FLAT_MAJOR_PCS = new Set([5, 10, 3, 8, 1, 6]);
const FLAT_MINOR_PCS = new Set([2, 7, 0, 5, 10, 3]);

const VALID_CHORD_RE =
  /^(?:N\.?C\.?|[A-G][#b]?(?:maj|min|dim|aug|sus|add|M|m|Δ|°|ø|\+|-)?(?:2|4|5|6|7|9|11|13)?(?:(?:maj|min|dim|aug|sus|add|b|#|\+|-)?(?:2|4|5|6|7|9|11|13))*?(?:\([^)]+\))?(?:\/[A-G][#b]?)?)$/;

export interface ParsedChord {
  raw: string;
  root: string;
  rootPc: number;
  quality: string;
  bass?: string;
  bassPc?: number;
}

export function isValidChordSymbol(token: string): boolean {
  const clean = token.trim();
  if (!clean || clean.length > 18) return false;
  if (/^N\.?C\.?$/i.test(clean)) return true;
  if (!VALID_CHORD_RE.test(clean)) return false;
  return parseChordSymbol(clean) !== null;
}

export function parseChordSymbol(symbol: string): ParsedChord | null {
  const clean = symbol.trim();
  if (!clean || /^N\.?C\.?$/i.test(clean)) return null;
  const m = clean.match(/^([A-G][#b]?)([^/]*)(?:\/([A-G][#b]?))?$/);
  if (!m) return null;
  const root = m[1];
  const rootPc = NOTE_TO_PC[root];
  if (rootPc === undefined) return null;
  const quality = (m[2] || "").trim();
  // Guard against plain words that accidentally start with A-G (e.g. "And", "Do", "Be")
  if (
    quality &&
    !/^(?:maj|min|dim|aug|sus|add|M|m|Δ|°|ø|\+|-|\d|b\d|#\d|\([^)]+\))+(?:(?:maj|min|dim|aug|sus|add|b|#|\+|-|\d|\([^)]+\))*)$/.test(
      quality,
    )
  ) {
    return null;
  }
  const bass = m[3];
  const bassPc = bass ? NOTE_TO_PC[bass] : undefined;
  return { raw: clean, root, rootPc, quality, bass, bassPc };
}

export function pcToNote(pc: number, preferFlats = false): string {
  const norm = ((pc % 12) + 12) % 12;
  return preferFlats ? FLAT_NOTES[norm] : SHARP_NOTES[norm];
}

export function shouldUseFlatsForKey(key: string | null | undefined, semitones = 0): boolean {
  if (!key) return false;
  const parsed = parseChordSymbol(key);
  if (!parsed) return false;
  const isMinor = parsed.quality.toLowerCase().startsWith("m") && !parsed.quality.toLowerCase().startsWith("maj");
  const targetPc = ((parsed.rootPc + semitones) % 12 + 12) % 12;
  return isMinor ? FLAT_MINOR_PCS.has(targetPc) : FLAT_MAJOR_PCS.has(targetPc);
}

export function transposeChord(symbol: string, semitones: number, preferFlats = false): string {
  const clean = symbol.trim();
  if (semitones === 0 || /^N\.?C\.?$/i.test(clean)) return clean;
  const parsed = parseChordSymbol(clean);
  if (!parsed) return clean;
  const nextRoot = pcToNote(parsed.rootPc + semitones, preferFlats);
  const nextBass =
    parsed.bassPc !== undefined ? `/${pcToNote(parsed.bassPc + semitones, preferFlats)}` : "";
  return `${nextRoot}${parsed.quality}${nextBass}`;
}

export function getChordIntervals(quality: string): number[] {
  const q = quality.toLowerCase();
  if (q === "" || q === "maj") return [0, 4, 7];
  if (q === "m" || q === "min") return [0, 3, 7];
  if (q === "7") return [0, 4, 7, 10];
  if (q === "maj7" || q === "m7+" || quality === "M7" || quality === "Δ7") return [0, 4, 7, 11];
  if (q === "m7" || q === "min7") return [0, 3, 7, 10];
  if (q === "sus2") return [0, 2, 7];
  if (q === "sus4" || q === "sus") return [0, 5, 7];
  if (q === "7sus4" || q === "9sus4") return [0, 5, 7, 10];
  if (q === "add9" || q === "add2") return [0, 4, 7, 14];
  if (q === "madd9") return [0, 3, 7, 14];
  if (q === "dim" || q === "°") return [0, 3, 6];
  if (q === "dim7" || q === "°7") return [0, 3, 6, 9];
  if (q === "m7b5" || q === "ø" || q === "ø7") return [0, 3, 6, 10];
  if (q === "aug" || q === "+") return [0, 4, 8];
  if (q === "6") return [0, 4, 7, 9];
  if (q === "m6") return [0, 3, 7, 9];
  if (q === "9") return [0, 4, 7, 10, 14];
  if (q === "m9") return [0, 3, 7, 10, 14];
  if (q === "maj9") return [0, 4, 7, 11, 14];
  if (q === "13") return [0, 4, 7, 10, 21];
  if (q === "5") return [0, 7];
  return q.startsWith("m") && !q.startsWith("maj") ? [0, 3, 7] : [0, 4, 7];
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
    if (!seen.has(pc)) {
      seen.add(pc);
      out.push(pcToNote(pc, preferFlats));
    }
  }
  return out;
}

export function getChordMidiNotes(symbol: string, octaveBase = 48): number[] {
  const parsed = parseChordSymbol(symbol);
  if (!parsed) return [60, 64, 67];
  const intervals = getChordIntervals(parsed.quality);
  const notes = intervals.map((iv) => octaveBase + parsed.rootPc + iv);
  if (parsed.bassPc !== undefined && parsed.bassPc !== parsed.rootPc) {
    notes.unshift(octaveBase - 12 + parsed.bassPc);
  }
  return notes;
}

// Curated Guitar voicings (low E to high e; -1 = muted)
const GUITAR_OPEN: Record<string, number[]> = {
  C: [-1, 3, 2, 0, 1, 0], Cmaj7: [-1, 3, 2, 0, 0, 0], Cadd9: [-1, 3, 2, 0, 3, 3], C7: [-1, 3, 2, 3, 1, 0],
  D: [-1, -1, 0, 2, 3, 2], Dm: [-1, -1, 0, 2, 3, 1], D7: [-1, -1, 0, 2, 1, 2],
  Dsus4: [-1, -1, 0, 2, 3, 3], Dsus2: [-1, -1, 0, 2, 3, 0], Dmaj7: [-1, -1, 0, 2, 2, 2],
  "D/F#": [2, 0, 0, 2, 3, 2], Dm7: [-1, -1, 0, 2, 1, 1],
  E: [0, 2, 2, 1, 0, 0], Em: [0, 2, 2, 0, 0, 0], Em7: [0, 2, 2, 0, 3, 3], E7: [0, 2, 0, 1, 0, 0],
  Emaj7: [0, 2, 1, 1, 0, 0], "E/G#": [4, 2, 2, 1, 0, 0],
  F: [1, 3, 3, 2, 1, 1], Fmaj7: [-1, -1, 3, 2, 1, 0], Fm: [1, 3, 3, 1, 1, 1], Fm7: [1, 3, 1, 1, 1, 1],
  G: [3, 2, 0, 0, 0, 3], G7: [3, 2, 0, 0, 0, 1], "G/B": [-1, 2, 0, 0, 3, 3], "G/F#": [2, -1, 0, 0, 3, 3],
  G6: [3, 2, 0, 0, 0, 0], Gmaj7: [3, 2, 0, 0, 0, 2], Gm: [3, 5, 5, 3, 3, 3], Gm7: [3, 5, 3, 3, 3, 3],
  A: [-1, 0, 2, 2, 2, 0], Am: [-1, 0, 2, 2, 1, 0], Am7: [-1, 0, 2, 0, 1, 0],
  A7: [-1, 0, 2, 0, 2, 0], A7sus4: [-1, 0, 2, 0, 3, 3], Amaj7: [-1, 0, 2, 1, 2, 0], Asus4: [-1, 0, 2, 2, 3, 0],
  B: [-1, 2, 4, 4, 4, 2], Bm: [-1, 2, 4, 4, 3, 2], B7: [-1, 2, 1, 2, 0, 2], Bm7: [-1, 2, 4, 2, 3, 2],
  "F#": [2, 4, 4, 3, 2, 2], "F#m": [2, 4, 4, 2, 2, 2], "F#m7": [2, 4, 2, 2, 2, 2], "F#sus4": [2, 4, 4, 4, 2, 2],
  "C#m": [-1, 4, 6, 6, 5, 4], "C#m7": [-1, 4, 6, 4, 5, 4], "C#7": [-1, 4, 6, 4, 6, 4],
  Bb: [-1, 1, 3, 3, 3, 1], Bbmaj7: [-1, 1, 3, 2, 3, 1], Bbm: [-1, 1, 3, 3, 2, 1],
  Eb: [-1, 6, 8, 8, 8, 6], Ebmaj7: [-1, 6, 8, 7, 8, 6],
  Ab: [4, 6, 6, 5, 4, 4], Abmaj7: [4, 6, 5, 5, 4, 4],
  Db: [-1, 4, 6, 6, 6, 4], Gb: [2, 4, 4, 3, 2, 2],
  Cm: [-1, 3, 5, 5, 4, 3], Cm7: [-1, 3, 5, 3, 4, 3],
};

// Curated Ukulele voicings (G C E A)
const UKULELE_OPEN: Record<string, number[]> = {
  C: [0, 0, 0, 3], Cmaj7: [0, 0, 0, 2], Cadd9: [0, 2, 0, 3], D: [2, 2, 2, 0], Dm: [2, 2, 1, 0],
  D7: [2, 2, 2, 3], Dsus4: [0, 2, 3, 0], Dmaj7: [2, 2, 2, 4], E: [4, 4, 4, 2], Em: [0, 4, 3, 2],
  Em7: [0, 2, 0, 2], E7: [1, 2, 0, 2], F: [2, 0, 1, 0], Fmaj7: [2, 4, 1, 3], Fm: [1, 0, 1, 3],
  G: [0, 2, 3, 2], G7: [0, 2, 1, 2], A: [2, 1, 0, 0], Am: [2, 0, 0, 0], Am7: [0, 0, 0, 0],
  A7: [0, 1, 0, 0], A7sus4: [0, 2, 0, 0], Amaj7: [1, 1, 0, 0], B: [4, 3, 2, 2], Bm: [4, 2, 2, 2],
  Bm7: [2, 2, 2, 2], Bb: [3, 2, 1, 1], "F#m": [2, 1, 2, 0], "C#m": [6, 4, 4, 4],
};

export function resolveGuitarVoicing(
  symbol: string,
  chartVoicings?: Record<string, ChordVoicing[]>,
  useChartVoicing = true,
): ChordVoicing {
  if (useChartVoicing && chartVoicings) {
    const direct = chartVoicings[symbol];
    if (direct && direct.length > 0 && direct[0].frets.length === 6) {
      return direct[0];
    }
  }
  const frets = getGuitarFrets(symbol);
  const pos = frets.filter((f) => f > 0);
  const maxFret = pos.length ? Math.max(...pos) : 3;
  const minFret = pos.length ? Math.min(...pos) : 1;
  return {
    frets,
    fingers: [0, 0, 0, 0, 0, 0],
    baseFret: maxFret > 4 ? minFret : 1,
    barres: [],
  };
}

export function getGuitarFrets(symbol: string): number[] {
  if (GUITAR_OPEN[symbol]) return GUITAR_OPEN[symbol];
  const parsed = parseChordSymbol(symbol);
  if (!parsed) return [-1, 3, 2, 0, 1, 0];
  const sharpKey = `${pcToNote(parsed.rootPc, false)}${parsed.quality}`;
  const flatKey = `${pcToNote(parsed.rootPc, true)}${parsed.quality}`;
  if (GUITAR_OPEN[sharpKey]) return GUITAR_OPEN[sharpKey];
  if (GUITAR_OPEN[flatKey]) return GUITAR_OPEN[flatKey];

  const isMinor = parsed.quality.startsWith("m") && !parsed.quality.startsWith("maj");
  const isMaj7 = parsed.quality.toLowerCase().includes("maj7") || parsed.quality.includes("Δ7");
  const is7 = parsed.quality.includes("7") && !isMaj7;

  // Compare E-shape (string 6, E=4) vs A-shape (string 5, A=9) and choose lower ergonomic barre
  const fretE = ((parsed.rootPc - 4) + 12) % 12 || 12;
  const fretA = ((parsed.rootPc - 9) + 12) % 12 || 12;
  if (fretA < fretE && fretA <= 7) {
    const f = fretA;
    if (isMinor && is7) return [-1, f, f + 2, f, f + 1, f];
    if (isMinor) return [-1, f, f + 2, f + 2, f + 1, f];
    if (isMaj7) return [-1, f, f + 2, f + 1, f + 2, f];
    if (is7) return [-1, f, f + 2, f, f + 2, f];
    return [-1, f, f + 2, f + 2, f + 2, f];
  }
  const f = fretE;
  if (isMinor && is7) return [f, f + 2, f, f, f, f];
  if (isMinor) return [f, f + 2, f + 2, f, f, f];
  if (isMaj7) return [f, f + 2, f + 1, f + 1, f, f];
  if (is7) return [f, f + 2, f, f + 1, f, f];
  return [f, f + 2, f + 2, f + 1, f, f];
}

export function getPianoChordKeys(symbol: string): number[] {
  const parsed = parseChordSymbol(symbol);
  if (!parsed) return [0, 4, 7];
  const pcs = new Set<number>();
  for (const iv of getChordIntervals(parsed.quality)) {
    pcs.add((parsed.rootPc + iv) % 12);
  }
  if (parsed.bassPc !== undefined) {
    pcs.add(parsed.bassPc % 12);
  }
  return Array.from(pcs).sort((a, b) => a - b);
}

export function getUkuleleVoicing(symbol: string): number[] {
  if (UKULELE_OPEN[symbol]) return UKULELE_OPEN[symbol];
  const parsed = parseChordSymbol(symbol);
  if (!parsed) return [0, 0, 0, 3];
  const openPc = [7, 0, 4, 9]; // G C E A
  const chordPcs = new Set(getChordIntervals(parsed.quality).map((i) => (parsed.rootPc + i) % 12));
  return openPc.map((pc) => {
    for (let fret = 0; fret <= 5; fret++) {
      if (chordPcs.has((pc + fret) % 12)) return fret;
    }
    return 0;
  });
}

// Isolated auto-suspending Web Audio chord previewer (zero interference with main AudioEngine)
let previewCtx: AudioContext | null = null;
let previewSuspendTimer: number | null = null;
let previewVolume = 0.85;
let previewMuted = false;

export function setChordPreviewAudioPrefs(volume: number, muted: boolean): void {
  previewVolume = Math.max(0, Math.min(1, volume));
  previewMuted = muted;
}

export function closeChordPreviewAudio(): void {
  if (previewSuspendTimer !== null) {
    window.clearTimeout(previewSuspendTimer);
    previewSuspendTimer = null;
  }
  if (previewCtx && previewCtx.state !== "closed") {
    void previewCtx.close().catch(() => {});
  }
  previewCtx = null;
}

export function previewChordAudio(symbol: string, instrument: ChordInstrument): void {
  if (typeof window === "undefined" || /^N\.?C\.?$/i.test(symbol.trim())) return;
  if (previewMuted || previewVolume <= 0.001) return;
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) return;
  if (!previewCtx || previewCtx.state === "closed") {
    previewCtx = new AudioCtx();
  }
  const ctx = previewCtx;
  const schedule = () => {
    if (ctx.state === "closed") return;
    const now = ctx.currentTime;
    const midiNotes = getChordMidiNotes(symbol, instrument === "ukulele" ? 60 : 48);
    const stagger = instrument === "piano" ? 0.008 : 0.024;
    const peakGain = (0.11 / Math.sqrt(midiNotes.length)) * previewVolume;

    midiNotes.forEach((midi, idx) => {
      const freq = 440 * Math.pow(2, (midi - 69) / 12);
      const osc = ctx.createOscillator();
      const filter = ctx.createBiquadFilter();
      const gain = ctx.createGain();
      osc.type = instrument === "piano" ? "triangle" : "sawtooth";
      osc.frequency.value = freq;
      filter.type = "lowpass";
      filter.frequency.setValueAtTime(instrument === "piano" ? 2400 : 1800, now + idx * stagger);
      filter.frequency.exponentialRampToValueAtTime(420, now + idx * stagger + 1.1);

      const start = now + idx * stagger;
      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.linearRampToValueAtTime(Math.max(0.0002, peakGain), start + 0.014);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + 1.35);

      osc.connect(filter);
      filter.connect(gain);
      gain.connect(ctx.destination);
      osc.start(start);
      osc.stop(start + 1.4);
    });

    if (previewSuspendTimer !== null) window.clearTimeout(previewSuspendTimer);
    previewSuspendTimer = window.setTimeout(() => {
      previewSuspendTimer = null;
      if (previewCtx && previewCtx.state === "running") void previewCtx.suspend();
    }, 3000);
  };

  if (ctx.state === "suspended") {
    void ctx.resume().then(schedule).catch(() => {});
  } else {
    schedule();
  }
}
