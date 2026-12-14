// Research families added 2026-12-14. Every source is a frozen, causal, completed-bar candidate;
// the normal Base and post-Base gates determine whether any exact config is validated.
import type { Bars } from "../domain/types.ts";
import type { IndicationSpec } from "./registry.ts";
import type { SeriesCache } from "./cache.ts";
import { RT_COST } from "../model-cost.ts";

type Family = "pattern" | "fibonacci" | "forecast" | "geometry" | "confluence" | "trend";
type MicroProfile = "fast" | "selective";
type ResearchMethod =
  | "pat-double"
  | "pat-shoulders"
  | "fib-382"
  | "fib-500"
  | "fib-618"
  | "forecast-ols"
  | "geo-triangle"
  | "geo-channel"
  | "multi-3of5"
  | "multi-4of5"
  | "trend-er";

export const RESEARCH6_MICRO_SUBSETS = [[1], [5], [15], [1, 5], [1, 15], [5, 15], [1, 5, 15]] as const;
const MICRO_PROFILES: readonly { id: MicroProfile; window: number; pivot: number; tolerance: number }[] = [
  { id: "fast", window: 12, pivot: 2, tolerance: 0.45 },
  { id: "selective", window: 24, pivot: 3, tolerance: 0.3 },
];

interface Candidate {
  id: string;
  kind: Family;
  label: string;
  method: ResearchMethod;
  params: Record<string, number>;
  window: number;
  pivot: number;
  tolerance: number;
  level?: number;
  horizon?: number;
  quorum?: number;
  shape?: "double" | "shoulders" | "triangle" | "channel";
}

const standard: Candidate[] = [];
const add = (candidate: Candidate) => standard.push(candidate);
for (const profile of ["tight", "broad"] as const) {
  const tolerance = profile === "tight" ? 0.3 : 0.5;
  const pivot = profile === "tight" ? 2 : 3;
  for (const shape of ["double", "shoulders"] as const)
    add({ id: `pat-${shape}-${profile === "tight" ? "s" : "m"}`, kind: "pattern", label: `${shape === "double" ? "Double top / bottom" : "Head-and-shoulders"} · ${profile}`, method: shape === "double" ? "pat-double" : "pat-shoulders", params: { pivot, tolerance }, window: 80, pivot, tolerance, shape });
}
for (const level of [0.382, 0.5, 0.618])
  for (const [label, pivot] of [["s", 2], ["m", 3]] as const)
    add({ id: `fib-pullback-${Math.round(level * 1000)}-${label}`, kind: "fibonacci", label: `Confirmed-swing Fibonacci ${level} reclaim · ${label}`, method: level === 0.382 ? "fib-382" : level === 0.5 ? "fib-500" : "fib-618", params: { level, pivot }, window: 96, pivot, tolerance: 0.35, level });
for (const [window, horizon] of [[24, 3], [48, 6], [96, 12]] as const)
  add({ id: `forecast-ols-${window}-h${horizon}`, kind: "forecast", label: `Log-price OLS forecast ${window} → ${horizon}`, method: "forecast-ols", params: { window, horizon, costFloor: RT_COST }, window, pivot: 2, tolerance: 0.35, horizon });
for (const [shape, window] of [["triangle", 24], ["triangle", 48], ["channel", 24], ["channel", 48]] as const)
  add({ id: `geo-${shape}-${window}`, kind: "geometry", label: `${shape === "triangle" ? "Converging triangle" : "Fitted channel"} breakout · ${window}`, method: shape === "triangle" ? "geo-triangle" : "geo-channel", params: { window, squeeze: 0.8 }, window, pivot: 2, tolerance: 0.35, shape });
for (const window of [24, 48])
  for (const quorum of [3, 4] as const)
    add({ id: `multi-consensus-${quorum}of5-${window}`, kind: "confluence", label: `${quorum}/5 independent calculation consensus · ${window}`, method: quorum === 3 ? "multi-3of5" : "multi-4of5", params: { window, quorum, votes: 5 }, window, pivot: 2, tolerance: 0.35, quorum });
for (const window of [24, 48])
  add({ id: `trend-efficiency-${window}`, kind: "trend", label: `Directional efficiency trend · ${window}`, method: "trend-er", params: { window, threshold: window === 24 ? 0.35 : 0.45 }, window, pivot: 2, tolerance: 0.35 });

/** Ordinary-source candidates go through Minimal, Short, General, Long and enabled Wide grids. */
export const RESEARCH6_STANDARD_CANDIDATES: readonly Candidate[] = standard;
const microMethods: readonly { method: ResearchMethod; kind: Family; shape?: Candidate["shape"]; level?: number; quorum?: number }[] = [
  { method: "pat-double", kind: "pattern", shape: "double" },
  { method: "pat-shoulders", kind: "pattern", shape: "shoulders" },
  { method: "fib-500", kind: "fibonacci", level: 0.5 },
  { method: "forecast-ols", kind: "forecast" },
  { method: "geo-triangle", kind: "geometry", shape: "triangle" },
  { method: "geo-channel", kind: "geometry", shape: "channel" },
  { method: "multi-3of5", kind: "confluence", quorum: 3 },
  { method: "multi-4of5", kind: "confluence", quorum: 4 },
  { method: "trend-er", kind: "trend" },
];
const microCandidates: Candidate[] = RESEARCH6_MICRO_SUBSETS.flatMap((tfs) =>
  microMethods.flatMap((def) => MICRO_PROFILES.map((profile) => microCandidate(tfs, def, profile))),
);
export const RESEARCH6_MICRO_CANDIDATES: readonly Candidate[] = microCandidates;
export const RESEARCH6_MICRO_IDS: readonly string[] = microCandidates.map((x) => x.id);
export const RESEARCH6_STANDARD_IDS: readonly string[] = standard.map((x) => x.id);
export const RESEARCH6_IDS: readonly string[] = [...RESEARCH6_STANDARD_IDS, ...RESEARCH6_MICRO_IDS];

