import { signalCombos, signalSettings } from "../signals.ts";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { barsFromCandles, syntheticCandles, tailBars } from "../market/bars.ts";
import { SeriesCache } from "../indications/cache.ts";
import { isMicroInd } from "../indications/micro.ts";
import { INDICATIONS, indicationState, mtfState } from "../indications/registry.ts";
import { RESEARCH6_IDS } from "../indications/research6.ts";
import { LOW_RANGE_IDS, LOW_RANGE_METHODS, LOW_RANGE_RELATIONS, LOW_RANGE_WINDOWS } from "../indications/low-range.ts";
import { controlledLowRange, controlledLowRangeResearch } from "../indications/test-support.ts";
import { lowRangeExtraSpecs } from "../indications/low-range-extra.ts";
import { BOTS, comboSignal } from "../bots/bots.ts";
import { optimizeLastN, windowDdt, gatedTrades } from "../lastn/optimizer.ts";
import { evaluateConfig } from "../evals/evaluator.ts";
import {
  makeUniverse,
  runPipeline,
  runPipelineSync,
  configId,
  parseConfigId,
  allCombos,
  seriesOf,
  portfolioArmLimit,
} from "./pipeline.ts";
import {
  DEFAULT_SETTINGS,
  DEFAULT_GATES as CURRENT_GATES,
  MINIMAL_PLUS_RANGE,
  MINIMAL_RANGE,
  SHORT_RANGE,
} from "../config.ts";
import { MICRO_RANGE } from "../minimal-coord.ts";
import { minPfOf } from "../minimal-coord.ts";
import { protectSlRatio, protectStepPct } from "../step-pf.ts";
import { INDICATION_KINDS, type Bars, type Trade } from "../domain/types.ts";
import { CompactPipelineSpool } from "../server/compact-pipeline-spool.server.ts";

// Preserve the historical optimizer/grid and clock-window unit contracts in this file.
// The primary configured count policy has independent causality and execution regressions.
const DEFAULT_GATES={...CURRENT_GATES,positionWindows:null};
const END = Date.UTC(2026, 8, 20);
const H = 3_600_000;

function head(b: Bars, k: number): Bars {
  return {
    ...b,
    n: k,
    t: b.t.slice(0, k),
    o: b.o.slice(0, k),
    h: b.h.slice(0, k),
    l: b.l.slice(0, k),
    c: b.c.slice(0, k),
    v: b.v.slice(0, k),
  };
}

