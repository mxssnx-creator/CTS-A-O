import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CoreDb } from "./db.server.ts";
import { CoreRuntime } from "./runtime.server.ts";

describe("pipeline persistence", () => {
  it("reads each archived ranked row once and publishes its eval history", async () => {
    const db = new CoreDb(":memory:");
    const runtime = new CoreRuntime(db, undefined, { market: "synthetic", priceStream: null });
    const id = "follow|ema-9-21|tp1|sl1";
    const stats = { n: 3, pf: 2, net: 1, wr: 1, mdd: 0, ddt: 0, gh: 1, tph: 1 };
    const ranked = {
      id,
      bot: "follow",
      ind: "ema-9-21",
      protect: { tp: 0.01, sl: 0.01, trail: 0, hold: 1 },
      full: stats,
      is: stats,
      score: 1,
      lastN: {
        bestN: 3,
        rows: [{ n: 3, taken: 3, pf: 2, net: 1, ddt: 0, score: 1 }],
        oosRows: [{ n: 3, taken: 3, pf: 2, net: 1, ddt: 0, score: 1 }],
        success: true,
        is: stats,
        oos: stats,
        baseline: { is: stats, oos: stats },
      },
      evalRes: {
        passRatio: 1,
        success: true,
        windows: [{ key: "1d", n: 3, pf: 2, net: 1, ddt: 0, wr: 1, pass: true }],
      },
      rank: 0,
      armed: false,
    };
    let archiveReads = 0;
    const output = {
      at: 10,
      universe: { symbols: ["BTC-USDT"], startT: 1, endT: 2, splitT: 1, nowT: 2, bars: 2 },
      s1: [],
      s2: [],
      s2Refs: [{ id, score: 1 }],
      s2Count: 1,
      ranked: [],
      rankedRefs: [{ id, rank: 1, armed: true, selectionScore: 1001, hasEvalRes: true }],
      rankedCount: 1,
      rankedEvalCount: 1,
      rankedArchive: {
        getRanked(key: string) {
          assert.equal(key, id);
          archiveReads++;
          return ranked as never;
        },
      },
      tapes: new Map([[id, [{ cfg: id, sym: "BTC-USDT", side: 1, entryT: 1, exitT: 2, entry: 100, exit: 101, r: 0.01, reason: "tp", bars: 1 }]]]),
      runs: new Map(),
      armed: [id],
      portfolio: { members: [id], guardPct: 0, is: {}, oos: {}, full: {}, hourly: [] },
      timings: {},
    };

    try {
      const persist = (runtime as unknown as {
        persistPipeline(value: unknown, gen: number, detail: never): Promise<void>;
      }).persistPipeline.bind(runtime);
      await persist(output, 0, {} as never);

      assert.equal(archiveReads, 1, "the S2 result, Last-N rows, tape, and eval rows share one archive read");
      assert.equal(db.get<{ stage: number; rank: number; armed: number }>(
        "SELECT stage, rank, armed FROM results WHERE id = ?", id,
      )?.stage, 3);
      assert.equal(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM lastn WHERE cfg = ?", id)?.n, 4);
      assert.equal(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM tapes WHERE cfg = ?", id)?.n, 1);
      assert.equal(runtime.status.stage, "Tapes");
      assert.equal(runtime.status.progress, 1);
      assert.deepEqual(db.all("SELECT cfg, at, win, n, pf, net, ddt, wr, pass FROM evals").map(row => ({ ...row })), [
        { cfg: id, at: 2, win: "1d", n: 3, pf: 2, net: 1, ddt: 0, wr: 1, pass: 1 },
      ]);
      assert.equal(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM evals_stage")?.n, 0);
    } finally {
      runtime.dispose();
      db.db.close();
    }
  });

  it("omits the disposable SQLite tape copy for unconnected offline research", async () => {
    const db = new CoreDb(":memory:");
    const runtime = new CoreRuntime(db, undefined, {
      market: "synthetic",
      priceStream: null,
      replay: true,
      persistPipelineTapes: false,
    });
    const id = "follow|ema-9-21|tp1|sl1";
    const stats = { n: 3, pf: 2, net: 1, wr: 1, mdd: 0, ddt: 0, gh: 1, tph: 1 };
    const ranked = {
      id,
      bot: "follow",
      ind: "ema-9-21",
      protect: { tp: 0.01, sl: 0.01, trail: 0, hold: 1 },
      full: stats,
      is: stats,
      score: 1,
      rank: 1,
      armed: false,
      lastN: undefined,
      evalRes: { passRatio: 1, success: true, windows: [] },
    };
    const tape = { cfg: id, sym: "BTC-USDT", side: 1, entryT: 1, exitT: 2, entry: 100, exit: 101, r: 0.01, reason: "tp", bars: 1 };
    const output = {
      at: 10,
      universe: { symbols: ["BTC-USDT"], startT: 1, endT: 2, splitT: 1, nowT: 2, bars: 2 },
      s1: [],
      s2: [ranked],
      s2Count: 1,
      ranked: [ranked],
      tapes: new Map([[id, [tape]]]),
      runs: new Map(),
      armed: [id],
      portfolio: { members: [id], guardPct: 0, is: {}, oos: {}, full: {}, hourly: [] },
      timings: {},
    };

    try {
      const persist = (runtime as unknown as {
        persistPipeline(value: unknown, gen: number, detail: never): Promise<void>;
      }).persistPipeline.bind(runtime);
      await persist(output, 0, {} as never);

      assert.equal(db.get<{ stage: number }>("SELECT stage FROM results WHERE id = ?", id)?.stage, 3);
      assert.equal(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM tapes WHERE cfg = ?", id)?.n, 0);
      assert.equal(output.tapes.get(id)?.[0], tape, "the exact tape remains available to the replay and dump");
    } finally {
      runtime.dispose();
      db.db.close();
    }
  });

  it("keeps exhaustive offline results in memory and skips disposable SQLite result rows", async () => {
    const db = new CoreDb(":memory:");
    const runtime = new CoreRuntime(db, undefined, {
      market: "synthetic",
      priceStream: null,
      replay: true,
      persistPipelineResults: false,
    });
    const id = "follow|ema-9-21|tp1|sl1";
    const tape = { cfg: id, sym: "BTC-USDT", side: 1, entryT: 1, exitT: 2, entry: 100, exit: 101, r: 0.01, reason: "tp", bars: 1 };
    const output = {
      at: 10,
      universe: { symbols: ["BTC-USDT"], startT: 1, endT: 2, splitT: 1, nowT: 2, bars: 2 },
      s1: [{ id }],
      s2Count: 1,
      rankedCount: 1,
      armed: [id],
      portfolio: { members: [id], guardPct: 0, is: {}, oos: {}, full: {}, hourly: [] },
      tapes: new Map([[id, [tape]]]),
    };

    try {
      const persist = (runtime as unknown as {
        persistPipeline(value: unknown, gen: number, detail: never): Promise<void>;
      }).persistPipeline.bind(runtime);
      await persist(output, 0, {} as never);

      assert.equal(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM results")?.n, 0);
      assert.equal(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM lastn")?.n, 0);
      assert.equal(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM tapes")?.n, 0);
      assert.equal(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM evals")?.n, 0);
      assert.equal(db.kvGet<{ s1: number; s2: number; ranked: number }>("pipeline")?.s1, 1);
      assert.equal(db.kvGet<{ s1: number; s2: number; ranked: number }>("pipeline")?.s2, 1);
      assert.equal(db.kvGet<{ s1: number; s2: number; ranked: number }>("pipeline")?.ranked, 1);
      assert.equal(output.tapes.get(id)?.[0], tape, "the complete tape remains available in memory");
      assert.equal(runtime.status.stage, "Tapes");
      assert.equal(runtime.status.progress, 1);
      assert.ok(runtime.status.phases.Persist);
    } finally {
      runtime.dispose();
      db.db.close();
    }
  });

  it("does not allow result persistence to be disabled outside an offline replay", () => {
    const db = new CoreDb(":memory:");
    try {
      assert.throws(() => new CoreRuntime(db, undefined, {
        market: "synthetic",
        priceStream: null,
        persistPipelineResults: false,
      }), /unconnected offline replays only/);
    } finally {
      db.db.close();
    }
  });
});