const finite = (...values: number[]) => values.every(Number.isFinite);
const sign = (x: number) => (x > 0 ? 1 : x < 0 ? -1 : 0);
const valid = (b: Bars, i: number) =>
  finite(b.t[i]) && finite(b.o[i]) && finite(b.h[i]) && finite(b.l[i]) && finite(b.c[i]) &&
  finite(b.v[i]) && b.l[i] > 0 && b.h[i] >= Math.max(b.o[i], b.c[i]) &&
  b.l[i] <= Math.min(b.o[i], b.c[i]) && b.v[i] >= 0;

function stateSeries<S>(k: SeriesCache, key: string, initial: () => S, step: (i: number, state: S) => number): Int8Array {
  if (k.streamMath) return k.streamMath.run<{ value: Int8Array }, S>(
    `research6:state:${key}`, k.b.n, ["value"], initial,
    (i, out, state) => { out.value[i] = step(i, state); }, ["value"],
  ).value;
  const out = new Int8Array(k.b.n), state = initial();
  for (let i = 0; i < k.b.n; i++) out[i] = step(i, state);
  return out;
}

function pivots(k: SeriesCache, span: number) {
  return k.memo(`research6:pivots:${span}`, () => {
    const b = k.b;
    const high = new Int8Array(b.n), low = new Int8Array(b.n);
    const mask = validMask(k);
    if (k.streamMath) {
      const frame = k.streamMath.frame<{ high: Int8Array; low: Int8Array }, { segmentStart: number }>(
        `research6:pivots:${span}`, b.n, ["high", "low"], () => ({ segmentStart: 0 }), ["high", "low"],
      );
      for (let confirm = frame.from; confirm < b.n; confirm++) {
        if (!mask[confirm]) { frame.cols.high[confirm] = 0; frame.cols.low[confirm] = 0; frame.state.segmentStart = confirm + 1; continue; }
        const p = confirm - span;
        if (p < frame.state.segmentStart + span) continue;
        let isHigh = true, isLow = true;
        for (let j = p - span; j <= confirm; j++) {
          if (!mask[j]) { isHigh = isLow = false; break; }
          if (j === p) continue;
          if (b.h[j] >= b.h[p]) isHigh = false;
          if (b.l[j] <= b.l[p]) isLow = false;
        }
        frame.cols.high[confirm] = isHigh ? 1 : 0;
        frame.cols.low[confirm] = isLow ? 1 : 0;
      }
      frame.commit(frame.state);
      return { high: frame.cols.high, low: frame.cols.low };
    }
    let segment = 0;
    for (let confirm = 0; confirm < b.n; confirm++) {
      const p = confirm - span;
      if (p < segment + span) {
        if (!valid(b, confirm) || (confirm > 0 && b.t[confirm] - b.t[confirm - 1] !== b.tfMin * 60_000)) segment = confirm + 1;
        continue;
      }
      let good = true, isHigh = true, isLow = true;
      for (let j = p - span; j <= confirm; j++) {
        if (!valid(b, j) || (j > 0 && b.t[j] - b.t[j - 1] !== b.tfMin * 60_000)) { good = false; break; }
        if (j === p) continue;
        if (b.h[j] >= b.h[p]) isHigh = false;
        if (b.l[j] <= b.l[p]) isLow = false;
      }
      if (good) {
        if (isHigh) high[confirm] = 1;
        if (isLow) low[confirm] = 1;
      }
    }
    return { high, low };
  });
}

