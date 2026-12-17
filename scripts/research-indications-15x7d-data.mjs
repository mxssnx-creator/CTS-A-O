#!/usr/bin/env node
// Freeze a 15-symbol, seven-day minute replay from the already checksummed 30-symbol public OHLCV feed.
// Select symbols by the 24h quote volume immediately before the scoring window; make no network requests.
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { INDICATIONS } from "../src/core/indications/registry.ts";
import { DEFAULT_SETTINGS } from "../src/core/config.ts";
import { DEFAULT_SIGNALS, SIGNAL_SOURCES, signalSettings } from "../src/core/signal-config.ts";
import { signalCombos } from "../src/core/signals.ts";

const SOURCE = resolve("docs/indication-research-30x21d");
const OUT = resolve("docs/indication-research-15x7d");
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const FROM = Date.parse("2026-11-30T00:00:00Z");
const SCORE_FROM = Date.parse("2026-12-07T00:00:00Z");
const TO = Date.parse("2026-12-14T00:00:00Z");
const TF = [1, 5, 15, 30];
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const iso = (t) => new Date(t).toISOString();

async function main() {
  await mkdir(OUT, { recursive: true });
  const [feedBytes, marketBytes, protocolBytes, deskBytes] = await Promise.all([
    readFile(resolve(SOURCE, "feed-30x21d.json.gz")),
    readFile(resolve(SOURCE, "market-manifest.json")),
    readFile(resolve(SOURCE, "protocol.json")),
    readFile(resolve(SOURCE, "desk-settings.json")),
  ]);
  const market = JSON.parse(marketBytes.toString("utf8"));
  const priorProtocol = JSON.parse(protocolBytes.toString("utf8"));
  if (sha(feedBytes) !== market.feed.sha256 || sha(protocolBytes) !== market.protocol.sha256)
    throw new Error("Source feed or protocol checksum does not match the frozen 30-symbol manifest");
  if (market.symbols.length !== 30 || priorProtocol.dataWindow.hours !== 504)
    throw new Error("Expected the frozen 30-symbol, 21-day source feed");
  if (!(FROM < SCORE_FROM && SCORE_FROM + 7 * DAY === TO)) throw new Error("Invalid 7-day scoring window");

  const original = JSON.parse(gunzipSync(feedBytes).toString("utf8"));
  const ranked = market.symbols.map((sym) => {
    const minute = original.candles[`${sym}|1`];
    const snapshot = minute?.filter((row) => row.t >= SCORE_FROM - DAY && row.t < SCORE_FROM) ?? [];
    if (snapshot.length !== 1_440 || snapshot[0]?.t !== SCORE_FROM - DAY || snapshot.at(-1)?.t !== SCORE_FROM - MIN)
      throw new Error(`${sym}: missing or discontinuous ranking snapshot`);
    for (let i = 1; i < snapshot.length; i++)
      if (snapshot[i].t - snapshot[i - 1].t !== MIN) throw new Error(`${sym}: ranking snapshot has a gap`);
    return {
      sym,
      quoteVolumeUsd: snapshot.reduce((sum, row) => sum + row.v * row.c, 0),
      last: snapshot.at(-1).c,
      changePct: (snapshot.at(-1).c / snapshot[0].o - 1) * 100,
    };
  }).sort((a, b) => b.quoteVolumeUsd - a.quoteVolumeUsd || a.sym.localeCompare(b.sym));
  const selected = ranked.slice(0, 15);
  if (selected.length !== 15 || new Set(selected.map((x) => x.sym)).size !== 15)
    throw new Error("The frozen universe must contain exactly 15 unique symbols");

  const candles = {};
  for (const { sym } of selected) {
    const minute = original.candles[`${sym}|1`]?.filter((row) => row.t >= FROM && row.t < TO) ?? [];
    const hourly = original.candles[`${sym}|60`]?.filter((row) => row.t >= FROM && row.t < TO) ?? [];
    if (minute.length !== 14 * 1_440 || minute[0]?.t !== FROM || minute.at(-1)?.t !== TO - MIN)
      throw new Error(`${sym}: 14-day minute slice is incomplete`);
    if (hourly.length !== 14 * 24 || hourly[0]?.t !== FROM || hourly.at(-1)?.t !== TO - HOUR)
      throw new Error(`${sym}: 14-day hourly rank slice is incomplete`);
    for (let i = 1; i < minute.length; i++)
      if (minute[i].t - minute[i - 1].t !== MIN) throw new Error(`${sym}: minute slice has a gap or duplicate`);
    for (let i = 1; i < hourly.length; i++)
      if (hourly[i].t - hourly[i - 1].t !== HOUR) throw new Error(`${sym}: hourly slice has a gap or duplicate`);
    candles[`${sym}|1`] = minute;
    candles[`${sym}|60`] = hourly;
  }
  const feed = { tickers: selected.map(({ sym, last, quoteVolumeUsd, changePct }) => ({
    sym, last, quoteVol: quoteVolumeUsd, changePct,
  })), candles };
  const compressed = gzipSync(Buffer.from(JSON.stringify(feed)), { level: 9 });
  const feedFile = "feed-15x7d.json.gz";
  await writeFile(resolve(OUT, feedFile), compressed);

  const universe = selected.map((x) => x.sym);
  const registryIdentityCount = INDICATIONS.length;
  const engineIdentityCount = INDICATIONS.filter((x) => !x.id.startsWith("sig-") && !x.id.startsWith("s2-")).length;
  const signalSourceDefinitions = SIGNAL_SOURCES.length;
  const signalLaneCombos = signalCombos(signalSettings(DEFAULT_SIGNALS), TF).length;
  const protocol = {
    schema: "cts-indication-research-15x7d-v1",
    frozenAt: new Date().toISOString(),
    question: "Across the 15 highest-prior-day-volume symbols and a frozen seven-day 1m scoring window, which exact indication × strategy × range × protection × symbol × direction sets advance through the continuous Main, Real and Exec gates, and what are their closed-only post-Base PF and order counts?",
    venue: "BingX USDT perpetual public OHLCV only; no account, order or signed API access",
    universe,
    universeSelection: {
      method: "Top 15 by quote volume (sum of 1m base volume × close) over the 24 hours immediately before the scoring window",
      snapshotFrom: iso(SCORE_FROM - DAY),
      snapshotToExclusive: iso(SCORE_FROM),
      selected: selected.map(({ sym, quoteVolumeUsd }, rank) => ({ rank: rank + 1, sym, quoteVolumeUsd })),
    },
    barInterval: "1m completed candles; engine-derived 5m, 15m and 30m lanes; only causal completed higher bars are eligible",
    dataWindow: { from: iso(FROM), toExclusive: iso(TO), hours: 336, days: 14 },
    fitAndWarmup: { from: iso(FROM), toExclusive: iso(SCORE_FROM), hours: 168 },
    forwardScoring: { from: iso(SCORE_FROM), toExclusive: iso(TO), hours: 168 },
    candidateUniverse: {
      selection: "Every engine identity eligible under allCombos(empty Focus, disabledKinds=[]), plus every Signal identity from the full registered Signal catalog; no family or source sampling",
      timeframes: TF,
      directions: ["long", "short"],
      strategyTypes: ["normal", "trailing", "exit", "block", "blockActive", "dca", "dcaActive", "axis", "signal"],
      processing: "Evaluate every configured engine identity and Base cell; only exact Base-qualified ranges and targets advance, with every downstream protection config available for those validated targets; no ranking, lane, source, execution or inventory cap",
      registryIdentityCountAtFreeze: registryIdentityCount,
      engineIdentityCountAtFreeze: engineIdentityCount,
      signalSourceDefinitionsAtFreeze: signalSourceDefinitions,
      signalSourcesEnabledAtFreeze: signalSourceDefinitions,
      signalLaneCombosAtFreeze: signalLaneCombos,
      configuredRangeCoordinations: {
        micro: { targets: [...DEFAULT_SETTINGS.grid.micro.tp], targetMode: "market-price-distance",
          absoluteStops: [...DEFAULT_SETTINGS.grid.micro.slSteps], maxSlRatio: DEFAULT_SETTINGS.grid.micro.maxSlRatio,
          baseDiscoveryPf: 0.9, laterStagePfFloor: 1.05 },
        minimal: { enabled: !!DEFAULT_SETTINGS.grid.minimal },
        short: { enabled: !!DEFAULT_SETTINGS.grid.short },
      },
    },
    stageAndSetPolicy: {
      scope: "all registered identities and configured Base cells are evaluated; only exact Base-qualified ranges and targets continue through their full downstream protection grids on every eligible lane, symbol, direction and enabled strategy type",
      cycle: "One-minute replay cycle. Every closed outcome updates its own persistent stage ledger; all eligible stages continue within the same chronological cycle, and open positions remain held but never count as closed Last-N samples.",
      progress: "The simulation clock advances every minute. Stage admission is event-driven on each candidate entry/close; full set-coverage reporting is scanned once at the end instead of rescanning every config each minute.",
      gating: "Base Micro targets 0.1%-0.3% may enter discovery at PF 0.90; every other Base range/target must meet its effective floor. No nonqualifying Base identity/range/target enters Main; every post-Base stage requires finite conventional PF above 1 and its effective floor.",
      cost: "Runtime RT_COST; frozen at execution, both sides and modeled slippage applied through the standard trade path exactly once",
      ddt: "TP steps 1-6: 12h; 7-12: 20h; 13+: 40h; each TP step is 0.1%",
      settlement: "Only closed positions count toward Last-N PF; open positions remain held and are counted separately",
      returnBasis: "One-unit modeled net returns after cost for qualification; sized cash/equity diagnostics are separate",
      completeProcessing: true,
      allSets: false,
      baseRanges: true,
      baseTargets: true,
      seatSet: "validated",
      strategyToggles: { normal: true, trailing: true, exit: true, block: true, blockActive: true, dca: true, dcaActive: true, axis: true },
      entryTactics: { session: true, volRegime: true, trendStrength: true, chopRegime: true, cooldown: true, cooldownBars: 4 },
      signals: { enabled: true, sourceAndStrategyCaps: 0, dcaAndAxis: true },
      walkForwardCaps: { positions: 0, open: 0, perSymbol: 0, perSide: 0 },
      processedStageLastN: { validation: 12, real: 12, exec: 12 },
      coordination: "Production default coordination; enabled with engine confirmation. No unmeasured lock/cooldown thresholds are added. Exact effective values are recorded in preflight.json.",
      cycleMinutes: 1,
      sizingDiagnostics: { mode: "fixed", balanceUsd: 10000, orderNotionalUsd: 5, leverage: 1 },
    },
    selectionAndInterpretation: {
      primary: "Exact set-level Base pass, post-Base validation pass and post-Base modeled execution PF, each with its own denominator and time window; require exact expected/evaluated coverage before scoring.",
      requiredCounts: ["built", "evaluated", "empty", "passed", "closed", "open", "held", "executed"],
      minimumEvidence: "A source/config is considered for default enablement only with closed post-Base evidence; sparse samples stay unknown. Report trade count and PF together.",
      multipleTesting: "Discovery only; no source is promoted from this window. Require an untouched chronological holdout and multiplicity-aware scoring before any performance claim.",
      unknowns: "Missing data, insufficient samples, interrupted stages, unclosed positions and absent reports are unknown or unavailable, never zero or pass.",
      liveUse: "None; no account/venue writes, no deployment, and no live-readiness assertion",
    },
    executionPlan: {
      order: "Subset a checksummed 30-symbol public feed; verify 15-symbol continuity and all no-cap settings; then run the full configuration matrix on minute cycles. A run with memory fallback, incomplete denominators, or an interrupted stage is not scored.",
      maxSourceCaps: 0,
      maxLaneCaps: 0,
      maxConfigCaps: 0,
      maxStrategyCaps: 0,
      resourcePlan: "Reduce input rows by using 15 symbols and a 14-day fit+score window; use the local frozen feed, bounded worker concurrency, and streaming dump sidecars. Do not reduce candidate/config scope.",
    },
    research: {
      technicalIndicatorNotes: "../indication-research-20261214/literature-and-methods.md#rsi-psar-bollinger-adx-and-trend-expansion-v7",
      counterEvidenceRequired: true,
      performanceNotEstablishedByLiterature: true,
    },
  };
  const protocolOut = Buffer.from(`${JSON.stringify(protocol, null, 2)}\n`);
  await writeFile(resolve(OUT, "protocol.json"), protocolOut);
  const desk = JSON.parse(deskBytes.toString("utf8"));
  // The source 30×21-day research desk predates the current range coordinations. Freeze the current production
  // Micro / Minimal / Short grids explicitly so a stale snapshot cannot silently bypass the live defaults.
  desk.settings.grid = {
    ...desk.settings.grid,
    micro: structuredClone(DEFAULT_SETTINGS.grid.micro),
    minimal: structuredClone(DEFAULT_SETTINGS.grid.minimal),
    short: structuredClone(DEFAULT_SETTINGS.grid.short),
    completeProcessing: true,
    allSets: false,
    baseRanges: true,
    baseTargets: true,
  };
  desk.settings.gates = {
    ...(desk.settings.gates ?? {}),
    rangeMinPf: { ...DEFAULT_SETTINGS.gates.rangeMinPf, ...(desk.settings.gates?.rangeMinPf ?? {}), micro: 0.9 },
  };
  desk.wf = { ...desk.wf, seatSet: "validated", stepH: 1 / 60, continuous: true, decisionMin: 1, recordValidation: false };
  const deskOut = Buffer.from(`${JSON.stringify(desk, null, 2)}\n`);
  await writeFile(resolve(OUT, "desk-settings.json"), deskOut);
  const manifest = {
    schema: "cts-indication-research-15-market-manifest-v1",
    createdAt: new Date().toISOString(),
    provider: "BingX public perpetual contracts and OHLCV; frozen subset of the checksummed 30-symbol feed",
    credentials: false,
    networkRequests: 0,
    source: {
      feed: "../indication-research-30x21d/feed-30x21d.json.gz",
      feedSha256: sha(feedBytes),
      protocol: "../indication-research-30x21d/protocol.json",
      protocolSha256: sha(protocolBytes),
      marketManifest: "../indication-research-30x21d/market-manifest.json",
      marketManifestSha256: sha(marketBytes),
    },
    interval: "1m",
    startT: FROM,
    scoreStartT: SCORE_FROM,
    endTExclusive: TO,
    symbols: universe,
    ranking: protocol.universeSelection,
    quality: { completeSymbols: 15, exactRowsPerSymbol: 20_160, hourlyRowsPerSymbol: 336, contiguous: true, duplicates: 0, gaps: 0, futureBars: 0 },
    feed: { path: feedFile, compressedBytes: compressed.length, sha256: sha(compressed) },
    protocol: { path: "protocol.json", sha256: sha(protocolOut) },
    deskSettings: { path: "desk-settings.json", sha256: sha(deskOut) },
  };
  await writeFile(resolve(OUT, "market-manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify({ complete: true, symbols: universe.length, fitHours: 168, scoreHours: 168,
    cycles: 7 * 24 * 60, sourceBytes: feedBytes.length, feedBytes: compressed.length, feedSha256: sha(compressed),
    universe }, null, 2)}\n`);
}

main().catch((error) => {
  process.stderr.write(`${error?.stack ?? error}\n`);
  process.exitCode = 1;
});
