#!/usr/bin/env node
// Builds a desk snapshot (--desk file for scripts/core-session.mjs) that runs every cross-project candidate
// (docs/cross-project/candidates-20261209.json) through this engine: the exact geometry of each candidate cell, the
// indications that map to each candidate type, fixed exits, both bots. Research profile only: it changes no default.
//   node --experimental-strip-types scripts/cross-project-desk.mjs [out.json]
import { readFileSync, writeFileSync } from "node:fs";

/** @typedef {import("../src/core/config.ts").SettingsPatch} SettingsPatch */
/** @typedef {{ type: string, range: "Micro" | "Minimal" | "Short" | "Low-Range", takeprofit: number, stoploss: number, maxHoldMinutes: number }} Candidate */
/** @type {{ provenance: { roundTripCostPct: number }, postBase: Candidate[] }} */
const data = JSON.parse(readFileSync(new URL("../docs/cross-project/candidates-20261209.json", import.meta.url), "utf8"));
const COST = data.provenance.roundTripCostPct / 100;

// CTS-C catalog type -> registered indication ids of this engine (the closest family; ids verified by the test)
/** @type {Record<string, string[]>} */
export const TYPE_IDS = {
  Tactic: ["mc-spike-2.5", "mc-exh-4-5", "mc-bbx-25"],
  Inverse: ["inverse-known-sar-std", "inverse-failed-break-20"],
  Bollinger_Bounce: ["bb-bounce", "bb-bounce-20-2.5"],
  RSI_Band: ["rsi-14-25-75", "rsi-14-20-80", "rsi-21-30-70", "rsi-7-15-85"],
  Break: ["break-vol", "break-atr"],
  Break_Retest: ["break-retest"],
  Trend: ["trend-ema"],
  Trend_ADX: ["trend-adx", "trend-adx-20"],
  Trend_Efficiency: ["low-range-1-breakout-trend-breakout", "low-range-1-edge-turn-trend-breakout"],
  "Low-Range": ["low-range-1-failed-break-trend-breakout", "low-range-1-mid-reclaim-trend-breakout"],
};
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

export function deskSettings() {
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
    if (key === "lowRange") {
      // Low-Range cells are step multiples of 0.1 % of price: tp 4 steps, sl 1 x tp (candidate TP 0.51 % incl. cost)
      grid.lowRange = {
        enabled: true, coordination: "independent", minTf: 1, volumeFactor: 1, holdAuto: false, maxHoldMin: cell.hold,
        maxSlRatio: 2.5, maxTrailRatio: 1, step: 0.001, steps: [Math.round((cell.tp - COST) / 0.001)],
        slRatios: [Number((cell.sl / cell.tp).toFixed(6))], trailRatios: [0],
      };
      continue;
    }
    grid[key] = {
      volumeFactor: 1,
      tp: [Number(cell.tp.toFixed(6))],
      slOfTp: [Number((cell.sl / cell.tp).toFixed(6))],
      trailOfTp: [0],
      trailSlOfTp: 1,
      minSl: Number(Math.min(cell.sl, 0.0027).toFixed(6)),
      minTrail: 0.001,
      maxHoldMin: cell.hold,
    };
  }
  return {
    settings: {
      cost: COST,
      focus,
      grid: /** @type {SettingsPatch["grid"]} */ (grid),
      toggles: { normal: true, trailing: false, block: true, blockActive: false, dca: true, dcaActive: false, axis: true },
    },
    wf: {},
    provenance: { source: "docs/cross-project/candidates-20261209.json", cells: cs, types: [...types].sort() },
  };
}

if (process.argv[1] && process.argv[1].endsWith("cross-project-desk.mjs")) {
  const out = process.argv[2] ?? "docs/cross-project/desk-settings.json";
  writeFileSync(out, JSON.stringify(deskSettings(), null, 2) + "\n");
  process.stdout.write(`wrote ${out}\n`);
}
