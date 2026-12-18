#!/usr/bin/env node
// Builds a desk snapshot (--desk file for scripts/core-session.mjs) that runs every cross-project candidate
// (docs/cross-project/candidates-20261209.json) through this engine: the exact geometry of each candidate cell, the
// indications that map to each candidate type, fixed exits, both bots. Research profile only: it changes no default.
//   node --experimental-strip-types scripts/cross-project-desk.mjs [out.json] [roundTripCostFraction]
import { readFileSync, writeFileSync } from "node:fs";
import { DEFAULT_SIGNALS, SIGNAL_SOURCES } from "../src/core/signal-config.ts";

/** @typedef {import("../src/core/config.ts").SettingsPatch} SettingsPatch */
/** @typedef {{ type: string, range: "Micro" | "Minimal" | "Short" | "Low-Range", tpStep: number, slStep: number, takeprofit: number, stoploss: number, maxHoldMinutes: number }} Candidate */
/** @type {{ provenance: { roundTripCostPct: number }, postBase: Candidate[] }} */
const data = JSON.parse(readFileSync(new URL("../docs/cross-project/candidates-20261209.json", import.meta.url), "utf8"));
const COST = data.provenance.roundTripCostPct / 100;

// CTS-C catalog type -> registered indication ids of this engine (the closest family; ids verified by the test)
/** @type {Record<string, string[]>} */
export const TYPE_IDS = {
  Tactic: ["mc-bbx-25"],
  Inverse: ["inverse-known-sar-std", "inverse-failed-break-20"],
  Bollinger_Bounce: ["bb-bounce", "bb-bounce-20-2.5"],
  RSI_Band: ["rsi-14-25-75", "rsi-14-20-80", "rsi-21-30-70", "rsi-7-15-85"],
  Break: ["break-vol", "break-atr"],
  Break_Retest: ["break-retest"],
  Trend: ["trend-ema"],
  Trend_ADX: ["trend-adx", "trend-adx-20"],
  Trend_Efficiency: ["low-range-1-breakout-trend-breakout", "low-range-1-edge-turn-trend-breakout"],
  "Low-Range": ["low-range-6-edge-turn-standalone", "low-range-12-compression-break-breakout"],
};

// Tested as a separate allow-listed research set; this never changes DEFAULT_SIGNALS.
// CTS-C selected these as its starting set, CTS-G retained the four names below after its source study, and
// CTS-S / CTS-K-N supplied the six measured one-minute profiles already ported by this repository.
export const CROSS_PROJECT_SIGNAL_SOURCES = [
  "ema-cross", "rsi-reversal", "donchian", "macd-cross", "vwap",
  "bollinger", "ema-trend",
  "cts-trend-40-drawdown-recovery", "cts-trend-20-5x15-efficiency", "cts-breakout-10-5x15-plain",
  "cts-trend-10-5x15x30-efficiency", "cts-breakout-20-recent-activity", "cts-trend-10-5x15-efficiency",
];
const signalCatalog = new Set(SIGNAL_SOURCES.map((source) => source.name));
for (const name of CROSS_PROJECT_SIGNAL_SOURCES)
  if (!signalCatalog.has(name)) throw new Error(`unregistered cross-project Signal source: ${name}`);

// candidate range -> engine grid key
/** @type {Record<Candidate["range"], "micro" | "minimal" | "short" | "lowRange">} */
const GRID_KEY = { Micro: "micro", Minimal: "minimal", Short: "short", "Low-Range": "lowRange" };

/** the distinct cells of the candidates: range -> { tp, sl (fractions incl. cost), hold (min) } */
export function cells() {
  /** @type {Record<string, { tp: number, sl: number, hold: number }>} */
  const out = {};
  for (const c of data.postBase) {
    const k = c.range;
    const cell = { tp: c.takeprofit, sl: c.stoploss, hold: c.maxHoldMinutes };
    const prev = out[k];
    if (prev && (prev.tp !== cell.tp || prev.sl !== cell.sl || prev.hold !== cell.hold)) throw new Error(`range ${k} has two geometries`);
    out[k] = cell;
  }
  return out;
}

