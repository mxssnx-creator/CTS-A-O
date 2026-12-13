import { it } from "node:test";
import assert from "node:assert/strict";
import { modeledPriceReturn, roundTripCostFromFees, modeledFillRates } from "./model-cost.ts";

it("net breakeven is exactly zero in both directions without turning material losses positive", () => {
  for (const side of [1, -1]) for (const entry of [.001, 10, 100, 67890]) for (const cost of [.0015, .002]) {
    const exit = entry * (1 + side * cost);
    assert.equal(modeledPriceReturn(side, entry, exit, cost), 0);
    assert.ok(modeledPriceReturn(side, entry, exit - side * entry * 1e-10, cost) < 0);
    assert.ok(modeledPriceReturn(side, entry, exit + side * entry * 1e-10, cost) > 0);
    assert.equal(modeledPriceReturn(side, entry, entry, cost), -cost);
  }
  assert.ok(Number.isNaN(modeledPriceReturn(1, 0, 0, .002)), "unknown values stay unknown");
});

it("prices modeled maker/taker roles and both slippage models without charging either twice", () => {
 const fees={taker:.0008,maker:.0005,slippage:.0002,slippageRatio:.1};
 assert.ok(Math.abs(roundTripCostFromFees(fees)-.00176)<1e-15);
 assert.equal(roundTripCostFromFees({...fees,entry:"maker",exit:"maker"}),.0011);
 assert.ok(Math.abs(roundTripCostFromFees({...fees,entry:"maker",exit:"taker"})-.00143)<1e-15);
 assert.ok(Math.abs(roundTripCostFromFees({...fees,entry:"maker",exit:"taker",slippageMode:"absolute"})-.0017)<1e-15);
});

it("restores 20% for an explicit ratio mode with a missing ratio, preserving zero and legacy absolute", () => {
  const x = { taker: .0008, maker: .0005, slippage: .0003, entry: "maker" as const };
  assert.ok(Math.abs(roundTripCostFromFees({...x,slippageMode:"ratio"})-.00156)<1e-15);
  assert.ok(Math.abs(roundTripCostFromFees({...x,slippageMode:"ratio",slippageRatio:0})-.0013)<1e-15);
  assert.ok(Math.abs(roundTripCostFromFees(x)-.0019)<1e-15);
});

it("models each execution on its own notional for all role pairs",()=>{
  for (const entry of ["maker","taker"] as const) for (const exit of ["maker","taker"] as const) {
    const fees={maker:.0005,taker:.0008,slippage:0,slippageRatio:.2,entry,exit};
    const rates=modeledFillRates(fees);
    assert.ok(Math.abs(rates.entry+rates.exit-roundTripCostFromFees(fees))<1e-15);
    assert.ok(Math.abs(100*rates.entry+105*rates.exit-1.2*(100*fees[entry]+105*fees[exit]))<1e-15);
  }
});
