// Minimum PF and maximum hold are independent per strategy type, range, TP step and config, and each one is executed:
// the value one of them sets never reaches a sibling (docs/strategy-independence.md).
import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_AXIS, DEFAULT_DCA, DEFAULT_SETTINGS, type CoreSettings } from "./config.ts";
import type { Candle, Protect } from "./domain/types.ts";
import { SeriesCache } from "./indications/cache.ts";
import { lowRangeGridProtects } from "./indications/low-range.ts";
import { barsFromCandles, resample } from "./market/bars.ts";
import { baseMinPfOf, minPfOf, rangeAtStep, typedMinPfOf } from "./minimal-coord.ts";
import { baseRangeProtects, completeBaseRangeProtects, configId, laneProtect, makeUniverse, parseConfigId, protectCellKey } from "./pipeline/pipeline.ts";
import { exitHistoryFingerprint, exitStrategyProtectsGen, heldExitProtect } from "./exit-strategy.ts";
import { checkSettings } from "./settings-check.ts";
import { signalSettings } from "./signal-config.ts";
import { signalProtects } from "./signals.ts";
import { CoreDb } from "./server/db.server.ts";
import { CoreRuntime, liveMinPfOf } from "./server/runtime.server.ts";
import { axisLadderProtects, axisRangeVariants, axisWideVariants, buildTapes, dcaActiveProtects, dcaProtectGrid, minPfForTape, protectGrid, gridVariants, reachEntries, tradeAt,
  type ConfigTape } from "./sim/walkforward.ts";
import { evaluateConfig } from "./evals/evaluator.ts";
import { stepIndexOf } from "./step-pf.ts";

const M = 60_000, cost = DEFAULT_SETTINGS.cost;
const RANGES = [["micro", "mc"], ["minimal", "mn"], ["short", "sh"], ["general", "gn"], ["long", "lg"]] as const;
const stepPf = { ...DEFAULT_SETTINGS.gates.stepPf!, enabled: true };

test("a TP step's PF floor belongs to one range: the same step elsewhere keeps the shared value", () => {
  const base = { minPf: 1.05, rangeMinPf: {}, stepPf: { ...stepPf, enabled: true, mode: "manual" as const, ratio: .1, byStep: { "12": 1.6 } } };
  const own = { ...base, stepPf: { ...base.stepPf, byRange: { short: { "12": 1.9 }, wide: { "12": 1.3 }, signals: { "12": 1.7 }, exit: { "12": 2.1 } } } };
  const at = (g: typeof base, tag: string, ind = "ema-9-21@m5") => minPfOf(g, tag, ind, 1.2);
  assert.equal(at(own, "sh"), 1.9);
  assert.equal(at(own, ""), 1.3, "a range's own value stands in for the shared one, lower as well");
  assert.equal(at(own, "exit"), 2.1);
  assert.equal(at(own, "", "sig-ema-cross-s@m1"), 1.7);
  for (const tag of ["mc", "mn", "gn", "lg", "lr"]) assert.equal(at(own, tag), at(base, tag), tag);
  assert.equal(minPfOf(own, "sh", "ema-9-21@m5", 1.3), minPfOf(base, "sh", "ema-9-21@m5", 1.3), "only that step");
  assert.equal(minPfOf({ ...own, rangeMinPf: { short: 2.5 } }, "sh", "ema-9-21@m5", 1.2), 2.5, "the stricter range floor remains");
});

