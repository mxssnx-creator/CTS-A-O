import { DEFAULT_RELATE_RECOVERY_TRADES, DEFAULT_RELATE_RECOVERY_DRAWDOWN, recoveryQualified, type RelateTrial } from "../../../shared/cts-relate/recovery.ts";
import type { Protect, RelateAdjustmentConfig, RelateParts, RelateSource, StratKind } from "../domain/types.ts";
import { MAX_EXTERNAL_STACK } from "../config.ts";
import { exitScopeSuffix } from "../exit-scope.ts";

/** Validated Axis settings bound its deepest ladder to eight legs of at most five base units each. */
export const AXIS_MAX_LEVELS = 8;
export const AXIS_MAX_RUNG_RATIO = 5;
/** Legacy DCA ladders lack immutable economics, so reserve the largest supported five-stage ladder. */
const DCA_MAX_INTRINSIC = 1 + 4 * 2.5;

/**
 * A raise may use an existing fixed stop only when the replay knows that stop at entry and its
 * simulator never widens it. This deliberately does not tighten stops or qualify ATR / ladder
 * paths: changing those exits after tapes were built would make their returns and re-entry times false.
 */
export function relateFixedStopWithinLimit(kind: StratKind, protect: Protect, maxSl: number): boolean {
  if (kind !== "normal" && kind !== "trailing" && kind !== "trailing-only" && kind !== "exit") return false;
  if (protect.atr || protect.dca) return false;
  return Number.isFinite(maxSl) && maxSl >= 0.0025 && maxSl <= 0.015 &&
    Number.isFinite(protect.sl) && protect.sl > 0 && protect.sl <= maxSl + 1e-12;
}

/**
 * Reserve capacity for every possible intrinsic ladder fill at entry. Tapes cannot change their leg weights after
 * admission without replaying prices and exits, so this conservative bound preserves their original per-leg math
 * without using the eventually observed number of fills. Existing held entries keep their captured multiplier.
 */
export function relateExternalStackCap(maxStack: number, kind: StratKind, protect: Protect): number {
  const cap = boundedStack(maxStack);
  if (kind === "dca") {
    const dca = protect.dca;
    const levels = dca?.levels;
    const ratio = dca?.addRatio ?? 1;
    const known = Number.isInteger(levels) && levels! >= 1 && levels! <= 4 &&
      Number.isFinite(ratio) && ratio > 0 && ratio <= 2.5;
    const weight = known ? 1 + levels! * ratio : DCA_MAX_INTRINSIC;
    // Tape volumes are stored as float32. An upward rounding of the deepest weight must not take the
    // reconstructed model over the cap even though the original per-leg weight was within it.
    return cap / Math.max(weight, Math.fround(weight));
  }
  if (kind === "axis") return cap / (1 + (AXIS_MAX_LEVELS - 1) * AXIS_MAX_RUNG_RATIO);
  return cap;
}

/**
 * Combine independent relation additions with the already sized base in original-base units.
 * Raises add their extra volume once; they do not multiply the Block / coordination stack again. A sub-unit
 * relation reservation (used for DCA / Axis intrinsic ladder capacity) scales the base down to fit its reserve.
 */
export function combineRelateStack(
  base: number,
  relation: number,
  cap: number,
): { volume: number; relation: number } {
  if (!(Number.isFinite(base) && base > 0) || !(Number.isFinite(relation) && relation > 0) ||
      !(Number.isFinite(cap) && cap > 0))
    return { volume: 0, relation: 1 };
  const boundedCap = Math.min(MAX_EXTERNAL_STACK, cap);
  if (relation < 1) return { volume: Math.round(Math.min(boundedCap, base * relation) * 1e12) / 1e12, relation };
  if (base >= boundedCap) return { volume: boundedCap, relation: 1 };
  const applied = Math.min(relation, 1 + boundedCap - base);
  return { volume: Math.round(Math.min(boundedCap, base + applied - 1) * 1e12) / 1e12, relation: applied };
}

