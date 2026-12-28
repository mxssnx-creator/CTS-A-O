import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_TOP, TOP_INDICATIONS_DEFAULT, topVolumeFactor } from "./top-group.ts";
import { DEFAULT_SETTINGS } from "./config.ts";
import { checkSettings } from "./settings-check.ts";
import { defaultWalkForward, rangeVolumeFactorFor } from "./sim/walkforward.ts";

test("Top: 11 distinct members at 4x, shipped on", () => {
  assert.equal(new Set(TOP_INDICATIONS_DEFAULT).size, 11);
  assert.equal(DEFAULT_SETTINGS.top.enabled, true);
  assert.equal(DEFAULT_SETTINGS.top.volumeFactor, 4);
  assert.deepEqual(DEFAULT_SETTINGS.top.indications, [...TOP_INDICATIONS_DEFAULT]);
});

test("Top raises members only, on top of their range factor, and never when off", () => {
  const o = defaultWalkForward(DEFAULT_SETTINGS);
  const member = { ind: "r-pdhl@m15", protect: {} };
  const signal = { ind: "sig-r-awesome-m@m15", protect: {} };
  const other = { ind: "r-pdhl@m30", protect: {} };
  assert.equal(rangeVolumeFactorFor(member, o), 4);
  assert.equal(rangeVolumeFactorFor(signal, o), 4);
  assert.equal(rangeVolumeFactorFor(other, o), 1);
  assert.equal(rangeVolumeFactorFor(member, { ...o, rangeVolumeFactors: { wide: 0.5 } }), 2);
  assert.equal(topVolumeFactor({ ...DEFAULT_TOP, enabled: false }, member.ind), 1);
  assert.equal(topVolumeFactor(undefined, member.ind), 1);
});

test("Top settings are validated", () => {
  assert.throws(() => checkSettings({ top: { ...DEFAULT_TOP, volumeFactor: 6 } }), /Top group volume factor/);
  assert.throws(() => checkSettings({ top: { ...DEFAULT_TOP, indications: [""] } }), /Top group indications/);
  checkSettings({ top: DEFAULT_TOP });
});