test("each strategy type has its own PF floor and a sibling type never reads it", () => {
  const gates = { ...DEFAULT_SETTINGS.gates, stepPf: { ...stepPf, enabled: false }, typeMinPf: { dca: 1.1, "dca-active": 1.4, axis: 1.8, trailing: 1.35, exit: 1.9 } };
  const at = (kind: string, tag = "", ind = "ema-9-21@m5") => typedMinPfOf(gates, kind, tag, ind, 1.2, 1);
  assert.deepEqual(["dca", "dca-active", "axis", "normal"].map(k => at(k)), [1.1, 1.4, 1.8, gates.minPf]);
  assert.equal(at("normal", "sh"), 1.12); assert.equal(at("trailing", "sh"), 1.35);
  assert.equal(at("trailing", "lg"), 1.5, "a range floor is only ever tightened by the type");
  assert.equal(at("dca", "", "sig-ema-cross-s@m1"), minPfOf(gates, "", "sig-ema-cross-s@m1"), "Signals keep their stricter floor");
  // the tape gate, live admission and the per-config evaluation use the same value
  const p: Protect = { tp: .012, sl: .024, trail: 0, hold: 32 };
  for (const [kind, want] of [["dca", 1.1], ["dca-active", 1.4], ["axis", 1.8], ["normal", 1.25], ["exit", 1.9]] as const) {
    assert.equal(minPfForTape({ kind, protect: p, ind: "ema-9-21" } as ConfigTape, { gates }), want, kind);
    assert.equal(liveMinPfOf({ gates, live: { ...DEFAULT_SETTINGS.live, liveMinPf: 0 } }, "", "ema-9-21", kind, 1.2, 2), want, `live ${kind}`);
  }
  // PF 2.73 on every window: DCA (1.1) qualifies, Axis at 2.9 does not, on identical trades
  const trades = (cfg: string) => Array.from({ length: 240 }, (_, i) => ({ cfg, sym: "A-USDT", side: 1 as const, entryT: i * 9e5, exitT: i * 9e5 + 6e5,
    entry: 1, exit: 1, r: i % 4 ? .01 : -.011, reason: "tp" as const, bars: 1 }));
  const verdict = (tail: string) => {
    const cfg = `follow|ema-9-21|tp1.2|sl2.4|tr0|h32|${tail}`;
    return evaluateConfig(cfg, trades(cfg) as never, { gates: { ...gates, typeMinPf: { ...gates.typeMinPf, axis: 2.9 }, lossPrior: false, positionWindows: { ...gates.positionWindows!, blocks: undefined } }, nowT: 240 * 9e5 })
      .windows.filter(w => w.pf >= 1.1).map(w => w.pass);
  };
  assert.ok(verdict("dca").length && verdict("dca").every(Boolean));
  assert.ok(verdict("axis").length && verdict("axis").every(x => !x));
});

test("a strategy type has its own floor at a TP step, Minimal Plus its own range and step floors", () => {
  const gates = { ...DEFAULT_SETTINGS.gates, minPf: 1.2, rangeMinPf: { minimal: 1.3, minimalPlus: 1.6 },
    stepPf: { ...stepPf, mode: "manual" as const, byStep: { "12": 1.5 }, byType: { dca: { "12": 1.1 }, "dca-active": { "12": 1.9 }, trailing: { "12": 1.8 }, exit: { "12": 1.7 } } } };
  const at = (kind: string, tag = "", step = 1.2, ind = "ema-9-21@m5") => typedMinPfOf(gates, kind, tag, ind, step, 1);
  assert.deepEqual(["dca", "dca-active", "axis", "normal"].map(k => at(k)), [1.2, 1.9, 1.5, 1.5], "a ladder's own step stands in for the shared one, never under Min PF");
  assert.deepEqual(["dca", "dca-active"].map(k => at(k, "", 1.3)), [1.2, 1.2], "only that step");
  assert.deepEqual([at("trailing", "sh"), at("normal", "sh"), at("exit", "exit")], [1.8, 1.5, 1.7]);
  assert.equal(at("dca", "", 1.2, "sig-ema-cross-s@m1"), minPfOf(gates, "", "sig-ema-cross-s@m1", 1.2, 1), "on Signals a type only tightens");
  assert.equal(typedMinPfOf({ ...gates, typeMinPf: { dca: 1.4 } }, "dca", "", "ema-9-21@m5", 1.2, 1), 1.4, "the type's own overall floor remains");
  assert.deepEqual([minPfOf(gates, "mp"), minPfOf(gates, "mn"), minPfOf({ ...gates, rangeMinPf: { minimal: 1.3 } }, "mp")], [1.6, 1.3, 1.3], "without a value of its own it keeps Minimal's");
  const own = { ...gates, rangeMinPf: {}, stepPf: { ...gates.stepPf, byRange: { minimal: { "12": 1.7 } } } };
  assert.deepEqual([minPfOf(own, "mp", undefined, 1.2), minPfOf({ ...own, stepPf: { ...own.stepPf, byRange: { minimal: { "12": 1.7 }, minimalPlus: { "12": 2 } } } }, "mp", undefined, 1.2)], [1.7, 2]);
});