describe("indications", () => {
  const full = barsFromCandles("AAA", 5, syntheticCandles("AAA", 5, 600, END));
  const kFull = new SeriesCache(full);

  it("covers every registered indication kind with unique ids", () => {
    const kinds = new Set(INDICATIONS.map((s) => s.kind));
    for (const k of INDICATION_KINDS) assert.ok(kinds.has(k), k);
    assert.equal(new Set(INDICATIONS.map((s) => s.id)).size, INDICATIONS.length);
    assert.ok(INDICATIONS.length >= 140);
  });

  it("higher-timeframe views use completed higher bars only; combined states are prefix-stable", () => {
    const { k: hk, map } = kFull.htf(3);
    for (let i = 0; i < full.n; i++) {
      const j = map[i];
      if (j < 0) continue;
      // the mapped higher bar has closed by the close of bar i
      assert.ok(hk.b.t[j] + hk.b.tfMin * 60_000 <= full.t[i] + full.tfMin * 60_000, `bar ${i}`);
    }
    for (const cut of [301, 452]) {
      const kCut = new SeriesCache(head(full, cut));
      for (const id of ["rsi-mom-14-25", "ichi-tk-9", "hma-16", "cci-20-100", "trend-st"]) {
        const a = mtfState(id, kFull, [3, 6])!;
        const b = mtfState(id, kCut, [3, 6])!;
        for (let i = 0; i < cut; i++) assert.equal(b[i], a[i], `${id} @${i} cut ${cut}`);
      }
    }
  });

  it("never uses future bars (prefix-stable) for every indication", () => {
    for (const cut of [200, 377, 523]) {
      const kCut = new SeriesCache(head(full, cut));
      for (const s of INDICATIONS) {
        const a = indicationState(s.id, kFull)!;
        const b = indicationState(s.id, kCut)!;
        for (let i = 0; i < cut; i++) assert.equal(b[i], a[i], `${s.id} @${i} cut ${cut}`);
      }
    }
  });

  it("produces both directions on a long random walk", () => {
    let both = 0;
    // Relate and relational Break IDs are anchored to one explicit timeframe. This generic test owns one 5m series,
    // so their lane-correct direction checks live in the corresponding family tests instead.
    const unanchored = INDICATIONS.filter(
      (s) =>
        !s.id.startsWith("relate-") &&
        !s.id.startsWith("break-rel-") &&
        !s.id.startsWith("break-mc-rel-") &&
        // Exact decline depths are covered in both directions for every cell by
        // dca-tactic.test.ts, indications-both-sides.test.ts and processing.test.ts.
        !s.id.startsWith("tactic-dca-") &&
        !RESEARCH6_IDS.includes(s.id) &&
        s.kind !== "micro" &&
        s.kind !== "inverse" &&
        s.kind !== "low-range",
    );
    for (const s of unanchored) {
      const st = indicationState(s.id, kFull)!;
      if (st.includes(1) && st.includes(-1)) both++;
    }
    assert.ok(both >= unanchored.length * 0.8, `${both}/${unanchored.length}`);
  });

  it("covers every sparse Low-Range identity in both directions with causal engineered regimes", () => {
    const seen = new Set<string>();
    for (const window of LOW_RANGE_WINDOWS) for (const method of LOW_RANGE_METHODS)
      for (const relation of LOW_RANGE_RELATIONS) {
        const id = `low-range-${window}-${method}-${relation}`;
        seen.add(id);
        for (const side of [1, -1] as const) {
          const b = barsFromCandles("LOW-RANGE", 1, controlledLowRange(window, method, relation, side));
          const full = indicationState(id, new SeriesCache(b));
          assert.ok(full, `${id} is registered`);
          assert.equal(full.at(-1), side, `${id}/${side}`);
          const prefix = head(b, b.n - 1);
          const partial = indicationState(id, new SeriesCache(prefix));
          assert.deepEqual(partial, full.slice(0, prefix.n), `${id}/${side} prefix`);
          const inverse=id+"-inverse";seen.add(inverse);
          assert.deepEqual(indicationState(inverse,new SeriesCache(b)),Int8Array.from(full,x=>-x),inverse);
        }
      }
    for(const spec of lowRangeExtraSpecs()) {
      seen.add(spec.id);
      for(const side of [1,-1] as const) {
        const method=spec.id.match(/-(band-reclaim|squeeze-break|rsi2-reclaim)-/)![1];
        const b=barsFromCandles("LR-EXTRA",1,controlledLowRangeResearch(spec.params.window,method,side));
        const full=indicationState(spec.id,new SeriesCache(b));
        assert.equal(full!.at(-1),side*(spec.id.endsWith("-inverse")?-1:1),spec.id);
      }
    }
    assert.deepEqual([...seen].sort(), [...LOW_RANGE_IDS].sort());
    assert.deepEqual(INDICATIONS.filter((s) => s.kind === "low-range").map((s) => s.id).sort(), [...seen].sort());
  });
});

describe("bots", () => {
  const full = barsFromCandles("BBB", 5, syntheticCandles("BBB", 5, 600, END));
  const kFull = new SeriesCache(full);
  it("every bot × filter is prefix-stable (no look-ahead)", () => {
    const cut = 411;
    const kCut = new SeriesCache(head(full, cut));
    for (const b of BOTS) {
      for (const ind of ["none", "trend-ema", "rsi-extreme"]) {
        const a = comboSignal(b.type, ind, kFull);
        const c = comboSignal(b.type, ind, kCut);
        if (a === null) {
          assert.ok(b.type === "follow" || b.type === "revert");
          assert.equal(ind, "none");
          continue;
        }
        for (let i = 0; i < cut; i++) assert.equal(c![i], a[i], `${b.type}/${ind} @${i}`);
      }
    }
  });
  it("every bot × every indication (signal and Micro ids included) is prefix-stable — Base sees no future bar", () => {
    // the filters above are three of 563 ids; a repainting one would pass Base on history and fail forward
    const ids = ["none", ...INDICATIONS.map((s) => s.id)];
    for (const cut of [250, 517]) {
      const kCut = new SeriesCache(head(full, cut));
      for (const b of BOTS)
        for (const ind of ids) {
          const a = comboSignal(b.type, ind, kFull);
          const c = comboSignal(b.type, ind, kCut);
          if (!a || !c) continue;
          for (let i = 0; i < cut; i++)
            if (c[i] !== a[i]) assert.fail(`${b.type}|${ind} @${i} cut ${cut}`);
        }
    }
  });

  it("revert enters against every onset that follow takes", () => {
    const f = comboSignal("follow", "trend-ema", kFull)!;
    const r = comboSignal("revert", "trend-ema", kFull)!;
    for (let i = 0; i < f.length; i++) assert.equal(r[i], -f[i] || 0);
  });

  it("filter only removes signals that disagree", () => {
    const raw = comboSignal("sandwich", "none", kFull)!;
    const f = comboSignal("sandwich", "trend-ema", kFull)!;
    const st = indicationState("trend-ema", kFull)!;
    for (let i = 0; i < raw.length; i++) {
      if (f[i] !== 0) assert.equal(f[i], raw[i]);
      if (raw[i] !== 0 && st[i] === raw[i]) assert.equal(f[i], raw[i]);
    }
  });
});

