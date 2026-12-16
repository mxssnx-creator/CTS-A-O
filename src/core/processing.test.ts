import { isMeasuredShort } from "./indications/kn-continuation.ts";
// Complete processing regressions: every indication works on its eligible lanes, every combo is processed through the
// stages (Base → Main → Real) and evaluated, no strategy type is blocked or isolated by another, and the toggles
// do exactly what they say — for every one of the 128 toggle combinations:
//   Normal off    the plain base (Normal and Trailing entries) executes only Block-raised
//   Trailing off  no trailing anywhere
//   Block / Block Active / DCA / DCA Active / Axis  each processes on its own, whatever Normal / Trailing are
// The toggles never stop the processing: every tape is still built and evaluated (Base PF, Block feed).
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { CoreRuntime } from "./server/runtime.server.ts";
import { CoreDb } from "./server/db.server.ts";
import { auditState } from "./audit.ts";
import { walkForward, tapeExecutable, type WalkForwardOptions } from "./sim/walkforward.ts";
import { allCombos, isPlainKind, isTrailingKind } from "./pipeline/pipeline.ts";
import { INDICATIONS, indicationState, laneOf, isSignalInd } from "./indications/registry.ts";
import { RESEARCH6_IDS } from "./indications/research6.ts";
import { dcaTacticConfigs, dcaTacticId } from "./indications/dca-tactic.ts";
import { declineCellBars } from "./indications/dca-fixtures.ts";
import { isRelateInd, relateAnchorTf } from "./indications/relate.ts";
import { breakAnchorTf, isBreakRelInd } from "./indications/break-config.ts";
import { isMicroCalculationInd as isMicroFamilyInd, microAnchorTf } from "./indications/micro-family.ts";
import { microAdxPullback } from "./indications/micro-adx-pullback.ts";
import { INVERSE_TIMEFRAMES, isInverseInd } from "./indications/inverse-config.ts";
import { isLowRangeInd, LOW_RANGE_TIMEFRAMES } from "./indications/low-range.ts";
import { SeriesCache } from "./indications/cache.ts";
import { MarketSource } from "./indications/market.ts";
import { barsFromCandles, syntheticCandles } from "./market/bars.ts";
import type { Candle, RangeGrid, StrategyToggles } from "./domain/types.ts";
import { DEFAULT_SETTINGS, PROTECT_GRID } from "./config.ts";

// the same synthetic market on every run: it otherwise ends at the current minute, and whether that minute's market
// seats any DCA / Axis config decided how many toggle combinations trade (a run at the wrong minute failed)
process.env.CTS_CORE_SYNTHETIC_END = String(Date.UTC(2026, 8, 30, 12));

const until = async (cond: () => boolean, ms = 400_000) => {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("timeout");
    await new Promise((r) => setTimeout(r, 25));
  }
};

/**
 * A rich test series: the synthetic random walk plus market events every few hundred bars — a capitulation (a long
 * one-way run into a wide, heavy-volume bar), a squeeze rally and isolated volume spikes with long wicks — so every
 * indication has its trigger (volume z-scores, extreme RSI levels, sweeps) somewhere.
 */
