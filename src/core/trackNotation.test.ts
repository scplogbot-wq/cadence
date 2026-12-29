import assert from "node:assert/strict";
import test from "node:test";
import type { ChordChartData, LyricsData, SheetMusicData, Track } from "../api/bridge.ts";
import type { NotationTransport } from "./hostTransport.ts";
import { TrackNotationController } from "./trackNotation.ts";

const mkTrack = (id: string, title: string, artist: string): Track => ({
  id, title, artist, album: "Album", durationMs: 210_000, artworkUrl: "", provider: "youtube", sourceId: id, externalUrl: "",
});
const mkChart = (title: string, artist: string, versions: ChordChartData["versions"] = []): ChordChartData => ({
  title, artist, source: "UG", sourceUrl: "https://example.test/chart", key: "G", capo: 0, tuning: "E A D G B E",
  rating: 4.8, votes: 100, matchConfidence: "exact", content: "[ch]G[/ch] Hello", contentFormat: "ug", voicings: {}, versions,
});
const mkSheet = (title: string, artist: string): SheetMusicData => ({
  title, artist, source: "Score", sourceUrl: "https://example.test/score", format: "musicxml", data: "<score-partwise/>",
  isBase64: false, keySignature: "G", timeSignature: "4/4", tempoBpm: 120, matchConfidence: "exact", hasTab: true, hasGrandStaff: false, tracks: [], versions: [],
});
function deferred<T>() {
  let resolve!: (v: T) => void, reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("TrackNotationController: race safety, negative-cache vs transient errors, and unified purge", async () => {
  const lyr1 = deferred<LyricsData>(), lyr2 = deferred<LyricsData>();
  let lyrCalls = 0, chordCalls = 0, sheetCalls = 0; const toasts: string[] = [];
  const transport: NotationTransport = {
    fetchLyrics: (title) => { lyrCalls++; return title === "Song A" ? lyr1.promise : title === "Song B" ? lyr2.promise : Promise.reject(new Error(title === "NotFound" ? "LYRICS_NOT_FOUND: missing" : "Temporary timeout")); },
    fetchChords: async (t, a, u) => { chordCalls++; return mkChart(t, a, u ? [] : [{ id: "v1", artist: a, title: t, rating: 4.9, votes: 50, url: "https://example.test/v2", source: "UG" }]); },
    fetchSheetMusic: async (t, a) => { sheetCalls++; return mkSheet(t, a); },
    pickLocalScoreFile: async () => mkSheet("Local Score", "Composer"),
  };
  const ctrl = new TrackNotationController(transport, { onToast: (m) => toasts.push(m) });
  const a = mkTrack("a", "Song A", "Artist A"), b = mkTrack("b", "Song B", "Artist B");
  ctrl.syncTrack(a, { chordsEnabled: true, notationMode: "sheet" });
  ctrl.syncTrack(b, { chordsEnabled: true, notationMode: "sheet" });
  lyr2.resolve({ syncedLyrics: "[00:01.00] B line", plainLyrics: "B line", instrumental: false, source: "LRCLIB" });
  await wait(10); assert.equal(ctrl.getSnapshot().lyricsTrackId, "b"); assert.equal(ctrl.getSnapshot().lyrics?.plainLyrics, "B line");
  lyr1.resolve({ syncedLyrics: null, plainLyrics: "Stale A", instrumental: false, source: "LRCLIB" });
  await wait(10); assert.equal(ctrl.getSnapshot().lyricsTrackId, "b"); assert.equal(ctrl.getSnapshot().lyrics?.plainLyrics, "B line");
  assert.deepEqual(ctrl.cacheSizes(), { lyrics: 2, chords: 2, sheet: 2 });
  ctrl.selectChordVersion("https://example.test/v2"); await wait(10);
  assert.equal(ctrl.getSnapshot().chordChart?.versions.length, 1); assert.ok(toasts.some((t) => t.includes("Loaded chart:")));
  ctrl.purge(b); assert.deepEqual(ctrl.cacheSizes(), { lyrics: 1, chords: 2, sheet: 1 });
  ctrl.purge(null); assert.deepEqual(ctrl.cacheSizes(), { lyrics: 0, chords: 0, sheet: 0 });
  const nf = mkTrack("nf", "NotFound", "Artist"), prev = lyrCalls;
  ctrl.syncTrack(nf, { chordsEnabled: false, notationMode: "chords" }); await wait(10);
  assert.equal(ctrl.getSnapshot().lyrics, null); assert.equal(ctrl.getSnapshot().lyricsError, null); assert.equal(lyrCalls, prev + 1);
  ctrl.syncTrack(null, { chordsEnabled: false, notationMode: "chords" }); ctrl.syncTrack(nf, { chordsEnabled: false, notationMode: "chords" }); await wait(10);
  assert.equal(lyrCalls, prev + 1);
  const to = mkTrack("to", "TimeoutSong", "Artist");
  ctrl.syncTrack(to, { chordsEnabled: false, notationMode: "chords" }); await wait(10); assert.equal(ctrl.getSnapshot().lyricsError, "Temporary timeout");
  const afterTo = lyrCalls; ctrl.syncTrack(null, { chordsEnabled: false, notationMode: "chords" }); ctrl.syncTrack(to, { chordsEnabled: false, notationMode: "chords" }); await wait(10);
  assert.equal(lyrCalls, afterTo + 1);
  await ctrl.openLocalScore(); assert.equal(ctrl.getSnapshot().sheetData?.title, "Local Score"); assert.ok(chordCalls >= 2 && sheetCalls >= 2);
});

test("TrackNotationController clears stale sheetData immediately when switching tracks", async () => {
  const sheetB = deferred<SheetMusicData>();
  const ctrl = new TrackNotationController({
    fetchLyrics: async () => ({ syncedLyrics: null, plainLyrics: null, instrumental: false, source: "LRCLIB" }),
    fetchChords: async () => { throw new Error("no chord"); },
    fetchSheetMusic: (t, a) => (t === "Song B" ? sheetB.promise : Promise.resolve(mkSheet(t, a))),
    pickLocalScoreFile: async () => null,
  });
  const a = mkTrack("sa", "Song A", "Artist A"), b = mkTrack("sb", "Song B", "Artist B");
  ctrl.syncTrack(a, { chordsEnabled: true, notationMode: "sheet" }); await wait(10); assert.equal(ctrl.getSnapshot().sheetData?.title, "Song A");
  ctrl.syncTrack(b, { chordsEnabled: true, notationMode: "sheet" }); assert.equal(ctrl.getSnapshot().sheetData, null); assert.equal(ctrl.getSnapshot().sheetLoading, true);
  sheetB.resolve(mkSheet("Song B", "Artist B")); await wait(10); assert.equal(ctrl.getSnapshot().sheetData?.title, "Song B"); assert.equal(ctrl.getSnapshot().sheetLoading, false);
  ctrl.syncTrack(a, { chordsEnabled: false, notationMode: "chords" }); assert.equal(ctrl.getSnapshot().sheetData, null);
});

test("TrackNotationController: resyncLyricsForDuration (2s threshold), purge retention, and openLocalScore cancel", async () => {
  const initLyr = deferred<LyricsData>(), resyncLyr = deferred<LyricsData>(), inFlightSheet = deferred<SheetMusicData>(), picker = deferred<SheetMusicData | null>();
  const durSeen: number[] = [];
  const ctrl = new TrackNotationController({
    fetchLyrics: (_t, _a, _al, d) => { durSeen.push(d ?? 0); return d && Math.abs(d - 159_000) <= 2_000 ? resyncLyr.promise : initLyr.promise; },
    fetchChords: async () => { throw new Error("no chord"); }, fetchSheetMusic: () => inFlightSheet.promise, pickLocalScoreFile: () => picker.promise,
  });
  const tr = { ...mkTrack("swim", "SWIM", "BTS"), durationMs: 244_000 };
  ctrl.syncTrack(tr, { chordsEnabled: true, notationMode: "sheet" });
  assert.equal(ctrl.getSnapshot().lyricsLoading, true); assert.equal(ctrl.getSnapshot().sheetLoading, true);
  ctrl.resyncLyricsForDuration(tr, 245_000); // within 2s -> ignored
  ctrl.resyncLyricsForDuration(tr, 159_000);
  resyncLyr.reject(new Error("LYRICS_NOT_FOUND: none for 159s")); await wait(10);
  initLyr.resolve({ syncedLyrics: null, plainLyrics: "Initial lyrics", instrumental: false, source: "LRCLIB" }); await wait(10);
  assert.equal(ctrl.getSnapshot().lyricsLoading, false); assert.equal(ctrl.getSnapshot().lyrics?.plainLyrics, "Initial lyrics");
  const openP = ctrl.openLocalScore(); picker.resolve(null); await openP;
  inFlightSheet.resolve(mkSheet("SWIM", "BTS")); await wait(10);
  assert.equal(ctrl.getSnapshot().sheetLoading, false); assert.equal(ctrl.getSnapshot().sheetData?.title, "SWIM");
  assert.equal(ctrl.cacheSizes().lyrics, 2); ctrl.purge(tr); assert.equal(ctrl.cacheSizes().lyrics, 2);
  assert.deepEqual(durSeen, [244_000, 159_000]);
});
