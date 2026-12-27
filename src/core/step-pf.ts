/** CTS-G manual step policy. Distances are price PERCENT, not fractions or ATR multipliers. */
export interface StepPfRules { enabled: boolean; ratio: number; max: number; autoPfRatio?: number;
  mode?: "auto" | "manual"; maxStepPct?: number;
  byStep?: Record<string, number>; bySlRatio?: Record<string, number> }
/** Strength factor shared by the exact target-step floor and processed Auto PF; 3 is the factory neutral. */
export const DEFAULT_AUTO_PF_RATIO = 3;
export const DEFAULT_STEP_PF: StepPfRules = {
  enabled: true, ratio: 0.2, max: 2, mode: "auto", maxStepPct: 3.5, autoPfRatio: DEFAULT_AUTO_PF_RATIO,
};

/** Aliases of one numeric key cannot select different policies by insertion order. */
export function validateStepPfOverrides(rules: Partial<StepPfRules>): void {
  if (rules.mode !== undefined && !["auto", "manual"].includes(rules.mode)) throw new Error("Invalid step PF mode");
  if (rules.autoPfRatio !== undefined && (!Number.isFinite(rules.autoPfRatio) || rules.autoPfRatio < 1 || rules.autoPfRatio > 10 ||
      Math.abs(rules.autoPfRatio * 5 - Math.round(rules.autoPfRatio * 5)) > 1e-8))
    throw new Error("Auto PF factor must use 0.2 steps from 1 to 10");
  if (rules.maxStepPct !== undefined && (!Number.isFinite(rules.maxStepPct) || rules.maxStepPct < .05 ||
      rules.maxStepPct > 100 || Math.abs(rules.maxStepPct * 20 - Math.round(rules.maxStepPct * 20)) > 1e-8))
    throw new Error("Step PF maximum distance must use 0.05% increments between 0.05% and 100%");
  for (const [name, map] of [["step", rules.byStep], ["SL ratio", rules.bySlRatio]] as const) {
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

export function stepPfFloor(legacy: number, tpPercent: number | undefined, rules?: Partial<StepPfRules>, slRatio?: number): number {
  if (rules) validateStepPfOverrides(rules);
  if (!rules?.enabled || tpPercent === undefined || !Number.isFinite(tpPercent) || tpPercent <= 0) return legacy;
  const overrides: number[] = [];
  const exactStepKey = String(Math.round(tpPercent * 20 + 1e-8) / 2);
  for (const [map, key] of [[rules.byStep, exactStepKey], [rules.bySlRatio, slRatio == null ? "" : String(Math.round(slRatio * 1e8) / 1e8)]] as const) {
    if (!map) continue;
    const own = Object.entries(map).find(([k]) => Number(k) === Number(key) && key !== "");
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
