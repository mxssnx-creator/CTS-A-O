import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_BLOCK } from "../config.ts";
import { BlockAutoEval, blockBookOf, type BlockBookEntry } from "./block.ts";

test("Block Auto requires 30 samples for each independent config and block count by default", () => {
  assert.deepEqual(DEFAULT_BLOCK.auto, { enabled: true, n: 30, min: 30, pf: 1.1, scope: "key", recheckEvery: 12 });
  const a = new BlockAutoEval(DEFAULT_BLOCK.auto!, 8);
  assert.equal(new BlockAutoEval({ enabled: true, n: 30, min: 30, pf: 1.1, scope: "key" }, 8).recheckEvery, 12,
    "older saved Block settings without the field inherit the slower default");
  for (let i = 0; i < 29; i++) {
    a.record("config", "c:A", 1, -.01);
    a.record("config", "c:B", 1, .01);
    a.record("config", "c:A", 2, .01);
  }
  assert.equal(a.verdict("config", "c:A", 1).raise, null);
  a.record("config", "c:A", 1, -.01);
  a.record("config", "c:B", 1, .01);
  assert.equal(a.verdict("config", "c:A", 1).raise, false);
  assert.equal(a.verdict("config", "c:B", 1).raise, true);
  assert.equal(a.verdict("config", "c:A", 2).raise, null);
});

test("an accepted close with unknown unit return remains in its actual Block Auto window", () => {
  const book = blockBookOf({ ...DEFAULT_BLOCK, maxLevel: 1, historySource: "accepted-orders",
    windowAuto: false,
    auto: { enabled: true, n: 3, min: 2, pf: 1.1, scope: "key", recheckEvery: 1 } });
  const close = (i: number, r: number): BlockBookEntry => ({ cfg: "follow|test|tp1", sym: "A", side: 1,
    kind: "trend", type: "normal", entryT: i * 2 + 1, exitT: i * 2 + 2, r, accepted: true });
  book.add(close(0, .01));
  book.add(close(1, .01));
  book.add(close(2, .01));
  const key = book.keyOf("config", close(2, .01));
  assert.equal(book.auto!.verdict("config", key, 1).raise, true);
  book.add(close(3, NaN));
  const verdict = book.auto!.verdict("config", key, 1);
  assert.equal(verdict.n, 3, "unknown close must occupy the newest chronological window");
  assert.equal(verdict.state, "unknown");
  assert.equal(verdict.pf, null);
  assert.equal(verdict.raise, false);
});

test("automatic count evaluation learns accepted closes even when recovery holding is disabled", () => {
  const book = blockBookOf({ ...DEFAULT_BLOCK, maxLevel: 1, historySource: "accepted-orders",
    windowAuto: true, window: 1, windowCandidates: [1, 2], holdUntilNet: false,
    windowIndependent: false,
    auto: { enabled: true, n: 3, min: 2, pf: 1.1, scope: "key", recheckEvery: 1 } });
  const close = (i: number, r: number): BlockBookEntry => ({ cfg: "follow|test|tp1", sym: "A", side: 1,
    kind: "trend", type: "normal", entryT: i * 2 + 1, exitT: i * 2 + 2, r, accepted: true });
  book.add(close(0, .01)); book.add(close(1, .01)); book.add(close(2, .01));
  const key = book.keyOf("config", close(2, .01));
  assert.equal(book.auto!.verdict("config", key, 1).n, 2);
  assert.equal(book.auto!.verdict("config", key, 1).raise, true);
});

