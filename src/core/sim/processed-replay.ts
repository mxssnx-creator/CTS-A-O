import { blockPolicyKey, blockRequired, checkBlockPolicy, MINIMAL_COUNTS, type BlockPolicy } from "../../../shared/cts-lastn/blocks.ts";
import { negativeLastN, type NegativeLastN } from "../negative-last-n.ts";
import { profitFactor } from "../metrics/stats.ts";
import { protectStepPct } from "../step-pf.ts";
import type { PositionWindows } from "../position-windows.ts";
import { addValidatedSetPf, emptyValidatedSetPf, mergeValidatedSetPf } from "../validated-set-pf.ts";
import type { ValidationSummary } from "./walkforward.ts";
import { appendProcessedHistory, checkStageIncrease, assertProcessedSetIdentity, checkProcessedAutoPf, processedGateSize,
  processedAdmission, processedGateVerdict, processedPolicyCapacity, processedStageDecision, processedWindowEconomics,
  ProcessedSetBook, type ProcessedHistoryRow, type ProcessedOpen, type ProcessedSetIdentity,
  type ProcessedPolicy, type ProcessedSetSnapshot, type ProcessedSetSummary, type ProcessedStageDecision,
  type ProcessedVerdict } from "./processed-set.ts";
export { requiresOppositeMainSource } from "./processed-set.ts";

/** Opt-in modeled progression. Native paper/venue admission requires its own persistent adapter. */
export const DEFAULT_TP_DRAWDOWN_HOURS = [12, 20, 40] as const;
export interface ProcessedReplayPolicy extends Omit<ProcessedPolicy, "minPf" | "maxDdtH" | "negativeFilter"> {
  negativeFilter?: NegativeLastN;
  /** Absolute DDT hours for TP steps 1–6, 7–12 and 13 onward. A step is 0.1% of entry price. */
  tpDrawdownHours?: readonly [number, number, number] | false;
  /** Optional exact side/config Base window in addition to the engine's published Base proof. */
  baseBlock?: BlockPolicy;
  /** Discover and admit Base samples on the exact symbol and side. */
  baseScope?: "context";
  /** Use the manual Base floor while leaving Main, Real and Exec Auto PF enabled. */
  autoBase?: false;
  /** Summary mode omits the modeled per-set checkpoint from this replay result; economic decisions are unchanged. */
  reportDetail?: "summary";
  /** Each named policy gets the entire causal stage chain and its own Short and Last signs. */
  lanes?: readonly ProcessedLaneOptions[];
  /** Separate window choices for each stage, evaluated lazily under their immediate parent during replay. */
  windowGrid?: ProcessedWindowGrid;
  /** Require 20 settled, Exec-qualified returns on each exact grid path before allocation. */
  finalShort20?: boolean;
  /** Optional price confirmation inside Exec, before portfolio admission. */
  execPullback?: boolean;
  /** Discover exact Base contexts continuously during an unconnected historical replay. */
  rollingBase?: true;
}
/** Offline grids and legacy chains ending at Real do not own a native Exec receipt. */
export function mirrorsNativeExec(policy?: ProcessedReplayPolicy | null): boolean {
  return !!policy && !policy.windowGrid && !policy.rollingBase &&
    (policy.execN !== undefined || !!policy.lanes?.length);
}
export type ProcessedWindowGrid = Record<"base" | "validation" | "real" | "exec", readonly BlockPolicy[]>;
type SinglePolicy = Omit<ProcessedReplayPolicy, "lanes" | "windowGrid" | "rollingBase" | "reportDetail">;
type ProcessedLaneOptions = Partial<Omit<SinglePolicy, "baseScope" | "autoBase">> & { id: string };

export function ownedProcessedPolicy(policy: ProcessedReplayPolicy, windows?: PositionWindows | null): ProcessedReplayPolicy {
  if (policy.finalShort20 !== undefined && (!policy.windowGrid || typeof policy.finalShort20 !== "boolean"))
    throw new RangeError("finalShort20 requires a processed window grid and a boolean");
  if (policy.rollingBase !== undefined &&
      (policy.rollingBase !== true || (!policy.windowGrid && policy.baseScope !== "context")))
    throw new RangeError("rolling Base requires an exact context policy or a processed window grid");
  if (policy.tpDrawdownHours === undefined) policy = { ...policy, tpDrawdownHours: DEFAULT_TP_DRAWDOWN_HOURS };
  if (policy.windowGrid) return policy;
  const validation = policy.blocks?.validation ?? windows?.blocks?.main;
  const real = policy.blocks?.real ?? windows?.blocks?.real;
  const hasExec = policy.execN !== undefined || policy.lanes !== undefined;
  const exec = hasExec ? policy.blocks?.exec ?? windows?.blocks?.entry : undefined;
  const baseBlock = policy.baseBlock ?? (hasExec ? windows?.blocks?.base : undefined);
  return { ...policy, ...(hasExec && policy.execN === undefined && { execN: policy.realN }),
    ...(baseBlock && { baseBlock }), ...((validation || real || exec) && { blocks: {
    ...(validation && {validation}), ...(real && {real}), ...(exec && {exec}),
  } }) };
}

/** Cartesian Short preset. A block binds the length even when global signed defaults are present. */
export function short1020Lanes(): ProcessedLaneOptions[] {
  const lengths = [10, 20];
  const positive = (short: number): BlockPolicy => ({ long: 0, short, minimal: 0,
    shortPolarity: "positive", minimalPolarity: "positive" });
  return lengths.flatMap(validationN => lengths.flatMap(realN => lengths.map(execN => ({
    id: `short-${validationN}-${realN}-${execN}`, validationN, realN, execN,
    blocks: { validation: positive(validationN), real: positive(realN), exec: positive(execN) },
  }))));
}

