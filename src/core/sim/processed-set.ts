import {blockPrefix,blockRequired,blockPolicyKey,checkBlockPolicy,evaluateBlocks,blockWindow,type BlockPrefix,type BlockPolicy} from "../../../shared/cts-lastn/blocks.ts";
import { profitFactor } from "../metrics/stats.ts";
import { negativeLastN, negativeLastNDecision, type NegativeLastN } from "../negative-last-n.ts";

/** A processed set remains tied to the complete Base configuration and its economic policy. */
export interface ProcessedSetIdentity {
  baseConfigId: string;
  symbol: string;
  side: 1 | -1;
  kind: string;
  lane: string;
  economicRevision: string;
}

export type ProcessedStage = "postBase" | "validated" | "real" | "active";
type LegacyStage = Exclude<ProcessedStage, "real">;
export type ProcessedGate = "validation" | "real" | "exec";
export interface ProcessedAutoPf {
  mode: "independent" | "main";
  samples?: number;
  /** Refit the older calibration on this Set's completed parent clock. */
  recalcEvery?: number;
  maxIncrease?: number;
  ratio: number;
}
export const PROCESSED_AUTO_PF_SAMPLES = 24;
export const MAX_AUTO_PF_SAMPLES = 60;
export const trainingSamples = (auto?: ProcessedAutoPf) => auto ? auto.samples ?? PROCESSED_AUTO_PF_SAMPLES : 0;
const MAX_AUTO_PF_INCREASE = 0.5;
export const MAX_RECALC = 500;
export const calibrationCapacity = (auto?: ProcessedAutoPf) => trainingSamples(auto) + (auto?.recalcEvery ?? 1) - 1;
export function checkStageIncrease(percent?: number) {
  if (percent !== undefined && (!Number.isInteger(percent) || percent < 0 || percent > 100 || percent % 5))
    throw new RangeError("Stage PF increase must be 0–100% in steps of five");
}
/** CTS-K-N increases only the premium above neutral, rounded at each transition.
 * Exec is the last economic stage. Short 20 checks that same floor again. */
export function stageFloor(base: number, depth: number, percent = 0): number {
  if (!percent) return base;
  let floor = base;
  for (let i = 0; i < Math.min(3, depth); i++)
    floor = Math.max(floor, Math.min(10, Math.round((1 + (floor - 1) * (1 + percent / 100) + Number.EPSILON) * 1e4) / 1e4));
  return floor;
}
const depthOf = (gate: ProcessedGate) => gate === "validation" ? 1 : gate === "real" ? 2 : 3;
export type ProcessedBasis = "model" | "paper" | "venue";
export type ProcessedVerdict = {
  state: "insufficient" | "unknown" | "failed" | "qualified";
  n: number;
  pf: number | null;
  blockedBy?: "negative-filter" | "signed-block" | "drawdown-time";
  unavailable?: "opposite-main-source";
  blockPolicyKey?: string;
  autoPf?: { floor: number; source: "own" | "fallback" | "main" };
};
export interface ProcessedPolicy {
  stageIncreasePct?: number;
  blocks?: Partial<Record<ProcessedGate, BlockPolicy>>;
  validationN: number;
  realN: number;
  /** When configured, active/Exec can only use settled orders in the separate Real set. */
  execN?: number;
  autoPf?: ProcessedAutoPf;
  minPf: number;
  /** Absolute maximum recovery time on this exact settled window, in hours. */
  maxDdtH?: number;
  negativeFilter?: NegativeLastN;
}
/** In four-stage progression these Main trigger windows require an independently priced opposite fill. */
export function requiresOppositeMainSource(policy: Omit<ProcessedPolicy, "minPf">): boolean {
  return policy.execN !== undefined && isOppositeMainWindow(policy.blocks?.validation);
}
export function isOppositeMainWindow(block: BlockPolicy | undefined): boolean {
  return !!block &&
    ((block.short > 0 && block.shortPolarity === "negative") ||
     (block.minimal > 0 && block.minimalPolarity === "negative"));
}
interface StageOrderRef {
  /** Unique within this stage Set. The Set owns the config, symbol, side and full lane policy. */
  orderId: string;
  parentOrderId: string;
}
interface Close {
  sequence?: number;
  entryId: string;
  sliceId: string;
  entryT: number;
  exitT: number;
  /** Complete parent net unit return, summed from its own settled contributions. */
  unitReturn: number | null;
  /** Absent in legacy checkpoints written before stage-specific ownership. */
  order?: StageOrderRef;
}
/** The fields needed for a chronological, bounded Last-N calculation. */
export type ProcessedHistoryRow = Pick<Close, "exitT" | "unitReturn" | "sequence">;

export function processedHistoryEnd(history: readonly ProcessedHistoryRow[], beforeT?: number): number {
  let end = history.length;
  if (beforeT !== undefined) {
    let start = 0;
    while (start < end) {
      const mid = (start + end) >>> 1;
      if (history[mid].exitT < beforeT) start = mid + 1; else end = mid;
    }
  }
  return end;
}

/** Retain a full strictly prior window in addition to the current same-time batch. */
export function appendProcessedHistory<T extends ProcessedHistoryRow>(history: T[], row: T, capacity: number, countCloses = false): void {
  // A bounded ring cannot use its length as a lifetime sample count. Shared market
  // rows may have a different ordinal at every stage, so never mutate the input.
  history.push(countCloses ? { ...row, sequence: (history.at(-1)?.sequence ?? history.length) + 1 } : row);
  let currentStart = processedHistoryEnd(history, row.exitT);
  if (currentStart > capacity) {
    const remove = currentStart - capacity;
    history.splice(0, remove);
    currentStart -= remove;
  }
  const currentCount = history.length - currentStart;
  if (currentCount > capacity) history.splice(currentStart, currentCount - capacity);
}

export function processedWindowEconomics(
  history: readonly ProcessedHistoryRow[], n: number, at: number, signed = false,
) {
  const end = processedHistoryEnd(history, at);
  if (end < n) return null;
  if (signed) {
    const prefix = blockPrefix(history.slice(end - n, end).reverse().map(close => close.unitReturn), n);
    const { state, gp, gl } = blockWindow(prefix, 0, n, 1);
    return state === "unknown" ? null : { gp, gl };
  }
  let gp = 0, gl = 0;
  for (let i = end - n; i < end; i++) {
    const r = history[i].unitReturn;
    if (r === null || !Number.isFinite(r)) return null;
    if (r > 0) gp += r; else gl -= r;
  }
  return Number.isFinite(gp) && Number.isFinite(gl) ? { gp, gl } : null;
}
interface SetRows {
  identity: ProcessedSetIdentity;
  postBase: Close[];
  validated: Close[];
  real?: Close[];
  active: Close[];
  counts: Record<LegacyStage, StageCounts> & { real?: StageCounts };
  evaluations: { validation: VerdictCounts; real: VerdictCounts; exec?: VerdictCounts };
  execDeferred?: number;
}
interface StageCounts {
  openedOrders: number;
  closedOrders: number;
  settledSlices: number;
  grossProfit: number;
  grossLoss: number;
  unknownReturns: number;
  aggregateUnknown: boolean;
}
type VerdictCounts = Record<ProcessedVerdict["state"], number>;
export interface ProcessedSetSummary {
  identity: ProcessedSetIdentity;
  basis: ProcessedBasis;
  stages: Record<LegacyStage, StageSummary> & { real?: StageSummary };
  /** Present when this set has warmup entries and its full totals cannot score the forward interval. */
  forwardStages?: ProcessedSetSummary["stages"];
  evaluations: SetRows["evaluations"];
  execDeferred?: number;
  lineage?: Array<{ stage: ProcessedStage; setId: string; parentSetId: string }>;
}
type StageSummary = StageCounts & { heldOrders: number; returnPf: number | null };
function stageSummary(counts: StageCounts): StageSummary {
  const pf = counts.closedOrders && !counts.unknownReturns && !counts.aggregateUnknown
    ? profitFactor(counts.grossProfit, counts.grossLoss) : null;
  return { ...counts, heldOrders: counts.openedOrders - counts.closedOrders,
    returnPf: pf !== null && Number.isFinite(pf) ? pf : null };
}

