/** Chord sheet parser supporting Ultimate Guitar ([tab]/[ch]), GuitareTab, plain chord-over-lyric & ChordPro. */
import { isValidChordSymbol } from "./theory.ts";

export interface ChordAnchor { symbol: string; col: number; }
export interface ChordLyricSegment { chord?: string; text: string; }
export interface ChordWordAtom { parts: ChordLyricSegment[]; trailingSpace: boolean; }
export interface ParsedChordLine {
  kind: "section" | "lyric" | "chords-only" | "blank";
  section?: string;
  lyric: string;
  chords: ChordAnchor[];
  segments: ChordLyricSegment[];
}
export interface ParsedChordSheet { lines: ParsedChordLine[]; uniqueChords: string[]; notes: string[]; }

const SECTION_BRACKET_RE = /^\[([^\]]{1,42})\]$/;
const CHORDPRO_DIR_RE = /^\{(\w+)(?::\s*(.*))?\}$/;
const ASCII_TAB_LINE_RE = /^[eBGDAEebgdae]?\|[-0-9hHpPsSbB\/\\~xX()|\s]{6,}/;
const FRET_LEGEND_RE = /^(?:[A-G][#b]?[^\s]{0,10})\s+[xX0-9]-[xX0-9]-[xX0-9]-[xX0-9]-[xX0-9]-[xX0-9]|^(?:[A-G][#b]?[^\s]{0,10})\s+[xX0-9]{6}\b/;
const PURE_RULE_RE = /^[-=_~*\s]{4,}$/;
const HEADER_PREFIXES = ["notes:", "capo", "tuning", "strumming", "key:", "tone:", "- shown for", "- for easier"];

function isSectionHeader(trimmed: string): string | null {
  const m = SECTION_BRACKET_RE.exec(trimmed);
  if (m) {
    const inner = m[1].trim();
    return isValidChordSymbol(inner) ? null : `[${inner}]`;
  }
  const dir = CHORDPRO_DIR_RE.exec(trimmed);
  if (dir) {
    const k = dir[1].toLowerCase();
    const val = (dir[2] || "").trim();
    if (k === "soc" || k === "start_of_chorus") return "[Chorus]";
    if ((k === "c" || k === "comment" || k === "section") && val) return `[${val}]`;
  }
  return null;
}

export function extractTaggedChordLine(rawLine: string): { chords: ChordAnchor[]; inlineChords: ChordAnchor[]; isPureChordLine: boolean; strippedText: string; inlineLyric: string } {
  const chords: ChordAnchor[] = [];
  const inlineChords: ChordAnchor[] = [];
  let stripped = "";
  let inlineLyric = "";
  let nonChordChars = 0;
  for (let i = 0; i < rawLine.length; ) {
    if (rawLine.startsWith("[ch]", i)) {
      const end = rawLine.indexOf("[/ch]", i + 4);
      if (end !== -1) {
        const sym = rawLine.slice(i + 4, end).trim();
        if (sym && isValidChordSymbol(sym)) {
          chords.push({ symbol: sym, col: stripped.length });
          inlineChords.push({ symbol: sym, col: inlineLyric.length });
        } else {
          inlineLyric += sym;
        }
        stripped += sym;
        i = end + 5;
        continue;
      }
    }
    const ch = rawLine[i++];
    stripped += ch;
    inlineLyric += ch;
    if (!/[\s|()xX0-9*.,:\/\-]/.test(ch)) nonChordChars += 1;
  }
  return { chords, inlineChords, isPureChordLine: chords.length > 0 && nonChordChars === 0, strippedText: stripped, inlineLyric };
}

function extractPlainChordLine(rawLine: string): ChordAnchor[] | null {
  if (!rawLine.trim() || rawLine.includes("[ch]")) return null;
  const chords: ChordAnchor[] = [];
  const re = /\S+/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(rawLine)) !== null) {
    const tok = match[0];
    if (/^(?:[|()\/\-*]+|x\d+|\d+x)$/i.test(tok)) continue;
    const clean = tok.replace(/^[(\[]+|[)\],.;:]+$/g, "");
    if (!isValidChordSymbol(clean)) return null;
    chords.push({ symbol: clean, col: match.index });
  }
  if (chords.length === 0 || (chords.length === 1 && chords[0].symbol === "A" && rawLine.trim() === "A")) return null;
  return chords;
}