/** The standard signed window lengths from the window-lane settings. Last is the minimal block. */
export function defaultProcessedWindowGrid(): ProcessedWindowGrid {
  const short = [4, 8, 10, 12, 16, 20];
  const extended = [...short, 24, 28, 30];
  const signs = ["positive", "negative"] as const;
  const choices = (longs: readonly number[], shorts: readonly number[]) =>
    longs.flatMap(long => shorts.flatMap(short => [
      // Last disabled has no sign. Emit one identity for each Short polarity.
      ...signs.map(shortPolarity => ({ long, short, minimal: 0, shortPolarity, minimalPolarity: "positive" as const })),
      ...MINIMAL_COUNTS.flatMap(minimal => signs.flatMap(shortPolarity =>
        signs.map(minimalPolarity => ({ long, short, minimal, shortPolarity, minimalPolarity })))),
    ]));
  return {
    base: choices([10, 20, 30, 40, 50, 60], [4, 6, 8, 9, 12, 15, 16]),
    validation: choices([0], short),
    real: choices([0], extended),
    exec: choices([0], extended),
  };
}

export function checkedProcessedWindowGrid(policy: ProcessedReplayPolicy): ProcessedWindowGrid {
  checkStageIncrease(policy.stageIncreasePct);
  if (policy.autoPf !== undefined) checkProcessedAutoPf(policy.autoPf);
  checkTpDrawdownHours(policy.tpDrawdownHours);
  const grid = policy.windowGrid;
  if (!grid || policy.lanes || policy.baseBlock || policy.blocks || policy.execN === undefined ||
      policy.reportDetail !== "summary" || policy.autoPf?.mode === "main")
    throw new RangeError("a window grid requires summary replay, four independent stages and separate Auto PF");
  for (const stage of ["base", "validation", "real", "exec"] as const) {
    const windows = grid[stage];
    if (!Array.isArray(windows) || !windows.length) throw new RangeError("processed window grid is empty at " + stage);
    const keys = new Set<string>();
    for (const window of windows) {
      checkBlockPolicy(window);
      if (stage === "base" && window.long === 0) throw new RangeError("Base requires a positive Long window");
      const key = blockPolicyKey(window);
      if (keys.has(key)) throw new RangeError("duplicate processed window at " + stage);
      keys.add(key);
    }
  }
  if (!Number.isSafeInteger(grid.base.length * grid.validation.length * grid.real.length * grid.exec.length))
    throw new RangeError("processed window grid has too many distinct paths to count accurately");
  return structuredClone(grid);
}

function checkTpDrawdownHours(hours: ProcessedReplayPolicy["tpDrawdownHours"]) {
  if (hours !== undefined && hours !== false && (!Array.isArray(hours) || hours.length !== 3 ||
      ![hours[0], hours[1], hours[2]].every(n => Number.isFinite(n) && n > 0)))
    throw new RangeError("TP drawdown hours require three positive values");
}

export function processedDdtH(policy: Pick<ProcessedReplayPolicy, "tpDrawdownHours">, tp: ProcessedReplayContext) {
  if (!policy.tpDrawdownHours || !tp.protect) return undefined;
  const tpPct = protectStepPct({ ...tp.protect, trail: tp.protect.trail ?? 0 });
  if (!Number.isFinite(tpPct)) return undefined;
  const steps = Math.max(1, Math.floor(tpPct * 10 + 1e-9));
  return policy.tpDrawdownHours[steps <= 6 ? 0 : steps <= 12 ? 1 : 2];
}

/** Canonical persisted economics. Reporting detail never changes the qualifying lane's identity. */
export function checkedProcessedPolicy(policy: SinglePolicy): SinglePolicy {
  if (!policy || ![policy.validationN, policy.realN, ...(policy.execN === undefined ? [] : [policy.execN])].every(n =>
    Number.isSafeInteger(n) && n >= 1)) throw new RangeError("invalid processed-stage policy counts");
  checkTpDrawdownHours(policy.tpDrawdownHours);
  for (const [stage, block] of Object.entries(policy.blocks ?? {})) {
    if (!(stage === "validation" || stage === "real" || (stage === "exec" && policy.execN !== undefined)))
      throw new RangeError("invalid processed signed block stage");
    checkBlockPolicy(block);
  }
  if (policy.execPullback !== undefined && typeof policy.execPullback !== "boolean")
    throw new RangeError("execPullback must be boolean");
  if (policy.baseBlock !== undefined) checkBlockPolicy(policy.baseBlock);
  if (policy.baseScope !== undefined && policy.baseScope !== "context") throw new RangeError("invalid processed Base scope");
  if (policy.autoBase !== undefined && policy.autoBase !== false) throw new RangeError("invalid processed Base PF selection");
  checkStageIncrease(policy.stageIncreasePct);
  if (policy.autoPf !== undefined) checkProcessedAutoPf(policy.autoPf);
  const negativeFilter = negativeLastN(policy.negativeFilter);
  const tpDrawdownHours = policy.tpDrawdownHours === false ? false : policy.tpDrawdownHours ?? DEFAULT_TP_DRAWDOWN_HOURS;
  return { validationN: policy.validationN, realN: policy.realN,
    tpDrawdownHours: tpDrawdownHours === false ? false : [...tpDrawdownHours],
    ...(policy.execPullback && { execPullback: true }),
    ...(policy.blocks && { blocks: structuredClone(policy.blocks) }),
    ...(negativeFilter && { negativeFilter }),
    ...(policy.execN !== undefined && { execN: policy.execN }),
    ...(policy.stageIncreasePct !== undefined && { stageIncreasePct: policy.stageIncreasePct }),
    ...(policy.autoPf && { autoPf: { mode: policy.autoPf.mode, ratio: policy.autoPf.ratio,
      ...(policy.autoPf.recalcEvery !== undefined && { recalcEvery: policy.autoPf.recalcEvery }),
      ...(policy.autoPf.maxIncrease !== undefined && { maxIncrease: policy.autoPf.maxIncrease }),
      ...(policy.autoPf.samples !== undefined && { samples: policy.autoPf.samples }) } }),
    ...(policy.baseBlock && { baseBlock: structuredClone(policy.baseBlock) }),
    ...(policy.baseScope && { baseScope: policy.baseScope }),
    ...(policy.autoBase === false && { autoBase: false }),
  };
}