function patternState(k: SeriesCache, c: Candidate): Int8Array {
  const key = `research6:pattern:${c.method}:${c.pivot}:${c.tolerance}`;
  return k.memo(key, () => {
    const b = k.b, n = b.n, out = new Int8Array(n), p = pivots(k, c.pivot);
    const atr = segmentedAtr(k, 14);
    const mask = validMask(k);
    if (k.streamMath) return stateSeries(k, `pattern:${c.method}:${c.pivot}:${c.tolerance}`, () => ({
      highs: [] as Array<{ i: number; p: number }>, lows: [] as Array<{ i: number; p: number }>,
      armed: null as { side: 1 | -1; level: number; i: number } | null,
      lastClose: NaN, segmentStart: 0,
    }), (i, s) => {
      if (!mask[i]) { s.highs = []; s.lows = []; s.armed = null; s.lastClose = NaN; s.segmentStart = i + 1; return 0; }
      if (p.high[i]) s.highs.push({ i: i - c.pivot, p: b.h[i - c.pivot] });
      if (p.low[i]) s.lows.push({ i: i - c.pivot, p: b.l[i - c.pivot] });
      if (s.highs.length > 3) s.highs.shift();
      if (s.lows.length > 3) s.lows.shift();
      const high = s.highs[s.highs.length - 1], low = s.lows[s.lows.length - 1];
      const highNeed = c.method === "pat-double" ? 2 : 3;
      if (p.high[i] && high && s.highs.length >= highNeed) {
        const a = s.highs[s.highs.length - highNeed], z = s.highs[s.highs.length - 2];
        const separation = high.i - a.i, similar = Math.abs(high.p - a.p) <= atr[high.i] * c.tolerance;
        const shape = c.method === "pat-double" || (high.p <= z.p - atr[high.i] * c.tolerance && a.p <= z.p - atr[high.i] * c.tolerance && similar);
        if (separation >= c.pivot * 3 && separation <= c.window && similar && shape && high.i > a.i && high.i >= s.segmentStart) {
          let neck = Infinity;
          for (let j = a.i + 1; j < high.i; j++) neck = Math.min(neck, b.l[j]);
          if (finite(neck)) s.armed = { side: -1, level: neck, i };
        }
      }
      const lowNeed = c.method === "pat-double" ? 2 : 3;
      if (p.low[i] && low && s.lows.length >= lowNeed) {
        const a = s.lows[s.lows.length - lowNeed], z = s.lows[s.lows.length - 2];
        const separation = low.i - a.i, similar = Math.abs(low.p - a.p) <= atr[low.i] * c.tolerance;
        const shape = c.method === "pat-double" || (low.p >= z.p + atr[low.i] * c.tolerance && a.p >= z.p + atr[low.i] * c.tolerance && similar);
        if (separation >= c.pivot * 3 && separation <= c.window && similar && shape && low.i > a.i && low.i >= s.segmentStart) {
          let neck = -Infinity;
          for (let j = a.i + 1; j < low.i; j++) neck = Math.max(neck, b.h[j]);
          if (finite(neck)) s.armed = { side: 1, level: neck, i };
        }
      }
      let result = 0;
      if (s.armed && i > s.armed.i && (s.armed.side === 1 ? b.c[i] > s.armed.level : b.c[i] < s.armed.level) &&
          finite(s.lastClose) && (s.armed.side === 1 ? s.lastClose <= s.armed.level : s.lastClose >= s.armed.level)) {
        result = s.armed.side; s.armed = null;
      }
      if (s.armed && i - s.armed.i > c.window) s.armed = null;
      s.lastClose = b.c[i];
      return result;
    });
    const highs: Array<{ i: number; p: number }> = [], lows: Array<{ i: number; p: number }> = [];
    let armed: { side: 1 | -1; level: number; i: number } | null = null;
    let lastClose = NaN, segmentStart = 0;
    for (let i = 0; i < n; i++) {
      if (!valid(b, i) || (i > 0 && b.t[i] - b.t[i - 1] !== b.tfMin * 60_000)) {
        highs.length = 0; lows.length = 0; armed = null; lastClose = NaN; segmentStart = i + 1; continue;
      }
      if (p.high[i]) highs.push({ i: i - c.pivot, p: b.h[i - c.pivot] });
      if (p.low[i]) lows.push({ i: i - c.pivot, p: b.l[i - c.pivot] });
      const newestHigh = highs[highs.length - 1], newestLow = lows[lows.length - 1];
      if (p.high[i] && newestHigh && (c.method === "pat-double" ? highs.length >= 2 : highs.length >= 3)) {
        const a = highs[highs.length - (c.method === "pat-double" ? 2 : 3)], z = highs[highs.length - 2], h = newestHigh;
        const separation = h.i - a.i;
        const similarlyHigh = Math.abs(h.p - a.p) <= atr[h.i] * c.tolerance;
        const shoulderForm = c.method === "pat-double" || (h.p <= z.p - atr[h.i] * c.tolerance && a.p <= z.p - atr[h.i] * c.tolerance && similarlyHigh);
        if (separation >= c.pivot * 3 && separation <= c.window && similarlyHigh && shoulderForm && h.i > a.i && h.i > segmentStart) {
          let neck = Infinity;
          for (let j = a.i + 1; j < h.i; j++) neck = Math.min(neck, b.l[j]);
          if (c.method === "pat-shoulders") {
            for (let j = z.i + 1; j < h.i; j++) neck = Math.min(neck, b.l[j]);
          }
          if (finite(neck)) armed = { side: -1, level: neck, i };
        }
      }
      if (p.low[i] && newestLow && (c.method === "pat-double" ? lows.length >= 2 : lows.length >= 3)) {
        const a = lows[lows.length - (c.method === "pat-double" ? 2 : 3)], z = lows[lows.length - 2], h = newestLow;
        const separation = h.i - a.i;
        const similarlyLow = Math.abs(h.p - a.p) <= atr[h.i] * c.tolerance;
        const shoulderForm = c.method === "pat-double" || (h.p >= z.p + atr[h.i] * c.tolerance && a.p >= z.p + atr[h.i] * c.tolerance && similarlyLow);
        if (separation >= c.pivot * 3 && separation <= c.window && similarlyLow && shoulderForm && h.i > a.i && h.i > segmentStart) {
          let neck = -Infinity;
          for (let j = a.i + 1; j < h.i; j++) neck = Math.max(neck, b.h[j]);
          if (c.method === "pat-shoulders") {
            for (let j = z.i + 1; j < h.i; j++) neck = Math.max(neck, b.h[j]);
          }
          if (finite(neck)) armed = { side: 1, level: neck, i };
        }
      }
      if (armed && i > armed.i && (armed.side === 1 ? b.c[i] > armed.level : b.c[i] < armed.level) &&
          finite(lastClose) && (armed.side === 1 ? lastClose <= armed.level : lastClose >= armed.level)) {
        out[i] = armed.side; armed = null;
      }
      if (armed && i - armed.i > c.window) armed = null;
      lastClose = b.c[i];
    }
    return out;
  });
}

