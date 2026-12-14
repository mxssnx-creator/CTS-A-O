import { blockPolicyKey, blockRequired, type BlockPolicy } from "../../../shared/cts-lastn/blocks.ts";
import { checkedProcessedWindowGrid, count, countBlockedParent, coverage, finishCoverage, furthestProcessedDecision, type ProcessedBaseCheck,
  type ProcessedGridWindowCoverage, type ProcessedReplayContext, type ProcessedReplayPolicy, type ProcessedReplaySummary, type ReplayContext,
  type ReplayEntry } from "./processed-replay.ts";
import { appendProcessedHistory, isOppositeMainWindow, processedAdmission, stageFloor, calibrationCapacity, processedWindowEconomics, ProcessedWindowIndex,
  type ProcessedHistoryRow, type ProcessedOpen, type ProcessedStageDecision, type ProcessedVerdict } from "./processed-set.ts";
import { negativeLastN } from "../negative-last-n.ts";

const stages = ["base", "validation", "real", "exec"] as const;
const ownedStage = ["postBase", "validated", "real", "active"] as const;
const empty: readonly ProcessedHistoryRow[] = Object.freeze([]);
const insufficient: ProcessedVerdict = { state: "insufficient", n: 0, pf: null };
const REPORT_HISTORY_CACHE_LIMIT = 64;

interface Window {
  block: BlockPolicy;
  key: string;
  size: number;
  bit: bigint;
  opposite: boolean;
}
interface Group {
  /** Choices sharing economically identical history and children at this parent. */
  mask: bigint;
  count: number;
  history: readonly ProcessedHistoryRow[];
  children?: Group[];
}
interface Accepted {
  mask: bigint;
  children?: Accepted[];
}
const activityStages = [...stages, "active"] as const;
const activity = () => ({ base: 0, validation: 0, real: 0, exec: 0, active: 0 });
interface EntryPlan {
  reach: ReturnType<typeof activity>;
  accepted: Accepted[];
  best: ProcessedStageDecision;
  oppositeSourceMissing: number;
}
interface StageScan {
  mask: bigint;
  missing: number;
  choice?: Window;
  missingChoice?: Window;
  count: number;
}
interface ReportHistory {
  view: ProcessedWindowIndex;
  verdicts: ProcessedVerdict[][];
  economics: Map<number, ReturnType<typeof processedWindowEconomics>>;
}
interface Context {
  groups?: Group[];
  directT?: number;
  oppositeT?: number;
}
type StoredAccepted = { mask: string; children?: StoredAccepted[] };
type StoredGroup = { mask: string; history: number; children?: number };
type StoredPath = Omit<AcceptedPath, "plan"> & { plan: Omit<EntryPlan, "accepted"> & { accepted: StoredAccepted[] } };
export interface ProcessedGridCheckpoint {
  clock: number;
  histories: Array<readonly ProcessedHistoryRow[]>;
  groups: StoredGroup[][];
  contexts: [string, { groups?: number; directT?: number; oppositeT?: number }][];
  entries: [string, ProcessedStageDecision, number, StoredPath[]][];
  opened: ReturnType<typeof activity>;
  closed: ReturnType<typeof activity>;
}

export interface OppositeProcessedSource extends ReplayContext {
  base?: ProcessedBaseCheck;
}
interface AcceptedPath {
  key: string;
  plan: EntryPlan;
  inverse: boolean;
}
const contextKey = (tp: ProcessedReplayContext, symbol: string, side: 1 | -1, minPf: number) =>
  JSON.stringify([tp.id, tp.kind, tp.ind, symbol, side, minPf]);
function popcount(mask: bigint): number {
  let count = 0;
  while (mask) { mask &= mask - 1n; count++; }
  return count;
}

/**
 * Evaluates a Cartesian grid without constructing full paths. Each child owns only settlements
 * admitted by its immediate parent. Choices stay grouped while they admit identical events.
 * Settlement splits a group using the frozen entry mask and copies its history once, even when
 * several choices reached the same outcome. Readiness never depends on a later close or sibling.
 */