function recordStageSettlement(stats: StageCounts, unitReturn: number | null, final: boolean): void {
  stats.settledSlices++;
  if (!final) return;
  stats.closedOrders++;
  if (unitReturn === null) stats.unknownReturns++;
  else if (unitReturn > 0) stats.grossProfit += unitReturn;
  else stats.grossLoss -= unitReturn;
  if (!Number.isFinite(stats.grossProfit) || !Number.isFinite(stats.grossLoss)) {
    stats.aggregateUnknown = true;
    stats.grossProfit = Number.isFinite(stats.grossProfit) ? stats.grossProfit : 0;
    stats.grossLoss = Number.isFinite(stats.grossLoss) ? stats.grossLoss : 0;
  }
}

export interface ProcessedOpen {
  identity: ProcessedSetIdentity;
  entryId: string;
  entryT: number;
  /** Admission policy frozen at entry, so restored decisions can be checked against the actual windows and floor. */
  policy: ProcessedPolicy;
  validation: ProcessedVerdict;
  real: ProcessedVerdict | null;
  exec?: ProcessedVerdict | null;
  stage: ProcessedStage;
  /** The Exec gate passed. Portfolio admission left this order in the Real simulation. */
  execDeferred?: true;
  /** One receipt per opened stage, ordered from the first Base-derived Set toward execution. */
  orderPath?: StageOrderRef[];
  /** Already settled slices for this still-open order, preventing repeated cumulative updates. */
  slices: string[];
  /** Sum of settled net contributions on the original parent notional. Null retains any unknown slice. */
  settledUnitReturn: number | null;
}
export type ProcessedStageDecision = Pick<ProcessedOpen, "stage" | "validation" | "real" | "exec" | "execDeferred"> & { finalShort20?: ProcessedVerdict };
export interface ProcessedSetSnapshot {
  version: 3;
  basis: ProcessedBasis;
  capacity: number;
  clock: number;
  sets: SetRows[];
  open: ProcessedOpen[];
  seenAtClock: string[];
}

const legacyStages = ["postBase", "validated", "active"] as const;
const execStages = ["postBase", "validated", "real", "active"] as const;
const stagesFor = (exec: boolean): readonly ProcessedStage[] => exec ? execStages : legacyStages;
const stageOrderId = (stage: ProcessedStage, entryId: string, entryT: number) => JSON.stringify([stage, entryT, entryId]);
function stageOrderRef(entryId: string, entryT: number, index: number): StageOrderRef {
  const stage = execStages[index];
  return { orderId: stageOrderId(stage, entryId, entryT),
    parentOrderId: index ? stageOrderId(execStages[index - 1], entryId, entryT) : entryId };
}
const sameStageOrder = (actual: StageOrderRef | undefined, expected: StageOrderRef) =>
  actual?.orderId === expected.orderId && actual.parentOrderId === expected.parentOrderId;
const stageSetId = (stage: ProcessedStage | "base", identity: string) => JSON.stringify([stage, identity]);
const counts = (): StageCounts => ({ openedOrders: 0, closedOrders: 0, settledSlices: 0,
  grossProfit: 0, grossLoss: 0, unknownReturns: 0, aggregateUnknown: false });
const verdictCounts = (): VerdictCounts => ({ insufficient: 0, unknown: 0, failed: 0, qualified: 0 });
// Most modeled contexts remain cold in later stages. Immutable empty state is shared until the first write.
const EMPTY_HISTORY = Object.freeze([]) as unknown as Close[];
const EMPTY_COUNTS = Object.freeze(counts()) as StageCounts;
const EMPTY_VERDICTS = Object.freeze(verdictCounts()) as VerdictCounts;
const zeroCounts = (c: StageCounts) => c.openedOrders === 0 && c.closedOrders === 0 && c.settledSlices === 0 &&
  c.grossProfit === 0 && c.grossLoss === 0 && c.unknownReturns === 0 && !c.aggregateUnknown;
const zeroVerdicts = (v: VerdictCounts) => v.insufficient === 0 && v.unknown === 0 && v.failed === 0 && v.qualified === 0;
const nonempty = (s: unknown): s is string => typeof s === "string" && s.trim().length > 0;
function identityValid(i: ProcessedSetIdentity): boolean {
  return !!i && nonempty(i.baseConfigId) && nonempty(i.symbol) && (i.side === 1 || i.side === -1) &&
    nonempty(i.kind) && nonempty(i.lane) && nonempty(i.economicRevision);
}
/** JSON encoding avoids collisions when config or lane IDs themselves contain separators. */
export function assertProcessedSetIdentity(i: ProcessedSetIdentity): void {
  if (!identityValid(i)) throw new TypeError("invalid processed-set identity");
}
export function processedSetKey(i: ProcessedSetIdentity): string {
  assertProcessedSetIdentity(i);
  return JSON.stringify([i.baseConfigId, i.symbol, i.side, i.kind, i.lane, i.economicRevision]);
}
const entryKey = (i: ProcessedSetIdentity, id: string, entryT: number) =>
  JSON.stringify([processedSetKey(i), id, entryT]);
export function checkProcessedAutoPf(p: ProcessedAutoPf): void {
  if (!p || !["independent", "main"].includes(p.mode) ||
    (p.recalcEvery !== undefined && (!Number.isSafeInteger(p.recalcEvery) || p.recalcEvery < 1 || p.recalcEvery > MAX_RECALC)) ||
    (p.maxIncrease !== undefined && (!Number.isFinite(p.maxIncrease) || p.maxIncrease < 0 || p.maxIncrease > MAX_AUTO_PF_INCREASE)) ||
    (p.samples !== undefined && (!Number.isSafeInteger(p.samples) || p.samples < 10 ||
      p.samples > MAX_AUTO_PF_SAMPLES || p.samples % 2 !== 0)) ||
    !Number.isSafeInteger(p.ratio) || p.ratio < 1 || p.ratio > 10)
    throw new RangeError("invalid processed Auto PF policy");
}

export function processedPolicyCapacity(p: Omit<ProcessedPolicy, "minPf">): number {
  return Math.max(p.validationN, p.realN, p.execN ?? 0,
    ...Object.values(p.blocks ?? {}).map(blockRequired), ...negativeLastN(p.negativeFilter)?.windows ?? []) +
    calibrationCapacity(p.autoPf);
}

