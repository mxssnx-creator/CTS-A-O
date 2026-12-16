import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_SETTINGS } from "../config.ts";
import type { OpenPosition, Protect, Trade } from "../domain/types.ts";
import { configId } from "../pipeline/pipeline.ts";
import { ProcessedSetBook } from "./processed-set.ts";
import { DEFAULT_TP_DRAWDOWN_HOURS, ownedProcessedPolicy, processedDdtH, processedLanes, ProcessedLaneReplay,
  ProcessedReplay, type ProcessedGridWindowCoverage } from "./processed-replay.ts";
import { ProcessedWindowGridReplay } from "./processed-window-grid.ts";
import { OpenCounts, defaultWalkForward, execDecision, makeTape, packTapes, walkForward,
  workingConfigKey, type WalkForwardOptions, type WalkForwardResult } from "./walkforward.ts";
import { retireOwnedIdleWorkers, runOnWorkers } from "../server/pool.server.ts";

const H = 3_600_000, M = 60_000, T = Date.UTC(2026, 10, 9);
const symbols = ["ADA", "APT", "ARB", "ATOM", "AVAX", "BCH", "BNB", "BTC"].map(x => `${x}-USDT`);
const ind = "ema-9-21@m1";
const protect: Protect = { tp: .0215, sl: .0085, trail: 0, hold: 60, tag: "mn" };
const id = configId("follow", ind, protect);
function trade(r: number, entryT: number, side: 1 | -1 = 1, sym = symbols[0], cfg = id): Trade & { unitR: number } {
  return { cfg, sym, side, entryT, exitT: entryT + M, entry: 100, exit: 100 * (1 + side * (r + .0015)),
    r, unitR: r, mult: 1, kind: "normal", reason: r > 0 ? "tp" : "sl", bars: 1, mfe: 0, mae: 0 };
}
function fixture(values: number[], overrides: Partial<WalkForwardOptions> = {}, open: OpenPosition[] = []) {
  const history = Array.from({ length: 160 }, (_, i) => trade(.02, T - 11 * H + i * 2 * M));
  const future = values.map((r, i) => trade(r, T + (2 * i + 1) * M));
  const tape = makeTape(id, "follow", ind, protect, "normal", symbols, [...history, ...future], open, []);
  const base = defaultWalkForward(DEFAULT_SETTINGS);
  const options: WalkForwardOptions = { ...base, preH: 12, longH: 12, simH: 12, signalLongH: 12,
    startT: T, stepH: 1, mode: "fixed", seatPer: "config", portfolio: 0, maxPositions: 0,
    preGate: false, symGate: "off", validLastN: 100, rangeGate: undefined,
    rangeOpts: undefined, basePassed: new Set([`follow|${ind}`]),
    basePassedRanges: { [`follow|${ind}`]: ["mn"] },
    toggles: { ...base.toggles, normal: true, trailing: false, axis: false, dca: false, dcaActive: false, block: false, exit: false },
    coord: { ...base.coord!, enabled: false }, signalRank: undefined, engineSideAccept: undefined,
    processedStages: { validationN: 2, realN: 2 }, ...overrides };
  const universe = { bars: [], caches: [], startT: T - 12 * H, endT: T + 12 * H,
    splitT: T, nowT: T + 12 * H, baseTf: 1 } as never;
  const result = walkForward(universe, [tape], options);
  return { result, tape, options, future, universe };
}

test("processed drawdown-time settings default to 12/20/40 hours at 0.1% TP steps", () => {
  const policy = ownedProcessedPolicy({ validationN: 2, realN: 2 });
  assert.deepEqual(DEFAULT_TP_DRAWDOWN_HOURS, [12, 20, 40]);
  assert.deepEqual(policy.tpDrawdownHours, [12, 20, 40]);
  const hours = (tp: number) => processedDdtH(policy, {
    id, ind, kind: "normal", protect: { ...protect, tp, trail: 0 },
  });
  assert.equal(hours(.006), 12);
  assert.equal(hours(.007), 20);
  assert.equal(hours(.012), 20);
  assert.equal(hours(.013), 40);
  assert.equal(processedDdtH({ ...policy, tpDrawdownHours: false }, {
    id, ind, kind: "normal", protect,
  }), undefined);
});

test("every named signed lane produces only its own immediate predecessor sets", () => {
  const block = (shortPolarity: "positive" | "negative", minimalPolarity: "positive" | "negative") =>
    ({ long: 2, short: 1, minimal: 1, shortPolarity, minimalPolarity });
  const base = { validationN: 4, realN: 4, execN: 4 };
  const profiles = (["positive", "negative"] as const).flatMap(short => (["positive", "negative"] as const).map(last => {
    const b = block(short, last);
    return { id: `${short}/${last}`, blocks: { validation: block("positive", "positive"), real: b, exec: b } };
  }));
  let seed = 73;
  const values = Array.from({ length: 310 }, () => {
    seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
    return seed % 7 < 5 ? .022 : -.004;
  });
  const both = fixture(values, { processedStages: { ...base, lanes: profiles } }).result;
  const full = both.processedStages!;
  const observed = new Set<number>();
  const expectedLanes = new Map<number, string[]>();
  assert.equal(full.lanes?.length, 4);
  assert.equal(full.contextChecks.length, full.validation.contexts,
    "the complete per-context final verdicts include every independent signed lane");
  for (const profile of profiles) {
    const result = fixture(values, { processedStages: { ...base, blocks: profile.blocks } }).result;
    const own = full.sets.find(x => JSON.parse(x.identity.lane).at(-1) === profile.id)!;
    assert.deepEqual(own.stages, result.processedStages!.sets[0].stages);
    assert.deepEqual(own.evaluations, result.processedStages!.sets[0].evaluations);
    for (let i = 1; i < own.lineage!.length; i++) assert.equal(own.lineage![i].parentSetId, own.lineage![i - 1].setId);
    for (const trade of result.trades) {
      observed.add(trade.entryT);
      const lanes = expectedLanes.get(trade.entryT) ?? [];
      lanes.push(profile.id);
      expectedLanes.set(trade.entryT, lanes);
    }
  }
  assert.deepEqual(new Set(both.trades.map(x => x.entryT)), observed);
  assert.equal(both.trades.length, observed.size, "simultaneous qualifying lanes fund one market parent");
  assert.deepEqual(both.trades.map(trade => trade.processedActiveLanes),
    both.trades.map(trade => expectedLanes.get(trade.entryT)));
  assert.doesNotThrow(() => ProcessedSetBook.restore(full.snapshot));
});

test("named policies inherit Base and Exec windows even when the parent profile omits execN", () => {
  const block = { long: 2, short: 1, minimal: 1, shortPolarity: "positive", minimalPolarity: "positive" } as const;
  const replacement = { ...block, minimal: 2, minimalPolarity: "negative" } as const;
  const profile = ownedProcessedPolicy({ validationN: 2, realN: 3, lanes: [
    { id: "inherited" }, { id: "specific", blocks: { exec: replacement } },
  ] }, { base: 4, main: 4, real: 4, entry: 4, maxDrawdownPositions: 4, blocks: { base: block, entry: block } });
  const [first, second] = processedLanes(profile).map(l => l.policy);
  assert.deepEqual(first.baseBlock, block);
  assert.deepEqual(second.baseBlock, block);
  assert.equal(first.execN, 3);
  assert.deepEqual(first.blocks?.exec, block);
  assert.deepEqual(second.blocks?.exec, replacement);
});

test("a signed Base sibling cannot fill Main or use the opposite direction's source rows", () => {
  const positive = { long: 2, short: 1, minimal: 1, shortPolarity: "positive", minimalPolarity: "positive" } as const;
  const negativeLast = { ...positive, minimalPolarity: "negative" } as const;
  const { result } = fixture(Array(12).fill(.02), { processedStages: {
    validationN: 2, realN: 2, execN: 2,
    lanes: [{ id:"positive", baseBlock:positive }, { id:"negative-last", baseBlock:negativeLast }],
  } });
  const sets = result.processedStages!.sets;
  assert.deepEqual(sets.map(s => JSON.parse(s.identity.lane).at(-1)), ["positive"]);
  assert.ok(sets[0].stages.real!.closedOrders > 0);
  assert.ok(sets[0].stages.active.closedOrders > 0);
  assert.equal(result.processedStages!.lanes!.find(l => l.id === "negative-last")!.validation.qualified, 0);
});

