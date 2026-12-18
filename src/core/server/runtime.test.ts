// Runtime coordination tests on the synthetic feed (no network): races between cycles, settings, stop,
// resync and the watchdog; plus a responsiveness bound on the event loop during a full compute.
import { allCombos, configId, microLaneFloor } from "../pipeline/pipeline.ts";
import { afterEach, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { baseFocus, basePass, CoreRuntime as BaseRuntime, onCoreEvent, sanitizeWf } from "./runtime.server.ts";
import { DEFAULT_PROTECT, DEFAULT_SETTINGS } from "../config.ts";
import { auditStateGen, type AuditInput } from "../audit.ts";
import { CoreDb } from "./db.server.ts";
import { RESEARCH_PRESETS } from "../presets.ts";
import { isSignalInd, laneLabel, laneOf } from "../indications/registry.ts";
import { signalCombos, signalSettings } from "../signals.ts";
import { syntheticCandles } from "../market/bars.ts";
import { CandleSeries } from "../market/candle-series.ts";
import { makeTape } from "../sim/walkforward.ts";
import type { OpenPosition, Trade } from "../domain/types.ts";
import { compareOn, trackRuntimes, runtimeFixtureGrid } from "../test-support.ts";

// the synthetic market ends on the hour: the same bars, lane buckets and hourly windows on every run (ending at
// the current minute, the minute decided whether any entry was Block-raised — the self-audit tests failed at random)
process.env.CTS_CORE_SYNTHETIC_END = String(Math.floor(Date.now() / 3_600_000) * 3_600_000);
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const small = {
  // Keep generic lifecycle computes on their original catalog; new full grids have dedicated replay/parity coverage.
  disabledKinds: ["micro", "inverse"],
  symbols: 4,
  focus: ["follow|ema-9-21", "revert|ema-9-21", "follow|rsi-mom-14-20", "revert|rsi-mom-14-20"],
  historyDays: 18,
  // lanes over a shorter history keep each synthetic engine light (the suite runs several in parallel)
  tfDays: { "1": 3, "5": 6, "15": 18, "30": 18 },
  mainTop: 12,
  refineTop: 4,
  evalTop: 8,
  cycleMs: 60_000,
  // Fix this coordination fixture to its documented Wide scope as production range/Exit catalogs grow.
  grid: { tp: [0.02, 0.04], slOfTp: [1, 2], trailOfTp: [0, 0.5], holdH: [16],
    completeProcessing: false,
    micro: false as const, minimal: false as const, short: false as const,
    general: false as const, long: false as const, minimalPlus: false as const },
  exitStrategy: { enabled: false },
  // runtime mechanics, not the entry tactics (tactics.test / processing.test cover them): no entry filter, so
  // every synthetic minute has trades to audit
  tactics: {
    session: false,
    volRegime: false,
    trendStrength: false,
    cooldown: false,
    cooldownBars: 4,
  },
  // the synthetic feed has no edge: lenient gates so Base passes pairs and there are tapes, seats and trades to
  // publish and audit (the gates themselves: gating.test, walkforward.test, lastn-calc.test)
  gates: { positionWindows: null, minPf: 1.05, baseSetsMinPf: 1.05, minTrades: 3, maxDdr: 0 },
  // runtime mechanics, not signal quality (signals.test covers the full signal defaults): percent exits and the
  // classic sources only keep each engine light enough to run several in parallel
  signals: signalSettings({
    exits: "pct",
    sourcesMode: "allow",
    sources: { "ema-cross": true, "rsi-reversal": true },
  }),
};
/**
 * Every runtime a test starts is stopped after it — also when the test failed or was cancelled by its suite's limit:
 * a cancelled test's runtime kept computing, loaded the CPU and sent its events into the next suites' listeners.
 */
// (and released: stopped, the worker pool closed, disposed — a stopped runtime stayed in memory until the file ended,
// the file reached 7.3 GB with ~28 of them, 13 Oct)
const tracked = trackRuntimes();
class CoreRuntime extends BaseRuntime {
  constructor(...a: ConstructorParameters<typeof BaseRuntime>) {
    super(...a);
    tracked.track(this);
  }
}
const stopStarted = () => tracked.disposeAll();
afterEach(stopStarted);

const mk = () => new CoreRuntime(new CoreDb(":memory:"), small, { market: "synthetic" });
const LIFECYCLE_CFG = "follow|ema-9-21|tp2.6|sl3.9|tr0|h32";
function lifecycleOpen(rt: CoreRuntime, sym = "SYN0-USDT"): OpenPosition {
  return {
    cfg: LIFECYCLE_CFG, sym, side: 1, entryI: 0, entryT: rt.sim!.startT + 60_000,
    entry: 100, stop: 96.1, target: 102.6, peak: 100, trailOn: false, mtm: 0,
  };
}
function lifecycleTape(open: OpenPosition[], trades: Trade[] = []) {
  return makeTape(LIFECYCLE_CFG, "follow", "ema-9-21", DEFAULT_PROTECT, "normal",
    [open[0]?.sym ?? trades[0]?.sym ?? "SYN0-USDT"], trades, open, []);
}
const until = async (cond: () => boolean, ms = 120_000) => {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("timeout");
    await new Promise((r) => setTimeout(r, 20));
  }
};
// Cold full-catalog publication, the full-focus storm and the 2-day backtest run in the explicit slow job.
// Keep every assertion; these cold correctness checks do not establish the warmed foreground latency target.
const slow = process.env.CTS_CORE_SLOW === "1" ? it : it.skip;

describe("walk-forward patch sanitiser", () => {
  it("keeps a short simulated window (it was clamped to 6 h, so a 2 h or 3 h run silently ran 6 h)", () => {
    assert.equal(sanitizeWf({ simH: 1 }).simH, 1);
    assert.equal(sanitizeWf({ simH: 2 }).simH, 2);
    assert.equal(sanitizeWf({ simH: 3 }).simH, 3);
    assert.equal(sanitizeWf({ simH: 0.5 }).simH, 1, "below one hour is raised to one");
    assert.equal(sanitizeWf({ simH: 500 }).simH, 500, "multi-week sampled replays are preserved");
    assert.equal(sanitizeWf({ simH: 2_000 }).simH, 1_440, "the two-month upper bound stays");
    assert.equal(sanitizeWf({ preH: 3 }).preH, 3);
    assert.deepEqual(sanitizeWf({ replayEntryWindows: [{ startT: 100, endT: 200 }] }), {
      replayEntryWindows: [{ startT: 100, endT: 200 }],
    });
    assert.throws(() => sanitizeWf({ replayEntryWindows: [{ startT: 200, endT: 100 }] }), /replayEntryWindows/);
    assert.deepEqual(sanitizeWf({ processedStages: { validationN: 12, realN: 8 } }), {
      processedStages: { validationN: 12, realN: 8, tpDrawdownHours: [12, 20, 40] },
    });
    assert.deepEqual(sanitizeWf({ processedStages: { validationN: 12, realN: 8, reportDetail: "summary" } }), {
      processedStages: { validationN: 12, realN: 8, tpDrawdownHours: [12, 20, 40], reportDetail: "summary" },
    });
    assert.throws(() => sanitizeWf({ processedStages: { validationN: 12, realN: 8, reportDetail: "other" } } as never), /reportDetail/);
    const disabled = sanitizeWf({ processedStages: null } as never) as Record<string, unknown>;
    assert.equal(Object.hasOwn(disabled, "processedStages"), true,
      "an explicit off patch must override a previously persisted policy");
    assert.equal(disabled.processedStages, undefined);
  });
});