export class ProcessedWindowGridReplay {
  readonly checksBase = true;
  readonly usesOppositeSource: boolean;
  private readonly levels: Window[][];
  private readonly initial: Group[][];
  private readonly capacity: number;
  private readonly negative;
  private readonly contexts = new Map<string, Context>();
  private readonly open = new WeakMap<ProcessedStageDecision, { entryT: number; paths: AcceptedPath[] }>();
  private readonly openedPaths = activity();
  private readonly closedPaths = activity();
  private clock = -1;
  private missing = 0;
  private inverseEntries = 0;
  private inverseExecEntries = 0;
  private pending?: { key: string; at: number; base?: ProcessedBaseCheck; source?: OppositeProcessedSource;
    paths: AcceptedPath[]; best: ProcessedStageDecision | null };

  private readonly policy: ProcessedReplayPolicy;

  constructor(policy: ProcessedReplayPolicy) {
    this.policy = policy;
    const grid = checkedProcessedWindowGrid(policy);
    this.negative = negativeLastN(policy.negativeFilter);
    this.levels = stages.map(stage => grid[stage].map((block, i) => ({ block, key: blockPolicyKey(block),
      size: blockRequired(block), bit: 1n << BigInt(i), opposite: stage === "validation" && policy.windowGridMode !== "same-side" && isOppositeMainWindow(block),
    })).sort((a, b) => a.size - b.size));
    if (policy.finalShort20) {
      const block: BlockPolicy = { long: 0, short: 20, minimal: 0, shortPolarity: "positive", minimalPolarity: "positive" };
      this.levels.push([{ block, key: blockPolicyKey(block), size: 20, bit: 1n, opposite: false }]);
    }
    this.usesOppositeSource = this.levels[1].some(window => window.opposite);
    this.initial = this.levels.map(level => [{ mask: (1n << BigInt(level.length)) - 1n, count: level.length, history: empty }]);
    this.capacity = Math.max(...this.levels.map(level => level.at(-1)!.size), ...this.negative?.windows ?? []) +
      calibrationCapacity(policy.autoPf);
  }

  private baseMask(base?: ProcessedBaseCheck, onQualified?: (window: Window) => void): bigint {
    if (!base) return 0n;
    const auto = this.policy.autoBase === false ? undefined : this.policy.autoPf;
    const available = base.available?.() ?? Infinity;
    const windows = this.levels[0];
    if (available < windows[0].size) return 0n;
    const capacity = windows.at(-1)!.size + calibrationCapacity(auto);
    const check = base.prepare?.(capacity, auto);
    let root = 0n;
    for (const window of windows) {
      if (window.size > available) break;
      if (check ? check(window.block, window.key) : base(window.block, auto, "context")) {
        root |= window.bit;
        onQualified?.(window);
      }
    }
    return root;
  }

