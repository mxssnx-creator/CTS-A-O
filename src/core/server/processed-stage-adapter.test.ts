import assert from "node:assert/strict";
import test from "node:test";
import { NativeProcessedStageAdapter } from "./processed-stage-adapter.ts";

const policy = { validationN: 1, realN: 1 };
const tp = { id: "follow|ema-9-21@m1|native", kind: "normal", ind: "ema-9-21@m1" };

test("native stage defaults apply TP-step DDT without hiding an over-one failed PF", () => {
  const protectedTp = { ...tp, protect: { tp: 0.006, sl: 0.004, trail: 0, hold: 60 } };
  const policy = { validationN: 2, realN: 2 };
  const fill = (adapter: NativeProcessedStageAdapter) => {
    for (const [at, result] of [[0, 0.2], [2, -0.1]] as const) {
      const parent = adapter.enter(protectedTp, "OWN-USDT", 1, at, 1.1);
      adapter.settle(parent.entryId, at + 1, result);
    }
  };
  const constrained = new NativeProcessedStageAdapter(policy, 0.0015);
  fill(constrained);
  const current = constrained.preview(protectedTp, "OWN-USDT", 1, 14 * 3_600_000, 1.1)!;
  assert.deepEqual([current.stage, current.validation.state, current.validation.pf, current.validation.blockedBy],
    ["postBase", "failed", 2, "drawdown-time"]);
  const scan = constrained.reportGen(14 * 3_600_000,
    [{ tp: protectedTp, symbol: "OWN-USDT", side: 1, minPf: 1.1 }]);
  let next = scan.next();
  while (!next.done) next = scan.next();
  const report = next.value;
  assert.deepEqual([report.validation.qualified, report.validation.failed, report.validation.passingWindows.gp], [0, 1, 0]);

  const unbounded = new NativeProcessedStageAdapter({ ...policy, tpDrawdownHours: false }, 0.0015);
  fill(unbounded);
  assert.equal(unbounded.preview(protectedTp, "OWN-USDT", 1, 14 * 3_600_000, 1.1)!.validation.state, "qualified");
});

test("a missing durable paper parent becomes unknown once and cannot qualify a sibling identity", () => {
  let adapter = new NativeProcessedStageAdapter(policy, 0.0015);
  const open = adapter.enter(tp, "OWN-USDT", 1, 10, 1.05);
  adapter = new NativeProcessedStageAdapter(
    policy,
    0.0015,
    JSON.parse(JSON.stringify(adapter.snapshot())),
  );

  assert.equal(adapter.reconcile(new Set(), 11), 1);
  assert.equal(adapter.reconcile(new Set(), 12), 0, "checkpoint replay is idempotent");
  assert.equal(
    adapter.settle(open.entryId, 12, 0.5),
    "already-settled",
    "a later replay cannot invent a win",
  );

  const own = adapter.preview(tp, "OWN-USDT", 1, 13, 1.05);
  assert.ok(own);
  assert.deepEqual(
    [own.stage, own.validation.state, own.validation.n, own.validation.pf],
    ["postBase", "unknown", 1, null],
  );
  const sibling = adapter.preview(tp, "SIBLING-USDT", 1, 13, 1.05);
  assert.ok(sibling);
  assert.deepEqual(
    [sibling.stage, sibling.validation.state, sibling.validation.n],
    ["postBase", "insufficient", 0],
  );
});

test("cost and direction revisions retain old evidence without lending it to a new economic lane", () => {
  const original = new NativeProcessedStageAdapter(policy, 0.0015);
  const first = original.enter(tp, "OWN-USDT", 1, 10, 1.05);
  original.settle(first.entryId, 11, 0.02);
  const snapshot = JSON.parse(JSON.stringify(original.snapshot()));

  const repriced = new NativeProcessedStageAdapter(policy, 0.002, snapshot);
  assert.equal(repriced.preview(tp, "OWN-USDT", 1, 12, 1.05)!.validation.state, "insufficient");
  assert.equal(repriced.preview(tp, "OWN-USDT", -1, 12, 1.05)!.validation.state, "insufficient");
  assert.equal(original.preview(tp, "OWN-USDT", 1, 12, 1.05)!.validation.state, "qualified");
});