test("Minimal Plus, Trailing-only, DCA Active and Axis per step and range hold on their own limits", () => {
  const cells = [{ tp: .006, sl: .006, trail: 0 }, { tp: .009, sl: .009, trail: .004 }];
  const plusOf = (own: object) => ({ ...DEFAULT_SETTINGS.grid, trailingOnly: true, minimalPlus: { ...DEFAULT_SETTINGS.grid.minimalPlus, enabled: true, cells, ...own } }) as unknown as CoreSettings["grid"];
  const grid = plusOf({ maxHoldMin: 90, maxHoldByStep: { "6": 30 }, trailMaxHoldMin: 45, trailOnlyMaxHoldMin: 20 });
  checkSettings({ grid });
  for (const built of [protectGrid(15, grid, cost), completeBaseRangeProtects(grid, cost)]) {
    const mp = built.filter(p => p.tag === "mp");
    assert.deepEqual([...new Set(mp.map(p => `${p.trailOnly ? "only" : p.tp}:${p.maxHoldMin}/${p.hold}`))].sort(), ["0.006:30/2", "0.009:45/3", "only:20/1"]);
    assert.deepEqual(built.filter(p => p.tag !== "mp"), (built.length === protectGrid(15, grid, cost).length ? protectGrid(15, plusOf({}), cost) : completeBaseRangeProtects(plusOf({}), cost)).filter(p => p.tag !== "mp"), "no sibling range changes");
  }
  assert.equal(gridVariants(grid, cost), protectGrid(15, grid, cost).length);

  for (const [key, tag] of RANGES) {
    const range = { ...(DEFAULT_SETTINGS.grid[key] as object), holdAuto: false, maxHoldMin: 60 };
    const of = (own: object) => protectGrid(15, { ...DEFAULT_SETTINGS.grid, trailingOnly: true, [key]: { ...range, ...own } } as CoreSettings["grid"], cost);
    const before = of({}), after = of({ trailOnlyMaxHoldMin: 25 });
    assert.ok(after.some(p => p.tag === tag && p.trailOnly), key);
    assert.ok(after.filter(p => p.tag === tag && p.trailOnly).every(p => p.maxHoldMin === 25), key);
    assert.deepEqual(after.filter(p => !(p.tag === tag && p.trailOnly)), before.filter(p => !(p.tag === tag && p.trailOnly)), `${key}: Trailing-only alone changed`);
  }
  const only = signalProtects(signalSettings({ ...DEFAULT_SETTINGS.signals, trailingOnly: { enabled: true, sl: [.01], trail: [.008, .012], trailStep: 1 }, trailOnlyMaxHoldMin: 60, trailOnlyMaxHoldByStep: { "12": 30 } }));
  assert.deepEqual([...new Set(only.filter(p => p.trailOnly).map(p => `${p.trail}:${p.maxHoldMin}`))].sort(), ["0.008:60", "0.012:30"]);
  assert.ok(only.filter(p => !p.trailOnly).every(p => p.maxHoldMin === undefined));

  const dca = dcaProtectGrid(15, { ...DEFAULT_DCA, tp: [.008, .012, .026], maxHoldMin: 120 });
  assert.deepEqual(dcaActiveProtects({ activeMaxHoldByStep: { "12": 40 } }, dca).map(p => p.maxHoldMin), [120, 40, 120]);
  assert.deepEqual(dcaActiveProtects({ activeMaxHoldMin: 70, activeMaxHoldByStep: { "12": 40 } }, dca).map(p => p.maxHoldMin), [70, 40, 70]);
  assert.equal(dcaActiveProtects({}, dca), dca);

  const fixed = { ...DEFAULT_AXIS, modes: ["revert" as const], exits: "fixed" as const, maxHoldMin: 75, maxHoldByStep: { "12": 35 } };
  assert.deepEqual(axisWideVariants(fixed, dca).map(v => v.p0.maxHoldMin), [75, 35, 75]);
  assert.ok(axisWideVariants({ ...fixed, exits: "managed" }, dcaProtectGrid(15, { ...DEFAULT_DCA, tp: [.012] })).every(v => v.p0.maxHoldMin === 75), "a managed ladder has no fixed target step");
  const g = protectGrid(15, DEFAULT_SETTINGS.grid, cost), hold = (axis: object) => Object.fromEntries(axisRangeVariants({ ...DEFAULT_AXIS, perRange: true, ...axis }, g, ["mn", "sh"]).map(v => [v.p0.tag, v.p0.maxHoldMin]));
  assert.deepEqual(hold({ maxHoldByRange: { short: 55 } }), { ...hold({}), sh: 55 });
});