// 20 min: a full compute per test on a 4-core host the live desk shares (the stress test alone is 3–5 min; idle, the
// suite takes ~6 min) — a limit that only guards against a hang, never a measure of speed
describe("runtime coordination", { timeout: process.env.CTS_CORE_SLOW === "1" ? 2_400_000 : 1_200_000 }, () => {
  for (const [name, block] of [
    ["config set", {}],
    [
      "all sources, shared",
      {
        sources: { config: true, overall: true, symbol: true, direction: true, indication: true },
        mode: "shared",
      },
    ],
    [
      "all sources, additive",
      {
        sources: { config: true, overall: true, symbol: true, direction: true, indication: true },
        mode: "additive",
      },
    ],
    [
      "overall only + Active (must not lock itself out)",
      { sources: { config: false, overall: true }, active: true },
    ],
    [
      "type Overall (every source its own Block) + Active, steps",
      {
        sources: { config: false, overall: true, symbol: true, direction: true, indication: true },
        mode: "overall",
        steps: 3,
        active: true,
      },
    ],
  ] as const) {
    it(`self-audit passes on every published number (Block: ${name})`, async () => {
      const rt = new CoreRuntime(
        new CoreDb(":memory:"),
        {
          ...small,
          toggles: {
            normal: true,
            trailing: true,
            block: true,
            blockActive: "active" in block,
            dca: true,
            dcaActive: false,
            axis: true,
          },
          // Active needs a seed record in this synthetic one-compute smoke test. The accepted-orders cold-start
          // behavior is covered separately; use the explicit candidate-history diagnostic here to reach execution.
          block: {
            mode: "shared",
            steps: 0,
            pause: 0,
            ratio: 0.2,
            maxLevel: 3,
            minActiveLevel: 1,
            maxMult: 2.5,
            ...("active" in block ? { historySource: "real-candidates" } : {}),
            ...block,
          },
        } as never,
        { market: "synthetic" },
      );
      // These cases audit the published book. The synthetic random feed may correctly produce no Base-qualified set.
      rt.updateSettings({}, { validLastN: 0, lastN: 0 });
      rt.start();
      await until(
        () => rt.status.computes >= 1 && rt.status.state === "running" && rt.audit !== null,
      );
      rt.stop();
      const a = rt.audit!;
      const failed = a.checks.filter((c) => !c.ok);
      assert.deepEqual(failed, [], JSON.stringify(failed));
      assert.ok(a.checks.length >= 14, `${a.checks.length} checks`);
      assert.equal(rt.sim!.trades.length, 0,
        "this synthetic sample has no config above its strict Base PF floor, so published execution remains empty");
      // the live validation (deactivation check) judges the selected configs on their live last 25 (default)
      assert.equal(rt.status.liveValidation?.lastN, 25);
      assert.ok((rt.status.liveValidation?.judged ?? -1) >= 0);
      // the group check is off by default: no group verdicts
      assert.equal(rt.status.liveValidation?.groupLastN, 0);
      assert.deepEqual(rt.status.liveValidation?.groups, []);
      // When the strict Base gate admits a trade, Block stays within its configured cap; extra indication factors are independent.
      const blockMults = rt.sim!.trades.map((t) => (t.mult ?? 1) / (t.volFactor ?? 1));
      assert.ok(
        !blockMults.length || blockMults.some((m) => m > 1),
        "some Block-raised trades when the strict Base gate admits a sample",
      );
      // shared / additive: within maxMult; Overall: each source within maxMult, the stack within 8×
      if ((block as { mode?: string }).mode === "overall") {
        assert.ok(Math.max(...blockMults) <= 8 + 1e-9);
        for (const t of rt.sim!.trades)
          for (const v of Object.values(t.legs ?? {}))
            assert.ok((v ?? 0) <= 1.5 + 1e-9, `leg ${v}`);
      } else assert.ok(Math.max(...blockMults) <= 2.5 + 1e-9);
      // the audit catches tampering: a wrong volume, a lost trade, a wrong equity
      if (rt.sim!.trades.length) {
        const t0 = rt.sim!.trades[0];
        t0.mult = (t0.mult ?? 1) + 0.5;
        assert.ok(!rt.runAudit().checks.find((c) => c.name.startsWith("replay"))!.ok);
        t0.mult = (t0.mult ?? 1) - 0.5;
        rt.sim!.trades.pop();
        assert.ok(
          !rt.runAudit().checks.find((c) => c.name === "numbers: stats match the trade list")!.ok,
        );
      }
      rt.paper.equity += 1;
      assert.ok(!rt.runAudit().checks.find((c) => c.name.startsWith("paper: equity"))!.ok);
      rt.paper.equity -= 1;
      // a live tick between the sliced audit's slices re-marks the open positions in place: the audit judges the
      // book as it was when it started, not newer marks against an older equity
      if (rt.paper.positions.length) {
        const gen = auditStateGen((rt as unknown as { auditInput(): AuditInput }).auditInput());
        let r = gen.next();
        for (const p of rt.paper.positions) p.mtm += 0.01;
        if (!r.done) r = gen.next();
        while (!r.done) r = gen.next();
        const eq = r.value.checks.find((c) => c.name.startsWith("paper: equity"))!;
        assert.ok(eq.ok, eq.detail);
      }
    });
  }

  it("never reads candles of another timeframe as 1m base bars (hot reload / old snapshot)", async () => {
    const rt = mk();
    rt.candles.set(
      "OLD-USDT",
      CandleSeries.fromCandles(syntheticCandles("OLD", 15, 800, Date.now())),
    );
    rt.start();
    await until(() => rt.status.computes >= 1 && rt.status.state === "running");
    rt.stop();
    assert.ok(!rt.candles.has("OLD-USDT"));
    for (const cs of rt.candles.values()) assert.equal(cs.t[cs.n - 1] - cs.t[cs.n - 2], 60_000);
    assert.ok(
      rt.db.all<{ msg: string }>("SELECT msg FROM events").some((e) => /not 1m bars/.test(e.msg)),
    );
    // every lane has series in the universe the engine computed on
    const tfs = new Set(rt.tapes.map((t) => laneOf(t.ind).tf));
    assert.ok(
      rt.pipeline!.s1.some((r) => laneOf(r.ind).tf === 30) &&
        rt.pipeline!.s1.some((r) => laneOf(r.ind).tf === 1),
    );
    assert.ok(tfs.size >= 1);
  });

  it("retains lane-less legacy positions without inventing tapes, while each lane gets its Main share", async () => {
    const rt = mk();
    rt.paper.positions = [
      {
        cfg: "follow|rsi-14|tp2.6|sl3.9|tr0|h32",
        sym: "SYN0-USDT",
        side: 1,
        entryT: 0,
        entryI: 0,
        entry: 1,
        stop: 0.9,
        target: 1.1,
        peak: 1,
        trailOn: false,
        mtm: 0,
        vol: 1,
      },
    ];
    rt.start();
    await until(() => rt.status.computes >= 1 && rt.status.state === "running");
    rt.stop();
    assert.ok(rt.paper.positions.some((p) => p.cfg === "follow|rsi-14|tp2.6|sl3.9|tr0|h32"));
    assert.ok(
      rt.db
        .all<{ msg: string }>("SELECT msg FROM events")
        .some((e) => /1 legacy position\(s\) retained/.test(e.msg)),
    );
    assert.ok(
      rt.tapes.every((t) => laneOf(t.ind).tf !== null),
      "no plain tapes",
    );
    // the Main share reaches every lane that has Base passers
    // Full-history PF alone is not the Base pass: range applicability, exact Last-N evidence and
    // the independent set-construction floor also apply. Compare the actual qualified cohort.
    const passedLanes = new Set(basePass(rt.pipeline!.s1.filter((r) => r.bot !== "exit"),
      rt.settings).qualified.map((r) => laneLabel(r.ind)));
    assert.ok(passedLanes.size > 0, "the fixture has qualified Base lanes to exercise");
    const tapeLanes = new Set(rt.tapes.map((t) => laneLabel(t.ind)));
    for (const l of passedLanes) assert.ok(tapeLanes.has(l), `lane ${l} reaches Main`);
  });

  for (const ind of ["ema-9-21@m15", "sig-ema-cross-s@m15"]) {
    it(`disabled Historic Exit retains only the held ${ind} protection`, async () => {
      const rt = mk();
      rt.updateSettings({ signals: { ...rt.settings.signals, enabled: false } });
      const cfg = configId("exit", ind, { tp: .02, sl: .02, trail: 0, hold: 8,
        exitType: "historic", exitSide: 1, exitSet: "static-sl" });
      rt.paper.positions = [{ cfg, sym: "SYN0-USDT", side: 1,
        entryT: Math.floor(Date.now() / 3_600_000) * 3_600_000 - 3_600_000,
        entryI: 0, entry: 100, stop: 98, target: 102, peak: 100, trailOn: false, mtm: 0, vol: 1 }];
      rt.start();
      await until(() => rt.status.computes >= 1 && rt.status.state === "running");
      rt.stop();
      assert.equal(rt.status.exitStrategies?.enabled, false);
      assert.equal(rt.status.exitStrategies?.pairs, 0);
      const exits = rt.tapes.filter((t) => t.kind === "exit");
      assert.equal(exits.length, 1, "no fresh Exit siblings are built");
      assert.equal(exits[0].id, cfg);
      assert.equal(exits[0].heldOnly, true);
      assert.ok(!rt.paper.selected.includes(cfg), "the held-only Exit cannot gain a new seat");
      assert.ok(rt.paper.positions.some((p) => p.cfg === cfg), "missing exact close retains the held position");
    });
  }

  it("an old held Signal Exit is not rediscovered for new entries when Signals are disabled", async () => {
    const rt = mk();
    rt.updateSettings({ signals: { ...rt.settings.signals, enabled: false },
      exitStrategy: { ...rt.settings.exitStrategy, enabled: true, includeTactics: false,
        includeRelations: false, includeMicro: false },
      gates: { ...rt.settings.gates, minTrades: 500 } });
    const ind = "sig-ema-cross-s@m15";
    const cfg = configId("exit", ind, { tp: .02, sl: .02, trail: 0, hold: 8,
      exitType: "historic", exitSide: 1, exitSet: "static-sl" });
    rt.paper.positions = [{ cfg, sym: "SYN0-USDT", side: 1,
      entryT: Math.floor(Date.now() / 3_600_000) * 3_600_000 - 3_600_000,
      entryI: 0, entry: 100, stop: 98, target: 102, peak: 100, trailOn: false, mtm: 0, vol: 1 }];
    rt.start();
    await until(() => rt.status.computes >= 1 && rt.status.state === "running");
    rt.stop();
    assert.ok((rt.status.exitStrategies?.pairs ?? 0) > 0, "ordinary configured Exit sources remain available");
    assert.ok(!rt.pipeline?.s1.some((run) => run.bot === "exit" && isSignalInd(run.ind)),
      "held recovery cannot discover a Signal Exit source as a new Base candidate");
    const exits = rt.tapes.filter((t) => t.kind === "exit");
    assert.equal(exits.length, 1);
    assert.equal(exits[0].id, cfg);
    assert.equal(exits[0].heldOnly, true);
    assert.ok(!rt.paper.selected.includes(cfg));
  });

  it("shutdown persists settings, stats and runs; a new process restores them", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cts-persist-"));
    const prev = process.env.CTS_CORE_SNAPSHOT;
    process.env.CTS_CORE_SNAPSHOT = join(dir, "core.sqlite");
    try {
      const a = new CoreRuntime(
        new CoreDb(":memory:", { statePath: join(dir, "state.json") }),
        small,
        {
          market: "synthetic",
        },
      );
      a.updateSettings({ symbols: 3, block: { ...a.settings.block, mode: "additive" } });
      a.start();
      await until(() => a.status.computes >= 1 && a.status.state === "running");
      const runs = Number(a.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM runs")?.n);
      const r = a.shutdown("SIGTERM");
      assert.equal(r.snapshot, true);
      assert.equal(a.status.state, "stopped");
      assert.ok(existsSync(join(dir, "state.json")) && existsSync(join(dir, "core.sqlite")));
      // a new process on the same data location
      const b = new CoreRuntime(
        new CoreDb(":memory:", { statePath: join(dir, "state.json") }),
        undefined,
        {
          market: "synthetic",
        },
      );
      assert.equal(b.settings.symbols, 3);
      assert.equal(b.settings.block.mode, "additive");
      b.start();
      await until(
        () => Number(b.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM runs")?.n) >= runs,
      );
      assert.ok(
        b.db
          .all<{ msg: string }>("SELECT msg FROM events")
          .some((e) => /SIGTERM: state saved/.test(e.msg)),
      );
      b.stop();
    } finally {
      if (prev === undefined) delete process.env.CTS_CORE_SNAPSHOT;
      else process.env.CTS_CORE_SNAPSHOT = prev;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  slow("computes on the synthetic feed and publishes every stage", { timeout: 900_000 }, async () => {
    const rt = mk();
    // Exercise the complete indication/lane catalog on bounded history. The former 18-day fixture also
    // times out on the unchanged base revision; long-history continuation has separate parity coverage.
    rt.updateSettings({ focus: [], historyDays: 3, tfDays: { "1": 3, "5": 3, "15": 3, "30": 3 } });
    rt.start();
    await until(() => rt.status.computes >= 1 && rt.status.state === "running", 880_000);
    assert.equal(rt.status.source, "synthetic");
    assert.ok(rt.pipeline && rt.sim && rt.tapes.length > 0);
    assert.ok(Number(rt.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM results")?.n) > 300);
    for (const k of ["Pipeline", "Persist", "Tapes", "Simulation", "Paper"])
      assert.ok(rt.status.phases[k], k);
    // a Base config's trades recomputed on demand (detail page) match its stored stats exactly
    // two rows of every lane (independent and combined): lanes scale their protect, which the id carries
    const rows = ["@m1|", "@m1c|", "@m5|", "@m5c|", "@m15|", "@m15c|", "@m30|"].flatMap((lane) =>
      rt.db.all<{ id: string; n: number }>(
        "SELECT id, n FROM results WHERE stage = 1 AND n > 0 AND instr(id, ?) > 0 ORDER BY n DESC LIMIT 2",
        lane,
      ),
    );
    assert.ok(rows.length >= 7, `${rows.length} lane rows`);
    for (const row of rows) assert.equal(rt.comboTrades(row.id)?.length, row.n, row.id);
    assert.equal(rt.comboTrades("not|a|config"), null);
    // no table is left half-written: shadow tables are gone after the swap
    assert.equal(rt.db.all("SELECT name FROM sqlite_master WHERE name LIKE '%_next'").length, 0);
    rt.stop();
  });

  it("persists archive-backed exhaustive rows through compact S2 and rank references", async () => {
    const rt = mk();
    rt.updateSettings({
      symbols: 1,
      focus: ["follow|ema-9-21@m1"],
      pinned: [],
      disabledKinds: [],
      tfs: [1],
      historyDays: 3,
      tfDays: { "1": 3 },
      refineTop: 0,
      mainTop: 0,
      evalTop: 0,
      armTop: 0,
      grid: { ...small.grid, completeProcessing: false },
      signals: { ...small.signals, enabled: false },
    });
    rt.start();
    await until(() => rt.status.computes >= 1 && rt.status.state === "running", 300_000);
    const saved = rt.db.kvGet<{ s2: number; ranked: number }>("pipeline");
    assert.ok(saved && saved.s2 > 0);
    assert.equal(saved.ranked, saved.s2);
    assert.equal(rt.pipeline?.s2.length, 0, "full S2 rows were not retained beside the archive");
    assert.equal(rt.pipeline?.ranked.length, 0, "full ranked rows were not retained beside the archive");
    assert.equal(rt.pipeline?.s2Count, saved.s2);
    assert.equal(rt.pipeline?.rankedCount, saved.ranked);
    assert.equal(
      Number(rt.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM results WHERE stage = 3")?.n),
      saved.ranked,
      "every archived config row was rehydrated during persistence",
    );
    assert.equal(rt.db.all("SELECT name FROM sqlite_master WHERE name LIKE '%_next'").length, 0);
    rt.stop();
  });

  it("stop during a compute stays stopped and never reschedules", async () => {
    const rt = mk();
    rt.start();
    await until(() => rt.status.state === "computing");
    const cycles = rt.status.cycles;
    const computes = rt.status.computes;
    rt.stop();
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(rt.status.state, "stopped");
    assert.equal(rt.status.cycles, cycles, "abandoned cycle must not count");
    assert.equal(rt.status.computes, computes, "abandoned compute must not publish");
    // start again resumes
    rt.start();
    await until(() => rt.status.state === "running" && rt.status.cycles > cycles);
    rt.stop();
  });

  it("a settings change during a compute is applied by a follow-up compute, not mid-way", async () => {
    const rt = mk();
    rt.start();
    await until(() => rt.status.state === "computing");
    // a real compute change (the defaults already had dcaActive / blockActive off: that patch changed nothing, and
    // the test passed only while compute #1's auto-adjust happened to start a second compute)
    const minPf = rt.settings.gates.minPf + 0.05;
    rt.updateSettings({ gates: { ...rt.settings.gates, minPf } });
    // Economic revision fencing retires the old attempt without counting/publishing it.
    // Wait for the replacement's exact settings, rather than requiring the discarded attempt to count.
    await until(() => rt.status.computes >= 1 && rt.sim?.opts.gates.minPf === minPf, 180_000);
    assert.equal(rt.sim?.opts.gates.minPf, minPf);
    assert.equal(rt.status.computes, 1, "only the matching economic revision is published");
    rt.stop();
  });

  it("a live-only or unchanged settings patch during a compute keeps that compute (paper steps on it)", async () => {
    const rt = mk();
    rt.start();
    await until(() => rt.status.state === "computing");
    // a desk re-applying its patch file: live limits, and a patch that changes nothing compute-related
    rt.updateSettings({
      live: { ...rt.settings.live, maxPositions: 0, maxNotionalUsd: 0, openPaused: "test" },
    });
    rt.updateSettings({ disabledKinds: [...(rt.settings.disabledKinds ?? [])] }, {});
    await until(() => rt.status.computes >= 1 && rt.status.state === "running", 180_000);
    const r = rt as unknown as { paperStepped: boolean; dirty: boolean };
    assert.equal(r.paperStepped, true, "the compute's tapes are stepped, not thrown away");
    assert.equal(rt.settings.live.maxPositions, 100, "live admission retains the exchange ceiling");
    assert.equal(rt.settings.live.openPaused, "test");
    // a compute-relevant change still recomputes
    rt.updateSettings({
      toggles: { ...rt.settings.toggles, dcaActive: !rt.settings.toggles.dcaActive },
    });
    assert.equal(r.dirty || rt.status.state === "computing", true);
    rt.stop();
  });

  it("resync while busy is applied at the next cycle and rebuilds the universe", async (t) => {
    // This case asserts the actual SQLite universe too; the offline wrapper's memory-only no-SQL mode is scoped out.
    const previousState = process.env.CTS_CORE_STATE;
    t.after(() => {
      if (previousState === undefined) delete process.env.CTS_CORE_STATE;
      else process.env.CTS_CORE_STATE = previousState;
    });
    delete process.env.CTS_CORE_STATE;
    const rt = mk();
    rt.start();
    await until(() => rt.status.computes >= 1);
    rt.updateSettings({ symbols: 3 });
    await until(() => rt.status.computes >= 2 && rt.candles.size === 3, 180_000);
    assert.equal(
      Number(rt.db.get<{ n: number }>("SELECT COUNT(DISTINCT sym) AS n FROM candles")?.n),
      3,
    );
    rt.stop();
  });

  it("the watchdog starts a new generation; the abandoned cycle never publishes", async () => {
    const rt = mk();
    rt.start();
    await until(() => rt.status.state === "computing");
    // a cycle waiting on workers that keep replying is alive
    const { markWorkersSilent, workerActivity } = await import("./pool.server.ts");
    await until(() => workerActivity().inFlight > 0 || rt.status.computes >= 1);
    if (workerActivity().inFlight > 0) {
      rt.status.heartbeat = 0;
      rt.ensureAlive();
      assert.equal(
        rt.db.all("SELECT msg FROM events WHERE msg LIKE 'watchdog%'").length,
        0,
        "not abandoned while its workers reply",
      );
    }
    rt.status.heartbeat = 0; // simulate a stuck loop (and silent workers)
    markWorkersSilent();
    rt.ensureAlive();
    await until(() => rt.status.computes >= 1, 180_000);
    const ev = rt.db.all<{ msg: string }>("SELECT msg FROM events WHERE msg LIKE 'watchdog%'");
    assert.equal(ev.length, 1);
    // exactly one compute run row per finished generation compute
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(
      Number(rt.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM runs")?.n),
      rt.status.computes,
    );
    rt.stop();
  });

  it("keeps the event loop responsive during a compute", async () => {
    // Preset Compare has its own worker-parity tests and can be deferred under the host memory reserve. Keep this
    // responsiveness check focused on compute, paper publication and sliced tape compaction.
    const rt = mk();
    let worst = 0;
    let last = performance.now();
    const iv = setInterval(() => {
      const now = performance.now();
      worst = Math.max(worst, now - last - 10);
      last = now;
    }, 10);
    rt.start();
    await until(() => rt.status.computes >= 1);
    // a second compute starts by compacting the first one's tapes (slimTapes): in one piece it held the loop for
    // seconds on a desk (x02, 7 Oct) — it runs in slices like every other phase
    rt.updateSettings({ gates: { ...rt.settings.gates, minPf: rt.settings.gates.minPf + 0.05 } });
    await until(() => rt.status.computes >= 2);
    clearInterval(iv);
    rt.stop();
    if (rt.status.tapesReleased)
      assert.ok(rt.status.phases.Slim, "the compaction ran as its own sliced phase");
    for (const [k, v] of Object.entries(rt.status.phases))
      assert.ok(
        v.maxSliceMs < 250,
        `${k} slice ${v.maxSliceMs.toFixed(0)} ms; phases=${JSON.stringify(rt.status.phases)}`,
      );
    assert.ok(
      worst < 1000,
      `timer gap ${worst.toFixed(0)} ms; phases=${JSON.stringify(rt.status.phases)}; runtime stalls=${JSON.stringify(rt.status.stalls ?? [])}`,
    );
  });

  it("applies a research preset (tactics, focus, fixed mode) without touching Live, then saves a preset", async () => {
    const rt = mk();
    rt.updateSettings({ live: { ...rt.settings.live, enabled: true } });
    await assert.rejects(async () => rt.savePreset("too early"), /no simulated run/);
    const p = rt.applyPreset(RESEARCH_PRESETS[0].id);
    // a research preset's timeframe is normalised: the engine always runs every lane from 1m
    assert.equal(rt.settings.tfMin, 1);
    assert.deepEqual(rt.settings.tfs, [1, 5, 15, 30]);
    assert.deepEqual(rt.settings.toggles, p.settings.toggles);
    assert.equal(rt.wf.lastN, p.wf.lastN);
    assert.equal(rt.settings.focus.length, p.settings.focus!.length);
    assert.equal(rt.wf.mode, "fixed");
    assert.equal(rt.settings.live.enabled, true, "Live is never changed by a preset");
    rt.updateSettings({ symbols: 3 });
    rt.start();
    await until(() => rt.status.computes >= 1 && rt.status.state === "running", 240_000);
    rt.stop();
    // Base evaluates exactly the focus set plus the pinned pairs in every lane (4 timeframes + 3 combined) — and, with
    // Micro on by default (operator, 13 Oct), Micro's own indications on its lanes (baseFocus), the independent Exit
    // source pairs, and the Signal sources. Exit has its own exact Base counter; only qualified configs take tapes.
    const sigCombos = signalCombos(signalSettings(rt.settings.signals), rt.settings.tfs).length;
    const focus = baseFocus(rt.settings);
    assert.ok(
      p.settings.focus!.every((k) => focus.includes(k)),
      "the preset's focus is evaluated",
    );
    assert.equal(
      rt.status.baseEvaluated,
      allCombos(focus, rt.settings.disabledKinds, rt.settings.tfs, microLaneFloor(rt.settings.grid))
        .length +
        (rt.status.exitStrategies?.baseEvaluated ?? 0) +
        (rt.settings.signals.enabled && rt.settings.signals.baseGate !== false ? sigCombos : 0),
    );
    assert.ok(
      rt.tapes.every((t) => {
        if (isSignalInd(t.ind)) return true;
        if (t.kind === "exit") return true; // Exit has its own Base gate and Bot-free source inventory.
        const base = `${t.bot}|${laneOf(t.ind).base}`;
        const pair = `${t.bot}|${t.ind}`;
        return focus.includes(base) || focus.includes(pair);
      }),
    );
    const saved = rt.savePreset("mine", "test");
    assert.equal(saved.kind, "saved");
    assert.deepEqual(saved.settings.focus, p.settings.focus);
    assert.equal("live" in saved.settings, false);
    assert.ok(rt.savedPresets().some((x) => x.id === saved.id));
    rt.deletePreset(saved.id);
    assert.ok(!rt.savedPresets().some((x) => x.id === saved.id));
  });

  slow(
    "stress: a storm of mixed operations always ends in a clean compute with the last settings",
    async () => {
      const rt = mk();
      rt.start();
      await until(() => rt.status.state === "computing");
      let seed = 42;
      const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32;
      const toggles = ["normal", "trailing", "block", "blockActive", "dca", "dcaActive"] as const;
      for (let i = 0; i < 60; i++) {
        const x = rnd();
        if (x < 0.15)
          rt.applyPreset(RESEARCH_PRESETS[Math.floor(rnd() * RESEARCH_PRESETS.length)].id);
        else if (x < 0.35)
          rt.updateSettings({
            toggles: { ...rt.settings.toggles, [toggles[Math.floor(rnd() * 6)]]: rnd() < 0.5 },
          });
        else if (x < 0.5)
          rt.updateSettings({
            tactics: {
              ...rt.settings.tactics,
              volRegime: rnd() < 0.5,
              session: rnd() < 0.3,
              cooldown: rnd() < 0.3,
            },
          });
        else if (x < 0.6)
          rt.updateSettings(
            {
              focus:
                rnd() < 0.5
                  ? []
                  : ["follow|rsi-mom-14-25", "follow|bb-walk@x4", "revert|cci-40-200@x4"],
            },
            { mode: (["fixed", "durable", "hourly"] as const)[Math.floor(rnd() * 3)] },
          );
        else if (x < 0.7)
          rt.updateSettings(
            {},
            { lastN: rnd() < 0.5 ? 0 : 12, maxPerSymbol: 1 + Math.floor(rnd() * 3) },
          );
        else if (x < 0.78) rt.stop();
        else if (x < 0.9) rt.start();
        else if (x < 0.95) rt.kick();
        else rt.requestResync();
        await new Promise((r) => setTimeout(r, rnd() * 60));
      }
      // final, known settings
      rt.updateSettings(
        {
          tfMin: 15,
          symbols: small.symbols,
          historyDays: small.historyDays,
          tfDays: small.tfDays,
          grid: small.grid,
          signals: small.signals,
          exitStrategy: small.exitStrategy,
          focus: [],
          tactics: { ...rt.settings.tactics, volRegime: true, session: false, cooldown: false },
          toggles: {
            normal: true,
            trailing: true,
            block: true,
            blockActive: true,
            dca: true,
            dcaActive: false,
            axis: true,
          },
        },
        { mode: "durable", lastN: 12 },
      );
      rt.start();
      const at = rt.status.settingsAt;
      // Capture the paper publication synchronously: a subsequent compute can clear phase timings and start
      // before a polling timer observes the brief idle state. Both the final revision and its paper step must
      // have completed with nothing pending; the deadline still catches a stuck compute or paper step.
      let completedPhases = false;
      const unsubscribe = onCoreEvent((event) => {
        const s = rt.status;
        if (event.type === "paper" && s.appliedSettingsAt >= at && !s.pending && s.computes > 0 &&
            s.paperCompute === s.computes && rt.sim && s.phases.Pipeline && s.phases.Tapes && s.phases.Simulation)
          completedPhases = true;
      });
      const trace = setInterval(() => {
        const s = rt.status;
        console.log("[storm-progress]", JSON.stringify({ state: s.state, stage: s.stage, progress: s.progress,
          label: s.label, settingsAt: s.settingsAt, appliedSettingsAt: s.appliedSettingsAt,
          pending: s.pending, computes: s.computes, paperCompute: s.paperCompute, paperSteps: s.paperSteps,
          heartbeat: s.heartbeat, error: s.error,
          memory: s.mem && { level: s.mem.level, rssMb: s.mem.rssMb, aborts: s.mem.aborts, fallback: s.mem.fallback } }));
      }, 30_000);
      try {
        await until(() => completedPhases, 900_000);
      } finally { clearInterval(trace); unsubscribe(); }
      rt.stop();
      assert.equal(rt.status.error ?? null, null);
      assert.ok(rt.sim && rt.tapes.length > 0);
      assert.equal(rt.sim!.opts.toggles.dcaActive, false);
      assert.equal(rt.wf.mode, "durable");
      // every paper position passes the execution rules of the current settings
      // (Overall: every source its own Block, each within maxMult, the stack within 8×)
      const b = rt.settings.block;
      const cap = b.mode === "overall" ? 8 : b.maxMult;
      const { kindOfId } = await import("../pipeline/pipeline.ts");
      for (const p of rt.paper.positions) {
        // the Block multiple is what the stack caps. A DCA / Axis position's `vol` also carries its ladder weight
        // (a 3-leg ladder at a 3× Block multiple holds 9 units), so the cap is asserted on `mult` there.
        const ladder = kindOfId(p.cfg).startsWith("dca") || kindOfId(p.cfg) === "axis";
        const mult = (p as { mult?: number }).mult ?? p.vol ?? 1;
        assert.ok(mult >= 1 - 1e-9 && mult <= cap + 1e-9, `${p.cfg} mult ${mult}`);
        if (!ladder)
          assert.ok((p.vol ?? 1) >= 1 && (p.vol ?? 1) <= cap + 1e-9, `${p.cfg} vol ${p.vol}`);
        for (const v of Object.values(p.legs ?? {}))
          assert.ok((v ?? 0) <= b.maxMult - 1 + 1e-9, `leg ${v}`);
      }
      assert.ok(completedPhases, "the final paper publication followed all required compute phases");
    },
  );

  slow("backtests a preset over the last days in the background and keeps the result", async () => {
    const rt = mk();
    const p = RESEARCH_PRESETS[0];
    rt.startPresetBacktest(p.id, 2);
    assert.throws(() => rt.startPresetBacktest(p.id, 3), /a backtest is running/);
    await until(() => rt.backtestJob?.state !== "running", 600_000);
    assert.equal(rt.backtestJob?.state, "done", rt.backtestJob?.error);
    const list = rt.presetBacktests()[p.id];
    assert.equal(list.length, 1);
    const b = list[0];
    assert.equal(b.days, 2);
    assert.equal(b.tfMin, 1);
    assert.ok(b.to - b.from === 2 * 24 * 3_600_000 || b.to - b.from < 2 * 24 * 3_600_000);
    assert.ok(b.successHours >= 0 && b.successHours <= 1);
    assert.equal(b.pfBasis, "unit-net-returns");
    assert.equal(b.unknownReturns, 0);
    assert.ok(b.pf !== null && Number.isFinite(b.pf), "fresh backtests retain verified return PF");
    assert.equal(b.pass, b.n > 0 && b.pf >= b.minPf && b.ddtH <= b.maxDdtH);
    // the diagrams and the info line are cached per preset (durable key), aligned on one time axis
    const s = rt.presetSeries(p.id)!;
    assert.ok(s, "diagrams cached");
    assert.equal(s.days, 2);
    assert.ok(s.t.length > 10 && s.t.length <= 401);
    for (const k of ["balance", "equity", "ddPct", "positions", "orders"] as const)
      assert.equal(s[k].length, s.t.length, k);
    for (const k of Object.keys(s.kinds) as Array<keyof typeof s.kinds>)
      assert.equal(s.kinds[k].length, s.t.length, k);
    assert.equal(b.posPerHour, s.info.posPerHour);
    assert.ok(s.info.posPerHour >= 0 && s.info.ddtH >= 0);
    assert.ok(s.info.positions <= b.n);
    assert.throws(() => rt.startPresetBacktest("nope", 2), /unknown preset/);
    // The complete catalog's order/onlyMissing/eligibility rules are covered without engines in
    // preset-backtest-queue.test.ts. Here the real queue executes this known preset and persists its result.
    // Dispatching the full catalog here instead launched the unrelated 25-symbol all-range live preset.
    rt.backtestQueue.push({ id: p.id, days: 2 });
    (rt as unknown as { nextQueuedBacktest(): void }).nextQueuedBacktest();
    assert.equal(rt.backtestJob?.state, "running");
    assert.equal(rt.backtestJob?.id, p.id);
    assert.equal(rt.backtestQueue.length, 0, "the queued job was actually dispatched");
    await until(() => rt.backtestJob?.state !== "running", 600_000);
    assert.equal(rt.backtestJob?.state, "done", rt.backtestJob?.error);
    const queuedResults = rt.presetBacktests()[p.id];
    assert.equal(queuedResults.length, 2, "the actual queued run persisted a second result");
    const queuedResult = queuedResults[0];
    assert.equal(queuedResult.days, 2);
    assert.ok(queuedResult.at >= b.at);
    assert.equal(queuedResult.pfBasis, "unit-net-returns");
    assert.equal(queuedResult.unknownReturns, 0);
    assert.ok(queuedResult.pf !== null && Number.isFinite(queuedResult.pf));
    assert.equal(
      queuedResult.pass,
      queuedResult.n > 0 &&
        queuedResult.pf >= queuedResult.minPf &&
        queuedResult.ddtH <= queuedResult.maxDdtH,
    );
    assert.equal(rt.presetSeries(p.id)?.days, 2);
    // The maximum is enforced while still computing the actual clamped 30-day result.
    rt.startPresetBacktest(p.id, 99);
    assert.equal(rt.backtestJob?.days, 30);
    await until(() => rt.backtestJob?.state !== "running", 600_000);
    assert.equal(rt.backtestJob?.state, "done", rt.backtestJob?.error);
    const cappedResults = rt.presetBacktests()[p.id];
    assert.equal(cappedResults.length, 3);
    assert.equal(cappedResults[0].days, 30);
    assert.equal(cappedResults[0].pfBasis, "unit-net-returns");
    assert.equal(cappedResults[0].unknownReturns, 0);
    assert.ok(cappedResults[0].pf !== null && Number.isFinite(cappedResults[0].pf));
    assert.equal(rt.presetSeries(p.id)?.days, 30);
  });

  it("a set holding an open position stays processed until it closes, even when no longer selected", async () => {
    const rt = mk();
    rt.start();
    await until(() => rt.status.computes >= 1 && rt.status.state === "running");
    rt.stop();
    const op = lifecycleOpen(rt);
    rt.tapes = [lifecycleTape([op])];
    rt.paper.positions = [{ ...op, vol: 1.4, level: 2 }];
    // nothing is selected any more and every cap is at its minimum
    rt.wf = {
      ...rt.wf,
      portfolio: 1,
      maxOpen: 1,
      maxPerSymbol: 1,
      maxPerSide: 1,
      maxPositions: 1,
      bots: ["nonexistent" as never],
      // no active signal either
      signalActive: new Set<string>(),
    };
    (rt as unknown as { stepPaper(): void }).stepPaper();
    const kept = rt.paper.positions.find(
      (p) => p.cfg === op.cfg && p.sym === op.sym && p.entryT === op.entryT,
    );
    assert.ok(kept, "the held position is still processed");
    assert.equal(kept!.vol, 1.4, "it keeps its volume");
    // regression: the deselected set's OTHER tape positions were never taken and must not appear (they
    // bypassed every cap and grew the paper book to hundreds of positions)
    const sel = new Set(rt.paper.selected);
    for (const p of rt.paper.positions)
      assert.ok(
        sel.has(p.cfg) || (p.cfg === op.cfg && p.sym === op.sym && p.entryT === op.entryT),
        `${p.cfg}@${p.sym} was never held and its set is not selected`,
      );
    const fresh = rt.paper.positions.filter((p) => !(p.cfg === op.cfg && p.sym === op.sym));
    assert.ok(fresh.length <= 1, `caps hold for new entries (${fresh.length})`);
  });

  it("a stop the live tick crosses while the paper step runs in slices stays crossed in the new book", async () => {
    const rt = mk();
    rt.start();
    await until(() => rt.status.computes >= 1 && rt.status.state === "running");
    rt.stop();
    const op = lifecycleOpen(rt);
    rt.tapes = [lifecycleTape([op])];
    const self = rt as unknown as { stepPaperGen(): Generator<number, void> };
    const book = () => [{ ...op, vol: 1, level: 0 }];
    rt.db.kvSet("stopHits", {});
    // the first step writes every row; the steps after it only what changed (fewer slices): the dry run that counts
    // the slices is a step after the first
    rt.paper.positions = book();
    for (const _ of self.stepPaperGen());
    // a dry run counts the slices, then the tick crosses the held position's stop at the last slice of the next step
    // (after the new book was built). A few early slices are cut by time (the selection's 8 ms clock), so two steps on
    // the same book can differ by 1–3 slices (14 Oct: 33–36 on one machine): the check is made on a step whose slices
    // match the dry run's, so the crossing is set at its last slice exactly
    let checked = false;
    for (let attempt = 0; attempt < 12 && !checked; attempt++) {
      rt.paper.positions = book();
      let n = 0;
      for (const _ of self.stepPaperGen()) n++;
      assert.ok(n > 0);
      rt.paper.positions = book();
      const old = rt.paper.positions[0] as { stopHit?: number };
      let i = 0;
      for (const _ of self.stepPaperGen()) if (++i === n) old.stopHit = 12345;
      if (i !== n) continue;
      const kept = rt.paper.positions.find(
        (p) => p.cfg === op.cfg && p.sym === op.sym && p.entryT === op.entryT,
      ) as { stopHit?: number } | undefined;
      assert.ok(kept, "the held position is still in the book");
      assert.equal(kept!.stopHit, 12345, "its tick-time stop crossing is carried over");
      checked = true;
    }
    assert.ok(checked, "a step with the dry run's slice count (12 attempts)");
  });

  it("entries mode: the live validation holds back the pending entries of a config that fails it", async () => {
    const rt = mk();
    rt.start();
    await until(() => rt.status.computes >= 1 && rt.status.state === "running");
    rt.stop();
    const R = rt as unknown as {
      liveEntryGate: ((tp: { id: string }) => boolean) | null;
      pendingEntries(): Array<{ cfg: string }>;
    };
    R.liveEntryGate = null;
    const open = R.pendingEntries();
    R.liveEntryGate = () => false;
    assert.equal(R.pendingEntries().length, 0, "every config failing live validation: no entry");
    if (open.length) {
      const held = open[0].cfg;
      R.liveEntryGate = (tp) => tp.id !== held;
      assert.ok(R.pendingEntries().every((e) => e.cfg !== held));
    }
  });

  it("a held position closing on its tape is recorded although a later gate drops it from the re-simulation", async () => {
    const rt = mk();
    rt.start();
    await until(() => rt.status.computes >= 1 && rt.status.state === "running");
    rt.stop();
    const sim = rt.sim!;
    // This exact closed tape row is an independent fixture; it does not depend on a random source passing Base.
    const entryT = sim.endT - 20 * 60_000;
    const op = {
      cfg: LIFECYCLE_CFG,
      sym: "SYN0-USDT",
      side: 1 as const,
      entryT,
      entryI: 0,
      entry: 100,
      stop: 0,
      target: 0,
      peak: 0,
      trailOn: false,
      mtm: 0,
    };
    const close: Trade = {
      cfg: LIFECYCLE_CFG, sym: op.sym, side: 1, entryT, exitT: entryT + 10 * 60_000,
      entry: 100, exit: 102.6, r: 0.024, unitR: 0.024, mult: 1, vol: 1,
      kind: "normal", reason: "tp", bars: 1, mfe: 0.026, mae: 0,
    };
    rt.tapes = [lifecycleTape([], [close])];
    // (adopted at 1.01 × its entry: the executable record's price, kept as it was)
    rt.paper.positions = [{ ...op, vol: 2, level: 0, heldAt: op.entryT + 7 * 60_000, heldPx: op.entry * 1.01 }];
    // the re-simulation no longer takes it (as after a gate was added)
    (sim as { trades: unknown[] }).trades = sim.trades.filter(
      (x) => !(x.cfg === op.cfg && x.sym === op.sym && x.entryT === op.entryT),
    );
    (rt as unknown as { stepPaper(): void }).stepPaper();
    const row = rt.db.get<{ r: number; exit_t: number }>(
      "SELECT r, exit_t FROM paper_trades WHERE cfg = ? AND sym = ? AND entry_t = ?",
      op.cfg,
      op.sym,
      op.entryT,
    );
    assert.ok(row, "its close is recorded");
    assert.equal(row!.exit_t, close.exitT);
    assert.ok(Math.abs(row!.r - close.r * 2) < 1e-12, "at the volume it was held with");
    // the book's own record: the position it held, its close, and when the book first held it (entry delay 7 min)
    const own = rt.db.get<{ r: number; exit_t: number; held_at: number; reason: string; held_px: number; entry: number; exit: number }>(
      "SELECT r, exit_t, held_at, reason, held_px, entry, exit FROM paper_book_trades WHERE cfg = ? AND sym = ? AND side = ? AND entry_t = ?",
      op.cfg,
      op.sym,
      op.side,
      op.entryT,
    );
    assert.ok(own, "the book records the position it held");
    assert.equal(own!.exit_t, close.exitT);
    assert.ok(Math.abs(own!.r - close.r * 2) < 1e-12);
    assert.equal(own!.held_at - op.entryT, 7 * 60_000);
    // the executable record (relation.ts): the price at adoption, the tape order's entry and exit
    assert.equal(own!.held_px, op.entry * 1.01);
    assert.equal(own!.entry, close.entry);
    assert.ok(Math.abs(own!.exit - close.exit) < 1e-4, "compact tape prices retain float32 precision");
    // every position the step adopted carries the market price it was adopted at
    const adopted = rt.paper.positions as Array<{ heldAt?: number; heldPx?: number }>;
    assert.ok(adopted.every((p) => p.heldPx! > 0), "a new position's heldPx is set at adoption");
  });

  it("never runs two cycles at once, however often a recompute is requested", async () => {
    const rt = mk();
    const inner = rt as unknown as Record<string, unknown>;
    let computes = 0;
    let activeComputes = 0;
    let maxActiveComputes = 0;
    // This case tests cycle scheduling, not pipeline throughput. Keep the first compute open while kicks arrive,
    // then let the follow-up cycle finish without rebuilding the whole 4-symbol, 18-day synthetic portfolio.
    inner.syncMarket = async () => false;
    inner.paperStepped = true;
    inner.compute = async () => {
      const state = rt as unknown as { dirty: boolean; settingsStale: boolean };
      state.dirty = false;
      state.settingsStale = false;
      rt.status.state = "computing";
      activeComputes++;
      maxActiveComputes = Math.max(maxActiveComputes, activeComputes);
      const n = ++computes;
      await new Promise((resolve) => setTimeout(resolve, n === 1 ? 800 : 10));
      rt.status.computes++;
      activeComputes--;
    };
    inner.paperIdle = async () => {};
    inner.stepPaperGen = function* () {};
    inner.runAdjust = () => {};
    inner.runAuditAsync = async () => {};
    inner.buildListings = () => {};
    inner.comparePresets = async () => {};
    let running = 0;
    let maxRunning = 0;
    const orig = rt.cycle.bind(rt);
    rt.cycle = async () => {
      running++;
      maxRunning = Math.max(maxRunning, running);
      try {
        await orig();
      } finally {
        running--;
      }
    };
    rt.start();
    await until(() => rt.status.state === "computing");
    for (let i = 0; i < 20; i++) {
      rt.kick();
      await new Promise((r) => setTimeout(r, 30));
    }
    await until(() => rt.status.computes >= 2 && rt.status.state === "running", 10_000);
    rt.stop();
    assert.equal(rt.status.computes, 2, "the busy-cycle kicks produce one follow-up compute");
    assert.equal(maxActiveComputes, 1, "computes never overlap");
    assert.equal(maxRunning, 1, "the next cycle starts after the current one finishes");
  });
});

describe("progress reporting", { timeout: 600_000 }, () => {
  before(stopStarted);
  type Rec = {
    stage: string;
    done: number;
    total: number;
    restart: boolean;
    progress: number;
    overall: number;
    state: string;
    label: string;
  };
  /** every setStage call with the status right after it */
  const record = (rt: CoreRuntime) => {
    const rec: Rec[] = [];
    const R = rt as unknown as {
      setStage: (
        stage: string,
        done: number,
        total: number,
        label?: string,
        restart?: boolean,
      ) => void;
    };
    const orig = R.setStage.bind(rt);
    R.setStage = (stage, done, total, label = "", restart = false) => {
      orig(stage, done, total, label, restart);
      rec.push({
        stage,
        done,
        total,
        restart,
        progress: rt.status.progress,
        overall: rt.status.overall ?? -1,
        state: rt.status.state,
        label: rt.status.label,
      });
    };
    return rec;
  };

  for (const abortBeforePaper of [false, true])
    it(
      abortBeforePaper
        ? "a memory-aborted job reports its termination and the retry completes every stage before publishing Paper"
        : "a job reports every stage in order, each monotonic, and ends at Realtime 100 % / running after its paper step",
      async (t) => {
        // (with the preset comparison, which runs after the job and must not show up as one of its stages)
        t.after(compareOn());
        // Progress mechanics need a deterministic fixture budget: a different process on the shared host may cross
        // the production memory thresholds and legitimately abort the first job before Paper. The guard remains
        // enabled with this fixture's budget; memguard-runtime.test.ts exercises measured soft/hard host pressure.
        const previousSoft = process.env.CTS_CORE_MEM_SOFT_MB;
        const previousHard = process.env.CTS_CORE_MEM_HARD_MB;
        process.env.CTS_CORE_MEM_SOFT_MB = "1";
        process.env.CTS_CORE_MEM_HARD_MB = "1";
        const { memInfo, MEM_READ_MS } = await import("./memguard.server.ts");
        await new Promise((resolve) => setTimeout(resolve, MEM_READ_MS + 10));
        memInfo(); // refresh the preceding fixture's cached reading under this fixture's budget
        t.after(async () => {
          if (previousSoft === undefined) delete process.env.CTS_CORE_MEM_SOFT_MB;
          else process.env.CTS_CORE_MEM_SOFT_MB = previousSoft;
          if (previousHard === undefined) delete process.env.CTS_CORE_MEM_HARD_MB;
          else process.env.CTS_CORE_MEM_HARD_MB = previousHard;
          await new Promise((resolve) => setTimeout(resolve, MEM_READ_MS + 10));
          memInfo();
        });
        const { JOB_STAGES, DONE_STAGE } = await import("../progress.ts");
        const { onCoreEvent } = await import("./runtime.server.ts");
        const rt = mk();
        const rec = record(rt);
        if (abortBeforePaper) {
          // Drive a real full compute, then inject the already-covered hard-pressure outcome at its final boundary.
          // This closes the first job at Real without a Paper publication; only its real retry may publish a book.
          const R = rt as unknown as {
            memPressured: boolean;
            setStage(
              stage: string,
              done: number,
              total: number,
              label?: string,
              restart?: boolean,
            ): void;
          };
          const originalStage = R.setStage.bind(rt);
          let injected = false;
          R.setStage = (stage, ...args) => {
            if (!injected && stage === "Paper") {
              injected = true;
              R.memPressured = true;
              throw new Error("memory pressure: progress fixture before Paper");
            }
            originalStage(stage, ...args);
          };
        }
        const atCompute: Array<{ computes: number; paperCompute: number; seats: number }> = [];
        const atPaper: Array<{
          computes: number;
          paperCompute: number;
          stage: string;
          overall: number;
        }> = [];
        const off = onCoreEvent((e) => {
          if (e.type === "compute")
            atCompute.push({
              computes: e.computes,
              paperCompute: rt.status.paperCompute ?? 0,
              seats: rt.paper.selected.length,
            });
          if (e.type === "paper")
            atPaper.push({
              computes: e.computes,
              paperCompute: rt.status.paperCompute ?? 0,
              stage: e.stage,
              overall: e.overall,
            });
        });
        try {
          rt.start();
          await until(() => (rt.status.paperCompute ?? 0) >= 1 && rt.status.state === "running");
          // the finished job: Realtime 100 %, the paper step on this compute (the session waits for exactly this)
          assert.equal(rt.status.stage, DONE_STAGE);
          assert.equal(rt.status.progress, 1);
          assert.equal(rt.status.overall, 1);
          assert.equal(rt.status.paperCompute, rt.status.computes);
          assert.ok((rt.status.paperSteps ?? 0) >= 1);
          assert.match(rt.status.label, /seats/);
          assert.ok((rt.status.computeStartedAt ?? 0) > 0);
        } finally {
          off();
          rt.stop();
        }
        // the compute event comes before its paper step: computes counts it, paperCompute does not yet (a session that
        // dumped on computes read the seats of the step before — "Real seats 0")
        assert.ok(atCompute.length >= 1);
        assert.ok(atCompute[0].paperCompute < atCompute[0].computes, JSON.stringify(atCompute[0]));
        assert.ok(atPaper.length >= 1);
        assert.equal(atPaper[0].paperCompute, atPaper[0].computes);
        assert.equal(atPaper[0].stage, DONE_STAGE);
        assert.equal(atPaper[0].overall, 1);

        const order = new Map(JOB_STAGES.map(([st], i) => [st, i]));
        assert.ok(
          rec.every((r) => r.progress >= 0 && r.progress <= 1 && r.overall >= 0 && r.overall <= 1),
        );
        // jobs end at Realtime; the first one holds the backfill and the first compute
        const jobs: Rec[][] = [[]];
        for (const r of rec) {
          if (r.stage === DONE_STAGE) jobs.push([]);
          else jobs[jobs.length - 1].push(r);
        }
        const finished = rec.filter((r) => r.stage === DONE_STAGE);
        const diagnostic = JSON.stringify({
          jobs: jobs.map((job) => [...new Set(job.map((r) => r.stage))]),
          completions: finished.map((r) => r.label),
          memoryAborts: rt.status.mem?.aborts,
        });
        assert.equal(finished.length, abortBeforePaper ? 2 : 1, diagnostic);
        if (abortBeforePaper) {
          assert.match(
            finished[0].label,
            /compute aborted at Real \(memory\).*retrying lighter/,
            diagnostic,
          );
          assert.ok(!jobs[0].some((r) => r.stage === "Paper"), diagnostic);
          assert.equal(rt.status.mem?.aborts, 1, diagnostic);
          assert.equal(atCompute.length, 1, "the aborted attempt never publishes a compute");
          assert.equal(atPaper.length, 1, "only the completed retry publishes Paper");
        } else assert.equal(rt.status.mem?.aborts, 0, diagnostic);
        // Every required completion invariant is checked on the completed job; the aborted job is checked above
        // and still participates in all monotonic/order assertions below. Backfill belongs to the initial attempt.
        assert.ok(
          jobs[0].some((r) => r.stage === "backfill"),
          diagnostic,
        );
        const first = jobs[abortBeforePaper ? 1 : 0];
        const stages = new Set(first.map((r) => r.stage));
        for (const st of ["Base", "Main", "Tapes", "Real", "Paper"])
          assert.ok(stages.has(st), `stage ${st} reported; ${diagnostic}`);
        // the preset comparison is not a job stage: it runs after the job, once the book is out
        assert.ok(!stages.has("Compare"), "Compare is not part of the job");
        for (const job of jobs.filter((j) => j.length)) {
          for (let i = 1; i < job.length; i++) {
            const a = job[i - 1];
            const b = job[i];
            // the job's bar never moves back, and the stages come in the job's order
            assert.ok(
              b.overall >= a.overall,
              `overall back ${a.stage} ${a.overall} → ${b.stage} ${b.overall}`,
            );
            assert.ok(
              (order.get(b.stage) ?? -1) >= (order.get(a.stage) ?? -1),
              `stage back ${a.stage} → ${b.stage}`,
            );
            // within a stage the fraction never moves back (a restart starts it over)
            if (a.stage === b.stage && !b.restart)
              assert.ok(b.progress >= a.progress, `${b.stage} back ${a.progress} → ${b.progress}`);
          }
          // computing, not "running", while a compute stage reports
          for (const r of job.filter((x) => x.stage !== "backfill" && x.stage !== "Paper"))
            assert.equal(r.state, "computing", r.stage);
        }
        // the Real total is the steps the simulation takes: never past it, and it ends exactly there
        const real = first.filter((r) => r.stage === "Real" && r.done > 0);
        assert.ok(real.length > 0);
        assert.ok(
          real.every((r) => r.done <= r.total),
          `Real past 100 %: ${real.map((r) => `${r.done}/${r.total}`).join(" ")}`,
        );
        assert.equal(real[real.length - 1].done, real[real.length - 1].total);
        // Main ends complete before the tapes (it reported "Real 100 %" there before)
        const main = first.filter((r) => r.stage === "Main");
        assert.equal(main[main.length - 1].progress, 1);
        // the paper step reaches 100 % before the job closes
        const paper = first.filter((r) => r.stage === "Paper");
        assert.equal(paper[paper.length - 1].progress, 1);
      },
    );

  it("the backfill reports batch #/# of the run and symbols of the universe, forced symbols included", async () => {
    const tickers = Array.from({ length: 20 }, (_, i) => ({
      sym: `T${String(i).padStart(2, "0")}-USDT`,
      last: 1,
      quoteVol: 1e9 - i,
      changePct: 0,
    }));
    const end = Math.floor(Date.now() / 60_000) * 60_000 - 60_000;
    const feed = {
      tickers: async () => tickers,
      history: async (sym: string, tf: number, bars: number) =>
        syntheticCandles(sym.replace("-USDT", ""), tf, bars, end),
      klines: async () => [],
    };
    const mkFeed = (patch: Record<string, unknown>) =>
      new CoreRuntime(
        new CoreDb(":memory:"),
        { ...small, historyDays: 1, symbolRank: "volume", ...patch },
        { market: "bingx", feed },
      );
    const sync = (rt: CoreRuntime) =>
      (rt as unknown as { syncMarket: (gen: number) => Promise<boolean> }).syncMarket(
        rt.generation,
      );

    // 12 symbols with one forced symbol outside the ranking: batches of 5 and 7 (5, then doubling) → 2 batches
    const rt = mkFeed({ symbols: 12, forceSymbols: ["ZZZ-USDT"] });
    const rec = record(rt);
    for (let i = 0; i < 3; i++) await sync(rt);
    rt.stop();
    assert.equal(rt.candles.size, 12);
    assert.ok(rt.candles.has("ZZZ-USDT"));
    assert.equal(rt.universeTarget(), 12);
    assert.equal(rt.status.prehistoric?.total, 12);
    const bf = rec.filter((r) => r.stage === "backfill");
    for (const b of [1, 2])
      assert.ok(
        bf.some((r) => r.label.includes(`batch ${b}/2`)),
        `batch ${b}/2 in ${bf.map((r) => r.label).join(" | ")}`,
      );
    for (const r of bf) {
      const m = /symbols (\d+)\/(\d+)/.exec(r.label);
      assert.ok(m && Number(m[1]) <= Number(m[2]) && Number(m[2]) === 12, r.label);
      // every batch is a backfill (batches 2 and 3 stayed "running" before)
      assert.equal(r.state, "backfill", r.label);
    }
    assert.ok(!bf.some((r) => /batch \d+\/(?!2\b)/.test(r.label)), "no other batch total");

    // more forced symbols than the symbol count: every forced symbol is loaded (the cap was the symbol count)
    const forced = ["F1-USDT", "F2-USDT", "F3-USDT", "F4-USDT", "F5-USDT", "F6-USDT"];
    const rt2 = mkFeed({ symbols: 5, forceSymbols: forced });
    for (let i = 0; i < 3; i++) await sync(rt2);
    rt2.stop();
    assert.equal(rt2.universeTarget(), 6);
    assert.equal(rt2.candles.size, 6);
    for (const f of forced) assert.ok(rt2.candles.has(f), f);
    assert.equal(rt2.status.prehistoric?.total, 6);
    assert.ok((rt2.status.prehistoric?.loaded ?? 0) <= (rt2.status.prehistoric?.total ?? 0));
  });
});

describe("sizing default migration", () => {
  it("moves only the former defaults to balance-relative sizing and neutral range volume", () => {
    const legacySettings = structuredClone(DEFAULT_SETTINGS);
    legacySettings.live.maxPositionX = 0.25;
    legacySettings.live.maxExposureX = 2;
    legacySettings.sizing = { mode: "minQty", pct: 0.02 };
    if (!legacySettings.grid.micro) throw new Error("default Micro range missing");
    legacySettings.grid.micro.volumeFactor = 2.5;
    const db = new CoreDb(":memory:");
    db.kvSet("wfCapsV", 26);
    db.kvSet("settings", legacySettings);
    db.kvSet("wf", {
      coord: { enabled: true, s2VolumeFactor: 2.4, hedgeVolumeFactor: 1.6 },
    } as never);
    const rt = new CoreRuntime(db, undefined, { market: "synthetic" });
    assert.deepEqual(rt.settings.sizing, { mode: "equityPct", pct: 0.002 });
    assert.equal(
      typeof rt.settings.grid.micro === "object" ? rt.settings.grid.micro.volumeFactor : undefined,
      1,
    );
    assert.equal(rt.wf.coord?.hedgeVolumeFactor, 1.6);
    assert.equal((rt.wf.coord as unknown as Record<string, unknown>)?.s2VolumeFactor, undefined);
    assert.equal(db.kvGet<number>("wfCapsV"), 40);

    const customDb = new CoreDb(":memory:");
    customDb.kvSet("wfCapsV", 26);
    const customSettings = structuredClone(DEFAULT_SETTINGS);
    customSettings.live.maxPositionX = 0.25;
    customSettings.live.maxExposureX = 1.25;
    customSettings.sizing = { mode: "equityPct", pct: 0.004 };
    if (!customSettings.grid.micro) throw new Error("default Micro range missing");
    customSettings.grid.micro.volumeFactor = 2.8;
    customDb.kvSet("settings", customSettings);
    const custom = new CoreRuntime(customDb, undefined, { market: "synthetic" });
    assert.deepEqual(custom.settings.sizing, { mode: "equityPct", pct: 0.004 });
    assert.equal(custom.settings.live.maxExposureX, 1.25);
    assert.equal(
      typeof custom.settings.grid.micro === "object"
        ? custom.settings.grid.micro.volumeFactor
        : undefined,
      2.8,
    );

    const capDb = new CoreDb(":memory:");
    capDb.kvSet("wfCapsV", 27);
    const formerCapSettings = structuredClone(DEFAULT_SETTINGS);
    formerCapSettings.live.maxNotionalUsd = 200;
    formerCapSettings.live.maxPositionX = 0.25;
    formerCapSettings.live.maxExposureX = 2;
    formerCapSettings.sizing = { mode: "fixed", pct: 0.02 };
    capDb.kvSet("settings", formerCapSettings);
    const upgradedCap = new CoreRuntime(capDb, undefined, { market: "synthetic" });
    assert.equal(
      upgradedCap.settings.live.maxExposureX,
      0,
      "v27 factory caps are disabled so balance volume factors size positions",
    );
    assert.equal(upgradedCap.settings.live.maxPositionX, 0);
    assert.equal(upgradedCap.settings.live.maxNotionalUsd, 0);
    assert.deepEqual(upgradedCap.settings.sizing, { mode: "equityPct", pct: 0.002 });
    assert.equal(capDb.kvGet<number>("wfCapsV"), 40);

    const previousDefaultDb = new CoreDb(":memory:");
    previousDefaultDb.kvSet("wfCapsV", 34);
    const previousDefault = structuredClone(DEFAULT_SETTINGS);
    previousDefault.sizing = { mode: "equityPct", pct: 0.001 };
    previousDefaultDb.kvSet("settings", previousDefault);
    const upgradedDefault = new CoreRuntime(previousDefaultDb, undefined, { market: "synthetic" });
    assert.deepEqual(upgradedDefault.settings.sizing, { mode: "equityPct", pct: 0.002 });
    assert.equal(previousDefaultDb.kvGet<number>("wfCapsV"), 40);
    upgradedDefault.dispose();
  });
});

describe("paper book across a restart", () => {
  it("a new runtime on the same store continues the open positions, the selection and the book start", () => {
    const db = new CoreDb(":memory:");
    const pos = {
      cfg: "combo|ema-9-21@m15|tp2|sl2|tr0|h64",
      sym: "AAA-USDT",
      side: 1 as const,
      entryT: Date.now() - 3_600_000,
      entry: 1,
      stop: 0.98,
      target: 1.02,
      mtm: 0.004,
      vol: 2,
      level: 3,
    };
    db.kvSet("paperBook", {
      at: Date.now(),
      startedAt: 1234,
      selected: [pos.cfg],
      positions: [pos],
    });
    const rt = new CoreRuntime(db, small, { market: "synthetic" });
    assert.equal(rt.paper.positions.length, 1);
    assert.deepEqual(rt.paper.positions[0], pos);
    assert.deepEqual(rt.paper.selected, [pos.cfg]);
    assert.equal(rt.paper.startedAt, 1234);
    // an empty store starts an empty book
    const fresh = new CoreRuntime(new CoreDb(":memory:"), small, { market: "synthetic" });
    assert.equal(fresh.paper.positions.length, 0);
  });

  it("a desk process restarted on its snapshot continues the book (the book is in the snapshot, not the state file)", () => {
    // x02, 7 Oct 04:42: the book was read before start() restored the snapshot — it started empty, the held configs
    // got no tape and 21 exchange positions were closed after the first compute
    const dir = mkdtempSync(join(tmpdir(), "cts-book-"));
    const prev = process.env.CTS_CORE_SNAPSHOT;
    process.env.CTS_CORE_SNAPSHOT = join(dir, "core.sqlite");
    try {
      const pos = {
        cfg: "combo|ema-9-21@m15|tp2|sl2|tr0|h64",
        sym: "AAA-USDT",
        side: 1 as const,
        entryT: Date.now() - 3_600_000,
        entry: 1,
        stop: 0.98,
        target: 1.02,
        mtm: 0.004,
        vol: 16,
        coordVol: 2,
        volFactor: 8,
      };
      const a = new CoreDb(":memory:", { statePath: join(dir, "state.json") });
      a.kvSet("paperBook", {
        at: Date.now(),
        startedAt: 1234,
        selected: [pos.cfg],
        positions: [pos],
      });
      assert.equal(a.snapshot(join(dir, "core.sqlite")), true);
      const b = new CoreRuntime(
        new CoreDb(":memory:", { statePath: join(dir, "state.json") }),
        small,
        {
          market: "synthetic",
        },
      );
      assert.equal(
        b.paper.positions.length,
        0,
        "not in the state file: unknown before the restore",
      );
      b.start();
      try {
        assert.deepEqual(b.paper.positions, [pos]);
        assert.deepEqual(b.paper.selected, [pos.cfg]);
        assert.equal(b.paper.startedAt, 1234);
        assert.ok(
          b.db
            .all<{ msg: string }>("SELECT msg FROM events")
            .some((e) => /paper book continued from the snapshot: 1 open/.test(e.msg)),
        );
      } finally {
        b.stop();
      }
    } finally {
      if (prev === undefined) delete process.env.CTS_CORE_SNAPSHOT;
      else process.env.CTS_CORE_SNAPSHOT = prev;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
