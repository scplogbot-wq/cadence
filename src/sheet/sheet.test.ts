import assert from "node:assert/strict";
import test from "node:test";
import * as alphaTab from "@coderline/alphatab/core";
import type { ChordChartData } from "../api/bridge.ts";
import {
  buildLeadSheetFromChords,
  buildSheetPalette,
  decodeScoreBytes,
  estimateMeasureStartSec,
  findActiveMeasureIndex,
  normalizeScoreStaves,
  qualityToMusicXmlKind,
  resolveSafeStaveProfile,
} from "./leadSheet.ts";

const SAMPLE_CHART: ChordChartData = {
  title: "Hotel California",
  artist: "Eagles",
  source: "Ultimate Guitar",
  sourceUrl: "https://tabs.ultimate-guitar.com/tab/eagles/hotel-california-chords-46190",
  key: "Bm",
  capo: 2,
  tuning: "E A D G B E",
  rating: 4.9,
  votes: 12000,
  matchConfidence: "exact",
  content: "[Verse 1]\n[ch]Bm[/ch] On a dark desert highway, [ch]F#[/ch] cool wind in my hair\n[ch]A[/ch] Warm smell of colitas, [ch]E[/ch] rising up through the air",
  contentFormat: "ug",
  voicings: {},
  versions: [],
};

test("buildLeadSheetFromChords produces valid MusicXML 4.0 with harmony, frets, and key", () => {
  const sheet = buildLeadSheetFromChords(SAMPLE_CHART, "Hotel California", "Eagles");
  assert.ok(sheet, "expected non-null lead sheet");
  assert.equal(sheet.format, "musicxml");
  assert.equal(sheet.keySignature, "Bm");
  assert.match(sheet.source, /^Lead Sheet/);
  assert.ok(sheet.data.includes("<score-partwise version=\"4.0\">"));
  assert.ok(sheet.data.includes("<fifths>2</fifths><mode>minor</mode>"));
  assert.ok(sheet.data.includes("<harmony>"));
  assert.ok(sheet.data.includes("<technical><string>"));
  assert.ok(sheet.data.includes("<rehearsal>Verse 1</rehearsal>"));
});

test("decodeScoreBytes handles UTF-8 MusicXML and Base64 binary scores cleanly", () => {
  const xmlSheet = buildLeadSheetFromChords(SAMPLE_CHART, "Hotel California", "Eagles")!;
  const xmlBytes = decodeScoreBytes(xmlSheet);
  assert.ok(xmlBytes.length > 200);
  const decoded = new TextDecoder().decode(xmlBytes);
  assert.ok(decoded.startsWith("<?xml"));

  const b64Bytes = decodeScoreBytes({
    ...xmlSheet,
    format: "gp",
    isBase64: true,
    data: Buffer.from([0x50, 0x4b, 0x03, 0x04]).toString("base64"),
  });
  assert.deepEqual([...b64Bytes], [0x50, 0x4b, 0x03, 0x04]);
});

test("buildSheetPalette switches high-contrast ink cleanly for paper vs dark theme", () => {
  const paper = buildSheetPalette("paper", "dark");
  assert.equal(paper.mainGlyphColor, "#141210");
  const darkInk = buildSheetPalette("ink", "dark", "#38bdf8");
  assert.equal(darkInk.mainGlyphColor, "#f3f4f6");
  assert.equal(darkInk.barNumberColor, "#38bdf8");
});

test("measure seek & active measure index round-trip accurately", () => {
  const total = 64;
  const dur = 240;
  const t = estimateMeasureStartSec(16, total, dur);
  assert.equal(t, 60);
  assert.equal(findActiveMeasureIndex(t + 0.1, 0, total, dur), 16);
  assert.equal(findActiveMeasureIndex(0, -1, total, dur), 0);
  assert.equal(findActiveMeasureIndex(999, 0, total, dur), 63);
});

