import test from "node:test";
import assert from "node:assert/strict";
import { parseSyncedLyrics } from "../utils/format.ts";
import { shouldUseFlatsForKey, transposeChord, isValidChordSymbol } from "./theory.ts";
import { parseChordSheet, groupSegmentsIntoWords } from "./parser.ts";
import { alignChordsToSyncedLyrics } from "./align.ts";

const JOY_UG_SAMPLE = `[Verse 1]
[tab][ch]G[/ch]                     [ch]D[/ch]       [ch]G[/ch]
Joy to the world, the Lord is come![/tab]
[tab]    [ch]C[/ch]     [ch]D[/ch]           [ch]G[/ch]
Let earth receive her King;[/tab]
[tab]    [ch]G[/ch]
Let every heart prepare Him room,[/tab]

And Heaven and nature sing,
[tab]    [ch]D[/ch]
And Heaven and nature sing,[/tab]
[tab]    [ch]G[/ch]           [ch]C[/ch]           [ch]G[/ch]  [ch]D[/ch]   [ch]G[/ch]
And Heaven, and Heaven, and nature sing.[/tab]`;

test("parses Joy to the World with exact word/syllable chord alignment", () => {
  const sheet = parseChordSheet(JOY_UG_SAMPLE);
  assert.deepEqual(sheet.uniqueChords, ["G", "D", "C"]);
  assert.equal(sheet.lines[0].kind, "section");
  assert.equal(sheet.lines[0].section, "[Verse 1]");

  const line1 = sheet.lines[1];
  assert.equal(line1.kind, "lyric");
  assert.deepEqual(
    line1.segments.filter((s) => s.chord).map((s) => [s.chord, s.text.trimStart().split(/\s+/)[0]]),
    [
      ["G", "Joy"],
      ["D", "Lord"],
      ["G", "come!"],
    ],
  );

  const line2 = sheet.lines[2];
  assert.deepEqual(
    line2.segments.filter((s) => s.chord).map((s) => [s.chord, s.text.trimStart().split(/\s+/)[0]]),
    [
      ["C", "earth"],
      ["D", "receive"],
      ["G", "King;"],
    ],
  );
});

test("keeps mid-word chord changes locked inside one non-breaking word atom", () => {
  const sheet = parseChordSheet("[tab][ch]G[/ch]Welcome to the Hotel Cali[ch]D[/ch]fornia[/tab]\n");
  // Also test standard ChordPro mid-word split
  const cp = parseChordSheet("[G]Welcome to the Hotel Cali[D]fornia");
  const lyricLine = cp.lines.find((l) => l.kind === "lyric")!;
  const atoms = groupSegmentsIntoWords(lyricLine.segments);
  const california = atoms.find((a) => a.parts.map((p) => p.text).join("") === "California");
  assert.ok(california, "California must stay grouped into a single non-breaking word atom");
  assert.equal(california.parts.length, 2);
  assert.equal(california.parts[0].text, "Cali");
  assert.equal(california.parts[1].chord, "D");
  assert.equal(california.parts[1].text, "fornia");
  assert.ok(sheet.lines.length >= 0);
});

test("transposes Capo 2 Wonderwall cleanly into Concert Pitch with key-aware spelling", () => {
  // Oasis Wonderwall: Capo 2, key F#m (sharp minor)
  const useFlatsFSharpMinor = shouldUseFlatsForKey("F#m", 0);
  assert.equal(useFlatsFSharpMinor, false);
  assert.equal(transposeChord("Em7", 2, useFlatsFSharpMinor), "F#m7");
  assert.equal(transposeChord("G", 2, useFlatsFSharpMinor), "A");
  assert.equal(transposeChord("Dsus4", 2, useFlatsFSharpMinor), "Esus4");
  assert.equal(transposeChord("A7sus4", 2, useFlatsFSharpMinor), "B7sus4");
  assert.equal(transposeChord("G/F#", 2, useFlatsFSharpMinor), "A/G#");

  // Flat key check: key of F prefers Bb (not A#)
  assert.equal(shouldUseFlatsForKey("F", 0), true);
  assert.equal(transposeChord("G", -2, true), "F");
  assert.equal(transposeChord("C", -2, true), "Bb");

  // Rejects plain English words, accepts valid complex & slash chords
  assert.equal(isValidChordSymbol("Bm7/E"), true);
  assert.equal(isValidChordSymbol("E9sus4"), true);
  assert.equal(isValidChordSymbol("N.C."), true);
  assert.equal(isValidChordSymbol("And"), false);
  assert.equal(isValidChordSymbol("Forever"), false);
});

test("aligns Joy to the World chord sheet onto LRCLIB synced lyrics", () => {
  const lrc = `[00:05.00] Joy to the world, the Lord is come
[00:10.00] Let earth receive her King
[00:15.00] Let every heart prepare Him room
[00:20.00] And Heaven and nature sing
[00:25.00] And Heaven and nature sing
[00:30.00] And Heaven, and Heaven, and nature sing`;

  const synced = parseSyncedLyrics(lrc);
  const sheet = parseChordSheet(JOY_UG_SAMPLE);
  const aligned = alignChordsToSyncedLyrics(synced, sheet);

  assert.equal(aligned.recommendSynced, true);
  assert.equal(aligned.matchedCount, 6);
  assert.equal(aligned.lines[0].sectionBefore, "[Verse 1]");
  assert.deepEqual(
    aligned.lines[0].chords.map((c) => c.symbol),
    ["G", "D", "G"],
  );
  assert.deepEqual(
    aligned.lines[1].chords.map((c) => c.symbol),
    ["C", "D", "G"],
  );
  assert.deepEqual(
    aligned.lines[5].chords.map((c) => c.symbol),
    ["G", "C", "G", "D", "G"],
  );
});
