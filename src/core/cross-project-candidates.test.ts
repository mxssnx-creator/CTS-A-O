// Cross-project candidates (CTS-C research of 8 Dec 2026): the data is kept with its provenance, every candidate type
// maps to an indication this engine registers, and the recorded fold statistics are self-consistent.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { INDICATIONS } from "./indications/registry.ts";
import { checkSettings } from "./settings-check.ts";
import { deskSettings, cells, TYPE_IDS } from "../../scripts/cross-project-desk.mjs";

const data = JSON.parse(readFileSync(new URL("../../docs/cross-project/candidates-20261209.json", import.meta.url), "utf8"));
// CTS-C catalog type -> this engine's indication kinds (ids contain the kind)
const KIND: Record<string, RegExp> = {
  Bollinger_Bounce: /boll|bb-/i,
  RSI_Band: /rsi/i,
  Inverse: /inverse/i,
  Break_Retest: /break|retest/i,
  Break: /break/i,
  Trend: /trend|ema|cross/i,
  Trend_ADX: /adx/i,
  Trend_Efficiency: /trend-breakout|effic/i, // a trend-breakout profile with an efficiency floor (shared/cts-trend-breakout)
  Tactic: /./,
  "Low-Range": /low-range|lowrange/i,
};
describe("cross-project candidates", () => {
  it("carries its provenance and the in-sample caveat", () => {
    assert.match(data.provenance.project, /CTS-C/);
    assert.match(data.provenance.revision, /^[0-9a-f]{40}$/);
    assert.match(data.provenance.caveat, /in-sample/);
    assert.equal(data.postBase.length, 39);
  });
  it("every candidate type maps to at least one indication this engine registers", () => {
    const ids = INDICATIONS.map((i) => i.id);
    for (const type of new Set<string>(data.postBase.map((c: { type: string }) => c.type))) {
      assert.ok(KIND[type], `unmapped candidate type ${type}`);
      assert.ok(ids.some((id) => KIND[type].test(id)), `no registered indication for ${type}`);
    }
  });
  it("PF and net of every fold follow from its gains and losses", () => {
    for (const c of data.postBase)
      for (const f of c.folds) {
        assert.ok(Math.abs(f.gains - f.losses - f.netReturnPct) < 1e-6, `${c.symbol} ${c.type} net`);
        if (f.losses > 0) assert.ok(Math.abs(f.gains / f.losses - f.returnProfitFactor) < 1e-6, `${c.symbol} ${c.type} PF`);
      }
  });
  it("selection was net-positive in both folds on tight ranges, with small samples", () => {
    const ranges = new Set(data.postBase.map((c: { range: string }) => c.range));
    for (const r of ["Micro", "Minimal", "Short"]) assert.ok(ranges.has(r), r);
    for (const c of data.postBase) {
      assert.equal(c.folds.length, 2);
      for (const f of c.folds) assert.ok(f.netReturnPct > 0 && f.closes >= 1);
    }
    assert.ok(Math.max(...data.postBase.flatMap((c: { folds: { closes: number }[] }) => c.folds.map((f) => f.closes))) < 30, "samples stay small");
  });
  it("the strongest sibling candidate, inverse PSAR, is already in this engine's default focus", () => {
    assert.ok(INDICATIONS.some((i) => i.id.includes("inverse-known-sar-std")) || readFileSync(new URL("./indications/context-default-focus.ts", import.meta.url), "utf8").includes("inverse-known-sar-std"));
  });
  it("the desk snapshot runs every candidate type, with each candidate cell's exact geometry, and is valid settings", () => {
    const d = deskSettings();
    assert.doesNotThrow(() => checkSettings(d.settings));
    const ids = new Set(INDICATIONS.map((i) => i.id));
    for (const f of d.settings.focus) assert.ok(ids.has(f.split("|")[1]), `unregistered focus id ${f}`);
    for (const t of new Set<string>(data.postBase.map((c: { type: string }) => c.type)))
      for (const id of TYPE_IDS[t]) assert.ok(d.settings.focus.includes(`follow|${id}`) && d.settings.focus.includes(`revert|${id}`), `${t} ${id}`);
    const cs = cells();
    assert.deepEqual(Object.keys(cs).sort(), ["Low-Range", "Micro", "Minimal", "Short"]);
    const grid = d.settings.grid as unknown as {
      micro: { tp: number[] };
      minimal: { maxHoldMin: number };
      short: { maxHoldMin: number };
      lowRange: { maxHoldMin: number; steps: number[] };
    };
    assert.equal(grid.micro.tp[0], cs.Micro.tp);
    assert.equal(grid.minimal.maxHoldMin, 30);
    assert.equal(grid.short.maxHoldMin, 60);
    assert.equal(grid.lowRange.maxHoldMin, 15);
    assert.equal(grid.lowRange.steps[0], 4);
  });
});
