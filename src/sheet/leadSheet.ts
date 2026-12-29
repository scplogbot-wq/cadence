import type { ChordChartData, NotationMode, SheetMusicData } from "../api/bridge.ts";
import { parseChordSheet } from "../chords/parser.ts";
import { getChordIntervals, isMinorQuality, parseChordSymbol } from "../chords/theory.ts";

const xmlEsc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
const KEY_FIFTHS: Record<string, { fifths: number; mode: "major" | "minor" }> = {
  C: { fifths: 0, mode: "major" }, G: { fifths: 1, mode: "major" }, D: { fifths: 2, mode: "major" }, A: { fifths: 3, mode: "major" }, E: { fifths: 4, mode: "major" }, B: { fifths: 5, mode: "major" },
  "F#": { fifths: 6, mode: "major" }, Gb: { fifths: -6, mode: "major" }, F: { fifths: -1, mode: "major" }, Bb: { fifths: -2, mode: "major" }, Eb: { fifths: -3, mode: "major" }, Ab: { fifths: -4, mode: "major" }, Db: { fifths: -5, mode: "major" },
  Am: { fifths: 0, mode: "minor" }, Em: { fifths: 1, mode: "minor" }, Bm: { fifths: 2, mode: "minor" }, "F#m": { fifths: 3, mode: "minor" }, "C#m": { fifths: 4, mode: "minor" }, "G#m": { fifths: 5, mode: "minor" },
  Dm: { fifths: -1, mode: "minor" }, Gm: { fifths: -2, mode: "minor" }, Cm: { fifths: -3, mode: "minor" }, Fm: { fifths: -4, mode: "minor" }, Bbm: { fifths: -5, mode: "minor" }, Ebm: { fifths: -6, mode: "minor" },
};
const PC_PITCH = [{ step: "C", alter: 0 }, { step: "C", alter: 1 }, { step: "D", alter: 0 }, { step: "E", alter: -1 }, { step: "E", alter: 0 }, { step: "F", alter: 0 }, { step: "F", alter: 1 }, { step: "G", alter: 0 }, { step: "A", alter: -1 }, { step: "A", alter: 0 }, { step: "B", alter: -1 }, { step: "B", alter: 0 }];
const GUITAR_OPEN_MIDI = [64, 59, 55, 50, 45, 40];

function chooseGuitarFret(midi: number, used: ReadonlySet<number>): { string: number; fret: number } | null {
  let best: { string: number; fret: number } | null = null;
  for (let i = 0; i < 6; i++) {
    const s = i + 1, f = midi - GUITAR_OPEN_MIDI[i];
    if (!used.has(s) && f >= 0 && f <= 15 && (!best || f < best.fret)) best = { string: s, fret: f };
  }
  return best;
}

const UPPER_KIND: Record<string, string> = { "": "major", M: "major", M7: "major-seventh", "Δ": "major-seventh", "Δ7": "major-seventh", M9: "major-ninth", "Δ9": "major-ninth", M6: "major-sixth", Madd9: "major", "-": "minor", "-7": "minor-seventh", "ø": "half-diminished", "ø7": "half-diminished", "°7": "diminished-seventh", "°": "diminished", "+": "augmented" };
const LOWER_KIND: Record<string, string> = { maj: "major", m: "minor", min: "minor", "7": "dominant", "9": "dominant-ninth", "13": "dominant-13th", maj7: "major-seventh", maj9: "major-ninth", m7: "minor-seventh", min7: "minor-seventh", m9: "minor-ninth", min9: "minor-ninth", m6: "minor-sixth", "6": "major-sixth", m7b5: "half-diminished", "m7(b5)": "half-diminished", dim7: "diminished-seventh", dim: "diminished", aug: "augmented", sus2: "suspended-second", sus4: "suspended-fourth", sus: "suspended-fourth", "7sus4": "suspended-fourth", "9sus4": "suspended-fourth", "5": "power" };
export function qualityToMusicXmlKind(quality: string): string {
  const r = quality.trim();
  return UPPER_KIND[r] ?? LOWER_KIND[r.toLowerCase()] ?? (isMinorQuality(r) ? "minor" : "major");
}

