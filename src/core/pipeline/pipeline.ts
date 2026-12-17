import { laneTargetFloor } from "../sim/backtest.ts";
import { continuationRange, isMeasuredShort } from "../indications/kn-continuation.ts";
import { applyPriceDistanceGrid, type PriceDistanceGrid } from "../price-distance-grid.ts";
import { slCalibrationOf, slRatiosOf, type AutoSlRatios } from "../sl-ratios.ts";
import { calibrateSlBounds, slWithinBounds, type SlBounds, type SlSample } from "../sl-calibration.ts";
import { partialFloorOf, positionStageStats, positionStats } from "../position-windows.ts";
import { blockPolicyKey, blockPrefix, blockRequired, evaluateBlocks, type BlockPolicy } from "../../../shared/cts-lastn/blocks.ts";
import { SL_TP_RATIOS, minimumStopFraction } from "../protection-policy.ts";
import { protectSlRatio, protectStepPct } from "../step-pf.ts";
import { profitFactorRatio } from "../metrics/profit-factor.mjs";
// Progressive pipeline over a universe of symbols:
//   S1 coarse    every bot × indication with the default protect
//   S2 refine    TP/SL/trail grid on the S1 leaders
//   S3 last-N    walk-forward gate optimisation (N chosen in-sample, reported out-of-sample)
//   S4 evals     continuous independent window evals
//   S5 arm       configs that pass both S3 and S4 are armed for paper (and optionally live)
// Selection in S1/S2 uses in-sample trades only, so S3's out-of-sample numbers stay honest.
// Implemented as a generator so the runtime can time-slice it.
import { BOTS, entrySignal } from "../bots/bots.ts";
import { cappedExecution, clearCappedProjections, hasMinutePrices } from "../sim/capped-execution.ts";
import { tacticCooldown, VOL_RANK_BARS } from "../indications/filters.ts";
import { DEFAULT_PROTECT, GRID_VARIANTS_MAX, PROTECT_GRID, type CoreSettings } from "../config.ts";
import { RT_COST } from "../model-cost.ts";
import type {
  Bars,
  BaseLastNStats,
  BaseWindowsResult,
  BotType,
  EvalResult,
  Gates,
  LastNResult,
  OpenPosition,
  Protect,
  RangeTag,
  Side,
  Stats,
  StratKind,
  Tactics,
  Trade,
} from "../domain/types.ts";
import { evaluateConfig } from "../evals/evaluator.ts";
import {
  EVAL_MIN_SL,
  holdFloorBars,
  microNetTps,
  microPriceTp,
  microSlFloor,
  microStopRatios,
  capMicroStop,
  baseMinPfOf,
  minPfOf,
  distanceAtFloor,
  trailAtFloor,
  rangeHolds,
  RANGE_OWN_BASE,
  rangeMinTfOf,
  microIndRule,
  forEachCoord,
  forEachMicro,
  MICRO_SL,
  ownSlFloor,
} from "../minimal-coord.ts";
import { isMicroInd, microIndFits, type MicroIndRule } from "../indications/micro.ts";
import { microAdxPullback } from "../indications/micro-adx-pullback.ts";
import { INVERSE_TIMEFRAMES, isInverseInd } from "../indications/inverse-config.ts";
import {
  isMicroCalculationInd as isMicroFamilyInd,
  microAnchorTf,
} from "../indications/micro-family.ts";
import { isRelateInd, relateAnchorTf } from "../indications/relate.ts";
import { breakAnchorTf, isBreakRelInd } from "../indications/break-config.ts";
import { isLowRangeInd, LOW_RANGE_TIMEFRAMES, lowRangeGridProtects, lowRangeEnabled, lowRangeTag } from "../indications/low-range.ts";
import { SeriesCache } from "../indications/cache.ts";
import { MarketSource } from "../indications/market.ts";
import {
  INDICATIONS,
  TF_LADDER,
  higherFactors,
  isSignalInd,
  laneInd,
  laneOf,
} from "../indications/registry.ts";
import { signalCombos, signalSettings } from "../signals.ts";
import { gatedTrades, optimizeLastN } from "../lastn/optimizer.ts";
import { ddrFails, scoreStats, statsOf, profitFactor } from "../metrics/stats.ts";
import {
  ATR_PERIOD,
  LANE_MIN,
  REF_TF,
  bothSides,
  mergeSideTrades,
  nextEntryIndex,
  simulate,
  splitSides,
} from "../sim/backtest.ts";
import { buildPortfolioSteps, type Portfolio, type PortfolioCandidate } from "./portfolio.ts";
import { compactTradeTape, CompactTradeTapeMap, expandTradeTape, type CompactTradeTape, type CompactTradeTapeReader } from "./compact-tapes.ts";
import { baseWindowsPlan, judgeBaseWindows, type BaseWindowsPlan } from "./base-windows.ts";
import { BaseCellAccumulator, baseCellAccumulator } from "./base-cell-stats.ts";
import { baseLastNForRange, baseLastNOf, passesBaseLastN } from "./base-lastn.ts";
import { SIGNAL_STOP_LIMIT, applyTrailingGapBasis, capTrailingOnlyProtect, trailingOnlyProtects } from "../sim/trailing.ts";

const TREND_REVERSAL_IDS = new Set(INDICATIONS.filter((ind) => ind.kind === "trend-reversal").map((ind) => ind.id));

export interface Universe {
  bars: Bars[];
  /**
   * every series given (a short one too): the market reference is built from them. A worker rebuilds the universe
   * from these, not from `bars` (nonempty tradable lanes only), or its market misses the short series the main thread's holds
   */
  series: Bars[];
  caches: SeriesCache[];
  startT: number;
  endT: number;
  splitT: number;
  /** close time of the last bar */
  nowT: number;
  /** finest timeframe of the series (the base data timeframe) */
  baseTf: number;
  /** Replay-only lower entry boundary; older bars warm indicators but never provide evaluated trades. */
  evaluationFromT?: number;
  /** Physical candle start when a separate evaluation boundary is present. */
  indicatorStartT?: number;
}

export function makeUniverse(bars: Bars[], evaluationFromT?: number): Universe {
  if (evaluationFromT !== undefined && (!Number.isFinite(evaluationFromT) || evaluationFromT < 0))
    throw new Error("evaluationFromT must be a finite nonnegative timestamp");
  // Arrival order depends on asynchronous backfill completion. Canonical symbol slots keep
  // local, worker, replay and incremental tie-breaking identical; retain each symbol's
  // explicitly configured lane order and the original immutable bar objects.
  const ordered = [...bars].sort((a, b) => a.sym < b.sym ? -1 : a.sym > b.sym ? 1 : 0);
  // Indicator functions retain their own NaN warmup. A common 120-bar floor discarded entire
  // valid slower lanes (e.g. 48 completed 30m bars) before their configured combinations were even evaluated.
  // Two real bars are enough to represent a signal and its next-bar entry; no candle is padded or invented.
  const ok = ordered.filter((b) => b.n >= 2);
  let startT = Infinity;
  let endT = 0;
  let nowT = 0;
  let baseTf = Infinity;
  for (const b of ok) {
    startT = Math.min(startT, b.t[0]);
    endT = Math.max(endT, b.t[b.n - 1]);
    nowT = Math.max(nowT, b.t[b.n - 1] + b.tfMin * 60_000);
    baseTf = Math.min(baseTf, b.tfMin);
  }
  if (!ok.length) startT = endT = nowT = 0;
  const indicatorStartT = startT;
  if (evaluationFromT !== undefined && ok.length)
    startT = Math.min(nowT, Math.max(startT, evaluationFromT));
  // the market reference per timeframe (market.ts), built lazily on the first relation indication: from EVERY series
  // given (a short one too), so a universe cut at any time sees the same market up to the cut
  const market = new MarketSource(ordered);
  const caches = ok.map((b) => {
    const k = new SeriesCache(b);
    k.setMarket(market);
    return k;
  });
  return {
    bars: ok,
    series: ordered,
    caches,
    startT,
    endT,
    splitT: startT + Math.max(0, endT - startT) / 2,
    nowT,
    baseTf: Number.isFinite(baseTf) ? baseTf : 5,
    ...(evaluationFromT !== undefined ? { evaluationFromT, indicatorStartT } : {}),
  };
}

type EvaluationSignalMemo = WeakMap<Bars, WeakMap<Int8Array, { fromT: number; signal: Int8Array }>>;
const evaluationSignals = new WeakMap<Pick<Universe, "evaluationFromT">, EvaluationSignalMemo>();
/** Preserve warmed indicator/onset state, while admitting entries only at opens on/after the replay boundary. */
export function evaluationSignal(
  u: Pick<Universe, "evaluationFromT">,
  b: Bars,
  sig: Int8Array,
): Int8Array {
  const fromT = u.evaluationFromT;
  if (fromT === undefined) return sig;
  // Bars/signals are immutable during a Universe job. Keep the clipped identity across its protection cells so
  // splitSides/nextEntryIndex reuse their weak caches. A new job never inherits a clip from reused/mutated inputs.
  let byBars = evaluationSignals.get(u);
  if (!byBars) evaluationSignals.set(u, (byBars = new WeakMap()));
  let bySignal = byBars.get(b);
  if (!bySignal) byBars.set(b, (bySignal = new WeakMap()));
  const hit = bySignal.get(sig);
  if (hit?.fromT === fromT) return hit.signal;
  const out = sig.slice();
  // Entry times are chronological. Find the first eligible next-bar open without
  // walking the entire series for every newly built indication and bot signal.
  let lo = 0;
  let hi = Math.min(out.length, b.n);
  while (lo < hi) {
    const i = lo + Math.floor((hi - lo) / 2);
    const entryT = i + 1 < b.n ? b.t[i + 1] : b.t[i] + b.tfMin * 60_000;
    if (entryT < fromT) lo = i + 1;
    else hi = i;
  }
  out.fill(0, 0, lo);
  // One cut per immutable input, rather than retaining every replay window requested over a long-lived series.
  bySignal.set(sig, { fromT, signal: out });
  return out;
}

const seriesIndexes = new WeakMap<Universe, ReadonlyMap<number | null, readonly number[]>>();
const emptySeries: readonly number[] = Object.freeze([]);

/** Positions of matching bars in the universe's canonical order. */
export function seriesOf(u: Universe, ind: string): readonly number[] {
  let index = seriesIndexes.get(u);
  if (!index) {
    const all: number[] = [];
    const byTimeframe = new Map<number | null, number[]>([[null, all]]);
    for (let i = 0; i < u.bars.length; i++) {
      const tf = u.bars[i].tfMin;
      let lane = byTimeframe.get(tf);
      if (!lane) byTimeframe.set(tf, (lane = []));
      lane.push(i);
      all.push(i);
    }
    for (const lane of byTimeframe.values()) Object.freeze(lane);
    seriesIndexes.set(u, (index = byTimeframe));
  }
  return index.get(laneOf(ind).tf) ?? emptySeries;
}

export { LANE_MIN, REF_TF };

/**
 * The protect a lane actually trades: TP / SL / trail × √(tf / 15m), hold in the same time. Plain: unchanged.
 * An ATR protect keeps its ATR multiples (the lane's own ATR scales it); only its nominal values and hold move.
 */
export function laneProtect(p: Protect, ind: string, cost = RT_COST): Protect {
  const tf = laneOf(ind).tf;
  if (p.maxHoldMin !== undefined && tf !== null)
    return { ...p, hold: Math.floor(p.maxHoldMin / tf) };
  if (tf === null || tf === REF_TF) return p;
  // a range cell (micro, minimal, short, general, long, plus) is a fixed price distance on every lane; its hold is
  // the same time on every lane (the grid gives it in 15m bars: 64 bars = 16 h, which is 64 minutes on a 1m lane)
  // (a hold of 1 bar is a range hold limit of one grid bar, e.g. Micro at 15 min: it stays one bar of time on every lane)
  // Historic Exit families are fitted from excursions in this exact lane: their distances are already native.
  if (p.tag || (p.exitType === "historic" && p.exitSet))
    return { ...p, hold: Math.max(p.tag && p.hold < 2 ? 1 : 2, Math.round((p.hold * REF_TF) / tf)) };
  const k = Math.sqrt(tf / REF_TF);
  const r4 = (x: number) => +(x * k).toFixed(4);
  // short lanes: a scaled target never below 3 × the round-trip cost, stops / trails never inside the noise.
  // A soft floor √(x² + lo²): never below lo, every grid config stays distinct and in order, ≈ x when x ≫ lo
  // Signal references must round-trip through the same fixed map used to recover held IDs.
  const targetFloor = ind.startsWith("sig-") ? LANE_MIN.tp : laneTargetFloor(cost);
  const floor = (x: number, lo: number) => (tf < REF_TF ? +Math.hypot(x, lo).toFixed(4) : x);
  return {
    ...p,
    tp: p.trailOnly ? 0 : floor(r4(p.tp), targetFloor),
    sl: p.priceDistance ? p.sl : floor(r4(p.sl), LANE_MIN.sl),
    // the lane floor is on the trailing distance (trail × trailStep), not on the arming move
    trail: p.priceDistance ? p.trail : p.trail > 0 ? floor(r4(p.trail), LANE_MIN.trail / (p.trailStep ?? 1)) : 0,
    hold: Math.max(p.tag && p.hold < 2 ? 1 : 2, Math.round((p.hold * REF_TF) / tf)),
  };
}

/**
 * Main candidates with a share per timeframe lane: every lane gets floor(mainTop / lanes) of its best Base
 * passers, so fast lanes (1m / 5m, lower scores) reach the continuous stages too; seats a lane cannot fill go to
 * the best remaining passers of any lane. Returns "bot|ind" pairs.
 */
export function mainByLane(
  passed: ReadonlyArray<{ bot: string; ind: string; score: number }>,
  mainTop: number,
): Set<string> {
  const byLane = new Map<string, Array<{ bot: string; ind: string; score: number }>>();
  for (const r of passed) {
    const l = laneOf(r.ind);
    const k = l.tf === null ? "plain" : `${l.tf}${l.combined ? "c" : ""}`;
    let xs = byLane.get(k);
    if (!xs) byLane.set(k, (xs = []));
    xs.push(r);
  }
  const out = new Set<string>();
  if (!byLane.size) return out;
  // 0 = every validated pair
  if (mainTop <= 0) {
    for (const r of passed) out.add(`${r.bot}|${r.ind}`);
    return out;
  }
  // at least one seat per lane: a quota of 0 (mainTop < lanes) collapsed the per-lane share into a global top-N
  const quota = Math.max(1, Math.floor(mainTop / byLane.size));
  for (const xs of byLane.values()) {
    xs.sort((a, b) => b.score - a.score);
    for (const r of xs.slice(0, quota)) out.add(`${r.bot}|${r.ind}`);
  }
  for (const r of [...passed].sort((a, b) => b.score - a.score)) {
    if (out.size >= mainTop) break;
    out.add(`${r.bot}|${r.ind}`);
  }
  return out;
}

/** True when the base bar opening at `baseOpenT` is the last base bar of a lane bar (the lane bar closes with it). */
export const laneClosesWith = (baseOpenT: number, baseTf: number, laneTf: number) =>
  (baseOpenT + baseTf * 60_000) % (laneTf * 60_000) === 0;

/** Timeframe lanes of every indication: independent per timeframe, combined where higher timeframes exist. */
export function laneInds(base: string, tfs: readonly number[]): string[] {
  const out: string[] = [];
  if (isMeasuredShort(base)) return tfs.includes(1) ? [laneInd(base,1)] : [];
  if (isMicroFamilyInd(base)) {
    const anchor = microAnchorTf(base);
    return anchor !== null && tfs.includes(anchor) ? [laneInd(base, anchor)] : [];
  }
  const lanes = isLowRangeInd(base)
    ? tfs.filter((tf) => (LOW_RANGE_TIMEFRAMES as readonly number[]).includes(tf))
    : isInverseInd(base)
    ? tfs.filter((tf) => (INVERSE_TIMEFRAMES as readonly number[]).includes(tf)) : tfs;
  for (const tf of lanes) {
    out.push(laneInd(base, tf));
    if (base !== "none" && higherFactors(tf, lanes.length ? lanes : TF_LADDER).length)
      out.push(laneInd(base, tf, true));
  }
  return out;
}

/**
 * Base scores every combo once: its entry signal (and tactic-filtered copy) is dropped afterwards so the cache
 * holds only the shared indicator series, not one signal per combo × series (memory stays bounded).
 */
export function forgetCombo(u: Universe, bot: string, ind: string) {
  clearCappedProjections(u);
  for (const s of seriesOf(u, ind)) {
    const k = u.caches[s];
    k.forgetSuffix(`combo:${bot}:${ind}`);
    k.forgetSuffix(`:${bot}:${ind}`);
  }
}

/** Keep shared filter features across a bounded group, and release per-indication arrays. */
const PIPELINE_GROUP_CACHE_KEEP = [
  "bot:", "break:shared:", "tactic-dca:features:", "natr14", `rank:natr:${VOL_RANK_BARS}`, "dmi14", "chop14",
] as const;
function releasePipelineGroupCaches(u: Universe) {
  for (const cache of u.caches) cache.clear(PIPELINE_GROUP_CACHE_KEEP);
}

export interface Combo {
  bot: BotType;
  ind: string;
}

