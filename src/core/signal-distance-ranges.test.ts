import assert from "node:assert/strict";
import { test } from "node:test";

import { DEFAULT_SETTINGS } from "./config.ts";
import { INDICATION_BY_ID, signalSourceOf } from "./indications/registry.ts";
import { signalId, signalRangeOf } from "./signal-config.ts";
import { parseSignalCoordinationId, signalProtectionRange } from "./signal-coordination.ts";
import { mergeSignals, signalCombos, signalProtects, signalSettings } from "./signals.ts";
import { signalCoordinationProtects } from "./server/runtime.server.ts";

test("the three coordinator switches partition the reference protections", () => {
  const { signals, grid, cost } = DEFAULT_SETTINGS;
  for (const [toggle, range] of [["short", "short"], ["normal", "medium"], ["long", "long"]] as const) {
    const settings = { short: false, normal: false, long: false, [toggle]: true };
    const cells = signalCoordinationProtects(grid, cost, settings, signals);
    assert.ok(cells.length > 0);
    assert.deepEqual(cells, signalProtects(signals).filter((cell) => signalProtectionRange(cell) === range));
  }
});

test("long standalone and coordination inputs have their own identities on slow lanes", () => {
  const settings = signalSettings({
    sourcesMode: "allow",
    sources: { "ema-cross": true, "macd-cross": true, "rsi-reversal": true },
    lanes: [5, 15, 30],
    ranges: { short: true, medium: true, long: true },
  });
  const combos = signalCombos(settings, settings.lanes);
  const id = signalId("ema-cross", "long");
  assert.ok(INDICATION_BY_ID.has(id));
  assert.equal(signalRangeOf(id + "@m30"), "long");
  assert.equal(signalSourceOf(id + "@m30"), "ema-cross");
  assert.ok(combos.some((combo) => combo.ind === id + "@m30"));
  assert.ok(combos.every((combo) => signalRangeOf(combo.ind) !== "long" || combo.ind.endsWith("@m30")));
  assert.ok(combos.every((combo) => signalRangeOf(combo.ind) !== "medium" || !combo.ind.endsWith("@m30")));
  const longCoordinators = combos.filter((combo) => parseSignalCoordinationId(combo.ind)?.inputMask === 4);
  assert.equal(longCoordinators.length, 5);
  assert.ok(longCoordinators.every((combo) => combo.ind.endsWith("@m30")));
});

test("editing Long sizing preserves the existing Short and Medium factors", () => {
  const current = signalSettings({ rangeVolumeFactors: { short: 1.4, medium: 0.6 } });
  const result = mergeSignals(current, { rangeVolumeFactors: { long: 1.7 } } as never);
  assert.deepEqual(result.rangeVolumeFactors, { short: 1.4, medium: 0.6, long: 1.7 });
});
