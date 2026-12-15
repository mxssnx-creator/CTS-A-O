// RSI, Parabolic SAR, Bollinger, ADX/trend and reversal candidates added 2026-12-15.
// Every identity is causal, uses completed candles, and still has to pass the normal exact-set gates.
import type { IndicationKind } from "../domain/types.ts";
import type { IndicationSpec } from "./registry.ts";
import type { SeriesCache } from "./cache.ts";
import { trendReversalAt, REVERSAL_TACTICS } from "../../../shared/cts-reversal/reversal.ts";
import { RESEARCH6_MICRO_SUBSETS } from "./research6.ts";

type Method =
  | "rsi-revert" | "rsi-momentum" | "rsi-center" | "rsi-divergence"
  | "psar-state" | "psar-flip" | "bb-reentry" | "bb-squeeze"
  | "adx-trend" | "ema-cross" | "ema-pullback" | "reversal"
  | "micro-rsi" | "micro-psar" | "micro-bb" | "micro-adx" | "micro-ema" | "micro-reversal";

interface Candidate {
  id: string;
  kind: IndicationKind;
  label: string;
  method: Method;
  params: Record<string, number>;
  period?: number;
  low?: number;
  high?: number;
  level?: number;
  look?: number;
  step?: number;
  maximum?: number;
  deviation?: number;
  threshold?: number;
  fast?: number;
  slow?: number;
  tactic?: (typeof REVERSAL_TACTICS)[number]["id"];
  squeezeWindow?: number;
  timeframes?: readonly number[];
}

const standard: Candidate[] = [];
const add = (candidate: Candidate) => standard.push(candidate);

// RSI: explicit Wilder periods, symmetric re-entry/momentum transitions and divergence horizons.
for (const [period, low, high] of [[7, 20, 80], [7, 25, 75], [14, 25, 75], [14, 30, 70], [21, 30, 70], [21, 35, 65]] as const)
  add({ id: `rsi-cross-revert-${period}-${low}-${high}`, kind: "rsi", label: `RSI ${period} oversold/overbought re-entry ${low}/${high}`,
    method: "rsi-revert", params: { period, low, high }, period, low, high });
for (const [period, level] of [[7, 55], [7, 60], [14, 55], [14, 60], [21, 55], [21, 60]] as const)
  add({ id: `rsi-cross-momentum-${period}-${level}`, kind: "rsi", label: `RSI ${period} momentum cross ${level}/${100 - level}`,
    method: "rsi-momentum", params: { period, level }, period, level });
for (const period of [7, 14, 21] as const)
  add({ id: `rsi-center-cross-${period}`, kind: "rsi", label: `RSI ${period} centerline cross`,
    method: "rsi-center", params: { period, level: 50 }, period, level: 50 });
for (const look of [7, 14, 21] as const)
  add({ id: `rsi-divergence-${look}`, kind: "rsi", label: `RSI 14 price divergence · ${look} bars`,
    method: "rsi-divergence", params: { period: 14, look, delta: 4 }, period: 14, look });

// PSAR acceleration and maximum are separate source identities; state and flip-event use are also separate.
for (const [step, maximum] of [[0.01, 0.1], [0.01, 0.2], [0.02, 0.1], [0.02, 0.2], [0.02, 0.3], [0.03, 0.2], [0.04, 0.3]] as const)
  for (const [method, suffix, label] of [["psar-state", "state", "trend state"], ["psar-flip", "flip", "confirmed flip"]] as const)
    add({ id: `psar-${suffix}-${step}-${maximum}`, kind: "sar", label: `PSAR ${label} · step ${step}, max ${maximum}`,
      method, params: { step, maximum }, step, maximum });

// Bollinger: close re-entry after an outside excursion and a prior compressed-width breakout.
for (const period of [10, 20, 30] as const)
  for (const deviation of [1.5, 2, 2.5] as const)
    for (const [method, suffix, label] of [["bb-reentry", "reentry", "band re-entry"], ["bb-squeeze", "squeeze", "squeeze breakout"]] as const)
      add({ id: `bb-${suffix}-${period}-${deviation}`, kind: "bollinger", label: `Bollinger ${period} × ${deviation} ${label}`,
        method, params: { period, deviation, squeezeWindow: 20 }, period, deviation, squeezeWindow: 20 });

