import assert from "node:assert/strict";
import { test } from "node:test";
import { ProcessedReplay, ProcessedSummaryReplay, type ProcessedReplayPolicy, type ProcessedSummaryOpen } from "./processed-replay.ts";
import type { ProcessedOpen } from "./processed-set.ts";

const context = (i: number) => ({ id: `follow|config:${i}|[ind]`, ind: `indicator|${i % 3}`, kind: i % 2 ? "axis" : "normal" });
const drain = <T>(g: Generator<number, T>): T => { for (let r = g.next(); ; r = g.next()) if (r.done) return r.value; };

const scenarios: Array<[string, Partial<ProcessedReplayPolicy>]> = [
  ["ordinary", {}],
  ["staged recalibration", { execN: 3, stageIncreasePct:10, autoPf: {mode:"independent",ratio:4,samples:10,recalcEvery:3,maxIncrease:.2} }],
  ["independent Auto PF through Exec", { execN: 3, autoPf: { mode: "independent", ratio: 4 } }],
  ["Main Auto PF reuse through Exec", { execN: 3, autoPf: { mode: "main", ratio: 4 } }],
  ["negative windows", { negativeFilter: { windows: [1, 3], mode: "any", maxPf: 1 } }],
  ["signed blocks", { blocks: { validation: { long: 2, short: 0, minimal: 1,
    shortPolarity: "positive" as const, minimalPolarity: "negative" as const },
    real: { long: 2, short: 0, minimal: 1, shortPolarity: "positive" as const, minimalPolarity: "negative" as const } } }],
];
for (const [name, extra] of scenarios) {
  test(`summary-only ledger matches full ledger across chronological ${name} events`, () => {
    const policy: ProcessedReplayPolicy = { validationN: 3, realN: 3, reportDetail: "summary", ...extra };
    const full = new ProcessedReplay(policy, .0015), lean = new ProcessedSummaryReplay(policy, .0015);
    const pending: Array<{ full: ProcessedOpen; lean: ProcessedSummaryOpen; exit: number; r: number | null }> = [];
    let rng = 1234567;
    const random = (n: number) => (((rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0) >>> 8) % n);
    const identities = Array.from({ length: 5 }, (_, i) => ["X-USDT", "Y-USDT"].flatMap(sym =>
      ([1, -1] as const).map(side => ({ identity: full.identity(context(i), sym, side, 1.1), minPf: 1.1 })))).flat();
    identities.push({ identity: { ...identities[0].identity, economicRevision: "foreign" }, minPf: 1.1 });
    for (let tick = 0; tick < 450; tick++) {
      const now = 1000 + tick * 10;
      pending.sort((a, b) => a.exit - b.exit);
      while (pending.length && pending[0].exit <= now) {
        const p = pending.shift()!;
        full.settle(p.full, p.exit, p.r);
        lean.settle(p.lean, p.exit, p.r);
      }
      const used = new Set<string>();
      for (let n = 0; n < 4; n++) {
        const i = random(5), sym = random(2) ? "X-USDT" : "Y-USDT", side = random(2) ? 1 : -1;
        const key = `${i}:${sym}:${side}`;
        if (used.has(key)) continue;
        used.add(key);
        assert.deepEqual(lean.preview(context(i), sym, side, now, 1.1), full.preview(context(i), sym, side, now, 1.1));
        const a = full.enter(context(i), sym, side, now, 1.1), b = tick % 2
          ? lean.enter(context(i), sym, side, now, 1.1) : lean.enterCompact(context(i), sym, side, now, 1.1);
        assert.deepEqual([b.stage, b.validation, b.real], [a.stage, a.validation, a.real]);
        const r = [0.02, -0.01, 0, null, 0.015][random(5)];
        // A close can share a later entry's timestamp; it must not be counted by that entry.
        pending.push({ full: a, lean: b, exit: now + 10 * (1 + random(8)), r });
        assert.throws(() => lean.enter(context(i), sym, side, now, 1.1), /duplicate/);
        assert.throws(() => full.enter(context(i), sym, side, now, 1.1), /duplicate/);
      }
      if (tick % 37 === 0) assert.deepEqual(drain(lean.reportGen(now, identities, "summary")),
        drain(full.reportGen(now, identities, "summary")));
    }
    pending.sort((a, b) => a.exit - b.exit);
    for (const p of pending) { full.settle(p.full, p.exit, p.r); lean.settle(p.lean, p.exit, p.r); }
    assert.deepEqual(drain(lean.reportGen(10000, identities, "summary")), drain(full.reportGen(10000, identities, "summary")));
    assert.throws(() => drain(lean.reportGen(10000, identities, "full")), /no modeled checkpoint/);
  });
}

