// Run only with --require ./scripts/lib/core-test-offline-guard.cjs
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { resolve } from "node:path";
import { readSessionDump } from "./lib/session-dump.mjs";
import { modeledFillRates } from "../src/core/model-cost.ts";
import { assertExecOwners } from "./lib/assert-exec-owners.mjs";
assert.ok(globalThis[Symbol.for("cts.core.offline.guard")], "offline network guard required");
process.env.CTS_CORE_AUTOSTART="0";
process.env.CTS_CORE_STATE="off";
const {NativeProcessedStageAdapter}=await import("../src/core/server/processed-stage-adapter.ts");
const {CoreRuntime}=await import("../src/core/server/runtime.server.ts");
const {fakeRt,SimExchange}=await import("../src/core/test-support.ts");
const {stepLive,flushLiveKv,liveKv}=await import("../src/core/server/live.server.ts");
const {liveLedger,settledLivePf}=await import("../src/core/statistics.ts");
const {parseConfigId}=await import("../src/core/pipeline/pipeline.ts");
const desk=process.argv.includes("--desk");
const execPrices=process.argv.includes("--exec-prices");
if (execPrices) assert.ok(desk && !process.argv.includes("--minutes"), "use --desk --exec-prices");
const minutes=desk || process.argv.includes("--minutes");
const dir=resolve(process.argv[2]);
const raw=await readSessionDump(dir+"/raw.json",{fields:["trades","openEnd"]});
const summary=JSON.parse(readFileSync(dir+"/session.json"));
const {startT,endT}=summary.window, {fees,cost}=raw.settings.effective;
{
  const model=modeledFillRates(fees);
  assert.ok(Math.abs(model.entry+model.exit-cost)<1e-12,"recorded model budget differs from its fee settings");
}
const closes=new Map(Object.entries(raw.closes).map(([sym,rows])=>[sym,new Map(rows)]));
const key=x=>[x.cfg,x.sym,x.side,x.entryT].join("|");
const entries=new Map([...raw.trades,...raw.openEnd].map(x=>[key(x),x]));
assert.equal(entries.size,raw.trades.length+raw.openEnd.length);
const {rt,prices}=fakeRt(undefined,raw.symbols.length);
const ex=new SimExchange().withEquity(1000);
// Diagnostic only. Quote the executed side at its modeled price on the event
// that published it, never disclose a later exit to the admission logic.
const eventPrices=new Map();
if (execPrices) {
  const order=ex.order.bind(ex);
  ex.order=async params=>{
    const sym=String(params.symbol);
    const px=eventPrices.get(sym+"|"+params.positionSide);
    if (params.type!=="MARKET" || px===undefined) return order(params);
    const original=ex.px.get(sym);
    ex.px.set(sym,px);
    try { return await order(params); }
    finally { ex.px.set(sym,original); }
  };
}
const contracts=new Map();
for (const [i,symbol] of raw.symbols.entries()) {
  prices[i].sym=symbol;
  contracts.set(symbol,{symbol,minQty:.000001,step:.000001,qtyPrec:6,pxPrec:8,minUsdt:2});
}
ex.contracts=async()=>contracts;
rt.settings.cost=cost;
rt.settings.fees=structuredClone(fees);
Object.assign(rt.settings.live,{notionalUsd:2,maxPositions:0,rebalancePct:0,ratio:1,top:0,
  minFreeMargin:0,maxPositionX:0,maxExposureX:0,maxRiskPct:0,maxBackstopLossPct:0,maxChase:0,
  positionSize:"lanes",laneOrders:false,positionMode:"hedge",maxNotionalUsd:0});
if(desk) {
  assert.equal(raw.settings.effective.live.mode,"overall");
  rt.settings.live={...raw.settings.effective.live,enabled:true};
}
rt.paper={positions:[],selected:[]};
let book, clock=startT, tick=false, phase=0, closing=false;
const realNow=Date.now;
const fail=()=>{throw new Error("unexpected post-Exec strategy evaluation")};
Object.assign(rt,{nativeProcessedStages:()=>book,livePromotionGate:CoreRuntime.prototype.livePromotionGate,
  warmProofs:fail,engineProof:fail,signalProof:fail});