export function processedLanes(policy: ProcessedReplayPolicy) {
  const base = checkedProcessedPolicy(policy);
  if (policy.lanes === undefined) return [{ id: "", policy: base }];
  if (!Array.isArray(policy.lanes) || !policy.lanes.length)
    throw new RangeError("processed lanes require at least one named policy");
  const ids = new Set<string>();
  return policy.lanes.map(({ id, ...patch }) => {
    if (typeof id !== "string" || !id.trim() || ids.has(id)) throw new RangeError("invalid or duplicate processed lane ID");
    if (patch.execPullback !== undefined && patch.execPullback !== !!policy.execPullback)
      throw new RangeError("Exec price confirmation is shared by the portfolio");
    ids.add(id);
    // A lane's explicit count replaces the inherited signed window for this stage.
    // Otherwise processedGateSize silently uses the parent's block for every N.
    const blocks = base.blocks || patch.blocks ? { ...base.blocks, ...patch.blocks } : undefined;
    if (blocks) {
      if (patch.validationN !== undefined && !patch.blocks?.validation) delete blocks.validation;
      if (patch.realN !== undefined && !patch.blocks?.real) delete blocks.real;
      if (patch.execN !== undefined && !patch.blocks?.exec) delete blocks.exec;
    }
    return { id, policy: checkedProcessedPolicy({ ...base, execN: base.execN ?? base.realN, ...patch, blocks,
      baseScope: base.baseScope, autoBase: base.autoBase }) };
  });
}

export function frozenProcessedPolicy(policy: ProcessedReplayPolicy): ProcessedReplayPolicy {
  const base = checkedProcessedPolicy(policy);
  const lanes = policy.lanes && processedLanes(policy).map(({ id, policy }) => ({ id, ...policy }));
  return { ...base, ...(lanes && { lanes }) };
}

export function furthestProcessedDecision<T extends ProcessedStageDecision>(lanes: readonly T[]): T {
  const rank = { postBase: 0, validated: 1, real: 2, active: 3 };
  // A portfolio-deferred Exec remains in Real but owns a qualified Exec receipt.
  // Never let an earlier sibling still collecting Real samples hide that deferral.
  return lanes.reduce((a, b) => rank[b.stage] > rank[a.stage] ||
    (b.stage === a.stage && b.execDeferred && !a.execDeferred) ? b : a);
}

export const processedLaneKey = (tp: ProcessedReplayContext, policy: SinglePolicy, minPf: number, id: string) =>
  JSON.stringify([tp.ind, policy.validationN, policy.realN, minPf, ...(id ? [id] : [])]);
export type ProcessedBaseCheck = ((block?: BlockPolicy, autoPf?: SinglePolicy["autoPf"], scope?: "context", maxDdtH?: number) => boolean) & {
  available?: () => number;
  prepare?: (capacity: number, autoPf?: SinglePolicy["autoPf"], maxDdtH?: number) => (block: BlockPolicy, key: string) => boolean;
  economics?: (n: number, signed?: boolean) => { gp: number; gl: number } | null;
  countWindowSize?: () => number;
};
export const requiresProcessedBaseCheck = (policy: SinglePolicy) => !!(policy.baseBlock || policy.baseScope);
export const qualifiesProcessedBase = (policy: SinglePolicy, check?: ProcessedBaseCheck, maxDdtH?: number) =>
  !requiresProcessedBaseCheck(policy) || check?.(policy.baseBlock, policy.autoBase === false ? undefined : policy.autoPf,
    policy.baseScope, maxDdtH) === true;

/** Stable economic-policy identity carried from modeled admission through paper and venue ownership. */
export function processedReplayRevision(policy: ProcessedReplayPolicy, cost: number): string {
  if (!Number.isFinite(cost) || cost < 0) throw new RangeError("invalid processed replay cost");
  return JSON.stringify(["processed-replay-v1", cost, policy]);
}
export interface ProcessedReplayContext {
  id: string;
  kind: string;
  ind: string;
  protect?: { tp: number; trail?: number; trailOnly?: boolean };
}
type ProcessedBaseAt = (at: number, tp: ProcessedReplayContext, symbol: string, side: 1 | -1) => ProcessedBaseCheck | undefined;
type CoverageContext = { identity: ProcessedSetIdentity; minPf: number; maxDdtH?: number;
  baseValid?: boolean; baseAt?: ProcessedBaseAt; tp?: ProcessedReplayContext; symbol?: string; side?: 1 | -1 };
