import assert from "node:assert/strict";
import test from "node:test";
import type { ChordChartData } from "../api/bridge.ts";
import {
  buildLeadSheetFromChords,
  buildSheetPalette,
  decodeScoreBytes,
  estimateMeasureStartSec,
  findActiveMeasureIndex,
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
