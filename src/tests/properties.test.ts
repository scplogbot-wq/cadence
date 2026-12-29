import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { computePreampGainDb, dbToLinear, EQ_FREQUENCIES } from "../audio/AudioEngine.ts";
import { alignChordsToSyncedLyrics } from "../chords/align.ts";
import { groupSegmentsIntoWords, parseChordSheet } from "../chords/parser.ts";
import { getChordIntervals, getUkuleleVoicing, isValidChordSymbol, parseChordSymbol, transposeChord } from "../chords/theory.ts";
import { project, rubberband, stepSpring } from "../motion/spring.ts";
import { findActiveLyricIndex, formatClock, formatHoursTotal, formatRelativeIso, parseSyncedLyrics, type SyncedLyricLine } from "../utils/format.ts";
import { sanitizeExternalUrl, sanitizeHeaderToken, sanitizeSingleLine, validateNewPasswordStrength } from "../utils/sanitize.ts";
import { PLUGINS_ENABLED } from "../plugins/types.ts";
import { resolvePluginAssetUrl, sanitizeCssTokenMap, sanitizePluginCss } from "../plugins/cssSanitizer.ts";

class Rng {
  constructor(private s: number) { this.s >>>= 0; }
  nextU32() { this.s = (this.s + 0x9e3779b9) >>> 0; let z = this.s; z = Math.imul(z ^ (z >>> 16), 0x85ebca6b) >>> 0; z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35) >>> 0; return (z ^ (z >>> 16)) >>> 0; }
  unit() { return this.nextU32() / 0x1_0000_0000; }
  int(a: number, b: number) { return a + (this.nextU32() % (b - a + 1)); }
  float(a: number, b: number) { return a + this.unit() * (b - a); }
  pick<T>(arr: readonly T[]) { return arr[this.nextU32() % arr.length]; }
  str(a: number, b: number, pool: string) { let o = ""; for (let i = 0, n = this.int(a, b); i < n; i++) o += pool[this.nextU32() % pool.length]; return o; }
}

function checkStr(name: string, cases: number, seed: number, gen: (r: Rng) => string, prop: (s: string) => string | null) {
  const rng = new Rng(seed);
  for (let c = 0; c < cases; c++) {
    const inp = gen(rng), err = prop(inp);
    if (err === null) continue;
    let best = inp, bestErr = err;
    for (;;) {
      let imp = false; const cs = [...best];
      for (let i = 0; i < cs.length; i++) {
        const cand = cs.slice(0, i).concat(cs.slice(i + 1)).join(""), e = prop(cand);
        if (e !== null) { best = cand; bestErr = e; imp = true; break; }
      }
      if (!imp) break;
    }
    assert.fail(`PROPERTY FAILED [${name}] case ${c}: ${JSON.stringify(best)} -> ${bestErr}`);
  }
}