export const RELATE_SOURCES: readonly RelateSource[] = [
  "config", "overall", "symbol", "direction", "indication", "strategy", "coordination", "range",
];

function activeRelateSources(config: RelateAdjustmentConfig): readonly RelateSource[] {
  return config.scope === "overall" ? RELATE_SOURCES : RELATE_SOURCES.filter(source => config.sources[source] !== false);
}

export interface RelateIdentity {
  cfg: string;
  sym: string;
  side: number;
  ind: string;
  strategy: string;
  coordination: string;
  range: string;
}

export interface RelateBookEntry extends RelateIdentity {
  r: number;
  closedAt?: number;
  accepted?: boolean;
  /** True only when the entry's relation parts were captured, including an explicitly neutral entry. */
  relateMeasured?: boolean;
  /** Actual entry-time base multiplier in original-base units, after any total-stack cap. */
  relateBase?: number;
  relateParts?: RelateParts;
}

export interface RelateSourceStats {
  n: number;
  /** Settled observations whose unit return is unavailable; they remain in the chronological window. */
  unknown: number;
  gp: number;
  gl: number;
  pf: number;
  positiveRate: number;
  net: number;
}

export interface RelateAutoChoice {
  ratio: number;
  steps: number;
  activeStep: number;
  /** Return PF of the selected unit-return sample. */
  pf: number;
  /** Hypothetical size-weighted PF on that sample; not a funded cash or exchange result. */
  sizedPf: number;
  positiveRate: number;
  n: number;
}

export interface RelateDecision {
  /** Total Relate stack multiplier; this is capped together with Block/coordination volume at maxStack downstream. */
  volume: number;
  /** false only when Active requires a qualified step and no enabled relation reached it. */
  allowed: boolean;
  level: number;
  levels: Partial<Record<RelateSource, number>>;
  stats: Partial<Record<RelateSource, RelateSourceStats>>;
  choices: Partial<Record<RelateSource, RelateAutoChoice>>;
  /** Logical entry-time relation portions after the Relate-only cap. */
  parts: RelateParts;
  maxStack: number;
}

const sideId = (side: number) => (side > 0 ? 1 : -1);

function sourceKeys(x: RelateIdentity): Partial<Record<RelateSource, string>> {
  const side = sideId(x.side);
  const scope = exitScopeSuffix(x.cfg, x.strategy);
  const keys: Partial<Record<RelateSource, string>> = {
    config: `c:${x.cfg}|${x.sym}|${side}`,
    overall: "o:all",
    symbol: `s:${x.sym}|${side}`,
    direction: `d:${side}`,
    indication: `i:${x.ind}|${side}`,
    strategy: `t:${x.strategy}|${side}`,
    coordination: `co:${x.coordination}|${side}`,
    range: `r:${x.range || "wide"}|${side}`,
  };
  if (scope) for (const source of RELATE_SOURCES) if (keys[source]) keys[source] += scope;
  return keys;
}

export function relateStats(rows: readonly number[]): RelateSourceStats {
  let gp = 0;
  let gl = 0;
  let wins = 0;
  let net = 0;
  let unknown = 0;
  for (const r of rows) {
    if (!Number.isFinite(r)) { unknown++; continue; }
    net += r;
    if (r > 0) { gp += r; wins++; }
    else if (r < 0) gl -= r;
  }
  // A partial known subset cannot stand in for the full last-N evidence, and overflowing totals cannot qualify.
  if (unknown || !Number.isFinite(gp) || !Number.isFinite(gl) || !Number.isFinite(net))
    return { n: rows.length, unknown, gp: NaN, gl: NaN, pf: NaN, positiveRate: NaN, net: NaN };
  return {
    n: rows.length,
    unknown,
    gp,
    gl,
    pf: gl > 0 ? gp / gl : gp > 0 ? Infinity : 0,
    positiveRate: rows.length ? wins / rows.length : 0,
    net,
  };
}

function boundedStack(x: number): number {
  return Number.isFinite(x) ? Math.max(1, Math.min(MAX_EXTERNAL_STACK, x)) : 1;
}

