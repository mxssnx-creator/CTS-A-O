#!/usr/bin/env node
// Audit every final per-context stage verdict and score the frozen forward window by exact source/config.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { iterateSessionArray, iterateSessionTapeTrades, verifySessionDumpSidecars } from "./lib/session-dump.mjs";
import { kindOfId, parseConfigId } from "../src/core/pipeline/pipeline.ts";

const root = resolve(fileURLToPath(import.meta.url), "../..");
const args = process.argv.slice(2);
const dump = resolve(root, args[0] ?? "docs/indication-research-15x7d/engine-dump-attempt-05.json");
const prefix = resolve(root, args[1] ?? "docs/indication-research-15x7d/audit-attempt-05");
const dumpBytes = readFileSync(dump);
const header = JSON.parse(dumpBytes.toString("utf8"));
const checked = await verifySessionDumpSidecars(dump);
const required = ["processedStageSets", "processedStageContextChecks", "processedStageSnapshotSets", "processedStageOpen"];
for (const field of required) if (!header.arraySidecars?.[field] || !checked[field])
  throw new Error(`Missing or unverified full processed-stage sidecar: ${field}`);

const startT = header.window?.startT;
const endT = header.window?.endT;
if (!Number.isFinite(startT) || !Number.isFinite(endT) || endT <= startT)
  throw new Error("Dump has no valid forward scoring window");
const groupKey = (identity) => JSON.stringify([identity.baseConfigId, identity.kind, identity.lane]);
const groupMeta = (identity) => {
  const parsed = parseConfigId(identity.baseConfigId);
  return {
    baseConfigId: identity.baseConfigId,
    indication: parsed?.ind ?? identity.baseConfigId.split("|")[1] ?? identity.baseConfigId,
    strategy: identity.kind || kindOfId(identity.baseConfigId),
    lane: identity.lane,
    ...(parsed && { bot: parsed.bot, protect: parsed.protect }),
  };
};
const familyKey = (meta) => JSON.stringify([meta.indication, meta.strategy]);
const emptyStages = () => Object.fromEntries(["validation", "real", "exec"].map(stage => [stage, {
  qualified: 0, insufficient: 0, unknown: 0, failed: 0, blocked: 0, pf: [],
}]));
const newGroup = (meta) => ({ ...meta, contexts: 0, baseEligibleContexts: 0,
  gateChecks: emptyStages(), forwardPostBase: { closes: 0, wins: 0, losses: 0, flats: 0, unknown: 0, gp: 0, gl: 0 },
  forwardStages: Object.fromEntries(["postBase", "validated", "real", "active"].map(stage => [stage, {
    closedOrders: 0, heldOrders: 0, unknownReturns: 0, grossProfit: 0, grossLoss: 0,
  }])),
  stages: Object.fromEntries(["postBase", "validated", "real", "active"].map(stage => [stage, {
    sets: 0, openedOrders: 0, closedOrders: 0, heldOrders: 0, settledSlices: 0,
    unknownReturns: 0, grossProfit: 0, grossLoss: 0, aggregateUnknown: false,
  }])), openPositions: 0,
});
const exact = new Map(), families = new Map(), basePass = new Map();
const touch = (map, key, meta) => {
  let value = map.get(key);
  if (!value) map.set(key, (value = newGroup(meta)));
  return value;
};
const stageNames = ["validation", "real", "exec"];
let contextRows = 0;
for await (const row of iterateSessionArray(dump, "processedStageContextChecks")) {
  contextRows++;
  if (!row?.identity || !Number.isFinite(row.minPf) || row.minPf < 1 || row.at !== header.processedStageProgress?.at)
    throw new Error(`Invalid processed context check at row ${contextRows}`);
  const meta = groupMeta(row.identity), group = touch(exact, groupKey(row.identity), meta);
  const family = touch(families, familyKey(meta), { indication: meta.indication, strategy: meta.strategy });
  for (const target of [group, family]) {
    target.contexts++;
    if (row.baseEligible) target.baseEligibleContexts++;
    for (const stage of stageNames) {
      const verdict = row[stage];
      if (stage === "exec" && verdict === undefined) continue;
      const stats = target.gateChecks[stage];
      if (verdict === null) { stats.blocked++; continue; }
      if (!stats[verdict.state] && stats[verdict.state] !== 0) throw new Error(`Invalid ${stage} state ${verdict.state}`);
      stats[verdict.state]++;
      if (verdict.state === "qualified") {
        if (!Number.isFinite(verdict.pf) || verdict.pf <= 1 || verdict.pf < row.minPf)
          throw new Error(`Qualified ${stage} PF below its floor in ${row.identity.baseConfigId}`);
        stats.pf.push(verdict.pf);
      }
    }
  }
  if (row.baseEligible) {
    const key = JSON.stringify([row.identity.baseConfigId, row.identity.symbol, row.identity.side]);
    const lanes = basePass.get(key) ?? new Set();
    lanes.add(row.identity.lane);
    basePass.set(key, lanes);
  }
}
const expectedContexts = header.processedStageProgress?.validation?.contexts;
if (!Number.isSafeInteger(expectedContexts) || contextRows !== expectedContexts ||
    contextRows !== header.arraySidecars.processedStageContextChecks.items)
  throw new Error(`Per-context rows ${contextRows} do not reconcile to processed validation denominator ${expectedContexts}`);
