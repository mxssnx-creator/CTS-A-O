/** CTS-G manual step policy. Distances are price PERCENT, not fractions or ATR multipliers. */
export interface StepPfRules { enabled: boolean; ratio: number; max: number; autoPfRatio?: number;
  mode?: "auto" | "manual"; maxStepPct?: number;
  byStep?: Record<string, number>; bySlRatio?: Record<string, number>;
  /** Exact step floors of ONE range (key = TP step in 0.1 %, half steps allowed): its own value stands in for the shared `byStep` value. */
  byRange?: Partial<Record<StepPfScope, Record<string, number>>>;
  /** Exact step floors of ONE strategy type, layered by typedMinPfOf as Gates.typeMinPf is. */
  byType?: Partial<Record<StepPfType, Record<string, number>>> }
/** The independent economic ranges a step floor can belong to. */
export const STEP_PF_SCOPES = ["wide", "micro", "minimal", "minimalPlus", "short", "general", "long", "lowRange", "signals", "exit"] as const;
export type StepPfScope = (typeof STEP_PF_SCOPES)[number];
/** The strategy types that carry an own PF floor. Block raises volume on another type's lane and has none. */
export const STEP_PF_TYPES = ["normal", "trailing", "trailing-only", "exit", "dca", "dca-active", "axis"] as const;
export type StepPfType = (typeof STEP_PF_TYPES)[number];
/** Strength factor shared by the exact target-step floor and processed Auto PF; 3 is the factory neutral. */
export const DEFAULT_AUTO_PF_RATIO = 3;
export const DEFAULT_STEP_PF: StepPfRules = {
  enabled: true, ratio: 0.2, max: 2, mode: "auto", maxStepPct: 3.5, autoPfRatio: DEFAULT_AUTO_PF_RATIO,
};

/** The TP step a target belongs to, on the 0.05 % grid in units of 0.1 % (0.15 % = 1.5); `tpPercent` is a percent.
 *  The shared, per-range and per-type PF floors and every hold map use this one definition. */
export const stepIndexOf = (tpPercent: number): number => Math.round(tpPercent * 20 + 1e-8) / 2;
/** The value a step map holds for this target (numeric keys: "8" and "08" are the same step). */
export function stepValueOf(map: Record<string, number> | undefined, tpPercent: number | undefined): number | undefined {
  if (!map || tpPercent === undefined || !Number.isFinite(tpPercent) || tpPercent <= 0) return undefined;
  const step = stepIndexOf(tpPercent);
  for (const key in map) if (Number(key) === step) return map[key];
  return undefined;
}

/** One group's hold limits (minutes): the TP step's own, and the Trailing cells' own over all and per step. */
export interface StepHoldLimits { maxHoldByStep?: Record<string, number>; trailMaxHoldMin?: number; trailMaxHoldByStep?: Record<string, number>;
  trailOnlyMaxHoldMin?: number; trailOnlyMaxHoldByStep?: Record<string, number> }
/** The own limit of one cell in minutes, most specific first; undefined = the group's shared hold. 0 = not set. */
export function stepHoldOf(limits: StepHoldLimits | undefined, tpPercent: number, trailing = false): number | undefined {
  if (!limits) return undefined;
  return (trailing ? stepValueOf(limits.trailMaxHoldByStep, tpPercent) || limits.trailMaxHoldMin : undefined)
    || stepValueOf(limits.maxHoldByStep, tpPercent) || undefined;
}

/** Trailing-only's own limit in minutes; it has no target, so its step is its trailing distance (as in the PF policy). */
export function trailOnlyHoldOf(limits: StepHoldLimits | undefined, trailPercent: number): number | undefined {
  return limits && (stepValueOf(limits.trailOnlyMaxHoldByStep, trailPercent) || limits.trailOnlyMaxHoldMin) || undefined;
}

/** Settings check of a maximum-hold map (key = TP step in 0.1 % of price, value = whole minutes). */
export function validateHoldByStep(map: unknown, name: string): void {
  if (map === undefined) return;
  if (!map || typeof map !== "object" || Array.isArray(map)) throw new Error(`${name} max hold per TP step: an object per step`);
  const seen = new Set<number>();
  for (const [key, minutes] of Object.entries(map)) {
    const step = Number(key);
    if (!key.trim() || !Number.isInteger(step * 2) || step < 0.5 || step > 200)
      throw new Error(`${name} max hold per TP step: step ${key} must be 0.5–200 in half steps (1 = 0.1 %)`);
    if (seen.has(step)) throw new Error(`${name} max hold per TP step: duplicate step ${key}`);
    seen.add(step);
    if (!Number.isInteger(minutes) || (minutes as number) < 1 || (minutes as number) > 1440)
      throw new Error(`${name} max hold per TP step: 1–1440 whole minutes`);
  }
}

/** Settings check of a group's own hold limits (StepHoldLimits). */
export function validateHoldLimits(group: StepHoldLimits, name: string): void {
  validateHoldByStep(group.maxHoldByStep, name);
  validateHoldByStep(group.trailMaxHoldByStep, `${name} Trailing`);
  validateHoldByStep(group.trailOnlyMaxHoldByStep, `${name} Trailing-only`);
  for (const [kind, min] of [["Trailing", group.trailMaxHoldMin], ["Trailing-only", group.trailOnlyMaxHoldMin]] as const)
    if (min !== undefined && (!Number.isInteger(min) || min < 0 || min > 1440))
      throw new Error(`${name} ${kind} max hold: 0–1440 whole minutes`);
}

