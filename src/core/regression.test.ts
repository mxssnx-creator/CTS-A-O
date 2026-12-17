// Regression tests for defects found in live operation and for the settings / trailing contracts.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { checkSettings } from "./settings-check.ts";
import { DEFAULT_SETTINGS, GRID_VARIANTS_MAX, RT_COST, SHORT_RANGE, mergeGridSettings } from "./config.ts";
import { RANGE_COST_BASIS } from "./minimal-coord.ts";
import { simulate } from "./sim/backtest.ts";
import { barsFromCandles } from "./market/bars.ts";
import { CandleSeries } from "./market/candle-series.ts";
import { CoreDb, upgradeShared } from "./server/db.server.ts";
import { auditState } from "./audit.ts";
import { planLive } from "./server/live.ts";
import { protectGrid, gridVariants, DEFAULT_GRID } from "./sim/walkforward.ts";
import { RESEARCH_PRESETS } from "./presets.ts";
import type { Candle, Protect } from "./domain/types.ts";

const M = 15 * 60_000;
/** bars from close prices; highs / lows = max / min of open and close (± wick) */
function bars(closes: number[], wick = 0) {
  const cs: Candle[] = closes.map((c, i) => {
    const o = i ? closes[i - 1] : c;
    return { t: i * M, o, h: Math.max(o, c) + wick, l: Math.min(o, c) - wick, c, v: 1 };
  });
  return barsFromCandles("T-USDT", 15, cs);
}
const longAt0 = (n: number) => {
  const s = new Int8Array(n);
  s[0] = 1;
  return s;
};

describe("settings validation", () => {
  it("accepts the defaults", () => {
    assert.doesNotThrow(() => checkSettings(DEFAULT_SETTINGS));
  });
  it("Block type and sources", () => {
    const b = DEFAULT_SETTINGS.block;
    assert.doesNotThrow(() =>
      checkSettings({
        block: { ...b, mode: "additive", sources: { overall: true, config: false } },
      }),
    );
    assert.throws(
      () => checkSettings({ block: { ...b, mode: "both" as never } }),
      /shared, additive or overall/,
    );
    assert.doesNotThrow(() =>
      checkSettings({
        block: { ...b, mode: "overall", steps: 6, pause: 3, sources: { overall: true, symbol: true, direction: true, indication: true } },
      }),
    );
    // shared / overall judge one source's level: an Active minimum above the max level could never trade
    assert.throws(
      () => checkSettings({ block: { ...b, mode: "overall", maxLevel: 4, minActiveLevel: 5 } }),
      /active level/,
    );
    assert.doesNotThrow(() => checkSettings({ block: { ...b, mode: "additive", maxLevel: 4, minActiveLevel: 5 } }));
    assert.throws(() => checkSettings({ block: { ...b, pause: 13 } }), /pause/);
    assert.throws(() => checkSettings({ block: { ...b, steps: -1 } }), /steps/);
    assert.throws(
      () => checkSettings({ block: { ...b, sources: { planet: true } as never } }),
      /block source/,
    );
    assert.throws(
      () => checkSettings({ block: { ...b, sources: { overall: "yes" } as never } }),
      /block source/,
    );
    assert.throws(() => checkSettings({ block: { ...b, ratio: 5 } }), /ratio/);
    assert.throws(() => checkSettings({ block: { ...b, maxMult: 0.5 } }), /multiple/);
  });
  it("rejects out-of-range numbers and unknown rankings", () => {
    assert.throws(() => checkSettings({ symbols: 0 }), /symbols/);
    assert.throws(() => checkSettings({ symbolRank: "random" as never }), /ranking/);
    assert.throws(() => checkSettings({ fees: { ...DEFAULT_SETTINGS.fees, taker: 0.5 } }), /taker/);
  });
});

describe("no silent caps", () => {
  it("the walk-forward sanitiser and the settings keep what was asked (nothing silently narrowed)", async () => {
    const { sanitizeWf } = await import("./server/runtime.server.ts");
    const { DEFAULT_SETTINGS, GRID_VARIANTS_MAX } = await import("./config.ts");
    const { defaultWalkForward } = await import("./sim/walkforward.ts");
    // the window, the seats and the position count are taken as given
    assert.equal(sanitizeWf({ simH: 3 }).simH, 3);
    assert.equal(sanitizeWf({ preH: 3 }).preH, 3);
    assert.equal(sanitizeWf({ maxPositions: 5000 }).maxPositions, 5000);
    assert.equal(sanitizeWf({ portfolio: 5000 }).portfolio, 5000);
    assert.equal(sanitizeWf({ microSeats: 50_000 }).microSeats, 50_000);
    // no processing cap by default: everything validated trades
    const o = { ...defaultWalkForward(DEFAULT_SETTINGS), wideEnabled: true };
    assert.equal(o.maxPositions, 0, "positions");
    assert.equal(o.maxOpen, 0, "open orders");
    assert.equal(o.maxPerSymbol, 0, "per symbol");
    assert.equal(o.maxPerSide, 0, "per side");
    assert.equal(o.portfolio, 0, "seats");
    assert.equal(o.microSeats ?? 0, 0, "Micro seats");
    assert.equal(DEFAULT_SETTINGS.live.maxPositions, 100, "exchange positions are capped after lane aggregation");
    assert.equal(DEFAULT_SETTINGS.mainTop, 0, "Main pairs");
    // the grid ceiling is a memory guard, not a working limit
    assert.ok(GRID_VARIANTS_MAX >= 20_000, String(GRID_VARIANTS_MAX));
  });

  it("Micro uses market-price TP and absolute SL defaults with an explicit cap", async () => {
    const { MICRO_RANGE, MICRO_STOP_STEPS, MICRO_TP, microPriceTp, EVAL_MIN_SL } = await import("./minimal-coord.ts");
    assert.equal(MICRO_RANGE.tpNetOfCost, false, "Micro targets are direct market-price distances");
    assert.equal(MICRO_RANGE.maxSlRatio, 4);
    assert.deepEqual(MICRO_TP.slice(0, 3), [0.001, 0.0015, 0.002]);
    assert.deepEqual([MICRO_STOP_STEPS[0], MICRO_STOP_STEPS.at(-1)], [0.002, 0.014]);
    assert.equal(microPriceTp(0.001, MICRO_RANGE, 0.002), 0.001);
    assert.equal(microPriceTp(0.001, { ...MICRO_RANGE, tpNetOfCost: true }, 0.002), 0.003);
    assert.ok(Math.max(0.003, EVAL_MIN_SL) >= EVAL_MIN_SL);
  });
});

describe("Base gate sensitivity (baseGateSensitivity)", () => {
  it("reports what each Base gate would admit, from the same results, without recomputing", async () => {
    const { baseGateSensitivity, BASE_GATE_VARIANTS } = await import("./pipeline/pipeline.ts");
    const g = { minPf: 1.1, minTrades: 12, maxDdr: 1 };
    const run = (pf: number, n: number, net: number, mdd: number, mc?: { pf: number; n: number; net: number }) => ({
      ind: "rsi-mom-14-20@m15",
      full: { pf, n, net, mdd },
      ...(mc ? { ranges: { mc: { ...mc, mdd: 0.1 } } } : {}),
    });
    const runs = [
      run(1.3, 40, 5, 2), // passes as run
      run(1.02, 40, 1, 0.5), // only a lower PF admits it
      run(1.4, 8, 3, 1), // only a lower close count admits it
      run(1.5, 40, 1, 4), // only DDR off / 2 admits it (drawdown 4 × its net)
    ] as never[];
    const rows = baseGateSensitivity(runs, g, ["mc", "sh"], BASE_GATE_VARIANTS);
    const by = new Map(rows.map((r) => [r.change, r]));
    assert.equal(rows[0].change, "as run");
    assert.equal(by.get("as run")!.passed, 1, "one of the four passes as run");
    assert.ok(by.get("PF ≥ 1.00")!.passed >= 2, "a lower PF admits the 1.02 pair");
    assert.ok(by.get("closes ≥ 6")!.passed >= 2, "a lower close count admits the 8-close pair");
    assert.ok(by.get("DDR off")!.passed >= 2, "DDR off admits the deep-drawdown pair");
    assert.equal(by.get("PF ≥ 1.00 · DDR off · closes ≥ 6")!.passed, 4, "all three together admit every pair");
    // the median PF reported is of the pairs that passed, and the share is of the evaluated pairs
    assert.equal(by.get("as run")!.pfPassedMedian, 1.3);
    assert.ok(by.get("as run")!.share <= 1 && by.get("as run")!.share >= 0);
    // a range's own cell counts for "in a range" even when the default cell fails
    const only = [run(0.5, 40, -1, 1, { pf: 1.3, n: 40, net: 4 })] as never[];
    const r2 = baseGateSensitivity(only, g, ["mc"], []);
    assert.equal(r2[0].passed, 0, "the default cell fails");
    assert.equal(r2[0].passedAnyRange, 1, "its Micro cell passes");
  });
});

