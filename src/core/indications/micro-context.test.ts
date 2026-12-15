import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import {
  MICRO_CONTEXT_METHODS,
  MICRO_CONFIG_IDS,
  microFamilySpecs,
  inverseMicroSpecs,
  microAnchorTf,
  microFrame,
} from "./micro-family.ts";
import { tacticState } from "./tactic.ts";
import { barsFromCandles, resample, syntheticCandles, headBars } from "../market/bars.ts";
import { makeUniverse } from "../pipeline/pipeline.ts";
import { DEFAULT_SETTINGS, DEFAULT_TECHNICAL_FOCUS, PREVIOUS_DEFAULT_FOCUS_39 } from "../config.ts";
import { LOW_RANGE_IDS } from "./low-range.ts";
import { RESEARCH6_IDS } from "./research6.ts";
import { PRE_CONTEXT_FOCUS_21OCT } from "./context-default-focus.ts";
import { controlledRetestTrend } from "./test-support.ts";
const end = Date.UTC(2026, 9, 1);
const bars = ["A", "B", "C"].flatMap((sym) => {
  const c = syntheticCandles(sym, 1, 2700, end, 17);
  return [1, 5, 15].map((tf) => ({
    ...barsFromCandles(`${sym}-USDT`, tf, resample(c, 1, tf)),
    lanes: [1, 5, 15],
  }));
});
const child = (id: string) => MICRO_CONTEXT_METHODS.some((m) => id.includes(`-${m}-`));
const agree = (a: number, b: number) => (a !== 0 && a === b ? a : 0);

test("all 28 Retest/Tactic profile, subset and mirror identities have actual onsets in controlled-extension trends", () => {
  const cs = controlledRetestTrend(),
    K = cs[0].c ** 2;
  const reflected = cs.map((x) => ({ ...x, o: K / x.o, c: K / x.c, h: K / x.l, l: K / x.h }));
  const specs = [...microFamilySpecs(), ...inverseMicroSpecs()].filter((s) =>
    s.id.includes("-break-retest-tactic-"),
  );
  assert.equal(specs.length, 28);
  const counts = new Map(specs.map((s) => [s.id, [0, 0]]));
  for (const rows of [cs, reflected]) {
    const u = makeUniverse(
      [1, 5, 15].map((tf) => barsFromCandles("CONTROLLED-USDT", tf, resample(rows, 1, tf))),
    );
    for (const s of specs)
      for (const k of u.caches) {
        const st = s.fn(k);
        for (let i = 1; i < st.length; i++)
          if (st[i] && st[i] !== st[i - 1]) counts.get(s.id)![st[i] > 0 ? 0 : 1]++;
      }
  }
  for (const [id, [long, short]] of counts)
    assert.ok(long > 0 && short > 0, `${id}: long ${long}, short ${short}`);
});

test("112 context identities retain the ordinary families at the current opportunity cost", () => {
  assert.equal(MICRO_CONFIG_IDS.filter(child).length, 56);
  assert.equal(PRE_CONTEXT_FOCUS_21OCT.length, 1079);
  const lowRangeFocus = DEFAULT_SETTINGS.focus.filter((id) => id.startsWith("follow|low-range-"));
  const research6Focus = DEFAULT_SETTINGS.focus.filter((id) => RESEARCH6_IDS.some((source) => id === `follow|${source}`));
  const formerFocus = new Set(PREVIOUS_DEFAULT_FOCUS_39);
  const newlyAddedTechnicalFocus = new Set(DEFAULT_TECHNICAL_FOCUS.filter((id) => !formerFocus.has(id)));
  const originalFocus = DEFAULT_SETTINGS.focus.filter((id) =>
    !id.startsWith("follow|low-range-") &&
    !RESEARCH6_IDS.some((source) => id === `follow|${source}`) &&
    !newlyAddedTechnicalFocus.has(id));
  assert.equal(DEFAULT_SETTINGS.grid.lowRange?.enabled, false, "Low-Range remains opt-in");
  assert.deepEqual([...lowRangeFocus].sort(), LOW_RANGE_IDS.map((id) => `follow|${id}`).sort());
  assert.equal(new Set(DEFAULT_SETTINGS.focus).size, DEFAULT_SETTINGS.focus.length);
  assert.equal(originalFocus.length, 1191);
  assert.deepEqual([...research6Focus].sort(), RESEARCH6_IDS.map((id) => `follow|${id}`).sort());
  assert.ok(PRE_CONTEXT_FOCUS_21OCT.every((id) => originalFocus.includes(id)));
  const u = makeUniverse(bars),
    h = createHash("sha256");
  let cases = 0;
  for (const spec of microFamilySpecs().filter((s) => !child(s.id)))
    for (const k of u.caches)
      if (k.b.tfMin === microAnchorTf(spec.id)) {
        h.update(spec.id + "|" + k.b.sym);
        h.update(spec.fn(k));
        cases++;
      }
  // Original-family snapshot with the requested 0.192% opportunity-cost threshold.
  // Source algorithms are unchanged; the prior 0.15% snapshot no longer applies.
  assert.equal(cases, 1302);
  assert.equal(h.digest("hex"), "94eb2d91b94dce687b0f3c4635d148a591d797c6a4759700461bcd39538b9583");
});