/** Base gate: a config set is evaluated and promoted to Main only with PF ≥ min PF, positive net and enough trades. */
function basePositionMiss(
  st: Parameters<typeof passesBase>[0],
  g: Parameters<typeof passesBase>[1],
  indexed?: { keys: ReadonlySet<string>; windows: WeakMap<number[], IndexedBaseWindow> },
): BaseGate[] {
  const recent = st.baseLast;
  const scoped = st.baseContextBlock;
  if (scoped && !(indexed ? indexed.keys.has(blockPolicyKey(scoped))
    : g.baseContext?.blocks.some(block => blockPolicyKey(block) === blockPolicyKey(scoped)))) return ["lastN"];
  const blocks = scoped ?? g.positionWindows?.blocks?.base;
  const requested = scoped ? blockRequired(scoped) : baseLastNForRange(g, st.rangeTag ?? "wide", st.configId);
  if (
    !recent ||
    recent.invalid ||
    recent.requested !== requested ||
    !Number.isSafeInteger(recent.n) ||
    recent.n < 0 ||
    ![recent.gp, recent.gl, recent.mdd ?? NaN, recent.stop].every(Number.isFinite) ||
    recent.gp < 0 ||
    recent.gl < 0 ||
    recent.mdd! < 0 ||
    recent.stop < 0
  )
    return ["lastN"];
  const miss: BaseGate[] = [];
  // a window shorter than requested is judged on its closes when gates.lastNFloor admits it (strict policies never)
  const partial = blocks ? 0 : partialFloorOf(g.positionWindows, g.lastNFloor);
  if (recent.n !== requested && !(partial > 0 && recent.n >= partial && recent.n < requested)) miss.push("closes");
  const net = recent.gp - recent.gl;
  const loss = recent.gl + (g.lossPrior ? recent.stop : 0);
  const microBaseBootstrap = st.rangeTag === "mc" &&
    !st.configId?.split("|")[1]?.startsWith("sig-") &&
    Number.isFinite(st.stepPct) && st.stepPct! >= 0.1 - 1e-9 && st.stepPct! <= 0.3 + 1e-9 && g.minPf < 1;
  if (!(net > 0) && !microBaseBootstrap) miss.push("net");
  const signed = blocks && recent.signedReturns?.length === recent.n
    ? signedBaseWindow(recent.signedReturns, requested, blocks, g.minPf, indexed?.windows) : null;
  if (blocks && (!signed || !signed.known)) miss.push("lastN");
  if (!(recent.gp >= g.minPf * loss) || (signed?.complete && !signed.blocksPassed)) miss.push("pf");
  if (ddrFails(recent.mdd, net, g.maxDdr) && !(microBaseBootstrap && net <= 0)) miss.push("ddr");
  return miss;
}

type IndexedBaseWindow = { stats: ReturnType<typeof positionStats>; prefix: ReturnType<typeof blockPrefix> };
function signedBaseWindow(values: number[], n: number, blocks: BlockPolicy, minPf: number,
  indexed?: WeakMap<number[], IndexedBaseWindow>) {
  if (!indexed) return positionStageStats(values, n, blocks, minPf);
  let window = indexed.get(values);
  if (!window) {
    window = { stats: positionStats(values, n), prefix: blockPrefix(values.slice(-n).reverse(), n) };
    indexed.set(values, window);
  }
  const { stats, prefix } = window;
  const verdict = evaluateBlocks(prefix, blocks, Math.max(1, minPf), true);
  return { ...stats, blocksPassed: verdict.state === "qualified" && stats.net > 0 && stats.gp >= stats.gl * minPf };
}

export function passesBase(
  st: {
    n: number;
    pf: number;
    net: number;
    mdd?: number;
    bw?: BaseWindowsResult;
    baseLast?: BaseLastNStats;
    baseContextBlock?: BlockPolicy;
    rangeTag?: string;
    configId?: string;
    stepPct?: number;
  },
  g: {
    minPf: number;
    minTrades: number;
    maxDdr?: number;
    baseLastN?: number;
    lastNFloor?: number;
    lossPrior?: boolean;
    stepPf?: Gates["stepPf"];
    positionWindows?: Gates["positionWindows"];
    baseContext?: Gates["baseContext"];
  },
): boolean {
  if (g.positionWindows) {
    return basePositionMiss(st, g).length === 0;
  }
  // Fail closed on invalid source/aggregate returns even when the optional drawdown ratio is disabled.
  // A nonfinite numerator or gross-loss underflow must not turn into a high-PF winning Base pass.
  if (!(Number.isSafeInteger(st.n) && Number.isFinite(st.pf) && Number.isFinite(st.net)))
    return false;
  if (st.mdd !== undefined && !(Number.isFinite(st.mdd) && st.mdd >= 0)) return false;
  // A floor below PF 1 (the sets pre-filter, Gates.baseSetsMinPf) cannot also ask for a positive net.
  const microBaseBootstrap = st.rangeTag === "mc" &&
    !st.configId?.split("|")[1]?.startsWith("sig-") &&
    Number.isFinite(st.stepPct) && st.stepPct! >= 0.1 - 1e-9 && st.stepPct! <= 0.3 + 1e-9 && g.minPf < 1;
  if (!(st.n >= g.minTrades && st.pf >= g.minPf && (microBaseBootstrap || g.minPf < 1 || (st.net > 0 && st.pf > 1)))) return false;
  // the two-window Base gate (Gates.baseWindows.gate): the cell failed its windows (judged only while the gate is set)
  if (st.bw?.gate === false) return false;
  // max drawdown ratio: drawdown ÷ net of the Base window (off at 0); unknown evidence cannot pass an active gate.
  return (!ddrFails(st.mdd, st.net, g.maxDdr) || (microBaseBootstrap && st.net <= 0)) && passesBaseLastN(st.n, st.baseLast, g);
}

/** Every bot × indication combo; `focus` ("bot|indication" pairs) narrows it when non-empty. */
/**
 * Every bot × indication combo. With `tfs`, every combo in each timeframe lane (independent and combined);
 * without, plain indications (research tools on a single series). A focus pair "bot|ind" selects the combo in
 * every lane; a lane pair "bot|ind@m15" selects that lane only.
 */
export function allCombos(
  focus?: readonly string[],
  disabledKinds?: readonly string[],
  tfs?: readonly number[],
  /**
   * shortest lane a Micro indication can pass any range on (microLaneFloor): on a faster lane a Micro pair can pass
   * nothing — with Micro on its own indications it is eligible for the Micro cells only (and Minimal's with
   * grid.minimal.microInds), and those are not computed below their lane floor — so those combos were pure Base
   * work counted as "evaluated".
   */
  microMinTf = 0,
  lowRangeEnabled = false,
  lowRangeMinTf = 0,
): Combo[] {
  const off = new Set(disabledKinds ?? []);
  const focusedReversal = !focus?.length
    ? TREND_REVERSAL_IDS
    : new Set(focus.filter((pair) => pair.startsWith("follow|"))
      .map((pair) => laneOf(pair.slice("follow|".length)).base)
      .filter((id) => TREND_REVERSAL_IDS.has(id)));
  const adxFocus = `follow|${microAdxPullback.id}`;
  const focusedAdx = focus?.includes(adxFocus) || focus?.includes(`${adxFocus}@m1`);
  const plain: Combo[] = [];
  for (const b of BOTS) {
    if (b.type !== "follow" && b.type !== "revert") plain.push({ bot: b.type, ind: "none" });
    // signal sources ("sig-…") are processed by Signals processing, not as engine combos; the Stable-02 ports
    // ("s2-…") run as signal sources only (as engine combos they added 26 % Base work)
    for (const ind of INDICATIONS)
      if (!off.has(ind.kind) && !ind.id.startsWith("sig-") && !ind.id.startsWith("s2-") &&
          (!isLowRangeInd(ind.id) || (lowRangeEnabled && b.type === "follow")) &&
          (!isInverseInd(ind.id) || b.type === "follow") &&
          (!continuationRange(ind.id) || b.type === "follow") &&
          (ind !== microAdxPullback || (b.type === "follow" && focusedAdx)) &&
          (ind.kind !== "trend-reversal" || (b.type === "follow" && focusedReversal.has(ind.id))))
        plain.push({ bot: b.type, ind: ind.id });
  }
  const out = tfs?.length
    ? plain.flatMap((c) =>
        laneInds(c.ind, tfs)
          .filter(
            (ind) =>
              !(
                microMinTf > 0 &&
                isMicroInd(laneOf(ind).base) &&
                (laneOf(ind).tf ?? 0) < microMinTf
              ) &&
              !(isLowRangeInd(laneOf(ind).base) && (laneOf(ind).tf ?? 0) < lowRangeMinTf) &&
              (!isRelateInd(laneOf(ind).base) ||
                (!laneOf(ind).combined && laneOf(ind).tf === relateAnchorTf(laneOf(ind).base))) &&
              (!isBreakRelInd(laneOf(ind).base) ||
                (!laneOf(ind).combined && laneOf(ind).tf === breakAnchorTf(laneOf(ind).base))),
          )
          .map((ind) => ({ bot: c.bot, ind })),
      )
    : plain;
  if (!focus?.length) return out;
  const f = new Set(focus);
  // a focus that matches nothing stays empty: falling back to every combo turned a typo (or a kind disabled in the
  // same settings) into a 50x Base with no sign of it
  return out.filter((c) => f.has(`${c.bot}|${c.ind}`) || f.has(`${c.bot}|${laneOf(c.ind).base}`));
}

/**
 * allCombos' microMinTf for a grid, the one floor of the engine's worker and in-process Base (and the preset
 * backtest's, the session report's combo count and the Base bench): Micro's lane floor
 * (grid.micro.minTf, default 5m) when Micro takes its own indications; with grid.minimal.microInds the lower of
 * Micro's and Minimal's (Minimal has none by default: every lane). The worker Base used Micro's floor under both
 * rules, the in-process Base none: a Micro indication on 1m passed Base in Minimal only when the workers were down.
 */
export function microLaneFloor(g: CoreSettings["grid"] | undefined): number {
  const rule = microIndRule(g);
  if (!rule) return 0;
  const tf = rangeMinTfOf(g ?? {});
  return rule === "minimal" ? Math.min(tf.mc ?? 0, tf.mn ?? 0) : (tf.mc ?? 0);
}

const pct = (x: number) => Math.round(x * 1e6) / 10000;
/** "|atr<sl>x<tpRatio>[t<trail %>]" of an ATR protect ("" otherwise). */
const atrTag = (p: Protect) =>
  p.atr ? `|atr${p.atr.sl}x${p.atr.tpRatio}${p.atr.trail ? `t${p.atr.trail}` : ""}` : "";
export function configId(bot: BotType, ind: string, p: Protect, kind?: StratKind): string {
  const mode = `${p.priceDistance ? "|pd" : ""}${p.trailOnly ? "|to" : ""}${p.trail > 0 && p.trailFixed ? "|tge" : ""}${p.trail > 0 && p.trailStep !== undefined && p.trailStep !== 1 ? `|ts${p.trailStep}` : ""}${p.trail > 0 && p.trailFree ? "|tf1" : ""}${p.trailMax !== undefined ? `|tm${pct(p.trailMax)}` : ""}`;
  const caps = p.riskCaps ? `|rc${pct(p.riskCaps.sl)}x${pct(p.riskCaps.trail ?? 0)}` : "";
  const exitFloor = p.exitType === "historic" && p.trail > 0 && (p.exitTrailFloor ?? 0) > 0
    ? `|eg${pct(p.exitTrailFloor ?? 0)}` : "";
  const exit =
    p.exitType === "historic" || kind === "exit"
      ? `|hx${p.exitSide === 1 ? "L" : p.exitSide === -1 ? "S" : ""}${
          p.exitSet === "static-sl"
            ? "0"
            : p.exitSet === "adaptive-sl"
              ? "1"
              : p.exitSet === "trailing"
                ? "2"
                : p.exitSet === "breakeven"
                  ? "3"
                  : p.exitSet === "trailing-only"
                    ? "4"
                    : ""
        }`
      : "";
  const dca = p.dca && (kind === "dca" || kind === "dca-active")
    ? `|dc${p.dca.levels}s${pct(p.dca.step)}q${p.dca.stepOfTp ?? 0}g${p.dca.stopGap ?? 0.5}r${p.dca.addRatio ?? 1}${p.dca.maxDistance ? `m${pct(p.dca.maxDistance)}` : ""}` : "";
  const base = `${bot}|${ind}|tp${pct(p.tp)}|sl${pct(p.sl)}|tr${pct(p.trail)}|h${p.hold}${p.maxHoldMin !== undefined ? `|hm${p.maxHoldMin}` : ""}${atrTag(p)}${p.tag ? `|${p.tag}` : ""}${mode}${caps}${exitFloor}${exit}${dca}`;
  return kind === "dca"
    ? `${base}|dca`
    : kind === "dca-active"
      ? `${base}|dcaA`
      : kind === "axis"
        ? `${base}|axis`
        : kind === "block"
          ? `${base}|blk`
          : base;
}

export function kindOfId(id: string): StratKind {
  const core = id.replace(/\|(?:mp|mc|mn|sh|gn|lg|lr)(?=\||$)/g, "");
  if (/\|hx(?:[LS])?[0-4]?$/.test(core)) return "exit";
  if (core.endsWith("|axis")) return "axis";
  if (core.endsWith("|blk")) return "block";
  if (core.endsWith("|dcaA")) return "dca-active";
  if (core.endsWith("|dca")) return "dca";
  if (/\|to(?:\||$)/.test(core)) return "trailing-only";
  return /\|tr0\|/.test(core) ? "normal" : "trailing";
}

/** The plain strategy's independent execution/qualification identity. */
export const protectKind = (p: Protect): StratKind =>
  p.exitType === "historic"
    ? "exit"
    : p.trailOnly
      ? "trailing-only"
      : p.trail > 0
        ? "trailing"
        : "normal";
export const isPlainKind = (kind: string): boolean =>
  kind === "normal" || kind === "trailing" || kind === "trailing-only" || kind === "exit";
export const isTrailingKind = (kind: string): boolean =>
  kind === "trailing" || kind === "trailing-only";

const fromPct = (s: string) => +(Number(s) / 100).toFixed(6);

export function parseConfigId(id: string): { bot: BotType; ind: string; protect: Protect } | null {
  const minuteHold = /\|hm([\d.]+)(?=\||$)/.exec(id);
  const mode = /\|to(?=\||$)/.exec(id);
  const fixedTrail = /\|tge(?=\||$)/.exec(id);
  const priceDistance = /\|pd(?=\||$)/.test(id);
  const ratio = /\|ts([\d.]+)(?=\||$)/.exec(id);
  const free = /\|tf1(?=\||$)/.exec(id);
  const ceiling = /\|tm([\d.]+)(?=\||$)/.exec(id);
  const caps = /\|rc([\d.]+)x([\d.]+)(?=\||$)/.exec(id);
  const exitFloor = /\|eg([\d.]+)(?=\||$)/.exec(id);
  const ladder = /\|dc([1-4])s([\d.]+)q([\d.]+)g([\d.]+)r([\d.]+)(?:m([\d.]+))?(?=\||$)/.exec(id);
  // Remove each token once; duplicates or malformed tokens remain and fail the strict grammar below.
  const plainId = id.replace(/\|pd(?=\||$)/, "").replace(/\|rc[\d.]+x[\d.]+(?=\||$)/, "").replace(/\|hm[\d.]+(?=\||$)/, "").replace(/\|to(?=\||$)/, "").replace(/\|tge(?=\||$)/, "").replace(/\|ts[\d.]+(?=\||$)/, "").replace(/\|tf1(?=\||$)/, "").replace(/\|tm[\d.]+(?=\||$)/, "").replace(/\|eg[\d.]+(?=\||$)/, "").replace(/\|dc[1-4]s[\d.]+q[\d.]+g[\d.]+r[\d.]+(?:m[\d.]+)?(?=\||$)/, "").replace(/\|blk(?=\||$)/, "");
  const m =
    // (the Axis variant tag — "|ax-atr2", "|axd-fib3h" from axisVariants — is matched and ignored: without the group
    // every managed / desk Axis id failed to parse and its report rows showed tp / sl / trail / hold 0)
    /^([a-z]+)\|([a-z0-9.@-]+)\|tp([\d.]+)\|sl([\d.]+)\|tr([\d.]+)\|h(\d+)(?:\|atr([\d.]+)x([\d.]+)(?:t([\d.]+))?)?(\|mc|\|mp|\|mn|\|sh|\|gn|\|lg|\|lr)?(?:\|axd?-[a-z0-9]+)?(\|hx([LS])?([0-4])?)?(\|dcaA?|\|axis)?$/.exec(
      plainId,
    );
  if (!m) return null;
  const protect: Protect = {
    tp: fromPct(m[3]),
    sl: fromPct(m[4]),
    trail: fromPct(m[5]),
    hold: +m[6],
  };
  if (caps) {
    const sl = fromPct(caps[1]), trail = fromPct(caps[2]);
    if (!(Number.isFinite(sl) && sl > 0 && sl <= 1 && Number.isFinite(trail) && trail >= 0 && trail <= 1) ||
        protect.sl > sl + 1e-12 || (trail > 0 && protect.trail * (ratio ? +ratio[1] : 1) > trail + 1e-12)) return null;
    protect.riskCaps = { sl, ...(trail > 0 && { trail }) };
  }
  if (minuteHold) {
    const minutes = Number(minuteHold[1]);
    if (!Number.isFinite(minutes) || minutes < 1) return null;
    protect.maxHoldMin = minutes;
  }
  if (ladder) {
    if (!/\|dcaA?$/.test(id)) return null;
    const [levels, step, stepOfTp, stopGap, addRatio] = [+ladder[1], fromPct(ladder[2]), +ladder[3], +ladder[4], +ladder[5]];
    if (![step, stepOfTp, stopGap, addRatio].every(Number.isFinite) || step < 0.001 || step > 0.1 ||
      stepOfTp < 0 || stepOfTp > 5 || stopGap < 0 || stopGap > 5 || addRatio <= 0 || addRatio > 2.5) return null;
    protect.dca = { levels, step, stepOfTp, stopGap, addRatio };
    if (ladder[6]) {
      const maxDistance = fromPct(ladder[6]);
      if (!(maxDistance > 0 && maxDistance <= 0.1)) return null;
      protect.dca.maxDistance = maxDistance;
    }
  }
  if (ceiling) {
    const max = fromPct(ceiling[1]);
    if (!(Number.isFinite(max) && max >= 0.002 && max <= 0.03)) return null;
    protect.trailMax = max;
  }
  if (m[7] !== undefined)
    protect.atr = { sl: +m[7], tpRatio: +m[8], ...(m[9] !== undefined ? { trail: +m[9] } : {}) };
  if (m[10] !== undefined) protect.tag = m[10].slice(1) as RangeTag;
  if (isLowRangeInd(m[2])) protect.lowRangeOnly = true;
  if (priceDistance) protect.priceDistance = true;
  if (m[11] !== undefined) {
    protect.exitType = "historic";
    if (m[12] === "L") protect.exitSide = 1;
    if (m[12] === "S") protect.exitSide = -1;
    if (m[13] === "0") protect.exitSet = "static-sl";
    if (m[13] === "1") protect.exitSet = "adaptive-sl";
    if (m[13] === "2") protect.exitSet = "trailing";
    if (m[13] === "3") protect.exitSet = "breakeven";
    if (m[13] === "4") protect.exitSet = "trailing-only";
  }
  if (exitFloor) {
    const floor = fromPct(exitFloor[1]);
    if (!(protect.exitType === "historic" && (protect.exitSet === "trailing" || protect.exitSet === "trailing-only") &&
        protect.trail > 0 && Number.isFinite(floor) && floor > 0 && floor <= 0.1)) return null;
    protect.exitTrailFloor = floor;
  }
  if (ratio) {
    const step = Number(ratio[1]);
    if (!(Number.isFinite(step) && step > 0 && protect.trail > 0)) return null;
    protect.trailStep = step;
  }
  if (fixedTrail) {
    if (!(protect.trail > 0) || protect.exitType === "historic") return null;
    protect.trailFixed = true;
  }
  if (free) {
    if (!(protect.trail > 0) || mode) return null;
    protect.trailFree = true;
  }
  if (mode) {
    const step = protect.trailStep ?? 1;
    if (
      protect.tp !== 0 ||
      !(protect.trail > 0) ||
      !(step > 0) ||
      !Number.isFinite(step) ||
      protect.atr
    )
      return null;
    protect.trailOnly = true;
    protect.trailStep = step;
  }
  return { bot: m[1] as BotType, ind: m[2], protect };
}