  private plan(key: string, at: number, minPf: number, base: ProcessedBaseCheck | undefined,
    inverse: boolean, oppositeAvailable: boolean): EntryPlan | null {
    const existing = this.contexts.get(key)?.groups;
    // An opposite order can only open a Main child. It cannot warm up a cold Base parent.
    if (inverse && !existing) return null;
    const root = this.baseMask(base);
    let plan: EntryPlan | null = null;
    if (root) {
      const result: EntryPlan = { reach: activity(), accepted: [], best: { stage: "postBase", validation: insufficient, real: null, exec: null },
        oppositeSourceMissing: 0 };
      let deepest = 0;
      const indexes = new Map<readonly ProcessedHistoryRow[], { views: ProcessedWindowIndex[]; scans: StageScan[] }>();
      const decide = (depth: number, parent: Group, path: ProcessedVerdict[], multiplicity: number) => {
        if (!parent.history.length) return undefined;
        let indexed = indexes.get(parent.history);
        if (!indexed) {
          indexed = { views: [], scans: [] };
          indexes.set(parent.history, indexed);
        }
        const { views, scans } = indexed;
        const view = views[this.policy.stageIncreasePct ? depth : 0] ??= new ProcessedWindowIndex(parent.history, at, this.capacity,
          stageFloor(minPf, depth, this.policy.stageIncreasePct), this.policy.autoPf, this.negative);
        let scan = scans[depth];
        if (!scan) {
          scan = { mask: 0n, missing: 0, count: 0 };
          for (const window of this.levels[depth]) {
            if (window.size > view.size) break;
            if (depth !== 1 || window.opposite === inverse) scan.choice ??= window;
            if (!view.qualifies(window.block, window.key)) continue;
            if (depth === 1 && window.opposite !== inverse) {
              if (!inverse && !oppositeAvailable) {
                scan.missing++;
                scan.missingChoice ??= window;
              }
            } else {
              scan.mask |= window.bit;
              scan.count++;
            }
          }
          scans[depth] = scan;
        }
        result.oppositeSourceMissing += scan.missing * multiplicity;
        if (!scan.mask) {
          // Preserve the actual failing receipt and its own ancestors, even if an earlier
          // sibling at the same depth only had insufficient data.
          if (depth === deepest + 1) {
            const previous = [result.best.validation, result.best.real, result.best.exec, result.best.finalShort20][depth-1];
            if (previous?.state === "insufficient") {
              const sample = scan.missingChoice ?? scan.choice ?? this.levels[depth].find(w => depth !== 1 || w.opposite === inverse);
              const proof = sample ? view.evaluate(sample.block, sample.key) : insufficient;
              const verdict: ProcessedVerdict = scan.missing
                ? { ...proof, state: "unknown", pf: null, unavailable: "opposite-main-source" } : proof;
              if (verdict.state !== "insufficient" || verdict.n > previous.n) {
                result.best = { stage: result.best.stage, validation: path[0] ?? verdict,
                  real: depth === 1 ? null : path[1] ?? verdict,
                  exec: depth < 3 ? null : path[2] ?? verdict,
                  ...(depth === 4 && { finalShort20: verdict }) };
              }
            }
          }
          return undefined;
        }
        // Count every passing choice, including terminal siblings for which only one
        // physical order receipt is needed. The parent masks are frozen at entry.
        const represented = multiplicity * scan.count;
        result.reach[activityStages[depth]] += represented;
        if (depth === this.levels.length - 1) {
          if (depth === 3) result.reach.active += represented;
          // The terminal check has no child to update. Only the qualifying receipt is needed for funding.
          if (depth > deepest) {
            const sample = this.levels[depth].find(window => (window.bit & scan.mask) !== 0n)!;
            deepest = depth;
            const terminal = view.evaluate(sample.block, sample.key);
            result.best = { stage: "active", validation: path[0], real: path[1],
              exec: path[2] ?? terminal, ...(depth === 4 && { finalShort20: terminal }) };
          }
          return undefined;
        }
        const children: Accepted[] = [];
        for (const group of parent.children ?? this.initial[depth]) {
          const mask = group.mask & scan.mask;
          if (!mask) continue;
          const needReceipt = deepest < this.levels.length - 1;
          if (needReceipt) {
            const sample = this.levels[depth].find(window => (window.bit & mask) !== 0n)!;
            path.push(view.evaluate(sample.block, sample.key));
          }
          if (depth > deepest) {
            deepest = depth;
            result.best = { stage: depth === 3 ? "real" : ownedStage[depth], validation: path[0],
              real: path[1] ?? insufficient, exec: path[2] ?? (depth === 2 ? insufficient : null),
              ...(depth === 3 && { finalShort20: insufficient }) };
          }
          const next = decide(depth + 1, group, path, multiplicity * (mask === group.mask ? group.count : popcount(mask)));
          children.push({ mask, children: next });
          if (needReceipt) path.pop();
        }
        return children;
      };
      for (const group of existing ?? this.initial[0]) {
        const mask = group.mask & root;
        if (!mask) continue;
        const count = mask === group.mask ? group.count : popcount(mask);
        if (!inverse) result.reach.base += count;
        const children = decide(1, group, [], count);
        if (!inverse || children?.length) result.accepted.push({ mask, children });
      }
      if (result.accepted.length) plan = result;
    }
    return plan;
  }