function fibonacciState(k: SeriesCache, c: Candidate): Int8Array {
  return k.memo(`research6:fib:${c.pivot}:${c.level}`, () => {
    const b = k.b, out = new Int8Array(b.n), p = pivots(k, c.pivot);
    const mask = validMask(k);
    if (k.streamMath) return stateSeries(k, `fib:${c.pivot}:${c.level}`, () => ({
      high: null as { i: number; p: number } | null,
      low: null as { i: number; p: number } | null,
      previous: NaN,
    }), (i, s) => {
      if (!mask[i]) { s.high = s.low = null; s.previous = NaN; return 0; }
      const pi = i - c.pivot;
      if (p.high[i]) s.high = { i: pi, p: b.h[pi] };
      if (p.low[i]) s.low = { i: pi, p: b.l[pi] };
      let result = 0;
      if (s.high && s.low && s.high.i > s.low.i && i - s.high.i <= c.window && s.high.i - s.low.i <= c.window) {
        const level = s.high.p - (s.high.p - s.low.p) * (c.level ?? 0.5);
        if (i > s.high.i && s.previous < level && b.c[i] >= level) result = 1;
      } else if (s.high && s.low && s.low.i > s.high.i && i - s.low.i <= c.window && s.low.i - s.high.i <= c.window) {
        const level = s.low.p + (s.high.p - s.low.p) * (c.level ?? 0.5);
        if (i > s.low.i && s.previous > level && b.c[i] <= level) result = -1;
      }
      s.previous = b.c[i];
      return result;
    });
    let high: { i: number; p: number } | null = null, low: { i: number; p: number } | null = null;
    let previous = NaN;
    for (let i = 0; i < b.n; i++) {
      if (!valid(b, i) || (i > 0 && b.t[i] - b.t[i - 1] !== b.tfMin * 60_000)) { high = low = null; previous = NaN; continue; }
      const pi = i - c.pivot;
      if (p.high[i]) high = { i: pi, p: b.h[pi] };
      if (p.low[i]) low = { i: pi, p: b.l[pi] };
      if (high && low && high.i > low.i && i - high.i <= c.window && high.i - low.i <= c.window) {
        const level = high.p - (high.p - low.p) * (c.level ?? 0.5);
        if (i - high.i <= c.window && i > high.i && previous < level && b.c[i] >= level) out[i] = 1;
      } else if (high && low && low.i > high.i && i - low.i <= c.window && low.i - high.i <= c.window) {
        const level = low.p + (high.p - low.p) * (c.level ?? 0.5);
        if (i - low.i <= c.window && i > low.i && previous > level && b.c[i] <= level) out[i] = -1;
      }
      previous = b.c[i];
    }
    return out;
  });
}

function rollingFit(k: SeriesCache, key: string, x: Float64Array, window: number, mask?: Int8Array) {
  const n = x.length, slope = new Float64Array(n).fill(NaN), last = new Float64Array(n).fill(NaN), next = new Float64Array(n).fill(NaN);
  const den = window * (window * window - 1) / 12, center = (window - 1) / 2;
  if (k.streamMath) {
    return k.streamMath.run<
      { slope: Float64Array; last: Float64Array; next: Float64Array },
      { sy: number; sxy: number; count: number }
    >(
      `research6:fit:${key}:${window}`, n, ["slope", "last", "next"], () => ({ sy: 0, sxy: 0, count: 0 }),
      (i, out, s) => {
        if ((mask && !mask[i]) || !finite(x[i])) { s.sy = 0; s.sxy = 0; s.count = 0; return; }
        if (s.count < window) { s.sy += x[i]; s.sxy += s.count * x[i]; s.count++; }
        else {
          const old = x[i - window], previousSum = s.sy;
          s.sy = s.sy - old + x[i];
          s.sxy = s.sxy - (previousSum - old) + (window - 1) * x[i];
        }
        if (s.count < window) return;
        const m = (s.sxy - center * s.sy) / den, mean = s.sy / window;
        out.slope[i] = m; out.last[i] = mean + m * center; out.next[i] = mean + m * (window - center);
      },
    );
  }
  let sy = 0, sxy = 0, count = 0;
  for (let i = 0; i < n; i++) {
    const ok = finite(x[i]) && (!mask || mask[i] === 1);
    if (!ok) { sy = 0; sxy = 0; count = 0; continue; }
    if (count < window) { sy += x[i]; sxy += count * x[i]; count++; }
    else {
      const old = x[i - window];
      const prevSum = sy;
      sy = sy - old + x[i];
      sxy = sxy - (prevSum - old) + (window - 1) * x[i];
    }
    if (count < window) continue;
    const m = (sxy - center * sy) / den, mean = sy / window;
    slope[i] = m;
    last[i] = mean + m * center;
    next[i] = mean + m * (window - center);
  }
  return { slope, last, next };
}

function validMask(k: SeriesCache): Int8Array {
  return k.memo("research6:valid", () => {
    const b = k.b, out = new Int8Array(b.n);
    if (k.streamMath) return k.streamMath.run<{ value: Int8Array }, null>(
      "research6:valid", b.n, ["value"], () => null,
      (i, cols) => { cols.value[i] = valid(b, i) && (i === 0 || b.t[i] - b.t[i - 1] === b.tfMin * 60_000) ? 1 : 0; },
      ["value"],
    ).value;
    for (let i = 0; i < b.n; i++) out[i] = valid(b, i) && (i === 0 || b.t[i] - b.t[i - 1] === b.tfMin * 60_000) ? 1 : 0;
    return out;
  });
}

