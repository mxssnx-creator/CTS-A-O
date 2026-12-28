import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_SETTINGS } from "../config.ts";
import type { Protect, Trade } from "../domain/types.ts";
import { configId } from "../pipeline/pipeline.ts";
import { ProcessedSetBook, type ProcessedSetIdentity } from "./processed-set.ts";
import { configDirectionEval, defaultWalkForward, execDecision, lastNSideOk, makeTape, processedMinPfForTape, walkForward } from "./walkforward.ts";
import { NativeProcessedStageAdapter } from "../server/processed-stage-adapter.ts";

// Reproduces the actual walk-forward controls on an artificial 8-symbol, 12h + 12h tape.
// This is a controlled lineage test, not a claim about any market or exchange account.
function fixture() {
  const H = 3_600_000, M = 60_000, start = Date.UTC(2026, 9, 9), ind = "ema-9-21@m1";
  const symbols = ["ADA", "APT", "ARB", "ATOM", "AVAX", "BCH", "BNB", "BTC"].map((x) => `${x}-USDT`);
  const p: Protect = { tp: .0215, sl: .0085, trail: 0, hold: 60, tag: "mn" };
  const blockerProtect: Protect = { ...p, tp: .0065 };
  const id = configId("follow", ind, p), blockerId = configId("follow", ind, blockerProtect);
  const trade = (cfg: string, sym: string, side: 1 | -1, entryT: number, exitT: number, r: number): Trade => ({
    cfg, sym, side, entryT, exitT, entry: 100, exit: 100 * (1 + side * (r + .0015)), r,
    reason: r > 0 ? "tp" : "sl", bars: (exitT - entryT) / M, mfe: 0, mae: 0, kind: "normal", mult: 1,
  });
  const history = Array.from({ length: 96 }, (_, i) => {
    const exit = start - (11 * H - i * 6 * M);
    return trade(id, symbols[i % 8], 1, exit - M, exit, .02);
  });
  const blockerHistory = Array.from({ length: 56 }, (_, i) => {
    const exit = start - (11 * H - i * 8 * M);
    return trade(blockerId, symbols[1 + i % 7], -1, exit - M, exit, .005);
  });
  const candidates: Trade[] = [], blockers: Trade[] = [];
  for (let i = 0; i < 14; i++) {
    const t = start + (i * 8 + 1) * M, win = symbols[1 + i % 7];
    blockers.push(trade(blockerId, win, -1, t - M, t + 4 * M, .005));
    candidates.push(trade(id, symbols[0], 1, t, t + 6 * M, -.01), trade(id, win, 1, t + M, t + 3 * M, .02));
  }
  for (const row of [...history, ...blockerHistory, ...candidates, ...blockers])
    assert.ok(Math.abs(row.side * (row.exit - row.entry) / row.entry - .0015 - row.r) < 1e-12);
  const tape = makeTape(id, "follow", ind, p, "normal", symbols,
    [...history, ...candidates].sort((a, b) => a.exitT - b.exitT), [], []);
  const other = makeTape(blockerId, "follow", ind, blockerProtect, "normal", symbols,
    [...blockerHistory, ...blockers].sort((a, b) => a.exitT - b.exitT), [], []);
  const base = { ...defaultWalkForward({...DEFAULT_SETTINGS,gates:{...DEFAULT_SETTINGS.gates,positionWindows:null}}),
    processedStages: null }; // frozen raw-history conflict control; native-stage cases opt in below
  const options = { ...base, preH: 12, longH: 12, simH: 12, signalLongH: 12, startT: start, stepH: 1,
    mode: "fixed" as const, seatPer: "config" as const, portfolio: 0, maxPositions: 0, preGate: false,
    symGate: "off" as const, basePassed: new Set([`follow|${ind}`]), basePassedRanges: { [`follow|${ind}`]: ["mn"] },
    toggles: { ...base.toggles, normal: true, trailing: false, axis: false, dca: false, dcaActive: false, block: false, exit: false },
    coord: { ...base.coord!, enabled: true, confirm: false, conflict: true, cooldown: "off" as const }, signalRank: undefined, engineSideAccept: undefined };
  const universe = { bars: [], caches: [], startT: start - 12 * H, endT: start + 12 * H,
    splitT: start, nowT: start + 12 * H, baseTf: 1 } as never;
  const simulation = walkForward(universe, [tape, other], options);
  const decisionTime = start + 97 * M, executed = simulation.trades.filter((row) => row.cfg === id);
  const identity: ProcessedSetIdentity = { baseConfigId: id, symbol: symbols[0], side: 1,
    kind: "normal", lane: "m1", economicRevision: "cost-0.0015" };
  const book = new ProcessedSetBook("model", 12), policy = { validationN: 12, realN: 12, minPf: 1.08 };
  // The fixture declares these exact prehistory rows Base-admitted; it does not infer Base evidence from a later run.
  const prior = history.filter((row) => row.sym === symbols[0]);
  for (const [i, row] of [...prior, ...executed.filter((row) => row.exitT < decisionTime)].entries()) {
    const order = `owned-${i}`;
    book.acceptPostBase(identity, order, row.entryT, policy);
    book.close(identity, order, row.entryT, "final", row.exitT, row.r, true);
  }
  return { tape, tapes: [tape, other], universe, options, decisionTime, simulation, executed, book, identity };
}