function validPolicy(p: ProcessedPolicy | undefined, capacity: number): p is ProcessedPolicy {
  if (!p || ![p.validationN, p.realN, p.execN ?? 1].every(n => Number.isSafeInteger(n) && n >= 1) ||
    !Number.isFinite(p.minPf) || p.minPf < 1 ||
    (p.maxDdtH !== undefined && (!Number.isFinite(p.maxDdtH) || p.maxDdtH <= 0))) return false;
  try {
    checkStageIncrease(p.stageIncreasePct);
    if (p.autoPf !== undefined) checkProcessedAutoPf(p.autoPf);
    for (const [stage, block] of Object.entries(p.blocks ?? {})) {
      if (!(stage === "validation" || stage === "real" || (stage === "exec" && p.execN !== undefined))) return false;
      checkBlockPolicy(block);
    }
    return processedPolicyCapacity(p) <= capacity;
  } catch { return false; }
}
function validVerdict(v: ProcessedVerdict | null | undefined, n: number, minPf: number, negative?: NegativeLastN, blocks?: BlockPolicy, maxDdtH?: number): v is ProcessedVerdict {
  if(blocks)n=blockRequired(blocks);
  if((v?.blockPolicyKey??null)!==(blocks?blockPolicyKey(blocks):null))return false;
  if (!v || !Number.isSafeInteger(v.n) || v.n < 0 || v.n > n) return false;
  if (v.blockedBy && (v.state !== "failed" || !{
    "signed-block": blocks, "negative-filter": negative, "drawdown-time": maxDdtH,
  }[v.blockedBy])) return false;
  if (v.state === "insufficient") return v.n < n && v.pf === null;
  if (v.state === "unknown") return v.n > 0 && v.pf === null;
  if (v.state === "failed") return v.n === n && typeof v.pf === "number" && Number.isFinite(v.pf) && v.pf >= 0 && (v.pf <= 1 || v.pf < minPf || Boolean(v.blockedBy));
  if (v.state === "qualified") return v.n === n && typeof v.pf === "number" && Number.isFinite(v.pf) && v.pf > 1 && v.pf >= minPf;
  return false;
}

/** Use the curve of settled returns and age any unresolved drawdown to the decision clock. */
function exceedsDrawdownTime(history: readonly ProcessedHistoryRow[], end: number, n: number, at: number | undefined, hours?: number) {
  if (hours === undefined) return false;
  const start = end - n, limit = hours * 3_600_000;
  let equity = 0, peak = 0, peakT = history[start].exitT;
  for (let i = start; i < end; i++) {
    const { exitT, unitReturn } = history[i];
    const under = equity < peak;
    equity += unitReturn!;
    if (equity >= peak) {
      if (under && exitT - peakT > limit) return true;
      peak = equity;
      peakT = exitT;
    }
  }
  return equity < peak && (at ?? history[end - 1].exitT) - peakT > limit;
}

/** The same owned-stage gate is used by full checkpoints and summary-only replays. */
export function processedWindowVerdict(history: readonly ProcessedHistoryRow[], capacity: number,
  n: number, minPf: number, beforeT?: number, negative?: NegativeLastN, blocks?: BlockPolicy,
  indexed?: { end: number; prefix: BlockPrefix; key: string }, maxDdtH?: number): ProcessedVerdict {
  if (blocks) { if (!indexed) checkBlockPolicy(blocks); n = blockRequired(blocks); }
  const filter = negativeLastN(negative);
  if (filter?.windows.some(w => w > capacity)) throw new RangeError("negative window exceeds capacity");
  if (!Number.isSafeInteger(n) || n < 1 || n > capacity || !Number.isFinite(minPf) || minPf < 1 ||
    (beforeT !== undefined && (!Number.isFinite(beforeT) || beforeT < 0)))
    throw new RangeError("invalid processed-set policy or decision time");
  const end = indexed?.end ?? processedHistoryEnd(history, beforeT);
  const recentLoss = () => negativeLastNDecision(history.slice(Math.max(0,end-Math.max(0,...filter?.windows ?? [])),end)
    .reverse().map(x=>x.unitReturn), filter);
  if (blocks) {
    const length = Math.min(end, n);
    if (length === 0) return { state: "insufficient", n: 0, pf: null,
      blockPolicyKey: indexed?.key ?? blockPolicyKey(blocks) };
    const prefix = indexed ? { ...indexed.prefix, n: length }
      : blockPrefix(history.slice(end - length, end).reverse().map(close => close.unitReturn), n);
    const result = evaluateBlocks(prefix,blocks,minPf,true,indexed?.key);
    const decision = { n:result.count, blockPolicyKey:result.key };
    if (result.state === "unknown" || result.state === "insufficient") return {...decision,state:result.state,pf:null};
    const aggregate = blockWindow(prefix,0,n,minPf);
    const pf = profitFactor(aggregate.gp,aggregate.gl);
    if (!Number.isFinite(pf)) return {...decision,state:"unknown",pf:null};
    if (result.state === "failed" || aggregate.state !== "qualified" || pf <= 1 || pf < minPf)
      return {...decision,state:"failed",pf,blockedBy:"signed-block"};
    if (filter) {
      const loss = recentLoss();
      if (loss.state === "unknown" || loss.state === "insufficient") return {...decision,state:"unknown",pf:null};
      if (!loss.pass) return {...decision,state:"failed",pf,blockedBy:"negative-filter"};
    }
    return exceedsDrawdownTime(history, end, n, beforeT, maxDdtH)
      ? {...decision,state:"failed",pf,blockedBy:"drawdown-time"} : {...decision,state:"qualified",pf};
  }
  // Coverage scans visit millions of empty or short contexts. Read the existing bounded window directly
  // instead of allocating a sliced array for every verdict, including contexts without a set.
  const start = Math.max(0, end - n), length = end - start;
  for (let i = start; i < end; i++)
    if (history[i].unitReturn === null || !Number.isFinite(history[i].unitReturn))
      return { state: "unknown", n: length, pf: null };
  if (length < n) return { state: "insufficient", n: length, pf: null };
  let gp = 0, gl = 0;
  for (let i = start; i < end; i++) {
    const r = history[i].unitReturn!;
    if (r > 0) gp += r; else gl -= r;
  }
  if (!Number.isFinite(gp) || !Number.isFinite(gl)) return { state: "unknown", n: length, pf: null };
  const pf = profitFactor(gp, gl);
  if (!Number.isFinite(pf)) return { state: "unknown", n: length, pf: null };
  if (filter) {
    const loss = recentLoss();
    if (loss.state === "unknown" || loss.state === "insufficient") return {state:"unknown", n:length,pf:null};
    if (!loss.pass) return {state:"failed",n:length,pf,blockedBy:"negative-filter"};
  }
  if (!(gp > gl && pf > 1 && pf >= minPf)) return { state: "failed", n: length, pf };
  return exceedsDrawdownTime(history, end, n, beforeT, maxDdtH)
    ? { state: "failed", n: length, pf, blockedBy: "drawdown-time" } : { state: "qualified", n: length, pf };
}

