// Honest bar simulator.
// - A signal is decided on the CLOSE of bar i and entered at the OPEN of bar i+1 (no look-ahead).
// - Intrabar order is unknown, so the stop is checked before the target (pessimistic).
// - The trailing stop tightens from the peak of completed bars only; the new level applies from the next bar.
// - Every closed trade pays the round-trip cost on notional.
// - ATR protects (Protect.atr) are resolved into distances at every entry from ATR(14) of the signal bar.
import type { AtrProtect, Bars, ExitProtectionState, OpenPosition, Protect, Side, Trade } from "../domain/types.ts";
import { capSignalProtect, capTrailingOnlyProtect, isSignalConfig, ratchetTrail } from "./trailing.ts";
import { atrEma } from "../math/indicators.ts";
import { RT_COST, modeledPriceReturn } from "../model-cost.ts";
import type { SimulationCursor } from "./cursor.ts";
import { admitSimulationEntry, type EntryAdmission } from "./entry-admission.ts";
import {
  advanceExitProtection,
  createExitProtection,
  type ExitProtectionPosition,
} from "./exit-protection.ts";

export interface SimOptions {
  cost: number;
  /** bars to wait after an exit before a new signal can enter */
  cooldown?: number;
  /** ATR(14) series of the bars for ATR protects (EMA of the true range; computed here when absent) */
  atr?: Float64Array;
  /**
   * each closed trade's return and times, in place of a Trade object in `trades` (left empty): a caller that needs only
   * the record (Base's range cells) allocates no object per trade
   */
  sink?: (r: number, entryT: number, exitT: number) => void;
  /** Immutable compute/job identity: permits sink-only fixed-exit price indexing within this snapshot. */
  fixedPathScope?: object;
  /** Realtime only: continue a private append-only simulation, emitting only newly settled closes. */
  cursor?: SimulationCursor;
  /**
   * Causal admission for an independent processed lane. Called before a signal can occupy that lane's
   * position slot. A rejected signal does not create a hypothetical holding or start an exit cooldown.
   * The callback must use only evidence available by entryT; callers that resume a simulation must
   * restore the same admission state alongside its SimState.
   */
  admitEntry?: EntryAdmission;
  /**
   * Optional entry-time ceiling on the initial stop distance from that entry, expressed as a fraction.
   * Decisions supplied here must already be causal: only a caller coordinating all relevant settled orders
   * can decide a Relate raise. Undefined leaves this entry's own stop unchanged. Held positions retain the
   * captured stop when a simulation is resumed, even when later settings or callbacks differ.
   */
  entryStopLimit?: (entry: {
    readonly cfg: string;
    readonly sym: string;
    readonly side: Side;
    readonly signalCloseT: number;
    readonly entryT: number;
    readonly entry: number;
    readonly stopDistance: number;
  }) => number | undefined;
}

export interface SimResult {
  trades: Trade[];
  open: OpenPosition | null;
  /** signal on the last closed bar that would enter at the next open */
  pending: Side | 0;
  /** ATR protect: the distances that pending entry trades with (resolved from the last closed bar) */
  pendingProtect?: Protect;
  /** only from simulateFrom */
  state?: SimState;
}

/** Protect values are tuned on this timeframe; lanes scale them (volatility √t, hold in equal time). */
export const REF_TF = 15;
/** Floors of a short lane's scaled protect: target 3 × modeled round-trip cost, stop and trail. */
export const LANE_MIN = { tp: +(RT_COST * 3).toFixed(6), sl: 0.005, trail: 0.0025 } as const;

// ── ATR exits (Stable-02 model) ─────────────────────────────────────────────────────────────────────────
/** ATR(14) of the Stable-02 desk (EMA of the true range) */
export const ATR_PERIOD = 14;
/** Stable-02: without a finite ATR the desk assumed 1 % of price */
export const ATR_FALLBACK = 0.01;
/** Stable-02 (vst.ts): the trail arms once the move reaches 0.95 × the stop distance */
export const ATR_TRAIL_ARM = 0.95;
/** Stable-02 (vst.ts): trailing gap = stop distance × (1 + (trail % − 0.8 %) × 6), trail % at least 0.4 */
export const atrTrailGap = (trailPct: number) => 1 + (Math.max(0.4, trailPct) / 100 - 0.008) * 6;

const r6 = (x: number) => +x.toFixed(6);

