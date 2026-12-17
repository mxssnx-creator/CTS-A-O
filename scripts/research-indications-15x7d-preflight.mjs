#!/usr/bin/env node
// Fail closed unless the frozen 15-symbol feed, complete config scope, stage gates and minute cadence all match.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { DEFAULT_SETTINGS } from "../src/core/config.ts";
import { CoreDb } from "../src/core/server/db.server.ts";
import { CoreRuntime, processedBaseDiscoverySettings } from "../src/core/server/runtime.server.ts";
import { INDICATIONS } from "../src/core/indications/registry.ts";
import { SIGNAL_SOURCES, DEFAULT_SIGNALS, signalSettings, signalSourceEnabled } from "../src/core/signal-config.ts";
import { signalCombos } from "../src/core/signals.ts";
import { studyWithRequestedWindow } from "./lib/session-study.mjs";
import { portfolioArmLimit } from "../src/core/pipeline/pipeline.ts";
import { baseMinPfOf, minPfOf } from "../src/core/minimal-coord.ts";

const root = resolve("docs/indication-research-15x7d");
const protocolBytes = readFileSync(resolve(root, "protocol.json"));
const marketBytes = readFileSync(resolve(root, "market-manifest.json"));
const deskBytes = readFileSync(resolve(root, "desk-settings.json"));
const protocol = JSON.parse(protocolBytes.toString("utf8"));
const market = JSON.parse(marketBytes.toString("utf8"));
const desk = JSON.parse(deskBytes.toString("utf8"));
const feedBytes = readFileSync(resolve(root, market.feed.path));
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const assertCoordination = (actual, expected, name) => {
  assert.ok(actual && actual !== false, `${name} range is enabled`);
  assert.deepEqual(Object.fromEntries(Object.keys(expected).map((key) => [key, actual[key]])), expected,
    `${name} uses its own complete current coordination grid`);
};
assert.equal(sha(protocolBytes), market.protocol.sha256, "protocol checksum matches manifest");
assert.equal(sha(deskBytes), market.deskSettings.sha256, "desk settings checksum matches manifest");
assert.equal(sha(feedBytes), market.feed.sha256, "feed checksum matches manifest");
assert.equal(protocol.schema, "cts-indication-research-15x7d-v1");
assert.equal(protocol.universe.length, 15);
assert.deepEqual(market.symbols, protocol.universe, "feed manifest and protocol share the exact universe");
assert.equal(market.networkRequests, 0, "subset reuses frozen data without additional requests");
assert.equal(market.startT, Date.parse(protocol.dataWindow.from));
assert.equal(market.scoreStartT, Date.parse(protocol.forwardScoring.from));
assert.equal(market.endTExclusive, Date.parse(protocol.dataWindow.toExclusive));
assert.equal(protocol.dataWindow.hours, 336);
assert.equal(protocol.fitAndWarmup.hours, 168);
assert.equal(protocol.forwardScoring.hours, 168);
assert.equal(protocol.fitAndWarmup.toExclusive, protocol.forwardScoring.from, "fit and scoring windows meet exactly");
assert.ok(Date.parse(protocol.fitAndWarmup.from) < Date.parse(protocol.forwardScoring.from),
  "causal Base evaluation starts before the simulated trading window");
assert.equal(protocol.fitAndWarmup.from, protocol.dataWindow.from, "the frozen feed contains the complete causal Base window");
assert.equal(protocol.stageAndSetPolicy.cycleMinutes, 1);
assert.equal(protocol.stageAndSetPolicy.completeProcessing, true);
assert.equal(protocol.stageAndSetPolicy.allSets, false, "non-Base diagnostic tapes are not part of the performance run");
assert.equal(protocol.stageAndSetPolicy.baseRanges, true, "only Base-qualified ranges continue");
assert.equal(protocol.stageAndSetPolicy.baseTargets, true, "only Base-qualified targets continue");
assert.equal(protocol.stageAndSetPolicy.seatSet, "validated", "every stage uses its qualified predecessor cohort");
assert.equal(protocol.executionPlan.maxSourceCaps, 0);
assert.equal(protocol.executionPlan.maxLaneCaps, 0);
assert.equal(protocol.executionPlan.maxConfigCaps, 0);
assert.equal(protocol.executionPlan.maxStrategyCaps, 0);
assert.equal(protocol.candidateUniverse.registryIdentityCountAtFreeze, INDICATIONS.length);
assert.equal(protocol.candidateUniverse.engineIdentityCountAtFreeze,
  INDICATIONS.filter((source) => !source.id.startsWith("sig-") && !source.id.startsWith("s2-")).length);
assert.equal(protocol.candidateUniverse.signalSourceDefinitionsAtFreeze, SIGNAL_SOURCES.length);
assert.equal(protocol.candidateUniverse.signalSourcesEnabledAtFreeze, SIGNAL_SOURCES.length);
assert.equal(SIGNAL_SOURCES.filter((source) => signalSourceEnabled(DEFAULT_SIGNALS, source.name)).length,
  SIGNAL_SOURCES.length, "the frozen default evaluates every registered Signal source");