function tr(i: number, r: number, dur = 1): Trade {
  return {
    cfg: "x",
    sym: "S",
    side: 1,
    entryT: i * H,
    exitT: (i + dur) * H,
    entry: 1,
    exit: 1,
    r,
    reason: r > 0 ? "tp" : "sl",
    bars: 1,
    mfe: 0,
    mae: 0,
  };
}

describe("last-N", () => {
  it("windowDdt counts an open dip up to now", () => {
    const xs = [tr(0, 0.01), tr(1, -0.01)];
    assert.equal(windowDdt(xs, 0, 2, 10 * H), 9);
  });

  it("only uses trades closed before the entry", () => {
    // trade 0 is a long loser that closes after trade 1 enters; with N=1 trade 1 must not see it
    const xs = [tr(0, -0.05, 5), tr(2, 0.02), tr(3, 0.02)];
    const got = gatedTrades(xs, 1, { ...DEFAULT_GATES, maxDdtH: 1e9 });
    // trade 1 (entry 2h): nothing closed → not taken. trade 2 (entry 3h): trade 1 closed at 3h with +2% → taken.
    assert.deepEqual(
      got.map((t) => t.entryT / H),
      [3],
    );
  });

  it("gating a regime-switching tape beats the ungated baseline and is validated out of sample", () => {
    const xs: Trade[] = [];
    let i = 0;
    for (let cyc = 0; cyc < 12; cyc++) {
      for (let j = 0; j < 25; j++) xs.push(tr(i++, 0.01));
      for (let j = 0; j < 25; j++) xs.push(tr(i++, -0.012));
    }
    const res = optimizeLastN("x", xs, { gates: { ...DEFAULT_GATES, maxDdtH: 1e9 } });
    assert.ok(res.bestN > 0, `bestN ${res.bestN}`);
    assert.ok(res.is.net > res.baseline.is.net);
    assert.ok(res.oos.net > res.baseline.oos.net);
    assert.ok(res.oos.pf > 1);
    assert.ok(res.rows.length > 5);
  });

  it("reports gateOpen as of nowT and never lets future closes qualify it", () => {
    const xs: Trade[] = [];
    let i = 0;
    for (let cyc = 0; cyc < 12; cyc++) {
      for (let j = 0; j < 25; j++) xs.push(tr(i++, -0.012));
      for (let j = 0; j < 25; j++) xs.push(tr(i++, 0.01));
    }
    // The first close in the later winning block lands exactly at 26 h: four prior losses
    // plus this larger win pass N=5, while the same sample just before the close does not.
    xs[25] = tr(25, 0.06);
    // Freeze this clock-boundary fixture's original PF policy; factory floors have a separate regression.
    const gates = { ...DEFAULT_GATES, minPf: 1.1, maxDdtH: 1e9, maxDdr: 0 };
    const historical = optimizeLastN("x", xs, { gates, grid: [5, 10], nowT: 5 * H });
    assert.equal(historical.bestN, 5, "the optimizer still selects its in-sample N");
    assert.equal(historical.gateOpen, false, "the first five completed closes are losses");

    const atClose = optimizeLastN("x", xs, { gates, grid: [5, 10], nowT: 26 * H });
    assert.equal(
      atClose.gateOpen,
      true,
      "a passing close exactly at nowT is included in the current last-N",
    );
    const beforeClose = optimizeLastN("x", xs, { gates, grid: [5, 10], nowT: 26 * H - 1 });
    assert.equal(beforeClose.gateOpen, false, "future closes after nowT are excluded");
  });

  it("keeps optimizer statistics and gate decisions stable when simultaneous closes are permuted", () => {
    const xs = Array.from({ length: 60 }, (_, k) => tr(k, k < 20 ? -0.012 : 0.01));
    const loss = { ...tr(30, -0.03), sym: "AAA" };
    const win = { ...tr(30, 0.04), sym: "BBB" };
    const gates = { ...DEFAULT_GATES, maxDdtH: 1e9 };
    const a = optimizeLastN("x", [...xs, loss, win], { gates, grid: [5, 10], nowT: 80 * H });
    const b = optimizeLastN("x", [...xs, win, loss], { gates, grid: [5, 10], nowT: 80 * H });
    assert.deepEqual(a, b);
  });

  it("marks N=0 as an open, ungated baseline instead of reusing historical IS/OOS PF", () => {
    const res = optimizeLastN("x", [tr(0, -0.01)], {
      gates: { ...DEFAULT_GATES, maxDdtH: 1e9 },
      grid: [5],
      nowT: 0,
    });
    assert.equal(res.bestN, 0, "no candidate window has enough closes");
    assert.equal(res.gateOpen, true, "N=0 means the baseline has no Last-N gate");
  });

  it("a pure loser never succeeds", () => {
    const xs = Array.from({ length: 200 }, (_, k) => tr(k, k % 3 === 0 ? 0.01 : -0.01));
    const res = optimizeLastN("x", xs, { gates: DEFAULT_GATES });
    assert.equal(res.success, false);
  });
});

