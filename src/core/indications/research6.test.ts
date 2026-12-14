import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Bars, Candle } from "../domain/types.ts";
import { barsFromCandles, syntheticCandles } from "../market/bars.ts";
import { allCombos } from "../pipeline/pipeline.ts";
import { DEFAULT_SETTINGS } from "../config.ts";
import { SeriesCache } from "./cache.ts";
import { INDICATION_BY_ID, indicationState, laneOf } from "./registry.ts";
import { microAnchorTf } from "./micro-family.ts";
import { StreamMath } from "./stream-math.ts";
import {
  RESEARCH6_IDS,
  RESEARCH6_MICRO_IDS,
  RESEARCH6_STANDARD_IDS,
} from "./research6.ts";

const T0 = Date.UTC(2026, 10, 1);
type PriceBar = { c: number; h?: number; l?: number; o?: number; v?: number };
const candles = (tf: number, values: readonly { c: number; h?: number; l?: number; o?: number; v?: number }[]): Candle[] =>
  values.map((x, i) => ({
    t: T0 + i * tf * 60_000,
    o: x.o ?? x.c - 0.02,
    h: x.h ?? x.c + 0.05,
    l: x.l ?? x.c - 0.05,
    c: x.c,
    v: x.v ?? 100,
  }));
const flat = (n: number, price = 100): PriceBar[] => Array.from({ length: n }, (_, i) => ({ c: price + (i % 2 ? 0.02 : -0.02), h: price + 0.1, l: price - 0.1 }));
const mirror = (xs: Candle[]): Candle[] => {
  const k = 2 * Math.max(...xs.map((x) => x.h));
  return xs.map((x) => ({ t: x.t, o: k - x.o, h: k - x.l, l: k - x.h, c: k - x.c, v: x.v }));
};
const state = (id: string, tf: number, xs: Candle[]) => {
  const b: Bars = barsFromCandles("TEST-USDT", tf, xs);
  return INDICATION_BY_ID.get(id)!.fn(new SeriesCache(b));
};
const prefix = (b: Bars, n: number): Bars => ({ ...b, n, t: b.t.slice(0, n), o: b.o.slice(0, n), h: b.h.slice(0, n), l: b.l.slice(0, n), c: b.c.slice(0, n), v: b.v.slice(0, n) });

