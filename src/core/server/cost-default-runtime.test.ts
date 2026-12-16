import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { minimumStopFraction } from "../protection-policy.ts";
import { DEFAULT_SETTINGS, RT_COST, type SettingsPatch } from "../config.ts";
import { liveTrades, type LedgerRow } from "../statistics.ts";
import { DEFAULT_MODEL_FEES, MAX_MODEL_RT_COST, roundTripCostFromFees } from "../model-cost.ts";
import { CoreDb } from "./db.server.ts";
import { CoreRuntime } from "./runtime.server.ts";
import { LANE_MIN } from "../sim/backtest.ts";
import { HIST_MIN_TP } from "../signal-hist.ts";
import { POSITION_COST_RT, POSITION_COST_STRESS_RT } from "../model-cost.ts";
import {
  GENERAL_RANGE, LONG_RANGE, MICRO_RANGE, MICRO_TP, MINIMAL_PLUS_RANGE, MINIMAL_RANGE, SHORT_RANGE,
  FORMER_MICRO_TP, MICRO_SL, MICRO_STOP_STEPS, PREVIOUS_MICRO_TP,
  forEachMicro, microNetTps, microPriceTp, microSlFloor, rangeTpLabel,
} from "../minimal-coord.ts";

const formerModel = { cost: 0.002, fees: { taker: 0.0005, maker: 0.0002, slippage: 0.0005 } };
const runtimes: CoreRuntime[] = [];
afterEach(() => { for (const runtime of runtimes.splice(0)) runtime.dispose(); });

it("step PF leaf edits preserve enabled, ratio, maximum and unrelated gate settings", () => {
  const { runtime } = fixture(undefined, 38);
  runtime.updateSettings({ gates: { stepPf: { enabled: true, ratio: 0.35, max: 1.6, autoPfRatio: 7 } } });
  const minPf = runtime.settings.gates.minPf;
  runtime.updateSettings({ gates: { stepPf: { ratio: 0.4 } } });
  assert.deepEqual(runtime.settings.gates.stepPf, { enabled: true, ratio: 0.4, max: 1.6, mode:"auto", maxStepPct:3.5, autoPfRatio:7 });
  runtime.updateSettings({ gates: { stepPf: { enabled: false } } });
  assert.deepEqual(runtime.settings.gates.stepPf, { enabled: false, ratio: 0.4, max: 1.6, mode:"auto", maxStepPct:3.5, autoPfRatio:7 });
  assert.equal(runtime.settings.gates.minPf, minPf);
  assert.deepEqual(runtime.wf.gates?.stepPf, runtime.settings.gates.stepPf);
});

function fixture(settings?: SettingsPatch, version = 33, presets?: unknown[]) {
  const db = new CoreDb(":memory:");
  db.kvSet("positionWindows20261111V1",true); // isolate the historical fee-policy migration under test
  db.kvSet("wfCapsV", version);
  db.kvSet("ddtMax35", true);
  if (settings) db.kvSet("settings", settings);
  if (presets) db.kvSet("presets", presets);
  const runtime = new CoreRuntime(db, undefined, { market: "synthetic", priceStream: null });
  runtime.stop();
  runtimes.push(runtime);
  return { db, runtime };
}