test("each contextual Base lane reports the actual configured count window", () => {
  const gates = { ...defaultWalkForward(DEFAULT_SETTINGS).gates, positionWindows: null,
    baseLastN: 3, baseRangeLastN: {}, minTrades: 3, lossPrior: false, maxDdr: 0 };
  const processedStages = { validationN: 2, realN: 2, execN: 2, baseScope: "context" as const,
    lanes: [{ id: "short" }, { id: "long", validationN: 4, realN: 4, execN: 4 }] };
  const { result, tape, universe, options } = fixture([.06, -.01, .04], { gates, processedStages });
  const full = result.processedStages!;
  const lean = walkForward(universe, [tape], { ...options, processedStages: { ...processedStages, reportDetail: "summary" } });
  assert.deepEqual(lean.processedStageSummary!.base, full.base);
  const base = full.base!.passingWindows;
  assert.equal(base.evaluated, symbols.length * 2 * 2);
  assert.equal(base.passed, 2);
  assert.equal(base.closes, 6);
  assert.ok(Math.abs(base.setPf!.finiteMean - 10) < 1e-12);
  for (const lane of full.lanes!) assert.equal(lane.base!.passingWindows.closes, 3);
  assert.equal(result.steps[0].processedValidation!.find(row => row.stage === "base")!.progress!.at, T);
});

test("a filled portfolio slot leaves the other four-stage lane's own Real close intact", () => {
  const f = fixture(Array(9).fill(.02), {
    processedStages: { validationN: 1, realN: 1, execN: 1 },
    maxOpen: 1, maxPerSymbol: 1, maxPerSide: 1, onePerPairEvent: true,
  });
  const otherProtect = { ...protect, tp: .0315 }, otherId = configId("follow", ind, otherProtect);
  const history = [...Array.from({ length: 12 }, (_, i) => trade(.02, T - (26 - i * 2) * M, 1, symbols[0], otherId)),
    ...f.future.map(row => ({ ...row, cfg: otherId }))];
  const other = makeTape(otherId, "follow", ind, otherProtect, "normal", symbols, history, [], []);
  const r = walkForward(f.universe, [f.tape, other], f.options);
  const proof = r.processedStages!;
  const sets = proof.sets.filter(s => s.identity.symbol === symbols[0]);
  assert.equal(sets.length, 2);
  assert.equal(r.trades.length, 6, "only one actual Exec parent can occupy the portfolio");
  assert.ok(sets.every(s => s.stages.postBase.closedOrders === 9 && s.stages.real!.closedOrders === 7));
  assert.deepEqual(sets.map(s => s.execDeferred ?? 0).sort(), [0, 6]);
  assert.equal(r.skips["processed:portfolio:perSymbol"], 6);
  for (const s of sets)
    assert.equal(s.evaluations.exec!.qualified, s.stages.active.openedOrders + (s.execDeferred ?? 0));
  assert.deepEqual(ProcessedSetBook.restore(JSON.parse(JSON.stringify(proof.snapshot))).snapshot(), proof.snapshot);

  const compact = walkForward(f.universe, [f.tape, other], {
    ...f.options, processedStages: { ...f.options.processedStages!, reportDetail: "summary" },
  });
  assert.deepEqual(compact.trades, r.trades);
  assert.deepEqual(compact.processedStageSummary!.exec, proof.exec);

  // With account limits removed, overall venue ownership alone must keep siblings in Real.
  const venue = walkForward(f.universe, [f.tape, other], {
    ...f.options, maxOpen: 0, maxPerSymbol: 0, maxPerSide: 0, onePerPairEvent: false, execVenueOwnership: true,
  });
  assert.equal(venue.skips["processed:portfolio:venueParent"], 6);
  assert.equal(venue.trades.length, 6);
  assert.equal(venue.processedStages!.exec!.qualified, proof.exec!.qualified);
});

test("venue reservation isolates sides and survives partial release across strategy families", () => {
  const counts = new OpenCounts(true);
  const x = { cfg: id, sym: "X", side: 1 };
  const sibling = { ...x, cfg: "follow|sig-ema-cross-a@m5|tp1|sl1|tr0|h32" };
  counts.add(x, 1);
  counts.add(sibling, 1);
  counts.add(x, -1);
  assert.equal(counts.venueOccupied("X", 1), true);
  assert.equal(counts.venueOccupied("X", -1), false);
  assert.equal(counts.venueOccupied("Y", 1), false);
  counts.add(sibling, -1);
  assert.equal(counts.venueOccupied("X", 1), false);
});

test("a current failing parent cannot certify its child's older qualifying window in the report", () => {
  const values = [...Array(8).fill(.02), -.005];
  const f = fixture(values, { processedStages: { validationN: 1, realN: 2, execN: 2 } });
  const r = f.result.processedStages!;
  assert.equal(r.validation.qualified, 0);
  for (const stage of [r.real, r.exec!]) {
    assert.equal(stage.qualified, 0);
    assert.equal(stage.parentBlocked, symbols.length * 2);
    assert.equal(stage.passingWindows.evaluated, symbols.length * 2);
  }
  const book = ProcessedSetBook.restore(r.snapshot);
  const own = r.sets[0].identity;
  const policy = { validationN: 1, realN: 2, execN: 2, minPf: 1.08 };
  assert.equal(book.gate(own, "validated", policy, "real", r.at).state, "qualified");
  assert.equal(book.gate(own, "real", policy, "exec", r.at).state, "qualified");
  assert.equal(f.result.trades.at(-1)!.r, -.005, "the admitted settlement stays in measured PF");
});

test("native replay advances through two own processed windows, retains losses and recovers", () => {
  const values = [.02, .02, .02, .02, .02, -.04, -.04, -.04, .02, .02, .02, .02, .02, .02];
  const f = fixture(values), report = f.result.processedStages!;
  const postBase: number[] = [], validated: number[] = [], expected: number[] = [];
  const passes = (rows: number[]) => {
    const tail = rows.slice(-2);
    return tail.length === 2 && tail.reduce((s, r) => s + Math.max(r, 0), 0) >=
      1.08 * tail.reduce((s, r) => s + Math.max(-r, 0), 0) && tail.some(r => r > 0);
  };
  for (let i = 0; i < values.length; i++) {
    const main = passes(postBase), real = main && passes(validated);
    if (real) expected.push(f.future[i].entryT);
    if (main) validated.push(values[i]);
    postBase.push(values[i]);
  }
  assert.deepEqual(f.result.trades.map(x => x.entryT), expected);
  assert.equal(expected[0], f.future[4].entryT, "two Main and two Real settlements precede the first Active order");
  assert.ok(f.result.trades.some(x => x.r < 0), "a later failure never removes an admitted loss");
  assert.equal(f.result.trades.at(-1)!.entryT, f.future.at(-1)!.entryT, "the predecessor keeps learning after failure");
  assert.equal(report.sets[0].stages.postBase.closedOrders, values.length);
  assert.equal(report.sets[0].stages.validated.closedOrders, validated.length);
  assert.equal(report.sets[0].stages.active.closedOrders, expected.length);
  assert.equal(f.result.feed.filter(x => x.accepted).length, expected.length);
  assert.equal(report.validation.contexts, 16, "eight symbols × two sides, including empty siblings");
  assert.equal(report.validation.full, 1);
  assert.equal(report.validation.fullPct, 6.25);
  assert.equal(report.validation.passingWindows.evaluated, 16);
  assert.equal(report.validation.passingWindows.passed, 1);
  assert.equal(report.validation.passingWindows.setPf?.noLossSets, 1, "the finite gate sentinel is not reported as PF");
  assert.equal(report.contextChecks.length, report.validation.contexts, "the detailed result keeps every built config/symbol/direction, including cold contexts");
  const passing = report.contextChecks.filter(x => x.validation?.state === "qualified");
  assert.equal(passing.length, 1);
  assert.ok(passing[0].validation!.pf! > 1 && passing[0].validation!.pf! >= passing[0].minPf,
    "a displayed qualified Last-N verdict carries the same above-neutral PF used by its gate");
  const cold = report.contextChecks.find(x => x.identity.symbol === symbols[1]);
  assert.equal(cold?.validation?.state, "insufficient");
  assert.equal(cold?.real, null, "a blocked child stage is explicit rather than omitted");
  for (const row of report.contextChecks) for (const gate of [row.validation, row.real, row.exec ?? null])
    if (gate?.state === "qualified") assert.ok(gate.pf !== null && gate.pf > 1 && gate.pf >= row.minPf);
  assert.equal(report.seededFromCandidates, false);
  const restored = ProcessedSetBook.restore(JSON.parse(JSON.stringify(report.snapshot)));
  assert.deepEqual(restored.snapshot(), report.snapshot, "model checkpoint survives serialization exactly");
});