/** TS-CE5 fix: exact lyric text preservation (`segments.map(s => s.text).join("") === lyric`) even on duplicate/OOB cols. */
export function splitLyricByChords(lyric: string, anchors: ChordAnchor[]): ChordLyricSegment[] {
  if (anchors.length === 0) return [{ text: lyric }];
  const sorted = anchors.map((a) => ({ symbol: a.symbol, col: a.col })).sort((a, b) => a.col - b.col);
  for (let i = 0; i < sorted.length; i++) {
    const c = sorted[i].col;
    if (c >= 0 && c + 1 < lyric.length && lyric[c] === " " && lyric[c + 1] !== " ") {
      const nextCol = i + 1 < sorted.length ? sorted[i + 1].col : Infinity;
      if (c + 1 < nextCol) sorted[i].col = c + 1;
    }
  }
  const segments: ChordLyricSegment[] = [];
  let cursor = 0;
  for (let i = 0; i < sorted.length; i++) {
    const startCol = Math.max(cursor, Math.min(sorted[i].col, lyric.length));
    if (startCol > cursor) segments.push({ text: lyric.slice(cursor, startCol) });
    const endCol = i + 1 < sorted.length ? Math.max(startCol, Math.min(sorted[i + 1].col, lyric.length)) : lyric.length;
    segments.push({ chord: sorted[i].symbol, text: lyric.slice(startCol, endCol) });
    cursor = endCol;
  }
  if (cursor < lyric.length) segments.push({ text: lyric.slice(cursor) });
  return segments;
}

