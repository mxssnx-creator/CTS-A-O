// Trade statistics: PF, WR, net, MDD, DDT (drawdown time), SQN, recovery.
import { PF_NO_LOSS } from "../config.ts";
import type { Stats } from "../domain/types.ts";
import { profitFactorRatio } from "./profit-factor.mjs";

const H = 3_600_000;

/** Settled exit bars ending exactly on a clock hour belong to the hour that just completed. */
export function settledHourT(exitT: number): number {
  return Math.floor((exitT - 1) / H) * H;
}

/** Minimal trade shape for stats. `r` is net return on notional (fraction). */
export interface TradeLike {
  r: number;
  entryT: number;
  exitT: number;
}

export interface UnitReturnLike {
  r: number;
  /** External execution weighting (Block × relation × type factor); intrinsic ladder returns stay part of the config. */
  mult?: number;
  /** Verified persisted unit return. Explicit null means legacy/unknown, never an implicit multiplier of one. */
  unitR?: number | null;
}
export type UnitStats = Stats & {
  pfBasis: "unit-net-returns" | "unavailable";
  unknownReturns: number;
  /** Finite individual returns whose aggregate or derived primary statistics cannot be represented safely. */
  unknownReturnTotals?: number;
};

/** Normalize a known executed return without changing its cash/sized return. Missing mult is an unweighted record. */
export function unitReturn(trade: UnitReturnLike): number {
  if (trade.unitR !== undefined)
    return typeof trade.unitR === "number" && Number.isFinite(trade.unitR) ? trade.unitR : NaN;
  if (!Number.isFinite(trade.r)) return NaN;
  if (trade.mult === undefined) return trade.r;
  return Number.isFinite(trade.mult) && trade.mult > 0 ? trade.r / trade.mult : NaN;
}

/** Modeled executions require explicit unit provenance; legacy missing mult is unknown, never a unit order. */
export function modeledUnitReturn(trade: UnitReturnLike): number {
  if (
    trade.unitR === undefined &&
    !(typeof trade.mult === "number" && Number.isFinite(trade.mult) && trade.mult > 0)
  )
    return NaN;
  const r = unitReturn(trade);
  return Number.isFinite(r) ? r : NaN;
}

/** Primary return statistics. Any unknown sample makes the whole primary result unavailable, never cherry-picked. */
export function unitStatsOf(
  trades: readonly (TradeLike & UnitReturnLike)[],
  nowT?: number,
): UnitStats {
  return statsWithUnitReturns(trades, nowT, unitReturn);
}

/** Primary modeled execution statistics; retain the whole sample when any order's unit evidence is unknown. */
export function modeledUnitStatsOf(
  trades: readonly (TradeLike & UnitReturnLike)[],
  nowT?: number,
): UnitStats {
  return statsWithUnitReturns(trades, nowT, modeledUnitReturn);
}

function statsWithUnitReturns(
  trades: readonly (TradeLike & UnitReturnLike)[],
  nowT: number | undefined,
  returnOf: (trade: UnitReturnLike) => number,
): UnitStats {
  return finishStats(statsWithUnitReturnsGen(trades, nowT, returnOf));
}

/** The replay driver can yield during both normalization and statistics. */
export function modeledUnitStatsGen(trades: readonly (TradeLike & UnitReturnLike)[], nowT?: number): Generator<number, UnitStats> {
  return statsWithUnitReturnsGen(trades, nowT, modeledUnitReturn);
}

function finishStats<T>(work: Generator<number, T>): T {
  for (;;) {
    const next = work.next();
    if (next.done) return next.value;
  }
}

function* statsWithUnitReturnsGen(
  trades: readonly (TradeLike & UnitReturnLike)[],
  nowT: number | undefined,
  returnOf: (trade: UnitReturnLike) => number,
): Generator<number, UnitStats> {
  const normalized: TradeLike[] = [];
  let unknownReturns = 0;
  for (const trade of trades) {
    const r = returnOf(trade);
    if (!Number.isFinite(r)) unknownReturns++;
    normalized.push({ r, entryT: trade.entryT, exitT: trade.exitT });
    if (normalized.length % 2048 === 0) yield -10;
  }
  if (unknownReturns) return { ...EMPTY_STATS, pfBasis: "unavailable", unknownReturns };
  const stats = yield* statsOfGen(normalized, nowT);
  // Finite rows can still overflow a sum, percentage conversion or PF quotient.
  if (Object.values(stats).some((value) => !Number.isFinite(value)))
    return { ...EMPTY_STATS, pfBasis: "unavailable", unknownReturns: 0, unknownReturnTotals: 1 };
  return { ...stats, pfBasis: "unit-net-returns", unknownReturns: 0 };
}