test("summary-only replay retains the same decisions and coverage without copying its checkpoint", () => {
  const values = [.02, .02, .02, .02, .02, -.04, .02, .02, .02, .02];
  const full = fixture(values).result;
  const lean = fixture(values, { processedStages: { validationN: 2, realN: 2, reportDetail: "summary" } }).result;
  assert.ok(full.processedStages?.snapshot);
  assert.equal(lean.processedStages, undefined);
  assert.ok(lean.processedStageSummary);
  assert.deepEqual(lean.processedStageSummary!.validation, full.processedStages!.validation);
  assert.deepEqual(lean.processedStageSummary!.real, full.processedStages!.real);
  for (const key of ["trades", "skips", "steps", "stats", "feed"] as const)
    assert.deepEqual(lean[key], full[key], key);
});

test("compact modeled parent IDs remain scoped to exact config, symbol, side and onset", () => {
  const compact = new ProcessedReplay({ validationN: 2, realN: 2, reportDetail: "summary" }, .001);
  const full = new ProcessedReplay({ validationN: 2, realN: 2 }, .001);
  const tp = { id, kind: "normal", ind }, other = { ...tp, id: `${id}|other` };
  const scopes = [[tp, symbols[0], 1], [tp, symbols[0], -1], [tp, symbols[1], 1], [other, symbols[0], 1]] as const;
  const small = scopes.map(([cfg, sym, side]) => compact.enter(cfg, sym, side, T, 1.1));
  const normal = scopes.map(([cfg, sym, side]) => full.enter(cfg, sym, side, T, 1.1));
  assert.equal(new Set(small.map(x => x.entryId)).size, 1, "the containing identity supplies the independent scope");
  assert.equal(new Set(normal.map(x => x.entryId)).size, scopes.length, "full checkpoints retain their existing IDs");
  assert.throws(() => compact.enter(tp, symbols[0], 1, T, 1.1), /duplicate processed entry/);
  for (const x of small) compact.settle(x, T + 1, .02);
  for (const x of normal) full.settle(x, T + 1, .02);
  const identities = scopes.map(([cfg, sym, side]) => ({ identity: compact.identity(cfg, sym, side, 1.1), minPf: 1.1 }));
  const run = (p: ProcessedReplay) => {
    const g = p.reportGen(T + 2, identities, "summary");
    for (let next = g.next(); ; next = g.next()) if (next.done) return next.value;
  };
  assert.deepEqual(run(compact), run(full));
  const snapshot = compact.book.snapshot();
  assert.deepEqual(ProcessedSetBook.restore(JSON.parse(JSON.stringify(snapshot))).snapshot(), snapshot);
});

test("large modeled coverage scans yield while retaining empty contexts", () => {
  const p = new ProcessedReplay({ validationN: 2, realN: 2 }, .001);
  function* contexts() {
    for (let i = 0; i < 12_000; i++) yield { identity: p.identity({ id: `cfg-${i}`, ind, kind: "normal" },
      symbols[0], 1, 1.1), minPf: 1.1 };
  }
  const gen = p.reportGen(T, contexts(), "summary");
  let yields = 0, next = gen.next();
  while (!next.done) { yields++; next = gen.next(); }
  assert.ok(yields > 0, "a large coverage pass must give control back to the event loop");
  assert.equal(next.value.validation.contexts, 12_000);
  assert.equal(next.value.validation.insufficient, 12_000);
  assert.equal("snapshot" in next.value, false);
});

test("a raw winning history cannot bootstrap cold or losing processed contexts", () => {
  const f = fixture([-.01, -.01, -.01, -.01, -.01]);
  assert.equal(f.result.trades.length, 0);
  assert.equal(f.result.processedStages!.sets[0].stages.postBase.closedOrders, 5);
  assert.equal(f.result.processedStages!.sets[0].stages.postBase.returnPf, 0);
  assert.equal(f.result.processedStages!.validation.failed, 1);
  assert.equal(f.result.processedStages!.validation.insufficient, 15);
  assert.equal(f.result.processedStages!.real.full, 0);
  const legacy = fixture([-.01, -.01, -.01, -.01, -.01], { processedStages: undefined });
  assert.equal(legacy.result.trades.length, 5, "explicit legacy control reproduces the old behavior");
  assert.equal(legacy.result.processedStages, undefined);
});

test("Base-approved siblings warm their own stages despite empty raw seats", () => {
  const f = fixture([.02, .02, .02, .02, .02, -.01]);
  const siblingProtect = { ...protect, tp: .03 };
  const siblingId = configId("follow", ind, siblingProtect);
  const baseHistory = [trade(-.01, T - M * 3), trade(-.01, T - M * 2)];
  const losingShorts = f.future.map(row => trade(-.02, row.entryT, -1, symbols[0], siblingId));
  const longTape = makeTape(id, "follow", ind, protect, "normal", symbols, [...baseHistory, ...f.future], [], []);
  const shortTape = makeTape(siblingId, "follow", ind, siblingProtect, "normal", symbols, losingShorts, [], []);
  const options = { ...f.options, onePerPairEvent: false, recordValidation: "summary" as const };
  const sim = walkForward(f.universe, [longTape, shortTape], options);
  assert.equal(sim.steps[0].validationSummary?.passed, 0);
  const own = sim.processedStages!.sets.find(set => set.identity.baseConfigId === id)!;
  const other = sim.processedStages!.sets.find(set => set.identity.baseConfigId === siblingId)!;
  assert.equal(own.stages.postBase.closedOrders, 6);
  assert.equal(other.stages.postBase.closedOrders, 6);
  assert.equal(other.stages.validated.closedOrders, 0);
  assert.deepEqual(sim.trades.map(row => [row.cfg, row.side, row.r]), [[id, 1, .02], [id, 1, -.01]]);
  assert.equal(walkForward(f.universe, [longTape, shortTape], { ...options,
    validated: new Set<string>() }).processedStages!.sets.length, 0, "explicit frozen selection remains authoritative");
  assert.equal(walkForward(f.universe, [longTape, shortTape], { ...options,
    basePassed: new Set<string>() }).processedStages!.sets.length, 0, "a failed Base batch never enters the book");
});

test("siblings can collect warmup at the same onset while Active still spends one pair-event slot", () => {
  const f = fixture([.02, .02, .02, .02, .02, .02]);
  const otherProtect = { ...protect, tp: .03 };
  const otherId = configId("follow", ind, otherProtect);
  const other = makeTape(otherId, "follow", ind, otherProtect, "normal", symbols,
    f.future.map(row => ({ ...row, cfg: otherId })), [], []);
  const simulation = walkForward(f.universe, [f.tape, other], { ...f.options, onePerPairEvent: true });
  const sets = simulation.processedStages!.sets;
  assert.equal(sets.length, 2);
  assert.ok(sets.every(set => set.stages.postBase.closedOrders >= 4));
  assert.ok(sets.every(set => set.stages.validated.closedOrders >= 2));
  assert.equal(simulation.trades.length, 2);
  assert.equal(simulation.skips.pairEvent, 2);
});

test("an unqualified warmup order does not consume a funded Active slot", () => {
  const f = fixture([.02, .02, .02, .02, .02, .02]);
  const otherProtect = { ...protect, tp: .03 };
  const otherId = configId("follow", ind, otherProtect);
  for (const conflict of [false, true]) {
    const warmup = { ...trade(.02, T + 8 * M + M / 2, conflict ? -1 : 1,
      conflict ? symbols[0] : symbols[1], otherId), exitT: T + 13 * M };
    const other = makeTape(otherId, "follow", ind, otherProtect, "normal", symbols, [warmup], [], []);
    const sim = walkForward(f.universe, [f.tape, other], {
      ...f.options, onePerPairEvent: false, maxOpen: 1, maxPerSymbol: 0, maxPerSide: 0, maxPositions: 0,
      coord: { ...f.options.coord!, enabled: conflict, conflict },
    });
    assert.deepEqual(sim.trades.map(row => row.entryT), [f.future[4].entryT, f.future[5].entryT]);
    const warmupSet = sim.processedStages!.sets.find(set => set.identity.baseConfigId === otherId)!;
    assert.equal(warmupSet.stages.postBase.closedOrders, 1);
    assert.equal(warmupSet.stages.active.openedOrders, 0);
  }
});