for (const stage of ["validation", "real", "exec"]) {
  const stageContexts = header.processedStageProgress?.[stage]?.contexts;
  if (stageContexts !== undefined && stageContexts !== contextRows)
    throw new Error(`Per-context rows ${contextRows} do not reconcile to processed ${stage} denominator ${stageContexts}`);
}

const totals = { contexts: contextRows, baseEligibleContexts: 0, forwardCloses: 0, postBaseOpened: 0,
  validatedOpened: 0, realOpened: 0, activeOpened: 0, activeClosed: 0, activeHeld: 0,
  forwardActiveClosed: 0, forwardActiveHeld: 0, openPositions: 0 };
for await (const set of iterateSessionArray(dump, "processedStageSets")) {
  const meta = groupMeta(set.identity), targets = [
    touch(exact, groupKey(set.identity), meta),
    touch(families, familyKey(meta), { indication: meta.indication, strategy: meta.strategy }),
  ];
  for (const target of targets) for (const [stage, stats] of Object.entries(set.stages ?? {})) {
    if (!target.stages[stage]) continue;
    const out = target.stages[stage];
    out.sets++;
    for (const key of ["openedOrders", "closedOrders", "heldOrders", "settledSlices", "unknownReturns", "grossProfit", "grossLoss"])
      out[key] += stats[key] ?? 0;
    out.aggregateUnknown ||= stats.aggregateUnknown === true;
  }
}
for await (const open of iterateSessionArray(dump, "processedStageOpen")) {
  const meta = groupMeta(open.identity), targets = [
    touch(exact, groupKey(open.identity), meta),
    touch(families, familyKey(meta), { indication: meta.indication, strategy: meta.strategy }),
  ];
  for (const target of targets) {
    target.openPositions++;
    if (open.entryT >= startT && open.entryT < endT) {
      const depth = open.orderPath?.length ?? ({ postBase: 1, validated: 2, real: 3, active: 4 }[open.stage] ?? 0);
      const stageOrder = ["postBase", "validated", "real", "active"];
      for (let i = 0; i < depth; i++) target.forwardStages[stageOrder[i]].heldOrders++;
    }
  }
}
// Score forward tape closes only for exact config/symbol/direction contexts that passed Base.
for await (const tape of iterateSessionTapeTrades(dump)) {
  const parsed = parseConfigId(tape.id), indication = parsed?.ind ?? tape.id.split("|")[1] ?? tape.id;
  const strategy = tape.kind || kindOfId(tape.id), baseMeta = { baseConfigId: tape.id, indication, strategy, lane: "" };
  for await (const row of tape.trades) {
    const [symbol, side, entryT, exitT, r] = row;
    if (entryT < startT || entryT >= endT || exitT > endT) continue;
    const lanes = basePass.get(JSON.stringify([tape.id, symbol, side]));
    if (!lanes?.size) continue;
    const add = (target) => {
      const out = target.forwardPostBase;
      if (!Number.isFinite(r)) { out.unknown++; return; }
      out.closes++;
      if (r > 0) { out.wins++; out.gp += r; }
      else if (r < 0) { out.losses++; out.gl -= r; }
      else out.flats++;
    };
    const family = touch(families, familyKey({ indication, strategy }), { indication, strategy });
    add(family);
    for (const lane of lanes) {
      const identity = { baseConfigId: tape.id, kind: strategy, lane, symbol, side };
      add(touch(exact, groupKey(identity), { ...baseMeta, symbol, side, direction: side === 1 ? "long" : "short", lane }));
    }
  }
}
// Funded/Active orders are the exact scored model cohort. The checkpoint histories
// intentionally retain only Last-N capacity; use the complete executed-trade sidecar
// for all seven forward days, and keep the warmup-inclusive set summary separate.
let unmatchedActiveTrades = 0;
for await (const trade of iterateSessionArray(dump, "trades")) {
  if (trade.entryT < startT || trade.entryT >= endT || trade.exitT > endT) continue;
  const lanes = basePass.get(JSON.stringify([trade.cfg, trade.sym, trade.side]));
  if (!lanes?.size) { unmatchedActiveTrades++; continue; }
  const parsed = parseConfigId(trade.cfg), indication = parsed?.ind ?? trade.cfg.split("|")[1] ?? trade.cfg;
  const strategy = trade.kind || kindOfId(trade.cfg);
  const family = touch(families, familyKey({ indication, strategy }), { indication, strategy });
  const targets = [family, ...[...lanes].map(lane => touch(exact,
    JSON.stringify([trade.cfg, strategy, lane]), { baseConfigId: trade.cfg, indication, strategy, lane,
      ...(parsed && { bot: parsed.bot, protect: parsed.protect }) }))];
  for (const target of targets) {
    const out = target.forwardStages.active;
    out.closedOrders++;
    if (!Number.isFinite(trade.unitR)) out.unknownReturns++;
    else if (trade.unitR > 0) out.grossProfit += trade.unitR;
    else if (trade.unitR < 0) out.grossLoss -= trade.unitR;
  }
}
if (unmatchedActiveTrades) throw new Error(`${unmatchedActiveTrades} scored Active trades do not map to a Base-qualified exact context`);
for (const target of exact.values()) {
  totals.baseEligibleContexts += target.baseEligibleContexts;
  totals.forwardCloses += target.forwardPostBase.closes;
  for (const [key, out] of [["postBaseOpened", target.stages.postBase.openedOrders], ["validatedOpened", target.stages.validated.openedOrders],
    ["realOpened", target.stages.real.openedOrders], ["activeOpened", target.stages.active.openedOrders],
    ["activeClosed", target.stages.active.closedOrders], ["activeHeld", target.stages.active.heldOrders]]) totals[key] += out;
  totals.openPositions += target.openPositions;
  totals.forwardActiveClosed += target.forwardStages.active.closedOrders;
  totals.forwardActiveHeld += target.forwardStages.active.heldOrders;
}