/** Base-only Micro discovery may admit a PF below neutral. This receipt never qualifies a Main/Real/Exec window. */
export function processedBaseWindowPass(history: readonly ProcessedHistoryRow[], capacity: number, n: number,
  minPf: number, beforeT: number, auto?: ProcessedAutoPf, maxDdtH?: number): boolean {
  if (!Number.isSafeInteger(capacity) || capacity < 1 || !Number.isSafeInteger(n) || n < 1 || n > capacity ||
    !Number.isFinite(minPf) || minPf < 0.5 || !Number.isFinite(beforeT)) return false;
  const end = processedHistoryEnd(history, beforeT);
  if (end < n) return false;
  const floor = auto ? autoFloor(history, n, end, minPf, auto).floor : minPf;
  const start = end - n;
  let gp = 0, gl = 0;
  for (let i = start; i < end; i++) {
    const r = history[i].unitReturn;
    if (r === null || !Number.isFinite(r)) return false;
    if (r > 0) gp += r; else gl -= r;
  }
  const pf = profitFactor(gp, gl);
  if (!Number.isFinite(gp) || !Number.isFinite(gl) || !Number.isFinite(pf) || pf < floor) return false;
  // A drawdown/time limit remains meaningful during discovery and is still enforced for losing windows.
  return !exceedsDrawdownTime(history, end, n, beforeT, maxDdtH);
}

export const processedGateSize = (p: ProcessedPolicy, gate: ProcessedGate): number => {
  const block = p.blocks?.[gate];
  return block ? blockRequired(block) : (gate === "validation" ? p.validationN : gate === "real" ? p.realN : p.execN!);
};

/** Fit on two older disjoint halves. No winning or losing row in the decision window trains its own floor. */
function autoFloor(history: readonly ProcessedHistoryRow[], offset: number, historyEnd: number, minPf: number,
  auto: ProcessedAutoPf): NonNullable<ProcessedVerdict["autoPf"]> {
  const samples = trainingSamples(auto);
  const count = history[historyEnd - 1]?.sequence ?? historyEnd;
  const drift = Math.max(0, count - offset - samples) % (auto.recalcEvery ?? 1);
  const end = historyEnd - offset - drift;
  if (end < samples) return { floor: minPf, source: "fallback" };
  const half = samples / 2;
  const halfPf = (start: number) => {
    let gp = 0, gl = 0;
    for (let i = start; i < start + half; i++) {
      const r = history[i].unitReturn;
      if (r === null || !Number.isFinite(r)) return NaN;
      if (r > 0) gp += r; else gl -= r;
    }
    return gl > 0 ? gp / gl : NaN;
  };
  const earlier = halfPf(end - 2 * half), later = halfPf(end - half);
  if (!Number.isFinite(earlier) || !Number.isFinite(later)) return { floor: minPf, source: "fallback" };
  const pf = Math.min(earlier, later);
  const increase = Math.min(auto.maxIncrease ?? MAX_AUTO_PF_INCREASE, Math.max(0, pf - minPf) * (auto.ratio / 6));
  return { floor: minPf + increase, source: "own" };
}

export function processedGateVerdict(history: readonly ProcessedHistoryRow[], capacity: number,
  p: ProcessedPolicy, gate: ProcessedGate, at: number, main?: ProcessedVerdict): ProcessedVerdict {
  const n = processedGateSize(p, gate);
  const trainingOffset = Math.max(n, ...p.negativeFilter?.windows ?? []);
  const minimum = stageFloor(p.minPf, depthOf(gate), p.stageIncreasePct);
  const autoPf = p.autoPf && (p.autoPf.mode === "main" && gate !== "validation"
    ? { floor: Math.max(minimum, main?.autoPf?.floor ?? minimum), source: "main" as const }
    : autoFloor(history, trainingOffset, processedHistoryEnd(history, at), minimum, p.autoPf));
  const verdict = processedWindowVerdict(history, capacity, n, autoPf?.floor ?? minimum, at, p.negativeFilter, p.blocks?.[gate], undefined, p.maxDdtH);
  if (gate === "validation" && verdict.state === "qualified" && requiresOppositeMainSource(p)) {
    return { ...verdict, state: "unknown", pf: null, unavailable: "opposite-main-source", ...(autoPf && { autoPf }) };
  }
  return autoPf ? { ...verdict, autoPf } : verdict;
}

/**
 * Index the strictly prior history of one parent once per decision. The gate uses the
 * same chronological rows, PF tolerance and negative-filter scope as the single-window policy.
 */
export class ProcessedWindowIndex {
  readonly size: number;
  private prefix?: BlockPrefix;
  private readonly floors = new Map<number, NonNullable<ProcessedVerdict["autoPf"]>>();

  private readonly history: readonly ProcessedHistoryRow[];
  private readonly at: number;
  private readonly capacity: number;
  private readonly minPf: number;
  private readonly autoPf?: ProcessedAutoPf;
  private readonly negative?: NegativeLastN;
  private readonly maxDdtH?: number;
  private readonly ddt = new Map<number, boolean>();

  constructor(history: readonly ProcessedHistoryRow[], at: number, capacity: number, minPf: number,
    autoPf?: ProcessedAutoPf, negative?: NegativeLastN, maxDdtH?: number) {
    this.history = history;
    this.at = at;
    this.capacity = capacity;
    this.minPf = minPf;
    this.autoPf = autoPf;
    this.negative = negative;
    this.maxDdtH = maxDdtH;
    this.size = processedHistoryEnd(history, at);
  }

  private autoThreshold(n: number, sharedMain?: ProcessedVerdict): ProcessedVerdict["autoPf"] {
    if (!this.autoPf) return undefined;
    if (sharedMain && this.autoPf.mode === "main")
      return { floor: Math.max(this.minPf, sharedMain.autoPf?.floor ?? this.minPf), source: "main" };
    const offset = Math.max(n, ...this.negative?.windows ?? []);
    let floor = this.floors.get(offset);
    if (!floor) {
      floor = autoFloor(this.history, offset, this.size, this.minPf, this.autoPf);
      this.floors.set(offset, floor);
    }
    return floor;
  }

  private prefixView(): BlockPrefix {
    if (!this.prefix) {
      const length = Math.min(this.capacity, this.size);
      const sample = Array.from({ length }, (_, i) => this.history[this.size - i - 1].unitReturn);
      this.prefix = blockPrefix(sample, length);
    }
    return this.prefix;
  }

  evaluate(block: BlockPolicy, key: string, sharedMain?: ProcessedVerdict): ProcessedVerdict {
    const n = blockRequired(block);
    const auto = this.autoThreshold(n, sharedMain);
    let verdict = processedWindowVerdict(this.history, this.capacity, n, auto?.floor ?? this.minPf,
      this.at, this.negative, block, { end: this.size, prefix: this.prefixView(), key });
    if (verdict.state === "qualified" && !this.withinDrawdownTime(n))
      verdict = { ...verdict, state: "failed", blockedBy: "drawdown-time" };
    return auto ? { ...verdict, autoPf: auto } : verdict;
  }

  // Screen with the same prefix, then use the exact bounded scalar verdict near
  // cancellation and whenever a separate recent-loss policy needs its receipt.
  private readonly slices = new Map<string, ReturnType<typeof blockWindow>>();
  private window(offset: number, n: number) {
    const index = `${offset}:${n}`;
    let stats = this.slices.get(index);
    if (!stats) {
      stats = blockWindow(this.prefixView(), offset, n, this.minPf);
      this.slices.set(index, stats);
    }
    return stats;
  }

  economics(n: number) {
    const { state, gp, gl } = this.window(0, n);
    return state === "unknown" || state === "insufficient" ? null : { gp, gl };
  }

  private withinDrawdownTime(n: number) {
    if (this.maxDdtH === undefined) return true;
    let within = this.ddt.get(n);
    if (within === undefined) {
      within = !exceedsDrawdownTime(this.history, this.size, n, this.at, this.maxDdtH);
      this.ddt.set(n, within);
    }
    return within;
  }