  private prepare(tp: ProcessedReplayContext, symbol: string, side: 1 | -1, at: number, minPf: number,
    base?: ProcessedBaseCheck, source?: OppositeProcessedSource) {
    if (!Number.isFinite(at) || at < 0 || at < this.clock || !Number.isFinite(minPf) || minPf < 1)
      throw new RangeError("invalid processed window grid decision");
    if (source && (source.symbol !== symbol || source.side !== -side || source.tp.id === tp.id ||
        !Number.isFinite(source.minPf) || source.minPf < 1))
      throw new Error("opposite Main requires a separate configuration on the same market onset");
    const key = contextKey(tp, symbol, side, minPf);
    if (this.pending?.key === key && this.pending.at === at && this.pending.base === base && this.pending.source === source)
      return this.pending;
    const paths: AcceptedPath[] = [];
    const direct = this.plan(key, at, minPf, base, false, source !== undefined);
    if (direct) paths.push({ key, plan: direct, inverse: false });
    if (source) {
      const own = contextKey(source.tp, symbol, source.side, source.minPf);
      const opposite = this.plan(own, at, source.minPf, source.base, true, true);
      if (opposite) paths.push({ key: own, plan: opposite, inverse: true });
    }
    const best = paths.length ? furthestProcessedDecision(paths.map(path => path.plan.best)) : null;
    return this.pending = { key, at, base, source, paths, best };
  }

  preview(tp: ProcessedReplayContext, symbol: string, side: 1 | -1, at: number, minPf: number,
    base?: ProcessedBaseCheck, source?: OppositeProcessedSource): ProcessedStageDecision | null {
    return this.prepare(tp, symbol, side, at, minPf, base, source).best;
  }

  enter(tp: ProcessedReplayContext, symbol: string, side: 1 | -1, at: number, minPf: number,
    base?: ProcessedBaseCheck, source?: OppositeProcessedSource, allowExec = true): ProcessedStageDecision {
    const { best, paths } = this.prepare(tp, symbol, side, at, minPf, base, source);
    if (!best) throw new Error("no Base-qualified processed window");
    for (const { key, inverse } of paths) {
      if (this.contexts.get(key)?.[inverse ? "oppositeT" : "directT"] === at)
        throw new Error("duplicate processed window grid entry");
    }
    for (const { key, plan, inverse } of paths) {
      let context = this.contexts.get(key);
      if (!context) { context = {}; this.contexts.set(key, context); }
      context[inverse ? "oppositeT" : "directT"] = at;
      if (!allowExec) plan.reach.active = 0;
      for (const stage of activityStages) this.openedPaths[stage] += plan.reach[stage];
      this.missing += plan.oppositeSourceMissing;
      if (inverse) {
        this.inverseEntries++;
        if (allowExec && plan.best.stage === "active") this.inverseExecEntries++;
      }
    }
    this.clock = at;
    const admission = processedAdmission(best, allowExec);
    this.open.set(admission, { entryT: at, paths });
    this.pending = undefined;
    return admission;
  }

  settle(opened: ProcessedOpen | ProcessedStageDecision | ReplayEntry, at: number, value: number | null): void {
    const order = this.open.get(opened);
    if (!order || !Number.isFinite(at) || at < order.entryT || at < this.clock)
      throw new Error("invalid processed window grid settlement");
    this.clock = at;
    this.open.delete(opened);
    this.pending = undefined;
    const row = { exitT: at, unitReturn: value !== null && Number.isFinite(value) ? value : null };
    const changed = new Map<readonly ProcessedHistoryRow[], ProcessedHistoryRow[]>();
    const append = (old: readonly ProcessedHistoryRow[]) => {
      let next = changed.get(old);
      if (!next) {
        next = old.slice();
        appendProcessedHistory(next, row, this.capacity, (this.policy.autoPf?.recalcEvery ?? 1) > 1);
        changed.set(old, next);
      }
      return next;
    };
    const apply = (groups: Group[] | undefined, accepted: Accepted[], depth: number, inverse: boolean): Group[] => {
      const next: Group[] = [];
      // The entry plan follows the groups' order. Subsequent settlements can split those groups in
      // place, so each current group can intersect at most one remaining admission mask.
      let laneIndex = 0;
      let admitted = accepted[0]?.mask ?? 0n;
      for (const group of groups ?? this.initial[depth]) {
        const mask = group.mask & admitted;
        if (!mask) {
          next.push(group);
          continue;
        }
        const lane = accepted[laneIndex];
        // The optional final gate learns only closes admitted by this exact Exec path.
        const children = depth + 1 < this.levels.length - 1 && lane.children
          ? apply(group.children, lane.children, depth + 1, inverse) : group.children;
        const history = depth === 0 && inverse ? group.history : append(group.history);
        const remaining = group.mask ^ mask;
        const count = remaining ? popcount(mask) : group.count;
        next.push({ mask, count, history, children });
        if (remaining) next.push({ ...group, mask: remaining, count: group.count - count });
        admitted ^= mask;
        if (!admitted) admitted = accepted[++laneIndex]?.mask ?? 0n;
      }
      if (laneIndex !== accepted.length) throw new Error("processed window grid settlement lost an admitted mask");
      return next;
    };
    for (const { key, plan, inverse } of order.paths) {
      const context = this.contexts.get(key)!;
      context.groups = apply(context.groups, plan.accepted, 0, inverse);
      for (const stage of activityStages) this.closedPaths[stage] += plan.reach[stage];
    }
  }