/** The offline summary walker only needs the frozen admission decision while an order is open. */
export type ProcessedSummaryOpen = ProcessedStageDecision;
export interface ProcessedReplayCoverage {
  contexts: number;
  full: number;
  qualified: number;
  insufficient: number;
  unknown: number;
  failed: number;
  /** The required predecessor did not qualify at this clock. Included in insufficient. */
  parentBlocked?: number;
  /** A qualifying negative Main trigger whose opposite-direction source is missing. Included in unknown. */
  oppositeSourceUnavailable?: number;
  fullPct: number | null;
  qualifiedPct: number | null;
  passingWindows: ValidationSummary;
}
export interface ProcessedGridWindowCoverage {
  block: BlockPolicy;
  contexts: number;
  qualified: number;
  /** Net-of-cost unit economics pooled over qualified paths, when measured. */
  passingGrossProfit?: number;
  passingGrossLoss?: number;
  passingWindows?: ValidationSummary;
}
export interface ProcessedGridPathActivity {
  opened: number;
  closed: number;
  held: number;
}
export interface ProcessedGridPathReturns extends ProcessedGridPathActivity {
  grossProfit: number | null;
  grossLoss: number | null;
  unknownReturns: number;
  returnPf: number | null;
  noLoss: boolean;
}
export interface ProcessedReplaySummary {
  basis: "model";
  at: number;
  coverageScope: "visible-config-symbol-direction" | "visible-config-symbol-direction-window-path";
  /** Raw candidate history is never imported into either processed window. */
  seededFromCandidates: false;
  base?: Pick<ProcessedReplayCoverage, "passingWindows">;
  validation: ProcessedReplayCoverage;
  real: ProcessedReplayCoverage;
  exec?: ProcessedReplayCoverage;
  finalShort20?: ProcessedReplayCoverage;
  windowGrid?: {
    choices: Record<keyof ProcessedWindowGrid, number>;
    /** Modeled path admissions including warmup, never a multiplier on funded quantity. */
    activity?: Record<keyof ProcessedWindowGrid | "active", ProcessedGridPathActivity>;
    /** Each admitted path counts once. Several paths may represent a single market order. */
    forwardPathReturns?: { fromT: number; stages: Record<keyof ProcessedWindowGrid | "active", ProcessedGridPathReturns> };
    oppositeSourceMissing: number;
    inverseEntries: number;
    inverseExecEntries: number;
    windows?: Partial<Record<keyof ProcessedWindowGrid | "finalShort20", ProcessedGridWindowCoverage[]>>;
  };
  lanes?: Array<{ id: string; policy: SinglePolicy; base?: ProcessedReplaySummary["base"]; validation: ProcessedReplayCoverage;
    real: ProcessedReplayCoverage; exec?: ProcessedReplayCoverage }>;
}
/** Exact final gate state for every report context, including cold contexts with no materialized orders. */
export interface ProcessedContextCheck {
  identity: ProcessedSetIdentity;
  at: number;
  minPf: number;
  baseEligible: boolean;
  validation: ProcessedVerdict | null;
  real: ProcessedVerdict | null;
  exec?: ProcessedVerdict | null;
}
export interface ProcessedReplayReport extends ProcessedReplaySummary {
  forwardStageFromT?: number;
  sets: ProcessedSetSummary[];
  contextChecks: ProcessedContextCheck[];
  /** Causal ledger checkpoint, not permission to restore paper or venue ownership. */
  snapshot: ProcessedSetSnapshot;
}
export const coverage = (): ProcessedReplayCoverage => ({ contexts: 0, full: 0, qualified: 0,
  insufficient: 0, unknown: 0, failed: 0, fullPct: null, qualifiedPct: null,
  passingWindows: { evaluated: 0, passed: 0, closes: 0, gp: 0, gl: 0, failures: {}, setPf: emptyValidatedSetPf() } });

export function recordBaseWindow(
  summary: ValidationSummary, passed: boolean, block: BlockPolicy | undefined, check: ProcessedBaseCheck | undefined,
) {
  summary.evaluated++;
  if (!passed) return;
  const n = block ? blockRequired(block) : check?.countWindowSize?.() ?? 0;
  const rows = n > 0 ? check?.economics?.(n, !!block) : null;
  if (check?.economics && (!rows || !(rows.gp > rows.gl)))
    throw new Error("Qualified Base window lacks positive settlement returns");
  summary.passed++;
  if (rows) {
    summary.closes += n;
    summary.gp += rows.gp;
    summary.gl += rows.gl;
  }
  addValidatedSetPf(summary.setPf!, n, rows?.gp, rows?.gl);
}
export function count(c: ProcessedReplayCoverage, v: ProcessedVerdict, n: number,
  economics: { gp: number; gl: number } | null | (() => { gp: number; gl: number } | null), represented = 1) {
  const rows = v.state === "qualified" ? typeof economics === "function" ? economics() : economics : null;
  if (v.state === "qualified" && (!rows || v.n !== n || !(rows.gp > rows.gl) ||
      v.pf === null || v.pf <= 1 || profitFactor(rows.gp, rows.gl) !== v.pf)) {
    throw new Error("Qualified stage window does not match its own positive settlement returns");
  }
  c.contexts += represented;
  // Unknown economics is unavailable evidence, even if the count is complete.
  if (v.n === n && v.state !== "unknown") c.full += represented;
  c[v.state] += represented;
  if (v.unavailable === "opposite-main-source")
    c.oppositeSourceUnavailable = (c.oppositeSourceUnavailable ?? 0) + represented;
  c.passingWindows.evaluated += represented;
  if (v.state === "qualified") {
    const summary = c.passingWindows;
    summary.passed += represented;
    if (rows) {
      summary.closes += v.n * represented;
      summary.gp += rows.gp * represented;
      summary.gl += rows.gl * represented;
    }
    addValidatedSetPf(summary.setPf!, v.n, rows?.gp, rows?.gl, represented);
  }
}
export function finishCoverage(c: ProcessedReplayCoverage) {
  if (!c.contexts) return;
  c.fullPct = 100 * c.full / c.contexts;
  c.qualifiedPct = 100 * c.qualified / c.contexts;
}

export function countBlockedParent(c: ProcessedReplayCoverage, represented = 1): void {
  if (!represented) return;
  c.contexts += represented;
  c.insufficient += represented;
  c.parentBlocked = (c.parentBlocked ?? 0) + represented;
  c.passingWindows.evaluated += represented;
}

export type OwnedStageCoverage = Pick<ProcessedReplaySummary, "validation" | "real" | "exec">;
export interface OwnedStageVerdicts {
  validation: ProcessedVerdict | null;
  real: ProcessedVerdict | null;
  exec: ProcessedVerdict | null;
}

/** Project the exact decision chain used by an entry. Each child reads only its own predecessor. */
export function recordOwnedStageCoverage(
  out: OwnedStageCoverage, book: ProcessedSetBook, identity: ProcessedSetIdentity,
  policy: ProcessedPolicy, at: number, baseValid: boolean,
): OwnedStageVerdicts {
  const mainN = processedGateSize(policy, "validation");
  const main = baseValid ? book.gate(identity, "postBase", policy, "validation", at) : null;
  if (main) {
    count(out.validation, main, mainN, () =>
      book.windowEconomics(identity, "postBase", mainN, at, !!policy.blocks?.validation));
  } else countBlockedParent(out.validation);
  const real = main?.state === "qualified" ? book.gate(identity, "validated", policy, "real", at, main) : null;
  const realN = processedGateSize(policy, "real");
  if (real) {
    count(out.real, real, realN, () =>
      book.windowEconomics(identity, "validated", realN, at, !!policy.blocks?.real));
  } else countBlockedParent(out.real);
  let exec: ProcessedVerdict | null = null;
  if (out.exec) {
    if (!main || real?.state !== "qualified") countBlockedParent(out.exec);
    else {
      const execN = processedGateSize(policy, "exec");
      exec = book.gate(identity, "real", policy, "exec", at, main);
      count(out.exec, exec, execN, () =>
        book.windowEconomics(identity, "real", execN, at, !!policy.blocks?.exec));
    }
  }
  return { validation: main, real, exec };
}

