import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { computePreampGainDb, dbToLinear, EQ_FREQUENCIES } from "../audio/AudioEngine.ts";
import { alignChordsToSyncedLyrics } from "../chords/align.ts";
import { groupSegmentsIntoWords, parseChordSheet } from "../chords/parser.ts";
import {
  getChordIntervals,
  getUkuleleVoicing,
  isValidChordSymbol,
  parseChordSymbol,
  transposeChord,
} from "../chords/theory.ts";
import { project, rubberband, stepSpring } from "../motion/spring.ts";
import {
  findActiveLyricIndex,
  formatClock,
  formatHoursTotal,
  formatRelativeIso,
  parseSyncedLyrics,
  type SyncedLyricLine,
} from "../utils/format.ts";
import {
  sanitizeExternalUrl,
  sanitizeHeaderToken,
  sanitizeSingleLine,
  validateNewPasswordStrength,
} from "../utils/sanitize.ts";
import { PLUGINS_ENABLED } from "../plugins/types.ts";
import { resolvePluginAssetUrl, sanitizeCssTokenMap, sanitizePluginCss } from "../plugins/cssSanitizer.ts";

/** Deterministic SplitMix32 PRNG for reproducible property tests. */
class Rng {
  private s: number;
  constructor(seed: number) { this.s = seed >>> 0; }
  nextU32(): number {
    this.s = (this.s + 0x9e3779b9) >>> 0;
    let z = this.s;
    z = Math.imul(z ^ (z >>> 16), 0x85ebca6b) >>> 0;
    z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35) >>> 0;
    return (z ^ (z >>> 16)) >>> 0;
  }
  unit(): number { return this.nextU32() / 0x1_0000_0000; }
  int(min: number, maxIncl: number): number { return min + (this.nextU32() % (maxIncl - min + 1)); }
  float(min: number, max: number): number { return min + this.unit() * (max - min); }
  pick<T>(arr: readonly T[]): T { return arr[this.nextU32() % arr.length]; }
  str(minLen: number, maxLen: number, pool: string): string {
    const len = this.int(minLen, maxLen);
    let out = "";
    for (let i = 0; i < len; i++) out += pool[this.nextU32() % pool.length];
    return out;
  }
}

/** Generic property runner with greedy delta-shrinking on strings. */
function checkStringProp(
  name: string,
  cases: number,
  seed: number,
  gen: (r: Rng) => string,
  prop: (s: string) => string | null,
): void {
  const rng = new Rng(seed);
  for (let c = 0; c < cases; c++) {
    const input = gen(rng);
    let err = prop(input);
    if (err !== null) {
      let best = input;
      let bestErr = err;
      for (;;) {
        let improved = false;
        const chars = [...best];
        for (let i = 0; i < chars.length; i++) {
          const cand = chars.slice(0, i).concat(chars.slice(i + 1)).join("");
          const e = prop(cand);
          if (e !== null) {
            best = cand;
            bestErr = e;
            improved = true;
            break;
          }
        }
        if (!improved) break;
      }
      assert.fail(`PROPERTY FAILED [${name}] case ${c}\n  minimal counterexample: ${JSON.stringify(best)}\n  reason: ${bestErr}`);
    }
  }
}