test("every child requires a nonzero causal parent/context agreement and both directions actually fire", () => {
  const u = makeUniverse(bars),
    counts = new Map(MICRO_CONTEXT_METHODS.map((m) => [m, [0, 0]]));
  for (const k of u.caches)
    for (const profile of ["fast", "selective"] as const) {
      const f = microFrame(k, profile),
        range = profile === "fast" ? "short" : "medium";
      const adaptive = tacticState(k, "adaptive", range),
        trend = tacticState(k, "trend", range);
      for (let i = 0; i < k.b.n; i++) {
        assert.equal(
          f.states["break-close-tactic"][i],
          agree(f.states["break-close"][i], adaptive[i]),
        );
        assert.equal(
          f.states["break-retest-tactic"][i],
          agree(f.states["break-retest"][i], trend[i]),
        );
        for (const m of MICRO_CONTEXT_METHODS) {
          const s = f.states[m][i];
          assert.ok(s === -1 || s === 0 || s === 1);
          if (s) counts.get(m)![s > 0 ? 0 : 1]++;
        }
        if (f.states["activity-acceleration-relative"][i])
          assert.equal(
            f.states["activity-acceleration-relative"][i],
            f.states["activity-acceleration"][i],
          );
        if (f.states["break-retest-market"][i])
          assert.equal(f.states["break-retest-market"][i], f.states["break-retest"][i]);
      }
    }
  for (const [method, [long, short]] of counts)
    assert.ok(long > 0 && short > 0, `${method}: non-vacuous long/short coverage`);
  // Relative and market children have no evidence in a single-symbol universe.
  for (const k of makeUniverse(bars.filter((b) => b.sym === "A-USDT")).caches) {
    const f = microFrame(k, "fast");
    assert.ok(f.states["activity-acceleration-relative"].every((s) => s === 0));
    assert.ok(f.states["break-retest-market"].every((s) => s === 0));
  }
});

test("all context subsets and inverses retain closed-prefix causality, including unfinished higher bars", () => {
  const u = makeUniverse(bars),
    full = new Map<string, Int8Array>();
  const specs = [...microFamilySpecs(), ...inverseMicroSpecs()].filter((s) => child(s.id));
  assert.equal(specs.length, 112);
  for (const spec of specs)
    for (const k of u.caches)
      if (k.b.tfMin === microAnchorTf(spec.id)) full.set(spec.id + "|" + k.b.sym, spec.fn(k));
  for (const minutes of [7, 17, 37]) {
    const prefix = makeUniverse(bars.map((b) => headBars(b, end - 6 * 3600000 + minutes * 60000)));
    for (const spec of specs)
      for (const k of prefix.caches)
        if (k.b.tfMin === microAnchorTf(spec.id)) {
          const got = spec.fn(k),
            expected = full.get(spec.id + "|" + k.b.sym)!;
          assert.deepEqual(got, expected.slice(0, got.length), `${spec.id}/${k.b.sym}/${minutes}`);
        }
  }
  const mirrors = new Map(inverseMicroSpecs().map((s) => [s.id, s]));
  for (const s of microFamilySpecs().filter((s) => child(s.id)))
    for (const k of u.caches)
      if (k.b.tfMin === microAnchorTf(s.id))
        assert.deepEqual(
          mirrors.get(`inverse-${s.id}`)!.fn(k),
          Int8Array.from(s.fn(k), (v) => -v),
        );
});