function renderHeadlessSvg(xmlBytes: Uint8Array, requestedTrackIdx: number, mode: "sheet" | "tabs" | "scoreTab") {
  const settings = new alphaTab.Settings();
  settings.core.engine = "svg";
  settings.core.useWorkers = false;
  const score = alphaTab.importer.ScoreLoader.loadScoreFromBytes(xmlBytes, settings);
  const ok = normalizeScoreStaves(score);
  assert.equal(ok, true, "expected renderable score");
  const resolved = resolveSafeStaveProfile(score, requestedTrackIdx, mode);
  settings.display.staveProfile = alphaTab.StaveProfile[resolved.profileKey];
  const renderer = new alphaTab.rendering.ScoreRenderer(settings);
  renderer.width = 800;
  let svgChars = 0;
  let renderError: unknown = null;
  renderer.error.on((err) => { renderError = err; });
  renderer.partialLayoutFinished.on((ev) => { renderer.renderResult(ev.id); });
  renderer.partialRenderFinished.on((ev) => { svgChars += String(ev.renderResult || "").length; });
  renderer.renderScore(score, [resolved.safeTrackIndex]);
  assert.equal(renderError, null, `unexpected alphaTab render error: ${String(renderError)}`);
  return { svgChars, resolved };
}

test("AlphaTab renders lead sheets across Sheet, Tabs, and Both without staves crash (even with out-of-range track index)", () => {
  const sheet = buildLeadSheetFromChords(SAMPLE_CHART, "Hotel California", "Eagles")!;
  const bytes = decodeScoreBytes(sheet);
  for (const mode of ["sheet", "tabs", "scoreTab"] as const) {
    for (const trackIdx of [0, 3]) {
      const { svgChars, resolved } = renderHeadlessSvg(bytes, trackIdx, mode);
      assert.ok(svgChars > 1000, `expected non-empty SVG for ${mode} track=${trackIdx}`);
      assert.equal(resolved.safeTrackIndex, 0);
      assert.equal(resolved.fallbackNotice, null);
    }
  }
});

test("AlphaTab gracefully falls back to Standard Notation when a piano score is opened in Tabs or Both mode", () => {
  const pianoXml = `<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="4.0">
  <part-list><score-part id="P1"><part-name>Piano</part-name></score-part></part-list>
  <part id="P1"><measure number="1">
    <attributes><divisions>1</divisions><key><fifths>0</fifths></key><time><beats>4</beats><beat-type>4</beat-type></time><clef><sign>G</sign><line>2</line></clef></attributes>
    <note><pitch><step>C</step><octave>4</octave></pitch><duration>4</duration><type>whole</type></note>
  </measure></part>
</score-partwise>`;
  const bytes = new TextEncoder().encode(pianoXml);
  for (const mode of ["sheet", "tabs", "scoreTab"] as const) {
    const { svgChars, resolved } = renderHeadlessSvg(bytes, 0, mode);
    assert.ok(svgChars > 500, `expected non-empty SVG for piano in ${mode}`);
    assert.equal(resolved.profileKey, "Score");
    if (mode === "sheet") assert.equal(resolved.fallbackNotice, null);
    else assert.match(resolved.fallbackNotice ?? "", /standard notation/i);
  }
});

test("normalizeScoreStaves rejects empty scores cleanly instead of crashing", () => {
  assert.equal(normalizeScoreStaves(null), false);
  assert.equal(normalizeScoreStaves({ tracks: [], masterBars: [] }), false);
  assert.equal(normalizeScoreStaves({ tracks: [{ staves: [] }], masterBars: [{}] }), false);
});