/** Connects actual native replay admissions/settlements to the independently tested processed book. */
export class ProcessedReplay {
  readonly book: ProcessedSetBook;
  readonly policy: ProcessedReplayPolicy;
  private readonly revision: string;
  private readonly compactEntryIds: boolean;
  private readonly laneId: string;
  private readonly forwardFrom?: number;

  constructor(policy: ProcessedReplayPolicy, cost: number, laneId = "", forwardFrom?: number) {
    this.laneId = laneId;
    this.forwardFrom = forwardFrom;
    this.policy = checkedProcessedPolicy(policy);
    // Summary-only model replays never emit a checkpoint. Identity already owns config/symbol/side,
    // so the onset timestamp is a unique compact parent ID within that identity.
    this.compactEntryIds = policy.reportDetail === "summary";
    this.revision = processedReplayRevision(this.policy, cost);
    this.book = new ProcessedSetBook("model", processedPolicyCapacity(this.policy), forwardFrom);
  }

  identity(tp: ProcessedReplayContext, symbol: string, side: 1 | -1, minPf: number): ProcessedSetIdentity {
    if (!Number.isFinite(minPf) || minPf < 1) throw new RangeError("processed PF floor must be at least one");
    return { baseConfigId: tp.id, symbol, side, kind: tp.kind,
      lane: processedLaneKey(tp, this.policy, minPf, this.laneId), economicRevision: this.revision };
  }

  enter(tp: ProcessedReplayContext, symbol: string, side: 1 | -1, entryT: number, minPf: number,
    allowExec = true): ProcessedOpen {
    const identity = this.identity(tp, symbol, side, minPf);
    // An onset has one parent. Future exit price/time/return cannot change its identity.
    const entryId = this.compactEntryIds ? String(entryT) : JSON.stringify([tp.id, symbol, side, entryT]);
    return this.book.acceptPostBase(identity, entryId, entryT, { ...this.policy, minPf, maxDdtH: processedDdtH(this.policy, tp) }, allowExec);
  }

  preview(tp: ProcessedReplayContext, symbol: string, side: 1 | -1, entryT: number, minPf: number) {
    return this.book.preview(this.identity(tp, symbol, side, minPf), entryT, { ...this.policy, minPf, maxDdtH: processedDdtH(this.policy, tp) });
  }

  settle(open: ProcessedOpen, exitT: number, unitReturn: number | null): void {
    this.book.close(open.identity, open.entryId, open.entryT, "final", exitT,
      unitReturn !== null && Number.isFinite(unitReturn) ? unitReturn : null, true);
  }

  /** Yield during large coverage scans; summary mode avoids copying per-set details or the modeled checkpoint. */
  *reportGen(at: number, contexts: Iterable<CoverageContext>,
    detail: "full" | "summary" = "full"): Generator<number, ProcessedReplaySummary | ProcessedReplayReport> {
    const validation = coverage(), real = coverage(), sets: ProcessedSetSummary[] = [], contextChecks: ProcessedContextCheck[] = [];
    const exec = this.policy.execN !== undefined ? coverage() : undefined;
    const stages = { validation, real, exec };
    const base = coverage().passingWindows;
    let scanned = 0, lastYield = performance.now();
    for (const { identity, minPf, maxDdtH, baseValid, baseAt, tp, symbol, side } of contexts) {
      const check = baseAt && tp && symbol !== undefined && side !== undefined
        ? baseAt(at, tp, symbol, side) : undefined;
      const passesBase = baseValid !== false && (!baseAt || qualifiesProcessedBase(this.policy, check, maxDdtH));
      if (baseAt && requiresProcessedBaseCheck(this.policy)) recordBaseWindow(base, passesBase, this.policy.baseBlock, check);
      const verdicts = recordOwnedStageCoverage(stages, this.book, identity, { ...this.policy, minPf, maxDdtH }, at, passesBase);
      if (detail === "full") {
        const summary = this.book.summary(identity);
        if (summary) sets.push(summary);
        contextChecks.push({ identity: { ...identity }, at, minPf, baseEligible: passesBase,
          validation: verdicts.validation, real: verdicts.real,
          ...(this.policy.execN !== undefined && { exec: verdicts.exec }) });
      }
      if (++scanned % 64 === 0 && performance.now() - lastYield >= 8) {
        yield -15;
        lastYield = performance.now();
      }
    }
    finishCoverage(validation);
    finishCoverage(real);
    if (exec) finishCoverage(exec);
    const result: ProcessedReplaySummary = { basis: "model", at, coverageScope: "visible-config-symbol-direction",
      seededFromCandidates: false, ...(base.evaluated && { base: { passingWindows: base } }), validation, real, ...(exec && { exec }) };
    return detail === "summary" ? result : { ...result, sets, contextChecks, snapshot: this.book.snapshot(),
      ...(this.forwardFrom !== undefined && { forwardStageFromT: this.forwardFrom }) };
  }

  report(at: number, contexts: Iterable<{ identity: ProcessedSetIdentity; minPf: number }>): ProcessedReplayReport {
    const gen = this.reportGen(at, contexts);
    for (let next = gen.next(); ; next = gen.next()) if (next.done) return next.value as ProcessedReplayReport;
  }
}

interface SummaryRows {
  postBase: ProcessedHistoryRow[];
  validated?: ProcessedHistoryRow[];
  real?: ProcessedHistoryRow[];
  lastEntryT: number;
}
interface SummaryConfig {
  group: string;
  primary: Map<number, SummaryRows>;
  others?: Map<string, Map<number, SummaryRows>>;
}
const NEGATIVE_ZERO = Symbol("negative zero return");
const SAME_TIME_CLOSE_CACHE_LIMIT = 4096;

/**
 * Offline, summary-only replay ledger. It retains exactly the predecessor close windows needed for
 * decisions and coverage, not per-set counters, Active history or a restorable checkpoint. Full
 * model checkpoints and all paper/venue books continue to use ProcessedSetBook.
 */