assert.equal(protocol.candidateUniverse.signalLaneCombosAtFreeze,
  signalCombos(signalSettings(DEFAULT_SIGNALS), protocol.candidateUniverse.timeframes).length);
assert.deepEqual(protocol.candidateUniverse.configuredRangeCoordinations.micro.targets,
  DEFAULT_SETTINGS.grid.micro.tp, "protocol locks the production Micro market-distance targets");
assert.deepEqual(protocol.candidateUniverse.configuredRangeCoordinations.micro.absoluteStops,
  DEFAULT_SETTINGS.grid.micro.slSteps, "protocol locks the production Micro absolute-stop steps");
assert.equal(protocol.candidateUniverse.configuredRangeCoordinations.micro.maxSlRatio, 4);
assert.equal(protocol.candidateUniverse.configuredRangeCoordinations.micro.baseDiscoveryPf, 0.9);
assert.equal(protocol.candidateUniverse.configuredRangeCoordinations.minimal.enabled, true);
assert.equal(protocol.candidateUniverse.configuredRangeCoordinations.short.enabled, true);

const feed = JSON.parse(gunzipSync(feedBytes).toString("utf8"));
assert.equal(feed.tickers.length, 15);
const scoreFrom = market.scoreStartT, startT = market.startT, endT = market.endTExclusive;
const ranked = feed.tickers.map((ticker) => ({ sym: ticker.sym, quoteVolumeUsd: ticker.quoteVol }))
  .sort((a, b) => b.quoteVolumeUsd - a.quoteVolumeUsd || a.sym.localeCompare(b.sym));
assert.deepEqual(ranked.map((x) => x.sym), protocol.universeSelection.selected.map((x) => x.sym),
  "ranking snapshot matches frozen top-15 order");
for (const sym of protocol.universe) {
  const minute = feed.candles[`${sym}|1`];
  const hourly = feed.candles[`${sym}|60`];
  assert.equal(minute?.length, 20_160, `${sym}: complete 14-day minute slice`);
  assert.equal(hourly?.length, 336, `${sym}: complete 14-day hourly rank slice`);
  assert.equal(minute[0].t, startT, `${sym}: starts at frozen window`);
  assert.equal(minute.at(-1).t, endT - 60_000, `${sym}: ends at frozen window`);
  assert.equal(hourly[0].t, startT, `${sym}: hourly rank starts at frozen window`);
  assert.equal(hourly.at(-1).t, endT - 3_600_000, `${sym}: hourly rank ends at frozen window`);
  assert.equal(minute[10_080].t, scoreFrom, `${sym}: scoring boundary is exactly after seven fit days`);
  assert.equal(minute[10_079].t, scoreFrom - 60_000, `${sym}: no fit candle crosses the scoring boundary`);
  for (let i = 1; i < minute.length; i++) assert.equal(minute[i].t - minute[i - 1].t, 60_000, `${sym}: minute continuity ${i}`);
  for (let i = 1; i < hourly.length; i++) assert.equal(hourly[i].t - hourly[i - 1].t, 3_600_000, `${sym}: hourly continuity ${i}`);
}