test("Historic Exit closes each TP step on its own limit, proven on the prices it trades", () => {
  const u = market(true), pair = "exit|rsi-mom-14-20@m5", cutT = u.bars[0].t[u.bars[0].n - 1];
  const base = { ...DEFAULT_SETTINGS.exitStrategy, enabled: true, minEntries: 5, minValidationTrades: 2, minPf: .01, minGreenHourShare: 0, maxDdr: 0, holdH: 4, maxConfigsPerPair: 64 };
  const validation = { cost: 0, minPf: .01, minTrades: 2, minSl: 0, minTrail: 0 };
  const fit = (own?: Record<string, number>) => { const g = exitStrategyProtectsGen(u, [pair], { ...base, ...(own ? { maxHoldByStep: own } : {}) }, null, cutT, validation); let x = g.next(); while (!x.done) x = g.next(); return x.value[pair] ?? []; };
  const step = (p: Protect) => stepIndexOf((p.trailOnly ? p.trail : p.tp) * 100), before = fit();
  assert.ok(before.length > 1 && before.every(p => p.maxHoldMin === undefined), `fitted cells: ${before.length}`);
  const at = step(before[0]), after = fit({ [at]: 32 });
  assert.ok(after.some(p => step(p) === at), "the capped step still qualifies");
  assert.ok(after.every(p => p.maxHoldMin === (step(p) === at ? 32 : undefined)));
  assert.deepEqual(fit({ [at]: 1440 }), before, "never later than the fitted horizon");
  const p = after.find(x => step(x) === at)!, ind = "rsi-mom-14-20@m5", id = configId("exit" as never, ind, laneProtect(p, ind));
  assert.equal(parseConfigId(id)!.protect.maxHoldMin, 32);
  assert.equal(configId("exit" as never, ind, laneProtect(heldExitProtect(id)!.protect, ind)), id, "an open position is rebuilt from its id");
  const tapes = buildTapes(u, [], 0, undefined, new Set([pair]), null, null, { minSl: 0, minTrail: 0, pairProtects: { [pair]: after } } as never);
  const times = tapes.filter(t => t.protect.maxHoldMin === 32).flatMap(t => Array.from({ length: t.n }, (_, i) => tradeAt(t, i))).filter(t => t.reason === "time").map(t => (t.exitT - t.entryT) / M);
  assert.ok(times.length > 0 && Math.max(...times) <= 32 && Math.max(...times) > 30, `executed time exits: ${times.slice(0, 5)}`);
  assert.equal(exitHistoryFingerprint(u, [pair], cutT, true) === exitHistoryFingerprint(u, [pair], cutT), false, "minute prices are an input of a capped fit");
});

test("a TP step's maximum hold reaches only that step of that range, and Base proves the same cells", () => {
  for (const [key, tag] of RANGES) for (const holdAuto of [false, true]) {
    const range = { ...(DEFAULT_SETTINGS.grid[key] as object as { tp: number[] }), slOfTp: [1], slAuto: undefined, trailOfTp: [0, .5], ownBase: true, baseBest: true,
      holdAuto, ...(holdAuto ? { holdCandidatesMin: [30, 120, 240] } : { maxHoldMin: undefined }) };
    const grid = { ...DEFAULT_SETTINGS.grid, baseCells: true, baseTrailCells: true, [key]: range } as CoreSettings["grid"];
    const before = protectGrid(15, grid, cost).filter(p => p.tag === tag && !p.trailOnly);
    const step = stepIndexOf(before[0].tp * 100);
    const capped = { ...grid, [key]: { ...range, maxHoldByStep: { [step]: 120 } } } as CoreSettings["grid"];
    checkSettings({ grid: capped });
    const all = protectGrid(15, capped, cost), after = all.filter(p => p.tag === tag && !p.trailOnly);
    const on = after.filter(p => stepIndexOf(p.tp * 100) === step), off = after.filter(p => stepIndexOf(p.tp * 100) !== step);
    assert.deepEqual([...new Set(on.map(p => p.maxHoldMin))].sort((a, b) => a! - b!), holdAuto ? [30, 120] : [120], key);
    assert.deepEqual(off, before.filter(p => stepIndexOf(p.tp * 100) !== step), `${key}: the other steps are unchanged`);
    assert.deepEqual(all.filter(p => p.tag !== tag), protectGrid(15, grid, cost).filter(p => p.tag !== tag), `${key}: the other ranges are unchanged`);
    assert.equal(gridVariants(capped, cost), all.length);
    const proven = new Set(baseRangeProtects(capped, cost).map(p => protectCellKey(p)));
    const missing = after.filter(p => !proven.has(protectCellKey(p)));
    assert.deepEqual(missing.map(protectCellKey), [], `${key} auto=${holdAuto}: every built cell has its own Base cell`);
  }
});