/**
 * The fixed distances of an ATR protect for one entry: `atrFrac` = ATR ÷ price on the signal bar (fallback 1 %).
 * stop = sl × ATR, target = stop × tpRatio, trail arming at 0.95 × stop with the Stable-02 gap. Short lanes keep
 * the engine's soft floors (√(x² + floor²), as laneProtect), and live-feedback floors apply last.
 */
export function resolveAtrProtect(p: Protect, atrFrac: number, tfMin = REF_TF): Protect {
  const a = p.atr;
  if (!a) return p;
  const f = Number.isFinite(atrFrac) && atrFrac > 0 ? atrFrac : ATR_FALLBACK;
  const lo = (x: number, m: number) => (tfMin < REF_TF ? Math.hypot(x, m) : x);
  let sl = lo(a.sl * f, LANE_MIN.sl);
  if (a.minSl) sl = Math.max(sl, a.minSl);
  // the target follows the (floored) stop at its ratio, and never falls below 3 × the round-trip cost on any lane
  // (a low-ATR 15m entry gave targets below the cost: every target exit a loss)
  const tp = Math.max(sl * a.tpRatio, LANE_MIN.tp);
  // ATR resolution replaces the distance recipe, not the order's no-TP policy or its captured ceiling.
  // A missing flag here would manufacture a take-profit on a trailing-only entry.
  const out: Protect = {
    tp: p.trailOnly ? 0 : r6(tp), sl: r6(sl), trail: 0, hold: p.hold,
    ...(p.trailOnly ? { trailOnly: true } : {}),
    ...(p.trailMax !== undefined ? { trailMax: p.trailMax } : {}),
    ...(p.maxHoldMin !== undefined ? { maxHoldMin: p.maxHoldMin } : {}),
  };
  if (a.trail && a.trail > 0) {
    const arm = lo(ATR_TRAIL_ARM * a.sl * f, LANE_MIN.trail);
    let gap = lo(atrTrailGap(a.trail) * a.sl * f, LANE_MIN.trail);
    if (a.minTrail) gap = Math.max(gap, a.minTrail);
    out.trail = r6(arm);
    out.trailStep = (gap / arm) * (p.trailStep ?? 1);
    out.trailFree = false;
  }
  return out;
}

/** An ATR protect with its nominal distances (ATR at 1 % of price) for ids, display and fallback. */
export function atrProtect(a: AtrProtect, hold: number): Protect {
  const sl = +(a.sl * ATR_FALLBACK).toFixed(4);
  const trail = a.trail && a.trail > 0 ? +(ATR_TRAIL_ARM * sl).toFixed(4) : 0;
  return { tp: +(sl * a.tpRatio).toFixed(4), sl, trail, hold, atr: { ...a } };
}

interface FixedPricePath {
  size: number;
  low: Float64Array;
  high: Float64Array;
}

// Only explicitly immutable jobs opt in. Generic/mutable callers keep the scanner; a new job cannot inherit
// stale extrema if it reuses a Bars object. Share prices only, never a config's entries or exits. Exact Bars
// identity keeps causal heads and different n extents separate, even with shared backing arrays.
const fixedPaths = new WeakMap<object, WeakMap<Bars, FixedPricePath | null>>();

function fixedPricePath(scope: object, b: Bars): FixedPricePath | null {
  let paths = fixedPaths.get(scope);
  if (!paths) {
    paths = new WeakMap();
    fixedPaths.set(scope, paths);
  }
  const hit = paths.get(b);
  if (hit !== undefined) return hit;
  const { n, t, o, h, l, c } = b;
  if (
    !Number.isInteger(n) ||
    n < 1 ||
    !(b.tfMin > 0) ||
    !Number.isFinite(b.tfMin) ||
    [t, o, h, l, c].some((x) => x.length < n)
  ) {
    paths.set(b, null);
    return null;
  }
  // Malformed/nonfinite input retains the original scanner, including its comparison behavior around NaN.
  for (let i = 0; i < n; i++) {
    if (
      !Number.isFinite(t[i]) ||
      !Number.isFinite(o[i]) ||
      !Number.isFinite(h[i]) ||
      !Number.isFinite(l[i]) ||
      !Number.isFinite(c[i]) ||
      !(l[i] > 0) ||
      l[i] > Math.min(o[i], c[i]) ||
      h[i] < Math.max(o[i], c[i])
    ) {
      paths.set(b, null);
      return null;
    }
  }
  let size = 1;
  while (size < n) size *= 2;
  // Two arrays of 2 * nextPowerOfTwo(n) Float64 values: less than 64*n bytes, independent of the grid size.
  const low = new Float64Array(size * 2).fill(Infinity);
  const high = new Float64Array(size * 2).fill(-Infinity);
  low.set(l.subarray(0, n), size);
  high.set(h.subarray(0, n), size);
  for (let i = size - 1; i > 0; i--) {
    low[i] = Math.min(low[i * 2], low[i * 2 + 1]);
    high[i] = Math.max(high[i * 2], high[i * 2 + 1]);
  }
  const path = { size, low, high };
  paths.set(b, path);
  return path;
}

