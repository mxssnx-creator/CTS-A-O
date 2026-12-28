import { it } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_STEP_PF, protectSlRatio, stepPfFloor } from "./step-pf.ts";
import { checkSettings } from "./settings-check.ts";
import { minPfOf } from "./minimal-coord.ts";
import { DEFAULT_POSITION_WINDOWS, positionCounts } from "./position-windows.ts";
import { DEFAULT_SETTINGS } from "./config.ts";
import { signalHistMinPf, signalHistValidationOf } from "./signal-hist.ts";
it("manual step PF matches CTS-G percent units, flooring, cap and stricter settings", () => {
  for (const [pct, expected] of [[.2,1.04],[.25,1.05],[.3,1.06],[3.2,1.64],[3.5,1.7],[9,1.7]])
    assert.equal(stepPfFloor(1,pct,DEFAULT_STEP_PF),expected);
  assert.equal(stepPfFloor(1,3.2,{...DEFAULT_STEP_PF,max:1.15}),1.15);
  assert.equal(stepPfFloor(1.5,.2,DEFAULT_STEP_PF),1.54);
  assert.equal(stepPfFloor(1.25,NaN,DEFAULT_STEP_PF),1.25);
  assert.equal(stepPfFloor(1.25,2,{...DEFAULT_STEP_PF,enabled:false}),1.25);
});


it("exact step and SL floors are independent and preserve stricter range policy", () => {
 const r={...DEFAULT_STEP_PF,byStep:{"2":1.08,"3":1.12},bySlRatio:{"0.5":1.15,"1":1.3}};
 assert.equal(stepPfFloor(1.01,.2,r,.5),1.15);
 assert.equal(stepPfFloor(1.01,.3,r,1),1.3);
 assert.equal(stepPfFloor(1.6,.2,r,.5),1.6);
 assert.equal(stepPfFloor(1.01,.4,r,.75),1.09);
 assert.throws(()=>stepPfFloor(1.01,.2,{...r,byStep:{"2":NaN}},.5));
});

it("rejects ambiguous numeric override aliases and malformed settings before they can qualify", () => {
  const stepMaps: Record<string, number>[] = [{ "2": 1.1, "02": 1.9 }, { "2.0": 1.9, "2": 1.1 }, { "-1": 1.2 }, { "1.6": 1.2 }];
  for (const map of stepMaps) {
    const rules = { ...DEFAULT_STEP_PF, byStep: map };
    assert.throws(() => stepPfFloor(1.05, .2, rules), /Invalid step\/SL PF policy/);
    assert.throws(() => checkSettings({ gates: { stepPf: rules } }), /Invalid step\/SL PF policy/);
  }
  const slMaps: Record<string, number>[] = [{ "0.5": 1.1, ".50": 1.9 }, { "0": 1.1 }, { "0.5": NaN }];
  for (const bySlRatio of slMaps)
    assert.throws(() => checkSettings({ gates: { stepPf: { ...DEFAULT_STEP_PF, bySlRatio } } }), /Invalid step\/SL PF policy/);
  assert.doesNotThrow(() => checkSettings({ gates: { stepPf: { ...DEFAULT_STEP_PF, byStep: { "02": 1.3 }, bySlRatio: { ".50": 1.4 } } } }));
});

it("derives SL ratio from the configured distances and never invents a TP for trailing-only", () => {
  assert.equal(protectSlRatio({ tp: .004, sl: .003 }), .75);
  assert.equal(protectSlRatio({ tp: 0, sl: .003 }), undefined);
  assert.equal(protectSlRatio({ tp: NaN, sl: .003 }), undefined);
});

it("auto PF covers every 0.1% step through the configured maximum and manual mode preserves explicit floors", () => {
 const rules={...DEFAULT_STEP_PF,maxStepPct:2};
 for(let n=1;n<=20;n++) assert.equal(stepPfFloor(1,n/10,rules),Math.round((1+n/10*.2)*1e6)/1e6);
 assert.equal(stepPfFloor(1,20,rules),1.4);
 assert.equal(stepPfFloor(1.25,.1,rules),1.27);
 assert.equal(stepPfFloor(1.1,2,{...rules,mode:"manual"}),1.1);
 assert.equal(stepPfFloor(1.1,2,{...rules,mode:"manual",byStep:{20:1.6}}),1.6);
 for(const maxStepPct of [0,.12,101,NaN]) assert.throws(()=>checkSettings({gates:{stepPf:{maxStepPct}}}));
});

it("keeps each 0.05% Micro target independent and accepts factor steps of 0.2 with default 3", () => {
  assert.equal(DEFAULT_STEP_PF.autoPfRatio, 3);
  for (const factor of [1, 1.2, 3, 5.8, 10]) {
    const rules = { ...DEFAULT_STEP_PF, autoPfRatio: factor, max: 2 };
    const expected = (tp: number) => Math.round((1 + tp * 0.2 * (factor / 3)) * 1e6) / 1e6;
    assert.equal(stepPfFloor(1, .1, rules), expected(.1));
    assert.equal(stepPfFloor(1, .15, rules), expected(.15));
    assert.equal(stepPfFloor(1, .2, rules), expected(.2));
  }
  assert.equal(stepPfFloor(1, .15, { ...DEFAULT_STEP_PF, byStep: { "1": 1.08, "1.5": 1.11 } }), 1.11);
  assert.equal(stepPfFloor(1, .1, { ...DEFAULT_STEP_PF, byStep: { "1": 1.08, "1.5": 1.11 } }), 1.08);
  for (const factor of [.8, 1.1, 10.2, NaN])
    assert.throws(() => checkSettings({ gates: { stepPf: { autoPfRatio: factor } } }), /Auto PF factor/);
});

it("applies step and stop floors to Signals without borrowing an ordinary range floor", () => {
 const gates={minPf:1.05,rangeMinPf:{short:2},stepPf:{...DEFAULT_STEP_PF,ratio:.4}};
 assert.equal(minPfOf(gates,"sh","sig-test-s@m1",2),1.85);
 assert.equal(minPfOf(gates,"sh","sig-test-s@m1",.2),1.13);
 assert.equal(minPfOf({...gates,stepPf:{...gates.stepPf,bySlRatio:{"0.5":1.9}}},"sh","sig-test-s@m1",2,.5),1.9);
});

it("uses independent Last-15 Signals stages and disables new Historic Exit by default", () => {
 assert.deepEqual(positionCounts(DEFAULT_POSITION_WINDOWS,"sig"),{base:15,main:15,real:15,entry:15});
 assert.deepEqual(positionCounts(DEFAULT_POSITION_WINDOWS,"sig","custom"),{base:15,main:15,real:15,entry:15});
 assert.equal(DEFAULT_SETTINGS.toggles.exit,false);
 assert.equal(DEFAULT_SETTINGS.exitStrategy.enabled,false);
});

it("historic Signal fitting applies the same effective per-config step floor", () => {
 const gates = { ...DEFAULT_SETTINGS.gates, stepPf: { ...DEFAULT_STEP_PF, ratio: .4 } };
 const v = signalHistValidationOf(.001, gates, 15);
 assert.equal(signalHistMinPf(v, {tp:.02,sl:.01,trail:0,hold:4}, "sig-ema-cross-l"), 2);
 assert.equal(signalHistMinPf(v, {tp:.005,sl:.005,trail:0,hold:4}, "sig-ema-cross-l"), 1.7);
});
