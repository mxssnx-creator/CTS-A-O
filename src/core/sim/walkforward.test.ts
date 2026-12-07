import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  blockLevel,
  defaultWalkForward,
  execDecision,
  kindExecutable,
  makeTape,
  selectDurable,
  selectFixed,
  stableSortGen,
} from "./walkforward.ts";
import { DEFAULT_SETTINGS as FACTORY_SETTINGS, DEFAULT_TOGGLES } from "../config.ts";
// Explicit historical window contract; current position-policy invariants are covered separately.
const DEFAULT_SETTINGS = { ...FACTORY_SETTINGS, gates: { ...FACTORY_SETTINGS.gates, positionWindows: null } };

import type { Trade } from "../domain/types.ts";

const H = 3_600_000;
const P = { tp: 0.02, sl: 0.02, trail: 0, hold: 32 };
const tr = (h: number, r: number): Trade => ({
  cfg: "x",
  sym: "A",
  side: 1,
  entryT: h * H,
  exitT: (h + 1) * H,
  entry: 1,
  exit: 1,
  r,
  reason: r > 0 ? "tp" : "sl",
  bars: 4,
  mfe: 0,
  mae: 0,
});
const tape = (id: string, rs: Array<[number, number]>) =>
  makeTape(
    id,
    "magnet",
    id,
    P,
    "normal",
    ["A"],
    rs.map(([h, r]) => tr(h, r)),
    [],
    [],
  );

// 336h window split in 4: steady wins everywhere vs. one lucky burst
const steady = tape(
  "steady",
  Array.from({ length: 80 }, (_, i) => [i * 4, i % 3 === 0 ? -0.01 : 0.012] as [number, number]),
);
const burst = tape("burst", [
  ...Array.from({ length: 60 }, (_, i) => [i * 5, -0.004] as [number, number]),
  ...Array.from({ length: 20 }, (_, i) => [300 + i, 0.03] as [number, number]),
]);
const o = {
  ...defaultWalkForward(DEFAULT_SETTINGS),
  wideEnabled: true, // Legacy untagged tapes exercise selection/toggles, not the current Wide-off default.
  // the fixtures are laid out on the 336 h selection window (the engine default is 24 h since 19 Oct)
  longH: 336,
  preH: 20,
  preGate: false,
  // these fixtures are short on purpose; the 50-close validation is covered on its own
  validLastN: 0,
  // the PF / DDT gates alone (the drawdown ratio has its own test below)
  gates: { ...DEFAULT_SETTINGS.gates, minTrades: 12, maxDdr: 0 },
  // Legacy candidate-history diagnostics judge the config set's raw tape, without accepted-order evidence.
  // shared, continuous, ratio 0.2: the volumes below are 1 + 0.2 · level
  block: {
    ...DEFAULT_SETTINGS.block,
    historySource: "real-candidates" as const,
    sources: { config: true },
    mode: "shared" as const,
    ratio: 0.2,
    maxMult: 2.5,
    steps: 0,
    maxLevel: 6,
    minActiveLevel: 1,
  },
};

describe("cooperative simulation ordering", () => {
  it("matches stable Array.sort order while yielding across large input", () => {
    const input = Array.from({ length: 4097 }, (_, seq) => ({ key: (seq * 7919) % 97, seq }));
    const compare = (a: (typeof input)[number], b: (typeof input)[number]) => a.key - b.key;
    const expected = [...input].sort(compare);
    const actual = [...input];
    const sort = stableSortGen(actual, compare);
    let yields = 0;
    for (;;) {
      const next = sort.next();
      if (next.done) break;
      yields++;
    }
    assert.ok(yields > 0, "large sorts expose cooperative yield points");
    assert.deepEqual(actual, expected, "ordering and tie stability match the previous native sort");
  });
});

describe("durable selection", () => {
  it("keeps configs positive across sub-windows and rejects a single burst", () => {
    const { picks } = selectDurable([steady, burst], 336 * H, o, new Set());
    assert.deepEqual(
      picks.map((p) => p.id),
      ["steady"],
    );
  });

  it("holds a picked config while PF >= 1 and drops it when it stops paying", () => {
    const fading = tape("fading", [
      ...Array.from({ length: 40 }, (_, i) => [i * 4, 0.01] as [number, number]),
      ...Array.from({ length: 60 }, (_, i) => [170 + i * 2, -0.01] as [number, number]),
    ]);
    const held = new Set(["fading"]);
    assert.equal(selectDurable([fading], 200 * H, o, held).picks.length, 1);
    assert.equal(selectDurable([fading], 300 * H, o, held).picks.length, 0);
  });
});