/** First bar in the inclusive interval touching either fixed barrier; search left before right. */
function firstFixedTouch(
  path: FixedPricePath,
  from: number,
  to: number,
  low: number,
  high: number,
  node = 1,
  left = 0,
  right = path.size - 1,
): number {
  if (right < from || left > to || (path.low[node] > low && path.high[node] < high)) return -1;
  if (left === right) return left;
  const mid = Math.floor((left + right) / 2);
  const first = firstFixedTouch(path, from, to, low, high, node * 2, left, mid);
  return first >= 0
    ? first
    : firstFixedTouch(path, from, to, low, high, node * 2 + 1, mid + 1, right);
}

/**
 * The loop-carried state of `simulate` after its last processed bar: `simulateFrom` continues from it on the same
 * series extended by new closed bars (the bars and signals before `i0` must be unchanged — a causal signal on
 * closed bars is). Plain data: it can be stored with a tape.
 */
export interface SimState {
  /** the bar index the loop resumes at (the bar count when the run ended on the last bar, else the flat index it stopped at) */
  i0: number;
  inPos: boolean;
  side: Side;
  entryI: number;
  entry: number;
  stop: number;
  target: number;
  peak: number;
  trailOn: boolean;
  mfe: number;
  mae: number;
  nextAllowed: number;
  /** the resolved trail of the position in force (an ATR protect resolves it per entry) */
  trail: number;
  /** Entry-time maximum initial stop distance, when an explicit policy supplied one. */
  entryStopMax?: number;
  /** Exact owner of a captured stop; never move a held stop into another config, symbol or direction. */
  entryStopOwner?: { cfg: string; sym: string; side: Side; entryT: number };
  /** the protect in force (an ATR protect's resolved distances) */
  q: Protect;
  dist: number;
  exitProtection?: OpenPosition["exitProtection"];
  exitPosition?: ExitProtectionPosition & { target: number; trail: number; trailDist: number };
  trailPosition?: OpenPosition;
}

/** JSON persistence removes object aliases, so prove both saved copies before linking them again. */
function sameExitProtection(a: ExitProtectionState, b: ExitProtectionState): boolean {
  if (a === b) return true;
  const ak = Object.keys(a), bk = Object.keys(b);
  if (ak.length !== bk.length) return false;
  const av = a as unknown as Record<string, unknown>, bv = b as unknown as Record<string, unknown>;
  return ak.every((key) => Object.hasOwn(bv, key) && Object.is(av[key], bv[key]));
}

export function simulate(
  cfg: string,
  bars: Bars,
  sig: Int8Array,
  p: Protect,
  opt: SimOptions,
): SimResult {
  return simCore(cfg, bars, sig, p, opt, null, false);
}

/**
 * `simulate` that also returns its end state, and that continues from one: with `from`, only the bars from
 * `from.i0` on are visited and `trades` holds the trades that close from there (a position open at the end of the
 * earlier run is carried in `from`, not in `trades`). Equal to one `simulate` over the whole series (backtest-resume.test.ts).
 * Not for sink runs (Base's range cells).
 */
export function simulateFrom(
  cfg: string,
  bars: Bars,
  sig: Int8Array,
  p: Protect,
  opt: SimOptions,
  from: SimState | null = null,
): SimResult & { state: SimState } {
  if (opt.sink) throw new Error("simulateFrom: a sink run has no resumable state");
  return simCore(cfg, bars, sig, p, opt, from, true) as SimResult & { state: SimState };
}

/** CTS_SIM_NOSKIP=1 turns the quiet-bar skip off (differential checks of the skipped and the bar-by-bar path) */
const QUIET_BAR_SKIP = process.env.CTS_SIM_NOSKIP !== "1";

