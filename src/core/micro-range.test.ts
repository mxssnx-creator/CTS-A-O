// The Micro range: direct market-price targets, absolute stop steps, cost-aware floors, Base discovery and stage PF floors.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_PROTECT, DEFAULT_SETTINGS, type CoreSettings } from "./config.ts";
import { EVAL_MIN_SL, forEachMicro, MICRO_RANGE, MINIMAL_RANGE, MICRO_STOP_STEPS, MICRO_TP, microPriceTp, rangeMinTfOf, rangeTpLabel, baseMinPfOf, minPfOf } from "./minimal-coord.ts";
import {
  basePassTags,
  baseRangeProtects,
  allCombos,
  makeUniverse,
  rangeAppliesTo,
  rangeBaseStats,
  rangeCellPass,
  runCombo,
  protectCellKey,
  passesBase,
} from "./pipeline/pipeline.ts";
import { buildTapes, protectGrid } from "./sim/walkforward.ts";
import { checkSettings } from "./settings-check.ts";
import { baseFocus } from "./server/runtime.server.ts";
import { microSpecs } from "./indications/micro.ts";
import type { Bars } from "./domain/types.ts";

// This file checks the TP Cartesian ladder; independent no-TP cells are exercised by
// strategy-sets-independent, ranges and the full processing/book coverage fixtures.
const grid = (micro: object = {}) => ({ ...DEFAULT_SETTINGS.grid, trailingOnly: false, holdH: [16], micro: { ...MICRO_RANGE, ...micro } });

test("Micro defaults are market-price targets and absolute stop steps", () => {
  assert.deepEqual([...MICRO_TP], [0.001, 0.0015, 0.002, 0.0025, 0.003, 0.0035, 0.004, 0.0045, 0.005, 0.0055, 0.006]);
  assert.deepEqual([...MICRO_STOP_STEPS], [0.002, 0.003, 0.004, 0.005, 0.006, 0.007, 0.008, 0.009, 0.01, 0.011, 0.012, 0.013, 0.014]);
  assert.deepEqual([...MICRO_RANGE.trailOfTp], [0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6]);
  assert.equal(MICRO_RANGE.tpNetOfCost, false);
  assert.equal(MICRO_RANGE.maxSlRatio, 4);
  assert.equal(microPriceTp(0.001, MICRO_RANGE, 0.0025), 0.001);
  assert.equal(microPriceTp(0.003, { ...MICRO_RANGE, tpNetOfCost: true }, 0.002), 0.005);
  assert.equal(rangeTpLabel(0.003, "mc", 0.002), "0.30 % (net 0.10 %)");
  assert.equal(rangeTpLabel(0.012, "mn", 0.002), "1.20 %");
});

test("Micro grid emits each target with absolute stops, cost floor and an explicit four-to-one SL cap", () => {
  const tps: number[] = [];
  forEachMicro(grid(), (tp, _k, tr) => { if (tr === 0) tps.push(tp); }, 0.002);
  assert.deepEqual([...new Set(tps)], [...MICRO_TP]);
  const cells = protectGrid(15, grid(), 0.002).filter((p) => p.tag === "mc");
  assert.ok(cells.length > 0);
  assert.equal(new Set(cells.map(protectCellKey)).size, cells.length, "each distinct cell has one config identity");
  assert.equal(Math.min(...cells.map((p) => p.sl)), 0.003, "the cost-aware 0.1% net stop floor applies");
  assert.equal(Math.min(...cells.map((p) => p.tp)), 0.001, "Micro TP is market-price distance, with no cost added");
  assert.ok(cells.every((p) => p.sl <= p.tp * 4 + 1e-12), "no stop exceeds its configured maximum ratio");
  assert.ok(cells.every((p) => p.riskCaps?.sl === +(Math.floor(p.tp * 4 * 1e6) / 1e6).toFixed(6)));
  assert.ok(cells.some((p) => p.tp === 0.001 && p.sl === 0.003), "first target keeps the cost floor within the ratio cap");
  assert.ok(cells.some((p) => p.tp === 0.006 && p.sl === 0.014), "widest target can use every configured stop step");
  const dear = protectGrid(15, grid(), 0.003).filter((p) => p.tag === "mc");
  assert.equal(Math.min(...dear.map((p) => p.sl)), 0.004, "the stop floor follows higher modeled costs");
  assert.deepEqual([...new Set(dear.map((p) => p.tp))], [...MICRO_TP], "cost changes do not move direct market-price targets");
  const twoHolds = protectGrid(15, { ...grid(), holdH: [16, 24] }, 0.002).filter((p) => p.tag === "mc");
  assert.equal(twoHolds.length, cells.length * 2, "each configured hold remains an independent cell");
});

