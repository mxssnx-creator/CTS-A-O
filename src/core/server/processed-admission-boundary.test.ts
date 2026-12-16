import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DEFAULT_PROTECT, DEFAULT_SETTINGS } from "../config.ts";
import type { OpenPosition, Trade } from "../domain/types.ts";
import { defaultWalkForward, makeTape, positionMult, processedMinPfForTape, walkForward } from "../sim/walkforward.ts";
import { CoreDb } from "./db.server.ts";
import { CoreRuntime } from "./runtime.server.ts";
import type { NativeProcessedStageAdapter } from "./processed-stage-adapter.ts";

process.env.CTS_CORE_STATE = "off";
process.env.CTS_CORE_AUTOSTART = "0";
const H = 3_600_000, T = Math.floor(Date.now() / H) * H, SYM = "AAA-USDT";
const CFG = "follow|rsi-mom-14-25@m15|tp2.6|sl3.9|tr0|h32|sh";
const HELD = "follow|ema-9-21@m15|tp2.6|sl3.9|tr0|h32|mn";

for (const mode of ["full", "fast"] as const) test(`${mode}: native stage policy persists predecessor admission and preserves held protection`, () => {
  const dir = mkdtempSync(join(tmpdir(), "cts-processed-admission-"));
  const db = new CoreDb(":memory:", { statePath: join(dir, "state.json") });
  const rt = new CoreRuntime(db, { gates: { positionWindows:null,minTrades: 1 }, live: { liveLastN: 0 } },
    { market: "synthetic", priceStream: null });
  rt.stop();
  try {
    rt.wf = { ...defaultWalkForward({...DEFAULT_SETTINGS,gates:{...DEFAULT_SETTINGS.gates,positionWindows:null}}), rangeGate: undefined,
      processedStages: { validationN: 2, realN: 2,
        ...(mode === "fast" ? { blocks: { real: { long: 2, short: 1, minimal: 1,
          shortPolarity: "positive" as const, minimalPolarity: "positive" as const } } } : {}) } };
    const raw: Trade[] = Array.from({ length: 30 }, (_, i) => ({
      cfg: CFG, sym: SYM, side: 1, entryT: T - 3 * H + i * 60_000, exitT: T - 2 * H + i * 60_000,
      entry: 100, exit: 102, r: .02, unitR: .02, mult: 1, vol: 1, kind: "normal", reason: "tp",
      bars: 1, mfe: 0, mae: 0,
    }));
    const open: OpenPosition = { cfg: CFG, sym: SYM, side: 1, entryI: 0, entryT: T, entry: 100,
      stop: 96.1, target: 102.6, peak: 100, trailOn: false, mtm: 0 };
    rt.tapes = [makeTape(CFG, "follow", "rsi-mom-14-25@m15", { ...DEFAULT_PROTECT, tag: "sh" },
      "normal", [SYM], raw, [open], [{ sym: SYM, side: 1 }])];
    const u = { bars: [], caches: [], startT: T - 24 * H, endT: T, splitT: T - 12 * H, nowT: T, baseTf: 15 } as never;
    rt.sim = walkForward(u, [], { ...rt.wf, simH: 12, preH: 12 });
    rt.sim.validated = [CFG];
    const held = { ...open, cfg: HELD, entryT: T - H, vol: 1, level: 0 };
    rt.paper.positions = [held];
    rt.paper.selected = [CFG];
    const hooks = rt as unknown as {
      lastSelection: unknown;
      candles: Map<string, { lastT(): number }>;
      stepPaper(): void;
      stepPaperGen(fast: { opens: ReadonlyMap<string, readonly OpenPosition[]>; t: number; refreshHeld: boolean }): Generator<number, void>;
      coordOf(): null;
    };
    hooks.lastSelection = { picks: [{ id: CFG, score: 1 }], eligible: 1 };
    if (mode === "full") hooks.stepPaper();
    else for (const _ of hooks.stepPaperGen({ opens: new Map([[CFG, [open]]]), t: T, refreshHeld: true })) { /* drain */ }
    assert.deepEqual(rt.paper.positions.map(p => [p.cfg, p.entryT, p.stop, p.target, p.vol, p.processedStage]),
      [[CFG, open.entryT, open.stop, open.target, 1, "postBase"],
        [HELD, held.entryT, held.stop, held.target, held.vol, undefined]]);
    assert.equal(rt.status.paperSkips?.["exec:processedUnavailable"] ?? 0, 0);
    assert.equal(rt.db.kvGet<{version:number;book:{basis:string;open:unknown[]}}>("processedNativePaperV1")?.book.open.length, 1);
    const gate = rt.livePromotionGate({ cfg: CFG, sym: SYM, side: 1, entryT: T }, T);
    assert.equal(gate.ok, false);
    assert.equal(gate.processed?.stage, "postBase");
    assert.equal(gate.processed?.state, "insufficient");
    hooks.candles = new Map([[SYM, { lastT: () => T - 60_000 }]]);
    rt.status.lastBarT = T - 60_000;
    hooks.coordOf = () => null;
    assert.deepEqual(rt.pendingEntries(), []);
    assert.equal(rt.status.paperSkips?.["pending:liveValidation"], 1);

    const native = (rt as unknown as { nativeProcessedStages(): NativeProcessedStageAdapter | null }).nativeProcessedStages();
    assert.ok(native);
    const minPf = native.snapshot().book.open[0].policy.minPf;
    const tp = rt.tapes[0];
    for (let i = 0; i < 10; i++) {
      const at = T + 1 + 2 * i;
      const admitted = native.enter(tp, SYM, 1, at, minPf);
      native.settle(admitted.entryId, at + 1, .02);
    }
    const entryT = T + 40;
    const future = { cfg: CFG, sym: SYM, side: 1, entryT };
    assert.equal(native.preview(tp, SYM, 1, entryT, minPf)!.stage, "active");
    const unadmitted = rt.livePromotionGate(future, entryT);
    assert.equal(unadmitted.ok, false);
    assert.deepEqual(unadmitted.processed, { stage: null, state: "unknown", n: 0, pf: null });
    const admitted = native.enter(tp, SYM, 1, entryT, minPf);
    assert.equal(admitted.stage, "active");
    const frozen = rt.livePromotionGate(future, entryT);
    assert.equal(frozen.processed?.stage, "active");
    assert.equal(frozen.processed?.n, mode === "fast" ? 4 : 2);
    assert.equal(rt.livePromotionGate({ cfg: CFG, sym: SYM, side: 1 }, entryT).ok, false,
      "the current time cannot stand in for an unspecified parent entry");
    native.settle(admitted.entryId, entryT + 1, .02);
    assert.equal(rt.livePromotionGate(future, entryT + 2).ok, false, "a settled parent cannot send a fresh order");
  } finally { rt.dispose(); db.db.close(); rmSync(dir, { recursive: true, force: true }); }
});

