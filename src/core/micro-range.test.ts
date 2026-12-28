import { indicationOffByDefault } from "./config.ts";
// The Micro range: net-of-cost targets (price target = net + settings.cost), every stop ratio 0.5–3.5×, its shortest
// lane, Base eligibility, and a regression that a planted micro edge passes Base and builds Micro sets.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_PROTECT, DEFAULT_SETTINGS, type CoreSettings } from "./config.ts";
import { EVAL_MIN_SL, forEachMicro, MICRO_RANGE, MICRO_SL_STEPS, MINIMAL_RANGE, MICRO_SL, MICRO_TP, microPriceTp, rangeMinTfOf, rangeTpLabel } from "./minimal-coord.ts";
import {
  basePassTags,
  baseRangeProtects,
  makeUniverse,
  MICRO_BASE_SL,
  microBaseSl,
  rangeAppliesTo,
  rangeBaseStats,
  rangeCellPass,
  runCombo,
  protectCellKey,
} from "./pipeline/pipeline.ts";
import { buildTapes, protectGrid } from "./sim/walkforward.ts";
import { checkSettings } from "./settings-check.ts";
import { baseFocus } from "./server/runtime.server.ts";
import { microSpecs, MICRO_LOW_TP_CANDIDATE_IDS } from "./indications/micro.ts";
import type { Bars } from "./domain/types.ts";

// This file checks the TP Cartesian ladder; independent no-TP cells are exercised by
// strategy-sets-independent, ranges and the full processing/book coverage fixtures.
const grid = (micro: object = {}) => ({ ...DEFAULT_SETTINGS.grid, trailingOnly: false, holdH: [16], micro: { ...MICRO_RANGE, ...micro } });

test("Micro uses 0.1–0.6% net TP steps and absolute SL candidates capped at 4× price TP", () => {
  assert.deepEqual([...MICRO_TP], [0.001, 0.0015, 0.002, 0.0025, 0.003, 0.0035, 0.004, 0.0045, 0.005, 0.0055, 0.006]);
  assert.deepEqual([...MICRO_SL_STEPS], [0.002, 0.003, 0.004, 0.005, 0.006, 0.007, 0.008, 0.009, 0.01, 0.011, 0.012, 0.013, 0.014]);
  assert.equal(MICRO_RANGE.maxSlRatio, 4);
  // Legacy ratio settings remain independently available for migrated user grids.
  assert.deepEqual([...MICRO_SL], [0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1, 1.1, 1.2]);
  // trailing shares 0.1 to 0.6 of the price target in steps of 0.1 (a quarter / half / three quarters before)
  assert.deepEqual([...MICRO_RANGE.trailOfTp], [0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6]);
  assert.equal(MICRO_RANGE.tpNetOfCost, true);
  assert.equal(microPriceTp(0.002, MICRO_RANGE, 0.002), 0.004);
  assert.equal(microPriceTp(0.006, MICRO_RANGE, 0.002), 0.008);
  // follows the cost setting, and unset means on
  assert.equal(microPriceTp(0.001, { ...MICRO_RANGE, tpNetOfCost: undefined }, 0.0025), 0.0035);
  // off: tp is the price target itself
  assert.equal(microPriceTp(0.003, { ...MICRO_RANGE, tpNetOfCost: false }, 0.002), 0.003);
  assert.equal(rangeTpLabel(0.003, "mc", 0.002), "0.30 % (net 0.10 %)");
  assert.equal(rangeTpLabel(0.012, "mn", 0.002), "1.20 %");
});