export interface SymStat {
  n: number;
  net: number;
  pf: number;
  /** max drawdown of the cumulative result (same units as net: %) */
  dd?: number;
  /** share of the 4-hour blocks with trades that ended positive */
  okShare?: number;
  /** trades and net over the most recent 24 h of the history (automatic validation) */
  recentN?: number;
  recentNet?: number;
  /** closes per day over the last 14 days, index 0 = the most recent 24 h (signal source rate over a window of days) */
  dayN?: number[];
  /**
   * signals: the same stats per direction ("1" long, "−1" short) — long and short of a signal on a symbol are ranked
   * and activated as separate units (activeSignals)
   */
  sides?: Partial<Record<"1" | "-1", SymStat>>;
}

/** Per-symbol stats of a trade list (exit order): n, net, PF, max drawdown, positive 4-hour block share. */
export function symStat(trades: readonly Trade[], nowT?: number): SymStat {
  const st = statsOf(trades);
  let cum = 0;
  let peak = 0;
  let dd = 0;
  const blocks = new Map<number, number>();
  for (const x of trades) {
    cum += x.r * 100;
    if (cum > peak) peak = cum;
    if (peak - cum > dd) dd = peak - cum;
    const b = Math.floor(x.exitT / (4 * 3_600_000));
    blocks.set(b, (blocks.get(b) ?? 0) + x.r);
  }
  let ok = 0;
  for (const v of blocks.values()) if (v > 0) ok++;
  let recentN = 0;
  let recentNet = 0;
  const dayN = nowT !== undefined ? new Array<number>(14).fill(0) : undefined;
  if (nowT !== undefined)
    for (const x of trades) {
      if (x.exitT > nowT - 24 * 3_600_000) {
        recentN++;
        recentNet += x.r * 100;
      }
      const d = Math.floor((nowT - x.exitT) / (24 * 3_600_000));
      if (dayN && d >= 0 && d < 14) dayN[d]++;
    }
  return {
    n: st.n,
    net: st.net,
    pf: st.pf,
    dd,
    okShare: blocks.size ? ok / blocks.size : 0,
    recentN,
    recentNet,
    ...(dayN ? { dayN } : {}),
  };
}

export interface ComboRun {
  id: string;
  bot: BotType;
  ind: string;
  protect: Protect;
  stage: 1 | 2;
  trades: Trade[];
  full: Stats & Pick<Partial<RangeBaseStat>, "stepPct" | "slRatio" | "slRatioKnown">;
  is: Stats;
  score: number;
  /** per symbol; a worker sends it pre-serialized (a JSON string is cheap to receive, 50 objects per run are not) */
  bySym: Record<string, SymStat> | string;
  open: OpenPosition[];
  pending: Array<{ sym: string; side: Side }>;
  /**
   * Base: the pair's result at one representative cell of each enabled target range (mc / mn / sh / gn / lg), so a
   * pair is judged at its own range's distances, not only at the default protect (TP 2.6 %)
   */
  ranges?: Record<string, RangeBaseStat>;
  /**
   * Base: the targets of each range whose cells PASSED. The tape stage builds only their cells, so a pair never
   * trades a target Base never validated (rangeBaseStats).
   */
  rangeTps?: Record<string, number[]>;
  /**
   * Base, with grid.baseCells: the cells of each range that PASSED, `protectCellKey` (tag|tp|sl|trail|hold), a subset of
   * what rangeTps' targets would build. The tape stage then builds only these cells.
   */
  rangeCells?: string[];
  /**
   * Base: per range tag and target (String(tp)), the best minimal and maximal stop ratio calculated from the last N
   * samples (or the configured limits as the defaults). The tape stage builds only the ratios inside it.
   */
  rangeSl?: Record<string, Record<string, SlBounds>>;
  /** Independently passed no-TP cells, even when the general Base-cell option is off. */
  trailingOnlyCells?: string[];
  /** Candidate-cell counts and passed-return sums for the separate no-TP Base cohort, by range. */
  trailingOnlyStats?: Record<string, TrailingOnlyBaseCount>;
  /**
   * Base, with Gates.baseWindows.report set: per report rule (its index), the targets of each range whose cells pass
   * today's Base AND the rule — a subset of rangeTps (the readout of what the rule would let the tape stage build)
   */
  ruleTps?: Array<Record<string, number[]>>;
}

/** The effective protection policy proved by Base; preserve legacy keys for the default policy. */
export const protectCellKey = (p: Pick<Protect, "tp" | "sl" | "trail" | "hold" | "tag" | "maxHoldMin" | "trailOnly" | "trailFixed" | "trailStep" | "trailFree" | "trailMax" | "riskCaps" | "priceDistance">) =>
  `${p.tag ?? ""}|${p.tp}|${p.sl}|${p.trail}|${p.hold}${p.maxHoldMin !== undefined ? `|hm${p.maxHoldMin}` : ""}` +
  `${p.trailOnly ? "|to" : ""}${p.trail > 0 && p.trailFixed ? "|tge" : ""}${p.trail > 0 && p.trailStep !== undefined && p.trailStep !== 1 ? `|ts${p.trailStep}` : ""}` +
  `${p.priceDistance ? "|pd" : ""}${p.riskCaps ? `|rc${p.riskCaps.sl}x${p.riskCaps.trail ?? 0}` : ""}${p.trail > 0 && p.trailFree ? "|tf1" : ""}${p.trailMax !== undefined && !(p.trailOnly && p.trailMax === SIGNAL_STOP_LIMIT) ? `|tm${p.trailMax}` : ""}`;

/** Base result of a pair at one range's representative cell (full history). */
export interface RangeBaseStat {
  configId?: string;
  rangeTag?: string;
  /** Available before selecting the last-N primary sample. */
  availableN?: number;
  /** Exact configured TP or trailing activation percent used by the step PF policy. */
  stepPct?: number;
  /** Effective configured stop relative to this representative cell's own TP. */
  slRatio?: number;
  /** True also for a freshly evaluated no-TP cell, where SL/TP is deliberately undefined. */
  slRatioKnown?: true;
  n: number;
  pf: number;
  net: number;
  mdd: number;
  /** gross profit / gross loss of the cell's closes (percent, like net); gl 0 = no loss (the PF is then PF_NO_LOSS) */
  gp?: number;
  gl?: number;
  /** the cell against Gates.baseWindows (set only while it is) */
  bw?: BaseWindowsResult;
  baseLast?: BaseLastNStats;
  baseContextBlock?: BlockPolicy;
}

export interface TrailingOnlyBaseCount {
  evaluated: number;
  passed: number;
  unavailable: number;
  passedGp: number;
  passedGl: number;
  unknownPassed: number;
}

/** Aggregate only exact no-TP Base cells, retaining unavailable samples and passed gross returns separately. */
export function* trailingOnlyBaseCountsGen(
  runs: readonly Pick<ComboRun, "bot" | "ind" | "trailingOnlyStats">[],
  eligible: (bot: string, ind: string, tag: string) => boolean = () => true,
): Generator<number, Array<TrailingOnlyBaseCount & { tag: string }>> {
  const rows = new Map<string, TrailingOnlyBaseCount>();
  let processed = 0;
  for (const r of runs) {
    if (processed > 0 && processed % BASE_DIAGNOSTIC_BATCH === 0) yield processed;
    processed++;
    for (const [tag, st] of Object.entries(r.trailingOnlyStats ?? {})) {
      if (!eligible(r.bot, r.ind, tag)) continue;
      let row = rows.get(tag);
      if (!row) { row = { evaluated: 0, passed: 0, unavailable: 0, passedGp: 0, passedGl: 0, unknownPassed: 0 }; rows.set(tag, row); }
      row.evaluated += st.evaluated; row.passed += st.passed; row.unavailable += st.unavailable;
      row.passedGp += st.passedGp; row.passedGl += st.passedGl; row.unknownPassed += st.unknownPassed;
    }
  }
  return [...rows].map(([tag, st]) => ({ tag, ...st }));
}

/**
 * One representative cell per enabled range for the Base stage: the middle TP and the middle stop ratio, no trail,
 * the first hold (15m-reference bars; every lane holds the same time). Wide grid: the default protect alone.
 */
/** Complete grid at the reference timeframe, matching protectGrid's cells, rounding and floors exactly. */
/** The adaptive stop policy of a range's settings, if it has one (an automatic policy with adaptive not switched off). */
const slAutoOf = (r: unknown): AutoSlRatios | undefined =>
  r && typeof r === "object" ? (r as { slAuto?: AutoSlRatios }).slAuto : undefined;

/**
 * Attach each range's adaptive stop policy to its Base cells: rangeBaseStats then calculates the best minimal and maximal
 * stop ratio of every TP step from its last N samples and simulates only the ratios inside it. The field is not part of
 * the cell key and never reaches the tape stage (which reads ComboRun.rangeSl). Manual lists and policies with adaptive
 * off are left as they are.
 */
function withSlCal(
  out: Protect[],
  byTag: Record<string, unknown>,
  lowRange?: unknown,
): Protect[] {
  const cal = (r: unknown) => slCalibrationOf(slAutoOf(r));
  const per = new Map<string, ReturnType<typeof cal>>(Object.entries(byTag).map(([t, r]) => [t, cal(r)]));
  const lr = cal(lowRange);
  for (const p of out) {
    if (!(p.tp > 0) || p.trailOnly || p.atr || p.priceDistance) continue;
    const c = p.lowRangeOnly ? lr : per.get(p.tag ?? "");
    if (c) p.slCal = c;
  }
  return out;
}

export function completeBaseRangeProtects(g: CoreSettings["grid"], cost: number): Protect[] {
  const slFloor = g.minSlEval ?? minimumStopFraction(cost);
  const floorFor = (tag?: string) =>
    ownSlFloor(tag === "mc" ? g.micro : tag === "mn" ? g.minimal : tag === "sh" ? g.short
      : tag === "gn" ? g.general : tag === "lg" ? g.long : undefined, cost)
      ?? (tag === "mc" && g.micro ? microSlFloor(g.micro, cost) ?? g.micro.minSlEval ?? g.micro.minSl ?? 0.001 : slFloor);
  const out: Protect[] = [],
    seen = new Set<string>();
  const emit = (
    tp: number,
    k: number,
    tr: number,
    h: number,
    minSl: number,
    minTrail: number,
    tag?: RangeTag,
    slEval?: number,
  ) => {
    const range =
      tag === "mc"
        ? g.micro
        : tag === "mn"
          ? g.minimal
          : tag === "sh"
            ? g.short
            : tag === "gn"
              ? g.general
              : tag === "lg"
                ? g.long
                : undefined;
    const digits = tag === "mc" ? 6 : 4;
    const p: Protect = {
      tp: tag === "mc" ? +tp.toFixed(6) : tp,
      sl: distanceAtFloor(tp * k, Math.max(slEval ?? floorFor(tag), minSl, floorFor(tag)), digits),
      trail: tr > 0 ? trailAtFloor(tp * tr, minTrail, g.trailStep ?? 1, digits) : 0,
      hold: Math.max(holdFloorBars(range), Math.round((h * 60) / REF_TF)),
      ...(tag ? { tag } : {}),
      ...(range && (range.holdAuto || range.maxHoldMin) ? { maxHoldMin: range.holdAuto ? Math.round(h * 60) : range.maxHoldMin } : {}),
    };
    // The Wide caps resolve before identity/deduplication, as in the executable grid.
    if (!tag) {
      if (g.maxSl && g.maxSl > 0) {
        if (g.maxSl + 1e-12 < Math.max(slEval ?? slFloor, minSl, slFloor)) return;
        p.sl = Math.min(p.sl, g.maxSl);
      }
      if (g.maxTrail && g.maxTrail > 0) p.trail = Math.min(p.trail, g.maxTrail);
    }
    const capped = tag === "mc" ? capMicroStop(p, g.micro) : p;
    if (!capped) return;
    if (capped.trail > 0) {
      capped.trailStep = g.trailStep ?? 1;
      capped.trailFree = g.trailFree ?? false;
    }
    const key = capped && `${capped.tp}|${capped.sl}|${capped.trail}|${capped.hold}|${capped.maxHoldMin ?? ""}|${capped.tag ?? ""}`;
    if (capped && !seen.has(key)) {
      seen.add(key);
      out.push(capped);
    }
  };
  for (const tp of g.tp)
    for (const k of slRatiosOf(g))
      for (const tr of g.trailOfTp)
        for (const h of g.holdH) emit(tp, k, tr, h, g.minSl, g.minTrail);
  forEachCoord(g, emit);
  forEachMicro(
    g,
    (tp, k, tr, h, minSl, minTrail, slEval) => emit(tp, k, tr, h, minSl, minTrail, "mc", slEval),
    cost,
  );
  // Minimal Plus cells are supplied by its own optimizer and must use the same hold and floors as protectGrid.
  const plus = g.minimalPlus;
  if (plus && plus.enabled && plus.cells?.length)
    for (const c of plus.cells) for (const h of g.holdH) {
      const p: Protect = { tp: c.tp, sl: Math.max(slFloor, c.sl), trail: c.trail,
        hold: Math.max(2, Math.round((h * 60) / REF_TF)), tag: "mp",
        ...(c.trail > 0 ? { trailStep: g.trailStep ?? 1, trailFree: g.trailFree ?? false } : {}) };
      const key = `${p.tp}|${p.sl}|${p.trail}|${p.hold}|${p.maxHoldMin ?? ""}|${p.tag}`;
      if (!seen.has(key)) { seen.add(key); out.push(p); }
    }
  const lowRange = (lowRangeEnabled(g) ? lowRangeGridProtects(g.lowRange, cost, REF_TF, g.lowRange?.minSlDistancePct ?? .1, ownSlFloor(g.lowRange, cost) ?? slFloor) : []);
  if (g.priceDistances?.enabled) {
    const priced = applyPriceDistanceGrid(applyTrailingGapBasis([...out, ...lowRange], g.trailGapBasis), g, cost,
      g.completeProcessing ? Infinity : GRID_VARIANTS_MAX);
    return withSlCal(g.trailingOnly ? [...priced, ...trailingOnlyProtects(priced)] : priced,
      { "": g, mc: g.micro, mn: g.minimal, sh: g.short, gn: g.general, lg: g.long }, g.lowRange);
  }
  if (g.trailingOnly) out.push(...trailingOnlyProtects(out), ...trailingOnlyProtects(lowRange));
  out.push(...lowRange);
  return applyTrailingGapBasis(withSlCal(out, { "": g, mc: g.micro, mn: g.minimal, sh: g.short, gn: g.general, lg: g.long }, g.lowRange), g.trailGapBasis);
}