test("Micro Base cells use the actual absolute stop grid and the same maximum ratio", () => {
  const ps = baseRangeProtects({ ...grid({ tp: [0.003], baseBest: false }), baseBest: false }, 0.002).filter((p) => p.tag === "mc");
  assert.equal(ps.length, 1);
  assert.equal(ps[0].tp, 0.003);
  assert.equal(ps[0].sl, 0.008, "the middle absolute stop step is tested at the single TP");
  assert.ok(ps[0].sl <= ps[0].tp * 4);
  const complete = baseRangeProtects(grid(), 0.002).filter((p) => p.tag === "mc");
  assert.ok(complete.length > 0);
  assert.ok(complete.every((p) => p.sl <= p.tp * 4 + 1e-12));
  const gridKeys = new Set(protectGrid(15, grid(), 0.002).filter((p) => p.tag === "mc").map(protectCellKey));
  assert.ok(complete.every((p) => gridKeys.has(protectCellKey(p))), "Base never evaluates a stop absent from the executable grid");
});

test("only Micro TP .1–.3% gets the .90 Base discovery floor; later stages and other targets stay profitable", () => {
  const gates = { minPf: 1.05, rangeMinPf: { micro: 0.9 }, stepPf: { enabled: true, ratio: 0.2, max: 2, mode: "auto" as const } };
  assert.equal(baseMinPfOf(gates, "mc", "rsi-mom-14-20@m1", 0.1), 0.9);
  assert.equal(baseMinPfOf(gates, "mc", "rsi-mom-14-20@m1", 0.3), 0.9);
  assert.ok(baseMinPfOf(gates, "mc", "rsi-mom-14-20@m1", 0.31) >= 1.05);
  assert.ok(baseMinPfOf(gates, "mc", "sig-ema-cross-s@m1", 0.1) >= 1.05);
  assert.equal(minPfOf(gates, "mc", "rsi-mom-14-20@m1", 0.1), 1.05);
  assert.ok(baseMinPfOf({ ...gates, rangeMinPf: { micro: 1.2 } }, "mc", "rsi-mom-14-20@m1", 0.1) >= 1.2);
});

test("Base alone can retain a sub-neutral .1–.3% Micro sample; signals, wider targets and later stages cannot", () => {
  const configId = "follow|rsi-mom-14-20@m1|tp0.001|sl0.003|tr0|h16|mc";
  const gates = { minPf: 0.9, minTrades: 30, baseLastN: 0, maxDdr: 10 };
  const bootstrap = { n: 30, pf: 0.95, net: -0.5, mdd: 1, rangeTag: "mc", configId, stepPct: 0.1 };
  assert.equal(passesBase(bootstrap, gates), true, "the Micro Base cell is passed into continuation despite PF below 1");
  assert.equal(passesBase({ ...bootstrap, stepPct: 0.31 }, gates), false, "the wider Micro cell still needs positive net");
  assert.equal(passesBase({ ...bootstrap, configId: configId.replace("rsi-mom-14-20", "sig-rsi-mom-14-20") }, gates), false,
    "Signal evaluation never inherits the engine Micro bootstrap");
  const downstream = { ...gates, minPf: minPfOf({ minPf: 0.9, rangeMinPf: { micro: 0.9 } }, "mc") };
  assert.ok(downstream.minPf >= 1.05, "Main and later stage minimum PF stays above 1");
  assert.equal(passesBase({ ...bootstrap, pf: 1.04, net: 0.1 }, downstream), false,
    "downstream screens do not reuse Base's below-neutral permission");
});