describe("Base trailed cells (grid.baseTrailCells)", () => {
  it("off by default: every Base cell is at trail 0; on: one trailed cell per range target as well", async () => {
    const { baseRangeProtects } = await import("./pipeline/pipeline.ts");
    const { DEFAULT_SETTINGS } = await import("./config.ts");
    const { MICRO_RANGE } = await import("./minimal-coord.ts");
    assert.equal(DEFAULT_SETTINGS.grid.baseTrailCells, false, "the default");
    const g = { ...DEFAULT_SETTINGS.grid, micro: { ...MICRO_RANGE } } as never;
    const plain = baseRangeProtects(g, 0.002);
    assert.ok(plain.length > 0);
    assert.ok(
      plain.every((p) => p.trail === 0),
      "off: no Base cell carries a trail",
    );
    const withTrail = baseRangeProtects({ ...(g as object), baseTrailCells: true } as never, 0.002);
    const trailed = withTrail.filter((p) => p.trail > 0);
    assert.ok(trailed.length > 0, "on: trailed cells are measured");
    // one trailed cell for every target whose middle stop remains inside the configured Micro SL/TP cap
    const targets = new Set(plain.map((p) => `${p.tag}|${p.tp}`));
    const trailedTargets = new Set(trailed.map((p) => `${p.tag}|${p.tp}`));
    assert.ok(trailedTargets.size > 0 && trailedTargets.size <= targets.size);
    assert.equal(trailed.length, trailedTargets.size, "at most one capped trail per target");
    assert.equal(withTrail.length, plain.length + trailed.length, "the plain cells are all still there");
    for (const p of trailed) assert.ok(p.sl >= 0.00292 - 1e-9, `the stop floor still applies: ${p.sl}`);
  });
});

describe("stop floor", () => {
  it("every evaluated config's stop is at least the evaluation minimum (0.5 % by default)", async () => {
    const { protectGrid, dcaProtectGrid, axisVariants } = await import("./sim/walkforward.ts");
    const { baseRangeProtects } = await import("./pipeline/pipeline.ts");
    const { EVAL_MIN_SL } = await import("./minimal-coord.ts");
    const { DEFAULT_SETTINGS, DEFAULT_DCA, DEFAULT_AXIS } = await import("./config.ts");
    assert.ok(Math.abs(EVAL_MIN_SL - (0.00192 + 0.001)) < 1e-12);
    const g = {
      ...DEFAULT_SETTINGS.grid,
      micro: { tp: [0.002, 0.003], slOfTp: [0.25, 0.5, 1], trailOfTp: [0, 0.5], minSl: 0.0001, minTrail: 0.0005 },
      minimal: { tp: [0.008], slOfTp: [0.1, 1], trailOfTp: [0], minSl: 0.0002, minTrail: 0.001 },
      minimalPlus: { ...DEFAULT_SETTINGS.grid.minimalPlus, enabled: true, cells: [{ tp: 0.01, sl: 0.0003, trail: 0 }] },
    } as never;
    for (const [what, ps] of [
      ["tape grid", protectGrid(15, g, 0.002)],
      ["Base cells", baseRangeProtects(g, 0.002)],
      ["DCA rungs", dcaProtectGrid(15, DEFAULT_DCA)],
    ] as const) {
      assert.ok(ps.length > 0, what);
      const low: { sl: number }[] = ps.filter((p) => p.sl < EVAL_MIN_SL - 1e-9);
      assert.deepEqual(low, [], `${what}: ${JSON.stringify(low.slice(0, 3))}`);
    }
    // the Axis variants derive from the DCA rungs, so they carry the floor too
    for (const { p0 } of axisVariants(DEFAULT_AXIS, dcaProtectGrid(15, DEFAULT_DCA)))
      assert.ok(p0.sl >= EVAL_MIN_SL - 1e-9, JSON.stringify(p0));
    // the setting raises it
    const raised = protectGrid(15, { ...(g as object), minSlEval: 0.02 } as never, 0.002);
    assert.deepEqual(raised.filter((p) => p.sl < 0.02 - 1e-9), []);
  });
});

describe("config ids", () => {
  it("every Axis variant id parses back to its protect (the variant tag is part of the id)", async () => {
    const { parseConfigId, configId, kindOfId } = await import("./pipeline/pipeline.ts");
    const { axisVariants, dcaProtectGrid } = await import("./sim/walkforward.ts");
    const { DEFAULT_AXIS, DEFAULT_DCA } = await import("./config.ts");
    const vs = axisVariants(DEFAULT_AXIS, dcaProtectGrid(15, DEFAULT_DCA));
    assert.ok(vs.length >= 8, `${vs.length} variants`);
    for (const { p0, tag } of vs) {
      const id = configId("follow", "rsi-mom-14-20@m5", p0, "axis").replace(/\|axis$/, `${tag}|axis`);
      const got = parseConfigId(id);
      assert.ok(got, id);
      assert.equal(kindOfId(id), "axis", id);
      // the protect comes back (percent rounding of the id)
      assert.ok(Math.abs(got!.protect.tp - p0.tp) < 1e-4, `${id} tp ${got!.protect.tp}`);
      assert.ok(Math.abs(got!.protect.sl - p0.sl) < 1e-4, `${id} sl ${got!.protect.sl}`);
      assert.equal(got!.protect.hold, p0.hold, id);
    }
  });
});

describe("trailing mechanics", () => {
  // entry at 100 (open of bar 1); up to 104, then back down to 98
  const path = [100, 100, 101, 102, 104, 103.5, 103, 102, 101, 100, 99, 98];
  const b = bars(path);
  const sig = longAt0(path.length);
  const run = (p: Partial<Protect>) =>
    simulate("x", b, sig, { tp: 0.2, sl: 0.1, trail: 0.02, hold: 100, ...p }, { cost: 0.002 })
      .trades[0];

  it("default: stop = peak · (1 − trail), exit as trail", () => {
    const t = run({});
    assert.equal(t.reason, "trail");
    assert.ok(Math.abs(t.exit - 104 * 0.98) < 1e-9, String(t.exit));
  });
  it("trailStep 0.5 locks in more: stop = peak · (1 − trail/2)", () => {
    const t = run({ trailStep: 0.5 });
    assert.equal(t.reason, "trail");
    assert.ok(Math.abs(t.exit - 104 * 0.99) < 1e-9, String(t.exit));
    assert.ok(t.r > run({}).r);
  });
  it("trailFree lets a winner run past the target", () => {
    const up = [100, 100, 101, 103, 105, 108, 112, 111, 109, 105];
    const bu = bars(up);
    const s = longAt0(up.length);
    const capped = simulate(
      "x",
      bu,
      s,
      { tp: 0.05, sl: 0.1, trail: 0.02, hold: 100 },
      { cost: 0.002 },
    ).trades[0];
    const free = simulate(
      "x",
      bu,
      s,
      { tp: 0.05, sl: 0.1, trail: 0.02, hold: 100, trailFree: true },
      { cost: 0.002 },
    ).trades[0];
    assert.equal(capped.reason, "tp");
    assert.equal(free.reason, "trail");
    assert.ok(free.r > capped.r, `${free.r} > ${capped.r}`);
  });
  it("trailFree keeps the target while the trail is not active", () => {
    const up = [100, 100, 106];
    const t = simulate(
      "x",
      bars(up),
      longAt0(3),
      { tp: 0.05, sl: 0.1, trail: 0.2, hold: 100, trailFree: true },
      { cost: 0.002 },
    ).trades[0];
    assert.equal(t.reason, "tp");
  });
  it("every close pays the round-trip cost", () => {
    const t = run({});
    assert.ok(Math.abs(t.r - ((t.exit - t.entry) / t.entry - 0.002)) < 1e-12);
  });
});

describe("hot reload keeps the database usable", () => {
  it("an instance from an older module version gets the current tables and methods", () => {
    const db = new CoreDb(":memory:");
    db.run("DROP TABLE live_fills");
    // simulate an instance created by an older class
    Object.setPrototypeOf(db, Object.create(CoreDb.prototype));
    assert.throws(() => db.all("SELECT * FROM live_fills"), /no such table/);
    upgradeShared(db);
    assert.equal(Object.getPrototypeOf(db), CoreDb.prototype);
    assert.deepEqual(db.all("SELECT * FROM live_fills"), []);
    db.event("info", "still writable");
  });
});

describe("audit without a simulation", () => {
  it("checks paper equity and Real selection alone", () => {
    const r = auditState({
      sim: null,
      tapes: [],
      cost: 0.002,
      paper: {
        selected: ["missing"],
        positions: [{ cfg: "a", sym: "A", side: 1, entryT: 0, mtm: 0.01, vol: 1 }],
        trades: [],
        // 2 % of a 5,000 balance = a 100 unit: 0.01 × 100 = 1
        equity: 1,
        sizing: { balance: 5000, sizing: { mode: "equityPct", pct: 0.02 }, fixedNotional: 100 },
      },
    });
    assert.equal(r.ok, false);
    assert.equal(r.checks.find((c) => c.name.startsWith("stages: Real"))!.ok, false);
    assert.equal(r.checks.find((c) => c.name.startsWith("paper: equity"))!.ok, true);
  });
});

describe("live entries mode never mirrors what it cannot follow", () => {
  it("skips managed exits (trailing / DCA / Axis) with a reason, keeps plain ones", () => {
    const it0 = { cfg: "c", sym: "BTC-USDT", side: 1 as const, tp: 0.02, sl: 0.03, barT: 1 };
    const plan = planLive({
      settings: { ...DEFAULT_SETTINGS.live, enabled: true, mode: "entries", maxPositions: 5 },
      envArmed: true,
      hasKeys: true,
      intents: [
        { ...it0, managed: true },
        { ...it0, sym: "ETH-USDT" },
      ],
      book: { positions: [], orders: [] },
      ownSyms: new Set(),
      sent: new Set(),
    });
    assert.deepEqual(
      plan.entries.map((e) => e.sym),
      ["ETH-USDT"],
    );
    assert.match(plan.skipped[0].why, /managed exit/);
  });
});