const pfStats = (values) => {
  if (!values.length) return { count: 0, min: null, median: null, max: null, mean: null };
  values.sort((a, b) => a - b);
  return { count: values.length, min: values[0], median: values[values.length >> 1], max: values.at(-1),
    mean: values.reduce((sum, value) => sum + value, 0) / values.length };
};
const stagePf = (x) => x.aggregateUnknown || x.unknownReturns > 0 ? null
  : x.grossLoss > 0 ? x.grossProfit / x.grossLoss : null;
const serializeGroup = (row) => ({
  ...row,
  gateChecks: Object.fromEntries(Object.entries(row.gateChecks).map(([stage, value]) => [stage,
    { ...value, qualifiedPf: pfStats(value.pf), pf: undefined }])),
  forwardPostBase: { ...row.forwardPostBase,
    pf: row.forwardPostBase.gl > 0 ? row.forwardPostBase.gp / row.forwardPostBase.gl : null,
    noLoss: row.forwardPostBase.closes > 0 && row.forwardPostBase.losses === 0 && row.forwardPostBase.unknown === 0 },
  forwardStages: Object.fromEntries(Object.entries(row.forwardStages).map(([stage, value]) => [stage,
    { ...value, returnPf: stagePf(value), noLoss: value.closedOrders > 0 && value.grossLoss === 0 && value.unknownReturns === 0 }])),
  stages: Object.fromEntries(Object.entries(row.stages).map(([stage, value]) => [stage,
    { ...value, returnPf: stagePf(value), noLoss: value.closedOrders > 0 && value.grossLoss === 0 && value.unknownReturns === 0 }])),
  gateChecksInternal: undefined,
});
const configRows = [...exact.values()].map(serializeGroup);
const familyRows = [...families.values()].map(serializeGroup);
for (const rows of [configRows, familyRows]) rows.sort((a, b) =>
  b.stages.active.closedOrders - a.stages.active.closedOrders ||
  (b.forwardPostBase.pf ?? -1) - (a.forwardPostBase.pf ?? -1) || a.indication.localeCompare(b.indication));