test("bounded Micro keeps its measured floor; complete processing uses every selected lane", () => {
  assert.equal(rangeMinTfOf(grid()).mc, 5);
  assert.equal(rangeMinTfOf(grid({ minTf: 0 })).mc, undefined);
  const o = { enabled: () => true, minTf: rangeMinTfOf(grid()), microOwnInds: true };
  assert.equal(rangeAppliesTo("mc-turn-10@m1", "mc", o), false);
  assert.equal(rangeAppliesTo("mc-turn-10@m5", "mc", o), true);
  assert.equal(rangeAppliesTo("mc-turn-10@m30", "", o), false, "a Micro indication never trades Wide");
  const s = {
    ...DEFAULT_SETTINGS,
    tfs: [1, 5, 15, 30],
    grid: { ...DEFAULT_SETTINGS.grid, micro: { ...MICRO_RANGE, ownInds: true } },
  } as CoreSettings;
  const f = baseFocus(s);
  const mc = f.filter((x) => x.startsWith("follow|mc-"));
  assert.equal(mc.length, microSpecs().length * 5, "bounded Micro uses its measured 5m, 15m and 30m lanes");
  assert.ok(!mc.some((x) => x.endsWith("@m1") || x.endsWith("@m1c")));
  const exhaustiveGrid = { ...s.grid, completeProcessing: true };
  assert.deepEqual(rangeMinTfOf(exhaustiveGrid), {});
  assert.equal(rangeAppliesTo("mc-turn-10@m1", "mc", { enabled: () => true, minTf: rangeMinTfOf(exhaustiveGrid), microOwnInds: true }), true);
  const exhaustiveFocus = baseFocus({ ...s, grid: exhaustiveGrid } as CoreSettings);
  const exhaustiveMicro = allCombos(exhaustiveFocus, [], s.tfs).filter((x) => x.bot === "follow" && x.ind.startsWith("mc-"));
  assert.equal(exhaustiveMicro.length, microSpecs().length * 7);
  assert.ok(exhaustiveMicro.some((x) => x.ind.endsWith("@m1")) && exhaustiveMicro.some((x) => x.ind.endsWith("@m1c")));
  assert.ok(mc.includes("follow|mc-turn-10@m5") && mc.includes("follow|mc-turn-10@m15c"));
  // every lane again with minTf 0
  const all = baseFocus({ ...s, grid: { ...s.grid, micro: { ...MICRO_RANGE, minTf: 0 } } } as CoreSettings);
  assert.equal(all.filter((x) => x.startsWith("follow|mc-")).length, microSpecs().length);
});

test("settings check: absolute Micro stops, optional net-target mode and cost-aware floor validate", () => {
  const g = (micro: object) => ({ grid: { ...DEFAULT_SETTINGS.grid, micro: { ...MICRO_RANGE, ...micro } } }) as never;
  checkSettings(g({}));
  checkSettings(g({ tpNetOfCost: false, minTf: 15 }));
  checkSettings(g({ slSteps: MICRO_STOP_STEPS, maxSlRatio: 4 }));
  assert.throws(() => checkSettings(g({ slSteps: [0.001, 0.002] })), /market-price SL steps/);
  assert.throws(() => checkSettings(g({ tpNetOfCost: "yes" })), /tpNetOfCost/);
  checkSettings(g({ minSlNet: 0.003 }));
  assert.throws(() => checkSettings(g({ minSlNet: 0.2 })), /min SL net/);
  assert.throws(
    () => checkSettings({ grid: { ...DEFAULT_SETTINGS.grid, short: { ...DEFAULT_SETTINGS.grid.short, minSlNet: 0.002 } } } as never),
    /only the Micro range/,
  );
  assert.throws(() => checkSettings(g({ slOfTp: Array.from({ length: 25 }, (_, i) => 0.5 + i * 0.15) })), /SL×TP/);
  assert.throws(() => checkSettings(g({ minTf: 500 })), /shortest lane/);
});

/**
 * 5m bars with a planted micro edge: every 24 bars three falling closes (RSI(2) < 5) and then a rebound of ≈ +1.2 %
 * in small steps, so a long taken at the next open reaches a 0.45 % price target long before a 0.9 % stop.
 */