/** Allocate a capped total among independent relation portions without increasing the requested total. */
export function capRelateParts(parts: RelateParts, total: number, shadowCap = MAX_EXTERNAL_STACK, base = 1): RelateParts {
  if (!Number.isFinite(base) || !(base > 0)) return {};
  // A reserved external ceiling can be less than one base unit when a ladder may later add legs.
  const cap = Math.min(MAX_EXTERNAL_STACK, base * shadowCap);
  if (!Number.isFinite(cap) || !(cap > 0)) return {};
  const totalUnits = Math.max(0, Math.min(cap,
    Math.round(base * (Number.isFinite(total) ? total : 1) * 1e12) / 1e12));
  const baseUnits = Math.min(base, totalUnits);
  const entries = RELATE_SOURCES.flatMap((source) => {
    const part = parts[source];
    return part && !part.shadow && Number.isFinite(part.volume) && part.volume > 0 && Number.isInteger(part.level) && part.level > 0
      ? [{ source, part }] : [];
  });
  const requested = entries.reduce((sum, x) => sum + Math.max(0, x.part.volume - base), 0);
  let left = Math.max(0, totalUnits - baseUnits);
  const scale = requested > 0 ? Math.min(1, left / requested) : 0;
  const out: RelateParts = {};
  for (const { source, part } of entries) {
    const extra = Math.min(left, Math.round(Math.max(0, part.volume - base) * scale * 1e12) / 1e12);
    out[source] = { volume: Math.min(totalUnits, Math.round((baseUnits + extra) * 1e12) / 1e12), level: part.level, ...(part.trialSize !== undefined && { trialSize: part.trialSize }) };
    left = Math.max(0, left - extra);
  }
  for (const source of RELATE_SOURCES) {
    const part = parts[source];
    if (part?.shadow && Number.isFinite(part.volume) && part.volume > 0 &&
        Number.isInteger(part.level) && part.level >= 0 && part.level <= 15)
      out[source] = { volume: Math.max(baseUnits, Math.min(cap, part.volume)), level: part.level, shadow: true, ...(part.trialSize !== undefined && { trialSize: part.trialSize }) };
  }
  return out;
}

/**
 * Per-relation Auto search over configured depths and Active thresholds up to the configured increment. The scoring pass groups
 * historical positive/negative returns by their causal preceding loss streak, so candidate scoring is bounded and
 * does not replay every candidate against every order. A candidate must clear the configured PF and sample floor.
 */
