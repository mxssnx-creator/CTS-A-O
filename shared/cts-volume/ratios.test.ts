import { test } from "node:test";
import assert from "node:assert/strict";
import {
  relationalVolumeFactor,
  relationalVolumeSettings,
  prepareRelationalVolumeFactor,
  DEFAULT_RELATIONAL_VOLUME,
} from "./ratios.ts";
test("neutral defaults equalize every type/range; matching independent weights multiply once and isolate scopes", () => {
  const context = {
    indicationType: "Tactic",
    indication: "tactic-dca-bounce-8-percent-0.5-1-0.25",
    strategy: "axis",
    range: "Micro",
    symbol: "SOL-USDT",
  };
  for (let i = 0; i < 50; i++) {
    const v = (i + 1) / 10;
    const p = relationalVolumeSettings(
      { ...DEFAULT_RELATIONAL_VOLUME, indicationTypes: { tactic: v } },
      true,
    );
    assert.equal(relationalVolumeFactor(p, context), v);
    assert.equal(relationalVolumeFactor(p, { ...context, indicationType: "inverse" }), 1);
  }
  const p = relationalVolumeSettings(
    {
      overall: 1.2,
      indicationTypes: { tactic: 2 },
      strategies: { axis: 0.5 },
      ranges: { micro: 1.5 },
      symbols: { "SOL-USDT": 0.5 },
    },
    true,
  );
  assert.ok(Math.abs(relationalVolumeFactor(p, context) - 0.9) < 1e-12);
  assert.equal(relationalVolumeFactor(undefined, context), 1);
  assert.equal(
    relationalVolumeFactor(
      { ranges: { short: 2, atr: 0.5 } },
      { range: ["short", "atr", "short"] },
    ),
    1,
  );
  assert.deepEqual(relationalVolumeSettings(JSON.stringify(p), true), p);
  assert.equal(relationalVolumeFactor({ ...p, enabled: false }, context), 1);
  assert.equal(
    relationalVolumeFactor(
      { ...p, overall: 5, strategies: { axis: 5 }, maxMultiplier: 2 },
      context,
    ),
    2,
  );
  const q = structuredClone(p);
  q.ranges.micro = 0.1;
  assert.notDeepEqual(q, p);
  assert.equal(DEFAULT_RELATIONAL_VOLUME.overall, 1);
});
test("a replay snapshots neutral or weighted volume settings once without changing the economic factor", () => {
  assert.equal(prepareRelationalVolumeFactor(undefined), undefined);
  assert.equal(prepareRelationalVolumeFactor({ enabled: false, overall: 2 }), undefined);
  assert.equal(prepareRelationalVolumeFactor(DEFAULT_RELATIONAL_VOLUME), undefined);
  assert.equal(prepareRelationalVolumeFactor("{broken"), undefined);
  const raw = { overall: 1.2, indicationTypes: { tactic: 2 }, strategies: { axis: .5 },
    ranges: { micro: 1.5 }, symbols: { "SOL-USDT": .5 } };
  const context = { indicationType: "Tactic", strategy: "axis", range: "Micro", symbol: "SOL-USDT" };
  const prepared = prepareRelationalVolumeFactor(raw)!;
  assert.ok(Math.abs(prepared(context) - .9) < 1e-12);
  assert.equal(prepared({ range: ["micro", "micro"] }), 1.2 * 1.5);
  raw.ranges.micro = 2;
  assert.ok(Math.abs(prepared(context) - .9) < 1e-12, "an in-progress replay keeps its original policy");
  assert.ok(Math.abs(prepareRelationalVolumeFactor(raw)!(context) - 1.2) < 1e-12,
    "a later replay sees updated settings");
});
test("exact config, indication lane, direction, and coordination ratios stay independently addressable", () => {
  const context = {
    indicationType: "trend",
    indication: ["trend-ema", "trend-ema@m5"],
    config: "normal|trend-ema@m5|wide|tp-5|sl-2|trail-0",
    direction: "long",
    strategy: "normal",
    coordination: "ordinary",
    range: "wide",
    symbol: "BTC-USDT",
  };
  const settings = relationalVolumeSettings({
    indicationTypes: { trend: 1.1 }, indications: { "trend-ema@m5": 1.2 },
    configs: { [context.config]: 1.3 }, directions: { long: 1.4 },
    strategies: { normal: 1.5 }, coordinations: { ordinary: 1.6 },
    ranges: { wide: 1.7 }, symbols: { "btc-usdt": 1.8 },
  }, true);
  assert.ok(Math.abs(relationalVolumeFactor(settings, context) - 1.1 * 1.2 * 1.3 * 1.4 * 1.5 * 1.6 * 1.7 * 1.8) < 1e-10);
  assert.equal(relationalVolumeFactor(settings, { ...context, config: "normal|trend-ema@m5|wide|tp-6|sl-2|trail-0" }), 1.1 * 1.2 * 1.4 * 1.5 * 1.6 * 1.7 * 1.8);
  assert.equal(relationalVolumeFactor(settings, { ...context, direction: "short" }), 1.1 * 1.2 * 1.3 * 1.5 * 1.6 * 1.7 * 1.8);
  assert.equal(relationalVolumeFactor(settings, { ...context, coordination: "sig-coord-v2-r70-n3-i1-babcd" }), 1.1 * 1.2 * 1.3 * 1.4 * 1.5 * 1.7 * 1.8);
  const prepared = prepareRelationalVolumeFactor(settings)!;
  assert.equal(prepared(context), relationalVolumeFactor(settings, context));
});
test("ratio maps accept every independent config key without a hidden key-count ceiling", () => {
  const configs = Object.fromEntries(Array.from({ length: 5_000 }, (_, i) => [`normal|source-${i}|wide|tp-1`, 1 + (i % 5) / 10]));
  const settings = relationalVolumeSettings({ configs }, true);
  assert.equal(Object.keys(settings.configs).length, 5_000);
  assert.equal(relationalVolumeFactor(settings, { config: "normal|source-4999|wide|tp-1" }), 1.4);
});
test("invalid weights and dangerous keys are rejected; optional legacy absence is neutral", () => {
  for (const raw of [
    { overall: NaN },
    { overall: Infinity },
    { overall: "2" },
    { overall: 0 },
    { overall: 5.1 },
    { overall: 1.25 },
    { enabled: "false" },
    { ranges: { unknown: -1 } },
    { ranges: { constructor: 2 } },
    { ranges: { Micro: 2, micro: 3 } },
    { extra: 2 },
    [],
  ])
    assert.throws(() => relationalVolumeSettings(raw, true));
  assert.equal(relationalVolumeFactor("{broken", { range: "Micro" }), 1);
  const observed = [-0.02, 0.01, -0.005, 0.03],
    factor = relationalVolumeFactor({ ranges: { micro: 2 } }, { range: "Micro" });
  const cash = observed.map((r) => 100 * factor * r),
    unit = cash.map((r) => r / (100 * factor));
  assert.deepEqual(unit, observed, "sizing never changes unit outcome or its sign");
});