function planted(sym: string, n: number, t0: number): Bars {
  const b: Bars = {
    sym,
    tfMin: 5,
    n,
    t: new Float64Array(n),
    o: new Float64Array(n),
    h: new Float64Array(n),
    l: new Float64Array(n),
    c: new Float64Array(n),
    v: new Float64Array(n).fill(1000),
  };
  let p = 100;
  for (let i = 0; i < n; i++) {
    const k = i % 24;
    const ret = k >= 16 && k <= 18 ? -0.0025 : k >= 19 ? (k % 2 ? 0.003 : -0.0002) : k % 2 ? 0.0002 : -0.0002;
    const o = p;
    p = o * (1 + ret);
    b.t[i] = t0 + i * 300_000;
    b.o[i] = o;
    b.c[i] = p;
    b.h[i] = Math.max(o, p) * 1.0003;
    b.l[i] = Math.min(o, p) * 0.9997;
  }
  return b;
}

test("regression: a planted micro edge passes Base at Micro's own cell and builds Micro sets", () => {
  const t0 = Date.UTC(2026, 8, 1);
  const u = makeUniverse([planted("A-USDT", 3000, t0), planted("B-USDT", 3000, t0 + 7 * 300_000)]);
  const g = grid({ ownInds: true });
  const cost = 0.002;
  const ind = "mc-rsi2-5@m5";
  const r = runCombo(u, "follow", ind, DEFAULT_PROTECT, cost, 1, null, false, 40)!;
  const gates0 = { ...DEFAULT_SETTINGS.gates, positionWindows:null, minPf: 1.05 };
  const tps: Record<string, number[]> = {};
  const ranges = rangeBaseStats(
    u,
    "follow",
    ind,
    baseRangeProtects(g, cost),
    cost,
    null,
    rangeMinTfOf(g),
    true,
    rangeCellPass(gates0),
    5,
    tps,
    undefined,
    undefined,
    40,
    gates0.baseRangeLastN,
  )!;
  assert.ok(ranges.mc, "judged at Micro's own cell");
  // the targets whose cells passed: the tape stage builds only these (pairTps)
  assert.ok(tps.mc?.length, `passing Micro targets ${JSON.stringify(tps)}`);
  const allTps = [...new Set(baseRangeProtects(g, cost).filter((p) => p.tag === "mc").map((p) => p.tp))];
  assert.ok(tps.mc.every((x) => allTps.includes(x)), "a passing target is one Base tried");
  const built = buildTapes(u, protectGrid(15, g, cost), cost, undefined, new Set([`follow|${ind}`]), null, undefined, {
    minSl: 0,
    minTrail: 0,
    microOwnInds: true,
    pairTags: { [`follow|${ind}`]: ["mc"] },
    pairTps: { [`follow|${ind}`]: { mc: tps.mc } },
  });
  assert.ok(built.length > 0, "the validated targets build their cells");
  assert.deepEqual(
    [...new Set(built.map((t) => t.protect.tp))].filter((x) => !tps.mc.includes(x)),
    [],
    "no cell of a target Base did not validate",
  );
  // a cell paper holds (a seat or an open position) of a target Base did not validate is still built — its position
  // needs the tape — but held-only: it takes no new seat
  // (here: Base validates every target but the first)
  const kept = tps.mc.slice(1);
  const all = buildTapes(u, protectGrid(15, g, cost), cost, undefined, new Set([`follow|${ind}`]), null, undefined, {
    minSl: 0,
    minTrail: 0,
    microOwnInds: true,
  });
  const dropped = all.find((x) => x.protect.tag === "mc" && x.protect.tp === tps.mc[0]);
  assert.ok(dropped, "a Micro cell of the first target");
  const heldId = dropped.id;
  const withHeld = buildTapes(u, protectGrid(15, g, cost), cost, undefined, new Set([`follow|${ind}`]), null, undefined, {
    minSl: 0,
    minTrail: 0,
    microOwnInds: true,
    pairTags: { [`follow|${ind}`]: ["mc"] },
    pairTps: { [`follow|${ind}`]: { mc: kept } },
    heldIds: new Set([heldId]),
  });
  const heldTape = withHeld.find((x) => x.id === heldId);
  assert.ok(heldTape, "the held cell is built (its position needs the tape)");
  assert.equal(heldTape.heldOnly, true, "held, outside what Base passed: held-only");
  assert.ok(withHeld.some((x) => x.protect.tp === tps.mc[1]), "the validated targets build as before");
  assert.ok(withHeld.filter((x) => x.id !== heldId).every((x) => !x.heldOnly), "validated cells are not held-only");
  // the planted rebound exercises the absolute target grid and the cost-aware stop floor
  assert.ok(ranges.mc.n >= 50 && ranges.mc.pf >= 2 && ranges.mc.net > 0, JSON.stringify(ranges.mc));
  const gates = { ...DEFAULT_SETTINGS.gates, positionWindows:null, minPf: 1.05 };
  const o = { enabled: () => true, minTf: rangeMinTfOf(g), microOwnInds: true };
  const tags = basePassTags({ full: r.full, ranges }, gates, ["mc"]).filter((x) => rangeAppliesTo(ind, x, o));
  assert.deepEqual(tags, ["mc"], "passes Base for Micro only");
  const tapes = buildTapes(u, protectGrid(15, g, cost), cost, undefined, new Set([`follow|${ind}`]), null, undefined, {
    minSl: 0,
    minTrail: 0,
    microOwnInds: true,
    rangeMinTf: rangeMinTfOf(g),
  } as never);
  const mc = tapes.filter((x) => x.protect.tag === "mc");
  assert.equal(mc.length, tapes.length, "a Micro indication builds Micro sets only");
  assert.ok(mc.length > 0, "Base-qualified Micro configurations build tapes");
  assert.ok(mc.every((x) => x.protect.sl <= x.protect.tp * 4 + 1e-12), "every built stop respects the configured ratio");
  const base = mc.find((x) => x.protect.tp === tps.mc[0] && x.protect.trail === 0);
  assert.ok(base && base.n > 0, `the Base-qualified first target has a tape (${tps.mc[0]})`);
});