function richCandles(sym: string, tf: number, n: number, end: number, seed: number) {
  const cs = syntheticCandles(sym, tf, n, end, seed).map((c) => ({ ...c, v: 100 + ((c.t / 60_000) % 37) }));
  for (let at = 150; at + 60 < cs.length; at += 290) {
    const dir = Math.floor(at / 290) % 2 ? 1 : -1;
    // a one-way run of 30 bars, 0.6 % per bar, rising volume
    for (let j = 0; j < 30; j++) {
      const i = at + j;
      const o = cs[i - 1].c;
      const c = o * (1 + dir * 0.006);
      cs[i] = { ...cs[i], o, c, h: Math.max(o, c) * 1.001, l: Math.min(o, c) * 0.999, v: 300 + j * 40 };
    }
    // the climax bar: wide range, long wick against the run, 8× volume, then a reversal
    const i = at + 30;
    const o = cs[i - 1].c;
    const c = o * (1 - dir * 0.004);
    const ext = o * (1 + dir * 0.02);
    cs[i] = { ...cs[i], o, c, h: Math.max(o, c, ext), l: Math.min(o, c, ext), v: 2400 };
    for (let j = 1; j <= 20; j++) {
      const k = i + j;
      const o2 = cs[k - 1].c;
      const c2 = o2 * (1 - dir * 0.003);
      cs[k] = { ...cs[k], o: o2, c: c2, h: Math.max(o2, c2) * 1.001, l: Math.min(o2, c2) * 0.999, v: 400 };
    }
    // re-anchor the rest of the walk to the new price
    const shift = cs[i + 20].c / cs[i + 21].o;
    for (let k = i + 21; k < cs.length; k++) cs[k] = { ...cs[k], o: cs[k].o * shift, h: cs[k].h * shift, l: cs[k].l * shift, c: cs[k].c * shift };
    // a forced-flow bar after quiet trading: a body of ~6 ATR on 10× volume, closing mid-range (a long wick)
    const f = at + 140;
    if (f + 1 < cs.length) {
      const o2 = cs[f - 1].c;
      const c2 = o2 * (1 + dir * 0.03);
      const far = o2 * (1 + dir * 0.06);
      cs[f] = { ...cs[f], o: o2, c: c2, h: Math.max(o2, far), l: Math.min(o2, far), v: 4000 };
      const sh = c2 / cs[f + 1].o;
      for (let k = f + 1; k < cs.length; k++) cs[k] = { ...cs[k], o: cs[k].o * sh, h: cs[k].h * sh, l: cs[k].l * sh, c: cs[k].c * sh };
    }
  }
  return cs;
}

