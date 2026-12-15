#!/usr/bin/env node
// Validate the full 30-symbol offline replay's data, source universe and effective runtime settings before scoring.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { CoreDb } from "../src/core/server/db.server.ts";
import { CoreRuntime, processedBaseDiscoverySettings } from "../src/core/server/runtime.server.ts";
import { INDICATIONS } from "../src/core/indications/registry.ts";
import { SIGNAL_SOURCES, DEFAULT_SIGNALS, signalSettings } from "../src/core/signal-config.ts";
import { signalCombos } from "../src/core/signals.ts";
import { studyWithRequestedWindow } from "./lib/session-study.mjs";
import { portfolioArmLimit } from "../src/core/pipeline/pipeline.ts";

const root = resolve("docs/indication-research-30x21d");
const protocol = JSON.parse(readFileSync(resolve(root, "protocol.json"), "utf8"));
const market = JSON.parse(readFileSync(resolve(root, "market-manifest.json"), "utf8"));
const desk = JSON.parse(readFileSync(resolve(root, "desk-settings.json"), "utf8"));
const protocolSha = createHash("sha256").update(readFileSync(resolve(root, "protocol.json"))).digest("hex");
const feedBytes = readFileSync(resolve(root, market.feed.path));
const sha = createHash("sha256").update(feedBytes).digest("hex");
assert.equal(protocolSha, market.protocol.sha256, "protocol checksum matches the acquisition manifest");
assert.equal(sha, market.feed.sha256, "feed checksum matches the acquisition manifest");
assert.equal(protocol.universe.length, 30);
assert.deepEqual(market.symbols, protocol.universe, "feed and run use the exact same 30-symbol universe");
assert.equal(market.startT, Date.parse(protocol.dataWindow.from));
assert.equal(market.endTExclusive, Date.parse(protocol.dataWindow.toExclusive));
assert.equal(market.evaluationStartT, Date.parse(protocol.forwardScoring.from));
assert.equal(market.addedContracts.length, 10);
for (const contract of market.addedContracts) {
  assert.equal(contract.status, 1, `${contract.symbol}: active contract status`);
  assert.equal(contract.apiStateOpen, true, `${contract.symbol}: open contract`);
  assert.ok(contract.launchTime <= market.startT, `${contract.symbol}: predates the sample`);
}
assert.equal(protocol.candidateUniverse.registryIdentityCountAtFreeze, INDICATIONS.length);
assert.equal(protocol.candidateUniverse.engineIdentityCountAtFreeze,
  INDICATIONS.filter((source) => !source.id.startsWith("sig-") && !source.id.startsWith("s2-")).length);
assert.equal(protocol.candidateUniverse.signalSourceDefinitionsAtFreeze, SIGNAL_SOURCES.length);
assert.equal(protocol.candidateUniverse.signalLaneCombosAtFreeze,
  signalCombos(signalSettings(DEFAULT_SIGNALS), protocol.candidateUniverse.timeframes).length);

const feed = JSON.parse(gunzipSync(feedBytes).toString("utf8"));
assert.equal(feed.tickers.length, 30);
for (const symbol of protocol.universe) {
  const minutes = feed.candles[`${symbol}|1`];
  const hours = feed.candles[`${symbol}|60`];
  assert.equal(minutes?.length, 30_240, `${symbol}: complete 21-day minute bars`);
  assert.equal(hours?.length, 504, `${symbol}: complete hourly rank bars`);
  assert.equal(minutes[0].t, market.startT, `${symbol}: first bar matches the frozen start`);
  assert.equal(minutes.at(-1).t, market.endTExclusive - 60_000, `${symbol}: last bar matches the frozen end`);
  for (let i = 1; i < minutes.length; i++)
    assert.equal(minutes[i].t - minutes[i - 1].t, 60_000, `${symbol}: continuous minute sequence at row ${i}`);
}