test("Trailing and Normal of one range hold independently, and Base proves each at its own hold", () => {
  const own = { trailMaxHoldMin: 45, trailMaxHoldByStep: {} as Record<string, number> };
  for (const [key, tag] of RANGES) for (const holdAuto of [false, true]) {
    const range = { ...(DEFAULT_SETTINGS.grid[key] as object as { tp: number[] }), slOfTp: [1], slAuto: undefined, trailOfTp: [0, .5], ownBase: true, baseBest: true,
      holdAuto, maxHoldMin: 240, ...(holdAuto ? { holdCandidatesMin: [30, 60, 240] } : {}) };
    const grid = { ...DEFAULT_SETTINGS.grid, baseCells: true, baseTrailCells: true, trailingOnly: true, [key]: range } as CoreSettings["grid"];
    const cells = (g: CoreSettings["grid"]) => protectGrid(15, g, cost).filter(p => p.tag === tag);
    const before = cells(grid), step = stepIndexOf(before[0].tp * 100);
    const split = { ...grid, [key]: { ...range, ...own, trailMaxHoldByStep: { [step]: 20 } } } as CoreSettings["grid"], after = cells(split);
    checkSettings({ grid: split });
    assert.deepEqual(after.filter(p => p.trail === 0), before.filter(p => p.trail === 0), `${key}: Normal is unchanged`);
    const trailed = after.filter(p => p.trail > 0 && !p.trailOnly);
    assert.deepEqual([...new Set(trailed.filter(p => stepIndexOf(p.tp * 100) === step).map(p => p.maxHoldMin))], [20], key);
    assert.deepEqual([...new Set(trailed.filter(p => stepIndexOf(p.tp * 100) !== step).map(p => p.maxHoldMin))], [holdAuto ? 30 : 45], key);
    assert.ok(after.some(p => p.trailOnly) && after.filter(p => p.trailOnly).every(p => p.maxHoldMin! <= 45), `${key}: Trailing-only follows Trailing`);
    const proven = new Set(baseRangeProtects(split, cost).map(protectCellKey));
    assert.deepEqual(after.filter(p => !p.trailOnly && !proven.has(protectCellKey(p))).map(protectCellKey), []);
    const priced = cells({ ...split, trailingOnly: false, priceDistances: { enabled: true, ranges: [tag], stopPcts: [1], trailPcts: [1], trailingBasis: "peak" } });
    assert.deepEqual(new Set(priced.filter(p => p.trail > 0).map(p => p.maxHoldMin)), new Set(trailed.map(p => p.maxHoldMin)));
    assert.deepEqual(new Set(priced.filter(p => p.trail === 0).map(p => p.maxHoldMin)), new Set(before.map(p => p.maxHoldMin)));
  }
  const wide = protectGrid(15, { ...DEFAULT_SETTINGS.grid, tp: [.018, .035], ...own }, cost).filter(p => !p.tag);
  assert.ok(wide.every(p => p.trail > 0 ? p.maxHoldMin === 45 : p.maxHoldMin === undefined) && wide.some(p => p.trail > 0));
  const low = lowRangeGridProtects({ ...DEFAULT_SETTINGS.grid.lowRange!, enabled: true, holdAuto: false, maxHoldMin: 30, trailMaxHoldMin: 9 }, cost);
  assert.ok(low.some(p => p.trail > 0) && low.every(p => p.maxHoldMin === (p.trail > 0 ? 9 : 30)));
  const sig = signalProtects(signalSettings({ ...DEFAULT_SETTINGS.signals, exits: "pct", ...own }));
  assert.ok(sig.filter(p => !p.trailOnly).every(p => p.maxHoldMin === (p.trail > 0 ? 45 : undefined)));
});

test("Wide, Low-Range, Signals, DCA and Axis each keep their own hold", () => {
  const wide = protectGrid(15, { ...DEFAULT_SETTINGS.grid, tp: [.018, .035], holdH: [16, 24], maxHoldByStep: { "18": 90 } }, cost).filter(p => !p.tag && !p.trailOnly);
  assert.deepEqual([...new Set(wide.filter(p => p.tp === .018).map(p => `${p.hold}/${p.maxHoldMin}`))], ["6/90"]);
  assert.deepEqual([...new Set(wide.filter(p => p.tp === .035).map(p => `${p.hold}/${p.maxHoldMin}`))], ["64/undefined", "96/undefined"]);

  const low = { ...DEFAULT_SETTINGS.grid.lowRange!, enabled: true }, lowBefore = lowRangeGridProtects(low, cost);
  const step = stepIndexOf(lowBefore[0].tp * 100), lowAfter = lowRangeGridProtects({ ...low, maxHoldByStep: { [step]: 7 } }, cost);
  assert.ok(lowAfter.filter(p => stepIndexOf(p.tp * 100) === step).every(p => p.maxHoldMin! <= 7));
  assert.deepEqual(lowAfter.filter(p => stepIndexOf(p.tp * 100) !== step), lowBefore.filter(p => stepIndexOf(p.tp * 100) !== step));

  const sig = signalSettings({ ...DEFAULT_SETTINGS.signals, exits: "pct" }), sigTp = sig.normal.tp[0], sigStep = stepIndexOf(sigTp * 100);
  const signals = signalProtects({ ...sig, maxHoldByStep: { [sigStep]: 60 } });
  assert.ok(signals.some(p => p.maxHoldMin === 60) && signals.filter(p => !p.trailOnly).every(p => (p.maxHoldMin === 60) === (stepIndexOf(p.tp * 100) === sigStep)));

  const plain = dcaProtectGrid(15, DEFAULT_DCA), dca = dcaProtectGrid(15, { ...DEFAULT_DCA, maxHoldMin: 120, maxHoldByStep: { [stepIndexOf(plain[0].tp * 100)]: 45 } });
  assert.deepEqual(dca.map(p => p.maxHoldMin), [45, ...plain.slice(1).map(() => 120)]);
  assert.deepEqual(axisLadderProtects(DEFAULT_AXIS, dca), plain, "Axis never inherits DCA's limit");
  assert.ok(axisLadderProtects({ ...DEFAULT_AXIS, maxHoldMin: 75 }, dca).every(p => p.maxHoldMin === 75 && p.hold === 5));
  assert.equal(axisLadderProtects(DEFAULT_AXIS, plain), plain);
  assert.equal(dcaProtectGrid(15, { ...DEFAULT_DCA, maxHoldMin: 0 })[0].maxHoldMin, undefined, "0 = the shared ladder hold");
});

