// The Base partition: every combo once, one indication's combos in one part, equal sizes.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { BASE_WORKER_MAX_COMBOS, partitionByIndication } from "./partition.ts";

describe("Base partition across workers", () => {
  const combos = ["b|x", "a|y", "c|x", "a|z", "b|y", "c|x", "a|y", "b|x"].map((ind, i) => ({ ind, i }));
  it("every combo goes to exactly one part", () => {
    const parts = partitionByIndication(combos, 3);
    const all = parts.flat().map((c) => c.i).sort((x, y) => x - y);
    assert.deepEqual(all, combos.map((c) => c.i));
  });
  it("keeps all bots of an indication together if they fit in one worker message", () => {
    const parts = partitionByIndication(combos, 3);
    for (const ind of new Set(combos.map((c) => c.ind)))
      assert.equal(parts.filter((p) => p.some((c) => c.ind === ind)).length, 1, ind);
  });
  it("splits only oversized groups and keeps the original tie order", () => {
    const all = Array.from({ length: BASE_WORKER_MAX_COMBOS * 2 + 4 }, (_, i) =>
      ({ ind: i % 2 ? "ordinary" : "large", i }));
    const cap = BASE_WORKER_MAX_COMBOS;
    // Both groups exceed the message cap by two rows.
    const parts = partitionByIndication(all, 8);
    assert.deepEqual(parts.map((p) => p.length), [cap, 2, cap, 2]);
    for (const ind of ["large", "ordinary"])
      assert.deepEqual(parts.flat().filter((c) => c.ind === ind), all.filter((c) => c.ind === ind));
  });
  it("the parts are of equal size, up to one", () => {
    const sizes = partitionByIndication(combos, 3).map((p) => p.length);
    assert.ok(Math.max(...sizes) - Math.min(...sizes) <= 3);
  });
  it("no combos gives empty parts; one part is everything", () => {
    assert.deepEqual(partitionByIndication([], 4).map((p) => p.length), [0, 0, 0, 0]);
    assert.equal(partitionByIndication(combos, 1)[0].length, combos.length);
  });
  it("bounds a full 43,421-combo inventory without losing or duplicating work", () => {
    const all = Array.from({ length: 43_421 }, (_, i) => ({ ind: `ind-${Math.floor(i / 11)}`, i }));
    const parts = partitionByIndication(all, 4);
    assert.ok(parts.length > 4, "large source inventories need bounded messages, not a longer timeout");
    assert.ok(parts.every(part => part.length <= BASE_WORKER_MAX_COMBOS));
    assert.deepEqual(parts.flat().map(x => x.i).sort((a, b) => a - b), all.map(x => x.i));
  });
});