describe("toggles and Block", () => {
  // These cases isolate the Block tail. Older own-direction evidence qualifies the config, while the four
  // immediately preceding losses keep its six-close Block level exactly as the assertions below require.
  const qualifiedBlockTape = () => tape("b", [
    ...Array.from({ length: 40 }, (_, i) => [-60 + i, 0.01] as [number, number]),
    ...[-8, -6, -4, -2].map((h) => [h, -0.03] as [number, number]),
    [0, 0.01], [2, 0.01], [4, -0.03],
  ]);
  it("legacy candidate history: Normal off still executes Block-adjusted entries; Active confines Block to its own lane", () => {
    const tg = { ...DEFAULT_TOGGLES, normal: false, block: true, blockActive: false };
    assert.ok(kindExecutable("normal", tg));
    const t = qualifiedBlockTape();
    assert.equal(blockLevel(t, 3 * H + 1, o.block), 2);
    assert.equal(blockLevel(t, 5 * H + 1, o.block), 0);
    const oo = { ...o, lastN: 0, toggles: tg };
    assert.deepEqual(execDecision(t, 3 * H + 1, oo), { ok: true, level: 2, vol: 1.4, src: ["config"],
      blockAttribution: { config: { level: 2, extra: 0.3999999999999999 } } });
    assert.deepEqual(execDecision(t, 5 * H + 1, oo), { ok: false, why: "normalOff" });
    // Block Active never vetoes another lane: with Normal on an un-raised entry trades at its unit
    const active = { ...oo, toggles: { ...tg, normal: true, blockActive: true } };
    assert.deepEqual(execDecision(t, 5 * H + 1, active), { ok: true, level: 0, vol: 1 });
    // … with Normal off only Block's own raises (levels ≥ min) execute
    const activeOff = {
      ...oo,
      toggles: { ...tg, normal: false, blockActive: true },
      block: { ...o.block, minActiveLevel: 3 },
    };
    assert.deepEqual(execDecision(t, 3 * H + 1, activeOff), { ok: false, why: "blockActive" });
    assert.deepEqual(
      execDecision(t, 3 * H + 1, { ...activeOff, toggles: { ...activeOff.toggles, normal: true } }),
      { ok: true, level: 0, vol: 1 },
      "below the Active minimum, Normal on: the Normal lane trades at its unit",
    );
    assert.deepEqual(
      execDecision(t, 3 * H + 1, {
        ...activeOff,
        block: { ...activeOff.block, minActiveLevel: 2 },
      }),
      { ok: true, level: 2, vol: 1.4, src: ["config"],
        blockAttribution: { config: { level: 2, extra: 0.3999999999999999 } } },
    );
    assert.equal(kindExecutable("dca", { ...tg, dca: true, dcaActive: true }), false);
    assert.equal(kindExecutable("dca-active", { ...tg, dca: true, dcaActive: true }), true);
  });

  it("legacy candidate history: Normal off: Normal and Trailing execute only Block-raised; Trailing off is global; DCA / Axis run on", () => {
    const tg = { ...DEFAULT_TOGGLES, normal: false, block: true, blockActive: false };
    const t = qualifiedBlockTape();
    const tr = { ...t, kind: "trailing" as const };
    const oo = { ...o, lastN: 0, toggles: tg };
    // Normal off: an unraised trailing entry is skipped like an unraised plain one
    assert.deepEqual(execDecision(tr, 5 * H + 1, oo), { ok: false, why: "normalOff" });
    // a Block-raised trailing entry still executes, with the Block size
    assert.deepEqual(execDecision(tr, 3 * H + 1, oo), { ok: true, level: 2, vol: 1.4, src: ["config"],
      blockAttribution: { config: { level: 2, extra: 0.3999999999999999 } } });
    // Normal on: trailing runs beside the plain book, raised or not
    const on = { ...oo, toggles: { ...tg, normal: true } };
    assert.deepEqual(execDecision(tr, 5 * H + 1, on), { ok: true, level: 0, vol: 1 });
    // Normal off and Block off: no plain base at all (Normal and Trailing); DCA, DCA Active and Axis still run
    const bare = { ...tg, block: false, dca: true, dcaActive: true, axis: true };
    assert.equal(kindExecutable("normal", bare), false);
    assert.equal(kindExecutable("trailing", bare), false);
    assert.equal(kindExecutable("dca", { ...tg, block: false, dca: true }), true, "explicitly enabled regular DCA still runs");
    assert.equal(kindExecutable("dca-active", { ...tg, block: false }), false);
    assert.equal(kindExecutable("dca-active", bare), true);
    assert.equal(kindExecutable("axis", bare), true);
    assert.deepEqual(execDecision(tr, 3 * H + 1, { ...oo, toggles: bare }), { ok: false, why: "toggle" });
    // Normal on, Block off: trailing runs unraised
    assert.equal(kindExecutable("trailing", { ...bare, normal: true }), true);
    // Trailing off: no trailing anywhere, whatever else is on (also not Block-raised)
    assert.equal(kindExecutable("trailing", { ...DEFAULT_TOGGLES, trailing: false }), false);
    assert.equal(kindExecutable("trailing", { ...DEFAULT_TOGGLES, normal: true, block: true, trailing: false }), false);
    assert.deepEqual(
      execDecision(tr, 3 * H + 1, { ...oo, toggles: { ...DEFAULT_TOGGLES, trailing: false } }),
      {
        ok: false,
        why: "toggle",
      },
    );
  });

  it("accepted-order default never borrows raw config wins without an accepted Block book", () => {
    assert.equal(DEFAULT_SETTINGS.block.historySource, "accepted-orders");
    const t = qualifiedBlockTape();
    const block = { ...o.block, historySource: "accepted-orders" as const };
    assert.equal(blockLevel(t, 3 * H + 1, block), 2, "the diagnostic raw callback has two winning closes");
    for (const kind of ["normal", "trailing"] as const) {
      const tp = { ...t, kind };
      const oo = { ...o, block, lastN: 0,
        toggles: { ...DEFAULT_TOGGLES, normal: false, block: true, blockActive: false } };
      assert.deepEqual(execDecision(tp, 3 * H + 1, oo), { ok: false, why: "normalOff" });
      const normal = { ...oo, toggles: { ...oo.toggles, normal: true } };
      assert.deepEqual(execDecision(tp, 3 * H + 1, normal), { ok: true, level: 0, vol: 1 });
      assert.deepEqual(execDecision(tp, 3 * H + 1, {
        ...normal, toggles: { ...normal.toggles, blockActive: true },
      }), { ok: true, level: 0, vol: 1 }, "Block Active does not veto the enabled Normal lane");
      assert.deepEqual(execDecision(tp, 3 * H + 1, {
        ...oo, toggles: { ...oo.toggles, blockActive: true },
      }), { ok: false, why: "blockActive" }, "Normal off: only Block-raised entries");
    }
  });

  it("Normal off does not stop the base evaluation: DCA / Axis still beat the Normal base and take seats", () => {
    // a pair with a plain tape (the base) and a DCA tape that beats it
    const mk = (id: string, kind: "normal" | "dca", rs: Array<[number, number]>) =>
      makeTape(id, "magnet", "ind-x", P, kind, ["A"], rs.map(([h, r]) => tr(h, r)), [], []);
    const base = mk("base", "normal", Array.from({ length: 30 }, (_, i) => [i * 10, i % 3 === 0 ? -0.01 : 0.008] as [number, number]));
    const dca = mk("dca", "dca", Array.from({ length: 30 }, (_, i) => [i * 10 + 1, i % 4 === 0 ? -0.01 : 0.012] as [number, number]));
    const opt = {
      ...o,
      familySeats: true,
      familyNeedsBase: true,
      toggles: { ...DEFAULT_TOGGLES, normal: false, trailing: false, block: false, blockActive: false, dca: true, dcaActive: false, axis: false },
    };
    const T = 320 * H;
    for (const sel of [selectFixed, (tt: never, t: number, oo: never) => selectDurable(tt, t, oo, new Set())] as const) {
      const ids = (sel as (a: unknown, b: number, c: unknown) => { picks: Array<{ id: string }> })([base, dca], T, opt).picks.map((p) => p.id);
      assert.ok(ids.includes("dca"), `DCA seated with Normal off (${ids.join(",")})`);
      assert.ok(!ids.includes("base"), "the disabled base itself takes no seat");
    }
  });
});