  qualifies(block: BlockPolicy, key: string): boolean {
    const n = blockRequired(block);
    if (this.size < n) return false;
    if (this.negative) return this.evaluate(block, key).state === "qualified";
    const floor = this.autoThreshold(n)?.floor ?? this.minPf;
    let nearBoundary = false;
    const passes = (offset: number, length: number, negative: boolean) => {
      if (!length) return true;
      const { state, gp, gl } = this.window(offset, length);
      if (state === "unknown" || state === "insufficient") return false;
      const profit = negative ? gl : gp, loss = negative ? gp : gl;
      const delta = profit - loss * floor;
      if (Math.abs(delta) <= Number.EPSILON * (gp + gl) * (this.prefixView().n + 2)) {
        nearBoundary = true;
        return true;
      }
      return delta > 0;
    };
    if (!passes(block.minimal + block.short, block.long, false) ||
        !passes(block.minimal, block.short, block.shortPolarity === "negative") ||
        !passes(0, block.minimal, block.minimalPolarity === "negative") || !passes(0, n, false)) return false;
    if (nearBoundary) return this.evaluate(block, key).state === "qualified";
    const full = this.window(0, n);
    const pf = profitFactor(full.gp, full.gl);
    return Number.isFinite(pf) && pf > 1 && pf >= floor && this.withinDrawdownTime(n);
  }
}

/** Main sees only post-Base closes, Real sees Main closes, and Exec sees only this lane's Real closes. */
export function processedStageDecision(history: (stage: ProcessedStage) => readonly ProcessedHistoryRow[],
  capacity: number, policy: ProcessedPolicy, at: number): ProcessedStageDecision {
  const validation = processedGateVerdict(history("postBase"), capacity, policy, "validation", at);
  const real = validation.state === "qualified"
    ? processedGateVerdict(history("validated"), capacity, policy, "real", at, validation) : null;
  if (policy.execN === undefined) {
    const stage = validation.state !== "qualified" ? "postBase" : real?.state === "qualified" ? "active" : "validated";
    return { stage, validation, real };
  }
  const exec = real?.state === "qualified"
    ? processedGateVerdict(history("real"), capacity, policy, "exec", at, validation) : null;
  const stage = !real ? "postBase" : !exec ? "validated" : exec.state === "qualified" ? "active" : "real";
  return { stage, validation, real, exec };
}

export function processedAdmission(decision: ProcessedStageDecision, allowExec: boolean): ProcessedStageDecision {
  if (allowExec || decision.stage !== "active" || decision.exec?.state !== "qualified") return decision;
  return { ...decision, stage: "real", execDeferred: true };
}

function validGateReceipt(v: ProcessedVerdict | null | undefined, p: ProcessedPolicy, gate: ProcessedGate,
  main?: ProcessedVerdict): v is ProcessedVerdict {
  if (v?.unavailable !== undefined && (v.unavailable !== "opposite-main-source" || gate !== "validation" ||
    !requiresOppositeMainSource(p) || v.state !== "unknown" || v.n !== processedGateSize(p, gate))) return false;
  const minimum = stageFloor(p.minPf, depthOf(gate), p.stageIncreasePct);
  const floor = v?.autoPf?.floor ?? minimum;
  if (p.autoPf) {
    const a = v?.autoPf;
    if (!a || !Number.isFinite(a.floor) || a.floor < minimum || a.floor > minimum + (p.autoPf.maxIncrease ?? MAX_AUTO_PF_INCREASE)) return false;
    if (gate !== "validation" && p.autoPf.mode === "main") {
      if (a.source !== "main" || a.floor !== Math.max(minimum, main?.autoPf?.floor ?? minimum)) return false;
    } else if (a.source !== "own" && (a.source !== "fallback" || a.floor !== minimum)) return false;
  } else if (v?.autoPf !== undefined) return false;
  return validVerdict(v, processedGateSize(p, gate), floor, p.negativeFilter, p.blocks?.[gate], p.maxDdtH);
}

function validStageReceipt(item: ProcessedOpen, p: ProcessedPolicy): boolean {
  if (item.orderPath !== undefined &&
    (p.execN === undefined || !Array.isArray(item.orderPath) || item.orderPath.length !== execStages.indexOf(item.stage) + 1 ||
      !Array.from(item.orderPath).every((order, i) => sameStageOrder(order, stageOrderRef(item.entryId, item.entryT, i))))) return false;
  if (item.execDeferred !== undefined &&
    (item.execDeferred !== true || item.stage !== "real" || p.execN === undefined || item.exec?.state !== "qualified")) return false;
  if (!validGateReceipt(item.validation, p, "validation") ||
    (p.execN !== undefined ? item.exec === undefined : item.exec !== undefined)) return false;
  if (item.validation.state !== "qualified") return item.real === null && item.exec == null && item.stage === "postBase";
  if (!validGateReceipt(item.real, p, "real", item.validation)) return false;
  if (item.real.state !== "qualified") return item.exec == null && item.stage === "validated";
  if (p.execN === undefined) return item.stage === "active";
  return validGateReceipt(item.exec, p, "exec", item.validation) &&
    item.stage === (item.exec.state === "qualified" && !item.execDeferred ? "active" : "real");
}

/**
 * Causal, separate records for Base-processed, Validation-processed and Active orders. The caller may
 * add a post-Base entry only after its exact Base admission and normal processing controls have passed.
 * A later stage is admitted using only completed closes of its immediate predecessor. A cold or unknown
 * window is not a pass; it keeps collecting in the preceding stage until it has enough evidence.
 *
 * Events must arrive in chronological order. This object does not reconstruct fills, allocate funds,
 * prove Base admission, or submit exchange orders; its caller must provide those facts and a unique
 * slice ID for each verified close. Model, paper and venue records are kept in separate books.
 */
export class ProcessedSetBook {
  readonly basis: ProcessedBasis;
  readonly capacity: number;
  private readonly sets = new Map<string, SetRows>();
  // Only sets with warmup entries need a second aggregate. These counters are
  // report evidence for this replay interval and do not belong in the checkpoint.
  private readonly forwardCounts = new WeakMap<SetRows, Partial<Record<ProcessedStage, StageCounts>>>();
  private readonly forwardFrom?: number;
  private readonly open = new Map<string, ProcessedOpen>();
  private readonly seenAtClock = new Set<string>();
  private clock = -1;

  constructor(basis: ProcessedBasis, capacity: number, forwardFrom?: number) {
    if (!(["model", "paper", "venue"] as string[]).includes(basis) ||
      !Number.isSafeInteger(capacity) || capacity < 1 ||
      (forwardFrom !== undefined && (basis !== "model" || !Number.isFinite(forwardFrom) || forwardFrom < 0)))
      throw new RangeError("invalid processed-set book");
    this.basis = basis;
    this.capacity = capacity;
    this.forwardFrom = forwardFrom;
  }

  private advance(t: number): void {
    if (!Number.isFinite(t) || t < 0 || t < this.clock) throw new RangeError("processed events must be chronological");
    if (t > this.clock) this.seenAtClock.clear();
    this.clock = t;
  }