  checkpoint(open: ReadonlyMap<string, ProcessedStageDecision>): ProcessedGridCheckpoint {
    const groups: StoredGroup[][] = [], histories: ProcessedGridCheckpoint["histories"] = [];
    const historyIds = new Map<readonly ProcessedHistoryRow[], number>();
    const groupIds = new Map<Group[], number>();
    const encode = (items: Group[]): number => {
      const known = groupIds.get(items);
      if (known !== undefined) return known;
      const slice = items.map(({ mask, history, children }) => {
        let id = historyIds.get(history);
        if (id === undefined) {
          id = histories.length;
          historyIds.set(history, id);
          histories.push(history);
        }
        return { mask: mask.toString(), history: id, ...(children && { children: encode(children) }) };
      });
      const id = groups.length;
      groups.push(slice);
      groupIds.set(items, id);
      return id;
    };
    const encodeAccepted = (lanes: Accepted[]): StoredAccepted[] => lanes.map(({ mask, children }) => ({
      mask: mask.toString(), ...(children && { children: encodeAccepted(children) }),
    }));
    return {
      clock: this.clock, histories, groups,
      contexts: [...this.contexts].map(([key, { groups: items, ...rest }]) =>
        [key, { ...rest, ...(items && { groups: encode(items) }) }]),
      entries: [...open].map(([id, decision]) => {
        const owner = this.open.get(decision);
        if (!owner) throw new Error("processed grid checkpoint is missing an entry owner");
        return [id, decision, owner.entryT, owner.paths.map(({ plan, ...path }) => ({
          ...path, plan: { ...plan, accepted: encodeAccepted(plan.accepted) },
        }))];
      }),
      opened: { ...this.openedPaths }, closed: { ...this.closedPaths },
    };
  }