describe('fixed selection respects min PF', () => {
  const row = (id: string, ind: string, rs: Array<[number, number]>) =>
    makeTape(
      id,
      'follow',
      ind,
      P,
      'trailing',
      ['A'],
      rs.map(([h, r]) => tr(h, r)),
      [],
      [],
    );
  const strong = row(
    'strong',
    'pairA',
    Array.from({ length: 24 }, (_, i) => [80 + i * 8, i % 5 === 0 ? -0.004 : 0.02] as [number, number]),
  );
  const weak = row(
    'weak',
    'pairA',
    Array.from({ length: 24 }, (_, i) => [80 + i * 8, i % 4 === 0 ? 0.004 : -0.01] as [number, number]),
  );
  const dead = row(
    'dead',
    'pairB',
    Array.from({ length: 24 }, (_, i) => [80 + i * 8, -0.01] as [number, number]),
  );
  it('keeps the variant that clears min PF and drops the pair that does not', () => {
    const { picks } = selectFixed([strong, weak, dead], 400 * H, { ...o, preGate: true });
    assert.deepEqual(
      picks.map((p) => p.id),
      ['strong'],
    );
    assert.ok(picks[0].window.pf >= o.gates.minPf);
    assert.ok(picks[0].window.net > 0);
  });
  it('last-N uses min PF, not only the neutral floor', () => {
    // Isolate the explicit scalar minimum; step-derived admission is covered in step-pf.test.ts.
    const tp = row('recent', 'pairA', [
      // Full config validation passes independently; only the four-close execution tail changes the decision.
      ...Array.from({ length: 20 }, (_, i) => [-30 + i, 0.01] as [number, number]),
      [1, 0.01],
      [2, 0.01],
      [3, -0.009],
      [4, -0.009],
    ]);
    const pass = execDecision(tp, 10 * H, {
      ...o,
      lastN: 4,
      lastNMinPf: 1,
      gates: { ...o.gates, minPf: 1.1, stepPf: { ...o.gates.stepPf!, enabled: false } },
      toggles: { ...o.toggles, normal: true, block: false },
    });
    assert.equal(pass.ok, true);
    const fail = execDecision(tp, 10 * H, {
      ...o,
      lastN: 4,
      lastNMinPf: 1,
      gates: { ...o.gates, minPf: 1.2, stepPf: { ...o.gates.stepPf!, enabled: false } },
      toggles: { ...o.toggles, normal: true, block: false },
    });
    assert.equal(fail.ok, false);
    if (!fail.ok) assert.equal(fail.why, 'lastN');
  });
  it('last-N also rejects a drawdown longer than the gate when PF still passes', () => {
    const tp = row('ddt', 'pairA', [
      ...Array.from({ length: 20 }, (_, i) => [-30 + i, 0.01] as [number, number]),
      [1, 0.05],
      [2, -0.01],
      [40, -0.01],
      [41, 0.05],
    ]);
    const common = {
      ...o,
      lastN: 4,
      lastNMinPf: 1,
      toggles: { ...o.toggles, normal: true, block: false },
    };
    // The last recovery closes at 42 h. The config's strict historical cutoff admits it only after that instant.
    const entryT = 42 * H + 1;
    const pass = execDecision(tp, entryT, { ...common, gates: { ...o.gates, maxDdtH: 50 } });
    assert.equal(pass.ok, true);
    const fail = execDecision(tp, entryT, { ...common, gates: { ...o.gates, maxDdtH: 10 } });
    assert.equal(fail.ok, false);
    if (!fail.ok) assert.equal(fail.why, 'lastN');
  });
  it('validation last-N 50 drops a short tape and keeps one whose last 50 clear PF and DDT', () => {
    const good = row(
      'good',
      'pairA',
      Array.from({ length: 60 }, (_, i) => [i * 2, i % 6 === 0 ? -0.004 : 0.02] as [number, number]),
    );
    const short = row(
      'short',
      'pairB',
      Array.from({ length: 24 }, (_, i) => [i * 2, 0.02] as [number, number]),
    );
    const { picks } = selectFixed([good, short], 200 * H, {
      ...o,
      validLastN: 50,
      preGate: false,
      // a short tape fails only while short samples are not judged on all their closes (floor off)
      gates: { ...o.gates, lastNFloor: 0 },
    });
    assert.deepEqual(
      picks.map((p) => p.id),
      ['good'],
    );
  });
});