test("unknown and overflowing Block Auto returns never become a winning no-loss PF", () => {
  const a = new BlockAutoEval({ enabled: true, n: 3, min: 2, pf: 1.1, scope: "key", recheckEvery: 1 }, 8);
  a.record("config", "c:A", 1, 1);
  a.record("config", "c:A", 1, Number.NaN);
  assert.equal(a.verdict("config", "c:A", 1).pf, null);
  assert.equal(a.verdict("config", "c:A", 1).raise, false);
  assert.equal(a.verdict("config", "c:A", 1).state, "unknown");
  assert.equal(a.table()[0].pf, null);
  for (let i = 0; i < 3; i++) a.record("config", "c:A", 1, 1);
  assert.equal(a.verdict("config", "c:A", 1).raise, true, "the window can recover after the unknown close expires");
  a.record("config", "c:B", 1, Number.MAX_VALUE);
  a.record("config", "c:B", 1, Number.MAX_VALUE);
  assert.equal(a.verdict("config", "c:B", 1).pf, null);
  assert.equal(a.verdict("config", "c:B", 1).raise, false);
  assert.equal(a.verdict("config", "c:B", 1).state, "overflow");
  a.record("config", "c:C", 1, 1);
  a.record("config", "c:C", 1, -Number.MIN_VALUE);
  assert.equal(a.verdict("config", "c:C", 1).state, "overflow", "a ratio overflow is not a no-loss result");
  assert.equal(a.verdict("config", "c:C", 1).raise, false);
  assert.equal(a.verdict("config", "c:empty", 1).state, "empty");
  a.record("config", "c:flat", 1, 0);
  a.record("config", "c:flat", 1, 0);
  assert.equal(a.verdict("config", "c:flat", 1).state, "flat");
  assert.equal(a.verdict("config", "c:flat", 1).pf, null);
  assert.equal(a.verdict("config", "c:flat", 1).raise, false);
});

test("strict counts wait independently and invalidate cached verdicts on each accepted observation", () => {
  const a = new BlockAutoEval({ requireSample: true, min: 2, n: 2, recheckEvery: 1 }, 8);
  const score = () => a.verdict("lane", "l:A|1", 1);
  assert.equal(score().raise, false);
  a.record("lane", "l:A|1", 1, .02);
  a.record("lane", "l:A|1", 2, .02);
  assert.equal(score().raise, false);
  a.record("lane", "l:A|1", 1, -.01);
  assert.equal(score().pf, 2);
  assert.equal(score().raise, true);
  score().raise = false;
  assert.equal(score().raise, true);
  a.record("lane", "l:A|1", 1, NaN);
  assert.equal(score().state, "unknown");
  assert.equal(score().raise, false);
});

for (const windowAuto of [false, true]) for (const windowIndependent of [false, true]) {
  test(`entry level survives intervening same-clock close, auto=${windowAuto} independent=${windowIndependent}`, () => {
    const book = blockBookOf({ ...DEFAULT_BLOCK, windowAuto, windowIndependent, window: 1,
      windowCandidates: [1, 2], holdUntilNet: false, maxLevel: 3, lossPause: 2 }, false);
    const row: BlockBookEntry = { cfg: "follow|mc@m1|mc|axis", sym: "X", side: 1, kind: "trend",
      type: "axis", entryT: 1, exitT: 2, accepted: true, r: .01 };
    book.add(row);
    const later = { ...row, entryT: 3, exitT: 4, r: -.01, bsrc: ["lane"] as ["lane"] };
    book.stampEntry(later);
    book.add({ ...row, exitT: 3 });
    book.add(JSON.parse(JSON.stringify(later)));
    const k = book.keyOf("lane", row);
    assert.equal(book.auto!.verdict("lane", k, 1).n, 1);
    assert.equal(book.auto!.verdict("lane", k, 2).n, 0);
    assert.ok(book.paused(k));
    for (const side of [-1, -1]) book.add({ ...row, side, exitT: 5 });
    assert.ok(book.paused(k));
    assert.ok(!book.paused(book.keyOf("lane", { ...row, side: -1 })));
    book.add({ ...row, exitT: 6, accepted: false });
    book.add({ ...row, exitT: 7 });
    assert.ok(book.paused(k));
    book.add({ ...row, exitT: 8 });
    assert.ok(!book.paused(k));
  });
}

