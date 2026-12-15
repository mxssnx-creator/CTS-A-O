import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { RankedConfig } from "../pipeline/pipeline.ts";
import { compactTradeTape, CompactTradeTapeMap } from "../pipeline/compact-tapes.ts";
import { CompactPipelineSpool } from "./compact-pipeline-spool.server.ts";

describe("exhaustive pipeline spool", () => {
  it("round-trips packed tapes and detailed rank rows without retaining them in a Map", () => {
    const spool = new CompactPipelineSpool();
    try {
      const cfg = "pivot|rsi@m1|tp1|sl1";
      const tape = compactTradeTape(cfg, [{
        cfg, sym: "BTCUSDT", side: 1, entryT: 1_000, exitT: 2_000,
        entry: 100, exit: 102, r: 0.018, reason: "tp", bars: 2, mfe: 0.03, mae: -0.01,
        vol: 1.25, legs: { pivot: 1 },
      }]);
      const rank = { id: cfg, rows: [{ n: 12, pf: 1.4 }], windows: [{ key: "24h", n: 4 }] } as unknown as RankedConfig;

      spool.putTape(tape);
      spool.putRanked(rank);

      assert.equal(spool.size, 1);
      assert.deepEqual([...spool.keys()], [cfg]);
      assert.deepEqual(spool.get(cfg), tape);
      assert.deepEqual(spool.getRanked(cfg), rank);
      assert.deepEqual(new CompactTradeTapeMap(spool).get(cfg), [{
        cfg, sym: "BTCUSDT", side: 1, entryT: 1_000, exitT: 2_000,
        entry: 100, exit: 102, r: 0.018, reason: "tp", bars: 2, mfe: 0.03, mae: -0.01,
        vol: 1.25, legs: { pivot: 1 },
      }]);
    } finally {
      spool.dispose();
    }
    assert.throws(() => spool.get("missing"), /closed/);
  });
});
