import { isValidChordSymbol } from "./theory.ts";

export interface ChordAnchor { symbol: string; col: number; }
export interface ChordLyricSegment { chord?: string; text: string; }
export interface ChordWordAtom { parts: ChordLyricSegment[]; trailingSpace: boolean; }
export interface ParsedChordLine { kind: "section" | "lyric" | "chords-only" | "blank"; section?: string; lyric: string; chords: ChordAnchor[]; segments: ChordLyricSegment[]; }
export interface ParsedChordSheet { lines: ParsedChordLine[]; uniqueChords: string[]; notes: string[]; }

const SECTION_BRACKET_RE = /^\[([^\]]{1,42})\]$/;
const CHORDPRO_DIR_RE = /^\{(\w+)(?::\s*(.*))?\}$/;
const ASCII_TAB_RE = /^[eBGDAEebgdae]?\|[-0-9hHpPsSbB\/\\~xX()|\s]{6,}/;
const FRET_LEGEND_RE = /^(?:[A-G][#b]?[^\s]{0,10})\s+[xX0-9]-[xX0-9]-[xX0-9]-[xX0-9]-[xX0-9]-[xX0-9]|^(?:[A-G][#b]?[^\s]{0,10})\s+[xX0-9]{6}\b/;
const PURE_RULE_RE = /^[-=_~*\s]{4,}$/;
const HEADER_PREFIXES = ["notes:", "capo", "tuning", "strumming", "key:", "tone:", "- shown for", "- for easier"];

function isSectionHeader(trimmed: string): string | null {
  const m = SECTION_BRACKET_RE.exec(trimmed);
  if (m) { const inner = m[1].trim(); return isValidChordSymbol(inner) ? null : `[${inner}]`; }
  const d = CHORDPRO_DIR_RE.exec(trimmed);
  if (d) { const k = d[1].toLowerCase(), v = (d[2] || "").trim(); if (k === "soc" || k === "start_of_chorus") return "[Chorus]"; if ((k === "c" || k === "comment" || k === "section") && v) return `[${v}]`; }
  return null;
}

export function extractTaggedChordLine(rawLine: string) {
  const chords: ChordAnchor[] = [], inlineChords: ChordAnchor[] = [];
  let stripped = "", inlineLyric = "", nonChord = 0;
  for (let i = 0; i < rawLine.length; ) {
    if (rawLine.startsWith("[ch]", i)) {
      const end = rawLine.indexOf("[/ch]", i + 4);
      if (end !== -1) {
        const sym = rawLine.slice(i + 4, end).trim();
        if (sym && isValidChordSymbol(sym)) { chords.push({ symbol: sym, col: stripped.length }); inlineChords.push({ symbol: sym, col: inlineLyric.length }); }
        else inlineLyric += sym;
        stripped += sym; i = end + 5; continue;
      }
    }
    const ch = rawLine[i++]; stripped += ch; inlineLyric += ch;
    if (!/[\s|()xX0-9*.,:\/\-]/.test(ch)) nonChord++;
  }
  return { chords, inlineChords, isPureChordLine: chords.length > 0 && nonChord === 0, strippedText: stripped, inlineLyric };
}

function extractPlainChordLine(rawLine: string): ChordAnchor[] | null {
  if (!rawLine.trim() || rawLine.includes("[ch]")) return null;
  const chords: ChordAnchor[] = [], re = /\S+/g; let m: RegExpExecArray | null;
  while ((m = re.exec(rawLine)) !== null) {
    if (/^(?:[|()\/\-*]+|x\d+|\d+x)$/i.test(m[0])) continue;
    const clean = m[0].replace(/^[(\[]+|[)\],.;:]+$/g, "");
    if (!isValidChordSymbol(clean)) return null;
    chords.push({ symbol: clean, col: m.index });
  }
  return !chords.length || (chords.length === 1 && chords[0].symbol === "A" && rawLine.trim() === "A") ? null : chords;
}

export function splitLyricByChords(lyric: string, anchors: ChordAnchor[]): ChordLyricSegment[] {
  if (!anchors.length) return [{ text: lyric }];
  const sorted = anchors.map((a) => ({ symbol: a.symbol, col: a.col })).sort((a, b) => a.col - b.col);
  for (let i = 0; i < sorted.length; i++) {
    const c = sorted[i].col;
    if (c >= 0 && c + 1 < lyric.length && lyric[c] === " " && lyric[c + 1] !== " " && c + 1 < (i + 1 < sorted.length ? sorted[i + 1].col : Infinity)) sorted[i].col = c + 1;
  }
  const segs: ChordLyricSegment[] = []; let cur = 0;
  for (let i = 0; i < sorted.length; i++) {
    const s = Math.max(cur, Math.min(sorted[i].col, lyric.length));
    if (s > cur) segs.push({ text: lyric.slice(cur, s) });
    const e = i + 1 < sorted.length ? Math.max(s, Math.min(sorted[i + 1].col, lyric.length)) : lyric.length;
    segs.push({ chord: sorted[i].symbol, text: lyric.slice(s, e) }); cur = e;
  }
  if (cur < lyric.length) segs.push({ text: lyric.slice(cur) });
  return segs;
}

export function groupSegmentsIntoWords(segments: ChordLyricSegment[]): ChordWordAtom[] {
  const atoms: ChordWordAtom[] = []; let cur: ChordLyricSegment[] = [];
  const flush = (sp: boolean) => { if (cur.length) { atoms.push({ parts: cur, trailingSpace: sp }); cur = []; } };
  for (const seg of segments) {
    if (!seg.text) { if (seg.chord) cur.push({ chord: seg.chord, text: "\u00A0" }); continue; }
    if (!seg.text.trim()) { flush(true); if (seg.chord) atoms.push({ parts: [{ chord: seg.chord, text: "\u00A0\u00A0" }], trailingSpace: true }); continue; }
    let pending = seg.chord;
    for (const piece of seg.text.split(/(\s+)/)) {
      if (!piece) continue;
      if (/^\s+$/.test(piece)) { if (!pending) flush(true); }
      else { cur.push({ chord: pending, text: piece }); pending = undefined; }
    }
    if (pending) { flush(true); atoms.push({ parts: [{ chord: pending, text: "\u00A0\u00A0" }], trailingSpace: true }); }
  }
  flush(false); return atoms;
}

function parseChordProLine(rawLine: string) {
  if (!/\[(?:\s*[A-G][#b]?[^\]]*|\s*[Nn]\.?[Cc]\.?\s*)\]/.test(rawLine)) return null;
  let lyric = ""; const chords: ChordAnchor[] = [];
  for (const part of rawLine.split(/(\[[^\]]+\])/g)) {
    if (!part) continue;
    if (part.startsWith("[") && part.endsWith("]")) { const sym = part.slice(1, -1).trim(); if (isValidChordSymbol(sym)) chords.push({ symbol: sym, col: lyric.length }); else lyric += part; }
    else lyric += part;
  }
  return chords.length ? { lyric, chords, segments: splitLyricByChords(lyric, chords) } : null;
}

function isHeaderNoise(rawLine: string, seenBody: boolean): boolean {
  const t = rawLine.trim(); if (!t) return false;
  if (ASCII_TAB_RE.test(t) || PURE_RULE_RE.test(t) || FRET_LEGEND_RE.test(t)) return true;
  if (seenBody) return false;
  const s = t.replace(/\[\/?ch\]/g, ""), low = s.toLowerCase();
  return (/[xX0-9]{5,6}/.test(s) && /[A-G]/.test(s)) || HEADER_PREFIXES.some((p) => low.startsWith(p)) || (low.includes("verse") && low.includes("chorus") && low.includes("pre-chorus"));
}

export function parseChordSheet(rawContent: string): ParsedChordSheet {
  const rawLines = rawContent.replace(/\r\n/g, "\n").replace(/\[\/?tab\]/gi, "").split("\n");
  const lines: ParsedChordLine[] = [], notes: string[] = [], seen = new Set<string>(), uniqueChords: string[] = [];
  const rec = (as: ChordAnchor[]) => { for (const a of as) if (!/^N\.?C\.?$/i.test(a.symbol) && !seen.has(a.symbol)) { seen.add(a.symbol); uniqueChords.push(a.symbol); } };
  const canPair = (next: string, body: boolean) => { const nt = next.trim(); return Boolean(nt) && !isSectionHeader(nt) && !isHeaderNoise(next, body) && !(next.includes("[ch]") && extractTaggedChordLine(next).isPureChordLine) && !extractPlainChordLine(next); };
  let seenBody = false;
  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i], trimmed = raw.trim();
    if (!trimmed) { if (lines.length && lines[lines.length - 1].kind !== "blank") lines.push({ kind: "blank", lyric: "", chords: [], segments: [] }); continue; }
    const sec = isSectionHeader(trimmed);
    if (sec) { seenBody = true; lines.push({ kind: "section", section: sec, lyric: "", chords: [], segments: [] }); continue; }
    if (isHeaderNoise(raw, seenBody)) { const n = trimmed.replace(/\[\/?ch\]/g, ""); if (n && !ASCII_TAB_RE.test(n) && !PURE_RULE_RE.test(n)) notes.push(n); continue; }
    if (raw.includes("[ch]")) {
      const tg = extractTaggedChordLine(raw);
      if (tg.isPureChordLine) {
        seenBody = true; rec(tg.chords);
        const nxt = i + 1 < rawLines.length ? rawLines[i + 1] : "";
        if (canPair(nxt, seenBody)) { lines.push({ kind: "lyric", lyric: nxt, chords: tg.chords, segments: splitLyricByChords(nxt, tg.chords) }); i++; }
        else lines.push({ kind: "chords-only", lyric: "", chords: tg.chords, segments: tg.chords.map((c) => ({ chord: c.symbol, text: "" })) });
        continue;
      }
      if (tg.chords.length) {
        seenBody = true; rec(tg.chords);
        lines.push(tg.inlineLyric.trim() ? { kind: "lyric", lyric: tg.inlineLyric, chords: tg.inlineChords, segments: splitLyricByChords(tg.inlineLyric, tg.inlineChords) } : { kind: "chords-only", lyric: tg.strippedText.trim(), chords: tg.chords, segments: tg.chords.map((c) => ({ chord: c.symbol, text: "" })) });
        continue;
      }
    }
    const cp = parseChordProLine(raw);
    if (cp) { seenBody = true; rec(cp.chords); lines.push({ kind: cp.lyric.trim() ? "lyric" : "chords-only", ...cp }); continue; }
    const pl = extractPlainChordLine(raw);
    if (pl) {
      seenBody = true; rec(pl);
      const nxt = i + 1 < rawLines.length ? rawLines[i + 1] : "";
      if (canPair(nxt, seenBody) && !nxt.includes("[ch]")) { lines.push({ kind: "lyric", lyric: nxt, chords: pl, segments: splitLyricByChords(nxt, pl) }); i++; }
      else lines.push({ kind: "chords-only", lyric: "", chords: pl, segments: pl.map((c) => ({ chord: c.symbol, text: "" })) });
      continue;
    }
    seenBody = true; lines.push({ kind: "lyric", lyric: raw, chords: [], segments: [{ text: raw }] });
  }
  while (lines.length && lines[0].kind === "blank") lines.shift();
  while (lines.length && lines[lines.length - 1].kind === "blank") lines.pop();
  return { lines, uniqueChords, notes };
}