test("a wall-clock limit replaces only the hold: a Wide cell's distances still scale with its lane", () => {
  const p: Protect = { tp: .018, sl: .02, trail: .01, trailStep: 1, hold: 64 };
  for (const ind of ["ema-9-21@m1", "ema-9-21@m5", "ema-9-21@m30", "ema-9-21"]) {
    const { hold: _h, ...free } = laneProtect(p, ind), { hold, maxHoldMin, ...capped } = laneProtect({ ...p, hold: 6, maxHoldMin: 90 }, ind);
    assert.deepEqual(capped, free, ind); assert.equal(maxHoldMin, 90);
    assert.equal(hold, Math.floor(90 / Number(/@m(\d+)/.exec(ind)?.[1] ?? 15)));
  }
});

test("rangeAtStep returns the range itself without an own limit", () => {
  const r = { tp: [.01], slOfTp: [1], trailOfTp: [0], maxHoldMin: 60, maxHoldByStep: { "12": 30 } };
  assert.equal(rangeAtStep(r, .01), r); assert.equal(rangeAtStep(r, .012).maxHoldMin, 30);
  assert.equal(rangeAtStep(undefined, .012), undefined);
});

test("the reach gate counts a minute limit as its exact time", () => {
  const b = barsFromCandles("AAA-USDT", 30, Array.from({ length: 80 }, (_, i) => ({ t: i * 30 * M, o: 100, h: 100.5, l: 99.5, c: 100, v: 1 })));
  const k = new SeriesCache(b), sig = Int8Array.from({ length: 80 }, (_, i) => (i > 40 ? 1 : 0)), n = (x: Int8Array) => x.filter(v => v !== 0).length;
  // ATR 1 %: half a bar reaches 0.707 %, one bar 1 %
  assert.equal(n(reachEntries(sig, b, k, .008, .5, 1)), 0);
  assert.equal(n(reachEntries(sig, b, k, .008, 1, 1)), 39);
});

function market(minutes: boolean) {
  const candles: Candle[] = [];
  let px = 100, seed = 7;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let i = 0; i < 60 * 24 * 4; i++) {
    const o = px; px *= 1 + (rnd() - .5) * .0016 + Math.sin(i / 170) * .00012;
    candles.push({ t: Date.UTC(2026, 9, 1) + i * M, o, h: Math.max(o, px) * 1.0003, l: Math.min(o, px) * .9997, c: px, v: 100 });
  }
  const lane = (tf: number) => barsFromCandles("T-USDT", tf, resample(candles, 1, tf));
  return makeUniverse([...(minutes ? [barsFromCandles("T-USDT", 1, candles)] : []), lane(5), lane(15)]);
}

