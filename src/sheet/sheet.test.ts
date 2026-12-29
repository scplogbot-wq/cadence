import assert from "node:assert/strict";
import test from "node:test";
import * as alphaTab from "@coderline/alphatab/core";
import type { ChordChartData } from "../api/bridge.ts";
import { buildLeadSheetFromChords, buildSheetPalette, decodeScoreBytes, estimateMeasureStartSec, findActiveMeasureIndex, normalizeScoreStaves, qualityToMusicXmlKind, resolveSafeStaveProfile } from "./leadSheet.ts";

const SAMPLE: ChordChartData = {
  title: "Hotel California", artist: "Eagles", source: "Ultimate Guitar", sourceUrl: "https://tabs.ultimate-guitar.com/tab/eagles/hotel-california-chords-46190",
  key: "Bm", capo: 2, tuning: "E A D G B E", rating: 4.9, votes: 12000, matchConfidence: "exact",
  content: "[Verse 1]\n[ch]Bm[/ch] On a dark desert highway, [ch]F#[/ch] cool wind in my hair\n[ch]A[/ch] Warm smell of colitas, [ch]E[/ch] rising up through the air",
  contentFormat: "ug", voicings: {}, versions: [],
};

function renderSvg(xmlBytes: Uint8Array, trackIdx: number, mode: "sheet" | "tabs" | "scoreTab") {
  const settings = new alphaTab.Settings(); settings.core.engine = "svg"; settings.core.useWorkers = false;
  const score = alphaTab.importer.ScoreLoader.loadScoreFromBytes(xmlBytes, settings);
  assert.equal(normalizeScoreStaves(score), true);
  const resolved = resolveSafeStaveProfile(score, trackIdx, mode);
  settings.display.staveProfile = alphaTab.StaveProfile[resolved.profileKey];
  const r = new alphaTab.rendering.ScoreRenderer(settings); r.width = 800;
  let svgChars = 0, err: unknown = null;
  r.error.on((e) => { err = e; }); r.partialLayoutFinished.on((ev) => { r.renderResult(ev.id); });
  r.partialRenderFinished.on((ev) => { svgChars += String(ev.renderResult || "").length; });
  r.renderScore(score, [resolved.safeTrackIndex]);
  assert.equal(err, null); return { svgChars, resolved };
}

test("buildLeadSheetFromChords produces valid MusicXML 4.0 with harmony, frets, and key", () => {
  const sh = buildLeadSheetFromChords(SAMPLE, "Hotel California", "Eagles")!;
  assert.ok(sh && sh.format === "musicxml" && sh.keySignature === "Bm" && /^Lead Sheet/.test(sh.source));
  for (const s of ['<score-partwise version="4.0">', "<fifths>2</fifths><mode>minor</mode>", "<harmony>", "<technical><string>", "<rehearsal>Verse 1</rehearsal>"]) assert.ok(sh.data.includes(s));
});

test("decodeScoreBytes handles UTF-8 MusicXML and Base64 binary scores cleanly", () => {
  const sh = buildLeadSheetFromChords(SAMPLE, "Hotel California", "Eagles")!;
  const b = decodeScoreBytes(sh); assert.ok(b.length > 200 && new TextDecoder().decode(b).startsWith("<?xml"));
  assert.deepEqual([...decodeScoreBytes({ ...sh, format: "gp", isBase64: true, data: Buffer.from([0x50, 0x4b, 0x03, 0x04]).toString("base64") })], [0x50, 0x4b, 0x03, 0x04]);
});

test("buildSheetPalette switches high-contrast ink cleanly for paper vs dark theme", () => {
  assert.equal(buildSheetPalette("paper", "dark").mainGlyphColor, "#141210");
  const ink = buildSheetPalette("ink", "dark", "#38bdf8");
  assert.equal(ink.mainGlyphColor, "#f3f4f6"); assert.equal(ink.barNumberColor, "#38bdf8");
});

test("measure seek & active measure index round-trip accurately", () => {
  const t = estimateMeasureStartSec(16, 64, 240); assert.equal(t, 60);
  assert.equal(findActiveMeasureIndex(t + 0.1, 0, 64, 240), 16);
  assert.equal(findActiveMeasureIndex(0, -1, 64, 240), 0); assert.equal(findActiveMeasureIndex(999, 0, 64, 240), 63);
});