export function baseRangeProtects(
  g: {
    // (ranges whose ownBase is off, by default Short / General / Long, are judged at the default protect)
    holdH?: readonly number[];
    baseBest?: boolean;
    minSlEval?: number;
    minSl?: number;
    minTrail?: number;
    /** grid.baseTrailCells: also measure one trailed cell per range target (off = every Base cell at trail 0) */
    baseTrailCells?: boolean;
    priceDistances?: PriceDistanceGrid;
    /** grid.baseCells: every hold of the range, and with baseTrailCells every trail ratio at every stop */
    baseCells?: boolean;
    /** Independent no-TP trailing-only cells, distinct from capped-trailing Base sampling. */
    trailingOnly?: boolean;
    /** the grid's trailing step and trail-free switch: a Base trailed cell is the cell the grid builds */
    trailStep?: number;
    trailFree?: boolean;
    trailGapBasis?: "entry" | "peak";
    micro?: CoordRangeLike | false;
    minimal?: CoordRangeLike | false;
    short?: CoordRangeLike | false;
    general?: CoordRangeLike | false;
    long?: CoordRangeLike | false;
  },
  /** round-trip cost (settings.cost): Micro's net targets become price targets (tpNetOfCost) */
  cost?: number,
): Protect[] {
  if (g.priceDistances?.enabled) return completeBaseRangeProtects(g as CoreSettings["grid"], cost ?? RT_COST);
  const slFloor = g.minSlEval ?? minimumStopFraction(cost ?? RT_COST);
  const mid = <T,>(xs: readonly T[]) => xs[Math.floor((xs.length - 1) / 2)];
  const holdAll = Math.max(2, Math.round(((g.holdH?.[0] ?? 16) * 60) / REF_TF));
  const out: Protect[] = [];
  for (const [tag, r] of [
    ["mc", g.micro],
    ["mn", g.minimal],
    ["sh", g.short],
    ["gn", g.general],
    ["lg", g.long],
  ] as const) {
    if (!r || !r.tp?.length || !slRatiosOf(r).length) continue;
    // the range's MAXIMUM hold (maxHoldMin) is the hold Base judges it at, as the grid builds its cells: before, Base
    // measured Micro at 16 h while it traded 15 min (a Base PF of another config than the one that trades)
    const hold =
      r.maxHoldMin != null && r.maxHoldMin > 0
        ? Math.max(holdFloorBars(r), Math.round(r.maxHoldMin / REF_TF))
        : holdAll;
    // the range's own evaluation stop floor when it sets one (e.g. micro.minSlEval), else the global one
    // Micro's minSlNet: net floor + the round-trip cost, in place of minSl and minSlEval (as the grid)
    const net = tag === "mc" ? microSlFloor(r as { minSlNet?: number }, cost) : undefined;
    // rounded as the grid rounds the range's cells (protectGrid: 4 decimals, Micro 6): with stop steps of 0.25 a
    // target × stop has 5–6 decimals, and Base validated a 2.025 % stop the grid builds as 2.03 %
    const digits = tag === "mc" ? 6 : 4;
    const ownFloor = net ?? (r as { minSlEval?: number }).minSlEval ?? slFloor;
    const rangeFloor = ownSlFloor(r as { minSlDistancePct?: number }, cost);
    const floorR = tag === "mc" ? Math.max(rangeFloor ?? 0, ownFloor) : Math.max(rangeFloor ?? slFloor, ownFloor);
    // Match the actual grid: ordinary ranges inherit its optional floors, while Micro has its own fallbacks.
    const minSlR = net ?? r.minSl ?? (tag === "mc" ? 0.001 : (g.minSl ?? 0));
    const minTrailR = r.minTrail ?? (tag === "mc" ? 0.0005 : (g.minTrail ?? 0));
    // every-config Base (grid.baseBest, default on) judges each range on its own cells; ownBase false keeps a
    // range on the default protect
    const best = r.baseBest ?? g.baseBest ?? true;
    if (!(r.ownBase ?? RANGE_OWN_BASE[tag] ?? best)) continue;
    const ratios = (tp: number) => tag === "mc" ? microBaseSl(microStopRatios(r, tp)) : microBaseSl(slRatiosOf(r));
    if (best) {
      // every config of the range: each target × each stop (Micro: MICRO_BASE_SL, a spread of its 17 stops); no trail.
      // rangeBaseStats keeps the range's best cell
      // Micro's net targets after minNetOfCost (microNetTps), as the grid builds them: a target the tape stage drops
      // is never validated at Base
      for (const tp0 of [...new Set(tag === "mc" ? microNetTps(r, cost) : r.tp)].sort(
        (a, b) => a - b,
      )) {
        const tp = tag === "mc" ? microPriceTp(tp0, r, cost) : tp0;
        const ks = ratios(tp);
        // the Base cells are held to the same stop floor as the grid (EVAL_MIN_SL): a pair is never validated at a
        // stop no config may trade
        if (g.baseCells) {
          // cell level: the cells the grid builds (every hold; with baseTrailCells every trail ratio), each its own Base cell
          const holds = rangeHolds(r, g.holdH ?? [16], tp0).map(hours => ({
            hold: Math.max(holdFloorBars(r), Math.round((hours * 60) / REF_TF)),
            maxHoldMin: r.holdAuto ? Math.round(hours * 60) : r.maxHoldMin,
          }));
          const trs = g.baseTrailCells
            ? [...new Set(r.trailOfTp ?? [])].filter((x) => x > 0).sort((a, b) => a - b)
            : [];
          const step = g.trailStep ?? 1;
          const trailStop = tag === "mc" ? 0 : ((r as { trailSlOfTp?: number }).trailSlOfTp ?? 2);
          const seen = new Set<string>();
          const add = (p: Protect) => {
            const key = `${protectCellKey(p)}|${p.maxHoldMin ?? ""}`;
            if (!seen.has(key)) {
              seen.add(key);
              out.push(p);
            }
          };
          for (const { hold: h, maxHoldMin } of holds) {
            for (const k of ks)
              add({
                tp,
                sl: distanceAtFloor(tp * k, Math.max(floorR, minSlR), digits),
                trail: 0,
                hold: h,
                ...(maxHoldMin ? { maxHoldMin } : {}),
                tag,
              });
            for (const tr of trs)
              for (const k of ks)
                add({
                  tp,
                  sl: distanceAtFloor(tp * Math.max(k, trailStop), Math.max(floorR, minSlR), digits),
                  trail: trailAtFloor(tp * tr, minTrailR, step, digits),
                  hold: h,
                  ...(maxHoldMin ? { maxHoldMin } : {}),
                  tag,
                  trailStep: step,
                  trailFree: g.trailFree ?? false,
                });
          }
          continue;
        }
        for (const k of ks)
          out.push({
            tp,
            sl: distanceAtFloor(tp * k, Math.max(floorR, minSlR), digits),
            trail: 0,
            hold,
            ...(r.maxHoldMin ? { maxHoldMin: r.maxHoldMin } : {}),
            tag,
          });
        // grid.baseTrailCells: one trailed cell per target as well (the middle non-zero trail ratio at the middle
        // stop). Base measured every cell at trail 0, so a target whose edge needs a trailing stop never passed and
        // its trailing configs were never built — with grid.baseTargets on, the whole target was dropped.
        if (g.baseTrailCells && r.trailOfTp?.length) {
          const trs = [...new Set(r.trailOfTp)].filter((x) => x > 0).sort((a, b) => a - b);
          const tr = mid(trs);
          if (tr !== undefined && tr > 0) {
            // the trailed cell exactly as the grid builds it (protectGrid / forEachCoord): the stop at least the
            // range's trailing stop (trailSlOfTp, default 2×; Micro keeps its stated ratio), the trail floor on the
            // trailing distance (minTrail ÷ trailStep), the grid's trailStep and trailFree. Measured without them,
            // Base validated a trailing cell no config trades (a tighter stop, the target still taken once armed)
            const k0 = mid([...new Set(ks)].sort((a, b) => a - b));
            const k =
              tag === "mc" ? k0 : Math.max(k0, (r as { trailSlOfTp?: number }).trailSlOfTp ?? 2);
            const step = g.trailStep ?? 1;
            out.push({
              tp,
              sl: distanceAtFloor(tp * k, Math.max(floorR, minSlR), digits),
              trail: trailAtFloor(tp * tr, minTrailR, step, digits),
              hold,
              ...(r.maxHoldMin ? { maxHoldMin: r.maxHoldMin } : {}),
              tag,
              trailStep: step,
              trailFree: g.trailFree ?? false,
            });
          }
        }
      }
      continue;
    }
    const tp0 = mid([...(tag === "mc" ? microNetTps(r, cost) : r.tp)].sort((a, b) => a - b));
    if (tp0 === undefined) continue;
    const tp = tag === "mc" ? microPriceTp(tp0, r, cost) : tp0;
    const k = mid(ratios(tp));
    out.push({
      tp,
      sl: distanceAtFloor(tp * k, Math.max(floorR, minSlR), digits),
      trail: 0,
      hold,
      ...(r.maxHoldMin ? { maxHoldMin: r.maxHoldMin } : {}),
      tag,
    });
  }
  const capped: Protect[] = [];
  const cappedKeys = new Set<string>();
  for (const p of out) {
    const cell = p.tag === "mc" ? capMicroStop(p, g.micro) : p;
    if (!cell) continue;
    const key = `${protectCellKey(cell)}|${cell.maxHoldMin ?? ""}`;
    if (!cappedKeys.has(key)) { cappedKeys.add(key); capped.push(cell); }
  }
  if (g.baseCells && g.trailingOnly) {
    // Trailing-only is an independent strategy, even when capped-trailing Base sampling is off.
    // Construct the exact executable siblings, and retain only ranges whose own Base is enabled above.
    const tags = new Set(capped.map((p) => p.tag).filter(Boolean));
    const fullRange = (r: CoordRangeLike | false | undefined) =>
      r ? { ...r, trailOfTp: r.trailOfTp ?? [] } : false;
    const complete = completeBaseRangeProtects({
      tp: [], slOfTp: [], trailOfTp: [], minSl: g.minSl ?? 0, minTrail: g.minTrail ?? 0,
      minSlEval: g.minSlEval, holdH: g.holdH ?? [16], trailStep: g.trailStep, trailFree: g.trailFree,
      micro: fullRange(g.micro), minimal: fullRange(g.minimal), short: fullRange(g.short),
      general: fullRange(g.general), long: fullRange(g.long), trailingOnly: true,
    }, cost ?? RT_COST);
    const trailingOnly = complete.filter((p) => p.trailOnly && p.tag && tags.has(p.tag));
    // Keep these as Base cells too. Previously the helper appended them to `out` after the normal cells had been
    // copied to `capped`, then returned only `capped`; trailing-only candidates were therefore traded but never
    // measured at Base.
    for (const p of trailingOnly) {
      const key = `${protectCellKey(p)}|${p.maxHoldMin ?? ""}`;
      if (!cappedKeys.has(key)) { cappedKeys.add(key); capped.push(p); }
    }
  }
  return applyTrailingGapBasis(withSlCal(capped, { mc: g.micro, mn: g.minimal, sh: g.short, gn: g.general, lg: g.long }), g.trailGapBasis);
}
type CoordRangeLike = {
  slAuto?: import("../sl-ratios.ts").AutoSlRatios;
  maxHoldMin?: number;
  holdAuto?: boolean;
  holdCandidatesMin?: readonly number[];
  /** Override Auto candidates for one configured 0.1% TP step, before Micro cost. */
  holdsByStep?: Record<string, readonly number[]>;
  tp: readonly number[];
  slOfTp: readonly number[];
  trailOfTp?: readonly number[];
  minSl?: number;
  minTrail?: number;
  minNetOfCost?: number;
  minSlEval?: number;
  ownBase?: boolean;
  tpNetOfCost?: boolean;
  minSlNet?: number;
  baseBest?: boolean;
  slSteps?: readonly number[] | false;
  maxSlRatio?: number;
};
/**
 * The stops (× target) Micro's Base tries at every target: its whole default ladder, MICRO_SL (0.2–1.2 step 0.1).
 * Every ratio here is one MICRO_SL actually offers: a Base cell at a ratio no Micro config can
 * trade would validate targets on a stop that never reaches the tape stage.
 */
export const MICRO_BASE_SL: readonly number[] = MICRO_SL;

/**
 * Micro's Base stop ratios from its configured ladder (audit 13 Oct, C15: the fixed MICRO_BASE_SL validated stops a
 * shorter ladder never builds): MICRO_BASE_SL when the ladder holds all of it (the default MICRO_SL), the whole ladder
 * when it has five ratios or fewer, else five spread over it, its smallest and largest included.
 */
export function microBaseSl(ladder: readonly number[]): number[] {
  return [...new Set(ladder)].sort((a, b) => a - b);
}

/**
 * Whether a pair passes Base: at the default protect (the wide grid), or at any range's representative cell against
 * that range's own minimum PF. Returns the passing range tags ("" = the default / wide grid).
 */
export function basePassTags(
  r: Pick<ComboRun, "full" | "ranges"> & Partial<Pick<ComboRun, "ind">>,
  g: { minPf: number; minTrades: number; maxDdr?: number; rangeMinPf?: Gates["rangeMinPf"]; baseLastN?: number; baseRangeLastN?: Gates["baseRangeLastN"];
    lastNFloor?: number; lossPrior?: boolean; stepPf?: Gates["stepPf"] },
  /** every range tag of the grid; one without its own Base cell passes with the default protect */
  allTags: readonly string[] = [],
): string[] {
  if (r.ind && isLowRangeInd(laneOf(r.ind).base)) {
    return ["sh","lr"].filter(tag=>{
      const own=r.ranges?.[tag];
      return !!own&&baseSlPolicyKnown(g,own,r.ind)&&passesBase(own,{...g,baseLastN:baseLastNForRange(g,tag),
        minPf:baseMinPfOf(g,tag,r.ind,own.stepPct,own.slRatio)});
    });
  }
  const out: string[] = [];
  const own = new Set(Object.keys(r.ranges ?? {}));
  if (baseSlPolicyKnown(g, r.full, r.ind) && passesBase(r.full, { ...g, minPf: minPfOf(g, "", r.ind, r.full.stepPct, r.full.slRatio) })) {
    out.push("");
    // a range without its own Base cell is judged on the default cell, but against its own range minimum
    for (const t of allTags)
      if (t && !own.has(t) && passesBase(r.full, { ...g, minPf: minPfOf(g, t, r.ind, r.full.stepPct, r.full.slRatio) }))
        out.push(t);
  }
  for (const [tag, st] of Object.entries(r.ranges ?? {}))
    if (baseSlPolicyKnown(g, st, r.ind) && passesBase(st, { ...g, baseLastN: baseLastNForRange(g, tag), minPf: baseMinPfOf(g, tag, r.ind, st.stepPct, st.slRatio) })) out.push(tag);
  return out;
}

/**
 * The gates Base computes a pair's sets on: `baseSetsMinPf` replaces the fallback / Wide floor, while each tagged
 * range retains its configured rangeMinPf. This widens only the untagged prefilter; it never weakens a range gate.
 */
/** The Base pass of one range cell, exactly as basePassTags judges it (the sets gates, the range's own minimum). */
export function rangeCellPass(
  gates: Gates,
  ind?: string,
): (tag: string, st: RangeBaseStat) => boolean {
  const g = baseSetsGates(gates);
  const indexed = g.baseContext?.blocks.length ? {
    keys: new Set(g.baseContext.blocks.map(blockPolicyKey)), windows: new WeakMap<number[], IndexedBaseWindow>(),
  } : undefined;
  return (tag, st) => {
    if (!baseSlPolicyKnown(g, st, ind)) return false;
    if (st.baseContextBlock && st.baseLast?.n !== blockRequired(st.baseContextBlock)) return false;
    const resolved = { ...g, baseLastN: baseLastNForRange(g, tag),
      minPf: baseMinPfOf(g, tag, ind, st.stepPct, st.slRatio) };
    return indexed && resolved.positionWindows ? basePositionMiss(st, resolved, indexed).length === 0 : passesBase(st, resolved);
  };
}

/** Legacy cached proofs cannot silently waive a configured SL-specific policy. */
function baseSlPolicyKnown(g: Pick<Gates, "stepPf">, st: object, ind?: string): boolean {
  if (ind?.startsWith("sig-") || !g.stepPf?.enabled || !Object.keys(g.stepPf.bySlRatio ?? {}).length) return true;
  const proof = st as Partial<RangeBaseStat>;
  return proof.slRatioKnown === true || (Number.isFinite(proof.slRatio) && proof.slRatio! > 0);
}

export function baseSetsGates<G extends Gates>(g: G): G {
  return g.baseSetsMinPf === undefined ? g : { ...g, minPf: g.baseSetsMinPf };
}

/**
 * Every engine pair of a compute's Base (the session dump's basePairs): its statistic at the default protect, whether
 * it passed (any range) and its admitted ranges (`tags`, "" = Wide). Callers supply the qualified range map before
 * optional diagnostic construction; an explicit empty map entry retained for held exits is not a pass.
 * A range's survivors are counted by these tags: a Micro indication that passed only on its Minimal cells builds and
 * trades Minimal, and counted by `passed` alone it read as a Micro survivor.
 */
export function basePairRows(
  s1: ReadonlyArray<Pick<ComboRun, "bot" | "ind" | "full"> & Partial<Pick<ComboRun, "ranges" | "ruleTps">>>,
  pairTags: Readonly<Record<string, readonly string[]>>,
  /** grid.baseTargets (default on): the tape stage builds only the Base-passed targets, so the rules list theirs */
  targets = true,
): Array<{
  pair: string;
  n: number;
  pf: number | null;
  net: number;
  passed: boolean;
  tags: string[];
  rules?: BaseRuleTags[];
}> {
  const out: Array<{
    pair: string;
    n: number;
    pf: number | null;
    net: number;
    passed: boolean;
    tags: string[];
    rules?: BaseRuleTags[];
  }> = [];
  for (const r of s1) {
    if (isSignalInd(r.ind) && r.bot !== "exit") continue;
    const pair = `${r.bot}|${r.ind}`;
    const tags = pairTags[pair];
    const row: (typeof out)[number] = {
      pair,
      n: r.full?.n ?? 0,
      pf: (r.full?.n ?? 0) > 0 ? (r.full?.pf ?? null) : null,
      net: r.full?.net ?? 0,
      passed: (tags?.length ?? 0) > 0,
      tags: [...(tags ?? [])],
    };
    // Gates.baseWindows.report: per rule, the ranges (and targets) of this passing pair that pass it too
    if (tags && r.full?.bw?.report) row.rules = baseRuleTags(r, tags, targets);
    out.push(row);
  }
  return out;
}

/**
 * One report rule's readout for a pair: each of its built ranges ("" = Wide) that passes the rule, with the targets it
 * keeps (null = every target the range builds: the default cell carries no target, a range judged at it neither).
 */
export type BaseRuleTags = Record<string, number[] | null>;

/**
 * Per report rule (Gates.baseWindows.report, in order), the ranges of a Base-passed pair that also pass the rule: a range
 * with its own Base cells by the targets whose cells pass Base and the rule (ruleTps ⊆ rangeTps), a range judged at the
 * default cell (and Wide) by the default cell's verdict. What the tape stage would build with the rule as the gate.
 */
export function baseRuleTags(
  r: Pick<ComboRun, "full"> & Partial<Pick<ComboRun, "ranges" | "ruleTps">>,
  tags: readonly string[],
  targets = true,
): BaseRuleTags[] {
  const rep = r.full.bw?.report ?? [];
  return rep.map((fullOk, k) => {
    const o: BaseRuleTags = {};
    for (const t of tags) {
      if (!t || !r.ranges?.[t]) {
        if (fullOk) o[t] = null;
        continue;
      }
      const tps = r.ruleTps?.[k]?.[t];
      if (tps?.length) o[t] = targets ? [...tps] : null;
    }
    return o;
  });
}

/** Per range: the config sets (pairs) Base evaluated and passed against that range's own minimum PF. */
/** Mean of the finite PFs (a set with no loss, PF ∞, is left out of the mean); null without any. */
export function meanPf(xs: readonly number[]): number | null {
  const v = xs.filter(Number.isFinite);
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
}

/**
 * A set's gross profit and gross loss from its PF and net (net = gp − gl, PF = gp / gl): a set with no loss (PF ∞) is
 * all profit; PF exactly 1 (net 0) carries no gross split and gives null.
 */
export function grossOf(pf: number, net: number): { gp: number; gl: number } | null {
  if (pf === Infinity) return net > 0 ? { gp: net, gl: 0 } : null;
  if (!Number.isFinite(pf) || !Number.isFinite(net) || pf < 0 || Math.abs(pf - 1) < 1e-12)
    return null;
  const gl = net / (pf - 1);
  return gl >= 0 ? { gp: pf * gl, gl } : null;
}

/**
 * The PF of a group of sets taken together (Σ gross profit ÷ Σ gross loss over their closes) with its sums — what a
 * stage's validated sets earned as one book, not the mean of their ratios (a few sets with one loss each made the
 * mean read 8–18). Null PF without a loss among them.
 */