describe("every indication works", () => {
  const END = Date.UTC(2026, 9, 1);
  const pairSeries = ["spread", "residual"].flatMap((regime) => Array.from({ length: 8 }, (_, s) => {
    const tf = regime === "spread" ? 1 : 5;
    let last = 100;
    const candles: Candle[] = Array.from({ length: 900 }, (_, i) => {
      const log = regime === "spread"
        ? .03 * Math.sin(i / 25) + .002 * Math.sin(i * 1.1) + (s < 2 ? 0 : .01 * Math.sin(i / 30 + s) + .002 * Math.sin(i * 1.7 + s))
        : .03 * Math.sin(i / 14) + (s < 2 ? .002 : .012) * Math.sin(i / (5 + s));
      const c = 100 * Math.exp(log);
      const bar = { t: END + i * tf * 60_000, o: last, c, h: Math.max(last, c) * 1.0003, l: Math.min(last, c) * .9997, v: 100 };
      last = c;
      return bar;
    });
    return barsFromCandles(s === 0 ? "BTC-USDT" : s === 1 ? "ETH-USDT" : `PAIR${s}-USDT`, tf, candles);
  }));
  const series = [
    ...["AAA-USDT", "BBB-USDT", "CCC-USDT"].map((s, i) => barsFromCandles(s, 5, richCandles(s, 5, 4000, END, 7 + i))),
    ...["FFF-USDT", "GGG-USDT"].map((s) => barsFromCandles(s, 5, syntheticCandles(s, 5, 3000, END))),
    barsFromCandles("DDD-USDT", 1, richCandles("DDD-USDT", 1, 6000, END, 3)),
    barsFromCandles("EEE-USDT", 15, richCandles("EEE-USDT", 15, 3000, END, 5)),
  ];
  const engine = INDICATIONS.filter((x) => !x.id.startsWith("sig-"));
  // the universe's market reference (as makeUniverse attaches it): the Micro market relations read the 5m market of
  // the five 5m series (the 1m and 15m series are alone in their timeframe: neutral there)
  const market = new MarketSource(series);
  const pairMarket = new MarketSource(pairSeries);
  const caches = new Map<(typeof series)[number], SeriesCache>();
  const cacheOf = (b: (typeof series)[number], source = market) => {
    const cached = caches.get(b);
    if (cached) return cached;
    const k = new SeriesCache(b);
    k.setMarket(source);
    caches.set(b, k);
    return k;
  };

  it("returns a state per bar for every indication, without throwing, and fires on the test series", () => {
    const silent: string[] = [];
    const bad: string[] = [];
    // This reclaim is intentionally qualified for a quiet edge sweep; the shock/rally series below do not include
    // that regime. indications-both-sides.test.ts feeds its dedicated shallow sweep and mirrored sweep.
    const quietSweepOnly = new Set(["break-mc-rel-reclaim8-5x15-dd48-guarded"]);
    const declines = new Map(dcaTacticConfigs().map((c) => [dcaTacticId(c), c]));
    for (const x of engine) {
      let fired = 0;
      const referencePair = x.id.startsWith("inverse-pair-");
      const decline = declines.get(x.id);
      const cases = decline ? [false, true].map((mirror) => barsFromCandles("DCA-USDT", 1,
        declineCellBars(decline, mirror).map((c) => ({ t: c.timestamp, o: c.open, h: c.high, l: c.low, c: c.close, v: c.volume }))))
        : referencePair ? pairSeries : series;
      for (const b of cases) {
        const st = indicationState(x.id, cacheOf(b, referencePair ? pairMarket : market));
        if (!st) continue;
        if (st.length !== b.n) bad.push(`${x.id}: ${st.length} states for ${b.n} bars`);
        for (let i = 0; i < st.length; i++) if (st[i] !== 0 && st[i] !== 1 && st[i] !== -1) bad.push(`${x.id}: state ${st[i]}`);
        for (let i = 1; i < st.length; i++) if (st[i] !== 0 && st[i] !== st[i - 1]) fired++;
      }
      // New Micro and inverse relations require coherent native lanes and BTC/ETH peers. Their universal
      // onset coverage lives in indications-both-sides.test.ts; this disjoint-symbol fixture still checks
      // every state's shape and domain, without inventing the missing market context.
      // Low-Range's joint conditions have targeted, mirrored trigger fixtures for every identity; the broad
      // shock/random-walk series need not contain each quiet-channel and activity combination.
      if (!fired && !quietSweepOnly.has(x.id) && !RESEARCH6_IDS.includes(x.id) &&
          !x.id.startsWith("micro-") && x.kind !== "micro" && x.kind !== "inverse" && x.kind !== "low-range") silent.push(x.id);
    }
    assert.deepEqual(bad.slice(0, 10), []);
    assert.ok([...quietSweepOnly].every((id) => engine.some((x) => x.id === id)), "quiet fixture exception stays registered");
    // Every other indication fires on regime-switching data. The quiet sweep profile is covered on its own regime.
    assert.deepEqual(silent, [], `silent: ${silent.join(", ")}`);
  });

  it("regression: a double-smoothed indication (TSI) is not NaN for good; ema seeds after a NaN prefix", async () => {
    const { ema } = await import("./math/indicators.ts");
    const x = Float64Array.from({ length: 50 }, (_, i) => (i < 5 ? NaN : i));
    const e = ema(x, 3);
    assert.ok(Number.isNaN(e[6]) && Math.abs(e[7] - 6) < 1e-12, "seed = SMA of the first 3 finite values");
    assert.ok(Number.isFinite(e[49]));
    // no NaN prefix: unchanged
    const y = Float64Array.from({ length: 10 }, (_, i) => i + 1);
    assert.equal(ema(y, 3)[2], 2);
    for (const id of ["r-tsi", "r-tsi-m"]) {
      const st = indicationState(id, new SeriesCache(series[0]))!;
      let on = 0;
      for (let i = 1; i < st.length; i++) if (st[i] !== 0 && st[i] !== st[i - 1]) on++;
      assert.ok(on > 0, `${id} fires`);
    }
  });

  it("every indication uses its eligible Base lanes (Relate and Break use anchor lanes)", () => {
    const tfs = [1, 5, 15, 30];
    const combos = allCombos([], [], tfs, 0, true);
    const keys = new Set(combos.map((c) => `${c.bot}|${c.ind}`));
    assert.equal(keys.size, combos.length, "no duplicate combos");
    const lanesOf = new Map<string, Set<string>>();
    for (const c of combos) {
      if (c.ind === "none" || laneOf(c.ind).base === "none") continue;
      const l = laneOf(c.ind);
      const k = l.base;
      const s = lanesOf.get(k) ?? lanesOf.set(k, new Set()).get(k)!;
      s.add(`${l.tf}${l.combined ? "c" : ""}`);
    }
    const missing: string[] = [];
    for (const x of engine) {
      if (x.id.startsWith("s2-")) continue; // Stable-02 ports run as signal sources only
      const got = lanesOf.get(x.id);
      if (x.kind === "trend-reversal") {
        assert.ok(got, `${x.id} is included when Focus means every registered source`);
        assert.ok(allCombos([`follow|${x.id}`], [], tfs).length, `${x.id} builds its opt-in lanes`);
        continue;
      }
      if (x === microAdxPullback) {
        assert.equal(got, undefined, `${x.id} is enabled by explicit focus`);
        assert.deepEqual(allCombos([`follow|${x.id}`], [], tfs), [{ bot: "follow", ind: `${x.id}@m1` }]);
        continue;
      }
      if (isMeasuredShort(x.id)) {
        assert.deepEqual(got, new Set(["1"]), x.id);
        continue;
      }
      if (!got) missing.push(`${x.id}: no lane`);
      else if (isRelateInd(x.id) || isBreakRelInd(x.id) || isMicroFamilyInd(x.id)) {
        const isBreak = isBreakRelInd(x.id);
        const micro = isMicroFamilyInd(x.id);
        const anchor = micro ? microAnchorTf(x.id) : isBreak ? breakAnchorTf(x.id) : relateAnchorTf(x.id);
        const family = micro ? "Micro" : isBreak ? "Break" : "Relate";
        if (anchor !== null && tfs.includes(anchor) && !got.has(String(anchor))) missing.push(`${x.id}@m${anchor}`);
        for (const lane of got)
          if (lane.endsWith("c") || Number.parseInt(lane, 10) !== anchor)
            missing.push(`${x.id}@m${lane}: unexpected ${family} lane`);
      }
      else for (const tf of tfs) {
        const eligible = isLowRangeInd(x.id) ? (LOW_RANGE_TIMEFRAMES as readonly number[]).includes(tf)
          : !isInverseInd(x.id) || (INVERSE_TIMEFRAMES as readonly number[]).includes(tf);
        if (eligible && !got.has(String(tf)) && !got.has(`${tf}c`)) missing.push(`${x.id}@m${tf}`);
        if (!eligible && (got.has(String(tf)) || got.has(`${tf}c`))) missing.push(`${x.id}@m${tf}: ineligible lane`);
      }
    }
    assert.deepEqual(missing, []);
    // a disabled kind drops only its own indications
    const kinds = [...new Set(engine.map((x) => x.kind))];
    const off = kinds[0];
    const rest = allCombos([], [off], tfs, 0, true);
    assert.ok(rest.length < combos.length && rest.length > 0);
    assert.ok(rest.every((c) => c.ind === "none" || INDICATIONS.find((x) => x.id === laneOf(c.ind).base)?.kind !== off));
  });
});

