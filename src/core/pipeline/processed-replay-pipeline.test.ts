import assert from "node:assert/strict";
import { it } from "node:test";
import { barsFromCandles, syntheticCandles } from "../market/bars.ts";
import { DEFAULT_SETTINGS } from "../config.ts";
import { makeUniverse, runPipeline } from "./pipeline.ts";

it("keeps Base output and skips the duplicate historical grid when processed replay owns later stages", () => {
  const end = Date.UTC(2026, 8, 20);
  const universe = makeUniverse([
    barsFromCandles("AAA-USDT", 1, syntheticCandles("AAA-USDT", 1, 120, end)),
  ]);
  const baseRow = {
    id: "follow|ema-21-55@m1|tp1|sl1|tr0|h16",
    bot: "follow",
    ind: "ema-21-55@m1",
    score: 1,
  };
  const settings = {
    ...DEFAULT_SETTINGS,
    grid: { ...DEFAULT_SETTINGS.grid, completeProcessing: true },
  };
  const replay = runPipeline(
    universe,
    settings,
    { s1: [baseRow] } as never,
    [],
    universe,
    undefined,
    false,
    false,
  );

  const result = replay.next();
  assert.equal(result.done, true, "no duplicate S2/S3/portfolio grid work is yielded");
  assert.deepEqual(result.value.s1, [baseRow], "Base evidence is preserved");
  assert.equal(result.value.s2Count, 0);
  assert.equal(result.value.rankedCount, 0);
  assert.deepEqual(result.value.armed, []);
  assert.equal(result.value.portfolio, null);
  assert.equal(result.value.tapes.size, 0);
});