describe("evals", () => {
  it("windows pass, fail and idle independently", () => {
    const now = 100 * H;
    const xs: Trade[] = [];
    for (let k = 0; k < 60; k++) xs.push(tr(20 + k, k % 4 === 0 ? -0.005 : 0.01));
    xs.sort((a, b) => a.exitT - b.exitT);
    const ev = evaluateConfig("x", xs, { gates: DEFAULT_GATES, nowT: now });
    const w4 = ev.windows.find((w) => w.key === "4h")!;
    assert.equal(w4.n, 0);
    const w72 = ev.windows.find((w) => w.key === "72h")!;
    assert.ok(w72.pass);
    assert.ok(ev.success);
    const bad = evaluateConfig(
      "x",
      xs.map((t) => ({ ...t, r: -Math.abs(t.r) })),
      { gates: DEFAULT_GATES, nowT: now },
    );
    assert.equal(bad.success, false);
  });
});

describe("combos", () => {
  it("a focus that matches nothing stays empty (it used to fall back to every combo)", () => {
    const tfs = [1, 5, 15, 30];
    assert.ok(allCombos(undefined, undefined, tfs).length > 1000);
    assert.deepEqual(allCombos(["follow|does-not-exist"], undefined, tfs), []);
    // a focus whose kind is disabled in the same settings: empty, not everything
    assert.deepEqual(allCombos(["follow|mc-rsi2-5@m5"], ["active"], tfs), []);
    const one = allCombos(["follow|mc-rsi2-5@m5"], undefined, tfs);
    assert.deepEqual(one, [{ bot: "follow", ind: "mc-rsi2-5@m5" }]);
  });

  it("Micro indications are not produced on lanes below Micro's floor (they could pass nothing there)", () => {
    const tfs = [1, 5, 15, 30];
    const micro = (c: { ind: string }) => isMicroInd(c.ind.split("@m")[0]);
    const all = allCombos(undefined, undefined, tfs).filter(micro);
    assert.ok(
      all.some((c) => c.ind.endsWith("@m1")),
      "every lane without a floor",
    );
    const pruned = allCombos(undefined, undefined, tfs, 5).filter(micro);
    assert.equal(
      pruned.filter((c) => c.ind.endsWith("@m1") || c.ind.endsWith("@m1c")).length,
      0,
      "no 1m Micro pair with a 5m floor",
    );
    assert.ok(pruned.length > 0 && pruned.length < all.length, `${pruned.length} of ${all.length}`);
    // only the Micro ones are affected
    assert.equal(
      allCombos(undefined, undefined, tfs, 5).filter((c) => !micro(c) && c.ind.endsWith("@m1"))
        .length,
      allCombos(undefined, undefined, tfs).filter((c) => !micro(c) && c.ind.endsWith("@m1")).length,
    );
  });
});