test("every strategy type closes by its own limit in the executed tapes, with minute prices and without", () => {
  const cells: Protect[] = [
    ...[["mc", 20], ["mn", 35], ["sh", 50], ["gn", 65], ["lg", 80]].flatMap(([tag, m]) =>
      [0, .004].map(trail => ({ tp: .05, sl: .05, trail, ...(trail ? { trailStep: 1 } : {}), hold: Math.floor(+m / 15), tag: tag as Protect["tag"], maxHoldMin: +m }))),
    { tp: .05, sl: .05, trail: 0, hold: 6, maxHoldMin: 95 },
  ];
  const dca = dcaProtectGrid(15, { ...DEFAULT_DCA, tp: [.05, .06], maxHoldMin: 110, maxHoldByStep: { "60": 40 } });
  const axis = { ...DEFAULT_AXIS, modes: ["revert", "desk"] as Array<"revert" | "desk">, ranges: ["atr" as const], levelsSet: [2], minDisp: 0, slAtr: 2, tpRatio: 3, maxHoldMin: 70 };
  for (const minutes of [true, false]) {
    const seen = new Map<string, number>(), u = market(minutes);
    for (const pair of ["follow|ema-9-21@m5", "revert|rsi-mom-14-20@m5"]) for (const tape of buildTapes(u, cells, cost,
      { protects: dca, dca: { ...DEFAULT_DCA, maxHoldMin: 110, activeMaxHoldMin: 55 }, axis }, new Set([pair]), null, null, { minSl: 0, minTrail: 0, microOwnInds: false })) {
      const cap = tape.protect.maxHoldMin!;
      const want = tape.kind === "axis" ? 70 : tape.kind === "dca-active" ? 55 : tape.kind === "dca" ? (tape.id.includes("|hm40") ? 40 : 110) : cap;
      assert.equal(cap, want, tape.id);
      for (let i = 0; i < tape.n; i++) {
        const t = tradeAt(tape, i), ms = t.exitT - t.entryT;
        assert.ok(ms <= cap * M, `${tape.id}: ${ms / M} min > ${cap}`);
        if (t.reason === "time") { const k = `${tape.kind}|${cap}`; seen.set(k, Math.max(seen.get(k) ?? 0, ms / M)); }
      }
    }
    for (const k of ["normal|20", "normal|35", "normal|50", "normal|65", "normal|80", "normal|95", "dca|40", "dca|110", "dca-active|55", "axis|70"]) {
      const cap = Number(k.split("|")[1]);
      assert.ok(seen.has(k), `${k} closes by time (minute prices: ${minutes}); saw ${[...seen.keys()]}`);
      assert.ok(seen.get(k)! > cap - (minutes ? 2 : 15), `${k} uses its own limit, not a sibling's: ${seen.get(k)}`);
    }
  }
});

test("settings are validated, merged, saved and restored; unset keys leave the defaults as they were", () => {
  const bad: unknown[] = [{ gates: { typeMinPf: { swing: 1.2 } } }, { gates: { typeMinPf: { dca: 1 } } }, { gates: { stepPf: { byRange: { swing: {} } } } },
    { gates: { stepPf: { byRange: { short: { "8": 1 } } } } }, { dca: { ...DEFAULT_DCA, maxHoldMin: 1.5 } }, { axis: { ...DEFAULT_AXIS, maxHoldMin: 1441 } },
    { dca: { ...DEFAULT_DCA, maxHoldByStep: { "0": 5 } } }, { grid: { ...DEFAULT_SETTINGS.grid, trailMaxHoldMin: 1.5 } }, { grid: { ...DEFAULT_SETTINGS.grid, maxHoldByStep: { "8": 0 } } },
    { grid: { ...DEFAULT_SETTINGS.grid, trailOnlyMaxHoldMin: -1 } }, { dca: { ...DEFAULT_DCA, activeMaxHoldByStep: { "8": 1.5 } } }, { axis: { ...DEFAULT_AXIS, maxHoldByRange: { swing: 5 } } },
    { axis: { ...DEFAULT_AXIS, maxHoldByStep: { "8": 0 } } }, { gates: { stepPf: { byType: { block: { "8": 1.2 } } } } }, { exitStrategy: { ...DEFAULT_SETTINGS.exitStrategy, maxHoldByStep: { "8": 2000 } } }];
  for (const patch of bad) assert.throws(() => checkSettings(patch as never), JSON.stringify(patch).slice(0, 80));
  const db = new CoreDb(":memory:"), open = () => { const rt = new CoreRuntime(db, undefined, { market: "synthetic", priceStream: null }); rt.stop(); return rt; };
  const patch = { gates: { typeMinPf: { dca: 1.15, axis: 1.6 }, stepPf: { byRange: { short: { "12": 1.4 } } } }, dca: { maxHoldMin: 120, maxHoldByStep: { "8": 45 } },
    axis: { maxHoldMin: 90 }, signals: { maxHoldByStep: { "10": 60 } }, grid: { maxHoldByStep: { "18": 240 },
      short: { ...DEFAULT_SETTINGS.grid.short as object, maxHoldByStep: { "14": 60 } }, lowRange: { maxHoldByStep: { "6": 15 } } } };
  const check = (s: CoreSettings) => {
    assert.deepEqual(s.gates.typeMinPf, patch.gates.typeMinPf); assert.deepEqual(s.gates.stepPf!.byRange, patch.gates.stepPf.byRange);
    assert.equal(s.gates.stepPf!.autoPfRatio, DEFAULT_SETTINGS.gates.stepPf!.autoPfRatio);
    assert.equal(s.dca.maxHoldMin, 120); assert.deepEqual(s.dca.maxHoldByStep, { "8": 45 }); assert.equal(s.axis!.maxHoldMin, 90);
    assert.deepEqual(s.signals.maxHoldByStep, { "10": 60 }); assert.deepEqual(s.grid.maxHoldByStep, { "18": 240 });
    assert.deepEqual((s.grid.short as { maxHoldByStep: unknown }).maxHoldByStep, { "14": 60 }); assert.deepEqual(s.grid.lowRange!.maxHoldByStep, { "6": 15 });
    assert.equal(s.grid.lowRange!.maxHoldMin, DEFAULT_SETTINGS.grid.lowRange!.maxHoldMin);
  };
  try {
    const rt = open(); try { rt.updateSettings(patch as never); check(rt.settings); } finally { rt.dispose(); }
    const again = open(); try { check(again.settings); } finally { again.dispose(); }
  } finally { db.db.close(); }
});

