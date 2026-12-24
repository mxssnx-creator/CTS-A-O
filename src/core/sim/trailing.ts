// Shared stop policy: configured values are fractions, stop prices are absolute.
import type { Protect } from "../domain/types.ts";
import { trailOnlyHoldOf, type StepHoldLimits } from "../step-pf.ts";

/** Signal hard-stop, activation and peak-gap ceilings; fees and gap slippage are separate. */
export const SIGNAL_STOP_MAX = 0.02; // legacy identities retain their original ceiling
export const SIGNAL_STOP_LIMIT = 0.03;

/**
 * What a config id says about its trailing policy, parsed once per id (the simulators ask for every bar of every open
 * position): bit 1 = Signal, bit 2 = trailing-only, bit 4 = fixed-distance trailing.
 * The cache is bounded and rebuilt on demand.
 */
const cfgFlagCache = new Map<string, number>();
const tmTokenCache = new Map<string, number>();
const TRAILING_ONLY_TOKEN = /\|to(?=\||$)/;
const FIXED_TRAIL_TOKEN = /\|tge(?=\||$)/;
const TM_TOKEN = /\|tm([\d.]+)(?=\||$)/;
// One-entry memos in front of the maps: an open position asks for its own id on every bar, so consecutive calls repeat
// the same string and skip the hash and the map probe (same answer: the map is only a cache of a pure function).
let lastFlagCfg: string | undefined, lastFlags = 0, lastTmCfg: string | undefined, lastTm = NaN;
function cfgFlags(cfg?: string): number {
  if (!cfg) return 0;
  if (cfg === lastFlagCfg) return lastFlags;
  let f = cfgFlagCache.get(cfg);
  if (f === undefined) {
    const first = cfg.indexOf("|");
    f = (first >= 0 && cfg.startsWith("sig-", first + 1) ? 1 : 0) | (TRAILING_ONLY_TOKEN.test(cfg) ? 2 : 0) |
      (FIXED_TRAIL_TOKEN.test(cfg) ? 4 : 0);
    if (cfgFlagCache.size >= 200_000) cfgFlagCache.clear();
    cfgFlagCache.set(cfg, f);
  }
  lastFlagCfg = cfg;
  lastFlags = f;
  return f;
}
/** the "|tm<percent>" ceiling token of a config id as a fraction; NaN when the id has none */
function tmToken(cfg: string): number {
  if (cfg === lastTmCfg) return lastTm;
  let v = tmTokenCache.get(cfg);
  if (v === undefined) {
    const m = TM_TOKEN.exec(cfg);
    v = m ? Number(m[1]) / 100 : NaN;
    if (tmTokenCache.size >= 200_000) tmTokenCache.clear();
    tmTokenCache.set(cfg, v);
  }
  lastTmCfg = cfg;
  lastTm = v;
  return v;
}

export function signalTrailMax(p: { cfg?: string; trailMax?: number }): number {
  const token = p.cfg ? tmToken(p.cfg) : NaN;
  const max = p.trailMax ?? (Number.isNaN(token) ? SIGNAL_STOP_MAX : token);
  if (!(Number.isFinite(max) && max >= 0.002 && max <= SIGNAL_STOP_LIMIT))
    throw new RangeError("Signal trailing ceiling must be between 0.2% and 3%");
  return max;
}

export function isSignalConfig(cfg?: string): boolean {
  return (cfgFlags(cfg) & 1) !== 0;
}

export function isBoundedTrailingPosition(p: TrailingPosition): boolean {
  return (cfgFlags(p.cfg) & 3) !== 0 || !!p.trailOnly;
}

export function positionTrailMax(p: TrailingPosition): number {
  // a non-Signal position defaults to the hard ceiling; signalTrailMax only reads cfg and trailMax, so no copy is needed
  return isSignalConfig(p.cfg) || p.trailMax !== undefined ? signalTrailMax(p) : SIGNAL_STOP_LIMIT;
}

/** Ordinary Trailing-only sets have the same hard 3% ceiling; ordinary TP/trailing sets keep their policy. */
export function capTrailingOnlyProtect(p: Protect): Protect {
  return p.trailOnly ? capSignalProtect({ ...p, tp: 0, trailFree: false, trailMax: p.trailMax ?? SIGNAL_STOP_LIMIT }) : p;
}

/**
 * Canonical independent no-TP siblings, shared by Base and executable grids. `limitsOf` gives the hold limits of the
 * cell's range: Trailing-only's own one stands in for the hold of the Trailing cell it comes from.
 */