describe("protect grid", () => {
  it("trailing variants carry the trail step / free-run settings (default: plain trail); plain variants do not", () => {
    const ps = protectGrid(15, DEFAULT_GRID);
    const tr = ps.filter((p) => p.trail > 0);
    assert.ok(tr.length > 0 && tr.every((p) => p.trailStep === 1 && p.trailFree === false));
    assert.ok(
      ps
        .filter((p) => p.trail === 0)
        .every((p) => p.trailStep === undefined && p.trailFree === undefined),
    );
    const legacy = protectGrid(15, { ...DEFAULT_GRID, trailStep: 0.5, trailFree: true }).filter(
      (p) => p.trail > 0,
    );
    assert.ok(legacy.every((p) => p.trailStep === 0.5 && p.trailFree === true));
  });
  it("validates the trailing settings", () => {
    assert.throws(
      () => checkSettings({ grid: { ...DEFAULT_SETTINGS.grid, trailStep: 2 } }),
      /trail step/,
    );
    assert.throws(
      () => checkSettings({ grid: { ...DEFAULT_SETTINGS.grid, trailFree: 1 as never } }),
      /trail free/,
    );
  });
  it("position-cost ranges replace the wide targets, every TP × SL × Trail per range, cap held", () => {
    const g = DEFAULT_SETTINGS.grid;
    assert.ok(g.short && g.minimal && g.general && g.long);
    const mult = (xs: readonly number[]) => xs.map((x) => +(x / RANGE_COST_BASIS).toFixed(6));
    // The fixed 0.20 % construction basis is independent of modeled round-trip cost (now 0.15 %): contiguous targets.
    assert.deepEqual(mult(g.minimal.tp), [4, 4.5, 5, 5.5, 6, 6.5, 7, 7.5, 8]);
    assert.deepEqual(mult(g.short.tp), [9, 10, 11, 12, 13, 14]);
    assert.deepEqual(mult(g.general.tp), [15, 16, 17, 18, 19, 20, 21, 22]);
    assert.deepEqual(mult(g.long.tp), [23, 24, 25, 26, 27, 28, 29, 30, 31, 32]);
    assert.deepEqual(g.tp, []);
    // Minimal, Short, General and Long retain their configured products. Micro uses 11 market-price targets, 13
    // absolute stop distances, seven trail shares and two holds; the 4:1 stop cap and cost floor deduplicate cells.
    const allCells = protectGrid(15, g);
    const trailingOnly = allCells.filter((p) => p.trailOnly);
    assert.ok(trailingOnly.length > 0);
    assert.ok(trailingOnly.every((p) => p.tp === 0 && p.sl <= 0.03 && p.trail > 0));
    // The cost floor deduplicates the traditional ranges; Micro adds all stop / trail / hold combinations that
    // remain within its four-to-one risk cap.
    assert.equal(gridVariants(g), 2736 + 1244 + trailingOnly.length);
    assert.ok(gridVariants(g) <= GRID_VARIANTS_MAX);
    const cells = allCells.filter((p) => !p.trailOnly);
    // the four position-cost ranges retain their distinct configured grid; Micro folds only its floor and cap collisions
    assert.equal(cells.filter((p) => p.tag !== "mc").length, 2736);
    assert.equal(cells.filter((p) => p.tag === "mc").length, 1244);
    // trailing cells: three widths, the stop at least the range's trailing floor (1× Minimal / Short, 0.25× General /
    // Long: every stop of their ladder)
    for (const [tag, floor] of [["mn", 0.2], ["sh", 0.2], ["gn", 0.25], ["lg", 0.25]] as const) {
      const tr = cells.filter((p) => p.tag === tag && p.trail > 0);
      assert.ok(tr.length > 0, tag);
      assert.ok(new Set(tr.map((p) => +(p.trail / p.tp).toFixed(3))).size >= 3, `${tag} trail widths`);
      for (const p of tr) {
        assert.ok(p.sl + 0.00005 + 1e-9 >= floor * p.tp, `${tag} stop ${p.sl} differs by more than the stored price quantum from ${floor}× ${p.tp}`);
        assert.equal(p.trailStep, 1);
      }
      // a stop of 1× and more is never inside the trail (Minimal / Short keep that)
      if (floor >= 1) for (const p of tr) assert.ok(p.sl + 1e-9 >= p.trail);
    }
    assert.ok(cells.filter((p) => p.trail === 0).every((p) => p.trailStep === undefined));
    // the tightest ratio is not swallowed by a stop floor: Minimal's widest thin 1.2× (0.8 % target → 0.96 % stop) and
    // Short's 1×
    assert.ok(cells.some((p) => p.tp === 0.008 && p.trail === 0 && Math.abs(p.sl - 0.0096) < 1e-9));
    assert.ok(cells.some((p) => p.tp === 0.018 && p.trail === 0 && Math.abs(p.sl - 0.018) < 1e-9));
    for (const p of RESEARCH_PRESETS) {
      assert.ok(p.settings.grid?.short, p.id);
      assert.deepEqual(p.settings.grid.short.tp, [...SHORT_RANGE.tp]);
      // the matrix presets keep a small grid; a desk preset with every range stays inside the server limit
      assert.ok(
        gridVariants(mergeGridSettings(DEFAULT_SETTINGS.grid, p.settings.grid)) <= GRID_VARIANTS_MAX,
        p.id,
      );
    }
    // the ceiling is a memory guard, not a working limit: a free grid (12 targets x 12 stops x 12 trails per range)
    // is accepted, and only an absurd one is refused
    checkSettings({
      grid: {
        ...g,
        short: {
          ...SHORT_RANGE,
          tp: Array.from({ length: 12 }, (_, i) => +(0.006 + i * 0.001).toFixed(4)),
          slOfTp: Array.from({ length: 10 }, (_, i) => (i + 1) * 0.25),
          trailOfTp: [0, 0.05, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1],
        },
      },
    });
    assert.throws(
      () =>
        checkSettings({
          grid: {
            ...g,
            tp: Array.from({ length: 60 }, (_, i) => +(0.01 + i * 0.001).toFixed(4)),
            slOfTp: Array.from({ length: 30 }, (_, i) => +(.25 + i * .075).toFixed(3)),
            trailOfTp: Array.from({ length: 20 }, (_, i) => +(i * 0.05).toFixed(2)),
            holdH: [4, 8, 16, 24, 48],
          },
        }),
      /protect grid too large/,
    );
  });
});

describe("hot reload re-attaches what an old module left behind", () => {
  it("the shared database gets state persistence it did not have", async () => {
    const { mkdtempSync, existsSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "cts-up-"));
    const db = new CoreDb(":memory:");
    db.kvSet("settings", { symbols: 7 });
    upgradeShared(db, join(dir, "state.json"));
    assert.ok(existsSync(join(dir, "state.json")));
    rmSync(dir, { recursive: true, force: true });
  });
  it("the runtime's live step always comes from the current module", async () => {
    const { coreRuntime } = await import("./server/runtime.server.ts");
    const prev = process.env.CTS_CORE_STATE;
    process.env.CTS_CORE_STATE = "off";
    const G = globalThis as { __ctsCoreRuntime?: { onLive?: unknown; stop?: () => void } };
    try {
      const rt = coreRuntime();
      rt.stop();
      const stale = async () => {
        throw new Error("Vite module runner has been closed.");
      };
      rt.onLive = stale;
      (rt as unknown as { __liveFrom?: unknown }).__liveFrom = stale;
      coreRuntime().stop();
      assert.notEqual(G.__ctsCoreRuntime!.onLive, stale);
    } finally {
      G.__ctsCoreRuntime?.stop?.();
      delete G.__ctsCoreRuntime;
      if (prev === undefined) delete process.env.CTS_CORE_STATE;
      else process.env.CTS_CORE_STATE = prev;
    }
  });
});

