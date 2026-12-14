import assert from "node:assert/strict";
import { test } from "node:test";
import { NativeProcessedGridAdapter } from "./processed-grid-adapter.ts";
import { ProcessedWindowGridReplay } from "../sim/processed-window-grid.ts";
import type { ProcessedReplayPolicy } from "../sim/processed-replay.ts";

const positive = { long: 1, short: 0, minimal: 0, shortPolarity: "positive", minimalPolarity: "positive" } as const;
const lossTrigger = { ...positive, long: 0, short: 1, shortPolarity: "negative", reference: 1 } as const;
const policy: ProcessedReplayPolicy = {
  validationN: 1, realN: 1, execN: 1, reportDetail: "summary", windowGridMode: "same-side",
  windowGrid: { base: [positive], validation: [lossTrigger], real: [positive], exec: [positive] },
};
const tp = { id: "follow|ema-9-21@m1|native-grid", kind: "axis", ind: "ema-9-21@m1" };
const sym = "OWN-USDT";
const base = () => true;
const id = (at: number) => `${tp.id}|${sym}|1|${at}`;

test("native loss triggers keep the same direction, and grid receipts survive JSON restart and policy edits", () => {
  let book = new NativeProcessedGridAdapter(policy, .00192);
  const model = new ProcessedWindowGridReplay(policy);
  assert.equal(model.usesOppositeSource, false);
  const verdicts = ["postBase", "postBase", "validated", "postBase", "real", "postBase", "active"];
  for (let i = 0; i < verdicts.length; i++) {
    const at = i * 2, r = i % 2 ? -.01 : .04;
    const decision = book.enter(tp, sym, 1, at, 1.05, base);
    const replay = model.enter(tp, sym, 1, at, 1.05, base);
    assert.deepEqual(decision, replay);
    assert.equal(decision.stage, verdicts[i]);
    book = new NativeProcessedGridAdapter(policy, .00192, JSON.parse(JSON.stringify(book.snapshot())));
    assert.deepEqual(book.decisionFor(id(at)), decision);
    assert.equal(book.preview(tp, sym, -1, at, 1.05, base)?.stage, "postBase");
    if (i < verdicts.length - 1) {
      book.settle(id(at), at + 1, r);
      model.settle(replay, at + 1, r);
    }
  }
  const held = id(12);
  const changed = new NativeProcessedGridAdapter({ ...policy, stageIncreasePct: 10 }, .00192,
    JSON.parse(JSON.stringify(book.snapshot())));
  assert.equal(changed.stageFor(held), "active");
  assert.equal(changed.decisionFor(held), null);
  assert.equal(changed.settle(held, 13, .02), "settled");
  assert.equal(changed.settle(held, 14, .02), "already-settled");
  assert.equal(changed.preview(tp, sym, 1, 15, 1.05, base)?.stage, "postBase");
});