// ADX is a trend-strength filter, not a directional forecast; +DI/-DI supplies the side.
for (const period of [7, 14, 21] as const)
  for (const threshold of [15, 20, 25, 30] as const)
    add({ id: `adx-di-${period}-${threshold}`, kind: "trend", label: `ADX ${period} ≥ ${threshold} with DI direction`,
      method: "adx-trend", params: { period, threshold }, period, threshold });

// EMA cross and pullback entries use the same causal EMA implementation as the existing trend catalog.
for (const [fast, slow] of [[5, 13], [9, 21], [12, 26], [20, 50]] as const)
  add({ id: `ema-cross-${fast}-${slow}`, kind: "trend", label: `EMA ${fast}/${slow} confirmed cross`,
    method: "ema-cross", params: { fast, slow }, fast, slow });
for (const [fast, slow] of [[5, 20], [9, 21], [20, 50]] as const)
  add({ id: `ema-pullback-${fast}-${slow}`, kind: "trend", label: `EMA ${fast}/${slow} trend pullback reclaim`,
    method: "ema-pullback", params: { fast, slow }, fast, slow });

// Expand all seven existing reversal tactics onto three additional, independently testable windows.
for (const { id: tactic, label } of REVERSAL_TACTICS)
  for (const period of [8, 12, 24] as const)
    add({ id: `trend-reversal-${tactic}-v2-${period}`, kind: "trend-reversal", label: `${label} · ${period} bars`,
      method: "reversal", params: { period }, period, tactic });

const microProfiles = ["fast", "selective"] as const;
type MicroProfile = (typeof microProfiles)[number];
const microMethods: readonly { method: Candidate["method"]; kind: IndicationKind; label: string }[] = [
  { method: "micro-rsi", kind: "rsi", label: "RSI momentum cross" },
  { method: "micro-psar", kind: "sar", label: "PSAR flip" },
  { method: "micro-bb", kind: "bollinger", label: "Bollinger squeeze breakout" },
  { method: "micro-adx", kind: "trend", label: "ADX and DI trend" },
  { method: "micro-ema", kind: "trend", label: "EMA trend" },
  { method: "micro-reversal", kind: "trend-reversal", label: "RSI reversal" },
];

function microCandidate(tfs: readonly number[], def: (typeof microMethods)[number], profile: MicroProfile): Candidate {
  const fast = profile === "fast";
  const params: Record<string, number> = { timeframes: tfs.length, profile: fast ? 1 : 2 };
  const fields: Partial<Candidate> = {};
  if (def.method === "micro-rsi") Object.assign(fields, { period: fast ? 7 : 14, level: fast ? 55 : 60 });
  else if (def.method === "micro-psar") Object.assign(fields, { step: fast ? 0.04 : 0.02, maximum: 0.2 });
  else if (def.method === "micro-bb") Object.assign(fields, { period: fast ? 20 : 30, deviation: 2, squeezeWindow: fast ? 20 : 40 });
  else if (def.method === "micro-adx") Object.assign(fields, { period: fast ? 7 : 14, threshold: fast ? 20 : 25 });
  else if (def.method === "micro-ema") Object.assign(fields, { fast: fast ? 5 : 12, slow: fast ? 20 : 26 });
  else Object.assign(fields, { period: fast ? 6 : 16, tactic: "rsi" as const });
  for (const key of ["period", "level", "step", "maximum", "deviation", "squeezeWindow", "threshold", "fast", "slow"] as const) {
    const value = fields[key];
    if (typeof value === "number") params[key] = value;
  }
  const name = def.method.replace(/^micro-/, "");
  return {
    id: `micro-${tfs.join("x")}-${name}-${profile}`, kind: def.kind,
    label: `Micro · ${def.label} · ${profile} · ${tfs.join("+")}m`, method: def.method,
    params, ...fields, timeframes: tfs,
  };
}

const micros = RESEARCH6_MICRO_SUBSETS.flatMap((tfs) =>
  microMethods.flatMap((def) => microProfiles.map((profile) => microCandidate(tfs, def, profile))),
);
export const RESEARCH7_STANDARD_CANDIDATES: readonly Candidate[] = standard;
export const RESEARCH7_MICRO_CANDIDATES: readonly Candidate[] = micros;
export const RESEARCH7_STANDARD_IDS = standard.map(({ id }) => id);
export const RESEARCH7_MICRO_IDS = micros.map(({ id }) => id);
export const RESEARCH7_IDS = [...RESEARCH7_STANDARD_IDS, ...RESEARCH7_MICRO_IDS];

