#!/usr/bin/env node
// CTS-A-O — a complete simulated trading session with recorded market-data provenance, reported hour by hour.
// Runs the ENGINE itself (Base → Main → Real over every timeframe lane, strategy and Block / DCA / Axis),
// with a pre-historic window before the simulated run, and reports per hour: balance (from a start balance),
// equity with open positions marked to market every minute, equity drawdown, margin used, PF overall and per
// strategy, DDT, and orders / positions.
//
//   node --experimental-strip-types scripts/core-session.mjs [--symbols 12] [--pre 6] [--run 6] [--balance 10]
//        [--pct 0.002 | --sizing fixed --notional 5] [--leverage 10] [--tactics default|off|all] [--signals on|off]
//        [--out docs/session] [--margin on|off] [--min-free-margin 0]
//   --margin on (default): an order opens only with the margin the realized equity can carry (exchange-like)
//
// Settings (applied in this order, each on top of the previous):
//   --desk file.json   a desk snapshot { settings, wf } (e.g. docs/session-24h/desk-settings.json)
//   --all-on           the desk switches: every strategy toggle on, every indication kind on, micro range off,
//                      no position / order caps (engine and signals), coordination off, signals on their last 10
//   --focus all        every bot × indication combo in Base (an empty focus), instead of the default focus set
//   --min-pf 1.05      stage gate min PF
//   --settings '{…}' / --toggles '{…}' / --wf '{…}'   any further patch
// Outputs:
//   --out docs/x        docs/x.md + docs/x.json (the engine report)
//   --html docs/dir     docs/dir/index.html (standalone report with diagrams) + docs/dir/data.json
//   --chunk-allocations store complete per-order allocation arrays in checksummed sidecars beside data.json
//   --writeup docs/x.md short write-up with the key tables and findings
//   --explain f.html    an explanation section (HTML fragment) placed at the top of the --html page
//   --record-feed f.json  keep the candles and tickers read (needs --end-at); --feed f.json replays them offline
//   --evaluation-from ISO with --feed: older bars warm indicators only; performance entries start at this time
//   --selection-hours H with --feed --end-at --evaluation-from: replay-only Base/config selection lookback override
//   --live-since ISO with --feed: replay the causal post-Base modeled-execution PF gate from this window time
//   --min-green R with the same replay bounds: replay-only minimum profitable-hour fraction for config selection
//   --signal-progress    capture every Signal protection cell/stage and exact shared-book order allocations
//   --dump-only         with --dump: stop after the raw session is written (no report: the evaluation runs); the dump
//                       then carries no tape trades unless --tape-trades
//   --tape-trades-all   stream every built config, including never-qualified cells, for complete gate audits
//   --no-persist-pipeline-tapes  keep replay tapes in the dump, but omit their disposable SQLite copy
//   --no-persist-pipeline-results  keep offline pipeline results in memory / dump; skip disposable SQLite rows
//   --tape-trades       with --dump-only: the dump keeps the tape trades of every config validated at a step or
//                       executed (a full run always keeps them: measurement)
//   --dump raw.json     the raw session (trades, minute closes, engine aggregates); --replay raw.json rebuilds
//                       every output from it without running the engine again
// Enabled / disabled overviews (the --html page's "Types on / off", "Adjustments on / off", "Live sizing replay"):
//   after the run, the walk-forward is re-run on the final tapes once per variant (every strategy toggle, signals,
//   confirmation, direction acceptance, coordination, Block mode / steps, gates — one switch flipped each, ~30 runs,
//   sequential; each costs about the session's own walk-forward time) and stored in the dump (raw.variants); the live
//   sizing replay (rebalance threshold, exposure scaler, position cap, risk budgets, volume factor, top configs) runs
//   at report time on the baseline's positions. CTS_CORE_VARIANTS=0 skips both; CTS_CORE_VARIANTS_MIN_MB (1500)
//   stops the variants below that much available memory. --replay-unit 2 / --replay-min 2: the replay's lane unit and
//   exchange minimum (USD).
import { profitFactorRatio } from "../src/core/metrics/profit-factor.mjs";
import { progressPercent } from "../src/core/progress.ts";
import { writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { columnarStore, frozenTickers, pruneFeed, RANK_TF, readStored, boundedReplayFeed, readSessionFeed } from "./lib/session-feed.mjs";
import { closesIn } from "./lib/candles.mjs";
import { captureSignalProgress } from "./lib/signal-progress.mjs";
import { mappedRows } from "./lib/lazy-rows.mjs";
import {
  iterateSessionTapeTrades,
  iterateSessionArray,
  iterateSessionValidation,
  readSessionDump,
  roundJsonNumbers,
  writeJsonFile,
  writeSessionDump,
} from "./lib/session-dump.mjs";
import { BOOK_NOTIONAL_EPS_USD, normalizedBookNotional } from "./lib/book-notional.mjs";
import { sessionSettingsEvidence, sessionSignalsEnabled } from "./lib/session-settings.mjs";
import { studyWithRequestedWindow } from "./lib/session-study.mjs";
import {
  sessionAllocation,
  sessionCashPnl,
  sessionUnitNotional,
  sessionOwnedReturns,
  sessionVirtualReturns,
} from "./lib/session-owned-returns.mjs";
import { createMinuteBookCache } from "./lib/session-minute-book.mjs";
import { RT_COST } from "../src/core/model-cost.ts";
import { blockLane } from "../src/core/block-lane.ts";
import { validationProgressOf } from "../src/core/validation-progress.ts";
import {
  SESSION_EXECUTION_RETURNS,
  SESSION_QUALIFICATION,
  recordSessionMinimum,
  sessionOwnRangePassed,
  sessionQualificationEvidence,
  sessionBasePairRows,
  sessionReturnEvidence,
  sessionStoredSummary,
  sessionStoredVariants,
} from "./lib/session-qualification.mjs";

process.env.CTS_CORE_STATE = "off";
process.env.CTS_CORE_AUTOSTART = "0";
// Run the requested strategy grid without the separate background preset benchmark; explicit diagnostics can opt in.
process.env.CTS_CORE_COMPARE ??= "0";
const argv = process.argv.slice(2);
if (argv.includes("--help") || argv.includes("-h")) {
  process.stdout.write(
    [
      "Usage: node --experimental-strip-types scripts/core-session.mjs [options]",
      "",
      "Run an offline or live-data simulated session, or render a saved replay:",
      "  --feed FILE             replay cached candles offline",
      "  --symbols N             symbols to load (default 12)",
      "  --pre H --run H         prehistory and simulated window (default 6 h each)",
      "  --end-at ISO            end time of the session",
      "  --label NAME            name of the saved result (default: symbols, hours, tactics)",
      "  --archive-dir DIR       where the compact result is saved (default docs/sim-results; compare with scripts/sim-compare.mjs)",
      "  --no-archive            do not save the result (replays and synthetic markets are never saved)",
      "  --evaluation-from ISO   start of evaluated entries after prehistory",
      "  --selection-hours H     replay-only Base/config selection lookback",
      "  --replay-preload-all    load the entire offline universe before its first compute",
      "  --signals on|off        include Signal processing",
      "  --desk FILE             apply a saved settings snapshot",
      "  --frozen-session FILE   verify a frozen runtime/feed protocol before scoring",
      "  --settings JSON         apply a settings patch",
      "  --out PATH              write Markdown and JSON reports",
      "  --html DIR              write a standalone HTML report",
      "  --chunk-allocations     keep complete allocation rows in bounded data.json sidecars",
      "  --tape-trades-all       dump all built config histories, including rejected configs",
      "  --compress-dump-sidecars gzip result sidecars when it reduces their size",
      "  --no-persist-pipeline-tapes keep replay tapes in the dump without duplicating them in transient SQLite",
      "  --no-persist-pipeline-results keep offline pipeline results in memory and skip disposable SQLite rows",
      "  --db-path FILE         use an isolated SQLite file instead of the default in-memory engine database",
      "  --writeup PATH          write the compact result summary",
      "  --dump PATH             save the raw session for later replay",
      "  --replay PATH           rebuild reports from a saved raw session",
      "  --render PATH           render HTML from a saved report dump",
      "  --quiet true            suppress the full Markdown report on stdout",
      "",
      "Use --pre 6 --run 6 for a fast six-hour evaluation with six hours of history.",
    ].join("\n") + "\n",
  );
  process.exit(0);
}
const arg = (k, d) => {
  const i = argv.indexOf(`--${k}`);
  return i >= 0 ? argv[i + 1] : d;
};
const flag = (k) => argv.includes(`--${k}`);
// Larger offline replays keep every last-N history losslessly, but spill tape columns earlier and cap decompressed
// caches so a wide grid does not hold a second copy of the full history in RAM. Explicit budgets still win.
if (arg("feed") && Number(arg("symbols", 12)) >= 12) {
  process.env.CTS_CORE_HISTORY_MEMORY_MB ??= "64";
  process.env.CTS_HISTORY_CACHE_MB ??= "128";
}
// Every required stage is preserved; only raw feed rows outside this computed window are discarded.
// --settings is checked as the Settings page checks a patch (src/core/settings-check.ts): the engine takes it as asked, so
// an unknown key or a value out of bounds ran the session as if the patch were not there
{
  const { checkSettings } = await import("../src/core/settings-check.ts");
  try {
    checkSettings(JSON.parse(arg("settings", "{}")));
  } catch (e) {
    process.stderr.write(`--settings refused: ${e.message}\n`);
    process.exit(2);
  }
}
if (flag("replay-preload-all")) {
  const end = Date.parse(arg("end-at")),
    from = Date.parse(arg("evaluation-from"));
  if (!arg("feed") || !Number.isFinite(end) || !Number.isFinite(from) || from >= end)
    throw new Error(
      "--replay-preload-all needs an offline --feed, explicit --end-at and --evaluation-from",
    );
}
/** min / max of a large array (spreading 100k+ values into Math.min / Math.max overflows the call stack) */
const minOf = (xs) => xs.reduce((a, x) => (x < a ? x : a), Infinity);
const maxOf = (xs) => xs.reduce((a, x) => (x > a ? x : a), -Infinity);

const { profitFactor, modeledUnitReturn: unitR } = await import("../src/core/metrics/stats.ts");
const { allocatorWarning, cgroupAvailMb } = await import("../src/core/server/memguard.server.ts");
{
  const w = allocatorWarning();
  if (w) process.stderr.write(`${w}\n`);
}
const { closedPositions, openTimeline, positionEpisodes, positionOrderCounts, positionOrderLedger } =
  await import("../src/core/positions.ts");
const { laneLabel, laneOf, isSignalInd, signalSourceOf } =
  await import("../src/core/indications/registry.ts");
const { rangeOfId, RANGE_LABEL } = await import("../src/core/minimal-coord.ts");
const {
  kindOfInd,
  configEval,
  baseAllowsTape,
  tapeExecutable,
  ddtLimitH,
  EVAL_GATES,
  walkForward,
  walkForwardGen,
  signalHistoryHours,
  selectionScoreAt,
} = await import("../src/core/sim/walkforward.ts");
const { signalActiveHas } = await import("../src/core/signals.ts");
const { walkForwardVariants, summarizeRun, effectOf, sizingReplay, sizingVariants } =
  await import("../src/core/sim/report-variants.ts");
const { kindOfTrade } = await import("../src/core/statistics.ts");
const { sizeBook, orderKey } = await import("../src/core/sizing.ts");

// --render html/data.json: rebuild the report from a finished run's dump (a 12 h compute must never be lost to a
// rendering error) — writes index.html next to it, or into --html
if (arg("render")) {
  const dump = arg("render");
  const d = await readSessionDump(dump);
  const out = arg("html") ?? dirname(dump);
  mkdirSync(out, { recursive: true });
  const ex = arg("explain") ? readFileSync(arg("explain"), "utf8").trim() : "";
  const page = renderHtml(d);
  writeFileSync(
    join(out, "index.html"),
    ex ? page.replace("<body>\n", () => `<body>\n${ex}\n`) : page,
  );
  process.stderr.write(`rendered ${join(out, "index.html")}\n`);
  process.exit(0);
}
const H = 3_600_000;
const M = 60_000;
let balance0 = Number(arg("balance", 10));
let notional = Number(arg("notional", 5)); // fixed sizing: USD per order volume unit
// default sizing: a fixed % of realized account balance per order (compounding from the start balance)
let sizing = { mode: arg("sizing", "equityPct") === "fixed" ? "fixed" : "equityPct", pct: Number(arg("pct", 0.002)) };
let leverage = Number(arg("leverage", 10));

// ── 1. the engine run (or a replay of a dumped one) ──────────────────────────────────────────────────────────
/**
 * Processing coverage of the last compute: every combo evaluated at Base (against the combos the settings ask for),
 * per indication kind evaluated / passed, config sets (tapes) per strategy type × range, signal processing.
 */
async function coverageOf(rt, s) {
  const { allCombos, microLaneFloor } = await import("../src/core/pipeline/pipeline.ts");
  const { signalCombos } = await import("../src/core/signals.ts");
  const { signalSettings } = await import("../src/core/signal-config.ts");
  const { EXIT_BOT } = await import("../src/core/exit-strategy.ts");
  const {
    baseFocus,
    baseRangeRules,
    ALL_RANGE_TAGS: ALL_RANGE_TAGS_OF,
  } = await import("../src/core/server/runtime.server.ts");
  const { setsPassTags, baseSetsGates } = await import("../src/core/pipeline/pipeline.ts");
  const setsGatesOf = baseSetsGates(s.gates);
  const rangesApplies = baseRangeRules(s).applies;
  const { INDICATIONS } = await import("../src/core/indications/registry.ts");
  // the same Micro lane floor the runtime applies (a Micro pair below it can pass nothing)
  const { rangeMinTfOf } = await import("../src/core/minimal-coord.ts");
  const {lowRangeEnabled,lowRangeTag}=await import("../src/core/indications/low-range.ts");
  const engineComboList = allCombos(baseFocus(s), s.disabledKinds, s.tfs, microLaneFloor(s.grid),
    lowRangeEnabled(s.grid), rangeMinTfOf(s.grid)[lowRangeTag(s.grid.lowRange)] ?? 0);
  const engineCombos = engineComboList.length;
  const sigCombos = signalCombos(signalSettings(s.signals), s.tfs).length;
  // Engine Exit rows are in S1; Signal Exit rows have their own worker pass and must be added here once.
  const exitCombos = rt.status.exitStrategies?.pairs ?? 0;
  const s1 = rt.pipeline?.s1 ?? [];
  const exitBaseEvaluated = rt.status.exitStrategies?.baseEvaluated ?? 0;
  const exitBaseInS1 = new Set(s1.filter((r) => r.bot === EXIT_BOT).map((r) => r.ind)).size;
  const exitBaseAdditional = Math.max(0, exitBaseEvaluated - exitBaseInS1);
  const byKind = {};
  for (const r of s1) {
    const k = isSignalInd(r.ind) ? "signal" : kindOfInd(r.ind);
    const a = (byKind[k] ??= { evaluated: 0, passed: 0 });
    a.evaluated++;
    if (setsPassTags(r, setsGatesOf, rangesApplies, ALL_RANGE_TAGS_OF).length) a.passed++;
  }
  // the kinds Base was asked to evaluate: the focus's combos (a kind outside the focus is not evaluated by design),
  // every kind without a focus; signals when signal combos run
  const comboKinds = new Set(engineComboList.map((c) => kindOfInd(c.ind)));
  const kindsAll = [
    ...[...new Set(INDICATIONS.map((x) => x.kind))]
      .filter((k) => !(s.disabledKinds ?? []).includes(k) && comboKinds.has(k)),
    ...(sigCombos > 0 ? ["signal"] : []),
  ];
  const tapes = {};
  const engineTapes = {};
  const signalTapes = {};
  for (const t of rt.tapes) {
    const k = `${t.kind}|${t.protect?.tag || "wide"}`;
    const add = (rows) => {
      const a = (rows[k] ??= { configs: 0, activeConfigs: 0, closes: 0 });
      a.configs++;
      // Held-only tapes carry positions from an earlier entry through their exit; they are not seatable kept sets.
      if (!t.heldOnly) a.activeConfigs++;
      a.closes += t.n;
    };
    add(tapes);
    add(isSignalInd(t.ind) ? signalTapes : engineTapes);
  }
  // per indication (the base indication, every lane together): Base evaluated / passed (the default cell or a range's
  // own cell), the strategy sets built (type × exit model), the configs validated (seated in the Real stage at least
  // once) and executed, orders, PF and exits by reason — the whole funnel of each indication
  const ind = {};
  const indOf = (i) => {
    const base = laneOf(i).base;
    return (ind[base] ??= {
      kind: isSignalInd(i) ? "signal" : kindOfInd(i),
      lanes: new Set(),
      baseEval: 0,
      basePass: 0,
      rangePass: 0,
      sets: {},
      exitModels: {},
      configs: 0,
      validated: 0,
      executed: 0,
      orders: 0,
      gp: 0,
      gl: 0,
      exits: {},
    });
  };
  for (const r of s1) {
    const a = indOf(r.ind);
    a.lanes.add(laneOf(r.ind).tf ?? s.tfMin);
    a.baseEval++;
    // the pass as the sets see it: a Base-passed cell the indication applies to (setsPassTags, the runtime's own rule)
    if (setsPassTags(r, setsGatesOf, rangesApplies, ALL_RANGE_TAGS_OF).length) a.basePass++;
    if (sessionOwnRangePassed(r, s.gates)) a.rangePass++;
  }
  const seated = new Set();
  for (const st of rt.sim?.steps ?? []) for (const id of st.real ?? []) seated.add(id);
  const executedIds = new Set();
  for (const t of rt.sim?.trades ?? []) executedIds.add(t.cfg);
  const exitModel = (p) => (p?.atr ? "atr" : (p?.trail ?? 0) > 0 ? "trailing" : "fixed");
  const byId = new Map(rt.tapes.map((t) => [t.id, t]));
  for (const t of rt.tapes) {
    const a = indOf(t.ind);
    a.configs++;
    a.sets[t.kind] = (a.sets[t.kind] ?? 0) + 1;
    const em = exitModel(t.protect);
    a.exitModels[em] = (a.exitModels[em] ?? 0) + 1;
    if (seated.has(t.id)) a.validated++;
    if (executedIds.has(t.id)) a.executed++;
  }
  // exits by strategy type × exit model × reason (is every exit strategy running?)
  const exits = {};
  for (const x of rt.sim?.trades ?? []) {
    const tp = byId.get(x.cfg);
    const a = indOf(tp?.ind ?? x.cfg.split("|")[1] ?? "?");
    a.orders++;
    const r = unitR(x);
    if (r > 0) a.gp += r;
    else a.gl -= r;
    const why = x.reason ?? "close";
    a.exits[why] = (a.exits[why] ?? 0) + 1;
    const k = `${x.kind ?? tp?.kind ?? "normal"}|${exitModel(tp?.protect)}|${why}`;
    const e = (exits[k] ??= { n: 0, gp: 0, gl: 0 });
    e.n++;
    if (r > 0) e.gp += r;
    else e.gl -= r;
  }
  for (const a of Object.values(ind)) a.lanes = [...a.lanes].sort((x, y) => x - y);
  // config-set completeness (the tape builder's record): per base indication × range × type, the grid's cells, built,
  // kept, dropped for too few closes, not built and why; the distinct targets / stops / trails kept
  const sets = {};
  for (const x of rt.buildStats ?? []) {
    const k = `${laneOf(x.ind).base}|${x.tag || "wide"}|${x.kind}`;
    const a = (sets[k] ??= {
      ind: laneOf(x.ind).base,
      tag: x.tag || "wide",
      kind: x.kind,
      lanes: 0,
      grid: 0,
      built: 0,
      kept: 0,
      postGateRejected: 0,
      few: 0,
      skip: {},
      tps: new Set(),
      sls: new Set(),
      trails: new Set(),
    });
    a.lanes++;
    a.grid += x.grid;
    a.built += x.built;
    a.kept += x.kept;
    a.postGateRejected += x.postGateRejected ?? 0;
    a.few += x.few;
    for (const [w, n] of Object.entries(x.skip)) a.skip[w] = (a.skip[w] ?? 0) + n;
    for (const v of x.tps) a.tps.add(v);
    for (const v of x.sls) a.sls.add(v);
    for (const v of x.trails) a.trails.add(v);
  }
  const setRows = Object.values(sets).map((a) => ({
    ...a,
    tps: a.tps.size,
    sls: a.sls.size,
    trails: a.trails.size,
  }));
  // the engine indications Base evaluated that built no set at all (failed Base in every range, or no range applies)
  const withSets = new Set(setRows.filter((x) => x.built > 0).map((x) => x.ind));
  const noSets = Object.entries(ind)
    .filter(([k, a]) => a.kind !== "signal" && a.baseEval > 0 && !withSets.has(k))
    .map(([k]) => k)
    .sort();
  return {
    sets: setRows,
    noSets,
    allSets: s.grid?.allSets === true,
    perInd: ind,
    exits,
    expectedCombos: engineCombos + sigCombos + exitCombos,
    engineCombos,
    signalCombos: sigCombos,
    exitCombos,
    evaluated: s1.length + exitBaseAdditional,
    exitBaseEvaluated,
    exitBaseInS1,
    exitBaseAdditional,
    byKind,
    kindsAll,
    tapes,
    engineTapes,
    signalTapes,
    toggles: s.toggles,
    ranges: {
      mc: !!s.grid.micro,
      mn: !!s.grid.minimal,
      sh: !!s.grid.short,
      gn: !!s.grid.general,
      lg: !!s.grid.long,
      mp: !!s.grid.minimalPlus && s.grid.minimalPlus.enabled === true,
      wide: (s.grid.tp?.length ?? 0) > 0,
    },
  };
}

/** MB of memory the kernel can still hand out (null when unknown) */
function memAvailMb() {
  try {
    const m = /MemAvailable:\s+(\d+)/.exec(readFileSync("/proc/meminfo", "utf8"));
    const host = m ? Math.round(Number(m[1]) / 1024) : null;
    const cgroup = cgroupAvailMb();
    return host === null ? cgroup : cgroup === null ? host : Math.min(host, cgroup);
  } catch {
    return null;
  }
}

/**
 * Enabled / disabled overviews: the session's walk-forward re-run on its final tapes, universe and options (no new
 * tapes), once per variant — every strategy type and every cheap adjustment flipped one at a time against the
 * baseline (the options as run). Sequential, in-process; each result is reduced to per-hour aggregates and a trade-set
 * fingerprint before the next run (its trades are dropped). A variant whose trade set equals the baseline's is "no
 * effect". Below CTS_CORE_VARIANTS_MIN_MB (default 1500) of available memory the remaining variants are skipped.
 */
// Hand the event loop a turn: V8 keeps every WeakRef target created or dereferenced during one synchronous job alive
// until that job ends, so a long synchronous replay pins every decompressed tape history the bounded column cache has
// already evicted (14 GB on a 24 h / 222k-tape window). The runtime's own compute yields every slice; so do these.
const breathe = () => new Promise((resolve) => setImmediate(resolve));
/** walkForward, driven in slices with an event-loop turn every ~50 ms (same result as the synchronous wrapper). */
async function walkForwardSliced(u, tapes, opts) {
  const gen = walkForwardGen(u, tapes, opts);
  let last = Date.now();
  for (;;) {
    const r = gen.next();
    if (r.done) return r.value;
    if (Date.now() - last >= 50) {
      await breathe();
      last = Date.now();
    }
  }
}

async function runVariants(rt, sim) {
  const t0 = Date.now();
  const u0 = rt.lastUniverse;
  // the options the session's walk-forward ran with (sim.opts: without the protect grids, which it does not read)
  const base = { ...sim.opts, protects: [], dcaProtects: [] };
  // the walk-forward reads only the universe's end and base timeframe (as the compare workers do)
  const u = {
    bars: [],
    caches: [],
    startT: 0,
    endT: 0,
    splitT: 0,
    nowT: base.startT === undefined ? sim.endT : (u0?.nowT ?? sim.endT),
    baseTf: u0?.baseTf ?? 1,
  };
  const kinds = {};
  let signalTapes = 0;
  for (const tp of rt.tapes) {
    if (isSignalInd(tp.ind)) signalTapes++;
    else kinds[tp.kind] = (kinds[tp.kind] ?? 0) + 1;
  }
  // CTS_CORE_VARIANTS_EXTRA='[{"id":"x","patch":{…}}]': run only these option patches (deep-merged onto the session's
  // options) instead of the built-in list — a causal comparison of settings on the same tapes, without recomputing them
  const extra = process.env.CTS_CORE_VARIANTS_EXTRA ? JSON.parse(process.env.CTS_CORE_VARIANTS_EXTRA) : null;
  const deepMerge = (a, b) => {
    if (!b || typeof b !== "object" || Array.isArray(b) || !a || typeof a !== "object" || Array.isArray(a)) return b;
    const out = { ...a };
    for (const [k, v] of Object.entries(b)) out[k] = deepMerge(a[k], v);
    return out;
  };
  const specs = extra
    ? extra.map((x) => ({ id: x.id, group: "custom", label: x.label ?? x.id, change: JSON.stringify(x.patch), asRun: "–",
        status: "run", opts: deepMerge(base, x.patch) }))
    : walkForwardVariants(base, { kinds, signalTapes, tactics: rt.settings.tactics });
  const minMb = Number(process.env.CTS_CORE_VARIANTS_MIN_MB || 1500);
  const nRun = specs.filter((v) => v.status === "run").length + 1;
  const mainMs = rt.status.phases?.Simulation?.ms ?? null;
  process.stderr.write(
    `variants: ${nRun} walk-forward runs on ${rt.tapes.length.toLocaleString("en-US")} tapes (${signalTapes} signal)` +
      `${mainMs ? ` · the session's own run took ${Math.round(mainMs / 1000)} s` : ""} · CTS_CORE_VARIANTS=0 skips them\n`,
  );
  const session = summarizeRun(sim, sim.startT, sim.endT);
  // unit PF per range and type of a run's executed orders (one line on stderr per custom variant)
  const ranges = (res) => {
    const by = new Map();
    for (const x of res.trades) {
      const tag = x.cfg.match(/\|(mc|mn|mp|sh|gn|lg|lr)(?:\||$)/)?.[1] ?? (isSignalInd(x.cfg.split("|")[1] ?? "") ? "sig" : "wide");
      const k = `${tag}/${x.kind ?? "?"}`;
      const a = by.get(k) ?? { n: 0, gp: 0, gl: 0 };
      const r = unitR(x);
      a.n++;
      if (!Number.isFinite(r)) a.unknown = true;
      else if (r > 0) a.gp += r;
      else a.gl -= r;
      by.set(k, a);
    }
    return [...by].sort((a, b) => b[1].n - a[1].n).map(([k, a]) => `${k} ${a.n}@${a.unknown ? "unknown" : a.gl ? (a.gp / a.gl).toFixed(2) : a.gp ? "no-loss" : "flat"}`).join(" · ");
  };
  const one = async (opts) => {
    const ts = Date.now();
    // the summary reads trades, open-at-end and skips: no feed or signal-step copies are kept (resultLean)
    let res = await walkForwardSliced(u, rt.tapes, { ...opts, resultLean: true });
    if (extra) process.stderr.write(`    by range/type: ${ranges(res)}\n`);
    // block.auto: each relation × count's record at the end (results@PF, + raises / - does not / ? undecided)
    if (extra && res.blockAuto?.length)
      process.stderr.write(`    block auto: ${res.blockAuto.filter((x) => x.n > 0).map((x) =>
        `${x.key} ${x.n}@${x.state === "no-loss" ? "no loss" : Number.isFinite(x.pf) ? x.pf.toFixed(2) : "unavailable"}${x.raise === null ? "?" : x.raise ? "+" : "-"}`).join(" · ")}\n`);
    const summary = summarizeRun(res, sim.startT, sim.endT);
    res = null;
    return { summary, ms: Date.now() - ts };
  };
  const rss = () => Math.round(process.memoryUsage().rss / 1e6);
  const displayPf = s => !s.orders || s.unknownReturns || !(s.unitGp || s.unitGl) ? "unavailable"
    : s.noLoss ? "no-loss" : s.pf.toFixed(2);
  const b = await one(base);
  const baseline = {
    id: "baseline",
    group: "baseline",
    label: "Baseline (as run)",
    change: "–",
    asRun: "–",
    status: "run",
    ...b,
  };
  process.stderr.write(
    `  [1/${nRun}] baseline · ${b.summary.orders} orders · PF ${displayPf(b.summary)} · net ${b.summary.net.toFixed(2)} % · ` +
      `${b.ms} ms · rss ${rss()} MB · ${b.summary.fp === session.fp ? "reproduces the session run" : "DIFFERS from the session run"}\n`,
  );
  const rows = [baseline];
  let k = 1;
  let lowMem = null;
  for (const v of specs) {
    const { opts, ...meta } = v;
    if (v.status !== "run") {
      rows.push(meta);
      continue;
    }
    const avail = memAvailMb();
    if (lowMem || (avail !== null && avail < minMb)) {
      lowMem ??= avail;
      rows.push({
        ...meta,
        status: "skipped",
        why: `skipped: ${lowMem} MB available (< ${minMb} MB)`,
      });
      continue;
    }
    const r = await one(opts);
    k++;
    const effect = effectOf(r.summary, b.summary);
    rows.push({ ...meta, ...r, effect });
    process.stderr.write(
      `  [${k}/${nRun}] ${v.label} · ${r.summary.orders} orders · PF ${displayPf(r.summary)} · net ${r.summary.net.toFixed(2)} % · ` +
        `${effect === "none" ? "no effect" : effect === "volume" ? "volume changed" : "orders changed"} · ${r.ms} ms · rss ${rss()} MB\n`,
    );
  }
  if (lowMem !== null)
    process.stderr.write(`  variants stopped: ${lowMem} MB available (< ${minMb} MB)\n`);
  return {
    v: 2,
    startT: sim.startT,
    endT: sim.endT,
    tapes: rt.tapes.length,
    signalTapes,
    kinds,
    reproduces: b.summary.fp === session.fp,
    session: { orders: session.orders, pf: session.pf, net: session.net },
    mainSimMs: mainMs,
    totalMs: Date.now() - t0,
    rows,
  };
}

async function runEngine() {
  const maxWaitMin = Number(arg("max-wait-min", 120));
  const paperWaitS = Number(arg("paper-wait-s", 900));
  for (const [name, value] of [["max-wait-min", maxWaitMin], ["paper-wait-s", paperWaitS]]) {
    if (!Number.isFinite(value) || value <= 0)
      throw new Error(`--${name} must be a finite positive number`);
  }
  const symbols = Number(arg("symbols", 12));
  const preH = Number(arg("pre", 6));
  const runH = Number(arg("run", 6));
  // default = the engine's own tactics (trend strength + volatility regime on); off = every tactic off; all = all on
  const tacticsMode = arg("tactics", "default");
  const signalsOn = arg("signals", "on") === "on";
  const allTactics = {
    session: true,
    volRegime: true,
    trendStrength: true,
    cooldown: true,
    cooldownBars: 4,
  };
  const noTactics = {
    session: false,
    volRegime: false,
    trendStrength: false,
    cooldown: false,
    cooldownBars: 4,
  };
  const { CoreRuntime, marketHistoryBars, onCoreEvent } = await import("../src/core/server/runtime.server.ts");
  const bx = await import("../src/core/market/bingx.ts");
  // --record-feed file: keep every candle and the ticker list the session read; --feed file: replay them offline (no
  // network), so a session runs again as a deterministic regression. Both need --end-at (the same market window).
  const feedFile = arg("feed");
  const recordFile = arg("record-feed");
  const persistPipelineTapes = !flag("no-persist-pipeline-tapes");
  const persistPipelineResults = !flag("no-persist-pipeline-results");
  if (!persistPipelineTapes && !feedFile)
    throw new Error("--no-persist-pipeline-tapes is available only with an offline --feed replay");
  if (!persistPipelineResults && !feedFile)
    throw new Error("--no-persist-pipeline-results is available only with an offline --feed replay");
  if ((feedFile || recordFile) && !arg("end-at")) {
    process.stderr.write("--feed / --record-feed need --end-at (the replayed market window)\n");
    process.exit(2);
  }
  const store = feedFile
    ? readSessionFeed(feedFile)
    : { tickers: null, candles: {} };
  const remember = (sym, tf, cs) => {
    const m = new Map((store.candles[`${sym}|${tf}`] ?? []).map((c) => [c.t, c]));
    for (const c of cs) m.set(c.t, c);
    store.candles[`${sym}|${tf}`] = [...m.values()].sort((a, b) => a.t - b.t);
    return cs;
  };
  // bars with t in [startT, endT] and t + tf ≤ nowT, the last `limit`, cut by binary search (the filter over the whole
  // history per request was most of the replay's time): scripts/lib/session-feed.mjs readStored, on the replay's
  // columns or on a recording's arrays
  const stored = (sym, tf, opt = {}) => readStored(store.candles[`${sym}|${tf}`], tf, opt);
  const fetchKlines = feedFile
    ? async (sym, tf, opt = {}) => stored(sym, tf, opt)
    : recordFile
      ? async (sym, tf, opt = {}) => remember(sym, tf, await bx.fetchKlines(sym, tf, opt))
      : bx.fetchKlines;
  const fetchHistory = feedFile
    ? async (sym, tf, bars, opt = {}) =>
        stored(sym, tf, { nowT: opt.nowT ?? Date.now(), limit: bars })
    : recordFile
      ? async (sym, tf, bars, opt = {}) =>
          remember(sym, tf, await bx.fetchHistory(sym, tf, bars, opt))
      : bx.fetchHistory;
  const fetchTickers = feedFile
    ? async () => store.tickers ?? []
    : recordFile
      ? frozenTickers(store, bx.fetchTickers)
      : frozenTickers(store, bx.fetchTickers);
  if (recordFile) process.on("exit", () => writeFileSync(recordFile, JSON.stringify(store)));
  const { CoreDb } = await import("../src/core/server/db.server.ts");
  // --end-ago H: replay the market as it was H hours ago (the engine only sees candles before that hour)
  // --end-at ISO: the same cut for every run (variants compared on one market window)
  // default: the current full hour, so "--run 3" is three complete hours (up to now it was 3 h 57 min);
  // --to-now: the uncut feed, the run reaching the newest bar
  const { sessionCutT } = await import("../src/core/session-window.ts");
  const cutT = sessionCutT({
    endAt: arg("end-at", ""),
    endAgo: Number(arg("end-ago", 0)),
    toNow: flag("to-now"),
    now: Date.now(),
  });
  const evaluationFromT =
    arg("evaluation-from") === undefined ? undefined : Date.parse(arg("evaluation-from"));
  const liveSinceArg = arg("live-since");
  const liveSinceT =
    liveSinceArg === undefined
      ? null
      : /^\d+(?:\.\d+)?$/.test(liveSinceArg)
        ? Number(liveSinceArg)
        : Date.parse(liveSinceArg);
  if (
    liveSinceArg !== undefined &&
    (!feedFile ||
      !cutT ||
      !Number.isFinite(liveSinceT) ||
      liveSinceT < cutT - runH * H ||
      liveSinceT >= cutT)
  )
    throw new Error(
      "--live-since needs an offline --feed and a timestamp inside the simulated trade window",
    );
  const selectionHoursArg = arg("selection-hours");
  const replaySelectionHours = selectionHoursArg === undefined ? null : Number(selectionHoursArg);
  if (
    selectionHoursArg !== undefined &&
    (!feedFile ||
      !cutT ||
      !Number.isFinite(evaluationFromT) ||
      !Number.isInteger(replaySelectionHours) ||
      replaySelectionHours < 1 ||
      replaySelectionHours > 1440)
  )
    throw new Error(
      "--selection-hours needs a positive whole-hour value (≤1440), an offline --feed, --end-at and --evaluation-from",
    );
  const minGreenArg = arg("min-green");
  const replayMinGreen = minGreenArg === undefined ? null : Number(minGreenArg);
  if (
    minGreenArg !== undefined &&
    (!feedFile ||
      !cutT ||
      !Number.isFinite(evaluationFromT) ||
      !Number.isFinite(replayMinGreen) ||
      replayMinGreen < 0.5 ||
      replayMinGreen > 1)
  )
    throw new Error(
      "--min-green needs a fraction from 0.5 to 1 and an offline --feed, --end-at and --evaluation-from",
    );
  if (
    evaluationFromT !== undefined &&
    (!feedFile || !cutT || !Number.isFinite(evaluationFromT) || evaluationFromT >= cutT)
  )
    throw new Error(
      "--evaluation-from needs an offline --feed, an explicit end and a valid earlier ISO timestamp",
    );
  const replayPreloadAll = flag("replay-preload-all");
  if (
    replayPreloadAll &&
    (!feedFile || !arg("end-at") || !cutT || !Number.isFinite(evaluationFromT))
  )
    throw new Error(
      "--replay-preload-all needs an offline --feed, explicit --end-at and --evaluation-from",
    );
  function replayFeed(cut) {
    const rankingAt = arg("frozen-session")
      ? (JSON.parse(readFileSync(arg("frozen-session"))).symbolSelection?.cutT ?? cut)
      : cut;
    return boundedReplayFeed(fetchHistory, fetchKlines, cut, rankingAt);
  }
  const rt = new CoreRuntime(
    new CoreDb(arg("db-path", ":memory:"), { tempStore: arg("db-path", ":memory:") === ":memory:" ? "memory" : "file" }),
    {
      symbols,
      ...(tacticsMode === "all"
        ? { tactics: allTactics }
        : tacticsMode === "off"
          ? { tactics: noTactics }
          : {}),
      signals: { enabled: signalsOn },
    },
    // a replayed window (--end-at / --end-ago / --to-now) reads no live price: no public price stream (priceStream null)
    {
      market: "bingx",
      ...(cutT
        ? {
            replay: true,
            priceStream: null,
            evaluationFromT,
            replayPreloadAll,
            persistPipelineTapes,
            persistPipelineResults,
            // A frozen window (read from the exchange or from a recorded --feed) is one job: load the whole universe, then
            // compute once. The progressive start batches (5, 10, 20 …) are for a live desk; here each batch would recompute a
            // partial universe from scratch (a 6-symbol feed replay computed 5/6, then 6/6 again: half the wall time).
            completeReplayUniverse: true,
            feed: {
              ...replayFeed(cutT),
              ...(feedFile || recordFile ? { tickers: fetchTickers } : {}),
            },
          }
        : {}),
    },
  );
  let rssT;
  try {
  // Historical replay otherwise inherits a wall-clock liveSince and cannot learn from simulated execution closes.
  // Restrict the override to a bounded offline window; ordinary runtime and live defaults are unchanged.
  if (liveSinceT !== null) rt.db.kvSet("liveSince", liveSinceT);
  let wfAll = {};
  const deskFile = arg("desk");
  let desk = null;
  if (deskFile) {
    desk = JSON.parse(readFileSync(deskFile, "utf8"));
    rt.updateSettings(desk.settings ?? {});
    wfAll = { ...wfAll, ...(desk.wf ?? {}) };
    // the session's own symbol count wins over the desk's (a desk file carries x01's 50: with the session now waiting
    // for the full universe, every "--symbols 12" run computed 50 symbols)
    rt.updateSettings({ symbols });
  }
  if (flag("all-on")) {
    rt.updateSettings({
      toggles: {
        normal: true,
        trailing: true,
        block: true,
        blockActive: true,
        dca: true,
        dcaActive: true,
        axis: true,
      },
      disabledKinds: [],
      grid: { micro: false },
      live: { maxPositions: 0 },
      signals: { maxPositions: 0, maxOpen: 0, perSymbol: 0 },
    });
    wfAll = {
      ...wfAll,
      maxPositions: 0,
      maxOpen: 0,
      maxPerSymbol: 0,
      maxPerSide: 0,
      coord: { enabled: false, hourLock: 0, cooldown: "off", conflict: false, confirm: false },
      signalValidLastN: 10,
    };
  }
  if (arg("min-pf") !== undefined) rt.updateSettings({ gates: { minPf: Number(arg("min-pf")) } });
  // any settings patch, e.g. --settings '{"block":{"maxLevel":6,"minActiveLevel":1}}'
  const settingsExtra = JSON.parse(arg("settings", "{}"));
  if (Object.keys(settingsExtra).length) rt.updateSettings(settingsExtra);
  // An explicit CLI focus selection wins over a frozen --settings snapshot.
  if (arg("focus") === "all") rt.updateSettings({ focus: [] });
  // strategy toggles, e.g. --toggles '{"normal":false}'
  const togglesExtra = JSON.parse(arg("toggles", "{}"));
  if (Object.keys(togglesExtra).length)
    rt.updateSettings({ toggles: { ...rt.settings.toggles, ...togglesExtra } });
  // extra walk-forward options, e.g. --wf '{"portfolio":24,"familySeats":false}'
  // causal by default: Base / Main / Real rank on the history before the run (--lookahead: on every bar up to the
  // end, as the live desk does — the run is then partly in-sample)
  const wfExtra = { causalBase: !flag("lookahead"), ...wfAll, ...JSON.parse(arg("wf", "{}")) };
  rt.updateSettings({}, studyWithRequestedWindow(wfExtra, preH, runH));
  // Production sanitizeWf keeps longH >= 24 h. This narrow override is accepted only for a bounded offline replay,
  // so an explicitly requested shorter research window can be reproduced without changing saved/live defaults.
  if (replaySelectionHours !== null) rt.wf = { ...rt.wf, longH: replaySelectionHours };
  // Keep stricter hour-consistency research bounds out of persisted production settings and native live execution.
  if (replayMinGreen !== null)
    rt.wf = { ...rt.wf, gates: { ...rt.wf.gates, minGreen: replayMinGreen } };
  if (arg("frozen-session")) {
    const { validateFrozenSessionRuntime, validateFrozenSessionBook } = await import("./lib/session-study.mjs");
    const sealed = validateFrozenSessionRuntime(rt, arg("frozen-session"), feedFile, evaluationFromT, cutT);
    validateFrozenSessionBook({ balance: balance0, sizing, notional, leverage }, sealed.protocol.account);
  }
  if (arg("frozen-block-study")) {
    const { validateFrozenBlockRuntime } = await import("./lib/block-comparison.mjs");
    validateFrozenBlockRuntime(
      rt,
      arg("frozen-block-study"),
      arg("study-fold"),
      feedFile,
      evaluationFromT,
      cutT,
    );
  }
  // a replayed feed keeps only what the engine reads through it, up to the cut (scripts/lib/session-feed.mjs): its own
  // timeframe and the 1-hour bars of the universe ranking
  if (feedFile && cutT) {
    // The 5m-distance selector needs thirteen real completed 5m closes. Old cached feeds often retain
    // only native minutes and hourly ranking bars. Derive the missing lane before pruning it.
    const rankingTf = rt.settings.symbolRank === "change1h5m" ? 5 : RANK_TF;
    if (rankingTf === 5) {
      const { resample } = await import("../src/core/market/bars.ts");
      for (const [key, rows] of Object.entries(store.candles)) {
        if (key.endsWith("|1") && !store.candles[key.replace(/\|1$/, "|5")])
          store.candles[key.replace(/\|1$/, "|5")] = resample(rows, 1, 5);
      }
    }
    const historyBars = marketHistoryBars(rt.settings, rt.wf);
    const historyFromT = cutT - historyBars * rt.settings.tfMin * 60_000;
    const dropped = pruneFeed(store.candles, cutT, [rt.settings.tfMin, rankingTf], historyFromT);
    if (dropped)
      process.stderr.write(
        `  feed: ${dropped} bars outside the engine's ${Math.round((cutT - historyFromT) / 3_600_000)} h history requirement left out\n`,
      );
    // the kept bars as columns: the runtime copies them into its own (an object store beside them held every bar twice)
    await columnarStore(store.candles);
  }
  const t0 = Date.now();
  let rssMax = 0;
  rssT = setInterval(() => (rssMax = Math.max(rssMax, process.memoryUsage().rss)), 500);
  rt.start();
  if (liveSinceT !== null)
    process.stderr.write(
      `post-Base modeled-execution replay gate starts ${new Date(liveSinceT).toISOString()} · config last-N ${rt.settings.live.liveLastN ?? 0} · group last-N ${rt.settings.live.liveGroupLastN ?? 0}\n`,
    );
  process.stderr.write(
    `session: ${symbols} symbols · ${preH}h pre-historic · ${runH}h simulated · tactics ${tacticsMode} · ` +
      `min PF ${rt.settings.gates.minPf} · focus ${rt.settings.focus.length || "all"} · toggles ${JSON.stringify(rt.settings.toggles)}\n`,
  );
  let lastLog = 0;
  // the runtime starts progressively: it loads a batch of symbols (5 of 12), computes it, then loads the next batch.
  // The session waits for the compute over the COMPLETE universe, not the first batch's: the first moment every
  // symbol is loaded (no batch pending), the compute running then (or the next one) is the first to cover them all —
  // a backfill only happens at the start of a cycle, before its compute. (prehistoric.complete is not enough: it
  // turns true while the last compute is still running, with the previous compute's book in rt.sim.)
  let fullFrom = null;
  let memAbortsSeen = 0;
  // the universe the engine really loads: the symbol count of the applied settings (a desk file or --settings may
  // change --symbols), or every forced symbol when there are more of them — the progress line showed loaded /
  // --symbols ("symbols 13/12") and the completion check fired on --symbols with the universe still loading
  const target = () =>
    typeof rt.universeTarget === "function" ? rt.universeTarget() : rt.settings.symbols;
  if (target() !== symbols)
    process.stderr.write(
      `  note: the engine's universe is ${target()} symbols (--symbols ${symbols}; desk / settings / forced symbols)\n`,
    );
  // state, stage % (the job's %), label, symbols loaded of the universe (never over 100 %), computes, paper step
  const progressLine = () => {
    const st = rt.status;
    const pct = (x) => progressPercent(x, st.state === "computing");
    return (
      `${st.state} ${st.stage} ${pct(st.progress)} (job ${pct(st.overall)}) ${st.label} · ` +
      `symbols ${rt.candles.size}/${Math.max(target(), rt.candles.size)} · computes ${st.computes} · ` +
      `paper on #${st.paperCompute ?? 0} · rss ${Math.round(process.memoryUsage().rss / 1e6)} MB · ` +
      `available ${memAvailMb() ?? "unknown"} MB` +
      `${st.error ? ` · error ${String(st.error).slice(0, 240)}` : ""}`
    );
  };
  const complete = () => {
    // every symbol of the universe loaded; or, when a symbol had too little history and was skipped, no batch left
    // after a first compute (prehistPending starts false and is set only after each batch is stored, so it alone is
    // not proof)
    if (
      fullFrom === null &&
      (rt.candles.size >= target() ||
        (rt.status.computes >= 1 && rt.prehistPending === false && rt.status.stage !== "backfill"))
    )
      fullFrom = rt.status.computes;
    return fullFrom !== null && rt.status.computes > fullFrom;
  };
  let errSeen = { since: Date.now(), size: 0, computes: 0 };
  while (!complete()) {
    if (Date.now() - t0 >= maxWaitMin * 60_000) {
      throw new Error(
        `universe not complete after ${maxWaitMin} min: refusing a partial report ` +
        `(${rt.status.computes} completed computes; ${progressLine()})`,
      );
    }
    // an engine error is fatal when it will not retry, or when it has lasted 10 minutes without a newly loaded symbol
    // or compute (the whole run's age is no measure: a 60-symbol backfill on a shared API takes longer than that)
    if (rt.status.state !== "error" || rt.candles.size !== errSeen.size || rt.status.computes !== errSeen.computes)
      errSeen = { since: Date.now(), size: rt.candles.size, computes: rt.status.computes };
    if (rt.status.state === "error" && (rt.status.nextCycleAt === 0 || Date.now() - errSeen.since > 600_000))
      throw new Error(rt.status.error ?? "engine error");
    // computes aborted on memory pressure at the lightest level, again and again: the run cannot finish (and a
    // finished one would not be the asked settings) — stop with the reason instead of waiting forever
    const mem = rt.status.mem;
    if (mem?.aborts > memAbortsSeen) {
      memAbortsSeen = mem.aborts;
      process.stderr.write(`  memory: ${mem.lastAbort} · fallback ${mem.fallbackLabel}\n`);
      if (process.env.CTS_CORE_STRICT_COMPLETE === "1")
        throw new Error(`memory: complete replay aborted; refusing partial fallback: ${mem.lastAbort}`);
    }
    if (mem?.retryAt && mem.abortsInRow >= 3)
      throw new Error(
        `memory: ${mem.abortsInRow} computes in a row aborted at the lightest level (${mem.availMb} MB available, ` +
          `hard ${process.env.CTS_CORE_MEM_HARD_MB || 1200} MB) — free memory or lower CTS_CORE_MEM_HARD_MB`,
      );
    await new Promise((r) => setTimeout(r, 200));
    if (Date.now() - lastLog > 30_000) {
      lastLog = Date.now();
      process.stderr.write(`  [${Math.round((Date.now() - t0) / 1000)} s] ${progressLine()}\n`);
      if (process.env.CTS_CORE_TAPE_MEMORY_TRACE === "1") {
        const m = process.memoryUsage(), mb = (n) => Math.round(n / 1048576);
        process.stderr.write(`[session-memory] ${JSON.stringify({ rssMb: mb(m.rss), heapMb: mb(m.heapUsed),
          externalMb: mb(m.external), buffersMb: mb(m.arrayBuffers), stage: rt.status.stage })}\n`);
      }
    }
  }
  // the dump reads the paper step's seats (rt.paper.selected), and that step runs after the compute in the same
  // cycle: dumping on computes alone reported Real seats 0 while the simulation traded 589 orders. Wait for the paper
  // step on the reported compute (status.paperCompute ≥ computes), then stop the loop at once, inside its "paper"
  // event (a later compute would otherwise replace rt.sim / rt.tapes under the dump).
  const paperT0 = Date.now();
  const paperDone = () => (rt.status.paperCompute ?? 0) >= rt.status.computes;
  const paperOk = await new Promise((resolve) => {
    if (paperDone()) return resolve(true);
    let poll = null;
    let timer = null;
    const finish = (ok) => {
      off();
      clearInterval(poll);
      clearTimeout(timer);
      resolve(ok);
    };
    const off = onCoreEvent((e) => {
      if (e.type !== "paper" || !paperDone()) return;
      rt.stop();
      finish(true);
    });
    poll = setInterval(() => {
      if (paperDone()) return finish(true);
      if (Date.now() - lastLog > 30_000) {
        lastLog = Date.now();
        process.stderr.write(
          `  [${Math.round((Date.now() - t0) / 1000)} s] waiting for the paper step · ${progressLine()}\n`,
        );
      }
    }, 1000);
    timer = setTimeout(() => finish(false), paperWaitS * 1000);
  });
  if (rt.status.state !== "stopped") rt.stop();
  if (paperOk)
    process.stderr.write(
      `  paper step on compute #${rt.status.paperCompute}: ${rt.paper.selected?.length ?? 0} paper/current selected configs (${Math.round((Date.now() - paperT0) / 1000)} s after the compute)\n`,
    );
  else
    throw new Error(
      `paper step on compute #${rt.status.computes} did not finish within ${paperWaitS} s: refusing a stale report`,
    );
  clearInterval(rssT);
  const sim = rt.sim;
  if (!sim) throw new Error("no simulated run");
  const processedStageEvidence = sim.processedStages ?? sim.processedStageSummary;
  if (!sim.processedStageSummary && processedStageEvidence?.contextChecks) {
    const checks = processedStageEvidence.contextChecks;
    if (checks.length !== processedStageEvidence.validation.contexts)
      throw new Error(`processed-stage detail count ${checks.length} does not match validation denominator ${processedStageEvidence.validation.contexts}`);
    for (const row of checks) for (const gate of [row.validation, row.real, row.exec ?? null]) {
      if (gate?.state === "qualified" && (gate.pf === null || !Number.isFinite(gate.pf) || gate.pf <= 1 || gate.pf < row.minPf))
        throw new Error(`qualified processed-stage row has invalid PF for ${row.identity.baseConfigId}/${row.identity.symbol}/${row.identity.side}`);
    }
  }
  // the symbols the reported compute covered (every tape carries its universe)
  const uni = new Set();
  const seenSyms = new Set();
  for (const tp of rt.tapes) {
    if (seenSyms.has(tp.syms)) continue;
    seenSyms.add(tp.syms);
    for (const x of tp.syms) uni.add(x);
  }
  // A fully rejected Base run has no tapes, but Base still processed its universe. Use the
  // report compute's Universe so zero admissions are not mislabeled as zero symbols processed.
  if (!uni.size) for (const b of rt.lastUniverse?.bars ?? []) if (b.sym) uni.add(b.sym);
  if (uni.size !== rt.candles.size)
    process.stderr.write(
      `  WARNING: the reported compute covered ${uni.size} of ${rt.candles.size} loaded symbols\n`,
    );
  process.stderr.write(
    `  compute #${rt.status.computes} over ${uni.size} symbols (${rt.candles.size} loaded of ${target()}, ${symbols} asked) after ${Math.round((Date.now() - t0) / 1000)} s\n`,
  );
  const startT = sim.startT;
  const endT = sim.endT;
  // minute closes per symbol inside the run (for mark-to-market)
  const closes = {};
  for (const [sym, cs] of rt.candles) closes[sym] = closesIn(cs, startT - 10 * M, endT + M);

  // ── every config over the run window (independent of the seats): aggregated from the tapes ──
  const gateN = Number(arg("gate-n", 50));
  const gatePfs = [1.1, 1.25, 1.35, 1.5, 1.75, 2];
  const lb = (a, t) => {
    let lo = 0;
    let hi = a.length;
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      if (a[m] < t) lo = m + 1;
      else hi = m;
    }
    return lo;
  };
  const acc = () => ({ cfgs: 0, pos: 0, n: 0, w: 0, gp: 0, gl: 0 });
  const add = (a, n, w, gp, gl) => {
    a.cfgs++;
    if (gp - gl > 0) a.pos++;
    a.n += n;
    a.w += w;
    a.gp += gp;
    a.gl += gl;
  };
  const cells = new Map();
  // heatmap: every engine config's closes in the run per protect cell (range × type × target × stop ratio × trail
  // ratio), all configs computed and the ones that passed their evaluation (seated); per indication × target as well
  const heat = new Map();
  const heatInd = new Map();
  const heatAdd = (m, k, base, part, n, w, gp, gl) => {
    let c = m.get(k);
    if (!c) m.set(k, (c = { ...base, all: acc(), passed: acc() }));
    add(c[part], n, w, gp, gl);
  };
  const byRange = new Map();
  const byKind = new Map();
  const gate = new Map();
  const byInd = new Map();
  // the seat evaluation at the run start: engine configs on configEval (the gates the seat selection applies, every
  // config on its own closes: PF ≥ its range's minimum, positive net, ≥ minTrades closes, per-tape DDT limit …);
  // signal configs are not seated by configEval but by their own signal activation — they count as seated when
  // their signal pair is active at the run start
  const byRangeEval = new Map();
  const byKindEval = new Map();
  const G = rt.settings.gates;
  const evalGates = rt.wf.gates;
  const selH = Math.max(rt.wf.longH, rt.wf.preH);
  const ddtMaxH = (evalGates.maxDdtH * selH) / 72;
  // signalActive: signal UNITS (pair × symbol × direction) active at the run start; signalUnitsRun: active at any
  // step; signalSeated: signal configs with at least one entry while their unit was active
  const evalStats = {
    configs: 0,
    evaluated: 0,
    passed: 0,
    signalTapes: 0,
    signalActive: 0,
    signalUnitsRun: 0,
    signalSeated: 0,
  };
  // stage funnel, hour by hour (unit basis, closes in the run): Base pairs before / after the Base gate, every config
  // of the passed pairs (the pool), the seated configs — the executed orders come from the trades at render time
  const nH = Math.ceil((endT - startT) / H);
  const fz = () => Array.from({ length: nH }, () => ({ n: 0, w: 0, gp: 0, gl: 0 }));
  const FUNNEL_KEYS = [
    "beforeBase",
    "afterBase",
    "pool",
    "poolNormal",
    "poolTrailing",
    "poolTrailingOnly",
    "seated",
    "seatedNormal",
    "seatedTrailing",
    "seatedTrailingOnly",
  ];
  const funnel = { nH, ...Object.fromEntries(FUNNEL_KEYS.map((k) => [k, fz()])), counts: {} };
  const fadd = (arr, exitT, r) => {
    const i = Math.ceil((exitT - startT) / H) - 1;
    if (i < 0 || i >= nH) return;
    const c = arr[i];
    c.n++;
    if (r > 0) {
      c.w++;
      c.gp += r;
    } else c.gl -= r;
  };
  // per range: configs, passed, and how many failed at each gate (the first gate they missed); the PF / n / net of
  // every config configEval evaluated (pass or fail) and of the passed ones; the per-tape DDT limit
  const evalFails = {};
  const evalPfs = {};
  // the configs of the pairs that PASSED Base (the runtime's indication-aware sets gates and applicable ranges) and the
  // first Real gate each of them misses — where the validation fails after stage Base
  const { grossOfStat } = await import("../src/core/pipeline/pipeline.ts");
  const evalAfterBase = {};
  // signal units (pair × symbol × direction) are seated per step: an entry counts only when its unit was in the active
  // set of the step it entered in (signalSetAt), never every config of a pair with one active unit
  const sigStepList = sim.signalSteps ?? [];
  const sigStepSets = sigStepList.map((x) => new Set(x.keys));
  const sigFallback = new Set(rt.wf.signalActive ?? []);
  // (signalSetAt's rule — the last step starting at or before t — on sets built once, not once per trade)
  const sigSetAt = (t) => {
    let lo = 0;
    let hi = sigStepList.length;
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      if (sigStepList[m].t <= t) lo = m + 1;
      else hi = m;
    }
    return lo ? sigStepSets[lo - 1] : sigStepList.length ? null : sigFallback;
  };
  {
    const s0 = sigSetAt(startT) ?? sigStepSets[0] ?? sigFallback;
    evalStats.signalActive = s0.size;
    const all = new Set(sigStepSets.length ? sigStepSets.flatMap((x) => [...x]) : sigFallback);
    evalStats.signalUnitsRun = all.size;
  }
  let evalTapes = 0;
  for (const tp of rt.tapes) {
    // the same event-loop turns as the variants: evicted tape histories can be released during this pass
    if (++evalTapes % 1000 === 0) await breathe();
    const sig = isSignalInd(tp.ind);
    const r = rangeOfId(tp.id);
    const rl = tp.kind === "exit" ? "Exit" : sig ? "Signals" : RANGE_LABEL[r];
    const kl = sig ? `signal:${signalSourceOf(tp.ind)}` : kindOfInd(tp.ind);
    // the book's rule: orders entered at or after the start and closed by the end
    const ex = tp.exitT.subarray(0, tp.n);
    const a = lb(ex, startT);
    const b = lb(ex, endT + 1);
    let n = 0;
    let w = 0;
    let gp = 0;
    let gl = 0;
    // signals: the entries whose unit was active at their step (null for an engine tape), and their stats
    const sigOn = sig ? new Uint8Array(Math.max(0, b - a)) : null;
    const so = { n: 0, w: 0, gp: 0, gl: 0 };
    for (let i = a; i < b; i++) {
      if (tp.entryT[i] < startT) continue;
      const x = tp.r[i];
      fadd(funnel.pool, ex[i], x);
      if (tp.kind === "normal") fadd(funnel.poolNormal, ex[i], x);
      else if (tp.kind === "trailing") fadd(funnel.poolTrailing, ex[i], x);
      else if (tp.kind === "trailing-only") fadd(funnel.poolTrailingOnly, ex[i], x);
      n++;
      if (x > 0) {
        w++;
        gp += x;
      } else gl -= x;
      const active = sigOn ? sigSetAt(tp.entryT[i]) : null;
      if (
        sigOn &&
        active &&
        signalActiveHas(active, tp.bot, tp.ind, tp.syms[tp.symI[i]], tp.side[i], tp.kind, tp.id)
      ) {
        sigOn[i - a] = 1;
        so.n++;
        if (x > 0) {
          so.w++;
          so.gp += x;
        } else so.gl -= x;
      }
    }
    const p = tp.protect;
    const sk = `${rl}|${tp.kind}`;
    if (!byRange.has(sk)) byRange.set(sk, acc());
    add(byRange.get(sk), n, w, gp, gl);
    const hc = !sig && p?.tp > 0 && p.sl > 0 ? heatCellOfId(tp.id) : null;
    const hk = hc ? `${rl}|${tp.kind}|${hc.tp}|${hc.slx}|${hc.trx}` : "";
    const hik = hc ? `${rl}|${tp.ind}|${hc.tp}` : "";
    if (hc) {
      heatAdd(heat, hk, { range: rl, kind: tp.kind, ...hc }, "all", n, w, gp, gl);
      heatAdd(heatInd, hik, { range: rl, ind: tp.ind, tp: hc.tp }, "all", n, w, gp, gl);
    }
    evalStats.configs++;
    let seated = false;
    if (sig) {
      evalStats.signalTapes++;
      seated = so.n > 0 && tapeExecutable(tp, rt.wf);
      if (seated) evalStats.signalSeated++;
      // the seated tables below read the entries of the unit's active steps only
      n = so.n;
      w = so.w;
      gp = so.gp;
      gl = so.gl;
    } else {
      // Diagnostic allSets tapes retain their full calculation, while admission uses the qualified pair/range.
      const baseOk = baseAllowsTape(tp, rt.wf);
      const ex2 = tapeExecutable(tp, rt.wf) && baseOk;
      const ev = ex2
        ? configEval(tp, startT, rt.wf)
        : { ok: false, fail: tapeExecutable(tp, rt.wf) ? "base off" : "type off" };
      const fails = (evalFails[rl] ??= { configs: 0, passed: 0 });
      fails.configs++;
      const pfs = (evalPfs[rl] ??= { evaluated: [], passed: [], ddtLimitH: [] });
      if (ex2) {
        evalStats.evaluated++;
        pfs.evaluated.push(+ev.pf.toFixed(4));
        if (!evalGates.positionWindows)
          pfs.ddtLimitH.push(+Math.min(ddtMaxH, ddtLimitH(rt.wf, tp, startT, selH)).toFixed(2));
      }
      if (baseOk) {
        const f = (evalAfterBase[`${rl}|${tp.kind}`] ??= {
          configs: 0,
          passed: 0,
          pfs: [],
          okPfs: [],
          okGp: 0,
          okGl: 0,
        });
        recordSessionMinimum(f, evalGates, r || undefined, tp.ind);
        f.configs++;
        if (ev.ok) f.passed++;
        else f[ev.fail] = (f[ev.fail] ?? 0) + 1;
        if (ex2 && Number.isFinite(ev.pf)) f.pfs.push(ev.pf);
        // the validated configs' PF on the validation window: their average against the minimum they were held to
        if (ev.ok && Number.isFinite(ev.pf)) f.okPfs.push(ev.pf);
        // and taken together (Σ gross profit ÷ Σ gross loss on their validation windows): the PF after the evaluation
        const g = ev.ok ? grossOfStat(ev) : null;
        if (g) {
          f.okGp += g.gp;
          f.okGl += g.gl;
        }
      }
      if (!ev.ok) {
        fails[ev.fail] = (fails[ev.fail] ?? 0) + 1;
        continue;
      }
      fails.passed++;
      evalStats.passed++;
      pfs.passed.push(+ev.pf.toFixed(4));
      seated = true;
    }
    if (!seated) continue;
    for (let i = a; i < b; i++) {
      if (tp.entryT[i] < startT) continue;
      if (sigOn && !sigOn[i - a]) continue;
      fadd(funnel.seated, ex[i], tp.r[i]);
      if (tp.kind === "normal") fadd(funnel.seatedNormal, ex[i], tp.r[i]);
      else if (tp.kind === "trailing") fadd(funnel.seatedTrailing, ex[i], tp.r[i]);
      else if (tp.kind === "trailing-only") fadd(funnel.seatedTrailingOnly, ex[i], tp.r[i]);
    }
    if (!byRangeEval.has(sk)) byRangeEval.set(sk, acc());
    add(byRangeEval.get(sk), n, w, gp, gl);
    if (hc) {
      heatAdd(heat, hk, { range: rl, kind: tp.kind, ...hc }, "passed", n, w, gp, gl);
      heatAdd(heatInd, hik, { range: rl, ind: tp.ind, tp: hc.tp }, "passed", n, w, gp, gl);
    }
    const ek = `${rl}|${kl}`;
    if (!byKindEval.has(ek)) byKindEval.set(ek, acc());
    add(byKindEval.get(ek), n, w, gp, gl);
    // every table below: seated configs only
    const ik = `${rl}|${tp.bot}|${tp.ind}`;
    if (!byInd.has(ik)) byInd.set(ik, { ...acc(), best: null });
    const bi = byInd.get(ik);
    add(bi, n, w, gp, gl);
    if (n >= 5 && (!bi.best || gp - gl > bi.best.net))
      bi.best = { id: tp.id, n, gp, gl, pf: profitFactor(gp, gl), net: gp - gl };
    const ck = p
      ? `${rl}|tp ${(p.tp * 100).toFixed(3)}%${r === "mc" ? ` (net ${((p.tp - (rt.settings.cost ?? RT_COST)) * 100).toFixed(3)}%)` : ""}|sl ${(p.sl / p.tp).toFixed(2)}×|tr ${p.trail ? (p.trail / p.tp).toFixed(2) + "×" : "off"}`
      : `${rl}|–|–|–`;
    if (!cells.has(ck))
      cells.set(ck, { ...acc(), range: rl, tp: p?.tp, sl: p?.sl, trail: p?.trail });
    add(cells.get(ck), n, w, gp, gl);
    const kk = `${rl}|${kl}`;
    if (!byKind.has(kk)) byKind.set(kk, acc());
    add(byKind.get(kk), n, w, gp, gl);
    // causal gate: last gateN closes before the run
    if (a >= gateN) {
      const pgp = tp.gp[a] - tp.gp[a - gateN];
      const pgl = tp.gl[a] - tp.gl[a - gateN];
      const pf = profitFactor(pgp, pgl);
      for (const g of gatePfs) {
        if (pf < g) continue;
        const k = `${rl}|${g}`;
        if (!gate.has(k)) gate.set(k, acc());
        add(gate.get(k), n, w, gp, gl);
      }
    }
  }
  const median = (xs) => {
    if (!xs.length) return null;
    const s = [...xs].sort((x, y) => x - y);
    const m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  };
  for (const [k, v] of Object.entries(evalPfs))
    Object.assign(evalFails[k], {
      pfEvaluatedMedian: median(v.evaluated),
      pfPassedMedian: median(v.passed),
      evaluatedN: v.evaluated.length,
      ddtLimitMinH: v.ddtLimitH.length ? minOf(v.ddtLimitH) : null,
      ddtLimitMedianH: median(v.ddtLimitH),
      ddtLimitMaxH: v.ddtLimitH.length ? maxOf(v.ddtLimitH) : null,
    });
  // open orders at the end: the engine executes the orders still open at the run's end through every gate, cap and
  // Block volume and marks them to market (sim.openAtEnd). Older engines without it: the tape-level positions still
  // open of the configs the run executed, an upper bound at one unit of volume.
  const exact = Array.isArray(sim.openAtEnd);
  const openEnd = [];
  if (exact)
    for (const x of sim.openAtEnd)
      openEnd.push({
        cfg: x.cfg,
        sym: x.sym,
        side: x.side,
        entryT: x.entryT,
        entry: x.entry,
        mtmR: x.r,
        kind: x.kind,
        vol: x.vol ?? 1,
        ...(x.mult !== undefined ? { mult: x.mult } : {}),
        ...(x.unitR !== undefined ? { unitR: x.unitR } : {}),
      });
  else {
    const executed = new Set(sim.trades.map((x) => x.cfg));
    for (const tp of rt.tapes) {
      if (!executed.has(tp.id)) continue;
      for (const o of tp.open ?? [])
        if (o.entryT >= startT && o.entryT <= endT)
          openEnd.push({
            cfg: tp.id,
            sym: o.sym,
            side: o.side,
            entryT: o.entryT,
            entry: o.entry,
            mtmR: o.mtm,
            kind: tp.kind,
            vol: 1,
          });
    }
  }
  // Base: every engine pair at its default protect (full history; in-sample for the run unless causal Base is on),
  // before the gate and the pairs that passed it (any range) — closes inside the run
  // every engine pair's Base statistic, its gate result and its qualified ranges (the dump's basePairs: the
  // survival per range and the filter's quality per window — a range's survivors are the pairs whose tags hold it)
  // (the stored Base runs are slim — no trades — so Base is reported as counts, not per hour)
  // (with gates.baseWindows.report set, each passing pair also carries `rules`: per report rule, its ranges and targets
  // that pass the rule too — a dump-only field the eval readers use, scripts/eval-base-rules.mjs)
  const basePairs = sessionBasePairRows(
    [...(rt.pipeline?.s1 ?? []), ...(rt.baseSignalExitRows ?? [])],
    rt.wf.basePassedRanges ?? rt.basePairTags ?? {},
    rt.settings.grid?.baseTargets !== false,
    rt.wf.exitBasePassed,
    rt.wf.basePassedTrailingOnlyCells,
  ).map((row) => ({ ...row, builtTags: [...(rt.basePairTags?.[row.pair] ?? [])] }));
  {
    funnel.counts = {
      basePairs: basePairs.length,
      basePassed: basePairs.filter((x) => x.passed).length,
      poolConfigs: evalStats.configs,
      seatedConfigs: evalStats.passed + evalStats.signalSeated,
      seatedSignalUnits: evalStats.signalActive,
      seatedSignalUnitsRun: evalStats.signalUnitsRun,
      causalBase: !!rt.wf.causalBase,
    };
  }
  // enabled / disabled overviews: walk-forward variants on these final tapes (CTS_CORE_VARIANTS=0 skips them)
  const variants = process.env.CTS_CORE_VARIANTS === "0" ? null : await runVariants(rt, sim);
  // the live sizing replay's lanes: every executed config's stop distance (its protect) and selection score at the
  // run start (the top-config ranking)
  const cfgInfo = {};
  {
    const byId = new Map(rt.tapes.map((t) => [t.id, t]));
    for (const x of [...sim.trades, ...(sim.openAtEnd ?? [])]) {
      if (cfgInfo[x.cfg]) continue;
      const tp = byId.get(x.cfg);
      if (tp)
        cfgInfo[x.cfg] = [
          +(tp.protect?.sl ?? 0).toFixed(5),
          +selectionScoreAt(tp, startT, rt.wf).toFixed(4),
        ];
    }
  }
  const selected = rt.paper.selected ?? [];
  const realSignal = selected.filter((id) => isSignalInd(String(id).split("|")[1] ?? "")).length;
  const selectionSnapshot = (ids, t) => {
    const signalConfigs = ids.filter((id) => isSignalInd(String(id).split("|")[1] ?? "")).length;
    return {
      t: Number.isFinite(t) ? t : null,
      ids: [...ids],
      configs: ids.length,
      engineConfigs: ids.length - signalConfigs,
      signalConfigs,
    };
  };
  const firstStep = sim.steps?.[0];
  // StepLog.real is the actual walk-forward engine selection, separate from Signal activation and the later paper book.
  const realFirstStep = firstStep ? selectionSnapshot(firstStep.real ?? [], firstStep.t) : null;
  const paperSelectionAfterCompute = {
    ...selectionSnapshot(selected, rt.lastUniverse?.nowT),
    capturedAt: new Date().toISOString(),
    compute: rt.status.paperCompute ?? null,
    phase: "paper-current-after-compute",
    complete: paperOk,
  };
  const obj = (m) =>
    Object.fromEntries(
      [...m.entries()].map(([k, c]) => [k, { ...c, pf: profitFactor(c.gp, c.gl) }]),
    );
  const s = rt.settings;
  const result = {
    at: new Date().toISOString(),
    runSeconds: Math.round((Date.now() - t0) / 1000),
    symbols: rt.status.symbols,
    // the dump's format: 2 = signals bucketed apart, seat evaluation per range with PF medians, open positions at the
    // end, Real split, the live caps and the book settings
    v: 2,
    qualification: { ...SESSION_QUALIFICATION },
    executionReturns: { ...SESSION_EXECUTION_RETURNS },
    settings: {
      // Credentials stay in the connection store; private reference execution rows are redacted if present.
      // Full grids and normalized lanes preserve exact frozen replay controls.
      ...sessionSettingsEvidence(s, rt.wf),
      provenance: {
        settingsAt: rt.status.settingsAt ?? null,
        evaluationFromT: evaluationFromT ?? null,
        indicatorStartT: rt.lastUniverse?.indicatorStartT ?? rt.lastUniverse?.startT ?? null,
        tradeStartT: startT,
        tradeEndT: endT,
        causalBase: !!rt.wf.causalBase,
        selectionHours: Math.max(rt.wf.preH, rt.wf.longH),
        replayPreloadAll: rt.replayPreloadAll,
      },
      symbolsAsked: symbols,
      // the report book's settings (a --replay / --render uses them unless the flags say otherwise)
      book: { balance: balance0, sizing, notional, leverage },
      live: {
        liveLastN: s.live?.liveLastN ?? 0,
        liveGroupLastN: s.live?.liveGroupLastN ?? 0,
        liveMinPf: s.live?.liveMinPf ?? null,
        replaySinceT: liveSinceT,
        maxPositionX: s.live?.maxPositionX ?? null,
        maxExposureX: s.live?.maxExposureX ?? null,
        maxRiskPct: s.live?.maxRiskPct ?? null,
        maxPositions: s.live?.maxPositions ?? null,
        // the rest of the live sizing (the sizing replay's reference)
        exposureScaler: s.live?.exposureScaler ?? null,
        maxBackstopLossPct: s.live?.maxBackstopLossPct ?? null,
        maxNotionalUsd: s.live?.maxNotionalUsd ?? null,
        notionalUsd: s.live?.notionalUsd ?? null,
        ratio: s.live?.ratio ?? null,
        top: s.live?.top ?? null,
        rebalancePct: s.live?.rebalancePct ?? null,
        minStopPct: s.live?.minStopPct ?? null,
        sizingMode: s.sizing?.mode ?? null,
      },
      preH,
      runH,
      evaluationFromT: evaluationFromT ?? null,
      replaySelectionHours,
      replayPreloadAll: rt.replayPreloadAll,
      replayMinGreen,
      marketDataSource: feedFile
        ? "offline-cached-feed"
        : recordFile
          ? "recorded-public-bingx"
          : "public-bingx",
      marketDataDetails: store.source
        ? structuredClone(store.source)
        : feedFile
          ? null
          : { provider: "BingX", market: "swap", timeframe: "1m" },
      tactics: tacticsMode,
      tacticsSet: s.tactics,
      signals: s.signals.enabled,
      desk: deskFile ?? null,
      deskWhy: desk?.why ?? null,
      allOn: flag("all-on"),
      wfPatch: {
        ...wfExtra,
        ...(replaySelectionHours !== null ? { replaySelectionHours } : {}),
        ...(replayMinGreen !== null ? { replayMinGreen } : {}),
      },
      wf: {
        ...Object.fromEntries(
          [
            "preH",
            "simH",
            "longH",
            "stepH",
            "causalBase",
            "portfolio",
            "lastN",
            "lastNMinPf",
            "validLastN",
            "signalValidLastN",
            "maxPerSymbol",
            "maxPerSide",
            "maxOpen",
            "maxPositions",
            "signalMaxPositions",
            "signalMaxOpen",
            "guardPct",
            "coord",
            "mode",
            "familySeats",
            "laneSeats",
            "symGate",
          ].map((k) => [k, rt.wf[k] ?? null]),
        ),
        // per-range seat and entry options (--wf '{"rangeOpts":{…}}', as sanitized), dumped only when set
        ...(rt.wf.rangeOpts ? { rangeOpts: rt.wf.rangeOpts } : {}),
      },
      gates: s.gates,
      exitStrategy: s.exitStrategy,
      toggles: s.toggles,
      block: s.block,
      dca: s.dca,
      lanes: s.tfs,
      cost: s.cost,
      focus: s.focus.length,
      disabledKinds: s.disabledKinds,
      ranges: {
        lowRange: s.grid.lowRange?.enabled === true && s.grid.lowRange?.coordination === "independent",
        micro: !!s.grid.micro,
        minimal: !!s.grid.minimal,
        short: !!s.grid.short,
        general: !!s.grid.general,
        long: !!s.grid.long,
        minimalPlus: s.grid.minimalPlus?.enabled === true,
      },
      // Minimal plus builds only its stored cells: on with none builds nothing (the report states why)
      minimalPlusCells: s.grid.minimalPlus?.cells?.length ?? 0,
      signalSettings: {
        lanes: s.signals.lanes,
        baseGate: s.signals.baseGate !== false,
        minSl: s.signals.minSl,
        minTrail: s.signals.minTrail,
        hist: {
          enabled: s.signals.hist.enabled,
          minN: s.signals.hist.minN,
          lookbackH: s.signals.hist.lookbackH,
          quantiles: s.signals.hist.quantiles,
          trailOfTp: s.signals.hist.trailOfTp,
          slOfTp: s.signals.hist.slOfTp,
        },
        maxPositions: s.signals.maxPositions,
        maxOpen: s.signals.maxOpen,
        perSymbol: s.signals.perSymbol,
        sourcesOff: Object.entries(s.signals.sources ?? {})
          .filter(([, v]) => v === false)
          .map(([k]) => k),
      },
    },
    window: { startT, endT },
    signalProgress: flag("signal-progress")
      ? captureSignalProgress(rt, sim, startT, endT)
      : undefined,
    funnel,
    basePairs,
    // the validation checks of every step (--wf '{"recordValidation":true}'): per hour, the configs that reached the check
    validation: (sim.steps ?? [])
      .filter((x) => x.checks)
      .map((x) => ({ t: x.t, real: x.real, checks: x.checks })),
    validationSummary: (sim.steps ?? []).map((x) => ({
      t: x.t, summary: x.validationSummary ?? null, processedValidation: x.processedValidation,
    })),
    // The modeled owned-stage result is a different cohort from raw tape-history checks above.
    // Keep its aggregate here; full per-set/checkpoint rows are streamed below as separate sidecars.
    processedStageProgress: processedStageEvidence ? {
      basis: processedStageEvidence.basis, at: processedStageEvidence.at,
      coverageScope: processedStageEvidence.coverageScope,
      warmup: sim.processedWarmup ?? null,
      ...(sim.processedStages?.forwardStageFromT !== undefined && { forwardStageFromT: sim.processedStages.forwardStageFromT }),
      ...(sim.processedWarmupActivity && { warmupActivity: sim.processedWarmupActivity }),
      reportDetail: sim.processedStageSummary ? "summary-only" : "full-result-aggregate",
      seededFromCandidates: processedStageEvidence.seededFromCandidates,
      ...(processedStageEvidence.base && { base: processedStageEvidence.base }),
      validation: processedStageEvidence.validation, real: processedStageEvidence.real,
      ...(processedStageEvidence.exec && { exec: processedStageEvidence.exec }),
      ...(processedStageEvidence.finalShort20 && { finalShort20: processedStageEvidence.finalShort20 }),
      ...(processedStageEvidence.lanes && { lanes: processedStageEvidence.lanes }),
      ...(processedStageEvidence.windowGrid && { windowGrid: processedStageEvidence.windowGrid }),
    } : null,
    // Keep the exact owned ledger behind the published aggregate. Summary-only
    // runs remain compact; full runs stream the per-set results and checkpoint
    // rows into bounded, checksummed array sidecars instead of a giant JSON field.
    ...(!sim.processedStageSummary && processedStageEvidence?.snapshot ? {
      processedStageDetail: "full-checkpoint",
      processedStageSnapshot: {
        version: processedStageEvidence.snapshot.version,
        basis: processedStageEvidence.snapshot.basis,
        capacity: processedStageEvidence.snapshot.capacity,
        clock: processedStageEvidence.snapshot.clock,
        seenAtClock: processedStageEvidence.snapshot.seenAtClock,
      },
      processedStageSets: processedStageEvidence.sets,
      processedStageContextChecks: processedStageEvidence.contextChecks,
      processedStageSnapshotSets: processedStageEvidence.snapshot.sets,
      processedStageOpen: processedStageEvidence.snapshot.open,
    } : {}),
    // every step per range: tapes, configs validated, candidates, orders taken (the continuity of each range)
    stepsByRange: (sim.steps ?? []).map((x) => ({ t: x.t, byRange: x.byRange ?? null })),
    // the tape trades of every config that was validated at a step or executed (measurement: the lookback and the
    // executor are checked against them; the report's stage check reads the executed configs'). An eval's --dump-only run
    // reads none of them: 0.5–6 M rows (0.2–0.8 GB of heap in the dump phase) left out unless --tape-trades
    tapeTradesScope: flag("tape-trades-all") ? "all-built-configs" : "ever-seated-or-executed",
    tapeTrades: (() => {
      if (flag("dump-only") && !flag("tape-trades") && !flag("tape-trades-all")) return [];
      const want = new Set([
        ...(sim.trades ?? []).map((x) => x.cfg),
        ...(sim.steps ?? []).flatMap((x) => x.real ?? []),
      ]);
      return (rt.tapes ?? [])
        .filter((tp) => flag("tape-trades-all") || want.has(tp.id))
        .map((tp) => {
          function* rows() {
            for (let i = 0; i < tp.n; i++)
              yield [tp.syms[tp.symI[i]], tp.side[i], tp.entryT[i], tp.exitT[i], tp.r[i]];
          }
          // A dump streams the original typed columns instead of retaining millions
          // of boxed row arrays while its runtime is still being disposed.
          return { id: tp.id, kind: tp.kind, protect: tp.protect,
            fromT: tp.fromT ?? null, heldOnly: tp.heldOnly === true, symbols: [...new Set(tp.syms)],
            trades: arg("dump") ? rows() : Array.from(rows()) };
        });
    })(),
    variants,
    cfgInfo,
    trades: [...sim.trades].sort((a, b) => a.exitT - b.exitT),
    openEnd,
    openEndRule: exact
      ? "exact: the orders the engine executed in the run and still open at its end (every gate, cap and Block volume applied), marked to market at the last close"
      : "upper bound: tape-level positions still open at the last bar (normal / trailing tapes), entered in the run, of the configs the run executed; the sim's Real gates / caps are not re-applied; one unit of volume",
    closes,
    presets: rt.db.kvGet("presetSims")?.presets ?? {},
    engine: {
      computeMs: rt.status.lastComputeMs,
      baseEvaluated: rt.status.baseEvaluated,
      basePassed: rt.status.basePassed,
      baseBuilt: rt.status.baseBuilt ?? 0,
      baseHistory: rt.status.baseHistory ?? [],
      baseByRange: rt.status.baseByRange ?? [],
      baseTrailingOnlyByRange: rt.status.baseTrailingOnlyByRange ?? [],
      baseGates: rt.status.baseGates ?? [],
      baseWhy: rt.status.baseWhy ?? [],
      mainPairs: rt.status.mainPairs,
      tapes: rt.tapes.length,
      // Legacy fields remain the current paper snapshot; they never describe initial simulation seats.
      real: selected.length,
      realPhase: "paper-current-after-compute",
      realFirstStep,
      paperSelectionAfterCompute,
      configEvalPhase: {
        phase: "run-start",
        t: startT,
        evaluated: evalStats.evaluated,
        passed: evalStats.passed,
      },
      realSignal,
      realEngine: selected.length - realSignal,
      signals: rt.status.signals ?? null,
      signalFunnel: sim.signalFunnel ?? null,
      signalSteps: sim.signalSteps ?? [],
      independentExit: rt.status.exitStrategies ?? null,
      // expose the separate post-Base paper-entry gate; the historical walk-forward trades above are a different stage
      liveValidation: rt.status.liveValidation ?? null,
      paperSkips: rt.status.paperSkips ?? null,
      rssMaxMb: Math.round(rssMax / 1e6),
      computes: rt.status.computes,
      universe: [...uni],
      skips: sim.skips,
      // per range of the candidate ("sig" = signals, "" = Wide): why a range's seated configs did not execute
      skipsByRange: sim.skipsByRange ?? null,
      skipPf: sim.skipPf ?? null,
      mem: rt.status.mem ?? null,
      // the event loop over the run and each compute phase's longest slice (latency: the live tick runs between them)
      loop: rt.status.loop ?? null,
      phases: rt.status.phases ?? null,
      stalls: rt.status.stalls ?? [],
      coverage: await coverageOf(rt, s),
    },
    tapeAgg: {
      gateN,
      rangeCells: obj(cells),
      heat: [...heat.values()],
      heatInd: [...heatInd.values()],
      rangeByType: obj(byRange),
      rangeByTypeEval: obj(byRangeEval),
      rangeByKindEval: obj(byKindEval),
      evalStats,
      v: 2,
      evalRule: {
        windowBasis: evalGates.positionWindows ? "positions" : "legacy-time",
        positionWindows: evalGates.positionWindows ?? null,
        legacyWindowControlsInactive: !!evalGates.positionWindows,
        minPf: evalGates.minPf,
        rangeMinPf: evalGates.rangeMinPf ?? {},
        minTrades: evalGates.minTrades,
        ddtMaxH,
        maxDdtH: evalGates.maxDdtH,
        preH: selH,
        maxDdr: evalGates.maxDdr ?? 0,
        minGreen: evalGates.minGreen ?? 0.5,
        validLastN: rt.wf.validLastN ?? 0,
        lastN: rt.wf.lastN ?? 0,
        rangeGate: rt.wf.rangeGate ?? null,
      },
      evalFails,
      // per range × type: the configs of Base-passed pairs and their first failing Real gate (PF median of those evaluated)
      evalAfterBase: Object.fromEntries(
        Object.entries(evalAfterBase).map(([k, v]) => {
          const xs = v.pfs.sort((a, b) => a - b);
          const ok = v.okPfs.sort((a, b) => a - b);
          const { pfs: _p, okPfs: _o, ...rest } = v;
          return [
            k,
            {
              ...rest,
              pfMedian: xs.length ? +xs[xs.length >> 1].toFixed(3) : null,
              pfPassedMedian: ok.length ? +ok[ok.length >> 1].toFixed(3) : null,
              pfPassedMean: ok.length
                ? +(ok.reduce((a, b) => a + b, 0) / ok.length).toFixed(3)
                : null,
              pfPassedSum: ok.reduce((a, b) => a + b, 0),
              pfPassedPooled: v.okGl > 0 ? +(v.okGp / v.okGl).toFixed(3) : null,
            },
          ];
        }),
      ),
      rangeByKind: obj(byKind),
      indications: obj(byInd),
      rangeGate: obj(gate),
    },
  };
  if (arg("frozen-block-study")) {
    const { captureFrozenBlockArms } = await import("./lib/block-comparison.mjs");
    await captureFrozenBlockArms(
      rt,
      sim,
      result,
      arg("frozen-block-study"),
      arg("study-fold"),
      coverageOf,
    );
  }
  return result;
  } finally {
    clearInterval(rssT);
    rt.dispose();
    const { closePool } = await import("../src/core/server/pool.server.ts");
    try { await closePool(); }
    finally { rt.db.db.close(); }
  }
}

// --replay raw.json / --render raw.json: rebuild every output from a dump, without running the engine again
const replay = arg("replay") ?? arg("render");
const raw = replay
  ? await readSessionDump(replay, {
      loadTapeTrades: false,
      loadValidation: false,
      loadSignalProgress: false,
      verifyUnloaded: ["validation", "signalProgress"],
    })
  : await runEngine();
// Older session dumps counted only pipeline S1 in the coverage total, even though Signal Exit's
// dedicated Base pass is recorded separately. Recover that count when there are no engine pairs
// (so none of the Exit Base rows can already be present in S1).
if (replay) {
  // Archived native reports used the ordinary protection tag for Exit heat cells.
  // Repair only their display range; never change their counts, returns or tape identities.
  const corrected = raw.tapeAgg?.heat?.filter(c => c.kind === "exit" && c.range !== "Exit") ?? [];
  for (const cell of corrected) cell.range = "Exit";
  if (corrected.length) raw.tapeAgg.exitHeatRangeCorrections = corrected.length;
  const cov = raw.engine?.coverage;
  const exit = raw.engine?.independentExit;
  if (cov && Array.isArray(cov.kindsAll) && (cov.signalCombos ?? 0) > 0 && !cov.kindsAll.includes("signal"))
    cov.kindsAll.push("signal");
  if (cov && exit && cov.exitBaseEvaluated === undefined && cov.engineCombos === 0) {
    const additional = Math.min(cov.exitCombos ?? 0, exit.baseEvaluated ?? 0);
    cov.evaluated = (cov.evaluated ?? 0) + additional;
    cov.exitBaseEvaluated = additional;
    cov.exitBaseInS1 = 0;
    cov.exitBaseAdditional = additional;
  }
}
let tapeSourceFile = replay;
if (arg("frozen-session")) {
  const { validateFrozenSessionResult } = await import("./lib/session-study.mjs");
  await validateFrozenSessionResult(raw, arg("frozen-session"));
}
// the runtime, its tapes and the feed are collected before the dump is serialized (with --expose-gc; the eval runners'
// children run without it): unreachable only once runEngine has returned (its closures held them while it ran; a
// collection inside it kept them all)
if (!replay) globalThis.gc?.();
// a replay sizes the book as the dumped run did, unless the flags say otherwise (dumps before v2 carry no book
// settings: pass --balance / --pct / --leverage as the original run had them)
if (replay && raw.settings.book) {
  const b = raw.settings.book;
  if (arg("balance") === undefined) balance0 = b.balance;
  if (arg("notional") === undefined) notional = b.notional;
  if (arg("sizing") === undefined && arg("pct") === undefined) sizing = b.sizing;
  if (arg("leverage") === undefined) leverage = b.leverage;
}
if (replay && arg("frozen-session")) {
  const { readSessionStudy, validateFrozenSessionBook } = await import("./lib/session-study.mjs");
  validateFrozenSessionBook({ balance: balance0, sizing, notional, leverage }, readSessionStudy(arg("frozen-session")).protocol.account);
}
if (arg("dump")) {
  mkdirSync(dirname(arg("dump")), { recursive: true });
  const output = { ...raw };
  delete output.tapeTradesSidecar;
  delete output.validationSidecar;
  delete output.arraySidecars;
  delete output.signalProgressSidecars;
  const stored = await writeSessionDump(arg("dump"), output, {
    compressSidecars: flag("compress-dump-sidecars"),
    arrayFields: ["trades", "processedStageSets", "processedStageContextChecks", "processedStageSnapshotSets", "processedStageOpen"],
    ...(raw.tapeTradesSidecar ? { tapeTrades: iterateSessionTapeTrades(tapeSourceFile) } : {}),
    ...(raw.validationSidecar ? { validation: iterateSessionValidation(tapeSourceFile) } : {}),
    ...(raw.signalProgressSidecars ? { signalProgress: Object.fromEntries(
      Object.keys(raw.signalProgressSidecars).map((field) => [field, iterateSessionArray(tapeSourceFile, `signalProgress.${field}`)]),
    ) } : {}),
  });
  raw.tapeTrades = [];
  raw.validation = [];
  raw.tapeTradesSidecar = stored.tapeTradesSidecar;
  raw.validationSidecar = stored.validationSidecar;
  if (stored.signalProgressSidecars) {
    raw.signalProgress = { ...raw.signalProgress, configs: [], requestedConfigs: [] };
    raw.signalProgressSidecars = stored.signalProgressSidecars;
  }
  tapeSourceFile = arg("dump");
  // --dump-only: the raw session is the product (the evaluation runs read the trades and stop); no report is rendered
  if (flag("dump-only")) process.exit(0);
}

// ── 2. the book: sizing, minute equity, hours ─────────────────────────────────────────────────────────────────
const { preH, runH, tactics: tacticsMode } = raw.settings;
const signalsOn = sessionSignalsEnabled(raw.settings);
const symbols = raw.symbols.length;
const trades = raw.trades;
const startT = raw.window.startT;
const endT = raw.window.endT;
const cost = raw.settings.cost;
const minActive = raw.settings.block?.minActiveLevel ?? 2;
const blockActiveOn = !!raw.settings.toggles?.blockActive;
// the live caps the report book applies when it sizes entries (as live sizes them): every position (symbol × side)
// at most maxPositionX × realized balance notional, the gross (long and short both counted) at most maxExposureX × balance.
// From the dump (settings.live, v2), else the dumped run's desk file, else uncapped balance-volume defaults; flags override;
// --caps off sizes without them
const capsOn = arg("caps", "on") !== "off";
let liveCaps = raw.settings.live ?? null;
let capsSource = liveCaps ? "dump (settings.live)" : null;
if (!liveCaps && raw.settings.desk) {
  try {
    liveCaps = JSON.parse(readFileSync(raw.settings.desk, "utf8")).settings?.live ?? null;
    if (liveCaps) capsSource = `desk file ${raw.settings.desk.split("/").pop()}`;
  } catch {
    // the desk file is gone: the defaults below
  }
}
const capNum = (k, flagK, d) => {
  if (arg(flagK) !== undefined) return Number(arg(flagK));
  const v = Number(liveCaps?.[k]);
  return Number.isFinite(v) && liveCaps?.[k] !== null ? v : d;
};
// a source without either cap set: x01's
const capsSet = (c) => Number(c?.maxPositionX) > 0 || Number(c?.maxExposureX) > 0;
if (!capsSet(liveCaps)) {
  capsSource = `balance-volume defaults (${liveCaps ? "no balance caps in the settings" : "not in the dump"})`;
  liveCaps = null;
}
const caps = {
  on: capsOn,
  maxPositionX: capsOn ? capNum("maxPositionX", "max-position-x", 0) : 0,
  maxExposureX: capsOn ? capNum("maxExposureX", "max-exposure-x", 0) : 0,
  source: !capsOn
    ? "off (--caps off)"
    : arg("max-position-x") !== undefined || arg("max-exposure-x") !== undefined
      ? "flags"
      : (capsSource ?? "balance-volume defaults (not in the dump)"),
};
// open orders at the end (dumps v2; an upper bound, see openEndRule): sized like entries, they hold cap room and
// are marked to market to the end
const openEnd = (raw.openEnd ?? []).filter((o) => o.entryT >= startT && o.entryT <= endT);
const openEndRecorded = Array.isArray(raw.openEnd);
/**
 * Size the book causally with the live caps: in time order (exits before entries at one instant), the entries of
 * one instant are sized together from the realized balance: unit = pct × balance (or the fixed notional), wanted
 * notional = unit × volume. Per position (symbol × side) the instant's entries share the room the position cap
 * leaves (each scaled by the same factor, as live scales a position's lanes), then the gross cap scales every entry
 * of the instant by one factor (as live scales every target). An entry left with no room gets 0 ("capped"); caps 0
 * = off. Ties are never broken by exit time (that would be look-ahead).
 */
function sizeCapped(closed, open, o) {
  const ev = [];
  closed.forEach((x, i) => {
    ev.push([x.entryT, 1, 0, i]);
    ev.push([x.exitT, 0, 0, i]);
  });
  open.forEach((x, i) => ev.push([x.entryT, 1, 1, i]));
  ev.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2] || a[3] - b[3]);
  const units = new Map();
  const rawUnits = new Map(),
    rawNotionals = new Map();
  const uc = new Float64Array(closed.length);
  const nc = new Float64Array(closed.length);
  const posN = new Map();
  let gross = 0;
  let pnl = 0;
  const st = {
    capped: 0,
    scaled: 0,
    cappedOpen: 0,
    scaledOpen: 0,
    byPosition: 0,
    byExposure: 0,
    byMargin: 0,
    wantMax: 0,
    gotMax: 0,
    roundoffZeroed: 0,
    roundoffRawNotionalUsd: 0,
  };
  const pkOf = (x) => `${x.sym}|${x.side > 0 ? 1 : -1}`;
  for (let j = 0; j < ev.length;) {
    const [t, kind] = ev[j];
    if (kind === 0) {
      const i = ev[j][3];
      const x = closed[i];
      pnl += x.r * uc[i];
      posN.set(pkOf(x), (posN.get(pkOf(x)) ?? 0) - nc[i]);
      gross -= nc[i];
      j++;
      continue;
    }
    // the entries of this instant
    const batch = [];
    while (j < ev.length && ev[j][0] === t && ev[j][1] === 1) batch.push(ev[j++]);
    const eq = o.balance + pnl;
    const u = o.sizing.mode === "fixed" ? o.fixedNotional : Math.max(0, o.sizing.pct * eq);
    const items = batch.map(([, , isOpen, i]) => {
      const x = isOpen ? open[i] : closed[i];
      return { x, isOpen, i, pk: pkOf(x), want: u * (x.vol ?? 1), got: 0, pos: false, exp: false, margin: false };
    });
    // per position: the instant's entries share the room the position cap leaves
    const wantPos = new Map();
    for (const it of items) wantPos.set(it.pk, (wantPos.get(it.pk) ?? 0) + it.want);
    const fPos = new Map();
    for (const [pk, w] of wantPos) {
      const room =
        o.posX > 0 ? Math.max(0, o.posX * Math.max(0, eq) - (posN.get(pk) ?? 0)) : Infinity;
      fPos.set(pk, w > 0 ? Math.min(1, room / w) : 1);
    }
    let sum = 0;
    for (const it of items) {
      const f = fPos.get(it.pk);
      it.got = it.want * f;
      it.pos = f < 1 - 1e-9;
      sum += it.got;
    }
    // the gross cap: every entry of the instant by one factor
    const roomG = o.expX > 0 ? Math.max(0, o.expX * Math.max(0, eq) - gross) : Infinity;
    const fG = sum > roomG ? roomG / sum : 1;
    // free margin (as the exchange): the open notional / leverage may not exceed the realized equity minus the floor;
    // the instant's entries share what is left by one factor, an entry with no room gets 0
    const roomM = o.margin
      ? Math.max(0, (Math.max(0, eq) - (o.marginFloor ?? 0)) * o.leverage - gross)
      : Infinity;
    const fM = sum * fG > roomM ? roomM / (sum * fG) : 1;
    for (const it of items) {
      if (fG < 1) {
        it.got *= fG;
        it.exp = true;
      }
      if (fM < 1) {
        it.got *= fM;
        it.margin = true;
      }
      const normalized = normalizedBookNotional(it.got);
      if (normalized.notional === null)
        throw new Error("Invalid simulated allocation notional; ownership is unknown");
      rawNotionals.set(orderKey(it.x), normalized.raw);
      rawUnits.set(orderKey(it.x), it.want > 0 ? (u * normalized.raw) / it.want : 0);
      if (normalized.roundoffZeroed) {
        st.roundoffZeroed++;
        st.roundoffRawNotionalUsd += normalized.raw;
      }
      it.got = normalized.notional;
      const scale = it.want > 0 ? it.got / it.want : 0;
      if (it.want > 0 && scale < 1 - 1e-9) {
        const k =
          it.got <= 1e-12
            ? it.isOpen
              ? "cappedOpen"
              : "capped"
            : it.isOpen
              ? "scaledOpen"
              : "scaled";
        st[k]++;
        if (it.pos) st.byPosition++;
        if (it.exp) st.byExposure++;
        if (it.margin) st.byMargin++;
      }
      st.wantMax = Math.max(st.wantMax, it.want);
      st.gotMax = Math.max(st.gotMax, it.got);
      units.set(orderKey(it.x), u * scale);
      if (!it.isOpen) {
        uc[it.i] = u * scale;
        nc[it.i] = it.got;
      }
      posN.set(it.pk, (posN.get(it.pk) ?? 0) + it.got);
      gross += it.got;
    }
  }
  return { units, rawUnits, rawNotionals, realized: o.balance + pnl, pnl, ...st };
}
const sizeOpt = { balance: balance0, sizing, fixedNotional: notional };
// free margin is on by default (operator, 17 Nov): an order opens only with the margin the equity can carry.
// --margin off reproduces the book without it; --min-free-margin keeps a floor of the equity free.
const marginRule = arg("margin", "on") !== "off";
const marginFloor = Number(arg("min-free-margin", 0));
const sized = sizeCapped(trades, openEnd, {
  ...sizeOpt,
  posX: caps.maxPositionX,
  expX: caps.maxExposureX,
  margin: marginRule,
  marginFloor,
  leverage,
});
const sizedU = sizeCapped(trades, openEnd, { ...sizeOpt, posX: 0, expX: 0 });
// the engine's own sizer (no caps) — the uncapped book must match it
const sizedRef = sizeBook(trades, [], sizeOpt);
const unit = (x) => sessionUnitNotional(x, sized.units, orderKey);
const unitU = (x) => sessionUnitNotional(x, sizedU.units, orderKey);
const units = trades.map(unit);
const pnl = (x) => sessionCashPnl(x, sized.units, orderKey);
const ownedReturns = (xs, allocations = sized.units) =>
  sessionOwnedReturns(xs, allocations, orderKey);

// minute closes per symbol (for mark-to-market). Candle t = its OPEN time: the price at minute t is the close of
// the candle that opened at t − 1 min.
const closeAt = new Map();
for (const [sym, cs] of Object.entries(raw.closes)) closeAt.set(sym, new Map(cs));
// per symbol: the minute bars as sorted parallel arrays (open time, close), for a forward-filled mark at any minute
const closeSeq = new Map();
for (const [sym, m] of closeAt) {
  const ts = [...m.keys()].sort((a, b) => a - b);
  closeSeq.set(sym, { ts, vs: ts.map((t) => m.get(t)) });
}
/**
 * The mark for a symbol at minute t: the close of its last bar that has CLOSED by t (a bar keyed by its open time
 * t - 1m closes at t, so nothing later is read — no look-ahead), carried forward over any gap.
 *
 * The lookup used to give up after five minutes and return nothing. A thin symbol with a quiet stretch then dropped
 * its open positions out of the equity for those minutes — their mark-to-market counted as 0, which pulls the curve
 * toward the entry price and misstates both the equity and the drawdown — and the run failed its own check "minute
 * marks without a price". A position is only unmarkable before its symbol's first bar.
 */
const px = (sym, t) => {
  const s = closeSeq.get(sym);
  const known = t - M;
  if (!s || !s.ts.length || s.ts[0] > known) return null;
  let lo = 0;
  let hi = s.ts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (s.ts[mid] <= known) lo = mid;
    else hi = mid - 1;
  }
  return s.vs[lo];
};

// trades by entry (for the open set) and the episodes (positions = symbol × direction, overlapping orders merge)
const byEntry = [...trades].sort((a, b) => a.entryT - b.entryT);
// every order of the book: the positions still open at the end carry on (exit = never). Built from the closed orders
// alone, a position whose last order was still open got counted closed while the hour-end count held it open
// (22:00: 21 opened, 5 closed, 20 open)
const episodes = positionEpisodes(trades, openEnd);
// hour index of an instant as the hour-end marks see it: (startT + iH, startT + (i + 1)H], the start in hour 0
const hourIdxOf = (t) => Math.max(0, Math.ceil((t - startT) / H) - 1);
// hour bucket of a close: (h, h + H] — an exit at 10:00 belongs to 09:00
const hourOfExit = (t) => startT + Math.floor((t - 1 - startT) / H) * H;
const hourOfEntry = (t) => startT + Math.floor((t - startT) / H) * H;

// every order the equity carries: the closed orders, and the positions still open at the end (exit = never)
const inBook = [
  ...trades,
  ...openEnd.map((o) => ({ ...o, exitT: Infinity, openAtEnd: true })),
].sort((a, b) => a.entryT - b.entryT);
const fundedInBook = inBook.filter(x => sessionAllocation(x, sized.units, orderKey) === "funded");
const fundedOpenEnd = openEnd.filter(x => sessionAllocation(x, sized.units, orderKey) === "funded");
const fundedClosed = trades.filter(x => sessionAllocation(x, sized.units, orderKey) === "funded");
const fundedCounts = positionOrderCounts(fundedClosed, fundedOpenEnd);
const fundedLedger = positionOrderLedger(fundedClosed, fundedOpenEnd, startT, endT, H);
const entryInHour = (x, h, hEnd) => x.entryT >= h && (x.entryT < hEnd || (hEnd === endT && x.entryT === endT));
// Allocations are complete and immutable here. Retain each order and the exact
// sum order; cache only repeated key/unit/volume and last-closed price lookups.
const minuteBook = createMinuteBookCache(inBook, {
  keyOf: orderKey,
  unitOf: (x, key) => sessionUnitNotional(x, sized.units, () => key),
  priceOf: px,
});
// minute-by-minute equity: realized (closed by t) + open orders marked to market at t
let realized = 0;
let peak = balance0;
let maxDd = 0;
let maxDdPct = 0;
let peakT = startT;
let eqDdtMax = 0;
const hours = [];
const curve = [{ t: startT, bal: balance0, eq: balance0, ddPct: 0, margin: 0, oo: 0, op: 0 }];
let ti = 0;
let ei = 0;
let open = [];
let mtmMissing = 0;
let ruinT = null;
// feasibility: the margin of the open orders above the equity (the leverage cannot carry the book)
const marginOver = { minutes: 0, firstT: null, maxRatio: 0 };
let eqLast = balance0;
for (let h = startT; h < endT; h += H) {
  const hEnd = Math.min(h + H, endT);
  const hh = {
    t: h,
    // the last hour ends at endT (≈ now) and may cover only part of an hour: marked partial, and kept out of the
    // "hours positive" count
    minutes: Math.round((hEnd - h) / M),
    partial: hEnd - h < H,
    marginMax: 0,
    eqMin: Infinity,
    eqMax: -Infinity,
    ddMaxPct: 0,
    eqEnd: 0,
    openEnd: 0,
    openPosEnd: 0,
  };
  // minutes (h, hEnd]: the equity at the hour's end includes every close up to and including hEnd
  for (let t = Math.min(h + M, hEnd); t <= hEnd; t += M) {
    while (ti < trades.length && trades[ti].exitT <= t) realized += pnl(trades[ti++]);
    while (ei < inBook.length && inBook[ei].entryT <= t) open.push(inBook[ei++]);
    open = open.filter((x) => x.exitT > t);
    let mtm = 0;
    let margin = 0;
    const posKeys = new Set();
    let oaeN = 0;
    let oaeMtm = 0;
    const oaePos = new Set();
    for (const x of open) {
      const cached = minuteBook.order(x);
      const p = minuteBook.price(x.sym, t);
      // vol = volume units held (DCA legs × Block multiple); r and the margin scale with it
      const vol = cached.volume;
      const d = p !== null ? ((x.side * (p - x.entry)) / x.entry - cost) * cached.unit * vol : 0;
      if (p !== null) mtm += d;
      else mtmMissing++;
      margin += (cached.unit * vol) / leverage;
      posKeys.add(cached.positionKey);
      if (x.openAtEnd) {
        oaeN++;
        oaeMtm += d;
        oaePos.add(cached.positionKey);
      }
    }
    const eq = balance0 + realized + mtm;
    eqLast = eq;
    if (eq <= 0 && ruinT === null) ruinT = t;
    if (margin > eq) {
      marginOver.minutes++;
      marginOver.firstT ??= t;
    }
    if (eq > 0) marginOver.maxRatio = Math.max(marginOver.maxRatio, margin / eq);
    else if (margin > 0) marginOver.maxRatio = Infinity;
    // DDT: time since the equity last stood at its peak
    if (eq >= peak) {
      peak = eq;
      peakT = t;
    }
    eqDdtMax = Math.max(eqDdtMax, t - peakT);
    // dollar and percentage maxima tracked independently: a smaller $ drawdown from a lower peak can be the
    // larger % drawdown
    const ddPct = peak > 0 ? (peak - eq) / peak : 0;
    maxDd = Math.max(maxDd, peak - eq);
    maxDdPct = Math.max(maxDdPct, ddPct);
    hh.ddMaxPct = Math.max(hh.ddMaxPct, ddPct);
    hh.marginMax = Math.max(hh.marginMax, margin);
    hh.eqMin = Math.min(hh.eqMin, eq);
    hh.eqMax = Math.max(hh.eqMax, eq);
    hh.eqEnd = eq;
    hh.ddEndPct = ddPct;
    hh.marginEnd = margin;
    hh.openEnd = open.length;
    hh.openPosEnd = posKeys.size;
    // of them: the positions still open at the run end (entered by now)
    hh.openAtEnd = { orders: oaeN, positions: oaePos.size, mtm: oaeMtm };
    if ((t - startT) % (5 * M) === 0 || t === hEnd)
      curve.push({
        t,
        bal: balance0 + realized,
        eq,
        ddPct,
        margin,
        oo: open.length,
        op: posKeys.size,
      });
  }
  const closed = trades.filter((x) => x.exitT > h && x.exitT <= h + H);
  const hs = curveStats(closed, hEnd);
  hh.orders = hs.n;
  hh.virtual = hs.virtual;
  hh.fundedOrders = hs.fundedOrders;
  hh.zeroAllocatedOrders = hs.zeroAllocatedOrders;
  hh.unknownAllocations = hs.unknownAllocations;
  hh.unknownReturns = hs.unknownReturns;
  hh.unknownReturnTotals = hs.unknownReturnTotals;
  hh.ordersOpened = inBook.filter(x => entryInHour(x, h, hEnd)).length;
  hh.fundedOrdersOpened = fundedInBook.filter(x => entryInHour(x, h, hEnd)).length;
  // Reconciled funded events use the same inclusive hour-end clock as equity marks and settled closes.
  hh.fundedCounts = fundedLedger[hours.length];
  hh.openCountBasis = "native-virtual-orders";
  // Physical episode and request counts retain the native virtual book's geometry.
  hh.settledSlicePositions = closedPositions(closed);
  hh.positions = hh.fundedCounts.closedPositions;
  hh.posOpened = episodes.filter((e) => hourIdxOf(e.start) === hours.length).length;
  hh.posClosed = episodes.filter(
    (e) => e.end !== Infinity && hourIdxOf(e.end) === hours.length,
  ).length;
  for (const key of [
    "gp",
    "gl",
    "gpR",
    "glR",
    "net",
    "cashPf",
    "cashPfDiagnostic",
    "pf",
    "exactPf",
    "pfState",
    "noLoss",
    "pfBasis",
    "pfConvention",
    "wins",
    "losses",
    "wr",
  ])
    hh[key] = hs[key];
  hh.pfR = hs.pf;
  hh.ddrHour = hs.ddr;
  hh.mddHour = hs.mdd;
  // current drawdown time at the end of this hour: time since the minute equity (incl. open positions) last stood
  // at its peak. NOT the closed-trade DDT of the total, which is reported separately
  hh.ddNowH = (hEnd - peakT) / H;
  hh.maxDdPct = maxDdPct;
  hh.balance = balance0 + trades.filter((x) => x.exitT <= h + H).reduce((a, x) => a + pnl(x), 0);
  // cumulative (closed trades up to this hour's end)
  const upTo = trades.filter((x) => x.exitT <= h + H);
  const cs = curveStats(upTo, hEnd);
  hh.cumNet = cs.net;
  hh.cumGp = cs.gp;
  hh.cumGl = cs.gl;
  hh.cumPf = cs.pf;
  hh.cumExactPf = cs.exactPf;
  hh.cumPfState = cs.pfState;
  hh.cumNoLoss = cs.noLoss;
  hh.cumPfBasis = cs.pfBasis;
  hh.cumPfConvention = cs.pfConvention;
  hh.cumCashPf = cs.cashPf;
  hh.cumCashPfDiagnostic = cs.cashPfDiagnostic;
  hh.cumGpR = cs.gpR;
  hh.cumGlR = cs.glR;
  hh.cumDdr = cs.ddr;
  hh.cumDdtH = cs.ddtH;
  hh.cumOrders = cs.n;
  hh.cumVirtualOrders = upTo.length;
  hours.push(hh);
}

/**
 * Closed-trade statistics of a group in $ (each order's r × its unit): PF = gross profit ÷ gross loss, the closed
 * curve's max drawdown (from 0), DDR = max drawdown ÷ net (null when net ≤ 0), DDT = longest time from a curve peak
 * until it is regained (an unrecovered one counts to nowT), max DD % = drawdown ÷ (start balance + curve peak).
 */

/**
 * The Base pairs per range, one line: "Wide 7/133 · PF 1.38 · Short 7/68 · PF 1.41 · Micro 0/0 · Signals 10/384 · PF 1.18"
 * = passed / evaluated (eligible) pairs and the median Base gate score of the passed pairs; enabled ranges and Signals only
 * (an enabled range with no eligible pair shows 0/0). A runtime before the eligibility-aware counts gave every range
 * the overall count: flagged. (clientMain holds a copy for the page — keep both in sync.)
 */

/** What each Base gate would admit, from the same Base results (no recompute): a table for the report. */
const baseGateRows = (e) =>
  (e?.baseGates ?? []).filter((r) => r && typeof r.passedAnyRange === "number");
const baseGateMd = (e) => {
  const rows = baseGateRows(e);
  if (!rows.length) return "";
  const base = rows[0];
  return [
    ``,
    `### Base gate: what each change would admit`,
    ``,
    `From the same Base results — no recompute. The PF floor here changes the untagged / Wide fallback only; configured Micro, Minimal, Short, General and Long floors stay in force. "Pairs in a range" is what the tape stage builds from.`,
    ``,
    `The median is the runtime's Base gate PF score. A no-loss pair uses the finite score 4; that is a qualification score, not an exact PF.`,
    ``,
    `| Base gate | wide / fallback PF floor | closes | DDR | pairs at the default cell | pairs in a range | share | median PF score of the passed |`,
    `|---|---:|---:|---:|---:|---:|---:|---:|`,
    ...rows.map(
      (r) =>
        `| ${r.change} | ${r.minPf.toFixed(2)} | ${r.minTrades} | ${r.maxDdr || "off"} | ${r.passed} | ${r.passedAnyRange}` +
        ` ${r === base ? "" : `(${r.passedAnyRange >= base.passedAnyRange ? "+" : ""}${r.passedAnyRange - base.passedAnyRange})`}` +
        ` | ${(r.share * 100).toFixed(1)} % | ${r.pfPassedMedian == null ? "–" : r.pfPassedMedian.toFixed(3)} |`,
    ),
    ``,
  ].join("\n");
};

/** Per range, the Base gate each failing pair misses (closes → net → PF → drawdown ratio), and the pairs one gate alone removes. */
const BASE_WHY_LABEL = {
  "": "Wide",
  mc: "Micro",
  mn: "Minimal",
  mp: "Minimal plus",
  sh: "Short",
  gn: "General",
  lg: "Long",
};
const baseWhyMd = (e) => {
  const rows = (e?.baseWhy ?? []).filter(
    (r) => r && typeof r.evaluated === "number" && r.evaluated > 0,
  );
  if (!rows.length) return "";
  const g = (o, k) => o?.[k] ?? 0;
  const floors = new Map((e?.baseByRange ?? []).map((r) => [r.tag, r.minPf]));
  return [
    ``,
    `### Base by range: which gate removes each pair`,
    ``,
    `Each pair at the range's own cell against the range's minimum. "first" = the first gate missed (closes → net → PF → DDR); "only" = pairs that miss that one gate alone (removing it admits them).`,
    ``,
    `| range | min PF | evaluated | passed | share | first: closes / net / PF / DDR | only: closes / net / PF / DDR | median PF, only DDR |`,
    `|---|---:|---:|---:|---:|---|---|---:|`,
    ...rows.map(
      (r) =>
        `| ${BASE_WHY_LABEL[r.tag] ?? r.tag} | ${Number.isFinite(floors.get(r.tag)) ? floors.get(r.tag).toFixed(2) : "–"} | ${r.evaluated} | ${r.passed} | ${((r.passed / r.evaluated) * 100).toFixed(1)} % |` +
        ` ${g(r.first, "closes")} / ${g(r.first, "net")} / ${g(r.first, "pf")} / ${g(r.first, "ddr")} |` +
        ` ${g(r.only, "closes")} / ${g(r.only, "net")} / ${g(r.only, "pf")} / ${g(r.only, "ddr")} |` +
        ` ${r.onlyDdrPfMedian == null ? "–" : r.onlyDdrPfMedian.toFixed(3)} |`,
    ),
    ``,
  ].join("\n");
};

/**
 * After each evaluation, per range (operator, 13 Oct: "show the PF after the evals and the sets amount validated"):
 * Base — the pairs it validated and their PF taken together (Σ gross profit ÷ Σ gross loss of their Base cells; a pass
 * needs net > 0, so PF > 1); the seat validation at the run start — the sets it validated of the pairs' sets and their
 * PF taken together on the validation window (signals: the units active in the run); the run's orders and their
 * realized PF (unit).
 */
const afterBaseMd = (e, tapeAgg, xs) => {
  const base = (e?.baseByRange ?? []).filter((r) => r.enabled || r.tag === "sig");
  if (!base.length) return "";
  const sets = {};
  for (const [k, v] of Object.entries(tapeAgg?.evalAfterBase ?? {})) {
    const a = (sets[k.split("|")[0]] ??= {
      configs: 0,
      passed: 0,
      gp: 0,
      gl: 0,
      minPf: Infinity,
      minPfMax: -Infinity,
    });
    a.configs += v.configs ?? 0;
    a.passed += v.passed ?? 0;
    a.gp += v.okGp ?? 0;
    a.gl += v.okGl ?? 0;
    if (Number.isFinite(v.minPf)) {
      a.minPf = Math.min(a.minPf, v.minPf);
      a.minPfMax = Math.max(a.minPfMax, v.minPfMax ?? v.minPf);
    }
  }
  const ord = {};
  for (const x of xs) (ord[rangeOfTrade(x)] ??= []).push(x);
  for (const [k, rows] of Object.entries(ord)) {
    const own = ownedReturns(rows);
    ord[k] = { n: own.n, gp: own.gpR, gl: own.glR };
  }
  const f = (x, d = 2) => (x == null || !Number.isFinite(x) ? "–" : x.toFixed(d));
  const pf = (gp, gl, n) => (!n ? "–" : gl > 0 ? f(profitFactorRatio(gp, gl)) : gp > 0 ? "∞ (no loss)" : "–");
  const basePf = (b) => pf(b.passedGp ?? 0, b.passedGl ?? 0, b.passed ?? 0);
  const validated = (passed, evaluated) =>
    Number.isFinite(passed) && Number.isFinite(evaluated) && evaluated > 0 && passed >= 0 && passed <= evaluated
      ? `${passed} of ${evaluated} (${((passed / evaluated) * 100).toFixed(2)}%)`
      : `${passed ?? "–"} of ${evaluated ?? "–"} (percentage unavailable)`;
  const units = tapeAgg?.evalStats?.signalUnitsRun ?? null;
  return [
    ``,
    `### After each evaluation: PF and sets validated`,
    ``,
    `Base: the Base-passed pairs pooled on their gross return basis; no-loss samples show ∞ (no loss), while the runtime's finite no-loss gate score is shown separately in the run summary. Validation: the sets validated at the run start and their gross-return PF pooled on the validation window (signals: units active in the run). Orders: the run's funded settled orders and their realized PF; known zero allocations are excluded.`,
    `Validation percentages use the displayed Base-qualified config inventory, including disabled types; the separate evaluated count excludes those types. Zero or missing denominators are unavailable, not 0%. Signals require their exact-context audit; active units are not a validation percentage.`,
    `With Axis perRange off, Wide-labeled validation and orders also include independent untagged DCA/Axis configs from pairs that qualified in another range, following the recorded builder admission policy.`,
    ``,
    `| range | Base pooled PF | pairs validated (%) | effective validation min PF | post-Base validation PF | sets validated (%) | settled execution PF | orders |`,
    `|---|---:|---:|---|---:|---:|---:|---:|`,
    ...base.map((b) => {
      const st = sets[b.range];
      const o = ord[b.range];
      const sig = b.tag === "sig";
      return (
        `| ${b.range} | ${basePf(b)} | ${validated(b.passed, b.evaluated)} |` +
        (sig
          ? ` – | unavailable (use exact-context audit) | ${units ?? "–"} units active; validation percentage unavailable |`
          : ` ${st && Number.isFinite(st.minPf) ? (st.minPfMax > st.minPf ? `${f(st.minPf)}–${f(st.minPfMax)} (varies by indication)` : f(st.minPf)) : "not recorded"} | ${st ? pf(st.gp, st.gl, st.passed) : "–"} | ${st ? validated(st.passed, st.configs) : "–"} |`) +
        ` ${o ? pf(o.gp, o.gl, o.n) : "–"} | ${o ? o.n : 0} |`
      );
    }),
    ``,
  ].join("\n");
};

/** Each range at every step of the run: its tapes, the steps it had configs validated in and orders taken in. */
const stepsRangeMd = (st) => {
  const xs = (st ?? []).filter((x) => x.byRange);
  if (!xs.length) return "";
  const NAME = {
    "": "Wide",
    mc: "Micro",
    mn: "Minimal",
    mp: "Minimal plus",
    sh: "Short",
    gn: "General",
    lg: "Long",
    sig: "Signals",
  };
  const acc = {};
  for (const x of xs)
    for (const [k, v] of Object.entries(x.byRange)) {
      const a = (acc[k] ??= {
        tapes: 0,
        steps: 0,
        stepsValidated: 0,
        stepsTaken: 0,
        validated: 0,
        candidates: 0,
        taken: 0,
      });
      a.tapes = Math.max(a.tapes, v.tapes);
      a.steps++;
      if (v.validated > 0) a.stepsValidated++;
      if (v.taken > 0) a.stepsTaken++;
      a.validated += v.validated;
      a.candidates += v.candidates;
      a.taken += v.taken;
    }
  return [
    ``,
    `### Each range at every step`,
    ``,
    `Per range over the run's ${xs.length} steps: its tapes, the steps with configs validated (signals: active units) and with orders taken, and the totals.`,
    ``,
    `| range | tapes | steps processed | steps with validated configs | steps with orders | validated (config × step) | candidates | orders |`,
    `|---|---:|---:|---:|---:|---:|---:|---:|`,
    ...Object.entries(acc)
      .filter(([, a]) => a.tapes > 0)
      .map(
        ([k, a]) =>
          `| ${NAME[k] ?? k} | ${a.tapes} | ${a.steps} / ${xs.length} | ${a.stepsValidated} | ${a.stepsTaken} | ${a.validated} | ${a.candidates} | ${a.taken} |`,
      ),
    ``,
  ].join("\n");
};

const baseRangeText = (e) => {
  const rows = (e?.baseByRange ?? []).filter((r) => r.enabled || r.tag === "sig");
  if (!rows.length) return "–";
  const eng = rows.filter((r) => r.tag !== "sig");
  // Equal outcomes do not imply missing per-range calculations. New runtimes record `ownCells` on
  // each row; only legacy rows without that provenance need the copied-overall-count warning.
  const flat =
    eng.length > 1 &&
    eng.some((r) => !Number.isFinite(r.ownCells)) &&
    eng.every((r) => r.evaluated === eng[0].evaluated && r.passed === eng[0].passed);
  return (
    rows
      .map(
        (r) =>
          `${r.range} min PF ${Number.isFinite(r.minPf) ? r.minPf.toFixed(2) : "–"} · ${r.passed ?? 0}/${r.evaluated ?? 0}${r.passed && r.pfPassedMedian != null ? ` · ${r.passedGp > 0 && r.passedGl === 0 ? `pooled PF ∞ (no loss), median gate score ${r.pfPassedMedian.toFixed(2)}` : `median gate PF score ${r.pfPassedMedian.toFixed(2)}`}` : ""}` +
          // no own Base cell: these are the DEFAULT protect's figures (the same numbers the Wide row
          // carries), not a measurement of the range's own distances — say so instead of printing a copy
          (r.tag && r.tag !== "sig" && r.ownCells === 0
            ? " (judged at the default cell — Wide's figures)"
            : ""),
      )
      .join(" · ") +
    (flat ? " (this runtime gave every range the overall count: no per-range split)" : "")
  );
};

const signalHistoryText = (settings) => {
  const wf = settings?.effectiveWf ?? settings?.wf ?? { preH: settings?.preH ?? 6 };
  const signalH = signalHistoryHours(wf);
  const preH = settings?.preH ?? wf.preH;
  const evaluationFromT = settings?.provenance?.evaluationFromT;
  const indicatorStartT = settings?.provenance?.indicatorStartT;
  const tradeStartT = settings?.provenance?.tradeStartT;
  const evaluatedHistoryH = Number.isFinite(evaluationFromT) && Number.isFinite(tradeStartT)
    ? Math.max(0, (tradeStartT - evaluationFromT) / H)
    : null;
  const indicatorWarmupH = Number.isFinite(indicatorStartT) && Number.isFinite(evaluationFromT)
    ? Math.max(0, (evaluationFromT - indicatorStartT) / H)
    : null;
  const coverage = evaluatedHistoryH === null ? "" : `; available evaluated prehistory ${evaluatedHistoryH} h, short by ${Math.max(0, signalH - evaluatedHistoryH)} h`;
  const warmup = indicatorWarmupH === null ? "" : `; indicator-only warm-up ${indicatorWarmupH} h`;
  return `Configured Signal gate history ${signalH} h${coverage}${warmup}. The ${preH} h general engine prehistory is a separate boundary.`;
};

const signalHistMd = (e, settings) => {
  const h = e?.signals?.historic;
  if (!h) return [];
  const signalBase = (e?.baseByRange ?? []).find((r) => r.tag === "sig");
  const minPf = signalBase?.minPf ?? settings?.gates?.baseSetsMinPf ?? settings?.gates?.minPf;
  const minTrades = settings?.gates?.minTrades;
  const histMinN = settings?.signalSettings?.hist?.minN;
  const maxDdr = settings?.gates?.maxDdr;
  return [
    ``,
    `### Signal historic Trailing qualification`,
    ``,
    `${signalHistoryText(settings)} Missing history is not a pass. Generated candidates use completed entries inside that available Signal history (configured MFE minimum ${histMinN ?? "not recorded"}) and are re-simulated with the lane protect, signal filter, cooldown and modeled costs. A candidate qualifies only with at least ${Math.max(histMinN ?? 0, minTrades ?? 0) || "the configured"} closed trades, PF ≥ ${Number.isFinite(minPf) ? minPf : "the configured minimum"}${maxDdr == null || maxDdr === 0 ? "" : ` and DDR ≤ ${maxDdr}`}.`,
    ``,
    `| pairs | pairs with insufficient entries | trails below minimum | candidates | PF-tested | insufficient closes | PF/net rejected | DDR rejected | qualified |`,
    `|---:|---:|---:|---:|---:|---:|---:|---:|---:|`,
    `| ${h.pairs ?? 0} | ${h.insufficientEntries ?? 0} | ${h.trailTooShort ?? 0} | ${h.candidates ?? 0} | ${h.evaluated ?? 0} | ${h.insufficientTrades ?? 0} | ${h.pfRejected ?? 0} | ${h.ddrRejected ?? 0} | ${h.qualified ?? 0} |`,
  ];
};

const baseSummaryText = (e) => {
  const passed = e?.basePassed ?? 0;
  const evaluated = e?.baseEvaluated ?? 0;
  if (!e?.signals?.enabled) return `Engine Base ${passed}/${evaluated} pairs passed`;
  const signalRange = (e.baseByRange ?? []).find((r) => r.tag === "sig");
  const signalPassed = e.signals.representativePassed ?? signalRange?.passed ?? 0;
  const signalEvaluated = signalRange?.evaluated ?? e.signals.pairs ?? 0;
  return e.signals.representativeBaseGate
    ? `Base ${passed}/${evaluated} pairs passed (engine and gated Signals)`
    : `Engine Base ${passed}/${evaluated} pairs passed; Signals ${signalPassed}/${signalEvaluated} representative pairs pass the diagnostic gate (excluded from Base totals)`;
};

function curveStats(xs0, nowT = endT) {
  const xs = [...xs0].sort((a, b) => a.exitT - b.exitT);
  let gp = 0;
  let gl = 0;
  const owned = ownedReturns(xs);
  const virtual = sessionVirtualReturns(xs);
  let cum = 0;
  let pk = 0;
  let mdd = 0;
  let mddPct = 0;
  let pkT = owned.rows.length ? minOf(owned.rows.map((x) => x.entryT)) : startT;
  let dipped = false;
  let ddt = 0;
  let hold = 0;
  const hn = new Map();
  for (const x of owned.rows) {
    const p = pnl(x);
    if (x.r > 0) gp += p;
    else gl -= p;
    cum += p;
    hold += x.exitT - x.entryT;
    if (cum < pk) {
      dipped = true;
      mdd = Math.max(mdd, pk - cum);
      mddPct = Math.max(mddPct, (pk - cum) / (balance0 + pk));
    } else {
      if (dipped) ddt = Math.max(ddt, x.exitT - pkT);
      dipped = false;
      pk = cum;
      pkT = x.exitT;
    }
    const hk = hourOfExit(x.exitT);
    hn.set(hk, (hn.get(hk) ?? 0) + p);
  }
  if (dipped) ddt = Math.max(ddt, Math.max(nowT, owned.rows.at(-1)?.exitT ?? 0) - pkT);
  const net = gp - gl;
  return {
    n: owned.n,
    wins: owned.wins,
    losses: owned.losses,
    flats: owned.flats,
    wr: owned.wr,
    fundedOrders: owned.fundedOrders,
    zeroAllocatedOrders: owned.zeroAllocatedOrders,
    unknownAllocations: owned.unknownAllocations,
    virtual,
    gp,
    gl,
    pf: owned.pf,
    exactPf: owned.exactPf,
    pfState: owned.pfState,
    pfConvention: owned.pfConvention,
    pfBasis: owned.pfBasis,
    unknownReturns: owned.unknownReturns,
    unknownReturnTotals: owned.unknownReturnTotals,
    noLoss: owned.noLoss,
    // Equal $1 notional PF on canonical unit returns; actual sized-dollar PF
    // stays separate because it varies with funding and execution weights.
    cashPf: owned.pf,
    cashPfDiagnostic: Number.isFinite(gp) && Number.isFinite(gl) ? profitFactor(gp, gl) : NaN,
    cashBasis:
      Number.isFinite(gp) && Number.isFinite(gl) ? "funded-modeled-allocations" : "unavailable",
    net,
    // Direct walk-forward closes without their execution multiplier (Block × coordination); the tape's ladder/leg
    // semantics remain. Cash/net above keep the stored weighted r and the book's sizing.
    gpR: owned.gpR,
    glR: owned.glR,
    pfU: owned.pf,
    netU: owned.netU,
    mddU: owned.mddU,
    mdd,
    mddPct,
    ddr: net > 0 ? mdd / net : null,
    ddtH: ddt / H,
    positions: closedPositions(xs),
    greenH: [...hn.values()].filter((v) => v > 0).length,
    redH: [...hn.values()].filter((v) => v < 0).length,
    activeH: hn.size,
    avgHoldMin: owned.n ? hold / owned.n / M : 0,
  };
}

/**
 * A compact second pass of the minute book at another sizing (the uncapped figures beside the capped headline):
 * realized net, return PF and separate cash PF, minute equity drawdown, margin max, end equity.
 */
function equityPass(unitFn, allocations) {
  // Each comparison pass owns its sizing snapshot and price cache. Do not
  // reuse the headline/capped allocations for the uncapped comparison.
  const minuteBook = createMinuteBookCache(inBook, {
    keyOf: orderKey,
    unitOf: unitFn,
    priceOf: px,
  });
  const owned = ownedReturns(trades, allocations);
  let gp = 0;
  let gl = 0;
  for (const x of owned.rows) {
    const p = sessionCashPnl(x, allocations, orderKey);
    if (x.r > 0) gp += p;
    else gl -= p;
  }
  let rl = 0;
  let pk = balance0;
  let mdd = 0;
  let mddPct = 0;
  let mg = 0;
  let eqMin = balance0;
  let eqEnd = balance0;
  let over = 0;
  let ti2 = 0;
  let ei2 = 0;
  let op = [];
  for (let t = startT + M; t <= endT; t += M) {
    while (ti2 < trades.length && trades[ti2].exitT <= t)
      rl += sessionCashPnl(trades[ti2++], allocations, orderKey);
    while (ei2 < inBook.length && inBook[ei2].entryT <= t) op.push(inBook[ei2++]);
    op = op.filter((x) => x.exitT > t);
    let mtm = 0;
    let margin = 0;
    for (const x of op) {
      const cached = minuteBook.order(x);
      const p = minuteBook.price(x.sym, t);
      const v = cached.unit * cached.volume;
      if (p !== null) mtm += ((x.side * (p - x.entry)) / x.entry - cost) * v;
      margin += v / leverage;
    }
    const eq = balance0 + rl + mtm;
    pk = Math.max(pk, eq);
    mdd = Math.max(mdd, pk - eq);
    mddPct = Math.max(mddPct, pk > 0 ? (pk - eq) / pk : 0);
    mg = Math.max(mg, margin);
    eqMin = Math.min(eqMin, eq);
    if (margin > eq) over++;
    eqEnd = eq;
  }
  return {
    n: owned.n,
    fundedOrders: owned.fundedOrders,
    zeroAllocatedOrders: owned.zeroAllocatedOrders,
    unknownAllocations: owned.unknownAllocations,
    unknownReturns: owned.unknownReturns,
    unknownReturnTotals: owned.unknownReturnTotals,
    pfBasis: owned.pfBasis,
    virtual: sessionVirtualReturns(trades),
    net: gp - gl,
    gp,
    gl,
    gpR: owned.gpR,
    glR: owned.glR,
    pf: owned.pf,
    cashPf: owned.pf,
    cashPfDiagnostic: Number.isFinite(gp) && Number.isFinite(gl) ? profitFactor(gp, gl) : NaN,
    cashBasis:
      Number.isFinite(gp) && Number.isFinite(gl) ? "funded-modeled-allocations" : "unavailable",
    balanceEnd: balance0 + gp - gl,
    equityEnd: eqEnd,
    equityMaxDd: mdd,
    equityMaxDdPct: mddPct,
    marginMax: mg,
    eqMin,
    marginOverMinutes: over,
  };
}
const bookCapped = equityPass(unit, sized.units);
const bookUncapped = equityPass(unitU, sizedU.units);

/**
 * Live sizing replay: the baseline's orders (every closed order and every order open at the end) as the live
 * control's lanes, every 5 minutes of the run, with the report's balance curve as the equity; one lane unit = the
 * exchange minimum (--replay-unit, default $2: minimum-quantity sizing) or a fixed notional. Each sizing variant runs
 * the live control's own functions (top configs → targets with the position cap and the exchange minimum → exposure
 * scaler → stop-risk budget → worst-case budget → planned exchange orders against the held book). Sizing only: no
 * fills, slippage or stops of the control positions. CTS_CORE_VARIANTS=0 skips it.
 */
function buildSizingReplay() {
  if (process.env.CTS_CORE_VARIANTS === "0") return null;
  const t0 = Date.now();
  const info = raw.cfgInfo ?? null;
  const L = raw.settings.live ?? {};
  const num = (v, d) =>
    v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? d : Number(v);
  const fallbackSl = 0.02;
  const pos = [
    ...trades.map((x) => ({ x, exitT: x.exitT })),
    ...openEnd.map((x) => ({ x, exitT: Infinity })),
  ].map(({ x, exitT }) => ({
    cfg: x.cfg,
    sym: x.sym,
    side: x.side > 0 ? 1 : -1,
    entryT: x.entryT,
    exitT,
    vol: x.vol ?? 1,
    sl: info?.[x.cfg]?.[0] > 0 ? info[x.cfg][0] : fallbackSl,
  }));
  const samples = curve
    .filter((c) => c.t >= startT && c.t < endT)
    .map((c) => ({ t: c.t, eq: c.bal }));
  const top =
    L.top === "fill" ? "fill" : typeof L.top === "number" ? (L.top > 0 ? L.top : "all") : "fill";
  const ref = {
    id: "ref",
    label: "reference (desk)",
    unitUsd: Number(arg("replay-unit", balance0 * sizing.pct)),
    minUsd: Number(arg("replay-min", 2)),
    ratio: num(L.ratio, 1),
    maxPositionX: num(L.maxPositionX, 0),
    // Fixed USD position ceilings are retired; balance-relative volume factors size orders.
    maxNotionalUsd: Infinity,
    maxExposureX: L.exposureScaler === false ? 0 : num(L.maxExposureX, 0),
    maxRiskPct: num(L.maxRiskPct, 0),
    maxBackstopLossPct: num(L.maxBackstopLossPct, 0),
    top,
    rebalancePct: num(L.rebalancePct, 0.25),
    maxPositions: num(L.maxPositions, 12),
    minStopPct: num(L.minStopPct, 0.01),
  };
  const scoreOf = (cfg) => (info?.[cfg] ? info[cfg][1] : undefined);
  const out = [];
  let refFp = null;
  for (const s of sizingVariants(ref)) {
    const r = sizingReplay(pos, samples, s, scoreOf, startT);
    refFp ??= r.fp;
    // JSON has no Infinity: an unset cap reads null
    out.push({
      ...r,
      spec: { ...s, maxNotionalUsd: Number.isFinite(s.maxNotionalUsd) ? s.maxNotionalUsd : null },
      effect: r.fp === refFp ? "none" : "sizing",
    });
  }
  out[0].effect = "reference";
  process.stderr.write(
    `sizing replay: ${out.length} variants · ${pos.length} orders · ${samples.length} samples · ${Date.now() - t0} ms\n`,
  );
  return {
    unitUsd: ref.unitUsd,
    minUsd: ref.minUsd,
    stepMin: 5,
    positions: pos.length,
    stopsKnown: !!info,
    scoresKnown: !!info,
    fallbackSl,
    variants: out,
  };
}
const sizingOut = buildSizingReplay();

// ── 3. groups ─────────────────────────────────────────────────────────────────────────────────────────────────
const KIND_LABEL = {
  normal: "Normal",
  exit: "Exit",
  trailing: "Trailing",
  "trailing-only": "Trailing only",
  axis: "Axis",
  dca: "DCA",
  "dca-active": "DCA Active",
};
const indOf = (x) => x.cfg.split("|")[1] ?? "";
const botOf = (x) => x.cfg.split("|")[0] ?? "";
const isSig = (x) => isSignalInd(indOf(x));
const kindL = (x) => KIND_LABEL[kindOfTrade(x)] ?? kindOfTrade(x);
/** strategy type: the trade's kind, signals apart (a partition of the book) */
const typeOf = (x) => (isSig(x) ? "Signal · " : "") + kindL(x);
/** Block sub-type: plain (×1) or raised by Block; with Block Active on, every raised entry cleared the active level */
const blockOf = (x) =>
  (x.mult ?? 1) / (x.coordVol ?? 1) > 1 ? (blockActiveOn ? "Block Active" : "Block") : "Plain";
const laneOfTrade = (x) => laneLabel(indOf(x)) || "plain";
/** Exit is its own strategy range, including Signal-source Exit orders. */
const rangeOfTrade = (x) => (kindOfTrade(x) === "exit" ? "Exit" : isSig(x) ? "Signals" : (RANGE_LABEL[rangeOfId(x.cfg)] ?? "?"));
/** indication kind of an order: a signal config by its source (signal:<source>), an engine config by its family */
const indKindOf = (ind) => (isSignalInd(ind) ? `signal:${signalSourceOf(ind)}` : kindOfInd(ind));
const RANGE_ORDER = [
  "Micro",
  "Low-Range",
  "Minimal",
  "Minimal plus",
  "Short",
  "General",
  "Long",
  "Wide",
  "Signals",
  "Exit",
];
const TYPE_ORDER = [
  "Normal",
  "Trailing",
  "Trailing only",
  "Axis",
  "DCA",
  "DCA Active",
  "Exit",
  "Signal · Normal",
  "Signal · Trailing",
  "Signal · Trailing only",
  "Signal · Axis",
  "Signal · DCA",
  "Signal · DCA Active",
  "Signal · Exit",
];
const order = (keys, ord) =>
  [...keys].sort((a, b) => {
    const ia = ord.indexOf(a);
    const ib = ord.indexOf(b);
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || a.localeCompare(b);
  });
const groupRows = (keyFn, ord) => {
  const by = new Map();
  for (const x of inBook) {
    const k = keyFn(x);
    if (k === null) continue;
    if (!by.has(k)) by.set(k, []);
    by.get(k).push(x);
  }
  const keys = ord ? order(by.keys(), ord) : [...by.keys()];
  return keys.map((k) => ({ key: k, ...curveStats(by.get(k).filter(x => !x.openAtEnd)), opened: by.get(k).length,
    fundedOpened: by.get(k).filter(x => sessionAllocation(x, sized.units, orderKey) === "funded").length,
    openCountBasis: "native-virtual-orders" }));
};
/** hour × key: orders opened in the hour, closes in the hour (PF, net on them) */
const hourly = (keyFn) => {
  const out = [];
  const by = new Map();
  const get = (h, k) => {
    const id = `${h}|${k}`;
    if (!by.has(id)) {
      const e = {
        t: h,
        key: k,
        opened: 0,
        fundedOpened: 0,
        openCountBasis: "native-virtual-orders",
        closes: 0,
        wins: 0,
        gp: 0,
        gl: 0,
        gpR: 0,
        glR: 0,
        net: 0,
      };
      by.set(id, e);
      out.push(e);
    }
    return by.get(id);
  };
  for (const x of inBook) {
    const k = keyFn(x);
    if (k === null) continue;
    if (x.entryT >= startT && x.entryT <= endT) {
      const opened = get(hourOfEntry(x.entryT === endT ? endT - 1 : x.entryT), k);
      opened.opened++;
      if (sessionAllocation(x, sized.units, orderKey) === "funded") opened.fundedOpened++;
    }
    if (x.openAtEnd) continue;
    const e = get(hourOfExit(x.exitT), k);
    (e.rows ??= []).push(x);
  }
  for (const e of out) {
    const c = curveStats(e.rows ?? []);
    Object.assign(e, {
      closes: c.n,
      wins: c.wins,
      gp: c.gp,
      gl: c.gl,
      gpR: c.gpR,
      glR: c.glR,
      net: c.net,
      pf: c.pf,
      cashPf: c.cashPf,
      cashPfDiagnostic: c.cashPfDiagnostic,
      virtual: c.virtual,
      fundedOrders: c.fundedOrders,
      zeroAllocatedOrders: c.zeroAllocatedOrders,
      unknownAllocations: c.unknownAllocations,
      unknownReturns: c.unknownReturns,
      unknownReturnTotals: c.unknownReturnTotals,
      pfBasis: c.pfBasis,
      cashBasis: c.cashBasis,
    });
    delete e.rows;
  }
  return out.sort((a, b) => a.t - b.t || a.key.localeCompare(b.key));
};

const tot = curveStats(trades, endT);
const tl = openTimeline(inBook, startT, endT);
const fundedTimeline = openTimeline(fundedInBook, startT, endT);
// An order at the endpoint has zero duration, but is part of the endpoint book.
tl.maxOrders = Math.max(tl.maxOrders, openEnd.length);
tl.maxPositions = Math.max(tl.maxPositions, new Set(openEnd.map(x => `${x.sym}|${x.side}`)).size);
fundedTimeline.maxOrders = Math.max(fundedTimeline.maxOrders, fundedOpenEnd.length);
fundedTimeline.maxPositions = Math.max(fundedTimeline.maxPositions, new Set(fundedOpenEnd.map(x => `${x.sym}|${x.side}`)).size);
const fullHours = hours.filter((h) => !h.partial);
const partialHours = hours.filter((h) => h.partial);
const observedTypes = groupRows(typeOf, TYPE_ORDER);
const requiredTypes = [
  "Normal",
  "Trailing",
  "Trailing only",
  ...(signalsOn ? ["Signal · Normal", "Signal · Trailing", "Signal · Trailing only"] : []),
];
const typeByKey = new Map(observedTypes.map((x) => [x.key, x]));
const types = [...new Set([...requiredTypes, ...observedTypes.map((x) => x.key)])]
  .sort((a, b) => TYPE_ORDER.indexOf(a) - TYPE_ORDER.indexOf(b))
  .map((key) => typeByKey.get(key) ?? { key, ...curveStats([]), opened: 0 });
const kinds = groupRows(kindL, Object.values(KIND_LABEL));
const classes = groupRows((x) => (isSig(x) ? "Signals" : "Engine"), ["Engine", "Signals"]);
const subTypes = groupRows((x) => `${typeOf(x)} · ${blockOf(x)}`, null).sort(
  (a, b) =>
    TYPE_ORDER.indexOf(a.key.split(" · ").slice(0, -1).join(" · ")) -
      TYPE_ORDER.indexOf(b.key.split(" · ").slice(0, -1).join(" · ")) || a.key.localeCompare(b.key),
);
const blockLevels = groupRows(
  (x) => {
    const k = kindOfTrade(x);
    if (k !== "normal" && k !== "trailing") return null;
    return (x.mult ?? 1) > 1 ? `level ${x.level ?? 0}` : "plain";
  },
  ["plain", ...Array.from({ length: 12 }, (_, i) => `level ${i}`)],
);
// Block as its own lane (docs/…; src/core/block-lane.ts): raised entries of the normal and trailing book on their unit returns
const blockLaneOut = blockLane(
  ownedReturns(trades).rows
    .filter((x) => {
      const k = kindOfTrade(x);
      return k === "normal" || k === "trailing";
    })
    .map((x) => sessionAllocation(x, sized.units, orderKey) === "unknown" ? { ...x, unitR: null } : x),
  { minCloses: 30 },
);
const multRows = groupRows(
  (x) => {
    const m = (x.mult ?? 1) / (x.coordVol ?? 1);
    return m <= 1
      ? "×1"
      : m <= 1.5
        ? "×1–1.5"
        : m <= 2
          ? "×1.5–2"
          : m <= 3
            ? "×2–3"
            : m <= 4
              ? "×3–4"
              : m <= 6
                ? "×4–6"
                : "×6–8";
  },
  ["×1", "×1–1.5", "×1.5–2", "×2–3", "×3–4", "×4–6", "×6–8"],
);
const indKinds = groupRows((x) => indKindOf(indOf(x)), null).sort((a, b) => b.net - a.net);
const indBases = groupRows((x) => `${botOf(x)}|${laneOf(indOf(x)).base}`, null)
  .map((r) => ({
    ...r,
    bot: r.key.split("|")[0],
    base: r.key.split("|")[1],
    kind: indKindOf(r.key.split("|")[1]),
  }))
  .sort((a, b) => b.net - a.net);
const lanes = groupRows(laneOfTrade, [
  "1m",
  "1m+",
  "5m",
  "5m+",
  "15m",
  "15m+",
  "30m",
  "30m+",
  "plain",
]);
const ranges = groupRows(rangeOfTrade, RANGE_ORDER);
const sources = groupRows((x) => (isSig(x) ? signalSourceOf(indOf(x)) : null), null).sort(
  (a, b) => b.net - a.net,
);
const symRows = groupRows((x) => x.sym, null).sort((a, b) => b.net - a.net);
const sides = groupRows((x) => (x.side > 0 ? "Long" : "Short"), ["Long", "Short"]);
const typeHours = hourly(typeOf);
const sourceHours = hourly((x) => (isSig(x) ? signalSourceOf(indOf(x)) : null));
// cumulative net per type at every hour end (diagram)
const typeKeys = types.map((r) => r.key);
const typeCum = typeKeys.map((k) => {
  let c = 0;
  return {
    key: k,
    pts: [
      { t: startT, v: 0 },
      ...hours.map((h) => {
        c += typeHours.filter((e) => e.t === h.t && e.key === k).reduce((a, e) => a + e.net, 0);
        return { t: Math.min(h.t + H, endT), v: c };
      }),
    ],
  };
});

// ── 4. consistency checks ────────────────────────────────────────────────────────────────────────────────────
const near = (a, b) => Math.abs(a - b) <= 1e-6 * Math.max(1, Math.abs(a), Math.abs(b));
const sum = (xs, f) => xs.reduce((a, x) => a + f(x), 0);
const checks = [];
const check = (name, expected, actual, ok = near(expected, actual)) =>
  checks.push({ name, expected, actual, ok });
check("funded ownership is known for every nonzero primary slice", 0, tot.unknownAllocations);
check(
  "primary return PF has complete unit evidence",
  0,
  (tot.unknownReturns ?? 0) + (tot.unknownReturnTotals ?? 0),
);
check(
  "Σ hourly virtual orders = total virtual orders",
  trades.length,
  sum(hours, (h) => h.virtual.n),
);
check(
  "Σ hourly net = total net",
  tot.net,
  sum(hours, (h) => h.net),
);
check(
  "Σ hourly owned orders closed = total owned orders",
  tot.n,
  sum(hours, (h) => h.orders),
);
check(
  "Σ hourly virtual orders opened = settled plus still-open orders",
  inBook.length,
  sum(hours, (h) => h.ordersOpened),
);
check("Σ hourly funded orders opened = funded settled plus still-open orders", fundedInBook.length, sum(hours, h => h.fundedOrdersOpened));
check("Σ type-hour openings = every virtual opening", inBook.length, sum(typeHours, h => h.opened));
check("Σ per-type funded openings = every funded opening", fundedInBook.length, sum(types, r => r.fundedOpened ?? 0));
check("all opening allocations are known", 0, inBook.filter(x => sessionAllocation(x, sized.units, orderKey) === "unknown").length);
check(
  "Σ hourly positions closed = positions closed",
  episodes.filter((e) => e.end !== Infinity).length,
  sum(hours, (h) => h.posClosed),
);
check(
  "Σ hourly positions opened = positions (closed + open at the end)",
  episodes.length,
  sum(hours, (h) => h.posOpened),
);
{
  // open at each hour end = open before + opened − closed (the hour table's three position columns agree)
  let bad = 0;
  let prev = 0;
  for (const h of hours) {
    if (h.openPosEnd !== prev + h.posOpened - h.posClosed) bad++;
    prev = h.openPosEnd;
  }
  check("positions open(h) = open(h−1) + opened(h) − closed(h), every hour", 0, bad, bad === 0);
}
check(
  "Σ hourly wins = total wins",
  tot.wins,
  sum(hours, (h) => h.wins),
);
// the hour × type table is complete: every closed order sits in exactly one type-hour cell (its net and count agree)
check(
  "Σ type-hour owned orders closed = total owned orders",
  tot.n,
  sum(typeHours, (h) => h.closes),
);
check(
  "Σ type-hour net = total net",
  tot.net,
  sum(typeHours, (h) => h.net),
);
// every type that closed an order has its hourly cells (the hours it traded in are shown with their own PF)
check(
  "every type that traded has hourly cells",
  types.filter((x) => x.n > 0).length,
  new Set(typeHours.filter((h) => h.closes > 0).map((h) => h.key)).size,
);
check(
  "Σ per-type net = total net",
  tot.net,
  sum(types, (r) => r.net),
);
check(
  "Σ per-type owned orders = total owned orders",
  tot.n,
  sum(types, (r) => r.n),
);
check(
  "Σ per-kind net = total net",
  tot.net,
  sum(kinds, (r) => r.net),
);
check(
  "Σ engine + signals net = total net",
  tot.net,
  sum(classes, (r) => r.net),
);
check(
  "Σ sub-type net = total net",
  tot.net,
  sum(subTypes, (r) => r.net),
);
check(
  "Σ per-symbol net = total net",
  tot.net,
  sum(symRows, (r) => r.net),
);
check(
  "Σ per-indication-kind net = total net",
  tot.net,
  sum(indKinds, (r) => r.net),
);
check(
  "Σ per-lane net = total net",
  tot.net,
  sum(lanes, (r) => r.net),
);
check(
  "Σ per-range net = total net (Signals a range of their own)",
  tot.net,
  sum(ranges, (r) => r.net),
);
check(
  "Σ per-range owned orders = total owned orders",
  tot.n,
  sum(ranges, (r) => r.n),
);
check("uncapped book = the engine's sizer (sizeBook)", sizedRef.realized, sizedU.realized);
check("minute book = its second pass (max equity drawdown)", maxDd, bookCapped.equityMaxDd);
check(
  "Σ hour × type net = total net",
  tot.net,
  sum(typeHours, (e) => e.net),
);
check(
  "Σ hour × source net = signal net",
  classes.find((r) => r.key === "Signals")?.net ?? 0,
  sum(sourceHours, (e) => e.net),
);
check(
  "Σ per-source net = signal net",
  classes.find((r) => r.key === "Signals")?.net ?? 0,
  sum(sources, (r) => r.net),
);
check("end balance = start + net", balance0 + tot.net, hours.at(-1)?.balance ?? balance0);
check("end balance = sizing book (capped)", sized.realized, balance0 + tot.net);
check("last cumulative net = total net", tot.net, hours.at(-1)?.cumNet ?? 0);
{
  const lastCumPf = hours.at(-1)?.cumPf ?? null;
  const unavailable = (x) => x === null || (typeof x === "number" && !Number.isFinite(x));
  const matches =
    (unavailable(tot.pf) && unavailable(lastCumPf)) ||
    (typeof tot.pf === "number" &&
      Number.isFinite(tot.pf) &&
      typeof lastCumPf === "number" &&
      Number.isFinite(lastCumPf) &&
      near(tot.pf, lastCumPf));
  check("last cumulative PF = total PF (unavailable when empty)", 1, matches ? 1 : 0);
}
{
  let bad = 0;
  let prev = balance0;
  for (const h of hours) {
    if (!near(h.balance, prev + h.net)) bad++;
    prev = h.balance;
  }
  check("balance(h) = balance(h−1) + net(h), every hour", 0, bad, bad === 0);
}
{
  // equity − balance at the hour end = the open orders marked to market (0 when nothing is open)
  const bad = hours.filter((h) => h.openEnd === 0 && !near(h.eqEnd, h.balance)).length;
  check("equity = balance at every hour end with no open order", 0, bad, bad === 0);
}
check(
  "orders inside the window (entry ≥ start, exit ≤ end)",
  trades.length,
  trades.filter((x) => x.entryT >= startT && x.exitT <= endT).length,
);
check("minute marks without a price", 0, mtmMissing, mtmMissing === 0);
check(
  "order keys unique (cfg · symbol · entry → one unit each)",
  trades.length,
  new Set(trades.map(orderKey)).size,
);
// stages consistent: every executed order is its config's own tape trade (symbol, side, entry, exit, unit return)
{
  const queries = new Map();
  for (const x of trades) {
    if (!queries.has(x.cfg)) queries.set(x.cfg, []);
    queries.get(x.cfg).push(x);
  }
  const failures = new Map([...queries].map(([cfg, xs]) => [cfg, xs.length]));
  let tapeCount = 0;
  const tapeRows = raw.tapeTradesSidecar
    ? iterateSessionTapeTrades(tapeSourceFile)
    : (raw.tapeTrades ?? []);
  // Consume every chunk even when no executed config needs it: checksums and
  // complete physical row counts are part of the saved evidence contract.
  for await (const tp of tapeRows) {
    tapeCount++;
    const xs = queries.get(tp.id);
    if (!xs) continue;
    let bad = 0;
    for (const x of xs) {
      const u = unitR(x);
      if (
        !tp.trades.some(
          ([sym, side, e, ex, r]) =>
            sym === x.sym &&
            side === x.side &&
            e === x.entryT &&
            ex === x.exitT &&
            Math.abs(r - u) < 1e-9,
        )
      )
        bad++;
    }
    // Legacy flat dumps used a Map; preserve its last duplicate-ID semantics.
    failures.set(tp.id, bad);
  }
  if (tapeCount) {
    const bad = [...failures.values()].reduce((n, x) => n + x, 0);
    check("stages consistent: every executed order is its config's tape trade", 0, bad, bad === 0);
  }
}
// every step reports every range that has tapes, its validated configs within them (StepLog.byRange)
{
  const st = (raw.stepsByRange ?? []).filter((x) => x.byRange);
  const ranges = new Set(
    st.flatMap((x) =>
      Object.entries(x.byRange)
        .filter(([, v]) => v.tapes > 0)
        .map(([k]) => k),
    ),
  );
  let bad = 0;
  for (const x of st)
    for (const k of ranges) {
      const v = x.byRange[k];
      if (!v || !(v.tapes > 0) || (k !== "sig" && v.validated > v.tapes) || v.taken > v.candidates)
        bad++;
    }
  if (st.length)
    check(
      "every step processes every range with tapes (validated ≤ tapes, taken ≤ candidates)",
      0,
      bad,
      bad === 0,
    );
}
// heatmap: the executed engine orders per protect cell (unit basis: Block volume out), keyed like the tapes' cells
// (a function declaration: the tape loop above uses it too. Both sides read the config id, so a cell's key is the same
// whichever side builds it — the id's percent is rounded (pct), an exact protect's ratio is not, and they differed on
// ~6 % of the protects)
function heatCellOfId(cfg) {
  const m = /\|tp([\d.]+)\|sl([\d.]+)\|tr([\d.]+)\|/.exec(cfg);
  if (!m || !(+m[1] > 0)) return null;
  const tp = +m[1];
  return {
    tp: +tp.toFixed(3),
    slx: +(+m[2] / tp).toFixed(2),
    trx: +m[3] ? +(+m[3] / tp).toFixed(2) : 0,
  };
}
const heatExec = {};
for (const x of trades) {
  if (isSig(x) || sessionAllocation(x, sized.units, orderKey) === "zero") continue;
  const c = heatCellOfId(x.cfg);
  if (!c) continue;
  (heatExec[`${rangeOfTrade(x)}|${kindOfTrade(x)}|${c.tp}|${c.slx}|${c.trx}`] ??= []).push(x);
}
for (const [k, rows] of Object.entries(heatExec)) {
  const own = ownedReturns(rows);
  heatExec[k] = {
    n: own.n,
    w: own.wins,
    gp: own.gpR,
    gl: own.glR,
    pfBasis: own.pfBasis,
    unknownAllocations: own.unknownAllocations,
    unknownReturns: own.unknownReturns,
    unknownReturnTotals: own.unknownReturnTotals,
  };
}
const RANGE_OF_TAG = {
  mc: "Micro",
  mn: "Minimal",
  mp: "Minimal plus",
  sh: "Short",
  gn: "General",
  lg: "Long",
  wide: "Wide",
};
/** Config-set completeness as Markdown: per range × type, the indications with sets, the grid's cells, built, kept, not
 * built and why; the indications that built none. */
function setsMd() {
  const C = raw.engine.coverage;
  if (!C?.sets?.length) return [];
  const by = new Map();
  for (const x of C.sets) {
    const k = `${RANGE_OF_TAG[x.tag] ?? x.tag}|${x.kind}`;
    const a = by.get(k) ?? {
      inds: new Set(),
      indsBuilt: new Set(),
      grid: 0,
      built: 0,
      kept: 0,
      postGateRejected: 0,
      few: 0,
      skip: {},
    };
    a.inds.add(x.ind);
    if (x.built > 0) a.indsBuilt.add(x.ind);
    a.grid += x.grid;
    a.built += x.built;
    a.kept += x.kept;
    a.postGateRejected += x.postGateRejected ?? 0;
    a.few += x.few;
    for (const [w, n] of Object.entries(x.skip)) a.skip[w] = (a.skip[w] ?? 0) + n;
    by.set(k, a);
  }
  const rows = [...by.entries()].sort(
    (a, b) =>
      RANGE_ORDER.indexOf(a[0].split("|")[0]) - RANGE_ORDER.indexOf(b[0].split("|")[0]) ||
      (a[0] < b[0] ? -1 : 1),
  );
  return [
    ``,
    `## Config sets: completeness (${C.allSets ? "grid.allSets: every evaluated pair, every cell" : "the Base gate decides which pairs and targets build"})`,
    ``,
    `Every indication × range × strategy type: the grid's cells (target × stop × trail × hold), built (simulated), kept before the pre-run range gate, rejected by that gate, eligible after it, dropped for too few closes (the range gate's last N can never be met), and not built by reason (baseRange: the pair did not pass Base in that range; baseTarget: the target did not pass Base; duplicate: two grid cells map onto one config on a slow lane).`,
    ``,
    `| range | type | indications (with sets) | grid cells | built | kept before gate | gate rejected | eligible | too few closes | not built |`,
    `|---|---|---:|---:|---:|---:|---:|---:|---:|---|`,
    ...rows.map(([k, a]) => {
      const [rg, kind] = k.split("|");
      const nb =
        Object.entries(a.skip)
          .map(([w, n]) => `${w} ${n}`)
          .join(" · ") || "–";
      return `| ${rg} | ${kind} | ${a.inds.size} (${a.indsBuilt.size}) | ${a.grid} | ${a.built} | ${a.kept} | ${a.postGateRejected} | ${a.kept - a.postGateRejected} | ${a.few} | ${nb} |`;
    }),
    ``,
    `Engine indications Base evaluated that built no set: ${C.noSets.length}${C.noSets.length ? ` (${C.noSets.slice(0, 40).join(", ")}${C.noSets.length > 40 ? ", …" : ""})` : ""}.`,
  ];
}
/** The heatmaps as Markdown: per range, target (columns) × stop ratio (rows), PF unit (closes), pooled over types and
 * trails — every config computed, the configs that passed their evaluation, the orders executed. */
function heatMd() {
  const H = raw.tapeAgg?.heat;
  if (!H?.length) return [];
  const out = [
    ``,
    `## Heatmaps: target × stop per range (PF unit, closes; every type and trail together)`,
  ];
  const pf = (gp, gl, n) => (!n ? "–" : gl > 0 ? (gp / gl).toFixed(2) : gp > 0 ? "∞" : "–");
  const RO = ["Micro", "Minimal", "Minimal plus", "Short", "General", "Long", "Wide"];
  for (const rg of [...new Set(H.map((c) => c.range))].sort(
    (a, b) => ((RO.indexOf(a) + 99) % 99) - ((RO.indexOf(b) + 99) % 99),
  )) {
    const cs = H.filter((c) => c.range === rg);
    const tps = [...new Set(cs.map((c) => c.tp))].sort((a, b) => a - b);
    const sls = [...new Set(cs.map((c) => c.slx))].sort((a, b) => a - b);
    const cellAt = (part, tp, sl) => {
      const z = { n: 0, gp: 0, gl: 0, cfgs: 0 };
      for (const c of cs) {
        if (c.tp !== tp || c.slx !== sl) continue;
        const x =
          part === "exec" ? heatExec[`${c.range}|${c.kind}|${c.tp}|${c.slx}|${c.trx}`] : c[part];
        if (!x) continue;
        z.n += x.n;
        z.gp += x.gp;
        z.gl += x.gl;
        z.cfgs += x.cfgs ?? 0;
      }
      return z.n ? `${pf(z.gp, z.gl, z.n)} (${z.n})` : "–";
    };
    for (const [part, label] of [
      ["all", "every config computed"],
      ["passed", "configs that passed their evaluation"],
      ["exec", "orders executed"],
    ]) {
      out.push(
        ``,
        `### ${rg} — ${label}`,
        ``,
        `| stop ÷ target | ${tps.map((t) => `tp ${t} %`).join(" | ")} |`,
        `|---|${tps.map(() => "---:").join("|")}|`,
      );
      for (const sl of sls)
        out.push(`| ${sl}× | ${tps.map((t) => cellAt(part, t, sl)).join(" | ")} |`);
    }
  }
  return out;
}
if (raw.tapeAgg?.heat) {
  const known = new Set(
    raw.tapeAgg.heat.map((c) => `${c.range}|${c.kind}|${c.tp}|${c.slx}|${c.trx}`),
  );
  check(
    "heatmap: the executed engine orders of every cell add up to the engine's orders with a cell",
    trades.filter(
      (x) =>
        !isSig(x) && heatCellOfId(x.cfg) && sessionAllocation(x, sized.units, orderKey) !== "zero",
    ).length,
    Object.values(heatExec).reduce((a, e) => a + e.n, 0),
  );
  check(
    "heatmap: every executed cell is a computed cell",
    0,
    Object.keys(heatExec).filter((k) => !known.has(k)).length,
  );
}

// processing coverage: every combo evaluated at Base, every indication kind, every strategy type and range on has
// config sets, signals processed (runs from before the coverage record skip these)
const cov = raw.engine.coverage;
if (cov) {
  check(
    "coverage: every combo evaluated at Base (engine + signal + independent Exit)",
    cov.expectedCombos,
    cov.evaluated,
  );
  const kindsSeen = cov.kindsAll.filter((k) => (cov.byKind[k]?.evaluated ?? 0) > 0).length;
  check("coverage: every indication kind evaluated", cov.kindsAll.length, kindsSeen);
  const tg = cov.toggles ?? {};
  const typesOn = [
    ["normal", tg.normal || tg.block],
    // as the engine's kindExecutable: a trailing config executes with Normal or Block on
    ["trailing", tg.trailing && (tg.normal || tg.block)],
    ["dca", tg.dca && !tg.dcaActive],
    ["dca-active", tg.dca && tg.dcaActive],
    ["axis", tg.axis],
  ].filter(([, on]) => on);
  // Signal configurations are their own admission path, not engine Base sets. Keep them visible in cov.tapes while
  // comparing engine set completeness against engine tapes only.
  const engineTapes = cov.engineTapes ?? cov.tapes ?? {};
  const signalTapes = cov.signalTapes ?? cov.tapes ?? {};
  const splitTapeStats = !!cov.engineTapes && !!cov.signalTapes;
  const hasSignalsInBase = (cov.signalCombos ?? 0) > 0 || (cov.byKind?.signal?.evaluated ?? 0) > 0;
  const tapeRows = Object.values(engineTapes);
  const hasSeatableTapeCounts = tapeRows.every((v) => Number.isFinite(v.activeConfigs));
  const engineSets = (cov.sets ?? []).filter(x => !isSignalInd(x.ind ?? ""));
  const signalSets = (cov.sets ?? []).filter(x => isSignalInd(x.ind ?? ""));
  const coverageTypes = new Set([...typesOn.map(([t]) => t), ...engineSets.map(x => x.kind)]);
  for (const t of coverageTypes) {
    if (!hasSeatableTapeCounts || !Array.isArray(cov.sets) || (!splitTapeStats && hasSignalsInBase))
      continue;
    const expected = engineSets.filter((x) => x.kind === t).reduce((a, x) => a + x.kept - (x.postGateRejected ?? 0), 0);
    const actual = Object.entries(engineTapes)
      .filter(([k]) => k.startsWith(`${t}|`))
      .reduce((a, [, v]) => a + v.activeConfigs, 0);
    check(`coverage: strategy type ${t} active tapes match kept sets`, expected, actual);
  }
  // Signal Exit has its own builder records; it cannot inflate ordinary engine completeness.
  if (splitTapeStats && Array.isArray(cov.sets)) {
    for (const kind of new Set(signalSets.map(x => x.kind))) {
      const rows = Object.entries(signalTapes).filter(([key]) => key.startsWith(`${kind}|`));
      if (!rows.every(([, row]) => Number.isFinite(row.activeConfigs))) continue;
      const expected = signalSets.filter(x => x.kind === kind)
        .reduce((n, x) => n + x.kept - (x.postGateRejected ?? 0), 0);
      check(`coverage: signal strategy type ${kind} active tapes match kept sets`, expected,
        rows.reduce((n, [, row]) => n + row.activeConfigs, 0));
    }
  }
  if (signalsOn && (raw.settings.effective?.signals ?? raw.settings.signals)?.trailingOnly?.enabled) {
    const n = Object.entries(signalTapes)
      .filter(([k]) => k.startsWith("trailing-only|"))
      .reduce((a, [, v]) => a + v.configs, 0);
    check("coverage: signal Trailing only configs have tapes", 1, n > 0 ? 1 : 0);
  }
  for (const [tag, on] of Object.entries(cov.ranges ?? {})) {
    if (!on) continue;
    if (hasSeatableTapeCounts && Array.isArray(cov.sets) && (splitTapeStats || !hasSignalsInBase)) {
      const active = Object.entries(engineTapes)
        .filter(([k]) => k.endsWith(`|${tag}`))
        .reduce((a, [, v]) => a + v.activeConfigs, 0);
      const kept = engineSets.filter((x) => x.tag === tag).reduce((a, x) => a + x.kept - (x.postGateRejected ?? 0), 0);
      check(`coverage: range ${tag} active tapes match kept sets`, kept, active);
    }
  }
  if (signalsOn)
    check("coverage: signal combos evaluated", 1, (cov.byKind.signal?.evaluated ?? 0) > 0 ? 1 : 0);
  // config sets: every grid cell of every indication × range × type is accounted for (built, or not built with its
  // reason), and every built one is kept or dropped for too few closes
  if (cov.sets?.length) {
    const sk = (x) => Object.values(x.skip).reduce((a, n) => a + n, 0);
    check(
      "config sets: every grid cell accounted (built + not built = grid)",
      cov.sets.reduce((a, x) => a + x.grid, 0),
      cov.sets.reduce((a, x) => a + x.built + sk(x), 0),
    );
    check(
      "config sets: every built config kept or dropped for too few closes",
      cov.sets.reduce((a, x) => a + x.built, 0),
      cov.sets.reduce((a, x) => a + x.kept + x.few, 0),
    );
    if (cov.allSets) {
      check(
        "config sets complete (grid.allSets): no cell held back by the Base gate",
        0,
        cov.sets.reduce((a, x) => a + (x.skip.baseRange ?? 0) + (x.skip.baseTarget ?? 0), 0),
      );
      check(
        "config sets complete (grid.allSets): every evaluated engine indication built its sets",
        0,
        cov.noSets.length,
      );
    }
  }
  // Execution is conditional on a causal seat producing a run entry. Empty ranges are valid when Base or the later
  // validation admitted no configs; a no-trade sample must not fail a strategy-activity assertion.
  const takenByRange = {};
  for (const step of raw.stepsByRange ?? [])
    for (const [tag, v] of Object.entries(step.byRange ?? {}))
      takenByRange[tag] = (takenByRange[tag] ?? 0) + (v.taken ?? 0);
  if (cov.tapes)
    for (const t of coverageTypes) {
      const n =
        trades.filter((x) => (x.kind ?? "normal") === t).length +
        openEnd.filter((x) => (x.kind ?? "normal") === t).length;
      const configs = Object.entries(cov.tapes)
        .filter(([k]) => k.startsWith(`${t}|`))
        .reduce((a, [, v]) => a + v.configs, 0);
      check(
        `execution: strategy type ${t} output has config tapes`,
        0,
        Number(n > 0 && configs === 0),
      );
    }
  const byTag = new Map();
  for (const x of [...trades, ...openEnd]) {
    const k = isSignalInd(x.cfg.split("|")[1] ?? "") ? "sig" : rangeOfId(x.cfg);
    byTag.set(k, (byTag.get(k) ?? 0) + 1);
  }
  for (const [tag, on] of Object.entries(cov.ranges ?? {})) {
    if (!on) continue;
    const n = byTag.get(tag) ?? 0;
    const expected = (takenByRange[tag] ?? 0) > 0;
    check(
      `execution: range ${tag} output matches accepted entries`,
      Number(expected),
      Number(n > 0),
    );
  }
  if (signalsOn) {
    const n = byTag.get("sig") ?? 0;
    const expected = (takenByRange.sig ?? 0) > 0;
    check("execution: signal output matches accepted entries", Number(expected), Number(n > 0));
  }
}
// memory: the reported compute ran on the full settings (a memory fallback leaves the micro / minimal ranges out)
const memRec = raw.engine.mem;
if (memRec) {
  const lvl = memRec.computeLevel ?? memRec.fallback ?? 0;
  check(
    "memory: the reported compute ran at the full level (no memory fallback)",
    0,
    lvl,
    lvl === 0,
  );
}
{
  // the hour × type table partitions both funded closes and virtual closes, which can differ when
  // sizing/caps assign zero notional to a close.
  let badFunded = 0;
  let badVirtual = 0;
  for (const h of hours) {
    const xs = trades.filter((x) => x.exitT > h.t && x.exitT <= h.t + H);
    const funded = curveStats(xs).n;
    const byType = types.map((r) => xs.filter((x) => typeOf(x) === r.key));
    if (byType.reduce((a, ys) => a + curveStats(ys).n, 0) !== funded) badFunded++;
    if (byType.reduce((a, ys) => a + ys.length, 0) !== xs.length) badVirtual++;
  }
  check(
    "hour × type: funded type columns add up to funded orders closed, every hour",
    0,
    badFunded,
    badFunded === 0,
  );
  check(
    "hour × type: type columns add up to virtual closes, every hour",
    0,
    badVirtual,
    badVirtual === 0,
  );
}
const checksOk = checks.every((c) => c.ok);

// ── 5. the report objects ────────────────────────────────────────────────────────────────────────────────────
const T = {
  orders: tot.n,
  fundedOrders: tot.fundedOrders,
  zeroAllocatedOrders: tot.zeroAllocatedOrders,
  unknownAllocations: tot.unknownAllocations,
  virtual: tot.virtual,
  positions: fundedCounts.closedPositions,
  settledSlicePositions: tot.positions,
  pf: tot.pf,
  exactPf: tot.exactPf,
  pfState: tot.pfState,
  pfConvention: tot.pfConvention,
  cashPf: tot.cashPf,
  cashPfDiagnostic: tot.cashPfDiagnostic,
  pfR: tot.pf,
  noLoss: tot.noLoss,
  pfBasis: tot.pfBasis,
  unknownReturns: tot.unknownReturns,
  unknownReturnTotals: tot.unknownReturnTotals,
  cashBasis: tot.cashBasis,
  gpR: tot.gpR,
  glR: tot.glR,
  netU: tot.netU,
  mddU: tot.mddU,
  // the same book at a FIXED unit (no compounding): unit = start balance × pct (equityPct) or the fixed notional
  fixedUnit: sizing.mode === "fixed" ? notional : balance0 * sizing.pct,
  eqMin: Math.min(balance0, ...hours.map((h) => h.eqMin)),
  ruinT,
  gp: tot.gp,
  gl: tot.gl,
  net: tot.net,
  netPct: tot.net / balance0,
  wins: tot.wins,
  losses: tot.losses,
  wr: tot.wr,
  ddtH: tot.ddtH,
  ddr: tot.ddr,
  closedMdd: tot.mdd,
  balanceEnd: balance0 + tot.net,
  equityMaxDd: maxDd,
  equityMaxDdPct: maxDdPct,
  equityDdr: tot.net > 0 ? maxDd / tot.net : null,
  equityDdtMaxH: eqDdtMax / H,
  avgOpenOrders: tl.avgOrders,
  maxOpenOrders: tl.maxOrders,
  avgOpenPositions: tl.avgPositions,
  maxOpenPositions: tl.maxPositions,
  occupancyBasis: "native-virtual-orders",
  openedOrders: fundedInBook.length,
  fundedCounts: { ...fundedCounts, basis: "funded-modeled-allocations" },
  virtualOpenedOrders: inBook.length,
  fundedOccupancy: { ...fundedTimeline, basis: "funded-modeled-allocations" },
  marginMax: Math.max(0, ...hours.map((h) => h.marginMax)),
  greenHours: fullHours.filter((h) => h.net > 0).length,
  redHours: fullHours.filter((h) => h.net < 0).length,
  flatHours: fullHours.filter((h) => h.net === 0).length,
  fullHours: fullHours.length,
  partialHour: partialHours[0]
    ? { minutes: partialHours[0].minutes, net: partialHours[0].net }
    : null,
  // equity at the end: the balance plus the positions still open at the end marked to market at the last close
  equityEnd: eqLast,
  openEnd: {
    recorded: openEndRecorded,
    orders: openEnd.length,
    fundedOrders: fundedOpenEnd.length,
    fundedPositions: fundedCounts.openPositions,
    zeroAllocatedOrders: openEnd.filter(x => sessionAllocation(x, sized.units, orderKey) === "zero").length,
    unknownAllocations: openEnd.filter(x => sessionAllocation(x, sized.units, orderKey) === "unknown").length,
    countBasis: "native-virtual-orders",
    positions: new Set(openEnd.map((o) => `${o.sym}|${o.side > 0 ? 1 : -1}`)).size,
    // marked at the last close of the run (the last minute's mark)
    mtm: hours.at(-1)?.openAtEnd?.mtm ?? 0,
    rule: raw.openEndRule ?? null,
  },
  // the live caps applied to the $ book, and the same book without them
  caps: {
    ...caps,
    capped: sized.capped,
    scaled: sized.scaled,
    cappedOpen: sized.cappedOpen,
    scaledOpen: sized.scaledOpen,
    byPosition: sized.byPosition,
    byExposure: sized.byExposure,
    // free margin (exchange-like): orders scaled or refused because the equity could not carry their margin
    margin: marginRule,
    marginFloor,
    byMargin: sized.byMargin,
  },
  uncapped: bookUncapped,
  // margin above the equity: the leverage could not carry the book
  feasible: marginOver.minutes === 0,
  marginOver,
};

/**
 * A group of simulated closed orders: primary net return PF, normalized base-$1 cash PF, and sized-dollar PF; DDT on the group's $ curve to the
 * run end, as the headline's.
 */
const groupLegacy = (pred) => {
  const xs = trades.filter(pred);
  const c = curveStats(xs, endT);
  return {
    n: c.n,
    virtual: c.virtual,
    fundedOrders: c.fundedOrders,
    zeroAllocatedOrders: c.zeroAllocatedOrders,
    pfBasis: c.pfBasis,
    noLoss: c.noLoss,
    unknownAllocations: c.unknownAllocations,
    unknownReturns: c.unknownReturns,
    unknownReturnTotals: c.unknownReturnTotals,
    cashBasis: c.cashBasis,
    wins: c.wins,
    losses: c.losses,
    wr: c.wr,
    gp: c.gp,
    gl: c.gl,
    pf: c.pf,
    exactPf: c.exactPf,
    pfState: c.pfState,
    pfConvention: c.pfConvention,
    cashPf: c.cashPf,
    cashPfDiagnostic: c.cashPfDiagnostic,
    gpR: c.gpR,
    glR: c.glR,
    pfU: c.pfU,
    net: c.net,
    netU: c.netU,
    ddtH: c.ddtH,
  };
};
const isRaised = (x) => blockOf(x) !== "Plain";
const unitsWanted = trades.map(unitU);
const ENABLED_RANGES = [
  ["micro", "Micro"],
  ["lowRange", "Low-Range"],
  ["minimal", "Minimal"],
  ["minimalPlus", "Minimal plus"],
  ["short", "Short"],
  ["general", "General"],
  ["long", "Long"],
]
  .filter(([k]) => raw.settings.ranges?.[k])
  .map(([, l]) => l);
// A terminal PF window can reuse observations in many paths. Only count actual
// funded settlements here, once per order and without any endpoint marks.
import { execSettlementStats } from "./lib/exec-settlement.mjs";
const execSettlement = raw.processedStageProgress?.exec
  ? execSettlementStats(fundedClosed, fundedCounts, tot, curveStats)
  : null;
const report = {
  execSettlement,
  processedStageProgress: raw.processedStageProgress ?? null,
  processedValidationProgress: (raw.validationSummary ?? [])
    .filter(x => x.processedValidation)
    .map(x => ({ t: x.t, stages: x.processedValidation })),
  evidence: {
    kind: "simulated",
    pfBasis: "net-returns",
    cashPf:
      "normalized base-$1 PF on the same funded settled sample using canonical unit returns; should match Return PF",
    cashPfDiagnostic:
      "actual sized-dollar PF on the same funded settled sample; unequal funded sizes can make it differ",
    actualExecution: false,
    statisticsScope: {
      primary: "all funded settled simulated book orders, including separately qualified Signals",
      qualification:
        "engine orders require per-range Base PF qualification followed by post-Base config validation/seating; Signals retain independent activation and qualification",
      benchmark:
        "engine-only funded settled orders from the post-Base validated Base cohort; Signal orders are reported separately",
      candidatePool:
        "pre-validation/unfiltered candidate PF is diagnostic only and excluded from the Base-to-execution benchmark",
    },
    qualification: sessionQualificationEvidence(raw.qualification),
    returns: sessionReturnEvidence(raw),
    allocation: {
      basis: "native-positive-funded-settled-slices",
      fundedOrders: tot.fundedOrders,
      zeroAllocatedOrders: tot.zeroAllocatedOrders,
      unknownAllocations: tot.unknownAllocations,
      virtualOrders: trades.length,
      epsilonUsd: BOOK_NOTIONAL_EPS_USD,
    },
  },
  at: raw.at,
  study: raw.study ?? null,
  symbols: raw.symbols,
  settings: {
    ...raw.settings,
    balance0,
    notional,
    sizing,
    // the unit before the caps (pct × realized balance at entry) and as executed (after the caps)
    unitMin: unitsWanted.length ? minOf(unitsWanted) : 0,
    unitMax: unitsWanted.length ? maxOf(unitsWanted) : 0,
    unitEffMin: units.length ? minOf(units) : 0,
    unitEffMax: units.length ? maxOf(units) : 0,
    leverage,
    caps,
  },
  window: { startT, endT },
  total: T,
  // one partition (the strategy types: kind, signals apart) — the rows add up to the total; the "of which" rows
  // are subsets of it
  strategies: Object.fromEntries([
    ...types.map((r) => [r.key, groupLegacy((x) => typeOf(x) === r.key)]),
    ["total", groupLegacy(() => true)],
    ["of which Block-raised", groupLegacy(isRaised)],
    ["of which Signals", groupLegacy(isSig)],
    ["of which Engine (no signals)", groupLegacy((x) => !isSig(x))],
  ]),
  // Signals are a range of their own (signal configs carry no range tag); every enabled range listed
  ranges: Object.fromEntries(
    RANGE_ORDER.filter(
      (l) =>
        l === "Wide" ||
        l === "Signals" ||
        ENABLED_RANGES.includes(l) ||
        ranges.some((r) => r.key === l),
    ).map((l) => [l, groupLegacy((x) => rangeOfTrade(x) === l)]),
  ),
  lanes: Object.fromEntries(
    lanes.map((l) => [l.key, groupLegacy((x) => laneOfTrade(x) === l.key)]),
  ),
  presets: Object.fromEntries(
    Object.entries(raw.presets ?? {}).map(([key, value]) => [
      key,
      { ...value, stats: sessionStoredSummary(value.stats) },
    ]),
  ),
  hours,
  engine: raw.engine,
  ...raw.tapeAgg,
};

// ── 6. the engine report (markdown + json, as before) ─────────────────────────────────────────────────────────
const f2 = (x) => (Number.isFinite(x) ? x.toFixed(2) : "–");
const usd = (x) => `${x < 0 ? "-" : ""}$${Math.abs(x).toFixed(2)}`;
const hm = (t) => new Date(t).toISOString().slice(11, 16);
const hourLabel = (h) => (h.partial ? `${hm(h.t)} (partial, ${h.minutes} min)` : hm(h.t));
/** PF from gross profit / loss: "∞ (no loss)" when nothing lost (the engine's PF_NO_LOSS placeholder is no PF) */
const pfStr = (gp, gl, n = 1) =>
  !n
    ? "–"
    : !Number.isFinite(gp) || !Number.isFinite(gl)
      ? "unavailable"
      : gl > 0
        ? f2(gp / gl)
        : gp > 0
          ? "∞ (no loss)"
          : "–";
function sessionMarketDataLabel(source, details) {
  const provider =
    typeof details?.provider === "string"
      ? details.provider
      : typeof details?.source === "string"
        ? details.source
        : null;
  const origin = provider
    ? `; source: ${provider}${details?.venueParity ? `; ${details.venueParity}` : ""}`
    : "; original provider not recorded";
  if (source === "offline-cached-feed")
    return `Offline replay from the supplied cached candle feed (no market-data requests${origin}; simulated orders only; no exchange execution proof)`;
  if (source === "recorded-public-bingx")
    return "Public BingX 1m market data recorded during this run (simulated orders; no exchange execution proof)";
  if (source === "public-bingx")
    return "Public BingX 1m market data (simulated orders; no exchange execution proof)";
  return "Market-data source not recorded in this session dump (simulated orders; no exchange execution proof)";
}
const LANES = lanes.map((l) => l.key);
const tacticsLabel = `tactics ${tacticsMode}`;
const symAsked = raw.settings.symbolsAsked ?? null;
const symText =
  `${symbols} symbols` +
  (symAsked && symAsked < symbols
    ? ` (${symAsked} asked + ${symbols - symAsked} forced)`
    : symAsked && symAsked > symbols
      ? ` (${symAsked} asked)`
      : "");
const tg = raw.settings.toggles ?? {};
const strategiesOn = [
  tg.normal && "Normal",
  tg.trailing && "Trailing",
  tg.axis && "Axis",
  tg.dca && !tg.dcaActive && "DCA",
  tg.dca && tg.dcaActive && "DCA Active",
].filter(Boolean);
const blockText = tg.block
  ? ` with Block${tg.blockActive ? ` (Block Active from level ${minActive})` : ""}`
  : "";
// Historical dumps omitted wf.longH but did retain the actual selection window in evalRule.preH.
const reportPositionPolicy = raw.tapeAgg?.evalRule?.positionWindows ?? null;
const configEvaluationHistoryH = reportPositionPolicy ? null :
  raw.tapeAgg?.evalRule?.preH ??
  (Math.max(raw.settings?.wf?.longH ?? 0, raw.settings?.wf?.preH ?? 0) || null);
report.configEvaluationHistoryH = configEvaluationHistoryH;
report.configEvaluationPositionWindows = reportPositionPolicy;
const E = report.engine;
function sessionSelectionPhaseText(e) {
  const first = e.realFirstStep;
  const firstText = first
    ? `First simulated step at ${new Date(first.t).toISOString()}: ${first.engineConfigs} engine configs selected (Signal activation is separate)`
    : "First simulated-step selection not recorded in this dump";
  const current = e.paperSelectionAfterCompute;
  const paperText = current
    ? `Paper selection after compute${current.t !== null ? ` as of ${new Date(current.t).toISOString()}` : ""}: ${current.engineConfigs} engine configs + ${current.signalConfigs} Signal configs (${current.complete ? "complete" : "incomplete"} paper step)`
    : `Legacy paper/current selection snapshot: ${e.realEngine ?? e.real ?? "unknown"} engine${e.realSignal !== undefined ? ` + ${e.realSignal} Signal configs` : "/Signal configs (split not recorded)"}; initial selection not recorded`;
  return `${firstText}. ${paperText}.`;
}
const realText = sessionSelectionPhaseText(E);
const capsText = caps.on
  ? `position cap ${caps.maxPositionX}× balance per symbol × side, gross cap ${caps.maxExposureX}× balance (${caps.source})`
  : "no caps (--caps off)";
const capLine = !caps.on
  ? `**Caps:** off (--caps off): the book is sized without the live caps.`
  : `**Caps:** ${capsText} — ${T.caps.capped} orders capped to $0, ${T.caps.scaled} scaled down` +
    (openEnd.length
      ? ` (open at end: ${T.caps.cappedOpen} capped, ${T.caps.scaledOpen} scaled)`
      : "") +
    ` · binding: position cap ${T.caps.byPosition}, gross cap ${T.caps.byExposure}. ` +
    `**Without the caps:** balance ${usd(balance0)} → ${usd(bookUncapped.balanceEnd)} (${f2((bookUncapped.net / balance0) * 100)} %) · Return PF ${pfStr(bookUncapped.gpR, bookUncapped.glR, bookUncapped.n)} · cash PF (base $1) ${pfStr(bookUncapped.gpR, bookUncapped.glR, bookUncapped.n)} · sized $ PF diagnostic ${pfStr(bookUncapped.gp, bookUncapped.gl, bookUncapped.n)} · equity at end ${usd(bookUncapped.equityEnd)} · equity max drawdown ${usd(bookUncapped.equityMaxDd)} (${f2(bookUncapped.equityMaxDdPct * 100)} %) · margin used max ${usd(bookUncapped.marginMax)}${bookUncapped.marginOverMinutes ? ` · infeasible: margin exceeded equity for ${bookUncapped.marginOverMinutes} min` : ""}.`;
const marginLine = T.caps.margin
  ? ` **Free margin:** on (an order opens only with margin the realized equity${T.caps.marginFloor ? ` minus ${usd(T.caps.marginFloor)}` : ""} can carry at ${leverage}×) — ${T.caps.byMargin} orders scaled or refused for margin.`
  : " **Free margin:** off (--margin off): orders are funded whatever their margin.";
const openText = !T.openEnd.recorded
  ? "open at end: not recorded in this dump (dumped by an older core-session; the equity holds the closed orders only)"
  : `open at end: ${T.openEnd.positions} virtual positions / ${T.openEnd.orders} virtual orders (${T.openEnd.fundedOrders} funded), MTM ${usd(T.openEnd.mtm)} (${String(T.openEnd.rule ?? "upper bound").split(":")[0]}: ${String(T.openEnd.rule ?? "").startsWith("exact") ? "executed by the engine through every gate, cap and Block volume, marked to market" : "tape-level open positions of the executed configs, one unit of volume, the sim's gates not re-applied"})`;
const feasText = T.feasible
  ? ""
  : ` · **infeasible: margin exceeded equity** (${T.marginOver.minutes} min, first ${hm(T.marginOver.firstT)} UTC, max margin ÷ equity ${f2(T.marginOver.maxRatio)}×)`;
const sigOn = !!signalsOn;
const ownedStages = raw.processedStageProgress;
const ownedStagesEnabled = !!(ownedStages || raw.settings?.wfPatch?.processedStages || raw.settings?.effectiveWf?.processedStages);
const ownedHistoryText = (() => {
  const { indicatorStartT, evaluationFromT, tradeStartT } = raw.settings?.provenance ?? {};
  const baseCutT = ownedStages?.warmup?.baseCutT ?? tradeStartT;
  if (![indicatorStartT, evaluationFromT, baseCutT].every(Number.isFinite)) return "";
  const warmupH = Math.max(0, evaluationFromT - indicatorStartT) / H;
  const baseH = Math.max(0, baseCutT - Math.max(evaluationFromT, indicatorStartT)) / H;
  return ` Recorded candle timestamps span ${+warmupH.toFixed(2)} h of indicator-only warmup and ${+baseH.toFixed(2)} h of evaluated history before the Base snapshot.`;
})();
const ownedWarmup = ownedStages?.warmupActivity;
const ownedWarmupText = ownedWarmup ? ` Its ${ownedWarmup.pricedCandidates} priced candidates produced ${ownedWarmup.entries.base} modeled entries. Of these, ${ownedWarmup.closedBeforeScore.base} reaching Base, ${ownedWarmup.closedBeforeScore.main} reaching Main, ${ownedWarmup.closedBeforeScore.real} reaching Real and ${ownedWarmup.closedBeforeScore.exec} reaching Exec closed before scoring.` : "";
const ownedGrid = ownedStages?.windowGrid;
const gridActivity = ownedGrid?.activity;
const gridStages = Object.entries({ base: "Post-Base", validation: "Main", real: "Real", exec: "Exec", active: "Active" });
const gridActivityText = gridActivity ? " Modeled paths including warmup (opened / closed / held): " +
  gridStages.map(([stage, label]) => {
    const row = gridActivity[stage];
    return label + " " + [row.opened, row.closed, row.held].join(" / ");
  }).join(", ") + "." : "";
const forwardGrid = ownedGrid?.forwardPathReturns;
const forwardGridText = forwardGrid ? ` Forward modeled path returns since ${new Date(forwardGrid.fromT).toISOString()} count each admitted path. ` +
  gridStages.map(([stage, label]) => {
    const row = forwardGrid.stages[stage];
    const pf = row.noLoss ? "no losses" : row.returnPf?.toFixed(4) ?? "unavailable";
    return `${label} PF ${pf} (${row.closed} closed, ${row.held} held)`;
  }).join(", ") + "." : "";
const ownedGridText = ownedGrid
  ? ` Each stage denominator includes its config × symbol × direction × window paths. Path choices per stage are Base ${ownedGrid.choices.base}, Main ${ownedGrid.choices.validation}, Real ${ownedGrid.choices.real} and Exec ${ownedGrid.choices.exec}. Separate opposite orders reached Main ${ownedGrid.inverseEntries} times and Exec ${ownedGrid.inverseExecEntries} times. ${ownedGrid.oppositeSourceMissing} negative Main path decisions lacked a separately priced source.${gridActivityText}${forwardGridText}`
  : "";
const stageCoverageText = (label, c) => {
  const m = validationProgressOf(c?.passingWindows, ownedStages.at, "modeled-processed-context");
  if (!m) return `${label}: unavailable`;
  const rate = 100 * m.passed / m.evaluated;
  const percent = m.evaluated ? (rate > 0 && rate < 0.01 ? rate.toPrecision(3) : rate.toFixed(2)) + "%" : "unavailable";
  const acceptedPf = value => value == null ? "unavailable" : value.toFixed(4);
  const pf = m.noLoss ? "no losses" : acceptedPf(m.setPf?.finiteMean);
  const pooled = m.noLoss ? "no losses" : acceptedPf(m.pooledPf);
  const parent = c.parentBlocked ? ` (${c.parentBlocked} with a non-qualifying predecessor)` : "";
  const opposite = c.oppositeSourceUnavailable ? ` (${c.oppositeSourceUnavailable} with no opposite Main source)` : "";
  const state = c.contexts === undefined ? "" : ` insufficient ${c.insufficient}${parent}, failed ${c.failed}, unknown ${c.unknown}${opposite};`;
  return `${label}: ${m.passed} / ${m.evaluated} contexts qualified (${percent});${state} pooled passing-window PF ${pooled}, validated set mean PF ${pf}, no-loss contexts ${m.setPf?.noLossSets ?? "unavailable"}`;
};
const execSettlementText = execSettlement
  ? " Exec outcomes in the scored interval include " + execSettlement.settledOrders +
    " funded closes across " + execSettlement.distinctOnsets + " symbol/side/time entries and " +
    execSettlement.tradedSymbols + " symbols, " + execSettlement.closedPositions + " closed positions and " +
    execSettlement.heldOrders + " held orders. Settled unit PF " +
    (execSettlement.unitPf?.toFixed(4) ?? "unavailable") + ", sized cash PF " +
    (execSettlement.cashPf?.toFixed(4) ?? "unavailable") +
    ". Historical passing windows can share closes across paths."
  : "";
const ownedStagesText = !ownedStagesEnabled ? "" : ownedStages
  ? `End-of-run owned modeled stages — ${ownedStages.base ? `${stageCoverageText("Base", ownedStages.base)}; ` : ""}${stageCoverageText("Main", ownedStages.validation)}; ${stageCoverageText("Real", ownedStages.real)}${ownedStages.exec ? `; ${stageCoverageText("Exec", ownedStages.exec)}` : ""}${ownedStages.finalShort20 ? ` · ${stageCoverageText("Final Short 20", ownedStages.finalShort20)}` : ""}. Funded execution and hourly results have their own cohorts.${execSettlementText}${ownedHistoryText}${ownedGridText}${ownedStages.warmup ? ` Modeled stage warmup ran from ${new Date(ownedStages.warmup.fromT).toISOString()} to ${new Date(ownedStages.warmup.untilT).toISOString()} against a Base snapshot cut at ${new Date(ownedStages.warmup.baseCutT).toISOString()}; historical positions do not spend the reported funded account.` : ""}${ownedWarmupText}${ownedStages.reportDetail === "summary-only" ? " The modeled per-set checkpoint was not retained in this summary-only run." : ""}`
  : "Owned modeled-stage aggregates were not retained in this archived session; do not infer them from the historical configuration checks.";
const lines = [
  `# Simulated trading session — ${symText}, ${preH} h pre-historic + ${runH} h run (${tacticsLabel}, signals ${sigOn ? "on" : "off"})`,
  ``,
  `${sessionMarketDataLabel(raw.settings.marketDataSource, raw.settings.marketDataDetails)}. Timeframe lanes ${report.settings.lanes.join(" / ")} min set (independent + combined; traded: ${LANES.join(", ") || "none"}), strategies ${strategiesOn.join(", ") || "none"}${blockText}${sigOn ? ", signals" : ""}. ` +
    `${sigOn ? `${signalHistoryText(raw.settings)} ` : ""}` +
    `Balance ${usd(balance0)}; ${sizing.mode === "fixed" ? `each order volume unit = ${usd(notional)} notional` : `each order volume unit = ${(sizing.pct * 100).toFixed(1)} % of the realized account balance at entry (${usd(report.settings.unitMin)}–${usd(report.settings.unitMax)} before volume factors)`} at ${leverage}×; ${(cost * 100).toFixed(2)} % round-trip cost on every close. ` +
    `Window ${new Date(startT).toISOString().slice(0, 16)} → ${new Date(endT).toISOString().slice(0, 16)} UTC. ${baseSummaryText(E)}${E.baseBuilt ? ` (+${E.baseBuilt} built for measurement, grid.allSets — not validated)` : ""} — per range, passed / evaluated pairs · applied Base PF floor and passed-pair PF scores: ${baseRangeText(E)}; Main ${E.mainPairs} pairs, ${E.tapes} tapes. ${realText} Compute ${Math.round(E.computeMs / 1000)} s. The combined account PF includes both Base-qualified engine orders and separately activated Signal orders; the Base-to-execution benchmark is engine-only, and Signal PF is separate. Pre-validation candidate-pool PF is diagnostic. ${raw.settings.wf?.causalBase ? "Causal: Base / Main / Real ranked on the history before the run." : "Look-ahead: Base / Main / Real ranked on every bar up to the end (the run is partly in-sample)."}`,
  ``,
  `**Simulated result (live sizing replay, ${capsText}):** balance ${usd(balance0)} → ${usd(T.balanceEnd)} (${f2(T.netPct * 100)} %, closed orders) · equity at end ${usd(T.equityEnd)} (${openText}) · Return PF ${pfStr(T.gpR, T.glR, T.orders)} · cash PF (base $1) ${pfStr(T.gpR, T.glR, T.orders)} · sized $ PF diagnostic ${pfStr(T.gp, T.gl, T.orders)} · ${T.fundedCounts.openedPositions} funded positions / ${T.openedOrders} orders opened (${T.fundedCounts.closedPositions} positions / ${T.orders} orders settled; ${T.fundedCounts.openPositions} positions / ${T.openEnd.fundedOrders} orders still open) · ${T.virtual.n} virtual closes (${T.zeroAllocatedOrders} zero allocations) · WR ${f2(T.wr * 100)} % · DDT (closed trades, $) ${f2(T.ddtH)} h · DDR ${T.ddr === null ? "– (net ≤ 0)" : f2(T.ddr)} · equity max drawdown ${usd(T.equityMaxDd)} (${f2(T.equityMaxDdPct * 100)} %) · margin used max ${usd(T.marginMax)} · funded open avg ${f2(T.fundedOccupancy.avgPositions)} pos / ${f2(T.fundedOccupancy.avgOrders)} orders (peak ${T.fundedOccupancy.maxPositions} / ${T.fundedOccupancy.maxOrders})${feasText}`,
  ``,
  report.evidence.qualification.note,
  report.evidence.returns.note,
  ``,
  ...signalHistMd(E, raw.settings),
  capLine + marginLine,
  `**Virtual diagnostic:** ${T.virtual.n} closes · Return PF ${pfStr(T.virtual.gpR, T.virtual.glR, T.virtual.n)} before funding allocation; ${T.zeroAllocatedOrders} zero allocations and ${T.unknownAllocations} unknown allocations. Position episodes and explicitly virtual counts describe the native virtual book. Funded opening/settlement totals and headline occupancy use verified allocations; PF uses funded settled orders.`,
  baseGateMd(E),
  baseWhyMd(E),
  ...(ownedStagesEnabled ? [`**Owned modeled stages:** ${ownedStagesText} Hourly configuration checks below use raw historical tapes, not the owned processed-stage book.`, ``] : []),
  ownedStagesEnabled ? afterBaseMd(E, raw.tapeAgg, trades)
    .replace("After each evaluation: PF and sets validated", "Historical config checks and funded execution")
    .replace("Validation: the sets validated at the run start", "Historical checks: the configs passing their raw-history gates at the run start")
    .replace("Validation percentages use", "Historical config percentages use")
    .replace("post-Base validation PF", "historical config-validation PF")
    .replace("sets validated (%)", "historical configs passed (%)") : afterBaseMd(E, raw.tapeAgg, trades),
  stepsRangeMd(raw.stepsByRange),
  `## Hour by hour`,
  ``,
  `| hour (UTC) | virtual positions / owned orders closed | wins / losses | Return PF | cash PF (base $1) | sized $ PF diagnostic | WR | net | balance | equity (end) | equity low | equity max DD % (so far) | DD time now (h, equity) | margin max | virtual open pos / orders |`,
  `|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|`,
  ...hours.map(
    (h) =>
      `| ${hourLabel(h)} | ${h.posClosed} / ${h.orders} | ${h.wins} / ${h.losses} | ${pfStr(h.gpR, h.glR, h.orders)} | ${pfStr(h.gp, h.gl, h.orders)} | ${h.orders ? Math.round(h.wr * 100) + " %" : "–"} | ${usd(h.net)} | ${usd(h.balance)} | ${usd(h.eqEnd)} | ${usd(h.eqMin)} | ${f2(h.maxDdPct * 100)} % | ${f2(Math.max(0, h.ddNowH))} | ${usd(h.marginMax)} | ${h.openPosEnd} / ${h.openEnd} |`,
  ),
  ``,
  `**Last hour (${hourLabel(hours.at(-1) ?? { t: startT, minutes: 0 })}):** ${openText}; equity at the end ${usd(T.equityEnd)} = balance ${usd(T.balanceEnd)} + MTM ${usd(T.equityEnd - T.balanceEnd)}.`,
  ``,
  `**Hours positive:** ${T.greenHours} of ${T.fullHours} full hours · flat ${T.flatHours} · negative ${T.redHours}` +
    (T.partialHour
      ? ` (partial last hour, ${T.partialHour.minutes} min, not counted: net ${usd(T.partialHour.net)})`
      : ""),
  ``,
  `*DD time now* = time since the equity (open positions marked to market) last stood at its peak, at the end of the hour; *DDT (closed trades)* in the result line is the drawdown time of the closed-trade curve. *Return PF* and *cash PF (base $1)* use the same canonical unit returns and should match; *sized $ PF diagnostic* = gross realized cash gains ÷ losses on those same orders after actual sizing; ∞ (no loss) = no losing order.`,
  ``,
  `## Hour by hour per timeframe lane (orders · Return PF · net $)`,
  ``,
  `| hour (UTC) | ${LANES.join(" | ")} |`,
  `|---|${LANES.map(() => "---:").join("|")}|`,
  ...hours.map((h) => {
    const xs = trades.filter((x) => x.exitT > h.t && x.exitT <= h.t + H);
    return `| ${hourLabel(h)} | ${LANES.map((l) => {
      const ys = xs.filter((x) => laneOfTrade(x) === l);
      if (!ys.length) return "–";
      const c = curveStats(ys);
      return `${c.n} · ${pfStr(c.gpR, c.glR, c.n)} · ${usd(c.net)}`;
    }).join(" | ")} |`;
  }),
];
// hour × type: ONE partition (the strategy types: kind, signals apart) so the type columns add up to the orders
// closed in the hour; Block-raised and Signals as "of which" subsets
const TYPE_COLS = [
  ...types.map((r) => [r.key, (x) => typeOf(x) === r.key]),
  ["of which Block-raised", isRaised],
  ["of which Signals", isSig],
];
lines.push(
  ``,
  `## Hour by hour per type (funded orders · Return PF · WR · net $)`,
  ``,
  `The strategy columns partition funded orders; virtual closes also include zero-allocated closes. *Of which* columns are subsets of the funded orders.`,
  ``,
  `| hour (UTC) | funded orders closed | virtual closes | ${TYPE_COLS.map(([k]) => k).join(" | ")} |`,
  `|---|---:|---:|${TYPE_COLS.map(() => "---:").join("|")}|`,
  ...hours.map((h) => {
    const xs = trades.filter((x) => x.exitT > h.t && x.exitT <= h.t + H);
    const c = curveStats(xs);
    return `| ${hourLabel(h)} | ${c.n} | ${c.virtual.n} | ${TYPE_COLS.map(([, f]) => {
      const ys = xs.filter(f);
      if (!ys.length) return "–";
      const c = curveStats(ys);
      return `${c.n} · ${pfStr(c.gpR, c.glR, c.n)} · ${Math.round(c.wr * 100)} % · ${usd(c.net)}`;
    }).join(" | ")} |`;
  }),
);
if (E.liveValidation) {
  const live = E.liveValidation;
  const since = Number.isFinite(live.since) ? new Date(live.since).toISOString() : "not recorded";
  lines.push(
    ``,
    `## Post-Base paper Live gate`,
    ``,
    `The paper entry stage independently checks each selected config's own last ${live.lastN} settled post-Base execution closes since ${since} against the stricter of its range PF floor and the Live PF floor. At the final paper step, ${live.judged} config windows had enough closes to be judged: ${live.passing} passed and ${live.paused} were paused; ${live.skipped} new entry candidates were rejected by this gate. Exchange closes used: ${live.onExchange ?? 0}. Group last-N: ${live.groupLastN ?? 0}.`,
    ``,
    `The hourly order and PF tables above describe the causal walk-forward simulation. They are not rewritten by this later paper-stage gate; this section reports the gate's separate progress and skips.`,
  );
}
// stage funnel, hour by hour: unit PF (every order at one unit, after the cost) of the closes at each stage
if (raw.funnel) {
  const F = raw.funnel;
  const cell = (c) => (c && c.n ? `${c.n} · ${pfStr(c.gp, c.gl, c.n)}` : "–");
  const sum = (arr) =>
    arr.reduce((a, c) => ({ n: a.n + c.n, w: a.w + c.w, gp: a.gp + c.gp, gl: a.gl + c.gl }), {
      n: 0,
      w: 0,
      gp: 0,
      gl: 0,
    });
  const unit = (xs) => {
    const c = { n: 0, w: 0, gp: 0, gl: 0 };
    for (const x of xs) {
      const r = unitR(x);
      c.n++;
      if (r > 0) {
        c.w++;
        c.gp += r;
      } else c.gl -= r;
    }
    return c;
  };
  const exAt = (i) =>
    trades.filter((x) => x.exitT > startT + i * H && x.exitT <= startT + (i + 1) * H);
  const kindIs = (k) => (x) => !isSig(x) && kindOfTrade(x) === k;
  const COLS = [
    ["candidate pool (pre-validation)", (i) => F.pool[i]],
    ["pool Normal", (i) => F.poolNormal[i]],
    ["pool Trailing", (i) => F.poolTrailing[i]],
    ["pool Trailing only", (i) => F.poolTrailingOnly[i]],
    ["post-Base config-pass instances (hourly; may repeat)", (i) => F.seated[i]],
    ["post-gate virtual closes (pre-funding)", (i) => unit(exAt(i))],
    ["virtual Normal", (i) => unit(exAt(i).filter(kindIs("normal")))],
    ["virtual Trailing", (i) => unit(exAt(i).filter(kindIs("trailing")))],
    ["virtual Trailing only", (i) => unit(exAt(i).filter(kindIs("trailing-only")))],
    ["virtual Block-raised", (i) => unit(exAt(i).filter(isRaised))],
    ["virtual Signals", (i) => unit(exAt(i).filter(isSig))],
  ];
  const tot = (f) => sum(Array.from({ length: F.nH }, (_, i) => f(i)));
  const k = F.counts ?? {};
  lines.push(
    ``,
    `## Stage funnel, hour by hour (post-gate virtual closes · one-unit PF)`,
    ``,
    `Base (each pair at its default protect and its ranges' cells): ${k.basePairs ?? "?"} engine pairs evaluated, ${k.basePassed ?? "?"} passed (any range)${E.signals?.representativeBaseGate ? "; gated Signal pairs are included in the status totals" : "; Signal pairs are measured separately"}. Later stages: *candidate pool* = every config of the Base-passed pairs (${k.poolConfigs ?? "?"} tapes; diagnostic, before config validation), Normal / Trailing / Trailing only apart; *post-Base config passes* = ${k.seatedConfigs ?? "?"} distinct configs passed at least one causal config-evaluation step across the window (a config can pass again in a later hour; the hourly row below counts those repeat pass instances). At run start, use the separate config-evaluation denominator/pass count and first simulated-step selection when recorded; the later paper/current selection is a separate snapshot; *post-gate virtual closes* = simulated trades that passed the causal config, coordination, caps and Block gates, before account funding/allocation. This count can include zero-allocated trades; funded settled orders and their PF are reported separately above. One-unit PF is every virtual close normalized to one unit after the ${((raw.settings?.cost ?? RT_COST) * 100).toFixed(2)} % cost. ${reportPositionPolicy ? `Config evaluation uses complete own positions: Main N ${reportPositionPolicy.main}, Real N ${reportPositionPolicy.real}, Entry N ${reportPositionPolicy.entry}; range/config overrides apply. History availability remains separate.` : `Config-evaluation history is ${configEvaluationHistoryH ?? "unknown"} h (max of longH and preH); Base history is reported separately.`}${!reportPositionPolicy && raw.settings?.replaySelectionHours != null ? ` Replay-only selection-window override: ${raw.settings.replaySelectionHours} h; it does not change normal runtime settings.` : ""} ${reportPositionPolicy ? `Each entry needs its own complete Entry N ${reportPositionPolicy.entry}; legacy window controls are inactive.` : raw.settings?.wf?.lastN > 0 ? `Additional causal config entry check: each candidate needs the prior ${raw.settings.wf.lastN} closes of its exact config at PF ≥ max(${raw.settings.wf.lastNMinPf}, its range floor); no future closes are used.` : "The additional per-config entry last-N check is off (wf.lastN = 0); configEval still validates configs before seating."}${raw.settings?.live?.replaySinceT != null ? ` Separate post-Base paper Live-entry replay: last ${raw.settings.live.liveLastN} closes per config${raw.settings.live.liveGroupLastN ? ` and last ${raw.settings.live.liveGroupLastN} pooled closes per range` : ""}, from ${new Date(raw.settings.live.replaySinceT).toISOString()}; see the Live gate section for judged and rejected counts.` : "Native liveLastN is not replayed unless --live-since is set."}${k.causalBase ? "" : " Base and the candidate pool use the full history (in-sample for the run); seated / executed are causal."}`,
    ``,
    `| hour (UTC) | ${COLS.map(([c]) => c).join(" | ")} |`,
    `|---|${COLS.map(() => "---:").join("|")}|`,
    ...Array.from(
      { length: F.nH },
      (_, i) => `| ${hm(startT + i * H)} | ${COLS.map(([, f]) => cell(f(i))).join(" | ")} |`,
    ),
    `| **total** | ${COLS.map(([, f]) => `**${cell(tot(f))}**`).join(" | ")} |`,
  );
  if (raw.settings?.replayMinGreen != null)
    lines.push(
      "",
      "Replay-only minimum green-hour fraction for config selection: " +
        Math.round(raw.settings.replayMinGreen * 100) +
        "% of the selection window. This bounded offline override does not change normal runtime settings.",
    );
}
const stratRow = ([k, v]) =>
  `| ${k} | ${v.n} | ${v.wins} / ${v.losses} | ${pfStr(v.gpR, v.glR, v.n)} | ${pfStr(v.gpR, v.glR, v.n)} | ${pfStr(v.gp, v.gl, v.n)} | ${usd(v.net)} | ${v.n ? f2(v.wr * 100) + " %" : "–"} | ${v.n ? f2(v.ddtH ?? 0) : "–"} |`;
lines.push(
  ``,
  `## Strategies`,
  ``,
  `The type rows are one partition of the book (they add up to *total*); *of which* rows are subsets. DDT on each group's own $ curve, to the run end.`,
  ``,
  `| strategy | orders | wins / losses | Return PF | cash PF (base $1) | sized $ PF diagnostic | net | WR | DDT (h) |`,
  `|---|---:|---:|---:|---:|---:|---:|---:|---:|`,
  ...Object.entries(report.strategies).map(stratRow),
  ``,
  `## Timeframe lanes`,
  ``,
  `| lane | orders | Return PF | cash PF (base $1) | sized $ PF diagnostic | net |`,
  `|---|---:|---:|---:|---:|---:|`,
  ...Object.entries(report.lanes).map(
    ([k, v]) =>
      `| ${k} | ${v.n} | ${pfStr(v.gpR, v.glR, v.n)} | ${pfStr(v.gpR, v.glR, v.n)} | ${pfStr(v.gp, v.gl, v.n)} | ${usd(v.net)} |`,
  ),
);
const presetRows = Object.values(report.presets ?? {});
if (presetRows.length)
  lines.push(
    ``,
    `## Execution presets on the same tapes`,
    ``,
    `Preset aggregates without recorded unit-return provenance retain their archived values; their primary return PF is unavailable.`,
    ``,
    `The stored preset sample may include endpoint marks; it is separate from the closed-order headline.`,
    ``,
    `| preset | stored outcomes | Return PF | stored net % (recorded basis) |`,
    `|---|---:|---:|---:|`,
    ...presetRows.map(
      (p) =>
        `| ${p.label} | ${p.stats?.n ?? 0} | ${p.stats?.pfBasis === "unit-net-returns" ? pfStr(p.stats.gp, p.stats.gl, p.stats.n ?? 0) : "unit basis not recorded"} | ${f2(p.stats?.net)} |`,
    ),
  );
lines.push(
  ``,
  `A ${runH} h window is a short sample: it shows the engine processing correctly and its current edge, not a durable result.`,
);
// the tape aggregates (computed at the run, dumped): v2 buckets signal configs as Signals and records the seat
// evaluation per range; an older dump's Wide holds the signal configs
const A = normalizeTapeAgg(raw.tapeAgg);
const v2 = A.v === 2;
const oldNote = v2
  ? ""
  : ` *(Older dump: these aggregates were computed by an earlier core-session — signal configs are inside Wide here, except in the indications table, re-bucketed on render; re-run the session for the corrected split.)*`;
const accRow = (k, c) =>
  `| ${k.split("|").join(" | ")} | ${c.cfgs} | ${c.pos} (${c.cfgs ? Math.round((c.pos / c.cfgs) * 100) : 0} %) | ${c.n} | ${c.n ? Math.round((c.w / c.n) * 100) : 0} % | ${pfStr(c.gp, c.gl, c.n)} | ${f2((c.gp - c.gl) * 100)} |`;
const rangeRank = (k) => {
  const i = RANGE_ORDER.indexOf(k.split("|")[0]);
  return i < 0 ? 99 : i;
};
const byRangeKey = (x, y) => rangeRank(x[0]) - rangeRank(y[0]) || x[0].localeCompare(y[0]);
const netOf = (c) => c.gp - c.gl;
const cellRows = Object.entries(A.rangeCells ?? {})
  .filter(([, c]) => c.n >= 10)
  .sort((x, y) => netOf(y[1]) - netOf(x[1]));
const bestCells = cellRows.slice(0, 40);
const worstCells = cellRows.slice(bestCells.length).reverse().slice(0, 15);
const ER = A.evalRule ?? {};
const ES = A.evalStats ?? {};
const seatHead = v2
  ? `Engine configs that passed the seat evaluation (configEval) at the run start (${ES.passed} of ${ES.evaluated} evaluated, ${ES.configs - ES.signalTapes} engine tapes) and the signal configs' entries made while their unit (pair × symbol × direction) was active at the entry's step (${ES.signalActive} units active at the run start${ES.signalUnitsRun !== undefined ? `, ${ES.signalUnitsRun} over the run, ${ES.signalSeated} of ${ES.signalTapes} signal configs with such an entry` : ""}), each on its own closes inside the run (entries ≥ start, exits ≤ end). Net in % of one unit; PF unit basis.`
  : `Configs that passed configEval at the run start (${ES.evaluated} of ${ES.configs}), each on its own closes inside the run. Net in % of one unit; PF unit basis.${oldNote}`;
const maxDdtH = ER.maxDdtH ?? raw.settings.gates?.maxDdtH;
const positionPolicy = ER.positionWindows;
const ddtRule = positionPolicy ? `drawdown recovery ≤ ${positionPolicy.maxDrawdownPositions} completed positions` : `drawdown time ≤ min(${f2(ER.ddtMaxH)} h, ${maxDdtH} h × span ÷ 72 h), span = the tape's own history inside the ${ER.preH} h window (ddtLimitH: a 1m tape with 72 h of history → ${maxDdtH} h; a full window → ${f2(ER.ddtMaxH)} h)`;
const indFloorRule =
  report.evidence.qualification.state === "recorded"
    ? `; full indication-aware Tactic floor ${report.evidence.qualification.tacticMinPf}, Short floor ${report.evidence.qualification.shortMinPf}, retaining stricter settings; mixed indication groups can have different minima`
    : "; historical qualification provenance does not establish the Short 1.1 floor";
const seatRule = positionPolicy
  ? `Each exact config × symbol × direction needs complete own Main / Real / Entry samples of ${positionPolicy.main} / ${positionPolicy.real} / ${positionPolicy.entry} settled positions before the decision; range and exact-config overrides apply. Positive net, the own effective range/step/SL PF floor, lower confidence bound and positive-position share remain required. ${ddtRule}. Wall-clock evaluation cutoffs and partial last-N floors are inactive. Native execution still requires separate owned evidence. Candidate samples, qualified post-Base sets and funded closes remain different cohorts.`
  : `Each engine config on its own closes at the run start (configEval: the gates the seat selection applies — not the Base stage, which ranks bot × indication pairs): over the selection window (${ER.preH} h) ≥ max(3, ${ER.minTrades}) closes, positive net, PF ≥ its full indication's range minimum (stage ${ER.minPf}${
  Object.keys(ER.rangeMinPf ?? {}).length
    ? `; ${Object.entries(ER.rangeMinPf)
        .map(([k, v]) => `${k} ${v}`)
        .join(", ")}`
    : ""
}${indFloorRule}), ${ddtRule}${ER.maxDdr ? `, drawdown ratio ≤ ${ER.maxDdr}` : ""}, last ${ER.validLastN ?? 0} closes at the same PF / DDT${ER.rangeGate ? `, range cells' last ${ER.rangeGate.lastN} at PF ≥ ${ER.rangeGate.minPf}` : ""}, positive lower-confidence bound, green hours ≥ ${Math.round((ER.minGreen ?? 0.5) * 100)} %. Real entries then check the last ${ER.lastN ?? 0} closes again. Signal configs are not evaluated here: they are seated by their own signal activation. PF medians: the configEval window PF of every evaluated config / of the passed ones (unit basis; a config with no loss uses the runtime's no-loss gate score, not an exact finite ratio).`;
const fz = A.evalFails ?? {};
// why an enabled range built no config set (a stated reason, not a bare zero)
const noSetsWhy = (l) => {
  if (l === "Micro") return "no Micro indication in the focus";
  if (
    l === "Minimal plus" &&
    raw.settings.ranges?.minimalPlus &&
    !(raw.settings.minimalPlusCells > 0)
  )
    return "on, but no stored cell (grid.minimalPlus.cells is empty): Minimal plus builds only the cells a run kept at its last-N gate (docs/minimal-plus.md)";
  return "no config sets built for this range";
};
const seatRows = [];
for (const l of RANGE_ORDER.filter((x) => x !== "Signals")) {
  const f = fz[l];
  const on = l === "Wide" || ENABLED_RANGES.includes(l);
  if (!f && !on) continue;
  if (!f) {
    seatRows.push(
      `| ${l} | 0 | 0 | 0 | – | – | – | ${EVAL_GATES.map(() => "–").join(" | ")} | – | – | 0 configs — ${noSetsWhy(l)} |`,
    );
    continue;
  }
  const ddtTxt = positionPolicy ? String(positionPolicy.maxDrawdownPositions) :
    f.ddtLimitMinH != null
      ? `${f2(f.ddtLimitMinH)}–${f2(f.ddtLimitMaxH)} (median ${f2(f.ddtLimitMedianH)})`
      : "–";
  seatRows.push(
    `| ${l} | ${f.configs} | ${f.evaluatedN ?? (v2 ? 0 : "–")} | ${f.passed} | ${f.pfEvaluatedMedian != null ? f2(f.pfEvaluatedMedian) : "–"} | ${f.pfPassedMedian != null ? f2(f.pfPassedMedian) : "–"} | ${ddtTxt} | ${EVAL_GATES.map((g) => f[g] ?? 0).join(" | ")} | ${f["type off"] ?? 0} | ${f["base off"] ?? 0} | ${on ? "" : "range off: tapes from an earlier setting"}${!v2 && l === "Wide" ? "incl. signal configs (older dump)" : ""} |`,
  );
}
if (sigOn)
  seatRows.push(
    `| Signals | ${v2 ? ES.signalTapes : "–"} | – | ${v2 ? ES.signalActive : "–"} | – | – | – | ${EVAL_GATES.map(() => "–").join(" | ")} | – | – | ${v2 ? `${ES.signalTapes} signal tapes, ${ES.signalActive} units (pair × symbol × direction) active at the run start${ES.signalUnitsRun !== undefined ? `, ${ES.signalUnitsRun} over the run; ${ES.signalSeated} configs entered while their unit was active` : ""} — seated per unit and step, not configEval` : "not split in this older dump (inside Wide)"} |`,
  );
// the entry skips per range (dumps from before skipsByRange: none)
function skipRangeLines() {
  const sr = raw.engine.skipsByRange;
  if (!sr) return [];
  const label = (k) => (k === "sig" ? "Signals" : (RANGE_LABEL[k] ?? "Wide"));
  const rows = Object.entries(sr)
    .map(([k, m]) => ({ k, m, n: Object.values(m).reduce((a, x) => a + x, 0) }))
    .sort((a, b) => b.n - a.n);
  return [
    ``,
    `### Why candidates did not execute, per range`,
    ``,
    `Every entry candidate of a seated config (and of an active signal) the run skipped, by the first gate it failed.`,
    ``,
    `| range | skipped | reasons (count) |`,
    `|---|---:|---|`,
    ...rows.map(
      (r) =>
        `| ${label(r.k)} | ${r.n} | ${Object.entries(r.m)
          .sort((a, b) => b[1] - a[1])
          .map(([w, n]) => `${w || "?"} ${n}`)
          .join(" · ")} |`,
    ),
  ];
}
lines.push(
  ``,
  `## Ranges in the executed book`,
  ``,
  `Signals are a range of their own (signal configs carry no range tag); every enabled range listed.`,
  ``,
  `| range | orders | wins / losses | Return PF | cash PF (base $1) | sized $ PF diagnostic | net | WR | DDT (h) |`,
  `|---|---:|---:|---:|---:|---:|---:|---:|---:|`,
  ...Object.entries(report.ranges).map(
    ([k, v]) =>
      `| ${k} | ${v.n} | ${v.wins} / ${v.losses} | ${pfStr(v.gpR, v.glR, v.n)} | ${pfStr(v.gpR, v.glR, v.n)} | ${pfStr(v.gp, v.gl, v.n)} | ${usd(v.net)} | ${v.n ? f2(v.wr * 100) + " %" : "–"} | ${v.n ? f2(v.ddtH ?? 0) : "–"} |`,
  ),
  ...skipRangeLines(),
  ``,
  `## Base said, the book did — the same ranges on the same basis`,
  ``,
  `The combined account result includes every funded engine and Signal order. For the Base-to-execution benchmark, engine range rows contain only funded orders from Base-qualified pairs whose configs passed post-Base validation; Signals are separately activated, qualified and reported. All PF gates use net returns. Base lists a median gate score across passed pairs on its Base sample; a no-loss Base sample has an exact pooled PF of ∞ and a separate finite gate score. The run PF is on the actual executed order cohort. These samples and reducers differ, so`,
  `their difference alone does not establish edge loss or a sizing effect. Cash PF is a separate diagnostic on`,
  `the same closed orders as the book's return PF; unequal notionals can change cash PF without changing return PF.`,
  ``,
  `| range | Base passed (median gate score, validation sample) | simulated return PF (run closes) | cash PF (base $1) | sized $ PF diagnostic (same run closes) | orders |`,
  `|---|---:|---:|---:|---:|---:|`,
  ...Object.entries(report.ranges).map(([k, v]) => {
    const b = (E.baseByRange ?? []).find((r) => r.range === k);
    const bp = b && b.passed && b.pfPassedMedian != null ? b.pfPassedMedian : null;
    const own = !b || !b.tag || b.tag === "sig" || b.ownCells !== 0;
    return `| ${k}${own ? "" : " (Base at the default cell)"} | ${bp != null ? f2(bp) : "–"} | ${pfStr(v.gpR, v.glR, v.n)} | ${pfStr(v.gpR, v.glR, v.n)} | ${pfStr(v.gp, v.gl, v.n)} | ${v.n} |`;
  }),
  ``,
  `## Seated configs over the run window, by range and type`,
  ``,
  seatHead,
  ``,
  `| range | type | configs | positive | closes | WR | PF unit | net % |`,
  `|---|---|---:|---:|---:|---:|---:|---:|`,
  ...Object.entries(A.rangeByTypeEval ?? {})
    .sort(byRangeKey)
    .map(([k, c]) => accRow(k, c)),
  ``,
  `| range | indication kind | configs | positive | closes | WR | PF unit | net % |`,
  `|---|---|---:|---:|---:|---:|---:|---:|`,
  ...Object.entries(A.rangeByKindEval ?? {})
    .sort(byRangeKey)
    .map(([k, c]) => accRow(k, c)),
  ``,
  `### Seat evaluation (configEval) at the run start, per range (configs failing at each gate, first gate missed)`,
  ``,
  seatRule,
  ``,
  `| range | configs | evaluated | passed | median PF score (evaluated) | median PF score (passed) | ${positionPolicy ? "Drawdown limit (positions)" : "DDT limit h (min–max)"} | ${EVAL_GATES.join(" | ")} | type off | pair not Base-passed | note |`,
  `|---|---:|---:|---:|---:|---:|---:|${EVAL_GATES.map(() => "---:").join("|")}|---:|---:|---|`,
  ...seatRows,
  ``,
  `## Diagnostic: every config over the run window, by range and type (context: seated or not)`,
  ``,
  `Each config computed independently (unit size, ${(cost * 100).toFixed(2)} % cost per close), on the book's rule (entries ≥ start, exits ≤ end); net in % of one unit summed over the closes. This all-candidate table is diagnostic only: it is not the PF benchmark and does not qualify or dilute the post-Base execution cohort.${oldNote}`,
  ``,
  `| range | type | configs | positive | closes | WR | PF unit | net % |`,
  `|---|---|---:|---:|---:|---:|---:|---:|`,
  ...Object.entries(A.rangeByType ?? {})
    .sort(byRangeKey)
    .map(([k, c]) => accRow(k, c)),
  ``,
  `## Range cells by indication kind (seated configs; signal configs by source)`,
  ``,
  `| range | kind | configs | positive | closes | WR | PF unit | net % |`,
  `|---|---|---:|---:|---:|---:|---:|---:|`,
  ...Object.entries(A.rangeByKind ?? {})
    .sort(byRangeKey)
    .map(([k, c]) => accRow(k, c)),
  ``,
  `## Causal last-${A.gateN} gate on the seated configs: their last ${A.gateN} closes before the run cleared the PF, then inside the run`,
  ``,
  `| range | min PF | configs | positive | closes | WR | PF unit | net % |`,
  `|---|---|---:|---:|---:|---:|---:|---:|`,
  ...Object.entries(A.rangeGate ?? {})
    .sort(byRangeKey)
    .map(([k, c]) => accRow(k, c)),
  ``,
  `## Indications per range (seated configs of the indication together; positive net first, then by net)`,
  ``,
  `| range | bot | indication | configs | positive | closes | WR | PF unit | net % | best config (closes · PF unit · net %) |`,
  `|---|---|---|---:|---:|---:|---:|---:|---:|---|`,
  ...Object.entries(A.indications ?? {})
    .filter(([, c]) => c.n >= 5)
    .sort(
      (x, y) =>
        rangeRank(x[0]) - rangeRank(y[0]) ||
        Number(netOf(y[1]) > 0) - Number(netOf(x[1]) > 0) ||
        netOf(y[1]) - netOf(x[1]),
    )
    .map(
      ([k, c]) =>
        `${accRow(k, c).slice(0, -1)}| ${c.best ? `${c.best.id.split("|").slice(2).join(" ")} (${c.best.n} · ${c.best.gl !== undefined ? pfStr(c.best.gp, c.best.gl, c.best.n) : f2(c.best.pf)} · ${f2(c.best.net * 100)})` : "–"} |`,
    ),
  ``,
  `## Best range cells by net (seated configs, ≥ 10 closes, all pairs together)`,
  ``,
  `| range | TP | SL | trail | configs | positive | closes | WR | PF unit | net % |`,
  `|---|---|---|---|---:|---:|---:|---:|---:|---:|`,
  ...bestCells.map(([k, c]) => accRow(k, c)),
  ``,
  `## Worst range cells by net (seated configs, the rows not in the best table)`,
  ``,
  `| range | TP | SL | trail | configs | positive | closes | WR | PF unit | net % |`,
  `|---|---|---|---|---:|---:|---:|---:|---:|---:|`,
  ...(worstCells.length ? worstCells.map(([k, c]) => accRow(k, c)) : [`| – | | | | | | | | | |`]),
  ...setsMd(),
  ...heatMd(),
);
const md = lines.join("\n");
if (!arg("quiet")) console.log(md);
const out = arg("out");
if (out) {
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(`${out}.md`, md + "\n");
  if (flag("chunk-allocations")) await writeSessionDump(`${out}.json`, report);
  else await writeJsonFile(`${out}.json`, report);
}

// ── 7. the session report: data.json + standalone index.html ─────────────────────────────────────────────────
const minuteSelection = raw.engine?.signalSteps;
const data = roundJsonNumbers({
  evidence: report.evidence,
  study: report.study,
  title: `Simulated trading session — ${symbols} symbols, ${preH} h pre-historic + ${runH} h run`,
  at: raw.at,
  runSeconds: raw.runSeconds ?? null,
  symbols: raw.symbols,
  window: { startT, endT, preStartT: startT - preH * H, preH, runH },
  settings: report.settings,
  engine: minuteSelection ? { ...raw.engine, signalSteps: [] } : raw.engine,
  evalStats: raw.tapeAgg?.evalStats ?? null,
  processedStageProgress: raw.processedStageProgress ?? null,
  execSettlement,
  ownedStagesEnabled,
  ownedStagesText,
  validationProgress: (raw.validationSummary ?? []).map((x) => ({
    t: x.t,
    progress: validationProgressOf(x.summary, x.t, x.processedValidation ? "modeled-processed-context" : undefined),
    processedValidation: x.processedValidation,
    failures: x.summary?.failures ?? null,
  })),
  marketDataLabel: sessionMarketDataLabel(
    raw.settings.marketDataSource,
    raw.settings.marketDataDetails,
  ),
  selectionPhaseLabel: realText,
  configEvaluationHistoryH,
  configEvaluationPositionWindows: reportPositionPolicy,
  total: T,
  checks,
  checksOk,
  coverage: raw.engine.coverage ?? null,
  qualificationThresholds: raw.tapeAgg?.evalAfterBase ?? null,
  heat: raw.tapeAgg?.heat
    ? { cells: raw.tapeAgg.heat, ind: raw.tapeAgg.heatInd ?? [], exec: heatExec, exitRangeCorrections: raw.tapeAgg.exitHeatRangeCorrections ?? 0 }
    : null,
  // enabled / disabled overviews (walk-forward variants on the final tapes) and the live sizing replay
  variants: sessionStoredVariants(raw.variants) ?? null,
  sizingReplay: sizingOut,
  definitions: {
    orders:
      "primary settled-slice count: positive native book allocations plus retained unknown ownership; known zero allocations counted separately in zeroAllocatedOrders and all virtual closes retained under virtual",
    pf: "primary: positive net order returns ÷ absolute negative net order returns on the same funded settled-order sample, after modeled costs; neutral is 1. Legacy numeric pf retains the finite no-loss gate score 4; use exactPf and pfState to distinguish an actual ratio, no losses, flat, empty and unavailable evidence. Recorded Block/coordination multiples are removed, ladder/tape leg semantics retained; see evidence.returns for source completeness",
    cashPf:
      "normalized base-$1 PF: every funded settled order gets the same $1 notional and its canonical unit return (stored r with Block/coordination multiple removed); therefore this must match Return PF apart from rounding",
    cashPfDiagnostic:
      "actual sized-dollar PF: gross realized cash gains ÷ losses from ((1 + execution-weighted return) − 1) × the order's funded unit notional; Block/coordination and ladder volume are already in r and are not multiplied twice; unequal funded sizes can make this differ from the normalized PF",
    net: `Σ r × unit of the closed orders, $ (r already holds the recorded ${((raw.settings.cost ?? RT_COST) * 100).toFixed(2)} % round-trip cost, the Block multiple and the DCA legs)`,
    ddt: "drawdown time, h: the longest time the closed-order curve stayed below a previous peak (an unrecovered one counts to the end of the window)",
    ddr: "drawdown ratio: the closed-order curve's max drawdown ÷ its net ($); – when net ≤ 0",
    maxDdPct:
      "group: max drawdown of its own closed curve ÷ (start balance + curve peak); total: the equity curve (open orders marked to market every minute)",
    ddNow:
      "equity drawdown time at the end of the hour: hours since the minute equity last stood at its peak",
    positions:
      "Total/hour: fully closed funded symbol × direction episodes, retaining endpoint-open siblings. Group tables explicitly show settled-order episodes of that group's closed-order subset, which cannot establish whole-book closure.",
    fundedCounts: "Positive funded allocations only: positions are symbol × direction episodes; orders retain exact config identities. Hourly fundedCounts reconcile (hour, hour-end] events and inclusive minute snapshots, including run-start entries in the first hour.",
    greenHours: "hours whose closed orders netted > 0 (of the hours with closes)",
    hourBucket:
      "a settled order belongs to its close hour (h, h + 1 h]; openings include still-open orders in [h, h + 1 h), with the run endpoint included in the final hour",
    subType:
      "Plain = executed at ×1; Block Active = raised by Block at level ≥ " +
      minActive +
      " (with Block Active on every executed entry must be raised)",
    margin: "Σ unit × volume ÷ leverage of the open orders",
    mtm: "open orders marked at the last 1m close (price at minute t = close of the bar that opened at t − 1 min), less the round-trip cost; a DCA order is marked with its full final volume from its entry",
    virtualPf:
      "separate diagnostic: all virtual modeled closes before book allocation; known zero allocations excluded from funded primary PF",
    unitPf:
      "the same funded settled closes with recorded combined external execution multiples removed, including any Block, Relate, coordination, range and strategy factors; ladder/tape leg semantics retained; independent of book sizing",
    variantEffect:
      "walk-forward variants (one switch flipped against the options as run, on the same tapes): changes results = a different order set; changes volume = the same orders at other volumes / results; no effect = the identical trade set; n/a = the switch has nothing to act on; needs a recompute = it shapes the tapes when they are built. Primary PF uses recorded unit gross returns; net/marks/curves keep volume-weighted stored r × 100. Legacy primary PF is unavailable without recorded unit gross sums",
    sizingReplay:
      "the live control's sizing replayed on the baseline's positions every 5 minutes, equity = the report's balance curve: top configs → per-position cap and exchange minimum → exposure scaler → stop-risk budget → worst-case budget → exchange orders against the held book (rebalance threshold). Sizing only: no fills, slippage or control stops",
  },
  hours: hours.map((h) => ({
    t: h.t,
    partial: h.partial,
    minutes: h.minutes,
    balance: h.balance,
    equity: h.eqEnd,
    eqMin: h.eqMin,
    eqMax: h.eqMax,
    ddEndPct: h.ddEndPct,
    ddMaxHourPct: h.ddMaxPct,
    maxDdPctSoFar: h.maxDdPct,
    marginMax: h.marginMax,
    marginEnd: h.marginEnd,
    ordersOpened: h.ordersOpened,
    fundedOrdersOpened: h.fundedOrdersOpened,
    orders: h.orders,
    virtual: h.virtual,
    fundedOrders: h.fundedOrders,
    zeroAllocatedOrders: h.zeroAllocatedOrders,
    unknownAllocations: h.unknownAllocations,
    unknownReturns: h.unknownReturns,
    unknownReturnTotals: h.unknownReturnTotals,
    posOpened: h.posOpened,
    posClosed: h.posClosed,
    posOpenEnd: h.openPosEnd,
    ordersOpenEnd: h.openEnd,
    wins: h.wins,
    losses: h.losses,
    wr: h.wr,
    gp: h.gp,
    gl: h.gl,
    pf: h.pf,
    exactPf: h.exactPf,
    pfState: h.pfState,
    noLoss: h.noLoss,
    pfBasis: h.pfBasis,
    pfConvention: h.pfConvention,
    cashPf: h.cashPf,
    cashPfDiagnostic: h.cashPfDiagnostic,
    gpR: h.gpR,
    glR: h.glR,
    cumGpR: h.cumGpR,
    cumGlR: h.cumGlR,
    net: h.net,
    ddtNowH: Math.max(0, h.ddNowH),
    ddrHour: h.ddrHour,
    cumNet: h.cumNet,
    cumGp: h.cumGp,
    cumGl: h.cumGl,
    cumPf: h.cumPf,
    cumExactPf: h.cumExactPf,
    cumPfState: h.cumPfState,
    cumNoLoss: h.cumNoLoss,
    cumPfBasis: h.cumPfBasis,
    cumPfConvention: h.cumPfConvention,
    cumCashPf: h.cumCashPf,
    cumCashPfDiagnostic: h.cumCashPfDiagnostic,
    cumDdr: h.cumDdr,
    cumDdtH: h.cumDdtH,
    cumOrders: h.cumOrders,
    cumVirtualOrders: h.cumVirtualOrders,
  })),
  curve,
  types,
  kinds,
  classes,
  subTypes,
  blockLevels,
  blockLane: blockLaneOut,
  mult: multRows,
  typeHours,
  typeCum,
  indKinds,
  indBases,
  lanes,
  ranges,
  sources,
  sourceHours,
  symbols_: symRows,
  sides,
  episodes: episodes.length,
});
// Round only small per-clock metadata; exact ordered selection keys are immutable strings.
if (minuteSelection) data.engine.signalSteps = minuteSelection.map(({ keys, ...metadata }) => ({ ...roundJsonNumbers(metadata), keys }));
const htmlDir = arg("html");
if (raw.frozenBlockComparison)
  data.frozenBlockRiskExact = {
    schema: "cts-block-native-minute-risk-v1",
    window: { startT, endT },
    fold: raw.frozenBlockComparison.fold,
    arm: raw.frozenBlockComparison.arm.id,
    protocolSha256: raw.frozenBlockComparison.protocolSha256,
    sourceSha256: raw.frozenBlockComparison.sourceSha256,
    equityMaxDd: T.equityMaxDd,
    equityMaxDdPct: T.equityMaxDdPct,
    eqMin: T.eqMin,
    marginMax: T.marginMax,
    equityDdtMaxH: T.equityDdtMaxH,
    basis:
      "Existing native minute-close marked-equity pass before report rounding; no tick or candle-wick path reconstructed.",
  };
// Exact allocations from this report's shared capped book, without rounding individual small P&L slices.
// A Signal contribution uses these same allocations; it never invents a second independently sized balance.
const allocationRows = (rows, project) => flag("chunk-allocations") ? mappedRows(rows, project) : rows.map(project);
if (flag("signal-progress") || flag("chunk-allocations"))
  data.sizedOrders = allocationRows(trades, (x, closeIndex) => {
    const key = orderKey(x),
      known = sized.units.has(key),
      unitNotional = known ? sized.units.get(key) : null;
    return {
      key,
      closeIndex,
      cfg: x.cfg,
      sym: x.sym,
      kind: x.kind,
      reason: x.reason,
      side: x.side,
      entryT: x.entryT,
      exitT: x.exitT,
      unitR: Number.isFinite(unitR(x)) ? unitR(x) : null,
      sizedReturn: x.r,
      volume: x.vol ?? 1,
      unitNotional,
      rawUnitNotional: sized.rawUnits.get(key) ?? null,
      rawGot: sized.rawNotionals.get(key) ?? null,
      allocatedNotional: known ? unitNotional * (x.vol ?? 1) : null,
      roundoffZeroed: known && unitNotional === 0 && (sized.rawNotionals.get(key) ?? 0) > 0,
      sizedPnl: known ? x.r * unitNotional : null,
    };
  });
if (flag("signal-progress") || flag("chunk-allocations"))
  data.sizedOpenOrders = allocationRows(openEnd, (x, openIndex) => {
    const key = orderKey(x),
      known = sized.units.has(key),
      unitNotional = known ? sized.units.get(key) : null;
    return {
      key,
      openIndex,
      cfg: x.cfg,
      sym: x.sym,
      side: x.side,
      entryT: x.entryT,
      unitR: Number.isFinite(unitR({ ...x, r: x.mtmR })) ? unitR({ ...x, r: x.mtmR }) : null,
      sizedReturn: x.mtmR,
      volume: x.vol ?? 1,
      unitNotional,
      rawUnitNotional: sized.rawUnits.get(key) ?? null,
      rawGot: sized.rawNotionals.get(key) ?? null,
      allocatedNotional: known ? unitNotional * (x.vol ?? 1) : null,
      roundoffZeroed: known && unitNotional === 0 && (sized.rawNotionals.get(key) ?? 0) > 0,
      sizedPnl: known ? x.mtmR * unitNotional : null,
    };
  });
if (flag("signal-progress") || flag("chunk-allocations"))
  data.ownershipPrecision = {
    epsilonUsd: BOOK_NOTIONAL_EPS_USD,
    definition:
      "Uniform finite nonnegative allocated total notional <= epsilon is numerical USD zero before units/cash/book updates; not exchange lot or minimum-order proof; raw allocations retained",
    capped: { roundoffZeroed: sized.roundoffZeroed, rawNotionalUsd: sized.roundoffRawNotionalUsd },
    uncapped: {
      roundoffZeroed: sizedU.roundoffZeroed,
      rawNotionalUsd: sizedU.roundoffRawNotionalUsd,
    },
  };
if (htmlDir) {
  mkdirSync(htmlDir, { recursive: true });
  if (flag("chunk-allocations"))
    await writeSessionDump(join(htmlDir, "data.json"), data, {
      arrayFields: ["sizedOrders", "sizedOpenOrders"],
    });
  else await writeJsonFile(join(htmlDir, "data.json"), data);
  // --explain fragment.html: a hand-written "how to read this run" section placed above the generated report
  const explain = arg("explain") ? readFileSync(arg("explain"), "utf8").trim() : "";
  const page = renderHtml(data);
  writeFileSync(
    join(htmlDir, "index.html"),
    explain ? page.replace("<body>\n", () => `<body>\n${explain}\n`) : page,
  );
}
const writeup = arg("writeup");
if (writeup) {
  mkdirSync(dirname(writeup), { recursive: true });
  writeFileSync(writeup, renderWriteup(data, htmlDir));
}
// Every real session keeps a compact, comparable record (docs/sim-results, scripts/sim-compare.mjs). A replay rebuilds a
// session that was archived when it ran, and a synthetic market is not evidence, so neither is saved; --no-archive opts out.
if (!arg("replay") && !flag("no-archive") && process.env.CTS_CORE_MARKET !== "synthetic") {
  try {
    const { archiveSession } = await import("./lib/sim-archive.mjs");
    const { execFileSync } = await import("node:child_process");
    let commit = null;
    try { commit = execFileSync("git", ["rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim(); } catch { /* not a checkout */ }
    const label = arg("label", `${symbols}sym-${preH}h+${runH}h-tactics-${tacticsMode}`);
    const file = archiveSession(data, { label, dir: arg("archive-dir", "docs/sim-results"), commit, command: process.argv.slice(2).join(" ") });
    process.stderr.write(`archived ${file}\n`);
  } catch (e) {
    process.stderr.write(`archive failed (the session itself is complete): ${e instanceof Error ? e.message : e}\n`);
  }
}
process.stderr.write(
  `checks: ${checks.filter((c) => c.ok).length}/${checks.length} ok${
    checksOk
      ? ""
      : " — FAILED: " +
        checks
          .filter((c) => !c.ok)
          .map((c) => c.name)
          .join("; ")
  }\n`,
);
// a failed consistency check fails the run (a regression gate for scripts and the test runner)
process.exit(checksOk ? 0 : 1);

/**
 * The dumped tape aggregates as the report reads them. A dump before v2 bucketed signal configs as Wide: its
 * indications table carries the indication, so those rows move to Signals; the other tables cannot be split.
 */
function normalizeTapeAgg(A0) {
  const A = { ...(A0 ?? {}) };
  if (A.v === 2) return A;
  const ind = {};
  for (const [k, c] of Object.entries(A.indications ?? {})) {
    const [r, bot, i] = k.split("|");
    const k2 = isSignalInd(i ?? "") ? `Signals|${bot}|${i}` : k;
    if (!ind[k2]) ind[k2] = c;
    else {
      const a = ind[k2];
      ind[k2] = {
        ...a,
        cfgs: a.cfgs + c.cfgs,
        pos: a.pos + c.pos,
        n: a.n + c.n,
        w: a.w + c.w,
        gp: a.gp + c.gp,
        gl: a.gl + c.gl,
        best: (a.best?.net ?? -Infinity) >= (c.best?.net ?? -Infinity) ? a.best : c.best,
      };
    }
    void r;
  }
  A.indications = ind;
  return A;
}

function sizingTxt(s) {
  return s.sizing.mode === "fixed"
    ? `a fixed ${usd(s.notional)} per unit`
    : `${(s.sizing.pct * 100).toFixed(1)} % of the realized equity per unit, compounding`;
}

// ── the write-up (markdown) ──────────────────────────────────────────────────────────────────────────────────
function renderWriteup(d, dir) {
  const cashPf = (r) => pfStr(r.gpR, r.glR, r.n ?? r.orders);
  const sizedDollarPf = (r) => pfStr(r.gp, r.gl, r.n ?? r.orders);
  const pf = (r) => pfStr(r.gpR, r.glR, r.n ?? r.orders);
  const ddr = (v) => (v === null || v === undefined ? "–" : f2(v));
  const pct = (v) => `${f2(v * 100)} %`;
  const hmd = (t) => new Date(t).toISOString().slice(0, 16).replace("T", " ");
  const t = d.total;
  const grp = (rows, label) => [
    `| ${label} | orders | positions | Return PF | cash PF (base $1) | sized $ PF diagnostic | WR | net | DDT (h) | DDR | max DD % | green h |`,
    `|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|`,
    ...rows.map(
      (r) =>
        `| ${r.key} | ${r.n} | ${r.positions} | ${pf(r)} | ${cashPf(r)} | ${sizedDollarPf(r)} | ${pct(r.wr)} | ${usd(r.net)} | ${f2(r.ddtH)} | ${ddr(r.ddr)} | ${pct(r.mddPct)} | ${r.greenH} / ${r.activeH} |`,
    ),
  ];
  const pos = (rows) => rows.filter((r) => r.net > 0).sort((a, b) => b.net - a.net);
  const neg = (rows) => rows.filter((r) => r.net < 0).sort((a, b) => a.net - b.net);
  const list = (rows, n = 6) =>
    rows
      .slice(0, n)
      .map((r) => `${r.key} ${usd(r.net)} (PF ${pf(r)}, ${r.n} orders)`)
      .join(" · ") || "none";
  const s = d.settings;
  const engineOrders = d.classes?.find((r) => r.key === "Engine");
  const signalOrders = d.classes?.find((r) => r.key === "Signals");
  const marketDataText = sessionMarketDataLabel(s.marketDataSource, s.marketDataDetails);
  return [
    `# ${s.runH} h simulated session — ${d.symbols.length} symbols, ${s.preH} h pre-historic + ${s.runH} h run${s.desk ? ", desk settings" : ""}`,
    ``,
    `${marketDataText}, the engine itself (Base → Main → Real over the ${s.lanes.join(" / ")} min lanes), ` +
      `pre-historic ${hmd(d.window.preStartT)} → ${hmd(d.window.startT)} UTC, run ${hmd(d.window.startT)} → ${hmd(d.window.endT)} UTC. ` +
      `${s.signals ? `${signalHistoryText(s)} ` : ""}${d.configEvaluationPositionWindows ? `Config evaluation uses complete own positions: Main N ${d.configEvaluationPositionWindows.main}, Real N ${d.configEvaluationPositionWindows.real}, Entry N ${d.configEvaluationPositionWindows.entry}; range/config overrides apply.` : `Config evaluation uses the separately recorded ${d.configEvaluationHistoryH ?? "unknown"} h selection lookback.`} Symbols: ${d.symbols.join(", ")}.`,
    ``,
    sessionQualificationEvidence(d.evidence?.qualification).note,
    d.evidence?.returns?.note ?? sessionReturnEvidence({}).note,
    `The combined account PF includes all funded settled orders, including Signals. The Base-to-execution benchmark below isolates engine orders from Base-qualified pairs whose configs passed post-Base validation; Signal orders use their own activation and qualification and remain separate. Pre-validation/unfiltered candidate PF is diagnostic only.`,
    ...(ownedStagesEnabled ? [ownedStagesText, `Hourly configuration checks describe raw historical tapes, not the owned modeled-stage book.`] : []),
    ``,
    `Settings (desk, ${s.desk ?? "flags"}): stage gate min PF ${s.gates.minPf}, focus ${s.focus === 0 ? "every combo" : s.focus + " pairs"}, disabled kinds ${s.disabledKinds.length ? s.disabledKinds.join(", ") : "none"}, ` +
      `toggles ${Object.entries(s.toggles)
        .filter(([, v]) => v)
        .map(([k]) => k)
        .join(" / ")}, ranges ${Object.entries(s.ranges)
        .filter(([, v]) => v)
        .map(([k]) => k)
        .join(" / ")} (micro ${s.ranges.micro ? "on" : "off"}), ` +
      `caps: positions ${s.wf.maxPositions || "none"}, signal positions ${s.wf.signalMaxPositions || "none"}, coordination ${s.wf.coord?.enabled ? "on" : "off"}, signals validated on their last ${s.wf.signalValidLastN}. ` +
      `Block ${s.block.mode}, ${s.block.maxLevel} levels, Active from ${s.block.minActiveLevel}, ratio ${s.block.ratio}, total max ${s.block.maxMult}× including base and all sources. ` +
      `Balance ${usd(s.balance0)}, each order unit ${sizingTxt(s)}, ${s.leverage}× for the margin, ${(s.cost * 100).toFixed(2)} % round-trip cost per close.`,
    ``,
    `Full report with diagrams: [${dir ? join(dir, "index.html") : "index.html"}](${dir ? join(dir.replace(/^docs\//, ""), "index.html") : "index.html"}) · numbers: \`${dir ? join(dir, "data.json") : "data.json"}\`.`,
    ``,
    `## Result`,
    ``,
    `| balance | equity at end | net | Return PF | cash PF (base $1) | sized $ PF diagnostic | DDT (h) | DDR | equity max DD | orders | positions | WR | green hours | peak margin |`,
    `|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|`,
    `| ${usd(s.balance0)} → ${usd(t.balanceEnd)} | ${usd(t.equityEnd)} | ${usd(t.net)} (${pct(t.netPct)}) | ${pf(t)} | ${cashPf(t)} | ${sizedDollarPf(t)} | ${f2(t.ddtH)} | ${ddr(t.ddr)} | ${usd(t.equityMaxDd)} (${pct(t.equityMaxDdPct)}) | ${t.orders} | ${t.positions} | ${pct(t.wr)} | ${t.greenHours} / ${t.fullHours} | ${usd(t.marginMax)} |`,
    ``,
    `Simulated live sizing replay (${capsText}); ${t.openedOrders} funded orders opened: ${t.orders} settled and ${t.openEnd.fundedOrders} still open. ${openText}${feasText}.`,
    ``,
    capLine + marginLine,
    ``,
    `Separate virtual diagnostic: ${t.virtual.n} closes · Return PF ${pfStr(t.virtual.gpR, t.virtual.glR, t.virtual.n)} before funding allocation; ${t.zeroAllocatedOrders} zero allocations, ${t.unknownAllocations} unknown allocations. Position episodes and explicitly virtual counts describe the native virtual book. Funded opening/settlement totals and headline occupancy use verified allocations; PF uses funded settled orders.`,
    ``,
    `Combined-book PF includes engine and independently qualified Signal orders. The Base-to-execution benchmark uses funded settled engine orders from Base-qualified pairs whose configs passed later validation/seating; Signals are reported as their own cohort. Pre-validation candidate PF is diagnostic only. Return PF is primary: positive net returns ÷ absolute negative net returns after modeled costs. Cash PF (base $1) applies each canonical unit return to equal $1 notionals and should match Return PF. Sized $ PF is a separate diagnostic using actual funded sizes (${sizingTxt(s)}); it can differ as order sizes vary.` +
      (s.sizing.mode !== "fixed"
        ? ` At a fixed unit of ${usd(t.fixedUnit)} (no compounding) the same orders net ${usd(t.netU * t.fixedUnit)} (${pct((t.netU * t.fixedUnit) / s.balance0)}), closed-order max drawdown ${usd(t.mddU * t.fixedUnit)}.`
        : "") +
      (t.ruinT
        ? ` **The equity reached $0 at ${hmd(t.ruinT)} UTC (lowest ${usd(t.eqMin)}): at this sizing with no position caps the account would have been liquidated there.**`
        : ""),
    ``,
    `${baseSummaryText(d.engine)}${d.engine.baseBuilt ? ` (+${d.engine.baseBuilt} built for measurement, grid.allSets — not validated)` : ""} (per range, passed / evaluated pairs · applied Base PF floor and passed-pair PF scores: ${baseRangeText(d.engine)}), Main ${d.engine.mainPairs} pairs, ${d.engine.tapes} tapes, ${realText}, compute ${Math.round(d.engine.computeMs / 1000)} s, peak RSS ${d.engine.rssMaxMb} MB. ` +
      `Consistency checks: ${d.checks.filter((c) => c.ok).length} of ${d.checks.length} pass.`,
    ``,
    `## Base-to-execution progression`,
    ``,
    `All PF values are net unit-return PF after modeled costs. The run's combined funded book is shown separately because it also contains Signal orders.`,
    ``,
    `| stage / cohort | evaluated | passed or executed | PF |`,
    `|---|---:|---:|---:|`,
    `| Base engine pairs (any enabled range) | ${d.engine.baseEvaluated} | ${d.engine.basePassed} | see per-range Base pooled PF below |`,
    `| Main | ${d.engine.basePassed} Base-qualified pairs | ${d.engine.mainPairs} pairs · ${d.engine.tapes} tapes | candidate pool is diagnostic |`,
    `| Config evaluation at run start | ${d.evalStats?.evaluated ?? "–"} engine configs | ${d.evalStats?.passed ?? "–"} passed | see per-range validation PF below |`,
    `| First simulated-step selection | – | ${d.engine.realFirstStep ? `${d.engine.realFirstStep.engineConfigs} engine configs at ${new Date(d.engine.realFirstStep.t).toISOString()}` : "not recorded"} | – |`,
    `| Paper/current selection after compute | – | ${d.engine.paperSelectionAfterCompute ? `${d.engine.paperSelectionAfterCompute.engineConfigs} engine + ${d.engine.paperSelectionAfterCompute.signalConfigs} Signal configs` : `legacy snapshot: ${d.engine.realEngine ?? d.engine.real ?? "unknown"}; initial selection not recorded`} | – |`,
    `| Funded engine execution | – | ${engineOrders?.n ?? 0} settled orders | ${engineOrders ? pf(engineOrders) : "–"} |`,
    `| Signal execution (separate cohort) | – | ${signalOrders?.n ?? 0} settled orders | ${signalOrders ? pf(signalOrders) : "–"} |`,
    `| Combined funded account | – | ${t.orders} settled orders | ${pf(t)} |`,
    ``,
    sessionSelectionPhaseText(d.engine),
    ``,
    `## Findings`,
    ``,
    `- **Strategy types positive:** ${list(pos(d.types))}.`,
    `- **Strategy types losing:** ${list(neg(d.types))}.`,
    `- **Engine vs signals:** ${d.classes.map((r) => `${r.key} ${usd(r.net)} (PF ${pf(r)}, ${r.n} orders)`).join(" · ")}.`,
    `- **Indication kinds positive:** ${list(pos(d.indKinds))}.`,
    `- **Indication kinds losing:** ${list(neg(d.indKinds))}.`,
    `- **Signal sources positive:** ${list(pos(d.sources), 8)}.`,
    `- **Signal sources losing:** ${list(neg(d.sources), 8)}.`,
    `- **Symbols:** best ${list(pos(d.symbols_), 3)}; worst ${list(neg(d.symbols_), 3)}.`,
    `- **Block volume:** ${d.mult.map((r) => `${r.key} ${usd(r.net)} (Return PF ${pf(r)}, ${r.n})`).join(" · ")}.`,
    `- **Lanes:** ${d.lanes.map((r) => `${r.key} ${usd(r.net)} (PF ${pf(r)}, ${r.n})`).join(" · ")}; **ranges:** ${d.ranges.map((r) => `${r.key} ${usd(r.net)} (PF ${pf(r)}, ${r.n})`).join(" · ")}; **sides:** ${d.sides.map((r) => `${r.key} ${usd(r.net)} (PF ${pf(r)}, ${r.n})`).join(" · ")}.`,
    `- **Hours:** ${t.greenHours} green / ${t.redHours} red / ${t.flatHours} flat of ${t.fullHours} full hours; first order opened ${(() => {
      const h = d.hours.find((x) => x.ordersOpened > 0);
      return h ? hm(h.t) + " UTC" : "never";
    })()}; best hour ${(() => {
      const h = [...d.hours].sort((a, b) => b.net - a.net)[0];
      return h ? `${hm(h.t)} ${usd(h.net)}` : "–";
    })()}, worst hour ${(() => {
      const h = [...d.hours].sort((a, b) => a.net - b.net)[0];
      return h ? `${hm(h.t)} ${usd(h.net)}` : "–";
    })()}.`,
    ``,
    `## Hour by hour`,
    ``,
    `| hour (UTC) | balance | equity | DD % (end) | margin | orders closed | pos opened / closed / open | wins | Return PF | cash PF (base $1) | sized $ PF diagnostic | net | DDT now (h) | DDR (hour) | cum net | cum Return PF | cum sized $ PF diagnostic |`,
    `|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|`,
    ...d.hours.map(
      (h) =>
        `| ${hm(h.t)}${h.partial ? ` (${h.minutes} min)` : ""} | ${usd(h.balance)} | ${usd(h.equity)} | ${pct(h.ddEndPct)} | ${usd(h.marginMax)} | ${h.orders} | ${h.posOpened} / ${h.posClosed} / ${h.posOpenEnd} | ${h.wins} | ${h.orders ? pf(h) : "–"} | ${h.orders ? cashPf(h) : "–"} | ${h.orders ? sizedDollarPf(h) : "–"} | ${usd(h.net)} | ${f2(h.ddtNowH)} | ${ddr(h.ddrHour)} | ${usd(h.cumNet)} | ${pf({ gpR: h.cumGpR, glR: h.cumGlR, n: h.cumOrders })} | ${sizedDollarPf({ gp: h.cumGp, gl: h.cumGl, n: h.cumOrders })} |`,
    ),
    ``,
    `## Per strategy type`,
    ``,
    ...grp(d.types, "type"),
    ``,
    ...grp(d.subTypes, "type · sub-type"),
    ``,
    `## Per indication kind`,
    ``,
    ...grp(d.indKinds, "indication kind"),
    ``,
    `## Per signal source`,
    ``,
    ...grp(d.sources, "source"),
    ``,
    `Window of ${s.runH} h: a single short sample — it describes processing on this input; source provenance is stated above, and durable forward performance is not established.`,
    ``,
  ].join("\n");
}

// ── the standalone HTML report ───────────────────────────────────────────────────────────────────────────────
function renderHtml(d) {
  // The browser uses summary tables/curves only. Exact per-order allocation rows
  // remain complete in data.json instead of being duplicated into a giant HTML string.
  const { sizedOrders, sizedOpenOrders, ...summary } = d;
  const { signalSteps, ...engineSummary } = d.engine ?? {};
  if (signalSteps) summary.engine = engineSummary;
  const normalized = {
    ...summary,
    ...(signalSteps ? { selectionEvidence: { file: "data.json", steps: signalSteps.length,
      keys: signalSteps.reduce((n, step) => n + (step.keys?.length ?? 0), 0) } } : {}),
    evidence: {
      ...d.evidence,
      qualification: sessionQualificationEvidence(d.evidence?.qualification),
      returns: d.evidence?.returns ?? sessionReturnEvidence({}),
    },
    ...(sizedOrders || sizedOpenOrders
      ? {
          allocationEvidence: {
            file: "data.json",
            settledRows: sizedOrders?.length ?? 0,
            openRows: sizedOpenOrders?.length ?? 0,
          },
        }
      : {}),
  };
  const json = JSON.stringify(normalized).replace(/</g, "\\u003c");
  const stamp = (t) => new Date(t).toISOString().slice(0, 16).replace("T", " ");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>CTS-A-O Session ${stamp(d.window.startT)} → ${stamp(d.window.endT)} UTC</title>
<style>
:root {
  color-scheme: light;
  --bg: #f6f6f4; --surface: #fcfcfb; --surface-2: #f0efec; --border: #e2e1dc;
  --text: #0b0b0b; --text-2: #52514e; --muted: #7a7974; --grid: #e6e5e0;
  --pos: #2a78d6; --neg: #e34948; --pos-bg: rgba(42,120,214,.16); --neg-bg: rgba(227,73,72,.16);
  --s1: #2a78d6; --s2: #eb6834; --s3: #1baf7a; --s4: #eda100; --s5: #e87ba4; --s6: #008300; --s7: #4a3aa7; --s8: #e34948;
  --ok: #008300; --bad: #c62828;
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    color-scheme: dark;
    --bg: #121211; --surface: #1a1a19; --surface-2: #232321; --border: #33332f;
    --text: #ffffff; --text-2: #c3c2b7; --muted: #8f8e86; --grid: #2c2c29;
    --pos: #3987e5; --neg: #e66767; --pos-bg: rgba(57,135,229,.22); --neg-bg: rgba(230,103,103,.22);
    --s1: #3987e5; --s2: #d95926; --s3: #199e70; --s4: #c98500; --s5: #d55181; --s6: #008300; --s7: #9085e9; --s8: #e66767;
    --ok: #4caf50; --bad: #ef5350;
  }
}
:root[data-theme="dark"] {
  color-scheme: dark;
  --bg: #121211; --surface: #1a1a19; --surface-2: #232321; --border: #33332f;
  --text: #ffffff; --text-2: #c3c2b7; --muted: #8f8e86; --grid: #2c2c29;
  --pos: #3987e5; --neg: #e66767; --pos-bg: rgba(57,135,229,.22); --neg-bg: rgba(230,103,103,.22);
  --s1: #3987e5; --s2: #d95926; --s3: #199e70; --s4: #c98500; --s5: #d55181; --s6: #008300; --s7: #9085e9; --s8: #e66767;
  --ok: #4caf50; --bad: #ef5350;
}
* { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; }
body { margin: 0; background: var(--bg); color: var(--text); font: 14px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
main { max-width: 1240px; margin: 0 auto; padding: 24px 16px 64px; }
h1 { font-size: 22px; line-height: 1.25; margin: 0 0 6px; letter-spacing: -.01em; }
h2 { font-size: 17px; margin: 40px 0 6px; padding-top: 8px; border-top: 1px solid var(--border); }
h3 { font-size: 14px; margin: 22px 0 6px; color: var(--text-2); font-weight: 600; }
p { margin: 6px 0; }
.sub, .note { color: var(--text-2); }
.note { font-size: 12.5px; max-width: 900px; }
.mono, td, th, .kpi .v { font-variant-numeric: tabular-nums; }
nav.toc { display: flex; flex-wrap: wrap; gap: 6px 14px; margin: 14px 0 4px; font-size: 13px; }
nav.toc a { color: var(--text-2); text-decoration: none; border-bottom: 1px dotted var(--muted); }
nav.toc a:hover { color: var(--text); }
.chips { display: flex; flex-wrap: wrap; gap: 6px; margin: 10px 0; }
.chip { background: var(--surface-2); border: 1px solid var(--border); border-radius: 999px; padding: 2px 10px; font-size: 12px; color: var(--text-2); }
.kpis { display: grid; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); gap: 10px; margin: 16px 0; }
.kpi { background: var(--surface); border: 1px solid var(--border); border-radius: 10px; padding: 10px 12px; min-width: 0; }
.kpi .l { font-size: 12px; color: var(--text-2); }
.kpi .v { font-size: 20px; font-weight: 650; line-height: 1.3; overflow-wrap: anywhere; }
.kpi .s { font-size: 12px; color: var(--muted); }
.pos { color: var(--pos); } .neg { color: var(--neg); }
.grid2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 520px), 1fr)); gap: 14px; }
.card { background: var(--surface); border: 1px solid var(--border); border-radius: 10px; padding: 12px 12px 6px; min-width: 0; position: relative; }
.card h3 { margin: 0 0 2px; color: var(--text); }
.card .cap { font-size: 12px; color: var(--text-2); margin-bottom: 4px; }
.legend { display: flex; flex-wrap: wrap; gap: 4px 14px; font-size: 12px; color: var(--text-2); margin: 2px 0 4px; }
.legend i { display: inline-block; width: 14px; height: 3px; border-radius: 2px; vertical-align: middle; margin-right: 5px; }
.chart { width: 100%; position: relative; }
.chart svg { display: block; width: 100%; overflow: visible; }
.chart text { fill: var(--muted); font-size: 11px; }
.chart .gl { stroke: var(--grid); stroke-width: 1; }
.chart .zl { stroke: var(--muted); stroke-width: 1; }
.chart .xh { stroke: var(--muted); stroke-width: 1; stroke-dasharray: 3 3; }
.tip { position: absolute; pointer-events: none; z-index: 5; background: var(--surface); border: 1px solid var(--border); border-radius: 8px; padding: 6px 9px; font-size: 12px; box-shadow: 0 4px 16px rgba(0,0,0,.14); white-space: nowrap; display: none; }
.tip b { font-weight: 600; }
.tip .row { display: flex; gap: 10px; justify-content: space-between; }
.tip .sw { display: inline-block; width: 8px; height: 8px; border-radius: 2px; margin-right: 5px; }
.tw { overflow-x: auto; -webkit-overflow-scrolling: touch; border: 1px solid var(--border); border-radius: 10px; background: var(--surface); margin: 8px 0 4px; max-width: 100%; }
.tw.tall { max-height: 560px; overflow-y: auto; }
table { border-collapse: collapse; width: 100%; font-size: 12.5px; }
th, td { padding: 5px 9px; text-align: right; white-space: nowrap; border-bottom: 1px solid var(--grid); }
th:first-child, td:first-child, th.l, td.l { text-align: left; }
thead th { position: sticky; top: 0; background: var(--surface-2); color: var(--text-2); font-weight: 600; z-index: 1; }
th.sort { cursor: pointer; user-select: none; }
th.sort:hover { color: var(--text); }
th.sort[aria-sort="ascending"]::after { content: " ▲"; font-size: 9px; }
th.sort[aria-sort="descending"]::after { content: " ▼"; font-size: 9px; }
tfoot td { font-weight: 650; background: var(--surface-2); border-top: 1px solid var(--border); }
tbody tr:hover td { background: var(--surface-2); }
td.cp { background: var(--pos-bg); } td.cn { background: var(--neg-bg); }
.tools { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin: 6px 0; font-size: 12.5px; color: var(--text-2); }
.tools input, .tools select { font: inherit; color: var(--text); background: var(--surface); border: 1px solid var(--border); border-radius: 6px; padding: 4px 8px; max-width: 100%; }
.ok { color: var(--ok); } .bad { color: var(--bad); }
.warn { border: 1px solid var(--neg); background: var(--neg-bg); border-radius: 10px; padding: 8px 12px; font-size: 13px; }
.theme { position: absolute; top: 18px; right: 16px; }
.theme button { font: inherit; font-size: 12px; color: var(--text-2); background: var(--surface); border: 1px solid var(--border); border-radius: 6px; padding: 3px 9px; cursor: pointer; }
header { position: relative; padding-right: 70px; }
details summary { cursor: pointer; color: var(--text-2); margin: 8px 0; }
.badge { display: inline-block; padding: 0 8px; border-radius: 999px; font-size: 11.5px; line-height: 18px; border: 1px solid var(--border); color: var(--text-2); white-space: nowrap; }
.badge.ch { background: var(--pos-bg); color: var(--pos); border-color: transparent; }
.badge.vo { background: var(--surface-2); color: var(--text); }
.badge.no { color: var(--muted); }
.badge.na { color: var(--muted); border-style: dashed; }
td.wrap { white-space: normal; min-width: 180px; max-width: 320px; }
tr.base td { background: var(--surface-2); font-weight: 600; }
@media (max-width: 600px) {
  main { padding: 16px 16px 48px; }
  h1 { font-size: 19px; }
  .kpi .v { font-size: 17px; }
  .kpis { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
}
</style>
</head>
<body>
<main id="app"></main>
<div class="tip" id="tip"></div>
<script>
const DATA = ${json};
(${clientMain.toString()})(DATA);
</script>
</body>
</html>
`;
}

// The page's own code (runs in the browser; embedded with toString — never called in node).
function clientMain(D) {
  const H = 3600000;
  // the page runs on its own: it sees no top-level helper of this script (a call to one threw a ReferenceError and
  // left the whole page blank) — its own copies, kept in sync with the top-level baseGateRows / baseRangeText
  const baseGateRows = (e) =>
    (e?.baseGates ?? []).filter((r) => r && typeof r.passedAnyRange === "number");
  const baseRangeText = (e) => {
    const rows = (e?.baseByRange ?? []).filter((r) => r.enabled || r.tag === "sig");
    if (!rows.length) return "–";
    const eng = rows.filter((r) => r.tag !== "sig");
    // Keep the browser report in sync with Markdown: equal counts can be genuine independent range results.
    const flat =
      eng.length > 1 &&
      eng.some((r) => !Number.isFinite(r.ownCells)) &&
      eng.every((r) => r.evaluated === eng[0].evaluated && r.passed === eng[0].passed);
    return (
      rows
        .map(
          (r) =>
            `${r.range} min PF ${Number.isFinite(r.minPf) ? r.minPf.toFixed(2) : "–"} · ${r.passed ?? 0}/${r.evaluated ?? 0}${r.passed && r.pfPassedMedian != null ? ` · ${r.passedGp > 0 && r.passedGl === 0 ? `pooled PF ∞ (no loss), median gate score ${r.pfPassedMedian.toFixed(2)}` : `median gate PF score ${r.pfPassedMedian.toFixed(2)}`}` : ""}` +
            // no own Base cell: these are the DEFAULT protect's figures (the same numbers the Wide row
            // carries), not a measurement of the range's own distances — say so instead of printing a copy
            (r.tag && r.tag !== "sig" && r.ownCells === 0
              ? " (judged at the default cell — Wide's figures)"
              : ""),
        )
        .join(" · ") +
      (flat ? " (this runtime gave every range the overall count: no per-range split)" : "")
    );
  };
  const baseSummaryText = (e) => {
    const passed = e?.basePassed ?? 0;
    const evaluated = e?.baseEvaluated ?? 0;
    if (!e?.signals?.enabled) return `Engine Base ${passed}/${evaluated} pairs passed`;
    const signalRange = (e.baseByRange ?? []).find((r) => r.tag === "sig");
    const signalPassed = e.signals.representativePassed ?? signalRange?.passed ?? 0;
    const signalEvaluated = signalRange?.evaluated ?? e.signals.pairs ?? 0;
    return e.signals.representativeBaseGate
      ? `Base ${passed}/${evaluated} pairs passed (engine and gated Signals)`
      : `Engine Base ${passed}/${evaluated} pairs passed; Signals ${signalPassed}/${signalEvaluated} representative pairs pass the diagnostic gate (excluded from Base totals)`;
  };
  const $ = (s, el = document) => el.querySelector(s);
  const esc = (s) =>
    String(s).replace(
      /[&<>"]/g,
      (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c],
    );
  const fin = (v) => typeof v === "number" && Number.isFinite(v);
  const n2 = (v, d = 2) =>
    fin(v)
      ? v.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d })
      : "–";
  const usd = (v, d = 2) => (fin(v) ? (v < 0 ? "−$" : "$") + n2(Math.abs(v), d) : "–");
  const susd = (v) => (fin(v) ? (v > 0 ? "+" : v < 0 ? "−" : "") + "$" + n2(Math.abs(v)) : "–");
  const pct = (v, d = 2) => (fin(v) ? n2(v * 100, d) + " %" : "–");
  const pfTxt = (gp, gl, n) =>
    n === 0
      ? "–"
      : !fin(gp) || !fin(gl)
        ? "unavailable"
        : gl === 0
          ? gp > 0
            ? "∞ (no loss)"
            : "–"
          : n2(gp / gl);
  const pfVal = (gp, gl) => (gl === 0 ? (gp > 0 ? 1e9 : 0) : gp / gl);
  const variantUnitKnown = (s) =>
    s?.pfBasis === "unit-net-returns" && fin(s.unitGp) && fin(s.unitGl);
  const variantPf = (s) =>
    variantUnitKnown(s)
      ? pfTxt(s.unitGp, s.unitGl, s.orders)
      : s?.pfBasis === "unavailable"
        ? "unavailable (unknown returns)"
        : "unit basis not recorded";
  const hm = (t) => new Date(t).toISOString().slice(11, 16);
  const dt = (t) => new Date(t).toISOString().slice(0, 16).replace("T", " ");
  const cls = (v) => (v > 0 ? "pos" : v < 0 ? "neg" : "");
  const S = D.settings;
  const T = D.total;
  const hourLabel = (h) => hm(h.t) + (h.partial ? " (" + h.minutes + " min)" : "");

  // ── theme toggle ──
  const root = document.documentElement;
  try {
    const saved = localStorage.getItem("cts-theme");
    if (saved) root.dataset.theme = saved;
  } catch {
    // storage blocked: the system theme applies
  }

  // ── page skeleton ──
  const app = $("#app");
  // every indication's funnel (Base → strategy sets → validation → orders), with the strategy types and exit models
  // its sets carry: an indication with sets but no validated config was evaluated and did not clear its own gates
  function funnelHtml(C) {
    const rows = Object.entries(C.perInd).sort(
      (a, b) => b[1].orders - a[1].orders || b[1].configs - a[1].configs || (a[0] < b[0] ? -1 : 1),
    );
    const T = rows.reduce(
      (t, [, a]) => {
        for (const k of [
          "baseEval",
          "basePass",
          "rangePass",
          "configs",
          "validated",
          "executed",
          "orders",
          "gp",
          "gl",
        ])
          t[k] += a[k];
        return t;
      },
      {
        baseEval: 0,
        basePass: 0,
        rangePass: 0,
        configs: 0,
        validated: 0,
        executed: 0,
        orders: 0,
        gp: 0,
        gl: 0,
      },
    );
    const types = ["normal", "trailing", "trailing-only", "exit", "dca", "dca-active", "axis"];
    const fmtSets = (o) =>
      types
        .filter((k) => o[k])
        .map((k) => `${k} ${o[k]}`)
        .join(" · ") || "–";
    const fmtEx = (o) =>
      Object.entries(o)
        .map(([k, v]) => `${k} ${v}`)
        .join(" · ") || "–";
    const tr = (name, a) =>
      `<tr><td>${esc(name)}</td><td>${esc(a.kind ?? "")}</td><td>${(a.lanes ?? []).map((x) => x + "m").join(" ")}</td><td class="num">${a.baseEval}</td><td class="num">${a.basePass}</td><td class="num">${a.rangePass}</td><td class="num">${a.configs}</td><td>${fmtSets(a.sets ?? {})}</td><td>${fmtEx(a.exitModels ?? {})}</td><td class="num">${a.validated}</td><td class="num">${a.executed}</td><td class="num">${a.orders}</td><td class="num">${pfTxt(a.gp, a.gl)}</td><td>${fmtEx(a.exits ?? {})}</td></tr>`;
    return `<p class="note">Per base indication (every lane together): Base combos evaluated and passed (at the default cell, and at a range's own cell), the strategy sets built from it (one per config: strategy type × exit model), the configs validated (seated in the Real stage at least once in the run) and executed, the orders with their PF and how they exited. ${rows.length} indications · ${T.baseEval} Base evaluations · ${T.basePass} passed (${T.rangePass} at a range cell) · ${T.configs} strategy sets · ${T.validated} validated · ${T.executed} executed · ${T.orders} orders (PF ${pfTxt(T.gp, T.gl)}).</p>
<div class="tw tall"><table><thead><tr><th>Indication</th><th>Kind</th><th>Lanes</th><th>Base eval</th><th>Base pass</th><th>Range cell pass</th><th>Sets</th><th>Sets by type</th><th>Exit models</th><th>Validated</th><th>Executed</th><th>Orders</th><th>PF</th><th>Exits</th></tr></thead><tbody>${rows.map(([k, a]) => tr(k, a)).join("")}</tbody></table></div>`;
  }
  // every strategy type × exit model × exit reason: is every exit strategy running, and how it does
  function exitsHtml(C) {
    const rows = Object.entries(C.exits).sort((a, b) => (a[0] < b[0] ? -1 : 1));
    const models = [...new Set(rows.map(([k]) => k.split("|").slice(0, 2).join(" · ")))];
    return `<p class="note">Orders of the run by strategy type and exit model (fixed target/stop, trailing, ATR) and how each exited (tp = target, sl = stop, trail = trailing stop, time = hold limit). ${models.length} type × exit-model combinations traded.</p>
<div class="tw"><table><thead><tr><th>Type</th><th>Exit model</th><th>Exit</th><th>Orders</th><th>PF</th><th>Net Σ %</th></tr></thead><tbody>${rows
      .map(([k, e]) => {
        const [t, m, w] = k.split("|");
        return `<tr><td>${esc(t)}</td><td>${esc(m)}</td><td>${esc(w)}</td><td class="num">${e.n}</td><td class="num">${pfTxt(e.gp, e.gl)}</td><td class="num">${((e.gp - e.gl) * 100).toFixed(1)}</td></tr>`;
      })
      .join("")}</tbody></table></div>`;
  }
  // config-set completeness: per range × type the grid's cells and what became of them, and a heatmap of every
  // indication × range · type: the share of its grid cells kept as configs (blank: the range or type does not apply)
  function setsHtml(C) {
    const RG = {
      mc: "Micro",
      mn: "Minimal",
      mp: "Minimal plus",
      sh: "Short",
      gn: "General",
      lg: "Long",
      wide: "Wide",
    };
    const RO = ["Micro", "Minimal", "Minimal plus", "Short", "General", "Long", "Wide"];
    const TO = ["normal", "trailing", "trailing-only", "exit", "dca", "dca-active", "axis"];
    const col = (x) => `${RG[x.tag] ?? x.tag}|${x.kind}`;
    const cols = [...new Set(C.sets.map(col))].sort(
      (a, b) =>
        RO.indexOf(a.split("|")[0]) - RO.indexOf(b.split("|")[0]) ||
        TO.indexOf(a.split("|")[1]) - TO.indexOf(b.split("|")[1]),
    );
    const by = new Map();
    for (const x of C.sets) {
      const a = by.get(col(x)) ?? {
        inds: 0,
        withSets: 0,
        grid: 0,
        built: 0,
        kept: 0,
        postGateRejected: 0,
        few: 0,
        skip: {},
      };
      a.inds++;
      if (x.built > 0) a.withSets++;
      a.grid += x.grid;
      a.built += x.built;
      a.kept += x.kept;
      a.postGateRejected += x.postGateRejected ?? 0;
      a.few += x.few;
      for (const [w, n] of Object.entries(x.skip)) a.skip[w] = (a.skip[w] ?? 0) + n;
      by.set(col(x), a);
    }
    const skipTxt = (o) =>
      Object.entries(o)
        .map(([w, n]) => `${w} ${n.toLocaleString("en-US")}`)
        .join(" · ") || "–";
    const sum = `<div class="tw"><table><thead><tr><th>Range</th><th>Type</th><th>Indications</th><th>With sets</th><th>Grid cells</th><th>Built</th><th>Kept before gate</th><th>Gate rejected</th><th>Eligible</th><th>Too few closes</th><th>Not built (why)</th></tr></thead><tbody>${cols
      .map((k) => {
        const a = by.get(k);
        const [rg, kind] = k.split("|");
        return `<tr><td>${esc(rg)}</td><td>${esc(kind)}</td><td class="num">${a.inds}</td><td class="num">${a.withSets}</td><td class="num">${a.grid.toLocaleString("en-US")}</td><td class="num">${a.built.toLocaleString("en-US")}</td><td class="num">${a.kept.toLocaleString("en-US")}</td><td class="num">${a.postGateRejected.toLocaleString("en-US")}</td><td class="num">${(a.kept - a.postGateRejected).toLocaleString("en-US")}</td><td class="num">${a.few.toLocaleString("en-US")}</td><td>${esc(skipTxt(a.skip))}</td></tr>`;
      })
      .join("")}</tbody></table></div>`;
    const cell = new Map(C.sets.map((x) => [`${x.ind}|${col(x)}`, x]));
    const inds = [...new Set(C.sets.map((x) => x.ind))].sort();
    const shade = (f) =>
      ` style="background:color-mix(in srgb, var(${f >= 0.999 ? "--pos" : "--neg"}) ${Math.round(12 + (f >= 0.999 ? 40 : (1 - f) * 48))}%, transparent)"`;
    const heat = `<div class="tw tall"><table><thead><tr><th>Indication</th>${cols.map((k) => `<th>${esc(k.replace("|", " · "))}</th>`).join("")}</tr></thead><tbody>${inds
      .map(
        (i) =>
          `<tr><td class="l">${esc(i)}</td>${cols
            .map((k) => {
              const x = cell.get(`${i}|${k}`);
              if (!x || !x.grid) return `<td class="num">–</td>`;
              const f = x.kept / x.grid;
              return `<td class="num"${shade(f)} title="${x.grid} grid cells · built ${x.built} · kept ${x.kept} · too few closes ${x.few} · not built: ${esc(skipTxt(x.skip))} · ${x.tps} targets × ${x.sls} stops × ${x.trails} trails">${Math.round(f * 100)} %<br><span class="note">${x.kept}/${x.grid}</span></td>`;
            })
            .join("")}</tr>`,
      )
      .join("")}</tbody></table></div>`;
    const none = C.noSets?.length
      ? `<p class="note">Engine indications Base evaluated that built no set (${C.noSets.length}): ${esc(C.noSets.join(", "))}.</p>`
      : `<p class="note">Every engine indication Base evaluated built config sets.</p>`;
    return `<p class="note">${C.allSets ? "<b>grid.allSets</b>: every evaluated engine pair builds every range it applies to, every target × stop × trail × hold; the evaluation alone decides the seats." : "The Base gate decides which pairs (per range) and which targets build their sets; every other cell is listed as not built, with the reason."} Grid cells: every target × stop × trail × hold of the range for that type; built: simulated; kept: a tape that can take a seat; too few closes: simulated, then dropped (the range gate's last N cannot be met); not built: baseRange (the pair did not pass Base in that range), baseTarget (that target did not pass Base), duplicate (two cells map onto one config on a slow lane).</p>${sum}<h3>Config sets per indication: share of the grid kept (hover: built, dropped, why, targets × stops × trails)</h3>${heat}${none}`;
  }
  // heatmaps per range: target (columns) × stop ratio (rows), PF unit and closes — every config computed, the configs
  // that passed their evaluation, the orders executed; per indication × target for the passed configs. The colour
  // deepens with the distance from PF 1 (blue above, red below); a cell without closes stays blank.
  function heatHtml(Hm) {
    const shade = (gp, gl, n) => {
      // clientMain is serialized into standalone HTML and cannot import helpers.
      if (!(Number.isFinite(n) && n > 0) || !Number.isFinite(gp) || !Number.isFinite(gl) || gp < 0 || gl < 0 || gp === gl) return "";
      const pf = gl > 0 ? gp / gl : 8;
      if (!Number.isFinite(pf) || pf === 1) return "";
      const d = Math.min(1, Math.abs(Math.log2(Math.max(pf, 1e-3))) / 2);
      const pc = Math.round(10 + d * 50);
      return ` style="background:color-mix(in srgb, var(${pf > 1 ? "--pos" : "--neg"}) ${pc}%, transparent)"`;
    };
    const td = (z) =>
      z.n
        ? `<td class="num"${shade(z.gp, z.gl, z.n)} title="${z.n} closes${z.cfgs ? ` · ${z.cfgs} configs` : ""}">${pfTxt(z.gp, z.gl, z.n)}<br><span class="note">${z.n}</span></td>`
        : `<td class="num">–</td>`;
    const sum = (xs) =>
      xs.reduce(
        (z, x) =>
          x ? { n: z.n + x.n, gp: z.gp + x.gp, gl: z.gl + x.gl, cfgs: z.cfgs + (x.cfgs ?? 0) } : z,
        { n: 0, gp: 0, gl: 0, cfgs: 0 },
      );
    const keyOf = (c) => `${c.range}|${c.kind}|${c.tp}|${c.slx}|${c.trx}`;
    const RO = ["Micro", "Minimal", "Minimal plus", "Short", "General", "Long", "Wide"];
    const ranges = [...new Set(Hm.cells.map((c) => c.range))].sort(
      (a, b) => ((RO.indexOf(a) + 99) % 99) - ((RO.indexOf(b) + 99) % 99),
    );
    const parts = [
      ["all", "Every config computed"],
      ["passed", "Passed its evaluation"],
      ["exec", "Orders executed"],
    ];
    const body = ranges
      .map((rg) => {
        const cs = Hm.cells.filter((c) => c.range === rg);
        const tps = [...new Set(cs.map((c) => c.tp))].sort((a, b) => a - b);
        const sls = [...new Set(cs.map((c) => c.slx))].sort((a, b) => a - b);
        const trs = [...new Set(cs.map((c) => c.trx))].sort((a, b) => a - b);
        const kinds = [...new Set(cs.map((c) => c.kind))].sort();
        const val = (part, c) => (part === "exec" ? Hm.exec[keyOf(c)] : c[part]);
        // the same cells by trailing distance (rows: trail ÷ target, 0 = no trail; every stop together)
        const gridTr = (part, label) =>
          `<div class="card"><h3>${esc(label)}</h3><div class="tw"><table><thead><tr><th>trail ÷ target</th>${tps.map((t) => `<th>tp ${t} %</th>`).join("")}<th>all</th></tr></thead><tbody>${trs
            .map(
              (tr) =>
                `<tr><td>${tr ? `${tr}×` : "no trail"}</td>${tps.map((t) => td(sum(cs.filter((c) => c.tp === t && c.trx === tr).map((c) => val(part, c))))).join("")}${td(sum(cs.filter((c) => c.trx === tr).map((c) => val(part, c))))}</tr>`,
            )
            .join("")}</tbody></table></div></div>`;
        const grid = (part, label, kind) =>
          `<div class="card"><h3>${esc(label)}</h3><div class="tw"><table><thead><tr><th>stop ÷ target</th>${tps.map((t) => `<th>tp ${t} %</th>`).join("")}<th>all</th></tr></thead><tbody>${sls
            .map(
              (sl) =>
                `<tr><td>${sl}×</td>${tps.map((t) => td(sum(cs.filter((c) => c.tp === t && c.slx === sl && (!kind || c.kind === kind)).map((c) => val(part, c))))).join("")}${td(sum(cs.filter((c) => c.slx === sl && (!kind || c.kind === kind)).map((c) => val(part, c))))}</tr>`,
            )
            .join(
              "",
            )}<tr><td><b>all</b></td>${tps.map((t) => td(sum(cs.filter((c) => c.tp === t && (!kind || c.kind === kind)).map((c) => val(part, c))))).join("")}${td(sum(cs.filter((c) => !kind || c.kind === kind).map((c) => val(part, c))))}</tr></tbody></table></div></div>`;
        const byKind = kinds
          .map(
            (k) =>
              `<h3>${esc(rg)} · ${esc(k)}</h3><div class="grid2">${parts.map(([part, label]) => grid(part, label, k)).join("")}</div>`,
          )
          .join("");
        const ind = Hm.ind.filter((x) => x.range === rg);
        const inds = [...new Set(ind.map((x) => x.ind))].sort();
        const itps = [...new Set(ind.map((x) => x.tp))].sort((a, b) => a - b);
        const indTable = inds.length
          ? `<h3>${esc(rg)} — indications × target (configs that passed their evaluation; last column: every config computed)</h3><div class="tw tall"><table><thead><tr><th>indication</th>${itps.map((t) => `<th>tp ${t} %</th>`).join("")}<th>passed</th><th>computed</th></tr></thead><tbody>${inds
              .map((i) => {
                const xs = ind.filter((x) => x.ind === i);
                return `<tr><td class="l">${esc(i)}</td>${itps.map((t) => td(sum(xs.filter((x) => x.tp === t).map((x) => x.passed)))).join("")}${td(sum(xs.map((x) => x.passed)))}${td(sum(xs.map((x) => x.all)))}</tr>`;
              })
              .join("")}</tbody></table></div>`
          : "";
        const trTable =
          trs.length > 1
            ? `<h3>${esc(rg)} — target × trailing distance (every type and stop together)</h3><div class="grid2">${parts.map(([part, label]) => gridTr(part, label)).join("")}</div>`
            : "";
        return `<h3>${esc(rg)} — every type together</h3><div class="grid2">${parts.map(([part, label]) => grid(part, label, "")).join("")}</div>${trTable}${kinds.length > 1 ? byKind : ""}${indTable}`;
      })
      .join("");
    return `<p class="note">Every engine config's closes in the run, grouped by its protect cell: target (columns, % of price), stop as a multiple of the target (rows), every trail together. <i>Every config computed</i> is the whole grid as the engine computed it; <i>Passed its evaluation</i> is the configs seated at the run start (configEval, the gates the live desk applies); <i>Orders executed</i> is what the run traded through every gate and cap (unit basis). Cell: PF unit, closes below; hover for the config count.</p>${body}`;
  }
  const sec = (id, title, html) => `<section id="${id}"><h2>${title}</h2>${html}</section>`;
  const kpi = (l, v, s = "", c = "") =>
    `<div class="kpi"><div class="l">${l}</div><div class="v ${c}">${v}</div>${s ? `<div class="s">${s}</div>` : ""}</div>`;
  const onToggles = Object.entries(S.toggles)
    .filter(([, v]) => v)
    .map(([k]) => k)
    .join(", ");
  const rangesOn = Object.entries(S.ranges)
    .filter(([, v]) => v)
    .map(([k]) => k)
    .join(", ");
  const sigTotal = D.classes.find((r) => r.key === "Signals");

  // ── enabled / disabled overviews (walk-forward variants) and the live sizing replay: section skeletons ──
  const V = D.variants;
  const Z = D.sizingReplay;
  const VAR_GROUPS = {
    types: { title: "Strategy types", sec: "variants" },
    signals: { title: "Signals and direction acceptance", sec: "variants" },
    coordination: { title: "Coordination", sec: "adjustments" },
    block: { title: "Block mode and steps", sec: "adjustments" },
    gates: { title: "Gates and position cap", sec: "adjustments" },
    tactics: { title: "Tactics (shape the tapes)", sec: "adjustments" },
  };
  const varRows = (g) => (V ? V.rows.filter((r) => r.group === g) : []);
  const varCards = (key, title) => `
<div class="grid2" style="margin-top:10px">
  <div class="card"><h3>Weighted cumulative net per hour — ${esc(title)}</h3><div class="cap">Volume-weighted Σ stored trade % at every hour end; baseline bold, up to 8 variants with the largest change</div><div class="chart" id="cVarCum_${key}"></div></div>
  <div class="card"><h3>Weighted net per variant — ${esc(title)}</h3><div class="cap">Volume-weighted Σ stored trade % over the run; baseline outlined, no-effect variants faded</div><div class="chart" id="cVarNet_${key}"></div></div>
  <div class="card"><h3>Return PF per variant — ${esc(title)}</h3><div class="cap">Unit-return profit factor, execution multiplier removed; bars from PF 1</div><div class="chart" id="cVarPf_${key}"></div></div>
  <div class="card"><h3>Orders per variant — ${esc(title)}</h3><div class="cap">Closed orders in the run (hover: long / short)</div><div class="chart" id="cVarN_${key}"></div></div>
</div>`;
  function variantSections() {
    if (!V) {
      const none = `<p class="note">Not computed for this report: the run had <code>CTS_CORE_VARIANTS=0</code>, or the dump predates the variants.</p>`;
      return (
        sec("variants", "Strategy types on / off", none) +
        sec("adjustments", "Adjustments on / off", none)
      );
    }
    const run = V.rows.filter((r) => r.summary);
    const runMs = run.reduce((a, r) => a + (r.ms ?? 0), 0);
    const cnt = (f) => V.rows.filter(f).length;
    const tally = `<div class="chips">
  <span class="chip">${cnt((r) => r.effect === "orders")} change the orders</span>
  <span class="chip">${cnt((r) => r.effect === "volume")} change only volumes</span>
  <span class="chip">${cnt((r) => r.effect === "none")} no effect</span>
  <span class="chip">${cnt((r) => r.status === "na")} n/a</span>
  <span class="chip">${cnt((r) => r.status === "recompute")} need a recompute</span>
  ${cnt((r) => r.status === "skipped") ? `<span class="chip">${cnt((r) => r.status === "skipped")} skipped (memory)</span>` : ""}
</div>`;
    const intro = `<p class="note">Every row re-runs the session's walk-forward on its own final tapes (${V.tapes.toLocaleString("en-US")} config tapes, ${V.signalTapes.toLocaleString("en-US")} of them signal tapes — no new tapes) with <b>one switch flipped</b> against the baseline, the options the session ran with. <b>Changes results</b>: a different set of orders; <b>changes results (volume)</b>: the same orders at other volumes; <b>no effect</b>: the identical trade set — the switch is not working on this window; <b>n/a</b>: it has nothing to act on (e.g. a Block mode with Block off); <b>needs a recompute</b>: it shapes the tapes when they are built. Return PF excludes recorded combined external execution multiples, including Relate, and retains ladder/tape leg semantics. Net, side/type net, marks and drawdown retain volume-weighted trade % (Σ stored r × 100); these are not account cash results. Archived variants without recorded unit gross sums show <b>unit basis not recorded</b> for primary PF. ${V.reproduces ? "The baseline re-run reproduces the session's run exactly." : `<b class="bad">The baseline re-run differs from the session's run</b> (${V.session.orders} orders, net ${n2(V.session.net)} % in the session) — compare the variants with the baseline row, not with the totals above.`} ${run.length} walk-forward runs in ${n2(runMs / 1000, 0)} s (${n2(runMs / Math.max(1, run.length) / 1000, 1)} s each${V.mainSimMs ? `; the session's own walk-forward took ${n2(V.mainSimMs / 1000, 0)} s` : ""}).</p>`;
    const grp = (g) =>
      varRows(g).length
        ? `<h3>${esc(VAR_GROUPS[g].title)}</h3>${g === "tactics" ? "" : varCards(g, VAR_GROUPS[g].title)}<div class="tw" id="tVar_${g}"></div>`
        : "";
    return (
      sec("variants", "Strategy types on / off", intro + tally + grp("types") + grp("signals")) +
      sec(
        "adjustments",
        "Adjustments on / off",
        `<p class="note">The same re-run for the coordination rules, Block mode / steps, the last-N, symbol and direction gates and the position cap — each flipped alone (a sub-switch of a coordination that was off runs with coordination on: its label says so). Tactics filter entries when the tapes are built: they are listed, not run.</p>` +
          grp("coordination") +
          grp("block") +
          grp("gates") +
          grp("tactics"),
      )
    );
  }
  function sizingSection() {
    if (!Z)
      return sec(
        "sizing",
        "Live sizing replay",
        `<p class="note">Not computed for this report (<code>CTS_CORE_VARIANTS=0</code>).</p>`,
      );
    const r = Z.variants[0].spec;
    const refTxt = `unit ${usd(r.unitUsd)} per lane volume unit · exchange minimum ${usd(r.minUsd)} · volume factor ${r.ratio} · position cap ${r.maxPositionX ? r.maxPositionX + "× equity" : "off"}${r.maxNotionalUsd !== null ? " (≤ " + usd(r.maxNotionalUsd) + ")" : ""} · exposure scaler ${r.maxExposureX ? r.maxExposureX + "× equity" : "off"} · stop-risk budget ${r.maxRiskPct ? pct(r.maxRiskPct, 0) : "off"} · worst-case budget ${r.maxBackstopLossPct ? pct(r.maxBackstopLossPct, 0) : "off"} · top ${esc(String(r.top))} · rebalance ${r.rebalancePct} · max ${r.maxPositions || "∞"} positions`;
    return sec(
      "sizing",
      "Live sizing replay: rebalancing, caps, volume factor",
      `<p class="note">The live control's own sizing replayed on the baseline run: every ${Z.stepMin} minutes the run's positions open at that moment (${Z.positions.toLocaleString("en-US")} orders: config, symbol, side, Block / leg volume, the config's stop distance) are the lanes, the report's balance curve is the equity (from ${usd(S.balance0)}), and each variant runs top configs → per-position cap and exchange minimum → exposure scaler → stop-risk budget → worst-case budget → the exchange orders against the book held at the previous step (an existing position is resized only beyond the rebalance threshold). <b>Sizing only</b>: every price is 1, no fills, slippage, funding or stops of the control positions; the stop is each config's initial protect stop (a trail is not followed)${Z.stopsKnown ? "" : `, <b>unknown in this dump: ${pct(Z.fallbackSl, 0)} assumed</b>, and the top-config ranking has no scores`}; configs are ranked by their selection score at the run start. Reference (the desk's live settings, defaults where the dump has none): ${refTxt}.</p>
<div class="grid2">
  <div class="card"><h3>Gross notional per hour</h3><div class="cap">Σ target notional (long and short), hour average of the samples; reference bold</div><div class="chart" id="cSzGross"></div></div>
  <div class="card"><h3>Exchange orders per hour</h3><div class="cap">Opens + increases + reduces + closes the planner sends, per hour of the run</div><div class="chart" id="cSzOrders"></div></div>
  <div class="card"><h3>Positions at the per-position cap</h3><div class="cap">Average positions whose lanes asked for more than the cap (a higher volume factor sizes them no further)</div><div class="chart" id="cSzCapped"></div></div>
  <div class="card"><h3>Worst-case loss, max</h3><div class="cap">Σ notional × backstop distance, % of account balance (every exchange stop at once)</div><div class="chart" id="cSzWorst"></div></div>
</div>
<h3>Per variant</h3><div class="tw" id="tSizing"></div>
<h3>Reference, hour by hour</h3><div class="tw tall" id="tSizingHours"></div>`,
    );
  }
  app.innerHTML = `
<header>
  <h1>${esc(D.title)}</h1>
  <p class="sub">${esc(D.marketDataLabel)} · the engine itself (Base → Main → Real over the ${S.lanes.join(" / ")} min lanes) · pre-historic ${dt(D.window.preStartT)} → ${dt(D.window.startT)} UTC · run ${dt(D.window.startT)} → ${dt(D.window.endT)} UTC</p>
  <p class="note">${esc(D.evidence.qualification.note)}</p>
  <p class="note">${esc(D.evidence.returns.note)}</p>
  <div class="theme"><button id="themeBtn" type="button" aria-label="Toggle light / dark">Theme</button></div>
  <div class="chips">${D.symbols.map((s) => `<span class="chip">${esc(s)}</span>`).join("")}</div>
  <div class="chips">
    <span class="chip">min PF ${S.gates.minPf}</span>
    <span class="chip">focus: ${S.focus === 0 ? "every combo" : S.focus + " pairs"}</span>
    <span class="chip">disabled kinds: ${S.disabledKinds.length ? esc(S.disabledKinds.join(", ")) : "none"}</span>
    <span class="chip">toggles: ${esc(onToggles)}</span>
    <span class="chip">ranges: ${esc(rangesOn)} · micro ${S.ranges.micro ? "on" : "off"}</span>
    <span class="chip">position caps: ${S.wf.maxPositions || "none"} · signals ${S.wf.signalMaxPositions || "none"}</span>
    <span class="chip">coordination ${S.wf.coord && S.wf.coord.enabled ? "on" : "off"}</span>
    <span class="chip">signals ${S.signals ? "on" : "off"} · last ${S.wf.signalValidLastN}</span>
    <span class="chip">Block ${esc(S.block.mode)} · L${S.block.minActiveLevel}+ active · ratio ${S.block.ratio} · total max ${S.block.maxMult}× (base + all sources)</span>
    <span class="chip">tactics ${esc(S.tactics)}</span>
    <span class="chip">unit ${S.sizing.mode === "fixed" ? usd(S.notional) + " fixed" : n2(S.sizing.pct * 100, 1) + " % of account balance (compounding)"} · ${S.leverage}× · cost ${n2(S.cost * 100)} %</span>
  </div>
</header>
<nav class="toc">
  <a href="#summary">Summary</a><a href="#diagrams">Diagrams</a><a href="#hourly">Hourly</a><a href="#types">Strategy types</a>
  <a href="#typehours">Types per hour</a><a href="#variants">Types on / off</a><a href="#adjustments">Adjustments on / off</a><a href="#sizing">Live sizing replay</a>
  <a href="#indications">Indications</a><a href="#funnel">Funnel</a><a href="#sets">Config sets</a><a href="#exits">Exits</a><a href="#heat">Heatmaps</a><a href="#signals">Signals</a><a href="#symbols">Symbols</a><a href="#checks">Checks</a>
</nav>
<section id="summary">
<div class="kpis">
  ${kpi("Start → end balance", usd(S.balance0) + " → " + usd(T.balanceEnd), T.equityEnd !== undefined ? "equity at end " + usd(T.equityEnd) + " (incl. open MTM)" : "")}
  ${kpi("Net", susd(T.net), pct(T.netPct) + " of the start balance" + (S.sizing.mode !== "fixed" ? " · at a fixed " + usd(T.fixedUnit) + " unit " + susd(T.netU * T.fixedUnit) : ""), cls(T.net))}
  ${kpi("Return PF", pfTxt(T.gpR, T.glR, T.orders), "primary funded settled net returns; normalized cash PF (base $1) uses the same returns")}
  ${kpi("Cash PF (base $1)", pfTxt(T.gpR, T.glR, T.orders), "equal $1 notional per funded order; same canonical unit-return basis as Return PF")}
  ${kpi("Sized $ PF diagnostic", pfTxt(T.gp, T.gl, T.orders), "actual funded sizes; can differ when order notionals vary")}
  ${kpi("DDT", n2(T.ddtH) + " h", "closed orders · equity " + n2(T.equityDdtMaxH) + " h")}
  ${kpi("DDR", T.ddr === null ? "–" : n2(T.ddr), "closed DD " + usd(T.closedMdd) + " ÷ net · equity " + (T.equityDdr === null ? "–" : n2(T.equityDdr)))}
  ${kpi("Max equity drawdown", pct(T.equityMaxDdPct), usd(T.equityMaxDd) + " · marked every minute")}
  ${kpi("Peak margin used", usd(T.marginMax), "funded open avg " + n2(T.fundedOccupancy.avgPositions, 1) + " pos / " + n2(T.fundedOccupancy.avgOrders, 1) + " orders")}
  ${kpi("Positions / orders opened", T.fundedCounts.openedPositions + " / " + T.openedOrders, "funded closed " + T.fundedCounts.closedPositions + " / " + T.orders + " · still open " + T.fundedCounts.openPositions + " / " + T.openEnd.fundedOrders + " · peak " + T.fundedOccupancy.maxPositions + " / " + T.fundedOccupancy.maxOrders)}
  ${kpi("Virtual positions", T.positions.toLocaleString("en-US"), "symbol × side · peak virtual open " + T.maxOpenPositions)}
  ${kpi("Win rate", pct(T.wr, 1), T.wins + " wins / " + T.losses + " losses")}
  ${kpi("Green hours", T.greenHours + " / " + T.fullHours, T.redHours + " red · " + T.flatHours + " flat" + (T.partialHour ? " · last hour partial" : ""))}
  ${kpi("Signals", sigTotal ? susd(sigTotal.net) : "–", sigTotal ? sigTotal.n + " simulated orders · Return PF " + pfTxt(sigTotal.gpR, sigTotal.glR, sigTotal.n) : "no signal orders", sigTotal ? cls(sigTotal.net) : "")}
</div>
${T.ruinT ? `<p class="warn"><b>Equity reached $0 at ${dt(T.ruinT)} UTC</b> (lowest ${usd(T.eqMin)}): at this sizing (${S.sizing.mode === "fixed" ? usd(S.notional) + " per unit" : n2(S.sizing.pct * 100, 1) + " % of account balance per unit"} × the Block multiple, no position caps) an account would have been liquidated there. The book below keeps the engine's orders as they were; orders entered after it are sized at $0. The separate virtual PF records those unallocated closes; the primary PF only uses funded settled orders.</p>` : ""}
${T.feasible === false ? `<p class="warn"><b>Infeasible: margin exceeded equity</b> for ${T.marginOver.minutes} min (first ${dt(T.marginOver.firstT)} UTC, max margin ÷ equity ${n2(T.marginOver.maxRatio)}×).</p>` : ""}
<p class="note"><b>Separate virtual diagnostic:</b> ${T.virtual ? `${T.virtual.n} closes · Return PF ${pfTxt(T.virtual.gpR, T.virtual.glR, T.virtual.n)} before funding allocation; ${T.zeroAllocatedOrders} zero allocations, ${T.unknownAllocations} unknown allocations.` : "not recorded"} Position episodes and explicitly virtual counts describe the native virtual book. Funded opening/settlement totals and headline occupancy use verified allocations; PF uses funded settled orders.</p>
<p class="note"><b>Simulated live sizing replay:</b> ${T.caps && T.caps.on ? `position cap ${T.caps.maxPositionX}× balance per symbol × side, gross cap ${T.caps.maxExposureX}× balance (${esc(T.caps.source)})` : "no caps"} — ${T.caps ? T.caps.capped : 0} orders capped to $0, ${T.caps ? T.caps.scaled : 0} scaled down.${T.uncapped ? ` <b>Without the caps:</b> balance ${usd(S.balance0)} → ${usd(T.uncapped.balanceEnd)} · Return PF ${pfTxt(T.uncapped.gpR ?? T.gpR, T.uncapped.glR ?? T.glR, T.uncapped.n ?? T.orders)} · cash PF (base $1) ${pfTxt(T.uncapped.gpR ?? T.gpR, T.uncapped.glR ?? T.glR, T.uncapped.n ?? T.orders)} · sized $ PF diagnostic ${pfTxt(T.uncapped.gp, T.uncapped.gl, T.uncapped.n ?? T.orders)} · equity max drawdown ${usd(T.uncapped.equityMaxDd)} (${pct(T.uncapped.equityMaxDdPct)}) · margin max ${usd(T.uncapped.marginMax)}.` : ""}
${T.openEnd && T.openEnd.recorded ? `Open at the end: ${T.openEnd.positions} virtual positions / ${T.openEnd.orders} virtual orders (${T.openEnd.fundedOrders} funded), MTM ${susd(T.openEnd.mtm)} (${String(T.openEnd.rule ?? "").startsWith("exact") ? "exact: executed by the engine, marked to market" : "upper bound: tape-level open positions of the executed configs, one unit of volume"}), in the end equity ${usd(T.equityEnd)}.` : "Open positions at the end: not recorded in this dump."}</p>
<p class="note">The combined funded account PF includes engine and separately qualified Signal orders. The Base-to-execution benchmark isolates funded engine orders from Base-qualified pairs whose configs passed post-Base validation; Signals are shown separately. Pre-validation candidate PF is diagnostic only. ${esc(baseSummaryText(D.engine))} (per range, passed / evaluated pairs · applied Base PF floor and passed-pair PF scores: ${esc(baseRangeText(D.engine))}) · Main ${D.engine.mainPairs} pairs · ${D.engine.tapes.toLocaleString("en-US")} tapes · ${esc(D.selectionPhaseLabel)} · compute ${Math.round(D.engine.computeMs / 1000)} s · peak RSS ${D.engine.rssMaxMb} MB${D.runSeconds ? " · session " + Math.round(D.runSeconds / 60) + " min" : ""}. Generated ${esc(D.at)}.
Consistency checks: <b class="${D.checksOk ? "ok" : "bad"}">${D.checks.filter((c) => c.ok).length} of ${D.checks.length} pass</b> (see <a href="#checks">Checks</a>).</p>
${
  baseGateRows(D.engine).length
    ? `<h3>Base gate: what each change would admit</h3>
<p class="note">From the same Base results — no recompute. "pairs in a range" is what the tape stage builds from. The median is a gate score; no-loss uses a finite score of 4, not an exact PF.</p>
<table class="v2"><thead><tr><th>Base gate</th><th>PF floor</th><th>closes</th><th>DDR</th><th>pairs at the default cell</th><th>pairs in a range</th><th>share</th><th>median PF score of the passed</th></tr></thead><tbody>
${baseGateRows(D.engine)
  .map((r, i, xs) => {
    const d = r.passedAnyRange - xs[0].passedAnyRange;
    return `<tr${i === 0 ? ' class="hl"' : ""}><td>${esc(r.change)}</td><td class="n">${r.minPf.toFixed(2)}</td><td class="n">${r.minTrades}</td><td class="n">${r.maxDdr || "off"}</td><td class="n">${r.passed}</td><td class="n">${r.passedAnyRange}${i === 0 ? "" : ` <span class="${d >= 0 ? "pos" : "neg"}">${d >= 0 ? "+" : ""}${d}</span>`}</td><td class="n">${(r.share * 100).toFixed(1)} %</td><td class="n">${r.pfPassedMedian == null ? "–" : r.pfPassedMedian.toFixed(3)}</td></tr>`;
  })
  .join("\n")}
</tbody></table>`
    : ""
}
</section>
${sec(
  "diagrams",
  "Diagrams",
  `
<div class="grid2">
  <div class="card"><h3>Balance and equity</h3><div class="cap">Balance = start + closed orders; equity adds the open orders marked to market (5-minute samples of the minute curve)</div><div class="chart" id="cEq"></div></div>
  <div class="card"><h3>Equity drawdown</h3><div class="cap">Below the running equity peak, % of the peak</div><div class="chart" id="cDd"></div></div>
  <div class="card"><h3>Margin used</h3><div class="cap">Σ unit × volume ÷ ${S.leverage}× of the open orders</div><div class="chart" id="cMg"></div></div>
  <div class="card"><h3>Net per hour</h3><div class="cap">Closed orders of each hour, $</div><div class="chart" id="cHn"></div></div>
</div>
<div class="card" style="margin-top:14px"><h3>Cumulative net per strategy type</h3><div class="cap">Closed orders, $, at every hour end</div><div class="chart" id="cTy"></div></div>
`,
)}
${sec("hourly", "Hour by hour", `<p class="note">One row per hour (UTC). Settled orders and PF / net use the owned cohort <i>closed</i> in the hour; positions are native virtual symbol × direction episodes (opened / closed in the hour / open at its end). Entry requests and open-order counts are virtual diagnostics. DD % and DDT now are on the minute equity; DDR (hour) is the hour's own closed curve, cum columns add every hour so far. Click a header to sort.</p><div class="tw tall" id="tHours"></div><h3>${D.ownedStagesEnabled ? "Historical configuration checks at each decision clock" : "Post-Base validation at each decision clock"}</h3><p class="note">${D.ownedStagesEnabled ? esc(D.ownedStagesText + " The hourly rows below evaluate raw hypothetical configuration history; they are not owned-stage validation results.") : "All eligible configs, including failed evaluations, are counted at their actual decision time using only their own settled history."} These repeated hourly cohorts are not unique-set totals. Passing-set mean PF, no-loss sets and pooled-window PF are separate from subsequent execution PF. Missing archived evidence remains unavailable.</p><div class="tw tall" id="tValidationHours"></div>`)}
${sec(
  "types",
  "Strategy types",
  `
<p class="note">Type = the order's kind (Normal / Trailing / Axis / DCA / DCA Active), signals apart — a partition of the book, so the rows add up to the total. Sub-type splits each by Block (with Block Active on, every executed entry is raised at level ≥ ${S.block.minActiveLevel}). Max DD % = the group's own closed curve from the start balance; green hours = hours with a positive net of the hours with closes.</p>
<h3>By type</h3><div class="tw" id="tTypes"></div>
<h3>By kind (engine + signals)</h3><div class="tw" id="tKinds"></div>
<h3>By type and sub-type</h3><div class="tw" id="tSub"></div>
<h3>Engine vs signals</h3><div class="tw" id="tClasses"></div>
<h3>Normal / Trailing by Block level</h3><div class="tw" id="tLevels"></div>
<h3>Block as its own lane</h3><div id="bLane"></div>
<h3>By Block volume multiple</h3><div class="tw" id="tMult"></div>
<h3>By timeframe lane</h3><div class="tw" id="tLanes"></div>
<h3>By protect range</h3><p class="note">Range of the order's protect cell (TP in multiples of the position cost); signal configs carry no range tag and form their own row, Signals.</p><div class="tw" id="tRanges"></div>
<h3>Long / short</h3><div class="tw" id="tSides"></div>
`,
)}
${sec(
  "typehours",
  "Strategy types per hour",
  `
<h3>Net per hour and type</h3><p class="note">Cell = net $ · orders closed. Shading: blue positive, red negative.</p><div class="tw tall" id="tTypeMatrix"></div>
<h3>Hour × type, line by line</h3><div class="tools"><label>Type <select id="fType"><option value="">all</option></select></label></div><div class="tw tall" id="tTypeHours"></div>
`,
)}
${variantSections()}
${sizingSection()}
${sec(
  "indications",
  "Indications",
  `
<p class="note">Every executed order by its indication: the registry kind (family), and the base indication (without the lane) with its bot. Signals count under their own sig-… indications.</p>
<h3>By indication kind</h3><div class="tw" id="tIndKinds"></div>
<h3>By indication (bot · base)</h3><div class="tools"><label>Filter <input id="fInd" type="search" placeholder="e.g. rsi"></label></div><div class="tw tall" id="tIndBases"></div>
`,
)}
${sec(
  "signals",
  "Signals",
  `
<p class="note">Signal orders per source (the source of the sig-… indication; short and medium ranges together).</p>
<h3>Per source, total</h3><div class="tw" id="tSources"></div>
<h3>Per source and hour</h3><div class="tools"><label>Source <select id="fSrc"><option value="">all</option></select></label></div><div class="tw tall" id="tSrcHours"></div>
`,
)}
${sec("symbols", "Per symbol", `<div class="tw" id="tSyms"></div>`)}
${
  D.coverage
    ? sec(
        "coverage",
        "Processing coverage",
        `<p class="note">What the last compute processed: every bot × indication × lane combo (and every signal combo) evaluated at Base against the combos the settings ask for (${D.coverage.evaluated.toLocaleString("en-US")} of ${D.coverage.expectedCombos.toLocaleString("en-US")}), how many passed Base per indication kind, and the config sets (one tape per config: strategy type × protect range) the later stages evaluated and executed from. A config set with no executed order is computed and evaluated, but no config in it cleared its own gates in the window.</p>
<h3>Base per indication kind</h3><div class="tw" id="tCovKinds"></div>
<h3>Config sets per strategy type and range</h3><div class="tw" id="tCovTapes"></div>`,
      )
    : ""
}
${D.coverage?.perInd ? sec("funnel", "Indication funnel: Base → sets → validation → orders", funnelHtml(D.coverage)) : ""}
${D.coverage?.sets?.length ? sec("sets", "Config sets: completeness per indication (target × stop × trail × hold)", setsHtml(D.coverage)) : ""}
${D.coverage?.exits ? sec("exits", "Exit strategies", exitsHtml(D.coverage)) : ""}
${D.heat ? sec("heat", "Heatmaps: target × stop", heatHtml(D.heat)) : ""}
${sec(
  "checks",
  "Consistency checks",
  `<div class="tw" id="tChecks"></div>
<details><summary>Definitions</summary><div class="tw"><table><tbody>${Object.entries(D.definitions)
    .map(
      ([k, v]) =>
        `<tr><td class="l"><b>${esc(k)}</b></td><td class="l" style="white-space:normal">${esc(v)}</td></tr>`,
    )
    .join("")}</tbody></table></div></details>
<details><summary>Settings and engine (raw)</summary><pre class="note" style="white-space:pre-wrap;overflow-wrap:anywhere">${esc(JSON.stringify({ settings: S, engine: D.engine }, null, 1))}</pre></details>`,
)}
`;

  $("#themeBtn").addEventListener("click", () => {
    const dark = root.dataset.theme
      ? root.dataset.theme === "dark"
      : matchMedia("(prefers-color-scheme: dark)").matches;
    root.dataset.theme = dark ? "light" : "dark";
    try {
      localStorage.setItem("cts-theme", root.dataset.theme);
    } catch {
      // storage blocked: the choice lasts for this view
    }
    drawAll();
  });

  // ── tables ──
  // col: { k, l (label), f (format row → html), v (sort value), t: "s" text / "n" number, c (cell class fn) }
  function table(id, cols, rows, opt = {}) {
    const el = document.getElementById(id);
    if (!el) return;
    const head = `<thead><tr>${cols.map((c, i) => `<th class="sort ${c.t === "s" ? "l" : ""}" data-i="${i}" title="${esc(c.title || "Sort")}">${c.l}</th>`).join("")}</tr></thead>`;
    const body = rows
      .map(
        (r) =>
          `<tr${opt.rc ? ` class="${opt.rc(r)}"` : ""} data-q="${esc((opt.q ? opt.q(r) : "").toLowerCase())}">${cols
            .map((c) => {
              const v = c.v ? c.v(r) : r[c.k];
              const sv = typeof v === "number" ? (Number.isFinite(v) ? v : -1e12) : String(v ?? "");
              const cc = c.c ? c.c(r) : "";
              return `<td class="${c.t === "s" ? "l " : ""}${cc}" data-v="${esc(sv)}">${c.f ? c.f(r) : esc(v ?? "–")}</td>`;
            })
            .join("")}</tr>`,
      )
      .join("");
    const foot = opt.foot
      ? `<tfoot><tr>${cols.map((c, i) => `<td class="${c.t === "s" ? "l" : ""}">${opt.foot[i] ?? ""}</td>`).join("")}</tr></tfoot>`
      : "";
    el.innerHTML = `<table>${head}<tbody>${body}</tbody>${foot}</table>`;
    el.querySelectorAll("th.sort").forEach((th) =>
      th.addEventListener("click", () => {
        const i = +th.dataset.i;
        const asc = th.getAttribute("aria-sort") !== "ascending";
        el.querySelectorAll("th.sort").forEach((x) => x.removeAttribute("aria-sort"));
        th.setAttribute("aria-sort", asc ? "ascending" : "descending");
        const tb = el.querySelector("tbody");
        const num = cols[i].t !== "s";
        const trs = [...tb.rows];
        trs.sort((a, b) => {
          const x = a.cells[i].dataset.v;
          const y = b.cells[i].dataset.v;
          const r = num ? +x - +y : x.localeCompare(y);
          return asc ? r : -r;
        });
        trs.forEach((tr) => tb.appendChild(tr));
      }),
    );
  }
  const filterRows = (id, q) => {
    q = q.toLowerCase();
    document
      .querySelectorAll(`#${id} tbody tr`)
      .forEach((tr) => (tr.style.display = !q || tr.dataset.q.includes(q) ? "" : "none"));
  };
  const net = (k = "net", lbl = "net") => ({
    k,
    l: lbl,
    f: (r) => `<span class="${cls(r[k])}">${susd(r[k])}</span>`,
    v: (r) => r[k],
  });
  const pfCol = (gp = "gpR", gl = "glR", n = "n") => ({
    l: "Return PF",
    title:
      "primary: positive net returns ÷ absolute negative net returns, simulated closed orders after costs",
    f: (r) => pfTxt(r[gp], r[gl], r[n]),
    v: (r) => (r[n] ? pfVal(r[gp], r[gl]) : -1),
  });
  const cashPfCol = (n = "n") => ({
    l: "cash PF (base $1)",
    title:
      "normalized: every funded closed order has equal $1 notional and its canonical unit return; should match Return PF",
    f: (r) => pfTxt(r.gpR, r.glR, r[n]),
    v: (r) => (r[n] ? pfVal(r.gpR, r.glR) : -1),
  });
  const sizedDollarPfCol = (n = "n") => ({
    l: "sized $ PF diagnostic",
    title:
      "actual gross cash gains ÷ losses after funded sizing; Block/coordination and ladder volume are already in r",
    f: (r) => pfTxt(r.gp, r.gl, r[n]),
    v: (r) => (r[n] ? pfVal(r.gp, r.gl) : -1),
  });
  const numCol = (k, l, d = 0) => ({
    k,
    l,
    f: (r) => (d ? n2(r[k], d) : (r[k] ?? 0).toLocaleString("en-US")),
    v: (r) => r[k],
  });
  const groupCols = (label) => [
    { k: "key", l: label, t: "s" },
    numCol("n", "orders"),
    numCol("positions", "settled-order episodes"),
    pfCol(),
    cashPfCol(),
    sizedDollarPfCol(),
    { l: "WR", f: (r) => pct(r.wr, 1), v: (r) => r.wr },
    net(),
    {
      l: "net (units)",
      f: (r) => `<span class="${cls(r.netU)}">${n2(r.netU, 3)}</span>`,
      v: (r) => r.netU,
      title: "Σ r: net in units of one order's notional",
    },
    { l: "avg / order", f: (r) => susd(r.n ? r.net / r.n : 0), v: (r) => (r.n ? r.net / r.n : 0) },
    { l: "DDT (h)", f: (r) => n2(r.ddtH), v: (r) => r.ddtH },
    {
      l: "DDR",
      f: (r) => (r.ddr === null ? "–" : n2(r.ddr)),
      v: (r) => (r.ddr === null ? 1e9 : r.ddr),
      title: "max drawdown ÷ net (– when net ≤ 0)",
    },
    { l: "max DD", f: (r) => usd(r.mdd), v: (r) => r.mdd },
    { l: "max DD %", f: (r) => pct(r.mddPct), v: (r) => r.mddPct },
    {
      l: "green h",
      f: (r) => r.greenH + " / " + r.activeH,
      v: (r) => (r.activeH ? r.greenH / r.activeH : 0),
    },
    { l: "avg hold", f: (r) => n2(r.avgHoldMin / 60, 1) + " h", v: (r) => r.avgHoldMin },
  ];
  const sumRow = (rows, label, extra = {}) => {
    const n = rows.reduce((a, r) => a + r.n, 0);
    const gp = rows.reduce((a, r) => a + r.gp, 0);
    const gl = rows.reduce((a, r) => a + r.gl, 0);
    const nt = rows.reduce((a, r) => a + r.net, 0);
    const gpR = rows.reduce((a, r) => a + r.gpR, 0);
    const glR = rows.reduce((a, r) => a + r.glR, 0);
    return [
      label,
      n.toLocaleString("en-US"),
      extra.positions ?? "",
      pfTxt(gpR, glR, n),
      pfTxt(gpR, glR, n),
      pfTxt(gp, gl, n),
      extra.wr ?? "",
      `<span class="${cls(nt)}">${susd(nt)}</span>`,
      `<span class="${cls(gpR - glR)}">${n2(gpR - glR, 3)}</span>`,
    ];
  };
  const totFoot = (rows, label) =>
    sumRow(rows, label, { positions: "(" + T.settledSlicePositions + ")", wr: pct(T.wr, 1) });

  // The full denominator is captured during evaluation, before failed configs are filtered out.
  table("tValidationHours", [
    { k: "t", l: "decision (UTC)", f: (r) => dt(r.t), v: (r) => r.t },
    { l: "evaluated", f: (r) => r.progress ? n2(r.progress.evaluated, 0) : "unavailable" },
    { l: "passed", f: (r) => r.progress ? n2(r.progress.passed, 0) : "unavailable" },
    { l: "validated %", f: (r) => r.progress?.evaluated ? pct(r.progress.passed / r.progress.evaluated) : "–" },
    { l: "mean PF, finite passing sets", f: (r) => n2(r.progress?.setPf?.finiteMean, 4) },
    { l: "no-loss sets", f: (r) => r.progress?.setPf ? n2(r.progress.setPf.noLossSets, 0) : "–" },
    { l: "unavailable PF sets", f: (r) => r.progress?.setPf ? n2(r.progress.setPf.unavailableSets, 0) : "–" },
    { l: "pooled window PF diagnostic", f: (r) => r.progress?.noLoss ? "∞ (no loss)" : n2(r.progress?.pooledPf, 4) },
    { l: "failed gates", f: (r) => r.failures ? esc(Object.entries(r.failures).map(([k, n]) => k + ": " + n).join(" · ")) : "unavailable" },
  ], D.validationProgress ?? []);

  // hourly
  table(
    "tHours",
    [
      { k: "t", l: "hour (UTC)", t: "s", f: (r) => hourLabel(r), v: (r) => String(r.t) },
      { l: "balance", f: (r) => usd(r.balance), v: (r) => r.balance },
      { l: "equity", f: (r) => usd(r.equity), v: (r) => r.equity },
      {
        l: "DD % (end)",
        f: (r) => pct(r.ddEndPct),
        v: (r) => r.ddEndPct,
        title: "equity below its running peak at the hour's end",
      },
      { l: "DD % (hour max)", f: (r) => pct(r.ddMaxHourPct), v: (r) => r.ddMaxHourPct },
      { l: "max DD % so far", f: (r) => pct(r.maxDdPctSoFar), v: (r) => r.maxDdPctSoFar },
      { l: "margin max", f: (r) => usd(r.marginMax), v: (r) => r.marginMax },
      numCol("fundedOrdersOpened", "funded opened"),
      numCol("ordersOpened", "virtual opened"),
      numCol("orders", "orders closed"),
      numCol("posOpened", "pos opened"),
      numCol("posClosed", "pos closed"),
      numCol("posOpenEnd", "pos open"),
      numCol("ordersOpenEnd", "orders open"),
      numCol("wins", "wins"),
      { l: "WR", f: (r) => (r.orders ? pct(r.wr, 0) : "–"), v: (r) => r.wr },
      pfCol("gpR", "glR", "orders"),
      cashPfCol("orders"),
      sizedDollarPfCol("orders"),
      net(),
      {
        l: "DDT now (h)",
        f: (r) => n2(r.ddtNowH),
        v: (r) => r.ddtNowH,
        title: "hours since the equity last stood at its peak",
      },
      {
        l: "DDR (hour)",
        f: (r) => (r.ddrHour === null ? "–" : n2(r.ddrHour)),
        v: (r) => (r.ddrHour === null ? 1e9 : r.ddrHour),
      },
      net("cumNet", "cum net"),
      {
        l: "cum Return PF",
        f: (r) => pfTxt(r.cumGpR, r.cumGlR, r.cumOrders),
        v: (r) => pfVal(r.cumGpR, r.cumGlR),
      },
      {
        l: "cum cash PF (base $1)",
        f: (r) => pfTxt(r.cumGpR, r.cumGlR, r.cumOrders),
        v: (r) => pfVal(r.cumGpR, r.cumGlR),
      },
      {
        l: "cum sized $ PF diagnostic",
        f: (r) => pfTxt(r.cumGp, r.cumGl, r.cumOrders),
        v: (r) => pfVal(r.cumGp, r.cumGl),
      },
      { l: "cum DDT (h)", f: (r) => n2(r.cumDdtH), v: (r) => r.cumDdtH },
      {
        l: "cum DDR",
        f: (r) => (r.cumDdr === null ? "–" : n2(r.cumDdr)),
        v: (r) => (r.cumDdr === null ? 1e9 : r.cumDdr),
      },
    ],
    D.hours,
    {
      foot: [
        "total",
        usd(T.balanceEnd),
        "",
        "",
        "",
        pct(T.equityMaxDdPct),
        usd(T.marginMax),
        D.hours.reduce((a, h) => a + h.fundedOrdersOpened, 0).toLocaleString("en-US"),
        D.hours.reduce((a, h) => a + h.ordersOpened, 0).toLocaleString("en-US"),
        T.orders.toLocaleString("en-US"),
        D.hours.reduce((a, h) => a + h.posOpened, 0),
        D.hours.reduce((a, h) => a + h.posClosed, 0),
        "",
        "",
        T.wins,
        pct(T.wr, 0),
        pfTxt(T.gpR, T.glR, T.orders),
        pfTxt(T.gpR, T.glR, T.orders),
        pfTxt(T.gp, T.gl, T.orders),
        `<span class="${cls(T.net)}">${susd(T.net)}</span>`,
        n2(T.ddtH),
        T.ddr === null ? "–" : n2(T.ddr),
        "",
        "",
        "",
        "",
        "",
      ],
    },
  );
  table("tTypes", groupCols("type"), D.types, { foot: totFoot(D.types, "total") });
  table("tKinds", groupCols("kind"), D.kinds, { foot: totFoot(D.kinds, "total") });
  table("tSub", groupCols("type · sub-type"), D.subTypes, { foot: totFoot(D.subTypes, "total") });
  table("tClasses", groupCols("class"), D.classes, { foot: totFoot(D.classes, "total") });
  table("tLevels", groupCols("Block level"), D.blockLevels);
  {
    const bl = D.blockLane;
    const fmtPf = (x) => (x.pf === null ? "– (" + (x.state ?? "unavailable") + ")" : typeof x.pf === "number" ? x.pf.toFixed(3) : x.pf);
    const fmtNet = (x) => Number.isFinite(x.net) ? x.net.toFixed(4) : "–";
    $("bLane").innerHTML = bl ? `<p>Block settled funded-model lane (unit returns, minimum ${bl.minCloses} closes): plain n ${bl.plain.n}, PF ${fmtPf(bl.plain)}, net ${fmtNet(bl.plain)} · raised n ${bl.raised.n}, PF ${fmtPf(bl.raised)}, net ${fmtNet(bl.raised)} · unknown membership ${bl.unknown?.n ?? "unrecorded"} · ${bl.raised.judged ? "sample ready" : "not judged (insufficient or unavailable evidence)"}</p>` : "<p>Block lane was not recorded in this archived report.</p>";
  }
  table("tMult", groupCols("volume ×"), D.mult, { foot: totFoot(D.mult, "total") });
  table("tLanes", groupCols("lane"), D.lanes, { foot: totFoot(D.lanes, "total") });
  // ranges only: what Base said about these sets, next to what the book did with them, on the same (unit) basis
  const baseOf = (r) => (D.engine?.baseByRange ?? []).find((b) => b.range === r.key);
  const basePf = (r) => {
    const b = baseOf(r);
    return b && b.passed && b.pfPassedMedian != null ? b.pfPassedMedian : null;
  };
  const rangeBaseCols = [
    {
      l: "Base median PF gate score",
      f: (r) => {
        const b = baseOf(r);
        const v = basePf(r);
        if (v == null) return "–";
        // a range with no own Base cell was judged at the default protect: those are Wide's figures, not its own
        const dflt = b && b.tag && b.tag !== "sig" && b.ownCells === 0;
        const noLoss = b && b.passedGp > 0 && b.passedGl === 0;
        return (
          n2(v) +
          (noLoss ? ' <span class="note">(no-loss score; pooled PF ∞)</span>' : "") +
          (dflt ? ' <span class="note">(default cell)</span>' : "")
        );
      },
      v: (r) => basePf(r) ?? -1,
      title:
        "median Base gate PF score across passed validation sets; no-loss uses a finite score, while its pooled gross-return PF is infinity; different sample and reducer from run closes",
    },
  ];
  table("tRanges", [...groupCols("range"), ...rangeBaseCols], D.ranges, {
    foot: totFoot(D.ranges, "total"),
  });
  table("tSides", groupCols("side"), D.sides, { foot: totFoot(D.sides, "total") });
  table("tIndKinds", groupCols("indication kind"), D.indKinds, {
    foot: totFoot(D.indKinds, "total"),
  });
  table(
    "tIndBases",
    [
      { k: "base", l: "indication", t: "s" },
      { k: "bot", l: "bot", t: "s" },
      { k: "kind", l: "kind", t: "s" },
      ...groupCols("").slice(1),
    ],
    D.indBases,
    {
      q: (r) => r.key + " " + r.kind,
      foot: ["total", "", "", ...totFoot(D.indBases, "").slice(1)],
    },
  );
  table("tSources", groupCols("source"), D.sources, {
    foot: D.sources.length ? sumRow(D.sources, "signals total") : null,
  });
  table("tSyms", groupCols("symbol"), D.symbols_, { foot: totFoot(D.symbols_, "total") });
  const hourCols = (label) => [
    { k: "t", l: "hour (UTC)", t: "s", f: (r) => hm(r.t), v: (r) => String(r.t) },
    { k: "key", l: label, t: "s" },
    numCol("opened", "virtual opened"),
    numCol("closes", "closes"),
    numCol("wins", "wins"),
    pfCol("gpR", "glR", "closes"),
    cashPfCol("closes"),
    sizedDollarPfCol("closes"),
    net(),
  ];
  table("tTypeHours", hourCols("type"), D.typeHours, { q: (r) => "|" + r.key + "|" });
  table("tSrcHours", hourCols("source"), D.sourceHours, { q: (r) => "|" + r.key + "|" });
  const fill = (id, keys, tid) => {
    const sel = document.getElementById(id);
    sel.innerHTML += keys.map((k) => `<option value="${esc(k)}">${esc(k)}</option>`).join("");
    sel.addEventListener("change", () => filterRows(tid, sel.value ? "|" + sel.value + "|" : ""));
  };
  fill(
    "fType",
    D.types.map((r) => r.key),
    "tTypeHours",
  );
  fill(
    "fSrc",
    D.sources.map((r) => r.key),
    "tSrcHours",
  );
  $("#fInd").addEventListener("input", (e) => filterRows("tIndBases", e.target.value));
  // type matrix
  {
    const keys = D.types.map((r) => r.key);
    const cell = new Map(D.typeHours.map((e) => [e.t + "|" + e.key, e]));
    const mx = Math.max(1e-9, ...D.typeHours.map((e) => Math.abs(e.net)));
    const rows = D.hours.map((h) => {
      const r = { t: h.t, partial: h.partial, minutes: h.minutes, total: h.net };
      keys.forEach((k) => (r[k] = cell.get(h.t + "|" + k) || null));
      return r;
    });
    const shade = (v) => {
      const a = Math.min(1, Math.abs(v) / mx);
      return `background:${v >= 0 ? "var(--pos-bg)" : "var(--neg-bg)"};background:color-mix(in srgb, ${v >= 0 ? "var(--pos)" : "var(--neg)"} ${Math.round(4 + a * 34)}%, transparent)`;
    };
    const el = document.getElementById("tTypeMatrix");
    el.innerHTML = `<table><thead><tr><th>hour (UTC)</th>${keys.map((k) => `<th>${esc(k)}</th>`).join("")}<th>hour net</th></tr></thead><tbody>${rows
      .map(
        (r) =>
          `<tr><td class="l">${hourLabel(r)}</td>${keys
            .map((k) => {
              const e = r[k];
              if (!e || !e.closes) return `<td style="color:var(--muted)">·</td>`;
              return `<td style="${shade(e.net)}" title="${esc(k)} · ${hm(r.t)} · Return PF ${pfTxt(e.gpR, e.glR, e.closes)}">${susd(e.net)} · ${e.closes}</td>`;
            })
            .join("")}<td class="${cls(r.total)}">${susd(r.total)}</td></tr>`,
      )
      .join("")}</tbody><tfoot><tr><td class="l">total</td>${keys
      .map((k) => {
        const t = D.types.find((x) => x.key === k);
        return `<td>${susd(t.net)} · ${t.n}</td>`;
      })
      .join("")}<td class="${cls(T.net)}">${susd(T.net)}</td></tr></tfoot></table>`;
  }
  if (D.coverage) {
    const C = D.coverage;
    table(
      "tCovKinds",
      [
        { k: "kind", l: "indication kind", t: "s" },
        { k: "evaluated", l: "combos evaluated", f: (r) => r.evaluated.toLocaleString("en-US") },
        { k: "passed", l: "passed Base", f: (r) => r.passed.toLocaleString("en-US") },
        {
          l: "pass %",
          f: (r) => n2((r.passed / Math.max(1, r.evaluated)) * 100, 1),
          v: (r) => r.passed / Math.max(1, r.evaluated),
        },
      ],
      Object.entries(C.byKind)
        .map(([kind, a]) => ({ kind, ...a }))
        .sort((a, b) => b.evaluated - a.evaluated),
    );
    const RL = {
      mc: "Micro",
      mn: "Minimal",
      sh: "Short",
      gn: "General",
      lg: "Long",
      mp: "Minimal plus",
      wide: "Wide",
    };
    table(
      "tCovTapes",
      [
        { k: "type", l: "strategy type", t: "s" },
        { k: "range", l: "range", t: "s" },
        { k: "configs", l: "config sets", f: (r) => r.configs.toLocaleString("en-US") },
        { k: "closes", l: "computed closes", f: (r) => r.closes.toLocaleString("en-US") },
      ],
      Object.entries(C.tapes)
        .map(([k, a]) => ({
          type: k.split("|")[0],
          range: RL[k.split("|")[1]] ?? k.split("|")[1],
          ...a,
        }))
        .sort((a, b) => b.configs - a.configs),
    );
  }
  table(
    "tChecks",
    [
      { k: "name", l: "check", t: "s" },
      { l: "expected", f: (r) => n2(r.expected, 4), v: (r) => r.expected },
      { l: "actual", f: (r) => n2(r.actual, 4), v: (r) => r.actual },
      {
        l: "result",
        t: "s",
        f: (r) => (r.ok ? '<span class="ok">✓ pass</span>' : '<span class="bad">✗ fail</span>'),
        v: (r) => (r.ok ? "pass" : "fail"),
      },
    ],
    D.checks,
  );

  // ── variant tables: one per group, the baseline row first ──
  const TYPE_ORDER = ["Normal", "Trailing", "Axis", "DCA", "DCA Active", "Signals"];
  const pctU = (v, d = 2) =>
    fin(v) ? (v > 0 ? "+" : v < 0 ? "−" : "") + n2(Math.abs(v), d) + " %" : "–";
  const EFF_RANK = { orders: 0, volume: 1, none: 2 };
  const effBadge = (r) =>
    r.group === "baseline"
      ? '<span class="badge vo">baseline</span>'
      : r.status === "na"
        ? '<span class="badge na">n/a</span>'
        : r.status === "recompute"
          ? '<span class="badge na">needs a recompute (tapes)</span>'
          : r.status === "skipped"
            ? '<span class="badge na">skipped</span>'
            : r.effect === "none"
              ? '<span class="badge no">no effect</span>'
              : r.effect === "volume"
                ? '<span class="badge ch">changes results (volume)</span>'
                : '<span class="badge ch">changes results</span>';
  if (V) {
    const B = V.rows[0].summary;
    const typesSeen = TYPE_ORDER.filter((k) =>
      V.rows.some((r) => r.summary && r.summary.byType[k]),
    );
    const sm = (r, f, d = "–") => (r.summary ? f(r.summary) : d);
    const sideTxt = (a) => (a && a.n ? `${a.n} · ${pctU(a.net)}` : "0");
    const cols = [
      { k: "label", l: "variant", t: "s", f: (r) => esc(r.label) },
      { k: "change", l: "change", t: "s", c: () => "wrap", f: (r) => esc(r.change) },
      { k: "asRun", l: "as run", t: "s" },
      {
        l: "result",
        t: "s",
        f: effBadge,
        v: (r) =>
          r.group === "baseline"
            ? "0"
            : r.summary
              ? String(1 + (EFF_RANK[r.effect] ?? 3))
              : "9" + r.status,
      },
      {
        l: "orders",
        f: (r) => sm(r, (s) => s.orders.toLocaleString("en-US")),
        v: (r) => sm(r, (s) => s.orders, -1),
      },
      {
        l: "Δ orders",
        f: (r) =>
          sm(
            r,
            (s) =>
              (s.orders > B.orders ? "+" : s.orders < B.orders ? "−" : "") +
              Math.abs(s.orders - B.orders).toLocaleString("en-US"),
          ),
        v: (r) => sm(r, (s) => s.orders - B.orders, -1e9),
      },
      {
        l: "Return PF",
        title: "unit net return PF; execution multiplier removed, tape legs retained",
        f: (r) => sm(r, variantPf),
        v: (r) =>
          sm(r, (s) => (s.orders && variantUnitKnown(s) ? pfVal(s.unitGp, s.unitGl) : -1), -1),
      },
      {
        l: "weighted net",
        title: "volume-weighted Σ stored trade %, not account cash",
        f: (r) => sm(r, (s) => `<span class="${cls(s.net)}">${pctU(s.net)}</span>`),
        v: (r) => sm(r, (s) => s.net, -1e9),
      },
      {
        l: "Δ net",
        f: (r) => sm(r, (s) => `<span class="${cls(s.net - B.net)}">${pctU(s.net - B.net)}</span>`),
        v: (r) => sm(r, (s) => s.net - B.net, -1e9),
      },
      {
        l: "max DD",
        title: "max drawdown of the closed Σ trade % curve",
        f: (r) => sm(r, (s) => n2(s.mdd) + " %"),
        v: (r) => sm(r, (s) => s.mdd, -1),
      },
      {
        l: "long",
        title: "orders · net",
        f: (r) => sm(r, (s) => sideTxt(s.longs)),
        v: (r) => sm(r, (s) => s.longs.n, -1),
      },
      {
        l: "short",
        title: "orders · net",
        f: (r) => sm(r, (s) => sideTxt(s.shorts)),
        v: (r) => sm(r, (s) => s.shorts.n, -1),
      },
      ...typesSeen.map((k) => ({
        l: esc(k),
        title: `${k}: orders · net`,
        f: (r) => sm(r, (s) => sideTxt(s.byType[k])),
        v: (r) => sm(r, (s) => s.byType[k]?.net ?? 0, -1e9),
      })),
      {
        l: "open at end",
        title: "orders still open at the run's end · their mark",
        f: (r) => sm(r, (s) => (s.openEnd ? `${s.openEnd} · ${pctU(s.openNet)}` : "0")),
        v: (r) => sm(r, (s) => s.openEnd, -1),
      },
      {
        l: "why / top skips",
        t: "s",
        c: () => "wrap",
        f: (r) =>
          r.summary
            ? esc(
                r.summary.skips
                  .slice(0, 3)
                  .map(([k, n]) => `${k} ${n.toLocaleString("en-US")}`)
                  .join(" · ") || "–",
              )
            : esc(r.why ?? "–"),
        v: (r) => r.why ?? "",
      },
      {
        l: "run",
        title: "walk-forward time",
        f: (r) => (r.ms !== undefined ? n2(r.ms / 1000, 1) + " s" : "–"),
        v: (r) => r.ms ?? -1,
      },
    ];
    for (const g of Object.keys(VAR_GROUPS)) {
      const rows = varRows(g);
      if (rows.length)
        table(`tVar_${g}`, cols, [V.rows[0], ...rows], {
          rc: (r) => (r.group === "baseline" ? "base" : ""),
        });
    }
  }
  // ── sizing replay tables ──
  if (Z) {
    const zs = (r, f) => f(r.summary);
    const effZ = (r) =>
      r.effect === "reference"
        ? '<span class="badge vo">reference</span>'
        : r.effect === "none"
          ? '<span class="badge no">no effect</span>'
          : '<span class="badge ch">changes sizing / orders</span>';
    table(
      "tSizing",
      [
        { k: "label", l: "variant", t: "s" },
        {
          l: "result",
          t: "s",
          f: effZ,
          v: (r) => (r.effect === "reference" ? "0" : r.effect === "none" ? "2" : "1"),
        },
        {
          l: "positions",
          title: "average (max) control positions",
          f: (r) => zs(r, (s) => `${n2(s.positionsAvg, 1)} (${s.positionsMax})`),
          v: (r) => r.summary.positionsAvg,
        },
        { l: "gross avg", f: (r) => usd(r.summary.grossAvg), v: (r) => r.summary.grossAvg },
        { l: "gross max", f: (r) => usd(r.summary.grossMax), v: (r) => r.summary.grossMax },
        {
          l: "gross ÷ equity",
          title: "max over the samples",
          f: (r) => n2(r.summary.grossXMax) + "×",
          v: (r) => r.summary.grossXMax,
        },
        {
          l: "orders",
          title: "exchange orders over the run",
          f: (r) => r.summary.orders.toLocaleString("en-US"),
          v: (r) => r.summary.orders,
        },
        {
          l: "orders / h",
          f: (r) => n2(r.summary.ordersPerHour, 1),
          v: (r) => r.summary.ordersPerHour,
        },
        {
          l: "open · incr · reduce · close",
          t: "s",
          f: (r) => zs(r, (s) => `${s.opens} · ${s.increases} · ${s.reduces} · ${s.closes}`),
          v: (r) => String(r.summary.increases + r.summary.reduces).padStart(9, "0"),
        },
        {
          l: "at cap",
          title: "average positions at the per-position cap (share of all position-samples)",
          f: (r) => zs(r, (s) => `${n2(s.cappedAvg, 1)} (${pct(s.cappedShare, 0)})`),
          v: (r) => r.summary.cappedShare,
        },
        {
          l: "raised to min",
          title: "average positions the exchange minimum raised above the lanes' size (share)",
          f: (r) => zs(r, (s) => `${n2(s.raisedAvg, 1)} (${pct(s.raisedShare, 0)})`),
          v: (r) => r.summary.raisedShare,
        },
        {
          l: "at min",
          title: "average positions sitting at the exchange minimum after every scaler",
          f: (r) => n2(r.summary.atMinAvg, 1),
          v: (r) => r.summary.atMinAvg,
        },
        {
          l: "worst case max",
          title:
            "Σ notional × backstop distance (max) · % of equity · samples above the worst-case budget",
          f: (r) =>
            zs(
              r,
              (s) =>
                `${usd(s.worstMax)} · ${pct(s.worstPctMax, 1)}${s.worstOverSamples ? ` · ${s.worstOverSamples} over` : ""}`,
            ),
          v: (r) => r.summary.worstPctMax,
        },
        {
          l: "size min · median · max",
          t: "s",
          f: (r) => zs(r, (s) => `${usd(s.sizeMin)} · ${usd(s.sizeMedian)} · ${usd(s.sizeMax)}`),
          v: (r) => String(Math.round((r.summary.sizeMedian ?? 0) * 1e4)).padStart(12, "0"),
        },
        {
          l: "configs kept",
          title: "top configs kept / offered (averages)",
          f: (r) => zs(r, (s) => `${n2(s.keptAvg, 0)} / ${n2(s.ofAvg, 0)}`),
          v: (r) => r.summary.keptAvg,
        },
        {
          l: "refused",
          title:
            "targets refused: exchange minimum above the position cap · max positions reached · dropped by a risk budget",
          f: (r) =>
            zs(r, (s) => `${s.refusedMinAboveCap} · ${s.refusedMaxPositions} · ${s.droppedByRisk}`),
          v: (r) =>
            r.summary.refusedMinAboveCap + r.summary.refusedMaxPositions + r.summary.droppedByRisk,
        },
      ],
      Z.variants,
      { rc: (r) => (r.effect === "reference" ? "base" : "") },
    );
    table(
      "tSizingHours",
      [
        { k: "t", l: "hour (UTC)", t: "s", f: (r) => hm(r.t), v: (r) => String(r.t) },
        { l: "equity", f: (r) => usd(r.eq), v: (r) => r.eq },
        { l: "positions", f: (r) => n2(r.positions, 1), v: (r) => r.positions },
        { l: "gross avg", f: (r) => usd(r.gross), v: (r) => r.gross },
        { l: "gross max", f: (r) => usd(r.grossMax), v: (r) => r.grossMax },
        { l: "at cap", f: (r) => n2(r.capped, 1), v: (r) => r.capped },
        { l: "raised", f: (r) => n2(r.raised, 1), v: (r) => r.raised },
        { l: "at min", f: (r) => n2(r.atMin, 1), v: (r) => r.atMin },
        numCol("opens", "opens"),
        numCol("increases", "increases"),
        numCol("reduces", "reduces"),
        numCol("closes", "closes"),
        { l: "worst case max", f: (r) => usd(r.worstMax), v: (r) => r.worstMax },
        {
          l: "÷ budget",
          title: "worst case ÷ (worst-case budget × equity), max",
          f: (r) => (r.worstRatioMax === null ? "–" : n2(r.worstRatioMax) + "×"),
          v: (r) => r.worstRatioMax ?? -1,
        },
      ],
      Z.variants[0].hours,
    );
  }

  // ── charts ──
  const css = (v) => getComputedStyle(root).getPropertyValue(v).trim();
  const tip = $("#tip");
  const SER = ["--s1", "--s2", "--s3", "--s4", "--s5", "--s6", "--s7", "--s8"];
  function niceTicks(lo, hi, n) {
    if (!(hi > lo)) {
      hi = lo + 1;
      lo = lo - 1;
    }
    const raw = (hi - lo) / Math.max(1, n);
    const p = Math.pow(10, Math.floor(Math.log10(raw)));
    const m = raw / p;
    const step = (m <= 1 ? 1 : m <= 2 ? 2 : m <= 2.5 ? 2.5 : m <= 5 ? 5 : 10) * p;
    const a = Math.floor(lo / step) * step;
    const b = Math.ceil(hi / step) * step;
    const out = [];
    for (let v = a; v <= b + step / 2; v += step) out.push(+v.toFixed(10));
    return out;
  }
  const svgEl = (w, h, inner) =>
    `<svg viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" role="img">${inner}</svg>`;
  function frame(el, o) {
    const w = Math.max(280, el.clientWidth);
    const h = o.height || (w < 500 ? 200 : 240);
    const m = { l: o.ml || 58, r: o.mr || 14, t: 10, b: 24 };
    const x0 = D.window.startT;
    const x1 = D.window.endT;
    const ticks = niceTicks(o.lo, o.hi, h < 220 ? 4 : 5);
    const lo = ticks[0];
    const hi = ticks[ticks.length - 1];
    const X = (t) => m.l + ((t - x0) / (x1 - x0)) * (w - m.l - m.r);
    const Y = (v) => m.t + (1 - (v - lo) / (hi - lo)) * (h - m.t - m.b);
    let g = "";
    for (const v of ticks)
      g += `<line class="${v === 0 ? "zl" : "gl"}" x1="${m.l}" x2="${w - m.r}" y1="${Y(v)}" y2="${Y(v)}"/><text x="${m.l - 6}" y="${Y(v) + 4}" text-anchor="end">${o.fy(v)}</text>`;
    const span = (x1 - x0) / H;
    const every = [1, 2, 3, 4, 6, 8, 12, 24].find((e) => span / e <= (w < 500 ? 5 : 9)) || 24;
    for (let t = Math.ceil(x0 / H) * H; t <= x1; t += H) {
      if (Math.round((t - Math.ceil(x0 / H) * H) / H) % every) continue;
      g += `<line class="gl" x1="${X(t)}" x2="${X(t)}" y1="${h - m.b}" y2="${h - m.b + 4}"/><text x="${X(t)}" y="${h - 6}" text-anchor="middle">${hm(t)}</text>`;
    }
    return { w, h, m, X, Y, lo, hi, g, x0, x1 };
  }
  function showTip(el, html, px, py) {
    tip.innerHTML = html;
    tip.style.display = "block";
    const r = el.getBoundingClientRect();
    const tw = tip.offsetWidth;
    let left = r.left + window.scrollX + px + 14;
    if (left + tw > window.scrollX + document.documentElement.clientWidth - 8)
      left = r.left + window.scrollX + px - tw - 14;
    tip.style.left = Math.max(window.scrollX + 4, left) + "px";
    tip.style.top = r.top + window.scrollY + py - 10 + "px";
  }
  const hideTip = () => (tip.style.display = "none");
  function lineChart(id, o) {
    const el = document.getElementById(id);
    const all = o.series.flatMap((s) => s.pts.map((p) => p.v));
    const lo = Math.min(o.zero ? 0 : Infinity, ...all);
    const hi = Math.max(o.zero ? 0 : -Infinity, ...all);
    const pad = (hi - lo) * 0.04 || Math.abs(hi) * 0.02 || 1;
    // a series that never crosses 0 keeps 0 as its edge (no padding past the baseline)
    const f = frame(el, {
      ...o,
      lo: o.zero && lo >= 0 ? 0 : lo - pad,
      hi: o.zero && hi <= 0 ? 0 : hi + pad,
    });
    let p = "";
    o.series.forEach((s) => {
      const col = css(s.color);
      const d = s.pts
        .map((q, i) => (i ? "L" : "M") + f.X(q.t).toFixed(1) + "," + f.Y(q.v).toFixed(1))
        .join("");
      if (s.area) {
        const base = f.Y(Math.max(f.lo, Math.min(f.hi, 0)));
        p += `<path d="${d}L${f.X(s.pts.at(-1).t).toFixed(1)},${base}L${f.X(s.pts[0].t).toFixed(1)},${base}Z" fill="${col}" fill-opacity=".14" stroke="none"/>`;
      }
      p += `<path d="${d}" fill="none" stroke="${col}" stroke-width="${s.width || 2}"${s.dash ? ` stroke-dasharray="${s.dash}"` : ""} stroke-linejoin="round" stroke-linecap="round"/>`;
      if (o.labels) {
        const q = s.pts.at(-1);
        s._ly = f.Y(q.v);
      }
    });
    // direct labels at the line ends (≤ 4 series), nudged apart
    if (o.labels && o.series.length <= 4) {
      const ls = o.series.map((s) => ({ s, y: s._ly })).sort((a, b) => a.y - b.y);
      for (let i = 1; i < ls.length; i++)
        if (ls[i].y - ls[i - 1].y < 13) ls[i].y = ls[i - 1].y + 13;
      ls.forEach(
        ({ s, y }) =>
          (p += `<text x="${f.w - f.m.r + 6}" y="${y + 4}" style="fill:var(--text-2)">${esc(s.name)}</text>`),
      );
    }
    const hover = `<g class="hv" style="display:none"><line class="xh" y1="${f.m.t}" y2="${f.h - f.m.b}"/>${o.series.map((s) => `<circle r="4" fill="${css(s.color)}" stroke="${css("--surface")}" stroke-width="2"/>`).join("")}</g><rect class="ov" x="${f.m.l}" y="${f.m.t}" width="${f.w - f.m.l - f.m.r}" height="${f.h - f.m.t - f.m.b}" fill="transparent"/>`;
    const swatch = (s) =>
      s.dash
        ? `repeating-linear-gradient(90deg, ${css(s.color)} 0 4px, transparent 4px 7px)`
        : css(s.color);
    const legend =
      o.series.length > 1
        ? `<div class="legend">${o.series.map((s) => `<span><i style="background:${swatch(s)}"></i>${esc(s.name)}</span>`).join("")}</div>`
        : "";
    el.innerHTML = legend + svgEl(f.w, f.h, f.g + p + hover);
    const svg = el.querySelector("svg");
    const hv = svg.querySelector(".hv");
    const near = (pts, t) => {
      let lo = 0;
      let hi = pts.length - 1;
      while (hi - lo > 1) {
        const mid = (lo + hi) >> 1;
        if (pts[mid].t < t) lo = mid;
        else hi = mid;
      }
      return Math.abs(pts[lo].t - t) <= Math.abs(pts[hi].t - t) ? pts[lo] : pts[hi];
    };
    const move = (ev) => {
      const r = svg.getBoundingClientRect();
      const px = ((ev.clientX - r.left) / r.width) * f.w;
      const t = f.x0 + ((px - f.m.l) / (f.w - f.m.l - f.m.r)) * (f.x1 - f.x0);
      const pts = o.series.map((s) => near(s.pts, t));
      const tt = pts[0].t;
      hv.style.display = "";
      hv.querySelector("line").setAttribute("x1", f.X(tt));
      hv.querySelector("line").setAttribute("x2", f.X(tt));
      hv.querySelectorAll("circle").forEach((c, i) => {
        c.setAttribute("cx", f.X(pts[i].t));
        c.setAttribute("cy", f.Y(pts[i].v));
      });
      const rows = o.series
        .map((s, i) => ({ s, v: pts[i].v }))
        .sort((a, b) => b.v - a.v)
        .map(
          ({ s, v }) =>
            `<div class="row"><span><span class="sw" style="background:${css(s.color)}"></span>${esc(s.name)}</span><b>${o.ft(v)}</b></div>`,
        )
        .join("");
      showTip(
        el,
        `<div style="color:var(--text-2)">${dt(tt)} UTC</div>${rows}${o.extra ? o.extra(tt) : ""}`,
        (f.X(tt) / f.w) * r.width,
        ev.clientY - r.top,
      );
    };
    const ov = svg.querySelector(".ov");
    ov.addEventListener("pointermove", move);
    ov.addEventListener("pointerdown", move);
    ov.addEventListener("pointerleave", () => {
      hv.style.display = "none";
      hideTip();
    });
  }
  function barChart(id, o) {
    const el = document.getElementById(id);
    const vs = o.bars.map((b) => b.v);
    const f = frame(el, { ...o, lo: Math.min(0, ...vs), hi: Math.max(0, ...vs) });
    const bw = Math.max(2, (f.w - f.m.l - f.m.r) / Math.max(1, (f.x1 - f.x0) / H) - 3);
    let p = "";
    o.bars.forEach((b, i) => {
      const x = f.X(b.t) + 1.5;
      const w = Math.min(bw, f.X(Math.min(b.t + H, f.x1)) - f.X(b.t) - 3);
      const y0 = f.Y(0);
      const y1 = f.Y(b.v);
      const top = Math.min(y0, y1);
      const hgt = Math.max(1, Math.abs(y1 - y0));
      const col = css(b.v >= 0 ? "--pos" : "--neg");
      // 4px rounded data end, square at the baseline
      const rr = Math.min(4, w / 2, hgt);
      const d =
        b.v >= 0
          ? `M${x},${y0}V${top + rr}Q${x},${top} ${x + rr},${top}H${x + w - rr}Q${x + w},${top} ${x + w},${top + rr}V${y0}Z`
          : `M${x},${y0}V${top + hgt - rr}Q${x},${top + hgt} ${x + rr},${top + hgt}H${x + w - rr}Q${x + w},${top + hgt} ${x + w},${top + hgt - rr}V${y0}Z`;
      p += `<path d="${d}" fill="${col}"/><rect class="hb" data-i="${i}" x="${x - 1.5}" y="${f.m.t}" width="${w + 3}" height="${f.h - f.m.t - f.m.b}" fill="transparent"/>`;
    });
    el.innerHTML = svgEl(f.w, f.h, f.g + p);
    const svg = el.querySelector("svg");
    svg.querySelectorAll(".hb").forEach((r) => {
      const show = (ev) => {
        const b = o.bars[+r.dataset.i];
        const rc = svg.getBoundingClientRect();
        showTip(el, o.tip(b), ((f.X(b.t) + bw / 2) / f.w) * rc.width, ev.clientY - rc.top);
        r.setAttribute("fill", "rgba(128,128,128,.10)");
      };
      r.addEventListener("pointermove", show);
      r.addEventListener("pointerdown", show);
      r.addEventListener("pointerleave", () => {
        r.setAttribute("fill", "transparent");
        hideTip();
      });
    });
  }
  /**
   * Horizontal bars per category (one row per variant): bars from `base` (0, or 1 for PF), blue above / red below
   * (or the row's own color); a highlighted row is outlined, a dimmed one faded.
   */
  function catChart(id, o) {
    const el = document.getElementById(id);
    if (!el || !o.rows.length) return;
    const w = Math.max(280, el.clientWidth);
    const lw = Math.min(190, Math.round(w * 0.4));
    const rh = 20;
    const m = { l: lw, r: 14, t: 4, b: 22 };
    const h = m.t + m.b + o.rows.length * rh;
    const base = o.base ?? 0;
    const vs = o.rows.map((r) => r.v).filter(fin);
    const ticks = niceTicks(Math.min(base, ...vs), Math.max(base, ...vs), w < 500 ? 3 : 5);
    const lo = ticks[0];
    const hi = ticks[ticks.length - 1];
    const X = (v) => m.l + ((v - lo) / (hi - lo || 1)) * (w - m.l - m.r);
    let g = "";
    for (const v of ticks)
      g += `<line class="${v === base ? "zl" : "gl"}" x1="${X(v)}" x2="${X(v)}" y1="${m.t}" y2="${h - m.b}"/><text x="${X(v)}" y="${h - 6}" text-anchor="middle">${o.fx(v)}</text>`;
    if (!ticks.includes(base))
      g += `<line class="zl" x1="${X(base)}" x2="${X(base)}" y1="${m.t}" y2="${h - m.b}"/>`;
    const maxCh = Math.max(8, Math.floor((lw - 8) / 6.2));
    o.rows.forEach((r, i) => {
      const y = m.t + i * rh + 3;
      const bh = rh - 6;
      const lab = r.label.length > maxCh ? r.label.slice(0, maxCh - 1) + "…" : r.label;
      g += `<text x="${m.l - 6}" y="${y + bh / 2 + 4}" text-anchor="end" style="fill:var(${r.hi ? "--text" : "--text-2"})${r.hi ? ";font-weight:600" : ""}">${esc(lab)}</text>`;
      if (fin(r.v)) {
        const x0 = X(base);
        const x1 = X(r.v);
        const col = css(r.color || (r.v >= base ? "--pos" : "--neg"));
        g += `<rect x="${Math.min(x0, x1)}" y="${y}" width="${Math.max(1, Math.abs(x1 - x0))}" height="${bh}" rx="3" fill="${col}" fill-opacity="${r.dim ? 0.4 : 1}"${r.hi ? ` stroke="${css("--text")}" stroke-width="1.5"` : ""}/>`;
      }
      g += `<rect class="hb" data-i="${i}" x="0" y="${m.t + i * rh}" width="${w}" height="${rh}" fill="transparent"/>`;
    });
    el.innerHTML = svgEl(w, h, g);
    const svg = el.querySelector("svg");
    svg.querySelectorAll(".hb").forEach((rc) => {
      const show = (ev) => {
        const r = o.rows[+rc.dataset.i];
        const b = svg.getBoundingClientRect();
        showTip(el, o.tip(r), ((fin(r.v) ? X(r.v) : m.l) / w) * b.width, ev.clientY - b.top);
        rc.setAttribute("fill", "rgba(128,128,128,.10)");
      };
      rc.addEventListener("pointermove", show);
      rc.addEventListener("pointerdown", show);
      rc.addEventListener("pointerleave", () => {
        rc.setAttribute("fill", "transparent");
        hideTip();
      });
    });
  }
  // the variant charts: per group, the baseline and the run variants
  function drawVariantCharts() {
    if (!V) return;
    const B = V.rows[0];
    const cumPts = (s) => {
      let c = 0;
      const pts = [{ t: D.window.startT, v: 0 }];
      s.hourNet.forEach((v, i) => {
        c += v;
        pts.push({ t: Math.min(D.window.endT, D.window.startT + (i + 1) * H), v: c });
      });
      return pts;
    };
    const tipRow = (r) => {
      const s = r.summary;
      const head = `<div style="color:var(--text-2)">${esc(r.label)}</div>`;
      if (!s)
        return (
          head + `<div class="row"><span>${esc(r.status)}</span><b>${esc(r.why ?? "")}</b></div>`
        );
      return (
        head +
        `<div class="row"><span>net</span><b>${pctU(s.net)} (Δ ${pctU(s.net - B.summary.net)})</b></div>` +
        `<div class="row"><span>Return PF</span><b>${variantPf(s)}</b></div>` +
        `<div class="row"><span>orders</span><b>${s.orders} · long ${s.longs.n} / short ${s.shorts.n}</b></div>` +
        `<div class="row"><span>max DD</span><b>${n2(s.mdd)} %</b></div>` +
        `<div class="row"><span>result</span><b>${r.group === "baseline" ? "baseline" : r.effect === "none" ? "no effect" : r.effect === "volume" ? "changes volume" : "changes orders"}</b></div>`
      );
    };
    for (const g of Object.keys(VAR_GROUPS)) {
      if (g === "tactics") continue;
      const rows = varRows(g).filter((r) => r.summary);
      if (!document.getElementById(`cVarNet_${g}`)) continue;
      const all = [B, ...rows];
      const bars = (f) =>
        all.map((r) => ({
          label: r.label,
          v: f(r.summary),
          hi: r === B,
          dim: r !== B && r.effect === "none",
          r,
        }));
      catChart(`cVarNet_${g}`, {
        rows: bars((s) => s.net),
        fx: (v) => n2(v, Math.abs(v) < 10 ? 1 : 0) + "%",
        tip: (x) => tipRow(x.r),
      });
      catChart(`cVarPf_${g}`, {
        rows: bars((s) => (s.orders && variantUnitKnown(s) ? Math.min(s.pf, 5) : NaN)),
        base: 1,
        fx: (v) => n2(v, 2),
        tip: (x) => tipRow(x.r),
      });
      catChart(`cVarN_${g}`, {
        rows: bars((s) => s.orders).map((x) => ({ ...x, color: "--s1" })),
        fx: (v) => n2(v, 0),
        tip: (x) => tipRow(x.r),
      });
      // up to 8 variants with the largest change in the line chart (no-effect ones lie on the baseline)
      const top = rows
        .filter((r) => r.effect !== "none")
        .sort(
          (a, b) =>
            Math.abs(b.summary.net - B.summary.net) - Math.abs(a.summary.net - B.summary.net),
        )
        .slice(0, 8);
      if (document.getElementById(`cVarCum_${g}`))
        lineChart(`cVarCum_${g}`, {
          series: [
            ...top.map((r, i) => ({
              name: r.label,
              color: SER[i % SER.length],
              pts: cumPts(r.summary),
            })),
            { name: "Baseline", color: "--text", width: 3, pts: cumPts(B.summary) },
          ],
          fy: (v) => n2(v, Math.abs(v) < 10 ? 1 : 0) + "%",
          ft: (v) => pctU(v),
          zero: true,
          height: 260,
        });
    }
  }
  function drawSizingCharts() {
    if (!Z || !Z.variants[0].hours.length) return;
    const vs = Z.variants;
    lineChart("cSzGross", {
      series: vs.map((r, i) =>
        i === 0
          ? {
              name: r.label,
              color: "--text",
              width: 3,
              pts: r.hours.map((h) => ({ t: h.t, v: h.gross })),
            }
          : {
              name: r.label,
              color: SER[(i - 1) % SER.length],
              dash: i > SER.length ? "5 4" : "",
              pts: r.hours.map((h) => ({ t: h.t, v: h.gross })),
            },
      ),
      fy: fUsd,
      ft: (v) => usd(v),
      zero: true,
      height: 280,
    });
    const tipZ = (x) => {
      const s = x.r.summary;
      return `<div style="color:var(--text-2)">${esc(x.r.label)}</div><div class="row"><span>orders</span><b>${s.orders} (${n2(s.ordersPerHour, 1)} / h)</b></div><div class="row"><span>open · incr · reduce · close</span><b>${s.opens} · ${s.increases} · ${s.reduces} · ${s.closes}</b></div><div class="row"><span>positions</span><b>${n2(s.positionsAvg, 1)} avg · ${s.positionsMax} max</b></div><div class="row"><span>at cap / raised</span><b>${n2(s.cappedAvg, 1)} / ${n2(s.raisedAvg, 1)}</b></div><div class="row"><span>gross avg</span><b>${usd(s.grossAvg)}</b></div><div class="row"><span>worst case max</span><b>${usd(s.worstMax)} · ${pct(s.worstPctMax, 1)}</b></div>`;
    };
    const rowsZ = (f) =>
      vs.map((r, i) => ({
        label: r.label,
        v: f(r.summary),
        hi: i === 0,
        dim: r.effect === "none",
        r,
      }));
    catChart("cSzOrders", {
      rows: rowsZ((s) => s.ordersPerHour).map((x) => ({ ...x, color: "--s1" })),
      fx: (v) => n2(v, v < 10 ? 1 : 0),
      tip: tipZ,
    });
    catChart("cSzCapped", {
      rows: rowsZ((s) => s.cappedAvg).map((x) => ({ ...x, color: "--s2" })),
      fx: (v) => n2(v, v < 10 ? 1 : 0),
      tip: tipZ,
    });
    catChart("cSzWorst", {
      rows: rowsZ((s) => s.worstPctMax * 100).map((x) => ({ ...x, color: "--s8" })),
      fx: (v) => n2(v, 0) + "%",
      tip: tipZ,
    });
  }
  const fUsd = (v) => {
    const a = Math.abs(v);
    return (
      (v < 0 ? "−$" : "$") +
      (a >= 10000
        ? n2(a / 1000, 1) + "k"
        : a >= 100 || (a >= 10 && Number.isInteger(a))
          ? n2(a, 0)
          : n2(a, a >= 10 ? 1 : 2))
    );
  };
  function drawAll() {
    hideTip();
    const C = D.curve;
    lineChart("cEq", {
      series: [
        { name: "Equity", color: "--s1", pts: C.map((c) => ({ t: c.t, v: c.eq })) },
        { name: "Balance", color: "--s2", pts: C.map((c) => ({ t: c.t, v: c.bal })) },
      ],
      fy: fUsd,
      ft: (v) => usd(v),
      labels: true,
      mr: 62,
      extra: (t) => {
        const c = C.find((x) => x.t === t);
        return c
          ? `<div class="row"><span>open</span><b>${c.op} pos / ${c.oo} orders</b></div>`
          : "";
      },
    });
    lineChart("cDd", {
      series: [
        {
          name: "Drawdown",
          color: "--s8",
          area: true,
          pts: C.map((c) => ({ t: c.t, v: -c.ddPct * 100 })),
        },
      ],
      fy: (v) => n2(v, Math.abs(v) < 1 && v !== 0 ? 1 : 0) + "%",
      ft: (v) => n2(v) + " %",
      zero: true,
    });
    lineChart("cMg", {
      series: [
        {
          name: "Margin used",
          color: "--s3",
          area: true,
          pts: C.map((c) => ({ t: c.t, v: c.margin })),
        },
      ],
      fy: fUsd,
      ft: (v) => usd(v),
      zero: true,
      extra: (t) => {
        const c = C.find((x) => x.t === t);
        return c
          ? `<div class="row"><span>open</span><b>${c.op} pos / ${c.oo} orders</b></div>`
          : "";
      },
    });
    barChart("cHn", {
      bars: D.hours.map((h) => ({ t: h.t, v: h.net, h })),
      fy: fUsd,
      tip: (b) =>
        `<div style="color:var(--text-2)">${hourLabel(b.h)} UTC</div><div class="row"><span>net</span><b>${susd(b.h.net)}</b></div><div class="row"><span>closed</span><b>${b.h.orders} orders · Return PF ${pfTxt(b.h.gpR, b.h.glR, b.h.orders)}</b></div><div class="row"><span>balance</span><b>${usd(b.h.balance)}</b></div>`,
    });
    const ty = D.typeCum.filter((s) => s.pts.some((p) => p.v !== 0));
    lineChart("cTy", {
      series: ty.slice(0, 8).map((s, i) => ({ name: s.key, color: SER[i], pts: s.pts })),
      fy: fUsd,
      ft: (v) => susd(v),
      zero: true,
      labels: true,
      mr: ty.length <= 4 ? 120 : 14,
      height: 280,
    });
    drawVariantCharts();
    drawSizingCharts();
  }
  drawAll();
  let rz = 0;
  let lastW = window.innerWidth;
  window.addEventListener("resize", () => {
    if (window.innerWidth === lastW) return;
    lastW = window.innerWidth;
    clearTimeout(rz);
    rz = setTimeout(drawAll, 150);
  });
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", drawAll);
}