test("Micro owns its explicit stop floor while its net target filter stays independent", async () => {
  const { protectGrid } = await import("./sim/walkforward.ts");
  const { baseRangeProtects } = await import("./pipeline/pipeline.ts");
  const { DEFAULT_SETTINGS } = await import("./config.ts");
  const cost = 0.002;
  // without minSlNet the global floor is 0.5 %: at a 0.40 % price target no cell can have a stop inside its target
  const wide = { ...DEFAULT_SETTINGS.grid, micro: { ...MICRO_RANGE, minSlNet: undefined } } as never;
  const g1 = protectGrid(5, wide, cost).filter((p) => p.tag === "mc" && Math.abs(p.tp - 0.004) < 1e-9);
  assert.ok(g1.length > 0, "the 0.40 % target is built");
  assert.ok(
    g1.every((p) => p.sl >= EVAL_MIN_SL - 1e-12),
    "every stop is at or above the global floor",
  );
  // with the range's own floor at 0.25 % the ratio-1 cell is its target, so reward:risk can exceed 1
  // the range's own minimum stop (MICRO_RANGE.minSl) is the evaluation floor as well, so both come down together
  const own = {
    ...DEFAULT_SETTINGS.grid,
    micro: { ...MICRO_RANGE, minSlNet: undefined, minSl: 0.0025, minSlEval: 0.0025 },
  } as never;
  const g2 = protectGrid(5, own, cost).filter((p) => p.tag === "mc" && Math.abs(p.tp - 0.004) < 1e-9);
  assert.ok(
    g2.every((p) => p.sl >= 0.0025 - 1e-12) && g2.some((p) => p.sl < EVAL_MIN_SL),
    "the explicit Micro floor replaces the wider global floor",
  );
  assert.ok(Math.min(...g2.map((p) => p.sl)) >= 0.0025 - 1e-12, "never below the range's own floor");
  // the Base cells follow the same floor
  const b2 = baseRangeProtects(own, cost).filter((p) => p.tag === "mc");
  assert.ok(b2.length > 0 && Math.min(...b2.map((p) => p.sl)) >= 0.0025 - 1e-12);
  assert.ok(Math.min(...b2.map((p) => p.sl)) < EVAL_MIN_SL, "Base retains the same independent Micro floor");
  // minNetOfCost drops the net targets below a multiple of the round-trip cost
  const cut = { ...DEFAULT_SETTINGS.grid, trailingOnly: false, micro: { ...MICRO_RANGE, minNetOfCost: 1 } } as never;
  const tps = new Set(protectGrid(5, cut, cost).filter((p) => p.tag === "mc").map((p) => p.tp));
  assert.ok(!tps.has(0.001) && !tps.has(0.0015), "market-price targets below the configured cost floor are dropped");
  assert.ok(tps.has(0.002), "target equal to the configured cost is kept");
  // ... and Base drops the same targets: a target the tape stage never builds is never validated at Base
  const baseTps = new Set(baseRangeProtects(cut, cost).filter((p) => p.tag === "mc").map((p) => p.tp));
  assert.ok(!baseTps.has(0.001) && !baseTps.has(0.0015), "Base drops the same low market-price targets as the grid");
  assert.ok(baseTps.has(0.002), "Base keeps the first target at the configured cost floor");
  assert.deepEqual([...baseTps].sort((a, b) => a - b), [...tps].sort((a, b) => a - b), "Base targets = grid targets");
});

