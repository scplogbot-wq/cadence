import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { computePreampGainDb, dbToLinear, EQ_FREQUENCIES } from "./AudioEngine.ts";
import { PERMISSION_DESCRIPTIONS } from "../plugins/types.ts";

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
});