/** Aliases of one numeric key cannot select different policies by insertion order. */
export function validateStepPfOverrides(rules: Partial<StepPfRules>): void {
  if (rules.mode !== undefined && !["auto", "manual"].includes(rules.mode)) throw new Error("Invalid step PF mode");
  if (rules.autoPfRatio !== undefined && (!Number.isFinite(rules.autoPfRatio) || rules.autoPfRatio < 1 || rules.autoPfRatio > 10 ||
      Math.abs(rules.autoPfRatio * 5 - Math.round(rules.autoPfRatio * 5)) > 1e-8))
    throw new Error("Auto PF factor must use 0.2 steps from 1 to 10");
  if (rules.maxStepPct !== undefined && (!Number.isFinite(rules.maxStepPct) || rules.maxStepPct < .05 ||
      rules.maxStepPct > 100 || Math.abs(rules.maxStepPct * 20 - Math.round(rules.maxStepPct * 20)) > 1e-8))
    throw new Error("Step PF maximum distance must use 0.05% increments between 0.05% and 100%");
  if (rules.byRange !== undefined) {
    if (!rules.byRange || typeof rules.byRange !== "object" || Array.isArray(rules.byRange)) throw new Error("Invalid step/SL PF policy");
    for (const scope of Object.keys(rules.byRange))
      if (!(STEP_PF_SCOPES as readonly string[]).includes(scope)) throw new Error(`step PF: unknown range ${scope}`);
  }
  if (rules.byType !== undefined) {
    if (!rules.byType || typeof rules.byType !== "object" || Array.isArray(rules.byType)) throw new Error("Invalid step/SL PF policy");
    for (const kind of Object.keys(rules.byType))
      if (!(STEP_PF_TYPES as readonly string[]).includes(kind)) throw new Error(`step PF: unknown strategy type ${kind}`);
  }
  for (const [name, map] of [["step", rules.byStep], ["SL ratio", rules.bySlRatio],
    ...[...Object.values(rules.byRange ?? {}), ...Object.values(rules.byType ?? {})].map(own => ["step", own] as const)] as const) {
    if (map === undefined) continue;
    if (!map || typeof map !== "object" || Array.isArray(map)) throw new Error("Invalid step/SL PF policy");
    const seen = new Set<number>();
    for (const [key, value] of Object.entries(map)) {
      const n = Number(key);
      if (!key.trim() || !Number.isFinite(n) || (name === "step" ? n < 0 || Math.abs(n * 2 - Math.round(n * 2)) > 1e-8 : n <= 0) ||
          seen.has(n) || !Number.isFinite(value) || value <= 1 || value > 100)
        throw new Error("Invalid step/SL PF policy");
      seen.add(n);
    }
  }
}

export function stepPfFloor(legacy: number, tpPercent: number | undefined, rules?: Partial<StepPfRules>, slRatio?: number, scope?: StepPfScope): number {
  if (rules) validateStepPfOverrides(rules);
  if (!rules?.enabled || tpPercent === undefined || !Number.isFinite(tpPercent) || tpPercent <= 0) return legacy;
  const overrides: number[] = [];
  // Minimal Plus trades Minimal's selected cells: without a value of its own it keeps Minimal's
  const step0 = stepValueOf(scope && rules.byRange?.[scope], tpPercent) ??
    (scope === "minimalPlus" ? stepValueOf(rules.byRange?.minimal, tpPercent) : undefined) ?? stepValueOf(rules.byStep, tpPercent);
  if (step0 !== undefined) overrides.push(step0);
  if (rules.bySlRatio && slRatio != null) {
    const key = Math.round(slRatio * 1e8) / 1e8;
    const own = Object.entries(rules.bySlRatio).find(([k]) => Number(k) === key);
    if (own) overrides.push(own[1]);
  }
  if (overrides.length) return Math.max(legacy, ...overrides);
  if (rules.mode === "manual") return legacy;
  const ratio = typeof rules.ratio === "number" && Number.isFinite(rules.ratio)
    ? Math.max(0.1, Math.min(1.5, Math.round(rules.ratio * 20) / 20)) : DEFAULT_STEP_PF.ratio;
  const cap = typeof rules.max === "number" && Number.isFinite(rules.max)
    ? Math.max(1, Math.min(2, rules.max)) : DEFAULT_STEP_PF.max;
  const step = Math.max(0.05, Math.min(rules.maxStepPct ?? 3.5, Math.floor(tpPercent * 20 + 1e-9) / 20));
  const strength = (rules.autoPfRatio ?? DEFAULT_AUTO_PF_RATIO) / DEFAULT_AUTO_PF_RATIO;
  const relational = legacy + step * ratio * strength;
  return Math.max(legacy, Math.min(cap, Math.round(relational * 1e6) / 1e6));
}

export function protectStepPct(p: { tp: number; trail: number; trailOnly?: boolean }): number {
  return (p.trailOnly ? p.trail : p.tp) * 100;
}

/** The effective configured stop after cost/minimum-distance adjustment, relative to its own TP. */
export function protectSlRatio(p: { tp: number; sl: number }): number | undefined {
  return Number.isFinite(p.tp) && p.tp > 0 && Number.isFinite(p.sl) && p.sl > 0 ? p.sl / p.tp : undefined;
}