export function trailingOnlyProtects(protects: readonly Protect[], limitsOf?: (p: Protect) => StepHoldLimits | undefined, tfMin = 15): Protect[] {
  const out: Protect[] = [], seen = new Set<string>();
  for (const p of protects) {
    if (!(p.trail > 0) || p.trailOnly) continue;
    const own = trailOnlyHoldOf(limitsOf?.(p), p.trail * 100);
    const q = capTrailingOnlyProtect({ ...p, tp: 0, trailOnly: true, trailFree: false, trailMax: SIGNAL_STOP_LIMIT,
      ...(own ? { hold: Math.floor(own / tfMin), maxHoldMin: own } : {}) });
    // Reference-bar holds can coincide while their minute caps produce different faster-lane holds. Keep both
    // until laneProtect resolves each actual hold; only identical economic caps may share this candidate.
    const key = `${q.sl}|${q.trail}|${q.trailStep}|${q.hold}|${q.maxHoldMin ?? ""}|${q.tag ?? ""}|${q.priceDistance ? "pd" : ""}|${q.trailFixed ? "entry" : "peak"}|${q.riskCaps?.sl ?? ""}|${q.riskCaps?.trail ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(q);
  }
  return out;
}

/** Apply after lane scaling, ATR resolution and feedback; never widen a tighter configured distance. */
export function capSignalProtect(p: Protect): Protect {
  if (!(Number.isFinite(p.sl) && p.sl > 0 && Number.isFinite(p.trail) && p.trail >= 0))
    throw new RangeError("Signal protection requires a finite positive SL and nonnegative activation");
  const max = signalTrailMax(p);
  const sl = Math.min(p.sl, max);
  if (!(p.trail > 0)) return sl === p.sl ? p : { ...p, sl };
  const step = p.trailStep ?? 1;
  if (!(Number.isFinite(step) && step > 0)) throw new RangeError("Signal trail ratio must be positive and finite");
  const trail = Math.min(p.trail, max);
  if (p.atr) return sl === p.sl && trail === p.trail ? p : { ...p, sl, trail };
  const gap = Math.min(p.trail * step, max);
  const trailStep = gap / trail;
  return sl === p.sl && trail === p.trail && trailStep === step
    ? p : { ...p, sl, trail, trailStep };
}

/** Conservative absolute stop; a missing legacy stop is repaired, a tighter stop is never loosened. */
export function signalStopAt(entry: number, side: number, stop: number, max = SIGNAL_STOP_MAX): number {
  if (!(Number.isFinite(entry) && entry > 0 && (side === 1 || side === -1))) return stop;
  const limit = entry * (1 - side * Math.min(max, SIGNAL_STOP_LIMIT));
  if (!(Number.isFinite(stop) && stop > 0)) return limit;
  return side === 1 ? Math.max(stop, limit) : Math.min(stop, limit);
}

export interface TrailingPosition {
  cfg?: string;
  side: number;
  entry: number;
  stop: number;
  peak: number;
  trailOn: boolean;
  trail?: number;
  trailFixed?: boolean;
  trailDist?: number;
  trailMax?: number;
  trailOnly?: boolean;
  trailFree?: boolean;
  target?: number;
}

/** `flags` is cfgFlags(p.cfg), looked up once by the caller: ratchetTrail runs for every bar of every open position. */
function enforceWithFlags(p: TrailingPosition, flags: number): boolean {
  if ((flags & 3) === 0 && !p.trailOnly) return false;
  const stop = p.stop, target = p.target, trail = p.trail, gap = p.trailDist,
    only = p.trailOnly, free = p.trailFree;
  const max = (flags & 1) !== 0 || p.trailMax !== undefined ? signalTrailMax(p) : SIGNAL_STOP_LIMIT;
  p.stop = signalStopAt(p.entry, p.side, p.stop, max);
  if (p.trail !== undefined && Number.isFinite(p.trail)) p.trail = Math.min(p.trail, max);
  if (p.trailDist !== undefined && Number.isFinite(p.trailDist)) p.trailDist = Math.min(p.trailDist, max);
  if (p.trailOnly || (flags & 2) !== 0) { p.trailOnly = true; p.target = 0; p.trailFree = false; }
  return !Object.is(p.stop, stop) || !Object.is(p.target, target) || !Object.is(p.trail, trail) ||
    !Object.is(p.trailDist, gap) || p.trailOnly !== only || p.trailFree !== free;
}

/** Restore/tick defense applies even before trailing arms; report every protection repair to live controls. */
export function enforceSignalPosition(p: TrailingPosition): boolean {
  return enforceWithFlags(p, cfgFlags(p.cfg));
}

/** Apply the desk setting before assigning each priced trailing cell its identity. */
export function applyTrailingGapBasis(protects: Protect[], basis?: "entry" | "peak"): Protect[] {
  return basis === "entry" ? protects.map(p => p.trail > 0 ? { ...p, trailFixed: true } : p) : protects;
}

/**
 * A completed bar ratchets only the next bar's stop, independently of TP mode.
 * Ratios multiply the activation distance to give the fractional peak gap. Signal gaps also stay within
 * the configured ceiling (at most 3%) of ENTRY in absolute price units, even after a large rise in the favorable peak. No intrabar lookahead.
 */
export function ratchetTrail(p: TrailingPosition, activation: number, gap: number, high: number, low: number): boolean {
  const before = p.stop;
  const flags = cfgFlags(p.cfg);
  enforceWithFlags(p, flags);
  if (!(Number.isFinite(p.entry) && p.entry > 0 && (p.side === 1 || p.side === -1) &&
    Number.isFinite(activation) && activation > 0 && Number.isFinite(gap) && gap > 0 &&
    Number.isFinite(high) && Number.isFinite(low) && high >= low && low > 0)) return p.stop !== before;
  const signal = (flags & 3) !== 0 || !!p.trailOnly;
  const max = signal ? ((flags & 1) !== 0 || p.trailMax !== undefined ? signalTrailMax(p) : SIGNAL_STOP_LIMIT) : Infinity;
  const arm = signal ? Math.min(activation, max) : activation;
  const distance = signal ? Math.min(gap, max) : gap;
  const priorPeak = Number.isFinite(p.peak) && p.peak > 0 ? p.peak : p.entry;
  p.peak = p.side === 1 ? Math.max(p.entry, priorPeak, high) : Math.min(p.entry, priorPeak, low);
  if ((p.side * (p.peak - p.entry)) / p.entry >= arm) {
    p.trailOn = true;
    const fixed = (flags & 4) !== 0 || p.trailFixed === true;
    const next = fixed || signal
      ? p.peak - p.side * Math.min((fixed ? p.entry : p.peak) * distance, p.entry * max)
      : p.peak * (1 - p.side * distance);
    if (Number.isFinite(next) && next > 0)
      p.stop = p.side === 1 ? Math.max(p.stop, next) : Math.min(p.stop, next);
  }
  return p.stop !== before;
}