const openManifest = header.arraySidecars.processedStageOpen;
const summary = {
  schema: "cts-indication-research-15x7d-audit-v1",
  dump: dump.slice(root.length + 1),
  dumpSha256: createHash("sha256").update(dumpBytes).digest("hex"),
  startedAt: header.at,
  window: { startT, endT, hours: (endT - startT) / 3_600_000 },
  symbols: header.symbols,
  preflight: header.engine?.coverage ?? null,
  processing: header.settings?.wf ?? null,
  processedStageProgress: header.processedStageProgress,
  verifiedSidecars: Object.fromEntries(Object.entries(checked).map(([field, value]) => [field,
    { items: value.items ?? value.tapes ?? value.steps ?? 0, rows: value.rows, bytes: value.bytes, sha256: value.sha256 }])),
  totals: { ...totals, processedSetSummaries: header.arraySidecars.processedStageSets.items,
    checkpointSets: header.arraySidecars.processedStageSnapshotSets.items,
    openPositionRows: openManifest.items },
  configurations: configRows,
  indicationStrategies: familyRows,
};
mkdirSync(dirname(prefix), { recursive: true });
writeFileSync(`${prefix}.json`, `${JSON.stringify(summary, null, 2)}\n`);
const percent = (n, d) => d ? `${(100 * n / d).toFixed(2)}%` : "unavailable";
const table = (rows, key, limit = 30) => [
  `| indication | strategy | configs/contexts | Base eligible | Main qualified | Real qualified | Exec qualified | scored closes | forward PF | active closes | active PF | held/open |`,
  `|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|`,
  ...rows.slice(0, limit).map(row => `| ${row.indication} | ${row.strategy} | ${row.contexts} | ${row.baseEligibleContexts} | ` +
    `${row.gateChecks.validation.qualified}/${row.contexts} (${percent(row.gateChecks.validation.qualified, row.contexts)}) | ` +
    `${row.gateChecks.real.qualified}/${row.contexts} | ${row.gateChecks.exec?.qualified ?? 0}/${row.contexts} | ` +
    `${row.forwardPostBase.closes} | ${row.forwardPostBase.pf?.toFixed(3) ?? (row.forwardPostBase.noLoss ? "no loss" : "unavailable")} | ` +
    `${row.forwardStages.active.closedOrders} | ${row.forwardStages.active.returnPf?.toFixed(3) ?? (row.forwardStages.active.noLoss ? "no loss" : "unavailable")} | ` +
    `${row.forwardStages.active.heldOrders}/${row.openPositions} |`),
];
const md = [
  "# 15-symbol, 7-day indication replay audit", "",
  `Scored window: ${new Date(startT).toISOString()} – ${new Date(endT).toISOString()} (${summary.window.hours} hours).`,
  `Contexts: ${contextRows} exact config × symbol × direction rows; validated PF invariant checked per row.`,
  `Materialized processed sets: ${summary.totals.processedSetSummaries}; checkpoint sets: ${summary.totals.checkpointSets}; open positions: ${summary.totals.openPositionRows}.`,
  "",
  "Forward PF uses only closed one-minute tape outcomes from Base-eligible exact contexts. Active PF uses owned model-stage unit returns for entries opened inside the scored window; warmup closes remain separate. The gate PF column uses the exact final Last-N verdict. Unknown, empty and no-loss samples remain explicit.",
  "",
  "## Indication and strategy families by active closed orders", "", ...table(familyRows, "family", 100),
  "", "## Exact indication/config identities", "", ...table(configRows, "config", 100),
  "", "Full exact-context, checkpoint, open-position and trade evidence is retained in the source session dump and its checksummed sidecars.", "",
].join("\n");
writeFileSync(`${prefix}.md`, md);
process.stdout.write(JSON.stringify({ json: `${prefix}.json`, markdown: `${prefix}.md`, totals: summary.totals,
  contexts: contextRows, configurations: configRows.length, indicationStrategies: familyRows.length }, null, 2) + "\n");
