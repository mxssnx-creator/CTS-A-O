import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_SETTINGS } from "../config.ts";
import { processedBaseDiscoverySettings } from "./runtime.server.ts";

test("complete processing removes Historic Exit and Signal count caps from the effective discovery settings", () => {
  const input = {
    ...DEFAULT_SETTINGS,
    grid: { ...DEFAULT_SETTINGS.grid, completeProcessing: true },
    exitStrategy: { ...DEFAULT_SETTINGS.exitStrategy, maxConfigsPerPair: 24 },
    signals: {
      ...DEFAULT_SETTINGS.signals,
      count: 40,
      coordination: { ...DEFAULT_SETTINGS.signals.coordination, count: 20 },
    },
  };
  const effective = processedBaseDiscoverySettings(input);
  assert.equal(effective.exitStrategy.maxConfigsPerPair, 0);
  assert.equal(effective.signals.count, 0);
  assert.equal(effective.signals.coordination.count, 0);
  assert.equal(input.exitStrategy.maxConfigsPerPair, 24, "discovery normalization does not mutate saved settings");
  assert.equal(input.signals.count, 40);
  assert.equal(input.signals.coordination.count, 20);
});

test("bounded processing keeps its configured Historic Exit and Signal count ceilings", () => {
  const input = {
    ...DEFAULT_SETTINGS,
    grid: { ...DEFAULT_SETTINGS.grid, completeProcessing: false },
    exitStrategy: { ...DEFAULT_SETTINGS.exitStrategy, maxConfigsPerPair: 24 },
    signals: {
      ...DEFAULT_SETTINGS.signals,
      count: 40,
      coordination: { ...DEFAULT_SETTINGS.signals.coordination, count: 20 },
    },
  };
  const effective = processedBaseDiscoverySettings(input);
  assert.equal(effective.exitStrategy.maxConfigsPerPair, 24);
  assert.equal(effective.signals.count, 40);
  assert.equal(effective.signals.coordination.count, 20);
});
