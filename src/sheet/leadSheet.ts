import type { ChordChartData, NotationMode, SheetMusicData } from "../api/bridge.ts";
import { parseChordSheet } from "../chords/parser.ts";
import { getChordIntervals, isMinorQuality, parseChordSymbol } from "../chords/theory.ts";

function xmlEscape(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

const KEY_FIFTHS: Record<string, { fifths: number; mode: "major" | "minor" }> = {
  C: { fifths: 0, mode: "major" }, G: { fifths: 1, mode: "major" }, D: { fifths: 2, mode: "major" },
  A: { fifths: 3, mode: "major" }, E: { fifths: 4, mode: "major" }, B: { fifths: 5, mode: "major" },
  "F#": { fifths: 6, mode: "major" }, Gb: { fifths: -6, mode: "major" }, F: { fifths: -1, mode: "major" },
  Bb: { fifths: -2, mode: "major" }, Eb: { fifths: -3, mode: "major" }, Ab: { fifths: -4, mode: "major" },
  Db: { fifths: -5, mode: "major" },
  Am: { fifths: 0, mode: "minor" }, Em: { fifths: 1, mode: "minor" }, Bm: { fifths: 2, mode: "minor" },
  "F#m": { fifths: 3, mode: "minor" }, "C#m": { fifths: 4, mode: "minor" }, "G#m": { fifths: 5, mode: "minor" },
  Dm: { fifths: -1, mode: "minor" }, Gm: { fifths: -2, mode: "minor" }, Cm: { fifths: -3, mode: "minor" },
  Fm: { fifths: -4, mode: "minor" }, Bbm: { fifths: -5, mode: "minor" }, Ebm: { fifths: -6, mode: "minor" },
};

const PC_TO_PITCH: Array<{ step: string; alter: number }> = [
  { step: "C", alter: 0 }, { step: "C", alter: 1 }, { step: "D", alter: 0 }, { step: "E", alter: -1 },
  { step: "E", alter: 0 }, { step: "F", alter: 0 }, { step: "F", alter: 1 }, { step: "G", alter: 0 },
  { step: "A", alter: -1 }, { step: "A", alter: 0 }, { step: "B", alter: -1 }, { step: "B", alter: 0 },
];

const GUITAR_OPEN_MIDI = [64, 59, 55, 50, 45, 40];

function chooseGuitarFret(midi: number, usedStrings: ReadonlySet<number>): { string: number; fret: number } | null {
  let best: { string: number; fret: number; score: number } | null = null;
  for (let i = 0; i < GUITAR_OPEN_MIDI.length; i++) {
    const strNum = i + 1;
    if (usedStrings.has(strNum)) continue;
    const f = midi - GUITAR_OPEN_MIDI[i];
    if (f < 0 || f > 15) continue;
    const score = f === 0 ? 0 : f;
    if (!best || score < best.score) best = { string: strNum, fret: f, score };
  }
  return best ? { string: best.string, fret: best.fret } : null;
}

export function qualityToMusicXmlKind(quality: string): string {
  const raw = quality.trim();
  // Check case-sensitive uppercase Major qualities BEFORE lowercasing (Bug #81: M/M7/M9 must never become minor).
  if (!raw || raw === "M") return "major";
  if (raw === "M7" || raw === "Δ" || raw === "Δ7") return "major-seventh";
  if (raw === "M9" || raw === "Δ9") return "major-ninth";
  if (raw === "M6") return "major-sixth";
  if (raw === "Madd9") return "major";
  const q = raw.toLowerCase();
  if (q === "maj") return "major";
  if (q === "m" || q === "min" || raw === "-") return "minor";
  if (q === "7") return "dominant";
  if (q === "9") return "dominant-ninth";
  if (q === "13") return "dominant-13th";
  if (q === "maj7") return "major-seventh";
  if (q === "maj9") return "major-ninth";
  if (q === "m7" || q === "min7" || raw === "-7") return "minor-seventh";
  if (q === "m9" || q === "min9") return "minor-ninth";
  if (q === "m6") return "minor-sixth";
  if (q === "6") return "major-sixth";
  if (q === "m7b5" || q === "m7(b5)" || raw === "ø" || raw === "ø7") return "half-diminished";
  if (q === "dim7" || raw === "°7") return "diminished-seventh";
  if (q === "dim" || raw === "°") return "diminished";
  if (q === "aug" || raw === "+") return "augmented";
  if (q === "sus2") return "suspended-second";
  if (q === "sus4" || q === "sus" || q === "7sus4" || q === "9sus4") return "suspended-fourth";
  if (q === "5") return "power";
  return isMinorQuality(raw) ? "minor" : "major";
}

/**
 * Generates an honest, publication-clean MusicXML 4.0 Lead Sheet from a verified ChordChartData
 * when no full multi-track MIDI/MusicXML/Tab score exists yet. Always badged "Lead Sheet · Chords".
 */
export function buildLeadSheetFromChords(
  chart: ChordChartData,
  fallbackTitle: string,
  fallbackArtist: string,
): SheetMusicData | null {
  const parsed = parseChordSheet(chart.content);
  const entries: Array<{ symbol: string; lyric: string; section?: string }> = [];
  let pendingSection: string | undefined;

  for (const row of parsed.lines) {
    if (row.kind === "section") {
      pendingSection = (row.section || row.lyric || "").replace(/^\[|\]$/g, "").trim();
      continue;
    }
    if (row.kind === "lyric" && row.chords.length > 0) {
      for (let i = 0; i < row.chords.length; i++) {
        const ch = row.chords[i];
        const nextCol = i + 1 < row.chords.length ? row.chords[i + 1].col : row.lyric.length;
        const snippet = row.lyric.slice(ch.col, nextCol).trim().slice(0, 34);
        entries.push({ symbol: ch.symbol, lyric: snippet, section: i === 0 ? pendingSection : undefined });
        if (i === 0) pendingSection = undefined;
      }
    } else if (row.kind === "chords-only" && row.chords.length > 0) {
      for (let i = 0; i < row.chords.length; i++) {
        entries.push({ symbol: row.chords[i].symbol, lyric: "", section: i === 0 ? pendingSection : undefined });
        if (i === 0) pendingSection = undefined;
      }
    }
    if (entries.length >= 96) break;
  }

  if (entries.length === 0) return null;

  const keyInfo = (chart.key && KEY_FIFTHS[chart.key.trim()]) || { fifths: 0, mode: "major" as const };
  const title = chart.title || fallbackTitle || "Lead Sheet";
  const artist = chart.artist || fallbackArtist || "";

  const parts: string[] = [];
  parts.push(
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
      `<!DOCTYPE score-partwise PUBLIC "-//Recordare//DTD MusicXML 4.0 Partwise//EN" "http://www.musicxml.org/dtds/partwise.dtd">\n` +
      `<score-partwise version="4.0">\n` +
      `  <work><work-title>${xmlEscape(title)}</work-title></work>\n` +
      `  <identification><creator type="composer">${xmlEscape(artist)}</creator></identification>\n` +
      `  <part-list><score-part id="P1"><part-name>Lead Sheet</part-name><midi-instrument id="P1-I1"><midi-channel>1</midi-channel><midi-program>25</midi-program></midi-instrument></score-part></part-list>\n` +
      `  <part id="P1">\n`,
  );

  entries.forEach((entry, idx) => {
    parts.push(`    <measure number="${idx + 1}">\n`);
    if (idx === 0) {
      parts.push(
        `      <attributes><divisions>1</divisions><key><fifths>${keyInfo.fifths}</fifths><mode>${keyInfo.mode}</mode></key>` +
          `<time><beats>4</beats><beat-type>4</beat-type></time><clef><sign>G</sign><line>2</line></clef>` +
          `<staff-details><staff-lines>6</staff-lines>` +
          `<staff-tuning line="1"><tuning-step>E</tuning-step><tuning-octave>2</tuning-octave></staff-tuning>` +
          `<staff-tuning line="2"><tuning-step>A</tuning-step><tuning-octave>2</tuning-octave></staff-tuning>` +
          `<staff-tuning line="3"><tuning-step>D</tuning-step><tuning-octave>3</tuning-octave></staff-tuning>` +
          `<staff-tuning line="4"><tuning-step>G</tuning-step><tuning-octave>3</tuning-octave></staff-tuning>` +
          `<staff-tuning line="5"><tuning-step>B</tuning-step><tuning-octave>3</tuning-octave></staff-tuning>` +
          `<staff-tuning line="6"><tuning-step>E</tuning-step><tuning-octave>4</tuning-octave></staff-tuning>` +
          `</staff-details></attributes>\n` +
          `      <direction placement="above"><direction-type><metronome><beat-unit>quarter</beat-unit><per-minute>100</per-minute></metronome></direction-type><sound tempo="100"/></direction>\n`,
      );
    }
    if (entry.section) {
      parts.push(`      <direction placement="above"><direction-type><rehearsal>${xmlEscape(entry.section)}</rehearsal></direction-type></direction>\n`);
    }
    if (/^N\.?C\.?$/i.test(entry.symbol.trim())) {
      parts.push(
        `      <direction placement="above"><direction-type><words>N.C.</words></direction-type></direction>\n` +
          `      <note><rest/><duration>4</duration><voice>1</voice><type>whole</type>` +
          (entry.lyric ? `<lyric number="1"><text>${xmlEscape(entry.lyric)}</text></lyric>` : "") +
          `</note>\n`,
      );
      parts.push(`    </measure>\n`);
      return;
    }
    const sym = parseChordSymbol(entry.symbol);
    const rootPc = sym?.rootPc ?? 0;
    const intervals = sym ? getChordIntervals(sym.quality).slice(0, 4) : [0, 4, 7];
    const rootPitch = PC_TO_PITCH[rootPc] ?? PC_TO_PITCH[0];

    parts.push(
      `      <harmony><root><root-step>${rootPitch.step}</root-step>` +
        (rootPitch.alter !== 0 ? `<root-alter>${rootPitch.alter}</root-alter>` : "") +
        `</root><kind text="${xmlEscape(entry.symbol)}">${qualityToMusicXmlKind(sym?.quality ?? "")}</kind></harmony>\n`,
    );

    const usedStrings = new Set<number>();
    intervals.forEach((semi, ci) => {
      const midi = 48 + rootPc + semi;
      const p = PC_TO_PITCH[midi % 12];
      const oct = Math.floor(midi / 12) - 1;
      const useTech = chooseGuitarFret(midi, usedStrings);
      if (useTech) usedStrings.add(useTech.string);
      parts.push(
        `      <note>${ci > 0 ? "<chord/>" : ""}<pitch><step>${p.step}</step>${p.alter !== 0 ? `<alter>${p.alter}</alter>` : ""}<octave>${oct}</octave></pitch>` +
          `<duration>4</duration><voice>1</voice><type>whole</type>` +
          (useTech ? `<notations><technical><string>${useTech.string}</string><fret>${useTech.fret}</fret></technical></notations>` : "") +
          (ci === 0 && entry.lyric ? `<lyric number="1"><text>${xmlEscape(entry.lyric)}</text></lyric>` : "") +
          `</note>\n`,
      );
    });
    parts.push(`    </measure>\n`);
  });

  parts.push(`  </part>\n</score-partwise>\n`);

  return {
    title,
    artist,
    source: `Lead Sheet · ${chart.source || "Chords"}`,
    sourceUrl: chart.sourceUrl,
    format: "musicxml",
    data: parts.join(""),
    isBase64: false,
    keySignature: chart.key,
    timeSignature: "4/4",
    tempoBpm: 100,
    matchConfidence: chart.matchConfidence || "lead-sheet",
    hasTab: true,
    hasGrandStaff: false,
    tracks: [{ index: 0, name: "Chord Lead Sheet", instrument: "Guitar / Piano", isGrandStaff: false, hasTab: true }],
    versions: [],
  };
}

export function decodeScoreBytes(sheet: SheetMusicData): Uint8Array {
  if (sheet.isBase64) {
    const bin = atob(sheet.data);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  return new TextEncoder().encode(sheet.data);
}

export interface SheetPaletteColors {
  mainGlyphColor: string;
  secondaryGlyphColor: string;
  staffLineColor: string;
  barSeparatorColor: string;
  barNumberColor: string;
  scoreInfoColor: string;
}

export function buildSheetPalette(
  surface: "paper" | "ink",
  polarity: "dark" | "light",
  accentHex = "#38bdf8",
): SheetPaletteColors {
  if (surface === "paper" || polarity === "light") {
    return {
      mainGlyphColor: "#141210",
      secondaryGlyphColor: "#46403a",
      staffLineColor: "#635c54",
      barSeparatorColor: "#38322c",
      barNumberColor: "#6e655c",
      scoreInfoColor: "#141210",
    };
  }
  return {
    mainGlyphColor: "#f3f4f6",
    secondaryGlyphColor: "#cbd5e1",
    staffLineColor: "rgba(226, 232, 240, 0.34)",
    barSeparatorColor: "rgba(226, 232, 240, 0.48)",
    barNumberColor: accentHex || "#94a3b8",
    scoreInfoColor: "#f8fafc",
  };
}

export function estimateMeasureStartSec(
  measureIdx: number,
  totalMeasures: number,
  trackDurationSec: number,
  tempoBpm?: number | null,
  beatsPerMeasure = 4,
): number {
  if (totalMeasures <= 0 || measureIdx <= 0) return 0;
  if (trackDurationSec > 5) {
    return Math.max(0, Math.min(trackDurationSec - 0.5, (measureIdx / totalMeasures) * trackDurationSec));
  }
  const bpm = tempoBpm && tempoBpm >= 30 && tempoBpm <= 280 ? tempoBpm : 120;
  return measureIdx * (60 / bpm) * Math.max(1, beatsPerMeasure);
}

export interface AlphaTabStaffLike {
  isStringed?: boolean;
  isPercussion?: boolean;
  showStandardNotation: boolean;
  showTablature: boolean;
}

export interface AlphaTabTrackLike {
  name?: string;
  staves: AlphaTabStaffLike[];
}

export interface AlphaTabScoreLike {
  tracks: AlphaTabTrackLike[];
  masterBars: unknown[];
}

export type SafeStaveProfileKey = "Score" | "Tab" | "ScoreTab" | "Default";

export interface ResolvedStaveProfile {
  safeTrackIndex: number;
  profileKey: SafeStaveProfileKey;
  fallbackNotice: string | null;
}

/**
 * Ensures every track/staff in a parsed alphaTab score exposes valid notation flags so
 * switching between Sheet, Tabs, and Both never yields an empty StaffSystem (`reading 'staves'`).
 */
export function normalizeScoreStaves(score: AlphaTabScoreLike | null | undefined): boolean {
  if (!score || !Array.isArray(score.tracks) || score.tracks.length === 0) return false;
  if (!Array.isArray(score.masterBars) || score.masterBars.length === 0) return false;
  let hasRenderableTrack = false;
  for (const track of score.tracks) {
    if (!track || !Array.isArray(track.staves) || track.staves.length === 0) continue;
    hasRenderableTrack = true;
    for (const staff of track.staves) {
      if (!staff) continue;
      if (staff.isStringed && !staff.isPercussion) {
        staff.showStandardNotation = true;
        staff.showTablature = true;
      } else if (!staff.showStandardNotation && !staff.showTablature) {
        staff.showStandardNotation = true;
      }
    }
  }
  return hasRenderableTrack;
}

/**
 * Resolves a crash-proof StaveProfile + clamped track index for any score (lead sheet,
 * guitar/bass tab, piano/classical MIDI, ABC, or local GP/MusicXML).
 */
export function resolveSafeStaveProfile(
  score: AlphaTabScoreLike,
  requestedTrackIndex: number,
  requestedMode: NotationMode,
): ResolvedStaveProfile {
  const maxIdx = Math.max(0, score.tracks.length - 1);
  let safeTrackIndex = Math.min(
    Math.max(0, Number.isFinite(requestedTrackIndex) ? Math.floor(requestedTrackIndex) : 0),
    maxIdx,
  );
  if (!Array.isArray(score.tracks[safeTrackIndex]?.staves) || score.tracks[safeTrackIndex].staves.length === 0) {
    const firstValid = score.tracks.findIndex((t) => Array.isArray(t?.staves) && t.staves.length > 0);
    if (firstValid >= 0) safeTrackIndex = firstValid;
  }

  const staves = Array.isArray(score.tracks[safeTrackIndex]?.staves) ? score.tracks[safeTrackIndex].staves : [];
  const hasStandard = staves.some((s) => Boolean(s?.showStandardNotation));
  const hasTab = staves.some((s) => Boolean(s?.showTablature) && !s?.isPercussion);

  if (requestedMode === "tabs") {
    if (hasTab) return { safeTrackIndex, profileKey: "Tab", fallbackNotice: null };
    return {
      safeTrackIndex,
      profileKey: hasStandard ? "Score" : "Default",
      fallbackNotice: "No tablature on this part — showing standard notation",
    };
  }
  if (requestedMode === "scoreTab") {
    if (hasTab && hasStandard) return { safeTrackIndex, profileKey: "ScoreTab", fallbackNotice: null };
    if (hasTab) return { safeTrackIndex, profileKey: "Tab", fallbackNotice: null };
    return {
      safeTrackIndex,
      profileKey: hasStandard ? "Score" : "Default",
      fallbackNotice: "No tablature on this part — showing standard notation",
    };
  }
  if (hasStandard) return { safeTrackIndex, profileKey: "Score", fallbackNotice: null };
  return {
    safeTrackIndex,
    profileKey: hasTab ? "Tab" : "Default",
    fallbackNotice: hasTab ? "Tablature-only part — showing tabs" : null,
  };
}

export function findActiveMeasureIndex(
  currentTimeSec: number,
  offsetSec: number,
  totalMeasures: number,
  trackDurationSec: number,
  tempoBpm?: number | null,
  beatsPerMeasure = 4,
): number {
  if (totalMeasures <= 0) return -1;
  const eff = Math.max(0, currentTimeSec + offsetSec);
  if (trackDurationSec > 5) {
    return Math.min(totalMeasures - 1, Math.max(0, Math.floor((eff / trackDurationSec) * totalMeasures)));
  }
  const bpm = tempoBpm && tempoBpm >= 30 && tempoBpm <= 280 ? tempoBpm : 120;
  const secPerBar = (60 / bpm) * Math.max(1, beatsPerMeasure);
  return Math.min(totalMeasures - 1, Math.max(0, Math.floor(eff / Math.max(0.25, secPerBar))));
}
