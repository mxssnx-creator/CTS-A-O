import assert from "node:assert/strict";
import { test } from "node:test";

import { DEFAULT_GATES, DEFAULT_SETTINGS } from "./config.ts";
import { minPfOf } from "./minimal-coord.ts";
import { allCombos } from "./pipeline/pipeline.ts";
import { DEFAULT_SIGNALS, mergeSignals, signalSourceEnabled } from "./signal-config.ts";
import { checkSettings } from "./settings-check.ts";

test("replay-paused sources can be individually enabled in existing or research profiles", () => {
  const name = "r-nr-break";
  assert.equal(signalSourceEnabled(DEFAULT_SIGNALS, name), false);
  assert.equal(signalSourceEnabled(mergeSignals(DEFAULT_SIGNALS, { sources: { [name]: true } }), name), true);
  assert.equal(signalSourceEnabled(DEFAULT_SIGNALS, "atr-break"), true);
  assert.equal(signalSourceEnabled(DEFAULT_SIGNALS, "act-hf"), true);
});

test("an exact exclusion removes the sampled bot and lane, including inside explicit focus", () => {
  const focus = ["follow|mc-vwapd-3"];
  const active = allCombos(focus, [], [1, 5], 0, false, 0, DEFAULT_SETTINGS.disabledPairs);
  assert.ok(active.some(({ ind }) => ind === "mc-vwapd-3@m5"));
  assert.ok(!active.some(({ ind }) => ind === "mc-vwapd-3@m1"));
  assert.ok(allCombos(focus, [], [1], 0, false, 0, []).some(({ ind }) => ind === "mc-vwapd-3@m1"));
  assert.doesNotThrow(() => checkSettings({ disabledPairs: DEFAULT_SETTINGS.disabledPairs }));
  assert.throws(() => checkSettings({ disabledPairs: ["mc-vwapd-3"] }), /disabledPairs/);
});

test("the conservative profile has independent range floors and retains the Signal floor", () => {
  assert.equal(minPfOf(DEFAULT_GATES, "mc"), 1.05);
  assert.equal(minPfOf(DEFAULT_GATES, "mn"), 1.10);
  assert.equal(minPfOf(DEFAULT_GATES, "sh"), 1.15);
  assert.equal(minPfOf(DEFAULT_GATES, "lr"), 1.10);
  assert.equal(minPfOf(DEFAULT_GATES, "sh", "sig-atr-break-s"), 1.5);
});