const open=new Map(), active=new Map(), seen=new Set(), reached=new Set();
const levels=["postBase","validated","real","active"];
const stages=levels.map(()=>[]), reasons={}, fills=[];
function stats(rs){
  let gain=0,loss=0,wins=0;
  for(const x of rs){assert.ok(Number.isFinite(x));if(x>0){gain+=x;wins++}else loss-=x}
  return {n:rs.length,wins,gain,loss,pf:loss?gain/loss:null,net:gain-loss};
}
function quote(sym,px) {
  assert.ok(px>0);
  prices.find(p=>p.sym===sym).last=px;
  ex.px.set(sym,px);
}
async function dispatch(){
  if(!tick)return;
  tick=false;closing=false;
  rt.status.lastBarT=clock-60000;
  if(minutes) for(const {sym} of prices) quote(sym,closes.get(sym).get(clock-60000));
  if (execPrices) {
    // Match the decision quote too. A minute-close proxy can otherwise defer a
    // valid model entry by tripping the price-chase limit before the fill.
    for (const p of active.values()) if (p.entryT===clock) quote(p.sym,p.entry);
  }
  rt.paper.positions=[...active.values()];
  // Let the same executor observe the post-fill position and settle protection
  // before the next price event. A same-minute release precedes a new parent.
  for(let turn=0;turn<3;turn++){
    phase+=250;
    const i=ex.fills.length;
    const status=await stepLive(rt,[],1,ex);
    if(status.error)throw new Error(status.error);
    for(const x of status.skipped??[]) reasons[x.why]=(reasons[x.why]??0)+1;
    for(const id of Object.keys(liveKv(rt.db,"liveLaneOpen")??{})) reached.add(id);
    for(const f of ex.fills.slice(i)) {
      const parents=[...active].filter(([,p])=>p.sym===f.sym && p.side===(f.ps==="LONG"?1:-1));
      fills.push({...f,owner:f.into && parents.length===1 ? parents[0][0] : undefined});
    }
  }
  eventPrices.clear();
}
const trace=createInterface({input:createReadStream(dir+"/admissions.jsonl"),crlfDelay:Infinity});
try {
  // The fake exchange is the sole, explicitly injected client. No network or account credentials.
  process.env.CTS_CORE_LIVE="1";
  Date.now=()=>clock+phase;
  for await (const line of trace) {
    const row=JSON.parse(line), [event,id]=row;
    if(event==="policy"){
      assert.ok(!book);
      book=new NativeProcessedStageAdapter(id,cost);
      rt.wf={processedStages:id,gates:{positionWindows:null}};
      continue;
    }
    const at=event==="enter"?row[7]:row[2];
    if(at!==clock){
      await dispatch();
      while(minutes && (active.size || ex.positions.size) && clock+60000<at){
        clock+=60000;phase=0;tick=true;await dispatch();
      }
      clock=at;phase=0;
      if(minutes && (active.size || ex.positions.size))tick=true;
    }
    if(event==="enter" && closing)await dispatch();
    if(event==="enter"){
      const [,,cfg,ind,kind,sym,side,entryT,minPf,stored,allow,stage,sl]=row;
      const checks=new Map(stored);
      const base=(...args)=>{
        const v=checks.get(JSON.stringify(args));
        assert.equal(typeof v,"boolean","unrecorded Base configuration");
        return v;
      };
      const entry=book.enter({id:cfg,ind,kind},sym,side,at,minPf,base,allow);
      assert.equal(entry.stage,stage,"native admission diverged at "+entry.entryId);
      const scored=entryT>=startT && entryT<endT;
      open.set(id,{entryId:entry.entryId,stage,scored});
      if(!scored||stage!=="active")continue;
      const x=entries.get(entry.entryId);
      assert.ok(x,"missing Exec order "+entry.entryId);
      seen.add(entry.entryId);
      // Project only fields known at entry. Neither the future outcome nor the exit is passed to the live controller.
      const {vol,blockVol,legs,level,coordVol,rangeVol,relateVol,volFactor}=x;
      const protect=parseConfigId(cfg)?.protect;
      const target=protect?.tp && !protect.trailOnly ? x.entry*(1+side*protect.tp) : undefined;
      active.set(entry.entryId,{cfg,sym,side,entryT,entry:x.entry,stop:x.entry*(1-side*sl),target,vol,blockVol,
        legs,level,coordVol,rangeVol,relateVol,volFactor,processedStage:stage,processedPolicy:book.revision});
      eventPrices.set(sym+"|"+(side===1?"LONG":"SHORT"),x.entry);
      quote(sym,x.entry);tick=true;
    }else{
      assert.equal(event,"close");
      const {entryId,stage,scored}=open.get(id);
      open.delete(id);
      assert.equal(book.settle(entryId,at,row[3]),"settled");
      if(!scored)continue;
      for(let j=0;j<=levels.indexOf(stage);j++) stages[j].push(row[3]);
      if(stage==="active"){
        const x=entries.get(entryId);
        assert.equal(x.exitT,at);
        assert.ok(Math.abs(x.unitR-row[3])<1e-12);
        active.delete(entryId);
        eventPrices.set(x.sym+"|"+(x.side===1?"LONG":"SHORT"),x.exit);
        quote(x.sym,x.exit);tick=true;closing=true;
      }
    }
  }
  await dispatch();
  while(minutes && (active.size || ex.positions.size) && clock+60000<=endT){
    clock+=60000;phase=0;tick=true;await dispatch();
  }
  assert.equal(seen.size,entries.size);
  const positions=new Map(), realized=[],cash=[],ledger=[],completed=[];
  // SimExchange sends market orders, regardless of research-only maker assumptions.
  const fee=modeledFillRates({...fees,entry:"taker",exit:"taker"}).entry;
  for(const f of fills){
    const k=f.sym+"|"+f.ps;
    const p=positions.get(k)??{qty:0,basis:0,owner:f.owner,net:0,notional:0};
    const side=f.ps==="LONG"?1:-1;
    const kind=f.into ? (p.qty?"I":"O") : (p.qty-f.qty>1e-8?"R":"X");
    ledger.push({kind,coid:"SIM"+ledger.length,sym:f.sym,side,qty:f.qty,px:f.px,fillPx:f.px,
      status:"ok",at:f.t,fee:f.qty*f.px*fee,feeKnown:1});
    if(f.into){
      p.basis+=f.px*f.qty;p.qty+=f.qty;
    }else{
      assert.ok(f.qty>0 && f.qty<=p.qty+1e-8,"invalid reduction");
      const price=p.basis/p.qty;
      const net=side*(f.px-price)-fee*(price+f.px);
      realized.push(net/price);cash.push(net*f.qty);
      p.net+=net*f.qty;p.notional+=price*f.qty;
      p.qty-=f.qty;p.basis=p.qty*price;
    }
    if(p.qty<1e-8){
      positions.delete(k);
      completed.push({owner:p.owner,net:p.net,unit:p.net/p.notional});
    }else positions.set(k,p);
  }
  const {closed:slices,settled}=liveLedger(ledger,3,cost,{fees});
  assert.equal(settled.length,completed.length);
  settled.forEach((s,i)=>assert.ok(s.unitR!=null && Math.abs(s.unitR-completed[i].unit)<1e-9 &&
    Math.abs(s.pnl-completed[i].net)<1e-8,"settled position PF or cash mismatch"));
  const settledPositions=settledLivePf(settled,startT,Infinity);
  assert.equal(slices.length,realized.length);
  slices.forEach((s,i)=>assert.ok(s.unitR!==null && Math.abs(s.unitR-realized[i])<1e-9,"fee or volume mismatch"));
  const matched=completed.filter(x=>x.owner && entries.has(x.owner));
  const distinct=new Set(matched.map(x=>x.owner));
  const matchedExec=matched.map(x=>entries.get(x.owner).unitR);
  assertExecOwners(raw,fills);
  const lateEntries=fills.filter(f=>f.into && f.t>=entries.get(f.owner).entryT+60000);
  if(execPrices) {
    assert.equal(lateEntries.length,0,"Exec-price control had a late entry");
    for (const f of fills) if(f.into)
      assert.equal(f.px,entries.get(f.owner).entry,"different entry price in Exec-price control");
  }
  const parity=distinct.size===completed.length && distinct.size===raw.trades.length &&
    raw.trades.every(x=>distinct.has(key(x))) && [...reached].every(id=>seen.has(id)) &&
    reached.size===entries.size && positions.size===raw.openEnd.length;
  const report={window:summary.window,desk,settledPositions,lateEntries:lateEntries.length,prices:execPrices?"Exec prices at entry and exit":minutes?"last completed minute":"modeled trade fills",
    parity,matchedExec:stats(matchedExec),matchedLive:stats(matched.map(x=>x.unit)),
    closedParents:completed.length,unmatched:raw.trades.filter(x=>!distinct.has(key(x))).map(key),stages:Object.fromEntries(levels.map((s,i)=>[s,stats(stages[i])])),
    execParents:seen.size,trackedParents:reached.size,marketOrders:fills.length,openSides:positions.size,
    venueReductions:stats(realized),venueCash:stats(cash),reasons,fills};
  console.log(JSON.stringify({...report,fills:undefined}).slice(0,1600));
  writeFileSync(dir+(execPrices?"/exec-prices.json":desk?"/desk-exchange.json":minutes?"/minutes.json":"/exchange.json"),JSON.stringify(report,null,2));
  assert.ok(parity, "Exec and Live parent identities diverged, see exchange report");
}finally{Date.now=realNow;flushLiveKv(rt.db);rt.db.db.close()}