export function buildLeadSheetFromChords(chart: ChordChartData, fallbackTitle: string, fallbackArtist: string): SheetMusicData | null {
  const parsed = parseChordSheet(chart.content);
  const entries: Array<{ symbol: string; lyric: string; section?: string }> = [];
  let pSec: string | undefined;
  for (const row of parsed.lines) {
    if (row.kind === "section") { pSec = (row.section || row.lyric || "").replace(/^\[|\]$/g, "").trim(); continue; }
    if ((row.kind === "lyric" || row.kind === "chords-only") && row.chords.length) {
      row.chords.forEach((ch, i) => {
        const nextCol = i + 1 < row.chords.length ? row.chords[i + 1].col : row.lyric.length;
        entries.push({ symbol: ch.symbol, lyric: row.kind === "lyric" ? row.lyric.slice(ch.col, nextCol).trim().slice(0, 34) : "", section: i === 0 ? pSec : undefined });
        if (i === 0) pSec = undefined;
      });
    }
    if (entries.length >= 96) break;
  }
  if (!entries.length) return null;

  const key = (chart.key && KEY_FIFTHS[chart.key.trim()]) || { fifths: 0, mode: "major" as const };
  const title = chart.title || fallbackTitle || "Lead Sheet", artist = chart.artist || fallbackArtist || "";
  const tunings = [["E",2],["A",2],["D",3],["G",3],["B",3],["E",4]].map(([s, o], i) => `<staff-tuning line="${i + 1}"><tuning-step>${s}</tuning-step><tuning-octave>${o}</tuning-octave></staff-tuning>`).join("");
  const parts = [`<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE score-partwise PUBLIC "-//Recordare//DTD MusicXML 4.0 Partwise//EN" "http://www.musicxml.org/dtds/partwise.dtd">\n<score-partwise version="4.0">\n  <work><work-title>${xmlEsc(title)}</work-title></work>\n  <identification><creator type="composer">${xmlEsc(artist)}</creator></identification>\n  <part-list><score-part id="P1"><part-name>Lead Sheet</part-name><midi-instrument id="P1-I1"><midi-channel>1</midi-channel><midi-program>25</midi-program></midi-instrument></score-part></part-list>\n  <part id="P1">\n`];

  entries.forEach((e, idx) => {
    parts.push(`    <measure number="${idx + 1}">\n`);
    if (idx === 0) parts.push(`      <attributes><divisions>1</divisions><key><fifths>${key.fifths}</fifths><mode>${key.mode}</mode></key><time><beats>4</beats><beat-type>4</beat-type></time><clef><sign>G</sign><line>2</line></clef><staff-details><staff-lines>6</staff-lines>${tunings}</staff-details></attributes>\n      <direction placement="above"><direction-type><metronome><beat-unit>quarter</beat-unit><per-minute>100</per-minute></metronome></direction-type><sound tempo="100"/></direction>\n`);
    if (e.section) parts.push(`      <direction placement="above"><direction-type><rehearsal>${xmlEsc(e.section)}</rehearsal></direction-type></direction>\n`);
    if (/^N\.?C\.?$/i.test(e.symbol.trim())) {
      parts.push(`      <direction placement="above"><direction-type><words>N.C.</words></direction-type></direction>\n      <note><rest/><duration>4</duration><voice>1</voice><type>whole</type>${e.lyric ? `<lyric number="1"><text>${xmlEsc(e.lyric)}</text></lyric>` : ""}</note>\n    </measure>\n`);
      return;
    }
    const sym = parseChordSymbol(e.symbol), rootPc = sym?.rootPc ?? 0, ivs = sym ? getChordIntervals(sym.quality).slice(0, 4) : [0, 4, 7], rp = PC_PITCH[rootPc] ?? PC_PITCH[0];
    parts.push(`      <harmony><root><root-step>${rp.step}</root-step>${rp.alter ? `<root-alter>${rp.alter}</root-alter>` : ""}</root><kind text="${xmlEsc(e.symbol)}">${qualityToMusicXmlKind(sym?.quality ?? "")}</kind></harmony>\n`);
    const used = new Set<number>();
    ivs.forEach((semi, ci) => {
      const midi = 48 + rootPc + semi, p = PC_PITCH[midi % 12], tech = chooseGuitarFret(midi, used);
      if (tech) used.add(tech.string);
      parts.push(`      <note>${ci > 0 ? "<chord/>" : ""}<pitch><step>${p.step}</step>${p.alter ? `<alter>${p.alter}</alter>` : ""}<octave>${Math.floor(midi / 12) - 1}</octave></pitch><duration>4</duration><voice>1</voice><type>whole</type>${tech ? `<notations><technical><string>${tech.string}</string><fret>${tech.fret}</fret></technical></notations>` : ""}${ci === 0 && e.lyric ? `<lyric number="1"><text>${xmlEsc(e.lyric)}</text></lyric>` : ""}</note>\n`);
    });
    parts.push(`    </measure>\n`);
  });
  parts.push(`  </part>\n</score-partwise>\n`);

  return { title, artist, source: `Lead Sheet · ${chart.source || "Chords"}`, sourceUrl: chart.sourceUrl, format: "musicxml", data: parts.join(""), isBase64: false, keySignature: chart.key, timeSignature: "4/4", tempoBpm: 100, matchConfidence: chart.matchConfidence || "lead-sheet", hasTab: true, hasGrandStaff: false, tracks: [{ index: 0, name: "Chord Lead Sheet", instrument: "Guitar / Piano", isGrandStaff: false, hasTab: true }], versions: [] };
}

