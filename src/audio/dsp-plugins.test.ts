import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { computePreampGainDb, dbToLinear, EQ_FREQUENCIES } from "./AudioEngine.ts";
import { DSP_LIMITS } from "./dspLimits.ts";
import { PERMISSION_DESCRIPTIONS } from "../plugins/types.ts";
import { sanitizeCssCustomPropertyValue, sanitizePluginCss } from "../plugins/cssSanitizer.ts";

describe("AudioEngine preamp & auto-headroom DSP math", () => {
  it("keeps 0 dB when EQ is flat and manual preamp is 0", () => {
    assert.equal(computePreampGainDb(true, EQ_FREQUENCIES.map(() => 0), 0, true), 0); assert.equal(dbToLinear(0), 1);
  });
  it("applies proportional negative auto-headroom when boosting bands", () => {
    const b = [8, 6, 2, 0, 0, 0, 0, 0, 0, 0];
    assert.equal(computePreampGainDb(true, b, 0, true), -6); assert.equal(computePreampGainDb(true, b, 0, false), 0);
  });
  it("ignores band boosts when EQ is disabled and clamps manual preamp safely", () => {
    const l = [12, 12, 12, 0, 0, 0, 0, 0, 0, 0];
    assert.deepEqual([computePreampGainDb(false, l, 2, true), computePreampGainDb(false, l, 25, true), computePreampGainDb(false, l, -40, true), computePreampGainDb(true, l, -12, true)], [2, 6, -12, -18]);
  });
  it("defines human-readable descriptions for every official plugin permission", () => {
    for (const p of ["themes", "shaders", "eq-presets", "audio-dsp", "provider:search", "provider:stream", "network", "network:local", "local-folders", "commands"]) {
      assert.ok(PERMISSION_DESCRIPTIONS[p]?.label && PERMISSION_DESCRIPTIONS[p]?.detail);
    }
    assert.equal(PERMISSION_DESCRIPTIONS["network:local"].sensitive, true); assert.equal(PERMISSION_DESCRIPTIONS["local-folders"].sensitive, true);
  });
  it("handles NaN/Infinity bands and preamp gracefully", () => {
    const g = computePreampGainDb(true, [NaN, Infinity, -Infinity, 4, 0, 0, 0, 0, 0, 0], NaN, true);
    assert.ok(Number.isFinite(g) && Number.isFinite(dbToLinear(g)));
  });
  it("aligns DSP_LIMITS.preampMax with computePreampGainDb hard ceiling", () => {
    assert.equal(DSP_LIMITS.preampMax, 6); assert.equal(computePreampGainDb(false, EQ_FREQUENCIES.map(() => 0), DSP_LIMITS.preampMax, false), 6);
  });
});

describe("CSS sanitizer security hardening", () => {
  it("blocks line-continuation, escaped url, image-set, image, and cross-fade in custom properties", () => {
    for (const bad of ["u\\\nr\\\nl(https://evil.example/x.png)", "url\\(https://evil.example/x.png)", "image-set('https://evil.example/a.png' 1x)", "-webkit-image-set('https://evil.example/a.png' 1x)", "image('https://evil.example/a.png')", "cross-fade(50% url(a.png), red)"]) {
      assert.equal(sanitizeCssCustomPropertyValue(bad), null);
    }
    assert.equal(sanitizeCssCustomPropertyValue("#5e9eff"), "#5e9eff");
  });
  it("strips image-set/image/cross-fade and escaped url functions from plugin CSS", () => {
    const out = sanitizePluginCss([".a{background:image-set('https://evil.example/x.png' 1x);}", ".b{background:-webkit-image-set('https://evil.example/x.png' 1x);}", ".c{background:image('https://evil.example/x.png');}", ".d{background:cross-fade(50% 'https://evil.example/x.png',blue);}", ".e{background:u\\\nr\\\nl(https://evil.example/x.png);}", ".ok{color:#ffffff;}"].join("\n"));
    assert.ok(!/evil\.example|image-set\s*\(|cross-fade\s*\(/i.test(out) && out.includes("color:#ffffff;"));
  });
});