test("Active exposure does not block a modeled predecessor or bypass its own caps", () => {
  const f = fixture([.02, .02, .02, .02, .02, .02]);
  const otherProtect = { ...protect, tp: .03 };
  const otherId = configId("follow", ind, otherProtect);
  const history = Array.from({ length: 160 }, (_, i) => trade(.02, T - 11 * H + i * 2 * M));
  const longer = f.future.map((row, i) => i === 4 ? { ...row, exitT: T + 13 * M } : row);
  const main = makeTape(id, "follow", ind, protect, "normal", symbols,
    [...history, ...longer].sort((a, b) => a.exitT - b.exitT), [], []);
  const warmup = { ...trade(.02, T + 9 * M + M / 2, -1, symbols[0], otherId), exitT: T + 14 * M };
  const other = makeTape(otherId, "follow", ind, otherProtect, "normal", symbols, [warmup], [], []);
  const sim = walkForward(f.universe, [main, other], {
    ...f.options, onePerPairEvent: false, maxOpen: 1, maxPerSymbol: 0, maxPerSide: 0, maxPositions: 0,
    coord: { ...f.options.coord!, enabled: true, conflict: true },
  });
  assert.deepEqual(sim.trades.map(row => row.entryT), [f.future[4].entryT], "Active still honors its own duplicate guard");
  const warmupSet = sim.processedStages!.sets.find(set => set.identity.baseConfigId === otherId)!;
  assert.equal(warmupSet.stages.postBase.closedOrders, 1);
  assert.equal(warmupSet.stages.active.openedOrders, 0);
});

test("two independently qualified Active sets still share the configured execution cap", () => {
  const f = fixture([.02, .02, .02, .02, .02, .02]);
  const otherProtect = { ...protect, tp: .03 };
  const otherId = configId("follow", ind, otherProtect);
  const history = Array.from({ length: 160 }, (_, i) => trade(.02, T - 11 * H + i * 2 * M));
  const longer = f.future.map((row, i) => i === 4 ? { ...row, exitT: T + 13 * M } : row);
  const main = makeTape(id, "follow", ind, protect, "normal", symbols,
    [...history, ...longer].sort((a, b) => a.exitT - b.exitT), [], []);
  const otherRows = Array.from({ length: 5 }, (_, i) => trade(.02, T + (2 * i + 2) * M, 1, symbols[1], otherId));
  const other = makeTape(otherId, "follow", ind, otherProtect, "normal", symbols, otherRows, [], []);
  const sim = walkForward(f.universe, [main, other], {
    ...f.options, onePerPairEvent: false, maxOpen: 1, maxPerSymbol: 0, maxPerSide: 0, maxPositions: 0,
  });
  assert.equal(sim.trades.filter(row => row.cfg === id).length, 1);
  assert.equal(sim.trades.filter(row => row.cfg === otherId).length, 0);
  assert.equal(sim.skips.maxOpen, 1);
  const own = sim.processedStages!.sets.find(set => set.identity.baseConfigId === otherId)!;
  assert.equal(own.stages.validated.closedOrders, 2, "the blocked candidate had already qualified both predecessor windows");
});

test("an unknown settled return remains in the processed window and checkpoint", () => {
  const f = fixture([.02, NaN]);
  assert.equal(f.result.trades.length, 0);
  assert.equal(f.result.processedStages!.validation.unknown, 1);
  assert.equal(f.result.processedStages!.validation.full, 0);
  assert.equal(f.result.processedStages!.sets[0].stages.postBase.unknownReturns, 1);
  const snapshot = ProcessedSetBook.restore(JSON.parse(JSON.stringify(f.result.processedStages!.snapshot))).snapshot();
  assert.equal(snapshot.sets[0].postBase.at(-1)!.unitReturn, null);
});

test("post-Base costs and external volume are not charged or applied twice", () => {
  const values = [.02, -.01, .02, .02, -.01, .02, .02, .02];
  const a = fixture(values), b = fixture(values, { rangeVolumeFactors: { mn: 3 } as never });
  const own = (f: ReturnType<typeof fixture>) => f.result.processedStages!.sets[0].stages;
  for (const stage of ["postBase", "validated", "active"] as const) {
    assert.equal(own(a)[stage].closedOrders, own(b)[stage].closedOrders);
    assert.ok(Math.abs(own(a)[stage].grossProfit - own(b)[stage].grossProfit) < 1e-12);
    assert.ok(Math.abs(own(a)[stage].grossLoss - own(b)[stage].grossLoss) < 1e-12);
  }
  assert.ok(Math.abs(own(a).postBase.grossProfit - .12) < 1e-12);
  assert.ok(Math.abs(own(a).postBase.grossLoss - .02) < 1e-12);
});

test("endpoint marks remain held and cannot complete a processed window", () => {
  const op: OpenPosition = { cfg: id, sym: symbols[0], side: 1, entryI: 0, entryT: T + 45 * M,
    entry: 100, stop: 99, target: 102, peak: 100, trailOn: false, mtm: .02 };
  const f = fixture([.02], {}, [op]), stage = f.result.processedStages!.sets[0].stages.postBase;
  assert.equal(stage.openedOrders, 2);
  assert.equal(stage.closedOrders, 1);
  assert.equal(stage.heldOrders, 1);
  assert.equal(f.result.processedStages!.validation.full, 0);
  const book = ProcessedSetBook.restore(JSON.parse(JSON.stringify(f.result.processedStages!.snapshot)));
  assert.equal(book.snapshot().open.length, 1);
});

test("native non-replay admission fails closed until its persistent adapter exists", () => {
  const { tape, options } = fixture([.02]);
  assert.deepEqual(execDecision(tape, T, options, { sym: symbols[0], side: 1 }),
    { ok: false, why: "processedUnavailable" });
  assert.throws(() => fixture([], { processedStages: { validationN: 0, realN: 2 } }), /policy/);
  const large = fixture([], { processedStages: { validationN: 2, realN: 501, execN: 501 } }).result.processedStages!;
  assert.equal(large.snapshot.capacity, 501, "the former default retention size does not cap requested Last-N windows");
});

test("complete processing keeps one open order per exact strategy config and side", () => {
  const key = (kind: string, side: 1 | -1 = 1) => workingConfigKey({
    cfg: "follow|ema-9-21@m1|tp1|sl1", sym: "ADA-USDT", side, kind,
  });
  assert.equal(key("normal"), key("normal"));
  assert.notEqual(key("normal"), key("trailing"));
  assert.notEqual(key("normal", 1), key("normal", -1));
  assert.notEqual(key("normal"), workingConfigKey({
    cfg: "follow|rsi-14@m1|tp1|sl1", sym: "ADA-USDT", side: 1, kind: "normal",
  }));
});