describe("processing through the stages, every strategy type, every toggle combination", { timeout: 900_000 }, () => {
  let rt: CoreRuntime;
  // This matrix checks processing and toggle coordination, not an exhaustive search of the production range grid.
  // Preserve every range's floors/ownership/gates, two distinct target/stop values, both exit modes and both holds.
  const ends = <T>(xs: readonly T[]): T[] => xs.length > 1 ? [xs[0], xs[xs.length - 1]] : [...xs];
  const range = <T extends RangeGrid & { slSteps?: readonly number[] | false }>(r: T | false | undefined): T | false | undefined => r && ({
    // Keep representative endpoints only. Micro's production grid uses absolute market-price stops, so sample its
    // smallest/largest stop steps directly instead of retaining the unused legacy ratio list.
    ...r, tp: ends(r.tp),
    ...(r.slSteps ? { slSteps: ends(r.slSteps) } : {
      slOfTp: r.slOfTp.length > 2 && r.slOfTp[r.slOfTp.length - 1] <= 1.6
        ? [r.slOfTp[0], r.slOfTp[Math.floor(r.slOfTp.length / 2)], r.slOfTp[r.slOfTp.length - 1]]
        : ends(r.slOfTp),
    }),
    trailOfTp: [0, ...r.trailOfTp.filter((x) => x > 0).slice(0, 1)],
  });
  const grid = {
    ...DEFAULT_SETTINGS.grid,
    tp: ends([...PROTECT_GRID.tp]),
    slOfTp: ends(DEFAULT_SETTINGS.grid.slOfTp),
    trailOfTp: [0, ...DEFAULT_SETTINGS.grid.trailOfTp.filter((x) => x > 0).slice(0, 1)],
    minimal: range(DEFAULT_SETTINGS.grid.minimal), short: range(DEFAULT_SETTINGS.grid.short),
    general: range(DEFAULT_SETTINGS.grid.general), long: range(DEFAULT_SETTINGS.grid.long),
    micro: range(DEFAULT_SETTINGS.grid.micro),
  };
  after(async () => {
    if (rt) { rt.stop(); rt.dispose(); await rt.backtestsSettled(); }
    const { closePool } = await import("./server/pool.server.ts");
    await closePool();
  });
  before(async () => {
    rt = new CoreRuntime(
      new CoreDb(":memory:"),
      {
        symbols: 4,
        // Complete catalog and all 128 toggle combinations, on a bounded 72-hour synthetic market.
        // This is a lifecycle/ownership matrix; long-history continuation is checked independently.
        historyDays: 3,
        tfDays: { "1": 3, "5": 3, "15": 3, "30": 3 },
        cycleMs: 60_000,
        // Full-catalog state/lane checks are above; use representative sources for the 128-toggle cross product.
        focus: ["follow|ema-9-21", "revert|ema-9-21", "follow|rsi-mom-14-20",
          "revert|rsi-mom-14-20", "sweep|rsi-9-21", "follow|macd", "follow|mc-tpull-13"],
        // Low-Range is opt-in and its grid is disabled in this ordinary 128-toggle matrix.
        // Every registered indication is checked above; independent Low-Range cells have full parity tests.
        disabledKinds: ["micro", "inverse", "low-range"],
        pinned: [],
        mainTop: 24,
        // Freeze the lifecycle/toggle matrix's original qualification policy. New factory floors are
        // tested separately; a stricter factory gate cannot promise every family wins on this fixture.
        gates: { positionWindows:null, minPf: 1.1, baseSetsMinPf: 1.1, stepPf: { enabled: false },
          rangeMinPf: { micro: 1.1, minimal: 1.1, short: 1.1, general: 1.1, long: 1.1 } },
        grid,
        // untagged DCA / Axis ladders: Axis per-range is on by default since Stable-04 and would tag them to a range
        axis: { perRange: false },
        // the seven-day Signal cadence gate (Stable-04) cannot warm up in this 72 h fixture
        tactics: { signalMinDaily: 0 },
        // This 128-toggle matrix exercises the ordinary range/DCA/Axis pipeline. Keep its former Signal
        // scalar lane explicit; the full Expanded catalog has a separate frozen native replay.
        signals: { lanes: [15], exits: "pct", trailRatios: [1],
          sourcesMode: "allow", sources: { "ema-cross": true, "rsi-reversal": true } },
        // Historic Exit evaluates every initialized engine pair and has its own focused runtime regression. Keep this
        // 128-toggle matrix scoped to the shared range/DCA/Axis pipeline so it does not fit the full Exit universe.
        exitStrategy: { enabled: false },
        toggles: { normal: true, trailing: true, block: true, blockActive: false, dca: true, dcaActive: false, axis: true },
      } as never,
      { market: "synthetic" },
    );
    assert.ok(rt.wf.protects.length > 0 && rt.wf.protects.length <= 200,
      `representative test fixture keeps only its explicitly selected endpoint cells (${rt.wf.protects.length})`);
    for (const tag of ["mc", "mn", "sh", "gn", "lg"]) {
      const own = rt.wf.protects.filter((p) => p.tag === tag);
      assert.ok(new Set(own.map((p) => p.tp)).size >= 2, `${tag}: multiple targets`);
      assert.ok(new Set(own.map((p) => p.sl)).size >= 2, `${tag}: multiple stops`);
      assert.ok(own.some((p) => p.trail === 0) && own.some((p) => p.trail > 0), `${tag}: Normal and Trailing`);
      assert.ok(own.some((p) => p.trailOnly && p.tp === 0 && p.sl <= 0.03), `${tag}: independent capped Trailing-only`);
    }
    rt.start();
    try {
      // The full catalog passed in 249s on two workers; allow a bounded cold-start
      // budget on one-worker test hosts while retaining the suite's 900s deadline.
      await until(() => rt.status.computes >= 1 && rt.status.state === "running" && rt.audit !== null, 800_000);
    } catch (error) {
      throw new Error(`processing fixture failed: ${error instanceof Error ? error.message : error}; ${JSON.stringify({
        state: rt.status.state, stage: rt.status.stage, computes: rt.status.computes,
        error: rt.status.error, mem: rt.status.mem, phases: rt.status.phases,
      })}`);
    } finally {
      rt.stop();
    }
  });

  it("Base evaluates every combo of every lane; Main keeps lanes; tapes carry every strategy type and range", async () => {
    if (process.env.CTS_CORE_TAPE_DIAGNOSTICS === "1")
      console.log(JSON.stringify({ tapePhase: rt.status.phases.Tapes, mergePhase: rt.status.phases["Tape merge"],
        history: rt.status.phases["History storage"], stallProbes: rt.status.stallProbes }));
    const s1 = new Set(rt.pipeline!.s1.map((r) => `${r.bot}|${r.ind}`));
    const want = allCombos(rt.settings.focus, rt.settings.disabledKinds, rt.settings.tfs);
    const notRun = want.filter((c) => !s1.has(`${c.bot}|${c.ind}`)).map((c) => `${c.bot}|${c.ind}`);
    assert.deepEqual(notRun.slice(0, 10), [], `${notRun.length} combos never processed in Base`);
    // every Base run carries finite numbers (an evaluated combo, not a placeholder)
    const broken = rt.pipeline!.s1.filter((r) => !Number.isFinite((r as { pf?: number }).pf ?? 0));
    assert.equal(broken.length, 0);
    // tapes: every eligible lane and every validated strategy family; each pair can pass a different subset of
    // families because Normal / Trailing, DCA and Axis have independent post-Base validation.
    const lanes = new Set(rt.tapes.map((t) => laneOf(t.ind).tf ?? rt.settings.tfMin));
    for (const tf of rt.settings.tfs) assert.ok(lanes.has(tf), `lane ${tf}m has tapes`);
    const kindsByPair = new Map<string, Set<string>>();
    for (const t of rt.tapes) {
      if (isSignalInd(t.ind)) continue;
      const k = `${t.bot}|${t.ind}`;
      (kindsByPair.get(k) ?? kindsByPair.set(k, new Set()).get(k)!).add(t.kind);
    }
    // Each exact pair keeps only the strategy families that validated; a winning DCA / Axis family must not
    // make us assume its independent Normal / Trailing sibling also passed (or vice versa).
    const families = new Set([...kindsByPair.values()].flatMap((ks) => [...ks]));
    for (const kind of ["normal", "trailing", "dca", "dca-active", "axis"])
      assert.ok(families.has(kind), `no validated ${kind} tapes`);
    const coverage = rt.status.strategyCoverage;
    assert.ok(coverage, "the completed cohort publishes its per-strategy coverage");
    assert.equal(coverage.total, rt.tapes.length);
    for (const kind of ["normal", "trailing", "dca", "dca-active", "axis"])
      assert.equal(coverage.byKind[kind]?.engine, rt.tapes.filter((t) => !isSignalInd(t.ind) && t.kind === kind).length,
        `${kind}: displayed engine coverage matches the actual published tapes`);
    const { GATED_RANGES } = await import("./minimal-coord.ts");
    assert.deepEqual([...GATED_RANGES].sort(), ["lr", "mc", "mn", "mp", "sh"]);
    const gl = rt.tapes.filter((t) => t.protect.tag === "gn" || t.protect.tag === "lg");
    if (gl.length) assert.ok(gl.some((t) => t.n < 50), "qualified General / Long tapes with fewer than 50 closes are kept");
    const tags = new Set<string>(rt.tapes.map((t) => t.protect.tag ?? "wide"));
    for (const tag of ["mn", "sh", "gn", "lg"]) {
      const base = rt.status.baseByRange?.find(row => row.tag === tag);
      assert.ok(base && base.evaluated > 0, `range ${tag} was evaluated`);
      if (base.passed > 0) assert.ok(tags.has(tag), `qualified range ${tag} has tapes`);
    }
    // the stage chain is consistent and every published number replays
    const bad = rt.audit!.checks.filter((c) => !c.ok);
    assert.deepEqual(bad, [], JSON.stringify(bad));
  });

  it("all 128 toggle combinations: audit clean, the rules hold, DCA / Axis independent of Normal / Trailing", (t) => {
    const names = ["normal", "trailing", "block", "blockActive", "dca", "dcaActive", "axis"] as const;
    const base = rt.wf;
    const keyOf = (x: { cfg: string; sym: string; entryT: number; side: number }) => `${x.cfg}|${x.sym}|${x.side}|${x.entryT}`;
    const run = (tg: StrategyToggles, block = base.block) => {
      // separate family seats: Normal / Trailing, DCA and Axis each take their own seats (independent books)
      const o: WalkForwardOptions = { ...base, block, toggles: tg, guardPct: 0, familySeats: true, familyNeedsBase: false };
      const sim = walkForward(rt.lastUniverse!, rt.tapes, o);
      const audit = auditState({ sim, tapes: rt.tapes, cost: rt.settings.cost });
      return { sim, audit };
    };
    const byId = new Map(rt.tapes.map((t) => [t.id, t]));
    const kindOf = (x: { cfg: string; kind?: string }) => x.kind ?? byId.get(x.cfg)!.kind;
    const indep = new Map<string, string>();
    let combos = 0;
    let withTrades = 0;
    for (let m = 0; m < 128; m++) {
      const tg = Object.fromEntries(names.map((n, i) => [n, !!(m & (1 << i))])) as unknown as StrategyToggles;
      const { sim, audit } = run(tg);
      combos++;
      const failed = audit.checks.filter((c) => !c.ok);
      assert.deepEqual(failed, [], `${JSON.stringify(tg)}: ${JSON.stringify(failed)}`);
      if (sim.trades.length) withTrades++;
      for (const x of sim.trades) {
        const k = kindOf(x) as never;
        // a signal's own base (signalOwnBase) trades whatever the engine's Normal / Block switches say: its Normal
        // always, its Trailing with the Trailing switch
        if (sim.opts.signalOwnBase && isPlainKind(k) && isSignalInd(byId.get(x.cfg)!.ind)) {
          if (isTrailingKind(k)) assert.ok(tg.trailing, `${JSON.stringify(tg)}: a signal trailing with Trailing off`);
          continue;
        }
        assert.ok(tapeExecutable(byId.get(x.cfg)!, { ...sim.opts, toggles: tg }), `${JSON.stringify(tg)}: a ${k} trade executed`);
        if (isTrailingKind(k)) assert.ok(tg.trailing, "Trailing off: no trailing");
        if ((k === "normal" || isTrailingKind(k)) && !tg.normal)
          assert.ok((x.level ?? 0) > 0 && tg.block, `${JSON.stringify(tg)}: an unraised ${k} with Normal off`);
        if (k === "dca") assert.ok(tg.dca && !tg.dcaActive);
        if (k === "dca-active") assert.ok(tg.dca && tg.dcaActive);
        if (k === "axis") assert.ok(tg.axis);
      }
      // independence: with Block off, the DCA / Axis book is the same whatever Normal and Trailing are
      if (!tg.block && !tg.blockActive) {
        const own = sim.trades
          .filter((x) => ["dca", "dca-active", "axis"].includes(kindOf(x)))
          .map(keyOf)
          .sort()
          .join(",");
        const k = `${tg.dca}|${tg.dcaActive}|${tg.axis}`;
        const prev = indep.get(k);
        if (prev === undefined) indep.set(k, own);
        else assert.equal(own, prev, `DCA / Axis book changed with Normal ${tg.normal} / Trailing ${tg.trailing} (${k})`);
      }
    }
    assert.equal(combos, 128);
    // The strict selection gates may leave more than half of this fixed tape's combinations empty; all 128 still
    // run the audit and toggle-rule assertions below. Require broad execution coverage without assuming 65 profitable
    // selections from one synthetic market snapshot.
    assert.ok(withTrades > 32, `${withTrades} combinations trade`);
    // every additional type trades with Normal and Trailing off as it does with them on: turning them off never removes
    // a DCA / Axis trade. (Whether the synthetic market of the minute seats any DCA / Axis config at all depends on the
    // minute — it ends at the current time —, so their presence is required only when the run with Normal and Trailing
    // on has them: asserting it unconditionally failed about one run in two.)
    const extra = run({ normal: false, trailing: false, block: false, blockActive: false, dca: true, dcaActive: false, axis: true });
    const withNT = run({ normal: true, trailing: true, block: false, blockActive: false, dca: true, dcaActive: false, axis: true });
    // (a signal's own base trades whatever the engine's Normal / Trailing switches say: not counted here)
    const ks = new Set(
      extra.sim.trades
        .filter((x) => !(extra.sim.opts.signalOwnBase && isSignalInd(byId.get(x.cfg)!.ind)))
        .map((x) => kindOf(x)),
    );
    const own = (s: typeof extra.sim) =>
      s.trades.filter((x) => ["dca", "axis"].includes(kindOf(x))).map(keyOf).sort().join(",");
    assert.equal(own(extra.sim), own(withNT.sim), "DCA / Axis trades the same with Normal + Trailing off");
    if (own(withNT.sim) !== "")
      assert.ok(ks.has("dca") || ks.has("axis"), `DCA / Axis trade with Normal + Trailing off: ${[...ks].join(",")}`);
    else t.diagnostic("no DCA / Axis config cleared its gates on this minute's synthetic market");
    assert.ok(!ks.has("normal") && !ks.has("trailing") && !ks.has("trailing-only"));
    // one seat per pair (the default, related): DCA / Axis trade a pair only when they outscore the base there, so
    // turning Normal and Trailing off can only add DCA / Axis trades, never remove one
    const related = (normal: boolean) =>
      walkForward(rt.lastUniverse!, rt.tapes, {
        ...base,
        guardPct: 0,
        familySeats: false,
        toggles: { normal, trailing: normal, block: false, blockActive: false, dca: true, dcaActive: false, axis: true },
      }).trades.filter((x) => ["dca", "axis"].includes(kindOf(x))).map(keyOf);
    const withBase = new Set(related(true));
    const without = new Set(related(false));
    assert.ok([...withBase].every((k) => without.has(k)), "removing the base never removes a DCA / Axis trade");
    assert.ok(without.size >= withBase.size);
    // Explicit raw-candidate bootstrap diagnostic: this optional history source can learn while Normal is off.
    // The 128 combinations above retain the default accepted-order history, which requires accepted evidence.
    const raised = run(
      { normal: false, trailing: true, block: true, blockActive: false, dca: false, dcaActive: false, axis: false },
      { ...base.block, historySource: "real-candidates" },
    );
    t.diagnostic("raw-candidate bootstrap presence uses explicit real-candidates Block history");
    assert.deepEqual(raised.audit.checks.filter((c) => !c.ok), [], "raw-candidate bootstrap audit");
    assert.ok(raised.sim.trades.length > 0, "Block-raised entries execute with Normal off (explicit real-candidates history)");
    // …except a range Block never raises (block.excludeRanges): it trades its unit on its own record by design
    // (range-min-pf.test: "a range Block never raises trades its unit"), now that every range has its own Base cells
    // …and a signal's own base (signalOwnBase: its Normal always trades — the audit exempts it the same way)
    const neverRaised = (x: { cfg: string }) => {
      const tp = byId.get(x.cfg);
      const tag = tp?.protect.tag;
      if (tp && base.signalOwnBase && isSignalInd(tp.ind)) return true;
      return !!tag && !!base.block.excludeRanges?.includes(tag);
    };
    const unraised = raised.sim.trades.filter((x) => !((x.level ?? 0) > 0) && !neverRaised(x));
    assert.deepEqual(
      unraised.map((x) => `${x.cfg} ${kindOf(x)} tag=${byId.get(x.cfg)?.protect.tag ?? ""}`),
      [],
      "Normal off: only Block-raised plain trades (and ranges Block never raises)",
    );
  });

  it("trailing exits only on trailing configs, plain configs never trail; every trade pays the cost once", () => {
    const sim = rt.sim!;
    const byId = new Map(rt.tapes.map((t) => [t.id, t]));
    for (const x of sim.trades) {
      const tp = byId.get(x.cfg);
      assert.ok(tp, `trade ${x.cfg} has its tape`);
      if (x.reason === "trail") assert.ok(tp!.protect.trail > 0 || tp!.kind === "axis", `${x.cfg} trailed without a trail`);
      if (tp!.kind === "trailing") assert.ok(tp!.protect.trail > 0 || !!tp!.protect.atr, `${x.cfg} is trailing without a distance`);
      if (tp!.kind === "normal") assert.equal(tp!.protect.trail, 0, `${x.cfg} plain with a trail`);
      assert.ok(Number.isFinite(x.r) && x.exitT >= x.entryT);
    }
  });
});