  private rows(identity: ProcessedSetIdentity, exec: boolean): SetRows {
    const key = processedSetKey(identity);
    let rows = this.sets.get(key);
    if (!rows) {
      rows = { identity: { ...identity }, postBase: EMPTY_HISTORY, validated: EMPTY_HISTORY, active: EMPTY_HISTORY,
        ...(exec && { real: EMPTY_HISTORY }),
        counts: { postBase: EMPTY_COUNTS, validated: EMPTY_COUNTS, active: EMPTY_COUNTS, ...(exec && { real: EMPTY_COUNTS }) },
        evaluations: { validation: verdictCounts(), real: EMPTY_VERDICTS, ...(exec && { exec: EMPTY_VERDICTS }) } };
      this.sets.set(key, rows);
    } else if ((rows.real !== undefined) !== exec) throw new Error("processed stage topology changed for the same set");
    return rows;
  }

  windowEconomics(identity: ProcessedSetIdentity, source: ProcessedStage, n: number, at: number, signed = false) {
    const history = this.sets.get(processedSetKey(identity))?.[source] ?? EMPTY_HISTORY;
    return processedWindowEconomics(history, n, at, signed);
  }

  /** Latest event clock without copying open positions or bounded histories. */
  get eventTime(): number { return this.clock; }

  /** A decision reads only the strictly earlier completed closes of its own predecessor. */
  verdict(identity: ProcessedSetIdentity, source: ProcessedStage, n: number, minPf: number,
    beforeT?: number, negative?: NegativeLastN, blocks?: BlockPolicy): ProcessedVerdict {
    if (!execStages.includes(source) || (beforeT !== undefined && beforeT < this.clock))
      throw new RangeError("invalid processed-set policy or decision time");
    const history = this.sets.get(processedSetKey(identity))?.[source] ?? EMPTY_HISTORY;
    return processedWindowVerdict(history, this.capacity, n, minPf, beforeT, negative, blocks);
  }

  /** Separate policy histories, including after restart. No lane inherits another lane's later-stage passes. */
  acceptParallelPostBase(identity: ProcessedSetIdentity, entryId: string, entryT: number,
    lanes: Array<ProcessedPolicy & { id: string; role: "major" | "minor" | "independent" | "additional" }>): ProcessedOpen[] {
    if (!Array.isArray(lanes) || !lanes.length) throw new RangeError("invalid processed lanes");
    const ids = new Set<string>();
    const prepared = lanes.map(p => {
      if (!nonempty(p.id) || ids.has(p.id) || !["major", "minor", "independent", "additional"].includes(p.role) || !validPolicy(p, this.capacity))
        throw new RangeError("invalid processed lane policy");
      ids.add(p.id);
      const own = { ...identity, lane: JSON.stringify([identity.lane, p.id, p.role, p.validationN, p.realN, p.minPf,
        negativeLastN(p.negativeFilter), ...(p.blocks ? [p.blocks] : []),
        ...(p.execN !== undefined || p.autoPf ? [p.execN ?? null, p.autoPf ?? null] : []), ...(p.stageIncreasePct ? [p.stageIncreasePct] : [])]) };
      return { identity: own, policy: { validationN: p.validationN, realN: p.realN, minPf: p.minPf,
        ...(p.execN !== undefined && { execN: p.execN }),
        ...(p.stageIncreasePct && { stageIncreasePct: p.stageIncreasePct }),
        ...(p.autoPf && { autoPf: p.autoPf }),
        ...(p.blocks?{blocks:structuredClone(p.blocks)}:{}),
        ...(p.negativeFilter ? {negativeFilter:negativeLastN(p.negativeFilter)} : {}) } };
    });
    return this.acceptQualifiedBatch(prepared, entryId, entryT);
  }

  /** Verify every distinct sibling before writing any entry. Decisions are local to this synchronous batch. */
  acceptQualifiedBatch(set: readonly { identity: ProcessedSetIdentity; policy: ProcessedPolicy }[],
    entryId: string, entryT: number, allowExec = true): ProcessedOpen[] {
    if (!nonempty(entryId) || !set.length) throw new TypeError("invalid processed entry");
    const keys = new Set<string>();
    const prepared = set.map(({ identity, policy }) => {
      if (!identityValid(identity)) throw new TypeError("invalid processed entry");
      const key = processedSetKey(identity);
      if (keys.has(key) || this.open.has(entryKey(identity, entryId, entryT)) ||
          (entryT === this.clock && this.seenAtClock.has(entryKey(identity, entryId, entryT))))
        throw new Error("duplicate processed entry");
      keys.add(key);
      return processedAdmission(this.preview(identity, entryT, policy), allowExec);
    });
    // Only the immutable physical order IDs are common to lanes of this entry.
    // Keep counters, settlement and the returned snapshots local to each lane.
    const refs: StageOrderRef[] = [];
    return set.map(({ identity, policy }, i) => this.recordAdmission(identity, entryId, entryT, policy, prepared[i], refs));
  }

  /** Inspect the strictly prior owned windows without opening an order or retiring an observation. */
  preview(identity: ProcessedSetIdentity, entryT: number, policy: ProcessedPolicy): ProcessedStageDecision {
    if (!validPolicy(policy,this.capacity)) throw new RangeError("invalid processed-set policy");
    if (!Number.isFinite(entryT) || entryT < 0 || entryT < this.clock)
      throw new RangeError("invalid processed-set policy or decision time");
    const rows = this.sets.get(processedSetKey(identity));
    if (rows && (rows.real !== undefined) !== (policy.execN !== undefined))
      throw new Error("processed stage topology changed for the same set");
    return processedStageDecision(stage => rows?.[stage] ?? EMPTY_HISTORY, this.capacity, policy, entryT);
  }

  /** Independent readiness snapshots use the same per-stage floor rules as the actual entry decision. */
  gate(identity: ProcessedSetIdentity, source: ProcessedStage, p: ProcessedPolicy, gate: ProcessedGate,
    at: number, main?: ProcessedVerdict): ProcessedVerdict {
    if (!Number.isFinite(at) || at < this.clock) throw new RangeError("invalid processed-set gate time");
    return processedGateVerdict(this.sets.get(processedSetKey(identity))?.[source] ?? EMPTY_HISTORY,
      this.capacity, p, gate, at, main);
  }

  /** Record one actually processed, Base-qualified entry and freeze its stage at admission. */
  acceptPostBase(identity: ProcessedSetIdentity, entryId: string, entryT: number, policy: ProcessedPolicy,
    allowExec = true): ProcessedOpen {
    if (!identityValid(identity) || !nonempty(entryId)) throw new TypeError("invalid processed entry");
    if (!Number.isFinite(entryT) || entryT < 0 || entryT < this.clock) throw new RangeError("processed events must be chronological");
    return this.recordAdmission(identity, entryId, entryT, policy,
      processedAdmission(this.preview(identity, entryT, policy), allowExec));
  }