export function profitFactor(gp: number, gl: number): number {
  return profitFactorRatio(gp, gl, PF_NO_LOSS);
}

/**
 * One drawdown-ratio rule for every gate: max drawdown ÷ net return, with both inputs in the same unit.
 * A disabled limit is null/undefined/zero. Once enabled, missing or invalid evidence fails closed.
 */
export function ddrFails(
  mdd: number | undefined,
  net: number,
  maxDdr: number | undefined,
): boolean {
  if (maxDdr == null || maxDdr === 0) return false;
  if (!(Number.isFinite(maxDdr) && maxDdr > 0)) return true;
  return !(Number.isFinite(mdd) && mdd! >= 0 && Number.isFinite(net) && net > 0) || mdd! / net > maxDdr;
}

export const EMPTY_STATS: Stats = Object.freeze({
  n: 0,
  wins: 0,
  losses: 0,
  wr: 0,
  pf: 0,
  net: 0,
  avg: 0,
  gp: 0,
  gl: 0,
  mdd: 0,
  ddt: 0,
  ddtNow: 0,
  expectancy: 0,
  sqn: 0,
  recovery: 0,
  avgHoldMin: 0,
  firstT: 0,
  lastT: 0,
  hours: 0,
  greenHours: 0,
  gh: 0,
  tph: 0,
  worstHour: 0,
}) as Stats;

/** Net per clock hour (by exit time), percent. exitT is the exit bar's END, so an exit at 10:00 belongs to 09:xx. */
export function hourlyNet(trades: readonly TradeLike[]): Map<number, { net: number; n: number }> {
  return finishStats(hourlyNetGen(trades));
}

function* hourlyNetGen(trades: readonly TradeLike[]): Generator<number, Map<number, { net: number; n: number }>> {
  let scanned = 0;
  const m = new Map<number, { net: number; n: number }>();
  for (const t of trades) {
    const k = settledHourT(t.exitT);
    const e = m.get(k);
    if (e) {
      e.net += t.r * 100;
      e.n++;
    } else m.set(k, { net: t.r * 100, n: 1 });
    if (++scanned % 2048 === 0) yield -10;
  }
  return m;
}

/**
 * Stats over trades in exit order. The equity curve is the cumulative sum of `r` (one notional per trade).
 * DDT = longest time (hours) from a curve peak until the curve regains it; an unrecovered drawdown counts
 * up to `nowT` (defaults to the last exit).
 */
export function statsOf(trades: readonly TradeLike[], nowT?: number): Stats {
  return finishStats(statsOfGen(trades, nowT));
}