describe("exchange minimums", () => {
  it("quantity is floored to the lot step, and raised to the exchange minimum when below it", async () => {
    const { snapQtyExchange } = await import("./exchange/bingx.server.ts");
    const spec = { symbol: "X-USDT", minQty: 0.01, step: 0.001, qtyPrec: 3, pxPrec: 2, minUsdt: 5 };
    // plenty: floored to the step
    assert.deepEqual(snapQtyExchange(0.12345, 100, spec), { qty: 0.123, raised: false });
    // 2 USD wanted, exchange needs 5 USD: raised to 0.05
    assert.deepEqual(snapQtyExchange(0.02, 100, spec), { qty: 0.05, raised: true });
    // below min quantity (and min notional): the larger of the two
    assert.deepEqual(snapQtyExchange(0.001, 1000, spec), { qty: 0.01, raised: true });
    assert.deepEqual(snapQtyExchange(0, 100, spec), { qty: 0, raised: false });
  });
  it("a reject naming the minimum quantity is parsed, and the next size clears it", async () => {
    const { minQtyFromReject, snapQtyExchange } = await import("./exchange/bingx.server.ts");
    assert.equal(minQtyFromReject("parameter quantity or stopPrice is must"), null);
    assert.equal(minQtyFromReject("The minimum order amount is 84.25 AIN"), 84.25);
    const spec = { symbol: "AIN-USDT", minQty: 0.01, step: 0.01, qtyPrec: 2, pxPrec: 4, minUsdt: 2 };
    // planned 84.18 floors under the live minimum the exchange just named
    const floored = snapQtyExchange(84.18, 0.04, spec).qty;
    assert.ok(floored < 84.25);
    const named = minQtyFromReject("The minimum order amount is 84.25 AIN")!;
    const up = snapQtyExchange(Math.max(floored, named), 0.04, spec);
    assert.equal(up.qty, 84.25);
    assert.ok(up.qty >= named);
  });
  it("control targets record the raise, respect the cap and keep the minimum stop", async () => {
    const { controlTargets } = await import("./server/live.ts");
    const { snapQtyExchange } = await import("./exchange/bingx.server.ts");
    const spec = {
      symbol: "A-USDT",
      minQty: 0.001,
      step: 0.001,
      qtyPrec: 3,
      pxPrec: 2,
      minUsdt: 5,
    };
    const cs = {
      notionalUsd: 2,
      ratio: 1,
      maxNotionalUsd: 20,
      maxPositions: 10,
      rebalancePct: 0.25,
      minStopPct: 0.02,
    };
    const lanes = [{ cfg: "a", sym: "A-USDT", side: 1 as const, vol: 1, sl: 0.004 }];
    const { targets } = controlTargets(lanes, new Map([["A-USDT", 100]]), cs, (_s, q, px) =>
      snapQtyExchange(q, px, spec),
    );
    assert.equal(targets.length, 1);
    assert.equal(targets[0].raised, true);
    assert.ok(Math.abs(targets[0].qty - 0.05) < 1e-12);
    assert.ok(Math.abs((targets[0].volEff ?? 0) - 2.5) < 1e-9, "5 USD held for a 2 USD lane unit");
    assert.equal(targets[0].stopDist, 0.02, "never closer than the minimum stop");
    // The exchange minimum above the position cap is SENT at the minimum: it is the smallest tradable size, so
    // refusing it means never trading the symbol. The cap gives way to it, and the target says so (atMin).
    const r = controlTargets(
      lanes,
      new Map([["A-USDT", 100]]),
      { ...cs, maxNotionalUsd: 3 },
      (_s, q, px) => snapQtyExchange(q, px, spec),
    );
    // the exchange minimum is rounded UP to only while it still fits the per-position cap (minRaiseBlock): a 5 USD
    // minimum over a 3 USD cap is not taken — the target is skipped with its reason, and a held position is KEPT
    assert.equal(r.targets.length, 0, "the 5 USD minimum does not fit the 3 USD cap: not traded");
    assert.match(r.skipped[0].why, /^exchange minimum 5\.00 USD is over the position cap 3\.00 USD/);
    assert.equal(r.skipped[0].keep, "A-USDT|1", "the held position stays as it is");
    // a minimum that fits the cap is traded at it: raised, and not past the cap (atMin false)
    const fits = controlTargets(
      lanes,
      new Map([["A-USDT", 100]]),
      { ...cs, maxNotionalUsd: 5 },
      (_s, q, px) => snapQtyExchange(q, px, spec),
    );
    assert.equal(fits.targets.length, 1, "the minimum fits the cap: traded");
    assert.equal(fits.targets[0].raised, true);
    assert.equal(fits.targets[0].atMin, undefined);
    assert.ok(Math.abs(fits.targets[0].notional - 5) < 1e-9, "sized at the 5 USD exchange minimum");
    assert.deepEqual(fits.skipped, []);
    // a far-larger minimum is refused the same way — and a held position is KEPT, never closed
    const far = controlTargets(
      lanes,
      new Map([["A-USDT", 100]]),
      { ...cs, maxNotionalUsd: 1 },
      (_s, q, px) => snapQtyExchange(q, px, spec),
    );
    assert.equal(far.targets.length, 0);
    assert.match(far.skipped[0].why, /exchange minimum/);
    assert.equal(far.skipped[0].keep, "A-USDT|1", "the held position stays as it is");
    // the venue's own floor sits UNDER minStopPct: it only binds when our floor is lowered below the venue's
    const venue = controlTargets(
      lanes,
      new Map([["A-USDT", 100]]),
      { ...cs, minStopPct: 0.0001, minStopOf: () => 0.0008 },
      (_s, q, px) => snapQtyExchange(q, px, spec),
    );
    assert.ok(
      Math.abs(venue.targets[0].stopDist - 0.0048) < 1e-12,
      `the lanes' own 0.4 % x 1.2 still wins: ${venue.targets[0].stopDist}`,
    );
    const tight = controlTargets(
      [{ cfg: "a", sym: "A-USDT", side: 1 as const, vol: 1, sl: 0.0001 }],
      new Map([["A-USDT", 100]]),
      { ...cs, minStopPct: 0.0001, minStopOf: () => 0.0008 },
      (_s, q, px) => snapQtyExchange(q, px, spec),
    );
    assert.equal(tight.targets[0].stopDist, 0.0008, "a stop under the venue minimum is lifted to it");
    assert.equal(tight.targets[0].riskDist, 0.0008, "and the risk distance with it");
  });
});

it("a preset or a settings save can set the symbol gate (veto / proven / per side); anything else is dropped", async () => {
  const { sanitizeWf } = await import("./server/runtime.server.ts");
  for (const v of ["veto", "proven", "vetoSide", "provenSide"]) assert.equal(sanitizeWf({ symGate: v } as never).symGate, v);
  assert.equal(sanitizeWf({ symGate: "nope" } as never).symGate, undefined);
});

it("the direction gate passes a settings save, clamped to the book's tail (0 = off, at most 64)", async () => {
  const { sanitizeWf } = await import("./server/runtime.server.ts");
  assert.equal(sanitizeWf({ sideGateN: 10 }).sideGateN, 10);
  assert.equal(sanitizeWf({ sideGateN: 500 }).sideGateN, 64);
  assert.equal(sanitizeWf({ sideGateN: -3 }).sideGateN, 0);
  assert.throws(() => sanitizeWf({ sideGateN: "x" as never }));
});

it("causal evaluation: the stages see only the bars before the run; the option passes a settings save", async () => {
  const { headBars, barsFromCandles } = await import("./market/bars.ts");
  const { sanitizeWf } = await import("./server/runtime.server.ts");
  const H = 3_600_000;
  const cs = Array.from({ length: 48 }, (_, i) => ({ t: i * H, o: 1, h: 1, l: 1, c: 1, v: 1 }));
  const b = barsFromCandles("A-USDT", 60, cs);
  const cut = headBars(b, 24 * H);
  assert.equal(cut.n, 24);
  assert.ok(cut.t[cut.n - 1] < 24 * H, "no bar at or after the run start");
  assert.equal(headBars(b, 100 * H), b, "nothing to cut: the same series");
  assert.equal(headBars(b, 0).n, 0);
  assert.equal(sanitizeWf({ causalBase: 1 as never }).causalBase, true);
  assert.equal(sanitizeWf({}).causalBase, undefined);
});

it("the volume factor (live.ratio) accepts up to 500: the caps bound the size, not the factor", async () => {
  const { checkSettings } = await import("./settings-check.ts");
  const { DEFAULT_SETTINGS } = await import("./config.ts");
  assert.doesNotThrow(() => checkSettings({ live: { ...DEFAULT_SETTINGS.live, ratio: 160 } } as never));
  assert.throws(() => checkSettings({ live: { ...DEFAULT_SETTINGS.live, ratio: 501 } } as never));
});

it("trailing floors hold for the trailing distance (trail × trailStep), also with a step below 1", async () => {
  const { protectGrid } = await import("./sim/walkforward.ts");
  const { DEFAULT_GRID } = await import("./sim/walkforward.ts");
  const g = { ...DEFAULT_GRID, trailStep: 0.5 } as never;
  const ps = protectGrid(15, g).filter((p) => p.trail > 0);
  assert.ok(ps.length > 0);
  const minTrail = (DEFAULT_GRID as { minTrail?: number }).minTrail ?? 0;
  for (const p of ps) assert.ok(p.trail * (p.trailStep ?? 1) >= minTrail - 1e-9, `gap ${p.trail * (p.trailStep ?? 1)} < ${minTrail}`);
  const { laneProtect } = await import("./pipeline/pipeline.ts");
  const { LANE_MIN } = await import("./pipeline/pipeline.ts");
  const lp = laneProtect({ tp: 0.004, sl: 0.004, trail: 0.002, hold: 32, trailStep: 0.5 }, "rsi-mom-14-20@m1");
  assert.ok(lp.trail * 0.5 >= LANE_MIN.trail - 1e-9, `1m lane gap ${lp.trail * 0.5} below ${LANE_MIN.trail}`);
});

it("signal acceptance sees every close inside its window, however busy the group (trimmed by time, not count)", async () => {
  const { SignalGuard } = await import("./signals.ts");
  const g = new SignalGuard();
  const H = 3_600_000;
  // 3000 closes over 300 h, all winners: a count cut kept the last 1000 (100 h) of a 336 h window
  for (let i = 0; i < 3000; i++) g.addAccept("k", 0.01, i * 0.1 * H);
  assert.equal(g.acceptStats("k", 300 * H, 336).n, 3000);
  // older than the longest window: dropped
  g.addAccept("k", 0.01, 700 * H);
  for (let i = 0; i < 2000; i++) g.addAccept("k", 0.01, (700 + i * 0.001) * H);
  assert.ok(g.acceptStats("k", 702 * H, 336).n >= 2001);
});

it("RSI of a flat series is neutral (50), not an extreme", async () => {
  const { rsi } = await import("./math/indicators.ts");
  const r = rsi(new Float64Array(40).fill(1), 14);
  const v = r.filter((x) => Number.isFinite(x));
  assert.ok(v.length > 0 && v.every((x) => x === 50), `flat RSI ${v[0]}`);
});