test("legacy signed Last receipts can settle but cannot qualify the new policy", () => {
  const validation = { long: 1, short: 0, minimal: 1, shortPolarity: "positive", minimalPolarity: "positive" } as const;
  const signed = { ...policy, blocks: { validation } };
  const original = new NativeProcessedStageAdapter(signed, .0015);
  const sym = "OWN-USDT";
  for (let at = 0; at < 8; at += 2) {
    const order = original.enter(tp, sym, 1, at, 1.05);
    original.settle(order.entryId, at + 1, .02);
  }
  const held = original.enter(tp, sym, 1, 8, 1.05);
  assert.equal(held.stage, "active");
  const legacy = JSON.parse(JSON.stringify(original.snapshot()).replaceAll("processed-native-v3", "processed-native-v2"));
  const upgraded = new NativeProcessedStageAdapter(signed, .0015, legacy);
  assert.equal(upgraded.stageFor(held.entryId), "active");
  assert.equal(upgraded.decisionFor(held.entryId), null);
  assert.equal(upgraded.settle(held.entryId, 9, -.01), "settled");
  assert.equal(upgraded.preview(tp, sym, 1, 10, 1.05)!.validation.state, "insufficient");
});

test("malformed durable ownership fails restore instead of starting a clean stage book", () => {
  const adapter = new NativeProcessedStageAdapter(policy, 0.0015);
  adapter.enter(tp, "OWN-USDT", 1, 10, 1.05);
  const snapshot = JSON.parse(JSON.stringify(adapter.snapshot()));
  snapshot.book.basis = "model";
  assert.throws(
    () => new NativeProcessedStageAdapter(policy, 0.0015, snapshot),
    /native processed-stage book/,
  );
});

test("a shared paper opening restores both independent lanes and settles each exact receipt once", () => {
  const lanes = { ...policy, execN: 1, lanes: [{id:"fast"}, {id:"slow", execN:2}] };
  let adapter = new NativeProcessedStageAdapter(lanes, .0015);
  for (let i = 0; i < 3; i++) {
    const order = adapter.enter(tp, "OWN-USDT", 1, i*4, 1.05);
    adapter.settle(order.entryId, i*4+1, .02);
  }
  const fast = adapter.enter(tp, "OWN-USDT", 1, 12, 1.05);
  assert.equal(fast.stage, "active");
  const snapshot = JSON.parse(JSON.stringify(adapter.snapshot()));
  assert.deepEqual(snapshot.book.open.map((o: {stage: string}) => o.stage), ["active", "real"]);
  adapter = new NativeProcessedStageAdapter(lanes, .0015, snapshot);
  assert.equal(adapter.decisionFor(fast.entryId)?.exec?.state, "qualified");
  const changed = new NativeProcessedStageAdapter({ ...lanes, lanes: [{id:"new"}] }, .0015, snapshot);
  assert.equal(changed.decisionFor(fast.entryId), null);
  assert.equal(changed.settle(fast.entryId, 13, -.02), "settled");
  assert.equal(adapter.settle(fast.entryId, 13, .02), "settled");
  assert.equal(adapter.settle(fast.entryId, 14, -.01), "already-settled");
  assert.equal(adapter.snapshot().book.open.length, 0);
});

test("a negative Main policy does not use the Base side's native orders or block a direct sibling", () => {
  const inverse = { id: "inverse", blocks: { validation: { long: 3, short: 2, minimal: 1,
    shortPolarity: "negative" as const, minimalPolarity: "negative" as const } } };
  const supported = new NativeProcessedStageAdapter({ ...policy, execN: 1, lanes: [inverse, { id: "direct" }] }, .0015);
  for (let i = 0; i < 5; i++) {
    const order = supported.enter(tp, "OWN-USDT", 1, 2*i, 1.25);
    if (i === 4) assert.equal(order.stage, "active");
    assert.equal(JSON.parse(order.identity.lane).at(-1), "direct");
    supported.settle(order.entryId, 2*i+1, .02);
  }
  const unsupported = new NativeProcessedStageAdapter({ ...policy, execN: 1, lanes: [inverse] }, .0015);
  assert.equal(unsupported.hasNativeSource, false);
  assert.equal(unsupported.preview(tp,"OWN-USDT",1,12,1.25), null);
  assert.equal(unsupported.preview(tp,"OWN-USDT",-1,12,1.25), null);
  assert.throws(() => unsupported.enter(tp,"OWN-USDT",1,12,1.25), /no Base-qualified/);
});