const db = new CoreDb(":memory:");
const runtime = new CoreRuntime(db, undefined, { market: "synthetic" });
try {
  runtime.updateSettings(desk.settings);
  runtime.updateSettings({ symbols: 15 });
  runtime.updateSettings({}, studyWithRequestedWindow(desk.wf, protocol.fitAndWarmup.hours, protocol.forwardScoring.hours));
  const s = runtime.settings, w = runtime.wf;
  assert.equal(s.symbols, 15);
  assert.deepEqual(s.focus, [], "empty Focus processes the entire indication catalog");
  assert.deepEqual(s.disabledKinds, [], "no indication family is disabled in the discovery pass");
  assert.deepEqual(s.tfs, [1, 5, 15, 30]);
  for (const [key, value] of Object.entries(desk.settings.toggles)) assert.equal(s.toggles[key], value, `${key} strategy`);
  for (const [key, value] of Object.entries(desk.settings.tactics)) assert.equal(s.tactics[key], value, `${key} tactic`);
  assert.equal(s.signals.enabled, true);
  assert.equal(s.signals.sourcesMode, "deny");
  assert.equal(SIGNAL_SOURCES.filter((source) => signalSourceEnabled(s.signals, source.name)).length,
    SIGNAL_SOURCES.length, "no registered Signal source is omitted by the frozen settings");
  assert.equal(s.signals.count, 0);
  assert.equal(s.signals.maxPositions, 0);
  assert.equal(s.signals.maxOpen, 0);
  assert.equal(s.signals.perSymbol, 0);
  assert.equal(s.signals.strategies.dca, true);
  assert.equal(s.signals.strategies.axis, true);
  assert.equal(s.grid.completeProcessing, true);
  assert.equal(s.grid.allSets, false, "diagnostic non-Base tapes are excluded from the performance run");
  assert.equal(s.grid.baseRanges, true, "only Base-passed ranges expand into Main");
  assert.equal(s.grid.baseTargets, true, "only Base-passed targets expand into Main");
  assert.deepEqual(s.grid.micro.tp, DEFAULT_SETTINGS.grid.micro.tp, "frozen desk uses the current market-distance TP ladder");
  assert.equal(s.grid.micro.tpNetOfCost, false, "Micro TP values are already market-price distances");
  assert.deepEqual(s.grid.micro.slSteps, DEFAULT_SETTINGS.grid.micro.slSteps, "frozen desk uses the absolute-stop ladder");
  assert.equal(s.grid.micro.maxSlRatio, 4, "frozen desk enforces the default 4x Micro stop cap");
  assert.ok(s.grid.minimal && s.grid.short, "Micro, Minimal and Short range coordinations are all enabled");
  assertCoordination(s.grid.minimal, DEFAULT_SETTINGS.grid.minimal, "Minimal");
  assertCoordination(s.grid.short, DEFAULT_SETTINGS.grid.short, "Short");
  assert.equal(s.gates.rangeMinPf.micro, 0.9, "Micro Base discovery floor is frozen at 0.90");
  assert.equal(baseMinPfOf(s.gates, "mc", "micro-rsi2-14", 0.1), 0.9,
    "only the first three Micro market-distance targets use the Base discovery floor");
  assert.equal(minPfOf(s.gates, "mc", "micro-rsi2-14", 0.1), 1.05,
    "post-Base Micro gates remain strictly above PF 1");
  const exhaustive = processedBaseDiscoverySettings(s);
  assert.equal(exhaustive.exitStrategy.maxConfigsPerPair, 0);
  assert.equal(exhaustive.signals.count, 0);
  assert.equal(exhaustive.signals.coordination.count, 0);
  assert.equal(s.refineTop, 0);
  assert.equal(s.mainTop, 0);
  assert.equal(s.evalTop, 0);
  assert.equal(portfolioArmLimit(s), Infinity);
  assert.equal(w.completeProcessing, true);
  assert.equal(w.seatSet, "validated", "every stage seats only the validated predecessor cohort");
  assert.equal(w.causalBase, true);
  assert.deepEqual([w.maxPositions, w.maxOpen, w.maxPerSymbol, w.maxPerSide], [0, 0, 0, 0]);
  assert.deepEqual([w.stepH, w.continuous, w.decisionMin], [1 / 60, true, 1], "one-minute outer cycle and decision cadence");
  assert.equal(w.recordValidation, false,
    "per-minute processing remains event-driven; the full all-config coverage scan occurs at run end only");
  assert.equal(w.coord.enabled, true);
  assert.equal(w.coord.confirm, true);
  assert.deepEqual([w.processedStages.validationN, w.processedStages.realN, w.processedStages.execN], [12, 12, 12]);
  assert.deepEqual(w.processedStages.tpDrawdownHours, [12, 20, 40]);
  process.stdout.write(`${JSON.stringify({
    verified: true,
    symbols: protocol.universe.length,
    fitHours: protocol.fitAndWarmup.hours,
    forwardHours: protocol.forwardScoring.hours,
    oneMinuteCycles: 7 * 24 * 60,
    registryIdentities: INDICATIONS.length,
    engineIdentities: protocol.candidateUniverse.engineIdentityCountAtFreeze,
    signalSourceDefinitions: SIGNAL_SOURCES.length,
    signalLaneCombos: protocol.candidateUniverse.signalLaneCombosAtFreeze,
    tfs: s.tfs,
    strategyToggles: s.toggles,
    signals: { enabled: s.signals.enabled, dca: s.signals.strategies.dca, axis: s.signals.strategies.axis },
    coordination: { enabled: w.coord.enabled, confirm: w.coord.confirm },
    completeProcessing: true,
    rangeCoordinations: { micro: true, minimal: true, short: true },
    microGrid: { targets: s.grid.micro.tp, targetMode: "market-price-distance", absoluteStops: s.grid.micro.slSteps,
      maxSlRatio: s.grid.micro.maxSlRatio, baseDiscoveryPf: baseMinPfOf(s.gates, "mc", "micro-rsi2-14", 0.1),
      laterStagePfFloor: minPfOf(s.gates, "mc", "micro-rsi2-14", 0.1) },
    cycleMinutes: 1,
    workersHint: Number(process.env.CTS_RESEARCH_WORKERS) || 3,
    effectiveConfigCaps: { historicExit: exhaustive.exitStrategy.maxConfigsPerPair, signals: exhaustive.signals.count,
      signalCoordination: exhaustive.signals.coordination.count },
    caps: { enginePositions: w.maxPositions, signalPositions: s.signals.maxPositions, openOrders: w.maxOpen, perSymbol: w.maxPerSymbol },
    feedSha256: market.feed.sha256,
  }, null, 2)}\n`);
} finally {
  runtime.dispose();
}