it("the live control keeps running through a failed or memory-delayed compute; only unapplied settings hold it", async () => {
  const { CoreRuntime } = await import("./server/runtime.server.ts");
  const { CoreDb } = await import("./server/db.server.ts");
  const rt = new CoreRuntime(new CoreDb(":memory:"), { symbols: 1, grid: { tp: [0.018, 0.026, 0.035, 0.05] } } as never, { market: "synthetic" });
  const R = rt as unknown as Record<string, unknown>;
  let calls = 0;
  rt.onLive = async () => {
    calls++;
  };
  rt.updateSettings({ live: { ...rt.settings.live, enabled: true } } as never);
  R.paperStepped = true;
  R.resetUniverse = false;
  // a compute failed (dirty, retried with backoff): live still steps on the current book
  R.dirty = true;
  R.settingsStale = false;
  await rt.tick();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(calls, 1, "live step skipped on a dirty (failed) compute");
  // new settings not yet taken by a compute: live waits for the book they produce
  R.liveBusy = false;
  rt.kick();
  await rt.tick();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(calls, 1, "live stepped on settings no compute has taken");
  // that compute is held back for memory (hard pressure): the live control runs on the current book meanwhile — it
  // never stops for as long as the pressure lasts (bug hunt, 13 Oct)
  const prevHard = process.env.CTS_CORE_MEM_HARD_MB;
  process.env.CTS_CORE_MEM_HARD_MB = "1000000000";
  try {
    for (let i = 0; i < 3; i++) {
      R.busy = false;
      await rt.cycle();
    }
    assert.equal(rt.status.computes, 0, "no compute under hard pressure");
    R.liveBusy = false;
    await rt.tick();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(calls, 2, "live held while the compute waits for memory");
  } finally {
    if (prevHard === undefined) delete process.env.CTS_CORE_MEM_HARD_MB;
    else process.env.CTS_CORE_MEM_HARD_MB = prevHard;
  }
  rt.stop();
});

it("overall mode does not compute the pending entries before every live step (only for the status, every 30 s)", async () => {
  // x02 profile, 7 Oct: computed before every step (Block books, symbol stats, signal acceptance) they held the loop
  // 0.5–1.6 s at a time and fed multi-second collector pauses — and overall mode never reads them
  const { CoreRuntime } = await import("./server/runtime.server.ts");
  const { CoreDb } = await import("./server/db.server.ts");
  const rt = new CoreRuntime(new CoreDb(":memory:"), { symbols: 1, grid: { tp: [0.018, 0.026, 0.035, 0.05] } } as never, { market: "synthetic" });
  const R = rt as unknown as Record<string, unknown>;
  let steps = 0;
  let pending = 0;
  rt.onLive = async () => {
    steps++;
  };
  const orig = (R.pendingEntriesGen as () => Generator<number, unknown>).bind(rt);
  R.pendingEntriesGen = function* () {
    pending++;
    return yield* orig();
  };
  const run = async (n: number) => {
    for (let i = 0; i < n; i++) {
      R.liveBusy = false;
      // each tick due for a control step (the idle interval passed; see "the live control step runs when …")
      R.controlSeen = null;
      R.paperStepped = true;
      R.resetUniverse = false;
      R.dirty = false;
      R.settingsStale = false;
      await rt.tick();
      await new Promise((r) => setTimeout(r, 0));
    }
  };
  rt.updateSettings({ live: { ...rt.settings.live, enabled: true, mode: "overall" } } as never);
  await run(5);
  assert.equal(steps, 5);
  assert.equal(pending, 1, "overall: once for the status, not before every step");
  // entries mode sends them: every step
  rt.updateSettings({ live: { ...rt.settings.live, mode: "entries" } } as never);
  await run(3);
  assert.equal(steps, 8);
  assert.equal(pending, 4, "entries: before every step");
  rt.stop();
});

it("raw candidate direction history is fed in slices without seeding accepted Block history: advance(t, max) feeds at most max entries a call, the lookups after it only what closed since", async () => {
  // x02 profile, 7 Oct: the paper step's first lookup replayed the whole run's feed in one block (1–4 s)
  const { CoreRuntime } = await import("./server/runtime.server.ts");
  const { CoreDb } = await import("./server/db.server.ts");
  const { CandidateDirectionBook } = await import("./sim/walkforward.ts");
  const rt = new CoreRuntime(new CoreDb(":memory:"), { symbols: 1, grid: { tp: [0.018, 0.026, 0.035, 0.05] } } as never, { market: "synthetic" });
  const R = rt as unknown as Record<string, unknown>;
  rt.wf.sideGateN = 8; // the direction gate reads the book (Block on or off)
  R.sim = { feed: Array.from({ length: 10 }, (_, i) => ({ exitT: i + 1, sym: "AAA-USDT", side: 1, kind: "normal", r: 0.01 })) };
  let fed = 0;
  const add = CandidateDirectionBook.prototype.add;
  CandidateDirectionBook.prototype.add = function (this: InstanceType<typeof CandidateDirectionBook>, e: never) {
    fed++;
    return add.call(this, e);
  };
  try {
    const books = (R.booksAt as () => ((t: number) => { book: { tailSum(k: string, n: number): { n: number; sum: number } } | null; direction: InstanceType<typeof CandidateDirectionBook> | null }) & { advance: (t: number, max: number) => boolean }).call(rt);
    assert.equal(books.advance(5, 2), false);
    assert.equal(fed, 2);
    assert.equal(books.advance(5, 2), false);
    assert.equal(books.advance(5, 2), true, "caught up to t");
    assert.equal(fed, 5, "only the entries closed by t");
    assert.equal(books.advance(3, 100), true, "never back");
    books(5);
    assert.equal(fed, 5, "a lookup after it feeds nothing again");
    books(10);
    assert.equal(fed, 10, "and later ones only what closed since");
    const context = books(10);
    assert.equal(context.direction!.tailSum(1, 8).n, 8);
    assert.ok(Math.abs(context.direction!.tailSum(1, 8).sum - .08) < 1e-12);
    assert.equal(context.book!.tailSum("all", 8).n, 0, "unaccepted candidates never seed accepted Block history");
  } finally {
    CandidateDirectionBook.prototype.add = add;
    rt.dispose();
  }
});

it("a target reached at tick time takes the lane out of the live control at once, as a stop does", async () => {
  const { CoreRuntime, crossedExit } = await import("./server/runtime.server.ts");
  const { CoreDb } = await import("./server/db.server.ts");
  // the rule, as the simulation exits: stop first, then the target unless trailing free with the trail armed
  assert.equal(crossedExit({ side: 1, stop: 95, target: 102 }, 102.1), 102);
  assert.equal(crossedExit({ side: 1, stop: 95, target: 102 }, 101), 0);
  assert.equal(crossedExit({ side: -1, stop: 105, target: 98 }, 97.9), 98);
  assert.equal(crossedExit({ side: 1, stop: 95, target: 102 }, 94), 95);
  assert.equal(crossedExit({ side: 1, stop: 95, target: 102, trailOn: true }, 103, true), 0, "trailing free: no target");
  assert.equal(crossedExit({ side: 1, stop: 95, target: 102, trailOn: true }, 103, false), 102);
  // the tick marks it: before, only the stop was checked and the lane kept its volume until the bar-closed compute
  const rt = new CoreRuntime(new CoreDb(":memory:"), { symbols: 1, grid: { tp: [0.018, 0.026, 0.035, 0.05] } } as never, { market: "synthetic" });
  const R = rt as unknown as Record<string, unknown>;
  const sym = "AAA-USDT";
  (R.candles as Map<string, CandleSeries>).set(sym, CandleSeries.fromCandles([{ t: Date.now() - 60_000, o: 100, h: 103, l: 100, c: 103, v: 1 }]));
  rt.paper.positions = [
    { cfg: "follow|ema@m15|tp2|sl5|tr0|h96", sym, side: 1, entry: 100, stop: 95, target: 102, entryT: 1, vol: 1 } as never,
  ];
  await rt.tick();
  const p = rt.paper.positions[0] as { stopHit?: number; hitPx?: number; mtm?: number };
  assert.ok(p.stopHit, "the target crossing was not marked");
  assert.equal(p.hitPx, 102, "the level crossed is the target");
  assert.ok(Math.abs((p.mtm ?? 0) - (0.02 - rt.settings.cost)) < 1e-9, "marked at the target, as it exits");
  rt.stop();
});

it("the live control step runs when what it acts on changed, otherwise once per idle interval (not every tick)", async () => {
  // x02 allocation profile, 7 Oct: the step rebuilt every lane of a 2,000-position book on every 100 ms tick — ~190 MB/s
  // of garbage and multi-second collector pauses, while the exchange book it acts on is re-read every live.syncMs
  const { CoreRuntime } = await import("./server/runtime.server.ts");
  const { CoreDb } = await import("./server/db.server.ts");
  const rt = new CoreRuntime(new CoreDb(":memory:"), { symbols: 1, grid: { tp: [0.018, 0.026, 0.035, 0.05] } } as never, { market: "synthetic" });
  const R = rt as unknown as Record<string, unknown> & { paper: { positions: unknown[] } };
  let steps = 0;
  rt.onLive = async () => {
    steps++;
  };
  rt.updateSettings({ live: { ...rt.settings.live, enabled: true, mode: "overall" } } as never);
  const tick = async () => {
    R.liveBusy = false;
    R.paperStepped = true;
    R.resetUniverse = false;
    R.dirty = false;
    R.settingsStale = false;
    await rt.tick();
    await new Promise((r) => setTimeout(r, 0));
  };
  await tick();
  assert.equal(steps, 1, "the first tick steps");
  await tick();
  await tick();
  assert.equal(steps, 1, "nothing changed: no step on the next ticks");
  // a paper step published a new book: at once
  R.paper.positions = [...R.paper.positions];
  await tick();
  assert.equal(steps, 2, "a new paper book steps at once");
  // a stop crossed at tick time (kept until a step takes it, also while one is in flight)
  R.controlUrgent = true;
  R.liveBusy = true;
  await rt.tick();
  assert.equal(steps, 2, "a step in flight is never overlapped");
  await tick();
  assert.equal(steps, 3, "the crossing steps once the step in flight is done");
  // a trailing stop moved: not sooner than CONTROL_TRAIL_MS after the last step
  R.controlTrail = true;
  await tick();
  assert.equal(steps, 3, "a trail move right after a step waits");
  (R.controlSeen as { at: number }).at -= 300;
  await tick();
  assert.equal(steps, 4, "a trail move steps after 250 ms");
  // live settings changed
  rt.updateSettings({ live: { ...rt.settings.live, ratio: 2 } } as never);
  R.settingsStale = false;
  await tick();
  assert.equal(steps, 5, "a live settings change steps at once");
  // idle: once per interval for the price-only effects
  await tick();
  assert.equal(steps, 5);
  (R.controlSeen as { at: number }).at -= 1_001;
  await tick();
  assert.equal(steps, 6, "the idle interval steps");
  rt.stop();
});

