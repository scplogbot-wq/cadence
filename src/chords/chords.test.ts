import test from "node:test";
import assert from "node:assert/strict";
import { parseSyncedLyrics } from "../utils/format.ts";
import { getChordIntervals, getGuitarFrets, getUkuleleVoicing, shouldUseFlatsForKey, transposeChord, isValidChordSymbol } from "./theory.ts";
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

test("maps minor-major 7th chord qualities (m7+, mmaj7, m(maj7)) to minor third [0,3,7,11]", () => {
  for (const q of ["m7+", "mmaj7", "m(maj7)", "minmaj7"]) {
    assert.deepEqual(getChordIntervals(q), [0, 3, 7, 11], `Expected minor-major 7th for ${q}`);
  }
  assert.deepEqual(getChordIntervals("maj7"), [0, 4, 7, 11]);
});

test("preserves leading untagged words before first inline timestamp in enhanced LRC", () => {
  const lrc = `[00:10.00]Hello <00:10.50>beautiful <00:11.10>world\n[00:14.00]Next line`;
  const parsed = parseSyncedLyrics(lrc);
  assert.equal(parsed.length, 2);
  assert.deepEqual(
    parsed[0].words.map((w) => w.text),
    ["Hello", "beautiful", "world"],
  );
  assert.equal(parsed[0].words[0].startSec, 10);
  assert.ok(parsed[0].words[1].startSec >= 10.5);
});

test("H-19: preserves enhanced LRC word order when multi-word segment approaches next tag", () => {
  const lrc = `[00:10.00]<00:10.00>one two three four <00:10.20>five six\n[00:14.00]Done`;
  const parsed = parseSyncedLyrics(lrc);
  assert.deepEqual(
    parsed[0].words.map((w) => w.text),
    ["one", "two", "three", "four", "five", "six"],
  );
  for (let i = 1; i < parsed[0].words.length; i++) {
    assert.ok(parsed[0].words[i].startSec >= parsed[0].words[i - 1].startSec);
  }
  assert.ok(parsed[0].words[3].startSec < parsed[0].words[4].startSec);
});

test("H-20: aligns Cyrillic/Vietnamese lyrics, preserves [x2] and inline [ch] lyrics, accepts m7+/7+/6/9", () => {
  assert.equal(isValidChordSymbol("Cm7+"), true);
  assert.equal(isValidChordSymbol("C7+"), true);
  assert.equal(isValidChordSymbol("C6/9"), true);
  assert.equal(isValidChordSymbol("Cm6/9"), true);
  assert.equal(isValidChordSymbol("C" + "7+".repeat(100) + "!"), false);

  const cp = parseChordSheet("[G]Sing it again [x2]");
  assert.equal(cp.lines[0].kind, "lyric");
  assert.ok(cp.lines[0].lyric.includes("[x2]"), "Non-chord brackets must be preserved");

  const inlineUg = parseChordSheet("[tab][ch]G[/ch]Welcome to the Hotel Cali[ch]D[/ch]fornia[/tab]");
  assert.equal(inlineUg.lines[0].kind, "lyric");
  assert.equal(inlineUg.lines[0].lyric, "Welcome to the Hotel California");
  assert.deepEqual(inlineUg.lines[0].chords.map((c) => c.symbol), ["G", "D"]);

  const cyrLrc = parseSyncedLyrics("[00:05.00] Привет мой друг\n[00:10.00] Đêm nay rất đẹp\n[00:15.00] Спокойной ночи");
  const cyrSheet = parseChordSheet("[ch]Am[/ch]        [ch]G[/ch]\nПривет мой друг\n[ch]C[/ch]         [ch]F[/ch]\nĐêm nay rất đẹp\n[ch]Dm[/ch]        [ch]E[/ch]\nСпокойной ночи");
  const aligned = alignChordsToSyncedLyrics(cyrLrc, cyrSheet);
  assert.equal(aligned.matchedCount, 3);
  assert.equal(aligned.recommendSynced, true);
});