describe("symbol min PF", () => {
  const row = (sym: string, h: number, r: number) => ({
    cfg: "x",
    sym,
    side: 1 as const,
    entryT: h * H,
    exitT: (h + 1) * H,
    entry: 1,
    exit: 1,
    r,
    reason: (r > 0 ? "tp" : "sl") as "tp" | "sl",
    bars: 4,
    mfe: 0,
    mae: 0,
  });
  const tp = makeTape(
    "sym",
    "follow",
    "pairA",
    P,
    "normal",
    ["A", "B", "C"],
    [
      // A/B retain their own thin symbol samples. C supplies valid same-direction config evidence, never
      // replacing A/B's separate symbol gate with the full config minimum.
      ...Array.from({ length: 20 }, (_, i) => row("C", -30 + i, 0.02)),
      row("A", 1, 0.02), row("A", 3, 0.02), row("B", 2, -0.02), row("B", 4, -0.02),
    ],
    [],
    [],
  );
  const oo = {
    ...o,
    lastN: 0,
    symGate: "proven" as const,
    symMinN: 2,
    toggles: { ...o.toggles, normal: true, block: false },
  };
  it("opens a symbol that already clears min PF and skips one that does not", () => {
    const good = execDecision(tp, 10 * H, oo, { sym: "A", side: 1 });
    assert.equal(good.ok, true);
    const bad = execDecision(tp, 10 * H, oo, { sym: "B", side: 1 });
    assert.equal(bad.ok, false);
    if (!bad.ok) assert.equal(bad.why, "symPf");
  });

  it("a sample under symMinN is judged on the result it has (warm-up), refused only when strict", () => {
    // at 3 h symbol A has one close, a win: with gates.warmup on (the default) the symbol is not refused for the
    // sample being short — the result it does have is judged. The operator's rule: an evaluation that cannot be
    // computed yet is valid until it can, and the result half is never waived.
    const thin = execDecision(tp, 3 * H, oo, { sym: "A", side: 1 });
    assert.equal(thin.ok, true);
    // one close, a loss: refused on the result, short sample or not
    const thinBad = execDecision(tp, 3 * H, oo, { sym: "B", side: 1 });
    assert.equal(thinBad.ok, false);
    if (!thinBad.ok) assert.equal(thinBad.why, "symPf");
    // strict (warmup off) keeps the sample count as a condition: fewer than symMinN closes refuses the symbol
    const strict = { ...oo, gates: { ...oo.gates, warmup: false } };
    const thinStrict = execDecision(tp, 3 * H, strict, { sym: "A", side: 1 });
    assert.equal(thinStrict.ok, false);
    if (!thinStrict.ok) assert.equal(thinStrict.why, "symPf");
  });
});