export class ProcessedSummaryReplay {
  readonly policy: ProcessedReplayPolicy;
  private readonly capacity: number;
  private readonly contexts = new Map<string, SummaryConfig>();
  // A configuration usually has one kind/policy lane but many symbol-direction histories.
  // Store the group once per configuration and share compact symbol-direction keys globally.
  private readonly slots = new Map<string, number>();
  private readonly held = new WeakMap<ProcessedSummaryOpen, { rows: SummaryRows; entryT: number; stage: ProcessedOpen["stage"] }>();
  private clock = -1;
  private readonly empty: ProcessedHistoryRow[] = [];
  private readonly economicRevision: string;
  // Close rows are read-only inside this summary ledger. Reuse identical values only within the
  // current chronological timestamp, and bound the cache even when every return is different.
  private readonly closeRows = new Map<number | null | symbol, ProcessedHistoryRow>();
  private closeRowsT = -1;
  private readonly laneId: string;

  constructor(policy: ProcessedReplayPolicy, cost: number, laneId = "") {
    this.laneId = laneId;
    if (policy.reportDetail !== "summary") throw new Error("compact replay requires summary-only reporting");
    const validated = new ProcessedReplay(policy, cost);
    this.policy = validated.policy;
    this.capacity = validated.book.capacity;
    this.economicRevision = processedReplayRevision(this.policy, cost);
  }

  identity(tp: ProcessedReplayContext, symbol: string, side: 1 | -1, minPf: number): ProcessedSetIdentity {
    if (!Number.isFinite(minPf) || minPf < 1) throw new RangeError("processed PF floor must be at least one");
    return { baseConfigId: tp.id, symbol, side, kind: tp.kind,
      lane: processedLaneKey(tp, this.policy, minPf, this.laneId), economicRevision: this.economicRevision };
  }

  private rows(identity: ProcessedSetIdentity, create: boolean): SummaryRows | undefined {
    // The economic revision is fixed for this instance; foreign revisions cannot borrow its evidence.
    if (identity.economicRevision !== this.economicRevision) {
      if (create) throw new Error("foreign processed economic revision");
      return undefined;
    }
    // Lane contains the indication, windows and PF floor. A changed lane or kind retains
    // a separate group even when it has the same Base config ID.
    let config = this.contexts.get(identity.baseConfigId);
    if (!config && !create) return undefined;
    const group = JSON.stringify([identity.kind, identity.lane]);
    let byContext = config?.group === group ? config.primary : config?.others?.get(group);
    if (!byContext && !create) return undefined;
    if (!config) {
      config = { group, primary: new Map() };
      this.contexts.set(identity.baseConfigId, config);
      byContext = config.primary;
    } else if (!byContext) {
      config.others ??= new Map();
      config.others.set(group, (byContext = new Map()));
    }
    const key = JSON.stringify([identity.symbol, identity.side]);
    let slot = this.slots.get(key);
    if (slot === undefined) {
      if (!create) return undefined;
      slot = this.slots.size;
      this.slots.set(key, slot);
    }
    let row = byContext!.get(slot);
    if (!row && create) {
      byContext!.set(slot, (row = { postBase: [], lastEntryT: -1 }));
    }
    return row;
  }

  private decision(identity: ProcessedSetIdentity, entryT: number, minPf: number, maxDdtH?: number) {
    // Keep identity and event validation equivalent to the full owned ledger.
    assertProcessedSetIdentity(identity);
    if (!Number.isFinite(entryT) || entryT < 0 || entryT < this.clock)
      throw new RangeError("invalid processed-set policy or decision time");
    const rows = this.rows(identity, false);
    return processedStageDecision(stage => stage === "active" ? this.empty : rows?.[stage] ?? this.empty,
      this.capacity, { ...this.policy, minPf, maxDdtH }, entryT);
  }

  preview(tp: ProcessedReplayContext, symbol: string, side: 1 | -1, entryT: number, minPf: number) {
    return this.decision(this.identity(tp, symbol, side, minPf), entryT, minPf, processedDdtH(this.policy, tp));
  }

  private admit(tp: ProcessedReplayContext, symbol: string, side: 1 | -1, entryT: number, minPf: number, allowExec: boolean) {
    const identity = this.identity(tp, symbol, side, minPf);
    const maxDdtH = processedDdtH(this.policy, tp);
    const decision = processedAdmission(this.decision(identity, entryT, minPf, maxDdtH), allowExec);
    const rows = this.rows(identity, true)!;
    if (rows.lastEntryT === entryT) throw new Error("duplicate processed entry");
    rows.lastEntryT = entryT;
    this.clock = entryT;
    return { identity, decision, rows, maxDdtH };
  }

  enter(tp: ProcessedReplayContext, symbol: string, side: 1 | -1, entryT: number, minPf: number,
    allowExec = true): ProcessedOpen {
    const { identity, decision, rows, maxDdtH } = this.admit(tp, symbol, side, entryT, minPf, allowExec);
    const opened: ProcessedOpen = { identity, entryId: String(entryT), entryT,
      policy: { ...this.policy, minPf, maxDdtH }, ...decision, slices: [], settledUnitReturn: 0 };
    this.held.set(opened, { rows, entryT, stage: decision.stage });
    return opened;
  }

  /** No checkpoint is emitted in summary mode, so the walker need not retain full per-entry metadata. */
  enterCompact(tp: ProcessedReplayContext, symbol: string, side: 1 | -1, entryT: number, minPf: number,
    allowExec = true): ProcessedSummaryOpen {
    const { decision, rows } = this.admit(tp, symbol, side, entryT, minPf, allowExec);
    const opened: ProcessedSummaryOpen = { ...decision };
    this.held.set(opened, { rows, entryT, stage: decision.stage });
    return opened;
  }