function chooseAuto(rows: readonly number[], c: RelateAdjustmentConfig, stats: RelateSourceStats): RelateAutoChoice | null {
  const tail = rows;
  const floor = Math.max(c.minPf, 1.000001);
  if (tail.length < c.minTrades || !(stats.pf >= floor)) return null;

  const gpByStage = Array<number>(16).fill(0);
  const glByStage = Array<number>(16).fill(0);
  const nByStage = Array<number>(16).fill(0);
  const winByStage = Array<number>(16).fill(0);
  let priorStreak = 0;
  for (const r of tail) {
    const stage = Math.min(15, priorStreak);
    nByStage[stage]++;
    if (r > 0) { gpByStage[stage] += r; winByStage[stage]++; }
    else if (r < 0) glByStage[stage] -= r;
    priorStreak = r < 0 ? Math.min(15, priorStreak + 1) : 0;
  }

  const gpSuffix = Array<number>(17).fill(0);
  const glSuffix = Array<number>(17).fill(0);
  const nSuffix = Array<number>(17).fill(0);
  const winSuffix = Array<number>(17).fill(0);
  for (let stage = 15; stage >= 0; stage--) {
    gpSuffix[stage] = gpSuffix[stage + 1] + gpByStage[stage];
    glSuffix[stage] = glSuffix[stage + 1] + glByStage[stage];
    nSuffix[stage] = nSuffix[stage + 1] + nByStage[stage];
    winSuffix[stage] = winSuffix[stage + 1] + winByStage[stage];
  }

  let best: RelateAutoChoice | null = null;
  const stackCap = boundedStack(c.maxStack);
  // The configured increment is a ceiling. Larger ratios producing the
  // same capped ladder cannot improve the score.
  for (let tick = 1; tick <= Math.min(Math.round(c.ratio * 5), Math.max(1, Math.ceil((stackCap - 1) * 5))); tick++) {
    const ratio = tick / 5;
    const ladder = Array<number>(16).fill(1);
    for (let stage = 1; stage <= 15; stage++)
      ladder[stage] = Math.min(stackCap, ladder[stage - 1] * (1 + ratio));
    for (let steps = 2; steps <= c.steps; steps++) {
      const sizedGp = Array<number>(17).fill(0);
      const sizedGl = Array<number>(17).fill(0);
      for (let stage = 15; stage >= 0; stage--) {
        const volume = ladder[Math.min(stage, steps)];
        sizedGp[stage] = sizedGp[stage + 1] + gpByStage[stage] * volume;
        sizedGl[stage] = sizedGl[stage + 1] + glByStage[stage] * volume;
      }
      for (let activeStep = c.activeStep; activeStep <= Math.min(6, steps); activeStep++) {
        const n = nSuffix[activeStep];
        const gp = gpSuffix[activeStep];
        const gl = glSuffix[activeStep];
        const weightedGp = sizedGp[activeStep];
        const weightedGl = sizedGl[activeStep];
        if (n < c.minTrades || !Number.isFinite(gp) || !Number.isFinite(gl) ||
            !Number.isFinite(weightedGp) || !Number.isFinite(weightedGl)) continue;
        const pf = gl > 0 ? gp / gl : gp > 0 ? Infinity : 0;
        const positiveRate = winSuffix[activeStep] / n;
        if (!(pf >= floor) || !(gp > gl)) continue;
        const sizedPf = weightedGl > 0 ? weightedGp / weightedGl : weightedGp > 0 ? Infinity : 0;
        if (!(sizedPf >= floor) || !(weightedGp > weightedGl)) continue;
        const candidate = { ratio, steps, activeStep, pf, sizedPf, positiveRate, n };
        const stepDistance = Math.abs(steps - c.steps);
        const bestDistance = best ? Math.abs(best.steps - c.steps) : Infinity;
        const tiedSize = best && (sizedPf === best.sizedPf || Math.abs(sizedPf - best.sizedPf) <= 1e-10);
        if (!best || pf > best.pf || (pf === best.pf && (
          sizedPf > best.sizedPf + 1e-10 || (tiedSize && (
            positiveRate > best.positiveRate ||
            (positiveRate === best.positiveRate && ratio < best.ratio) ||
            (positiveRate === best.positiveRate && ratio === best.ratio && stepDistance < bestDistance) ||
            (positiveRate === best.positiveRate && ratio === best.ratio && stepDistance === bestDistance && steps < best.steps) ||
            (positiveRate === best.positiveRate && ratio === best.ratio && steps === best.steps && activeStep < best.activeStep)
          ))
        ))) best = candidate;
      }
    }
  }
  return best;
}

interface RelateTrialWindow {
  latestAt: number;
  revision: number;
  rows: RelateTrial[];
  revisions: number[];
}

interface RelateSummary {
  relations: number;
  qualified: number;
  closes: number;
  maxSample: number;
  shadowCloses: number;
}

/** Causal settled-order history for the Relate volume adjustment. Only accepted, closed entries are admitted. */
export class RelateBook {
  private readonly histories = new Map<string, number[]>();
  private readonly trials = new Map<string, RelateTrialWindow>();
  private readonly cachedStats = new Map<string, RelateSourceStats>();
  private readonly selected: readonly RelateSource[];
  private readonly tracked: readonly RelateSource[];
  private readonly totalWeight: number;
  private readonly previous = new Map<string, { volume: number; level: number; loss: boolean }>();
  private readonly autoCache = new Map<string, { revision: number; choice: RelateAutoChoice | null }>();
  private readonly keyRevisions = new Map<string, number>();
  private shadowCloses = 0;
  private readonly config: RelateAdjustmentConfig;