  restore(state: ProcessedGridCheckpoint): Map<string, ProcessedStageDecision> {
    if (this.contexts.size || !state || !Number.isFinite(state.clock) || state.clock < -1)
      throw new Error("invalid processed grid checkpoint");
    const groups: Group[][] = [];
    const maskOf = (value: string) => {
      const mask = BigInt(value);
      if (mask <= 0n) throw new Error("invalid processed grid mask");
      return mask;
    };
    for (const history of state.histories) {
      let prior = -1;
      for (const row of history) {
        if (!Number.isFinite(row.exitT) || row.exitT < prior || row.exitT > state.clock ||
            (row.unitReturn !== null && !Number.isFinite(row.unitReturn)))
          throw new Error("invalid processed grid settlement history");
        prior = row.exitT;
      }
    }
    for (const slice of state.groups) groups.push(slice.map(item => {
      const mask = maskOf(item.mask), history = state.histories[item.history];
      const children = item.children === undefined ? undefined : groups[item.children];
      if (!history || (item.children !== undefined && !children)) throw new Error("invalid processed grid ownership");
      return { mask, count: popcount(mask), history, children };
    }));
    for (const [key, { groups: id, ...context }] of state.contexts) {
      if (this.contexts.has(key) || (id !== undefined && !groups[id])) throw new Error("invalid processed grid context");
      this.contexts.set(key, { ...context, groups: id === undefined ? undefined : groups[id] });
    }
    const decodeAccepted = (lanes: StoredAccepted[]): Accepted[] => lanes.map(({ mask, children }) => ({
      mask: maskOf(mask), ...(children && { children: decodeAccepted(children) }),
    }));
    const open = new Map<string, ProcessedStageDecision>();
    for (const [id, decision, entryT, paths] of state.entries) {
      if (open.has(id) || !paths.length || !Number.isFinite(entryT) || entryT < 0 || entryT > state.clock ||
          (decision.stage === "active" && (decision.validation.state !== "qualified" ||
            decision.real?.state !== "qualified" || decision.exec?.state !== "qualified" ||
            (this.policy.finalShort20 && decision.finalShort20?.state !== "qualified"))))
        throw new Error("invalid processed grid entry");
      this.open.set(decision, { entryT, paths: paths.map(({ plan, ...path }) => {
        if (!this.contexts.has(path.key)) throw new Error("invalid processed grid entry owner");
        return { ...path, plan: { ...plan, accepted: decodeAccepted(plan.accepted) } };
      }) });
      open.set(id, decision);
    }
    for (const stage of activityStages) {
      const opened = state.opened[stage], closed = state.closed[stage];
      if (!Number.isSafeInteger(opened) || !Number.isSafeInteger(closed) || closed < 0 || closed > opened)
        throw new Error("invalid processed grid activity");
      this.openedPaths[stage] = opened;
      this.closedPaths[stage] = closed;
    }
    this.clock = state.clock;
    return open;
  }

