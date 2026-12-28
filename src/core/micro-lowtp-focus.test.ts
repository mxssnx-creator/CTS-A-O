import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_SETTINGS, MICRO_LOW_TP_FOCUS } from "./config.ts";
import { INDICATION_BY_ID } from "./indications/registry.ts";
import { isMicroInd, microIndFits, MICRO_LOW_TP_CANDIDATE_IDS } from "./indications/micro.ts";
import { MICRO_RANGE, MICRO_TP } from "./minimal-coord.ts";
import { allCombos, baseRangeProtects } from "./pipeline/pipeline.ts";
import { protectGrid } from "./sim/walkforward.ts";
import { baseFocus } from "./server/runtime.server.ts";

test("low-TP candidates are registered and routable, but stay out of automatic factory focus", () => {
  assert.equal(MICRO_LOW_TP_FOCUS.length, 19);
  assert.equal(new Set(MICRO_LOW_TP_FOCUS).size, MICRO_LOW_TP_FOCUS.length);
  const combos = allCombos(MICRO_LOW_TP_FOCUS, undefined, [1, 5, 15, 30], 5);
  const automatic = baseFocus(DEFAULT_SETTINGS);
  const explicitlyEnabled = baseFocus({ ...DEFAULT_SETTINGS, focus: [...DEFAULT_SETTINGS.focus, ...MICRO_LOW_TP_FOCUS] });
  assert.ok(MICRO_LOW_TP_CANDIDATE_IDS.every((id) => !automatic.some((pair) => pair.startsWith(`follow|${id}`))));
  for (const pair of MICRO_LOW_TP_FOCUS) {
    assert.ok(!DEFAULT_SETTINGS.focus.includes(pair), `${pair} is not promoted without replay evidence`);
    assert.ok(explicitlyEnabled.includes(pair), `${pair} remains explicitly selectable`);
    const split = pair.indexOf("|");
    const lane = pair.slice(split + 1);
    const base = lane.slice(0, lane.lastIndexOf("@"));
    assert.ok(INDICATION_BY_ID.has(base), `${base} registered`);
    assert.ok(combos.some((combo) => `${combo.bot}|${combo.ind}` === pair), `${pair} reaches Base combos`);
    if (isMicroInd(base)) {
      assert.equal(microIndFits(true, "mc", true), true, `${base} is admitted to Micro cells`);
      assert.equal(microIndFits(true, "mn", true), false, `${base} stays out of Minimal-only cells`);
    } else assert.equal(microIndFits(true, "mc", false, true), true, `${base} is admitted as a first-class Micro source`);
  }

  const grid = { ...DEFAULT_SETTINGS.grid, trailingOnly: false, holdH: [16], micro: { ...MICRO_RANGE } };
  const cells = baseRangeProtects(grid, DEFAULT_SETTINGS.cost)
    .filter((protect) => protect.tag === "mc");
  const execution = protectGrid(15, grid, DEFAULT_SETTINGS.cost).filter((protect) => protect.tag === "mc");
  const netTargets = new Set(cells.map((protect) => +(protect.tp - DEFAULT_SETTINGS.cost).toFixed(6)));
  const executableTargets = new Set(execution.map((protect) => +(protect.tp - DEFAULT_SETTINGS.cost).toFixed(6)));
  assert.deepEqual([...netTargets].sort((a, b) => a - b), [...MICRO_TP]);
  assert.deepEqual([...executableTargets].sort((a, b) => a - b), [...MICRO_TP]);
  assert.ok(execution.every((protect) => protect.sl <= protect.tp * (MICRO_RANGE.maxSlRatio ?? 4) + 1e-12));
});