test("Micro cells: exact target × absolute stop × trailing combinations use the active floors and ratio cap", () => {
  const tps: number[] = [];
  forEachMicro(grid(), (tp, k, tr) => {
    if (tr === 0) tps.push(tp);
  }, 0.002); // This existing grid fixture pins its historical cost explicitly.
  assert.deepEqual([...new Set(tps)], MICRO_TP.map((tp) => +(tp + 0.002).toFixed(6)));
  const cells = protectGrid(15, grid(), 0.002).filter((p) => p.tag === "mc");
  // Cost and minimum-stop floors merge requested cells; distinct executable cells remain independent.
  assert.equal(cells.length, 842);
  assert.equal(new Set(cells.map(protectCellKey)).size, 842, "every distinct cell is its own config identity");
  assert.equal(Math.min(...cells.map((p) => p.sl)), 0.003, "no Micro cell below cost plus its minimum net stop");
  // the floor follows the cost: at 0.3 % it is 0.4 %
  const dearSl = protectGrid(15, grid(), 0.003).filter((p) => p.tag === "mc").map((p) => p.sl);
  assert.equal(Math.min(...dearSl), 0.004);
  assert.equal(Math.min(...cells.map((p) => p.tp)), 0.003, "the smallest net TP includes the cost in its price target");
  assert.ok(cells.some((p) => p.tp === 0.003 && p.trail === 0 && p.sl === 0.01), "0.1 % net TP can use its capped 1.0 % stop");
  assert.ok(Math.max(...cells.map((p) => p.sl / p.tp)) <= 4 + 1e-12, "no stop beyond 4× its exact TP");
  const t = cells.find((p) => p.tp === 0.008 && p.trail > 0 && p.sl === 0.008)!;
  assert.ok([0.001, 0.0016, 0.0024, 0.0032, 0.004, 0.0048].includes(t.trail), "trailing share of the price target, with the configured floor");
  assert.deepEqual([...new Set(cells.filter((p) => p.tp === 0.008).map((p) => p.trail))].sort((a, b) => a - b),
    [0, 0.001, 0.0016, 0.0024, 0.0032, 0.004, 0.0048]);
  // a higher cost moves only the minimum stop floor, not the configured TP distances
  const dear = protectGrid(15, grid(), 0.003).filter((p) => p.tag === "mc");
  assert.equal(Math.min(...dear.map((p) => p.tp)), 0.004);
  // The configured price targets are direct distances.
  const gross = protectGrid(15, grid({ tp: [0.003, 0.004], tpNetOfCost: false }), 0.002).filter((p) => p.tag === "mc");
  assert.deepEqual([...new Set(gross.map((p) => p.tp))], [0.003, 0.004]);
  // two holds: twice the distinct Micro cells
  assert.equal(protectGrid(15, { ...grid(), holdH: [16, 24] }, 0.002).filter((p) => p.tag === "mc").length, 1684);
});

test("Micro's representative Base cell uses the middle exact target and its middle absolute stop", () => {
  const ps = baseRangeProtects({ ...grid(), baseBest: false }, 0.002);
  const mc = ps.find((p) => p.tag === "mc")!;
  assert.equal(mc.tp, 0.0055);
  assert.equal(mc.sl, 0.008);
  assert.equal(baseRangeProtects({ ...grid(), baseBest: false }, 0.0025).find((p) => p.tag === "mc")!.tp, 0.006);
});

test("Micro best-cell Base evaluates every exact target × executable absolute stop", () => {
  // the default (grid.baseBest on)
  const ps = baseRangeProtects(grid(), 0.002).filter((p) => p.tag === "mc");
  assert.equal(ps.length, 130);
  assert.deepEqual([...new Set(ps.map((p) => p.tp))], MICRO_TP.map((tp) => +(tp + 0.002).toFixed(6)));
  assert.ok(ps.some((p) => p.tp === 0.003 && p.sl === 0.01) && ps.some((p) => p.tp === 0.008 && p.sl === 0.014));
  assert.ok(ps.every((p) => p.sl <= p.tp * 4 + 1e-12), "every Base stop exists in the actual grid");
  // off: the one middle cell
  assert.equal(baseRangeProtects({ ...grid(), baseBest: false }, 0.002).filter((p) => p.tag === "mc").length, 1);
  assert.equal(baseRangeProtects(grid({ baseBest: false }), 0.002).filter((p) => p.tag === "mc").length, 1, "range override");
  assert.throws(() => checkSettings({ ...DEFAULT_SETTINGS, grid: grid({ baseBest: "yes" }) } as unknown as CoreSettings), /baseBest/);
});

test("legacy Micro ratio mode remains available after explicitly clearing absolute stops", () => {
  const ladder = [1, 1.5, 2, 2.5, 3];
  const ps = baseRangeProtects(grid({ slSteps: undefined, maxSlRatio: undefined, slOfTp: ladder }), 0.002).filter((p) => p.tag === "mc");
  assert.equal(ps.length, MICRO_TP.length * 5);
  assert.ok(!ps.some((p) => p.sl > p.tp * 3 + 1e-9), "no stop beyond the ladder's widest");
  // above Micro's 0.4 % floor every ratio is one of the ladder's
  for (const p of ps) if (p.sl > 0.004 + 1e-9) assert.ok(ladder.some((k) => Math.abs(p.sl - +(p.tp * k).toFixed(6)) < 1e-9), `${p.tp} / ${p.sl}`);
  // a long ladder: five spread ratios, both ends included; the default keeps MICRO_BASE_SL
  assert.deepEqual(microBaseSl([1, 1.25, 1.5, 1.75, 2, 2.25, 2.5, 2.75, 3, 3.25, 3.5]), [1, 1.25, 1.5, 1.75, 2, 2.25, 2.5, 2.75, 3, 3.25, 3.5]);
  assert.deepEqual(microBaseSl(MICRO_SL), [...MICRO_BASE_SL]);
});