test("Bug #81: Major shorthand chords (M, M7, M9) stay major and never become minor in MusicXML lead sheets", () => {
  assert.equal(qualityToMusicXmlKind("M"), "major");
  assert.equal(qualityToMusicXmlKind("M7"), "major-seventh");
  assert.equal(qualityToMusicXmlKind("M9"), "major-ninth");
  assert.equal(qualityToMusicXmlKind("m"), "minor");
  assert.equal(qualityToMusicXmlKind("m7"), "minor-seventh");
  assert.equal(qualityToMusicXmlKind("m9"), "minor-ninth");

  const majorCaseChart: ChordChartData = {
    ...SAMPLE_CHART,
    key: "C",
    content: "[Verse]\n[ch]CM[/ch] Bright [ch]CM7[/ch] morning [ch]CM9[/ch] sky [ch]Cm7[/ch] shadows",
  };
  const sheet = buildLeadSheetFromChords(majorCaseChart, "Case Test", "Tester")!;
  assert.ok(sheet);
  assert.ok(sheet.data.includes('<kind text="CM">major</kind>'));
  assert.ok(sheet.data.includes('<kind text="CM7">major-seventh</kind>'));
  assert.ok(sheet.data.includes('<kind text="CM9">major-ninth</kind>'));
  assert.ok(sheet.data.includes('<kind text="Cm7">minor-seventh</kind>'));

  // Measure 1 (CM) and Measure 2 (CM7) must spell E natural (major 3rd), NOT Eb (alter -1)
  const measures = sheet.data.split("<measure ");
  assert.ok(measures[1].includes("<step>E</step><octave>3</octave>"), "CM measure must voice major 3rd E natural");
  assert.ok(!measures[1].includes("<alter>-1</alter>"), "CM measure must not voice Eb");
  assert.ok(measures[2].includes("<step>E</step><octave>3</octave>"), "CM7 measure must voice major 3rd E natural");
  assert.ok(measures[4].includes("<step>E</step><alter>-1</alter>"), "Cm7 measure must voice minor 3rd Eb");

  // Headless alphaTab renders the generated MusicXML cleanly
  const { svgChars } = renderHeadlessSvg(decodeScoreBytes(sheet), 0, "scoreTab");
  assert.ok(svgChars > 1000);
});

test("Phase 5: leadSheet assigns distinct guitar TAB strings, emits rest for N.C., and voices sus/dim/7th chords accurately", () => {
  const richChart: ChordChartData = {
    ...SAMPLE_CHART,
    key: "G",
    content: "[Intro]\n[ch]N.C.[/ch] Quiet [ch]D[/ch] day [ch]G[/ch] light [ch]Dsus4[/ch] hold [ch]Bdim[/ch] drop [ch]Bm7(b5)[/ch] resolve",
  };
  const sheet = buildLeadSheetFromChords(richChart, "Rich Test", "Tester")!;
  assert.ok(sheet);
  const measures = sheet.data.split("<measure ");
  // Measure 1 (N.C.): must contain <rest/> and no C-major triad pitches
  assert.ok(measures[1].includes("<rest/>"), "N.C. measure must emit a rest");
  assert.ok(!measures[1].includes("<pitch>"), "N.C. measure must not emit pitched notes");
  // Measure 2 (D) & Measure 3 (G): all 3 triad notes must get unique <technical><string> tags
  for (const [mIdx, label] of [[2, "D"], [3, "G"]] as const) {
    const strings = [...measures[mIdx].matchAll(/<string>(\d+)<\/string>/g)].map((m) => m[1]);
    assert.equal(strings.length, 3, `${label} chord must have 3 TAB string assignments, got ${strings.length}`);
    assert.equal(new Set(strings).size, 3, `${label} chord must use 3 distinct strings, got ${strings.join(",")}`);
  }
  // Measure 4 (Dsus4): must voice G (suspended 4th), not F# (major 3rd)
  assert.ok(measures[4].includes("<step>G</step>"), "Dsus4 must voice suspended 4th G");
  assert.ok(!measures[4].includes("<step>F</step><alter>1</alter>"), "Dsus4 must not voice F#");
  // Measure 5 (Bdim): must voice F natural (diminished 5th), not F#
  assert.ok(measures[5].includes("<step>F</step><octave>"), "Bdim must voice F natural");
  // Measure 6 (Bm7(b5)): 4-note half-diminished chord (B, D, F, A)
  assert.equal((measures[6].match(/<note>/g) || []).length, 4, "Bm7(b5) must voice 4 notes");
  const { svgChars } = renderHeadlessSvg(decodeScoreBytes(sheet), 0, "scoreTab");
  assert.ok(svgChars > 1000);
});
