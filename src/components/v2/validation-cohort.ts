import type { ValidationProgress } from "../../core/validation-progress.ts";
import { combineValidatedSetPf } from "../../core/validated-set-pf.ts";

/** The validation headline uses passing historical windows; execution results retain their own full cohort. */
export function validationCohortView(value?: ValidationProgress | null) {
  const cohort = value?.scope === "modeled-processed-context" ? "modeled contexts"
    : value?.scope === "native-processed-context" ? "paper contexts" : "engine configs";
  const available = !!value && Number.isFinite(value.at) && value.at >= 0 &&
    [value.evaluated, value.passed, value.closes].every((n) => Number.isSafeInteger(n) && n >= 0) &&
    value.passed <= value.evaluated && typeof value.noLoss === "boolean";
  if (!available) return { available: false, pf: null, pfText: "Unavailable", fraction: null, fractionText: "–", counts: "Unavailable", at: null, cohort,
    basisText: "Passing-set validation evidence unavailable" };
  const sets = value.pfBasis === "validated-set-mean" ? combineValidatedSetPf([value.setPf]) : null;
  const measured = value.passed > 0 && value.closes > 0 && sets?.sets === value.passed;
  const pf = measured && sets.pf !== null && sets.pf > 1 ? sets.pf : null;
  const basisText = !sets || sets.sets !== value.passed ? "Per-set PF unavailable; legacy pooled scores are not used"
    : `${sets.finiteSets} finite PF sets · ${sets.noLossSets} no-loss sets · ${sets.unavailableSets} unknown; mean uses finite sets`;
  const fraction = value.evaluated > 0 ? value.passed / value.evaluated : null;
  const percent = fraction === null ? null : fraction * 100;
  const fractionText = percent === null ? "–" : percent > 0 && percent < 0.00001 ? "< 0.00001%"
    : `${percent.toFixed(percent > 0 && percent < 0.1 ? 5 : 2)}%`;
  return { available: true, pf, pfText: measured && sets.noLoss ? "No losses" : pf === null ? "Unavailable"
    : pf.toFixed(2) === "1.00" ? "> 1.00" : pf.toFixed(2),
    fraction, fractionText,
    counts: `${value.passed} / ${value.evaluated}`, at: value.at, basisText, cohort };
}