function simCore(
  cfg: string,
  bars: Bars,
  sig: Int8Array,
  p: Protect,
  opt: SimOptions,
  from: SimState | null,
  wantState: boolean,
): SimResult {
  const { n, t, o, h, l, c, sym } = bars;
  const signal = isSignalConfig(cfg);
  p = signal ? capSignalProtect(p) : capTrailingOnlyProtect(p);
  const cost = opt.cost;
  // Never manufacture positive returns through a missing, negative or invalid fee deduction.
  if (!(Number.isFinite(cost) && cost >= 0))
    throw new RangeError(
      "simulation round-trip cost must be a finite, nonnegative fraction of notional",
    );
  const cooldown = opt.cooldown ?? 0;
  const cursor = opt.cursor;
  if (cursor && (from || wantState)) throw new Error("Use a simulation cursor or simulateFrom state, never both");
  cursor?.begin(bars);
  let trades: Trade[] = [];
  // the distances in force (an ATR protect resolves them at every entry)
  const initial = {
    inPos: false,
    side: 1 as Side,
    entryI: 0,
    entry: 0,
    stop: 0,
    target: 0,
    peak: 0,
    trailOn: false,
    entryStopMax: undefined as number | undefined,
    entryStopOwner: undefined as SimState["entryStopOwner"],
    mfe: 0,
    mae: 0,
    nextAllowed: 0,
    q: p as Protect,
    trail: p.trail,
    dist: p.trail * (p.trailStep ?? 1),
    exitProtection: undefined as OpenPosition["exitProtection"],
    exitPosition: undefined as
      (ExitProtectionPosition & { target: number; trail: number; trailDist: number }) | undefined,
    trailPosition: undefined as OpenPosition | undefined,
  };
  let {
    inPos,
    side,
    entryI,
    entry,
    stop,
    target,
    peak,
    trailOn,
    entryStopMax,
    entryStopOwner,
    mfe,
    mae,
    nextAllowed,
    q,
    trail,
    dist,
    exitProtection,
    exitPosition,
    trailPosition,
  } = cursor?.restore(initial) ?? initial;
  const checkpoint = () => ({
    inPos,
    side,
    entryI,
    entry,
    stop,
    target,
    peak,
    trailOn,
    entryStopMax,
    entryStopOwner,
    mfe,
    mae,
    nextAllowed,
    q,
    trail,
    dist,
    exitProtection,
    exitPosition,
    trailPosition,
  });
  const exitBar = { t: 0, high: 0, low: 0, close: 0 };
  const checkCapturedStop = () => {
    if (!inPos || entryStopMax === undefined) return;
    if (!(Number.isFinite(entryStopMax) && entryStopMax > 0 && entryStopMax < 1 &&
        Number.isFinite(entry) && entry > 0 && Number.isFinite(stop) && stop > 0 &&
        (side === 1 || side === -1) && side * (entry - stop) / entry <= entryStopMax + 1e-12))
      throw new Error("simulateFrom: the held entry's captured stop limit or stop is invalid");
    if (!entryStopOwner || entryStopOwner.cfg !== cfg || entryStopOwner.sym !== sym ||
        entryStopOwner.side !== side || !Number.isInteger(entryI) || entryI < 0 || entryI >= n ||
        entryStopOwner.entryT !== t[entryI])
      throw new Error("simulateFrom: the held entry's captured stop owner is invalid");
  };
  if (from) {
    if (from.i0 > n)
      throw new RangeError("simulateFrom: the series is shorter than the stored state");
    ({ inPos, side, entryI, entry, stop, target, peak, trailOn, entryStopMax, entryStopOwner, mfe, mae, nextAllowed, q, dist, trail, exitProtection, exitPosition, trailPosition } =
      structuredClone(from));
    checkCapturedStop();
    if (inPos && q.exitType === "historic" && q.exitSet) {
      if (!exitProtection) throw new Error("simulateFrom: historic position is missing its protection state");
      if (exitProtection.set !== q.exitSet)
        throw new Error("simulateFrom: historic position and protection state disagree");
      if (exitPosition) {
        if (!exitPosition.exitProtection || !sameExitProtection(exitProtection, exitPosition.exitProtection) ||
            exitPosition.side !== side || exitPosition.entry !== entry || exitPosition.stop !== stop ||
            exitPosition.target !== target || exitPosition.peak !== peak || exitPosition.trailOn !== trailOn ||
            exitPosition.trail !== trail || exitPosition.trailDist !== dist)
          throw new Error("simulateFrom: historic position and protection state disagree");
        exitPosition.exitProtection = exitProtection;
      } else exitPosition = { side, entry, stop, target, peak, trailOn, trail, trailDist: dist, exitProtection };
    }
    if (inPos && entryStopMax !== undefined && trailPosition &&
        (trailPosition.side !== side || trailPosition.entry !== entry || trailPosition.stop !== stop ||
          trailPosition.peak !== peak || trailPosition.trailOn !== trailOn))
      throw new Error("simulateFrom: held trailing position and captured stop disagree");
    if (inPos && trail > 0 && !exitPosition && !trailPosition)
      trailPosition = { cfg, sym, side, entryT: t[entryI], entryI, entry, stop, target, peak, trailOn, mtm: 0,
        ...(q.trailFixed ? { trailFixed: true } : {}) };
  } else if (cursor) checkCapturedStop();
  const atr = p.atr ? (opt.atr ?? atrEma(h, l, c, ATR_PERIOD)) : null;
  const resolve = (i: number) => {
    const resolved = resolveAtrProtect(p, atr![i] / c[i], bars.tfMin);
    return signal ? capSignalProtect(resolved) : capTrailingOnlyProtect(resolved);
  };
  const ents = entryList(sig);
  const ne = ents.length;
  let ep = 0;

  const sink = opt.sink;
  const fixedPath =
    sink &&
    opt.fixedPathScope &&
    !p.atr &&
    p.exitType !== "historic" &&
    p.trail === 0 &&
    Number.isInteger(p.hold) &&
    p.hold >= 1 &&
    Number.isFinite(p.tp) &&
    p.tp >= 0 &&
    Number.isFinite(p.sl) &&
    p.sl >= 0 &&
    Number.isFinite(cost) &&
    Number.isInteger(cooldown) &&
    cooldown >= 0
      ? fixedPricePath(opt.fixedPathScope, bars)
      : null;
  const close = (i: number, exit: number, reason: Trade["reason"], exitT: number) => {
    const r = modeledPriceReturn(side, entry, exit, cost);
    if (sink) {
      sink(r, t[entryI], exitT);
      inPos = false;
      nextAllowed = i + cooldown;
      return;
    }
    trades.push({
      cfg,
      sym,
      side,
      entryT: t[entryI],
      exitT,
      entry,
      exit,
      r,
      reason,
      bars: i - entryI + 1,
      mfe,
      mae,
      ...(entryStopMax !== undefined ? { entryStopMax } : {}),
    });
    inPos = false;
    nextAllowed = i + cooldown;
  };

  let i = from ? from.i0 : (cursor?.start ?? 0);
  // true once ratchetTrail has run on a valid bar for the held position: from then on a bar that sets no new peak and
  // touches neither barrier leaves the position unchanged (the ratchet is idempotent), so such bars are skipped in one pass
  let ratchetPrimed = false;
  const skipQuiet = QUIET_BAR_SKIP && !cursor && !fixedPath;
  for (; i < n; i++) {
    cursor?.checkpoint(i, n, checkpoint);
    if (skipQuiet && ratchetPrimed && inPos && trailPosition && !exitPosition && i > entryI) {
      const last = Math.min(n - 1, entryI + p.hold - 2); // the hold's final bar closes the position: never skipped
      let j = i;
      let maxH = -Infinity;
      let minL = Infinity;
      const pk = trailPosition.peak;
      if (side === 1) {
        while (j <= last && l[j] > stop && !(target > 0 && h[j] >= target) && !(h[j] > pk)) {
          if (h[j] > maxH) maxH = h[j];
          if (l[j] < minL) minL = l[j];
          j++;
        }
        if (maxH > -Infinity) {
          const up = (maxH - entry) / entry;
          const dn = (entry - minL) / entry;
          if (up > mfe) mfe = up;
          if (dn > mae) mae = dn;
        }
      } else {
        while (j <= last && h[j] < stop && !(target > 0 && l[j] <= target) && !(l[j] < pk)) {
          if (h[j] > maxH) maxH = h[j];
          if (l[j] < minL) minL = l[j];
          j++;
        }
        if (maxH > -Infinity) {
          const up = (entry - minL) / entry;
          const dn = (maxH - entry) / entry;
          if (up > mfe) mfe = up;
          if (dn > mae) mae = dn;
        }
      }
      i = j;
      if (i >= n) break;
    }
    if (inPos && i >= entryI) {
      if (fixedPath && Number.isFinite(stop) && Number.isFinite(target)) {
        const end = Math.min(n - 1, entryI + p.hold - 1);
        const touched =
          side === 1
            ? l[i] <= stop || (target > 0 && h[i] >= target)
            : h[i] >= stop || (target > 0 && l[i] <= target);
        // Immediate exits and one-bar holds need no tree search.
        if (!touched && i < end) {
          const low = side === 1 ? stop : target > 0 ? target : -Infinity;
          const high = side === -1 ? stop : target > 0 ? target : Infinity;
          const first = firstFixedTouch(fixedPath, i + 1, end, low, high);
          // Sink callers cannot observe the skipped MFE/MAE. Keep the exit/cooldown/open lifecycle below shared
          // with the scanner: on the chosen bar stop still precedes target, and barriers precede the hold exit.
          i = first >= 0 ? first : end;
        }
      }
      const gap = i > entryI;
      const barEnd = t[i] + bars.tfMin * 60_000;
      if (side === 1) {
        const up = (h[i] - entry) / entry;
        const dn = (entry - l[i]) / entry;
        if (up > mfe) mfe = up;
        if (dn > mae) mae = dn;
        if (l[i] <= stop) {
          close(i, gap ? Math.min(o[i], stop) : stop, trailOn ? "trail" : "sl", barEnd);
        } else if (target > 0 && h[i] >= target && !(trailOn && q.trailFree)) {
          close(i, gap ? Math.max(o[i], target) : target, "tp", barEnd);
        }
      } else {
        const up = (entry - l[i]) / entry;
        const dn = (h[i] - entry) / entry;
        if (up > mfe) mfe = up;
        if (dn > mae) mae = dn;
        if (h[i] >= stop) {
          close(i, gap ? Math.max(o[i], stop) : stop, trailOn ? "trail" : "sl", barEnd);
        } else if (target > 0 && l[i] <= target && !(trailOn && q.trailFree)) {
          close(i, gap ? Math.min(o[i], target) : target, "tp", barEnd);
        }
      }
      if (inPos) {
        if (i - entryI + 1 >= p.hold) {
          close(i, c[i], "time", barEnd);
        } else if (exitPosition) {
          // Reuse per-position and per-call objects: the hot bar loop creates no protection-update garbage.
          exitBar.t = t[i];
          exitBar.high = h[i];
          exitBar.low = l[i];
          exitBar.close = c[i];
          advanceExitProtection(exitPosition, exitBar);
          ({ stop, target, peak, trailOn, trail } = exitPosition);
          dist = exitPosition.trailDist;
        } else if (trailPosition) {
          ratchetTrail(trailPosition, q.trail, dist, h[i], l[i]);
          ({ stop, peak, trailOn } = trailPosition);
          ratchetPrimed = Number.isFinite(h[i]) && Number.isFinite(l[i]) && h[i] >= l[i] && l[i] > 0;
        }
      }
    }
    if (!inPos) {
      // flat: a bar without an entry changes nothing, so go straight to the next entry the cooldown allows (or stop:
      // none is left) — the same trades as visiting every bar
      const m = i >= nextAllowed ? i : Math.min(nextAllowed, n);
      if (ep > 0 && ents[ep - 1] >= m) ep = lowerBound(ents, m); // never in a forward run; kept exact if it happens
      while (ep < ne && ents[ep] < m) ep++;
      const j = ep < ne ? ents[ep] : n;
      if (j + 1 >= n) break;
      i = j;
      const s = sig[i];
      if (!admitSimulationEntry(opt.admitEntry, cfg, bars, i, s > 0 ? 1 : -1)) continue;
      {
        inPos = true;
        side = s > 0 ? 1 : -1;
        entryI = i + 1;
        entry = o[i + 1];
        if (atr) {
          // ATR of the signal bar (known at its close), as a fraction of its close
          q = resolve(i);
          dist = q.trail * (q.trailStep ?? 1);
        }
        let initialStop = q.sl;
        entryStopMax = undefined;
        entryStopOwner = undefined;
        if (opt.entryStopLimit) {
          const limit = opt.entryStopLimit({ cfg, sym, side, signalCloseT: t[i] + bars.tfMin * 60_000,
            entryT: t[entryI], entry, stopDistance: initialStop });
          if (limit !== undefined) {
            if (!(Number.isFinite(limit) && limit > 0 && limit < 1))
              throw new RangeError("entry stop limit must be a finite fraction between zero and one");
            if (!(Number.isFinite(initialStop) && initialStop >= 0))
              throw new RangeError("entry stop distance must be finite and nonnegative");
            if (!(Number.isFinite(entry) && entry > 0))
              throw new RangeError("entry price must be finite and positive for a captured stop limit");
            if (!(Number.isFinite(t[i]) && Number.isFinite(t[entryI]) && Number.isFinite(bars.tfMin) &&
                bars.tfMin > 0 && t[entryI] >= t[i] + bars.tfMin * 60_000))
              throw new RangeError("captured stop entry must follow the completed signal bar");
            entryStopMax = limit;
            entryStopOwner = { cfg, sym, side, entryT: t[entryI] };
            initialStop = Math.min(initialStop, limit);
          }
        }
        stop = side === 1 ? entry * (1 - initialStop) : entry * (1 + initialStop);
        target = q.trailOnly ? 0 : side === 1 ? entry * (1 + q.tp) : entry * (1 - q.tp);
        trail = q.trail;
        exitProtection = createExitProtection(q, entry, cost);
        peak = entry;
        trailOn = false;
        exitPosition = exitProtection
          ? { side, entry, stop, target, peak, trailOn, trail, trailDist: dist, exitProtection }
          : undefined;
        // One object per position, never one allocation per bar; shared with realtime ratcheting.
        trailPosition = q.trail > 0 && !exitPosition
          ? { cfg, sym, side, entryT: t[entryI], entryI, entry, stop, target, peak, trailOn, mtm: 0,
              ...(q.trailFixed ? { trailFixed: true } : {}) }
          : undefined;
        mfe = 0;
        mae = 0;
        ratchetPrimed = false;
      }
    }
  }

  if (cursor) trades = cursor.finish(bars, trades, checkpoint);
  let open: OpenPosition | null = null;
  if (inPos) {
    const last = c[n - 1];
    open = {
      cfg,
      sym,
      side,
      entryT: t[entryI],
      entryI,
      entry,
      stop,
      target,
      peak,
      trailOn,
      ...(entryStopMax !== undefined ? { entryStopMax } : {}),
      mtm: modeledPriceReturn(side, entry, last, cost),
      // the trail in force (an ATR protect resolved it at the entry): the live tick advances it bar by bar
      ...(exitProtection ? { exitProtection } : {}),
      ...(trail > 0
        ? {
            trail,
            trailDist: dist,
            ...(q.trailFixed ? { trailFixed: true } : {}),
            trailFree: q.trailFree === true,
            ...(q.trailOnly ? { trailOnly: true } : {}),
          }
        : {}),
    };
  }
  const lastSig = n > 0 ? sig[n - 1] : 0;
  const pending: Side | 0 =
    !inPos && n > 0 && n - 1 >= nextAllowed && lastSig !== 0 ? (lastSig > 0 ? 1 : -1) : 0;
  const state: SimState | undefined = wantState ? { i0: i, ...structuredClone(checkpoint()) } : undefined;
  if (pending && atr)
    return state
      ? { trades, open, pending, pendingProtect: resolve(n - 1), state }
      : { trades, open, pending, pendingProtect: resolve(n - 1) };
  return state ? { trades, open, pending, state } : { trades, open, pending };
}

