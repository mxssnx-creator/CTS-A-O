import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { CoreRuntime, type MarketFeed } from "./runtime.server.ts";
import { CoreDb } from "./db.server.ts";
import { syntheticCandles } from "../market/bars.ts";

const END = Date.UTC(2026, 9, 17, 12);
const SYMBOLS = Array.from({ length: 12 }, (_, i) => `S${String.fromCharCode(65 + i)}-USDT`);
const settings = { symbols: 12, historyDays: 1, symbolRank: "volume" as const, cycleMs: 60_000 };

function fixture(completeReplayUniverse?: boolean) {
  const requested: string[] = [];
  const feed: Partial<MarketFeed> = {
    tickers: async () => SYMBOLS.map((sym, i) => ({ sym, last: 1, quoteVol: 1e9 - i, changePct: 0 })),
    history: async (sym, tf, bars) => {
      requested.push(sym);
      return syntheticCandles(sym, tf, bars, END);
    },
    klines: async () => [],
  };
  const runtime = new CoreRuntime(new CoreDb(":memory:"), settings, {
    market: "bingx", priceStream: null, feed, replay: true,
    ...(completeReplayUniverse === undefined ? {} : { completeReplayUniverse }),
  });
  return { runtime, requested, internals: runtime as unknown as {
    gen: number;
    prehistPending: boolean;
    syncMarket(gen: number): Promise<boolean>;
  } };
}

describe("complete frozen replay universe", () => {
  it("loads all twelve injected-feed symbols in the first backfill without an intermediate compute", async () => {
    const { runtime, requested, internals } = fixture(true);
    try {
      assert.equal(await internals.syncMarket(internals.gen), true);
      assert.equal(runtime.candles.size, 12);
      assert.deepEqual(new Set(requested), new Set(SYMBOLS));
      assert.equal(internals.prehistPending, false);
      assert.equal(runtime.status.computes, 0, "market loading alone never starts a partial-universe compute");
      assert.ok([...runtime.candles.values()].every((bars) => bars.n > 50 && bars.lastT() === END));
    } finally {
      runtime.dispose();
    }
  });

  for (const [mode, count] of [[undefined, 12], [false, 5]] as const) {
    it(`loads ${count} symbols on the first backfill when completeReplayUniverse is ${String(mode)}`, async () => {
      const { runtime, requested, internals } = fixture(mode);
      try {
        await internals.syncMarket(internals.gen);
        assert.equal(runtime.candles.size, count);
        assert.equal(requested.length, count);
        assert.equal(internals.prehistPending, count === 5);
        assert.equal(runtime.status.computes, 0);
      } finally {
        runtime.dispose();
      }
    });
  }

  it("rejects complete-universe loading on ordinary and connected runtimes", () => {
    assert.throws(() => new CoreRuntime(new CoreDb(":memory:"), settings, {
      completeReplayUniverse: true,
    }), /unconnected replays only/);
    assert.throws(() => new CoreRuntime(new CoreDb(":memory:"), settings, {
      replay: true, conn: "bingx-vst-02", completeReplayUniverse: true,
    }), /unconnected replays only/);
  });
});

describe("unavailable replay history is excluded after a bounded number of tries", () => {
  it("a symbol whose history stays too short stops blocking the complete replay universe", async () => {
    const SHORT = SYMBOLS[3];
    const requested: string[] = [];
    const feed: Partial<MarketFeed> = {
      tickers: async () => SYMBOLS.map((sym, i) => ({ sym, last: 1, quoteVol: 1e9 - i, changePct: 0 })),
      history: async (sym, tf, bars) => {
        requested.push(sym);
        return sym === SHORT ? syntheticCandles(sym, tf, 3, END) : syntheticCandles(sym, tf, bars, END);
      },
      klines: async () => [],
    };
    const runtime = new CoreRuntime(new CoreDb(":memory:"), settings, {
      market: "bingx", priceStream: null, feed, replay: true, completeReplayUniverse: true,
    });
    const internals = runtime as unknown as { gen: number; syncMarket(gen: number): Promise<boolean> };
    try {
      let done = false;
      for (let i = 0; i < 6 && !done; i++) {
        try { done = await internals.syncMarket(internals.gen); } catch { /* retry until the bounded tries run out */ }
      }
      assert.equal(done, true, "the replay universe completes instead of retrying the short symbol forever");
      assert.equal(runtime.candles.has(SHORT), false);
      assert.equal(runtime.candles.size, SYMBOLS.length - 1);
      assert.equal(runtime.status.computes, 0);
      const attempts = requested.filter((s) => s === SHORT).length;
      assert.ok(attempts <= 3, `the short symbol is tried at most three times (tried ${attempts})`);
    } finally {
      runtime.dispose();
    }
  });
});

describe("a symbol without history is replaced by the next ranked spare", () => {
  it("a three-symbol replay with one empty listing still runs on three usable symbols", async () => {
    const SHORT = SYMBOLS[0];
    let tickerReads = 0;
    const feed: Partial<MarketFeed> = {
      tickers: async () => {
        tickerReads++;
        return SYMBOLS.map((sym, i) => ({ sym, last: 1, quoteVol: 1e9 - i, changePct: 0 }));
      },
      history: async (sym, tf, bars) =>
        sym === SHORT ? [] : syntheticCandles(sym, tf, bars, END),
      klines: async () => [],
    };
    const runtime = new CoreRuntime(new CoreDb(":memory:"), { ...settings, symbols: 3 }, {
      market: "bingx", priceStream: null, feed, replay: true, completeReplayUniverse: true,
    });
    const internals = runtime as unknown as { gen: number; syncMarket(gen: number): Promise<boolean> };
    try {
      let done = false;
      for (let i = 0; i < 8 && !done; i++) {
        try { done = await internals.syncMarket(internals.gen); } catch { /* bounded retries */ }
      }
      assert.equal(done, true, "the replay completes on usable spares instead of retrying the empty listing");
      assert.equal(runtime.candles.size, 3);
      assert.equal(runtime.candles.has(SHORT), false);
      assert.equal(tickerReads, 1, "history retries reuse the original ranking and its spare order");
      assert.equal(runtime.status.computes, 0);
    } finally {
      runtime.dispose();
    }
  });
});

it("a replay with no usable listings stops automatic cycles when all ranked spares are exhausted", async () => {
  const candidates = SYMBOLS.slice(0, 3);
  const requested: string[] = [];
  const runtime = new CoreRuntime(new CoreDb(":memory:"), { ...settings, symbols: 1 }, {
    market: "bingx", priceStream: null, replay: true,
    feed: {
      tickers: async () => candidates.map((sym, i) => ({ sym, last: 1, quoteVol: 1e9 - i, changePct: 0 })),
      history: async (sym) => { requested.push(sym); return []; },
    },
  });
  const internals = runtime as unknown as { gen: number; syncMarket(gen: number): Promise<boolean> };
  try {
    for (let retry = 0; retry < 8; retry++) {
      await assert.rejects(internals.syncMarket(internals.gen), /Replay history incomplete/);
    }
    await runtime.cycle();
    assert.equal(runtime.status.state, "error");
    assert.match(runtime.status.error ?? "", /every ranked symbol and spare/);
    assert.equal(runtime.status.nextCycleAt, 0);
    await runtime.heal();
    await runtime.cycle();
    assert.equal(runtime.status.nextCycleAt, 0);
    assert.deepEqual(requested, candidates.flatMap(sym => [sym, sym, sym]));
    assert.equal(runtime.status.computes, 0);
  } finally {
    runtime.dispose();
  }
});
