import type { ProcessedReplayCoverage, ProcessedReplaySummary } from "./sim/processed-replay.ts";
import type { ValidationSummary } from "./sim/walkforward.ts";
import { validatedSetPf, type ValidatedSetPf } from "./validated-set-pf.ts";

/** Current passing sets' historical validation, separate from later processed/executed returns. */
export interface ValidationProgress {
  at: number;
  scope?: "modeled-processed-context";
  evaluated: number;
  passed: number;
  /** Paths whose immediate predecessor is valid at this snapshot. */
  eligible?: number;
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
  let setPf = validatedSetPf(summary.setPf);
  if (setPf && setPf.sets !== summary.passed) return null;
  const economicsValid = scope !== "modeled-processed-context" || summary.passed === 0 ||
    (summary.gp > summary.gl && (ratio === null || ratio > 1) &&
      (setPf?.noLoss || (setPf?.pf !== null && (setPf?.pf ?? 0) > 1)));
  if (!economicsValid) setPf = null;
  return { at, ...(scope ? { scope } : {}), evaluated: summary.evaluated, passed: summary.passed, closes: summary.closes,
    pf: setPf?.pf ?? null, noLoss: setPf?.noLoss ?? false, setPf,
    pfBasis: setPf ? "validated-set-mean" : "unavailable",
    pooledPf: economicsValid && summary.passed > 0 && ratio !== null && Number.isFinite(ratio) ? ratio : null };
}

export function processedStageValidationOf(replay?: ProcessedReplaySummary) {
  if (!replay) return null;
  const view = (stage?: ProcessedReplayCoverage) => {
    if (!stage) return null;
    const validated = validationProgressOf(stage.passingWindows, replay.at, "modeled-processed-context");
    return validated && { ...validated, eligible: stage.contexts - (stage.parentBlocked ?? 0) };
  };
  return { main: view(replay.validation), real: view(replay.real), exec: view(replay.exec),
    final: view(replay.finalShort20) };
}
