// Per-range stage minimum PF (Gates.rangeMinPf): every config is judged against its own range's minimum, on its own
// results only — a General and a Long config with the same record can pass and fail apart.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { configEval, defaultWalkForward, execDecision, makeTape, selectAt, selectFixed, lastNOk, type WalkForwardOptions } from "./walkforward.ts";
import { DEFAULT_SETTINGS as FACTORY_SETTINGS } from "../config.ts";
// Freeze this historical window-policy contract; current count admission has independent scope tests.
const DEFAULT_SETTINGS = { ...FACTORY_SETTINGS, gates: { ...FACTORY_SETTINGS.gates, positionWindows: null } };

import { minPfOf } from "../minimal-coord.ts";
import { basePassTags, rangeCellPass } from "../pipeline/pipeline.ts";
import { checkSettings } from "../settings-check.ts";
import { signalMinPfForInd } from "../signal-policy.ts";
import type { Trade } from "../domain/types.ts";

const H = 3_600_000;
const T0 = Date.UTC(2026, 8, 1);
const NOW = T0 + 400 * H;
const IND = "rsi-mom-14-20@m15";

/** 100 hourly closes of +1 % with `lose` losers of −1 % spread evenly, and one entry in the simulated window. */
function trades(cfg: string, lose: number): Trade[] {
  const mk = (r: number, entryT: number): Trade =>
    ({
      cfg,
      sym: "AAA-USDT",
      side: 1,
      entryT,
      exitT: entryT + 30 * 60_000,
      entry: 100,
      exit: 100 * (1 + r),
      r,
      reason: r > 0 ? "tp" : "sl",
      bars: 2,
      mfe: 0,
      mae: 0,
      kind: "normal",
    }) as Trade;
  const out: Trade[] = [];
  const every = lose > 0 ? 100 / lose : Infinity;
  let next = every;
  for (let i = 0; i < 100; i++) {
    const loser = i + 1 >= next;
    if (loser) next += every;
    out.push(mk(loser ? -0.01 : 0.01, NOW - 120 * H + i * H));
  }
  out.push(mk(0.01, NOW - 2 * H + 10 * 60_000));
  return out;
}
const tape = (tag: "gn" | "lg" | "mn" | null, lose: number, tp = 1) => {
  const id = `follow|${IND}|tp${tp}|sl1|tr0|h32${tag ? `|${tag}` : ""}`;
  const p = { tp: 0.01 * tp, sl: 0.01, trail: 0, hold: 32, ...(tag ? { tag } : {}) };
  return makeTape(id, "follow", IND, p, "normal", ["AAA-USDT"], trades(id, lose), [], []);
};

const opts = (rangeMinPf?: WalkForwardOptions["gates"]["rangeMinPf"]): WalkForwardOptions => {
  const o = { ...defaultWalkForward(DEFAULT_SETTINGS), wideEnabled: true };
  return {
    ...o,
    gates: { ...o.gates, minPf: 1.05, minGreen: 0, rangeMinPf, stepPf: { enabled: false, ratio: .2, max: 2 } },
    toggles: { normal: true, trailing: true, block: false, blockActive: false, dca: true, dcaActive: false, axis: true },
    symGate: undefined,
    coord: { enabled: false, hourLock: 0, cooldown: "off", conflict: false, confirm: false },
    simH: 6,
    // This PF-isolation fixture contains a 100-hour sample; preserve its original full window.
    longH: 336,
    validLastN: 0,
    lastN: 0,
    robustFrac: 0,
    seatPer: "config",
  };
};
const t = NOW - 3 * H;
const ids = (r: { picks: Array<{ id: string }> }) => r.picks.map((p) => p.id).sort();