  private recordAdmission(identity: ProcessedSetIdentity, entryId: string, entryT: number,
    policy: ProcessedPolicy, decision: ProcessedStageDecision, refs: StageOrderRef[] = []): ProcessedOpen {
    const { stage, validation, real, exec } = decision;
    const key = entryKey(identity, entryId, entryT);
    if (this.open.has(key) || (entryT === this.clock && this.seenAtClock.has(key))) throw new Error("duplicate processed entry");
    this.advance(entryT);
    const hasExec = policy.execN !== undefined;
    const rows = this.rows(identity, hasExec);
    rows.evaluations.validation[validation.state]++;
    if (real) {
      if (rows.evaluations.real === EMPTY_VERDICTS) rows.evaluations.real = verdictCounts();
      rows.evaluations.real[real.state]++;
    }
    if (exec) {
      if (rows.evaluations.exec === EMPTY_VERDICTS) rows.evaluations.exec = verdictCounts();
      rows.evaluations.exec![exec.state]++;
    }
    if (decision.execDeferred) rows.execDeferred = (rows.execDeferred ?? 0) + 1;
    const stages = stagesFor(hasExec);
    const depth = stages.indexOf(stage) + 1;
    const historical = this.forwardFrom !== undefined && entryT < this.forwardFrom;
    let forward = this.forwardCounts.get(rows);
    if (historical && !forward) {
      forward = {};
      this.forwardCounts.set(rows, forward);
    }
    for (let i = 0; i < depth; i++) {
      const key = stages[i];
      if (rows.counts[key] === EMPTY_COUNTS) rows.counts[key] = counts();
      rows.counts[key]!.openedOrders++;
      if (forward && !historical) (forward[key] ??= counts()).openedOrders++;
    }
    const opened: ProcessedOpen = { identity: { ...identity }, entryId, entryT, policy: structuredClone(policy),
      ...decision, ...(hasExec && { orderPath: Array.from({ length: depth }, (_, i) =>
        refs[i] ??= Object.freeze(stageOrderRef(entryId, entryT, i))) }),
      slices: [], settledUnitReturn: 0 };
    this.open.set(key, opened);
    this.seenAtClock.add(key);
    return structuredClone(opened);
  }

  /**
   * Each slice is a net contribution on the same original parent notional (including its cost once).
   * Partial fills are tracked but are not Last-N samples; the complete parent contributes once at final close.
   */
  close(identity: ProcessedSetIdentity, entryId: string, entryT: number, sliceId: string, exitT: number,
    unitReturn: number | null, final: boolean): void {
    if (!nonempty(entryId) || !nonempty(sliceId) || (unitReturn !== null && !Number.isFinite(unitReturn)) ||
      !Number.isFinite(exitT) || exitT < entryT || exitT < this.clock || typeof final !== "boolean")
      throw new TypeError("invalid processed close");
    const key = entryKey(identity, entryId, entryT), held = this.open.get(key);
    if (!held) throw new Error("processed close has no matching open entry");
    if (held.slices.includes(sliceId)) throw new Error("duplicate processed close slice");
    this.advance(exitT);
    const sum = held.settledUnitReturn === null || unitReturn === null ? null : held.settledUnitReturn + unitReturn;
    held.settledUnitReturn = sum !== null && Number.isFinite(sum) ? sum : null;
    const row: Close = { entryId, sliceId, entryT, exitT, unitReturn: held.settledUnitReturn };
    const hasExec = held.policy.execN !== undefined;
    const rows = this.rows(identity, hasExec);
    const stages = stagesFor(hasExec);
    const lastStage = stages.indexOf(held.stage);
    const forward = this.forwardFrom !== undefined && held.entryT >= this.forwardFrom ? this.forwardCounts.get(rows) : undefined;
    for (let i = 0; i <= lastStage; i++) {
      const key = stages[i];
      recordStageSettlement(rows.counts[key]!, row.unitReturn, final);
      if (forward) recordStageSettlement(forward[key]!, row.unitReturn, final);
      if (!final) continue;
      if (rows[key] === EMPTY_HISTORY) rows[key] = [];
      const history = rows[key]!;
      // Each stage owns its own immutable settlement. A shared market event supplies the realized
      // economics without sharing a mutable record or inheriting a different lane's admission.
      appendProcessedHistory(history, hasExec
        ? { ...row, order: held.orderPath?.[i] ?? stageOrderRef(entryId, entryT, i) } : row, this.capacity, (held.policy.autoPf?.recalcEvery ?? 1) > 1);
    }
    held.slices.push(sliceId);
    if (final) this.open.delete(key);
  }

  /** Active remains the entry-time decision until this position closes; no exchange Last-N revalidation. */
  activePositions(): ProcessedOpen[] {
    return [...this.open.values()].filter((x) => x.stage === "active").map((x) => structuredClone(x));
  }

  /** Whole-book return PF and order counts; rolling gate windows remain separate in verdict(). */
  summary(identity: ProcessedSetIdentity): ProcessedSetSummary | undefined {
    const identityKey = processedSetKey(identity);
    const rows = this.sets.get(identityKey);
    if (!rows) return undefined;
    const byStage = {} as ProcessedSetSummary["stages"];
    const forward = this.forwardCounts.get(rows);
    const forwardStages = forward && {} as ProcessedSetSummary["stages"];
    const lineage: NonNullable<ProcessedSetSummary["lineage"]> = [];
    let parentSetId = stageSetId("base", identityKey);
    for (const stage of stagesFor(rows.real !== undefined)) {
      const c = rows.counts[stage]!;
      byStage[stage] = stageSummary(c);
      if (forwardStages && forward) forwardStages[stage] = stageSummary(forward[stage] ?? EMPTY_COUNTS);
      if (rows.real !== undefined && c.openedOrders) {
        const setId = stageSetId(stage, identityKey);
        lineage.push({ stage, setId, parentSetId });
        parentSetId = setId;
      }
    }
    return { identity: { ...rows.identity }, basis: this.basis, stages: byStage,
      ...(forwardStages && { forwardStages }),
      evaluations: structuredClone(rows.evaluations), ...(rows.execDeferred && { execDeferred: rows.execDeferred }),
      ...(lineage.length && { lineage }) };
  }

  snapshot(): ProcessedSetSnapshot {
    const result = structuredClone({ version: 3 as const, basis: this.basis, capacity: this.capacity, clock: this.clock,
      sets: [...this.sets.values()], open: [...this.open.values()], seenAtClock: [...this.seenAtClock] });
    // A checkpoint is mutable public data: shared internal zero objects must not alias across its sets/stages.
    for (const set of result.sets) {
      for (const stage of stagesFor(set.real !== undefined)) {
        if (!set[stage]!.length) set[stage] = [];
        if (zeroCounts(set.counts[stage]!)) set.counts[stage] = counts();
      }
      if (zeroVerdicts(set.evaluations.real)) set.evaluations.real = verdictCounts();
      if (set.evaluations.exec && zeroVerdicts(set.evaluations.exec)) set.evaluations.exec = verdictCounts();
    }
    return result;
  }

