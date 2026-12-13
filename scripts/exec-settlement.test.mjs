import { test } from "node:test";
import assert from "node:assert/strict";
import { execSettlementStats } from "./lib/exec-settlement.mjs";
const a = { sym: "X", side: 1, entryT: 10 };
const totals = { pf: 3, cashPfDiagnostic: 2, pfState: "finite", unknownAllocations: 0 };
test("stacked configurations stay funded but share one onset", () => {
  const rows = [a, { ...a, cfg: "second" }, { ...a, side: -1 }, { ...a, sym: "Y" }, { ...a, entryT: 11 }];
  const x = execSettlementStats(rows, {settledOrders:5}, totals, () => assert.fail());
  assert.equal(x.distinctOnsets, 4);
  assert.equal(x.tradedSymbols, 2);
  assert.equal(x.largestSymbolShare, 0.8);
  assert.equal(x.unitPf, 3);
});
test("unknown allocations cannot inflate or suppress verified PF", () => {
  const x = execSettlementStats([a], {settledOrders:1}, {...totals, unknownAllocations:1}, rows => {
    assert.deepEqual(rows,[a]);
    return {pf:1.2,cashPfDiagnostic:0.9,pfState:"finite"};
  });
  assert.equal(x.unitPf,1.2);
  assert.equal(x.cashPf,0.9);
  assert.equal(x.unknownAllocations,1);
});
test("open exposure has no settled PF or concentration", () => {
  const x = execSettlementStats([], {settledOrders:0,openOrders:2}, totals);
  assert.equal(x.unitPf,null);
  assert.equal(x.largestSymbolShare,null);
  assert.equal(x.heldOrders,2);
});