describe("modeled position cost defaults and migration", () => {
  it("fresh defaults use the 0.08% taker plus 20% fee-relative slippage model", () => {
    const { runtime } = fixture();
    assert.ok(Math.abs(RT_COST - 0.00192) < 1e-15);
    assert.equal(DEFAULT_SETTINGS.cost, RT_COST);
    assert.deepEqual(DEFAULT_SETTINGS.fees, DEFAULT_MODEL_FEES);
    assert.equal(roundTripCostFromFees(DEFAULT_SETTINGS.fees), RT_COST);
    assert.equal(runtime.settings.cost, RT_COST);
    assert.deepEqual(runtime.settings.fees, DEFAULT_SETTINGS.fees);
    assert.equal(LANE_MIN.tp, +(RT_COST * 3).toFixed(6), "short-lane ATR target floor follows the modeled transaction cost");
    assert.equal(POSITION_COST_RT, 0.002);
    assert.equal(POSITION_COST_STRESS_RT, 0.004);
    assert.equal(HIST_MIN_TP, POSITION_COST_RT * 5, "the historic Signal floor follows the PositionCost baseline");
  });

  it("fee-only edits derive one round-trip model value; an explicit cost stays authoritative", () => {
    const { runtime } = fixture();
    const changedFees = { ...DEFAULT_MODEL_FEES, taker: 0.0006 };
    runtime.updateSettings({ fees: changedFees });
    assert.ok(Math.abs(runtime.settings.cost - roundTripCostFromFees(changedFees)) < 1e-15);
    runtime.updateSettings({ cost: 0.0021, fees: DEFAULT_MODEL_FEES });
    assert.equal(runtime.settings.cost, 0.0021);
    runtime.updateSettings({ cost: 0.001 });
    assert.equal(runtime.settings.cost, 0.001, "lower explicit modeled costs remain authoritative");
  });

  it("omitted Micro helper costs use the model default while targets keep their fixed basis and the initial SL floor follows costs", () => {
    assert.equal(microPriceTp(0.002, MICRO_RANGE), 0.002);
    assert.equal(microSlFloor({ minSlNet: 0.002 }), +(0.002 + RT_COST).toFixed(8));
    assert.equal(rangeTpLabel(0.002 + RT_COST, "mc"), "0.39 % (net 0.20 %)");
    const netRange = { tp: [0.0015, 0.002, 0.003], minNetOfCost: 1 };
    assert.deepEqual(microNetTps(netRange), [0.002, 0.003]);
    assert.deepEqual(microNetTps(netRange, 0.002), [0.002, 0.003]);
    const floor = minimumStopFraction(RT_COST);
    const targets: number[] = [];
    const original = structuredClone(MICRO_RANGE);
    forEachMicro({ holdH: [1], micro: MICRO_RANGE }, (tp, _sl, trail) => {
      if (trail === 0) targets.push(tp);
    });
    assert.deepEqual([...new Set(targets)], [...MICRO_TP]);
    assert.deepEqual(MICRO_RANGE, original, "cost helpers cannot rewrite the configured net target distances");
    assert.deepEqual(MICRO_TP, [0.001, 0.0015, 0.002, 0.0025, 0.003, 0.0035, 0.004, 0.0045, 0.005, 0.0055, 0.006]);
    assert.deepEqual([MINIMAL_RANGE, SHORT_RANGE, GENERAL_RANGE, LONG_RANGE, MINIMAL_PLUS_RANGE]
      .map((range) => [range.tp[0], range.tp.at(-1), range.minSl, range.minTrail]), [
      [0.008, 0.016, floor, 0.003],
      [0.018, 0.028, floor, 0.002],
      [0.03, 0.044, floor, 0.004],
      [0.046, 0.064, floor, 0.006],
      [0.004, 0.01, floor, 0.001],
    ]);
    assert.equal(microPriceTp(0.002, { ...MICRO_RANGE, tpNetOfCost: true }, 0.002), 0.004, "explicit net-target mode adds the modeled cost");
  });

  it("v34 moves the exact former factory tuple once, including legacy preset copies", () => {
    const custom = { ...formerModel, cost: 0.0021 };
    const { db, runtime } = fixture({ ...structuredClone(formerModel), symbols: 7 }, 33, [
      { id: "factory", settings: structuredClone(formerModel), wf: { lastN: 25 }, metrics: { pf: 1.3 } },
      { id: "custom", settings: structuredClone(custom), wf: { lastN: 30 }, metrics: { pf: 1.7 } },
      { id: "absent", settings: { symbols: 11 }, wf: {}, metrics: { pf: 1.4 } },
    ]);
    assert.equal(runtime.settings.cost, RT_COST);
    assert.deepEqual(runtime.settings.fees, DEFAULT_SETTINGS.fees);
    assert.equal(runtime.settings.symbols, 7);
    assert.equal(db.kvGet<number>("wfCapsV"), 40);
    const presets = db.kvGet<Array<{ id: string; settings: SettingsPatch; wf: unknown; metrics: unknown }>>("presets")!;
    assert.deepEqual(presets[0], {
      id: "factory", settings: { cost: RT_COST, fees: DEFAULT_SETTINGS.fees }, wf: { lastN: 25 },
      metrics: { pf: null, pfBasis: "unavailable", noLoss: null, pfConvention: "unavailable",
        source: "Previous result — validation policy changed; re-evaluate for current results — Micro/Minimal Base Last-N changed; re-evaluate for current results — Base PF defaults changed; re-evaluate for current results — range PF evaluation floors changed; re-evaluate for current results" },
    });
    assert.deepEqual(db.kvGet<{ presets: Array<{ metrics: unknown }> }>("validationLast12BackupV1")!.presets[0].metrics,
      { pf: 1.3 }, "the old PF is retained in the migration backup, but is not current evidence");
    assert.deepEqual(presets[1].settings, custom);
    assert.deepEqual(presets[2].settings, { symbols: 11 });
  });

  it("preserves custom cost, custom fee components and partial saved provenance", () => {
    const alternatives: SettingsPatch[] = [
      { ...structuredClone(formerModel), cost: 0.0021 },
      { ...structuredClone(formerModel), fees: { ...formerModel.fees, taker: 0.0006 } },
      { ...structuredClone(formerModel), fees: { ...formerModel.fees, maker: 0.0001 } },
      { ...structuredClone(formerModel), fees: { ...formerModel.fees, slippage: 0.0004 } },
      { cost: formerModel.cost },
      { fees: structuredClone(formerModel.fees) },
      { cost: formerModel.cost, fees: { slippage: formerModel.fees.slippage } },
    ];
    for (const settings of alternatives) {
      const before = structuredClone(settings);
      const { db, runtime } = fixture(settings);
      const persisted = db.kvGet<SettingsPatch>("settings")!;
      assert.equal(persisted.minSlDistancePct, 0.1);
      assert.equal(persisted.grid?.completeProcessing, true);
      if (before.cost !== undefined) assert.equal(persisted.cost, before.cost, "an explicit saved cost remains authoritative");
      for (const [key, value] of Object.entries(before.fees ?? {}))
        assert.deepEqual(persisted.fees?.[key as keyof typeof before.fees], value, `saved fee component ${key} is retained`);
      assert.equal(persisted.cost, runtime.settings.cost, "persisted effective cost matches the normalized runtime policy");
    }
    const { runtime } = fixture(structuredClone(formerModel), 34);
    assert.equal(runtime.settings.cost, formerModel.cost, "saved custom model costs are never silently discounted");
    assert.deepEqual(runtime.settings.fees, { ...DEFAULT_MODEL_FEES, ...formerModel.fees, slippageRatio: undefined });
  });

  it("uses the canonical default only for unmeasured ledger fees and preserves measured fill costs", () => {
    const rows: LedgerRow[] = [
      { coid: "TAGNa", sym: "A-USDT", side: 1, kind: "O", qty: 1, px: 100, status: "ok", at: 1 },
      { coid: "TAGXb", sym: "A-USDT", side: 1, kind: "X", qty: 1, px: 100, status: "ok", at: 2 },
    ];
    assert.ok(Math.abs(liveTrades(rows, 3)[0].r + RT_COST) < 1e-15);
    assert.equal(liveTrades(rows, 3, formerModel.cost)[0].r, -formerModel.cost, "explicit historical costs remain explicit");
    const measured = rows.map((row) => ({ ...row, fee: 0.04, feeKnown: 1 }));
    assert.equal(liveTrades(measured, 3)[0].r, -0.0008);
    assert.deepEqual(liveTrades(measured, 3), liveTrades(measured, 3, formerModel.cost));
    const free = measured.map((row) => ({ ...row, fee: 0 }));
    assert.equal(liveTrades(free, 3)[0].r, 0, "confirmed zero commissions do not receive modeled replacement fees");
    assert.ok(Math.abs(liveTrades(free.map((row) => ({ ...row, feeKnown: null })), 3)[0].r + RT_COST) < 1e-15);
  });
});