describe("pipeline", () => {
  it("does not truncate the exhaustive portfolio at the legacy armTop setting", () => {
    assert.equal(portfolioArmLimit({ grid: { ...DEFAULT_SETTINGS.grid, completeProcessing: true }, armTop: 1 }), Infinity);
    assert.equal(portfolioArmLimit({ grid: { ...DEFAULT_SETTINGS.grid, completeProcessing: false }, armTop: 1 }), 1);
  });

  it("config ids round-trip", () => {
    const id = configId("pivot", "sar-std", { tp: 0.012, sl: 0.018, trail: 0.004, hold: 36 });
    assert.equal(id, "pivot|sar-std|tp1.2|sl1.8|tr0.4|h36");
    assert.deepEqual(parseConfigId(id), {
      bot: "pivot",
      ind: "sar-std",
      protect: { tp: 0.012, sl: 0.018, trail: 0.004, hold: 36 },
    });
  });

  it("scores every refined cell and keeps raw tapes only for qualified candidates", () => {
    const s = {
      ...DEFAULT_SETTINGS,
      refineTop: 0,
      evalTop: 0,
      focus: ["follow|dir-thrust@m5", "revert|dir-thrust@m5"],
      signals: { ...DEFAULT_SETTINGS.signals, enabled: false },
    };
    assert.equal(s.toggles.dca, false);
    assert.equal(s.toggles.dcaActive, false);
    const bars = ["A", "B", "C", "D"].map(sym => barsFromCandles(sym, 5, syntheticCandles(sym, 5, 1200, END)));
    const universe = makeUniverse(bars);
    const all = runPipelineSync(universe, s);
    const exhaustiveDigest = createHash("sha256").update(JSON.stringify({
      s2: all.s2.map(x => ({ id: x.id, bot: x.bot, ind: x.ind, protect: x.protect, full: x.full, is: x.is,
        score: x.score, bySym: typeof x.bySym === "string" ? JSON.parse(x.bySym) : x.bySym })),
      ranked: all.ranked.map(x => ({ id: x.id, full: x.full, is: x.is, score: x.score, lastN: x.lastN,
        evalRes: x.evalRes, rank: x.rank, armed: x.armed })),
      tapeKeys: [...all.tapes.keys()], members: all.portfolio.members, guardPct: all.portfolio.guardPct,
      portfolio: { is: all.portfolio.is, oos: all.portfolio.oos, full: all.portfolio.full, hourly: all.portfolio.hourly,
        tape: all.portfolio.tape.map(t => [t.cfg, t.sym, t.side, t.entryT, t.exitT, t.r]) },
    })).digest("hex");
    assert.equal(exhaustiveDigest, "fd890ffe201bfa10f298d001e01d7ada396cef2abe014ac85af1a58fabcf24be",
      "bounded cache lifetimes preserve every exhaustive config, rank and portfolio decision");
    assert.ok(all.s2.length > 2);
    assert.equal(all.ranked.length, all.s2.length);
    for (const cell of all.s2) {
      const ranked = all.ranked.find((row) => row.id === cell.id)!;
      const minPf = minPfOf(DEFAULT_SETTINGS.gates, cell.protect.tag, cell.ind,
        protectStepPct(cell.protect), protectSlRatio(cell.protect));
      const qualified = !!ranked.lastN && ranked.lastN.is.net > 0 && ranked.lastN.is.pf >= minPf;
      const tape = all.tapes.get(cell.id);
      assert.equal(all.tapes.has(cell.id), qualified, cell.id);
      if (qualified) {
        assert.ok((tape?.length ?? 0) >= Math.max(1, cell.full.n), cell.id);
        assert.ok(tape?.every((trade) => trade.cfg === cell.id), cell.id);
      }
      assert.ok(all.runs.has(cell.id), cell.id);
      assert.equal(all.runs.get(cell.id)?.trades.length, 0, `${cell.id} summary does not pin raw trades`);
    }
    const spool = new CompactPipelineSpool();
    try {
      const archived = runPipelineSync(universe, s, undefined, spool);
      assert.deepEqual(
        archived.rankedRefs!.map(({ id, rank, armed }) => [id, rank, armed]),
        all.ranked.map(({ id, rank, armed }) => [id, rank, armed]),
      );
      assert.equal(archived.s2Count, all.s2.length);
      assert.equal(archived.rankedCount, all.ranked.length);
      assert.equal(archived.s2.length, 0, "exhaustive S2 rows are not duplicated in memory");
      assert.equal(archived.ranked.length, 0, "exhaustive ranked details are not duplicated in memory");
      assert.deepEqual(archived.s2Refs!.map(({ id }) => id), all.s2.map(({ id }) => id));
      for (const ref of archived.s2Refs!) {
        const archivedCell = spool.getRanked(ref.id)!;
        const plainCell = all.s2.find((cell) => cell.id === ref.id)!;
        assert.deepEqual({ id: archivedCell.id, bot: archivedCell.bot, ind: archivedCell.ind,
          protect: archivedCell.protect, full: archivedCell.full, is: archivedCell.is, score: archivedCell.score },
        { id: plainCell.id, bot: plainCell.bot, ind: plainCell.ind,
          protect: plainCell.protect, full: plainCell.full, is: plainCell.is, score: plainCell.score }, ref.id);
      }
      assert.deepEqual([...archived.tapes.keys()], [...all.tapes.keys()]);
      for (const summary of archived.rankedRefs!) {
        const detail = archived.rankedArchive?.getRanked(summary.id);
        assert.deepEqual(
          detail && { ...detail, rank: summary.rank, armed: summary.armed },
          all.ranked.find((row) => row.id === summary.id),
          summary.id,
        );
      }
      for (const id of [...all.tapes.keys()].slice(0, 4)) assert.deepEqual(archived.tapes.get(id), all.tapes.get(id), id);
    } finally {
      spool.dispose();
    }
    const replaySpool = new CompactPipelineSpool();
    try {
      const replay = runPipeline(universe, s, undefined, [], universe, replaySpool, false);
      let step = replay.next();
      while (!step.done) {
        assert.notEqual(step.value.stage, "SP");
        step = replay.next();
      }
      assert.equal(step.value.portfolio, null);
      assert.deepEqual(step.value.rankedRefs!.map(({ id, rank }) => [id, rank]),
        all.ranked.map(({ id, rank }) => [id, rank]));
      assert.deepEqual([...step.value.tapes.keys()], [...all.tapes.keys()]);
    } finally {
      replaySpool.dispose();
    }
    const bounded = runPipelineSync(makeUniverse(bars), { ...s, refineTop: 1, evalTop: 1 });
    assert.equal(bounded.ranked.length, 1);
    assert.equal(typeof bounded.s2[0]?.bySym, "object", "bounded runs retain object-form symbol stats");
    assert.deepEqual(bounded.ranked[0].evalRes, all.ranked.find(r => r.id === bounded.ranked[0].id)?.evalRes);
  });

  it("releases exhaustive indicator caches between config batches", () => {
    const bots = ["follow", "revert", "pivot", "trend", "normal", "trailing", "exit", "block"];
    const focus = INDICATIONS.slice(0, 120)
      .map((spec, i) => `${bots[i % bots.length]}|${spec.id}@m5`);
    const bars = ["A", "B", "C", "D"].map(sym => barsFromCandles(sym, 5, syntheticCandles(sym, 5, 1200, END)));
    const universe = makeUniverse(bars);
    const result = runPipelineSync(universe, {
      ...DEFAULT_SETTINGS, tfs: [5], focus, refineTop: 0, evalTop: 0,
      signals: { ...DEFAULT_SETTINGS.signals, enabled: false },
    });
    assert.ok(result.s2.length > 16 * 160, "the fixture crosses an exhaustive cache-release boundary");
    assert.ok(universe.caches.every(cache => cache.size <= 24),
      `derived indicator caches are released in bounded batches: ${universe.caches.map(cache => cache.size).join(",")}`);
  });

  it("runs all stages deterministically and arms only in-sample successes", () => {
    const bars = ["A", "B", "C", "D", "E", "F"].map((s) =>
      tailBars(barsFromCandles(s, 5, syntheticCandles(s, 5, 1200, END)), 1200),
    );
    const s = {
      ...DEFAULT_SETTINGS,
      refineTop: 6,
      evalTop: 12,
      armTop: 3,
      // Keep the deterministic all-indication stage test bounded. Full production Micro/Inverse grids have
      // separate exhaustive worker/grid and frozen 20-symbol replay coverage.
      grid: {
        ...DEFAULT_SETTINGS.grid,
        tp: [0.02],
        slOfTp: [1],
        trailOfTp: [0, 0.25],
        holdH: [4],
        general: false as const,
        long: false as const,
        minimalPlus: { ...MINIMAL_PLUS_RANGE, enabled: false },
        micro: { ...MICRO_RANGE, tp: [0.002], slOfTp: [1, 2], trailOfTp: [0, 0.25] },
        minimal: { ...MINIMAL_RANGE, tp: [0.006], slOfTp: [1], trailOfTp: [0, 0.25] },
        short: { ...SHORT_RANGE, tp: [0.012], slOfTp: [1], trailOfTp: [0, 0.25] },
      },
      focus: [] as string[],
      pinned: [] as string[],
    };
    const a = runPipelineSync(makeUniverse(bars), s);
    const b = runPipelineSync(makeUniverse(bars), s);
    // every timeframe lane that has a series in this universe (5m: independent + combined)
    const u = makeUniverse(bars);
    const lanes = allCombos(undefined, undefined, s.tfs).filter((c) => seriesOf(u, c.ind).length);
    // + the signal sources (Signals processing, on by default) on the lanes present
    const sigs = signalCombos(signalSettings(s.signals), s.tfs).filter(
      (c) => seriesOf(u, c.ind).length,
    );
    assert.equal(a.s1.length, lanes.length + sigs.length);
    assert.ok(
      lanes.some((c) => c.ind.endsWith("@m5c")) && lanes.every((c) => /@m5c?$/.test(c.ind)),
    );
    assert.ok(a.s2.length > 0);
    assert.deepEqual(
      a.ranked.map((r) => r.id),
      b.ranked.map((r) => r.id),
    );
    assert.deepEqual(a.armed, b.armed);
    for (const id of a.armed) {
      const r = a.ranked.find((x) => x.id === id)!;
      // selection is in-sample only, so the out-of-sample numbers reported for the portfolio stay honest
      assert.ok(r.lastN && r.lastN.is.net > 0 && r.lastN.is.pf >= s.gates.minPf);
    }
    assert.ok(a.portfolio.members.length <= 3);
    // cost is applied exactly once, at the configured modeled round-trip rate
    for (const t of a.tapes.values().next().value ?? []) {
      assert.ok(Math.abs(t.r - (t.side * (t.exit - t.entry)) / t.entry + s.cost) < 1e-12);
    }
  });
});