test("Minimal runs the Micro indications too (grid.minimal.microInds, default on); Micro keeps its own", async () => {
  const { microIndFits } = await import("./indications/micro.ts");
  const { microIndRule } = await import("./minimal-coord.ts");
  // the rule: a Micro indication takes Micro cells, and Minimal cells under "minimal"; any other indication never
  // takes a Micro cell
  assert.equal(microIndFits("minimal", "mn", true), true);
  assert.equal(microIndFits(true, "mn", true), false);
  assert.equal(microIndFits("minimal", "sh", true), false);
  assert.equal(microIndFits("minimal", "mc", true), true);
  assert.equal(microIndFits("minimal", "mc", false), false);
  assert.equal(microIndFits("minimal", "mn", false), true);
  assert.equal(microIndFits(false, "sh", true), false);
  assert.equal(microIndFits(false, "lr", true), true);
  assert.equal(microIndFits(false, "sh", false), true);
  // from the settings: default on; off per Minimal; Micro off or not on its own indications = no rule
  const grid = { ...DEFAULT_SETTINGS.grid, micro: { ...MICRO_RANGE }, minimal: MINIMAL_RANGE_OF() };
  assert.equal(microIndRule(grid), "minimal");
  assert.equal(microIndRule({ ...grid, minimal: { ...MINIMAL_RANGE_OF(), microInds: false } }), true);
  assert.equal(microIndRule({ ...grid, minimal: false }), true);
  assert.equal(microIndRule({ ...grid, micro: { ...MICRO_RANGE, ownInds: false } }), false);
  assert.equal(microIndRule({ ...grid, micro: false }), false);
  // the cells a Micro lane indication is computed on
  const applies = (rule: false | true | "minimal", tag: string) =>
    rangeAppliesTo("mc-rsi2-5@m5", tag, { enabled: () => true, microOwnInds: rule });
  assert.deepEqual(["mc", "mn", "sh", ""].filter((t) => applies("minimal", t)), ["mc", "mn"]);
  assert.deepEqual(["mc", "mn", "sh", ""].filter((t) => applies(true, t)), ["mc"]);
  // the lever is Minimal's alone
  assert.doesNotThrow(() => checkSettings({ ...DEFAULT_SETTINGS, grid: { ...DEFAULT_SETTINGS.grid, minimal: { ...MINIMAL_RANGE_OF(), microInds: false } } }));
  assert.throws(
    () => checkSettings({ ...DEFAULT_SETTINGS, grid: { ...DEFAULT_SETTINGS.grid, short: { ...MINIMAL_RANGE_OF(), microInds: true } as never } }),
    /only the Minimal range/,
  );
});

function MINIMAL_RANGE_OF() {
  return { ...MINIMAL_RANGE } as typeof MINIMAL_RANGE & { microInds?: boolean };
}

