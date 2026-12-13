import type { IndicationSpec } from "./registry.ts";

const PERIOD = 20;
const EFFICIENCY = 0.3;
const ADX_FLOOR = 20;

/** CTS-C Stable-02 technicalSignal, evaluated only on completed one-minute bars.
 * The archived Micro candidates use position_cost_step 20 as their source period.
 */
function source(kind: "efficiency" | "adx"): IndicationSpec {
  return {
    id: `micro-1-c-trend-${kind}-20`,
    kind: "micro",
    label: `CTS-C · Micro trend ${kind.toUpperCase()} · 1m`,
    params: { period: PERIOD, anchor: 1, ...(kind === "adx" ? { minAdx: ADX_FLOOR } : { efficiency: EFFICIENCY }) },
    fn(cache) {
      const { c, h, l, n, tfMin } = cache.b;
      const out = new Int8Array(n);
      if (tfMin !== 1 || n <= PERIOD) return out;
      let fast = c[0], slow = c[0];
      let plus = 0, minus = 0, dxSum = 0, dxCount = 0, adx = 0, distance = 0;
      for (let i = 1; i < n; i++) {
        const previousSlow = slow;
        fast += 2 / (PERIOD + 1) * (c[i] - fast);
        slow += 2 / (2 * PERIOD + 1) * (c[i] - slow);
        if (kind === "adx") {
          const up = h[i] - h[i - 1], down = l[i - 1] - l[i];
          const addPlus = up > down && up > 0 ? up : 0;
          const addMinus = down > up && down > 0 ? down : 0;
          if (i <= PERIOD) {
            plus += addPlus / PERIOD;
            minus += addMinus / PERIOD;
          } else {
            plus = (plus * (PERIOD - 1) + addPlus) / PERIOD;
            minus = (minus * (PERIOD - 1) + addMinus) / PERIOD;
          }
          if (i < PERIOD) continue;
          const total = plus + minus;
          const dx = total ? 100 * Math.abs(plus - minus) / total : 0;
          if (dxCount < PERIOD) {
            dxSum += dx;
            if (++dxCount < PERIOD) continue;
            adx = dxSum / PERIOD;
          } else {
            adx = (adx * (PERIOD - 1) + dx) / PERIOD;
          }
          if (adx < ADX_FLOOR) continue;
        } else {
          distance += Math.abs(c[i] - c[i - 1]);
          if (i > PERIOD) distance -= Math.abs(c[i - PERIOD] - c[i - PERIOD - 1]);
          if (i < PERIOD || distance <= 0 || Math.abs(c[i] - c[i - PERIOD]) / distance < EFFICIENCY) continue;
        }
        if (fast > slow && slow > previousSlow && c[i] > fast && (kind === "efficiency" || plus > minus))
          out[i] = 1;
        else if (fast < slow && slow < previousSlow && c[i] < fast && (kind === "efficiency" || minus > plus))
          out[i] = -1;
      }
      return out;
    },
  };
}

export const microCtsCSpecs = [source("efficiency"), source("adx")];
