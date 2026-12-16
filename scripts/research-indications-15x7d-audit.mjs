#!/usr/bin/env node
// Audit every final per-context stage verdict and score the frozen forward window by exact source/config.
import { createReadStream, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename, dirname, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { parser } from "stream-json";
import { filter } from "stream-json/filters/filter.js";
import { stringer } from "stream-json/stringer.js";
import { iterateSessionArray, iterateSessionTapeTrades, verifySessionDumpSidecars, writeJsonFile } from "./lib/session-dump.mjs";
import { kindOfId, parseConfigId } from "../src/core/pipeline/pipeline.ts";
import { stageFloor } from "../src/core/sim/processed-set.ts";
import { validationProgressOf } from "../src/core/validation-progress.ts";

const root = resolve(fileURLToPath(import.meta.url), "../..");
const args = process.argv.slice(2);
const dump = resolve(root, args[0] ?? "docs/indication-research-15x7d/engine-dump-attempt-05.json");
const prefix = resolve(root, args[1] ?? "docs/indication-research-15x7d/audit-attempt-05");
const dumpBytes = readFileSync(dump);
const header = JSON.parse(dumpBytes.toString("utf8"));
const required = ["processedStageSets", "processedStageContextChecks", "processedStageSnapshotSets", "processedStageOpen"];
for (const field of required) if (!header.arraySidecars?.[field])
  throw new Error(`Missing full processed-stage sidecar: ${field}`);

// Each analysis scan exhausts its stream, including its checksum and row-count
// checks. Keep the same header snapshot for those scans and the remaining files.
const consumed = {};
async function* auditedRows(field) {
  yield* field === "tapeTrades"
    ? iterateSessionTapeTrades(dump, { header })
    : iterateSessionArray(dump, field, { header });
  const manifest = field === "tapeTrades" ? header.tapeTradesSidecar : header.arraySidecars?.[field];
  if (manifest) consumed[field] = { ...manifest, bytes: manifest.chunks.reduce((sum, chunk) => sum + chunk.bytes, 0) };
}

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
  gateChecks: emptyStages(), baseEligibleTapeDiagnostic: { closes: 0, wins: 0, losses: 0, flats: 0, unknown: 0, gp: 0, gl: 0 },
  forwardStages: Object.fromEntries(["postBase", "validated", "real", "active"].map(stage => [stage, {
    closedOrders: 0, heldOrders: 0, unknownReturns: 0, grossProfit: 0, grossLoss: 0,
  }])),
  stages: Object.fromEntries(["postBase", "validated", "real", "active"].map(stage => [stage, {
    sets: 0, openedOrders: 0, closedOrders: 0, heldOrders: 0, settledSlices: 0,
    unknownReturns: 0, grossProfit: 0, grossLoss: 0, aggregateUnknown: false,
  }])), openPositions: 0,
});
const exact = new Map(), families = new Map(), basePass = new Map(), activeLanes = new Map();
const contextKey = (cfg, symbol, side) => JSON.stringify([cfg, symbol, side]);
const touch = (map, key, meta) => {
  let value = map.get(key);
  if (!value) map.set(key, (value = newGroup(meta)));
  return value;
};
const stageNames = ["validation", "real", "exec"];
const emptyCounts = () => Object.fromEntries(stageNames.map(stage => [stage, { evaluated: 0, passed: 0 }]));
const stageCounts = emptyCounts();
const policyCounts = new Map((header.processedStageProgress?.lanes ?? []).map(lane => [lane.id, emptyCounts()]));
const revisionIncreases = new Map();
function increaseFor(revision) {
  if (!revisionIncreases.has(revision)) {
    const [format, , policy] = JSON.parse(revision);
    if (format !== "processed-replay-v1" || !policy)
      throw new Error("Unrecognized processed stage policy revision");
    revisionIncreases.set(revision, policy.stageIncreasePct ?? 0);
  }
  return revisionIncreases.get(revision);
}
let contextRows = 0;
for await (const row of auditedRows("processedStageContextChecks")) {
  contextRows++;
  if (!row?.identity || !Number.isFinite(row.minPf) || row.minPf < 1 || row.at !== header.processedStageProgress?.at)
    throw new Error(`Invalid processed context check at row ${contextRows}`);
  const meta = groupMeta(row.identity), group = touch(exact, groupKey(row.identity), meta);
  const family = touch(families, familyKey(meta), { indication: meta.indication, strategy: meta.strategy });
  const laneCounts = policyCounts.size ? policyCounts.get(JSON.parse(row.identity.lane)[4]) : undefined;
  if (policyCounts.size && !laneCounts)
    throw new Error(`Unknown policy lane in ${row.identity.baseConfigId}`);
  let parentPassed = row.baseEligible;
  for (const [depth, stage] of stageNames.entries()) {
    const verdict = row[stage];
    if (stage === "exec" && verdict === undefined) continue;
    stageCounts[stage].evaluated++;
    if (laneCounts) laneCounts[stage].evaluated++;
    if ((verdict !== null) !== parentPassed)
      throw new Error(`Invalid ${stage} predecessor in ${row.identity.baseConfigId}`);
    parentPassed = verdict?.state === "qualified";
    if (!parentPassed) continue;
    const manual = stageFloor(row.minPf, depth + 1, increaseFor(row.identity.economicRevision));
    const floor = verdict.autoPf?.floor ?? manual;
    if (!Number.isFinite(floor) || floor < manual ||
        !Number.isFinite(verdict.pf) || verdict.pf <= 1 || verdict.pf < floor)
      throw new Error(`Qualified ${stage} PF below its floor in ${row.identity.baseConfigId}`);
    stageCounts[stage].passed++;
    if (laneCounts) laneCounts[stage].passed++;
  }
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
      if (verdict.state === "qualified") stats.pf.push(verdict.pf);
    }
  }
  if (row.baseEligible) {
    const key = contextKey(row.identity.baseConfigId, row.identity.symbol, row.identity.side);
    const lanes = basePass.get(key) ?? new Set();
    lanes.add(row.identity.lane);
    basePass.set(key, lanes);
  }
}
const expectedContexts = header.processedStageProgress?.validation?.contexts;
if (!Number.isSafeInteger(expectedContexts) || contextRows !== expectedContexts ||
    contextRows !== header.arraySidecars.processedStageContextChecks.items)
  throw new Error(`Per-context rows ${contextRows} do not reconcile to processed validation denominator ${expectedContexts}`);
