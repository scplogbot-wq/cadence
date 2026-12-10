/**
 * Chord sheet parser supporting Ultimate Guitar ([tab]/[ch]), GuitareTab,
 * plain chord-over-lyric sheets, and ChordPro ([G]Lyric).
 * Produces exact column-anchored segments and word-locked atoms so chord badges
 * stay positioned over their exact syllable across any window width.
 */

import { isValidChordSymbol } from "./theory.ts";

export interface ChordAnchor {
  symbol: string;
  col: number;
}

export interface ChordLyricSegment {
  chord?: string;
  text: string;
}

export interface ChordWordAtom {
  /** Segments inside one non-breaking word (handles mid-word chord splits like Cali[D]fornia). */
  parts: ChordLyricSegment[];
  trailingSpace: boolean;
}

export interface ParsedChordLine {
  kind: "section" | "lyric" | "chords-only" | "blank";
  section?: string;
  lyric: string;
  chords: ChordAnchor[];
  segments: ChordLyricSegment[];
}

export interface ParsedChordSheet {
  lines: ParsedChordLine[];
  uniqueChords: string[];
  notes: string[];
}

const SECTION_BRACKET_RE = /^\[([^\]]{1,42})\]$/;
const CHORDPRO_DIR_RE = /^\{(\w+)(?::\s*(.*))?\}$/;
const ASCII_TAB_LINE_RE = /^[eBGDAEebgdae]?\|[-0-9hHpPsSbB\/\\~xX()|\s]{6,}/;
const FRET_LEGEND_RE = /^(?:[A-G][#b]?[^\s]{0,10})\s+[xX0-9]-[xX0-9]-[xX0-9]-[xX0-9]-[xX0-9]-[xX0-9]|^(?:[A-G][#b]?[^\s]{0,10})\s+[xX0-9]{6}\b/;
const PURE_RULE_RE = /^[-=_~*\s]{4,}$/;

function isSectionHeader(trimmed: string): string | null {
  const m = trimmed.match(SECTION_BRACKET_RE);
  if (m) {
    const inner = m[1].trim();
    // Skip inline ChordPro chords like "[G]" or "[Am7]"
    if (isValidChordSymbol(inner)) return null;
    return `[${inner}]`;
  }
  const dir = trimmed.match(CHORDPRO_DIR_RE);
  if (dir) {
    const k = dir[1].toLowerCase();
    const val = (dir[2] || "").trim();
    if (k === "soc" || k === "start_of_chorus") return "[Chorus]";
    if ((k === "c" || k === "comment" || k === "section") && val) return `[${val}]`;
  }
  return null;
}

/** Extracts `[ch]X[/ch]` tokens along with their exact visual column index (tags stripped). */
export function extractTaggedChordLine(rawLine: string): {
  chords: ChordAnchor[];
  isPureChordLine: boolean;
  strippedText: string;
} {
  const chords: ChordAnchor[] = [];
  let stripped = "";
  let nonChordChars = 0;
  let i = 0;

  while (i < rawLine.length) {
    if (rawLine.startsWith("[ch]", i)) {
      const end = rawLine.indexOf("[/ch]", i + 4);
      if (end !== -1) {
        const sym = rawLine.slice(i + 4, end).trim();
        const col = stripped.length;
        if (sym && isValidChordSymbol(sym)) {
          chords.push({ symbol: sym, col });
        }
        stripped += sym;
        i = end + 5;
        continue;
      }
    }
    const ch = rawLine[i];
    stripped += ch;
    if (!/[\s|()xX0-9*.,:\/\-]/.test(ch)) {
      nonChordChars += 1;
    }
    i += 1;
  }

  return {
    chords,
    isPureChordLine: chords.length > 0 && nonChordChars === 0,
    strippedText: stripped,
  };
}

/** Detects an untagged plain-text chord line (e.g., "G        D     Em"). */
function extractPlainChordLine(rawLine: string): ChordAnchor[] | null {
  if (!rawLine.trim() || rawLine.includes("[ch]")) return null;
  const chords: ChordAnchor[] = [];
  const re = /\S+/g;
  let match: RegExpExecArray | null;
  let validCount = 0;
  let totalCount = 0;

  while ((match = re.exec(rawLine)) !== null) {
    const tok = match[0];
    if (/^(?:[|()\/\-*]+|x\d+|\d+x)$/i.test(tok)) continue;
    totalCount += 1;
    const cleanTok = tok.replace(/^[(\[]+|[)\],.;:]+$/g, "");
    if (isValidChordSymbol(cleanTok)) {
      validCount += 1;
      chords.push({ symbol: cleanTok, col: match.index });
    } else {
      return null;
    }
  }

  // Single ambiguous token like "A" alone on a line requires surrounding whitespace or >= 2 chords
  if (totalCount === 0 || validCount === 0) return null;
  if (validCount === 1 && chords[0].symbol === "A" && rawLine.trim() === "A") return null;
  return chords;
}

/** Splits a lyric string at exact chord character columns so pills sit directly above syllables. */
export function splitLyricByChords(lyric: string, anchors: ChordAnchor[]): ChordLyricSegment[] {
  if (anchors.length === 0) {
    return [{ text: lyric }];
  }

  const sorted = [...anchors]
    .sort((a, b) => a.col - b.col)
    .map((a) => ({ ...a }));

  // Gently snap a chord sitting 1 space left of a word start onto that word's first letter
  for (let i = 0; i < sorted.length; i++) {
    const c = sorted[i].col;
    if (c < lyric.length && lyric[c] === " " && c + 1 < lyric.length && lyric[c + 1] !== " ") {
      const nextCol = i + 1 < sorted.length ? sorted[i + 1].col : Infinity;
      if (c + 1 < nextCol) {
        sorted[i].col = c + 1;
      }
    }
  }

  const segments: ChordLyricSegment[] = [];
  let cursor = 0;

  for (let i = 0; i < sorted.length; i++) {
    const anchor = sorted[i];
    const startCol = Math.max(cursor, Math.min(anchor.col, lyric.length));

    if (startCol > cursor) {
      segments.push({ text: lyric.slice(cursor, startCol) });
    }

    const nextAnchor = sorted[i + 1];
    const endCol = nextAnchor
      ? Math.max(startCol, Math.min(nextAnchor.col, lyric.length))
      : lyric.length;

    const slice = lyric.slice(startCol, endCol);
    segments.push({
      chord: anchor.symbol,
      text: slice.length > 0 ? slice : " ",
    });
    cursor = endCol;
  }

  if (cursor < lyric.length) {
    segments.push({ text: lyric.slice(cursor) });
  }

  return segments;
}

/**
 * Groups segments into word-level atoms so responsive wrapping NEVER breaks a mid-word
 * chord (e.g. "Cali[D]fornia") across two lines.
 */
export function groupSegmentsIntoWords(segments: ChordLyricSegment[]): ChordWordAtom[] {
  const atoms: ChordWordAtom[] = [];
  let current: ChordLyricSegment[] = [];

  const flush = (trailingSpace: boolean) => {
    if (current.length > 0) {
      atoms.push({ parts: current, trailingSpace });
      current = [];
    }
  };

  for (const seg of segments) {
    if (!seg.text) {
      if (seg.chord) current.push({ chord: seg.chord, text: "\u00A0" });
      continue;
    }

    // Pure whitespace carrying a chord (e.g. trailing chord after last word)
    if (!seg.text.trim()) {
      if (seg.chord) {
        flush(true);
        atoms.push({ parts: [{ chord: seg.chord, text: "\u00A0\u00A0" }], trailingSpace: true });
      } else {
        flush(true);
      }
      continue;
    }

    // Split segment text into tokens and spaces while keeping chord on the first piece
    const pieces = seg.text.split(/(\s+)/);
    let chordPending = seg.chord;

    for (let pi = 0; pi < pieces.length; pi++) {
      const piece = pieces[pi];
      if (!piece) continue;
      if (/^\s+$/.test(piece)) {
        if (chordPending) {
          // Leading space had the chord attached; pass it to the next non-space token in this segment
          continue;
        }
        flush(true);
      } else {
        current.push({ chord: chordPending, text: piece });
        chordPending = undefined;
      }
    }
    if (chordPending) {
      flush(true);
      atoms.push({ parts: [{ chord: chordPending, text: "\u00A0\u00A0" }], trailingSpace: true });
    }
  }

  flush(false);
  return atoms;
}

function parseChordProLine(rawLine: string): { lyric: string; chords: ChordAnchor[]; segments: ChordLyricSegment[] } | null {
  if (!/\[[A-G][#b]?[^\]]*\]/.test(rawLine)) return null;
  const parts = rawLine.split(/(\[[^\]]+\])/g);
  let lyric = "";
  const chords: ChordAnchor[] = [];
  let foundValid = false;

  for (const part of parts) {
    if (!part) continue;
    if (part.startsWith("[") && part.endsWith("]")) {
      const sym = part.slice(1, -1).trim();
      if (isValidChordSymbol(sym)) {
        chords.push({ symbol: sym, col: lyric.length });
        foundValid = true;
      }
    } else {
      lyric += part;
    }
  }

  if (!foundValid) return null;
  return { lyric, chords, segments: splitLyricByChords(lyric, chords) };
}

function isHeaderNoiseLine(rawLine: string, seenSectionOrLyric: boolean): boolean {
  const trimmed = rawLine.trim();
  if (!trimmed) return false;
  if (ASCII_TAB_LINE_RE.test(trimmed)) return true;
  if (PURE_RULE_RE.test(trimmed)) return true;
  if (FRET_LEGEND_RE.test(trimmed)) return true;
  // UG top-of-chart multi-column chord table (e.g. "[ch]Amaj7[/ch] x02120  [ch]Dmaj7[/ch] x57675")
  const stripped = trimmed.replace(/\[\/?ch\]/g, "");
  if (/[xX0-9]{5,6}/.test(stripped) && /[A-G]/.test(stripped) && !seenSectionOrLyric) {
    return true;
  }
  if (!seenSectionOrLyric) {
    const low = stripped.toLowerCase();
    if (
      low.startsWith("notes:") ||
      low.startsWith("capo") ||
      low.startsWith("tuning") ||
      low.startsWith("strumming") ||
      low.startsWith("key:") ||
      low.startsWith("tone:") ||
      low.startsWith("- shown for") ||
      low.startsWith("- for easier") ||
      (low.includes("verse") && low.includes("chorus") && low.includes("pre-chorus"))
    ) {
      return true;
    }
  }
  return false;
}

export function parseChordSheet(rawContent: string): ParsedChordSheet {
  const normalized = rawContent
    .replace(/\r\n/g, "\n")
    .replace(/\[\/?tab\]/gi, "");

  const rawLines = normalized.split("\n");
  const lines: ParsedChordLine[] = [];
  const notes: string[] = [];
  const uniqueSet = new Set<string>();
  const uniqueChords: string[] = [];

  const recordChords = (anchors: ChordAnchor[]) => {
    for (const a of anchors) {
      if (!/^N\.?C\.?$/i.test(a.symbol) && !uniqueSet.has(a.symbol)) {
        uniqueSet.add(a.symbol);
        uniqueChords.push(a.symbol);
      }
    }
  };

  let seenBody = false;
  let i = 0;

  while (i < rawLines.length) {
    const raw = rawLines[i];
    const trimmed = raw.trim();

    if (!trimmed) {
      if (lines.length > 0 && lines[lines.length - 1].kind !== "blank") {
        lines.push({ kind: "blank", lyric: "", chords: [], segments: [] });
      }
      i += 1;
      continue;
    }

    const section = isSectionHeader(trimmed);
    if (section) {
      seenBody = true;
      lines.push({ kind: "section", section, lyric: "", chords: [], segments: [] });
      i += 1;
      continue;
    }

    if (isHeaderNoiseLine(raw, seenBody)) {
      const cleanNote = trimmed.replace(/\[\/?ch\]/g, "");
      if (cleanNote && !ASCII_TAB_LINE_RE.test(cleanNote) && !PURE_RULE_RE.test(cleanNote)) {
        notes.push(cleanNote);
      }
      i += 1;
      continue;
    }

    // 1. Check UG tagged chord row ([ch]G[/ch] ... [ch]D[/ch])
    if (raw.includes("[ch]")) {
      const tagged = extractTaggedChordLine(raw);
      if (tagged.isPureChordLine) {
        seenBody = true;
        recordChords(tagged.chords);
        // Pair with next line if next line is a lyric line (not blank, not section, not another chord line)
        const nextRaw = i + 1 < rawLines.length ? rawLines[i + 1] : "";
        const nextTrim = nextRaw.trim();
        const nextIsSection = Boolean(nextTrim && isSectionHeader(nextTrim));
        const nextIsTaggedChord = nextRaw.includes("[ch]") && extractTaggedChordLine(nextRaw).isPureChordLine;
        const nextIsPlainChord = Boolean(extractPlainChordLine(nextRaw));
        const nextIsNoise = isHeaderNoiseLine(nextRaw, seenBody);

        if (nextTrim && !nextIsSection && !nextIsTaggedChord && !nextIsPlainChord && !nextIsNoise) {
          lines.push({
            kind: "lyric",
            lyric: nextRaw,
            chords: tagged.chords,
            segments: splitLyricByChords(nextRaw, tagged.chords),
          });
          i += 2;
          continue;
        }

        // Pure chord progression row (e.g. Intro / Interlude)
        lines.push({
          kind: "chords-only",
          lyric: "",
          chords: tagged.chords,
          segments: tagged.chords.map((c) => ({ chord: c.symbol, text: "" })),
        });
        i += 1;
        continue;
      }

      // Inline tagged line like "Intro: [ch]Em7[/ch] [ch]G[/ch]"
      if (tagged.chords.length > 0) {
        seenBody = true;
        recordChords(tagged.chords);
        lines.push({
          kind: "chords-only",
          lyric: tagged.strippedText.trim(),
          chords: tagged.chords,
          segments: tagged.chords.map((c) => ({ chord: c.symbol, text: "" })),
        });
        i += 1;
        continue;
      }
    }

    // 2. Check ChordPro inline syntax ("[G]Joy to the [D]world")
    const cp = parseChordProLine(raw);
    if (cp) {
      seenBody = true;
      recordChords(cp.chords);
      lines.push({
        kind: cp.lyric.trim() ? "lyric" : "chords-only",
        lyric: cp.lyric,
        chords: cp.chords,
        segments: cp.segments,
      });
      i += 1;
      continue;
    }

    // 3. Check plain untagged chord row above a lyric row
    const plainChords = extractPlainChordLine(raw);
    if (plainChords) {
      seenBody = true;
      recordChords(plainChords);
      const nextRaw = i + 1 < rawLines.length ? rawLines[i + 1] : "";
      const nextTrim = nextRaw.trim();
      const nextIsSection = Boolean(nextTrim && isSectionHeader(nextTrim));
      const nextIsChord = Boolean(extractPlainChordLine(nextRaw)) || nextRaw.includes("[ch]");
      if (nextTrim && !nextIsSection && !nextIsChord && !isHeaderNoiseLine(nextRaw, seenBody)) {
        lines.push({
          kind: "lyric",
          lyric: nextRaw,
          chords: plainChords,
          segments: splitLyricByChords(nextRaw, plainChords),
        });
        i += 2;
        continue;
      }
      lines.push({
        kind: "chords-only",
        lyric: "",
        chords: plainChords,
        segments: plainChords.map((c) => ({ chord: c.symbol, text: "" })),
      });
      i += 1;
      continue;
    }

    // 4. Plain lyric line without chords above it (e.g., "And Heaven and nature sing,")
    seenBody = true;
    lines.push({
      kind: "lyric",
      lyric: raw,
      chords: [],
      segments: [{ text: raw }],
    });
    i += 1;
  }

  // Trim leading/trailing blanks
  while (lines.length > 0 && lines[0].kind === "blank") lines.shift();
  while (lines.length > 0 && lines[lines.length - 1].kind === "blank") lines.pop();

  return { lines, uniqueChords, notes };
}