test("own processed Last-12 retains the admitted losses and excludes conflict-rejected siblings", () => {
  const f = fixture(), proof = f.book.verdict(f.identity, "postBase", 12, 1.08, f.decisionTime);
  assert.deepEqual(proof, { state: "failed", n: 12, pf: 0 });
  assert.equal(f.simulation.skips.conflict, 14);
  assert.equal(f.executed.filter((row) => row.exitT < f.decisionTime).length, 12);
  assert.equal(lastNSideOk(f.tape, 1, f.decisionTime, 12, 1.08), true,
    "the legacy raw candidate tape includes conflict-rejected wins");
  assert.equal(configDirectionEval(f.tape, f.decisionTime, f.options, 1).ok, true);
});

test("native processed replay excludes conflict-rejected wins from Main and Real", () => {
  const f = fixture();
  const native = walkForward(f.universe, f.tapes, { ...f.options, processedStages: { validationN: 12, realN: 12 } });
  assert.equal(native.trades.some(row => row.cfg === f.tape.id && row.entryT === f.decisionTime), false,
    "a raw-candidate pass must not override the exact processed set's failed Last-12");
  const own = native.processedStages!.sets.find(row => row.identity.baseConfigId === f.tape.id)!;
  assert.equal(own.stages.postBase.closedOrders, 14);
  assert.equal(own.stages.postBase.returnPf, 0);
  assert.equal(own.evaluations.validation.failed, 2);
  assert.equal(own.stages.validated.openedOrders, 0);
  assert.equal(own.stages.active.openedOrders, 0);
  assert.equal(native.skips.conflict, 14, "rejected winning siblings never enter a processed set");
});

test("processed Signal admission fails closed when its owned stage adapter is unavailable", () => {
  const f = fixture();
  const signal = { ...f.tape, ind: "sig-ema-cross-s@m1" };
  const options = { ...f.options, processedStages: { validationN: 12, realN: 12, execN: 20 } };
  assert.deepEqual(execDecision(signal, f.decisionTime, options, { sym: f.identity.symbol, side: 1 }),
    { ok: false, why: "processedUnavailable" });
});

test("processed admission learns from its Base-qualified entries while the raw Last-N sample is cold", () => {
  const f = fixture(), { tape, decisionTime } = f;
  const base = { ...f.options, normalBaseMinPf: 1.35,
    gates: { ...f.options.gates, positionWindows: {base:40, main:40, real:12, entry:12,
      scope:"context" as const, strictCounts:true, maxDrawdownPositions:40} } };
  const context = {sym: f.identity.symbol, side: f.identity.side};
  const legacy = execDecision(tape, decisionTime, base, context);
  assert.deepEqual(legacy, {ok:false,why:"configValidation"});
  const opts = { ...base, processedStages: { validationN: 12, realN: 12 } };
  assert.deepEqual(execDecision(tape, decisionTime, opts, context), {ok:false,why:"processedUnavailable"});
  const decision = execDecision(tape, decisionTime, opts, {...context,processedBase:true});
  assert.equal(decision.ok,true,JSON.stringify(decision));
  assert.ok(processedMinPfForTape(tape, opts)>=1.35);
  const owned = new NativeProcessedStageAdapter(opts.processedStages, opts.cost);
  assert.equal(owned.enter(tape,context.sym,context.side,decisionTime,processedMinPfForTape(tape,opts)).stage,"postBase",
    "a cold owned Set learns while the order remains excluded from Active");
});