describe("research indication families v6", () => {
  it("registers each ordinary and first-class Micro identity in a distinct family", () => {
    assert.equal(new Set(RESEARCH6_IDS).size, RESEARCH6_IDS.length);
    assert.equal(RESEARCH6_IDS.length, RESEARCH6_STANDARD_IDS.length + RESEARCH6_MICRO_IDS.length);
    const kinds = new Set(["pattern", "fibonacci", "forecast", "geometry", "confluence", "trend"]);
    for (const id of RESEARCH6_IDS) {
      const def = INDICATION_BY_ID.get(id);
      assert.ok(def, id);
      assert.ok(kinds.has(def.kind), `${id} kind=${def.kind}`);
      assert.ok(def.label.length > 4, id);
      if (id.startsWith("micro-")) {
        assert.ok(microAnchorTf(id), id);
        assert.equal(laneOf(id).tf, null);
      }
    }
    for (const id of RESEARCH6_IDS) assert.ok(DEFAULT_SETTINGS.focus.includes(`follow|${id}`), id);
  });

  it("routes every source into the normal pipeline and gives Micro identities only their anchor lane", () => {
    const combos = allCombos(RESEARCH6_IDS.map((id) => `follow|${id}`), [], [1, 5, 15, 30]);
    for (const id of RESEARCH6_STANDARD_IDS)
      assert.ok(combos.some((combo) => laneOf(combo.ind).base === id), id);
    for (const id of RESEARCH6_MICRO_IDS) {
      const anchor = microAnchorTf(id)!;
      const matches = combos.filter((combo) => laneOf(combo.ind).base === id);
      assert.ok(matches.length > 0, id);
      assert.ok(matches.every((combo) => laneOf(combo.ind).tf === anchor), id);
    }
  });

  it("returns only directional states and is prefix-invariant on every standard and Micro method", () => {
    const base = syntheticCandles("R6", 1, 520, T0);
    for (const id of RESEARCH6_IDS) {
      const tf = id.startsWith("micro-") ? microAnchorTf(id)! : 1;
      const xs = tf === 1 ? base : syntheticCandles("R6", tf, 520, T0);
      const full = state(id, tf, xs);
      const cut = state(id, tf, xs.slice(0, 410));
      assert.equal(full.length, xs.length, id);
      assert.ok(full.every((x) => x === -1 || x === 0 || x === 1), id);
      for (let i = 0; i < cut.length; i++) assert.equal(full[i], cut[i], `${id} bar ${i}`);
    }
  });

  it("keeps append-only calculations equal to full recomputation for every source across gaps", () => {
    const mathById = new Map<string, StreamMath>();
    for (const id of RESEARCH6_IDS) {
      const tf = id.startsWith("micro-") ? microAnchorTf(id)! : 1;
      const source = syntheticCandles("R6-STREAM", tf, 520, T0);
      const b = barsFromCandles("R6-STREAM", tf, source);
      for (let i = 260; i < b.n; i++) b.t[i] += tf * 60_000;
      b.c[400] = Number.NaN;
      let math = mathById.get(id);
      if (!math) mathById.set(id, (math = new StreamMath()));
      for (const n of [180, 260, 261, 380, 401, 520]) {
        const part = prefix(b, n), streamed = INDICATION_BY_ID.get(id)!.fn(new SeriesCache(part).enableStreaming(math));
        const complete = INDICATION_BY_ID.get(id)!.fn(new SeriesCache(part));
        if (streamed && complete) for (let i = 0; i < n; i++) assert.equal(streamed[i], complete[i], `${id} prefix ${n} bar ${i}`);
      }
    }
  });

  it("recognizes confirmed double tops, confirmed-swing Fib reclaims, causal OLS trends, and multi-votes", () => {
    const top = flat(30);
    top[20] = { c: 104.5, h: 105, l: 104, o: 104.2 };
    top[26] = { c: 104.5, h: 105, l: 104, o: 104.2 };
    const doubleTop = candles(1, [...top, { c: 99, h: 99.5, l: 98.8 }]);
    assert.equal(state("pat-double-s", 1, doubleTop).at(-1), -1);
    assert.equal(state("pat-double-s", 1, mirror(doubleTop)).at(-1), 1);

    const swing = flat(6, 100).concat(
      [{ c: 98.5, h: 99, l: 98, o: 98.4 }],
      flat(7, 101),
      [{ c: 104.5, h: 105, l: 104, o: 104.2 }],
      flat(4, 101),
      [{ c: 102.5, h: 103, l: 102, o: 102.2 }],
    );
    const fibReclaim = candles(1, swing);
    assert.equal(state("fib-pullback-500-s", 1, fibReclaim).at(-1), 1);
    assert.equal(state("fib-pullback-500-s", 1, mirror(fibReclaim)).at(-1), -1);

    const trend = candles(1, Array.from({ length: 180 }, (_, i) => {
      const c = 100 * Math.exp(i * 0.0015);
      return { c, o: c - 0.02, h: c + 0.04, l: c - 0.05, v: 150 + i };
    }));
    assert.equal(state("forecast-ols-24-h3", 1, trend).at(-1), 1);
    assert.equal(state("trend-efficiency-24", 1, trend).at(-1), 1);
    assert.equal(state("multi-consensus-3of5-24", 1, trend).at(-1), 1);
    assert.equal(state("forecast-ols-24-h3", 1, mirror(trend)).at(-1), -1);
    assert.equal(state("trend-efficiency-24", 1, mirror(trend)).at(-1), -1);
    assert.equal(state("multi-consensus-3of5-24", 1, mirror(trend)).at(-1), -1);
  });

  it("fits channel and triangle boundaries from prior bars only", () => {
    const triangle = Array.from({ length: 30 }, (_, i) => {
      const upper = 110 - i * 0.25, lower = 90 + i * 0.25, c = (upper + lower) / 2;
      return { c, o: c - 0.02, h: upper, l: lower, v: 100 };
    });
    triangle.push({ c: 106, o: 101, h: 106.1, l: 100.8, v: 200 });
    const triangleBreak = candles(1, triangle);
    assert.equal(state("geo-triangle-24", 1, triangleBreak).at(-1), 1);
    assert.equal(state("geo-triangle-24", 1, mirror(triangleBreak)).at(-1), -1);

    const channel = Array.from({ length: 30 }, (_, i) => {
      const c = 100 + i * 0.2;
      return { c, o: c - 0.05, h: c + 0.2, l: c - 0.2, v: 100 };
    });
    channel.push({ c: 107, o: 105.9, h: 107.1, l: 105.8, v: 200 });
    const channelBreak = candles(1, channel);
    assert.equal(state("geo-channel-24", 1, channelBreak).at(-1), 1);
    assert.equal(state("geo-channel-24", 1, mirror(channelBreak)).at(-1), -1);
  });
});