test("large disjoint policy retains every required parent close across a legacy checkpoint", () => {
  const wide = {...policy, blocks:{validation:{long:500,short:200,minimal:5,shortPolarity:"negative" as const,minimalPolarity:"negative" as const}}};
  const previous=new NativeProcessedStageAdapter(policy,0.001);
  const active=previous.enter(tp,"OWN-USDT",1,0,1.05);
  const adapter=new NativeProcessedStageAdapter(wide,0.001,JSON.parse(JSON.stringify(previous.snapshot())));
  assert.equal(adapter.settle(active.entryId,1,.02),"settled");
  for (let i=0;i<705;i++) {
    const entry=adapter.enter(tp,"OWN-USDT",1,2+i*2,1.05);
    adapter.settle(entry.entryId,3+i*2,i<500?.02:-.01);
  }
  const restored=new NativeProcessedStageAdapter(wide,.001,JSON.parse(JSON.stringify(adapter.snapshot())));
  assert.equal(restored.preview(tp,"OWN-USDT",1,1414,1.05)!.validation.state,"qualified");
  assert.equal(restored.preview(tp,"OWN-USDT",-1,1414,1.05)!.validation.state,"insufficient");
});

test("many simultaneous Last-N lanes restore independent ownership and settle once", () => {
  const lanes = Array.from({length: 256}, (_, i) => ({ id: "lane-" + i, validationN: 1 + i % 20, realN: 1 + Math.floor(i / 20) }));
  const p = { ...policy, execN: 1, lanes };
  const book = new NativeProcessedStageAdapter(p, .0015);
  const first = book.enter(tp, "OWN-USDT", 1, 10, 1.1);
  const second = book.enter(tp, "OWN-USDT", 1, 11, 1.1);
  const snapshot = book.snapshot();
  assert.equal(snapshot.book.open.length, 512);
  const restored = new NativeProcessedStageAdapter(p, .0015, snapshot);
  snapshot.book.open[0].identity.lane = "corrupt";
  assert.equal(restored.decisionFor(first.entryId)?.stage, "postBase");
  restored.settle(second.entryId, 12, .02);
  assert.equal(restored.settle(second.entryId, 13, .02), "already-settled");
  assert.equal(restored.snapshot().book.open.length, 256);
  restored.settle(first.entryId, 14, -.01);
  assert.equal(restored.snapshot().book.open.length, 0);
  assert.equal(restored.preview(tp, "OWN-USDT", 1, 15, 1.1)?.stage, "validated");
});

test("a deferred native Exec keeps its exact proof across restart without a live allocation", () => {
  const p = { ...policy, execN: 1, lanes: [{ id: "slow", execN: 10 }, { id: "fast", execN: 1 }] };
  const book = new NativeProcessedStageAdapter(p, .0015);
  for (let i = 0; i < 3; i++) {
    const order = book.enter(tp, "OWN-USDT", -1, 2*i, 1.1);
    book.settle(order.entryId, 2*i+1, .02);
  }
  const deferred = book.enter(tp, "OWN-USDT", -1, 6, 1.1, undefined, false);
  assert.equal(deferred.execDeferred, true);
  const restored = new NativeProcessedStageAdapter(p, .0015, JSON.parse(JSON.stringify(book.snapshot())));
  const proof = restored.decisionFor(deferred.entryId);
  assert.equal(proof?.stage, "real");
  assert.equal(proof?.execDeferred, true);
  assert.equal(proof?.exec?.n, 1);
  assert.equal(restored.book.activePositions().length, 0);
  restored.settle(deferred.entryId, 7, -.1);
  assert.equal(restored.preview(tp, "OWN-USDT", -1, 8, 1.1)?.stage, "postBase");
});

test("matched Exec entries reconcile 40/60 partial cash and PF per parent with equal net fills on both sides", async () => {
  const {liveTrades}=await import("../statistics.ts");
  const {DEFAULT_MODEL_FEES, roundTripCostFromFees}=await import("../model-cost.ts");
  const fees={...DEFAULT_MODEL_FEES,entry:"maker" as const,exit:"taker" as const};
  const cost=roundTripCostFromFees(fees);
  const adapter=new NativeProcessedStageAdapter({validationN:4,realN:4,execN:4,stageIncreasePct:10,
    autoPf:{mode:"independent",ratio:4,samples:24,recalcEvery:12,maxIncrease:.2}},cost);
  const ids=new Set<string>();
  const exec:number[]=[],live:number[]=[];
  for(let i=0;i<128;i++) for(const side of [1,-1] as const) {
    const at=i*20+(side>0?1:11);
    const opened=adapter.enter(tp,"OWN-USDT",side,at,1.05);
    const net=(i%4===3 ? -.01 : .01)-cost;
    if(opened.stage==="active") {
      assert.equal(adapter.decisionFor(opened.entryId)?.exec?.state,"qualified");
      assert.ok(!ids.has(opened.entryId));
      ids.add(opened.entryId);
      // The measured price already embeds the adverse allowance. Solve the exit price
      // for this net return with a maker entry and taker exit on their own notionals.
      const exit=100*(side+net+fees.maker)/(side-fees.taker);
      const rows=["O","R","X"].map((kind,j)=>{
        const qty=[10,4,6][j],px=j?exit:100;
        return {kind,coid:"TAG"+kind,cfg:tp.id,sym:"OWN-USDT",side,qty,px,fillPx:px,status:"ok",at:at+j,
          fee:qty*px*(j?fees.taker:fees.maker),feeKnown:1};
      });
      const slices=liveTrades(rows,3,cost,fees);
      assert.equal(slices.length,2);
      assert.ok(slices.every(s=>s.cfg===tp.id && s.side===side && s.entryT===at && s.unitR!==null));
      const realized=slices.reduce((total,row)=>total+row.unitR!*row.notional,0)/1000;
      assert.ok(Math.abs(realized-net)<1e-12);
      exec.push(net);live.push(realized);
    }
    adapter.settle(opened.entryId,at+3,net);
    assert.equal(adapter.decisionFor(opened.entryId),null);
  }
  assert.equal(ids.size,232);
  const pf=(rs:number[])=>rs.reduce((s,r)=>s+Math.max(0,r),0)/rs.reduce((s,r)=>s+Math.max(0,-r),0);
  assert.ok(Math.abs(pf(exec)-pf(live))<1e-11);
});

