import { useState } from "react";
import type { BlockPolicy } from "../../../shared/cts-lastn/blocks";
import type { StageValidationProgress, ValidationProgress } from "../../core/validation-progress";
import { Empty, fmt, Panel } from "./ui";
import { validationCohortView } from "./validation-cohort";

const label = { base: "Base", validation: "Main", real: "Real", exec: "Exec", finalShort20: "Final Short 20" };
const windowLabel = ({ long, short, minimal, shortPolarity, minimalPolarity }: BlockPolicy) =>
  [long && `Long ${long}`, short && `Short ${short} ${shortPolarity}`, minimal && `Last ${minimal} ${minimalPolarity}`]
    .filter(Boolean).join(" · ");

type Row = { stage: keyof typeof label; progress: ValidationProgress | null; policy?: string };

function StageTable({ rows }: { rows: Row[] }) {
  return <div className="v2-table-wrap"><table className="v2-table">
    <thead><tr><th>Stage</th><th>Passing / evaluated</th><th>Passing share</th>
      <th>Validated set mean PF</th><th>Closes in passing windows</th><th>No-loss sets</th></tr></thead>
    <tbody>{rows.map(({ stage, progress, policy }) => {
      const view = validationCohortView(progress);
      return <tr key={JSON.stringify([stage, policy])}>
        <td>{label[stage]}{policy && <div className="v2-muted">{policy}</div>}</td>
        <td>{view.counts}</td><td>{fmt.frac(view.fraction)}</td><td>{view.pfText}</td>
        <td>{fmt.num(progress?.closes)}</td><td>{fmt.num(progress?.setPf?.noLossSets)}</td>
      </tr>;
    })}</tbody>
  </table></div>;
}

export function ProcessedStageProgress({ value }: { value?: StageValidationProgress | null }) {
  const [detail, setDetail] = useState(false);
  const scope = value?.coverageScope === "visible-config-symbol-direction-window-path"
    ? "exact config × symbol × direction × Last-N path" : "exact config × symbol × direction";
  return <Panel title="Stage validation" sub={value
    ? `${value.basis === "paper" ? "Paper" : "Modeled"} · ${fmt.time(value.at)} UTC · ${scope}`
    : undefined}>
    {value ? <>
      <StageTable rows={value.rows} />
      {Boolean(value.lanes?.length || value.windows.length) && <details onToggle={e => setDetail(e.currentTarget.open)}>
        <summary>Last-N policies</summary>
        {detail && <StageTable rows={[
          ...(value.lanes ?? []).map(row => ({
            ...row, policy: `${row.lane} · ${row.block ? windowLabel(row.block) : row.n ? `Last ${row.n}` : "Configured Base length"}`,
          })),
          ...value.windows.map(row => ({ ...row, policy: windowLabel(row.block) })),
        ]} />}
      </details>}
      <p className="v2-muted">PF uses the settled returns in each passing window. No-loss windows have no finite ratio. Executed returns appear in their own cohort.</p>
    </> : <Empty>Stage validation is unavailable.</Empty>}
  </Panel>;
}