describe("per-range stage min PF", () => {
  it("minPfOf: a range's own value, else the stage minimum; untagged keeps the stage minimum", () => {
    const g = { minPf: 1.1, rangeMinPf: { micro: 1.05, minimal: 1.1, short: 1.1, general: 1.2, long: 1.3 } };
    assert.equal(minPfOf(g, "gn"), 1.2);
    assert.equal(minPfOf(g, "lg"), 1.3);
    assert.equal(minPfOf(g, "mn"), 1.1);
    assert.equal(minPfOf(g, "mp"), 1.1);
    assert.equal(minPfOf(g, "mc"), 1.05);
    assert.equal(minPfOf(g, "sh"), 1.1);
    assert.equal(minPfOf(g, undefined), 1.1);
    assert.equal(minPfOf({ minPf: 1.1 }, "lg"), 1.1);
    // never below the Base floor
    assert.equal(minPfOf({ minPf: 1.05, rangeMinPf: { long: 0.9 } }, "lg"), 1.05);
  });

  it("the configured defaults apply the intended stage floor to each range", () => {
    const g = DEFAULT_SETTINGS.gates;
    assert.deepEqual(g.rangeMinPf, { micro: 1.05, minimal: 1.08, short: 1.12, general: 1.25, long: 1.5, lowRange: 1.08 });
    assert.deepEqual(
      ["mc", "mn", "mp", "sh", "gn", "lg", undefined].map((tag) => minPfOf(g, tag)),
      [1.05, 1.08, 1.08, 1.12, 1.25, 1.5, g.minPf],
    );
  });

  it("Short keeps at least 1.1 from Base to entry, including legacy settings below the floor", () => {
    // This synthetic aggregate isolates the independent range floor; Base Last-N evidence is covered separately.
    const gates = { ...DEFAULT_SETTINGS.gates, baseLastN: 0, minPf: 1.05, minTrades: 10, maxDdr: 0, rangeMinPf: { short: 1.05 } };
    assert.equal(minPfOf(gates, "sh", IND), 1.1);
    assert.equal(minPfOf({ ...gates, rangeMinPf: undefined }, "sh", IND), 1.1);
    assert.equal(minPfOf({ ...gates, rangeMinPf: { short: 1.4 } }, "sh", IND), 1.4);
    assert.equal(minPfOf(gates, "gn", IND), 1.05, "the Short floor does not leak to other ranges");
    assert.equal(minPfOf(gates, "sh", "sig-ema-cross-s@m15"), 1.05,
      "the generic stage floor does not borrow an ordinary Short floor for Signals");
    assert.equal(signalMinPfForInd("sig-ema-cross-s@m15"), 1.12,
      "Signals use their own configured Short floor");
    assert.equal(signalMinPfForInd("sig-ema-cross-s@m15", { short: 1.9 }), 1.9,
      "a custom Signal Short floor survives independently");
    const stat = (pf: number) => ({ n: 40, pf, net: 1, mdd: 0 });
    assert.deepEqual(basePassTags({ ind: IND, full: stat(1.08) as never, ranges: { sh: stat(1.08) as never } }, gates), [""]);
    assert.deepEqual(basePassTags({ ind: IND, full: stat(1.08) as never, ranges: { sh: stat(1.1) as never } }, gates), ["", "sh"]);
    assert.equal(rangeCellPass(gates, IND)("sh", stat(1.08) as never), false);
    assert.equal(rangeCellPass(gates, IND)("sh", stat(1.1) as never), true);
    assert.doesNotThrow(() => checkSettings({ gates }), "legacy saved settings remain readable");
  });

  for (const [name, select] of Object.entries({ fixed: selectFixed, hourly: selectAt })) {
    it(`${name}: the same record passes General and fails Long at a stricter Long minimum`, () => {
      // 46 losers of 100: PF about 1.17–1.2 in any window
      const gn = tape("gn", 46, 4);
      const lg = tape("lg", 46, 6);
      const both = [gn, lg];
      assert.deepEqual(ids(select(both, t, opts())), [gn.id, lg.id].sort());
      assert.deepEqual(ids(select(both, t, opts({ general: 1.1, long: 1.5 }))), [gn.id]);
    });

    it(`${name}: each config is judged alone — adding a failing sibling never changes a passing one`, () => {
      const gn = tape("gn", 46, 4);
      const weak = tape("gn", 49, 5); // PF 51 / 49 = 1.04
      const g = { general: 1.12 };
      assert.deepEqual(ids(select([gn], t, opts(g))), [gn.id]);
      assert.deepEqual(ids(select([gn, weak], t, opts(g))), [gn.id]);
    });
  }

  it("configEval: the selection's own gates, with the first gate a config misses", () => {
    const lg = tape("lg", 46, 6);
    const o = opts();
    const ok = configEval(lg, t, o);
    assert.equal(ok.ok, true);
    assert.deepEqual(ids(selectFixed([lg], t, o)), [lg.id]);
    const strict = opts({ long: 1.5 });
    const no = configEval(lg, t, strict);
    assert.equal(no.ok, false);
    assert.equal(!no.ok && no.fail, "pf");
    assert.deepEqual(ids(selectFixed([lg], t, strict)), []);
    // a last-N longer than the record fails at the last-N gate
    // (with the floor off: a floor judges a short sample on all its closes instead)
    const ln = configEval(lg, t, { ...o, validLastN: 500, gates: { ...o.gates, lastNFloor: 0 } });
    assert.equal(!ln.ok && ln.fail, "lastN");
  });

  it("Normal base PF governs unraised entries with Active off; Block Active still requires accepted Block evidence", () => {
    const good = tape("gn", 20, 4); // PF 80 / 20 = 4
    const weak = tape("gn", 46, 4); // PF ≈ 1.17
    const o0 = opts();
    const o = {
      ...o0,
      lastN: 50,
      toggles: { ...o0.toggles, normal: true, block: true, blockActive: false },
      block: { ...o0.block, minActiveLevel: 99 },
    };
    const ctx = { sym: "AAA-USDT", side: 1 };
    const why = (d: object) => ("why" in d ? d.why : "ok");
    // Block Active is Block's own lane: with Normal on an un-raised entry trades at its unit.
    const active = { ...o, toggles: { ...o.toggles, blockActive: true } };
    assert.equal(why(execDecision(good, NOW, active, ctx)), "ok");
    const gated = { ...o, normalBaseMinPf: 2 };
    assert.equal(why(execDecision(good, NOW, gated, ctx)), "ok");
    assert.equal(why(execDecision(weak, NOW, gated, ctx)), "normalPf");
    // With Block Active the enabled Normal lane keeps its own base-PF gate; Block Active neither waives nor replaces it.
    const gatedActive = { ...gated, toggles: { ...gated.toggles, blockActive: true } };
    assert.equal(why(execDecision(good, NOW, gatedActive, ctx)), "ok");
    assert.equal(why(execDecision(weak, NOW, gatedActive, ctx)), "normalPf");
    // Normal off: the base PF does not open the base (Block-raised only)
    const off = { ...gated, toggles: { ...gated.toggles, normal: false } };
    assert.notEqual(why(execDecision(good, NOW, off, ctx)), "ok");
  });

  it("a range Block never raises trades its unit on its own record; Block Active does not skip it", () => {
    const gn = tape("gn", 20, 4);
    const o0 = opts();
    const o = {
      ...o0,
      lastN: 0,
      toggles: { ...o0.toggles, normal: false, block: true, blockActive: true },
      block: { ...o0.block, minActiveLevel: 99 },
    };
    const ctx = { sym: "AAA-USDT", side: 1 };
    const why = (d: object) => ("why" in d ? d.why : "ok");
    assert.notEqual(why(execDecision(gn, NOW, o, ctx)), "ok");
    const disabled = { ...o, block: { ...o.block, excludeRanges: ["gn", "lg"] } };
    assert.equal(why(execDecision(gn, NOW, disabled, ctx)), "normalOff");
    const ex = { ...disabled, toggles: { ...disabled.toggles, normal: true } };
    const d = execDecision(gn, NOW, ex, ctx);
    assert.equal(why(d), "ok");
    assert.equal(d.ok && d.vol, 1);
    // another range stays with Block; Block Active never vetoes the enabled Normal lane, so it trades its unit
    const other = execDecision(tape("mn", 20, 4), NOW, ex, ctx);
    assert.equal(why(other), "ok");
    assert.equal(other.ok && other.vol, 1);
    assert.equal(why(execDecision(tape("mn", 20, 4), NOW, disabled, ctx)), "blockActive", "Normal off: Block-raised only");
  });

  it("block.excludeRanges 'wide' is the untagged Normal / Trailing grid (as live.excludeRanges); signals and Axis are not Wide", () => {
    const o0 = opts();
    const o = {
      ...o0,
      lastN: 0,
      toggles: { ...o0.toggles, normal: false, block: true, blockActive: true },
      block: { ...o0.block, minActiveLevel: 99 },
    };
    const ctx = { sym: "AAA-USDT", side: 1 };
    const why = (d: object) => ("why" in d ? d.why : "ok");
    const wide = tape(null, 20, 4);
    // with Block on, Normal off and the Active level out of reach, the untagged config is skipped…
    assert.notEqual(why(execDecision(wide, NOW, o, ctx)), "ok");
    // A Block exclusion never re-enables disabled Normal. Once Normal is on,
    // the excluded range trades its own unit, independently of Block Active.
    const disabled = { ...o, block: { ...o.block, excludeRanges: ["wide"] } };
    assert.equal(why(execDecision(wide, NOW, disabled, ctx)), "normalOff");
    const ex = { ...disabled, toggles: { ...disabled.toggles, normal: true } };
    const d = execDecision(wide, NOW, ex, ctx);
    assert.equal(why(d), "ok");
    assert.equal(d.ok && d.vol, 1);
    // a tagged range is not Wide (Normal off there: Block-raised only), and an untagged Axis ladder is not the Wide grid
    assert.equal(why(execDecision(tape("gn", 20, 4), NOW, disabled, ctx)), "blockActive");
    const axId = `follow|${IND}|tp4|sl1|tr0|h32|ax`;
    const ax = makeTape(axId, "follow", IND, wide.protect, "axis", ["AAA-USDT"], trades(axId, 20), [], []);
    // Axis is its own lane: Block Active never vetoes it
    assert.equal(why(execDecision(ax, NOW, ex, ctx)), "ok");
    assert.equal(why(execDecision(ax, NOW, disabled, ctx)), "ok");
  });

  it("settings check: block.excludeRanges takes only the range tags and 'wide'", () => {
    const b = DEFAULT_SETTINGS.block;
    assert.doesNotThrow(() => checkSettings({ block: { ...b, excludeRanges: ["gn", "lg", "mp", "wide"] } }));
    // a range name instead of its tag (or any unknown value) excluded nothing, silently
    assert.throws(() => checkSettings({ block: { ...b, excludeRanges: ["general"] } }), /block excluded ranges/);
    assert.throws(() => checkSettings({ block: { ...b, excludeRanges: "gn" as never } }), /block excluded ranges/);
  });

  it("the validation last-N uses the range minimum", () => {
    const lg = tape("lg", 46, 6);
    assert.equal(lastNOk(lg, NOW, 20, minPfOf({ minPf: 1.05 }, "lg")), true);
    assert.equal(lastNOk(lg, NOW, 100, minPfOf({ minPf: 1.05, rangeMinPf: { long: 1.5 } }, "lg")), false);
  });

  it("settings check: values 1.05–3 per known range", () => {
    assert.doesNotThrow(() => checkSettings({ gates: { ...DEFAULT_SETTINGS.gates, rangeMinPf: { long: 1.18 } } }));
    assert.throws(() => checkSettings({ gates: { ...DEFAULT_SETTINGS.gates, rangeMinPf: { long: 0.9 } } }));
    assert.throws(() => checkSettings({ gates: { ...DEFAULT_SETTINGS.gates, rangeMinPf: { wide: 1.2 } as never } }));
  });
});

