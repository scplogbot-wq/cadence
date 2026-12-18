import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { computePreampGainDb, dbToLinear, EQ_FREQUENCIES } from "./AudioEngine.ts";
import { DSP_LIMITS } from "./dspLimits.ts";
import { PERMISSION_DESCRIPTIONS } from "../plugins/types.ts";
import { sanitizeCssCustomPropertyValue, sanitizePluginCss } from "../plugins/cssSanitizer.ts";

describe("AudioEngine preamp & auto-headroom DSP math", () => {
  it("keeps 0 dB when EQ is flat and manual preamp is 0", () => {
    const flat = EQ_FREQUENCIES.map(() => 0);
    assert.equal(computePreampGainDb(true, flat, 0, true), 0);
    assert.equal(dbToLinear(0), 1);
  });

  it("applies proportional negative auto-headroom when boosting bands so limiter does not flatten EQ", () => {
    const bassBoost = [8, 6, 2, 0, 0, 0, 0, 0, 0, 0];
    assert.equal(computePreampGainDb(true, bassBoost, 0, true), -6);
    assert.equal(computePreampGainDb(true, bassBoost, 0, false), 0);
  });

  it("ignores band boosts when EQ is disabled and clamps manual preamp safely", () => {
    const loud = [12, 12, 12, 0, 0, 0, 0, 0, 0, 0];
    assert.equal(computePreampGainDb(false, loud, 2, true), 2);
    assert.equal(computePreampGainDb(false, loud, 25, true), 6);
    assert.equal(computePreampGainDb(false, loud, -40, true), -12);
    assert.equal(computePreampGainDb(true, loud, -12, true), -18);
  });

  it("defines human-readable descriptions for every official plugin permission", () => {
    for (const perm of [
      "themes",
      "shaders",
      "eq-presets",
      "audio-dsp",
      "provider:search",
      "provider:stream",
      "network",
      "network:local",
      "local-folders",
      "commands",
    ]) {
      assert.ok(PERMISSION_DESCRIPTIONS[perm]?.label, `Missing label for ${perm}`);
      assert.ok(PERMISSION_DESCRIPTIONS[perm]?.detail, `Missing detail for ${perm}`);
    }
    assert.equal(PERMISSION_DESCRIPTIONS["network:local"].sensitive, true);
    assert.equal(PERMISSION_DESCRIPTIONS["local-folders"].sensitive, true);
  });

  it("handles NaN/Infinity bands and preamp gracefully without producing NaN", () => {
    const weird = [Number.NaN, Number.POSITIVE_INFINITY, -Infinity, 4, 0, 0, 0, 0, 0, 0];
    const gain = computePreampGainDb(true, weird, Number.NaN, true);
    assert.ok(Number.isFinite(gain), `Expected finite preamp gain, got ${gain}`);
    assert.ok(Number.isFinite(dbToLinear(gain)));
  });

  it("aligns DSP_LIMITS.preampMax with computePreampGainDb hard ceiling", () => {
    assert.equal(DSP_LIMITS.preampMax, 6);
    assert.equal(computePreampGainDb(false, EQ_FREQUENCIES.map(() => 0), DSP_LIMITS.preampMax, false), 6);
  });
});

describe("CSS sanitizer security hardening", () => {
  it("blocks line-continuation, punctuation-escaped url, image-set, image, and cross-fade in custom properties", () => {
    assert.equal(sanitizeCssCustomPropertyValue("u\\\nr\\\nl(https://evil.example/x.png)"), null);
    assert.equal(sanitizeCssCustomPropertyValue("url\\(https://evil.example/x.png)"), null);
    assert.equal(sanitizeCssCustomPropertyValue("image-set('https://evil.example/a.png' 1x)"), null);
    assert.equal(sanitizeCssCustomPropertyValue("-webkit-image-set('https://evil.example/a.png' 1x)"), null);
    assert.equal(sanitizeCssCustomPropertyValue("image('https://evil.example/a.png')"), null);
    assert.equal(sanitizeCssCustomPropertyValue("cross-fade(50% url(a.png), red)"), null);
    assert.equal(sanitizeCssCustomPropertyValue("#5e9eff"), "#5e9eff");
  });

  it("strips image-set/image/cross-fade and escaped url functions from plugin CSS", () => {
    const css = [
      ".a { background: image-set('https://evil.example/x.png' 1x); }",
      ".b { background: -webkit-image-set('https://evil.example/x.png' 1x); }",
      ".c { background: image('https://evil.example/x.png'); }",
      ".d { background: cross-fade(50% 'https://evil.example/x.png', blue); }",
      ".e { background: u\\\nr\\\nl(https://evil.example/x.png); }",
      ".ok { color: #ffffff; }",
    ].join("\n");
    const out = sanitizePluginCss(css);
    assert.ok(!/evil\.example/i.test(out), `External URL leaked into sanitized CSS: ${out}`);
    assert.ok(!/image-set\s*\(/i.test(out));
    assert.ok(!/cross-fade\s*\(/i.test(out));
    assert.ok(out.includes("color: #ffffff;"));
  });
});