  constructor(config: RelateAdjustmentConfig) {
    this.config = config;
    this.selected = activeRelateSources(config);
    this.tracked = RELATE_SOURCES.filter(source => source === "config" || this.selected.includes(source));
    this.totalWeight = this.selected.reduce((sum, source) => sum + this.weight(source), 0);
  }

  private weight(source: RelateSource): number {
    const value = this.config.volumeFactors?.[source] ?? 1;
    return Number.isFinite(value) ? Math.min(8, Math.max(0, value)) : 0;
  }

  private recent(key: string, rows: readonly number[]): RelateSourceStats {
    const cached = this.cachedStats.get(key);
    if (cached) return cached;
    const stats = relateStats(rows);
    if (rows.length >= this.config.minTrades) this.cachedStats.set(key, Object.freeze(stats));
    return stats;
  }

  private recordPrevious(key: string, r: number, part: RelateParts[RelateSource], measured: boolean, base: number | undefined): void {
    if (!Number.isFinite(r)) this.previous.delete(key);
    else if (r >= 0) this.previous.set(key, { volume: 1, level: 0, loss: false });
    else {
      const recorded = part ?? { volume: base ?? NaN, level: 0 };
      const tolerance = Number.isFinite(base) ? Math.max(1, Math.abs(base!)) * 1e-10 : 0;
      if (measured && Number.isFinite(base) && (base ?? 0) > 0 && (base ?? 0) <= MAX_EXTERNAL_STACK &&
          Number.isFinite(recorded.volume) && recorded.volume > 0 &&
          recorded.volume <= MAX_EXTERNAL_STACK && Number.isInteger(recorded.level) && recorded.level >= 0 && recorded.level <= 15 &&
          recorded.volume + tolerance >= (base ?? Infinity) &&
          (recorded.level > 0 || Math.abs(recorded.volume - base!) <= tolerance))
        this.previous.set(key, { volume: recorded.volume, level: recorded.level, loss: true });
      else this.previous.delete(key);
    }
  }

  private recordTrial(key: string, e: RelateBookEntry, source: RelateSource): void {
    let window = this.trials.get(key);
    if (!window && e.closedAt !== undefined && Number.isFinite(e.closedAt)) {
      window = { latestAt: 0, revision: 0, rows: [], revisions: [] };
      this.trials.set(key, window);
    }
    if (!window) return;
    const revision = ++window.revision;
    const part = e.relateParts?.[source];
    if (e.closedAt !== undefined && Number.isFinite(e.closedAt) && e.closedAt >= window.latestAt) {
      window.latestAt = e.closedAt;
      if (e.relateMeasured === true && part && part.level > 0 &&
          part.trialSize !== undefined && Number.isFinite(part.trialSize) && part.trialSize >= 1) {
        window.rows.unshift([e.closedAt, part.level, Number.isFinite(e.r) ? e.r : null, part.trialSize]);
        window.revisions.unshift(revision);
      }
    }
    while (window.revisions.length && window.revisions.at(-1)! <= revision - this.config.lastN) {
      window.rows.pop();
      window.revisions.pop();
    }
  }

  add(e: RelateBookEntry): void {
    if (e.accepted !== true) return;
    const keys = sourceKeys(e);
    for (const source of this.tracked) {
      const key = keys[source];
      if (!key) continue;
      let rows = this.histories.get(key);
      if (!rows) this.histories.set(key, (rows = []));
      rows.push(Number.isFinite(e.r) ? e.r : NaN);
      this.recordTrial(key, e, source);
      if (rows.length > this.config.lastN) rows.splice(0, rows.length - this.config.lastN);
      this.recordPrevious(key, e.r, e.relateParts?.[source], e.relateMeasured === true, e.relateBase);
      const revision = (this.keyRevisions.get(key) ?? 0) + 1;
      this.keyRevisions.set(key, revision);
      this.autoCache.delete(key);
      this.cachedStats.delete(key);
    }
  }