export function decodeScoreBytes(sheet: SheetMusicData): Uint8Array {
  if (!sheet.isBase64) return new TextEncoder().encode(sheet.data);
  const bin = atob(sheet.data), out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export interface SheetPaletteColors { mainGlyphColor: string; secondaryGlyphColor: string; staffLineColor: string; barSeparatorColor: string; barNumberColor: string; scoreInfoColor: string; }
export const buildSheetPalette = (surface: "paper" | "ink", polarity: "dark" | "light", accentHex = "#38bdf8"): SheetPaletteColors =>
  surface === "paper" || polarity === "light"
    ? { mainGlyphColor: "#141210", secondaryGlyphColor: "#46403a", staffLineColor: "#635c54", barSeparatorColor: "#38322c", barNumberColor: "#6e655c", scoreInfoColor: "#141210" }
    : { mainGlyphColor: "#f3f4f6", secondaryGlyphColor: "#cbd5e1", staffLineColor: "rgba(226, 232, 240, 0.34)", barSeparatorColor: "rgba(226, 232, 240, 0.48)", barNumberColor: accentHex || "#94a3b8", scoreInfoColor: "#f8fafc" };

export function estimateMeasureStartSec(measureIdx: number, totalMeasures: number, trackDurationSec: number, tempoBpm?: number | null, beatsPerMeasure = 4): number {
  if (totalMeasures <= 0 || measureIdx <= 0) return 0;
  if (trackDurationSec > 5) return Math.max(0, Math.min(trackDurationSec - 0.5, (measureIdx / totalMeasures) * trackDurationSec));
  const bpm = tempoBpm && tempoBpm >= 30 && tempoBpm <= 280 ? tempoBpm : 120;
  return measureIdx * (60 / bpm) * Math.max(1, beatsPerMeasure);
}

export interface AlphaTabStaffLike { isStringed?: boolean; isPercussion?: boolean; showStandardNotation: boolean; showTablature: boolean; }
export interface AlphaTabTrackLike { name?: string; staves: AlphaTabStaffLike[]; }
export interface AlphaTabScoreLike { tracks: AlphaTabTrackLike[]; masterBars: unknown[]; }
export type SafeStaveProfileKey = "Score" | "Tab" | "ScoreTab" | "Default";
export interface ResolvedStaveProfile { safeTrackIndex: number; profileKey: SafeStaveProfileKey; fallbackNotice: string | null; }

export function normalizeScoreStaves(score: AlphaTabScoreLike | null | undefined): boolean {
  if (!score?.tracks?.length || !score.masterBars?.length) return false;
  let ok = false;
  for (const t of score.tracks) {
    if (!t?.staves?.length) continue;
    ok = true;
    for (const s of t.staves) {
      if (!s) continue;
      if (s.isStringed && !s.isPercussion) { s.showStandardNotation = true; s.showTablature = true; }
      else if (!s.showStandardNotation && !s.showTablature) s.showStandardNotation = true;
    }
  }
  return ok;
}

export function resolveSafeStaveProfile(score: AlphaTabScoreLike, reqIdx: number, mode: NotationMode): ResolvedStaveProfile {
  let idx = Math.min(Math.max(0, Number.isFinite(reqIdx) ? Math.floor(reqIdx) : 0), Math.max(0, score.tracks.length - 1));
  if (!score.tracks[idx]?.staves?.length) { const v = score.tracks.findIndex((t) => t?.staves?.length); if (v >= 0) idx = v; }
  const staves = score.tracks[idx]?.staves ?? [];
  const hasStd = staves.some((s) => Boolean(s?.showStandardNotation)), hasTab = staves.some((s) => Boolean(s?.showTablature) && !s?.isPercussion);
  const noTabNote = "No tablature on this part — showing standard notation";
  if (mode === "tabs") return hasTab ? { safeTrackIndex: idx, profileKey: "Tab", fallbackNotice: null } : { safeTrackIndex: idx, profileKey: hasStd ? "Score" : "Default", fallbackNotice: noTabNote };
  if (mode === "scoreTab") return hasTab && hasStd ? { safeTrackIndex: idx, profileKey: "ScoreTab", fallbackNotice: null } : hasTab ? { safeTrackIndex: idx, profileKey: "Tab", fallbackNotice: null } : { safeTrackIndex: idx, profileKey: hasStd ? "Score" : "Default", fallbackNotice: noTabNote };
  return hasStd ? { safeTrackIndex: idx, profileKey: "Score", fallbackNotice: null } : { safeTrackIndex: idx, profileKey: hasTab ? "Tab" : "Default", fallbackNotice: hasTab ? "Tablature-only part — showing tabs" : null };
}

export function findActiveMeasureIndex(currentTimeSec: number, offsetSec: number, totalMeasures: number, trackDurationSec: number, tempoBpm?: number | null, beatsPerMeasure = 4): number {
  if (totalMeasures <= 0) return -1;
  const eff = Math.max(0, currentTimeSec + offsetSec);
  if (trackDurationSec > 5) return Math.min(totalMeasures - 1, Math.max(0, Math.floor((eff / trackDurationSec) * totalMeasures)));
  const bpm = tempoBpm && tempoBpm >= 30 && tempoBpm <= 280 ? tempoBpm : 120;
  return Math.min(totalMeasures - 1, Math.max(0, Math.floor(eff / Math.max(0.25, (60 / bpm) * Math.max(1, beatsPerMeasure)))));
}