test("Minimal runs Micro indications on every lane by default; Micro alone keeps its 5m floor", () => {
  assert.equal(rangeMinTfOf(grid()).mc, 5);
  assert.equal(rangeMinTfOf(grid({ minTf: 0 })).mc, undefined);
  const o = { enabled: () => true, minTf: rangeMinTfOf(grid()), microOwnInds: true };
  assert.equal(rangeAppliesTo("mc-turn-10@m1", "mc", o), false);
  assert.equal(rangeAppliesTo("mc-turn-10@m5", "mc", o), true);
  assert.equal(rangeAppliesTo("mc-turn-10@m30", "", o), false, "a Micro indication never trades Wide");
  const s = {
    ...DEFAULT_SETTINGS,
    tfs: [1, 5, 15, 30],
    focus: ["follow|ema-9-21@m15"],
    pinned: [],
    grid: { ...DEFAULT_SETTINGS.grid, micro: { ...MICRO_RANGE, ownInds: true } },
  } as CoreSettings;
  const f = baseFocus(s);
  const mc = f.filter((x) => x.startsWith("follow|mc-"));
  const automaticMicroCount = microSpecs().filter(
    (m) => !indicationOffByDefault(m.id) && !MICRO_LOW_TP_CANDIDATE_IDS.includes(m.id as typeof MICRO_LOW_TP_CANDIDATE_IDS[number]),
  ).length;
  assert.equal(mc.length, automaticMicroCount, "factory focus expands only measured Micro lanes under Minimal");
  assert.ok(mc.every((x) => !x.includes("@")), "the broad pair lets the engine expand every Minimal lane");
  // when Minimal opts out, Micro's own floor applies to its family
  const ownOnly = baseFocus({ ...s, grid: { ...s.grid, minimal: { ...MINIMAL_RANGE, microInds: false } } } as CoreSettings);
  const ownMc = ownOnly.filter((x) => x.startsWith("follow|mc-"));
  assert.equal(ownMc.length, automaticMicroCount * 5, "Micro-only focus is explicit on its five lanes at or above 5m");
  assert.ok(!ownMc.some((x) => x.endsWith("@m1") || x.endsWith("@m1c")));
  assert.ok(ownMc.includes("follow|mc-turn-10@m5") && ownMc.includes("follow|mc-turn-10@m15c"));
});

test("settings check: ten Micro stop ratios, tpNetOfCost and minSlNet are accepted, a bad flag or 25 ratios are not", () => {
  const g = (micro: object) => ({ grid: { ...DEFAULT_SETTINGS.grid, micro: { ...MICRO_RANGE, ...micro } } }) as never;
  checkSettings(g({}));
  checkSettings(g({ tpNetOfCost: false, minTf: 15 }));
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
  // (the planted rebound is ~0.9 %: at 2–5× cost the larger Micro targets take fewer of its closes than the former 0.3–0.6 %)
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
  assert.equal(mc.length, 842, "every distinct Micro cell after the stop floor");
  // A validated target's widest executable plain stop remains an exact independent cell.
  const widest = Math.min(tps.mc[0] * 4, 0.014);
  const base = mc.find((x) => x.protect.tp === tps.mc[0] && Math.abs(x.protect.sl - widest) < 1e-9 && x.protect.trail === 0)!;
  assert.ok(base && base.gp[base.n] > base.gl[base.n] * 2, `base cell PF ≥ 2 (${tps.mc[0]})`);
  assert.ok(mc.filter((x) => x.gp[x.n] - x.gl[x.n] > 0).length >= 50);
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
  assert.ok(!tps.has(0.001) && !tps.has(0.0015), "targets below one round-trip cost are dropped");
  assert.ok(tps.has(0.004), "the minimum net target is converted to its cost-adjusted price target");
  // ... and Base drops the same targets: a target the tape stage never builds is never validated at Base
  const baseTps = new Set(baseRangeProtects(cut, cost).filter((p) => p.tag === "mc").map((p) => p.tp));
  assert.ok(!baseTps.has(0.001) && !baseTps.has(0.0015), "Base drops the same low targets as the grid");
  assert.ok(baseTps.has(0.004), "Base keeps the first target that meets the cost floor");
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