  /** An entry skipped only by Relate Active advances its hypothetical steps, never accepted PF evidence. */
  advanceShadow(e: RelateBookEntry): void {
    if (e.accepted === true || e.relateMeasured !== true) return;
    const keys = sourceKeys(e);
    let observed = false;
    for (const source of this.selected) {
      const key = keys[source];
      const part = e.relateParts?.[source];
      if (!key || !part?.shadow) continue;
      this.recordPrevious(key, e.r, part, true, e.relateBase);
      observed = true;
    }
    if (observed) this.shadowCloses++;
  }

  private auto(key: string, rows: readonly number[], stats: RelateSourceStats): RelateAutoChoice | null {
    const cached = this.autoCache.get(key);
    const revision = this.keyRevisions.get(key) ?? 0;
    if (cached?.revision === revision) return cached.choice;
    const choice = chooseAuto(rows, this.config, stats);
    this.autoCache.set(key, { revision, choice });
    return choice;
  }

  /** Preview the uncensored volume calculation for diagnostics. */
  preview(x: RelateIdentity, base = 1): RelateDecision {
    return this.plan(x, base);
  }

  decide(x: RelateIdentity, base: number, before: number): RelateDecision {
    return this.plan(x, base, Number.isFinite(before) ? before : 0);
  }

