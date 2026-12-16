import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createBaseBatchCheckpoint } from "./base-batch-checkpoint.server.ts";

test("only intact Base batches for the exact engine, options and candle bytes are reused", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cts-base-checkpoint-"));
  try {
    const column = new Float64Array([1]);
    const bar = { sym: "BTC-USDT", tfMin: 1, n: 1, t: column, o: column, h: column, l: column, c: column, v: column };
    const message = { bars: [bar], cost: 0.001, combos: [{ bot: "follow", ind: "ema-9-21@m1" }] };
    const cache = createBaseBatchCheckpoint(dir, "engine-a");
    const id = cache.key(message);
    const rows = [{ bot: "follow", ind: "ema-9-21@m1" }];
    await cache.write(id, [JSON.stringify(rows)]);
    const restarted = createBaseBatchCheckpoint(dir, "engine-a");
    assert.equal(restarted.key(message), id);
    assert.deepEqual(await restarted.read(id), rows);
    const changedCost = { ...message, cost: 0.002 };
    assert.notEqual(restarted.key(changedCost), id);
    assert.notEqual(restarted.key({ ...message, bars: [{ ...bar, c: new Float64Array([2]) }] }), id);
    assert.notEqual(createBaseBatchCheckpoint(dir, "engine-b").key(message), id);
    await writeFile(join(dir, `${id}.jsonl.gz`), "incomplete checkpoint");
    assert.equal(await restarted.read(id), undefined);
    await restarted.write(id, []);
    assert.deepEqual(await restarted.read(id), [], "an evaluated batch may have no eligible rows");
  } finally { await rm(dir, { recursive: true, force: true }); }
});
