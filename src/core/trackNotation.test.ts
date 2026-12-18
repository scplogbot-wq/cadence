import assert from "node:assert/strict";
import test from "node:test";
import type { ChordChartData, LyricsData, SheetMusicData, Track } from "../api/bridge.ts";
import type { NotationTransport } from "./hostTransport.ts";
import { TrackNotationController } from "./trackNotation.ts";

function makeTrack(id: string, title: string, artist: string): Track {
  return {
    id,
    title,
    artist,
    album: "Album",
    durationMs: 210_000,
    artworkUrl: "",
    provider: "youtube",
    sourceId: id,
    externalUrl: "",
  };
}

function makeChart(title: string, artist: string, versions: ChordChartData["versions"] = []): ChordChartData {
  return {
    title,
    artist,
    source: "UG",
    sourceUrl: "https://example.test/chart",
    key: "G",
    capo: 0,
    tuning: "E A D G B E",
    rating: 4.8,
    votes: 100,
    matchConfidence: "exact",
    content: "[ch]G[/ch] Hello",
    contentFormat: "ug",
    voicings: {},
    versions,
  };
}

function makeSheet(title: string, artist: string): SheetMusicData {
  return {
    title,
    artist,
    source: "Score",
    sourceUrl: "https://example.test/score",
    format: "musicxml",
    data: "<score-partwise/>",
    isBase64: false,
    keySignature: "G",
    timeSignature: "4/4",
    tempoBpm: 120,
    matchConfidence: "exact",
    hasTab: true,
    hasGrandStaff: false,
    tracks: [],
    versions: [],
  };
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("TrackNotationController: race safety, negative-cache vs transient errors, and unified purge across lyrics/chords/sheet", async () => {
  const lyr1 = deferred<LyricsData>();
  const lyr2 = deferred<LyricsData>();
  let lyrCalls = 0;
  let chordCalls = 0;
  let sheetCalls = 0;
  const toasts: string[] = [];

  const transport: NotationTransport = {
    fetchLyrics: (title) => {
      lyrCalls += 1;
      if (title === "Song A") return lyr1.promise;
      if (title === "Song B") return lyr2.promise;
      if (title === "NotFound") return Promise.reject(new Error("LYRICS_NOT_FOUND: missing"));
      return Promise.reject(new Error("Temporary timeout"));
    },
    fetchChords: async (title, artist, preferredUrl) => {
      chordCalls += 1;
      if (preferredUrl) {
        return makeChart(title, artist, []);
      }
      return makeChart(title, artist, [
        { id: "v1", artist, title, rating: 4.9, votes: 50, url: "https://example.test/v2", source: "UG" },
      ]);
    },
    fetchSheetMusic: async (title, artist) => {
      sheetCalls += 1;
      return makeSheet(title, artist);
    },
    pickLocalScoreFile: async () => makeSheet("Local Score", "Composer"),
  };

  const ctrl = new TrackNotationController(transport, { onToast: (m) => toasts.push(m) });
  const trackA = makeTrack("a", "Song A", "Artist A");
  const trackB = makeTrack("b", "Song B", "Artist B");

  // Start Song A then immediately switch to Song B before Song A lyrics resolve
  ctrl.syncTrack(trackA, { chordsEnabled: true, notationMode: "sheet" });
  ctrl.syncTrack(trackB, { chordsEnabled: true, notationMode: "sheet" });

  // Resolving Song B updates snapshot; resolving stale Song A afterward must NOT overwrite Song B
  lyr2.resolve({ syncedLyrics: "[00:01.00] B line", plainLyrics: "B line", instrumental: false, source: "LRCLIB" });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(ctrl.getSnapshot().lyricsTrackId, "b");
  assert.equal(ctrl.getSnapshot().lyrics?.plainLyrics, "B line");

  lyr1.resolve({ syncedLyrics: null, plainLyrics: "Stale A", instrumental: false, source: "LRCLIB" });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(ctrl.getSnapshot().lyricsTrackId, "b");
  assert.equal(ctrl.getSnapshot().lyrics?.plainLyrics, "B line");

  // Both Song A and Song B were cached across lyrics, chords, and sheet music
  assert.deepEqual(ctrl.cacheSizes(), { lyrics: 2, chords: 2, sheet: 2 });

  // Selecting an alternate chord version with empty versions list preserves prior versions list
  ctrl.selectChordVersion("https://example.test/v2");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(ctrl.getSnapshot().chordChart?.versions.length, 1);
  assert.ok(toasts.some((t) => t.includes("Loaded chart:")));

  // Unified purge(trackB) drops Song A from ALL THREE caches (lyrics, chords, AND sheet!)
  // while keeping Track B entries (including the alternate chord version for Track B)
  ctrl.purge(trackB);
  assert.equal(ctrl.cacheSizes().lyrics, 1);
  assert.equal(ctrl.cacheSizes().sheet, 1);
  assert.equal(ctrl.cacheSizes().chords, 2);

  // Purge with null clears all three caches completely
  ctrl.purge(null);
  assert.deepEqual(ctrl.cacheSizes(), { lyrics: 0, chords: 0, sheet: 0 });

  // Negative cache for LYRICS_NOT_FOUND vs non-cached transient timeout
  const nf = makeTrack("nf", "NotFound", "Artist");
  const prevLyrCalls = lyrCalls;
  ctrl.syncTrack(nf, { chordsEnabled: false, notationMode: "chords" });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(ctrl.getSnapshot().lyrics, null);
  assert.equal(ctrl.getSnapshot().lyricsError, null);
  assert.equal(lyrCalls, prevLyrCalls + 1);

  // Switch away and back to NotFound -> hits negative cache (no extra fetch)
  ctrl.syncTrack(null, { chordsEnabled: false, notationMode: "chords" });
  ctrl.syncTrack(nf, { chordsEnabled: false, notationMode: "chords" });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(lyrCalls, prevLyrCalls + 1);

  // Transient timeout is NOT negatively cached so switching back retries
  const timeoutTrack = makeTrack("to", "TimeoutSong", "Artist");
  ctrl.syncTrack(timeoutTrack, { chordsEnabled: false, notationMode: "chords" });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(ctrl.getSnapshot().lyricsError, "Temporary timeout");
  const callsAfterFirstTimeout = lyrCalls;
  ctrl.syncTrack(null, { chordsEnabled: false, notationMode: "chords" });
  ctrl.syncTrack(timeoutTrack, { chordsEnabled: false, notationMode: "chords" });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(lyrCalls, callsAfterFirstTimeout + 1);

  // openLocalScore loads directly into snapshot
  await ctrl.openLocalScore();
  assert.equal(ctrl.getSnapshot().sheetData?.title, "Local Score");
  assert.ok(chordCalls >= 2 && sheetCalls >= 2);
});

test("TrackNotationController clears stale sheetData immediately when switching tracks", async () => {
  const sheetB = deferred<SheetMusicData>();
  const transport: NotationTransport = {
    fetchLyrics: async () => ({ syncedLyrics: null, plainLyrics: null, instrumental: false, source: "LRCLIB" }),
    fetchChords: async () => { throw new Error("no chord"); },
    fetchSheetMusic: (title, artist) => (title === "Song B" ? sheetB.promise : Promise.resolve(makeSheet(title, artist))),
    pickLocalScoreFile: async () => null,
  };
  const ctrl = new TrackNotationController(transport);
  const trackA = makeTrack("sa", "Song A", "Artist A");
  const trackB = makeTrack("sb", "Song B", "Artist B");

  ctrl.syncTrack(trackA, { chordsEnabled: true, notationMode: "sheet" });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(ctrl.getSnapshot().sheetData?.title, "Song A");

  // Switching to Song B while Song B is in flight must clear Song A's sheet immediately
  ctrl.syncTrack(trackB, { chordsEnabled: true, notationMode: "sheet" });
  assert.equal(ctrl.getSnapshot().sheetData, null);
  assert.equal(ctrl.getSnapshot().sheetLoading, true);

  sheetB.resolve(makeSheet("Song B", "Artist B"));
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(ctrl.getSnapshot().sheetData?.title, "Song B");
  assert.equal(ctrl.getSnapshot().sheetLoading, false);

  // Switching to Song A while notationMode is chords clears stale Song B sheet too
  ctrl.syncTrack(trackA, { chordsEnabled: false, notationMode: "chords" });
  assert.equal(ctrl.getSnapshot().sheetData, null);
});

test("TrackNotationController: resyncLyricsForDuration does not cancel initial fetch or hang loading, preserves resync cache on purge, and openLocalScore cancel keeps in-flight sheet", async () => {
  const initLyr = deferred<LyricsData>();
  const resyncLyr = deferred<LyricsData>();
  const inFlightSheet = deferred<SheetMusicData>();
  const picker = deferred<SheetMusicData | null>();
  const durSeen: number[] = [];

  const transport: NotationTransport = {
    fetchLyrics: (_title, _artist, _album, durMs) => {
      durSeen.push(durMs ?? 0);
      if (durMs && Math.abs(durMs - 159_000) <= 2_000) return resyncLyr.promise;
      return initLyr.promise;
    },
    fetchChords: async () => { throw new Error("no chord"); },
    fetchSheetMusic: () => inFlightSheet.promise,
    pickLocalScoreFile: () => picker.promise,
  };

  const ctrl = new TrackNotationController(transport);
  const track = { ...makeTrack("swim", "SWIM", "BTS"), durationMs: 244_000 };

  ctrl.syncTrack(track, { chordsEnabled: true, notationMode: "sheet" });
  assert.equal(ctrl.getSnapshot().lyricsLoading, true);
  assert.equal(ctrl.getSnapshot().sheetLoading, true);

  // Trigger duration resync while initial lyrics fetch is still pending, then fail resync
  ctrl.resyncLyricsForDuration(track, 159_000);
  resyncLyr.reject(new Error("LYRICS_NOT_FOUND: none for 159s"));
  await new Promise((r) => setTimeout(r, 10));
  // Initial fetch must NOT have been cancelled by resync; resolving it clears lyricsLoading
  initLyr.resolve({ syncedLyrics: null, plainLyrics: "Initial lyrics", instrumental: false, source: "LRCLIB" });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(ctrl.getSnapshot().lyricsLoading, false);
  assert.equal(ctrl.getSnapshot().lyrics?.plainLyrics, "Initial lyrics");

  // Cancelling openLocalScore while sheet fetch is in-flight must not leave sheetLoading stuck or cancel in-flight fetch
  const openPromise = ctrl.openLocalScore();
  picker.resolve(null);
  await openPromise;
  inFlightSheet.resolve(makeSheet("SWIM", "BTS"));
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(ctrl.getSnapshot().sheetLoading, false);
  assert.equal(ctrl.getSnapshot().sheetData?.title, "SWIM");

  // Purge keeps both initial and resynced cache entries for active track
  const sizeBeforePurge = ctrl.cacheSizes().lyrics;
  assert.equal(sizeBeforePurge, 2);
  ctrl.purge(track);
  assert.equal(ctrl.cacheSizes().lyrics, 2);
  assert.deepEqual(durSeen, [244_000, 159_000]);
});