test("AlphaTab renders lead sheets across Sheet, Tabs, and Both without staves crash", () => {
  const bytes = decodeScoreBytes(buildLeadSheetFromChords(SAMPLE, "Hotel California", "Eagles")!);
  for (const mode of ["sheet", "tabs", "scoreTab"] as const) for (const idx of [0, 3]) {
    const { svgChars, resolved } = renderSvg(bytes, idx, mode);
    assert.ok(svgChars > 1000 && resolved.safeTrackIndex === 0 && resolved.fallbackNotice === null);
  }
});

test("AlphaTab falls back to Standard Notation when piano score opens in Tabs or Both", () => {
  const bytes = new TextEncoder().encode(`<?xml version="1.0" encoding="UTF-8"?><score-partwise version="4.0"><part-list><score-part id="P1"><part-name>Piano</part-name></score-part></part-list><part id="P1"><measure number="1"><attributes><divisions>1</divisions><key><fifths>0</fifths></key><time><beats>4</beats><beat-type>4</beat-type></time><clef><sign>G</sign><line>2</line></clef></attributes><note><pitch><step>C</step><octave>4</octave></pitch><duration>4</duration><type>whole</type></note></measure></part></score-partwise>`);
  for (const mode of ["sheet", "tabs", "scoreTab"] as const) {
    const { svgChars, resolved } = renderSvg(bytes, 0, mode);
    assert.ok(svgChars > 500 && resolved.profileKey === "Score");
    if (mode === "sheet") assert.equal(resolved.fallbackNotice, null); else assert.match(resolved.fallbackNotice ?? "", /standard notation/i);
  }
});

test("normalizeScoreStaves rejects empty scores cleanly", () => {
  assert.equal(normalizeScoreStaves(null), false);
  assert.equal(normalizeScoreStaves({ tracks: [], masterBars: [] }), false);
  assert.equal(normalizeScoreStaves({ tracks: [{ staves: [] }], masterBars: [{}] }), false);
});

test("Bug #81: Major shorthand chords (M, M7, M9) stay major in MusicXML lead sheets", () => {
  for (const [q, k] of [["M", "major"], ["M7", "major-seventh"], ["M9", "major-ninth"], ["m", "minor"], ["m7", "minor-seventh"], ["m9", "minor-ninth"]]) assert.equal(qualityToMusicXmlKind(q), k);
  const sh = buildLeadSheetFromChords({ ...SAMPLE, key: "C", content: "[Verse]\n[ch]CM[/ch] Bright [ch]CM7[/ch] morning [ch]CM9[/ch] sky [ch]Cm7[/ch] shadows" }, "Case Test", "Tester")!;
  for (const s of ['<kind text="CM">major</kind>', '<kind text="CM7">major-seventh</kind>', '<kind text="CM9">major-ninth</kind>', '<kind text="Cm7">minor-seventh</kind>']) assert.ok(sh.data.includes(s));
  const ms = sh.data.split("<measure ");
  assert.ok(ms[1].includes("<step>E</step><octave>3</octave>") && !ms[1].includes("<alter>-1</alter>") && ms[2].includes("<step>E</step><octave>3</octave>") && ms[4].includes("<step>E</step><alter>-1</alter>"));
  assert.ok(renderSvg(decodeScoreBytes(sh), 0, "scoreTab").svgChars > 1000);
});

test("Phase 5: leadSheet assigns distinct guitar TAB strings, emits rest for N.C., and voices sus/dim/7th", () => {
  const sh = buildLeadSheetFromChords({ ...SAMPLE, key: "G", content: "[Intro]\n[ch]N.C.[/ch] Quiet [ch]D[/ch] day [ch]G[/ch] light [ch]Dsus4[/ch] hold [ch]Bdim[/ch] drop [ch]Bm7(b5)[/ch] resolve" }, "Rich Test", "Tester")!;
  const ms = sh.data.split("<measure ");
  assert.ok(ms[1].includes("<rest/>") && !ms[1].includes("<pitch>"));
  for (const i of [2, 3]) { const st = [...ms[i].matchAll(/<string>(\d+)<\/string>/g)].map((m) => m[1]); assert.equal(st.length, 3); assert.equal(new Set(st).size, 3); }
  assert.ok(ms[4].includes("<step>G</step>") && !ms[4].includes("<step>F</step><alter>1</alter>") && ms[5].includes("<step>F</step><octave>") && (ms[6].match(/<note>/g) || []).length === 4);
  assert.ok(renderSvg(decodeScoreBytes(sh), 0, "scoreTab").svgChars > 1000);
});