const db = new CoreDb(":memory:");
const runtime = new CoreRuntime(db, undefined, { market: "synthetic" });
try {
  runtime.updateSettings(desk.settings);
  runtime.updateSettings({}, studyWithRequestedWindow(desk.wf, protocol.fitAndWarmup.hours, protocol.forwardScoring.hours));
  const s = runtime.settings;
  const w = runtime.wf;
  assert.deepEqual(s.focus, []);
  assert.deepEqual(s.disabledKinds, []);
  assert.deepEqual(s.tfs, [1, 5, 15, 30]);
  for (const [key, value] of Object.entries(desk.settings.toggles)) assert.equal(s.toggles[key], value, `${key} strategy toggle`);
  for (const [key, value] of Object.entries(desk.settings.tactics)) assert.equal(s.tactics[key], value, `${key} entry tactic`);
  assert.equal(s.signals.enabled, true);
  assert.equal(s.signals.sourcesMode, "deny", "an empty signal deny-list enables every registered Signal source");
  assert.equal(s.signals.count, 0);
  assert.equal(s.signals.maxPositions, 0);
  assert.equal(s.signals.maxOpen, 0);
  assert.equal(s.signals.perSymbol, 0);
  assert.equal(s.signals.strategies.dca, true);
  assert.equal(s.signals.strategies.axis, true);
  assert.equal(s.grid.completeProcessing, true);
  assert.equal(s.grid.allSets, true);
  const exhaustive = processedBaseDiscoverySettings(s);
  assert.equal(exhaustive.exitStrategy.maxConfigsPerPair, 0, "complete processing removes the Historic Exit config cap");
  assert.equal(exhaustive.signals.count, 0, "complete processing removes the Signal source rank cap");
  assert.equal(exhaustive.signals.coordination.count, 0, "complete processing removes the Signal coordination cap");
  assert.deepEqual(s.grid.micro.tp, desk.settings.grid.micro.tp, "Micro targets match the frozen configuration");
  assert.deepEqual(s.grid.micro.slOfTp, desk.settings.grid.micro.slOfTp, "Micro stop ratios match the frozen configuration");
  assert.deepEqual(s.grid.micro.trailOfTp, desk.settings.grid.micro.trailOfTp, "Micro trailing ratios match the frozen configuration");
  assert.equal(s.grid.micro.trailSlOfTp, desk.settings.grid.micro.trailSlOfTp);
  assert.equal(s.grid.micro.tpNetOfCost, desk.settings.grid.micro.tpNetOfCost);
  assert.ok(Number.isFinite(s.grid.micro.minSl) && s.grid.micro.minSl > 0, "runtime-normalized Micro stop floor is finite and positive");
  assert.equal(s.refineTop, 0);
  assert.equal(s.mainTop, 0);
  assert.equal(s.evalTop, 0);
  assert.equal(portfolioArmLimit(s), Infinity, "complete processing ignores the legacy armTop setting");
  assert.equal(w.completeProcessing, true);
  assert.equal(w.causalBase, true);
  assert.deepEqual([w.maxPositions, w.maxOpen, w.maxPerSymbol, w.maxPerSide], [0, 0, 0, 0]);
  assert.equal(w.coord.enabled, true);
  assert.equal(w.coord.confirm, true);
  assert.deepEqual([w.processedStages.validationN, w.processedStages.realN, w.processedStages.execN], [12, 12, 12]);
  assert.deepEqual(w.processedStages.tpDrawdownHours, [12, 20, 40]);
  process.stdout.write(`${JSON.stringify({
    verified: true,
    symbols: protocol.universe.length,
    windowHours: protocol.dataWindow.hours,
    warmupHours: protocol.fitAndWarmup.hours,
    forwardHours: protocol.forwardScoring.hours,
    registryIdentities: INDICATIONS.length,
    engineIdentities: protocol.candidateUniverse.engineIdentityCountAtFreeze,
    signalSourceDefinitions: SIGNAL_SOURCES.length,
    signalLaneCombos: protocol.candidateUniverse.signalLaneCombosAtFreeze,
    tfs: s.tfs,
    strategyToggles: s.toggles,
    tactics: s.tactics,
    signals: { enabled: s.signals.enabled, dca: s.signals.strategies.dca, axis: s.signals.strategies.axis },
    coordination: { enabled: w.coord.enabled, confirm: w.coord.confirm },
    completeProcessing: s.grid.completeProcessing && w.completeProcessing,
    effectiveConfigCaps: { historicExit: exhaustive.exitStrategy.maxConfigsPerPair, signals: exhaustive.signals.count, signalCoordination: exhaustive.signals.coordination.count },
    effectiveMicroProtection: s.grid.micro,
    caps: { enginePositions: w.maxPositions, signalPositions: s.signals.maxPositions, openOrders: w.maxOpen, perSymbol: w.maxPerSymbol },
    feedSha256: sha,
  }, null, 2)}\n`);
} finally {
  runtime.dispose();
}
