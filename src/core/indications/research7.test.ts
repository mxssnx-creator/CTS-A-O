import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Bars, Candle } from "../domain/types.ts";
import { barsFromCandles, syntheticCandles } from "../market/bars.ts";
import { allCombos } from "../pipeline/pipeline.ts";
import { DEFAULT_SETTINGS } from "../config.ts";
import { SeriesCache } from "./cache.ts";
import { INDICATION_BY_ID, laneOf } from "./registry.ts";
import { microAnchorTf } from "./micro-family.ts";
import { StreamMath } from "./stream-math.ts";
import { RESEARCH7_IDS, RESEARCH7_MICRO_IDS, RESEARCH7_STANDARD_IDS } from "./research7.ts";

const T0 = Date.UTC(2026, 10, 1);
type PriceBar = { c: number; h?: number; l?: number; o?: number; v?: number };
const candles = (tf: number, values: readonly PriceBar[]): Candle[] => values.map((x, i) => ({
  t: T0 + i * tf * 60_000,
  o: x.o ?? x.c - 0.02,
  h: x.h ?? x.c + 0.05,
  l: x.l ?? x.c - 0.05,
  c: x.c,
  v: x.v ?? 100,
}));
const mirror = (xs: Candle[]): Candle[] => {
  const axis = 2 * Math.max(...xs.map((x) => x.h));
  return xs.map((x) => ({ t: x.t, o: axis - x.o, h: axis - x.l, l: axis - x.h, c: axis - x.c, v: x.v }));
};
const state = (id: string, tf: number, xs: Candle[]) => INDICATION_BY_ID.get(id)!.fn(new SeriesCache(barsFromCandles("TEST-USDT", tf, xs)));
const prefix = (b: Bars, n: number): Bars => ({
  ...b, n, t: b.t.slice(0, n), o: b.o.slice(0, n), h: b.h.slice(0, n),
  l: b.l.slice(0, n), c: b.c.slice(0, n), v: b.v.slice(0, n),
});

