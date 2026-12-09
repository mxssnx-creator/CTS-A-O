import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_POSITION_WINDOWS, checkPositionWindows, positionCounts, positionStageStats } from "./position-windows.ts";

test("End is an optional last evaluation stage: off by default, bounded when set", () => {
  assert.equal(DEFAULT_POSITION_WINDOWS.end, undefined);
  assert.equal("end" in positionCounts(DEFAULT_POSITION_WINDOWS), false);
  checkPositionWindows({ end: 20 });
  assert.equal(positionCounts({ ...DEFAULT_POSITION_WINDOWS, end: 20 }).end, 20);
  assert.throws(() => checkPositionWindows({ end: 0 }));
  assert.throws(() => checkPositionWindows({ end: 501 }));
  checkPositionWindows({ byRange: { sh: { end: 20 } } });
  assert.equal(positionCounts({ ...DEFAULT_POSITION_WINDOWS, byRange: { sh: { end: 20 } } }, "sh").end, 20);
});

test("End accepts a short-20 block policy and judges the newest 20 closes", () => {
  const policy = { long: 0, short: 20, minimal: 0, shortPolarity: "positive", minimalPolarity: "positive" } as const;
  checkPositionWindows({ blocks: { end: policy } });
  const good = Array.from({ length: 20 }, (_, i) => (i % 4 === 3 ? -0.004 : 0.006));
  const bad = Array.from({ length: 20 }, (_, i) => (i % 4 === 3 ? 0.004 : -0.006));
  assert.equal(positionStageStats(good, 20, policy, 1.05).blocksPassed, true);
  assert.equal(positionStageStats(bad, 20, policy, 1.05).blocksPassed, false);
});