for (const windowAuto of [false, true]) test(`timed lane pauses isolate ranges, sides and accepted closes, auto=${windowAuto}`, () => {
  const book = blockBookOf({ ...DEFAULT_BLOCK, windowAuto, auto: undefined, holdUntilNet: false,
    lanePauseMin: { mc: { loss: 3, win: 1 }, mn: { win: 5 } } }, false);
  const x: BlockBookEntry = { cfg: "follow|mc@m1|mc|axis", sym: "X", side: 1, kind: "trend",
    type: "axis", entryT: 1, exitT: 20, accepted: true, r: -.01 };
  const sibling = { ...x, cfg: "follow|mc@m1|mn|axis" };
  book.add({ ...x, accepted: false });
  assert.equal(book.lanePaused(x, 21), false);
  book.add(x);
  assert.equal(book.lanePaused(x, 20 + 179999), true);
  assert.equal(book.lanePaused(x, 20 + 180000), false);
  for (const other of [sibling, { ...x, side: -1 }, { ...x, sym: "Y" }, { ...x, cfg: "follow|mc@m5|mc|axis" }])
    assert.equal(book.lanePaused(other, 21), false);
  book.add({ ...sibling, r: .01 });
  assert.equal(book.lanePaused(sibling, 20 + 299999), true);
  assert.equal(book.lanePaused(sibling, 20 + 300000), false);
  const entry = { ...x, entryT: 21 };
  book.stampEntry(entry);
  if (windowAuto) assert.equal(entry.autoRaise, 0);
});

test("denied counts retry on their own settlement clock and revoke immediately", () => {
  const a = new BlockAutoEval({ n: 2, min: 2, recheckEvery: 3, requireSample: true }, 2);
  const internal = a as unknown as { compute: (window: unknown) => unknown };
  const compute = internal.compute.bind(a);
  let computations = 0;
  internal.compute = (window) => { computations++; return compute(window); };
  const close = (r: number) => a.record("lane", "l:X", 1, r);
  const allowed = () => a.verdict("lane", "l:X", 1).raise;
  close(-1); close(-1);
  const deniedComputations = computations;
  a.record("symbol", "l:Y", 1, 1);
  assert.equal(allowed(), false);
  assert.equal(computations, deniedComputations, "another relation cannot invalidate the denied window cache");
  close(-1); assert.equal(allowed(), false);
  close(-1); assert.equal(allowed(), false);
  assert.equal(computations, deniedComputations, "denied window remains cached until its retry count");
  close(-1); assert.equal(allowed(), false);
  assert.equal(computations, deniedComputations + 1, "denied window retries on its third own close");
  close(2); assert.equal(allowed(), false);
  close(2); assert.equal(allowed(), false);
  close(2);
  assert.equal(allowed(), true);
  const raised = new BlockAutoEval({ n: 2, min: 2, recheckEvery: 12, requireSample: true }, 2);
  raised.record("lane", "l:X", 1, 1);
  raised.record("lane", "l:X", 1, 1);
  assert.equal(raised.verdict("lane", "l:X", 1).raise, true);
  raised.record("lane", "l:X", 1, -3);
  assert.equal(raised.verdict("lane", "l:X", 1).raise, false, "a losing close revokes a raised count immediately");
  close(NaN);
  assert.equal(allowed(), false);
});

test("timer overrides isolate type, indication and direction and respect explicit zero", () => {
  const book = blockBookOf({ ...DEFAULT_BLOCK, lanePauseMin: { mn: { loss: 2, longLoss: 0, shortLoss: 5 } } });
  const x = { cfg: "follow|mc@m1|mn|axis", sym: "X", side: -1, kind: "trend", ind: "a",
    type: "axis", entryT: 1, exitT: 20, accepted: true, r: -.01 };
  book.add(x);
  book.add({ ...x, side: 1 });
  assert.equal(book.lanePaused(x, 300019), true);
  assert.equal(book.lanePaused(x, 300020), false);
  for (const change of [{ type: "normal" }, { ind: "b" }, { side: 1 }])
    assert.equal(book.lanePaused({ ...x, ...change }, 21), false);
});