const finite = (...xs: number[]) => xs.every(Number.isFinite);
const sign = (x: number) => x > 0 ? 1 : x < 0 ? -1 : 0;

function stateSeries(k: SeriesCache, key: string, step: (i: number) => number): Int8Array {
  if (k.streamMath) return k.streamMath.run<{ value: Int8Array }, null>(
    `research7:${key}`, k.b.n, ["value"], () => null,
    (i, out) => { const x = step(i); out.value[i] = finite(x) ? sign(x) : 0; }, ["value"],
  ).value;
  const out = new Int8Array(k.b.n);
  for (let i = 0; i < out.length; i++) { const x = step(i); out[i] = finite(x) ? sign(x) : 0; }
  return out;
}

function carriedStateSeries<S>(
  k: SeriesCache,
  key: string,
  initial: () => S,
  step: (i: number, state: S) => number,
): Int8Array {
  if (k.streamMath) return k.streamMath.run<{ value: Int8Array }, S>(
    `research7:${key}`, k.b.n, ["value"], initial,
    (i, out, state) => { const x = step(i, state); out.value[i] = finite(x) ? sign(x) : 0; }, ["value"],
  ).value;
  const out = new Int8Array(k.b.n), state = initial();
  for (let i = 0; i < out.length; i++) { const x = step(i, state); out[i] = finite(x) ? sign(x) : 0; }
  return out;
}