export function* statsOfGen(trades: readonly TradeLike[], nowT?: number): Generator<number, Stats> {
  const n = trades.length;
  if (n === 0) return { ...EMPTY_STATS };
  let gp = 0;
  let gl = 0;
  let wins = 0;
  let sum = 0;
  let sum2 = 0;
  let hold = 0;
  let cum = 0;
  let peak = 0;
  let peakT = trades[0].entryT;
  let dipped = false;
  let mdd = 0;
  let ddt = 0;
  let firstT = Infinity;
  // net per clock hour (hourlyNet), tallied inline while the exits are in order — no map of hour objects per call
  // (statsOf runs for every combo, side and range in Base); out of order, hourlyNet below does it
  let hK = NaN;
  let hNet = 0;
  let hours = 0;
  let greenHours = 0;
  let worstHour = 0;
  let ordered = true;
  for (let i = 0; i < n; i++) {
    if (i > 0 && i % 2048 === 0) yield -10;
    const tr = trades[i];
    const r = tr.r;
    if (ordered) {
      const k = settledHourT(tr.exitT);
      if (k === hK) hNet += r * 100;
      else if (!(k < hK)) {
        if (hours > 0) {
          if (hNet > 0) greenHours++;
          if (hNet < worstHour) worstHour = hNet;
        }
        hK = k;
        hNet = r * 100;
        hours++;
      } else ordered = false;
    }
    if (r > 0) {
      gp += r;
      wins++;
    } else gl -= r;
    sum += r;
    sum2 += r * r;
    hold += tr.exitT - tr.entryT;
    if (tr.entryT < firstT) firstT = tr.entryT;
    cum += r;
    if (cum < peak) {
      dipped = true;
      if (peak - cum > mdd) mdd = peak - cum;
    } else {
      if (dipped && tr.exitT - peakT > ddt) ddt = tr.exitT - peakT;
      dipped = false;
      peak = cum;
      peakT = tr.exitT;
    }
  }
  const lastT = trades[n - 1].exitT;
  const end = Math.max(nowT ?? lastT, lastT);
  const ddtNow = dipped ? end - peakT : 0;
  if (ddtNow > ddt) ddt = ddtNow;
  const avg = sum / n;
  const variance = n > 1 ? Math.max(0, (sum2 - n * avg * avg) / (n - 1)) : 0;
  const sd = Math.sqrt(variance);
  const net = sum * 100;
  if (ordered) {
    if (hNet > 0) greenHours++;
    if (hNet < worstHour) worstHour = hNet;
  } else {
    const hn = yield* hourlyNetGen(trades);
    hours = hn.size;
    greenHours = 0;
    worstHour = 0;
    let scanned = 0;
    for (const e of hn.values()) {
      if (++scanned % 2048 === 0) yield -10;
      if (e.net > 0) greenHours++;
      if (e.net < worstHour) worstHour = e.net;
    }
  }
  return {
    n,
    wins,
    losses: n - wins,
    wr: wins / n,
    pf: profitFactor(gp, gl),
    net,
    avg: avg * 100,
    gp: gp * 100,
    gl: gl * 100,
    mdd: mdd * 100,
    ddt: ddt / H,
    ddtNow: ddtNow / H,
    expectancy: avg * 100,
    sqn: sd > 0 ? (avg / sd) * Math.sqrt(Math.min(n, 100)) : 0,
    recovery: mdd > 0 ? sum / mdd : sum > 0 ? PF_NO_LOSS : 0,
    avgHoldMin: hold / n / 60_000,
    firstT,
    lastT,
    hours,
    greenHours,
    gh: hours ? greenHours / hours : 0,
    tph: hours ? n / hours : 0,
    worstHour,
  };
}

/** Cumulative curve points (exitT, cum%) plus drawdown shading segments for charts. */
export function equityCurve(trades: readonly TradeLike[]): {
  t: number[];
  eq: number[];
  dd: number[];
  ddSpans: Array<[number, number]>;
} {
  const t: number[] = [];
  const eq: number[] = [];
  const dd: number[] = [];
  const ddSpans: Array<[number, number]> = [];
  let cum = 0;
  let peak = 0;
  let peakT = trades.length ? trades[0].entryT : 0;
  let inDd = false;
  for (const tr of trades) {
    cum += tr.r * 100;
    if (cum < peak) inDd = true;
    else {
      if (inDd) ddSpans.push([peakT, tr.exitT]);
      inDd = false;
      peak = cum;
      peakT = tr.exitT;
    }
    t.push(tr.exitT);
    eq.push(cum);
    dd.push(cum - peak);
  }
  if (inDd && trades.length) ddSpans.push([peakT, trades[trades.length - 1].exitT]);
  return { t, eq, dd, ddSpans };
}

/**
 * Composite rank score. Rewards net, PF, green-hour ratio and order count; penalises MDD and DDT.
 * Needs a minimum sample.
 */
export function scoreStats(s: Stats, minTrades = 8): number {
  if (s.n < minTrades || s.net <= 0) return Math.min(0, s.net) - (s.n < minTrades ? 1 : 0);
  const pf = Math.min(s.pf, 3);
  const sample = Math.sqrt(Math.min(s.n, 1000) / 20);
  const hourly = (0.35 + s.gh) ** 2;
  return (s.net * (pf - 0.8) * sample * hourly) / (1 + s.mdd / 4) / (1 + s.ddt / 48);
}