it("a cycle / tick timing change keeps the compute and the live control running (no stale pause)", async () => {
  const { CoreRuntime } = await import("./server/runtime.server.ts");
  const { CoreDb } = await import("./server/db.server.ts");
  const rt = new CoreRuntime(new CoreDb(":memory:"), { symbols: 1, grid: { tp: [0.018, 0.026, 0.035, 0.05] } } as never, { market: "synthetic" });
  const R = rt as unknown as Record<string, unknown>;
  let calls = 0;
  rt.onLive = async () => {
    calls++;
  };
  rt.updateSettings({ live: { ...rt.settings.live, enabled: true } } as never);
  R.paperStepped = true;
  R.resetUniverse = false;
  R.settingsStale = false;
  // the operator's 250 ms exchange cycle: a timing patch is not a compute change
  rt.updateSettings({ cycleMs: 250, tickMs: 100 } as never);
  rt.updateSettings({ cycleMs: 400, tickMs: 50 } as never);
  assert.equal(R.settingsStale, false, "a timing change marked the compute stale");
  await rt.tick();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(calls, 1, "the live step ran right after a timing change");
  assert.equal(rt.settings.cycleMs, 400);
  assert.equal(rt.settings.tickMs, 50);
  // a compute setting still marks it stale (the guard the timings no longer trip)
  R.liveBusy = false;
  rt.updateSettings({ gates: { ...rt.settings.gates, minPf: 1.07 } } as never);
  assert.equal(R.settingsStale, true);
  rt.stop();
});

it("a restart waits for the live step in flight (its open gets its stop) before the state is saved", async () => {
  const { CoreRuntime } = await import("./server/runtime.server.ts");
  const { CoreDb } = await import("./server/db.server.ts");
  const rt = new CoreRuntime(new CoreDb(":memory:"), { symbols: 1, grid: { tp: [0.018, 0.026, 0.035, 0.05] } } as never, { market: "synthetic" });
  const R = rt as unknown as Record<string, unknown>;
  let release!: () => void, entered!: () => void;
  const active = new Promise<void>((resolve) => { entered = resolve; });
  rt.onLive = () => { entered(); return new Promise<void>((r) => (release = r)); };
  rt.updateSettings({ live: { ...rt.settings.live, enabled: true } } as never);
  R.paperStepped = true;
  R.resetUniverse = false;
  R.settingsStale = false;
  await rt.tick();
  await active; // Detached sliced planning finishes before an order/protection step is considered in flight.
  assert.equal(R.liveBusy, true, "a step is in flight");
  rt.stop();
  assert.equal(await rt.liveSettled(30), false, "still in flight: not settled");
  const settled = rt.liveSettled(5_000);
  setTimeout(() => release(), 20);
  assert.equal(await settled, true, "settled once the step returned");
});

it("Micro on its own indications: Base evaluates the Micro indications (a focus without them left Micro with no set)", async () => {
  const { baseFocus } = await import("./server/runtime.server.ts");
  const { DEFAULT_SETTINGS } = await import("./config.ts");
  const micro = { tp: [0.002, 0.003], slOfTp: [1], trailOfTp: [0], trailSlOfTp: 1, minSl: 0.001, minTrail: 0.0005 };
  const on = baseFocus({ ...DEFAULT_SETTINGS, grid: { ...DEFAULT_SETTINGS.grid, micro } } as never);
  assert.ok(on.some((k) => k.startsWith("follow|mc-")), "the Micro indications are in the Base focus");
  for (const k of DEFAULT_SETTINGS.focus) assert.ok(on.includes(k), `${k} kept`);
  const own = baseFocus({ ...DEFAULT_SETTINGS, grid: { ...DEFAULT_SETTINGS.grid, micro: { ...micro, ownInds: false } } } as never);
  assert.equal(own.some((k) => k.startsWith("follow|mc-")), false, "Micro on every indication: nothing added");
  const off = baseFocus({ ...DEFAULT_SETTINGS, grid: { ...DEFAULT_SETTINGS.grid, micro: false } } as never);
  assert.equal(off.some((k) => k.startsWith("follow|mc-")), false, "Micro off: nothing added");
  // an empty focus means every combo already
  assert.deepEqual(baseFocus({ ...DEFAULT_SETTINGS, focus: [], grid: { ...DEFAULT_SETTINGS.grid, micro } } as never), []);
});

// ── progress reporting (runtime status, session / desk lines, UI) ─────────────────────────────────────────────
describe("progress reporting", () => {
  it("Main is one monotonic stage: refine (S2), evaluate (S3) and the final ranking (S5) never move it back", async () => {
    const { pipelineStage } = await import("./progress.ts");
    // before: S3 restarted Main at 0 after S2 reached 100 %, and S5 reported "Real 100 %" before the Real
    // simulation started at 0 %
    const seq = [
      { stage: "S2", done: 0, total: 4, label: "a" },
      { stage: "S2", done: 4, total: 4, label: "a" },
      { stage: "S3", done: 1, total: 8, label: "b" },
      { stage: "S3", done: 8, total: 8, label: "b" },
      { stage: "S5", done: 1, total: 1, label: "3 armed" },
    ].map(pipelineStage);
    assert.ok(seq.every((x) => x.stage === "Main"), JSON.stringify(seq));
    for (let i = 1; i < seq.length; i++) assert.ok(seq[i].fraction >= seq[i - 1].fraction, `step ${i}`);
    assert.equal(seq[seq.length - 1].fraction, 1);
    const exhaustive = [
      { stage: "SM", done: 0, total: 10, label: "cell 1" },
      { stage: "SM", done: 5, total: 10, label: "cell 5" },
      { stage: "SM", done: 10, total: 10, label: "cell 10" },
      { stage: "S5", done: 1, total: 1, label: "10 armed" },
    ].map(pipelineStage);
    assert.ok(exhaustive.every((x) => x.stage === "Main"), JSON.stringify(exhaustive));
    assert.deepEqual(exhaustive.map((x) => x.fraction), [0, 0.5, 1, 1]);
    assert.deepEqual(pipelineStage({ stage: "SP", done: 7, total: 10, label: "portfolio pass 2 · 7/10 candidates" }), {
      stage: "Main",
      fraction: 1,
      label: "portfolio pass 2 · 7/10 candidates",
    });
    assert.deepEqual(pipelineStage({ stage: "S1", done: 3, total: 6, label: "x" }), {
      stage: "Base",
      fraction: 0.5,
      label: "x",
    });
  });

  it("the overall bar follows the job's stages in order, never backwards, and reaches 1 at Realtime", async () => {
    const { overallOf, JOB_STAGES, DONE_STAGE } = await import("./progress.ts");
    for (const withBackfill of [true, false]) {
      let prev = 0;
      for (const [stage] of JOB_STAGES)
        for (const f of [0, 0.5, 1]) {
          const x = overallOf(stage, f, prev, withBackfill);
          assert.ok(x >= prev && x <= 1, `${stage} ${f}: ${x} after ${prev}`);
          prev = x;
        }
      assert.equal(overallOf("Paper", 1, 0, withBackfill), 1);
      assert.equal(overallOf(DONE_STAGE, 0, 0.3, withBackfill), 1);
      // a late report of an earlier stage never moves the bar back
      assert.equal(overallOf("Base", 0, 0.8, withBackfill), 0.8);
    }
    // a compute without a backfill batch starts at 0, not at the backfill's share
    assert.equal(overallOf("Base", 0, 0, false), 0);
    // out of range fractions are clamped
    assert.ok(overallOf("Real", 7, 0, true) <= 0.95);
  });

  it("the backfill line names the batch #/# of the run and the symbols loaded of the universe", async () => {
    const { backfillLabel, batchesOf } = await import("./progress.ts");
    // before: "AT-USDT · batch 8/50" — the loaded count over the symbol setting, called a batch
    // 13 symbols (12 + 1 forced) in batches of 5: 3 batches
    assert.equal(batchesOf(0, 13, 5), 3);
    assert.equal(batchesOf(1, 8, 5), 3);
    assert.equal(batchesOf(2, 3, 5), 3);
    assert.equal(backfillLabel("AT-USDT", 2, 3, 8, 13), "AT-USDT · batch 2/3 · symbols 8/13");
    // never over 100 %: a total below the loaded count (a stale universe) shows the loaded count
    assert.equal(backfillLabel("", 3, 2, 14, 13), "batch 3/3 · symbols 14/14");
  });

  it("a step of unknown length (paper, audit) estimates from its last run and never reports done early", async () => {
    const { estimatedFraction } = await import("./progress.ts");
    assert.equal(estimatedFraction(0, 100), 0);
    assert.equal(estimatedFraction(50, 100), 0.5);
    assert.equal(estimatedFraction(500, 100), 0.99);
    let prev = 0;
    for (let n = 1; n < 5000; n += 7) {
      const x = estimatedFraction(n, 0);
      assert.ok(x >= prev && x <= 0.9);
      prev = x;
    }
  });

  it("the UI lines show progress only while busy, the prehistoric bar uses the job's fraction", async () => {
    const { progressPercent, progressText, prehistPct, computeEta, clockOf } = await import("./progress.ts");
    // a finished compute (running) never keeps showing its last stage's fraction
    assert.equal(progressText({ state: "running", stage: "Signals", progress: 0, overall: 1 }), "");
    assert.equal(progressText({ state: "computing", stage: "Tapes", progress: 0.4, overall: 0.62 }), "Tapes 40.0% · job 62.0%");
    assert.equal(progressText({ state: "computing", stage: "Main", progress: 1, overall: 1 }), "Main 99.9% · job 99.9%",
      "a running compute cannot appear complete before its paper step closes");
    assert.equal(progressText({ state: "backfill", stage: "backfill", progress: 2 }), "backfill 100.0%");
    assert.equal(progressPercent(0.06123), "6.1%", "small continuous progress changes remain visible");
    const p = { ready: 5, loaded: 10, total: 12, complete: false };
    // before: the stage's own fraction (restarting at 0 on every stage) moved the bar backwards
    const a = prehistPct(p, { state: "computing", overall: 0.5, progress: 0.9 });
    const b = prehistPct(p, { state: "computing", overall: 0.6, progress: 0.1 });
    assert.ok(b >= a, `${a} → ${b}`);
    assert.equal(prehistPct(p, { state: "backfill", overall: 0.05, progress: 1 }), 42);
    assert.equal(prehistPct({ ...p, complete: true }, { state: "running" }), 100);
    // loaded above total never shows more than 100 %
    assert.ok(prehistPct({ ready: 13, loaded: 13, total: 12, complete: false }, { state: "computing", overall: 1 }) <= 100);
    assert.deepEqual(computeEta({ state: "computing", computeStartedAt: 1000, lastComputeMs: 5000 }, 3000), {
      elapsedMs: 2000,
      leftMs: 3000,
    });
    assert.equal(computeEta({ state: "running", computeStartedAt: 1000, lastComputeMs: 5000 }, 3000), null);
    assert.equal(clockOf(65_000), "1:05");
    assert.equal(clockOf(3_725_000), "1:02:05");
  });

  it("the Real stage's total is the steps the simulation really yields (the start is floored to the hour)", async () => {
    const { walkForwardSteps } = await import("./sim/walkforward.ts");
    const H = 3_600_000;
    // the newest bar 20 minutes past the hour: 6 h simulated start at the full hour 6 h 20 min before → 7 steps
    // (the old total ceil(6 / 1) = 6 ran the bar to 117 %)
    const nowT = 1_800_000_000_000 - (1_800_000_000_000 % H) + 20 * 60_000;
    const u = { nowT, baseTf: 1, bars: [] };
    assert.equal(walkForwardSteps(u as never, { simH: 6, stepH: 1 }), 7);
    assert.equal(walkForwardSteps({ ...u, nowT: nowT - 20 * 60_000 } as never, { simH: 6, stepH: 1 }), 6);
    // a step is at least one bar
    assert.equal(walkForwardSteps({ ...u, baseTf: 120 } as never, { simH: 6, stepH: 1 }), 4);
    // an explicit start: up to simH
    assert.equal(walkForwardSteps(u as never, { simH: 6, stepH: 1, startT: nowT - 3 * H }), 3);
  });
});