describe("drawdown-time limit on the history a tape has", () => {
  it("a 1m tape (72 h of history) under water for most of it fails DDT; the same record over the full window passes", async () => {
    const { ddtLimitH } = await import("./walkforward.ts");
    // the 336 h window this scenario is written for (the default longH is 24 h since 19 Oct, 4779175)
    const o = { ...opts(), longH: 336, gates: { ...opts().gates, maxDdtH: 35 } };
    const tp = tape(null, 0);
    const winH = Math.max(o.longH, o.preH);
    // the whole window: the limit is 35 per 72 h of window
    assert.ok(Math.abs(ddtLimitH(o, tp, NOW, winH) - (35 * winH) / 72) < 1e-9);
    // a tape whose bars start 72 h before t: the limit is 35 h, not the window's
    const short = { ...tp, fromT: NOW - 72 * H };
    assert.ok(Math.abs(ddtLimitH(o, short, NOW, winH) - 35) < 1e-9);
    // a 10-close losing run 60 h before NOW, recovered after: about 60 h under water
    const losing = makeTape(
      "follow|rsi-mom-14-20@m1|tp1|sl1|tr0|h32",
      "follow",
      "rsi-mom-14-20@m1",
      { tp: 0.01, sl: 0.01, trail: 0, hold: 32 },
      "normal",
      ["AAA-USDT"],
      trades("x", 0).map((x, i) => ({ ...x, r: i < 60 ? 0.01 : i < 70 ? -0.012 : 0.0011 })),
      [],
      [],
    );
    const evFull = configEval(losing, NOW, o);
    const evShort = configEval({ ...losing, fromT: NOW - 72 * H }, NOW, o);
    // 60.5 h under water: inside the window's 163 h, beyond the 35 h a 72 h history allows
    assert.equal(evFull.ok, true);
    assert.equal(evShort.ok ? "ok" : evShort.fail, "ddt");
  });
});