for (const confirmation of ["off", "missing", "passed"] as const)
test("native Paper keeps Real evidence before Exec allocation · price confirmation " + confirmation, () => {
  const dir = mkdtempSync(join(tmpdir(), "cts-processed-portfolio-"));
  const db = new CoreDb(":memory:", { statePath: join(dir, "state.json") });
  const rt = new CoreRuntime(db, { gates: { positionWindows: null, minTrades: 1 }, live: { liveLastN: 0 } },
    { market: "synthetic", priceStream: null });
  rt.stop();
  try {
    const configs = [CFG, HELD];
    rt.wf = { ...defaultWalkForward({ ...DEFAULT_SETTINGS, gates: { ...DEFAULT_SETTINGS.gates, positionWindows: null } }),
      rangeGate: undefined, basePassed: new Set(configs.map(cfg => cfg.split("|").slice(0, 2).join("|"))),
      maxOpen: 1, maxPerSymbol: 1, maxPerSide: 1, processedStages: { validationN: 1, realN: 1, execN: 1, execPullback: confirmation !== "off" } };
    if (confirmation === "passed") {
      Object.assign(rt.settings.live, { enabled: true, mode: "overall" });
      Object.assign(rt.wf, { maxOpen: 0, maxPerSymbol: 0, maxPerSide: 0 });
      rt.settings.tfMin = 1;
      const minutes = { n: 10, t: Array.from({length: 10}, (_, i) => T - (10-i)*60_000),
        o: [100,100,100,100,100,101,101,101,101,101], c: Array(10).fill(100.6), lastC: () => 100.6, lastT: () => T-60_000 };
      Object.assign(rt, { candles: new Map([[SYM, minutes]]) });
    }
    const protect = { ...DEFAULT_PROTECT, tag: "sh" as const };
    const openRows = configs.map((cfg): OpenPosition => ({ cfg, sym: SYM, side: 1, entryI: 0, entryT: T, entry: 100,
      stop: 96.1, target: 102.6, peak: 100, trailOn: false, mtm: 0 }));
    rt.tapes = openRows.map(open => {
      const raw: Trade[] = Array.from({ length: 30 }, (_, i) => ({
        cfg: open.cfg, sym: SYM, side: 1, entryT: T - 3 * H + i * 60_000, exitT: T - 2 * H + i * 60_000,
        entry: 100, exit: 102, r: .02, unitR: .02, mult: 1, vol: 1, kind: "normal", reason: "tp",
        bars: 1, mfe: 0, mae: 0,
      }));
      return makeTape(open.cfg, "follow", open.cfg.split("|")[1], { ...protect, tag: open.cfg === CFG ? "sh" : "mn" },
        "normal", [SYM], raw, [open], [{ sym: SYM, side: 1 }]);
    });
    const u = { bars: [], caches: [], startT: T - 24 * H, endT: T, splitT: T - 12 * H, nowT: T, baseTf: 15 } as never;
    rt.sim = walkForward(u, [], { ...rt.wf, simH: 12, preH: 12 });
    rt.sim.validated = configs;
    rt.paper.selected = configs;
    const hooks = rt as unknown as { lastSelection: unknown; stepPaper(): void;
      nativeProcessedStages(): NativeProcessedStageAdapter | null };
    hooks.lastSelection = { picks: configs.map(id => ({ id, score: 1 })), eligible: configs.length };
    const book = hooks.nativeProcessedStages()!;
    for (let i = 0; i < 4; i++) {
      const at = T - 100 + i * 2;
      const entries = rt.tapes.map(tp => book.enter(tp, SYM, 1, at, processedMinPfForTape(tp, rt.wf)));
      for (const row of entries) book.settle(row.entryId, at + 1, .02);
    }
    hooks.stepPaper();
    const paper = rt.paper.positions;
    if (confirmation === "missing") {
      assert.deepEqual(paper.map(x => x.processedStage), ["real", "real"]);
      assert.ok(paper.every(x => !rt.livePromotionGate(x, T).ok));
      assert.equal(rt.status.paperSkips?.["exec:portfolio:execPullback"], 2);
      return;
    }
    assert.deepEqual(paper.map(x => x.processedStage).sort(), ["active", "real"], JSON.stringify(rt.status.paperSkips));
    if (confirmation === "passed") assert.equal(rt.status.paperSkips?.["exec:portfolio:venueParent"], 1);
    const blocked = paper.find(x => x.processedStage === "real")!;
    const id = `${blocked.cfg}|${blocked.sym}|${blocked.side}|${blocked.entryT}`;
    assert.equal(book.decisionFor(id)?.execDeferred, true);
    assert.equal(book.decisionFor(id)?.exec?.state, "qualified");
    assert.equal(rt.livePromotionGate(blocked, T).processed?.stage, "real");
    assert.equal(rt.livePromotionGate(blocked, T).ok, false);
    const active = paper.find(x => x.processedStage === "active")!;
    // A changed selection and empty model/venue records cannot overrule the admitted parent.
    rt.paper.selected = [];
    rt.wf.rangeVolumeFactors = { sh: 4, mn: 4 };
    Object.assign(rt.settings.live, { liveLastN: 200, engineProofN: 200 });
    Object.assign(rt, { modeledExecutionRecords() { throw new Error("second strategy evaluation"); } });
    rt.status.lastBarT = T - rt.settings.tfMin * 60_000;
    const pending = rt.pendingEntries();
    assert.deepEqual(pending.map(x => [x.cfg, x.entryT, x.executionMult]), [[active.cfg, T, positionMult(active)]]);
    assert.ok(Math.abs(pending[0].protect.tp - .026) < 1e-10);
    rt.status.lastBarT = T;
    assert.equal(rt.pendingEntries().length, 0);
    const direct = rt.livePromotionGate(active, T);
    assert.equal(direct.evidenceBasis, "native-exec");
    assert.equal(direct.ok, true);
    assert.equal(direct.pf, null);
    assert.equal(direct.processed?.n, 1);
    assert.equal(rt.livePromotionGate({...active,entryT:T+1},T+1).ok,false);
    assert.equal(rt.livePromotionGate({...active,side:-1},T).ok,false);
    assert.equal(rt.livePromotionGate({...active,id:"foreign|"+T},T).ok,false);
    assert.equal(rt.livePromotionGate({...active,sym:"BBB-USDT"},T).ok,false);
    assert.equal(book.snapshot().book.open.length, 2);
    const units = (rt as unknown as { paperUnits(): Float64Array }).paperUnits();
    assert.equal(units[paper.indexOf(blocked)],0,"a deferred parent cannot consume tick equity");
    assert.ok(units[paper.findIndex(x=>x.processedStage==="active")] > 0);
    assert.equal(rt.db.kvGet<{ownedEntryAllocations:unknown[]}>("paperBook")!.ownedEntryAllocations.length,1);
    assert.equal(db.get<{n:number}>("SELECT count(*) n FROM paper_positions")!.n,1);
    assert.equal(rt.paper.units?.has(id),false);
  } finally { rt.dispose(); db.db.close(); rmSync(dir, { recursive: true, force: true }); }
});