it("migrates only the exact former factory fee tuple and keeps its backup", () => {
  const old = { cost: .0015, fees: { taker: .0005, maker: .0002, slippage: .00025 } };
  const { db, runtime } = fixture(structuredClone(old), 37);
  assert.equal(runtime.settings.cost, RT_COST);
  assert.deepEqual(runtime.settings.fees, DEFAULT_MODEL_FEES);
  assert.deepEqual(db.kvGet<{settings: unknown}>("feePolicyBeforeV38")?.settings, old);
});

it("moves the exact former automatic 10% tuple once, retaining a deliberate manual allowance", () => {
  const prior={...DEFAULT_MODEL_FEES,slippageRatio:.1};
  const {runtime,db}=fixture({fees:prior,cost:.00176},38);
  assert.equal(runtime.settings.cost, RT_COST);
  assert.equal(runtime.settings.fees.slippageRatio,.2);
  assert.ok(db.kvGet("feeRatio20BackupV1"));
  assert.equal(fixture({fees:{...prior,mode:"manual"},cost:.00176},38).runtime.settings.cost,.00176);
  assert.equal(fixture({fees:{...prior,entry:"maker"}},38).runtime.settings.cost,roundTripCostFromFees({...prior,entry:"maker"}));
});

it("migrates only untouched Micro market-distance defaults and preserves exact custom grids", () => {
  const legacyGrid = {
    ...structuredClone(MICRO_RANGE), tp: [...PREVIOUS_MICRO_TP], tpNetOfCost: true,
    slOfTp: [...MICRO_SL], slSteps: undefined, maxSlRatio: undefined,
  };
  const customGrid = {
    tp: [0.002, 0.003], tpNetOfCost: true, slOfTp: [0.75, 1.25, 2.5],
  };
  const settings = { grid: { micro: legacyGrid }, gates: { rangeMinPf: { micro: 1.05 } } } as SettingsPatch;
  const presets = [
    { id: "factory-micro", settings: structuredClone(settings), metrics: { pf: 1.4, gp: 42, gl: 30 }, wf: {} },
    { id: "custom-micro", settings: { grid: { micro: customGrid } }, metrics: { pf: 1.6 }, wf: {} },
  ];
  const { db, runtime } = fixture(settings, 40, presets);
  const saved = db.kvGet<SettingsPatch>("settings")!;
  const savedMicro = saved.grid?.micro;
  assert.ok(savedMicro);
  assert.deepEqual(savedMicro.tp, MICRO_TP);
  assert.equal(savedMicro.tpNetOfCost, false);
  assert.deepEqual(savedMicro.slSteps, MICRO_STOP_STEPS);
  assert.equal(savedMicro.maxSlRatio, 4);
  assert.equal(saved.gates?.rangeMinPf?.micro, 0.9);
  const rows = db.kvGet<Array<{ id: string; settings: SettingsPatch; metrics?: Record<string, unknown> }>>("presets")!;
  const customMicro = rows[1].settings.grid?.micro;
  assert.ok(customMicro);
  assert.deepEqual(customMicro.tp, customGrid.tp, "operator TP grid remains unchanged");
  assert.deepEqual(customMicro.slOfTp, customGrid.slOfTp, "operator ratio grid remains unchanged");
  assert.equal(customMicro.tpNetOfCost, true, "custom net-target mode remains unchanged");
  assert.equal(rows[0].metrics?.pf, null, "results from the old Micro units are not current performance evidence");
  const backup = db.kvGet<{ settings: SettingsPatch }>("microMarketDistanceGridBackupV1")?.settings;
  const backupMicro = backup?.grid?.micro;
  assert.ok(backupMicro);
  assert.deepEqual(backupMicro.tp, PREVIOUS_MICRO_TP);
  assert.equal(backupMicro.tpNetOfCost, true);
  assert.deepEqual(backupMicro.slOfTp, MICRO_SL);
  db.kvSet("settings", { ...saved, grid: { ...saved.grid, micro: { ...saved.grid?.micro, tp: [0.002, 0.004] } } });
  runtime.dispose();
  const secondRuntime = new CoreRuntime(db, undefined, { market: "synthetic", priceStream: null });
  secondRuntime.stop();
  const finalMicro = db.kvGet<SettingsPatch>("settings")?.grid?.micro;
  assert.ok(finalMicro);
  assert.deepEqual(finalMicro.tp, [0.002, 0.004], "migration marker prevents a second rewrite");
  secondRuntime.dispose();
});

it("measured partial prices use role fees without modeled slippage or duplicate opening commissions", () => {
  const fees={...DEFAULT_MODEL_FEES,entry:"maker" as const,exit:"taker" as const};
  const rows: LedgerRow[]=["O","R","X"].map((kind,i)=>({kind,coid:"TAG"+kind,sym:"A-USDT",side:1,qty:i?1:2,
    px:99,fillPx:100,status:"ok",at:i+1,...(i===2 && {fee:0,feeKnown:1})}));
  const result=liveTrades(rows,3,roundTripCostFromFees(fees),fees);
  assert.equal(result.length,2);
  assert.ok(Math.abs(result[0].r+.0013)<1e-14);
  assert.ok(Math.abs(result[1].r+.0005)<1e-14);
  assert.deepEqual(result.map(x=>x.unitR),[null,null]);
});