/**
 * A set's gross profit / loss for pooling. Exact gross sums take precedence over the stored ratio, including a
 * break-even set (PF 1, net 0): its equal profit and loss still belong in the pooled denominator. Keep these sums
 * in their input units; all members of a pool must use the same units. Reconstruct from PF / net only for older
 * records without both sums. A known zero gross loss is all profit, rather than the PF_NO_LOSS sentinel's phantom loss.
 */
export function grossOfStat(st: {
  pf: number;
  net: number;
  gp?: number;
  gl?: number;
}): { gp: number; gl: number } | null {
  if (st.gp !== undefined && st.gl !== undefined) {
    if (!Number.isFinite(st.gp) || !Number.isFinite(st.gl) || st.gp < 0 || st.gl < 0) return null;
    return st.gp > 0 || st.gl > 0 ? { gp: st.gp, gl: st.gl } : null;
  }
  if (st.gl === 0) return Number.isFinite(st.net) && st.net > 0 ? { gp: st.net, gl: 0 } : null;
  return grossOf(st.pf, st.net);
}

export function pooledPf(sets: Iterable<{ pf: number; net: number; gp?: number; gl?: number }>): {
  pf: number | null;
  gp: number;
  gl: number;
} {
  let gp = 0;
  let gl = 0;
  for (const st of sets) {
    const g = grossOfStat(st);
    if (!g) continue;
    gp += g.gp;
    gl += g.gl;
  }
  const pf = profitFactorRatio(gp, gl);
  return { pf: gl > 0 && Number.isFinite(pf) ? pf : null, gp, gl };
}

export interface BaseRangeCount {
  /** "" = the default / wide grid */
  tag: string;
  evaluated: number;
  passed: number;
  /** the minimum PF the range is held to */
  minPf: number;
  /** Median measured PF among evaluated nonempty sets / passed sets (null without any measured PF). */
  pfMedian: number | null;
  pfPassedMedian: number | null;
  /** mean PF of the passed sets (null without any): the validated average, read against `minPf` */
  pfPassedMean?: number | null;
  /** the passed sets' PF taken together (pooledPf) and its gross sums (so runs and windows add up) */
  pfPassedPooled?: number | null;
  passedGp?: number;
  passedGl?: number;
  /**
   * How many of the `evaluated` pairs were judged at THIS range's own Base cell. The rest were judged at the
   * default protect, so their PF figures are the default protect's — the same numbers the Wide row carries. A row
   * with `ownCells: 0` is therefore a copy of the Wide row and must be read, and reported, as "judged at the
   * default cell", never as a measurement of the range's own distances. Before this, a range that builds no cell of
   * its own (minimal-plus with an empty `cells`, or any range with `ownBase: false`) printed Wide's counts under its
   * own name — byte-identical figures for a range that traded nothing.
   */
  ownCells: number;
}

const BASE_DIAGNOSTIC_BATCH = 128;
type BaseReportingGates = { stepPf?: Gates["stepPf"]; minPf: number; minTrades: number; maxDdr?: number; rangeMinPf?: Gates["rangeMinPf"];
  baseLastN?: number; baseRangeLastN?: Gates["baseRangeLastN"]; lastNFloor?: number; lossPrior?: boolean;
  baseWindows?: Gates["baseWindows"]; positionWindows?: Gates["positionWindows"] };

/** Keep the synchronous public helpers available to reports and other non-interactive callers. */
function finishBaseDiagnostics<R>(work: Generator<number, R>): R {
  for (;;) {
    const next = work.next();
    if (next.done) return next.value;
  }
}

/**
 * Base result per range type: each engine pair is judged at the default protect (Wide) and at every range's
 * representative cell (its own, else the default) against that range's own minimum, exactly as basePassTags.
 * A range counts only the pairs it builds sets for (`eligible`: the range is on, the lane is not faster than the
 * range's shortest lane, Micro only with the Micro indications and they only in Micro); a range that is off
 * evaluates nothing.
 */
export function baseRangeCounts(
  runs: readonly Pick<ComboRun, "full" | "ranges" | "ind">[],
  g: BaseReportingGates,
  allTags: readonly string[],
  eligible: (ind: string, tag: string) => boolean = () => true,
): BaseRangeCount[] {
  return finishBaseDiagnostics(baseRangeCountsGen(runs, g, allTags, eligible));
}

/** Incremental form for the runtime, with the same rows and arithmetic as the synchronous helper. */
export function* baseRangeCountsGen(
  runs: readonly Pick<ComboRun, "full" | "ranges" | "ind">[],
  g: BaseReportingGates,
  allTags: readonly string[],
  eligible: (ind: string, tag: string) => boolean = () => true,
  exactPrice: (ind: string, tag: string) => boolean = () => false,
): Generator<number, BaseRangeCount[]> {
  const median = (xs: number[]) => {
    const v = xs.filter(Number.isFinite).sort((a, b) => a - b);
    return v.length ? v[v.length >> 1] : null;
  };
  const rows: BaseRangeCount[] = [];
  let processed = 0;
  for (const tag of ["", ...allTags]) {
    const pf: number[] = [];
    const pfOk: number[] = [];
    const stOk: Array<{ pf: number; net: number }> = [];
    const minPf = tag ? baseMinPfOf(g, tag) : g.minPf;
    let appliedMin = Infinity;
    let evaluated = 0;
    let ownCells = 0;
    for (const r of runs) {
      if (processed > 0 && processed % BASE_DIAGNOSTIC_BATCH === 0) yield processed;
      processed++;
      if (!eligible(r.ind, tag)) continue;
      evaluated++;
      const exact = exactPrice(r.ind, tag);
      const own = tag || exact ? r.ranges?.[tag] : undefined;
      if (exact && !own) continue;
      // no own cell: the pair is judged at the default protect, so these are the DEFAULT protect's figures, not the
      // range's. ownCells records how many rows carry the range's own distances, so a report can say which it is.
      if (own || !tag) ownCells++;
      const st = own ?? r.full;
      const ownGates = own ? { ...g, baseLastN: baseLastNForRange(g, tag) } : g;
      // EMPTY_STATS carries pf: 0 for gate arithmetic, but an empty close sample has no measured PF.
      if (st.n > 0) pf.push(st.pf);
      const ownMin = baseMinPfOf(g, tag, r.ind, st.stepPct, st.slRatio);
      appliedMin = Math.min(appliedMin, ownMin);
      const ok = baseSlPolicyKnown(g, st, r.ind) && (own
        ? passesBase(own, { ...ownGates, minPf: ownMin })
        : passesBase(r.full, { ...g, minPf: minPfOf(g, "", r.ind, r.full.stepPct, r.full.slRatio) }) &&
          (!tag || passesBase(r.full, { ...g, minPf: ownMin })));
      if (ok) {
        pfOk.push(st.pf);
        stOk.push(st);
      }
    }
    const pooled = pooledPf(stOk);
    rows.push({
      tag,
      evaluated,
      passed: pfOk.length,
      minPf: Number.isFinite(appliedMin) ? appliedMin : minPf,
      pfMedian: median(pf),
      pfPassedMedian: median(pfOk),
      pfPassedMean: meanPf(pfOk),
      pfPassedPooled: pooled.pf,
      passedGp: pooled.gp,
      passedGl: pooled.gl,
      ownCells,
    });
  }
  return rows;
}

export interface BaseGateRow {
  /** the gate this row varies, in words */
  change: string;
  minPf: number;
  minTrades: number;
  maxDdr: number;
  /** pairs passing Base at the default protect (no range tag) */
  passed: number;
  /** pairs passing in at least one range (the tape stage's real input) */
  passedAnyRange: number;
  /** the share of the evaluated pairs that passed in at least one range */
  share: number;
  /** median PF of the pairs that passed at the default protect */
  pfPassedMedian: number | null;
}

/**
 * Base-gate sensitivity, from Base results already computed: how many pairs would pass under each variation of the
 * gate (PF, minimum closes, DDR). No recompute — it re-reads the same ComboRun stats, so a report can answer "what
 * would let more sets through at Base, and at what median PF" without another run.
 */
export function baseGateSensitivity(
  runs: readonly Pick<ComboRun, "full" | "ranges" | "ind">[],
  g: BaseReportingGates,
  allTags: readonly string[],
  variants: ReadonlyArray<{
    change: string;
    minPf?: number;
    minTrades?: number;
    maxDdr?: number;
  }> = [],
  eligible: (ind: string, tag: string) => boolean = () => true,
): BaseGateRow[] {
  return finishBaseDiagnostics(baseGateSensitivityGen(runs, g, allTags, variants, eligible));
}

export function* baseGateSensitivityGen(
  runs: readonly Pick<ComboRun, "full" | "ranges" | "ind">[],
  g: BaseReportingGates,
  allTags: readonly string[],
  variants: ReadonlyArray<{
    change: string;
    minPf?: number;
    minTrades?: number;
    maxDdr?: number;
  }> = [],
  eligible: (ind: string, tag: string) => boolean = () => true,
  exactPrice: (ind: string, tag: string) => boolean = () => false,
): Generator<number, BaseGateRow[]> {
  const median = (xs: number[]) => {
    const v = xs.filter(Number.isFinite).sort((a, b) => a - b);
    return v.length ? v[v.length >> 1] : null;
  };
  const rows: BaseGateRow[] = [];
  const all = [{ change: "as run" }, ...variants];
  let processed = 0;
  for (const v of all) {
    const gg = {
      ...g,
      minPf: v.minPf ?? g.minPf,
      minTrades: v.minTrades ?? g.minTrades,
      maxDdr: v.maxDdr ?? g.maxDdr,
    };
    let passed = 0;
    let anyRange = 0;
    let evaluated = 0;
    const pf: number[] = [];
    for (const r of runs) {
      if (processed > 0 && processed % BASE_DIAGNOSTIC_BATCH === 0) yield processed;
      processed++;
      evaluated++;
      const atDefault = baseSlPolicyKnown(gg, r.full, r.ind) && passesBase(r.full, { ...gg, minPf: minPfOf(gg, "", r.ind, r.full.stepPct, r.full.slRatio) });
      if (atDefault) {
        passed++;
        pf.push(r.full.pf);
      }
      const inAny =
        (atDefault &&
          allTags.some(
            (t) =>
              !exactPrice(r.ind, t) && (!t ||
              (eligible(r.ind, t) && passesBase(r.full, { ...gg, minPf: baseMinPfOf(gg, t, r.ind, r.full.stepPct, r.full.slRatio) }))),
          )) ||
        Object.entries(r.ranges ?? {}).some(
          ([t, st]) =>
            eligible(r.ind, t) && baseSlPolicyKnown(gg, st, r.ind) && passesBase(st, { ...gg, baseLastN: baseLastNForRange(gg, t), minPf: baseMinPfOf(gg, t, r.ind, st.stepPct, st.slRatio) }),
        );
      if (inAny) anyRange++;
    }
    rows.push({
      change: v.change,
      minPf: gg.minPf,
      minTrades: gg.minTrades,
      maxDdr: gg.maxDdr ?? 0,
      passed,
      passedAnyRange: anyRange,
      share: evaluated ? anyRange / evaluated : 0,
      pfPassedMedian: median(pf),
    });
  }
  return rows;
}

/** "windows": the two-window gate (Gates.baseWindows.gate), counted only while it is set */
export type BaseGate = "closes" | "net" | "pf" | "ddr" | "windows" | "lastN";
type BaseGateCounts = Record<Exclude<BaseGate, "windows" | "lastN">, number> & { windows?: number; lastN?: number };
export interface BaseWhyRow {
  tag: string;
  evaluated: number;
  passed: number;
  /** the first gate each failing pair misses, in the order closes → net → PF → drawdown ratio → windows → Last-N */
  first: BaseGateCounts;
  /** pairs that miss exactly this one gate: removing it alone admits them */
  only: BaseGateCounts;
  /** median PF at the range's cell of the pairs that miss only the drawdown ratio */
  onlyDdrPfMedian: number | null;
}

/**
 * Why pairs fail Base, per range: each eligible pair at the range's own cell (else the default protect) against
 * the range's own minimum PF, the gates of passesBase checked one by one. No recompute — the same ComboRun stats.
 */
export function baseRangeWhy(
  runs: readonly Pick<ComboRun, "full" | "ranges" | "ind">[],
  g: BaseReportingGates,
  allTags: readonly string[],
  eligible: (ind: string, tag: string) => boolean = () => true,
): BaseWhyRow[] {
  return finishBaseDiagnostics(baseRangeWhyGen(runs, g, allTags, eligible));
}

export function* baseRangeWhyGen(
  runs: readonly Pick<ComboRun, "full" | "ranges" | "ind">[],
  g: BaseReportingGates,
  allTags: readonly string[],
  eligible: (ind: string, tag: string) => boolean = () => true,
  exactPrice: (ind: string, tag: string) => boolean = () => false,
): Generator<number, BaseWhyRow[]> {
  // the two-window gate is a reason of its own only while it is set (the rows are unchanged otherwise)
  const win = !g.positionWindows && !!g.baseWindows?.gate;
  const zero = (): BaseGateCounts => ({
    closes: 0,
    net: 0,
    pf: 0,
    ddr: 0,
    ...(win ? { windows: 0 } : {}),
    ...(g.positionWindows || (g.baseLastN ?? 0) > 0 ? { lastN: 0 } : {}),
  });
  const rows: BaseWhyRow[] = [];
  let processed = 0;
  for (const tag of ["", ...allTags]) {
    const row: BaseWhyRow = {
      tag,
      evaluated: 0,
      passed: 0,
      first: zero(),
      only: zero(),
      onlyDdrPfMedian: null,
    };
    const ddrPf: number[] = [];
    for (const r of runs) {
      if (processed > 0 && processed % BASE_DIAGNOSTIC_BATCH === 0) yield processed;
      processed++;
      if (!eligible(r.ind, tag)) continue;
      row.evaluated++;
      const exact = exactPrice(r.ind, tag);
      const own = tag || exact ? r.ranges?.[tag] : undefined;
      if (exact && !own) {
        row.first.closes++;
        continue;
      }
      const st = own ?? r.full;
      const ownGates = own ? { ...g, baseLastN: baseLastNForRange(g, tag) } : g;
      // no own cell: judged at the default protect against both minimums (as baseRangeCounts)
      const minPf = baseMinPfOf(g, tag, r.ind, st.stepPct, st.slRatio);
      const need =
        own || !tag
          ? minPf
          : Math.max(minPfOf(g, "", r.ind, r.full.stepPct, r.full.slRatio), minPf);
      // the gates exactly as passesBase reads them
      const miss: BaseGate[] = [];
      if (g.positionWindows) {
        miss.push(...basePositionMiss(st, { ...ownGates, minPf: need }));
        if (!baseSlPolicyKnown(g, st, r.ind) && !miss.includes("pf")) miss.push("pf");
      } else {
        if (!(Number.isSafeInteger(st.n) && st.n >= g.minTrades)) miss.push("closes");
        if (!(Number.isFinite(st.net) && (st.net > 0 || need < 1))) miss.push("net");
        if (!baseSlPolicyKnown(g, st, r.ind) || !(Number.isFinite(st.pf) && st.pf >= need))
          miss.push("pf");
        if (
          (st.mdd !== undefined && !(Number.isFinite(st.mdd) && st.mdd >= 0)) ||
          ddrFails(st.mdd, st.net, g.maxDdr)
        )
          miss.push("ddr");
        if (win && st.bw?.gate === false) miss.push("windows");
        if (!passesBaseLastN(st.n, st.baseLast, { ...ownGates, minPf: need })) miss.push("lastN");
      }
      if (!miss.length) {
        row.passed++;
        continue;
      }
      row.first[miss[0]] = (row.first[miss[0]] ?? 0) + 1;
      if (miss.length === 1) {
        row.only[miss[0]] = (row.only[miss[0]] ?? 0) + 1;
        if (miss[0] === "ddr" && Number.isFinite(st.pf)) ddrPf.push(st.pf);
      }
    }
    ddrPf.sort((a, b) => a - b);
    row.onlyDdrPfMedian = ddrPf.length ? ddrPf[ddrPf.length >> 1] : null;
    rows.push(row);
  }
  return rows;
}

/** The Base-gate variations a report sweeps by default: each gate on its own, then the pair that matters most. */
export const BASE_GATE_VARIANTS: ReadonlyArray<{
  change: string;
  minPf?: number;
  minTrades?: number;
  maxDdr?: number;
}> = [
  { change: "PF ≥ 1.00", minPf: 1 },
  { change: "PF ≥ 1.05", minPf: 1.05 },
  { change: "PF ≥ 1.20", minPf: 1.2 },
  { change: "closes ≥ 6", minTrades: 6 },
  { change: "closes ≥ 20", minTrades: 20 },
  { change: "closes ≥ 30", minTrades: 30 },
  { change: "DDR off", maxDdr: 0 },
  { change: "DDR ≤ 2", maxDdr: 2 },
  { change: "DDR ≤ 0.5", maxDdr: 0.5 },
  { change: "PF ≥ 1.00 · DDR off", minPf: 1, maxDdr: 0 },
  { change: "PF ≥ 1.00 · DDR off · closes ≥ 6", minPf: 1, maxDdr: 0, minTrades: 6 },
];

/**
 * Whether a range builds sets for a pair's indication (the tape builder's own rules): the range is on, its lane is not
 * faster than the range's shortest lane, and with Micro on its own indications Micro takes exactly those.
 */
/**
 * The range tags a Base-passed pair builds config sets in: its passed cells (basePassTags, at the sets gates) that its
 * indication applies to. A Micro indication that passes only at the default cell has none — it takes its own cells only.
 * The runtime's passed-pair filter and the session report's pass count both read this (they had diverged: the report
 * counted the default-cell pass, so an indication showed "passed" with no sets).
 */
export function setsPassTags(
  r: Pick<ComboRun, "bot" | "ind" | "full" | "ranges">,
  setsGates: {
    minPf: number;
    minTrades: number;
    maxDdr?: number;
    rangeMinPf?: Gates["rangeMinPf"];
  },
  applies: Parameters<typeof rangeAppliesTo>[2],
  allTags: readonly string[],
): string[] {
  return basePassTags(r, setsGates, allTags).filter((t) => rangeAppliesTo(r.ind, t, applies));
}