export function groupSegmentsIntoWords(segments: ChordLyricSegment[]): ChordWordAtom[] {
  const atoms: ChordWordAtom[] = [];
  let current: ChordLyricSegment[] = [];
  const flush = (trailingSpace: boolean) => {
    if (current.length > 0) { atoms.push({ parts: current, trailingSpace }); current = []; }
  };
  for (const seg of segments) {
    if (!seg.text) {
      if (seg.chord) current.push({ chord: seg.chord, text: "\u00A0" });
      continue;
    }
    if (!seg.text.trim()) {
      flush(true);
      if (seg.chord) atoms.push({ parts: [{ chord: seg.chord, text: "\u00A0\u00A0" }], trailingSpace: true });
      continue;
    }
    let chordPending = seg.chord;
    for (const piece of seg.text.split(/(\s+)/)) {
      if (!piece) continue;
      if (/^\s+$/.test(piece)) {
        if (!chordPending) flush(true);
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
  if (!/\[(?:\s*[A-G][#b]?[^\]]*|\s*[Nn]\.?[Cc]\.?\s*)\]/.test(rawLine)) return null;
  let lyric = "";
  const chords: ChordAnchor[] = [];
  for (const part of rawLine.split(/(\[[^\]]+\])/g)) {
    if (!part) continue;
    if (part.startsWith("[") && part.endsWith("]")) {
      const sym = part.slice(1, -1).trim();
      if (isValidChordSymbol(sym)) chords.push({ symbol: sym, col: lyric.length });
      else lyric += part;
    } else { lyric += part; }
  }
  return chords.length > 0 ? { lyric, chords, segments: splitLyricByChords(lyric, chords) } : null;
}

function isHeaderNoiseLine(rawLine: string, seenBody: boolean): boolean {
  const trimmed = rawLine.trim();
  if (!trimmed) return false;
  if (ASCII_TAB_LINE_RE.test(trimmed) || PURE_RULE_RE.test(trimmed) || FRET_LEGEND_RE.test(trimmed)) return true;
  const stripped = trimmed.replace(/\[\/?ch\]/g, "");
  if (!seenBody && /[xX0-9]{5,6}/.test(stripped) && /[A-G]/.test(stripped)) return true;
  if (!seenBody) {
    const low = stripped.toLowerCase();
    if (HEADER_PREFIXES.some((p) => low.startsWith(p)) || (low.includes("verse") && low.includes("chorus") && low.includes("pre-chorus"))) {
      return true;
    }
  }
  return false;
}

export function parseChordSheet(rawContent: string): ParsedChordSheet {
  const rawLines = rawContent.replace(/\r\n/g, "\n").replace(/\[\/?tab\]/gi, "").split("\n");
  const lines: ParsedChordLine[] = [];
  const notes: string[] = [];
  const uniqueSet = new Set<string>();
  const uniqueChords: string[] = [];
  const recordChords = (anchors: ChordAnchor[]) => {
    for (const a of anchors) {
      if (!/^N\.?C\.?$/i.test(a.symbol) && !uniqueSet.has(a.symbol)) { uniqueSet.add(a.symbol); uniqueChords.push(a.symbol); }
    }
  };
  const canPairLyric = (nextRaw: string, seenBody: boolean): boolean => {
    const nextTrim = nextRaw.trim();
    if (!nextTrim || isSectionHeader(nextTrim) || isHeaderNoiseLine(nextRaw, seenBody)) return false;
    if (nextRaw.includes("[ch]") && extractTaggedChordLine(nextRaw).isPureChordLine) return false;
    return !extractPlainChordLine(nextRaw);
  };

  let seenBody = false;
  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i];
    const trimmed = raw.trim();
    if (!trimmed) {
      if (lines.length > 0 && lines[lines.length - 1].kind !== "blank") lines.push({ kind: "blank", lyric: "", chords: [], segments: [] });
      continue;
    }
    const section = isSectionHeader(trimmed);
    if (section) { seenBody = true; lines.push({ kind: "section", section, lyric: "", chords: [], segments: [] }); continue; }
    if (isHeaderNoiseLine(raw, seenBody)) {
      const cleanNote = trimmed.replace(/\[\/?ch\]/g, "");
      if (cleanNote && !ASCII_TAB_LINE_RE.test(cleanNote) && !PURE_RULE_RE.test(cleanNote)) notes.push(cleanNote);
      continue;
    }
    if (raw.includes("[ch]")) {
      const tagged = extractTaggedChordLine(raw);
      if (tagged.isPureChordLine) {
        seenBody = true; recordChords(tagged.chords);
        const nextRaw = i + 1 < rawLines.length ? rawLines[i + 1] : "";
        if (canPairLyric(nextRaw, seenBody)) {
          lines.push({ kind: "lyric", lyric: nextRaw, chords: tagged.chords, segments: splitLyricByChords(nextRaw, tagged.chords) });
          i += 1;
        } else {
          lines.push({ kind: "chords-only", lyric: "", chords: tagged.chords, segments: tagged.chords.map((c) => ({ chord: c.symbol, text: "" })) });
        }
        continue;
      }
      if (tagged.chords.length > 0) {
        seenBody = true; recordChords(tagged.chords);
        if (tagged.inlineLyric.trim()) {
          lines.push({ kind: "lyric", lyric: tagged.inlineLyric, chords: tagged.inlineChords, segments: splitLyricByChords(tagged.inlineLyric, tagged.inlineChords) });
        } else {
          lines.push({ kind: "chords-only", lyric: tagged.strippedText.trim(), chords: tagged.chords, segments: tagged.chords.map((c) => ({ chord: c.symbol, text: "" })) });
        }
        continue;
      }
    }
    const cp = parseChordProLine(raw);
    if (cp) {
      seenBody = true; recordChords(cp.chords);
      lines.push({ kind: cp.lyric.trim() ? "lyric" : "chords-only", lyric: cp.lyric, chords: cp.chords, segments: cp.segments });
      continue;
    }
    const plain = extractPlainChordLine(raw);
    if (plain) {
      seenBody = true; recordChords(plain);
      const nextRaw = i + 1 < rawLines.length ? rawLines[i + 1] : "";
      if (canPairLyric(nextRaw, seenBody) && !nextRaw.includes("[ch]")) {
        lines.push({ kind: "lyric", lyric: nextRaw, chords: plain, segments: splitLyricByChords(nextRaw, plain) });
        i += 1;
      } else {
        lines.push({ kind: "chords-only", lyric: "", chords: plain, segments: plain.map((c) => ({ chord: c.symbol, text: "" })) });
      }
      continue;
    }
    seenBody = true;
    lines.push({ kind: "lyric", lyric: raw, chords: [], segments: [{ text: raw }] });
  }
  while (lines.length > 0 && lines[0].kind === "blank") lines.shift();
  while (lines.length > 0 && lines[lines.length - 1].kind === "blank") lines.pop();
  return { lines, uniqueChords, notes };
}
