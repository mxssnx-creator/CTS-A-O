import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { checkSettings } from "../settings-check.ts";
import { laneInds, rangeAppliesTo } from "../pipeline/pipeline.ts";
import { barsFromCandles, headBars, syntheticCandles } from "../market/bars.ts";
import { continuationSpecs } from "./kn-continuation.ts";
import { SeriesCache } from "./cache.ts";
import { INDICATION_BY_ID } from "./registry.ts";

test("the cross-project preset resolves each source and keeps all six CTS-K-N lanes on their range",()=>{
  const {settings}=JSON.parse(readFileSync(new URL("../../../docs/stage-lanes/short-range-desk.json",import.meta.url),"utf8"));
  checkSettings(settings);
  for(const key of settings.focus) assert.ok(INDICATION_BY_ID.has(key.split("|")[1]),key);
  assert.equal(continuationSpecs.length,6);
  for(const spec of continuationSpecs) {
    const lanes=laneInds(spec.id,[1]);
    assert.equal(lanes.length,1);
    const expected=spec.id.startsWith("micro-")?"mc":spec.id.startsWith("minimal-")?"mn":"sh";
    assert.deepEqual(["mc","mn","sh","gn","lg","lr"].filter(tag=>rangeAppliesTo(lanes[0],tag,
      {enabled:()=>true,microOwnInds:"minimal"})),[expected]);
  }
});

test("continuations use completed history, emit both sides and ignore a flat tape",()=>{
  const bars=barsFromCandles("ETH-USDT",1,syntheticCandles("ETH-USDT",1,300,1800000000000));
  for(let i=0;i<bars.n;i++) bars.c[i]=100+Math.abs(i%40-20)*.4;
  for(const spec of continuationSpecs){
    const series=spec.fn(new SeriesCache(bars));
    assert.ok(series.includes(1)&&series.includes(-1),spec.id);
    assert.deepEqual(spec.fn(new SeriesCache(headBars(bars,bars.t[117]))),series.slice(0,117));
  }
  bars.c.fill(50);
  for(const spec of continuationSpecs) assert.ok(!spec.fn(new SeriesCache(bars)).some(Boolean));
});

test("the six measured Short profiles use closed minute bars and restart after gaps", async()=>{
  const {measuredShortSpecs} = await import("./kn-continuation.ts");
  const candles=syntheticCandles("ETH-USDT",1,1500,1800000000000);
  const bars=barsFromCandles("ETH-USDT",1,candles);
  const cache=new SeriesCache(bars), prefix=new SeriesCache(headBars(bars,bars.t[997]));
  const gap=new SeriesCache(barsFromCandles("ETH-USDT",1,[...candles.slice(0,600),...candles.slice(701)]));
  const tail=new SeriesCache(barsFromCandles("ETH-USDT",1,candles.slice(701)));
  assert.equal(measuredShortSpecs.length,6);
  let entries=0;
  for(const spec of measuredShortSpecs){
    assert.deepEqual(laneInds(spec.id,[1,5,15,30]),[spec.id+"@m1"]);
    assert.equal(rangeAppliesTo(spec.id,"mn",{enabled:()=>true}),false);
    const series=spec.fn(cache);
    assert.ok(series.includes(-1) && series.includes(1),spec.id);
    entries+=series.filter(x=>x===-1).length;
    assert.deepEqual(series.slice(0,997),spec.fn(prefix));
    assert.deepEqual(spec.fn(gap).slice(600),spec.fn(tail));
  }
  assert.ok(entries>0);
});

test("ordinary scaled and ATR targets use the cost of the same run",async()=>{
  const {laneProtect}=await import("../pipeline/pipeline.ts");
  const {resolveAtrProtect}=await import("../sim/backtest.ts");
  const p={tp:.008,sl:.012,trail:0,hold:30};
  for(const cost of [.0015,.00192,.0024]){
    const target=+Math.hypot(.0021,3*cost).toFixed(4);
    assert.equal(laneProtect(p,"dir-thrust@m1",cost).tp,target);
    assert.equal(laneProtect({...p,tag:"mn"},"dir-thrust@m1",cost).tp,p.tp);
    assert.equal(resolveAtrProtect({...p,atr:{sl:.8,tpRatio:1}},.001,15,cost).tp,+(3*cost).toFixed(6));
  }
});

test("CTS-C confirmed candidates have distinct selected lanes and causal range-bound signals", async () => {
  const { ctsCConfirmedSpecs, CTS_C_CONFIRMED_FOCUS } = await import("./kn-continuation.ts");
  const { DEFAULT_SETTINGS } = await import("../config.ts");
  const { allCombos } = await import("../pipeline/pipeline.ts");
  const bars = barsFromCandles("ETH-USDT", 1, syntheticCandles("ETH-USDT", 1, 2000, 1800000000000));
  const combos = allCombos(CTS_C_CONFIRMED_FOCUS, [], [1, 5, 15, 30]);
  for (const [i, spec] of ctsCConfirmedSpecs.entries()) {
    assert.ok(!DEFAULT_SETTINGS.focus.includes(CTS_C_CONFIRMED_FOCUS[i]), "the isolated replay did not qualify this source for factory focus");
    assert.deepEqual(combos.filter(c => c.ind.startsWith(spec.id + "@")), [{ bot: "follow", ind: spec.id + "@m1" }]);
    assert.deepEqual(["mc", "mn", "sh", "gn", "lg"].filter(tag => rangeAppliesTo(spec.id + "@m1", tag, {
      enabled: () => true, microOwnInds: "minimal",
    })), [i === 0 ? "mc" : "mn"]);
    const state = spec.fn(new SeriesCache(bars));
    assert.ok(state.some(Boolean), spec.id);
    assert.deepEqual(spec.fn(new SeriesCache(headBars(bars, bars.t[1100]))), state.slice(0, 1100));
  }
});