/** Recursive indicators restart after every invalid candle or missing interval. */
function segmentedEma(k: SeriesCache, values: Float64Array, mask: Int8Array, period: number, id: string): Float64Array {
  if (k.streamMath) return k.streamMath.run<
    { value: Float64Array }, { average: number; run: number }
  >(
    `research6:ema:${id}:${period}`, values.length, ["value"], () => ({ average: NaN, run: 0 }),
    (i, out, s) => {
      if (!mask[i] || !finite(values[i])) { s.average = NaN; s.run = 0; return; }
      s.average = finite(s.average) ? 2 / (period + 1) * values[i] + (1 - 2 / (period + 1)) * s.average : values[i];
      if (++s.run >= period) out.value[i] = s.average;
    },
  ).value;
  const out = new Float64Array(values.length).fill(NaN), alpha = 2 / (period + 1);
  let average = NaN, run = 0;
  for (let i = 0; i < values.length; i++) {
    if (!mask[i] || !finite(values[i])) { average = NaN; run = 0; continue; }
    average = finite(average) ? alpha * values[i] + (1 - alpha) * average : values[i];
    run++;
    if (run >= period) out[i] = average;
  }
  return out;
}

function segmentedRsi(k: SeriesCache, b: Bars, mask: Int8Array, period: number): Float64Array {
  if (k.streamMath) return k.streamMath.run<
    { value: Float64Array }, { previous: number; gain: number; loss: number; count: number }
  >(
    `research6:rsi:${period}`, b.n, ["value"], () => ({ previous: NaN, gain: 0, loss: 0, count: 0 }),
    (i, out, s) => {
      if (!mask[i] || !finite(b.c[i])) { s.previous = NaN; s.gain = s.loss = 0; s.count = 0; return; }
      if (!finite(s.previous)) { s.previous = b.c[i]; return; }
      const change = b.c[i] - s.previous, up = Math.max(0, change), down = Math.max(0, -change);
      if (s.count < period) {
        s.gain += up; s.loss += down; s.count++;
        if (s.count === period) { s.gain /= period; s.loss /= period; }
      } else { s.gain = (s.gain * (period - 1) + up) / period; s.loss = (s.loss * (period - 1) + down) / period; }
      s.previous = b.c[i];
      if (s.count >= period) out.value[i] = s.loss === 0 ? (s.gain === 0 ? 50 : 100) : 100 - 100 / (1 + s.gain / s.loss);
    },
  ).value;
  const out = new Float64Array(b.n).fill(NaN);
  let previous = NaN, gain = 0, loss = 0, count = 0;
  for (let i = 0; i < b.n; i++) {
    if (!mask[i] || !finite(b.c[i])) { previous = NaN; gain = loss = 0; count = 0; continue; }
    if (!finite(previous)) { previous = b.c[i]; continue; }
    const change = b.c[i] - previous, up = Math.max(0, change), down = Math.max(0, -change);
    if (count < period) {
      gain += up; loss += down; count++;
      if (count === period) { gain /= period; loss /= period; }
    }
    else { gain = (gain * (period - 1) + up) / period; loss = (loss * (period - 1) + down) / period; }
    previous = b.c[i];
    if (count >= period) out[i] = loss === 0 ? (gain === 0 ? 50 : 100) : 100 - 100 / (1 + gain / loss);
  }
  return out;
}

function segmentedMacdHist(k: SeriesCache, values: Float64Array, mask: Int8Array): Float64Array {
  const fast = segmentedEma(k, values, mask, 12, "macd-fast"), slow = segmentedEma(k, values, mask, 26, "macd-slow");
  const line = new Float64Array(values.length).fill(NaN), lineMask = new Int8Array(values.length);
  for (let i = 0; i < values.length; i++) if (finite(fast[i], slow[i])) { line[i] = fast[i] - slow[i]; lineMask[i] = 1; }
  const signal = segmentedEma(k, line, lineMask, 9, "macd-signal"), out = new Float64Array(values.length).fill(NaN);
  for (let i = 0; i < values.length; i++) if (finite(line[i], signal[i])) out[i] = line[i] - signal[i];
  return out;
}

function segmentedAtr(k: SeriesCache, period: number): Float64Array {
  return k.memo(`research6:atr:${period}`, () => {
    const b = k.b, mask = validMask(k), out = new Float64Array(b.n).fill(NaN);
    if (k.streamMath) return k.streamMath.run<
      { value: Float64Array }, { previous: number; average: number; count: number }
    >(
      `research6:atr:${period}`, b.n, ["value"], () => ({ previous: NaN, average: 0, count: 0 }),
      (i, cols, s) => {
        if (!mask[i]) { s.previous = NaN; s.average = 0; s.count = 0; return; }
        const tr = finite(s.previous) ? Math.max(b.h[i] - b.l[i], Math.abs(b.h[i] - s.previous), Math.abs(b.l[i] - s.previous)) : b.h[i] - b.l[i];
        if (s.count < period) { s.average += tr; s.count++; if (s.count === period) s.average /= period; }
        else s.average = (s.average * (period - 1) + tr) / period;
        s.previous = b.c[i];
        if (s.count >= period) cols.value[i] = s.average;
      },
    ).value;
    let previous = NaN, average = 0, count = 0;
    for (let i = 0; i < b.n; i++) {
      if (!mask[i]) { previous = NaN; average = 0; count = 0; continue; }
      const tr = finite(previous) ? Math.max(b.h[i] - b.l[i], Math.abs(b.h[i] - previous), Math.abs(b.l[i] - previous)) : b.h[i] - b.l[i];
      if (count < period) {
        average += tr; count++;
        if (count === period) average /= period;
      }
      else average = (average * (period - 1) + tr) / period;
      previous = b.c[i];
      if (count >= period) out[i] = average;
    }
    return out;
  });
}