function methodState(k: SeriesCache, c: Candidate): Int8Array {
  const b = k.b, n = b.n, id = c.id;
  return k.memo(`research7:source:${id}`, () => {
    const rsiPeriod = c.period ?? 14;
    if (c.method === "rsi-revert" || c.method === "rsi-momentum" || c.method === "rsi-center" || c.method === "micro-rsi") {
      const r = k.rsi(rsiPeriod);
      return stateSeries(k, id, (i) => {
        if (i < 1 || !finite(r[i - 1], r[i])) return 0;
        if (c.method === "rsi-revert") return r[i - 1] < (c.low ?? 30) && r[i] >= (c.low ?? 30) ? 1 :
          r[i - 1] > (c.high ?? 70) && r[i] <= (c.high ?? 70) ? -1 : 0;
        const level = c.method === "rsi-center" ? 50 : c.level ?? 55;
        if (c.method === "micro-rsi") return r[i] > level ? 1 : r[i] < 100 - level ? -1 : 0;
        return r[i - 1] <= level && r[i] > level ? 1 : r[i - 1] >= 100 - level && r[i] < 100 - level ? -1 : 0;
      });
    }
    if (c.method === "rsi-divergence") {
      const r = k.rsi(rsiPeriod), look = c.look ?? 14;
      return stateSeries(k, id, (i) => {
        if (i < look || !finite(r[i], r[i - look], b.c[i], b.c[i - look])) return 0;
        if (b.c[i] < b.c[i - look] && r[i] > r[i - look] + 4 && r[i] < 50) return 1;
        if (b.c[i] > b.c[i - look] && r[i] < r[i - look] - 4 && r[i] > 50) return -1;
        return 0;
      });
    }
    if (c.method === "psar-state" || c.method === "psar-flip" || c.method === "micro-psar") {
      const d = k.psar(c.step ?? 0.02, c.maximum ?? 0.2).dir;
      return stateSeries(k, id, (i) => c.method === "psar-state" || c.method === "micro-psar"
        ? d[i] : i > 0 && d[i] !== d[i - 1] ? d[i] : 0);
    }
    if (c.method === "bb-reentry" || c.method === "bb-squeeze" || c.method === "micro-bb") {
      const { mid, up, lo, width } = k.bb(c.period ?? 20, c.deviation ?? 2);
      const squeezeWindow = c.squeezeWindow ?? 20;
      const compressedBefore = (i: number) => {
        if (i < squeezeWindow + 2 || !finite(width[i - 1])) return false;
        let priorWidth = 0;
        for (let j = i - squeezeWindow - 1; j <= i - 2; j++) {
          if (!finite(width[j])) return false;
          priorWidth += width[j];
        }
        return width[i - 1] <= (priorWidth / squeezeWindow) * 0.8;
      };
      if (c.method === "micro-bb") return carriedStateSeries(k, id, () => ({ direction: 0 }), (i, state) => {
        if (i >= 2 && finite(up[i], up[i - 1], lo[i], lo[i - 1], mid[i], b.c[i], b.c[i - 1]) &&
          compressedBefore(i)) {
          if (b.c[i - 1] <= up[i - 1] && b.c[i] > up[i]) state.direction = 1;
          else if (b.c[i - 1] >= lo[i - 1] && b.c[i] < lo[i]) state.direction = -1;
        }
        if (state.direction > 0 && b.c[i] < mid[i] || state.direction < 0 && b.c[i] > mid[i])
          state.direction = 0;
        return state.direction;
      });
      return stateSeries(k, id, (i) => {
        if (i < 2 || !finite(up[i], up[i - 1], lo[i], lo[i - 1], b.c[i], b.c[i - 1], b.h[i - 1], b.l[i - 1])) return 0;
        if (c.method === "bb-reentry") {
          if ((b.l[i - 1] < lo[i - 1] || b.c[i - 1] < lo[i - 1]) && b.c[i] >= lo[i]) return 1;
          if ((b.h[i - 1] > up[i - 1] || b.c[i - 1] > up[i - 1]) && b.c[i] <= up[i]) return -1;
          return 0;
        }
        const compressed = compressedBefore(i);
        if (!compressed) return 0;
        return b.c[i - 1] <= up[i - 1] && b.c[i] > up[i] ? 1 :
          b.c[i - 1] >= lo[i - 1] && b.c[i] < lo[i] ? -1 : 0;
      });
    }
    if (c.method === "adx-trend" || c.method === "micro-adx") {
      const { adx, pdi, mdi } = k.dmi(c.period ?? 14), threshold = c.threshold ?? 20;
      return stateSeries(k, id, (i) => finite(adx[i], pdi[i], mdi[i]) && adx[i] >= threshold ? pdi[i] - mdi[i] : 0);
    }
    if (c.method === "ema-cross" || c.method === "ema-pullback" || c.method === "micro-ema") {
      const fast = k.ema(c.fast ?? 9), slow = k.ema(c.slow ?? 21), close = b.c;
      return stateSeries(k, id, (i) => {
        if (!finite(fast[i], slow[i], close[i])) return 0;
        if (c.method === "micro-ema") return fast[i] - slow[i];
        if (c.method === "ema-cross" && (i < 1 || !finite(fast[i - 1], slow[i - 1])))
          return fast[i] - slow[i];
        if (i < 1 || !finite(fast[i - 1], slow[i - 1], close[i - 1])) return 0;
        if (c.method === "ema-pullback") {
          return fast[i] > slow[i] && close[i - 1] <= fast[i - 1] && close[i] > fast[i] ? 1 :
            fast[i] < slow[i] && close[i - 1] >= fast[i - 1] && close[i] < fast[i] ? -1 : 0;
        }
        return fast[i - 1] <= slow[i - 1] && fast[i] > slow[i] ? 1 :
          fast[i - 1] >= slow[i - 1] && fast[i] < slow[i] ? -1 : 0;
      });
    }
    if (c.method === "micro-reversal") return carriedStateSeries(k, id,
      () => ({ direction: 0, age: 0 }), (i, state) => {
        const event = trendReversalAt(b, i, c.period ?? 10, c.tactic ?? "rsi", b.tfMin * 60_000);
        if (event) { state.direction = event; state.age = 0; }
        else if (state.direction && ++state.age > (c.period ?? 10) * 3) state.direction = 0;
        return state.direction;
      });
    if (c.method === "reversal")
      return stateSeries(k, id, (i) => trendReversalAt(b, i, c.period ?? 10, c.tactic ?? "rsi", b.tfMin * 60_000));
    return new Int8Array(n);
  });
}

function candidateState(k: SeriesCache, c: Candidate): Int8Array {
  const tfs = c.timeframes;
  if (!tfs?.length) return methodState(k, c);
  const anchor = Math.min(...tfs);
  if (k.b.tfMin !== anchor) return new Int8Array(k.b.n);
  return k.memo(`research7:micro:${c.id}`, () => {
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

export function research7Specs(): IndicationSpec[] {
  return [...standard, ...micros].map((c) => ({
    id: c.id, kind: c.kind, label: c.label, params: c.params, fn: (k) => candidateState(k, c),
  }));
}