  *reportGen(at: number, contexts: () => Iterable<ReplayContext>): Generator<number, ProcessedReplaySummary> {
    if (at < this.clock) throw new Error("processed window grid report precedes its settlements");
    const { levels, capacity, policy, negative } = this;
    const gates = levels.slice(1).map(() => coverage());
    const byDepth = [1];
    for (const level of levels) byDepth.push(byDepth.at(-1)! * level.length);
    const byWindow = new Map<Window, ProcessedGridWindowCoverage>();
    for (const [depth, level] of levels.entries())
      for (const window of level) byWindow.set(window, {
        block: { ...window.block }, contexts: 0, qualified: 0,
        ...(depth > 0 && { passingGrossProfit: 0, passingGrossLoss: 0 }),
      });
    const countBaseWindow = (window: Window) => byWindow.get(window)!.qualified++;
    let countContexts = 0, exactBaseContexts = 0, scanned = 0, yieldedAt = performance.now();
    for (const { tp, symbol, side, minPf, baseAt } of contexts()) {
      countContexts++;
      const rows = this.contexts.get(contextKey(tp, symbol, side, minPf));
      // Copy-on-write gives identical histories the same array. Only their measurements can
      // be shared. Parent eligibility and opposite exposure still belong to each path.
      const caches = levels.map(() => new Map<readonly ProcessedHistoryRow[], ReportHistory>());
      function* visit(depth: number, groups: Group[] | undefined, multiplicity: number, eligible: bigint): Generator<number, void> {
        if (!groups || !eligible || depth >= gates.length) return;
        const windows = levels[depth + 1];
        for (const group of groups) {
          const mask = group.mask & eligible;
          if (!mask || !group.history.length) continue;
          const represented = multiplicity * (mask === group.mask ? group.count : popcount(mask));
          const cache = caches[policy.stageIncreasePct ? depth : 0];
          let memo = cache.get(group.history);
          if (!memo) {
            memo = { view: new ProcessedWindowIndex(group.history, at, capacity, stageFloor(minPf, depth + 1, policy.stageIncreasePct), policy.autoPf, negative),
              verdicts: [], economics: new Map() };
            if (cache.size >= REPORT_HISTORY_CACHE_LIMIT) cache.delete(cache.keys().next().value!);
            cache.set(group.history, memo);
          }
          const verdicts = memo.verdicts[depth] ??= [];
          let pass = 0n;
          let pricedOpposite = 0n;
          if (depth === 0)
            for (const child of group.children ?? []) if (child.history.length) pricedOpposite |= child.mask;
          for (let i = 0; i < windows.length; i++) {
            const window = windows[i];
            let proof = verdicts[i] ??= memo.view.evaluate(window.block, window.key);
            if (depth === 0 && window.opposite && proof.state === "qualified" && !(window.bit & pricedOpposite))
              proof = { ...proof, state: "unknown", pf: null, unavailable: "opposite-main-source" };
            let economics = null;
            if (proof.state === "qualified") {
              economics = memo.economics.get(window.size);
              if (economics === undefined) {
                economics = processedWindowEconomics(group.history, window.size, at, true);
                memo.economics.set(window.size, economics);
              }
            }
            const recorded = count(gates[depth], proof, window.size, economics, represented);
            if (recorded.state === "qualified") {
              pass |= window.bit;
              const own = byWindow.get(window)!;
              own.qualified += represented;
              if (economics) {
                own.passingGrossProfit! += represented * economics.gp;
                own.passingGrossLoss! += represented * economics.gl;
              }
            }
            if (++scanned % 128 === 0 && performance.now() - yieldedAt >= 8) { yield -15; yieldedAt = performance.now(); }
          }
          yield* visit(depth + 1, group.children, represented, pass);
        }
      }
      if (baseAt) exactBaseContexts++;
      // Lack of a cutoff proof cannot re-activate a stale parent.
      const eligible = this.baseMask(baseAt?.(), countBaseWindow);
      // Even a never-opened context can have a blocked Base parent at the cutoff.
      countBlockedParent(gates[0], (levels[0].length - popcount(eligible)) * levels[1].length);
      if (rows?.groups) {
        yield* visit(0, rows.groups, 1, eligible);
      }
      if (countContexts % 32 === 0 && performance.now() - yieldedAt > 8) { yield -15; yieldedAt = performance.now(); }
    }
    for (let i = 0; i < gates.length; i++) {
      const row = gates[i], possible = countContexts * byDepth[i + 2];
      const reachable = i === 0 ? possible : gates[i - 1].qualified * this.levels[i + 1].length;
      const missing = reachable - row.contexts;
      if (!Number.isSafeInteger(missing) || missing < 0) throw new RangeError("processed window grid coverage exceeds integer precision");
      row.contexts += missing;
      row.insufficient += missing;
      row.passingWindows.evaluated += missing;
      const blocked = possible - reachable;
      if (!Number.isSafeInteger(possible) || blocked < 0) throw new RangeError("processed window grid coverage exceeds integer precision");
      countBlockedParent(row, blocked);
      finishCoverage(row);
    }
    const windowsAt = (depth: number, contexts: number) => this.levels[depth].map(window => {
      const row = byWindow.get(window)!;
      return { ...row, contexts };
    });
    const windows = {
      ...(exactBaseContexts > 0 && { base: windowsAt(0, exactBaseContexts) }),
      validation: windowsAt(1, countContexts * byDepth[1]),
      real: windowsAt(2, countContexts * byDepth[2]),
      exec: windowsAt(3, countContexts * byDepth[3]),
    };
    const totals = (stage: typeof activityStages[number]) => {
      const opened = this.openedPaths[stage], closed = this.closedPaths[stage];
      if (!Number.isSafeInteger(opened) || !Number.isSafeInteger(closed))
        throw new RangeError("processed path activity exceeds integer precision");
      return { opened, closed, held: opened - closed };
    };
    return { basis: "model", at, coverageScope: "visible-config-symbol-direction-window-path", seededFromCandidates: false,
      validation: gates[0], real: gates[1], exec: gates[2], ...(gates[3] && { finalShort20: gates[3] }),
      windowGrid: { activity: { base: totals("base"), validation: totals("validation"), real: totals("real"),
        exec: totals("exec"), active: totals("active") }, choices: { base: this.levels[0].length, validation: this.levels[1].length,
        real: this.levels[2].length, exec: this.levels[3].length }, oppositeSourceMissing: this.missing,
          inverseEntries: this.inverseEntries, inverseExecEntries: this.inverseExecEntries, windows } };
  }
}