describe("min PF on every execution path", () => {
  it("engine range cells, untagged configs and signals: a recent record below the minimum opens nothing", () => {
    // 100 closes with 60 losers: PF 0.67 — below every minimum
    const o = { ...opts({ general: 1.12 }), lastN: 35, lastNMinPf: 0 };
    const ctx = { sym: "AAA-USDT", side: 1 as const };
    for (const tag of ["gn", "lg", "mn", null] as const)
      assert.equal(execDecision(tape(tag, 60), NOW, o, ctx).ok, false, `${tag ?? "untagged"} with PF 0.67 trades`);
    // a signal config: its own last-N (signalValidLastN) at the stage minimum
    const id = `follow|sig-ema-cross-s@m15|tp1|sl1|tr0|h32`;
    const sig = makeTape(id, "follow", "sig-ema-cross-s@m15", { tp: 0.01, sl: 0.01, trail: 0, hold: 32 }, "normal", ["AAA-USDT"], trades(id, 60), [], []);
    const so = { ...o, signalValidLastN: 10 };
    assert.equal(execDecision(sig, NOW, so, ctx).ok, false, "a losing signal config trades");
    // the same signal with a record above the minimum is not refused by the PF checks
    const good = makeTape(id, "follow", "sig-ema-cross-s@m15", { tp: 0.01, sl: 0.01, trail: 0, hold: 32 }, "normal", ["AAA-USDT"], trades(id, 5), [], []);
    const why = (d: ReturnType<typeof execDecision>) => (d.ok ? "ok" : d.why);
    assert.ok(!["signalValid", "lastN"].includes(why(execDecision(good, NOW, so, ctx))));
  });
});

 it("per-step PF applies to selection, independent per-entry last-N and cache revisions",()=>{
  const small=tape("gn",46,1), wide=tape("gn",46,3.2);
  // Isolate per-step PF from the separately tested prehistory gate.
  const o={...opts({general:1.05}),preGate:false};o.gates={...o.gates,stepPf:{enabled:true,ratio:.2,max:2}};
  assert.equal(configEval(small,t,o).ok,true);
  assert.equal(configEval(wide,t,o).ok,false);
  assert.deepEqual(ids(selectFixed([small,wide],t,o)),[small.id]);
  const relaxed={...o,gates:{...o.gates,stepPf:{enabled:false,ratio:.2,max:2}}};
  assert.equal(configEval(wide,t,relaxed).ok,true);
  assert.equal(execDecision(wide,t,{...o,lastN:50},{sym:"AAA-USDT",side:1}).ok,false);
 });

 it("Base tag proof and reported cell floor use that cell's step policy",()=>{
  const gates={...DEFAULT_SETTINGS.gates,minTrades:1,baseLastN:0,maxDdr:0,rangeMinPf:{minimal:1.08},
    stepPf:{enabled:true,ratio:.2,max:2}};
  const sample={n:20,pf:1.2,net:.2,mdd:0,gp:1.2,gl:1,stepPct:3.2};
  assert.equal(rangeCellPass(gates,"ema@m1")("mn",sample),false);
  assert.deepEqual(basePassTags({ind:"ema@m1",full:{...sample,n:0} as never,ranges:{mn:sample}},gates),[]);
 });
