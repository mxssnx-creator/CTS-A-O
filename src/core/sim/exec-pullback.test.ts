import { test } from "node:test";
import assert from "node:assert/strict";
import { execPullback } from "./exec-pullback.ts";
import { nativeProcessedRevision } from "../server/processed-stage-adapter.ts";

for (const side of [1, -1]) test("Exec impulse and retracement are causal on side " + side, () => {
  const b = { n: 12, t: Array.from({ length: 12 }, (_, i) => i * 60000),
    o: Array(12).fill(100), c: Array(12).fill(100) };
  const at = b.t[10];
  b.o[5] = 100 + side;
  b.c[9] = 100 + side * .5;
  assert.equal(execPullback(b, at, side), true);
  assert.equal(execPullback(b, at, -side), false);
  b.c[10] = NaN;
  b.o[11] = 500;
  assert.equal(execPullback(b, at, side), true);
  b.c[9] = 100 + side * .49;
  assert.equal(execPullback(b, at, side), false);
  b.c[9] = 100 + side * 2;
  assert.equal(execPullback(b, at, side), false);
  b.c[9] = 100 + side * .5;
  b.t[4] = b.t[3];
  assert.equal(execPullback(b, at, side), false);
  assert.equal(execPullback(undefined, at, side), false);
});

test("changing Exec confirmation cannot reuse the previous native admission", () => {
  const policy = { validationN: 4, realN: 2, execN: 2 };
  const revision = nativeProcessedRevision(policy, .00192);
  assert.equal(nativeProcessedRevision({ ...policy, execPullback: false }, .00192), revision);
  assert.notEqual(nativeProcessedRevision({ ...policy, execPullback: true }, .00192), revision);
});