test("Bug #79: parseChordProLine matches [N.C.] and [NC] markers alongside lyrics and standalone", () => {
  const inlineNc = parseChordSheet("[N.C.] Stop and listen [NC] closely");
  assert.equal(inlineNc.lines.length, 1);
  assert.equal(inlineNc.lines[0].kind, "lyric");
  assert.deepEqual(inlineNc.lines[0].chords.map((c) => c.symbol), ["N.C.", "NC"]);
  assert.equal(inlineNc.lines[0].lyric, " Stop and listen  closely");
  assert.deepEqual(inlineNc.uniqueChords, []);

  const soloNc = parseChordSheet("[N.C.]");
  assert.equal(soloNc.lines.length, 1);
  assert.equal(soloNc.lines[0].kind, "chords-only");
  assert.deepEqual(soloNc.lines[0].chords.map((c) => c.symbol), ["N.C."]);

  const lowerNc = parseChordSheet("[nc] Drum break only");
  assert.equal(lowerNc.lines[0].kind, "lyric");
  assert.deepEqual(lowerNc.lines[0].chords.map((c) => c.symbol), ["nc"]);
});

test("Bug #80: getGuitarFrets produces accurate movable voicings for dim/dim7/m7b5/aug/sus2/sus4 and getUkuleleVoicing covers root+3rd+7th", () => {
  const guitarOpen = [4, 9, 2, 7, 11, 4];
  const checkGuitarChord = (symbol: string, expectedPcs: number[]) => {
    const frets = getGuitarFrets(symbol);
    assert.equal(frets.length, 6, `${symbol} must return 6 strings`);
    const sounded = new Set<number>();
    for (let s = 0; s < 6; s++) {
      if (frets[s] >= 0) sounded.add((guitarOpen[s] + frets[s]) % 12);
    }
    const expectedSet = new Set(expectedPcs);
    for (const pc of sounded) {
      assert.ok(expectedSet.has(pc), `${symbol} sounded unexpected pc ${pc} (frets=${JSON.stringify(frets)})`);
    }
    for (const pc of expectedSet) {
      assert.ok(sounded.has(pc), `${symbol} missed required pc ${pc} (frets=${JSON.stringify(frets)})`);
    }
  };

  // Both A-shape and E-shape roots across every movable quality
  checkGuitarChord("Cdim", [0, 3, 6]);
  checkGuitarChord("Fdim", [5, 8, 11]);
  checkGuitarChord("Cdim7", [0, 3, 6, 9]);
  checkGuitarChord("Gdim7", [7, 10, 1, 4]);
  checkGuitarChord("Bm7b5", [11, 2, 5, 9]);
  checkGuitarChord("Gm7b5", [7, 10, 1, 5]);
  checkGuitarChord("Caug", [0, 4, 8]);
  checkGuitarChord("Gaug", [7, 11, 3]);
  checkGuitarChord("Csus2", [0, 2, 7]);
  checkGuitarChord("Fsus2", [5, 7, 0]);
  checkGuitarChord("Csus4", [0, 5, 7]);
  checkGuitarChord("Fsus4", [5, 10, 0]);

  // Ukulele voicing scoring must cover root, 3rd, and 7th on non-open 7th chords
  const ukeOpen = [7, 0, 4, 9];
  for (const [sym, required] of [
    ["Cm7", [0, 3, 10]],
    ["Ebmaj7", [3, 7, 2]],
    ["F#m7", [6, 9, 4]],
    ["Bbmaj7", [10, 2, 9]],
    ["F#dim7", [6, 9, 0, 3]],
    ["Gm7", [7, 10, 5]],
  ] as const) {
    const frets = getUkuleleVoicing(sym);
    const sounded = new Set(frets.map((f, s) => (f >= 0 ? (ukeOpen[s] + f) % 12 : -1)));
    for (const pc of required) {
      assert.ok(sounded.has(pc), `Ukulele ${sym} (${JSON.stringify(frets)}) missed required pc ${pc}`);
    }
  }

  // Parenthesized half-diminished quality m7(b5) must return [0, 3, 6, 10]
  assert.deepEqual(getChordIntervals("m7(b5)"), [0, 3, 6, 10]);
  checkGuitarChord("Bm7(b5)", [11, 2, 5, 9]);
  checkGuitarChord("Gm7(b5)", [7, 10, 1, 5]);
});