function reconcileWindows(source, counts, lane = "") {
  const windows = {};
  for (const stage of stageNames) {
    const reported = source[stage];
    const { evaluated, passed } = counts[stage];
    if (!reported && evaluated === 0) continue;
    const progress = validationProgressOf(reported?.passingWindows, header.processedStageProgress.at, "modeled-processed-context");
    if (reported?.contexts !== evaluated || reported?.qualified !== passed ||
        progress?.evaluated !== evaluated || progress?.passed !== passed || !progress?.setPf ||
        (passed > 0 && !progress.noLoss && !(progress.pf > 1)))
      throw new Error(`Per-context verdicts do not reconcile to processed ${stage} passing windows${lane ? ` in lane ${lane}` : ""}`);
    windows[stage] = progress;
  }
  return windows;
}
const validatedWindows = reconcileWindows(header.processedStageProgress, stageCounts);
const validatedLanes = (header.processedStageProgress.lanes ?? []).map(lane => ({
  id: lane.id,
  policy: lane.policy,
  windows: reconcileWindows(lane, policyCounts.get(lane.id), lane.id),
}));
const stageProgress = header.processedStageProgress;
if (stageProgress.forwardStageFromT !== undefined && stageProgress.forwardStageFromT !== startT)
  throw new Error("Forward settlement cutoff does not match the scoring window");
const isolatedForwardStageBook = stageProgress.forwardStageFromT === startT && stageProgress.at === endT;
const wholeBookIsForward = stageProgress.warmup === null && stageProgress.at === endT;
const hasForwardStageBook = stage => (isolatedForwardStageBook || wholeBookIsForward) &&
  (stage !== "real" || !!stageProgress.exec);