test("Base's trailed cell is a cell the grid builds and trades (stop, trail floor, trailStep, trailFree)", () => {
  const grid = {
    ...DEFAULT_SETTINGS.grid,
    micro: { ...MICRO_RANGE },
    minimal: { ...MINIMAL_RANGE },
    baseTrailCells: true,
    trailStep: 2,
    trailFree: true,
  };
  const base = baseRangeProtects(grid, DEFAULT_SETTINGS.cost).filter((p) => p.trail > 0);
  assert.ok(base.some((p) => p.tag === "mn") && base.some((p) => p.tag === "mc"), "trailed Base cells for Minimal and Micro");
  const key = (p: { tp: number; sl: number; trail: number; trailStep?: number; trailFree?: boolean; tag?: string }) =>
    `${p.tag}|${+p.tp.toFixed(6)}|${+p.sl.toFixed(4)}|${+p.trail.toFixed(4)}|${p.trailStep ?? 1}|${!!p.trailFree}`;
  const built = new Set(protectGrid(15, grid as never, DEFAULT_SETTINGS.cost).map(key));
  for (const p of base) assert.ok(built.has(key(p)), `Base cell ${key(p)} is not built by the grid`);
});

test("a Micro indication that passed only on its Minimal cells is a Minimal survivor in the session dump", async () => {
  const { basePass } = await import("./server/runtime.server.ts");
  const { basePairRows } = await import("./pipeline/pipeline.ts");
  // Micro on, Minimal's micro indications on (the default rule "minimal": a Micro indication takes Micro and Minimal
  // cells); the sets gates (PF ≥ 1, 12 closes, DDR ≤ 1)
  const s = { ...DEFAULT_SETTINGS, gates: { ...DEFAULT_SETTINGS.gates, positionWindows:null, baseRangeLastN: { micro: 40, minimal: 40 } },
    grid: { ...DEFAULT_SETTINGS.grid, micro: MICRO_RANGE } } as CoreSettings;
  const st = (pf: number, net: number) => ({ n: 20, pf, net, mdd: 1,
    baseLast: { requested: 40, n: 20, gp: pf, gl: 1, stop: 1 } });
  const s1 = [
    // fails at the default protect and on its Micro cell (PF 0.7), passes its Minimal cell (PF 1.4, net 3, DDR 1/3)
    { bot: "follow", ind: "mc-tpull-13@m15c", full: st(0.8, -1), ranges: { mn: st(1.4, 3), mc: st(0.7, -2) }, score: 2 },
    // passes on its Micro cell
    { bot: "follow", ind: "mc-tpull-8@m15", full: st(0.8, -1), ranges: { mc: st(1.3, 2) }, score: 1 },
    // passes nothing
    { bot: "follow", ind: "mc-tmom-3@m15", full: st(0.8, -1), ranges: { mn: st(0.9, -1), mc: st(0.9, -1) }, score: 0 },
    // a signal pair is not an engine pair
    { bot: "follow", ind: "sig-ema-cross-m@m15", full: st(2, 5), score: 3 },
  ] as never;
  assert.deepEqual(basePassTags(s1[0], { ...s.gates, minPf: 1, rangeMinPf: undefined }, ["mc", "mn"]), ["mn"]);
  const { pairTags } = basePass(s1, s);
  assert.deepEqual(basePairRows(s1, pairTags), [
    { pair: "follow|mc-tpull-13@m15c", n: 20, pf: 0.8, net: -1, passed: true, tags: ["mn"] },
    { pair: "follow|mc-tpull-8@m15", n: 20, pf: 0.8, net: -1, passed: true, tags: ["mc"] },
    { pair: "follow|mc-tmom-3@m15", n: 20, pf: 0.8, net: -1, passed: false, tags: [] },
  ]);
  // counted by tag: one Micro survivor and one Minimal survivor (by `passed` alone: two "Micro" survivors)
  const rows = basePairRows(s1, pairTags);
  assert.equal(rows.filter((x) => x.tags.includes("mc")).length, 1);
  assert.equal(rows.filter((x) => x.tags.includes("mn")).length, 1);
});