function logClose(k: SeriesCache): Float64Array {
  return k.memo("research6:log-close", () => k.streamMath
    ? k.streamMath.vector("research6:log-close", k.b.n, () => 0, (i, out) => { out[i] = k.b.c[i] > 0 ? Math.log(k.b.c[i]) : NaN; })
    : Float64Array.from(k.b.c, (x) => x > 0 ? Math.log(x) : NaN));
}

function forecastState(k: SeriesCache, c: Candidate): Int8Array {
  return k.memo(`research6:forecast:${c.window}:${c.horizon}`, () => {
    const b = k.b, n = b.n, out = new Int8Array(n), mask = validMask(k), fit = rollingFit(k, "forecast", logClose(k), c.window, mask), atr = segmentedAtr(k, 14);
    const horizon = c.horizon ?? Math.max(2, Math.round(c.window / 8));
    if (k.streamMath) return stateSeries(k, `forecast:${c.window}:${horizon}`, () => null, (i) => {
      if (!mask[i] || !finite(fit.slope[i], fit.last[i], fit.next[i], atr[i]) || !(b.c[i] > 0)) return 0;
      const predicted = fit.last[i] + fit.slope[i] * horizon;
      const change = Math.expm1(predicted - Math.log(b.c[i]));
      const threshold = Math.max(RT_COST, 0.35 * atr[i] / b.c[i] * Math.sqrt(horizon / c.window));
      if (change >= threshold && b.c[i] >= Math.exp(fit.last[i])) return 1;
      if (change <= -threshold && b.c[i] <= Math.exp(fit.last[i])) return -1;
      return 0;
    });
    for (let i = 0; i < n; i++) {
      if (!mask[i] || !finite(fit.slope[i], fit.last[i], fit.next[i], atr[i]) || !(b.c[i] > 0)) continue;
      const predicted = fit.last[i] + fit.slope[i] * horizon;
      const change = Math.expm1(predicted - Math.log(b.c[i]));
      const threshold = Math.max(RT_COST, 0.35 * atr[i] / b.c[i] * Math.sqrt(horizon / c.window));
      if (change >= threshold && b.c[i] >= Math.exp(fit.last[i])) out[i] = 1;
      else if (change <= -threshold && b.c[i] <= Math.exp(fit.last[i])) out[i] = -1;
    }
    return out;
  });
}

function geometryState(k: SeriesCache, c: Candidate): Int8Array {
  return k.memo(`research6:geometry:${c.shape}:${c.window}`, () => {
    const b = k.b, n = b.n, out = new Int8Array(n), mask = validMask(k);
    const priorHigh = k.streamMath
      ? k.streamMath.vector("research6:geo-prior-high", n, () => 0, (i, out) => { out[i] = i > 0 && mask[i] && mask[i - 1] ? Math.log(b.h[i - 1]) : NaN; })
      : new Float64Array(n).fill(NaN);
    const priorLow = k.streamMath
      ? k.streamMath.vector("research6:geo-prior-low", n, () => 0, (i, out) => { out[i] = i > 0 && mask[i] && mask[i - 1] ? Math.log(b.l[i - 1]) : NaN; })
      : new Float64Array(n).fill(NaN);
    const priorMask = k.streamMath
      ? k.streamMath.run<{ value: Int8Array }, null>("research6:geo-prior-mask", n, ["value"], () => null,
          (i, out) => { out.value[i] = i > 0 && mask[i] && mask[i - 1] ? 1 : 0; }, ["value"]).value
      : new Int8Array(n);
    if (!k.streamMath) for (let i = 1; i < n; i++) if (mask[i] && mask[i - 1]) {
      priorHigh[i] = Math.log(b.h[i - 1]); priorLow[i] = Math.log(b.l[i - 1]); priorMask[i] = 1;
    }
    const upper = rollingFit(k, "geo-upper", priorHigh, c.window, priorMask);
    const lower = rollingFit(k, "geo-lower", priorLow, c.window, priorMask);
    if (k.streamMath) return stateSeries(k, `geometry:${c.shape}:${c.window}`, () => null, (i) => {
      if (!mask[i] || !finite(upper.next[i], upper.last[i], upper.slope[i], lower.next[i], lower.last[i], lower.slope[i]) || !(b.c[i] > 0)) return 0;
      const widthNow = upper.next[i] - lower.next[i];
      const widthStart = upper.last[i] - lower.last[i] - (upper.slope[i] - lower.slope[i]) * (c.window - 1);
      const convergence = upper.slope[i] < lower.slope[i] && widthNow > 0 && widthStart > 0 && widthNow <= widthStart * 0.8;
      const top = Math.exp(upper.next[i]), bottom = Math.exp(lower.next[i]), close = b.c[i];
      if (c.shape === "triangle" && convergence) {
        if (close > top && i > 0 && mask[i - 1] && b.c[i - 1] <= Math.exp(upper.last[i])) return 1;
        if (close < bottom && i > 0 && mask[i - 1] && b.c[i - 1] >= Math.exp(lower.last[i])) return -1;
      } else if (c.shape === "channel") {
        if (upper.slope[i] > 0 && lower.slope[i] > 0 && close > top && i > 0 && mask[i - 1] && b.c[i - 1] <= Math.exp(upper.last[i])) return 1;
        if (upper.slope[i] < 0 && lower.slope[i] < 0 && close < bottom && i > 0 && mask[i - 1] && b.c[i - 1] >= Math.exp(lower.last[i])) return -1;
      }
      return 0;
    });
    for (let i = 0; i < n; i++) {
      if (!mask[i] || !finite(upper.next[i], upper.last[i], upper.slope[i], lower.next[i], lower.last[i], lower.slope[i]) || !(b.c[i] > 0)) continue;
      const widthNow = upper.next[i] - lower.next[i];
      const widthStart = upper.last[i] - lower.last[i] - (upper.slope[i] - lower.slope[i]) * (c.window - 1);
      const convergence = upper.slope[i] < lower.slope[i] && widthNow > 0 && widthStart > 0 && widthNow <= widthStart * 0.8;
      const top = Math.exp(upper.next[i]), bottom = Math.exp(lower.next[i]), close = b.c[i];
      if (c.shape === "triangle" && convergence) {
        if (close > top && i > 0 && mask[i - 1] && b.c[i - 1] <= Math.exp(upper.last[i])) out[i] = 1;
        else if (close < bottom && i > 0 && mask[i - 1] && b.c[i - 1] >= Math.exp(lower.last[i])) out[i] = -1;
      } else if (c.shape === "channel") {
        if (upper.slope[i] > 0 && lower.slope[i] > 0 && close > top && i > 0 && mask[i - 1] && b.c[i - 1] <= Math.exp(upper.last[i])) out[i] = 1;
        else if (upper.slope[i] < 0 && lower.slope[i] < 0 && close < bottom && i > 0 && mask[i - 1] && b.c[i - 1] >= Math.exp(lower.last[i])) out[i] = -1;
      }
    }
    return out;
  });
}