export function rangeAppliesTo(
  ind: string,
  tag: string,
  o: {
    enabled: (tag: string) => boolean;
    minTf?: Partial<Record<string, number>>;
    microOwnInds?: MicroIndRule;
    /** the timeframe of a plain (lane-less) indication: the base bars' */
    baseTf?: number;
  },
): boolean {
  if (!o.enabled(tag)) return false;
  const bound = continuationRange(laneOf(ind).base);
  if (bound && tag !== bound) return false;
  const lowRange = isLowRangeInd(laneOf(ind).base);
  if (lowRange && tag !== "sh" && tag !== "lr" || !lowRange && tag === "lr") return false;
  if (!microIndFits(o.microOwnInds, tag, isMicroInd(laneOf(ind).base), isMicroFamilyInd(ind)))
    return false;
  const tf = laneOf(ind).tf ?? o.baseTf ?? 1;
  // Wide ("" ) reads its own "wide" entry (grid.wideMinTf)
  return !(tf < (o.minTf?.[tag || "wide"] ?? 0));
}

/**
 * The ranges a Base-passed pair builds sets in: the ones it passed (`grid.baseRanges`, default on), or with
 * baseRanges off every range its indication applies to — "" (Wide) first, then `tags` in order. A pair that passed
 * nothing builds nothing either way.
 */
export function pairBuildTags(
  ind: string,
  passed: readonly string[],
  tags: readonly string[],
  applies: Parameters<typeof rangeAppliesTo>[2],
  rangesOn: boolean,
): string[] {
  if (rangesOn || !passed.length) return [...passed];
  return ["", ...tags].filter((t) => rangeAppliesTo(ind, t, applies));
}

/**
 * The last `n` settled closes of one reference cell (the widest stop of a TP step, no trailing): each close's net return and
 * its maximum adverse excursion. Mirrors cellStats' entry, lane and execution rules, but keeps the trades (the Base sink
 * keeps only returns); one run per TP step and hold.
 */
function referenceSamples(
  u: Universe,
  bot: BotType,
  ind: string,
  ref: Protect,
  cost: number,
  tactics: Tactics | null | undefined,
  n: number,
): { samples: SlSample[]; tp: number } | null {
  const cooldown = bot === "exit" ? 0 : tacticCooldown(tactics);
  const p = laneProtect({ ...ref, trail: 0, slCal: undefined }, ind, cost);
  if (p.hold < 1 && !(p.maxHoldMin !== undefined && hasMinutePrices(u))) return null;
  const id = configId(bot, ind, p);
  const series = seriesOf(u, ind);
  if (!series.length) return null;
  const closes: Array<{ exitT: number; entryT: number; r: number; mae: number }> = [];
  for (const s of series) {
    const rawSignal = entrySignal(bot, ind, u.caches[s], tactics);
    if (!rawSignal) return null;
    const sig = evaluationSignal(u, u.bars[s], rawSignal);
    for (const sg of splitSides(sig)) {
      const view = cappedExecution(u, s, sg, p, cooldown);
      if (view.protect.hold < 1 || nextEntryIndex(view.signal)[0] + 1 >= view.bars.n) continue;
      const res = simulate(id, view.bars, view.signal, view.protect, { cost, cooldown: view.cooldown });
      for (const t of res.trades)
        if (t.exitT < u.nowT) closes.push({ exitT: t.exitT, entryT: t.entryT, r: t.r, mae: t.mae });
    }
  }
  closes.sort((a, b) => a.exitT - b.exitT || a.entryT - b.entryT);
  return { samples: (n > 0 ? closes.slice(-n) : closes).map((c) => ({ r: c.r, mae: c.mae })), tp: p.tp };
}

const baseCalibrationKey = (p: Protect) =>
  `${p.lowRangeOnly ? "L" : ""}${p.tag ?? ""}|${p.tp}|${p.hold}|${p.maxHoldMin ?? ""}`;

function buildBaseCalibrationPlan(protects: readonly Protect[]) {
  const calWidest = new Map<string, Protect>();
  const calRatios = new Map<string, number[]>();
  for (const p of protects) {
    if (!p.slCal || !(p.tp > 0) || p.trailOnly || p.atr) continue;
    const ratio = protectSlRatio(p);
    if (ratio === undefined) continue;
    const gk = baseCalibrationKey(p);
    const xs = calRatios.get(gk);
    if (xs) xs.push(ratio); else calRatios.set(gk, [ratio]);
    const w = calWidest.get(gk);
    if (!w || p.sl > w.sl || (p.sl === w.sl && p.trail < w.trail)) calWidest.set(gk, p);
  }
  for (const [key, ratios] of calRatios)
    if (ratios.every(ratio => ratio === ratios[0])) calRatios.delete(key);
  return { calWidest, calRatios };
}

/** Range stats of a pair at each representative cell (a lane faster than a range's shortest lane skips it). */
function baseProtectEligible(
  p: Protect, tf: number, micro: boolean, lowRange: boolean, microFamily: boolean,
  minTf: Partial<Record<string, number>> | undefined, microRule: MicroIndRule,
): boolean {
  return (p.lowRangeOnly === true) === lowRange &&
    (!p.tag || tf >= (minTf?.[p.tag] ?? 0)) && microIndFits(microRule, p.tag, micro, microFamily);
}

export function rangeBaseStats(
  u: Universe,
  bot: BotType,
  ind: string,
  protects: readonly Protect[],
  cost: number,
  tactics?: Tactics | null,
  minTf?: Partial<Record<string, number>>,
  microOwnInds: MicroIndRule = false,
  /**
   * whether a cell passes its range's Base gate: several cells of one range (Base at every config) keep a passing
   * cell before a failing one, then the higher net — the best by net alone could fail PF / DDR / min trades while
   * another cell of the range passed, and the pair was blocked from the range
   */
  pass?: (tag: string, st: RangeBaseStat) => boolean,
  /** base timeframe of the universe, for an indication without a lane */
  baseTf?: number,
  /**
   * filled with the range targets that PASSED (per tag): the tape stage builds only their cells, so a pair never
   * trades a target Base never validated. Base tries each target at MICRO_BASE_SL / the range's stop ratios, so a
   * target passes when any of its cells does — the selection is best-of-4 per target instead of best-of-28 per
   * range, which is what let ~95 % of the built Micro cells fail the Real net gate.
   */
  tpsOut?: Record<string, number[]>,
  /**
   * Gates.baseWindows (baseWindowsPlan; absent while unset): every cell is also judged on its windows (RangeBaseStat.bw),
   * and `ruleTpsOut[k]` is filled like `tpsOut` with the targets whose cell passes Base AND report rule k
   */
  windows?: { plan: BaseWindowsPlan; ruleTpsOut?: Array<Record<string, number[]>> },
  /** grid.baseCells: filled with the key (protectCellKey) of every range cell that passed */
  cellsOut?: string[],
  baseLastN = 0,
  baseRangeLastN?: Gates["baseRangeLastN"],
  trailingOnlyCellsOut?: string[],
  trailingOnlyStatsOut?: Record<string, TrailingOnlyBaseCount>,
  positionWindows?: Gates["positionWindows"],
  /** filled with the calculated best minimal / maximal stop ratio of each (range tag, TP step): ComboRun.rangeSl */
  slBoundsOut?: Record<string, Record<string, SlBounds>>,
  context?: Gates["baseContext"],
  calibration = buildBaseCalibrationPlan(protects),
  eligibleProtects?: readonly Protect[],
): Record<string, RangeBaseStat> | undefined {
  if (!protects.length) return undefined;
  // a lane-less indication (a research tool, a legacy preset) trades the base timeframe: the same expression
  // rangeAppliesTo uses, so the Base-by-range counts match the cells actually computed
  const laneTf = laneOf(ind).tf ?? baseTf ?? 1;
  const microInd = isMicroInd(laneOf(ind).base);
  const lowRangeInd = isLowRangeInd(laneOf(ind).base);
  const bw = windows ? { plan: windows.plan, fromT: laneFromT(u, ind) } : undefined;
  const out: Record<string, RangeBaseStat> = {};
  const seenNoTp = new Set<string>();
  // Adaptive stop ratios (Protect.slCal): per TP step (and hold), the best minimal and maximal ratio from the last N samples
  // of one reference run at the widest stop; only the ratios inside it are simulated. Too few samples keep every ratio.
  const { calWidest, calRatios } = calibration;
  const calBounds = new Map<string, SlBounds | null>();
  const boundsFor = (p: Protect): SlBounds | null => {
    if (!p.slCal) return null;
    const gk = baseCalibrationKey(p);
    const hit = calBounds.get(gk);
    if (hit !== undefined) return hit;
    const widest = calWidest.get(gk), ratios = calRatios.get(gk);
    let b: SlBounds | null = null;
    // one candidate ratio leaves nothing to choose between
    if (widest && ratios) {
      const cal = p.slCal;
      const n = baseLastNForRange({ baseLastN, baseRangeLastN, positionWindows }, p.tag ?? "") || 40;
      const ref = referenceSamples(u, bot, ind, widest, cost, tactics, n);
      b = ref
        ? calibrateSlBounds(ref.samples, {
            tp: ref.tp, cost, hardMin: cal.min, hardMax: Math.min(cal.max, protectSlRatio(widest) ?? cal.max),
            step: cal.step, tolerance: cal.tolerance, minSamples: cal.minSamples,
          })
        : { min: cal.min, max: cal.max, source: "default", n: 0 };
      // the interval always holds a built candidate: a ratio the floors moved off the grid never empties the group
      if (b.source === "samples" && !ratios.some((r) => slWithinBounds(r, b!))) {
        const want = b.best ?? (b.min + b.max) / 2;
        const near = ratios.reduce((a, r) => (Math.abs(r - want) < Math.abs(a - want) ? r : a), ratios[0]);
        b = { ...b, min: near, max: near };
      }
      if (slBoundsOut && p.tag) {
        const per = (slBoundsOut[p.tag] ??= {});
        const prev = per[String(p.tp)];
        // holds of one TP step share its record: the union of their intervals
        per[String(p.tp)] = prev && prev.source === "samples" && b.source === "samples"
          ? { ...b, min: Math.min(prev.min, b.min), max: Math.max(prev.max, b.max), n: Math.max(prev.n, b.n) }
          : prev && prev.source === "default" ? prev : b;
      }
    }
    calBounds.set(gk, b);
    return b;
  };
  const microFamily = isMicroFamilyInd(ind);
  const bound = continuationRange(laneOf(ind).base);
  for (const p of eligibleProtects ?? protects) {
    if (bound && p.tag !== bound) continue;
    if (!eligibleProtects && !baseProtectEligible(p, laneTf, microInd, lowRangeInd, microFamily, minTf, microOwnInds))
      continue;
    if (p.slCal) {
      const sb = boundsFor(p);
      const ratio = protectSlRatio(p);
      if (sb && sb.source === "samples" && ratio !== undefined && !slWithinBounds(ratio, sb)) continue;
    }
    const k = p.tag ?? "";
    const noTpKey = p.trailOnly && trailingOnlyCellsOut
      ? protectCellKey(capTrailingOnlyProtect(laneProtect(p, ind, cost))) : undefined;
    if (noTpKey && seenNoTp.has(noTpKey)) continue;
    if (noTpKey) seenNoTp.add(noTpKey);
    let noTpStats: TrailingOnlyBaseCount | undefined;
    if (noTpKey && trailingOnlyStatsOut) {
      noTpStats = trailingOnlyStatsOut[k] ??= { evaluated: 0, passed: 0, unavailable: 0,
        passedGp: 0, passedGl: 0, unknownPassed: 0 };
      noTpStats.evaluated++;
    }
    // the cell's whole-history stats only (cellStats = runCombo(…).full, without its per-symbol and in-sample work)
    const cand = cellStats(u, bot, ind, p, cost, tactics, bw, baseLastNForRange({ baseLastN, baseRangeLastN, positionWindows }, p.tag ?? ""), positionWindows,
      context && pass ? st => pass(k, st) : undefined, context);
    if (!cand) { if (noTpStats) noTpStats.unavailable++; continue; }
    if (noTpStats && (!Number.isSafeInteger(cand.n) || cand.n <= 0 ||
        !Number.isFinite(cand.net) || !Number.isFinite(cand.pf))) noTpStats.unavailable++;
    // several cells of one range (Base at every config): a passing cell first, then the higher net
    const prev = out[k];
    // An independently qualified no-TP strategy must neither lend its outcome to a positive-TP range nor
    // depend on that range's representative winner. Its own exact cell proof is published separately.
    if (p.trailOnly && trailingOnlyCellsOut) {
      if (pass && pass(k, cand)) {
        trailingOnlyCellsOut.push(noTpKey!);
        if (noTpStats) {
          noTpStats.passed++;
          if (Number.isFinite(cand.gp) && Number.isFinite(cand.gl) && cand.gp! >= 0 && cand.gl! >= 0) {
            noTpStats.passedGp += cand.gp!; noTpStats.passedGl += cand.gl!;
          } else noTpStats.unknownPassed++;
        }
      }
      continue;
    }
    // Every range proof must name the lane cell actually simulated, including its converted hold.
    if (cellsOut && (k || p.priceDistance) && pass && pass(k, cand)) {
      const lane = laneProtect(p, ind, cost);
      // The executable tape caps no-TP protection after lane scaling; publish that same effective cell.
      cellsOut.push(protectCellKey(capTrailingOnlyProtect(lane)));
    }
    if (tpsOut && k && pass && pass(k, cand)) {
      const xs = (tpsOut[k] ??= []);
      if (!xs.includes(p.tp)) xs.push(p.tp);
      // the report rules this passing cell also passes: the targets each rule keeps
      const rep = cand.bw?.report;
      if (rep && windows?.ruleTpsOut)
        for (let j = 0; j < rep.length; j++) {
          if (!rep[j]) continue;
          const ys = (windows.ruleTpsOut[j][k] ??= []);
          if (!ys.includes(p.tp)) ys.push(p.tp);
        }
    }
    if (!prev) {
      out[k] = cand;
      continue;
    }
    const pc = pass ? pass(k, cand) : false;
    const pp = pass ? pass(k, prev) : false;
    if (pc !== pp ? pc : cand.net > prev.net) out[k] = cand;
  }
  return out;
}

const baseContextBuffers = new WeakMap<Universe, readonly [BaseCellAccumulator, BaseCellAccumulator]>();

/**
 * A Base range cell's stats over the whole history: exactly `runCombo(…).full`'s n / PF / net / max drawdown (the
 * same simulation, the same trade order, the same statsOf), without the per-symbol stats, the in-sample split and the
 * score runCombo also builds — Base reads only these four for each of a pair's range cells.
 */
export function cellStats(
  u: Universe,
  bot: BotType,
  ind: string,
  protect: Protect,
  cost: number,
  tactics?: Tactics | null,
  /** Gates.baseWindows: the cell is also judged on its windows from the lane's first bar (laneFromT) to u.nowT */
  bw?: { plan: BaseWindowsPlan; fromT: number },
  baseLastN = 0,
  positionWindows?: Gates["positionWindows"],
  contextPass?: (stat: RangeBaseStat) => boolean,
  context?: Gates["baseContext"],
): RangeBaseStat | null {
  // Historic Exit is a standalone indication source; engine Bot tactics/cooldown do not thin its entry history.
  const cooldown = bot === "exit" ? 0 : tacticCooldown(tactics);
  const p = laneProtect(protect, ind, cost);
  if (p.hold < 1 && !(p.maxHoldMin !== undefined && hasMinutePrices(u))) return null;
  const id = configId(bot, ind, p);
  const countRange = isSignalInd(ind) ? "sig" : bot === "exit" ? "exit" : (p.tag ?? "wide");
  if (positionWindows) baseLastN = baseLastNForRange({ positionWindows }, countRange, id);
  const series = seriesOf(u, ind);
  if (!series.length) return null;
  // Synchronous cells reuse one job-scoped buffer. Each series/direction supplies an already chronological run.
  const cell = baseCellAccumulator(u);
  let contextBuffers = contextPass ? baseContextBuffers.get(u) : undefined;
  if (contextPass && !contextBuffers) {
    contextBuffers = [new BaseCellAccumulator(), new BaseCellAccumulator()];
    baseContextBuffers.set(u, contextBuffers);
  }
  contextBuffers?.[0].reset();
  contextBuffers?.[1].reset();
  const ownBlocks = positionWindows ? context?.blocks ?? [] : [];
  const maxBlock = Math.max(0, ...ownBlocks.map(blockRequired));
  let symbol: string | undefined, best: RangeBaseStat | undefined, bestPassed = false;
  const consider = (st: RangeBaseStat) => {
    const betterNet = best && Number.isFinite(st.net) && (!Number.isFinite(best.net) || st.net > best.net);
    if (bestPassed && !betterNet) return;
    const passed = contextPass!(st);
    if (!best || (passed !== bestPassed ? passed : betterNet)) {
      best = st;
      bestPassed = passed;
    }
  };
  const evaluateSymbol = () => {
    if (!contextPass || !contextBuffers || symbol === undefined) return;
    for (const own of contextBuffers) {
      if (context?.defaultWindow !== false || !ownBlocks.length) consider(summarize(own));
      if (maxBlock) {
        const all = own.stats(maxBlock, Math.max(0, p.sl) * 100, true);
        const recent = all.baseLast;
        if (recent && !recent.invalid && recent.signedReturns) {
          const bySize = new Map<number, BaseLastNStats>();
          for (const block of ownBlocks) {
            const n = blockRequired(block);
            let baseLast = bySize.get(n);
            if (!baseLast) {
              const returns = recent.signedReturns.slice(-n);
              const w = positionStats(returns, n);
              if (!w.known) continue;
              baseLast = { requested: n, n: w.n, gp: w.gp * 100, gl: w.gl * 100, mdd: w.mdd * 100,
                stop: recent.stop, signedReturns: returns };
              bySize.set(n, baseLast);
            }
            consider(summarize(own, { ...all, baseContextBlock: block, baseLast }));
          }
        }
      }
      own.reset();
    }
  };
  // Gates.baseWindows: the same closes, kept for the windows (only while the plan is set)
  const wRr: number[] = [];
  const wEn: number[] = [];
  const wEx: number[] = [];
  const collect = bw
    ? (r: number, entryT: number, exitT: number) => {
        cell.push(r, entryT, exitT);
        wRr.push(r);
        wEn.push(entryT);
        wEx.push(exitT);
      }
    : cell.push;
  const sink = positionWindows
    ? (r: number, entryT: number, exitT: number) => {
        if (exitT >= u.nowT) return;
        collect(r, entryT, exitT);
      }
    : collect;
  for (const s of series) {
    if (contextPass && symbol !== u.bars[s].sym) {
      evaluateSymbol();
      symbol = u.bars[s].sym;
    }
    const rawSignal = entrySignal(bot, ind, u.caches[s], tactics);
    if (!rawSignal) return null;
    const sig = evaluationSignal(u, u.bars[s], rawSignal);
    for (const sg of splitSides(sig)) {
      // A last-bar signal can only be pending. Base reads settled closes, so an empty entry run needs no simulator
      // result or close callback; the exact signal index is shared with the nonempty protection cells.
      const view = cappedExecution(u, s, sg, p, cooldown);
      if (view.protect.hold < 1 || nextEntryIndex(view.signal)[0] + 1 >= view.bars.n) continue;
      const own = contextBuffers ? contextBuffers[sg[nextEntryIndex(sg)[0]] > 0 ? 0 : 1] : cell;
      own.beginRun();
      simulate(id, view.bars, view.signal, view.protect, {
        cost,
        cooldown: view.cooldown,
        atr: p.atr ? view.series(u.caches[s].atrEma(ATR_PERIOD)) : undefined,
        fixedPathScope: u,
        sink: contextBuffers ? (r, en, ex) => { if (ex < u.nowT) own.push(r, en, ex); } : sink,
      });
    }
  }
  if (contextPass) {
    evaluateSymbol();
    // Missing scoped evidence must still replace the pooled default-cell diagnostic.
    return best ?? { ...summarize(cell), baseLast: undefined };
  }
  const st = summarize(cell);
  if (bw) {
    const n = wRr.length;
    const idx = Array.from({ length: n }, (_, i) => i).sort(
      (a, b) => wEx[a] - wEx[b] || wEn[a] - wEn[b],
    );
    const oex = new Float64Array(n);
    const orr = new Float64Array(n);
    for (let j = 0; j < n; j++) {
      oex[j] = wEx[idx[j]];
      orr[j] = wRr[idx[j]];
    }
    withWindows(st, bw, protect.tag ?? "", u.nowT, n, oex, orr);
  }
  return st;

  function summarize(source: BaseCellAccumulator, st: RangeBaseStat =
    source.stats(baseLastN, Math.max(0, p.sl) * 100, !!positionWindows?.blocks?.base)): RangeBaseStat {
    if (positionWindows && st.baseLast) {
      st.configId = id;
      st.rangeTag = countRange;
      const own = st.baseLast;
      st.availableN = st.n;
      st.n = own.n;
      st.gp = own.gp;
      st.gl = own.gl;
      st.net = own.invalid ? NaN : own.gp - own.gl;
      st.pf = own.invalid ? NaN : profitFactor(own.gp, own.gl);
      st.mdd = own.mdd ?? NaN;
    }
    st.stepPct = protectStepPct(p);
    const slRatio = protectSlRatio(p);
    st.slRatioKnown = true;
    if (slRatio !== undefined) st.slRatio = slRatio;
    return st;
  }
}

