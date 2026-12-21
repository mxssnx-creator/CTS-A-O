import type { ValidationSummary } from "./sim/walkforward.ts";
import { validatedSetPf, type ValidatedSetPf } from "./validated-set-pf.ts";

/** Current passing sets' historical validation, separate from later processed/executed returns. */
export interface ValidationProgress {
  at: number;
  scope?: "modeled-processed-context";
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
  // Processed Main/Real/Exec windows only pass with a PF floor strictly above neutral.
  // A sub-neutral finite mean means the passing cohort is inconsistent; do not publish
  // it as validated progress. Base discovery can still have an explicitly lower floor.
  const processed = scope === "modeled-processed-context" || scope === "native-processed-context";
  if (processed && summary.passed > 0 && setPf && setPf.finiteSets > 0 &&
      (setPf.finiteMean === null || !(setPf.finiteMean > 1))) return null;
  return { at, ...(scope ? { scope } : {}), evaluated: summary.evaluated, passed: summary.passed, closes: summary.closes,
    pf: setPf?.pf ?? null, noLoss: setPf?.noLoss ?? false, setPf,
    pfBasis: setPf ? "validated-set-mean" : "unavailable",
    pooledPf: summary.passed > 0 && ratio !== null && Number.isFinite(ratio) ? ratio : null };
}
