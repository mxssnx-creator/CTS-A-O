import type { ValidationProgress } from "../../core/validation-progress.ts";
import { combineValidatedSetPf } from "../../core/validated-set-pf.ts";

/** The validation headline uses passing historical windows; execution results retain their own full cohort. */
export function validationCohortView(value?: ValidationProgress | null) {
  const cohort = value?.scope === "modeled-processed-context" ? "config × symbol × direction × Last-N paths" : "engine configs";
  const denominator = value?.eligible ?? value?.evaluated;
  const available = !!value && Number.isFinite(value.at) && value.at >= 0 &&
    [value.evaluated, value.passed, value.closes].every((n) => Number.isSafeInteger(n) && n >= 0) &&
    denominator !== undefined && Number.isSafeInteger(denominator) &&
    value.passed <= denominator && denominator <= value.evaluated && typeof value.noLoss === "boolean";
  if (!available) return { available: false, pf: null, pfText: "Unavailable", fraction: null, counts: "Unavailable", at: null, cohort,
    basisText: "Passing-set validation evidence unavailable" };
  const sets = value.pfBasis === "validated-set-mean" ? combineValidatedSetPf([value.setPf]) : null;
  const measured = value.passed > 0 && value.closes > 0 && sets?.sets === value.passed;
  const pf = measured ? sets.pf : null;
  const pfText = pf === null ? "Unavailable"
    : pf > 1 && pf.toFixed(2) === "1.00" ? "> 1.00" : pf.toFixed(2);
  const basisText = !sets || sets.sets !== value.passed ? "Per-set PF unavailable; legacy pooled scores are not used"
    : `${sets.finiteSets} finite PF sets · ${sets.noLossSets} no-loss sets · ${sets.unavailableSets} unknown; mean uses finite sets`;
  return { available: true, pf, pfText: measured && sets.noLoss ? "No losses" : pfText,
    fraction: denominator > 0 ? value.passed / denominator : null,
    counts: `${value.passed} / ${denominator}`, at: value.at, basisText, cohort };
}