test("summary ledger keeps both prior and same-time close windows when many held orders settle together", () => {
  const policy: ProcessedReplayPolicy = { validationN: 3, realN: 3, reportDetail: "summary" };
  const full = new ProcessedReplay(policy, .0015), lean = new ProcessedSummaryReplay(policy, .0015);
  const tp = context(0), held: Array<{ full: ProcessedOpen; lean: ProcessedOpen }> = [];
  for (let i = 0; i < 3; i++) {
    const at = 100 + i * 2;
    const a = full.enter(tp, "X-USDT", 1, at, 1.1), b = lean.enter(tp, "X-USDT", 1, at, 1.1);
    full.settle(a, at + 1, .02); lean.settle(b, at + 1, .02);
  }
  for (let i = 0; i < 8; i++) {
    const at = 200 + i;
    held.push({ full: full.enter(tp, "X-USDT", 1, at, 1.1), lean: lean.enter(tp, "X-USDT", 1, at, 1.1) });
  }
  for (const item of held) { full.settle(item.full, 1000, -.02); lean.settle(item.lean, 1000, -.02); }
  assert.deepEqual(lean.preview(tp, "X-USDT", 1, 1000, 1.1), full.preview(tp, "X-USDT", 1, 1000, 1.1));
  assert.equal(lean.preview(tp, "X-USDT", 1, 1000, 1.1).validation.state, "qualified");
  assert.deepEqual(lean.preview(tp, "X-USDT", 1, 1001, 1.1), full.preview(tp, "X-USDT", 1, 1001, 1.1));
  assert.equal(lean.preview(tp, "X-USDT", 1, 1001, 1.1).validation.state, "failed");
});

test("shared context slots never share histories across configs or policy identities", () => {
  const policy: ProcessedReplayPolicy = { validationN: 2, realN: 2, reportDetail: "summary" };
  const full = new ProcessedReplay(policy, .0015), lean = new ProcessedSummaryReplay(policy, .0015);
  const tp = { id: 'config|["one"]', ind: 'indicator|["one"]', kind: "normal" };
  const symbol = 'X|["USDT"]';
  for (let i = 0; i < 2; i++) {
    const a = full.enter(tp, symbol, 1, 10 + i * 2, 1.1), b = lean.enter(tp, symbol, 1, 10 + i * 2, 1.1);
    full.settle(a, 11 + i * 2, .02); lean.settle(b, 11 + i * 2, .02);
  }
  const cases: Array<[typeof tp, string, 1 | -1, number, string]> = [
    [tp, symbol, 1, 1.1, "qualified"],
    [{ ...tp, id: "different" }, symbol, 1, 1.1, "insufficient"],
    [{ ...tp, ind: "different" }, symbol, 1, 1.1, "insufficient"],
    [{ ...tp, kind: "axis" }, symbol, 1, 1.1, "insufficient"],
    [tp, "different", 1, 1.1, "insufficient"],
    [tp, symbol, -1, 1.1, "insufficient"],
    [tp, symbol, 1, 1.2, "insufficient"],
  ];
  for (const [config, sym, side, floor, expected] of cases) {
    const actual = lean.preview(config, sym, side, 20, floor);
    assert.deepEqual(actual, full.preview(config, sym, side, 20, floor));
    assert.equal(actual.validation.state, expected);
  }
  let at = 30;
  for (const [config, sym, side, floor] of cases.slice(1)) {
    for (let i = 0; i < 2; i++, at += 2) {
      const a = full.enter(config, sym, side, at, floor), b = lean.enter(config, sym, side, at, floor);
      assert.deepEqual([b.stage, b.validation, b.real], [a.stage, a.validation, a.real]);
      full.settle(a, at + 1, .02); lean.settle(b, at + 1, .02);
    }
  }
  for (const [config, sym, side, floor] of cases) {
    const actual = lean.preview(config, sym, side, at, floor);
    assert.deepEqual(actual, full.preview(config, sym, side, at, floor));
    assert.equal(actual.validation.state, "qualified");
  }
});