it("the drawdown-time limit scales with a config's history and never drops below gates.minDdtH (default 18 h)", async () => {
  const { ddtLimitH } = await import("./sim/walkforward.ts");
  const { DEFAULT_GATES } = await import("./config.ts");
  assert.equal(DEFAULT_GATES.minDdtH, 18);
  const H = 3_600_000;
  const t = 1_000 * H;
  const o = (minDdtH?: number) => ({ gates: { ...DEFAULT_GATES, maxDdtH: 35, minDdtH } }) as never;
  const tp = (hours: number) => ({ fromT: t - hours * H }) as never;
  // 24 h of history: 35 × 24 / 72 = 11.67 h — lifted to the 18 h floor
  assert.equal(ddtLimitH(o(18), tp(24), t, 336), 18);
  // 6 h of history: 2.9 h — lifted to 18 h
  assert.equal(ddtLimitH(o(18), tp(6), t, 336), 18);
  // 72 h of history: the full 35 h, the floor does not bind
  assert.equal(ddtLimitH(o(18), tp(72), t, 336), 35);
  // without a floor the scaled limit applies as before
  assert.ok(Math.abs(ddtLimitH(o(0), tp(24), t, 336) - 35 * 24 / 72) < 1e-9);
  assert.ok(Math.abs(ddtLimitH(o(undefined), tp(24), t, 336) - 35 * 24 / 72) < 1e-9);
});

// These tests isolate candidate-direction learning. Independently qualify the config itself on both sides;
// an empty candidate book can be immature, but an empty config record cannot authorize an entry.
const DIRECTION_GATE_AT = Date.UTC(2026, 8, 30, 12);
function directionGateQualificationRows(cfg: string, at = DIRECTION_GATE_AT): import("./domain/types.ts").Trade[] {
  const rows: import("./domain/types.ts").Trade[] = [];
  for (const side of [1, -1] as const) for (let i = 0; i < 40; i++) {
    const r = i % 5 === 0 ? -0.01 : 0.02;
    const entryT = at + (-20 + i / 3) * 3_600_000;
    rows.push({ cfg, sym: "A", side, entryT, exitT: entryT + 60_000,
      entry: 100, exit: 100 * (1 + side * r), r, mult: 1,
      reason: r > 0 ? "tp" : "sl", bars: 1, mfe: 0, mae: 0, kind: "normal" });
  }
  return rows;
}

it("candidate direction gating preserves rejected losses, recovery and downturn independently of accepted Block history", async () => {
  const { CoreRuntime } = await import("./server/runtime.server.ts");
  const { DEFAULT_BLOCK, DEFAULT_TOGGLES } = await import("./config.ts");
  const { INDICATIONS } = await import("./indications/registry.ts");
  const { blockBookOf } = await import("./sim/block.ts");
  const { bookFor, candidateDirectionFor, execDecision, feedBooks, makeTape } = await import("./sim/walkforward.ts");
  type Feed = import("./sim/walkforward.ts").BlockFeedEntry;
  const ind = INDICATIONS[0].id;
  const tp = makeTape("x", "magnet", ind, { tp: .02, sl: .02, trail: 0, hold: 32 }, "normal", ["A"], directionGateQualificationRows("x"), [], []);
  const rows = (r: number, accepted?: boolean, offset = 0): Feed[] => Array.from({ length: 8 }, (_, i) => ({
    cfg: "candidate", sym: "B", side: 1, kind: "normal", type: "normal", ind, entryT: DIRECTION_GATE_AT, exitT: DIRECTION_GATE_AT + offset + i + 1, r,
    ...(accepted === undefined ? {} : { accepted }),
  }));
  const cases = [
    { name: "rejected losses veto", feed: rows(-.01), ok: false },
    { name: "rejected wins recover", feed: [...rows(-.01, true), ...rows(.02, false, 8)], ok: true },
    { name: "rejected losses stop accepted winners", feed: [...rows(.02, true), ...rows(-.01, false, 8)], ok: false },
  ];
  for (const side of [1, -1] as const) for (const block of [false, true]) for (const windowAuto of [false, true]) for (const test of cases) {
    const feed = test.feed.map((row) => ({ ...row, side }));
    const rt = new CoreRuntime(new CoreDb(":memory:"), { symbols: 1, grid: { tp: [0.018, 0.026, 0.035, 0.05] } } as never, { market: "synthetic" });
    try {
      rt.wf = { ...rt.wf, lastN: 0, symGate: undefined, seatQuietH: 0, normalBaseMinPf: 0, sideGateN: 8,
        engineSideAccept: undefined, signalGuardN: 0, signalCluster: undefined, signalAccept: undefined, signalSideAccept: undefined,
        toggles: { ...DEFAULT_TOGGLES, normal: true, block, blockActive: false }, block: { ...DEFAULT_BLOCK, windowAuto } };
      const R = rt as unknown as { sim: unknown; booksAt: () => ((t: number) => {
        book: ReturnType<typeof bookFor>; direction: ReturnType<typeof candidateDirectionFor>;
      }) & { advance: (t: number, max: number) => boolean } };
      R.sim = { feed, trades: [] };
      const at = R.booksAt();
      while (!at.advance(DIRECTION_GATE_AT + 20, 2)) { /* the real runtime bounded cursor */ }
      const runtime = at(DIRECTION_GATE_AT + 20);
      const book = bookFor(rt.wf), direction = candidateDirectionFor(rt.wf);
      const acceptedReference = blockBookOf(rt.wf.block, false);
      for (const row of feed) { feedBooks(row, book, undefined, direction); feedBooks(row, acceptedReference); }
      for (const context of [runtime, { book, direction }]) {
        const decision = execDecision(tp, DIRECTION_GATE_AT + 20, rt.wf, { ...context, sym: "A", side });
        assert.equal(decision.ok, test.ok, `${test.name}: Block ${block}, auto ${windowAuto}`);
        if (!decision.ok) assert.equal(decision.why, "sideGate");
        assert.equal(execDecision(tp, DIRECTION_GATE_AT + 20, rt.wf, { ...context, sym: "A", side: -side }).ok, true, "opposite direction stays independent");
        assert.equal(context.direction!.tailSum(side, 8).n, 8);
        assert.deepEqual(context.direction!.tailSum(side, 8), direction!.tailSum(side, 8));
        if (context.book) {
          for (const key of ["all", "d:1", "d:-1", "s:B"])
            assert.deepEqual({ level: context.book.level(key, 8), tail: context.book.tailSum(key, 8), paused: context.book.paused(key) },
              { level: acceptedReference.level(key, 8), tail: acceptedReference.tailSum(key, 8), paused: acceptedReference.paused(key) }, "raw learning never contaminates accepted Block history");
          assert.equal(context.book.window, acceptedReference.window);
        } else assert.equal(block, false);
      }
    } finally { rt.dispose(); }
  }
});

