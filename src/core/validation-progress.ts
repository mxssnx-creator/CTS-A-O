import type { ValidationSummary } from "./sim/walkforward.ts";
import { validatedSetPf, type ValidatedSetPf } from "./validated-set-pf.ts";
import type { ProcessedReplaySummary } from "./sim/processed-replay.ts";

/** Current passing sets' historical validation, separate from later processed/executed returns. */
export interface ValidationProgress {
  at: number;
  scope?: "modeled-processed-context" | "native-processed-context" | "post-base-validation";
  evaluated: number;
  passed: number;
  closes: number;
  pf: number | null;
  noLoss: boolean;
  pfBasis?: "validated-set-mean" | "unavailable";
  setPf?: ValidatedSetPf | null;
  /** Separately labeled diagnostic: weights each passing window by its gross loss. */
  pooledPf?: number | null;
}

export function validationProgressOf(summary: ValidationSummary | undefined, at: number,
  scope?: ValidationProgress["scope"]): ValidationProgress | null {
  if (!summary || !Number.isFinite(at) || !Number.isSafeInteger(summary.evaluated) ||
      !Number.isSafeInteger(summary.passed) || !Number.isSafeInteger(summary.closes) ||
      summary.evaluated < 0 || summary.passed < 0 || summary.passed > summary.evaluated || summary.closes < 0 ||
      !Number.isFinite(summary.gp) || !Number.isFinite(summary.gl) || summary.gp < 0 || summary.gl < 0)
    return null;
  const ratio = summary.gl > 0 ? summary.gp / summary.gl : null;
  const setPf = validatedSetPf(summary.setPf);
  if (setPf && setPf.sets !== summary.passed) return null;
  if (summary.setPf && !setPf) return null;
  // Post-Base/processed windows can only pass with a finite PF strictly above
  // neutral. A below-one set mean therefore signals broken cohort accounting; do
  // not publish it as validated progress. Unscoped Base diagnostics stay visible
  // because Micro Base discovery intentionally permits a sub-neutral floor.
  const processed = scope === "modeled-processed-context" || scope === "native-processed-context" ||
    scope === "post-base-validation";
  if (processed && summary.passed > 0) {
    // Every processed pass must carry its per-set proof. Missing or unavailable rows
    // are accounting failures; a finite cohort mean cannot hide them. An all-no-loss
    // cohort is the sole valid case without a finite numeric PF (PF is effectively ∞).
    if (!setPf || setPf.unavailableSets !== 0) return null;
    if (setPf.finiteSets === 0) {
      if (setPf.noLossSets !== summary.passed) return null;
    } else if (setPf.finiteMean === null || !(setPf.finiteMean > 1)) return null;
  }
  return { at, ...(scope ? { scope } : {}), evaluated: summary.evaluated, passed: summary.passed, closes: summary.closes,
    pf: setPf?.pf ?? null, noLoss: setPf?.noLoss ?? false, setPf,
    pfBasis: setPf ? "validated-set-mean" : "unavailable",
    pooledPf: summary.passed > 0 && ratio !== null && Number.isFinite(ratio) && ratio >= 0 ? ratio : null };
}

export type StageCoverageSource = Omit<ProcessedReplaySummary, "basis"> & { basis: "model" | "paper" };
export type StageValidationProgress = ReturnType<typeof stageValidationProgress>;

/** Transport current exact stage proofs without sending a restorable book or replaying raw candidates. */
export function stageValidationProgress(source: StageCoverageSource, includePolicies = true) {
  const { at, basis } = source;
  const scope = basis === "paper" ? "native-processed-context" : "modeled-processed-context";
  const baseToExec = ["base", "validation", "real", "exec"] as const;
  const stages = [...baseToExec, "finalShort20"] as const;
  const rows = stages.flatMap(stage => source[stage] ? [{
    stage, progress: validationProgressOf(source[stage].passingWindows, at, scope),
  }] : []);
  const lanes = includePolicies ? source.lanes?.flatMap(lane => baseToExec.flatMap(stage => lane[stage] ? [{
    lane: lane.id, stage, block: stage === "base" ? lane.policy.baseBlock : lane.policy.blocks?.[stage],
    n: stage === "base" ? undefined
      : stage === "validation" ? lane.policy.validationN : stage === "real" ? lane.policy.realN : lane.policy.execN,
    progress: validationProgressOf(lane[stage].passingWindows, at, scope),
  }] : [])) : undefined;
  const windows = includePolicies ? stages.flatMap(stage =>
    (source.windowGrid?.windows?.[stage] ?? []).map(window => ({
      stage, block: window.block, progress: validationProgressOf(window.passingWindows, at, scope),
    }))) : [];
  return { at, basis, coverageScope: source.coverageScope, rows, lanes, windows,
    activity: source.windowGrid?.activity };
}