// ── Long and short run independently (operator: "always process long and short both, independently") ────────
//
// Every simulator holds ONE position slot (one inPos / ladder / lane): run on a mixed signal, an open long dropped
// every short signal until it closed (and vice versa), and its pending intent was 0 while a position was open. Each
// direction therefore runs on its own side-filtered copy of the signal — its own slot, its own cooldown — and the
// results are merged. A one-sided (or empty) signal runs once on the signal itself: exactly the old result.

/** The copy of `sig` that keeps only `side`'s entries (long: sig > 0, short: sig < 0). */
/**
 * One closed bar of a trailing position, exactly as `simulate` advances it after the bar's stop / target check: the
 * peak follows the bar's high (long) / low (short); once it is `trail` beyond the entry the trail is armed and the
 * stop rises (long) / falls (short) to `peak × (1 ∓ dist)`, never back. The live tick applies it between computes,
 * so a trailing stop keeps moving while the next compute runs. Returns whether the stop moved.
 */
export function trailBar(
  p: { cfg?: string; side: number; entry: number; stop: number; peak: number; trailOn: boolean },
  trail: number,
  dist: number,
  hi: number,
  lo: number,
): boolean {
  return ratchetTrail(p, trail, dist, hi, lo);
}

export function sideSignal(sig: Int8Array, side: Side): Int8Array {
  const out = new Int8Array(sig.length);
  for (let i = 0; i < sig.length; i++) if (side * sig[i] > 0) out[i] = sig[i];
  return out;
}