  settle(open: ProcessedSummaryOpen, exitT: number, unitReturn: number | null): void {
    const own = this.held.get(open);
    if (!own) throw new Error("processed close has no matching open entry");
    if (!Number.isFinite(exitT) || exitT < own.entryT || exitT < this.clock)
      throw new TypeError("invalid processed close");
    this.clock = exitT;
    const value = unitReturn !== null && Number.isFinite(unitReturn) ? unitReturn : null;
    if (!Object.is(exitT, this.closeRowsT)) { this.closeRows.clear(); this.closeRowsT = exitT; }
    const key = Object.is(value, -0) ? NEGATIVE_ZERO : value;
    let row = this.closeRows.get(key);
    if (!row) {
      row = { exitT, unitReturn: value };
      if (this.closeRows.size < SAME_TIME_CLOSE_CACHE_LIMIT) this.closeRows.set(key, row);
    }
    appendProcessedHistory(own.rows.postBase, row, this.capacity, (this.policy.autoPf?.recalcEvery ?? 1) > 1);
    if (own.stage !== "postBase") {
      own.rows.validated ??= [];
      appendProcessedHistory(own.rows.validated, row, this.capacity, (this.policy.autoPf?.recalcEvery ?? 1) > 1);
    }
    if (this.policy.execN !== undefined && (own.stage === "active" || own.stage === "real")) {
      own.rows.real ??= [];
      appendProcessedHistory(own.rows.real, row, this.capacity, (this.policy.autoPf?.recalcEvery ?? 1) > 1);
    }
    this.held.delete(open);
  }

  *reportGen(at: number, contexts: Iterable<CoverageContext>,
    detail: "full" | "summary" = "full"): Generator<number, ProcessedReplaySummary | ProcessedReplayReport> {
    if (detail !== "summary") throw new Error("summary-only replay has no modeled checkpoint");
    const validation = coverage(), real = coverage(), cap = this.capacity;
    const base = coverage().passingWindows;
    const exec = this.policy.execN !== undefined ? coverage() : undefined;
    let scanned = 0, lastYield = performance.now();
    for (const { identity, minPf, maxDdtH, baseValid, baseAt, tp, symbol, side } of contexts) {
      if (at < this.clock) throw new RangeError("invalid processed-set policy or decision time");
      assertProcessedSetIdentity(identity);
      const p = { ...this.policy, minPf, maxDdtH }, mainN = processedGateSize(p, "validation"), realN = processedGateSize(p, "real");
      const rows = this.rows(identity, false), main = rows?.postBase ?? this.empty, later = rows?.validated ?? this.empty;
      const check = baseAt && tp && symbol !== undefined && side !== undefined
        ? baseAt(at, tp, symbol, side) : undefined;
      const passesBase = baseValid !== false && (!baseAt || qualifiesProcessedBase(p, check, maxDdtH));
      if (baseAt && requiresProcessedBaseCheck(p)) recordBaseWindow(base, passesBase, p.baseBlock, check);
      const mainVerdict = passesBase ? processedGateVerdict(main, cap, p, "validation", at) : null;
      if (!mainVerdict) countBlockedParent(validation);
      else count(validation, mainVerdict, mainN, () => processedWindowEconomics(main, mainN, at, !!p.blocks?.validation));
      const realVerdict = mainVerdict?.state === "qualified" ? processedGateVerdict(later, cap, p, "real", at, mainVerdict) : null;
      if (realVerdict) count(real, realVerdict, realN, () => processedWindowEconomics(later, realN, at, !!p.blocks?.real));
      else countBlockedParent(real);
      if (exec) {
        const n = processedGateSize(p, "exec"), history = rows?.real ?? this.empty;
        if (mainVerdict && realVerdict?.state === "qualified") {
          count(exec, processedGateVerdict(history, cap, p, "exec", at, mainVerdict),
            n, () => processedWindowEconomics(history, n, at, !!p.blocks?.exec));
        } else countBlockedParent(exec);
      }
      if (++scanned % 64 === 0 && performance.now() - lastYield >= 8) { yield -15; lastYield = performance.now(); }
    }
    finishCoverage(validation);
    finishCoverage(real);
    if (exec) finishCoverage(exec);
    return { basis: "model", at, coverageScope: "visible-config-symbol-direction",
      seededFromCandidates: false, ...(base.evaluated && { base: { passingWindows: base } }), validation, real, ...(exec && { exec }) };
  }
}

type ReplayLedger = ProcessedReplay | ProcessedSummaryReplay;
const missingBaseAt = (_at: number): undefined => undefined;
export type ReplayContext = { tp: ProcessedReplayContext; symbol: string; side: 1 | -1; minPf: number;
  baseEligible?: boolean; baseAt?: ProcessedBaseAt };
export type ReplayEntry = ProcessedSummaryOpen & { lanes: Array<{ index: number; open: ProcessedOpen | ProcessedSummaryOpen }> };

export function combineBaseCoverage(lanes: readonly { base?: ProcessedReplaySummary["base"] }[]) {
  const result = coverage().passingWindows;
  for (const { base } of lanes) {
    if (!base) continue;
    for (const key of ["evaluated", "passed", "closes", "gp", "gl"] as const) result[key] += base.passingWindows[key];
    mergeValidatedSetPf(result.setPf!, base.passingWindows.setPf!);
  }
  return result.evaluated ? { passingWindows: result } : undefined;
}

export function combineCoverage(rows: readonly ProcessedReplayCoverage[]): ProcessedReplayCoverage {
  const result = coverage(), passing = result.passingWindows;
  for (const row of rows) {
    for (const key of ["contexts", "full", "qualified", "insufficient", "unknown", "failed"] as const)
      result[key] += row[key];
    if (row.parentBlocked) result.parentBlocked = (result.parentBlocked ?? 0) + row.parentBlocked;
    if (row.oppositeSourceUnavailable)
      result.oppositeSourceUnavailable = (result.oppositeSourceUnavailable ?? 0) + row.oppositeSourceUnavailable;
    for (const key of ["evaluated", "passed", "closes", "gp", "gl"] as const) passing[key] += row.passingWindows[key];
    mergeValidatedSetPf(passing.setPf!, row.passingWindows.setPf!);
  }
  finishCoverage(result);
  return result;
}

/**
 * Named Last-N lanes each advance their own predecessor sets. A physical candidate
 * can satisfy several lanes but is admitted to the account at most once.
 */
