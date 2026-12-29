import test from "node:test";
import assert from "node:assert/strict";
import { parseSyncedLyrics } from "../utils/format.ts";
import { getChordIntervals, getGuitarFrets, getUkuleleVoicing, shouldUseFlatsForKey, transposeChord, isValidChordSymbol } from "./theory.ts";
import { parseChordSheet, groupSegmentsIntoWords } from "./parser.ts";
import { alignChordsToSyncedLyrics } from "./align.ts";

const JOY_UG = `[Verse 1]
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
  const s = parseChordSheet(JOY_UG);
  assert.deepEqual(s.uniqueChords, ["G", "D", "C"]); assert.equal(s.lines[0].kind, "section"); assert.equal(s.lines[0].section, "[Verse 1]");
  assert.deepEqual(s.lines[1].segments.filter((x) => x.chord).map((x) => [x.chord, x.text.trimStart().split(/\s+/)[0]]), [["G", "Joy"], ["D", "Lord"], ["G", "come!"]]);
  assert.deepEqual(s.lines[2].segments.filter((x) => x.chord).map((x) => [x.chord, x.text.trimStart().split(/\s+/)[0]]), [["C", "earth"], ["D", "receive"], ["G", "King;"]]);
});

test("keeps mid-word chord changes locked inside one non-breaking word atom", () => {
  const s = parseChordSheet("[tab][ch]G[/ch]Welcome to the Hotel Cali[ch]D[/ch]fornia[/tab]\n");
  const atoms = groupSegmentsIntoWords(parseChordSheet("[G]Welcome to the Hotel Cali[D]fornia").lines.find((l) => l.kind === "lyric")!.segments);
  const ca = atoms.find((a) => a.parts.map((p) => p.text).join("") === "California");
  assert.ok(ca && s.lines.length >= 0); assert.equal(ca.parts.length, 2);
  assert.equal(ca.parts[0].text, "Cali"); assert.equal(ca.parts[1].chord, "D"); assert.equal(ca.parts[1].text, "fornia");
});

test("transposes Capo 2 Wonderwall cleanly into Concert Pitch with key-aware spelling", () => {
  const fl = shouldUseFlatsForKey("F#m", 0); assert.equal(fl, false);
  for (const [a, b] of [["Em7", "F#m7"], ["G", "A"], ["Dsus4", "Esus4"], ["A7sus4", "B7sus4"], ["G/F#", "A/G#"]]) assert.equal(transposeChord(a, 2, fl), b);
  assert.equal(shouldUseFlatsForKey("F", 0), true); assert.equal(transposeChord("G", -2, true), "F"); assert.equal(transposeChord("C", -2, true), "Bb");
  for (const ok of ["Bm7/E", "E9sus4", "N.C."]) assert.equal(isValidChordSymbol(ok), true);
  for (const bad of ["And", "Forever"]) assert.equal(isValidChordSymbol(bad), false);
});

test("aligns Joy to the World chord sheet onto LRCLIB synced lyrics", () => {
  const synced = parseSyncedLyrics("[00:05.00] Joy to the world, the Lord is come\n[00:10.00] Let earth receive her King\n[00:15.00] Let every heart prepare Him room\n[00:20.00] And Heaven and nature sing\n[00:25.00] And Heaven and nature sing\n[00:30.00] And Heaven, and Heaven, and nature sing");
  const al = alignChordsToSyncedLyrics(synced, parseChordSheet(JOY_UG));
  assert.equal(al.recommendSynced, true); assert.equal(al.matchedCount, 6); assert.equal(al.lines[0].sectionBefore, "[Verse 1]");
  assert.deepEqual(al.lines[0].chords.map((c) => c.symbol), ["G", "D", "G"]);
  assert.deepEqual(al.lines[1].chords.map((c) => c.symbol), ["C", "D", "G"]);
  assert.deepEqual(al.lines[5].chords.map((c) => c.symbol), ["G", "C", "G", "D", "G"]);
});

test("maps minor-major 7th chord qualities (m7+, mmaj7, m(maj7)) to minor third [0,3,7,11]", () => {
  for (const q of ["m7+", "mmaj7", "m(maj7)", "minmaj7"]) assert.deepEqual(getChordIntervals(q), [0, 3, 7, 11]);
  assert.deepEqual(getChordIntervals("maj7"), [0, 4, 7, 11]);
});

test("preserves leading untagged words before first inline timestamp in enhanced LRC", () => {
  const p = parseSyncedLyrics("[00:10.00]Hello <00:10.50>beautiful <00:11.10>world\n[00:14.00]Next line");
  assert.equal(p.length, 2); assert.deepEqual(p[0].words.map((w) => w.text), ["Hello", "beautiful", "world"]);
  assert.equal(p[0].words[0].startSec, 10); assert.ok(p[0].words[1].startSec >= 10.5);
});

test("H-19: preserves enhanced LRC word order when multi-word segment approaches next tag", () => {
  const p = parseSyncedLyrics("[00:10.00]<00:10.00>one two three four <00:10.20>five six\n[00:14.00]Done");
  assert.deepEqual(p[0].words.map((w) => w.text), ["one", "two", "three", "four", "five", "six"]);
  for (let i = 1; i < p[0].words.length; i++) assert.ok(p[0].words[i].startSec >= p[0].words[i - 1].startSec);
  assert.ok(p[0].words[3].startSec < p[0].words[4].startSec);
});

test("H-20: aligns Cyrillic/Vietnamese lyrics, preserves [x2] and inline [ch] lyrics, accepts m7+/7+/6/9", () => {
  for (const ok of ["Cm7+", "C7+", "C6/9", "Cm6/9"]) assert.equal(isValidChordSymbol(ok), true);
  assert.equal(isValidChordSymbol("C" + "7+".repeat(100) + "!"), false);
  assert.ok(parseChordSheet("[G]Sing it again [x2]").lines[0].lyric.includes("[x2]"));
  const ug = parseChordSheet("[tab][ch]G[/ch]Welcome to the Hotel Cali[ch]D[/ch]fornia[/tab]");
  assert.equal(ug.lines[0].lyric, "Welcome to the Hotel California"); assert.deepEqual(ug.lines[0].chords.map((c) => c.symbol), ["G", "D"]);
  const al = alignChordsToSyncedLyrics(parseSyncedLyrics("[00:05.00] Привет мой друг\n[00:10.00] Đêm nay rất đẹp\n[00:15.00] Спокойной ночи"), parseChordSheet("[ch]Am[/ch]        [ch]G[/ch]\nПривет мой друг\n[ch]C[/ch]         [ch]F[/ch]\nĐêm nay rất đẹp\n[ch]Dm[/ch]        [ch]E[/ch]\nСпокойной ночи"));
  assert.equal(al.matchedCount, 3); assert.equal(al.recommendSynced, true);
});

test("Bug #79: parseChordProLine matches [N.C.] and [NC] markers alongside lyrics and standalone", () => {
  const a = parseChordSheet("[N.C.] Stop and listen [NC] closely");
  assert.deepEqual(a.lines[0].chords.map((c) => c.symbol), ["N.C.", "NC"]); assert.equal(a.lines[0].lyric, " Stop and listen  closely"); assert.deepEqual(a.uniqueChords, []);
  const b = parseChordSheet("[N.C.]"); assert.equal(b.lines[0].kind, "chords-only"); assert.deepEqual(b.lines[0].chords.map((c) => c.symbol), ["N.C."]);
  assert.deepEqual(parseChordSheet("[nc] Drum break only").lines[0].chords.map((c) => c.symbol), ["nc"]);
});

test("Bug #80: getGuitarFrets and getUkuleleVoicing cover dim/dim7/m7b5/aug/sus2/sus4/7th chord tones", () => {
  const gOpen = [4, 9, 2, 7, 11, 4], uOpen = [7, 0, 4, 9];
  const chkG = (sym: string, pcs: number[]) => {
    const f = getGuitarFrets(sym), got = new Set(f.map((v, s) => (v >= 0 ? (gOpen[s] + v) % 12 : -1)).filter((x) => x >= 0)), exp = new Set(pcs);
    assert.equal(f.length, 6); for (const p of got) assert.ok(exp.has(p)); for (const p of exp) assert.ok(got.has(p));
  };
  for (const [s, p] of [["Cdim",[0,3,6]],["Fdim",[5,8,11]],["Cdim7",[0,3,6,9]],["Gdim7",[7,10,1,4]],["Bm7b5",[11,2,5,9]],["Gm7b5",[7,10,1,5]],["Caug",[0,4,8]],["Gaug",[7,11,3]],["Csus2",[0,2,7]],["Fsus2",[5,7,0]],["Csus4",[0,5,7]],["Fsus4",[5,10,0]],["Bm7(b5)",[11,2,5,9]],["Gm7(b5)",[7,10,1,5]]] as Array<[string, number[]]>) chkG(s, p);
  assert.deepEqual(getChordIntervals("m7(b5)"), [0, 3, 6, 10]);
  for (const [sym, req] of [["Cm7",[0,3,10]],["Ebmaj7",[3,7,2]],["F#m7",[6,9,4]],["Bbmaj7",[10,2,9]],["F#dim7",[6,9,0,3]],["Gm7",[7,10,5]]] as const) {
    const got = new Set(getUkuleleVoicing(sym).map((f, s) => (f >= 0 ? (uOpen[s] + f) % 12 : -1)));
    for (const pc of req) assert.ok(got.has(pc));
  }
});