function trendEfficiency(k: SeriesCache, c: Candidate): Int8Array {
  return k.memo(`research6:trend-er:${c.window}`, () => {
    const b = k.b, out = new Int8Array(b.n), mask = validMask(k), log = logClose(k), e = segmentedEma(k, k.b.c, mask, Math.max(8, Math.floor(c.window / 2)), "efficiency");
    const threshold = c.params.threshold ?? 0.35;
    if (k.streamMath) return stateSeries(k, `trend-er:${c.window}:${threshold}`, () => ({ segmentStart: 0, path: 0 }), (i, s) => {
      if (!mask[i]) { s.segmentStart = i + 1; s.path = 0; return 0; }
      if (i > 0 && mask[i - 1]) s.path += Math.abs(log[i] - log[i - 1]);
      if (i - s.segmentStart > c.window && i - c.window > 0)
        s.path -= Math.abs(log[i - c.window] - log[i - c.window - 1]);
      if (i - s.segmentStart < c.window || !finite(e[i])) return 0;
      const move = log[i] - log[i - c.window];
      if (!(s.path > 0) || Math.abs(move) / s.path < threshold) return 0;
      if (move > 0 && b.c[i] >= e[i]) return 1;
      if (move < 0 && b.c[i] <= e[i]) return -1;
      return 0;
    });
    const absPrefix = new Float64Array(b.n + 1), goodPrefix = new Uint32Array(b.n + 1);
    for (let i = 0; i < b.n; i++) {
      goodPrefix[i + 1] = goodPrefix[i] + mask[i];
      absPrefix[i + 1] = absPrefix[i] + (i > 0 && mask[i] && mask[i - 1] ? Math.abs(log[i] - log[i - 1]) : 0);
    }
    for (let i = c.window; i < b.n; i++) {
      if (!mask[i] || !mask[i - c.window] || goodPrefix[i + 1] - goodPrefix[i - c.window] !== c.window + 1 || !finite(e[i])) continue;
      const move = log[i] - log[i - c.window], path = absPrefix[i + 1] - absPrefix[i - c.window + 1];
      if (!(path > 0) || Math.abs(move) / path < threshold) continue;
      if (move > 0 && b.c[i] >= e[i]) out[i] = 1;
      else if (move < 0 && b.c[i] <= e[i]) out[i] = -1;
    }
    return out;
  });
}

