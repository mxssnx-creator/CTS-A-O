// CTS-K-N 6ebff20 range-indication-grids. Signal thresholds are price moves.
// The execution ledger alone charges fees and applies Block volume.
import type { IndicationSpec } from "./registry.ts";

import { directionFor, observeMinute, signalProfile } from "../../../shared/cts-trend-breakout/signals.mjs";
const profiles: NonNullable<ReturnType<typeof signalProfile>>[] = [];
const profileIndices = new Map<string, number>();
const bands = [
  ["micro", "mc", 8, 2, 3, 0.10, 0.20],
  ["minimal", "mn", 10, 2, 3, 0.096, 0.28],
  ["short", "sh", 12, 3, 5, 0.07, 0.35],
] as const;
const ranges = new Map<string,string>();
export const continuationSpecs: IndicationSpec[] = bands.flatMap(([band, tag, span, thin, intense, impulse, trend]) =>
  [thin, intense].map((period, index): IndicationSpec => {
    const density = index ? "intense" : "thin";
    const id = (band === "micro" ? "micro-1" : band) + "-kn-" + density;
    ranges.set(id, tag);
    return {
      id, kind: tag === "mc" ? "micro" : "trend", label: "CTS-K-N · " + band + " continuation · " + density,
      params: { span, period, impulse, trend },
      fn(cache) {
        const { n, c } = cache.b;
        const out = new Int8Array(n), rsi = cache.rsi(period);
        for (let i = span + 2; i < n; ++i) {
          const a = c[i-2], b = c[i-1], p = c[i], ref = c[i-span];
          if (!(a > 0 && b > 0 && p > 0 && ref > 0)) continue;
          const sign = p > b && b > a ? 1 : p < b && b < a ? -1 : 0;
          if (sign && (p-a)*sign/a*100 >= impulse && (p-ref)*sign/ref*100 >= trend &&
              (rsi[i]-50)*sign >= 0) out[i] = sign;
        }
        return out;
      }
    };
  }));
export const continuationRange = (base: string) => ranges.get(base);

// CTS-K-N measured these six profiles on the short side. Run the original signal
// in both directions here. Neither side inherits a qualification from that study.
// A single minute stream updates the shared UTC buckets for all confirmations.
const knShortProfiles = [
  "breakout/10/1+5/recent-return", "trend/40/1/drawdown-recovery-strict",
  "breakout/10/5+15/plain", "trend/10/5+15+30/efficiency-strict",
  "breakout/20/1/recent-activity", "trend/10/5+15/efficiency-strict",
].map(key => ({ key, id: "short-kn-" + key.replace(/[+/]/g, "-"), range: "sh", project: "CTS-K-N" }));

// CTS-C Stable-02 native-c-candidates: both had net-positive settled short samples in both
// baseline windows. The Micro activity breakout also passed both 0.16% stress windows.
const cProfiles = [
  { key: "breakout/20/1/recent-activity", id: "micro-1-c-break-activity-20", range: "mc", project: "CTS-C" },
  { key: "trend/10/5+15+30/efficiency-strict", id: "minimal-c-efficiency-confirmed-10", range: "mn", project: "CTS-C" },
] as const;
export const CTS_C_CONFIRMED_FOCUS = cProfiles.map(({ id }) => `follow|${id}@m1`);

const confirmedSpecs: IndicationSpec[] = [...knShortProfiles, ...cProfiles].map(({ key, id, range, project }) => {
  let index = profileIndices.get(key);
  if (index === undefined) {
    const profile = signalProfile(key);
    if (!profile) throw new Error("Missing " + project + " profile " + key);
    index = profiles.length;
    profiles.push(profile);
    profileIndices.set(key, index);
  }
  const profile = profiles[index];
  ranges.set(id, range);
  return {
    id, kind: range === "mc" ? "micro" : profile.family === "trend" ? "trend" : "break", label: project + " · " + key,
    params:{period:profile.period,anchor:1},
    fn(cache) {
      const b = cache.b;
      if (b.tfMin !== 1) return new Int8Array(b.n);
      return cache.memo("cts:confirmed-minute",()=>{
        const series = profiles.map(()=>new Int8Array(b.n));
        let state = {};
        for(let i=0;i<b.n;i++) {
          const timestamp=b.t[i], open=b.o[i], high=b.h[i], low=b.l[i], close=b.c[i], volume=b.v[i];
          if (timestamp%60000 !== 0 || ![open,high,low,close].every(x=>Number.isFinite(x)&&x>0) ||
              !Number.isFinite(volume) || volume<0 || high<Math.max(open,close) || low>Math.min(open,close)) {
            state={};
            continue;
          }
          observeMinute(state,{timestamp,open,high,low,close,volume});
          for(let j=0;j<profiles.length;j++) series[j][i]=directionFor(state,profiles[j]);
        }
        return series;
      })[index];
    }
  };
});
export const measuredShortSpecs = confirmedSpecs.slice(0, knShortProfiles.length);
export const ctsCConfirmedSpecs = confirmedSpecs.slice(knShortProfiles.length);
const confirmedIds = new Set(confirmedSpecs.map(spec => spec.id));
export const isConfirmedMinute = (base: string) => confirmedIds.has(base);
export const KN_INDICATION_IDS = [...continuationSpecs, ...measuredShortSpecs].map(spec => spec.id);