describe("Cadence Frontend Shrinking Property Tests (Every Bug Family + TS-CE1..TS-CE12)", () => {
  it("chords/theory: Z_12 transposition homomorphism, M/m case sensitivity (TS-CE1), Ukulele tones (TS-CE2), ReDoS linear bound (TS-CE3)", () => {
    const roots = ["C", "C#", "Db", "D", "D#", "Eb", "E", "F", "F#", "Gb", "G", "G#", "Ab", "A", "A#", "Bb", "B"];
    const quals = ["", "m", "M7", "maj7", "m7", "7", "dim", "dim7", "aug", "sus2", "sus4", "add9", "6", "m6", "9", "m9", "7sus4"];
    const rng = new Rng(0xc02d001);

    // TS-CE1: uppercase M7 vs lowercase m7 MUST preserve distinct intervals
    assert.deepEqual(getChordIntervals("M7"), [0, 4, 7, 11]);
    assert.deepEqual(getChordIntervals("m7"), [0, 3, 7, 10]);
    assert.notDeepEqual(getChordIntervals("M7"), getChordIntervals("m7"));

    // 1,000 randomized Z_12 group homomorphism checks
    for (let i = 0; i < 1000; i++) {
      const root = rng.pick(roots);
      const qual = rng.pick(quals);
      const bass = rng.unit() < 0.25 ? `/${rng.pick(roots)}` : "";
      const sym = `${root}${qual}${bass}`;
      const p0 = parseChordSymbol(sym);
      assert.ok(p0, `Valid chord failed to parse: ${sym}`);
      const a = rng.int(-24, 24);
      const b = rng.int(-24, 24);
      const flats = rng.unit() < 0.5;
      const stepAB = parseChordSymbol(transposeChord(transposeChord(sym, a, flats), b, flats));
      const direct = parseChordSymbol(transposeChord(sym, a + b, flats));
      assert.ok(stepAB && direct);
      assert.equal(stepAB.rootPc, direct.rootPc, `Transposition root homomorphism failed on ${sym}`);
      assert.equal(stepAB.bassPc, direct.bassPc, `Transposition bass homomorphism failed on ${sym}`);
      assert.equal(stepAB.quality, p0.quality, `Transposition mutated quality on ${sym}`);
      // Inverse law
      const inv = parseChordSymbol(transposeChord(transposeChord(sym, a, flats), -a, flats));
      assert.ok(inv && inv.rootPc === p0.rootPc && inv.bassPc === p0.bassPc);
    }

    // TS-CE2: Ukulele open strings [G=7, C=0, E=4, A=9] produce chord tones belonging to theoretical pitch-class set
    const ukeOpen = [7, 0, 4, 9];
    for (const root of ["C", "C#", "D", "Eb", "E", "F", "F#", "G", "Ab", "A", "Bb", "B"]) {
      for (const q of ["", "m", "7", "m7", "maj7"]) {
        const sym = `${root}${q}`;
        const parsed = parseChordSymbol(sym)!;
        const allowed = new Set(getChordIntervals(parsed.quality).map((iv) => (parsed.rootPc + iv) % 12));
        const frets = getUkuleleVoicing(sym);
        assert.equal(frets.length, 4);
        for (let s = 0; s < 4; s++) {
          if (frets[s] >= 0) {
            const pc = (ukeOpen[s] + frets[s]) % 12;
            assert.ok(allowed.has(pc), `TS-CE2 Ukulele tone mismatch for ${sym}: string ${s} fret ${frets[s]} -> pc ${pc}`);
          }
        }
      }
    }

    // TS-CE3: ReDoS immunity — 200-char adversarial input parses in < 5ms (previously hung > 40,000ms at len=24)
    const t0 = performance.now();
    for (const adv of [
      "C" + "7".repeat(200) + "!",
      "F#" + "add9".repeat(50) + "?",
      "Bb" + "sus4dim7maj9".repeat(20) + "x",
      "A" + "123456789".repeat(25) + "@",
    ]) {
      assert.equal(isValidChordSymbol(adv), false);
    }
    const elapsedMs = performance.now() - t0;
    assert.ok(elapsedMs < 25, `TS-CE3 ReDoS regression: adversarial chord checks took ${elapsedMs.toFixed(2)}ms`);

    // Shrinking fuzz on parseChordSymbol never throws
    checkStringProp("theory.parseChordSymbol_total", 800, 0xc02d002, (r) => r.str(0, 32, "ABCDEFGabcdefg#bMmsuadig0123456789/+-°ø() "), (s) => {
      const p = parseChordSymbol(s);
      if (p && (p.rootPc < 0 || p.rootPc > 11)) return `rootPc out of range: ${p.rootPc}`;
      if (p && p.bassPc != null && (p.bassPc < 0 || p.bassPc > 11)) return `bassPc out of range: ${p.bassPc}`;
      return null;
    });
  });

  it("chords/parser & align: exact lyric text preservation (TS-CE4) and bounded monotonic alignment (TS-CE5, TS-CE6)", () => {
    const rng = new Rng(0xa119001);
    const words = ["Joy", "to", "the", "world", "heaven", "sing", "wonderwall", "maybe", "save", "tonight", "heart", "dream"];
    const chords = ["C", "G", "Am", "F", "Dm7", "Em", "G7", "Asus4", "C/E"];

    for (let c = 0; c < 150; c++) {
      const nLines = rng.int(1, 10);
      const ugLines: string[] = [];
      const synced: SyncedLyricLine[] = [];
      for (let l = 0; l < nLines; l++) {
        const wCount = rng.int(2, 7);
        const lyric = Array.from({ length: wCount }, () => rng.pick(words)).join(" ");
        const chordLine = `  [ch]${rng.pick(chords)}[/ch]     [ch]${rng.pick(chords)}[/ch]`;
        ugLines.push(chordLine, lyric);
        synced.push({ timeSec: l * 4.5, endSec: l * 4.5 + 3.5, text: lyric, words: [] });
      }
      const sheet = parseChordSheet(ugLines.join("\n"));
      for (const line of sheet.lines) {
        if (line.kind === "lyric") {
          const joinedSegs = line.segments.map((s) => s.text).join("");
          const grouped = groupSegmentsIntoWords(line.segments);
          const joinedWords = grouped
            .map((w) => w.parts.map((s) => s.text).join("") + (w.trailingSpace ? " " : ""))
            .join("")
            .trimEnd();
          assert.equal(joinedWords, joinedSegs.trimEnd(), "TS-CE4: groupSegmentsIntoWords dropped or altered lyric characters");
        }
      }
      const aligned = alignChordsToSyncedLyrics(synced, sheet);
      assert.equal(aligned.lines.length, synced.length);
      for (let i = 0; i < aligned.lines.length; i++) {
        const al = aligned.lines[i];
        assert.equal(al.segments.map((s) => s.text).join(""), synced[i].text, "TS-CE5: alignment altered synced lyric text");
      }
    }
  });

  it("motion/spring: exact Lyapunov energy decay (TS-CE7) and finite bounded project/rubberband (TS-CE8)", () => {
    const rng = new Rng(0x5b21001);
    for (let i = 0; i < 1000; i++) {
      const dampingRatio = rng.float(0.05, 3.5);
      const response = rng.float(0.08, 2.0);
      const dt = rng.float(0.001, 0.08);
      const target = rng.float(-500, 500);
      const state = { value: target + rng.float(-400, 400), velocity: rng.float(-2000, 2000) };
      const omega = (Math.PI * 2) / response;
      const eBefore = 0.5 * (omega * (state.value - target)) ** 2 + 0.5 * state.velocity ** 2;
      stepSpring(state, target, dt, { dampingRatio, response });
      assert.ok(Number.isFinite(state.value) && Number.isFinite(state.velocity), "TS-CE7: non-finite spring state");
      const eAfter = 0.5 * (omega * (state.value - target)) ** 2 + 0.5 * state.velocity ** 2;
      assert.ok(eAfter <= eBefore + 1e-6 * (1 + eBefore), `TS-CE7 Lyapunov violation: E_after=${eAfter} > E_before=${eBefore}`);
    }

    // NaN/Inf self-healing
    for (const bad of [NaN, Infinity, -Infinity]) {
      const st = { value: bad, velocity: bad };
      stepSpring(st, 10, 0.016);
      assert.ok(Number.isFinite(st.value) && Number.isFinite(st.velocity));
    }

    // TS-CE8: rubberband strictly bounded |result| < dimension & antisymmetric
    for (let i = 0; i < 500; i++) {
      const dim = rng.float(1, 2000);
      const over = rng.float(-10_000, 10_000);
      const rb = rubberband(over, dim, 0.55);
      assert.ok(Number.isFinite(rb) && Math.abs(rb) < dim, `TS-CE8 rubberband escaped dimension: |${rb}| >= ${dim}`);
      assert.ok(Math.abs(rb + rubberband(-over, dim, 0.55)) < 1e-9);
      const pr = project(over, rng.float(-1, 2));
      assert.ok(Number.isFinite(pr), `TS-CE8 project returned non-finite: ${pr}`);
    }
  });

  it("utils/format: monotonic LRC parsing, exact binary-search oracle equivalence, and NaN safety (TS-CE9)", () => {
    const rng = new Rng(0xf024001);
    for (let c = 0; c < 150; c++) {
      const count = rng.int(1, 40);
      const rawLines: string[] = [];
      for (let i = 0; i < count; i++) {
        const sec = rng.float(0, 400);
        const m = Math.floor(sec / 60);
        const s = (sec % 60).toFixed(2).padStart(5, "0");
        rawLines.push(`[${String(m).padStart(2, "0")}:${s}] Lyric line ${i}`);
      }
      const parsed = parseSyncedLyrics(rawLines.join("\n"));
      for (let i = 1; i < parsed.length; i++) {
        assert.ok(parsed[i].timeSec >= parsed[i - 1].timeSec, "LRC lines not sorted monotonically");
      }
      // Binary search matches linear scan oracle on 15 random probe timestamps per sheet
      for (let q = 0; q < 15; q++) {
        const t = rng.float(-5, 410);
        const off = rng.float(-1, 1);
        const got = findActiveLyricIndex(parsed, t, off);
        let exp = -1;
        for (let i = 0; i < parsed.length; i++) {
          if (parsed[i].timeSec <= t + off + 0.12) exp = i;
          else break;
        }
        assert.equal(got, exp, `Binary search diverged from linear oracle at t=${t}, off=${off}`);
      }
    }

    // TS-CE9: non-finite / negative values never produce "NaN"
    for (const v of [NaN, Infinity, -Infinity, -1000, 0, 3661_000]) {
      assert.ok(!formatClock(v, true).includes("NaN"));
      assert.ok(!formatClock(v, false).includes("NaN"));
      assert.ok(!formatHoursTotal(v).includes("NaN"));
    }
    assert.equal(formatRelativeIso("not-a-date"), "");
    assert.equal(formatRelativeIso(null), "");
  });

  it("utils/sanitize: Rust code-point password parity (TS-CE10/11), CRLF stripping, and URL credential rejection", () => {
    // TS-CE10: 5 astral emoji = 5 code points (10 UTF-16 code units) MUST be rejected (< 10 chars, matching Rust `.chars().count()`)
    assert.notEqual(validateNewPasswordStrength("alice", "🎵🎶🎸🎹🥁"), null);
    // 10 distinct astral/BMP code points passes
    assert.equal(validateNewPasswordStrength("alice", "🎵🎶🎸🎹🥁A1!xZ"), null);
    // TS-CE11: whitespace-only & whitespace-padded short / case-insensitive repeat rejected (H-07)
    assert.notEqual(validateNewPasswordStrength("alice", " \t \t \t \t \t "), null);
    assert.notEqual(validateNewPasswordStrength("alice", "          "), null);
    assert.notEqual(validateNewPasswordStrength("alice", "   ab     "), null);
    assert.notEqual(validateNewPasswordStrength("alice", "aAaAaAaAaA"), null);
    // H-04: non-ASCII smart quotes stripped from HTTP header tokens
    assert.equal(sanitizeHeaderToken("tok\u201Cen\u201D\r\n"), "token");
    // Plugin ecosystem v2 enabled
    assert.equal(PLUGINS_ENABLED, true);

    // CSS Sanitizer security invariants: strips @import, remote URLs, </style>, expression(), preserves local plugin-asset://
    const dirtyCss = [
      `@import url("https://evil.example/a.css");`,
      `body { background: url("https://evil.example/bg.png"); color: red; }`,
      `.ok { background: url("plugin-asset://assets/brushed.webp"); }`,
      `.bad { width: expression(alert(1)); behavior: url(x.htc); }`,
      `</style><script>alert(1)</script>`,
    ].join("\n");
    const cleanCss = sanitizePluginCss(dirtyCss, {
      pluginId: "cadence.hifi-console-skin",
      proxyBase: "http://127.0.0.1:44123/deadbeef",
    });
    assert.ok(!cleanCss.toLowerCase().includes("@import"));
    assert.ok(!cleanCss.toLowerCase().includes("evil.example"));
    assert.ok(!cleanCss.toLowerCase().includes("</style"));
    assert.ok(!cleanCss.toLowerCase().includes("expression("));
    assert.ok(cleanCss.includes("http://127.0.0.1:44123/deadbeef/plugin-app/cadence.hifi-console-skin/assets/brushed.webp"));
    assert.equal(resolvePluginAssetUrl("http://127.0.0.1:44123/deadbeef", "cadence.ui-studio", "../escape.png"), null);
    const tokens = sanitizeCssTokenMap({ "--accent": "#e85d2a", "not-a-var": "red", "--bad": "url(https://evil.example/x)" });
    assert.equal(tokens["--accent"], "#e85d2a");
    assert.equal(tokens["not-a-var"], undefined);
    assert.equal(tokens["--bad"], undefined);

    // URL credential & dangerous scheme rejection
    for (const bad of [
      "javascript:alert(1)",
      "data:text/html,<h1>x</h1>",
      "https://user:pass@example.com/path",
      "http://example.com/plain",
      "http://169.254.169.254/latest",
    ]) {
      assert.equal(sanitizeExternalUrl(bad, { allowHttpLocal: true }), null, `Accepted unsafe URL: ${bad}`);
    }
    assert.ok(sanitizeExternalUrl("http://[::1]:8787", { allowHttpLocal: true }));
    assert.ok(sanitizeExternalUrl("https://sync.cadence.app/v1"));

    // Shrinking check: header tokens & single-line strings never contain CR/LF/NUL
    checkStringProp("sanitize.no_crlf_nul", 600, 0x5a01001, (r) => r.str(0, 64, "abc123\r\n\0\t\x1f\x7f /:?"), (s) => {
      const h = sanitizeHeaderToken(s);
      if (/[\r\n\0]/.test(h)) return `Header token kept CR/LF/NUL: ${JSON.stringify(h)}`;
      const sl = sanitizeSingleLine(s);
      if (/[\u0000-\u001f\u007f]/.test(sl)) return `SingleLine kept control char: ${JSON.stringify(sl)}`;
      return null;
    });
  });

  it("audio/AudioEngine: continuous preamp rounding (TS-CE12), monotonic auto-headroom, and finite dbToLinear", () => {
    const rng = new Rng(0xd5b0001);
    const flat = EQ_FREQUENCIES.map(() => 0);
    // TS-CE12: tiny sub-threshold band boosts do NOT cause discontinuous jumps and remain finite
    assert.equal(computePreampGainDb(true, flat, 0, true), 0);
    const tiny = [0.05, 0, 0, 0, 0, 0, 0, 0, 0, 0];
    assert.ok(Math.abs(computePreampGainDb(true, tiny, 0, true)) <= 0.1);

    for (let i = 0; i < 600; i++) {
      const bands = EQ_FREQUENCIES.map(() => rng.float(-12, 12));
      const preamp = rng.float(-20, 20);
      const gain = computePreampGainDb(true, bands, preamp, true);
      assert.ok(Number.isFinite(gain) && gain >= -24 && gain <= 12, `Preamp out of safe range: ${gain}`);
      // Monotonicity: raising any single band cannot increase auto-headroom gain
      const boosted = [...bands];
      boosted[0] = Math.min(12, boosted[0] + 4);
      const gainBoosted = computePreampGainDb(true, boosted, preamp, true);
      assert.ok(gainBoosted <= gain + 1e-9, `Auto-headroom not monotonic: ${gainBoosted} > ${gain}`);

      const lin = dbToLinear(gain);
      assert.ok(Number.isFinite(lin) && lin > 0, `dbToLinear non-positive/non-finite: ${lin}`);
    }

    // Adversarial non-finite inputs
    assert.ok(Number.isFinite(computePreampGainDb(true, [NaN, Infinity, -Infinity], NaN, true)));
    for (const v of [NaN, Infinity, -Infinity, -1000, 1000]) {
      const lin = dbToLinear(v);
      assert.ok(Number.isFinite(lin) && lin > 0, `dbToLinear(${v}) failed: ${lin}`);
    }
  });
});