const totals = { contexts: contextRows, baseEligibleContexts: 0, baseEligibleTapeDiagnosticCloses: 0, postBaseOpened: 0,
  validatedOpened: 0, realOpened: 0, activeOpened: 0, activeClosed: 0, activeHeld: 0,
  forwardActiveClosed: 0, forwardActiveHeld: 0, openPositions: 0 };
for await (const set of auditedRows("processedStageSets")) {
  const meta = groupMeta(set.identity), targets = [
    touch(exact, groupKey(set.identity), meta),
    touch(families, familyKey(meta), { indication: meta.indication, strategy: meta.strategy }),
  ];
  if (set.stages?.active?.openedOrders > 0) {
    const { baseConfigId, symbol, side, lane } = set.identity;
    const key = contextKey(baseConfigId, symbol, side);
    const lanes = activeLanes.get(key) ?? new Set();
    lanes.add(lane);
    activeLanes.set(key, lanes);
  }
  for (const target of targets) for (const [stage, stats] of Object.entries(set.stages ?? {})) {
    if (!target.stages[stage]) continue;
    const out = target.stages[stage];
    out.sets++;
    for (const key of ["openedOrders", "closedOrders", "heldOrders", "settledSlices", "unknownReturns", "grossProfit", "grossLoss"])
      out[key] += stats[key] ?? 0;
    out.aggregateUnknown ||= stats.aggregateUnknown === true;
    if (stage !== "active" && isolatedForwardStageBook) {
      const forward = target.forwardStages[stage];
      const forwardStats = set.forwardStages ? set.forwardStages[stage] : stats;
      if (!forwardStats) throw new Error(`Missing forward settlement totals for ${stage}`);
      for (const key of ["closedOrders", "unknownReturns", "grossProfit", "grossLoss"]) forward[key] += forwardStats[key];
      forward.aggregateUnknown ||= forwardStats.aggregateUnknown === true;
    }
  }
}
for await (const open of auditedRows("processedStageOpen")) {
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
for await (const tape of auditedRows("tapeTrades")) {
  const parsed = parseConfigId(tape.id), indication = parsed?.ind ?? tape.id.split("|")[1] ?? tape.id;
  const strategy = tape.kind || kindOfId(tape.id), baseMeta = { baseConfigId: tape.id, indication, strategy, lane: "" };
  for await (const row of tape.trades) {
    const [symbol, side, entryT, exitT, r] = row;
    if (entryT < startT || entryT >= endT || exitT > endT) continue;
    const lanes = basePass.get(contextKey(tape.id, symbol, side));
    if (!lanes?.size) continue;
    const add = (target) => {
      const out = target.baseEligibleTapeDiagnostic;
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
// The raw trade sidecar contains modeled Exec admissions before account sizing.
// The independent session report supplies the actually funded model cohort.
let unmatchedActiveTrades = 0;
for await (const trade of auditedRows("trades")) {
  if (trade.entryT < startT || trade.entryT >= endT || trade.exitT > endT) continue;
  const lanes = activeLanes.get(contextKey(trade.cfg, trade.sym, trade.side));
  if (!lanes?.size) { unmatchedActiveTrades++; continue; }
  const parsed = parseConfigId(trade.cfg), indication = parsed?.ind ?? trade.cfg.split("|")[1] ?? trade.cfg;
  const strategy = trade.kind || kindOfId(trade.cfg);
  const family = touch(families, familyKey({ indication, strategy }), { indication, strategy });
  const receipt = trade.processedActiveLanes;
  let owned = [...lanes];
  if (receipt !== undefined) {
    if (!Array.isArray(receipt) || !receipt.length || new Set(receipt).size !== receipt.length ||
        receipt.some(lane => typeof lane !== "string" || !lane))
      throw new Error(`Invalid Active lane receipt for ${trade.cfg}`);
    const policyIds = new Set(receipt);
    owned = owned.filter(lane => policyIds.has(JSON.parse(lane)[4]));
    if (owned.length !== policyIds.size) throw new Error(`Unknown Active lane in funded receipt for ${trade.cfg}`);
  }
  const groups = owned.map(lane => touch(exact,
    JSON.stringify([trade.cfg, strategy, lane]), { baseConfigId: trade.cfg, indication, strategy, lane,
      ...(parsed && { bot: parsed.bot, protect: parsed.protect }) }));
  // The trade sidecar records a funded parent once. A final snapshot with several
  // eligible Active lanes cannot identify which lanes owned this earlier entry.
  const attributed = receipt !== undefined || groups.length === 1;
  if (!attributed) for (const group of groups) group.forwardActiveAttributionUnavailable = true;
  const targets = attributed ? [family, ...groups] : [family];
  for (const target of targets) {
    const out = target.forwardStages.active;
    out.closedOrders++;
    if (!Number.isFinite(trade.unitR)) out.unknownReturns++;
    else if (trade.unitR > 0) out.grossProfit += trade.unitR;
    else if (trade.unitR < 0) out.grossLoss -= trade.unitR;
  }
}
if (unmatchedActiveTrades) throw new Error(`${unmatchedActiveTrades} scored Active trades do not map to an admitted Active context`);
basePass.clear();
activeLanes.clear();
const checked = { ...consumed, ...await verifySessionDumpSidecars(dump, { header, skipFields: new Set(Object.keys(consumed)) }) };
for (const target of exact.values()) {
  totals.baseEligibleContexts += target.baseEligibleContexts;
  for (const [key, out] of [["postBaseOpened", target.stages.postBase.openedOrders], ["validatedOpened", target.stages.validated.openedOrders],
    ["realOpened", target.stages.real.openedOrders], ["activeOpened", target.stages.active.openedOrders],
    ["activeClosed", target.stages.active.closedOrders], ["activeHeld", target.stages.active.heldOrders]]) totals[key] += out;
  totals.openPositions += target.openPositions;
  totals.forwardActiveHeld += target.forwardStages.active.heldOrders;
}
for (const target of families.values()) {
  totals.forwardActiveClosed += target.forwardStages.active.closedOrders;
  totals.baseEligibleTapeDiagnosticCloses += target.baseEligibleTapeDiagnostic.closes;
}

const pfStats = (values) => {
  if (!values.length) return { count: 0, min: null, median: null, max: null, mean: null };
  values.sort((a, b) => a - b);
  return { count: values.length, min: values[0], median: values[values.length >> 1], max: values.at(-1),
    mean: values.reduce((sum, value) => sum + value, 0) / values.length };
};
const stagePf = (x) => x.aggregateUnknown || x.unknownReturns > 0 ? null
  : x.grossLoss > 0 ? x.grossProfit / x.grossLoss : null;
const stageReturns = (row) => ({ ...row, returnPf: stagePf(row),
  noLoss: !row.aggregateUnknown && row.closedOrders > 0 && row.grossProfit > 0 &&
    row.grossLoss === 0 && row.unknownReturns === 0 });
const unavailableReturns = (heldOrders) => ({ heldOrders, closedOrders: null, returnPf: null });
function forwardStageReturns(row, stage, value) {
  if (stage === "active")
    return row.forwardActiveAttributionUnavailable ? unavailableReturns(value.heldOrders) : stageReturns(value);
  return hasForwardStageBook(stage) ? stageReturns(isolatedForwardStageBook ? value : row.stages[stage]) : unavailableReturns(value.heldOrders);
}
const modeledForwardStageReturns = Object.fromEntries(["postBase", "validated", "real", "active"].map(stage => {
  const total = { closedOrders: 0, grossProfit: 0, grossLoss: 0, unknownReturns: 0, aggregateUnknown: false };
  if (stage !== "active" && !hasForwardStageBook(stage)) return [stage, { closedOrders: null, returnPf: null }];
  for (const target of families.values()) {
    const row = stage === "active" || isolatedForwardStageBook ? target.forwardStages[stage] : target.stages[stage];
    for (const key of ["closedOrders", "grossProfit", "grossLoss", "unknownReturns"]) total[key] += row[key];
    total.aggregateUnknown ||= row.aggregateUnknown === true;
  }
  return [stage, stageReturns(total)];
}));
const serializeGroup = ({ baseEligibleTapeDiagnostic: tape, ...row }) => ({
  ...row,
  gateChecks: Object.fromEntries(Object.entries(row.gateChecks).map(([stage, value]) => [stage,
    { ...value, qualifiedGateScore: pfStats(value.pf), pf: undefined }])),
  baseEligibleTapeDiagnostic: { ...tape,
    pf: tape.unknown === 0 && tape.gl > 0 ? tape.gp / tape.gl : null,
    noLoss: tape.gp > 0 && tape.gl === 0 && tape.unknown === 0 },
  forwardStages: Object.fromEntries(Object.entries(row.forwardStages).map(([stage, value]) => [stage,
    forwardStageReturns(row, stage, value)])),
  stages: Object.fromEntries(Object.entries(row.stages).map(([stage, value]) => [stage, stageReturns(value)])),
  gateChecksInternal: undefined,
});
const configRows = [...exact.values()].map(serializeGroup);
const familyRows = [...families.values()].map(serializeGroup);
exact.clear();
families.clear();
for (const rows of [configRows, familyRows]) rows.sort((a, b) =>
  (b.forwardStages.active.closedOrders ?? -1) - (a.forwardStages.active.closedOrders ?? -1) ||
  (b.forwardStages.postBase.closedOrders ?? -1) - (a.forwardStages.postBase.closedOrders ?? -1) ||
  (b.forwardStages.postBase.returnPf ?? -1) - (a.forwardStages.postBase.returnPf ?? -1) ||
  a.indication.localeCompare(b.indication));

const openManifest = header.arraySidecars.processedStageOpen;
const conventionalReport = basename(dump).match(/^engine-dump-(attempt-\d+)\.json$/);
const siblingReport = conventionalReport && resolve(dirname(dump), `engine-report-${conventionalReport[1]}.json`);
const reportFile = args[2] ? resolve(root, args[2]) : siblingReport && existsSync(siblingReport) ? siblingReport : null;
let fundedExecSettlement = null;
if (reportFile) {
  const hash = createHash("sha256");
  const fields = new Set(["at", "window", "symbols", "evidence", "execSettlement"]);
  let evidenceJson = "";
  await pipeline(createReadStream(reportFile), async function* (chunks) {
    for await (const chunk of chunks) {
      hash.update(chunk);
      yield chunk;
    }
  }, parser.asStream({ packStrings: false }), filter.asStream({
    filter: path => path.length === 1 && fields.has(path[0]),
    acceptObjects: true,
  }), stringer.asStream(), async chunks => {
    for await (const chunk of chunks) evidenceJson += chunk;
  });
  const report = JSON.parse(evidenceJson);
  const settlement = report.execSettlement;
  if (report.at !== header.at || report.window?.startT !== startT || report.window?.endT !== endT ||
      JSON.stringify(report.symbols) !== JSON.stringify(header.symbols) ||
      report.evidence?.actualExecution !== false || settlement?.basis !== "funded-modeled-closed-orders" ||
      !Number.isSafeInteger(settlement.settledOrders) || settlement.settledOrders < 0 ||
      settlement.settledOrders > totals.forwardActiveClosed)
    throw new Error("Funded Exec report does not match the replay dump");
  fundedExecSettlement = {
    ...settlement,
    unitPf: settlement.pfState === "no-loss" ? null : settlement.unitPf,
    reportSha256: hash.digest("hex"),
  };
}
const summary = {
  schema: "cts-indication-research-15x7d-audit-v4",
  auditScriptSha256: createHash("sha256").update(readFileSync(fileURLToPath(import.meta.url))).digest("hex"),
  dump: dump.slice(root.length + 1),
  dumpSha256: createHash("sha256").update(dumpBytes).digest("hex"),
  startedAt: header.at,
  window: { startT, endT, hours: (endT - startT) / 3_600_000 },
  symbols: header.symbols,
  preflight: header.engine?.coverage ?? null,
  processing: header.settings?.wf ?? null,
  processedStageProgress: header.processedStageProgress,
  validatedWindows,
  validatedLanes,
  activeReturnsBasis: "modeled-exec-admissions-before-funding",
  modeledForwardStageReturns,
  fundedExecSettlement,
  verifiedSidecars: Object.fromEntries(Object.entries(checked).map(([field, value]) => [field,
    { items: value.items ?? value.tapes ?? value.steps ?? 0, rows: value.rows, bytes: value.bytes, sha256: value.sha256 }])),
  totals: { ...totals, processedSetSummaries: header.arraySidecars.processedStageSets.items,
    checkpointSets: header.arraySidecars.processedStageSnapshotSets.items,
    openPositionRows: openManifest.items },
  configurations: configRows,
  indicationStrategies: familyRows,
};
const manifestFile = conventionalReport && resolve(dirname(dump), conventionalReport[1] === "attempt-01"
  ? "run-manifest.json" : `run-manifest-${conventionalReport[1]}.json`);
let manifestUpdate;
if (manifestFile && existsSync(manifestFile)) {
  const manifest = JSON.parse(readFileSync(manifestFile, "utf8"));
  const coverage = header.engine?.coverage;
  const mem = header.engine?.mem;
  const expectedCycles = manifest.preflight?.oneMinuteCycles;
  if (manifest.schema !== "cts-indication-research-15-run-v1" || manifest.status !== "completed" ||
      manifest.exitCode !== 0 || !manifest.report?.dump || !manifest.report?.json ||
      !manifest.preflight?.verified || manifest.preflight?.completeProcessing !== true ||
      manifest.preflight?.feedSha256 !== manifest.feedSha256 ||
      resolve(dirname(manifestFile), manifest.output?.dump ?? "") !== dump ||
      !reportFile || resolve(dirname(manifestFile), `${manifest.output?.report}.json`) !== reportFile ||
      !fundedExecSettlement || !Number.isSafeInteger(expectedCycles) || expectedCycles <= 0 ||
      expectedCycles * 60_000 !== endT - startT || header.processedStageProgress.at !== endT ||
      header.symbols?.length !== manifest.preflight.symbols ||
      new Set(header.symbols).size !== manifest.preflight.symbols ||
      !Number.isSafeInteger(coverage?.expectedCombos) || coverage.expectedCombos <= 0 ||
      coverage.evaluated !== coverage.expectedCombos ||
      (mem?.computeLevel ?? mem?.fallback) !== 0 || mem?.aborts !== 0 ||
      header.stepsByRange?.length !== expectedCycles ||
      !header.stepsByRange.every(({ t }, index) => t === startT + index * 60_000))
    throw new Error("Replay manifest, complete Base coverage, or forward minute cycles could not be verified");
  const main = validatedWindows.validation;
  const postBase = modeledForwardStageReturns.postBase;
  manifestUpdate = {
    ...manifest,
    results: {
      postBaseReturnPf: postBase.returnPf,
      postBaseNoLoss: postBase.noLoss ?? null,
      postBasePfBasis: "forward-settled-modeled-post-base-orders",
      postBaseClosedOrders: postBase.closedOrders,
      qualifiedWindowPf: main.pf,
      qualifiedWindowNoLoss: main.noLoss,
      qualifiedWindowPfBasis: main.pfBasis,
      validatedAt: new Date(main.at).toISOString(),
      validatedCount: main.passed,
      evaluatedCount: main.evaluated,
      validatedPercent: main.evaluated ? 100 * main.passed / main.evaluated : null,
      executedOrders: fundedExecSettlement.settledOrders,
      modeledExecAdmissionsClosed: totals.forwardActiveClosed,
    },
    audit: {
      status: "verified",
      dumpSha256: summary.dumpSha256,
      auditScriptSha256: summary.auditScriptSha256,
      reportSha256: fundedExecSettlement.reportSha256,
      forwardCycles: expectedCycles,
    },
  };
}
mkdirSync(dirname(prefix), { recursive: true });
const auditFile = await writeJsonFile(`${prefix}.json`, summary);
const percent = (n, d) => d ? `${(100 * n / d).toFixed(2)}%` : "unavailable";
const tableText = value => String(value).replaceAll("|", "\\|").replace(/[\r\n]/g, " ");
const returnPfText = row => row.noLoss ? "no losses" : row.returnPf?.toFixed(3) ?? "unavailable";
const table = (rows, detailed, limit = 30) => [
  `| indication | strategy |${detailed ? " config | Last-N lane |" : ""} contexts | Base eligible | Main qualified | Real qualified | Exec qualified | post-Base closes | post-Base return PF | admitted closes | admitted PF | held/open |`,
  `|---|---|${detailed ? "---|---|" : ""}---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|`,
  ...rows.slice(0, limit).map(row => `| ${tableText(row.indication)} | ${tableText(row.strategy)} | ` +
    (detailed ? `${tableText(row.baseConfigId)} | ${tableText(JSON.parse(row.lane)[4] ?? "Default")} | ` : "") +
    `${row.contexts} | ${row.baseEligibleContexts} | ` +
    `${row.gateChecks.validation.qualified}/${row.contexts} (${percent(row.gateChecks.validation.qualified, row.contexts)}) | ` +
    `${row.gateChecks.real.qualified}/${row.contexts} | ${row.gateChecks.exec?.qualified ?? 0}/${row.contexts} | ` +
    `${row.forwardStages.postBase.closedOrders ?? "unavailable"} | ${returnPfText(row.forwardStages.postBase)} | ` +
    `${row.forwardStages.active.closedOrders ?? "unavailable"} | ${returnPfText(row.forwardStages.active)} | ` +
    `${row.forwardStages.active.heldOrders}/${row.openPositions} |`),
];
const md = [
  "# 15-symbol, 7-day indication replay audit", "",
  `Scored window: ${new Date(startT).toISOString()} – ${new Date(endT).toISOString()} (${summary.window.hours} hours).`,
  `Contexts: ${contextRows} exact config × symbol × direction rows; validated PF invariant checked per row.`,
  ...Object.entries(validatedWindows).map(([stage, row]) =>
    `${{ validation: "Post-Base (Main)", real: "Real", exec: "Exec" }[stage]} at ${new Date(row.at).toISOString()} · PF ${row.noLoss ? "no losses" : row.pf ?? "unavailable"} · ${row.passed}/${row.evaluated} passing windows (${percent(row.passed, row.evaluated)}).`),
  `Materialized processed sets: ${summary.totals.processedSetSummaries}; checkpoint sets: ${summary.totals.checkpointSets}; open positions: ${summary.totals.openPositionRows}.`,
  fundedExecSettlement
    ? `Funded Exec · ${fundedExecSettlement.settledOrders} settled orders · ${fundedExecSettlement.heldOrders} held · unit PF ${fundedExecSettlement.pfState === "no-loss" ? "no losses" : fundedExecSettlement.unitPf ?? "unavailable"}.`
    : "Funded Exec results unavailable without the session sizing report.",
  ...Object.entries(modeledForwardStageReturns).map(([stage, row]) =>
    `Modeled ${{ postBase: "post-Base lane orders", validated: "Main lane orders", real: "Real lane orders", active: "Exec admissions" }[stage]} · ${row.closedOrders ?? "unavailable"} closed · return PF ${row.noLoss ? "no losses" : row.returnPf ?? "unavailable"}.`),
  "",
  "Validated-window PF is the mean of finite per-set PFs. No-loss windows have no finite PF. Post-Base return PF uses the modeled lane orders that actually entered after Base and settled within the replay. The JSON tape diagnostic uses final Base eligibility and can include entries the model never admitted. Admitted PF uses modeled Exec unit returns before account sizing.",
  "Admitted closes count once in indication and strategy totals. A close with several admitting lanes contributes to each lane identified at entry. Earlier dumps with ambiguous lane ownership cannot report the affected per-lane admitted returns.",
  "",
  "## Indication and strategy families by modeled Exec closes", "", ...table(familyRows, false, 100),
  "", "## Exact configs and Last-N lanes by modeled Exec closes", "", ...table(configRows, true, 100),
  "", "Full exact-context, checkpoint, open-position and trade evidence is retained in the source session dump and its checksummed sidecars.", "",
].join("\n");
writeFileSync(`${prefix}.md`, md);
if (manifestUpdate) {
  manifestUpdate.audit.auditReportSha256 = auditFile.sha256;
  await writeJsonFile(manifestFile, manifestUpdate);
}
process.stdout.write(JSON.stringify({ json: `${prefix}.json`, markdown: `${prefix}.md`, totals: summary.totals,
  contexts: contextRows, configurations: configRows.length, indicationStrategies: familyRows.length }, null, 2) + "\n");