  /** Restore only structurally consistent books; corrupted state is not turned into qualification evidence. */
  static restore(snapshot: ProcessedSetSnapshot): ProcessedSetBook {
    if (!snapshot || snapshot.version !== 3 || !Number.isFinite(snapshot.clock) || snapshot.clock < -1 ||
      !Array.isArray(snapshot.sets) || !Array.isArray(snapshot.open) || !Array.isArray(snapshot.seenAtClock))
      throw new TypeError("invalid processed-set snapshot");
    const book = new ProcessedSetBook(snapshot.basis, snapshot.capacity);
    book.clock = snapshot.clock;
    for (const set of snapshot.sets) {
      const key = processedSetKey(set.identity);
      if (book.sets.has(key)) throw new Error("duplicate processed set");
      const hasExec = set.real !== undefined;
      const stages = stagesFor(hasExec);
      if ((set.counts?.real !== undefined) !== hasExec || (set.evaluations?.exec !== undefined) !== hasExec)
        throw new TypeError("invalid processed-stage topology");
      let retainedParent: Map<string, Close> | undefined;
      let fullParent = false;
      for (const [depth, stage] of stages.entries()) {
        const rows = set[stage];
        if (!Array.isArray(rows) || rows.length > 2 * snapshot.capacity) throw new TypeError("invalid processed history");
        const c = set.counts?.[stage];
        if (!c || ![c.openedOrders, c.closedOrders, c.settledSlices, c.unknownReturns].every(Number.isSafeInteger) ||
          c.openedOrders < 0 || c.closedOrders < 0 || c.closedOrders > c.openedOrders ||
          c.settledSlices < c.closedOrders || c.closedOrders < rows.length || c.unknownReturns < 0 ||
          c.unknownReturns > c.closedOrders || !Number.isFinite(c.grossProfit) || c.grossProfit < 0 ||
          !Number.isFinite(c.grossLoss) || c.grossLoss < 0 || typeof c.aggregateUnknown !== "boolean")
          throw new TypeError("invalid processed totals");
        let prior = -1;
        const own = new Map<string, Close>();
        let previousSequence = 0;
        for (const row of rows) {
          if (row.sequence !== undefined && (!Number.isSafeInteger(row.sequence) ||
              row.sequence <= previousSequence || row.sequence > c.closedOrders))
            throw new TypeError("invalid processed close sequence");
          previousSequence = row.sequence ?? previousSequence;
          if (!nonempty(row.entryId) || !nonempty(row.sliceId) || !Number.isFinite(row.entryT) ||
            !Number.isFinite(row.exitT) || row.entryT < 0 || row.exitT < row.entryT || row.exitT < prior ||
            row.exitT > snapshot.clock || (row.unitReturn !== null && !Number.isFinite(row.unitReturn)))
            throw new TypeError("invalid processed close history");
          if (row.order !== undefined &&
            (!hasExec || !sameStageOrder(row.order, stageOrderRef(row.entryId, row.entryT, depth))))
            throw new TypeError("invalid processed close ownership");
          const entry = JSON.stringify([row.entryId, row.entryT]);
          if (own.has(entry)) throw new TypeError("duplicate processed close history");
          const parent = retainedParent?.get(entry);
          // A more active parent can evict a row sooner, including in a large same-clock batch.
          // When it still retains the exact receipt, both records must agree.
          if (hasExec && ((parent && (parent.exitT !== row.exitT || parent.sliceId !== row.sliceId ||
            parent.unitReturn !== row.unitReturn)) || (!parent && fullParent)))
            throw new TypeError("invalid processed close parent");
          own.set(entry, row);
          prior = row.exitT;
        }
        const latestT = rows.at(-1)?.exitT;
        const latestCount = rows.filter((row) => row.exitT === latestT).length;
        if (latestCount > snapshot.capacity || rows.length - latestCount > snapshot.capacity)
          throw new TypeError("invalid processed history boundary");
        if (rows.filter((row) => row.unitReturn === null).length > c.unknownReturns)
          throw new TypeError("invalid unknown-return total");
        retainedParent = own;
        fullParent = c.closedOrders === rows.length;
      }
      const validCounts = (v: VerdictCounts | undefined) => !!v &&
        (["insufficient", "unknown", "failed", "qualified"] as const).every((k) => Number.isSafeInteger(v[k]) && v[k] >= 0);
      const v = set.evaluations?.validation, r = set.evaluations?.real, e = set.evaluations?.exec;
      const deferred = set.execDeferred ?? 0;
      const total = (x: VerdictCounts) => x.insufficient + x.unknown + x.failed + x.qualified;
      if (!validCounts(v) || !validCounts(r) || total(v) !== set.counts.postBase.openedOrders ||
        v.qualified !== set.counts.validated.openedOrders || total(r) !== set.counts.validated.openedOrders ||
        r.qualified !== (set.counts.real ?? set.counts.active).openedOrders ||
        !Number.isSafeInteger(deferred) || deferred < 0 || (!hasExec && set.execDeferred !== undefined) ||
        (hasExec && (!e || !validCounts(e) || total(e) !== set.counts.real!.openedOrders ||
          e.qualified !== set.counts.active.openedOrders + deferred)) ||
        stages.slice(1).some((stage, i) => {
          const child = set.counts[stage]!, parent = set.counts[stages[i]]!;
          return child.closedOrders > parent.closedOrders || child.settledSlices > parent.settledSlices;
        }))
        throw new TypeError("invalid processed-stage progression");
      const copy = structuredClone(set);
      for (const stage of stages) {
        if (!copy[stage]!.length) copy[stage] = EMPTY_HISTORY;
        if (zeroCounts(copy.counts[stage]!)) copy.counts[stage] = EMPTY_COUNTS;
      }
      if (zeroVerdicts(copy.evaluations.real)) copy.evaluations.real = EMPTY_VERDICTS;
      if (copy.evaluations.exec && zeroVerdicts(copy.evaluations.exec)) copy.evaluations.exec = EMPTY_VERDICTS;
      book.sets.set(key, copy);
    }
    for (const item of snapshot.open) {
      const key = entryKey(item.identity, item.entryId, item.entryT);
      const p = item.policy;
      const stored = book.sets.get(processedSetKey(item.identity));
      const decisionValid = validPolicy(p, snapshot.capacity) && validStageReceipt(item, p) &&
        (p.execN !== undefined) === (stored?.real !== undefined);
      if (!nonempty(item.entryId) || !Number.isFinite(item.entryT) || item.entryT < 0 || item.entryT > snapshot.clock ||
        !Array.isArray(item.slices) || item.slices.some((s) => !nonempty(s)) ||
        new Set(item.slices).size !== item.slices.length ||
        (item.settledUnitReturn !== null && !Number.isFinite(item.settledUnitReturn)) ||
        (!item.slices.length && item.settledUnitReturn !== 0) || !stored ||
        book.open.has(key) || !decisionValid)
        throw new TypeError("invalid processed open entry");
      book.open.set(key, structuredClone(item));
    }
    const heldCounts = new Map<string, Partial<Record<ProcessedStage, number>>>();
    const heldDeferred = new Map<string, number>();
    for (const entry of book.open.values()) {
      const key = processedSetKey(entry.identity), count = heldCounts.get(key) ?? {};
      if (entry.execDeferred) heldDeferred.set(key, 1 + (heldDeferred.get(key) ?? 0));
      const stages = stagesFor(entry.policy.execN !== undefined);
      for (let i = 0; i <= stages.indexOf(entry.stage); i++) {
        const stage = stages[i];
        count[stage] = (count[stage] ?? 0) + 1;
      }
      heldCounts.set(key, count);
    }
    for (const [key, set] of book.sets) {
      if ((heldDeferred.get(key) ?? 0) > (set.execDeferred ?? 0)) throw new TypeError("invalid deferred Exec receipt count");
      for (const stage of stagesFor(set.real !== undefined)) {
        const stats = set.counts[stage]!;
        if (stats.openedOrders - stats.closedOrders !== (heldCounts.get(key)?.[stage] ?? 0))
          throw new TypeError("invalid processed held-order count");
      }
    }
    for (const key of snapshot.seenAtClock) {
      if (!nonempty(key) || book.seenAtClock.has(key)) throw new TypeError("invalid processed entry deduplication");
      book.seenAtClock.add(key);
    }
    return book;
  }
}