test("processed PF floor stays strictly above neutral when a Wide stage setting is below one", () => {
  const f = fixture();
  const tape = { ...f.tape, protect: { ...f.tape.protect, tag: undefined } };
  const options = { ...f.options, lastNMinPf: 1,
    gates: { ...f.options.gates, minPf: 0.5, rangeMinPf: undefined,
      stepPf: { ...f.options.gates.stepPf, enabled: false, ratio: 0.5, max: 2 } } };
  const minPf = processedMinPfForTape(tape, options);
  assert.ok(minPf > 1, `processed floor must be strictly above 1, got ${minPf}`);
  assert.equal(minPf, 1 + Number.EPSILON);
  const owned = new NativeProcessedStageAdapter({ validationN: 1, realN: 1, execN: 1 }, options.cost);
  assert.equal(owned.enter(tape, f.identity.symbol, f.identity.side, f.decisionTime, minPf).stage, "postBase",
    "a low legacy/global floor must not throw or skip the causal set chain");
  const configured = { ...options, gates: { ...options.gates, minPf: 1.4 } };
  assert.equal(processedMinPfForTape(tape, configured), 1.4, "higher configured PF remains authoritative");
});

test("processed PF takes the strictest applicable floor for each range and strategy kind", () => {
  const f = fixture();
  const protect = { ...f.tape.protect, tp: .02, sl: .01, tag: "mc" as const };
  const engine = { ...f.tape, protect };
  const options = { ...f.options, lastNMinPf: 1.15, normalBaseMinPf: 1.9,
    gates: { ...f.options.gates, minPf: 1.1,
      rangeMinPf: { ...f.options.gates.rangeMinPf, micro: 1.4 },
      stepPf: { enabled: true, ratio: .2, max: 2, byStep: { "2": 1.8 }, bySlRatio: { "0.5": 2.1 } } } };
  assert.equal(processedMinPfForTape(engine, options), 2.1,
    "the exact stop-ratio override dominates global, range, step, Last-N and Normal floors");
  assert.equal(processedMinPfForTape({ ...engine, kind: "dca" }, options), 2.1,
    "strategy-specific processing retains the same exact range cell floor");

  const signal = { ...engine, ind: "sig-ema-cross-s@m1" };
  assert.equal(processedMinPfForTape(signal, { ...options, signalOwnBase: true,
    signalRangeMinPf: { short: 1.75, medium: 1.8, long: 1.9 },
    gates: { ...options.gates, baseSetsMinPf: 1.6 } }), 2.1,
  "Signal-specific and Base-set floors cannot undercut the exact step/stop policy");

  assert.equal(processedMinPfForTape({ ...engine, kind: "exit" }, { ...options, exitMinPf: 2.4 }), 2.4,
    "Historic Exit retains its own stricter floor");
});

test("persistent owned paper Main → Real freezes entry stage and survives restart", () => {
  const tp = { id: "follow|ema-9-21@m1|native", kind: "normal", ind: "ema-9-21@m1" };
  const sym = "OWN-USDT", policy = { validationN: 1, realN: 1 }, minPf = 1.05;
  let native = new NativeProcessedStageAdapter(policy, .0015);
  const first = native.enter(tp, sym, 1, 10, minPf);
  assert.equal(first.stage, "postBase");
  native.settle(first.entryId, 11, .02);
  const main = native.enter(tp, sym, 1, 12, minPf);
  assert.equal(main.stage, "validated");
  native.settle(main.entryId, 13, .02);
  const active = native.enter(tp, sym, 1, 14, minPf);
  assert.equal(active.stage, "active");
  native = new NativeProcessedStageAdapter(policy, .0015, JSON.parse(JSON.stringify(native.snapshot())));
  assert.equal(native.stageFor(active.entryId), "active", "restart keeps the entry-time Real decision");
  native.settle(active.entryId, 15, -.03);
  assert.equal(native.settle(active.entryId, 15, -.03), "already-settled", "checkpoint replay is idempotent");
  const afterLoss = native.enter(tp, sym, 1, 16, minPf);
  assert.equal(afterLoss.stage, "postBase", "the settled loss blocks only later admission");
  assert.equal(native.preview(tp, "SIBLING-USDT", 1, 16, minPf)!.stage, "postBase",
    "another symbol cannot borrow the owned parent window");
});
