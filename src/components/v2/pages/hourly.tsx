import { useMemo, useState } from "react";
import { coreSim } from "../api-conn";
import { hasUnitReturnBasis, unitStatsPfText } from "../accounting";
import { validationCohortView } from "../validation-cohort";
import { STRATEGY_PRESETS } from "@/core/config";
import { EquityChart, RadialHours, SignedBars } from "../charts";
import {
  downloadFile,
  Empty,
  ErrorNote,
  fmt,
  Kpi,
  Line,
  Panel,
  pfTone,
  Pill,
  toCsv,
  tone,
  usePoll,
} from "../ui";

type Any = any;
const H = 3_600_000;

export function HourlyPage() {
  const { data, error } = usePoll(() => coreSim(), 8000);
  const [preset, setPreset] = useState("current");
  const d = data as Any;
  const sim = d?.sim;
  const presets = d?.presets?.presets ?? {};
  const view = preset === "current" ? sim : presets[preset];
  const basisAvailable = hasUnitReturnBasis(view?.stats);
  const hours = useMemo(
    () => (view?.hourly ?? []) as Array<{ t: number; net: number; n: number; pf: number }>,
    [view],
  );
  const steps = useMemo(() => new Map(((sim?.steps ?? []) as Any[]).map((s) => [s.t, s])), [sim]);
  // a preset view uses the preset sims' own window (as on Compare), the current view the engine's run
  const isPreset = preset !== "current";
  const processed = !isPreset && !!sim?.opts?.processedStages;
  const stageColumns = useMemo(() => {
    if (!processed) return [];
    const available = new Set([...steps.values()].flatMap(step =>
      (step.processedValidation ?? []).map((row: Any) => row.stage)));
    return ([["base", "Base"], ["validation", "Main"], ["real", "Real"], ["exec", "Exec"],
      ["finalShort20", "Final Short 20"]] as const).filter(([stage]) =>
        available.has(stage) || stage === "validation" || stage === "real");
  }, [processed, steps]);
  const startT = (isPreset ? (view?.startT ?? d?.presets?.startT) : sim?.startT) ?? 0;
  const endT = (isPreset ? (view?.endT ?? d?.presets?.endT) : sim?.endT) ?? 0;
  const lines = useMemo(() => {
    if (!basisAvailable && !processed) return [];
    const byT = new Map(hours.map((h) => [h.t, h]));
    const out: Array<{
      t: number;
      n: number;
      pf: number;
      net: number;
      cum: number;
      main: number;
      real: number;
      taken: number;
      skipped: number;
    }> = [];
    let cum = 0;
    for (let t = startT; t < endT; t += H) {
      const h = byT.get(t);
      cum += h?.net ?? 0;
      const st = steps.get(t);
      out.push({
        t,
        n: h?.n ?? 0,
        pf: h?.pf ?? 0,
        net: h?.net ?? 0,
        cum,
        main: st?.main ?? 0,
        real: st?.real ?? 0,
        taken: st?.taken ?? 0,
        skipped: st?.skipped ?? 0,
      });
    }
    return out;
  }, [basisAvailable, processed, hours, startT, endT, steps]);
  if (!d) return <>{error ? <ErrorNote error={error} /> : <Empty>Loading…</Empty>}</>;
  if (!sim) return <Empty>The first simulated run appears after the first compute.</Empty>;
  const s = view?.stats;
  return (
    <>
      <ErrorNote error={error} />
      <Panel
        title="Simulated run"
        sub={`${fmt.hour(startT)} → ${fmt.hour(endT)} UTC · ${processed ? "Each stage evaluates its own settled predecessor orders" : sim.opts.positionWindows ? `config selection uses completed positions: Main N ${sim.opts.positionWindows.main}, Real N ${sim.opts.positionWindows.real}, Entry N ${sim.opts.positionWindows.entry}; range/config overrides apply` : `each hour picks configs from the prior ${sim.opts.preH}h (and the long window), then trades the hour`}`}
        right={
          <>
            <select
              className="v2-select"
              value={preset}
              onChange={(e) => setPreset(e.target.value)}
              aria-label="Preset"
            >
              <option value="current">current settings</option>
              {Object.keys(presets).map((k) => (
                <option key={k} value={k}>
                  {STRATEGY_PRESETS[k]?.label ?? k}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="v2-btn"
              disabled={!basisAvailable}
              title={!basisAvailable ? "Unit-return history is unavailable" : undefined}
              onClick={() => downloadFile(`cts-hourly-${preset}.csv`, toCsv(lines), "text/csv")}
            >
              CSV
            </button>
          </>
        }
      >
        <div className="v2-grid v2-cols-6">
          <Kpi
            label="PF"
            value={basisAvailable ? unitStatsPfText(s) : "–"}
            className={basisAvailable ? pfTone(s?.pf) : "v2-muted"}
            sub={
              !basisAvailable
                ? "unit-return basis unavailable"
                : view?.stable
                  ? "stable"
                  : "not stable"
            }
          />
          <Kpi
            label="Net (Σ trade %)"
            value={basisAvailable ? fmt.pct(s?.net) : "–"}
            className={basisAvailable ? tone(s?.net) : "v2-muted"}
          />
          <Kpi
            label={view?.positions !== undefined ? "Positions / Orders" : "Orders"}
            value={
              view?.positions !== undefined
                ? `${fmt.num(view.positions)} / ${fmt.num(s?.n)}`
                : fmt.num(s?.n)
            }
            sub={`${fmt.num(s?.tph, 1)} orders per active hour`}
          />
          <Kpi
            label="Green hours"
            value={basisAvailable && s ? `${fmt.num(s.greenHours)}/${fmt.num(s.hours)}` : "–"}
            sub={basisAvailable ? fmt.ratio(s?.gh) : undefined}
          />
          <Kpi
            label="Worst hour"
            value={basisAvailable ? fmt.pct(s?.worstHour) : "–"}
            className="v2-down"
          />
          <Kpi
            label="DDT"
            value={basisAvailable ? fmt.h(s?.ddt) : "–"}
            sub={basisAvailable ? `MDD ${fmt.num(s?.mdd, 2)} Σ trade %` : undefined}
          />
        </div>
      </Panel>
      {!basisAvailable ? (
        <Empty>
          {processed && !view?.stats?.n ? "Funded PF is unavailable until an order settles."
            : "Unit-return history is unavailable for this saved view. Recompute the run or comparison to recover hourly PF and charts."}
        </Empty>
      ) : (
        <>
          <div className="v2-grid v2-cols-3">
            <Panel title="Hours" sub="radial: profit outward">
              {/* every hour of the window (an hour without closes as an empty slot, not left out) */}
              <RadialHours hours={lines} size={240} />
            </Panel>
            <Panel title="Cumulative" sub="Σ trade %" className="v2-span-2">
              <EquityChart
                series={[{ name: "net %", points: lines.map((l) => ({ t: l.t + H, v: l.cum })) }]}
                unit="%"
              />
            </Panel>
          </div>
          <Panel title="Net per hour" sub="Σ trade %">
            <SignedBars
              unit="%"
              data={lines.map((l) => ({
                k: fmt.hour(l.t).slice(6),
                v: l.net,
                tip: `${fmt.hour(l.t)} · ${l.n} closes · PF ${fmt.pf(l.pf)} · ${fmt.pct(l.net)} · cum ${fmt.pct(l.cum)}`,
              }))}
            />
          </Panel>
          <div className="v2-grid v2-cols-3">
            <Panel title="By sub-strategy">
              <div className="v2-lines">
                {Object.entries((view?.byKind ?? {}) as Record<string, Any>).map(([k, v]) => (
                  <Line
                    key={k}
                    k={k}
                    v={`n ${v.n} · PF ${fmt.pf(v.pf)} · ${fmt.pct(v.net)}`}
                    className={pfTone(v.pf)}
                  />
                ))}
              </div>
            </Panel>
            <Panel title="Skipped entries" sub="Real-stage rules">
              <div className="v2-lines">
                {Object.entries((view?.skips ?? {}) as Record<string, number>).map(([k, v]) => (
                  <Line key={k} k={k} v={fmt.num(v)} />
                ))}
              </div>
            </Panel>
            <Panel title="8h blocks" sub="stability">
              <div className="v2-lines">
                {((view?.blocks ?? []) as Any[]).map((b) => (
                  <Line
                    key={b.t}
                    k={fmt.hour(b.t)}
                    v={`n ${b.n} · PF ${fmt.pf(b.pf)} · ${fmt.pct(b.net)}`}
                    className={b.n ? pfTone(b.pf) : "v2-muted"}
                  />
                ))}
              </div>
            </Panel>
          </div>
        </>
      )}
      {(basisAvailable || processed) && (
        <Panel title="Hour by hour" sub={processed ? "Stage columns show passed / evaluated contexts and their historical PF at the start of the hour" : undefined} flush>
          <div className="v2-table-wrap">
            <table className="v2-table">
              <thead>
                <tr>
                  <th>hour (UTC)</th>
                  <th className="num">closes</th>
                  <th className="num">PF</th>
                  <th className="num">net</th>
                  <th className="num">cum</th>
                  {processed ? stageColumns.map(([stage, label]) => <th className="num" key={stage}>{label}</th>)
                    : <><th className="num">Main</th><th className="num">Real</th></>}
                  <th className="num">entries</th>
                  <th className="num">skipped</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {lines.map((l) => (
                  <tr key={l.t}>
                    <td>{fmt.hour(l.t)}</td>
                    <td className="num">{basisAvailable ? l.n : "–"}</td>
                    <td className={`num ${l.n ? pfTone(l.pf) : ""}`}>
                      {basisAvailable && l.n ? fmt.pf(l.pf) : "–"}
                    </td>
                    <td className={`num ${tone(l.net)}`}>{basisAvailable && l.n ? fmt.pct(l.net) : "–"}</td>
                    <td className={`num ${tone(l.cum)}`}>{basisAvailable ? fmt.pct(l.cum) : "–"}</td>
                    {processed ? stageColumns.map(([stage]) => {
                      const progress = steps.get(l.t)?.processedValidation?.find((row: Any) => row.stage === stage)?.progress;
                      const proof = validationCohortView(progress);
                      return <td className="num" key={stage}>
                          {proof.counts}{progress?.passed > 0 && proof.available && <div>{proof.pfText} PF</div>}
                      </td>;
                    }) : <>
                      <td className="num">{preset === "current" ? l.main : "–"}</td>
                      <td className="num">{preset === "current" ? l.real : "–"}</td>
                    </>}
                    <td className="num">{preset === "current" ? l.taken : "–"}</td>
                    <td className="num">{preset === "current" ? l.skipped : "–"}</td>
                    <td>
                      {basisAvailable && l.n ? (
                        l.net > 0 ? (
                          <Pill kind="ok">green</Pill>
                        ) : (
                          <Pill kind="bad">red</Pill>
                        )
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Panel>
      )}
    </>
  );
}