test("native close deduplication preserves oldest-first checkpoints after wrapping and restart", () => {
  const snapshot = new NativeProcessedStageAdapter(policy, .00192).snapshot();
  const prior = Array.from({length: 20_000}, (_, i) => "old-" + i);
  let book = new NativeProcessedStageAdapter(policy, .00192, { ...snapshot, settled: prior });
  const expected = prior.slice(3);
  for (const t of [10, 20, 30]) {
    const order = book.enter(tp, "OWN-USDT", 1, t, 1);
    assert.equal(book.settle(order.entryId, t+1, .003), "settled");
    expected.push(order.entryId);
    if (t === 20) book = new NativeProcessedStageAdapter(policy, .00192, book.snapshot());
  }
  assert.deepEqual(book.snapshot().settled, expected);
  assert.throws(() => book.settle("old-2", 40, .1), /not open/);
  assert.equal(book.settle("old-3", 40, .1), "already-settled");
});

test("native reporting follows each lane from settled input through Exec and keeps held receipts", () => {
  const p = {
    validationN: 2, realN: 2, execN: 2, stageIncreasePct: 10,
    autoPf: {mode: "independent" as const, ratio: 4, samples: 10, maxIncrease: .2},
    lanes: [{id: "short"}, {id: "long", validationN: 4, realN: 4, execN: 4}],
  };
  let adapter = new NativeProcessedStageAdapter(p, .0015);
  const symbol = "OWN-USDT", minPf = 1.1;
  const contexts = [
    ...([1, -1] as const).map(side => ({ tp, symbol, side, minPf })),
    { tp, symbol: "BLOCKED-USDT", side: 1 as const, minPf, baseEligible: false },
  ];
  const report = (at: number) => {
    const scan = adapter.reportGen(at, contexts);
    for (let next = scan.next(); ; next = scan.next()) if (next.done) return next.value;
  };
  const enter = (at: number) => adapter.enter(tp, symbol, 1, at, minPf);
  const initial = enter(0);
  assert.equal(report(1).validation.qualified, 0, "an open order cannot fill Last-N");
  adapter.settle(initial.entryId, 1, .06);
  for (let i = 1; i < 24; i++) {
    const position = enter(i * 3);
    adapter.settle(position.entryId, i * 3 + 1, i % 2 ? -.01 : .06);
  }
  const held = enter(73);
  const restored = adapter.snapshot();
  adapter = new NativeProcessedStageAdapter(p, .0015, restored);
  assert.deepEqual(adapter.snapshot(), restored, "refreshing coverage cannot recreate a stage or held order");
  const ready = report(74);
  assert.equal(ready.basis, "paper");
  for (const lane of ready.lanes!) for (const stage of [lane.validation, lane.real, lane.exec!]) {
    assert.equal(stage.contexts, 3, "the empty side and Base-blocked tape stay in the denominator");
    assert.equal(stage.qualified, 1);
    assert.ok(stage.passingWindows.gp > stage.passingWindows.gl);
    assert.ok(stage.passingWindows.setPf!.finiteMean > 1);
  }
  const losing = enter(75);
  adapter.settle(losing.entryId, 76, -.4);
  assert.equal(report(76).exec?.qualified, 2, "a concurrent close is excluded");
  const after = report(77);
  assert.equal(after.validation.qualified, 0);
  assert.equal(after.real.parentBlocked, 6);
  assert.equal(after.exec?.parentBlocked, 6);
  assert.equal(adapter.decisionFor(held.entryId)?.stage, "active");
});
