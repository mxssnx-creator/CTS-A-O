import assert from "node:assert/strict";
import { test } from "node:test";
import { BlockAutoEval } from "./block.ts";

const feed = (e: BlockAutoEval, rs: number[], key = "c:a") => rs.forEach((r) => e.record("config", key, 1, r));

test("every = 1 recalculates after each result (the earlier behaviour)", () => {
  const e = new BlockAutoEval({ n: 10, min: 10, pf: 1.1, scope: "key", every: 1 }, 8);
  feed(e, Array(10).fill(0.01));
  assert.equal(e.verdict("config", "c:a", 1).raise, true);
  feed(e, Array(10).fill(-0.05));
  assert.equal(e.verdict("config", "c:a", 1).raise, false);
});

test("a pause of 5 results calculates once at min, then holds until 5 more arrive", () => {
  const e = new BlockAutoEval({ n: 10, min: 10, pf: 1.1, scope: "key", every: 5 }, 8);
  feed(e, Array(9).fill(0.01));
  assert.equal(e.verdict("config", "c:a", 1).raise, null, "below min the manual switch holds");
  feed(e, [0.01]);
  const first = e.verdict("config", "c:a", 1);
  assert.equal(first.raise, true);
  feed(e, [-0.5, -0.5, -0.5, -0.5]); // 4 new results: still the earlier verdict
  assert.equal(e.verdict("config", "c:a", 1).raise, true);
  assert.equal(e.verdict("config", "c:a", 1).pf, first.pf);
  feed(e, [-0.5]); // the 5th result: recalculated on the newest 10
  assert.equal(e.verdict("config", "c:a", 1).raise, false);
});

test("each Set keeps its own pause counter", () => {
  const e = new BlockAutoEval({ n: 10, min: 10, pf: 1.1, scope: "key", every: 5 }, 8);
  feed(e, Array(10).fill(0.01), "c:a");
  feed(e, Array(10).fill(0.01), "c:b");
  assert.equal(e.verdict("config", "c:a", 1).raise, true);
  assert.equal(e.verdict("config", "c:b", 1).raise, true);
  feed(e, Array(5).fill(-0.5), "c:a");
  assert.equal(e.verdict("config", "c:a", 1).raise, false);
  assert.equal(e.verdict("config", "c:b", 1).raise, true);
});