test("same-time close sharing is bounded and retains independent exact outcomes", () => {
  const policy: ProcessedReplayPolicy = { validationN: 1, realN: 1, reportDetail: "summary" };
  const full = new ProcessedReplay(policy, .0015), lean = new ProcessedSummaryReplay(policy, .0015);
  const contexts = Array.from({ length: 4200 }, (_, i) => ({ id: `config-${i}`, ind: "same", kind: "normal" }));
  const opened = contexts.map(tp => [full.enter(tp, "X", 1, 10, 1.1), lean.enter(tp, "X", 1, 10, 1.1)] as const);
  for (let i = 0; i < opened.length; i++) {
    const value = i === 0 ? null : i === 1 ? -0 : i === 2 ? 0 : i / 1_000_000;
    full.settle(opened[i][0], 11, value); lean.settle(opened[i][1], 11, value);
  }
  const cache = (lean as unknown as { closeRows: Map<unknown, unknown> }).closeRows;
  assert.equal(cache.size, 4096, "a timestamp with many unique returns cannot create an unbounded cache");
  for (const tp of contexts) {
    assert.deepEqual(lean.preview(tp, "X", 1, 11, 1.1), full.preview(tp, "X", 1, 11, 1.1));
    assert.deepEqual(lean.preview(tp, "X", 1, 12, 1.1), full.preview(tp, "X", 1, 12, 1.1));
  }
  const a = full.enter(contexts[0], "X", 1, 20, 1.1), b = lean.enter(contexts[0], "X", 1, 20, 1.1);
  full.settle(a, 21, .02); lean.settle(b, 21, .02);
  assert.equal(cache.size, 1, "only the current timestamp remains cached");
  assert.deepEqual(lean.preview(contexts[0], "X", 1, 22, 1.1), full.preview(contexts[0], "X", 1, 22, 1.1));
});

test("compact admissions reject foreign, early and duplicate closes", () => {
  const lean = new ProcessedSummaryReplay({ validationN: 1, realN: 1, reportDetail: "summary" }, .0015);
  const opened = lean.enterCompact(context(0), "X", 1, 10, 1.1);
  assert.throws(() => lean.settle({ ...opened }, 11, .02), /no matching open/);
  assert.throws(() => lean.settle(opened, 9, .02), /invalid processed close/);
  lean.settle(opened, 11, .02);
  assert.throws(() => lean.settle(opened, 12, .02), /no matching open/);
  assert.equal(lean.preview(context(0), "X", 1, 12, 1.1).stage, "validated");
});

test("signed validation reports the same positive PF its admission used near neutral", () => {
  const validation = { long: 4, short: 0, minimal: 0,
    shortPolarity: "positive" as const, minimalPolarity: "positive" as const };
  const policy = { validationN: 4, realN: 1, blocks: { validation }, reportDetail: "summary" as const };
  const full = new ProcessedReplay(policy, .0015);
  const lean = new ProcessedSummaryReplay(policy, .0015);
  const tp = context(0);
  [1, 1e-16, 1e-16, -1].forEach((value, i) => {
    const at = i * 2;
    full.settle(full.enter(tp, "X", 1, at, 1), at + 1, value);
    lean.settle(lean.enter(tp, "X", 1, at, 1), at + 1, value);
  });
  const receipt = full.preview(tp, "X", 1, 8, 1).validation;
  const contexts = [{ identity: full.identity(tp, "X", 1, 1), minPf: 1 }];
  const result = full.report(8, contexts);
  assert.equal(receipt.state, "qualified");
  assert.ok(receipt.pf! > 1);
  assert.equal(result.validation.passingWindows.setPf?.finiteMean, receipt.pf);
  assert.deepEqual(drain(lean.reportGen(8, contexts, "summary")).validation, result.validation);
});
