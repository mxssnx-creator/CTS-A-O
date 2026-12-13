import { test } from "node:test";
import assert from "node:assert/strict";
import { stepPfFloor, DEFAULT_STEP_PF } from "../step-pf.ts";
import { rangeHolds } from "../minimal-coord.ts";
import { appendProcessedHistory, processedGateVerdict, stageFloor, type ProcessedHistoryRow } from "./processed-set.ts";

test("TP and stage premiums never lower stricter per-set minimums", () => {
  assert.deepEqual([0,1,2,3,4].map(d => stageFloor(1.2,d,10)),[1.2,1.22,1.242,1.2662,1.2662]);
  assert.equal(stageFloor(12,3,10),12);
  assert.equal(stepPfFloor(1.1,2,{...DEFAULT_STEP_PF,byStep:{20:1.15},bySlRatio:{1:1.25}},1),1.4);
  assert.equal(stepPfFloor(1.1,2,{...DEFAULT_STEP_PF,mode:"manual",byStep:{20:1.15}},1),1.15);
});

test("bounded independent clocks match full prefix recalibration while decision PF stays current", () => {
  const policy = {minPf:1.2,validationN:2,realN:2,execN:2,stageIncreasePct:10,
    autoPf:{mode:"independent" as const,ratio:4,samples:10,recalcEvery:3,maxIncrease:.2}};
  const rows: ProcessedHistoryRow[] = [], full: ProcessedHistoryRow[] = [];
  for(let i=1;i<=100;i++){
    const row = {exitT:i,unitReturn:i<=10 ? (i%5 ? .02 : -.01) : i%2 ? .015 : -.01};
    appendProcessedHistory(rows,row,14,true);
    assert.ok(!("sequence" in row));
    full.push(row);
    const v = processedGateVerdict(rows,14,policy,"validation",i+1);
    const anchor=i<12?i:i-(i-12)%3;
    const ref=processedGateVerdict(full.slice(0,anchor),100,{...policy,autoPf:{...policy.autoPf,recalcEvery:1}},"validation",i+1);
    assert.deepEqual(v.autoPf,ref.autoPf);
    if(i===11) assert.equal(v.autoPf?.source,"fallback");
    if(i===12) assert.equal(v.autoPf?.floor,1.42);
    if(i===13) assert.equal(processedGateVerdict(rows,14,policy,"validation",i).autoPf?.floor,1.42);
    if(i>=12) assert.ok(Math.abs(v.pf!-1.5)<1e-8);
  }
  assert.equal(rows.at(-1)?.sequence,100);
});

test("minute candidates select only their own target and respect the range maximum",()=>{
  const range={holdAuto:true,maxHoldMin:15,holdCandidatesMin:[5,10],holdsByStep:{"2":[15,1,30],"3":[3]}};
  assert.deepEqual(rangeHolds(range,[1],.002),[1/60,.25]);
  assert.deepEqual(rangeHolds(range,[1],.003),[.05]);
  assert.deepEqual(rangeHolds(range,[1],.004),[5/60,10/60]);
  assert.deepEqual(rangeHolds({...range,holdAuto:false},[1],.003),[.25]);
});

test("positive Short preset binds all combinations even with inherited signed windows", async () => {
  const {processedLanes,short1020Lanes} = await import("./processed-replay.ts");
  const lanes=processedLanes({validationN:12,realN:12,execN:12,lanes:short1020Lanes(),
    blocks:{validation:{long:0,short:12,minimal:0,shortPolarity:"negative",minimalPolarity:"positive"}}});
  assert.equal(new Set(lanes.map(l=>l.id)).size,8);
  assert.equal(new Set(lanes.map(({policy:p})=>[p.blocks!.validation!.short,p.blocks!.real!.short,p.blocks!.exec!.short].join("/"))).size,8);
  assert.ok(lanes.every(l=>l.policy.blocks!.validation!.shortPolarity==="positive"));
});