/** Sets `st.bw` from a cell's closes in exit order (left unset when no rule judges the tag). */
function withWindows(
  st: { bw?: BaseWindowsResult },
  bw: { plan: BaseWindowsPlan; fromT: number },
  tag: string,
  nowT: number,
  n: number,
  exitT: ArrayLike<number>,
  r: ArrayLike<number>,
) {
  const w = judgeBaseWindows(bw.plan, tag, bw.fromT, nowT, n, exitT, r);
  if (w) st.bw = w;
}

/** The first bar of a lane's own history: the earliest first bar over the series the combo runs on (seriesOf). */
export function laneFromT(u: Universe, ind: string): number {
  let t = Infinity;
  for (const s of seriesOf(u, ind)) if (u.bars[s].n) t = Math.min(t, u.bars[s].t[0]);
  return Number.isFinite(t) ? t : u.startT;
}

/**
 * A Base run's default cell (`full`, the Wide cell, exit-sorted trades) against Gates.baseWindows, and the slot of its
 * report rules' targets (`ruleTps`, filled by rangeBaseStats). Engine pairs only: a signal pair never takes Base cells.
 */
export function baseRunWindows(u: Universe, r: ComboRun, plan: BaseWindowsPlan): Array<Record<string, number[]>> | undefined {
  const n = r.trades.length;
  const exitT = new Float64Array(n);
  const rr = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    exitT[i] = r.trades[i].exitT;
    rr[i] = r.trades[i].r;
  }
  withWindows(r.full, { plan, fromT: laneFromT(u, r.ind) }, "", u.nowT, n, exitT, rr);
  return plan.report.length ? plan.report.map(() => ({})) : undefined;
}

export function runCombo(
  u: Universe,
  bot: BotType,
  ind: string,
  protect: Protect,
  cost: number,
  stage: 1 | 2,
  tactics?: Tactics | null,
  /** the protect is already the lane's (e.g. parsed from a config id): do not scale it again */
  laneScaled = false,
  baseLastN = 0,
  positionWindows?: Gates["positionWindows"],
): ComboRun | null {
  const gen = runComboSteps(u, bot, ind, protect, cost, stage, tactics, laneScaled, baseLastN, positionWindows);
  for (;;) {
    const r = gen.next();
    if (r.done) return r.value;
  }
}

/**
 * One combo over its series, yielding after each series: a 1m lane over 50 symbols is too much work for one
 * uninterrupted slice of the server's event loop.
 */
export function* runComboSteps(
  u: Universe,
  bot: BotType,
  ind: string,
  protect: Protect,
  cost: number,
  stage: 1 | 2,
  tactics?: Tactics | null,
  laneScaled = false,
  baseLastN = 0,
  positionWindows?: Gates["positionWindows"],
): Generator<void, ComboRun | null> {
  // Historic Exit is a standalone indication source; engine Bot tactics/cooldown do not thin its entry history.
  const cooldown = bot === "exit" ? 0 : tacticCooldown(tactics);
  if (!laneScaled) protect = laneProtect(protect, ind, cost);
  if (protect.hold < 1 && !(protect.maxHoldMin !== undefined && hasMinutePrices(u))) return null;
  const id = configId(bot, ind, protect);
  const trades: Trade[] = [];
  const open: OpenPosition[] = [];
  const pending: Array<{ sym: string; side: Side }> = [];
  const bySym: Record<string, SymStat> = {};
  const series = seriesOf(u, ind);
  if (!series.length) return null;
  for (const s of series) {
    const rawSignal = entrySignal(bot, ind, u.caches[s], tactics);
    if (!rawSignal) return null;
    const sig = evaluationSignal(u, u.bars[s], rawSignal);
    // long and short run independently (each direction its own position slot; a one-sided signal runs once)
    const runs = bothSides(sig, (sg) => {
      const view = cappedExecution(u, s, sg, protect, cooldown);
      return simulate(id, view.bars, view.signal, view.protect, {
        cost,
        cooldown: view.cooldown,
        atr: protect.atr ? view.series(u.caches[s].atrEma(ATR_PERIOD)) : undefined,
      });
    });
    for (const res of runs) {
      for (const tr of res.trades) trades.push(tr);
      if (res.open) open.push(res.open);
      if (res.pending) pending.push({ sym: u.bars[s].sym, side: res.pending });
    }
    const symTrades = mergeSideTrades(runs.map((r) => r.trades));
    if (symTrades.length) {
      const st = symStat(symTrades, u.nowT);
      // a signal's long and short are separate active units: each side ranked on its own record
      if (isSignalInd(ind)) {
        const sides: NonNullable<SymStat["sides"]> = {};
        for (const sd of [1, -1] as const) {
          // each direction's own run holds exactly its trades, in exit order (a one-sided signal: all of one side)
          const xs =
            runs.length === 2
              ? runs[sd > 0 ? 0 : 1].trades
              : symTrades[0]?.side === sd
                ? symTrades
                : [];
          if (xs.length) sides[sd > 0 ? "1" : "-1"] = symStat(xs, u.nowT);
        }
        st.sides = sides;
      }
      bySym[u.bars[s].sym] = st;
    }
    yield;
  }
  trades.sort((a, b) => a.exitT - b.exitT || a.entryT - b.entryT);
  // in-sample = closed before the split (a trade straddling the split is not in-sample)
  const isTrades = trades.filter((t) => t.exitT <= u.splitT);
  const is = statsOf(isTrades, u.splitT);
  const countRange = isSignalInd(ind) ? "sig" : bot === "exit" ? "exit" : (protect.tag ?? "wide");
  if (positionWindows) baseLastN = baseLastNForRange({ positionWindows }, countRange, id);
  const closed = positionWindows ? trades.filter((t) => t.exitT < u.nowT) : trades;
  const full = {
    ...statsOf(positionWindows ? closed.slice(-baseLastN) : closed, u.nowT),
    ...(positionWindows ? { configId: id, rangeTag: countRange } : {}),
    stepPct: protectStepPct(protect),
    slRatio: protectSlRatio(protect),
    slRatioKnown: true as const,
  };
  const baseLast = baseLastNOf(closed, baseLastN, Math.max(0, protect.sl) * 100, !!positionWindows?.blocks?.base);
  if (baseLast) full.baseLast = baseLast;
  return {
    id,
    bot,
    ind,
    protect,
    stage,
    trades,
    full,
    is,
    score: scoreStats(is, 8),
    bySym,
    open,
    pending,
  };
}

export interface RankedConfig {
  id: string;
  bot: BotType;
  ind: string;
  protect: Protect;
  stage: 1 | 2;
  full: Stats;
  is: Stats;
  score: number;
  lastN: LastNResult | null;
  evalRes: EvalResult | null;
  rank: number;
  armed: boolean;
}

/** Exhaustive runs keep only this sortable index in memory; full Last-N/evaluation rows live in PipelineArchive. */
export interface RankedConfigRef {
  id: string;
  rank: number;
  armed: boolean;
  selectionScore: number;
  hasEvalRes: boolean;
}

/** Exhaustive S2 rows can be reconstructed from their archived RankedConfig without retaining duplicate stats. */
export interface PipelineS2Ref {
  id: string;
  score: number;
}

export interface PipelineProgress {
  stage: "S1" | "S2" | "S3" | "S4" | "S5" | "SM" | "SP";
  done: number;
  total: number;
  label: string;
}

export interface PipelineOutput {
  at: number;
  universe: {
    symbols: string[];
    startT: number;
    endT: number;
    splitT: number;
    nowT: number;
    bars: number;
    evaluationFromT?: number;
    indicatorStartT?: number;
  };
  s1: ComboRun[];
  /** Full S2 rows for bounded/in-memory runs; exhaustive archived runs use s2Refs instead. */
  s2: ComboRun[];
  s2Refs?: PipelineS2Ref[];
  s2Count: number;
  ranked: RankedConfig[];
  /** Full ranked rows for bounded/in-memory runs; exhaustive archived runs use rankedRefs instead. */
  rankedRefs?: RankedConfigRef[];
  rankedCount: number;
  rankedEvalCount: number;
  /** Exhaustive runtime runs keep the full Last-N/evaluation rows in an external archive. */
  rankedArchive?: Pick<PipelineArchive, "getRanked">;
  /** Full rows only for configs that pass their own Main Last-N gate; exhaustive stats are read from rankedArchive. */
  tapes: ReadonlyMap<string, Trade[]>;
  runs: Map<string, ComboRun>;
  armed: string[];
  portfolio: Portfolio | null;
  timings: Record<string, number>;
}

/** Optional disk-backed store for exhaustive runs. The in-memory path remains the default for tests and small grids. */
export interface PipelineArchive extends CompactTradeTapeReader {
  putTape(tape: CompactTradeTape): void;
  putRanked(config: RankedConfig): void;
  getRanked(id: string): RankedConfig | undefined;
}

/** Complete processing carries every eligible exact config forward without the legacy portfolio-size ceiling. */
export function portfolioArmLimit(settings: Pick<CoreSettings, "grid" | "armTop">): number {
  return settings.grid.completeProcessing ? Infinity : settings.armTop;
}

function refineGrid(): Protect[] {
  const out: Protect[] = [];
  for (const tp of PROTECT_GRID.tp)
    for (const k of PROTECT_GRID.slOfTp)
      for (const trail of PROTECT_GRID.trail)
        for (const hold of PROTECT_GRID.hold) {
          out.push({
            tp,
            sl: Math.round(tp * k * 10000) / 10000,
            trail: Math.round(tp * trail * 10000) / 10000,
            hold,
          });
        }
  return out;
}

export const REFINE_GRID: readonly Protect[] = refineGrid();

/** Strip bulky fields for storage in the S1 list. */
export function slim(r: ComboRun): ComboRun {
  return { ...r, trades: [], open: [], pending: [] };
}

/** Base (S1) for a list of combos — the unit of work a worker thread runs for its share. */
export function baseRuns(
  u: Universe,
  combos: ReadonlyArray<{ bot: string; ind: string }>,
  cost: number,
  tactics?: Tactics | null,
  /** serialize bySym (for a worker reply) */
  packed = false,
  /** release every cached series after each indication group (workers: bounded memory) */
  release = false,
  /** cumulative combos finished, so a worker can report progress before the final reply */
  onStep?: (done: number, total: number) => void,
  /** one representative cell per range (baseRangeProtects): each pair is also judged at its ranges' distances */
  rangeProtects: readonly Protect[] = [],
  rangeMinTf?: Partial<Record<string, number>>,
  /** Micro cells judged only for Micro indications ("mc-…"), and Minimal cells too under "minimal" (microIndRule) */
  microOwnInds: MicroIndRule = false,
  /** the stage gates: a range keeps a passing cell first (rangeCellPass) */
  gates?: Gates,
  completeRangeProtectsOrCells: readonly Protect[] | boolean = [],
  /** grid.baseCells: record the passed cells of each pair (ComboRun.rangeCells) */
  cells = false,
): ComboRun[] {
  const completeRangeProtects = typeof completeRangeProtectsOrCells === "boolean" ? [] : completeRangeProtectsOrCells;
  if (typeof completeRangeProtectsOrCells === "boolean") cells = completeRangeProtectsOrCells;
  const noTp = completeRangeProtects.filter((p) => p.trailOnly);
  const ordinaryProtects = noTp.length ? [...rangeProtects.filter((p) => !p.trailOnly), ...noTp] : rangeProtects;
  const ordinaryCalibration = buildBaseCalibrationPlan(ordinaryProtects);
  const completeCalibration = buildBaseCalibrationPlan(completeRangeProtects);
  // The range/TF fit is independent of the bot and the indicator values.
  const eligibleByLane = new Map<string, readonly Protect[]>();
  const eligible = (ind: string, fullGrid: boolean): readonly Protect[] => {
    const lane = laneOf(ind);
    const tf = lane.tf ?? u.baseTf ?? 1;
    const micro = isMicroInd(lane.base), low = isLowRangeInd(lane.base), family = isMicroFamilyInd(ind);
    const bound = continuationRange(lane.base);
    const key = `${tf}|${micro}|${low}|${family}|${fullGrid}|${bound ?? ""}`;
    let saved = eligibleByLane.get(key);
    if (!saved) {
      const protects = fullGrid ? completeRangeProtects : ordinaryProtects;
      saved = protects.filter(p => (!bound || p.tag === bound) && baseProtectEligible(p, tf, micro, low, family, rangeMinTf, microOwnInds));
      eligibleByLane.set(key, saved);
    }
    return saved;
  };
  // two-window Base (gates.baseWindows; null while unset: nothing more is computed)
  const plan = baseWindowsPlan(gates);
  const out: ComboRun[] = [];
  // grouped by indication: its indicator series are computed once for every bot, then released before the
  // next indication (a worker holding every indicator of every lane and symbol grew to gigabytes)
  const groups = new Map<string, Array<{ bot: string; ind: string }>>();
  for (const c of combos) {
    const base = laneOf(c.ind).base;
    const k = isMicroFamilyInd(base)
      ? `micro-family:${base.endsWith("-selective") ? "selective" : "fast"}`
      : base;
    let g = groups.get(k);
    if (!g) groups.set(k, (g = []));
    g.push(c);
  }
  let done = 0;
  const total = combos.length;
  const step = Math.max(1, Math.floor(total / 20));
  for (const g of groups.values()) {
    for (const c of g) {
      const pass = gates ? rangeCellPass(gates, c.ind) : undefined;
      const fullGrid = completeRangeProtects.length > 0 &&
        (isMicroFamilyInd(c.ind) || isInverseInd(c.ind) || isLowRangeInd(c.ind));
      const r = runCombo(u, c.bot as BotType, c.ind, DEFAULT_PROTECT, cost, 1, tactics, false, baseLastNForRange(gates ?? {}, ""), gates?.positionWindows);
      if (r) {
        // signal pairs never use range cells (they take their own configs): no range runs for them
        const tps: Record<string, number[]> = {};
        const cellKeys: string[] | undefined = cells || isLowRangeInd(c.ind) ? [] : undefined;
        const noTpCells: string[] | undefined = noTp.length ? [] : undefined;
        const noTpStats: Record<string, TrailingOnlyBaseCount> | undefined = noTp.length ? {} : undefined;
        const slOut: Record<string, Record<string, SlBounds>> = {};
        const engine = !isSignalInd(c.ind) && c.bot !== "exit";
        if (engine && gates?.baseContext && gates.positionWindows && pass) {
          const scoped = cellStats(u, c.bot as BotType, c.ind, DEFAULT_PROTECT, cost, tactics, undefined,
            0, gates.positionWindows, st => pass("", st), gates.baseContext);
          if (scoped) Object.assign(r.full, scoped);
        }
        const ruleTps = plan && engine ? baseRunWindows(u, r, plan) : undefined;
        const ranges = !engine
          ? undefined
          : rangeBaseStats(
              u,
              c.bot as BotType,
              c.ind,
              fullGrid ? completeRangeProtects : ordinaryProtects,
              cost,
              tactics,
              rangeMinTf,
              microOwnInds,
              pass,
              u.baseTf,
              tps,
              plan ? { plan, ruleTpsOut: ruleTps } : undefined,
              cellKeys,
              gates?.baseLastN ?? 0,
              gates?.baseRangeLastN,
              noTpCells,
              noTpStats,
              gates?.positionWindows,
              slOut,
              gates?.positionWindows ? gates.baseContext : undefined,
              fullGrid ? completeCalibration : ordinaryCalibration,
              eligible(c.ind, fullGrid),
            );
        if (ranges) r.ranges = ranges;
        if (Object.keys(slOut).length) r.rangeSl = slOut;
        if (Object.keys(tps).length) r.rangeTps = tps;
        if (cellKeys?.length) r.rangeCells = cellKeys;
        if (engine && noTpCells) { r.trailingOnlyCells = noTpCells; r.trailingOnlyStats = noTpStats; }
        if (ruleTps) r.ruleTps = ruleTps;
        out.push(packed ? { ...slim(r), bySym: JSON.stringify(r.bySym) } : slim(r));
      }
      done++;
      if (onStep && (done === total || done % step === 0)) onStep(done, total);
    }
    // Bot triggers, Tactic filters and fixed-lookback DCA features are shared across variants in this worker batch.
    // Each indication's output is still released here; all shared features are released at the end of the batch.
    if (release) releasePipelineGroupCaches(u);
    else for (const c of g) forgetCombo(u, c.bot, c.ind);
  }
  if (release) for (const k of u.caches) k.clear(["bot:"]);
  return out;
}