describe("Cadence Frontend Shrinking Property Tests (Every Bug Family + TS-CE1..TS-CE12)", () => {
  it("chords/theory: Z_12 transposition, M/m case (TS-CE1), Ukulele tones (TS-CE2), ReDoS bound (TS-CE3)", () => {
    const roots = ["C", "C#", "Db", "D", "D#", "Eb", "E", "F", "F#", "Gb", "G", "G#", "Ab", "A", "A#", "Bb", "B"];
    const quals = ["", "m", "M7", "maj7", "m7", "7", "dim", "dim7", "aug", "sus2", "sus4", "add9", "6", "m6", "9", "m9", "7sus4"];
    const rng = new Rng(0xc02d001);
    assert.deepEqual(getChordIntervals("M7"), [0, 4, 7, 11]); assert.deepEqual(getChordIntervals("m7"), [0, 3, 7, 10]);
    for (let i = 0; i < 1000; i++) {
      const sym = `${rng.pick(roots)}${rng.pick(quals)}${rng.unit() < 0.25 ? `/${rng.pick(roots)}` : ""}`, p0 = parseChordSymbol(sym)!;
      assert.ok(p0);
      const a = rng.int(-24, 24), b = rng.int(-24, 24), fl = rng.unit() < 0.5;
      const ab = parseChordSymbol(transposeChord(transposeChord(sym, a, fl), b, fl))!, dir = parseChordSymbol(transposeChord(sym, a + b, fl))!;
      assert.deepEqual([ab.rootPc, ab.bassPc, ab.quality], [dir.rootPc, dir.bassPc, p0.quality]);
      const inv = parseChordSymbol(transposeChord(transposeChord(sym, a, fl), -a, fl))!;
      assert.deepEqual([inv.rootPc, inv.bassPc], [p0.rootPc, p0.bassPc]);
    }
    const uOpen = [7, 0, 4, 9];
    for (const r of ["C", "C#", "D", "Eb", "E", "F", "F#", "G", "Ab", "A", "Bb", "B"]) for (const q of ["", "m", "7", "m7", "maj7"]) {
      const sym = `${r}${q}`, p = parseChordSymbol(sym)!, ok = new Set(getChordIntervals(p.quality).map((iv) => (p.rootPc + iv) % 12)), f = getUkuleleVoicing(sym);
      assert.equal(f.length, 4); for (let s = 0; s < 4; s++) if (f[s] >= 0) assert.ok(ok.has((uOpen[s] + f[s]) % 12));
    }
    const t0 = performance.now();
    for (const adv of ["C" + "7".repeat(200) + "!", "F#" + "add9".repeat(50) + "?", "Bb" + "sus4dim7maj9".repeat(20) + "x", "A" + "123456789".repeat(25) + "@"]) assert.equal(isValidChordSymbol(adv), false);
    assert.ok(performance.now() - t0 < 25);
    checkStr("theory.parseChordSymbol_total", 800, 0xc02d002, (r) => r.str(0, 32, "ABCDEFGabcdefg#bMmsuadig0123456789/+-°ø() "), (s) => {
      const p = parseChordSymbol(s); return p && (p.rootPc < 0 || p.rootPc > 11 || (p.bassPc != null && (p.bassPc < 0 || p.bassPc > 11))) ? `out of range` : null;
    });
  });

  it("chords/parser & align: exact lyric text preservation (TS-CE4..TS-CE6)", () => {
    const rng = new Rng(0xa119001), words = ["Joy", "to", "the", "world", "heaven", "sing", "wonderwall", "maybe", "save", "tonight", "heart", "dream"], chords = ["C", "G", "Am", "F", "Dm7", "Em", "G7", "Asus4", "C/E"];
    for (let c = 0; c < 150; c++) {
      const n = rng.int(1, 10), ug: string[] = [], synced: SyncedLyricLine[] = [];
      for (let l = 0; l < n; l++) {
        const lyr = Array.from({ length: rng.int(2, 7) }, () => rng.pick(words)).join(" ");
        ug.push(`  [ch]${rng.pick(chords)}[/ch]     [ch]${rng.pick(chords)}[/ch]`, lyr);
        synced.push({ timeSec: l * 4.5, endSec: l * 4.5 + 3.5, text: lyr, words: [] });
      }
      const sh = parseChordSheet(ug.join("\n"));
      for (const ln of sh.lines) if (ln.kind === "lyric") {
        assert.equal(groupSegmentsIntoWords(ln.segments).map((w) => w.parts.map((s) => s.text).join("") + (w.trailingSpace ? " " : "")).join("").trimEnd(), ln.segments.map((s) => s.text).join("").trimEnd());
      }
      const al = alignChordsToSyncedLyrics(synced, sh);
      assert.equal(al.lines.length, synced.length);
      for (let i = 0; i < al.lines.length; i++) assert.equal(al.lines[i].segments.map((s) => s.text).join(""), synced[i].text);
    }
  });

  it("motion/spring: exact Lyapunov energy decay (TS-CE7) and bounded project/rubberband (TS-CE8)", () => {
    const rng = new Rng(0x5b21001);
    for (let i = 0; i < 1000; i++) {
      const dampingRatio = rng.float(0.05, 3.5), response = rng.float(0.08, 2.0), dt = rng.float(0.001, 0.08), target = rng.float(-500, 500);
      const st = { value: target + rng.float(-400, 400), velocity: rng.float(-2000, 2000) }, w = (Math.PI * 2) / response;
      const e0 = 0.5 * (w * (st.value - target)) ** 2 + 0.5 * st.velocity ** 2;
      stepSpring(st, target, dt, { dampingRatio, response });
      assert.ok(Number.isFinite(st.value) && Number.isFinite(st.velocity));
      const e1 = 0.5 * (w * (st.value - target)) ** 2 + 0.5 * st.velocity ** 2;
      assert.ok(e1 <= e0 + 1e-6 * (1 + e0));
    }
    for (const bad of [NaN, Infinity, -Infinity]) { const st = { value: bad, velocity: bad }; stepSpring(st, 10, 0.016); assert.ok(Number.isFinite(st.value) && Number.isFinite(st.velocity)); }
    for (let i = 0; i < 500; i++) {
      const dim = rng.float(1, 2000), ov = rng.float(-10_000, 10_000), rb = rubberband(ov, dim, 0.55);
      assert.ok(Number.isFinite(rb) && Math.abs(rb) < dim && Math.abs(rb + rubberband(-ov, dim, 0.55)) < 1e-9 && Number.isFinite(project(ov, rng.float(-1, 2))));
    }
  });

  it("utils/format: monotonic LRC parsing, binary-search oracle, and NaN safety (TS-CE9)", () => {
    const rng = new Rng(0xf024001);
    for (let c = 0; c < 150; c++) {
      const raw = Array.from({ length: rng.int(1, 40) }, (_, i) => {
        const s = rng.float(0, 400); return `[${String(Math.floor(s / 60)).padStart(2, "0")}:${(s % 60).toFixed(2).padStart(5, "0")}] Lyric line ${i}`;
      });
      const parsed = parseSyncedLyrics(raw.join("\n"));
      for (let i = 1; i < parsed.length; i++) assert.ok(parsed[i].timeSec >= parsed[i - 1].timeSec);
      for (let q = 0; q < 15; q++) {
        const t = rng.float(-5, 410), off = rng.float(-1, 1);
        let exp = -1; for (let i = 0; i < parsed.length; i++) if (parsed[i].timeSec <= t + off + 0.12) exp = i; else break;
        assert.equal(findActiveLyricIndex(parsed, t, off), exp);
      }
    }
    for (const v of [NaN, Infinity, -Infinity, -1000, 0, 3661_000]) assert.ok(!formatClock(v, true).includes("NaN") && !formatClock(v, false).includes("NaN") && !formatHoursTotal(v).includes("NaN"));
    assert.equal(formatRelativeIso("not-a-date"), ""); assert.equal(formatRelativeIso(null), "");
  });

  it("utils/sanitize: code-point password parity (TS-CE10/11), CRLF stripping, CSS sanitizer, URL checks", () => {
    assert.notEqual(validateNewPasswordStrength("alice", "🎵🎶🎸🎹🥁"), null);
    assert.equal(validateNewPasswordStrength("alice", "🎵🎶🎸🎹🥁A1!xZ"), null);
    for (const bad of [" \t \t \t \t \t ", "          ", "   ab     ", "aAaAaAaAaA"]) assert.notEqual(validateNewPasswordStrength("alice", bad), null);
    assert.equal(sanitizeHeaderToken("tok\u201Cen\u201D\r\n"), "token"); assert.equal(PLUGINS_ENABLED, true);
    const clean = sanitizePluginCss(`@import url("https://evil.example/a.css");\nbody{background:url("https://evil.example/bg.png");}\n.ok{background:url("plugin-asset://assets/brushed.webp");}\n.bad{width:expression(alert(1));}\n</style><script>alert(1)</script>`, { pluginId: "cadence.hifi-console-skin", proxyBase: "http://127.0.0.1:44123/deadbeef" });
    assert.ok(!/@import|evil\.example|<\/style|expression\(/i.test(clean) && clean.includes("http://127.0.0.1:44123/deadbeef/plugin-app/cadence.hifi-console-skin/assets/brushed.webp"));
    assert.equal(resolvePluginAssetUrl("http://127.0.0.1:44123/deadbeef", "cadence.ui-studio", "../escape.png"), null);
    const toks = sanitizeCssTokenMap({ "--accent": "#e85d2a", "not-a-var": "red", "--bad": "url(https://evil.example/x)" });
    assert.equal(toks["--accent"], "#e85d2a"); assert.equal(toks["not-a-var"], undefined); assert.equal(toks["--bad"], undefined);
    for (const bad of ["javascript:alert(1)", "data:text/html,<h1>x</h1>", "https://user:pass@example.com/path", "http://example.com/plain", "http://169.254.169.254/latest"]) {
      assert.equal(sanitizeExternalUrl(bad, { allowHttpLocal: true }), null);
    }
    assert.ok(sanitizeExternalUrl("http://[::1]:8787", { allowHttpLocal: true }) && sanitizeExternalUrl("https://sync.cadence.app/v1"));
    checkStr("sanitize.no_crlf_nul", 600, 0x5a01001, (r) => r.str(0, 64, "abc123\r\n\0\t\x1f\x7f /:?"), (s) => /[\r\n\0]/.test(sanitizeHeaderToken(s)) || /[\u0000-\u001f\u007f]/.test(sanitizeSingleLine(s)) ? "ctrl" : null);
  });

  it("audio/AudioEngine: continuous preamp rounding (TS-CE12), monotonic auto-headroom, finite dbToLinear", () => {
    const rng = new Rng(0xd5b0001);
    assert.equal(computePreampGainDb(true, EQ_FREQUENCIES.map(() => 0), 0, true), 0);
    assert.ok(Math.abs(computePreampGainDb(true, [0.05, 0, 0, 0, 0, 0, 0, 0, 0, 0], 0, true)) <= 0.1);
    for (let i = 0; i < 600; i++) {
      const b = EQ_FREQUENCIES.map(() => rng.float(-12, 12)), pre = rng.float(-20, 20), g = computePreampGainDb(true, b, pre, true);
      const b2 = [...b]; b2[0] = Math.min(12, b2[0] + 4);
      const lin = dbToLinear(g);
      assert.ok(Number.isFinite(g) && g >= -24 && g <= 12 && computePreampGainDb(true, b2, pre, true) <= g + 1e-9 && Number.isFinite(lin) && lin > 0);
    }
    assert.ok(Number.isFinite(computePreampGainDb(true, [NaN, Infinity, -Infinity], NaN, true)));
    for (const v of [NaN, Infinity, -Infinity, -1000, 1000]) { const l = dbToLinear(v); assert.ok(Number.isFinite(l) && l > 0); }
  });
});