/** @returns {{ settings: SettingsPatch, wf: {}, provenance: Record<string, unknown> }} */
export function deskSettings({ cost = COST, includeSignalSources = true } = {}) {
  const cs = cells();
  /** @type {string[]} */
  const focus = [];
  const types = new Set(data.postBase.map((c) => c.type));
  for (const t of types) for (const id of TYPE_IDS[t] ?? []) for (const bot of ["follow", "revert"]) {
    const f = `${bot}|${id}`;
    if (!focus.includes(f)) focus.push(f);
  }
  /** @type {Record<string, unknown>} */
  const grid = {};
  for (const [range, cell] of Object.entries(cs)) {
    const key = GRID_KEY[/** @type {Candidate["range"]} */ (range)];
    const candidate = data.postBase.find((x) => x.range === range);
    if (!candidate) throw new Error(`missing candidate geometry for ${range}`);
    const step = 0.001; // CTS-C defines one step as 0.1% of entry price.
    const target = Number((cost + candidate.tpStep * step).toFixed(8));
    const stop = Number((cost + candidate.slStep * step).toFixed(8));
    if (key === "lowRange") {
      // Low-Range cells preserve the candidate's price steps and include this desk's own round-trip cost.
      grid.lowRange = {
        enabled: true, coordination: "independent", minTf: 1, volumeFactor: 1, holdAuto: false, maxHoldMin: cell.hold,
        maxSlRatio: 2.5, maxTrailRatio: 1, step, steps: [candidate.tpStep],
        slRatios: [Number((stop / target).toFixed(6))], trailRatios: [0],
      };
      continue;
    }
    grid[key] = {
      volumeFactor: 1,
      tp: [target],
      slOfTp: [Number((stop / target).toFixed(6))],
      trailOfTp: [0],
      trailSlOfTp: 1,
      minSl: Number(Math.min(cell.sl, 0.0027).toFixed(6)),
      minTrail: 0.001,
      maxHoldMin: cell.hold,
    };
  }
  return {
    settings: {
      cost,
      focus,
      grid: /** @type {SettingsPatch["grid"]} */ (grid),
      // The sibling data is fixed-exit evidence. Keep this replay comparable by isolating
      // the normal engine path; trailing, Block, DCA, and Axis need separate tests.
      toggles: { normal: true, trailing: false, block: false, blockActive: false, dca: false, dcaActive: false, axis: false },
      ...(includeSignalSources ? { signals: {
        ...DEFAULT_SIGNALS,
        enabled: true,
        count: 0,
        sourcesMode: "allow",
        sources: Object.fromEntries(CROSS_PROJECT_SIGNAL_SOURCES.map((name) => [name, true])),
        ranges: { short: true, medium: true },
        lanes: [1, 5, 15, 30],
        exits: "pct",
        normal: { tp: [0.005, 0.01], slOfTp: [0.5, 0.75, 1] },
        trailing: { tp: [0.005, 0.01], trailOfTp: [0.3, 0.5], slOfTp: 1 },
        trailingOnly: { ...DEFAULT_SIGNALS.trailingOnly, enabled: false },
        hist: { ...DEFAULT_SIGNALS.hist, enabled: false },
        guard: { ...DEFAULT_SIGNALS.guard, enabled: false },
        cluster: { ...DEFAULT_SIGNALS.cluster, enabled: false },
        coordination: { ...DEFAULT_SIGNALS.coordination, enabled: false },
        validate: false,
        baseGate: false,
        minTrades: 1,
        maxPositions: 0,
        maxOpen: 0,
        perSymbol: 0,
        accept: { ...DEFAULT_SIGNALS.accept, enabled: false },
        sideAccept: { ...DEFAULT_SIGNALS.sideAccept, enabled: false },
        filter: { trendH: 0, volFloor: 0 },
        strategies: { ...DEFAULT_SIGNALS.strategies, dca: false, axis: false },
        sourceGate: { ...DEFAULT_SIGNALS.sourceGate, enabled: false },
        minPerDay: 0,
        dropLosing: false,
      } } : {}),
    },
    wf: {},
    provenance: {
      source: "docs/cross-project/candidates-20261209.json", cells: cs, types: [...types].sort(),
      signalSources: includeSignalSources ? CROSS_PROJECT_SIGNAL_SOURCES : [],
      signalSourcePolicy: "allow-listed experimental profile; independent runtime qualification still applies",
    },
  };
}

if (process.argv[1] && process.argv[1].endsWith("cross-project-desk.mjs")) {
  const out = process.argv[2] ?? "docs/cross-project/desk-settings.json";
  const cost = process.argv[3] === undefined ? COST : Number(process.argv[3]);
  if (!Number.isFinite(cost) || cost < 0) throw new Error(`invalid round-trip cost: ${process.argv[3]}`);
  writeFileSync(out, JSON.stringify(deskSettings({ cost }), null, 2) + "\n");
  process.stdout.write(`wrote ${out}\n`);
}