/**
 * The signals each direction runs on: `[sig]` when it has entries of one side only (or none) — the old result,
 * bit for bit, at no extra cost — else `[long only, short only]` (long first: deterministic merge order).
 */
export function splitSides(sig: Int8Array): Int8Array[] {
  // memoized on the signal array: a combo's signal is one cached array (SeriesCache.memo) that Base and the tape
  // builder run under every protect cell and range — rescanning and copying it per run was 20 % of Base
  const hit = sidesMemo.get(sig);
  if (hit) return hit;
  let hasL = false;
  let hasS = false;
  for (let i = 0; i < sig.length && !(hasL && hasS); i++) {
    if (sig[i] > 0) hasL = true;
    else if (sig[i] < 0) hasS = true;
  }
  const out = hasL && hasS ? [sideSignal(sig, 1), sideSignal(sig, -1)] : [sig];
  sidesMemo.set(sig, out);
  return out;
}
/** splitSides by signal array (released with the array; signal arrays are never written after they are built) */
const sidesMemo = new WeakMap<Int8Array, Int8Array[]>();

/**
 * For each bar i, the first bar j ≥ i with an entry (sig[j] ≠ 0), else n: lets `simulate` step from one entry to
 * the next while flat instead of visiting every bar. Memoized on the signal array, like splitSides.
 */
