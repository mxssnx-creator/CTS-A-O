import { test } from "node:test";
import assert from "node:assert/strict";
import { assertExecOwners } from "./lib/assert-exec-owners.mjs";
const first = { cfg: "a", sym: "X", side: 1, entryT: 10 };
const next = { ...first, cfg: "b" };
const raw = { trades: [first], openEnd: [next] };
const fill = { sym: "X", ps: "LONG", qty: 0.3, t: 10, into: true, owner: "a|X|1|10" };
const other = { ...fill, owner: "b|X|1|10" };
const cut = (qty) => ({ ...fill, into: false, owner: undefined, qty });
test("same side can reopen after complete partial settlement", () => {
  assertExecOwners(raw, [fill, cut(0.1), cut(0.2), other]);
});
test("equal open counts cannot conceal a swapped or mixed parent", () => {
  assert.throws(() => assertExecOwners(raw, [other, cut(0.3), fill]), /wrong parent/);
  assert.throws(() => assertExecOwners(raw, [fill, cut(0.1), other]), /unrelated/);
  assert.throws(() => assertExecOwners(raw, [fill, cut(0.4)]), /unowned/);
});
