import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { barsFromCandles, resample, syntheticCandles } from "../market/bars.ts";
import { allCombos } from "../pipeline/pipeline.ts";
import { SeriesCache } from "./cache.ts";
import { microCtsCSpecs } from "./micro-cts-c.ts";
import { INDICATION_BY_ID } from "./registry.ts";

test("CTS-C Stable-02 Micro signals match the causal 20-bar reference", () => {
  const symbol = "MICRO-C-USDT";
  const bars = syntheticCandles(symbol, 1, 4_000, Date.UTC(2026, 10, 27), 31);
  const reference = [
    "07e1be32db98699bc774acc14c6465d94edba62a8df7fd61d58bd7a618d07b67",
    "7e068e57b809228ada6bf812988800fb7b29aa334543b0ce8c1e762524e409d3",
  ];
  for (const [i, spec] of microCtsCSpecs.entries()) {
    const lane = `${spec.id}@m1`;
    assert.equal(INDICATION_BY_ID.get(spec.id), spec);
    assert.deepEqual(allCombos([`follow|${spec.id}`], [], [1, 5, 15]), [{ bot: "follow", ind: lane }]);
    assert.deepEqual(allCombos([`revert|${lane}`], [], [1]), []);
    const state = spec.fn(new SeriesCache(barsFromCandles(symbol, 1, bars)));
    assert.ok(state.includes(1) && state.includes(-1));
    assert.equal(createHash("sha256").update(state).digest("hex"), reference[i]);
    assert.deepEqual(state.slice(0, 1700), spec.fn(new SeriesCache(barsFromCandles(symbol, 1, bars.slice(0, 1700)))));
    assert.ok(spec.fn(new SeriesCache(barsFromCandles(symbol, 5, resample(bars, 1, 5)))).every(side => !side));
  }
});