it("candidate direction tails preserve supported last-N, unknown counts and explicit empty evidence", async () => {
  const { DEFAULT_TOGGLES } = await import("./config.ts");
  const { INDICATIONS } = await import("./indications/registry.ts");
  const { CandidateDirectionBook, candidateDirectionFor, defaultWalkForward, execDecision, makeTape } = await import("./sim/walkforward.ts");
  const tp = makeTape("x", "magnet", INDICATIONS[0].id, { tp: .02, sl: .02, trail: 0, hold: 32 }, "normal", ["A"], directionGateQualificationRows("x"), [], []);
  const o = { ...{ ...defaultWalkForward(DEFAULT_SETTINGS), wideEnabled: true }, lastN: 0, normalBaseMinPf: 0, sideGateN: 64,
    toggles: { ...DEFAULT_TOGGLES, normal: true, block: false, blockActive: false } };
  const direction = candidateDirectionFor(o)!;
  for (const side of [0, 2, -2, NaN, Infinity, -Infinity]) direction.add({ side, r: .5 });
  assert.deepEqual(direction.tailSum(1, 64), { n: 0, sum: 0 });
  assert.deepEqual(direction.tailSum(-1, 64), { n: 0, sum: 0 }, "invalid sides cannot alias Short");
  const decide = () => execDecision(tp, DIRECTION_GATE_AT + 1, o, { direction, book: null, sym: "A", side: 1 });
  assert.equal(candidateDirectionFor({ sideGateN: 0 }), null);
  assert.equal(decide().ok, true, "a valid empty record is immature");
  assert.deepEqual(execDecision(tp, DIRECTION_GATE_AT + 1, o, { book: null, sym: "A", side: 1 }), { ok: false, why: "sideGateUnavailable" });
  for (let i = 0; i < 63; i++) direction.add({ side: 1, r: -.01 });
  assert.equal(direction.tailSum(1, 64).n, 63); assert.equal(decide().ok, true, "the denominator remains64, not the immature count");
  direction.add({ side: 1, r: -.01 }); assert.equal(decide().ok, false, "exactly64 losing candidates veto");
  for (let i = 0; i < 64; i++) direction.add({ side: 1, r: .02 });
  assert.equal(direction.tailSum(1, 64).n, 64); assert.equal(decide().ok, true, "all64 old losses roll out");
  direction.add({ side: 1, r: NaN }); assert.equal(direction.tailSum(1, 64).n, 64); assert.equal(decide().ok, false, "unknown row counts and vetoes");
  for (const bad of [Infinity, -Infinity]) {
    const unknown = new CandidateDirectionBook(); unknown.add({ side: 1, r: bad });
    assert.equal(unknown.tailSum(1, 1).n, 1);
    assert.deepEqual(execDecision(tp, DIRECTION_GATE_AT + 1, { ...o, sideGateN: 1 }, { direction: unknown, sym: "A", side: 1 }), { ok: false, why: "sideGate" });
  }
  const overflow = new CandidateDirectionBook(); overflow.add({ side: 1, r: 1e308 }); overflow.add({ side: 1, r: 1e308 });
  assert.deepEqual(execDecision(tp, DIRECTION_GATE_AT + 1, { ...o, sideGateN: 2 }, { direction: overflow, sym: "A", side: 1 }), { ok: false, why: "sideGate" });
});

it("closed signal candidates still teach the raw engine direction gate while open marks teach no history", async () => {
  const { DEFAULT_BLOCK, DEFAULT_TOGGLES } = await import("./config.ts");
  const { INDICATIONS } = await import("./indications/registry.ts");
  const { acceptKey, SignalGuard, sideAcceptKey } = await import("./signals.ts");
  const { bookFor, candidateDirectionFor, defaultWalkForward, execDecision, feedBooks, makeTape } = await import("./sim/walkforward.ts");
  const o = { ...{ ...defaultWalkForward(DEFAULT_SETTINGS), wideEnabled: true }, lastN: 0, normalBaseMinPf: 0, sideGateN: 1,
    toggles: { ...DEFAULT_TOGGLES, normal: true, block: true, blockActive: false }, block: { ...DEFAULT_BLOCK } };
  const book = bookFor(o)!, direction = candidateDirectionFor(o)!, guard = new SignalGuard();
  const row = { sym: "B", side: 1, r: -.02, ind: "sig-ema-trend-s@m15", kind: "signal", type: "normal", cfg: "follow|sig-ema-trend-s@m15|candidate", entryT: DIRECTION_GATE_AT + 1, exitT: DIRECTION_GATE_AT + 2 };
  feedBooks(row, book, guard, direction);
  assert.deepEqual(direction.tailSum(1, 1), { n: 1, sum: -.02 });
  assert.equal(book.tailSum("all", 64).n, 0);
  assert.equal(guard.acceptStats(sideAcceptKey(1), DIRECTION_GATE_AT + 3, 24).n, 0,
    "raw candidate direction evidence cannot enter the shared post-Base record");
  const ownKey = acceptKey(row.ind, row.sym, row.side, row.type, row.cfg);
  assert.equal(guard.acceptStats(ownKey, DIRECTION_GATE_AT + 3, 24).n, 1,
    "the exact config's candidate learning remains independent");
  feedBooks({ ...row, entryT: DIRECTION_GATE_AT + 3, exitT: DIRECTION_GATE_AT + 4, r: .5, accepted: true, open: true }, book, guard, direction);
  assert.deepEqual(direction.tailSum(1, 64), { n: 1, sum: -.02 });
  assert.equal(book.tailSum("all", 64).n, 0);
  assert.equal(guard.acceptStats(sideAcceptKey(1), DIRECTION_GATE_AT + 5, 24).n, 0);
  assert.equal(guard.acceptStats(ownKey, DIRECTION_GATE_AT + 5, 24).n, 1);
  const engine = makeTape("x", "magnet", INDICATIONS[0].id, { tp: .02, sl: .02, trail: 0, hold: 32 }, "normal", ["A"], directionGateQualificationRows("x"), [], []);
  assert.deepEqual(execDecision(engine, DIRECTION_GATE_AT + 5, o, { book, direction, guard, sym: "A", side: 1 }), { ok: false, why: "sideGate" });
  const signal = makeTape("s", "follow", row.ind, { tp: .02, sl: .02, trail: 0, hold: 32 }, "normal", ["A"], [], [], []);
  const decision = execDecision(signal, DIRECTION_GATE_AT + 5, { ...o, signalOwnBase: true }, { book, direction, guard, sym: "A", side: 1 });
  assert.ok(decision.ok || !["sideGate", "sideGateUnavailable"].includes(decision.why), "the engine-only gate never vetoes signal entries; their own gates stay intact");
  feedBooks({ ...row, entryT: DIRECTION_GATE_AT + 3, exitT: DIRECTION_GATE_AT + 6, r: .01, accepted: true }, book, guard, direction);
  assert.equal(guard.acceptStats(sideAcceptKey(1), DIRECTION_GATE_AT + 7, 24).n, 1,
    "only the settled accepted Signal reaches the shared post-Base record");
});

it("pending-entry cached books use rejected candidate losses and recovery without waiving live qualification", async () => {
  const { CoreRuntime } = await import("./server/runtime.server.ts");
  const { DEFAULT_TOGGLES } = await import("./config.ts");
  const { INDICATIONS } = await import("./indications/registry.ts");
  const { makeTape } = await import("./sim/walkforward.ts");
  const rt = new CoreRuntime(new CoreDb(":memory:"), { symbols: 1, grid: { tp: [0.018, 0.026, 0.035, 0.05] } } as never, { market: "synthetic" });
  try {
    rt.wf = { ...rt.wf, lastN: 0, symGate: undefined, normalBaseMinPf: 0, sideGateN: 8,
      toggles: { ...DEFAULT_TOGGLES, normal: true, block: false, blockActive: false } };
    rt.status.lastBarT = DIRECTION_GATE_AT; // pending eligibility is evaluated at this bar's next open.
    const ind = INDICATIONS[0].id;
    const tp = makeTape("magnet|" + ind + "|pending", "magnet", ind, { tp: .02, sl: .02, trail: 0, hold: 32 }, "normal", ["A"], directionGateQualificationRows("magnet|" + ind + "|pending"), [], [{ sym: "A", side: 1 }]);
    const feed = Array.from({ length: 8 }, (_, i) => ({ sym: "B", side: 1, cfg: "candidate", kind: "normal", entryT: DIRECTION_GATE_AT, exitT: DIRECTION_GATE_AT + i + 1, r: -.01, accepted: false }));
    (rt as unknown as { sim: unknown }).sim = { feed, trades: [] };
    rt.tapes = [tp]; rt.paper.selected = [tp.id];
    assert.deepEqual(rt.pendingEntries(), []);
    assert.equal(rt.status.paperSkips?.["pending:exec:sideGate"], 1);
    feed.push(...Array.from({ length: 8 }, (_, i) => ({ ...feed[0], exitT: DIRECTION_GATE_AT + i + 9, r: .02 })));
    assert.deepEqual(rt.pendingEntries(), []);
    assert.equal(rt.status.paperSkips?.["pending:exec:sideGate"], undefined, "the cached cursor sees rejected winning recovery");
    assert.equal(rt.status.paperSkips?.["pending:liveValidation"], 1, "recovery does not manufacture model/owned execution qualification");
    assert.deepEqual(rt.pendingEntries(), []);
    assert.equal(rt.status.paperSkips?.["pending:liveValidation"], 1, "repeated lookup does not replay old losing candidates");
  } finally { rt.dispose(); }
});