describe("expanded technical indication families v7", () => {
  it("registers every RSI, PSAR, Bollinger, ADX/trend, reversal and Micro identity in default focus", () => {
    assert.equal(new Set(RESEARCH7_IDS).size, RESEARCH7_IDS.length);
    assert.equal(RESEARCH7_IDS.length, RESEARCH7_STANDARD_IDS.length + RESEARCH7_MICRO_IDS.length);
    assert.equal(RESEARCH7_MICRO_IDS.length, 6 * 7 * 2);
    for (const id of RESEARCH7_IDS) {
      assert.ok(INDICATION_BY_ID.has(id), id);
      assert.ok(DEFAULT_SETTINGS.focus.includes(`follow|${id}`), id);
      if (id.startsWith("micro-")) {
        assert.ok(microAnchorTf(id), id);
        assert.equal(laneOf(id).tf, null);
      }
    }
  });

  it("routes every standard source and only its anchored lane for each Micro subset", () => {
    const combos = allCombos(RESEARCH7_IDS.map((id) => `follow|${id}`), [], [1, 5, 15, 30]);
    for (const id of RESEARCH7_STANDARD_IDS)
      assert.ok(combos.some((combo) => laneOf(combo.ind).base === id), id);
    for (const id of RESEARCH7_MICRO_IDS) {
      const anchor = microAnchorTf(id)!;
      const matches = combos.filter((combo) => laneOf(combo.ind).base === id);
      assert.ok(matches.length > 0, id);
      assert.ok(matches.every((combo) => laneOf(combo.ind).tf === anchor), id);
    }
  });

  it("includes every reversal source in empty Focus while retaining exact custom-focus selection", () => {
    const all = allCombos([], [], [1, 5, 15, 30]);
    const reversalIds = [...INDICATION_BY_ID.values()]
      .filter((source) => source.kind === "trend-reversal" && !source.id.startsWith("sig-") && !source.id.startsWith("s2-"))
      .map((source) => source.id);
    for (const id of reversalIds) assert.ok(all.some((combo) => laneOf(combo.ind).base === id), id);
    const selected = allCombos(["follow|rsi-cross-revert-14-25-75"], [], [1, 5, 15, 30]);
    assert.ok(!selected.some((combo) => reversalIds.includes(laneOf(combo.ind).base)), "custom focus does not add sibling reversals");
  });

  it("keeps all candidate states causal and streaming-equal across prefixes, gaps and invalid bars", () => {
    const mathById = new Map<string, StreamMath>();
    for (const id of RESEARCH7_IDS) {
      const tf = id.startsWith("micro-") ? microAnchorTf(id)! : 1;
      const source = syntheticCandles("R7", tf, 460, T0);
      const b = barsFromCandles("R7", tf, source);
      for (let i = 230; i < b.n; i++) b.t[i] += tf * 60_000;
      b.c[340] = Number.NaN;
      let math = mathById.get(id);
      if (!math) mathById.set(id, (math = new StreamMath()));
      for (const n of [160, 230, 231, 320, 341, 460]) {
        const part = prefix(b, n);
        const streamed = INDICATION_BY_ID.get(id)!.fn(new SeriesCache(part).enableStreaming(math));
        const complete = INDICATION_BY_ID.get(id)!.fn(new SeriesCache(part));
        assert.ok(streamed && complete, id);
        assert.equal(streamed.length, n, id);
        for (let i = 0; i < n; i++) assert.equal(streamed[i], complete[i], `${id} prefix ${n} bar ${i}`);
      }
    }
  });

  it("emits bounded side-symmetric RSI, PSAR, Bollinger, ADX and EMA states", () => {
    const downUp = [
      ...Array.from({ length: 32 }, (_, i) => ({ c: 100 - i * 0.8, o: 100 - i * 0.8 + 0.1, h: 100 - i * 0.8 + 0.2, l: 100 - i * 0.8 - 0.2 })),
      ...Array.from({ length: 32 }, (_, i) => ({ c: 74.4 + i * 0.8, o: 74.4 + i * 0.8 - 0.1, h: 74.4 + i * 0.8 + 0.2, l: 74.4 + i * 0.8 - 0.2 })),
    ];
    const reversal = candles(1, downUp);
    assert.ok(state("rsi-cross-revert-14-25-75", 1, reversal).some((x) => x === 1));
    assert.ok(state("rsi-cross-revert-14-25-75", 1, mirror(reversal)).some((x) => x === -1));

    const trend = candles(1, Array.from({ length: 180 }, (_, i) => {
      const c = 100 * Math.exp(i * 0.0015);
      return { c, o: c - 0.02, h: c + 0.04, l: c - 0.05, v: 150 + i };
    }));
    const falling = candles(1, Array.from({ length: 180 }, (_, i) => {
      const c = 100 * Math.exp(-i * 0.0015);
      return { c, o: c + 0.02, h: c + 0.05, l: c - 0.04, v: 150 + i };
    }));
    assert.ok(state("adx-di-14-15", 1, trend).at(-1) === 1);
    assert.ok(state("adx-di-14-15", 1, mirror(trend)).at(-1) === -1);
    assert.ok(state("ema-cross-5-13", 1, trend).some((x) => x === 1));
    assert.ok(state("ema-cross-5-13", 1, mirror(trend)).some((x) => x === -1));
    assert.ok(state("psar-flip-0.02-0.2", 1, [...trend.slice(0, 100), ...falling.slice(0, 80)]).some((x) => x === -1));
    assert.ok(state("bb-reentry-20-2", 1, candles(1, [
      ...Array.from({ length: 30 }, () => ({ c: 100, h: 100.2, l: 99.8 })),
      { c: 92, o: 99.8, h: 100, l: 91.8 }, { c: 100, o: 92.1, h: 100.2, l: 91.9 },
    ])).some((x) => x === 1));
  });

  it("confirms Micro EMA trend on each supported timeframe subset and rejects the mirrored side", () => {
    const trend = candles(1, Array.from({ length: 1_200 }, (_, i) => {
      const c = 100 + i * 0.12 + Math.sin(i / 11) * 0.08;
      return { c, o: c - 0.02, h: c + 0.04, l: c - 0.05 };
    }));
    for (const id of RESEARCH7_MICRO_IDS.filter((candidate) => candidate.startsWith("micro-") && candidate.includes("-ema-"))) {
      const tf = microAnchorTf(id)!;
      const scaled = candles(tf, trend.map((bar) => ({ c: bar.c, o: bar.o, h: bar.h, l: bar.l })));
      const states = state(id, tf, scaled);
      assert.ok(states.some((x) => x === 1), `${id} confirms the rising trend`);
      assert.ok(!states.some((x) => x === -1), `${id} rejects the opposite side`);
    }
  });
});