export function nextEntryIndex(sig: Int8Array): Int32Array {
  let nx = nextMemo.get(sig);
  if (nx) return nx;
  const n = sig.length;
  nx = new Int32Array(n + 1);
  // one forward scan; the stretch of bars before each entry is filled with its index (a native fill: the signals are
  // sparse, and a read-modify-write per bar was 11 % of a Base cell's time)
  let from = 0;
  for (let i = 0; i < n; i++) {
    if (sig[i] === 0) continue;
    if (i + 1 - from > 8) nx.fill(i, from, i + 1);
    else for (let j = from; j <= i; j++) nx[j] = i;
    from = i + 1;
  }
  nx.fill(n, from, n + 1);
  nextMemo.set(sig, nx);
  return nx;
}
const nextMemo = new WeakMap<Int8Array, Int32Array>();

/**
 * The sorted bar indices where sig has an entry (sig[j] ≠ 0). Signals are sparse: this is a few hundred bytes where the
 * dense nextEntryIndex table was 4 bytes per bar for every one of ~200k combos (its fill and the garbage were ~25 % of
 * a cold Base pass). Memoized on the signal array, like splitSides.
 */
export function entryList(sig: Int8Array): Int32Array {
  let e = entryMemo.get(sig);
  if (e) return e;
  let k = 0;
  for (let i = 0; i < sig.length; i++) if (sig[i] !== 0) k++;
  e = new Int32Array(k);
  k = 0;
  for (let i = 0; i < sig.length; i++) if (sig[i] !== 0) e[k++] = i;
  entryMemo.set(sig, e);
  return e;
}
const entryMemo = new WeakMap<Int8Array, Int32Array>();
function lowerBound(a: Int32Array, x: number): number {
  let lo = 0,
    hi = a.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (a[mid] < x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Runs a single-slot simulator once per direction (splitSides) and returns each direction's result. */
export function bothSides<R>(sig: Int8Array, run: (s: Int8Array) => R): R[] {
  return splitSides(sig).map(run);
}

/** Trades of several runs in one list ordered by exit time, then entry time, then side (long first). */
export function mergeSideTrades(lists: readonly (readonly Trade[])[]): readonly Trade[] {
  if (lists.length === 1) return lists[0];
  const all: Trade[] = [];
  for (const l of lists) for (const tr of l) all.push(tr);
  all.sort((a, b) => a.exitT - b.exitT || a.entryT - b.entryT || b.side - a.side);
  return all;
}

/** Merge per-symbol trade lists into one tape ordered by exit time (stable on entry time). */
export function mergeTapes(lists: readonly Trade[][]): Trade[] {
  const all: Trade[] = [];
  for (const l of lists) for (const tr of l) all.push(tr);
  all.sort((a, b) => a.exitT - b.exitT || a.entryT - b.entryT || (a.sym < b.sym ? -1 : 1));
  return all;
}