test("steps lie on the 0.05 % grid: a half step has its own PF floor and hold, and its neighbours keep theirs", () => {
  assert.deepEqual([.1, .15, .2, .8, .85, 1.2].map(stepIndexOf), [1, 1.5, 2, 8, 8.5, 12]);
  const gates = { minPf: 1.05, rangeMinPf: {}, typeMinPf: {}, stepPf: { ...stepPf, mode: "manual" as const, byStep: {},
    byRange: { short: { "8.5": 1.7 } }, byType: { dca: { "8.5": 1.6 } } } };
  assert.deepEqual([.8, .85, .9].map(tp => minPfOf(gates, "sh", undefined, tp)), [1.1, 1.7, 1.1]);
  assert.deepEqual([.8, .85, .9].map(tp => typedMinPfOf(gates, "dca", undefined, undefined, tp)), [1.05, 1.6, 1.05]);
  const range = { maxHoldMin: 60, maxHoldByStep: { "8.5": 20 } };
  assert.deepEqual([.008, .0085, .009].map(tp => rangeAtStep(range, tp).maxHoldMin), [60, 20, 60]);
  checkSettings({ dca: { ...DEFAULT_DCA, maxHoldByStep: { "8.5": 20 } } });
  for (const key of ["0", "0.4", "8.3", "200.5", " "])
    assert.throws(() => checkSettings({ dca: { ...DEFAULT_DCA, maxHoldByStep: { [key]: 20 } } }), /step/, key);
});

test("Micro's lower Base floor keeps the exact step values of its own range and of no other", () => {
  const at = (byRange: Record<string, Record<string, number>>, tp = .2) =>
    baseMinPfOf({ minPf: 1.25, baseMicroMinPf: .9, rangeMinPf: { micro: 1.3 }, stepPf: { ...stepPf, byRange } }, "mc", "mc-brk-5@m5", tp);
  assert.equal(at({}), .9);
  assert.equal(at({ micro: { "2": 1.2 } }), 1.2);
  assert.equal(at({ micro: { "2": 1.2 } }, .15), .9);
  assert.equal(at({ minimal: { "2": 1.8 } }), .9);
});

test("a Micro cell keeps its configured net target beside the hold of its own price step", () => {
  const micro = DEFAULT_SETTINGS.grid.micro as Exclude<CoreSettings["grid"]["micro"], false | undefined>;
  const cells = (own: object) => protectGrid(5, { ...DEFAULT_SETTINGS.grid, micro: { ...micro, holdAuto: false, maxHoldMin: 60, ...own } }, cost)
    .filter(p => p.tag === "mc" && !p.trailOnly);
  const plain = cells({}), step = stepIndexOf(plain[0].tp * 100), capped = cells({ maxHoldByStep: { [step]: 25 } });
  assert.ok(plain.length && plain.every(p => p.stepTargetPct !== undefined));
  assert.deepEqual(capped.map(p => [p.tp, p.sl, p.trail, p.stepTargetPct]), plain.map(p => [p.tp, p.sl, p.trail, p.stepTargetPct]));
  assert.ok(capped.every(p => p.maxHoldMin === (stepIndexOf(p.tp * 100) === step ? 25 : 60)));
  assert.ok(new Set(capped.map(p => p.maxHoldMin)).size === 2);
});