describe("max drawdown ratio (DDR)", () => {
  it("drawdown ÷ net over the window: Base, seat selection, validation and the Real last-N all apply it", async () => {
    const { ddrFails } = await import("./walkforward.ts");
    const { passesBase } = await import("../pipeline/pipeline.ts");
    const { checkSettings } = await import("../settings-check.ts");
    assert.equal(ddrFails(2, 4, 0), false, "off");
    assert.equal(ddrFails(2, 4, 1), false, "0.5 ≤ 1");
    assert.equal(ddrFails(5, 4, 1), true, "1.25 > 1");
    assert.equal(ddrFails(0, 0, 1), true, "nothing earned fails");
    assert.equal(ddrFails(undefined, 4, 1), true, "missing drawdown evidence fails closed");
    assert.equal(ddrFails(Number.NaN, 4, 1), true, "non-finite drawdown fails closed");
    assert.equal(ddrFails(-1, 4, 1), true, "negative drawdown is invalid evidence");
    assert.equal(ddrFails(1, -2, 1), true, "a loss cannot pass an active DDR gate");
    assert.equal(ddrFails(1, 2, Number.NaN), true, "an invalid active limit fails closed");
    const g = { minPf: 1.1, minTrades: 3 };
    assert.ok(passesBase({ n: 10, pf: 1.5, net: 4, mdd: 6 }, g));
    assert.ok(!passesBase({ n: 10, pf: 1.5, net: 4, mdd: 6 }, { ...g, maxDdr: 1 }));
    assert.ok(passesBase({ n: 10, pf: 1.5, net: 4, mdd: 2 }, { ...g, maxDdr: 1 }));
    assert.ok(!passesBase({ n: 10, pf: 1.5, net: 4 }, { ...g, maxDdr: 1 }), "missing Base MDD cannot pass");
    assert.ok(
      !passesBase({ n: 10, pf: 0.75, net: -2, mdd: 1 }, { minPf: 0.5, minTrades: 3, maxDdr: 1 }),
      "a below-one PF gate cannot turn negative net into a valid DDR denominator",
    );
    assert.doesNotThrow(() => checkSettings({ gates: { ...DEFAULT_SETTINGS.gates, maxDdr: 1.5 } }));
    assert.throws(() => checkSettings({ gates: { ...DEFAULT_SETTINGS.gates, maxDdr: -1 } }));
    // two configs with the same PF and net: one steady, one that first gives back 3 units
    const steadyRs: Array<[number, number]> = Array.from({ length: 30 }, (_, i) => [i * 4, i % 3 === 0 ? -0.004 : 0.006]);
    const deep: Array<[number, number]> = [
      ...Array.from({ length: 10 }, (_, i) => [i * 4, 0.01] as [number, number]),
      ...Array.from({ length: 10 }, (_, i) => [40 + i * 4, -0.015] as [number, number]),
      ...Array.from({ length: 10 }, (_, i) => [80 + i * 4, 0.016] as [number, number]),
    ];
    const a = makeTape("steady", "magnet", "ind-a", P, "normal", ["A"], steadyRs.map(([h, r]) => tr(h, r)), [], []);
    const b = makeTape("deep", "magnet", "ind-b", P, "normal", ["A"], deep.map(([h, r]) => tr(h, r)), [], []);
    const T = 130 * H;
    const opt = (maxDdr: number) => ({
      ...o,
      longH: 200,
      gates: { ...o.gates, minTrades: 3, maxDdr },
      toggles: { ...DEFAULT_TOGGLES, normal: true, block: false, blockActive: false },
    });
    const ids = (maxDdr: number) => selectFixed([a, b], T, opt(maxDdr)).picks.map((p) => p.id).sort();
    assert.deepEqual(ids(0), ["deep", "steady"]);
    // deep: +10 %, −15 %, +16 % → net 11 %, drawdown 15 % → DDR 1.36
    assert.deepEqual(ids(1), ["steady"], "the deep drawdown fails DDR 1");
    assert.deepEqual(ids(1.5), ["deep", "steady"], "and passes DDR 1.5");
    // Real last-N: the same gate on the last N closes before an entry
    const real = { ...opt(1), lastN: 30 };
    assert.deepEqual(execDecision(b, T, real), { ok: false, why: "directionValidation" });
    assert.equal(execDecision(a, T, real).ok, true);
  });
});

describe("paper adoption: a new entry only from the current step", () => {
  it("freshEntry takes an entry of this step or the one before, never an hours-old tape position", async () => {
    const { freshEntry } = await import("./walkforward.ts");
    const H = 3_600_000;
    const t = Date.UTC(2026, 9, 6, 12);
    assert.equal(freshEntry(t + 10 * 60_000, t, 1), true, "entered in this step");
    assert.equal(freshEntry(t - 5 * 60_000, t, 1), true, "entered just before the hour (seen after the compute)");
    assert.equal(freshEntry(t - H, t, 1), true, "the previous step's start");
    assert.equal(freshEntry(t - H - 1, t, 1), false, "older than one step");
    assert.equal(freshEntry(t - 10 * H, t, 1), false, "a 10 h-old Wide position is left to its tape");
    assert.equal(freshEntry(t - 3 * H, t, 4), true, "a 4 h step allows one step back");
  });
});