function confluenceState(k: SeriesCache, c: Candidate): Int8Array {
  return k.memo(`research6:multi:${c.window}:${c.quorum}`, () => {
    const b = k.b, n = b.n, out = new Int8Array(n), mask = validMask(k), forecast = forecastState(k, { ...c, window: c.window, horizon: Math.max(2, Math.round(c.window / 8)) });
    const fast = segmentedEma(k, b.c, mask, Math.max(6, Math.floor(c.window / 2)), "multi-fast");
    const slow = segmentedEma(k, b.c, mask, c.window * 2, "multi-slow");
    const rsi = segmentedRsi(k, b, mask, 14), macd = segmentedMacdHist(k, b.c, mask);
    const flowPrefix = new Float64Array(n + 1), volPrefix = new Float64Array(n + 1), goodPrefix = new Uint32Array(n + 1);
    if (k.streamMath) return stateSeries(k, `multi:${c.window}:${c.quorum}`, () => ({ flow: 0, volume: 0, valid: 0, segmentStart: 0 }), (i, s) => {
      if (!mask[i]) { s.flow = s.volume = s.valid = 0; s.segmentStart = i + 1; return 0; }
      const range = b.h[i] - b.l[i], value = range > 0 ? (2 * b.c[i] - b.h[i] - b.l[i]) / range * b.v[i] : 0;
      s.flow += value; s.volume += b.v[i]; s.valid++;
      if (i - c.window >= s.segmentStart && mask[i - c.window]) {
        const oldRange = b.h[i - c.window] - b.l[i - c.window];
        s.flow -= oldRange > 0 ? (2 * b.c[i - c.window] - b.h[i - c.window] - b.l[i - c.window]) / oldRange * b.v[i - c.window] : 0;
        s.volume -= b.v[i - c.window]; s.valid--;
      }
      if (s.valid !== c.window || !mask[i] || !finite(fast[i], slow[i], rsi[i], macd[i])) return 0;
      const flow = s.volume > 0 ? s.flow / s.volume : 0;
      const votes = [sign(fast[i] - slow[i]), forecast[i], rsi[i] >= 55 ? 1 : rsi[i] <= 45 ? -1 : 0,
        sign(macd[i]), flow >= 0.1 ? 1 : flow <= -0.1 ? -1 : 0];
      const up = votes.filter((x) => x === 1).length, down = votes.filter((x) => x === -1).length;
      return up >= (c.quorum ?? 3) ? 1 : down >= (c.quorum ?? 3) ? -1 : 0;
    });
    for (let i = 0; i < n; i++) {
      const range = b.h[i] - b.l[i], flow = mask[i] && range > 0 ? (2 * b.c[i] - b.h[i] - b.l[i]) / range * b.v[i] : 0;
      flowPrefix[i + 1] = flowPrefix[i] + flow; volPrefix[i + 1] = volPrefix[i] + (mask[i] ? b.v[i] : 0);
      goodPrefix[i + 1] = goodPrefix[i] + mask[i];
    }
    for (let i = 1; i < n; i++) {
      if (!mask[i] || goodPrefix[i + 1] - goodPrefix[Math.max(0, i - c.window + 1)] !== Math.min(c.window, i + 1) || !finite(fast[i], slow[i], rsi[i], macd[i])) continue;
      const start = Math.max(0, i - c.window + 1), vol = volPrefix[i + 1] - volPrefix[start];
      const flow = vol > 0 ? (flowPrefix[i + 1] - flowPrefix[start]) / vol : 0;
      const votes = [sign(fast[i] - slow[i]), forecast[i], rsi[i] >= 55 ? 1 : rsi[i] <= 45 ? -1 : 0,
        sign(macd[i]), flow >= 0.1 ? 1 : flow <= -0.1 ? -1 : 0];
      const up = votes.filter((x) => x === 1).length, down = votes.filter((x) => x === -1).length;
      if (up >= (c.quorum ?? 3)) out[i] = 1;
      else if (down >= (c.quorum ?? 3)) out[i] = -1;
    }
    return out;
  });
}

function methodState(k: SeriesCache, c: Candidate): Int8Array {
  if (c.method.startsWith("pat-")) return patternState(k, c);
  if (c.method.startsWith("fib-")) return fibonacciState(k, c);
  if (c.method === "forecast-ols") return forecastState(k, c);
  if (c.method.startsWith("geo-")) return geometryState(k, c);
  if (c.method.startsWith("multi-")) return confluenceState(k, c);
  return trendEfficiency(k, c);
}

function microState(k: SeriesCache, c: Candidate, tfs: readonly number[]): Int8Array {
  const anchor = Math.min(...tfs);
  if (k.b.tfMin !== anchor) return new Int8Array(k.b.n);
  return k.memo(`research6:micro:${c.method}:${c.window}:${c.pivot}:${c.level}:${c.quorum}:${tfs.join("x")}`, () => {
    const out = Int8Array.from(methodState(k, c));
    for (const tf of tfs) {
      if (tf === anchor) continue;
      const { k: higher, map } = k.htf(tf / anchor), higherState = methodState(higher, c);
      for (let i = 0; i < out.length; i++) {
        const j = map[i];
        if (out[i] && (j < 0 || higherState[j] !== out[i] ||
          k.b.t[i] + anchor * 60_000 - (higher.b.t[j] + tf * 60_000) >= tf * 60_000)) out[i] = 0;
      }
    }
    return out;
  });
}

function microCandidate(tfs: readonly number[], def: (typeof microMethods)[number], profile: (typeof MICRO_PROFILES)[number]): Candidate {
  const window = profile.window;
  const horizon = Math.max(2, Math.round(window / 6));
  const id = `micro-${tfs.join("x")}-${def.method}-${profile.id}`;
  return {
    id, kind: def.kind, label: `Micro · ${def.method} · ${profile.id} · ${tfs.join("+")}m`, method: def.method,
    params: { window, pivot: profile.pivot, tolerance: profile.tolerance, horizon, level: def.level ?? 0.5,
      quorum: def.quorum ?? 3, timeframes: tfs.length }, window, pivot: profile.pivot,
    tolerance: profile.tolerance, level: def.level, horizon, quorum: def.quorum, shape: def.shape,
  };
}

export function research6Specs(): IndicationSpec[] {
  const out: IndicationSpec[] = [];
  for (const candidate of standard)
    out.push({ id: candidate.id, kind: candidate.kind, label: candidate.label, params: candidate.params,
      fn: (k) => methodState(k, candidate) });
  for (const tfs of RESEARCH6_MICRO_SUBSETS)
    for (const def of microMethods)
      for (const profile of MICRO_PROFILES) {
        const candidate = microCandidate(tfs, def, profile);
        out.push({ id: candidate.id, kind: candidate.kind, label: candidate.label, params: candidate.params,
          fn: (k) => microState(k, candidate, tfs) });
      }
  return out;
}