  private plan(x: RelateIdentity, base: number, before?: number): RelateDecision {
    const levels: Partial<Record<RelateSource, number>> = {};
    const stats: Partial<Record<RelateSource, RelateSourceStats>> = {};
    const choices: Partial<Record<RelateSource, RelateAutoChoice>> = {};
    const cap = boundedStack(this.config.maxStack);
    if (!Number.isFinite(base) || !(base > 0))
      return { volume: 1, allowed: false, level: 0, levels, stats, choices, parts: {}, maxStack: cap };
    const baseUnits = Math.min(base, cap);
    const extras: Array<{ source: RelateSource; level: number; volume: number; activeStep: number;
      qualified: boolean; previousKnown: boolean; trialSize?: number }> = [];
    const keys = sourceKeys(x);
    const divisor = this.config.mode === "shared" ? this.totalWeight : 1;
    const minTrials = this.config.recoveryMinTrades ?? DEFAULT_RELATE_RECOVERY_TRADES;
    const maxDrawdown = this.config.recoveryMaxDrawdown ?? DEFAULT_RELATE_RECOVERY_DRAWDOWN;
    const timed = before !== undefined;
    let exactRecovery = false;
    const floor = Math.max(this.config.minPf, 1.000001);
    const exactKey = keys.config!;
    const own = this.recent(exactKey, this.histories.get(exactKey) ?? []);
    const exactQualified = own.n >= this.config.minTrades && own.pf >= floor;
    for (const source of this.tracked) {
      const key = keys[source];
      if (!key) continue;
      const rows = this.histories.get(key) ?? [];
      const recent = source === "config" ? own : this.recent(key, rows);
      stats[source] = recent;
      const selected = this.selected.includes(source);
      const choice = selected && exactQualified && this.config.auto ? this.auto(key, rows, recent) : null;
      if (choice) choices[source] = choice;
      const ratio = choice?.ratio ?? this.config.ratio;
      const steps = choice?.steps ?? this.config.steps;
      const activeStep = choice?.activeStep ?? this.config.activeStep;
      const eligible = selected && this.weight(source) > 0 && exactQualified && (this.config.auto
        ? choice !== null
        : recent.n >= this.config.minTrades && recent.pf >= floor);
      const evidence = this.trials.get(key);
      const prior = !timed || (evidence?.latestAt ?? 0) < before ? this.previous.get(key) : undefined;
      const progress = (timed || eligible) && prior?.loss;
      const level = progress ? Math.min(steps, prior.level + 1) : 0;
      const volume = progress
        ? Math.max(baseUnits, Math.min(cap, prior.level < steps ? prior.volume * (1 + ratio) : prior.volume))
        : baseUnits;
      const share = selected && this.weight(source) > 0 && divisor > 0 ? this.weight(source) / divisor : 1;
      const trialSize = timed && level > 0
        ? Math.min(cap, baseUnits + (volume - baseUnits) * share) / baseUnits : undefined;
      const proved = timed && exactQualified && recent.pf >= floor && level >= Math.max(1, activeStep) &&
        !!evidence && recoveryQualified(evidence.rows, level, before, 0, minTrials, floor, maxDrawdown);
      if (source === "config") exactRecovery = proved && level >= activeStep;
      const qualified = eligible && (!timed || exactRecovery && proved);
      levels[source] = level;
      extras.push({ source, level, volume, activeStep, qualified, previousKnown: !!prior, trialSize });
    }

    // Before a relation has qualified evidence and a known previous entry, base orders can build that evidence.
    const ready = extras.filter((x) => x.qualified && x.previousKnown);
    const admitted = ready.filter((x) => x.activeStep === 0 || x.level >= x.activeStep);
    // Relate Active is the relation's own lane: a ready relation below its active step adds nothing (its part is
    // recorded as shadow below, so its evidence keeps building), but it never vetoes the entry's own base volume —
    // Normal / Trailing / DCA / Axis keep trading their unit. Only an unknown base volume rejects (above).
    const allowed = true;
    const requested: RelateParts = {};
    let chosen = 0;
    for (const x of admitted) if (x.level > 0 && divisor > 0) {
      const extra = Math.max(0, x.volume - baseUnits) * this.weight(x.source) / divisor;
      requested[x.source] = { volume: baseUnits + extra, level: x.level,
        ...(x.trialSize !== undefined && { trialSize: x.trialSize }) };
      chosen += extra;
    }
    for (const x of ready)
      if (x.activeStep > 0 && x.level < x.activeStep)
        requested[x.source] = { volume: x.volume, level: x.level, shadow: true };
    if (timed) for (const x of extras) {
      if (!requested[x.source] && x.trialSize !== undefined)
        requested[x.source] = { volume: baseUnits * x.trialSize, level: x.level, shadow: true, trialSize: x.trialSize };
      else if (requested[x.source]?.shadow && x.trialSize !== undefined)
        requested[x.source]!.trialSize = x.trialSize;
    }
    const total = Math.min(cap, Math.round((baseUnits + chosen) * 1e12) / 1e12);
    const multiplier = total / base;
    return {
      // The supported ratio grid is in 0.2 increments; summing several independent sources can otherwise expose
      // values such as 2.5999999999999996 in execution and diagnostics. Keep deterministic decimal sizing.
      volume: this.config.enabled ? multiplier : 1,
      allowed,
      level: extras.reduce((sum, x) => sum + x.level, 0),
      levels,
      stats,
      choices,
      parts: this.config.enabled ? capRelateParts(requested, multiplier, cap / base, base) : {},
      maxStack: cap,
    };
  }

  /** Small bounded diagnostics for progress/status displays and deterministic tests. */
  summary(): RelateSummary {
    const work = this.summaryGen();
    for (;;) {
      const next = work.next();
      if (next.done) return next.value;
    }
  }

  *summaryGen(): Generator<number, RelateSummary> {
    let qualified = 0;
    let closes = 0;
    let maxSample = 0;
    let count = 0;
    for (const [key, rows] of this.histories) {
      closes += rows.length;
      maxSample = Math.max(maxSample, rows.length);
      if (rows.length >= this.config.minTrades &&
          (this.cachedStats.get(key) ?? relateStats(rows)).pf >= this.config.minPf) qualified++;
      if (++count % 128 === 0) yield -10;
    }
    return { relations: this.histories.size, qualified, closes, maxSample, shadowCloses: this.shadowCloses };
  }
}

export function relateBookOf(config: RelateAdjustmentConfig | undefined): RelateBook | null {
  return config?.enabled ? new RelateBook(config) : null;
}