export class ProcessedLaneReplay {
  readonly checksBase: boolean;
  private readonly ledgers: Array<{ id: string; ledger: ReplayLedger }>;
  private readonly policy: ProcessedReplayPolicy;
  private readonly forwardFrom?: number;

  constructor(policy: ProcessedReplayPolicy, cost: number, forwardFrom?: number) {
    this.policy = policy;
    this.forwardFrom = forwardFrom;
    this.ledgers = processedLanes(policy).map(({ id, policy: p }) => ({
      id, ledger: policy.reportDetail === "summary"
        ? new ProcessedSummaryReplay({ ...p, reportDetail: "summary" }, cost, id)
        : new ProcessedReplay(p, cost, id, forwardFrom),
    }));
    this.checksBase = this.ledgers.some(x => requiresProcessedBaseCheck(x.ledger.policy));
  }

  private eligible(tp: ProcessedReplayContext, base?: ProcessedBaseCheck) {
    return this.ledgers.flatMap(({ ledger }, index) => {
      return qualifiesProcessedBase(ledger.policy, base, processedDdtH(ledger.policy, tp)) ? [{ ledger, index }] : [];
    });
  }

  preview(tp: ProcessedReplayContext, symbol: string, side: 1 | -1, at: number, minPf: number,
    base?: ProcessedBaseCheck): ProcessedStageDecision | null {
    const ledgers = this.ledgers;
    if (ledgers.length === 1 && !this.checksBase)
      return ledgers[0].ledger.preview(tp, symbol, side, at, minPf);
    const eligible = this.eligible(tp, base);
    return eligible.length ? furthestProcessedDecision(eligible.map(({ ledger }) =>
      ledger.preview(tp, symbol, side, at, minPf))) : null;
  }

  enter(tp: ProcessedReplayContext, symbol: string, side: 1 | -1, at: number, minPf: number, base?: ProcessedBaseCheck,
    allowExec = true):
    ProcessedOpen | ProcessedSummaryOpen | ReplayEntry {
    const enter = (ledger: ReplayLedger) => ledger instanceof ProcessedSummaryReplay
      ? ledger.enterCompact(tp, symbol, side, at, minPf, allowExec) : ledger.enter(tp, symbol, side, at, minPf, allowExec);
    const ledgers = this.ledgers;
    if (ledgers.length === 1 && !this.checksBase) return enter(ledgers[0].ledger);
    const lanes = this.eligible(tp, base).map(({ ledger, index }) => ({ index, open: enter(ledger) }));
    if (!lanes.length) throw new Error("no Base-qualified processed lane");
    const { stage, validation, real, exec, execDeferred } = furthestProcessedDecision(lanes.map(l => l.open));
    return { stage, validation, real, ...(exec !== undefined && { exec }), ...(execDeferred && { execDeferred }), lanes };
  }

  settle(entry: ProcessedOpen | ProcessedSummaryOpen | ReplayEntry, at: number, r: number | null): void {
    const entries = "lanes" in entry ? entry.lanes : [{ index: 0, open: entry }];
    for (const { index, open } of entries) {
      const book = this.ledgers[index].ledger;
      if (book instanceof ProcessedSummaryReplay) book.settle(open, at, r);
      else if ("identity" in open) book.settle(open, at, r);
      else throw new Error("processed open does not belong to its ledger");
    }
  }

  activeLaneIds(entry: ProcessedOpen | ProcessedSummaryOpen | ReplayEntry): string[] | undefined {
    if (!this.policy.lanes || entry.stage !== "active") return undefined;
    if (!("lanes" in entry)) return [this.ledgers[0].id];
    return entry.lanes.filter(({ open }) => open.stage === "active")
      .map(({ index }) => this.ledgers[index].id);
  }

  *reportGen(at: number, contexts: () => Iterable<ReplayContext>,
    detail: "full" | "summary" = this.policy.reportDetail ?? "full"): Generator<number, ProcessedReplaySummary | ProcessedReplayReport> {
    const reports: Array<ProcessedReplaySummary | ProcessedReplayReport> = [];
    for (const { ledger } of this.ledgers) {
      const checksBase = requiresProcessedBaseCheck(ledger.policy);
      reports.push(yield* ledger.reportGen(at, (function* () {
        for (const { tp, symbol, side, minPf, baseAt, baseEligible } of contexts())
          yield { identity: ledger.identity(tp, symbol, side, minPf), minPf, maxDdtH: processedDdtH(ledger.policy, tp),
            ...(baseEligible === false && { baseValid: false }),
            ...(checksBase && { baseValid: baseEligible !== false && !!baseAt, baseAt: baseAt ?? missingBaseAt,
              tp, symbol, side }) };
      })(), detail));
    }
    if (!this.policy.lanes) return reports[0];
    const lanes = reports.map(({ base, validation, real, exec }, i) => ({
      id: this.ledgers[i].id, policy: this.ledgers[i].ledger.policy, base, validation, real, ...(exec && { exec }),
    }));
    const base = combineBaseCoverage(lanes);
    const exec = lanes.flatMap(l => l.exec ? [l.exec] : []);
    const result: ProcessedReplaySummary = { basis: "model", at, coverageScope: "visible-config-symbol-direction-window-path",
      seededFromCandidates: false, ...(base && { base }), validation: combineCoverage(lanes.map(l => l.validation)),
      real: combineCoverage(lanes.map(l => l.real)), ...(exec.length && { exec: combineCoverage(exec) }), lanes };
    if (detail === "summary") return result;
    const full = reports as ProcessedReplayReport[];
    const clock = full.reduce((latest, r) => Math.max(latest, r.snapshot.clock), -1);
    return { ...result, ...(this.forwardFrom !== undefined && { forwardStageFromT: this.forwardFrom }),
      sets: full.flatMap(r => r.sets), contextChecks: full.flatMap(r => r.contextChecks), snapshot: {
      version: 3, basis: "model", clock, capacity: full.reduce((max, r) => Math.max(max, r.snapshot.capacity), 0),
      sets: full.flatMap(r => r.snapshot.sets), open: full.flatMap(r => r.snapshot.open),
      seenAtClock: full.flatMap(r => r.snapshot.clock === clock ? r.snapshot.seenAtClock : []),
    } };
  }
}
