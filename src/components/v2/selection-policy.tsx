import type { Gates, RangeTag } from "@/core/domain/types";
import { baseMinPfOf, minPfOf } from "@/core/minimal-coord";

const ranges = [
  ["Micro", "mc"], ["Minimal", "mn"], ["Short", "sh"],
  ["General", "gn"], ["Long", "lg"], ["Low-Range", "lr"],
] as const satisfies readonly (readonly [string, RangeTag])[];

export function SelectionPolicy({ gates, excludedPairs, signalSources }: {
  gates: Pick<Gates, "minPf" | "rangeMinPf" | "baseMicroMinPf">;
  excludedPairs: number;
  signalSources: number;
}) {
  const floors = ranges.map(([label, tag]) => `${label} ${minPfOf(gates, tag).toFixed(2)}`);
  floors.push(`Signals ${minPfOf(gates, undefined, "sig-source").toFixed(2)}`);
  return (
    <div className="v2-muted">
      Micro Base {baseMinPfOf(gates, "mc").toFixed(2)} · Later PF floors before TP-step rules · {floors.join(" · ")}.
      {" "}{excludedPairs} excluded indication pairs · {signalSources} enabled signal sources.
    </div>
  );
}