test("complete processing funds every exact config, ignores rank caps, and holds one order per config until settlement", () => {
  const f = fixture([]);
  const otherProtect = { ...protect, tp: .0225 };
  const otherId = configId("follow", ind, otherProtect);
  const make = (cfg: string, protection: Protect) => {
    const history = Array.from({ length: 160 }, (_, i) => trade(.02, T - 11 * H + i * 2 * M, 1, symbols[0], cfg));
    const opened = (minute: number) => ({ ...trade(.02, T + minute * M, 1, symbols[0], cfg),
      exitT: T + (minute + 10) * M, kind: "normal" as const });
    // Let each exact config close one post-Base, one Main, and one Real parent before the next
    // admission; the fourth entry can then become Active under validationN=realN=execN=1.
    const future = [opened(1), opened(1), opened(2), opened(61), opened(121), opened(181), opened(182)];
    return makeTape(cfg, "follow", ind, protection, "normal", symbols, [...history, ...future], [], []);
  };
  const options = { ...f.options, completeProcessing: true, portfolio: 1, maxPositions: 1,
    maxOpen: 1, maxPerSymbol: 1, maxPerSide: 1, onePerPairEvent: true,
    gates: { ...f.options.gates, positionWindows: null },
    processedStages: { validationN: 1, realN: 1, execN: 1, tpDrawdownHours: false as const } };
  const result = walkForward(f.universe, [make(id, protect), make(otherId, otherProtect)], options);
  assert.deepEqual(result.trades.map(row => [row.cfg, row.entryT]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    [[id, T + 181 * M], [otherId, T + 181 * M]].sort((a, b) => String(a[0]).localeCompare(String(b[0]))));
});

test("worker transport preserves every processed decision, close, count and empty context", async () => {
  const processedStages = { validationN: 2, realN: 2, execN: 1, lanes: [{ id: "fast" }, { id: "cold", validationN: 12 }] };
  const f = fixture([.02, -.01, .02, .02, -.01, .02, .02, .02], { processedStages });
  const lean = fixture([.02, -.01, .02, .02, -.01, .02, .02, .02],
    { processedStages: { ...processedStages, reportDetail: "summary" } });
  const owner = {};
  try {
    const [reply, summaryReply] = await runOnWorkers<{ sim: WalkForwardResult }>([{ type: "research-real",
      nowT: T + 12 * H, baseTf: 1, packed: packTapes([f.tape]), wf: f.options }, { type: "research-real",
      nowT: T + 12 * H, baseTf: 1, packed: packTapes([lean.tape]), wf: lean.options }],
    1, 30_000, undefined, false, undefined, owner);
    assert.ok(f.result.trades.length > 0);
    assert.ok(f.result.trades.every(trade => trade.processedActiveLanes?.join() === "fast"));
    assert.deepEqual(reply.sim, f.result);
    assert.deepEqual(summaryReply.sim, lean.result);
  } finally { await retireOwnedIdleWorkers(owner); }
});

test("same-time settlements cannot qualify their concurrent entry", () => {
  const f = fixture([]);
  const history = Array.from({ length: 160 }, (_, i) => trade(.02, T - 11 * H + i * 2 * M));
  const next = Array.from({ length: 8 }, (_, i) => trade(.02, T + (i + 1) * M));
  const tape = makeTape(id, "follow", ind, protect, "normal", symbols, [...history, ...next], [], []);
  const result = walkForward(f.universe, [tape], f.options);
  assert.equal(result.trades[0].entryT, next[6].entryT,
    "Main waits one boundary beyond two closes, then Real waits for its own two strictly prior closes");
  assert.equal(result.processedStages!.sets[0].stages.postBase.closedOrders, 8);
});

test("native recent-loss veto uses processed parents without deleting a previously admitted loss", () => {
  const values = [.02, .02, .02, .02, .02, -.001, .02, .02, .02];
  const plain = fixture(values);
  const guarded = fixture(values, { processedStages: { validationN: 2, realN: 2,
    negativeFilter: { windows: [1], mode: "any", maxPf: 1 } } });
  const afterLoss = guarded.future[6].entryT;
  assert.ok(plain.result.trades.some(x => x.entryT === afterLoss));
  assert.equal(guarded.result.trades.some(x => x.entryT === afterLoss), false);
  assert.ok(guarded.result.trades.some(x => x.r < 0));
  assert.equal(guarded.result.processedStages!.sets[0].stages.postBase.closedOrders, values.length);
});

test("native exact symbol and direction windows cannot borrow one another's wins", () => {
  const f = fixture([]), history: Trade[] = [], future: Trade[] = [];
  for (const sym of symbols.slice(0, 2)) for (const side of [1, -1] as const) {
    for (let i = 0; i < 160; i++) history.push(trade(.02, T - 11 * H + i * 2 * M, side, sym));
    for (let i = 0; i < 8; i++) future.push(trade(sym === symbols[0] && side === 1 ? -.01 : .02,
      T + (2 * i + 1) * M, side, sym));
  }
  const tape = makeTape(id, "follow", ind, protect, "normal", symbols,
    [...history, ...future].sort((a, b) => a.exitT - b.exitT), [], []);
  const result = walkForward(f.universe, [tape], f.options);
  assert.equal(result.trades.filter(x => x.sym === symbols[0] && x.side === 1).length, 0);
  for (const [sym, side] of [[symbols[0], -1], [symbols[1], 1], [symbols[1], -1]] as const)
    assert.equal(result.trades.filter(x => x.sym === sym && x.side === side).length, 4);
  assert.equal(result.processedStages!.validation.failed, 1);
  assert.equal(result.processedStages!.validation.qualified, 3);
  assert.equal(result.processedStages!.validation.insufficient, 12);
});

test("causal modeled warmup keeps pre-start positions and losses out of the funded account", () => {
  const f = fixture([]), begin = T - H;
  const older = Array.from({ length: 80 }, (_, i) => trade(.02, T - 11 * H + i * 2 * M));
  const learning = Array.from({ length: 4 }, (_, i) => trade(.02, begin + (2 * i + 1) * M));
  const ghost = { ...trade(-.10, T - 2 * M), exitT: T + 3 * M };
  const target = [trade(.02, T + M), trade(.02, T + 4 * M)];
  const tape = makeTape(id, 'follow', ind, protect, 'normal', symbols,
    [...older, ...learning, ghost, ...target].sort((a, b) => a.exitT - b.exitT), [], []);
  const options = { ...f.options, simH: 1, startT: T, causalBase: true,
    processedWarmup: { fromT: begin, untilT: T, baseCutT: begin },
    onePerPairEvent: false, maxOpen: 1, maxPerSymbol: 0, maxPerSide: 0, maxPositions: 0 };
  const result = walkForward(f.universe, [tape], options);
  assert.deepEqual(result.processedWarmup, { fromT: begin, untilT: T, baseCutT: begin });
  assert.equal(result.startT, T); assert.equal(result.endT, T + H); assert.equal(result.steps.length, 1);
  assert.deepEqual(result.trades.map(row => row.entryT), [T + M],
    'the ghost does not consume the target account slot, but its later settled loss rejects subsequent entries');
  assert.equal(result.trades[0].r, .02);
  assert.equal(result.skips['processed:validation:failed'], 1);
  assert.ok(result.feed.every(row => row.entryT !== undefined && row.entryT >= T), 'reported candidate feed excludes historical entries');
  const own = result.processedStages!.sets.find(row => row.identity.baseConfigId === id)!;
  assert.equal(own.stages.postBase.closedOrders, 7, 'modeled stage evidence includes its own warmup closes and loss');
  assert.equal(own.stages.active.closedOrders, 2, 'modeled Active includes ghost and the target order');
  assert.throws(() => walkForward(f.universe, [tape], { ...options, causalBase: false }), /pre-warmup causal Base/);
  assert.throws(() => walkForward(f.universe, [tape], { ...options, processedWarmup: { fromT: begin, untilT: T, baseCutT: T } }), /pre-warmup causal Base/);
  assert.throws(() => walkForward(f.universe, [tape], { ...options, processedStages: undefined }), /pre-warmup causal Base/);
});

test("a historical loss across the boundary cannot trip the target account hour guard", () => {
  const f = fixture([]), begin = T - H, siblingProtect = { ...protect, tp: .03 };
  const siblingId = configId('follow', ind, siblingProtect);
  const older = Array.from({ length: 80 }, (_, i) => trade(.02, T - 11 * H + i * 2 * M));
  const prior = Array.from({ length: 4 }, (_, i) => trade(.02, begin + (2 * i + 1) * M));
  const ghost = { ...trade(-.10, T - 2 * M), exitT: T + 3 * M };
  const main = makeTape(id, 'follow', ind, protect, 'normal', symbols,
    [...older, ...prior, ghost].sort((a, b) => a.exitT - b.exitT), [], []);
  const otherPrior = prior.map(row => ({ ...row, cfg: siblingId, sym: symbols[1], entryT: row.entryT + M, exitT: row.exitT + M }));
  const target = trade(.02, T + 4 * M, 1, symbols[1], siblingId);
  const other = makeTape(siblingId, 'follow', ind, siblingProtect, 'normal', symbols,
    [...otherPrior, target], [], []);
  const result = walkForward(f.universe, [main, other], { ...f.options, simH: 1, startT: T,
    causalBase: true, processedWarmup: { fromT: begin, untilT: T, baseCutT: begin },
    onePerPairEvent: false, maxOpen: 1, maxPerSymbol: 0, maxPerSide: 0, maxPositions: 0, guardPct: 1 });
  assert.deepEqual(result.trades.map(row => [row.cfg, row.entryT]), [[siblingId, T + 4 * M]],
    JSON.stringify({ skips: result.skips, sets: result.processedStages?.sets }));
  assert.equal(result.skips.hourGuard ?? 0, 0, 'a model-only loss is not a funded loss');
  assert.equal(result.processedStages!.sets.find(row => row.identity.baseConfigId === id)!.stages.postBase.grossLoss, .1,
    'the same loss remains in its own modeled stage');
});

test("a pre-start modeled position cannot conflict with the opposite funded direction", () => {
  const f = fixture([]), begin = T - H;
  const prior = Array.from({ length: 4 }, (_, i) => [
    trade(.02, begin + (2 * i + 1) * M, 1), trade(.02, begin + (2 * i + 2) * M, -1),
  ]).flat();
  const ghost = { ...trade(.02, T - 2 * M), exitT: T + 5 * M };
  const target = trade(.02, T + M, -1);
  const tape = makeTape(id, 'follow', ind, protect, 'normal', symbols,
    [...prior, ghost, target].sort((a, b) => a.exitT - b.exitT), [], []);
  const result = walkForward(f.universe, [tape], { ...f.options, simH: 1, startT: T,
    causalBase: true, processedWarmup: { fromT: begin, untilT: T, baseCutT: begin },
    onePerPairEvent: false, maxOpen: 1, maxPerSymbol: 0, maxPerSide: 0, maxPositions: 0,
    coord: { ...f.options.coord!, enabled: true, conflict: true } });
  assert.deepEqual(result.trades.map(row => [row.entryT, row.side]), [[T + M, -1]], JSON.stringify(result.skips));
  assert.equal(result.skips.conflict ?? 0, 0);
});

test("a window grid preserves the Cartesian owned path results without copying every earlier set", () => {
  const small = { long: 1, short: 1, minimal: 1, shortPolarity: "positive", minimalPolarity: "positive" } as const;
  const deep = { ...small, long: 2 };
  const shorter = { ...small, long: 0 };
  const windowGrid = { base: [small, deep], validation: [small, shorter], real: [small, deep], exec: [small, deep] };
  const common = { validationN: 3, realN: 3, execN: 3, baseScope: "context" as const,
    autoPf: { mode: "independent" as const, ratio: 4 }, reportDetail: "summary" as const };
  const lanes = windowGrid.base.flatMap((baseBlock, b) => windowGrid.validation.flatMap((validation, m) =>
    windowGrid.real.flatMap((real, r) => windowGrid.exec.map((exec, e) => ({
      id: [b,m,r,e].join("/"), baseBlock, blocks: { validation, real, exec },
    })))));
  const values = Array.from({ length: 310 }, (_, i) => i % 19 === 0 ? -.006 : .02);
  const expected = fixture(values, { processedStages: { ...common, lanes } }).result;
  const replay = fixture(values, { processedStages: { ...common, windowGrid } }).result;
  assert.ok(expected.trades.every(trade => trade.processedActiveLanes?.length));
  assert.deepEqual(replay.trades, expected.trades.map(({ processedActiveLanes, ...trade }) => trade));
  const a = replay.processedStageSummary!, b = expected.processedStageSummary!;
  assert.deepEqual(a.windowGrid?.choices, { base: 2, validation: 2, real: 2, exec: 2 });
  for (const [stage, downstream] of [["validation",4],["real",2],["exec",1]] as const) {
    assert.equal(a[stage]!.contexts * downstream, b[stage]!.contexts);
    assert.equal(a[stage]!.qualified * downstream, b[stage]!.qualified);
    assert.equal(a[stage]!.full * downstream, b[stage]!.full);
    const windows: ProcessedGridWindowCoverage[] = a.windowGrid!.windows![stage]!;
    assert.equal(windows.reduce((sum, row) => sum + row.contexts, 0), a[stage]!.contexts);
    assert.equal(windows.reduce((sum, row) => sum + row.qualified, 0), a[stage]!.qualified);
  }
  assert.equal(a.windowGrid!.windows!.base!.length, 2);
  assert.ok(a.windowGrid!.windows!.base!.every(row => row.contexts === symbols.length * 2));
  assert.ok(replay.trades.some(t => t.r < 0), "economic history includes every admitted loss");
});

test("the grid settles frozen parent masks after intervening splits from newer orders", () => {
  const first = { long: 1, short: 0, minimal: 1, shortPolarity: "positive", minimalPolarity: "positive" } as const;
  const second = { ...first, long: 2 };
  const child = { ...first, long: 0, short: 1 };
  const common = { validationN: 1, realN: 1, execN: 1, reportDetail: "summary" as const };
  const grid = new ProcessedWindowGridReplay({ ...common, windowGrid: {
    base: [first, second], validation: [child], real: [child], exec: [child],
  } });
  const expanded = new ProcessedLaneReplay({ ...common, lanes: [first, second].map(baseBlock => ({
    id: String(baseBlock.long), baseBlock, blocks: { validation: child, real: child, exec: child },
  })) }, .0015);
  const tp = { id, ind, kind: "normal" }, sym = symbols[0];
  for (let round = 0; round < 12; round++) {
    const at = round * 4;
    const onlyOne = (block?: { long: number }) => block?.long === 1 + round % 2;
    const old = grid.enter(tp, sym, 1, at, 1.1, () => true);
    const ownOld = expanded.enter(tp, sym, 1, at, 1.1, () => true);
    const newer = grid.enter(tp, sym, 1, at + 1, 1.1, onlyOne);
    const ownNewer = expanded.enter(tp, sym, 1, at + 1, 1.1, onlyOne);
    assert.equal(old.stage, ownOld.stage);
    assert.equal(newer.stage, ownNewer.stage);
    const returnOfNewer = round % 5 === 1 ? -.006 : .01;
    grid.settle(newer, at + 2, returnOfNewer);
    expanded.settle(ownNewer, at + 2, returnOfNewer);
    grid.settle(old, at + 3, .02);
    expanded.settle(ownOld, at + 3, .02);
  }
  const contexts = () => [{ tp, symbol: sym, side: 1 as const, minPf: 1.1, baseAt: () => () => true }];
  const report = (replay: ProcessedWindowGridReplay | ProcessedLaneReplay) => {
    const rows = replay.reportGen(48, contexts);
    let result = rows.next();
    while (!result.done) result = rows.next();
    return result.value;
  };
  const actual = report(grid), expected = report(expanded);
  assert.ok(actual.exec!.qualified > 0);
  for (const stage of ["validation", "real", "exec"] as const)
    assert.deepEqual(actual[stage], expected[stage]);
});

test("the window grid evaluates a negative Main trigger but requires independently priced opposite exposure", () => {
  const block = { long: 2, short: 1, minimal: 1, shortPolarity: "positive", minimalPolarity: "positive" } as const;
  // Base uses the longer own count window for selection. The Main loss trigger is judged on its
  // own processed closes and can qualify, but the supplied tape can fill only its original side.
  const result = fixture(Array.from({ length: 310 }, (_, i) => i % 8 === 4 ? -.005 : .02), {
    processedStages: { validationN: 4, realN: 4, execN: 4, reportDetail: "summary",
      windowGrid: { base: [block, { ...block, minimalPolarity: "negative" }],
        validation: [{ ...block, minimalPolarity: "negative" }], real: [block], exec: [block] } },
  }).result;
  assert.ok(result.processedStageSummary?.windowGrid?.oppositeSourceMissing);
  assert.equal(result.trades.length, 0);
  assert.equal(result.processedStageSummary?.real.full, 0);
});

test("negative Main uses a priced mirror without granting that mirror its own Base qualification", () => {
  const block = { long: 2, short: 1, minimal: 1, shortPolarity: "positive", minimalPolarity: "positive" } as const;
  const negativeLast = { ...block, minimalPolarity: "negative" } as const;
  const { tape, universe, options, future } = fixture(Array.from({ length: 310 }, (_, i) => i % 9 === 4 ? -.005 : .02));
  const oppositeId = configId("revert", ind, protect);
  const oppositePast = Array.from({ length: 160 }, (_, i) => trade(.012, T - 11 * H + i * 2 * M, -1, symbols[0], oppositeId));
  const oppositeFuture = future.map(row => trade(.008, row.entryT, -1, row.sym, oppositeId));
  const opposite = makeTape(oppositeId, "revert", ind, protect, "normal", symbols, [...oppositePast, ...oppositeFuture], [], []);
  const result = walkForward(universe, [tape, opposite], { ...options,
    basePassed: new Set([`follow|${ind}`]),
    basePassedRanges: { [`follow|${ind}`]: ["mn"] },
    processedStages: { validationN: 4, realN: 4, execN: 4, reportDetail: "summary",
      windowGrid: { base: [block, negativeLast], validation: [negativeLast], real: [block], exec: [block] } },
  });
  const grid = result.processedStageSummary!.windowGrid!;
  assert.ok(grid.inverseEntries > grid.inverseExecEntries);
  assert.ok(grid.inverseExecEntries > 0);
  assert.equal(grid.oppositeSourceMissing, 0);
  assert.equal(result.trades.length, grid.inverseExecEntries);
  assert.ok(result.trades.every(t => t.cfg === oppositeId && t.side === -1 && t.unitR === .008));
  assert.equal(result.feed.filter(t => t.cfg === oppositeId).length, grid.inverseEntries,
    "a mirror price sample feeds no strategy or shared record until the original path actually admits it");
});

test("a cold exact context learns real prehistory entries and keeps them out of the scored account", () => {
  const block = { long: 1, short: 1, minimal: 1, shortPolarity: "positive", minimalPolarity: "positive" } as const;
  const f = fixture(Array.from({ length: 40 }, (_, i) => i < 5 ? -.006 : .02));
  const tape = makeTape(id, "follow", ind, protect, "normal", symbols, f.future, [], []);
  const startT = T + H;
  const options = { ...f.options, causalBase: true, basePassed: new Set<string>(), basePassedRanges: {},
    startT, simH: 11, processedWarmup: { fromT: T, baseCutT: T, untilT: startT } } as const;
  const fixed = { validationN: 3, realN: 3, execN: 3, baseScope: "context", reportDetail: "summary" } as const;
  const grid = { base: [block], validation: [block], real: [block], exec: [block] };
  for (const policy of [{ ...fixed, baseBlock: block }, { ...fixed, windowGrid: grid }]) {
    const frozen = walkForward(f.universe, [tape], { ...options, processedStages: policy });
    assert.equal(frozen.processedWarmupActivity?.entries.base, 0);
    assert.equal(frozen.trades.length, 0);

    const result = walkForward(f.universe, [tape], { ...options, processedStages: { ...policy, rollingBase: true } });
    const { entries, closedBeforeScore } = result.processedWarmupActivity!;
    assert.ok(result.processedWarmupActivity!.pricedCandidates > entries.base);
    assert.ok(entries.base > entries.main && entries.main > entries.real && entries.real > entries.exec);
    assert.ok(closedBeforeScore.exec > 0);
    assert.equal(entries.exec - closedBeforeScore.exec, 1, "the close at the score boundary is not strictly earlier");
    assert.ok(result.trades.length > 0);
    assert.ok(result.trades.every(row => row.entryT >= startT && row.unitR === .02));
    assert.equal(result.processedStageSummary!.exec!.qualified, 1,
      "the never-observed opposite direction cannot qualify");
  }
});

test("cutoff coverage drops a stale Base parent while retaining its earlier modeled results", () => {
  const block = { long: 1, short: 1, minimal: 1, shortPolarity: "positive", minimalPolarity: "positive" } as const;
  const fixtureReturns = [...Array(35).fill(.02), -.1];
  for (const policy of [{ baseBlock: block, blocks: { validation: block, real: block, exec: block } },
    { windowGrid: { base: [block], validation: [block], real: [block], exec: [block] } }]) {
    const { result } = fixture(fixtureReturns, { processedStages: {
      baseScope: "context", validationN: 3, realN: 3, execN: 3, reportDetail: "summary", ...policy,
    } });
    assert.ok(result.trades.length > 0);
    assert.equal(result.processedStageSummary!.validation.qualified, 0);
    assert.ok(result.processedStageSummary!.validation.parentBlocked);
  }
});

test("final Short 20 learns only settled Exec entries in its own grid path", () => {
  const block = { long: 1, short: 0, minimal: 0, shortPolarity: "positive", minimalPolarity: "positive" } as const;
  const grid = new ProcessedWindowGridReplay({ validationN: 1, realN: 1, execN: 1, finalShort20: true,
    reportDetail: "summary", windowGrid: { base: [block, { ...block, long: 2 }], validation: [block], real: [block], exec: [block] } });
  const tp = { id, ind, kind: "normal" }, symbol = symbols[0];
  const only = (long: number) => (b?: { long: number }) => b?.long === long;
  for (let i = 0; i < 23; i++) {
    const order = grid.enter(tp, symbol, 1, i*2, 1.1, only(1));
    assert.notEqual(order.stage, "active");
    grid.settle(order, i*2+1, .01);
  }
  assert.equal(grid.preview(tp, symbol, 1, 46, 1.1, only(2))?.stage, "postBase");
  assert.equal(grid.preview(tp, symbol, -1, 46, 1.1, only(1))?.stage, "postBase");
  const order = grid.enter(tp, symbol, 1, 46, 1.1, only(1));
  assert.equal(order.stage, "active");
  assert.equal(order.exec?.n, 1);
  assert.equal(order.finalShort20?.n, 20);
  const rows = grid.reportGen(47, () => [{ tp, symbol, side: 1, minPf: 1.1, baseAt: () => () => true }]);
  let result = rows.next();
  while (!result.done) result = rows.next();
  assert.equal(result.value.finalShort20?.qualified, 1);
  assert.equal(result.value.finalShort20?.contexts, 2);
  const finalWindow = result.value.windowGrid?.windows?.finalShort20?.[0];
  assert.equal(finalWindow?.passingWindows?.evaluated, 2);
  assert.equal(finalWindow?.passingWindows?.passed, 1);
  assert.equal(finalWindow?.passingWindows?.closes, 20);
  assert.equal(finalWindow?.passingWindows?.setPf?.noLossSets, 1);
  grid.settle(order, 48, -.4);
  for (let i = 0; i < 3; i++) {
    const retry = grid.enter(tp, symbol, 1, 49+i*2, 1.1, only(1));
    assert.notEqual(retry.stage, "active");
    grid.settle(retry, 50+i*2, .01);
  }
  const blocked = grid.preview(tp, symbol, 1, 56, 1.1, only(1));
  assert.equal(blocked?.stage, "real");
  assert.equal(blocked?.finalShort20?.state, "failed");
});

test("each replay interval records its own stage windows before the interval's entries", () => {
  const { result } = fixture(Array.from({ length: 60 }, (_, i) => i % 2 ? -.005 : .04), {
    recordValidation: "summary",
    processedStages: { validationN: 2, realN: 2, execN: 2 },
  });
  const [first, second] = result.steps;
  assert.deepEqual(first.processedValidation?.map(row => row.progress?.passed), [0, 0, 0]);
  assert.deepEqual(second.processedValidation?.map(row => row.progress?.passed), [1, 1, 1]);
  assert.deepEqual(second.processedValidation?.map(row => row.progress?.evaluated), [16, 16, 16]);
  assert.ok(second.processedValidation?.every(row => (row.progress?.pf ?? 0) > 1));
  assert.equal(second.main, second.validationSummary?.passed);
});

test("one-minute replay cycles refresh every processed stage while each set advances its own chain", () => {
  const { result } = fixture(Array(8).fill(.04), {
    simH: 8 / 60,
    stepH: 1 / 60,
    recordValidation: "summary",
    processedStages: { validationN: 1, realN: 1, execN: 1 },
  });
  assert.equal(result.steps.length, 8);
  for (let i = 1; i < result.steps.length; i++)
    assert.equal(result.steps[i].t - result.steps[i - 1].t, M, "the next stage cycle starts one candle later");

  const firstPassingAt = (stage: "validation" | "real" | "exec") => result.steps.find(step =>
    (step.processedValidation?.find(row => row.stage === stage)?.progress?.passed ?? 0) > 0)?.t;
  const mainAt = firstPassingAt("validation"), realAt = firstPassingAt("real"), execAt = firstPassingAt("exec");
  assert.ok(mainAt !== undefined && realAt !== undefined && execAt !== undefined);
  assert.ok(mainAt < realAt && realAt < execAt, "sets advance Base → Main → Real → Exec on successive settled predecessors");

  const set = result.processedStages!.sets.find(row => row.identity.symbol === symbols[0] && row.identity.side === 1)!;
  assert.ok(set.stages.postBase.closedOrders >= 4);
  assert.ok(set.stages.validated!.closedOrders >= 2);
  assert.ok(set.stages.real!.closedOrders >= 1);
  assert.ok(set.stages.active.closedOrders >= 1, "the final stage remains in the same minute-by-minute replay");
});

test("the progress denominator includes built tapes whose Base parent blocked admission", () => {
  const { result } = fixture(Array(8).fill(.04), {
    basePassed: new Set(),
    processedStages: { validationN: 2, realN: 2, execN: 2 },
  });
  assert.deepEqual(result.trades, []);
  const summary = result.processedStages!;
  for (const stage of [summary.validation, summary.real, summary.exec!]) {
    assert.equal(stage.contexts, symbols.length * 2);
    assert.equal(stage.parentBlocked, stage.contexts);
    assert.equal(stage.qualified, 0);
  }
});

test("Cartesian admissions count every child, freeze held masks and fund one shared onset", () => {
  const block = { long: 1, short: 0, minimal: 0, shortPolarity: "positive", minimalPolarity: "positive" } as const;
  const choices = [block, { ...block, long: 2 }];
  const grid = new ProcessedWindowGridReplay({ validationN: 1, realN: 1, execN: 1, reportDetail: "summary",
    windowGrid: { base: choices, validation: choices, real: choices, exec: choices } }, 16);
  const tp = { id, ind, kind: "normal" }, symbol = symbols[0];
  const report = (at: number) => {
    const rows = grid.reportGen(at, () => ([1, -1] as const).map(side =>
      ({ tp, symbol, side, minPf: 1.1, baseAt: () => () => side === 1 })));
    let next = rows.next();
    while (!next.done) next = rows.next();
    return next.value;
  };
  for (let i = 0; i < 7; i++) {
    const order = grid.enter(tp, symbol, 1, 2*i, 1.1, () => true);
    grid.settle(order, 2*i+1, .02);
  }
  const warmupHeld = grid.enter(tp, symbol, 1, 14, 1.1, () => true);
  const funded = grid.enter(tp, symbol, 1, 16, 1.1, () => true);
  assert.equal(funded.stage, "active");
  const deferred = grid.enter(tp, symbol, 1, 17, 1.1, () => true, undefined, false);
  assert.equal(deferred.execDeferred, true);
  const summary = report(18);
  assert.equal(summary.validation.parentBlocked, 4);
  assert.equal(summary.exec!.qualified, 16);
  const a = summary.windowGrid!.activity!;
  assert.deepEqual([a.base.held,a.validation.held,a.real.held,a.exec.held,a.active.held], [6,12,24,48,32]);
  const forward = summary.windowGrid!.forwardPathReturns!;
  assert.equal(forward.fromT, 16);
  assert.equal(forward.stages.exec.held, 32);
  assert.equal(forward.stages.active.held, 16);
  assert.equal(forward.stages.active.closed, 0);
  grid.settle(warmupHeld, 18, -.4);
  grid.settle(deferred, 19, -1);
  grid.settle(funded, 20, .02);
  const final = report(21).windowGrid!;
  const done = final.activity!;
  for (const row of Object.values(done)) assert.equal(row.opened, row.closed);
  assert.equal(done.active.closed, a.active.closed + 32);
  assert.equal(final.forwardPathReturns!.stages.exec.returnPf, .02);
  assert.equal(final.forwardPathReturns!.stages.exec.closed, 32);
  assert.deepEqual(final.forwardPathReturns!.stages.active, { opened: 16, closed: 16, held: 0,
    grossProfit: .32, grossLoss: 0, unknownReturns: 0, returnPf: null, noLoss: true });
  const unknown = grid.enter(tp, symbol, 1, 22, 1.1, () => true);
  grid.settle(unknown, 23, null);
  const base = report(24).windowGrid!.forwardPathReturns!.stages.base;
  assert.equal(base.unknownReturns, 2);
  assert.equal(base.returnPf, null);
});

test("a deferred qualified Exec receipt survives a sibling still learning Real in either lane order", () => {
  const tp = { id, ind, kind: "normal" }, symbol = symbols[0];
  const choices = [{id: "long", execN: 10}, {id: "short", execN: 1}];
  for (const lanes of [choices, choices.slice().reverse()]) for (const reportDetail of [undefined, "summary"] as const) {
    const replay = new ProcessedLaneReplay({ validationN: 1, realN: 1, execN: 1, lanes, reportDetail }, .0015);
    for (let i = 0; i < 3; i++) {
      const entry = replay.enter(tp, symbol, 1, 2*i, 1.1);
      replay.settle(entry, 2*i+1, .02);
    }
    assert.equal(replay.preview(tp, symbol, 1, 6, 1.1)?.stage, "active");
    const entry = replay.enter(tp, symbol, 1, 6, 1.1, undefined, false);
    assert.equal(entry.stage, "real");
    assert.equal(entry.execDeferred, true);
    assert.equal(entry.exec?.state, "qualified");
    replay.settle(entry, 7, -.1);
    assert.equal(replay.preview(tp, symbol, 1, 8, 1.1)?.stage, "postBase");
  }
});

test("failed grid windows keep their settled PF and the correct predecessor receipt", () => {
  const block = { long: 1, short: 0, minimal: 0, shortPolarity: "positive", minimalPolarity: "positive" } as const;
  const grid = new ProcessedWindowGridReplay({ validationN: 1, realN: 1, execN: 1, reportDetail: "summary",
    windowGrid: { base: [block], validation: [block], real: [block], exec: [block] } });
  const tp = { id, ind, kind: "normal" }, symbol = symbols[0];
  const order = grid.enter(tp, symbol, 1, 0, 1.1, () => true);
  grid.settle(order, 1, -.02);
  const proof = grid.preview(tp, symbol, 1, 2, 1.1, () => true)!;
  assert.equal(proof.stage, "postBase");
  assert.deepEqual([proof.validation.state, proof.validation.n, proof.validation.pf], ["failed", 1, 0]);
});

test("explicit lane counts override only their corresponding inherited blocks through restore", async () => {
  const { frozenProcessedPolicy } = await import("./processed-replay.ts");
  const block = {long:20,short:10,minimal:3,shortPolarity:"positive",minimalPolarity:"positive"} as const;
  const policy = {validationN:12,realN:12,execN:12,blocks:{validation:block,real:block,exec:block},
    lanes:[{id:"fast",validationN:2,realN:1,execN:1},{id:"slow",validationN:10},
      {id:"signed",validationN:3,blocks:{validation:block}}]};
  const frozen = frozenProcessedPolicy(policy);
  assert.deepEqual(frozenProcessedPolicy(frozen), frozen);
  const [fast,slow,signed] = processedLanes(frozen).map(l=>l.policy);
  assert.deepEqual(fast.blocks,{});
  assert.deepEqual(slow.blocks,{real:block,exec:block});
  assert.deepEqual(signed.blocks?.validation,block);
  const replay = new ProcessedLaneReplay(frozen,.00192);
  for(let i=0;i<5;i++){
    const order=replay.enter({id,ind,kind:"normal"},symbols[0],1,2*i,1.05);
    assert.equal(order.stage,["postBase","postBase","validated","real","active"][i]);
    replay.settle(order,2*i+1,.02);
  }
});

test("expired Base evidence blocks stale children in grid, full and compact lane reports", () => {
  const b={long:1,short:0,minimal:0,shortPolarity:"positive",minimalPolarity:"positive"} as const;
  const p={validationN:1,realN:1,execN:1,baseScope:"context" as const};
  const tp={id,ind,kind:"axis"}, symbol=symbols[0];
  for(const replay of [new ProcessedLaneReplay(p,.00192),new ProcessedLaneReplay({...p,reportDetail:"summary"},.00192),
    new ProcessedWindowGridReplay({...p,reportDetail:"summary",windowGrid:{base:[b],validation:[b],real:[b],exec:[b]}})]){
    for(let i=0;i<5;i++){
      const order=replay.enter(tp,symbol,1,2*i,1.1,()=>true);
      replay.settle(order,2*i+1,.02);
    }
    const gen=replay.reportGen(11,()=>[{tp,symbol,side:1 as const,minPf:1.1}]);
    let row=gen.next(); while(!row.done) row=gen.next();
    for(const stage of [row.value.validation,row.value.real,row.value.exec!]){
      assert.equal(stage.qualified,0);
      assert.equal(stage.parentBlocked,1);
    }
  }
});

test("missing Exec minute evidence leaves all predecessor closes intact and funds nothing", () => {
  const { result } = fixture(Array(9).fill(.02), {
    processedStages: { validationN: 1, realN: 1, execN: 1, execPullback: true },
  });
  assert.equal(result.trades.length, 0);
  assert.equal(result.skips["processed:portfolio:execPullback"], 6);
  const own = result.processedStages!.sets.find(s => s.identity.symbol === symbols[0])!;
  assert.equal(own.stages.real!.closedOrders, 7);
  assert.equal(own.stages.active.openedOrders, 0);
});