describe("portfolio", () => {
  it("reuses bounded archive-backed tapes across greedy passes and yields selection progress", async () => {
    const { buildPortfolioSteps } = await import("./portfolio.ts");
    const loads = Array(4).fill(0);
    const cands = loads.map((_, i) => ({
      id: `candidate-${i}`,
      bestN: 8,
      loadGatedTrades: () => {
        loads[i]++;
        return Array.from({ length: 10 }, (_, j) => ({
          ...tr(j, 0.01), cfg: `candidate-${i}`,
        }));
      },
    }));
    const work = buildPortfolioSteps(cands, {
      gates: DEFAULT_SETTINGS.gates,
      splitT: 100 * H,
      nowT: 101 * H,
      maxSize: 2,
    });
    const progress: Array<{ phase: "scan" | "guard"; round: number }> = [];
    let result: { members: string[] } | undefined;
    for (;;) {
      const next = work.next();
      if (next.done) {
        result = next.value;
        break;
      }
      progress.push(next.value);
    }
    assert.equal(result?.members.length, 2);
    assert.deepEqual(loads, [1, 1, 1, 1]);
    assert.ok(progress.some((x) => x.phase === "scan" && x.round === 2));
    assert.ok(progress.some((x) => x.phase === "guard"));
  });

  it("hour guard stops entries after the hour's closed trades lose the limit", async () => {
    const { applyHourGuard } = await import("./portfolio.ts");
    const M = 60_000;
    const mk = (e: number, x: number, r: number): Trade => ({
      ...tr(0, r),
      entryT: e * M,
      exitT: x * M,
    });
    // hour 0: loser closes at 10m (-1%), next entry at 20m must be skipped; entry at 5m (before the close) is taken
    const xs = [mk(0, 10, -0.01), mk(5, 30, 0.004), mk(20, 25, 0.01), mk(65, 70, 0.01)];
    const got = applyHourGuard(xs, 0.6).map((t) => t.entryT / M);
    assert.deepEqual(
      got.sort((a, b) => a - b),
      [0, 5, 65],
    );
    assert.equal(applyHourGuard(xs, 0).length, 4);
  });
});