export function* runPipeline(
  u: Universe,
  s: CoreSettings,
  /** Base computed elsewhere (worker threads): S1 is taken as given */
  pre?: { s1: ComboRun[] },
  /** Independent synthetic sources, such as Historic Exit, participate in S1 without joining the Bot grid. */
  additionalCombos: readonly Combo[] = [],
  /** Signals keep their own bounded history, including on the in-process fallback. */
  signalUniverse: Universe = u,
  /** Exhaustive runs can spill detailed histories and selected tapes out of the V8 heap. */
  archive?: PipelineArchive,
  /** Processed replay allocates from its own causal ledgers. */
  includeResearchPortfolio = true,
  /** Skip the separate historical grid/ranking when a processed replay owns every downstream stage decision. */
  includeMainSearch = true,
): Generator<PipelineProgress, PipelineOutput> {
  const timings: Record<string, number> = {};
  const cost = s.cost;
  const g = s.gates;
  let t0 = performance.now();

  // S1 (every lane when the settings carry timeframe lanes)
  const combos = pre
    ? []
    : [
        ...allCombos(s.focus, s.disabledKinds, s.tfs, microLaneFloor(s.grid),
          lowRangeEnabled(s.grid), rangeMinTfOf(s.grid)[lowRangeTag(s.grid.lowRange)] ?? 0),
        ...signalCombos(signalSettings(s.signals), s.tfs ?? []),
        ...additionalCombos,
      ];
  const s1: ComboRun[] = pre ? [...pre.s1] : [];
  const completeProtects = pre ? [] : completeBaseRangeProtects(s.grid, cost);
  const noTp = completeProtects.filter((p) => p.trailOnly);
  const representatives = pre ? [] : baseRangeProtects(s.grid, cost);
  const ordinaryProtects = noTp.length ? [...representatives.filter((p) => !p.trailOnly), ...noTp] : representatives;
  // two-window Base (gates.baseWindows; null while unset), exactly as baseRuns (the workers' path)
  const plan = baseWindowsPlan(s.gates);
  for (let i = 0; i < combos.length; i++) {
    const c = combos[i];
    const source = isSignalInd(c.ind) ? signalUniverse : u;
    const steps = runComboSteps(source, c.bot, c.ind, DEFAULT_PROTECT, cost, 1, s.tactics, false, baseLastNForRange(s.gates,""), s.gates.positionWindows);
    let r: ComboRun | null = null;
    for (;;) {
      const x = steps.next();
      if (x.done) {
        r = x.value;
        break;
      }
      // a slice boundary between series (same progress; the driver checks its time budget here)
      yield { stage: "S1", done: i, total: combos.length, label: `${c.bot} × ${c.ind}` };
    }
    if (r && !isSignalInd(c.ind) && c.bot !== "exit") {
      const g = s.grid ?? {};
      const microOwn = microIndRule(g);
      const tps: Record<string, number[]> = {};
      const ruleTps = plan ? baseRunWindows(u, r, plan) : undefined;
      const cellKeys: string[] | undefined = g.baseCells === true || g.priceDistances?.enabled === true || isLowRangeInd(c.ind) ? [] : undefined;
      const noTpCells: string[] | undefined = noTp.length ? [] : undefined;
      const noTpStats: Record<string, TrailingOnlyBaseCount> | undefined = noTp.length ? {} : undefined;
      const slOut: Record<string, Record<string, SlBounds>> = {};
      const pass = rangeCellPass(s.gates, c.ind);
      if (s.gates.baseContext && s.gates.positionWindows) {
        const scoped = cellStats(u, c.bot, c.ind, DEFAULT_PROTECT, cost, s.tactics, undefined,
          0, s.gates.positionWindows, st => pass("", st), s.gates.baseContext);
        if (scoped) Object.assign(r.full, scoped);
      }
      const ranges = rangeBaseStats(
        u,
        c.bot,
        c.ind,
        isMicroFamilyInd(c.ind) || isInverseInd(c.ind) || isLowRangeInd(c.ind)
          ? completeProtects
          : ordinaryProtects,
        cost,
        s.tactics,
        rangeMinTfOf(g),
        microOwn,
        pass,
        u.baseTf,
        tps,
        plan ? { plan, ruleTpsOut: ruleTps } : undefined,
        cellKeys,
        s.gates.baseLastN ?? 0,
        s.gates.baseRangeLastN,
        noTpCells,
        noTpStats,
        s.gates.positionWindows,
        slOut,
        s.gates.positionWindows ? s.gates.baseContext : undefined,
      );
      if (ranges) r.ranges = ranges;
      if (Object.keys(slOut).length) r.rangeSl = slOut;
      if (Object.keys(tps).length) r.rangeTps = tps;
      if (cellKeys?.length) r.rangeCells = cellKeys;
      if (noTpCells) { r.trailingOnlyCells = noTpCells; r.trailingOnlyStats = noTpStats; }
      if (ruleTps) r.ruleTps = ruleTps;
    }
    if (r) s1.push(slim(r));
    forgetCombo(source, c.bot, c.ind);
    yield { stage: "S1", done: i + 1, total: combos.length, label: `${c.bot} × ${c.ind}` };
  }
  s1.sort((a, b) => b.score - a.score);
  timings.S1 = performance.now() - t0;

  // An exhaustive processed replay evaluates each Base-qualified exact set causally at every one-minute clock.
  // Running this separate REFINE_GRID search first replays the entire S1 catalog (including Base failures) and
  // its portfolio is intentionally unused by that path. Keep Base as the shared discovery stage, then let the
  // processed-set ledgers own Main → Real → Exec → Live readiness during the forward simulation.
  if (!includeMainSearch) {
    if (includeResearchPortfolio || !s.grid.completeProcessing)
      throw new Error("skipping the pipeline Main search requires exhaustive processed-stage replay");
    for (const cache of u.caches) cache.clear(["bot:"]);
    return {
      at: Date.now(),
      universe: {
        symbols: u.bars.map((b) => b.sym),
        startT: u.startT,
        endT: u.endT,
        splitT: u.splitT,
        nowT: u.nowT,
        bars: u.bars.reduce((a, b) => a + b.n, 0),
        ...(u.evaluationFromT !== undefined
          ? { evaluationFromT: u.evaluationFromT, indicatorStartT: u.indicatorStartT }
          : {}),
      },
      s1,
      s2: [],
      s2Count: 0,
      ranked: [],
      rankedCount: 0,
      rankedEvalCount: 0,
      tapes: new Map(),
      runs: new Map(),
      armed: [],
      portfolio: null,
      timings,
    };
  }

  // S2
  t0 = performance.now();
  const eligible = s1.filter((r) => r.bot !== "exit" && r.is.n >= 4 && !isSignalInd(r.ind));
  const leaders = s.grid.completeProcessing || s.refineTop === 0 ? eligible : eligible.slice(0, s.refineTop);
  const s2: ComboRun[] = [];
  const grid = REFINE_GRID;
  const total2 = leaders.length * grid.length;
  let done2 = 0;
  const allConfigs = s.grid.completeProcessing || s.evalTop === 0;
  if (allConfigs) releasePipelineGroupCaches(u);
  let cacheBatchPairs = 0;
  const ranked: RankedConfig[] = [];
  const rankedRefs: RankedConfigRef[] = [];
  const tapes = new Map<string, Trade[]>();
  const compactTapes = new Map<string, CompactTradeTape>();
  const runs = new Map<string, ComboRun>();
  const cands: PortfolioCandidate[] = [];
  const s2Refs: PipelineS2Ref[] = [];
  const finalScore = (x: RankedConfig) => {
    const is = x.lastN ? g.positionWindows ? Math.max(0, x.lastN.is.net) * x.lastN.is.wr : scoreStats(x.lastN.is, 3) : 0;
    const ok =
      x.lastN && x.lastN.is.net > 0 && x.lastN.is.pf >= minPfOf(g, x.protect.tag, x.ind, protectStepPct(x.protect), protectSlRatio(x.protect)) ? 1 : 0;
    return ok * 1000 + is;
  };
  const makeRanked = (r: ComboRun) => {
    const gr = { ...g, minPf: minPfOf(g, r.protect.tag, r.ind, protectStepPct(r.protect), protectSlRatio(r.protect)) };
    const ln = optimizeLastN(r.id, r.trades, { gates: gr, splitT: u.splitT, nowT: u.nowT });
    const ev = evaluateConfig(r.id, r.trades, { gates: gr, nowT: u.nowT, bestN: ln.bestN });
    const result: RankedConfig = {
      id: r.id,
      bot: r.bot,
      ind: r.ind,
      protect: r.protect,
      stage: 2,
      full: r.full,
      is: r.is,
      score: r.score,
      lastN: ln,
      evalRes: ev,
      rank: 0,
      armed: false,
    };
    if (allConfigs && archive) {
      archive.putRanked(result);
      rankedRefs.push({
        id: result.id,
        rank: 0,
        armed: false,
        selectionScore: finalScore(result),
        hasEvalRes: !!result.evalRes,
      });
    } else ranked.push(result);
    return { ln, minPf: gr.minPf };
  };
  for (const L of leaders) {
    if (allConfigs && cacheBatchPairs >= 16) {
      releasePipelineGroupCaches(u);
      cacheBatchPairs = 0;
    }
    cacheBatchPairs++;
    const first = s2.length;
    for (const p of grid) {
      const steps = runComboSteps(u, L.bot, L.ind, p, cost, 2, s.tactics, false, baseLastNForRange(s.gates,p.tag??""), s.gates.positionWindows);
      let r: ComboRun | null = null;
      for (;;) {
        const x = steps.next();
        if (x.done) {
          r = x.value;
          break;
        }
        yield { stage: "S2", done: done2, total: total2, label: `${L.bot} × ${L.ind}` };
      }
      done2++;
      if (!r) continue;
      if (allConfigs) {
        // Full-grid studies evaluate every exact config, but the next config does not need the previous config's
        // boxed trade objects. Keep compact stats for every config; retain full rows only when the exact config
        // passes its own Last-N PF gate and can enter portfolio selection.
        const { ln, minPf } = makeRanked(r);
        if (allConfigs && archive) s2Refs.push({ id: r.id, score: r.score });
        else {
          const summary = slim(r);
          // Each S2 config has a per-symbol record, including a fourteen-day count vector per symbol.
          // Keeping millions of these nested objects for the complete grid exhausted V8 before Main finished.
          // The public row already accepts the worker's JSON representation; retain the exact values in that
          // compact form for exhaustive in-memory runs, while bounded runs keep their existing object form.
          if (archive && typeof summary.bySym !== "string") summary.bySym = JSON.stringify(summary.bySym);
          s2.push(summary);
          if (!archive) runs.set(r.id, summary);
        }
        if (ln.is.net > 0 && ln.is.pf >= minPf) {
          const gated = gatedTrades(r.trades, ln.bestN, g);
          const packed = compactTradeTape(r.id, r.trades, gated);
          if (archive) {
            archive.putTape(packed);
            const id = r.id;
            if (includeResearchPortfolio) cands.push({
              id,
              loadTrades: () => expandTradeTape(archive.get(id)!),
              loadGatedTrades: () => {
                const tape = archive.get(id)!;
                return expandTradeTape(tape, tape.gatedIndexes);
              },
              bestN: ln.bestN,
            });
          } else {
            compactTapes.set(r.id, packed);
            if (includeResearchPortfolio) cands.push({
              id: r.id,
              loadTrades: () => expandTradeTape(packed),
              loadGatedTrades: () => expandTradeTape(packed, packed.gatedIndexes),
              bestN: ln.bestN,
            });
          }
        }
        yield { stage: "SM", done: done2, total: total2, label: r.id };
      } else {
        s2.push(r);
        yield { stage: "S2", done: done2, total: total2, label: r.id };
      }
    }
    forgetCombo(u, L.bot, L.ind);
    if (allConfigs) continue;
    // S3 takes at most a pair's two best (in score order, the earlier first on a tie: the stable sort below), so the
    // leader's other cells keep their stats only — their trades were held for every leader to the end (~90 MB)
    const mine = Array.from({ length: s2.length - first }, (_, j) => first + j).sort(
      (a, b) => s2[b].score - s2[a].score || a - b,
    );
    for (const j of mine.slice(2)) s2[j] = slim(s2[j]);
  }
  if (allConfigs) for (const cache of u.caches) cache.clear(["bot:"]);
  if (allConfigs && archive) s2Refs.sort((a, b) => b.score - a.score);
  else s2.sort((a, b) => b.score - a.score);
  timings.S2 = performance.now() - t0;

  // S3 + S4 on the selected configs (at most 2 protect variants per bot × indication, keeps diversity). In an
  // exhaustive run this was streamed alongside S2 above, so no complete trade grid remains resident in memory.
  t0 = performance.now();
  if (!allConfigs) {
    const perPair = new Map<string, number>();
    const chosen: ComboRun[] = [];
    for (const r of s2) {
      const k = `${r.bot}|${r.ind}`;
      const c = perPair.get(k) ?? 0;
      if (c >= 2) continue;
      perPair.set(k, c + 1);
      chosen.push(r);
      if (chosen.length >= s.evalTop) break;
    }
    for (let i = 0; i < chosen.length; i++) {
      const r = chosen[i];
      makeRanked(r);
      tapes.set(r.id, r.trades);
      runs.set(r.id, r);
      yield { stage: "S3", done: i + 1, total: chosen.length, label: r.id };
    }
  }
  timings.S3 = performance.now() - t0;

  // S5: final rank
  // selection uses in-sample data only, so the out-of-sample figures reported afterwards stay honest
  if (allConfigs && archive) {
    rankedRefs.sort((a, b) => b.selectionScore - a.selectionScore);
    rankedRefs.forEach((x, i) => (x.rank = i + 1));
  } else {
    ranked.sort((a, b) => finalScore(b) - finalScore(a));
    ranked.forEach((x, i) => (x.rank = i + 1));
  }
  // Portfolio of bots: validated configs, combined greedily for green hours at a high order count.
  if (!allConfigs && includeResearchPortfolio)
    cands.push(
      ...ranked
        .filter(
          (x) => x.lastN && x.lastN.is.net > 0 && x.lastN.is.pf >= minPfOf(g, x.protect.tag, x.ind, protectStepPct(x.protect), protectSlRatio(x.protect)),
        )
        .map((x) => ({ id: x.id, trades: runs.get(x.id)?.trades ?? [], bestN: x.lastN!.bestN })),
    );
  const portfolioWork = includeResearchPortfolio ? buildPortfolioSteps(cands, {
    gates: g,
    splitT: u.splitT,
    nowT: u.nowT,
    maxSize: portfolioArmLimit(s),
  }) : null;
  let portfolio: Portfolio | null = null;
  while (portfolioWork) {
    const next = portfolioWork.next();
    if (next.done) {
      portfolio = next.value;
      break;
    }
    yield {
      stage: "SP",
      done: next.value.candidate,
      total: next.value.candidates,
      label: next.value.label,
    };
  }
  const armed = portfolio?.members ?? [];
  if (allConfigs && archive) {
    const armedIds = new Set(armed);
    for (const x of rankedRefs) x.armed = armedIds.has(x.id);
  } else for (const x of ranked) x.armed = armed.includes(x.id);
  yield { stage: "S5", done: 1, total: 1, label: portfolio ? `${armed.length} armed` : "ranked for continuous replay" };

  return {
    at: Date.now(),
    universe: {
      symbols: u.bars.map((b) => b.sym),
      startT: u.startT,
      endT: u.endT,
      splitT: u.splitT,
      nowT: u.nowT,
      bars: u.bars.reduce((a, b) => a + b.n, 0),
      ...(u.evaluationFromT !== undefined
        ? { evaluationFromT: u.evaluationFromT, indicatorStartT: u.indicatorStartT }
        : {}),
    },
    s1,
    s2: allConfigs && archive ? [] : s2.map(slim),
    ...(allConfigs && archive ? { s2Refs } : {}),
    s2Count: allConfigs && archive ? s2Refs.length : s2.length,
    ranked: allConfigs && archive ? [] : ranked,
    ...(allConfigs && archive ? { rankedRefs } : {}),
    rankedCount: allConfigs && archive ? rankedRefs.length : ranked.length,
    rankedEvalCount: allConfigs && archive ? rankedRefs.reduce((n, row) => n + Number(row.hasEvalRes), 0)
      : ranked.filter((row) => row.evalRes).length,
    ...(allConfigs && archive ? { rankedArchive: archive } : {}),
    tapes: archive ? new CompactTradeTapeMap(archive) : compactTapes.size ? new CompactTradeTapeMap(compactTapes) : tapes,
    runs,
    armed,
    portfolio,
    timings,
  };
}

/** Drive a pipeline generator to completion synchronously (CLI / tests). */
export function runPipelineSync(
  u: Universe,
  s: CoreSettings,
  onProgress?: (p: PipelineProgress) => void,
  archive?: PipelineArchive,
): PipelineOutput & { portfolio: Portfolio } {
  const gen = runPipeline(u, s, undefined, [], u, archive);
  for (;;) {
    const r = gen.next();
    if (r.done) {
      if (!r.value.portfolio) throw new Error("Research portfolio missing from synchronous pipeline");
      return { ...r.value, portfolio: r.value.portfolio };
    }
    onProgress?.(r.value);
  }
}
