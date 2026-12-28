import { DEFAULT_AUTO_SL, DEFAULT_FINE_AUTO_SL, DEFAULT_SIGNAL_AUTO_SL, slRatioCandidates, type AutoSlRatios } from "@/core/sl-ratios";
import {BlockPolicyFields} from "../../../../shared/cts-lastn/fields";
import { DEFAULT_POSITION_WINDOWS, checkPositionWindows, type PositionWindows } from "@/core/position-windows";
import {dcaTacticConfigs,dcaTacticId,DCA_TACTIC_GRID} from "@/core/indications/dca-tactic";
import {VolumeRatioSliders} from "../../../../shared/cts-volume/sliders.tsx";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { progressText } from "@/core/progress";
import { SIGNAL_VALID_LAST_N } from "@/core/signal-policy";
import { roundTripCostFromFees, DEFAULT_MODEL_FEES, MAX_MODEL_RT_COST } from "@/core/model-cost";
import { MICRO_CONFIG_IDS, MICRO_METHODS } from "@/core/indications/micro-family";
import { DEFAULT_LOW_RANGE_GRID, LOW_RANGE_IDS } from "@/core/indications/low-range";
import { sizeText } from "@/core/live-labels";
import { TACTIC_TECHNIQUES } from "@/core/indications/tactic";
import {
  breakFocusCoverage,
  includeIndicationsInFocus,
  indicationFocusCoverage,
  indicationKindLabel,
  includeBreakInFocus,
  includeRelateInFocus,
  includeTacticInFocus,
  includeMicroInFocus,
  microFocusCoverage,
  relateFocusCoverage,
  tacticFocusCoverage,
} from "../indication-ui";
import { coreSettings, coreStatus, saveCoreSettings } from "../api-conn";
import { keepEdits } from "../keep-edits";
import { signalConfigCounts } from "../signal-units";
import { signalProgressCounts } from "../progression";
import {
  DEFAULT_BLOCK,
  DEFAULT_SETTINGS,
  GATE_PRESETS,
  MAX_DDT_CHOICES,
  GENERAL_RANGE,
  LONG_RANGE,
  MAX_EXCHANGE_POSITIONS,
  MAX_EXTERNAL_STACK,
  MICRO_RANGE,
  MIN_PF_CHOICES,
  MINIMAL_PLUS_RANGE,
  MINIMAL_RANGE,
  RANGE_GATE,
  SHORT_RANGE,
  STRATEGY_PRESETS,
  SYMBOL_RANK_CHOICES,
} from "@/core/config";
import { INDICATION_KINDS, type AxisRange, type RelateSource } from "@/core/domain/types";
import { BREAK_CONFIG_IDS } from "@/core/indications/break-config";
import { INVERSE_CONFIG_IDS } from "@/core/indications/inverse-config";
import {
  RELATE_CONFIG_IDS,
  RELATE_MODES,
  RELATE_PROFILES,
  RELATE_SUBSETS,
} from "@/core/indications/relate";
import { microNetTps, microPriceTp, microStopRatios, RANGE_LABEL, RANGE_OWN_BASE } from "@/core/minimal-coord";
import { RT_COST } from "@/core/model-cost";
import { DEFAULT_PRICE_DISTANCE_GRID, PRICE_DISTANCE_RANGES, type PriceDistanceGrid } from "@/core/price-distance-grid";
import { blockRatioOf, blockStackCap, stepRaise } from "@/core/sim/block";
import { defaultProcessedReplayPolicy, processedLanes, requiresOppositeMainSource, type ProcessedReplayPolicy } from "@/core/sim/processed-replay";
import { MAX_RECALC, PROCESSED_AUTO_PF_RECALC_EVERY, PROCESSED_AUTO_PF_SAMPLES } from "@/core/sim/processed-set";
import { DEFAULT_AUTO_PF_RATIO } from "@/core/step-pf";
import { DEFAULT_SIGNALS, SIGNAL_COUNT_CHOICES, SIGNAL_SOURCES, signalSourceEnabled } from "@/core/signal-config";
import { SIGNAL_COORDINATION_RATIOS } from "@/core/signal-coordination";
import { Confirm, downloadFile, Empty, ErrorNote, fmt, Panel, Pill, Switch, usePoll } from "../ui";

const TACTIC_IDS = TACTIC_TECHNIQUES.flatMap((technique) =>
  ["s", "m"].map((range) => `tactic-${technique.id}-${range}`),
);
const RELATE_IDS = RELATE_CONFIG_IDS;
const BREAK_IDS = BREAK_CONFIG_IDS;

function InverseFocusInfo(props: { focus: string[]; pinned: string[]; disabled: boolean; onInclude: () => void }) {
  const coverage = indicationFocusCoverage(props.focus, INVERSE_CONFIG_IDS, props.pinned);
  return <div className="v2-lines" style={{ gap: 8 }}>
    <div className={props.disabled || !coverage.covered ? "v2-warn" : "v2-muted"} style={{ fontSize: "var(--v-fs-xs)" }}>
      {props.disabled ? "Inverse indication type is off. " : ""}
      {coverage.covered}/{coverage.total} Inverse variants represented; {coverage.full}/{coverage.total} cover every selected 1/5/15m lane.
    </div>
    <button type="button" className="v2-btn" disabled={!props.disabled && coverage.full === coverage.total} onClick={props.onInclude}>
      Include Inverse in Base focus
    </button>
    <div className="v2-muted" style={{ fontSize: "var(--v-fs-xs)" }}>
      Opposite states and confirmed turns of 19 known indications; 48 math/market variants over 10/20/40/80 bars,
      including fast RSI and volume-weighted mean turns, 16 Micro variants and 12 BTC/ETH pair comparisons. Micro uses its own range; other variants use
      Minimal, Short, General and Long with the configured TP/SL and trailing cells.
      Follow trades the inverted direction. Each source, profile, timeframe, range and protection config
      qualifies independently at PF ≥ 1.1 or the stricter configured floor. Market variants need multiple symbols.
      Save to apply; adding a candidate does not establish profitability.
    </div>
  </div>;
}

function MicroFocusInfo(props: {
  focus: string[];
  pinned: string[];
  disabled: boolean;
  onInclude: () => void;
}) {
  const coverage = microFocusCoverage(props.focus, MICRO_CONFIG_IDS, props.pinned);
  return (
    <div className="v2-lines" style={{ gap: 8 }}>
      <div className={props.disabled || coverage.covered === 0 ? "v2-warn" : "v2-muted"}>
        Micro:{" "}
        {props.disabled ? "off" : `${coverage.covered}/${coverage.total} variants in Base focus`}.
        {MICRO_METHODS.length} independent techniques/combinations, two profiles, seven 1/5/15m subsets.
      </div>
      <button
        type="button"
        className="v2-btn"
        disabled={!props.disabled && coverage.full === coverage.total}
        onClick={props.onInclude}
      >
        Include Micro in Base focus
      </button>
      <div className="v2-muted">
        Micro, Minimal and Short retain independent TP/SL/trailing evaluations; Exit has a separate
        source switch. Each higher timeframe uses completed bars. Save to apply.
      </div>
    </div>
  );
}

function TacticFocusInfo(props: {
  focus: string[];
  pinned: string[];
  disabled: boolean;
  onInclude: () => void;
}) {
  const coverage = tacticFocusCoverage(props.focus, TACTIC_IDS, props.pinned);
  return (
    <div className="v2-lines" style={{ gap: 8 }}>
      <div
        className={props.disabled || coverage.covered === 0 ? "v2-warn" : "v2-muted"}
        style={{ fontSize: "var(--v-fs-xs)" }}
      >
        {props.disabled ? "Tactic indication type is off. " : ""}
        {coverage.all
          ? `Focus includes all ${coverage.total} Tactic indication variants.`
          : coverage.covered === 0
            ? "Base focus and pinned pairs include no Tactic pairs, so Base has no Tactic configurations to evaluate."
            : `Base focus and pinned pairs represent ${coverage.covered}/${coverage.total} Tactic variants; ${coverage.full}/${coverage.total} include Follow on every selected timeframe lane.`}
      </div>
      <button
        type="button"
        className="v2-btn"
        disabled={!props.disabled && coverage.full === coverage.total}
        onClick={props.onInclude}
      >
        Include Tactic in Base focus
      </button>
      <div className="v2-muted" style={{ fontSize: "var(--v-fs-xs)" }}>
        Adds the ten Follow Tactic bases to an explicit Focus and enables the type. Other pairs stay
        selected; an empty Focus already includes all indications. Save to apply.
      </div>
    </div>
  );
}

function RelateFocusInfo(props: {
  focus: string[];
  pinned: string[];
  disabled: boolean;
  onInclude: () => void;
}) {
  const coverage = relateFocusCoverage(props.focus, RELATE_IDS, props.pinned);
  return (
    <div className="v2-lines" style={{ gap: 8 }}>
      <div
        className={props.disabled || coverage.covered === 0 ? "v2-warn" : "v2-muted"}
        style={{ fontSize: "var(--v-fs-xs)" }}
      >
        {props.disabled ? "Relate indication type is off. " : ""}
        {coverage.all
          ? `Focus includes all ${coverage.total} Relate variants.`
          : coverage.covered === 0
            ? "Base focus and pinned pairs include no Relate candidates, so Base has no Relate configurations to evaluate."
            : `Base focus and pinned pairs represent ${coverage.covered}/${coverage.total} Relate variants; ${coverage.full}/${coverage.total} include Follow on their anchored timeframe lane.`}
      </div>
      <button
        type="button"
        className="v2-btn"
        disabled={!props.disabled && coverage.full === coverage.total}
        onClick={props.onInclude}
      >
        Include Relate in Base focus
      </button>
      <div className="v2-muted" style={{ fontSize: "var(--v-fs-xs)" }}>
        Adds the 40 1/5/15m relation variants to an explicit Focus and enables the type. Standard
        variants follow each range's timeframe minimum (Short defaults to 15m); Micro aliases are
        eligible for Micro and Minimal under the grid rules. Each runs on its own anchor lane and
        reads only completed higher-timeframe bars.
      </div>
    </div>
  );
}

function BreakFocusInfo(props: {
  focus: string[];
  pinned: string[];
  disabled: boolean;
  onInclude: () => void;
}) {
  const coverage = breakFocusCoverage(props.focus, BREAK_IDS, props.pinned);
  return (
    <div className="v2-lines" style={{ gap: 8 }}>
      <div
        className={props.disabled || coverage.covered === 0 ? "v2-warn" : "v2-muted"}
        style={{ fontSize: "var(--v-fs-xs)" }}
      >
        {props.disabled ? "Break indication type is off. " : ""}
        {coverage.all
          ? `Focus includes all ${coverage.total} Break configurations.`
          : coverage.covered === 0
            ? "Base focus and pinned pairs include no Break candidates, so Base has no Break configurations to evaluate."
            : `Base focus and pinned pairs represent ${coverage.covered}/${coverage.total} Break configurations; ${coverage.full}/${coverage.total} include Follow on every anchored timeframe lane.`}
      </div>
      <button
        type="button"
        className="v2-btn"
        disabled={!props.disabled && coverage.full === coverage.total}
        onClick={props.onInclude}
      >
        Include Break in Base focus
      </button>
      <div className="v2-muted" style={{ fontSize: "var(--v-fs-xs)" }}>
        Adds 120 exact Donchian, squeeze and retest configurations across seven 1/5/15m subsets,
        24/48-bar drawdown windows and two activity profiles. Each runs on its own anchor lane;
        Micro aliases follow the Micro/Minimal grid rules.
      </div>
    </div>
  );
}

const AXIS_RANGES: AxisRange[] = ["atr", "linear", "geo", "fib", "volume"];

/** Mainnet (bingx-x01) floors the runtime enforces on save (MAINNET_LAST_N / MAINNET_VALID_LAST_N in runtime.server.ts). */
const MAINNET_CONN = "bingx-x01";
const MAINNET_LAST_N = 25;
const MAINNET_VALID_LAST_N = 12;
const MAINNET_SIGNAL_VALID_LAST_N = SIGNAL_VALID_LAST_N;
/** DCA targets the engine uses while none are set (walkforward.ts dcaProtects). */
const DCA_TP_DEFAULT = [0.008, 0.012, 0.026, 0.035];
/** Live strategy-kind choices (live.kinds; "" = every kind). A saved list that is none of these shows as custom. */
const LIVE_KIND_CHOICES: ReadonlyArray<readonly [string, string]> = [
  ["", "all kinds"],
  ["trailing", "Trailing with TP"],
  ["trailing-only", "Trailing only · no TP"],
  ["trailing,trailing-only", "Both trailing types"],
  ["normal", "Normal only"],
  ["normal,trailing", "Normal + trailing with TP"],
  ["normal,trailing,trailing-only", "Normal + both trailing types"],
  ["axis", "Axis only"],
  ["dca,dca-active", "DCA only"],
];
/** Ranges the live control can leave out (live.excludeRanges, settings-check). */
const LIVE_RANGE_CHOICES: ReadonlyArray<readonly [string, string]> = [
  ["wide", "Wide"],
  ["mc", "Micro"],
  ["mn", "Minimal"],
  ["mp", "Minimal plus"],
  ["sh", "Short"],
  ["gn", "General"],
  ["lg", "Long"],
];
/** Leverage choices (any fixed 1–150× is accepted; the exchange caps it per symbol). */
const LEVERAGE_CHOICES = [1, 2, 3, 5, 10, 20, 25, 50, 75, 100, 125, 150];

type Any = any;

/** A min / max pair (both inside lo…hi, max never below min). */
function Span(props: {
  label: string;
  hint?: string;
  value: readonly [number, number] | readonly number[];
  lo: number;
  hi: number;
  step?: number;
  onChange: (v: [number, number]) => void;
}) {
  const a = props.value[0] ?? props.lo;
  const b = props.value[1] ?? props.hi;
  return (
    <Field label={props.label} hint={props.hint}>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 6 }}>
        <Num
          step={props.step}
          min={props.lo}
          max={props.hi}
          value={a}
          onChange={(v) => props.onChange([v, Math.max(v, b)])}
        />
        <Num
          step={props.step}
          min={props.lo}
          max={props.hi}
          value={b}
          onChange={(v) => props.onChange([Math.min(a, v), v])}
        />
      </div>
    </Field>
  );
}

/** A switch with a bold title and a short help line (the page's toggle-row pattern). */
function SwitchRow(props: {
  label: string;
  title: string;
  help: string;
  checked: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <div style={{ display: "flex", gap: 10, alignItems: "center" }}>
      <Switch label={props.label} checked={props.checked} onChange={props.onChange} />
      <div style={{ minWidth: 0 }}>
        <div style={{ fontWeight: 600 }}>{props.title}</div>
        <div className="v2-muted" style={{ fontSize: "var(--v-fs-xs)" }}>
          {props.help}
        </div>
      </div>
    </div>
  );
}

const BLOCK_SOURCE_HELP: Array<[string, string]> = [
  ["config", "the configuration's own closes (default: config-wide, every symbol and side; or per symbol × side, see Config scope); no other configuration moves it"],
  ["lane", "the same configuration's own symbol × direction closes (its lane); no other configuration moves it"],
  ["overall", "pooled: all orders in the selected Real history; only completed executions with an exit contribute"],
  ["symbol", "same symbol × direction; long and short have separate histories and stacks"],
  ["direction", "same direction across symbols; long and short are judged separately"],
  [
    "indication",
    "exact indication ID × timeframe lane × direction; sibling indications and lanes stay independent",
  ],
  ["type", "pooled: same strategy type (Normal, Trailing, DCA, Axis)"],
  ["range", "pooled: same range (Micro, Minimal, Short, General, Long, Wide) × direction"],
];

const RELATE_SOURCE_HELP: Array<[RelateSource, string]> = [
  ["config", "exact config × symbol × direction; each config set has its own executed-close record"],
  ["overall", "all accepted Real executions with exits across the Active book"],
  ["symbol", "same symbol and direction; long and short remain separate"],
  ["direction", "same direction across symbols; long and short remain separate"],
  ["indication", "exact indication and timeframe lane × direction"],
  ["strategy", "same Normal, Trailing, DCA, Axis, or Exit strategy × direction"],
  ["coordination", "coordination family × direction; ordinary configurations stay in their own group"],
  ["range", "same Wide, Micro, Minimal, Short, or other range × direction"],
];

/** Block sources and how their levels combine (shared = strongest, additive = sum, overall = each its own Block). */
export function BlockSources(props: {
  block: {
    sources?: Record<string, boolean | undefined>;
    mode?: string;
    historySource?: string;
    configScope?: string;
    auto?: { enabled?: boolean; n?: number; min?: number; pf?: number; scope?: string; requireSample?: boolean; recheckEvery?: number };
  };
  set: (path: string[], v: unknown) => void;
}) {
  const src = props.block.sources ?? {};
  const on = (k: string) => (k === "config" ? src.config !== false : !!src[k]);
  const auto = props.block.auto ?? {};
  return (
    <div className="v2-lines" style={{ gap: 6, marginTop: 8 }}>
      <div style={{ fontWeight: 600, marginTop: 4 }}>Auto evaluation per relation and block count</div>
      <div className="v2-muted" style={{ fontSize: "var(--v-fs-xs)" }}>
        Every relation at every level (block count) is judged on its own newest results: the positions that entered while
        that relation stood at that level, whether it raised them or only observed. A count raises while the PF of its newest
        results reaches the minimum; with fewer results than required, the relation's switch below decides.
      </div>
      <div style={{ display: "flex", gap: 10, alignItems: "center" }}>
        <Switch
          label="Block auto evaluation"
          checked={auto.enabled !== false && props.block.auto !== undefined}
          onChange={(v) => props.set(["block", "auto", "enabled"], v)}
        />
        <div>Auto evaluation on</div>
      </div>
      <Field label="Require evidence before raising" hint="Wait for each count’s minimum sample. Keep ordinary entries enabled to collect accepted closes.">
        <Switch label="Require Block sample" checked={auto.requireSample === true}
          onChange={(v) => props.set(["block", "auto", "requireSample"], v)} />
      </Field>
      <Field label="Newest results" hint="results each count is judged on · default 30 · 5 – 200">
        <Num value={auto.n ?? 30} min={5} max={200} step={1} int onChange={(v) =>
          props.set(["block", "auto"], { ...auto, n: v, min: Math.min(auto.min ?? 30, v) })} />
      </Field>
      <Field label="Results before Auto decides" hint="default 30; below this the relation's switch holds · 1 – newest results">
        <Num value={auto.min ?? 30} min={1} max={auto.n ?? 200} step={1} int onChange={(v) => props.set(["block", "auto", "min"], v)} />
      </Field>
      <Field label="Retry denied counts after" hint="Settled samples of this relation and count. A failed PF check stops additions immediately.">
        <Num value={auto.recheckEvery ?? DEFAULT_BLOCK.auto?.recheckEvery ?? 12} min={1} max={200} int onChange={v => props.set(["block", "auto", "recheckEvery"], v)} />
      </Field>
      <Field label="Minimum PF per count" hint="a count raises while the PF of its newest results is at least this · 0.5 – 5">
        <Num value={auto.pf ?? 1.1} min={0.5} max={5} step={0.05} onChange={(v) => props.set(["block", "auto", "pf"], v)} />
      </Field>
      <Field
        label="Auto record"
        hint="Per relation × count: one record per relation and level. Per key × count: per relation key and level, i.e. per config for the config and lane relations."
      >
        <select
          className="v2-select"
          aria-label="Block auto scope"
          value={auto.scope ?? "key"}
          onChange={(e) => props.set(["block", "auto", "scope"], e.target.value)}
        >
          <option value="rule">Per relation × count</option>
          <option value="key">Per relation key × count</option>
        </select>
      </Field>
      <Field
        label="Type"
        hint="Shared: any qualifying relation can raise the entry; the strongest level uses the Shared ratio. Additive: enabled levels add up using the common ratio. Overall: each source adds its own independent leg; base plus all legs share Max stack."
      >
        <select
          className="v2-select"
          aria-label="Block type"
          value={props.block.mode ?? "shared"}
          onChange={(e) => props.set(["block", "mode"], e.target.value)}
        >
          <option value="shared">Shared</option>
          <option value="additive">Additive</option>
          <option value="overall">Overall (independent per source)</option>
        </select>
      </Field>
      <Field
        label="History source"
        hint="Accepted orders learn only actual modeled Real admissions. Independent processed orders also learn from their own gate-qualified, capacity-limited virtual predecessors while Ordinary is off. Both use settled unit returns; neither is venue fill evidence. Persistent stage chains still require Active admissions. Candidate history includes rejected orders and is diagnostic."
      >
        <select
          className="v2-select"
          aria-label="Block history source"
          value={props.block.historySource ?? "real-candidates"}
          onChange={(e) => props.set(["block", "historySource"], e.target.value)}
        >
          <option value="accepted-orders">Accepted Real orders</option>
          <option value="processed-orders">Independent processed orders</option>
          <option value="real-candidates">
            Legacy Real candidates · includes skips (diagnostic)
          </option>
        </select>
      </Field>
      <Field
        label="Config scope"
        hint="The config source's record. Config-wide (default): each config / Set is judged on its own closes across every symbol and side, as the position windows are. Per symbol × side: only the exact symbol and direction. Either way no other config's closes move it; the pooled sources below mix configs and are off by default."
      >
        <select
          className="v2-select"
          aria-label="Block config scope"
          value={props.block.configScope ?? "context"}
          onChange={(e) => props.set(["block", "configScope"], e.target.value)}
        >
          <option value="config">Config-wide (own closes, every symbol and side)</option>
          <option value="context">Per symbol × side</option>
        </select>
      </Field>
      {BLOCK_SOURCE_HELP.map(([k, help]) => (
        <div key={k} style={{ display: "flex", gap: 10, alignItems: "center" }}>
          <Switch
            label={`Block source ${k}`}
            checked={on(k)}
            onChange={(v) => props.set(["block", "sources", k], v)}
          />
          <div>
            <div style={{ fontWeight: 600, textTransform: "capitalize" }}>{k}</div>
            <div className="v2-muted" style={{ fontSize: "var(--v-fs-xs)" }}>
              {help}
            </div>
          </div>
        </div>
      ))}
    </div>
  );
}

/**
 * Signals owns its protection grid and history. Each source/range/lane/type/config/symbol/side
 * qualifies independently; ordinary strategy grids cannot supply another Signal's passing evidence.
 */
export function SignalsSettings(props: {
  signals: Any;
  set: (path: string[], v: unknown) => void;
  status?: Any;
  grid?: Any;
  positionMode?: boolean;
  positionMainN?: number;
  signalMinDaily?: number;
}) {
  const g = { ...DEFAULT_SIGNALS, ...(props.signals ?? {}) } as Any;
  const guard = { ...DEFAULT_SIGNALS.guard, ...(g.guard ?? {}) };
  const cluster = { ...DEFAULT_SIGNALS.cluster, ...(g.cluster ?? {}) };
  const ranges = { ...DEFAULT_SIGNALS.ranges, ...(g.ranges ?? {}) };
  const coordination = {
    ...DEFAULT_SIGNALS.coordination,
    ...(g.coordination ?? {}),
    ranges: { ...DEFAULT_SIGNALS.coordination.ranges, ...(g.coordination?.ranges ?? {}) },
  };
  const combinedVolumeFactors = {
    ...DEFAULT_SIGNALS.combinedVolumeFactors,
    ...(g.combinedVolumeFactors ?? {}),
  };
  const coordinationOn = coordination.enabled && Object.values(coordination.ranges).some(Boolean);
  const rangeVolumeFactors = {
    ...DEFAULT_SIGNALS.rangeVolumeFactors,
    ...(g.rangeVolumeFactors ?? {}),
  };
  const rangeMinPf = { ...DEFAULT_SIGNALS.rangeMinPf, ...(g.rangeMinPf ?? {}) };
  const normal = { ...DEFAULT_SIGNALS.normal, ...(g.normal ?? {}) };
  const trailing = { ...DEFAULT_SIGNALS.trailing, ...(g.trailing ?? {}) };
  const trailingOnly = { ...DEFAULT_SIGNALS.trailingOnly, ...(g.trailingOnly ?? {}) };
  const atr = { ...DEFAULT_SIGNALS.atr, ...(g.atr ?? {}) };
  const hist = { ...DEFAULT_SIGNALS.hist, ...(g.hist ?? {}) };
  const exits: string = g.exits ?? DEFAULT_SIGNALS.exits;
  const lanes: number[] = g.lanes?.length ? g.lanes : DEFAULT_SIGNALS.lanes;
  const set = (path: string[], v: unknown) => props.set(["signals", ...path], v);
  const counts = signalConfigCounts(g);
  const st = props.status;
  const processingCounts = signalProgressCounts(st);
  return (
    <div className="v2-lines" style={{ gap: 10 }}>
      <div className="v2-muted">
        Signals Coordination uses the selected sources as votes. Each Signals protection, timeframe,
        symbol and direction qualifies on its own history. Short, Medium and Long use separate source parameters and PF floors.
      </div>
      <Field label="Minimum Signals per day · 7-day average"
        hint="Each source, symbol, range and lane counts its own raw onsets over the preceding seven complete days; missing history pauses new entries. 0 disables this filter.">
        <Num min={0} max={1000} value={props.signalMinDaily ?? 2}
          onChange={(v) => props.set(["tactics", "signalMinDaily"], v)} />
      </Field>
      <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
        <Switch
          label="Signals processing"
          checked={!!g.enabled}
          onChange={(v) => set(["enabled"], v)}
        />
        <div style={{ fontWeight: 600 }}>
          {g.enabled ? (
            <span className="v2-up">Signals on</span>
          ) : (
            <span className="v2-muted">Signals off</span>
          )}
        </div>
        {st?.enabled ? (
          <span className="v2-muted" style={{ fontSize: "var(--v-fs-xs)" }}>
            {fmt.num(st.combos)} representative results · {fmt.num(processingCounts.discovery)}{" "}
            discovery pairs · {fmt.num(processingCounts.representativePassed)} representative Base
            passes · {fmt.num(st.active)} historically active units (before entry gates) ·{" "}
            {fmt.num(processingCounts.requested)} requested protection configurations
            {st.builtConfigs !== undefined ? ` · ${fmt.num(st.builtConfigs)} distinct built configs (including ladders and Exit)` : ""}
            {st.positions !== undefined
              ? ` · closed positions / executed orders ${st.positions} / ${st.orders} (peak open ${st.peakPositions} / ${st.peakOrders})`
              : st.trades !== undefined
                ? ` · ${st.trades} executed closes`
                : ""}
            {st.openedOrders !== undefined ? ` · simulation opened positions / orders ${st.openedPositions ?? "–"} / ${st.openedOrders} · still open at simulation end ${st.openAtEndPositions ?? "–"} / ${st.openAtEndOrders}` : ""}
            {st.openPositions !== undefined
              ? ` · paper open now ${st.openPositions} / ${st.openOrders}`
              : ""}
            {st.coordinationOrders !== undefined
              ? ` · coordination executed closes ${fmt.num(st.coordinationOrders)} (PF ${fmt.num(st.coordinationPf)} · net ${fmt.num(st.coordinationNet)})`
              : ""}
            {st.disabled ? ` · ${st.disabled} guarded` : ""}
          </span>
        ) : null}
      </div>
      <div className="v2-grid v2-cols-4">
        <Field
          label="Active signal units"
          hint="ranked independently for each full signal pair (source, range and lane) × strategy type × symbol × direction · 0 = no cap"
        >
          <select
            className="v2-select"
            aria-label="Active signals"
            value={g.count}
            onChange={(e) => set(["count"], Number(e.target.value))}
          >
            {SIGNAL_COUNT_CHOICES.map((n) => (
              <option key={n} value={n}>
                {n || "no cap"}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Hold (h)" hint="max hold per signal order">
          <Num value={g.holdH} min={0.5} max={96} step={0.5} onChange={(v) => set(["holdH"], v)} />
        </Field>
        <StepHolds title="Signals" value={g.maxHoldByStep} onChange={(v) => set(["maxHoldByStep"], v)} />
        <TrailingHolds title="Signals" value={g} set={(key, v) => set([key], v)} />
        <Field
          label="Ranking"
          hint={props.positionMode ? "Each exact config, symbol and direction uses its last-N positions. Consistency uses consecutive position samples." : "Own-context recovery and positive 4-hour blocks"}
        >
          <select
            className="v2-select"
            aria-label="Signal ranking"
            value={g.rank ?? "drawdown"}
            onChange={(e) => set(["rank"], e.target.value)}
          >
            <option value="drawdown">By drawdown (recovery)</option>
            <option value="lowdd">Lowest drawdown (net ÷ drawdown²)</option>
            <option value="net">By net result</option>
          </select>
        </Field>
        <Field
          hidden={props.positionMode}
          label="Validate on latest hours"
          hint="each full signal pair × type × symbol × direction trades only while its own latest-hours result qualifies"
        >
          <Switch
            label="Validate signals on their latest hours"
            checked={g.validate !== false}
            onChange={(v) => set(["validate"], v)}
          />
        </Field>
        <Field
          label="Minimum signals a day per symbol"
          hint="A signal source is evaluated only if its own Base history shows at least this many signal entries a day on some symbol (default 2). Sources that fire less often cannot fill the Last-N windows and only cost tapes, so dropping them speeds up every stage. 0 = off."
        >
          <Num value={g.minPerDay ?? 2} min={0} max={1000} step={0.5} onChange={(v) => set(["minPerDay"], v)} />
        </Field>
        <Field
          label="Days averaged for the signal rate"
          hint="The minimum above is compared with the mean number of signal entries a day over the last N days of the source's Base history (default 7). A burst on one day does not carry a source that is otherwise silent."
        >
          <Num value={g.rateDays ?? 7} min={1} max={14} step={1} onChange={(v) => set(["rateDays"], v)} />
        </Field>
        <Field
          label="Drop losing sources"
          hint="A source whose own Base history is losing (pooled net not positive and PF below 1, over at least the minimum closes on some symbol) is not evaluated. A source without Base history is kept."
        >
          <Switch label="Drop losing signal sources" checked={g.dropLosing !== false} onChange={(v) => set(["dropLosing"], v)} />
        </Field>
        <Field
          label="Stable sources only"
          hint={props.positionMode ? "An additional source-level veto from its last N accepted positions; each config still qualifies independently." : "A source pauses on its recent accepted orders."}
        >
          <Switch
            label="Source stability gate"
            checked={g.sourceGate?.enabled === true}
            onChange={(v) => set(["sourceGate", "enabled"], v)}
          />
        </Field>
        <Field hidden={props.positionMode} label="Stability: days" hint="latest days of taken orders judged · 1–14">
          <Num
            value={g.sourceGate?.days ?? 2}
            min={1}
            max={14}
            onChange={(v) => set(["sourceGate", "days"], v)}
          />
        </Field>
        <Field
          label={props.positionMode ? "Stability: positive positions (%)" : "Stability: positive days (%)"}
          hint={props.positionMode ? "Required positive share within the source last-N record" : "Share of positive traded days"}
        >
          <Num
            pct
            step={5}
            min={0}
            max={1}
            value={g.sourceGate?.minShare ?? 0.5}
            onChange={(v) => set(["sourceGate", "minShare"], v)}
          />
        </Field>
        <Field hidden={props.positionMode} label="Stability: min orders" hint="fewer taken orders than this: not judged yet">
          <Num
            int
            value={g.sourceGate?.minTrades ?? 5}
            min={1}
            max={100}
            onChange={(v) => set(["sourceGate", "minTrades"], v)}
          />
        </Field>
        <Field hidden={!props.positionMode} label="Source stability last-N positions">
          <Num int min={1} max={500} value={g.sourceGate?.lastN ?? props.positionMainN ?? DEFAULT_POSITION_WINDOWS.main}
            onChange={v=>set(["sourceGate","lastN"],v)} />
        </Field>
        <p className="v2-hint">Initial stops use the overall minimum SL above costs.</p>
        <Field
          label="Signal trailing floor (%)"
          hint="no signal config's trailing distance closer than this"
        >
          <Num
            pct
            step={0.05}
            min={0}
            max={0.1}
            value={g.minTrail ?? DEFAULT_SIGNALS.minTrail}
            onChange={(v) => set(["minTrail"], v)}
          />
        </Field>
        <Field hidden={props.positionMode} label="Validation window (h)" hint="latest hours judged at every step · 2–72">
          <Num value={g.validateH ?? 24} min={2} max={72} onChange={(v) => set(["validateH"], v)} />
        </Field>
        <Field label={props.positionMode ? "Min positive position samples (%)" : "Min positive 4-h blocks (%)"} hint="drawdown ranking only">
          <Num
            pct
            step={5}
            min={0}
            max={1}
            value={g.minBlockShare ?? 0.6}
            onChange={(v) => set(["minBlockShare"], v)}
          />
        </Field>
        <Field
          label="Min Base trades"
          hint="Base discovery seed per full signal pair and symbol; each strategy type then qualifies from its own record"
        >
          <Num int value={g.minTrades} min={1} max={100} onChange={(v) => set(["minTrades"], v)} />
        </Field>
        <Field
          label="Guard: last N"
          hint="a config × symbol × direction pauses while its last N average < 0"
        >
          <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <Switch
              label="Signal guard"
              checked={guard.enabled}
              onChange={(v) => set(["guard", "enabled"], v)}
            />
            <Num
              int
              value={guard.lastN}
              min={2}
              max={50}
              onChange={(v) => set(["guard", "lastN"], v)}
            />
          </div>
        </Field>
      </div>
      <div className="v2-grid v2-cols-4">
        <Field
          label="Source parameter ranges"
          hint="Short / Medium / Long inputs used by available sources and by the independent coordinator variants"
        >
          <div style={{ display: "flex", gap: 14, alignItems: "center" }}>
            {(["short", "medium", "long"] as const).map((r) => (
              <span key={r} style={{ display: "inline-flex", gap: 6, alignItems: "center" }}>
                <Switch
                  label={`Range ${r}`}
                  checked={!!ranges[r]}
                  disabled={!!ranges[r] && !(["short", "medium", "long"] as const).some((other) => other !== r && ranges[other])}
                  onChange={(v) => set(["ranges", r], v)}
                />
                {r === "short" ? "Short" : r === "medium" ? "Medium" : "Long"}
              </span>
            ))}
          </div>
        </Field>
        {(["short", "medium", "long"] as const).map((r) => (
          <Field key={`pf-${r}`} label={`${r[0].toUpperCase()}${r.slice(1)} range minimum PF`}
            hint="This independent floor applies at Base, rolling validation and entry admission; values must exceed PF 1.">
            <Num min={1.01} max={5} step={0.01} value={rangeMinPf[r] ?? DEFAULT_SIGNALS.rangeMinPf[r] ?? 1.5}
              onChange={(v) => set(["rangeMinPf", r], v)} />
          </Field>
        ))}
        <Field
          label="Short range volume factor × normal"
          hint="Applied to this signal range's balance-based order unit before account, position and risk caps; 1 = neutral."
        >
          <VolumeFactorInput
            value={rangeVolumeFactors.short}
            onChange={(v) => set(["rangeVolumeFactors", "short"], v)}
          />
        </Field>
        <Field
          label="Medium range volume factor × normal"
          hint="Applied to this signal range's balance-based order unit before account, position and risk caps; 1 = neutral."
        >
          <VolumeFactorInput
            value={rangeVolumeFactors.medium}
            onChange={(v) => set(["rangeVolumeFactors", "medium"], v)}
          />
        </Field>
        <Field
          label="Long range volume factor × normal"
          hint="Applied to this signal range's balance-based order unit before account, position and risk caps; 1 = neutral."
        >
          <VolumeFactorInput
            value={rangeVolumeFactors.long ?? 1}
            onChange={(v) => set(["rangeVolumeFactors", "long"], v)}
          />
        </Field>
        <Field label="Timeframe lanes" hint="of the engine's lanes">
          <div style={{ display: "flex", gap: 12, alignItems: "center", flexWrap: "wrap" }}>
            {[1, 5, 15, 30].map((tf) => (
              <span key={tf} style={{ display: "inline-flex", gap: 6, alignItems: "center" }}>
                <Switch
                  label={`Signal lane ${tf}m`}
                  checked={lanes.includes(tf)}
                  disabled={lanes.length === 1 && lanes.includes(tf)}
                  onChange={(v) =>
                    set(
                      ["lanes"],
                      [1, 5, 15, 30].filter((x) => (x === tf ? v : lanes.includes(x))),
                    )
                  }
                />
                {tf}m
              </span>
            ))}
          </div>
        </Field>
        <Field
          label="Max positions"
          hint="signal positions (symbol × direction, long and short counted apart) · 0 = no limit"
        >
          <Num
            int
            value={g.maxPositions ?? 0}
            min={0}
            max={10000}
            onChange={(v) => set(["maxPositions"], v)}
          />
        </Field>
        <Field
          label="Orders / symbol"
          hint="all signal orders and partials on a symbol · 0 = unlimited"
        >
          <Num
            int
            value={g.perSymbol ?? 0}
            min={0}
            max={1000}
            onChange={(v) => set(["perSymbol"], v)}
          />
        </Field>
        <Field label="Max orders" hint="all open signal orders and partials · 0 = unlimited">
          <Num
            int
            value={g.maxOpen ?? 0}
            min={0}
            max={100000}
            onChange={(v) => set(["maxOpen"], v)}
          />
        </Field>
        <Field
          label="PF acceptance"
          hint="a signal trades only while its group (source × symbol × direction × type) has PF ≥ the minimum over the window"
        >
          <Switch
            label="Signal PF acceptance"
            checked={g.accept?.enabled !== false}
            onChange={(v) => set(["accept", "enabled"], v)}
          />
        </Field>
        <Field label="Minimum PF">
          <Num
            value={g.accept?.minPf ?? 1.3}
            min={1}
            max={5}
            step={0.01}
            onChange={(v) => set(["accept", "minPf"], v)}
          />
        </Field>
        <Field hidden={props.positionMode} label="PF window (h)">
          <Num
            int
            value={g.accept?.hours ?? 48}
            min={6}
            max={336}
            onChange={(v) => set(["accept", "hours"], v)}
          />
        </Field>
        <Field
          hidden={props.positionMode}
          label="PF min. trades"
          hint="fewer closes in the window: judged on twice the hours; still fewer = valid"
        >
          <Num
            int
            value={g.accept?.minTrades ?? 6}
            min={1}
            max={200}
            onChange={(v) => set(["accept", "minTrades"], v)}
          />
        </Field>
        <Field hidden={!props.positionMode} label="PF last-N positions" hint="Complete own-config closes strictly before entry; fewer than N cannot qualify.">
          <Num int value={g.accept?.lastN ?? g.accept?.minTrades ?? 6} min={1} max={500}
            onChange={(v) => set(["accept", "lastN"], v)} />
        </Field>
        <Field
          label="Direction acceptance"
          hint={props.positionMode ? "Signals only. Uses the last N accepted post-Base closes per direction, pooled across sources and symbols. This is an additional veto; each exact config still needs its own complete sample. Before N, this shared gate has no verdict. A failing record resumes when newer owned closes restore its PF; idle time does not clear it. Held positions remain managed." : "Signals only. Accepted post-Base closes supply a shared direction veto. Sparse legacy samples widen to twice the hours; own-config qualification still applies. Held positions remain managed."}
        >
          <Switch
            label="Signal direction acceptance"
            checked={g.sideAccept?.enabled === true}
            onChange={(v) => set(["sideAccept", "enabled"], v)}
          />
        </Field>
        <Field label="Direction min. PF">
          <Num
            value={g.sideAccept?.minPf ?? 1.3}
            min={1}
            max={5}
            step={0.01}
            onChange={(v) => set(["sideAccept", "minPf"], v)}
          />
        </Field>
        <Field hidden={props.positionMode} label="Direction window (h)">
          <Num
            int
            value={g.sideAccept?.hours ?? 24}
            min={6}
            max={336}
            onChange={(v) => set(["sideAccept", "hours"], v)}
          />
        </Field>
        <Field hidden={props.positionMode} label="Direction min. trades">
          <Num
            int
            value={g.sideAccept?.minTrades ?? 20}
            min={1}
            max={1000}
            onChange={(v) => set(["sideAccept", "minTrades"], v)}
          />
        </Field>
        <Field hidden={!props.positionMode} label="Direction last-N positions">
          <Num int value={g.sideAccept?.lastN ?? g.sideAccept?.minTrades ?? 20} min={1} max={500}
            onChange={(v) => set(["sideAccept", "lastN"], v)} />
        </Field>
        <Field
          label="Volatility floor"
          hint="signals only while ATR ÷ price is at least this (fraction, 0.003 = 0.3 %) · 0 = off"
        >
          <Num
            value={g.filter?.volFloor ?? 0.003}
            min={0}
            max={0.02}
            step={0.001}
            onChange={(v) => set(["filter", "volFloor"], v)}
          />
        </Field>
        <Field
          label="Trend filter (h)"
          hint="signals only in the direction of the EMA over this many hours · 0 = off (mixed in tests)"
        >
          <Num
            value={g.filter?.trendH ?? 0}
            min={0}
            max={48}
            onChange={(v) => set(["filter", "trendH"], v)}
          />
        </Field>
        <Field
          label="Strategy sets"
          hint="besides Normal, trailing with TP and enabled trailing-only sets, each signal runs these sets"
        >
          <div style={{ display: "flex", gap: 12, alignItems: "center", flexWrap: "wrap" }}>
            <span style={{ display: "inline-flex", gap: 6, alignItems: "center" }}>
              <Switch
                label="Signal DCA sets"
                checked={g.strategies?.dca === true}
                onChange={(v) => set(["strategies", "dca"], v)}
              />
              DCA
            </span>
            <span style={{ display: "inline-flex", gap: 6, alignItems: "center" }}>
              <Switch
                label="Signal Axis sets"
                checked={g.strategies?.axis === true}
                onChange={(v) => set(["strategies", "axis"], v)}
              />
              Axis
            </span>
          </div>
        </Field>
      </div>
      <div className="v2-grid v2-cols-4">
        <Field
          label="Loss-cluster guard"
          hint="Pause new Signal orders in a direction when many accepted post-Base Signal executions close at a loss within the window. Count each signal entry once; rejected candidates and open marks cannot trigger this shared pause. Own history keeps calculating and held positions remain managed."
        >
          <Switch
            label="Signal loss-cluster guard"
            checked={cluster.enabled}
            onChange={(v) => set(["cluster", "enabled"], v)}
          />
        </Field>
        <Field label="Cluster window (min)">
          <Num
            value={cluster.windowMin}
            min={5}
            max={720}
            onChange={(v) => set(["cluster", "windowMin"], v)}
          />
        </Field>
        <Field label="Min losing closes">
          <Num
            int
            value={cluster.minLosses}
            min={1}
            max={1000}
            onChange={(v) => set(["cluster", "minLosses"], v)}
          />
        </Field>
        <Field label="Min loss share (%)">
          <Num
            pct
            step={5}
            min={0.3}
            max={1}
            value={cluster.lossShare}
            onChange={(v) => set(["cluster", "lossShare"], v)}
          />
        </Field>
      </div>
      <Field label="Maximum Signal trailing from entry (%)" hint="Hard stop, activation and peak gap are bounded from entry from the start. Maximum 3%; a tighter configured stop stays tighter. Held orders retain their exact original protection.">
        <Num pct value={g.trailMax ?? 0.03} min={0.002} max={0.03} step={0.1} onChange={(v) => set(["trailMax"], v)} />
      </Field>
      <Field label="Signal peak-gap ratios" hint="Independent trailing configurations: ratio × activation gives the gap from the favorable peak, bounded by the maximum from entry. Each value has its own history and qualification.">
        <List value={g.trailRatios ?? [1]} onChange={(v) => set(["trailRatios"], v)} />
      </Field>
      <div className="v2-grid v2-cols-2">
        <Field
          label={`Normal: targets (%) × stop ratios → ${counts.normal} configs`}
          hint="targets at the 15m reference, scaled per lane · stop = target × ratio"
        >
          <div className="v2-grid v2-cols-2" style={{ gap: 6 }}>
            <List pct value={normal.tp} onChange={(v) => set(["normal", "tp"], v)} />
            <SlRatioEditor title="Signal Normal" spec={normal} defaults={DEFAULT_SIGNAL_AUTO_SL} set={(field,value)=>set(["normal",field],value)}/>
          </div>
        </Field>
        <Field
          label={`Trailing with TP: targets (%) × trail shares → ${counts.trailing} configs`}
          hint="trail = target × share · stop = target × stop ratio (wider)"
        >
          <div className="v2-grid v2-cols-3" style={{ gap: 6 }}>
            <List pct value={trailing.tp} onChange={(v) => set(["trailing", "tp"], v)} />
            <List value={trailing.trailOfTp} onChange={(v) => set(["trailing", "trailOfTp"], v)} />
            <Num
              value={trailing.slOfTp}
              step={0.25}
              min={0.2}
              max={5}
              onChange={(v) => set(["trailing", "slOfTp"], v)}
            />
          </div>
        </Field>
      </div>
      <div className="v2-grid v2-cols-4">
        <Field
          label={`Trailing only · TP None → ${counts.trailingOnly} configured (${counts.activeTrailingOnly} eligible)`}
          hint="independent of percent / ATR exits; trails below the minimum are shown as configured but do not run; qualification is independent for each source, range, lane, symbol and direction"
        >
          <Switch
            label="Signal trailing-only sets"
            checked={trailingOnly.enabled}
            onChange={(v) => set(["trailingOnly", "enabled"], v)}
          />
        </Field>
        <Field
          label="Trailing only: hard SL (%)"
          hint="stop from entry, at the 15m reference and scaled per lane"
        >
          <List pct value={trailingOnly.sl} onChange={(v) => set(["trailingOnly", "sl"], v)} />
        </Field>
        <Field
          label="Trailing only: activation move (%)"
          hint="completed-bar peak must reach this move from entry to arm the trail"
        >
          <List
            pct
            value={trailingOnly.trail}
            onChange={(v) => set(["trailingOnly", "trail"], v)}
          />
        </Field>
        <Field
          label="Trailing gap × activation move"
          hint="gap distance = activation move × this ratio; 1 uses equal distances. The stop only tightens from completed-bar peaks and takes effect from the next bar. Hold limit still applies."
        >
          <Num
            value={trailingOnly.trailStep}
            min={0.1}
            max={2}
            step={0.1}
            onChange={(v) => set(["trailingOnly", "trailStep"], v)}
          />
        </Field>
      </div>
      <div className="v2-grid v2-cols-4">
        <Field
          label="Exit model"
          hint="percent grid above, ATR exits (S2: stop × ATR(14) at entry, target × stop), or both"
        >
          <select
            className="v2-select"
            aria-label="Signal exit model"
            value={exits}
            onChange={(e) => set(["exits"], e.target.value)}
          >
            <option value="pct">Percent</option>
            <option value="atr">ATR</option>
            <option value="both">Both</option>
          </select>
        </Field>
        <Field
          label={`ATR: stop (× ATR) × target ratios → ${atr.sl.length * atr.tpRatio.length} cells`}
          hint="stop 0.2–2 × ATR(14) · target 0.2–3 × stop"
        >
          <div className="v2-grid v2-cols-2" style={{ gap: 6 }}>
            <List value={atr.sl} onChange={(v) => set(["atr", "sl"], v)} />
            <List value={atr.tpRatio} onChange={(v) => set(["atr", "tpRatio"], v)} />
          </div>
        </Field>
        <Field
          label="ATR: trailing (%)"
          hint="each cell also runs once per trail % (0.4–2.4): arms at 0.95 × stop"
        >
          <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <Switch
              label="ATR trailing variants"
              checked={atr.trail.length > 0}
              onChange={(v) => set(["atr", "trail"], v ? [...DEFAULT_SIGNALS.atr.trail] : [])}
            />
            {atr.trail.length > 0 ? (
              <List value={atr.trail} onChange={(v) => set(["atr", "trail"], v)} />
            ) : null}
          </div>
        </Field>
        <Field label="ATR: hold (15m bars)" hint="scaled per lane · 0 = the signal hold above">
          <Num
            int
            value={atr.holdBars}
            min={0}
            max={384}
            onChange={(v) => set(["atr", "holdBars"], v)}
          />
        </Field>
      </div>
      <div className="v2-grid v2-cols-4">
        <Field
          label="Historic TP/SL and trailing configs"
          hint="each source/range/lane/type/config uses its own symbol and direction history and Last-N at PF ≥ 1.5. Historic targets create independent TP/SL exits without trailing and additional peak-trailing variants; stricter stage gates still apply."
        >
          <Switch
            label="historic TP/SL and trailing configs"
            checked={hist.enabled !== false}
            onChange={(v) => set(["hist", "enabled"], v)}
          />
        </Field>
        <Field
          label="Historic: target quantiles (MFE)"
          hint="0.2–0.95 of the move the signal's entries reached"
        >
          <List value={hist.quantiles} onChange={(v) => set(["hist", "quantiles"], v)} />
        </Field>
        <Field
          label="Historic: trail shares × stop multiples"
          hint="trail 0.1–0.95 of the target · stop 0.25–5 × the target"
        >
          <div className="v2-grid v2-cols-2" style={{ gap: 6 }}>
            <List value={hist.trailOfTp} onChange={(v) => set(["hist", "trailOfTp"], v)} />
            <SlRatioEditor title="Signal Historic" spec={hist} defaults={DEFAULT_SIGNAL_AUTO_SL} set={(field,value)=>set(["hist",field],value)}/>
          </div>
        </Field>
        <Field
          label="Historic: entries needed (minN)"
          hint="pooled mature source entries for fitting (5–1000); each config separately keeps its own close minimum, PF and Last-N gates"
        >
          <Num
            int
            value={hist.minN}
            min={5}
            max={1000}
            onChange={(v) => set(["hist", "minN"], v)}
          />
        </Field>
        <Field
          label="Historic: lookback (hours)"
          hint="only the signal's entries of the last N hours before the cut feed its historic configs; 0 = the whole history (0–720)"
        >
          <Num
            int
            value={hist.lookbackH ?? 0}
            min={0}
            max={720}
            onChange={(v) => set(["hist", "lookbackH"], v)}
          />
        </Field>
      </div>
      <div className="v2-muted" style={{ fontSize: "var(--v-fs-xs)" }}>
        {counts.total} configured percent / ATR / trailing-only cells per signal ({counts.pct}{" "}
        eligible percent + {counts.atr} eligible ATR + {counts.trailingOnly} trailing only, TP
        None); {counts.activeTotal} currently meet the reference trail floor
        {counts.inactiveTrailingOnly
          ? ` · ${counts.inactiveTrailingOnly} trailing-only cells below minTrail are inactive`
          : ""}
        . Eligible cells qualify independently per full source, range, lane, type, symbol and
        direction. Master Trailing controls execution of both trailing types; disabled sets still
        retain held-position protection.
      </div>
      <div style={{ borderTop: "1px solid var(--v-border)", paddingTop: 10 }}>
        <div
          style={{
            display: "flex",
            gap: 10,
            alignItems: "center",
            flexWrap: "wrap",
            marginBottom: 8,
          }}
        >
          <Switch
            label="Signals Coordination processing"
            checked={coordinationOn}
            onChange={(v) => set(["coordination"], {
              ...coordination,
              enabled: v,
              ranges: v ? { short: true, normal: true, long: true } : coordination.ranges,
            })}
          />
          <strong>Signals Coordination (Type)</strong>
          <span className="v2-muted" style={{ fontSize: "var(--v-fs-xs)" }}>
            {coordinationOn
              ? `${fmt.num(st?.coordinationPairs ?? 0)} pairs · ${fmt.num(st?.coordinationBuiltConfigs ?? st?.coordinationConfigs ?? 0)} built range/history configs · ${fmt.num(st?.coordinationActive ?? 0)} active units${st?.coordinationOrders !== undefined ? ` · ${fmt.num(st.coordinationOrders)} executed closes · PF ${fmt.num(st.coordinationPf)}` : ""}`
              : "Off"}
          </span>
        </div>
        <div className="v2-grid v2-cols-4">
          <Field
            label="Domination ratio bands"
            hint="each band includes its lower edge; the 80% band covers 80–100%, including unanimity"
          >
            <div className="v2-muted">
              {SIGNAL_COORDINATION_RATIOS.map((ratio) =>
                ratio === 0.8
                  ? "80–100%"
                  : `${Math.round(ratio * 100)}–${Math.round((ratio + 0.05) * 100)}%`,
              ).join(" · ")}
            </div>
          </Field>
          <Field
            label="Signals Coordination volume ratio"
            hint="0.1–5.0 in 0.1 steps; default 1.0. Applied once with the strategy range ratio before account and position risk caps."
          >
            <Num
              value={coordination.volumeFactor}
              min={0.1}
              max={5}
              step={0.1}
              onChange={(v) => set(["coordination", "volumeFactor"], v)}
            />
          </Field>
          <Field
            label="Minimum active sources"
            hint="minimum non-conflicting directional votes required on the bar"
          >
            <Num
              int
              value={coordination.minSources}
              min={2}
              max={SIGNAL_SOURCES.length}
              onChange={(v) => set(["coordination", "minSources"], v)}
            />
          </Field>
          <Field
            label="Active coordination units"
            hint="independent cap for pair × strategy × symbol × direction · 0 = no cap"
          >
            <select
              className="v2-select"
              aria-label="Active coordination units"
              value={coordination.count}
              onChange={(e) => set(["coordination", "count"], Number(e.target.value))}
            >
              {SIGNAL_COUNT_CHOICES.map((n) => (
                <option key={n} value={n}>
                  {n || "no cap"}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Standalone Signal orders" hint="Uses standalone sources as well as coordination. Turn on to reproduce a legacy Signal profile.">
            <Switch label="Standalone Signal orders" checked={coordination.strategyOnly !== true}
              onChange={(enabled) => set(["coordination", "strategyOnly"], !enabled)} />
          </Field>
          <div className="v2-muted" style={{ gridColumn: "1 / -1", fontSize: "var(--v-fs-xs)" }}>
            Votes combine the selected source pool and Short / Medium parameter variants. A source
            whose two enabled variants disagree abstains; inactive sources do not dilute the ratio.
            Strategy PF, historic configs, active ranking and loss-cluster checks are kept per
            coordinator identity.
          </div>
        </div>
      </div>
      <div style={{ borderTop: "1px solid var(--v-border)", paddingTop: 10 }}>
        <div style={{ fontWeight: 600, marginBottom: 4 }}>Indication type volume ratios</div>
        <div className="v2-muted" style={{ fontSize: "var(--v-fs-xs)", marginBottom: 8 }}>
          Applies once to each ordinary indication type on standalone and combined lanes, including
          independent Exit. Base order volume × indication ratio × strategy range ratio determines
          requested size before account limits. Every ratio defaults to 1.0; allowed values are
          0.1–5.0 in 0.1 steps. PF gates use unit returns and are unchanged by these sizing ratios.
        </div>
        <div className="v2-grid v2-cols-4" style={{ gap: 8 }}>
          {INDICATION_KINDS.map((kind) => (
            <Field key={kind} label={`${kind[0].toUpperCase()}${kind.slice(1)} indication volume ratio`}>
              <Num
                value={combinedVolumeFactors[kind]}
                min={0.1}
                max={5}
                step={0.1}
                onChange={(v) => set(["combinedVolumeFactors", kind], v)}
              />
            </Field>
          ))}
        </div>
      </div>
      <div>
        <div style={{ fontWeight: 600, marginBottom: 6 }}>Sources</div>
        <div className="v2-grid v2-cols-4" style={{ gap: 6 }}>
          {SIGNAL_SOURCES.map((x) => (
            <div key={x.name} style={{ display: "flex", gap: 8, alignItems: "center" }}>
              <Switch
                label={`Signal source ${x.label}`}
                checked={signalSourceEnabled(g, x.name)}
                onChange={(v) => set(["sources", x.name], v)}
              />
              <span>{x.label}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

const TF_HELP: Record<number, string> = {
  1: "base data · every lane is derived from the 1m candles",
  5: "5 × 1m",
  15: "15 × 1m",
  30: "30 × 1m",
};

/**
 * Timeframe lanes: all processed at once, each independent and combined (kept only where every higher enabled
 * timeframe agrees). 1m is the base and always on; the days are each lane's history.
 */
export function Timeframes(props: {
  tfs: number[];
  tfDays: Record<string, number>;
  set: (path: string[], v: unknown) => void;
}) {
  const on = new Set(props.tfs ?? [1, 5, 15, 30]);
  return (
    <div className="v2-lines" style={{ gap: 8 }}>
      {[1, 5, 15, 30].map((tf) => (
        <div key={tf} style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
          <Switch
            label={`Timeframe ${tf}m`}
            checked={on.has(tf)}
            disabled={tf === 1}
            onChange={(v) =>
              props.set(
                ["tfs"],
                [1, 5, 15, 30].filter((x) => (x === tf ? v : on.has(x))),
              )
            }
          />
          <div style={{ minWidth: 150, flex: 1 }}>
            <div style={{ fontWeight: 600 }}>
              {tf}m{" "}
              {on.has(tf) ? (
                <span className="v2-up">· processed</span>
              ) : (
                <span className="v2-muted">· off</span>
              )}
            </div>
            <div className="v2-muted" style={{ fontSize: "var(--v-fs-xs)" }}>
              {TF_HELP[tf]} · independent{tf < 30 ? " + combined" : ""}
            </div>
          </div>
          <div style={{ width: 110 }}>
            <Num
              value={props.tfDays?.[String(tf)] ?? 3}
              min={1}
              max={45}
              onChange={(v) => props.set(["tfDays", String(tf)], v)}
            />
          </div>
          <span className="v2-muted" style={{ fontSize: "var(--v-fs-xs)" }}>
            days
          </span>
        </div>
      ))}
    </div>
  );
}

/** per-range stage min PF choices (Gates.rangeMinPf) */
const RANGE_PF_CHOICES = [1.05, 1.08, 1.1, 1.12, 1.15, 1.18, 1.2, 1.25, 1.3, 1.4, 1.5, 2] as const;

export function Field(props: { label: string; hint?: string; children: ReactNode; hidden?: boolean }) {
  if(props.hidden) return null;
  return (
    <label style={{ display: "grid", gap: 3, fontSize: "var(--v-fs-sm)" }}>
      <span style={{ color: "var(--v-text-2)", fontWeight: 600 }}>{props.label}</span>
      {props.children}
      {props.hint && (
        <span className="v2-muted" style={{ fontSize: "var(--v-fs-xs)" }}>
          {props.hint}
        </span>
      )}
    </label>
  );
}

export function Num(props: {
  value: number;
  onChange: (v: number) => void;
  step?: number;
  min?: number;
  max?: number;
  pct?: boolean;
  /** whole numbers only: the typed value is rounded before it is saved */
  int?: boolean;
  /** 0 is valid as well as min … max (a "0 = off" field whose working range starts above 0) */
  zeroOk?: boolean;
}) {
  const toText = (v: number) => String(props.pct ? +(v * 100).toFixed(4) : v);
  const [text, setText] = useState(toText(props.value));
  const [focus, setFocus] = useState(false);
  // follow external changes (presets, import, reload) unless the user is typing
  useEffect(() => {
    if (!focus) setText(toText(props.value));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.value, props.pct, focus]);
  // min / max are in value units (fractions for pct fields): compare the typed number in the same units
  const typed = Number(text);
  const val = props.pct ? typed / 100 : typed;
  const eps = 1e-12;
  const bad =
    text.trim() === "" ||
    !Number.isFinite(typed) ||
    (!(props.zeroOk && val === 0) &&
      ((props.min !== undefined && val < props.min - eps) ||
        (props.max !== undefined && val > props.max + eps)));
  const scale = (x: number | undefined) =>
    x === undefined ? undefined : props.pct ? +(x * 100).toFixed(6) : x;
  return (
    <input
      className="v2-input"
      type="number"
      inputMode="decimal"
      step={props.step ?? (props.pct ? 0.01 : 1)}
      min={props.zeroOk ? 0 : scale(props.min)}
      max={scale(props.max)}
      value={text}
      aria-invalid={bad}
      style={bad ? { borderColor: "var(--v-down)" } : undefined}
      onFocus={() => setFocus(true)}
      onBlur={() => {
        setFocus(false);
        if (bad) setText(toText(props.value));
      }}
      onChange={(e) => {
        setText(e.target.value);
        const v = Number(e.target.value);
        if (e.target.value.trim() === "" || !Number.isFinite(v)) return;
        const x = props.int ? Math.round(v) : props.pct ? v / 100 : v;
        // out-of-range input stays local (shown red, reset on blur) and is never saved
        if (!(props.zeroOk && x === 0)) {
          if (props.min !== undefined && x < props.min - 1e-12) return;
          if (props.max !== undefined && x > props.max + 1e-12) return;
        }
        props.onChange(x);
      }}
    />
  );
}

export function List(props: {
  value: readonly number[];
  onChange: (v: number[]) => void;
  pct?: boolean;
  /** an empty list is a valid value (e.g. the wide grid's TP: the position-cost ranges cover its targets) */
  allowEmpty?: boolean;
}) {
  const toText = (xs: readonly number[]) =>
    xs.map((v) => (props.pct ? +(v * 100).toFixed(4) : v)).join(", ");
  const [text, setText] = useState(toText(props.value));
  const [focus, setFocus] = useState(false);
  const parse = (t: string) =>
    t
      .split(/[,\s]+/)
      .filter(Boolean)
      .map(Number)
      .filter((x) => Number.isFinite(x));
  useEffect(() => {
    if (!focus) setText(toText(props.value));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.value, props.pct, focus]);
  // nothing parses → invalid (red, unless an empty list is allowed); on blur the text resets to the saved list
  const empty = text.trim() === "";
  const bad = parse(text).length === 0 && !(props.allowEmpty && empty);
  return (
    <input
      className="v2-input"
      value={text}
      aria-invalid={bad}
      style={bad ? { borderColor: "var(--v-down)" } : undefined}
      onFocus={() => setFocus(true)}
      onChange={(e) => setText(e.target.value)}
      onBlur={() => {
        setFocus(false);
        const xs = parse(text);
        if (xs.length) props.onChange(xs.map((x) => (props.pct ? x / 100 : x)));
        else if (props.allowEmpty && empty) props.onChange([]);
        setText(
          toText(
            xs.length
              ? xs.map((x) => (props.pct ? x / 100 : x))
              : props.allowEmpty && empty
                ? []
                : props.value,
          ),
        );
      }}
    />
  );
}

export function StepPfSettings(props: { value?: import("@/core/step-pf").StepPfRules; set: (path: string[], value: unknown) => void }) {
  const { value, set } = props;
  return <>
            <Field label="PF per target step" hint="Each target distance resolves its own automatic floor on the 0.05% grid. The factor scales it; stricter range and exact floors still apply.">
              <select aria-label="PF per target step" className="v2-select" value={!value?.enabled ? "off" : value.mode ?? "auto"}
                onChange={(e) => set(["gates", "stepPf"], { ratio: 0.2, max: 2, ...value, enabled: e.target.value !== "off", mode: e.target.value === "manual" ? "manual" : "auto" })}>
                <option value="auto">Auto · each config on 0.05% steps</option><option value="manual">Manual · exact overrides</option><option value="off">Range floors only</option>
              </select>
            </Field>
            <Field label="Step PF ratio" hint="Base slope for the automatic increase above the configured global, range or Signal PF floor.">
              <input aria-label="Step PF ratio" className="v2-input" type="number" min="0.1" max="1.5" step="0.05" value={value?.ratio ?? 0.2}
                onChange={(e) => set(["gates", "stepPf"], { enabled: false, max: 2, ...value, ratio: Number(e.target.value) })} />
            </Field>
            <Field label="Auto PF factor" hint="1–10 in 0.2 steps. Default 3. Each exact TP distance scales its own PF floor; a higher factor raises the floor up to the step maximum.">
              <Num min={1} max={10} step={0.2} value={value?.autoPfRatio ?? DEFAULT_AUTO_PF_RATIO}
                onChange={autoPfRatio => set(["gates", "stepPf"], { enabled: true, ratio: .2, max: 2, ...value, autoPfRatio })} />
            </Field>
            <Field label="Step PF maximum" hint="Caps the step rule only; a stricter configured range floor still applies.">
              <input aria-label="Step PF maximum" className="v2-input" type="number" min="1" max="2" step="0.05" value={value?.max ?? 2}
                onChange={(e) => set(["gates", "stepPf"], { enabled: false, ratio: 0.2, ...value, max: Number(e.target.value) })} />
            </Field>
            <Field label="Maximum automatic target step (%)" hint="0.05% increments; larger targets retain this step's PF floor. A stricter range or exact override still wins.">
              <Num min={.05} max={100} step={.05} value={value?.maxStepPct ?? 3.5}
                onChange={maxStepPct => set(["gates", "stepPf"], { enabled: true, ratio: .2, max: 2, ...value, maxStepPct })} />
            </Field>
            <PfOverrides label="Exact step PF overrides" hint="JSON object: key 1 is 0.1%, key 1.5 is 0.15%, key 2 is 0.2%. Values must exceed 1. Stricter range floors remain." value={value?.byStep}
              onChange={byStep => set(["gates", "stepPf", "byStep"], byStep)} />
            <PfOverrides label="Exact SL / target PF overrides" hint='JSON object, e.g. {"0.5":1.2,"1":1.3}. Uses each config’s effective stop after floors.' value={value?.bySlRatio}
              onChange={bySlRatio => set(["gates", "stepPf", "bySlRatio"], bySlRatio)} />
  </>;
}

export function PositionWindowSettings(props: {
  value: PositionWindows;
  set: (path: string[], value: unknown) => void;
}) {
  const p = props.value,
    [draft, setDraft] = useState(JSON.stringify(p.byConfig ?? {})),
    [error, setError] = useState("");
  useEffect(() => setDraft(JSON.stringify(p.byConfig ?? {})), [p.byConfig]);
  const put = (key: string, value: unknown) => props.set(["gates", "positionWindows", key], value);
  return (
    <Panel
      title="Evaluation by completed positions"
      sub="Base uses each config cell’s own closes. Signal and later admission samples keep exact config, symbol and direction scopes. No time cutoff selects these samples; incomplete or unknown samples do not qualify."
    >
      <div className="v2-grid v2-cols-3">
        {(["base", "main", "real", "entry"] as const).map((stage) => (
          <Field
            key={stage}
            label={`${stage[0].toUpperCase() + stage.slice(1)} positions N`}
            hint="Whole completed positions, 1–500; a new config/hold/cost policy requires fresh evidence."
          >
            <Num int min={1} max={500} value={p[stage]} onChange={(v) => put(stage, v)} />
          </Field>
        ))}
        <Field
          label="Maximum drawdown length (positions)"
          hint="Recovery length within the selected Main sample. Wall-clock idle time does not change qualification."
        >
          <Num
            int
            min={1}
            max={500}
            value={p.maxDrawdownPositions}
            onChange={(v) => put("maxDrawdownPositions", v)}
          />
        </Field>
        <Field
          label="Window scope"
          hint="Config-wide (default): each config on its own last N closes across symbols and sides. Per symbol × side: each lane on its own closes. Auto: the lane once it holds its floor, else its config. Both: the lane and its config must pass."
        >
          <select className="v2-select" aria-label="Window scope" value={p.scope ?? "config"}
            onChange={(e) => put("scope", e.target.value)}>
            <option value="config">Config-wide</option>
            <option value="context">Per symbol × side</option>
            <option value="auto">Auto (lane once filled, else config)</option>
            <option value="both">Both (lane and config)</option>
          </select>
        </Field>
        <Field label="Micro window scope" hint="Micro's own scope (default Both: its lane and its config must pass).">
          <select className="v2-select" aria-label="Micro window scope" value={p.byRange?.mc?.scope ?? p.scope ?? "config"}
            onChange={(e) => put("byRange", { ...p.byRange, mc: { ...p.byRange?.mc, scope: e.target.value } })}>
            <option value="both">Both (lane and config)</option>
            <option value="config">Config-wide</option>
            <option value="context">Per symbol × side</option>
            <option value="auto">Auto</option>
          </select>
        </Field>
      </div>
      {(["base","main","real","entry"] as const).map(stage=><BlockPolicyFields key={stage} label={stage+" Last-N blocks"} value={p.blocks?.[stage]} onChange={block=>{const blocks={...p.blocks};if(block)blocks[stage]=block;else delete blocks[stage];put("blocks",blocks)}}/>)}
      <details style={{ marginTop: 12 }}>
        <summary>Position counts by range</summary>
        <div style={{ overflowX: "auto" }}>
          <table className="v2-table">
            <thead>
              <tr>
                <th>Range</th>
                {["Base", "Main", "Real", "Entry"].map((x) => (
                  <th key={x}>{x} N</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {["wide", "mc", "mn", "mp", "sh", "gn", "lg", "lr", "sig", "exit"].map((range) => (
                <tr key={range}>
                  <td>
                    {
                      (
                        {
                          wide: "Wide",
                          mc: "Micro",
                          mn: "Minimal",
                          mp: "Minimal plus",
                          sh: "Short",
                          gn: "General",
                          lg: "Long",
                          lr: "Low-Range",
                          sig: "Signals",
                          exit: "Historic Exit",
                        } as Record<string, string>
                      )[range]
                    }
                  </td>
                  {(["base", "main", "real", "entry"] as const).map((stage) => (
                    <td key={stage}>
                      <Num
                        int
                        min={1}
                        max={500}
                        value={p.byRange?.[range]?.[stage] ?? p[stage]}
                        onChange={(v) =>
                          put("byRange", {
                            ...p.byRange,
                            [range]: { ...p.byRange?.[range], [stage]: v },
                          })
                        }
                      />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
      <Field
        label="Position counts by exact config"
        hint='JSON: {"exact config ID":{"main":40,"real":12,"entry":12}}. Omitted stages inherit the range or global count.'
      >
        <textarea
          className="v2-input"
          aria-label="Position counts by exact config"
          aria-invalid={!!error}
          rows={3}
          style={{ maxWidth: "100%" }}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={() => {
            try {
              const map = JSON.parse(draft);
              checkPositionWindows({ byConfig: map });
              put("byConfig", map);
              setError("");
            } catch (e) {
              setError(e instanceof Error ? e.message : "Invalid config counts");
            }
          }}
        />
        {error && (
          <span role="alert" className="v2-warn">
            {error}
          </span>
        )}
      </Field>
    </Panel>
  );
}

export function ProcessedStageSettings(props: {
  value?: ProcessedReplayPolicy | null;
  onChange: (value: ProcessedReplayPolicy | null) => void;
}) {
  const enabled = !!props.value;
  const [laneDraft, setLaneDraft] = useState(JSON.stringify(props.value?.lanes ?? [], null, 2));
  const [laneError, setLaneError] = useState("");
  useEffect(() => setLaneDraft(JSON.stringify(props.value?.lanes ?? [], null, 2)), [props.value?.lanes]);
  const policy: ProcessedReplayPolicy = props.value ?? defaultProcessedReplayPolicy();
  const put = (key: "validationN" | "realN" | "execN", value: number) =>
    props.onChange({ ...policy, [key]: Math.round(value) });
  const needsOppositeSource = policy.lanes?.some(lane => requiresOppositeMainSource({
    ...policy, ...lane, execN: lane.execN ?? policy.execN ?? policy.realN, blocks: { ...policy.blocks, ...lane.blocks },
  })) ?? requiresOppositeMainSource(policy);
  return (
    <Panel
      title="Persistent own-stage progression"
      sub="Each configuration uses settled paper results from its own preceding set to qualify Main, Real and Exec."
    >
      <Switch
        label="Use persistent processed stages"
        checked={enabled}
        onChange={(on) => props.onChange(on ? policy : null)}
      />
      {enabled && (
        <div className="v2-grid v2-cols-2" style={{ marginTop: 12 }}>
          <Switch label="Independent Base symbols and directions" checked={policy.baseScope === "context"}
            onChange={on => props.onChange({ ...policy, baseScope: on ? "context" : undefined })} />
          <Field
            label="Main predecessor closes"
            hint="Accepted post-Base parent closes required for the independent Main decision · 1–200"
          >
            <Num int min={1} max={200} value={policy.validationN} onChange={(v) => put("validationN", v)} />
          </Field>
          <Field
            label="Real predecessor closes"
            hint="Settled Main positions required for the Real decision · 1–200"
          >
            <Num int min={1} max={200} value={policy.realN} onChange={(v) => put("realN", v)} />
          </Field>
          {policy.execN === undefined ? (
            <button type="button" className="v2-btn" onClick={() => put("execN", policy.realN)}>
              Enable independent Exec gate
            </button>
          ) : (
            <Field label="Exec predecessor closes" hint="Settled Real positions required for the Exec decision · 1–200">
              <Num int min={1} max={200} value={policy.execN} onChange={(v) => put("execN", v)} />
            </Field>
          )}
          {policy.windowGrid && <Switch label="Require 20 settled Exec closes per grid path"
            checked={policy.finalShort20 === true} onChange={finalShort20 => props.onChange({ ...policy, finalShort20 })} />}
          <Field label="Processed-stage PF">
            <select aria-label="Processed-stage PF" className="v2-select" value={policy.autoPf?.mode ?? "manual"}
              onChange={(e) => {
                const mode = e.target.value === "main" ? "main" : "independent";
                props.onChange({ ...policy, autoPf: e.target.value === "manual" ? undefined
                  : { ...policy.autoPf, mode, ratio: policy.autoPf?.ratio ?? DEFAULT_AUTO_PF_RATIO,
                    samples: policy.autoPf?.samples ?? PROCESSED_AUTO_PF_SAMPLES,
                    recalcEvery: policy.autoPf?.recalcEvery ?? PROCESSED_AUTO_PF_RECALC_EVERY } });
              }}>
              <option value="manual">Configured minimum PF</option>
              <option value="independent">Auto PF at each stage</option>
              <option value="main">Reuse Main Auto PF</option>
            </select>
          </Field>
          {policy.autoPf && (
            <>
              <Switch label="Apply Auto PF at Base" checked={policy.autoBase !== false}
                onChange={on => props.onChange({ ...policy, autoBase: on ? undefined : false })} />
              <Field label="Auto PF training closes" hint="Even count from 10 to 60. Two older halves train the floor, excluding the decision window. Insufficient evidence keeps the configured minimum.">
                <Num int min={10} max={60} step={2} value={policy.autoPf.samples ?? PROCESSED_AUTO_PF_SAMPLES}
                  onChange={v => props.onChange({ ...policy, autoPf: { ...policy.autoPf!, samples: 2 * Math.round(v / 2) } })} />
              </Field>
              <Field label="Recalculate Auto PF every settled closes"
                hint="Per exact set. The fitted threshold is reused between these completed-position recalculations · 1–500">
                <Num int min={1} max={MAX_RECALC} value={policy.autoPf.recalcEvery ?? PROCESSED_AUTO_PF_RECALC_EVERY}
                  onChange={v => props.onChange({ ...policy, autoPf: { ...policy.autoPf!, recalcEvery: Math.round(v) } })} />
              </Field>
              <Field label="Processed Auto PF factor" hint="Strength of the threshold adjustment from older closes · 1–10 in 0.2 steps; default 3">
                <Num min={1} max={10} step={0.2} value={policy.autoPf.ratio}
                  onChange={(v) => props.onChange({ ...policy, autoPf: { ...policy.autoPf!, ratio: Math.round(v * 5) / 5 } })} />
              </Field>
            </>
          )}
          <Field label="Independent lane policies" hint="Each named lane can set its own Base, Main, Real and Exec windows. Leave empty for a single lane.">
            <textarea aria-label="Independent lane policies" aria-invalid={!!laneError}
              className="v2-input" rows={4} value={laneDraft} onChange={e => setLaneDraft(e.target.value)}
              onBlur={() => {
                try {
                  const lanes: ProcessedReplayPolicy["lanes"] = JSON.parse(laneDraft);
                  if (!Array.isArray(lanes)) throw new TypeError("Enter a JSON array of lane policies");
                  const changed = { ...policy, lanes: lanes.length ? lanes : undefined };
                  processedLanes(changed);
                  props.onChange(changed);
                  setLaneError("");
                } catch (error) {
                  setLaneError(error instanceof Error ? error.message : "Invalid lane policies");
                }
              }} />
            {laneError && <span role="alert" className="v2-warn">{laneError}</span>}
            {needsOppositeSource && <span className="v2-warn">Negative Main lanes are available for replay. Native orders require an opposite-side source.</span>}
          </Field>
        </div>
      )}
    </Panel>
  );
}

function PfOverrides(props: {
  label: string;
  hint: string;
  value?: Record<string, number>;
  /** the values are whole minutes (maximum hold per TP step), not PF floors */
  minutes?: boolean;
  onChange: (v: Record<string, number>) => void;
}) {
  const valid = (k: string, n: unknown) => props.minutes
    ? Number.isInteger(Number(k) * 2) && Number(k) >= 0.5 && Number(k) <= 200 && Number.isInteger(n) && (n as number) >= 1 && (n as number) <= 1440
    : Number.isFinite(Number(k)) && typeof n === "number" && Number.isFinite(n) && n > 1 && n <= 100;
  const [draft, setDraft] = useState(JSON.stringify(props.value ?? {})),
    [error, setError] = useState("");
  useEffect(() => setDraft(JSON.stringify(props.value ?? {})), [props.value]);
  return (
    <Field label={props.label} hint={props.hint}>
      <input
        className="v2-input"
        style={{ width: "100%", minWidth: 0 }}
        aria-label={props.label}
        aria-invalid={!!error}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => {
          try {
            const v = JSON.parse(draft);
            if (
              !v ||
              typeof v !== "object" ||
              Array.isArray(v) ||
              Object.entries(v).some(
                ([k, n]) => !k.trim() || !valid(k, n),
              )
            )
              throw new Error(props.minutes
                ? "Use TP steps 0.5–200 in half steps (1 = 0.1 %) and 1–1440 whole minutes."
                : "Use numeric keys and PF values above 1 and at most 100.");
            props.onChange(v);
            setError("");
          } catch (e) {
            setError(e instanceof Error ? e.message : "Invalid object");
          }
        }}
      />
      {error && (
        <span role="alert" className="v2-warn">
          {error}
        </span>
      )}
    </Field>
  );
}

/** Trailing's own maximum hold of one range: over all and per TP step. */
export function TrailingHolds(props: { title: string; value: import("@/core/step-pf").StepHoldLimits;
  set: (key: "trailMaxHoldMin" | "trailMaxHoldByStep" | "trailOnlyMaxHoldMin" | "trailOnlyMaxHoldByStep", value: number | Record<string, number>) => void }) {
  return <>
    <Field label={`${props.title} Trailing maximum hold (minutes)`}
      hint="Trailing's own time limit; Trailing-only follows it unless it has its own. 0 = the same limits as Normal.">
      <Num int min={0} max={1440} value={props.value.trailMaxHoldMin ?? 0} onChange={v => props.set("trailMaxHoldMin", v)} />
    </Field>
    <StepHolds title={`${props.title} Trailing`} value={props.value.trailMaxHoldByStep} onChange={v => props.set("trailMaxHoldByStep", v)} />
    <Field label={`${props.title} Trailing-only maximum hold (minutes)`}
      hint="Trailing-only's own time limit. 0 = as the Trailing cell it comes from.">
      <Num int min={0} max={1440} value={props.value.trailOnlyMaxHoldMin ?? 0} onChange={v => props.set("trailOnlyMaxHoldMin", v)} />
    </Field>
    <PfOverrides minutes label={`${props.title} Trailing-only max hold per trail step (minutes)`}
      hint='JSON object, e.g. {"4": 30}: key 4 is a 0.4% trailing distance (Trailing-only has no target). {} = none.'
      value={props.value.trailOnlyMaxHoldByStep} onChange={v => props.set("trailOnlyMaxHoldByStep", v)} />
  </>;
}

/** Maximum hold of single TP steps (maxHoldByStep) of one range or strategy. */
export function StepHolds(props: { title: string; value?: Record<string, number>; onChange: (v: Record<string, number>) => void }) {
  return (
    <PfOverrides
      minutes
      label={`${props.title} max hold per TP step (minutes)`}
      hint='JSON object, e.g. {"8": 45, "12": 120}: key 8 is the 0.8% target, 1.5 is 0.15%. A listed step closes by time on its own limit; the others keep the hold beside it. {} = none.'
      value={props.value}
      onChange={props.onChange}
    />
  );
}

const STEP_PF_RANGE_LABELS: Readonly<Record<import("@/core/step-pf").StepPfScope, string>> = {
  wide: "Wide, DCA and Axis", micro: "Micro", minimal: "Minimal", minimalPlus: "Minimal Plus", short: "Short", general: "General", long: "Long",
  lowRange: "Low-Range", signals: "Signals", exit: "Historic Exit",
};
const TYPE_PF_LABELS = [["normal", "Normal"], ["trailing", "Trailing"], ["trailing-only", "Trailing-only"], ["dca", "DCA"],
  ["dca-active", "DCA Active"], ["axis", "Axis"], ["exit", "Historic Exit"]] as const;

/** Independent minimum PF per strategy type (gates.typeMinPf) and per range × TP step (gates.stepPf.byRange). */
export function IndependentPfSettings(props: { gates: import("@/core/config").CoreSettings["gates"]; set: (path: string[], value: unknown) => void }) {
  const { gates, set } = props;
  return <>
    {TYPE_PF_LABELS.map(([kind, label]) => (
      <Field key={kind} label={`${label} strategy min PF`}
        hint={kind === "dca" || kind === "dca-active" || kind === "axis"
          ? "This type's own floor, from Main on, in place of Min PF for its Wide ladders; per-range and Signal ladders keep the stricter value. Empty = Min PF."
          : "This type's own floor, from Main on. The stricter of it and the range × step floor applies. Empty = range floor."}>
        <select className="v2-select" aria-label={`${label} strategy min PF`} value={String(gates.typeMinPf?.[kind] ?? "")}
          onChange={e => {
            const next = { ...gates.typeMinPf };
            if (e.target.value === "") delete next[kind]; else next[kind] = Number(e.target.value);
            set(["gates", "typeMinPf"], next);
          }}>
          <option value="">not set</option>
          {[...new Set([...RANGE_PF_CHOICES, ...(gates.typeMinPf?.[kind] !== undefined ? [gates.typeMinPf[kind]!] : [])])].sort((a, b) => a - b)
            .map(v => <option key={v} value={String(v)}>{v.toFixed(2)}</option>)}
        </select>
      </Field>
    ))}
    {(Object.keys(STEP_PF_RANGE_LABELS) as Array<keyof typeof STEP_PF_RANGE_LABELS>).map(scope => (
      <PfOverrides key={scope} label={`${STEP_PF_RANGE_LABELS[scope]} step PF overrides`}
        hint="JSON object: key 8 is the 0.8% target step. Replaces the shared exact step value for this range only; its stricter range floor remains. {} = shared value."
        value={gates.stepPf?.byRange?.[scope]}
        onChange={own => {
          const byRange = { ...gates.stepPf?.byRange };
          if (Object.keys(own).length) byRange[scope] = own; else delete byRange[scope];
          set(["gates", "stepPf"], { enabled: true, ratio: 0.2, max: 2, ...gates.stepPf, byRange });
        }} />
    ))}
    {TYPE_PF_LABELS.map(([kind, label]) => (
      <PfOverrides key={`type-${kind}`} label={`${label} strategy step PF overrides`}
        hint={kind === "dca" || kind === "dca-active" || kind === "axis"
          ? "JSON object: key 8 is the 0.8% target step. This type's own floor at that step, in place of the range's on Wide ladders. {} = none."
          : "JSON object: key 8 is the 0.8% step. This type's own floor at that step; the stricter of it and the range's applies. {} = none."}
        value={gates.stepPf?.byType?.[kind]}
        onChange={own => {
          const byType = { ...gates.stepPf?.byType };
          if (Object.keys(own).length) byType[kind] = own; else delete byType[kind];
          set(["gates", "stepPf"], { enabled: true, ratio: 0.2, max: 2, ...gates.stepPf, byType });
        }} />
    ))}
  </>;
}

type RangeSpec = {
  volumeFactor?: number;
  tp: readonly number[];
  slOfTp: readonly number[];
  slSteps?: readonly number[];
  maxSlRatio?: number;
  slAuto?: AutoSlRatios;
  trailOfTp: readonly number[];
  trailSlOfTp?: number;
  minSl?: number;
  minTrail?: number;
  minTf?: number;
  /** share of the target ATR × √hold must cover at entry (0 / unset = off) */
  reachFrac?: number;
  maxHoldByStep?: Record<string, number>;
  trailMaxHoldMin?: number;
  trailMaxHoldByStep?: Record<string, number>;
  trailOnlyMaxHoldMin?: number;
  trailOnlyMaxHoldByStep?: Record<string, number>;
  /** maximum position hold time of the range in minutes (0 / unset = the grid's hold) */
  maxHoldMin?: number;
  holdAuto?: boolean;
  holdCandidatesMin?: readonly number[];
  /** Micro: tp is the net target after the round-trip cost (price target = tp + cost) */
  tpNetOfCost?: boolean;
  /** Micro: only the Micro indications trade Micro cells */
  ownInds?: boolean;
  /** Micro: Base judges a pair at its best cell of the grid */
  baseBest?: boolean;
  /** Micro: stop floor net of the position cost (floor = minSlNet + cost) */
  minSlNet?: number;
};

/** shortest lane per range (minutes; 0 = every lane) — the default of Short, General and Long is 15, Micro 5 */
const MIN_TF_CHOICES = [0, 5, 15, 30] as const;
/** a range's order tag (minimal-coord.ts RangeTag) */
const RANGE_TAG = { micro: "mc", minimal: "mn", short: "sh", general: "gn", long: "lg" } as const;
const RANGE_MIN_TF_DEFAULT: Partial<Record<string, number>> = {
  micro: 5,
  short: 15,
  general: 15,
  long: 15,
};

/** Values from `from` to `to` in `step` (at most 60). */
function stepValues(from: number, to: number, step: number, digits: number, max: number): number[] {
  if (!(step > 0) || !(to >= from)) return [from];
  const out: number[] = [];
  for (let x = from; x <= to + step * 1e-6 && out.length < max; x += step)
    out.push(+x.toFixed(digits));
  return out;
}

/** The 0.2 ladder, plus the explicitly supported 2.5× value. */
const RANGE_VOLUME_FACTOR_CHOICES = stepValues(0.1, 5, 0.1, 1, 50);
const COORD_VOLUME_FACTOR_CHOICES = RANGE_VOLUME_FACTOR_CHOICES;

function VolumeFactorInput(props: { value: number; onChange: (v: number) => void }) {
  return (
    <select
      className="v2-select"
      value={String(props.value)}
      onChange={(e) => props.onChange(Number(e.target.value))}
    >
      {RANGE_VOLUME_FACTOR_CHOICES.map((v) => (
        <option key={v} value={String(v)}>
          {v.toFixed(1)}× · {Math.round(v * 100)}%{v === 1 ? " (neutral)" : ""}
        </option>
      ))}
    </select>
  );
}

function CoordVolumeFactorInput(props: { value: number; onChange: (v: number) => void }) {
  return (
    <select
      className="v2-select"
      value={String(props.value)}
      onChange={(e) => props.onChange(Number(e.target.value))}
    >
      {COORD_VOLUME_FACTOR_CHOICES.map((v) => (
        <option key={v} value={String(v)}>
          {v.toFixed(1)}× · {Math.round(v * 100)}%{v === 1 ? " (neutral)" : ""}
        </option>
      ))}
    </select>
  );
}

/** A list edited as min / max / step (an irregular list keeps its values until one of the three changes). */
export function StepList(props: {
  label: string;
  value: readonly number[];
  onChange: (v: number[]) => void;
  pct?: boolean;
  digits?: number;
  /** most values the server accepts for this list (checkSettings: Micro TP 16 / SL 24, every other list 64) */
  max?: number;
  /** smallest and largest value checkSettings accepts in the list (value units: fractions for pct lists) */
  lo?: number;
  hi?: number;
}) {
  const xs = props.value.length ? [...props.value] : [0];
  const lo = Math.min(...xs);
  const hi = Math.max(...xs);
  const step =
    xs.length > 1 ? +((hi - lo) / (xs.length - 1)).toFixed(6) : props.pct ? 0.0005 : 0.25;
  const d = props.digits ?? (props.pct ? 6 : 3);
  const max = props.max ?? 64;
  const put = (a: number, b: number, c: number) => props.onChange(stepValues(a, b, c, d, max));
  return (
    <Field
      label={props.label}
      hint={`${xs.length} values (max ${max}): ${xs.map((x) => (props.pct ? +(x * 100).toFixed(3) : x)).join(", ")}`}
    >
      <div style={{ display: "grid", gridTemplateColumns: "repeat(3, minmax(0, 1fr))", gap: 6 }}>
        <Num
          pct={props.pct}
          step={props.pct ? 0.025 : 0.25}
          min={props.lo ?? 0}
          max={props.hi}
          value={lo}
          onChange={(v) => put(v, Math.max(v, hi), step)}
        />
        <Num
          pct={props.pct}
          step={props.pct ? 0.025 : 0.25}
          min={props.lo ?? 0}
          max={props.hi}
          value={hi}
          onChange={(v) => put(Math.min(lo, v), v, step)}
        />
        <Num
          pct={props.pct}
          step={props.pct ? 0.025 : 0.25}
          min={props.pct ? 0.00001 : 0.01}
          value={step}
          onChange={(v) => put(lo, hi, v)}
        />
      </div>
    </Field>
  );
}

/** Auto generates bounded candidates; the existing own-cell gates choose which may trade. */
export function SlRatioEditor(props: {
  spec: {slOfTp:readonly number[];slAuto?:AutoSlRatios}; title:string; fine?:boolean;
  /** The bounds shown when the spec has no saved policy yet (Signals use 0.5 to 1.5). */
  defaults?: AutoSlRatios;
  set:(field:string,value:unknown)=>void;
}) {
  const policy=props.spec.slAuto ?? props.defaults ?? (props.fine ? DEFAULT_FINE_AUTO_SL : DEFAULT_AUTO_SL);
  const result=slRatioCandidates(props.spec,props.fine?24:64);
  const put=(patch:Partial<AutoSlRatios>)=>props.set("slAuto",{...policy,...patch});
  return <div className="v2-lines">
    <Field label={`${props.title} SL calculation`} hint="Auto generates independent stop candidates within these bounds. Each must pass its own causal PF and sample gates. A fallback builds a candidate; it never authorizes a trade.">
      <select className="v2-select" aria-label={`${props.title} SL calculation`} value={policy.enabled && props.spec.slAuto ? "auto":"manual"}
        onChange={e=>{
          const enabled=e.target.value==="auto";
          if(!enabled) props.set("slOfTp",result.ratios);
          put({enabled});
        }}><option value="auto">Auto · bounded ratios</option><option value="manual">Manual · saved ratios</option></select>
    </Field>
    {props.spec.slAuto?.enabled ? <>
      <div className="v2-grid v2-cols-3">
        <Field label={`${props.title} minimum SL / TP`}><Num value={policy.min} min={.2} max={policy.max} step={.05}
          onChange={v=>put({min:v,fallback:Math.max(v,policy.fallback)})}/></Field>
        <Field label={`${props.title} maximum SL / TP`}><Num value={policy.max} min={policy.min} max={2.5} step={.05}
          onChange={v=>put({max:v,fallback:Math.min(v,policy.fallback)})}/></Field>
        <Field label={`${props.title} SL ratio step`}><Num value={policy.step} min={.01} max={2.3} step={.05} onChange={v=>put({step:v})}/></Field>
      </div>
      <Field label={`${props.title} fallback SL / TP`} hint="Used only to reconstruct an unusable saved policy. The initial stop floor still applies; missing validation keeps entry closed.">
        <Num value={policy.fallback} min={policy.min} max={policy.max} step={.05} onChange={v=>put({fallback:v})}/>
      </Field>
      <div style={{display:"flex",gap:10,alignItems:"center"}}>
        <Switch label={`${props.title} calculate the best minimal and maximal ratio`} checked={policy.adaptive!==false} onChange={v=>put({adaptive:v})}/>
        <div className="v2-muted" style={{fontSize:"var(--v-fs-xs)"}}>
          For each TP step the system calculates the best minimal and maximal stop ratio from its last N samples and simulates only the ratios between them.
          The minimum and maximum above are the limits; with fewer samples than the minimum below, the limits themselves are used.
        </div>
      </div>
      {policy.adaptive!==false ? <div className="v2-grid v2-cols-3">
        <Field label={`${props.title} near-optimal tolerance`} hint="A ratio belongs to the calculated interval while its score is at least (1 − tolerance) × the best score. 0 = only the best ratio; larger = a wider interval.">
          <Num value={policy.tolerance ?? .1} min={0} max={.9} step={.05} onChange={v=>put({tolerance:v})}/>
        </Field>
        <Field label={`${props.title} minimum samples`} hint="Fewer settled samples than this keep the minimum and maximum above unchanged (the defaults).">
          <Num value={policy.minSamples ?? 20} min={5} max={500} step={1} onChange={v=>put({minSamples:Math.round(v)})}/>
        </Field>
      </div> : null}
      <p className="v2-hint">{result.ratios.length} {result.source} candidate limits: {result.ratios.join(", ")}.
        {policy.adaptive!==false ? " Base narrows them per TP step from the last N samples; the settled interval is shown with each range's Base result." : " Every ratio is built."} A calculated interval is a search range, not a measured optimum: each cell is still judged by its own causal gates.</p>
    </> : <StepList label={`${props.title} SL / target min · max · step`} value={props.spec.slOfTp} max={props.fine?24:64} lo={props.fine?.2:.25} hi={2.5}
      onChange={v=>props.set("slOfTp",v)}/>}
  </div>;
}

/** One protect range beside the wide grid: switch, TP / SL ranges (min / max / step), trails, own floors. */
export function RangeEditor(props: {
  grid: Record<string, unknown>;
  k: "short" | "minimal" | "general" | "long" | "micro";
  title: string;
  info: string;
  defaults: RangeSpec;
  set: (path: string[], v: unknown) => void;
}) {
  const spec = props.grid[props.k] as false | RangeSpec | undefined;
  const on = !!spec;
  const s = spec || props.defaults;
  const p = (f: string) => ["grid", props.k, f];
  const enable = () => {
    props.set(["grid", props.k], {
      volumeFactor: props.defaults.volumeFactor ?? 1,
      tp: [...props.defaults.tp],
      slOfTp: [...props.defaults.slOfTp],
      ...(!props.defaults.slSteps?.length ? { slAuto: { ...(props.k === "micro" ? DEFAULT_FINE_AUTO_SL : DEFAULT_AUTO_SL) } } : {}),
      ...(props.defaults.slSteps?.length ? { slSteps: [...props.defaults.slSteps], maxSlRatio: props.defaults.maxSlRatio } : {}),
      trailOfTp: [...props.defaults.trailOfTp],
      trailSlOfTp: props.defaults.trailSlOfTp,
      holdAuto: true, ownBase: true, baseBest: true,
      holdCandidatesMin: props.defaults.holdCandidatesMin ?? (props.defaults.maxHoldMin ? [props.defaults.maxHoldMin] : [15, 30, 60]),
      minSl: props.defaults.minSl,
      minTrail: props.defaults.minTrail,
      ...(props.defaults.minTf !== undefined ? { minTf: props.defaults.minTf } : {}),
      ...(props.defaults.maxHoldMin !== undefined ? { maxHoldMin: props.defaults.maxHoldMin } : {}),
      // the range's shipped reach gate comes back with it (Short 0.5): switching off and on must not drop it
      ...(props.defaults.reachFrac !== undefined ? { reachFrac: props.defaults.reachFrac } : {}),
      ...(props.defaults.tpNetOfCost !== undefined
        ? { tpNetOfCost: props.defaults.tpNetOfCost }
        : {}),
      ...(props.defaults.ownInds !== undefined ? { ownInds: props.defaults.ownInds } : {}),
      ...(props.defaults.minSlNet !== undefined ? { minSlNet: props.defaults.minSlNet } : {}),
    });
    props.set(["grid", "baseCells"], true);
    props.set(["grid", "baseTrailCells"], true);
  };
  // Micro's targets are net of the round-trip cost by default: the price target is tp + cost
  const net = props.k === "micro" && s.tpNetOfCost !== false;
  const cells = props.k === "micro" && s.slSteps?.length
    ? microNetTps(s, RT_COST).reduce((n, raw) =>
        n + microStopRatios(microPriceTp(raw, s, RT_COST), s, RT_COST).length, 0) * s.trailOfTp.length
    : s.tp.length * slRatioCandidates(s, props.k === "micro" ? 24 : 64).ratios.length * s.trailOfTp.length;
  // the engine's own defaults (pipeline.ts baseCells): best = range ?? grid ?? true; ownBase = range ?? the range's
  // default (RANGE_OWN_BASE: Micro and Minimal on) ?? best
  const baseBest = s.baseBest ?? (props.grid.baseBest as boolean | undefined) ?? true;
  const ownBase =
    (s as { ownBase?: boolean }).ownBase ?? RANGE_OWN_BASE[RANGE_TAG[props.k]] ?? baseBest;
  return (
    <>
      <div style={{ display: "flex", gap: 10, alignItems: "center" }}>
        <Switch
          label={props.title}
          checked={on}
          onChange={(v) => (v ? enable() : props.set(["grid", props.k], false))}
        />
        <div>
          <div style={{ fontWeight: 600 }}>
            {props.title} {on && <span className="v2-muted">· {cells} TP combinations per hold</span>}
          </div>
          <div className="v2-muted" style={{ fontSize: "var(--v-fs-xs)" }}>
            {props.info}
          </div>
        </div>
      </div>
      {on && (
        <div className="v2-grid v2-cols-3">
          <Field
            label={`${props.title} volume ratio`}
            hint="Base order volume × indication ratio × this range ratio, each applied once. 0.1–5.0 in 0.1 steps; default 1.0. Account and risk limits still apply."
          >
            <VolumeFactorInput
              value={s.volumeFactor ?? props.defaults.volumeFactor ?? 1}
              onChange={(v) => props.set(p("volumeFactor"), v)}
            />
          </Field>
          <StepList
            label={`${props.title} TP (%${net ? ", net after the position cost" : ""}) min · max · step`}
            pct
            max={props.k === "micro" ? 16 : 64}
            lo={props.k === "micro" ? 0.001 : 0.002}
            hi={0.2}
            value={s.tp}
            onChange={(v) => props.set(p("tp"), v)}
          />
          {props.k === "micro" && s.slSteps?.length ? <>
            <StepList label="Micro absolute SL (% of entry) min · max · step" pct max={24} lo={0.0001} hi={0.2}
              value={s.slSteps} onChange={(v) => props.set(p("slSteps"), v)} />
            <Field label="Micro maximum SL / TP ratio" hint="Absolute stop candidates farther than this multiple of the exact target are not built. Default 4.">
              <Num min={0.2} max={20} step={0.1} value={s.maxSlRatio ?? props.defaults.maxSlRatio ?? 4}
                onChange={(v) => props.set(p("maxSlRatio"), v)} />
            </Field>
          </> : <SlRatioEditor title={props.title} spec={s} fine={props.k === "micro"}
            set={(field,value)=>props.set(p(field),value)}/>}
          <Field
            label={`${props.title} reach gate (share of the target)`}
            hint="Enter only while ATR(14) × √hold covers this share of the target; a target the volatility cannot plausibly reach mostly closes on time or stop and pays the round trip. 0 = off. Short ships 0.5."
          >
            <Num
              step={0.05}
              min={0}
              max={5}
              value={(s as { reachFrac?: number }).reachFrac ?? 0}
              onChange={(v) => props.set(p("reachFrac"), v)}
            />
          </Field>
          <Field
            label={`${props.title} own minimum stop distance (% net of cost)`}
            hint="The initial stop is never inside the round-trip cost plus this distance. Unset = the global minimum (0.1–1 %). Operator, 12 Nov: each range uses its own minimum."
          >
            <Num
              pct
              step={0.05}
              min={0.1}
              max={1}
              value={(s as { minSlDistancePct?: number }).minSlDistancePct ?? 0.1}
              onChange={(v) => props.set(p("minSlDistancePct"), v)}
            />
          </Field>
          <Field
            label={`${props.title} maximum hold (minutes)`}
            hint="Independent time limit for this range's Normal and Trailing cells. Earlier target, stop and trail exits still apply. 0 uses the grid's hold times. A limit shorter than a lane's bar excludes that lane; e.g. 15 minutes excludes 30-minute lanes. Historic Exit uses its own hold setting."
          >
            <Num
              step={1}
              min={0}
              max={1440}
              value={s.maxHoldMin ?? 0}
              onChange={(v) => props.set(p("maxHoldMin"), v || undefined)}
            />
          </Field>
          <StepHolds title={props.title} value={s.maxHoldByStep} onChange={v => props.set(p("maxHoldByStep"), v)} />
          <TrailingHolds title={props.title} value={s} set={(key, v) => props.set(p(key), v)} />
          <Field label={`${props.title} hold calculation`} hint="Auto evaluates each candidate as a separate config in Base. Saved manual limits remain until Auto is selected.">
            <select className="v2-select" aria-label={`${props.title} hold calculation`} value={s.holdAuto ? "auto" : "manual"}
              onChange={e => {
                const auto = e.target.value === "auto";
                props.set(p("holdAuto"), auto);
                if (auto) {
                  props.set(["grid", "baseCells"], true);
                  props.set(["grid", "baseTrailCells"], true);
                  props.set(p("ownBase"), true); props.set(p("baseBest"), true);
                  props.set(p("holdCandidatesMin"), s.holdCandidatesMin ?? [15, 30, 60]);
                }
              }}><option value="auto">Auto · independent candidates</option><option value="manual">Manual · saved limit</option></select>
          </Field>
          {s.holdAuto && <Field label={`${props.title} hold candidates (minutes)`} hint="Distinct whole-minute limits, capped by this range's maximum. Each requires its own passing cell.">
            <List value={s.holdCandidatesMin ?? [15, 30, 60]} onChange={v => props.set(p("holdCandidatesMin"), v)} />
          </Field>}
          {props.k === "micro" && (
            <Field
              label="TP net of the position cost"
              hint="When enabled, TP is the target profit after costs. The price target adds the configured round-trip cost to the net target."
            >
              <Switch
                label="TP net of cost"
                checked={net}
                onChange={(v) => props.set(p("tpNetOfCost"), v)}
              />
            </Field>
          )}
          {props.k === "micro" && (
            <Field
              label="Base on the best cell"
              hint="Micro's own switch for the grid-wide 'Base at every config': each target × all configured stop ratios, best cell kept (off: the one middle cell) — every set still has to pass its own checks before it trades"
            >
              <Switch
                label="Micro best-cell Base"
                checked={baseBest}
                onChange={(v) => props.set(p("baseBest"), v)}
              />
            </Field>
          )}
          <Field
            label={`${props.title} trail × TP`}
            hint="0 = no trail; several widths, each its own config"
          >
            <List value={s.trailOfTp} onChange={(v) => props.set(p("trailOfTp"), v)} />
          </Field>
          {props.k !== "micro" && (
            <Field
              label="Trailing stop at least (× TP)"
              hint="trailing cells use at least this stop (higher stops)"
            >
              <Num
                step={0.1}
                min={0.2}
                max={5}
                value={s.trailSlOfTp ?? 2}
                onChange={(v) => props.set(p("trailSlOfTp"), v)}
              />
            </Field>
          )}
          <p className="v2-hint">Initial stops use the overall minimum SL above costs.</p>
          <Field label="Min trail (%)" hint="this range's own trailing floor">
            <Num
              pct
              step={0.01}
              min={0}
              max={0.1}
              value={s.minTrail ?? 0}
              onChange={(v) => props.set(p("minTrail"), v)}
            />
          </Field>
          <p className="v2-hint">Initial stops use the overall minimum SL above costs.</p>
          <Field
            label="Base at this range's own cell"
            hint="on: Base judges a pair for this range at the range's own cells; off: at the default protect (TP 2.6 %), which is far from a short range's target · unset = the range's default (Micro and Minimal on, the others follow best-cell Base)"
          >
            <Switch
              label="own Base cell"
              checked={ownBase}
              onChange={(v) => props.set(p("ownBase"), v)}
            />
          </Field>
          {props.k !== "micro" && (
            <Field
              label="Base on the best cell"
              hint="this range's own switch for the grid-wide 'Base at every config': every target × every stop, the best cell kept (off: one middle cell). Every set still passes its own checks before it trades"
            >
              <Switch
                label="best-cell Base"
                checked={baseBest}
                onChange={(v) => props.set(p("baseBest"), v)}
              />
            </Field>
          )}
          {props.k === "micro" && (
            <Field
              label="Micro's own indications"
              hint="on: the range trades only the Micro indications (mc-…) and they trade only Micro cells, independent of the other ranges · off: every indication can take a Micro cell"
            >
              <Switch
                label="own indications"
                checked={(s as { ownInds?: boolean }).ownInds !== false}
                onChange={(v) => props.set(p("ownInds"), v)}
              />
            </Field>
          )}
          {props.k === "minimal" && (
            <Field
              label="Micro indications on Minimal"
              hint="With Micro exclusivity enabled, this also allows legacy Micro indications (mc-…) to use Minimal cells. Each cell has its own Base and later qualification."
            >
              <Switch
                label="Micro indications"
                checked={(s as { microInds?: boolean }).microInds !== false}
                onChange={(v) => props.set(p("microInds"), v)}
              />
            </Field>
          )}
          {props.k === "micro" && (
            <Field
              label="Smallest net target (× cost)"
              hint="Micro net targets below this multiple of the round-trip cost are not computed. Net targets add the configured execution cost to form the price target · 0 = every target"
            >
              <Num
                step={0.25}
                min={0}
                max={10}
                value={(s as { minNetOfCost?: number }).minNetOfCost ?? 0}
                onChange={(v) => props.set(p("minNetOfCost"), v || undefined)}
              />
            </Field>
          )}
          <Field
            label="Shortest lane"
            hint="faster timeframe lanes do not trade this range (its target is too far for their signals)"
          >
            <select
              className="v2-select"
              value={String(s.minTf ?? RANGE_MIN_TF_DEFAULT[props.k] ?? 0)}
              onChange={(e) => props.set(p("minTf"), Number(e.target.value))}
            >
              {MIN_TF_CHOICES.map((m) => (
                <option key={m} value={String(m)}>
                  {m === 0 ? "every lane" : `${m}m and slower`}
                </option>
              ))}
            </select>
          </Field>
        </div>
      )}
    </>
  );
}

/** Short range: 9–14× reference cost (1.8–2.8 %), step 1×, SL 1–2.5× TP. */
export function ShortRange(props: {
  grid: Record<string, unknown> | object;
  set: (path: string[], v: unknown) => void;
}) {
  return (
    <RangeEditor
      grid={props.grid as Record<string, unknown>}
      k="short"
      title="Short range"
      info="Default TP 9–14× the fixed 0.2% distance reference (1.8–2.8%), step 1× (8× belongs to Minimal). SL 1–2.5× the target, including trailing cells. Evaluation subtracts the configured round-trip cost once. Orders tracked as H."
      defaults={SHORT_RANGE}
      set={props.set}
    />
  );
}

/** Minimal range: 4–8× reference cost (0.8–1.6 %), step 0.5×, SL 1.5–3× TP. */
export function MinimalRange(props: {
  grid: Record<string, unknown> | object;
  set: (path: string[], v: unknown) => void;
}) {
  return (
    <RangeEditor
      grid={props.grid as Record<string, unknown>}
      k="minimal"
      title="Minimal range"
      info="Default TP 4–8× the fixed 0.2% distance reference (0.8–1.6%), step 0.5×, SL 1.5–3× the target (stop floor 0.6%, trail floor 0.3%), including trailing cells. Evaluation subtracts the configured round-trip cost once. Orders tracked as N."
      defaults={MINIMAL_RANGE}
      set={props.set}
    />
  );
}

/** General range: 14–22× position cost (2.8–4.4 %), step 2×, SL 0.5–1× TP, two trail widths. */
export function GeneralRange(props: {
  grid: Record<string, unknown> | object;
  set: (path: string[], v: unknown) => void;
}) {
  return (
    <RangeEditor
      grid={props.grid as Record<string, unknown>}
      k="general"
      title="General range"
      info="TP 14–22× the fixed 0.2% distance reference (2.8–4.4%), step 2× (14× belongs to Short), SL 0.5–1× the target. Evaluation subtracts the configured round-trip cost once. Orders tracked as G."
      defaults={GENERAL_RANGE}
      set={props.set}
    />
  );
}

/** Long range: 22–32× position cost (4.4–6.4 %), step 2×, SL 0.5–1× TP, two trail widths. */
export function LongRange(props: {
  grid: Record<string, unknown> | object;
  set: (path: string[], v: unknown) => void;
}) {
  return (
    <RangeEditor
      grid={props.grid as Record<string, unknown>}
      k="long"
      title="Long range"
      info="TP 22–32× the fixed 0.2% distance reference (4.4–6.4%), step 2× (22× belongs to General), SL 0.5–1× the target. Evaluation subtracts the configured round-trip cost once. Orders tracked as L."
      defaults={LONG_RANGE}
      set={props.set}
    />
  );
}

/** Micro range: 0.1–0.6% net targets, absolute 0.2–1.4% stops capped at 4× price TP. */
export function MicroRange(props: {
  grid: Record<string, unknown> | object;
  set: (path: string[], v: unknown) => void;
}) {
  return (
    <RangeEditor
      grid={props.grid as Record<string, unknown>}
      k="micro"
      title="Micro range"
      info="Configured net TP steps 1–6 are 0.1–0.6% in 0.05% steps; the executable price target adds the modeled round-trip cost. Absolute SL candidates are 0.2–1.4% in 0.1% steps, capped at 4× the exact price TP and floored at cost plus the minimum net stop distance. Trailing arms at 0.1–0.6 of TP. Low TP Base discovery may use PF 0.9; every later stage keeps its independently calculated Micro PF floor above 1. Orders tracked as U."
      defaults={MICRO_RANGE}
      set={props.set}
    />
  );
}

/** Minimal plus: 2–5× cost (step 0.25), SL 0.5–3× (step 0.25), trailing cells with higher stops; only stored cells. */
export function MinimalPlusRange(props: {
  grid: {
    minimalPlus?:
      | false
      | (RangeSpec & {
          enabled?: boolean;
          lastN?: number;
          minPf?: number;
          cells?: ReadonlyArray<unknown>;
        });
  };
  set: (path: string[], v: unknown) => void;
}) {
  const mp = props.grid.minimalPlus || null;
  const on = !!mp && mp.enabled === true;
  const base = mp || { ...MINIMAL_PLUS_RANGE, enabled: false, lastN: 50, minPf: 1.35, cells: [] };
  const put = (patch: Record<string, unknown>) =>
    props.set(["grid", "minimalPlus"], { ...base, ...patch });
  const cells = base.cells?.length ?? 0;
  return (
    <>
      <div style={{ display: "flex", gap: 10, alignItems: "center" }}>
        {/* the server refuses Minimal plus on without a stored cell (settings-check): it can only be switched on once
            the last-N gate has stored cells; switching it off always works */}
        <Switch
          label="Minimal plus"
          checked={on}
          disabled={!on && cells === 0}
          onChange={(v) => put({ enabled: v })}
        />
        <div>
          <div style={{ fontWeight: 600 }}>
            Minimal plus <span className="v2-muted">· {cells} stored cells</span>
          </div>
          <div className="v2-muted" style={{ fontSize: "var(--v-fs-xs)" }}>
            TP 2–5× position cost (step 0.25), SL 0.5–3× (step 0.25), trailing cells at least 2.5×.
            Only the stored cells are built, each kept while its last N closes clear the min PF.
            Orders tracked as M. Off by default.
            {cells === 0 &&
              !on &&
              " No cell has cleared the last-N gate yet, so it cannot be switched on."}
          </div>
        </div>
      </div>
      {on && (
        <div className="v2-grid v2-cols-3">
          <div className="v2-muted" style={{ fontSize: "var(--v-fs-xs)", gridColumn: "1 / -1" }}>
            Informational: the TP / SL / trail ranges, the trailing stop and the floors below do not
            build cells — the cells come from the last-N gate (the stored cells). Only last N and
            its min PF act.
          </div>
          <StepList
            label="Plus TP (%) min · max · step (informational)"
            pct
            lo={0.002}
            hi={0.2}
            value={base.tp}
            onChange={(v) => put({ tp: v })}
          />
          <StepList
            label="Plus SL × TP min · max · step (informational)"
            lo={0.2}
            hi={5}
            value={base.slOfTp}
            onChange={(v) => put({ slOfTp: v })}
          />
          <Field
            label="Minimal Plus volume ratio"
            hint="Multiplies the base order unit (default 0.2% of account balance); 1 = neutral. Optional balance-relative budgets apply only when enabled."
          >
            <VolumeFactorInput
              value={base.volumeFactor ?? 1}
              onChange={(v) => put({ volumeFactor: v })}
            />
          </Field>
          <Field
            label="Plus trail × TP (informational)"
            hint="0 = no trail · cells come from the last-N gate"
          >
            <List value={base.trailOfTp} onChange={(v) => put({ trailOfTp: v })} />
          </Field>
          <Field label="Previous closes (last N)" hint="50 – 500">
            <Num
              int
              min={50}
              max={500}
              value={base.lastN ?? 50}
              onChange={(v) => put({ lastN: Math.max(50, Math.round(v)) })}
            />
          </Field>
          <Field label="Minimal Plus maximum hold (minutes)" hint="Its own time limit, independent of Minimal. 0 = the shared hold (Wide Hold).">
            <Num int min={0} max={1440} value={base.maxHoldMin ?? 0} onChange={(v) => put({ maxHoldMin: v })} />
          </Field>
          <StepHolds title="Minimal Plus" value={base.maxHoldByStep} onChange={(maxHoldByStep) => put({ maxHoldByStep })} />
          <TrailingHolds title="Minimal Plus" value={base} set={(key, v) => put({ [key]: v })} />
          <Field label="Min PF of those closes" hint="higher than the usual gate (at least 1.05)">
            <Num
              step={0.05}
              min={1.05}
              max={5}
              value={base.minPf ?? 1.35}
              onChange={(v) => put({ minPf: v })}
            />
          </Field>
          <Field
            label="Plus trailing stop at least (× TP) (informational)"
            hint="1 – 5 · cells come from the last-N gate"
          >
            <Num
              step={0.25}
              min={1}
              max={5}
              value={base.trailSlOfTp ?? 2.5}
              onChange={(v) => put({ trailSlOfTp: v })}
            />
          </Field>
          <Field label="Plus min SL (%) (informational)" hint="cells come from the last-N gate">
            <Num
              pct
              step={0.01}
              min={0}
              max={0.2}
              value={base.minSl ?? 0}
              onChange={(v) => put({ minSl: v })}
            />
          </Field>
          <Field label="Plus min trail (%) (informational)" hint="cells come from the last-N gate">
            <Num
              pct
              step={0.01}
              min={0}
              max={0.1}
              value={base.minTrail ?? 0}
              onChange={(v) => put({ minTrail: v })}
            />
          </Field>
        </div>
      )}
    </>
  );
}

/** Range gate and range seats: every range cell needs its last N closes at a higher PF before a seat. */
export function RangeGate(props: {
  grid: {
    rangeGate?: { enabled: boolean; lastN: number; minPf: number };
    rangeSeats?: boolean;
    baseBest?: boolean;
  };
  set: (path: string[], v: unknown) => void;
}) {
  const g = props.grid.rangeGate ?? { ...RANGE_GATE, enabled: false };
  const put = (patch: Record<string, unknown>) =>
    props.set(["grid", "rangeGate"], { ...g, ...patch });
  return (
    <div className="v2-grid v2-cols-3">
      <div style={{ display: "flex", gap: 10, alignItems: "center" }}>
        <Switch label="Range gate" checked={g.enabled} onChange={(v) => put({ enabled: v })} />
        <div>
          <div style={{ fontWeight: 600 }}>Range gate</div>
          <div className="v2-muted" style={{ fontSize: "var(--v-fs-xs)" }}>
            micro, minimal, short and plus cells seat only after their last N closes clear the min
            PF
          </div>
        </div>
      </div>
      <Field label="Range last N" hint="previous closes, at least 50">
        <Num
          int
          min={50}
          max={1000}
          value={g.lastN}
          onChange={(v) => put({ lastN: Math.max(50, Math.round(v)) })}
        />
      </Field>
      <Field label="Range min PF" hint="higher than the usual gate (at least 1.05)">
        <Num step={0.05} min={1.05} max={5} value={g.minPf} onChange={(v) => put({ minPf: v })} />
      </Field>
      <div style={{ display: "flex", gap: 10, alignItems: "center" }}>
        <Switch
          label="Independent range seats"
          checked={true}
          disabled
          onChange={() => {}}
        />
        <div>
          <div style={{ fontWeight: 600 }}>Independent range seats</div>
          <div className="v2-muted" style={{ fontSize: "var(--v-fs-xs)" }}>
            always on; the legacy setting is retained without changing stored preferences
          </div>
        </div>
      </div>
      <div style={{ display: "flex", gap: 10, alignItems: "center" }}>
        <Switch
          label="Base at every config"
          checked={props.grid.baseBest !== false}
          onChange={(v) => props.set(["grid", "baseBest"], v)}
        />
        <div>
          <div style={{ fontWeight: 600 }}>Base at every config</div>
          <div className="v2-muted" style={{ fontSize: "var(--v-fs-xs)" }}>
            Base judges every range (Micro, Minimal, Short, General, Long) at each target × stop and
            passes a range on its best cell; off: one middle cell per range
          </div>
        </div>
      </div>
    </div>
  );
}

/** Range horizon fit: range cells computed only where their target fits the indication's typical move. */
export function RangeFit(props: {
  grid: { rangeFit?: { enabled: boolean; lo?: number; hi?: number; keep?: number } };
  set: (path: string[], v: unknown) => void;
}) {
  // DEFAULT_RANGE_FIT (walkforward.ts): lo 0.2, hi 2.5, keep 2
  const f = { lo: 0.2, hi: 2.5, keep: 2, ...(props.grid.rangeFit ?? { enabled: false }) };
  const put = (patch: Record<string, unknown>) =>
    props.set(["grid", "rangeFit"], { ...f, ...patch });
  return (
    <div className="v2-grid v2-cols-2">
      <SwitchRow
        label="Range horizon fit"
        title="Range horizon fit"
        help="compute a range cell only when its target is within low…high × the indication's typical move (off = every cell computed, the gates decide)"
        checked={f.enabled === true}
        onChange={(v) => put({ enabled: v })}
      />
      <Field label="Fit low (× typical move)" hint="0.05 – 2, below the high">
        <Num
          step={0.05}
          min={0.05}
          max={2}
          value={f.lo}
          onChange={(v) => put({ lo: v, hi: Math.max(f.hi, +(v + 0.05).toFixed(2)) })}
        />
      </Field>
      <Field label="Fit high (× typical move)" hint="0.5 – 10, above the low">
        <Num
          step={0.1}
          min={0.5}
          max={10}
          value={f.hi}
          onChange={(v) =>
            put({ hi: v, lo: Math.max(0.05, Math.min(f.lo, +(v - 0.05).toFixed(2))) })
          }
        />
      </Field>
      <Field
        label="Targets kept per range"
        hint="at least this many targets stay per range · 1 – 8"
      >
        <Num min={1} max={8} value={f.keep} onChange={(v) => put({ keep: Math.round(v) })} />
      </Field>
    </div>
  );
}

/** Every protect range with its switch (Settings and the preset dialog). */
export function ProtectRanges(props: { grid: object; set: (path: string[], v: unknown) => void;
  focus?: readonly string[]; pinned?: readonly string[]; disabledKinds?: readonly string[] }) {
  const priceDistances = (props.grid as { priceDistances?: PriceDistanceGrid }).priceDistances ?? DEFAULT_PRICE_DISTANCE_GRID;
  const updateDistances = (patch: Partial<PriceDistanceGrid>) => props.set(["grid", "priceDistances"], { ...priceDistances, ...patch });
  return (
    <>
      <SwitchRow label="Price-distance grid" title="Price-distance grid"
        help="Each selected range tests its own stop-loss and trailing distance as a percentage of price. Existing cost floors and range limits apply."
        checked={priceDistances.enabled} onChange={(enabled) => updateDistances({ enabled })} />
      {priceDistances.enabled && <div className="v2-grid v2-cols-3">
        <Field label="Ranges">
          <div className="v2-lines">{PRICE_DISTANCE_RANGES.map((range) => {
            const on = priceDistances.ranges.includes(range);
            return <label key={range}>
              <input type="checkbox" checked={on} disabled={on && priceDistances.ranges.length === 1}
                onChange={(event) => updateDistances({ ranges: event.target.checked ? [...priceDistances.ranges, range] : priceDistances.ranges.filter(value => value !== range) })} />
              {RANGE_LABEL[range === "wide" ? "" : range]}
            </label>;
          })}</div>
        </Field>
        <Field label="SL distances (%)" hint="0.2–2.2 in 0.1 percentage-point steps">
          <List value={priceDistances.stopPcts} onChange={(stopPcts) => updateDistances({ stopPcts })} />
        </Field>
        <Field label="Trailing distances (%)" hint="0.2–2.6 in 0.1 percentage-point steps">
          <List value={priceDistances.trailPcts} onChange={(trailPcts) => updateDistances({ trailPcts })} />
        </Field>
        <Field label="Trailing gap basis">
          <select className="v2-select" aria-label="Trailing gap basis" value={priceDistances.trailingBasis}
            onChange={(event) => updateDistances({ trailingBasis: event.target.value as PriceDistanceGrid["trailingBasis"] })}>
            <option value="both">Fixed and dynamic</option>
            <option value="entry">Fixed entry distance</option>
            <option value="peak">Dynamic peak distance</option>
          </select>
        </Field>
      </div>}
      <LowRangeShortSettings {...props} />
      <MinimalRange grid={props.grid} set={props.set} />
      <ShortRange grid={props.grid} set={props.set} />
      <GeneralRange grid={props.grid} set={props.set} />
      <LongRange grid={props.grid} set={props.set} />
      <MicroRange grid={props.grid} set={props.set} />
      <MinimalPlusRange grid={props.grid as never} set={props.set} />
      <RangeGate grid={props.grid as never} set={props.set} />
      <RangeFit grid={props.grid as never} set={props.set} />
    </>
  );
}

/** Low-Range owns a cost-aware Short grid; every edit replaces its complete nested settings object. */
export function LowRangeShortSettings(props: {
  grid: object;
  set: (path: string[], v: unknown) => void;
  focus?: readonly string[];
  pinned?: readonly string[];
  disabledKinds?: readonly string[];
}) {
  const g = props.grid as { lowRange?: typeof DEFAULT_LOW_RANGE_GRID; short?: unknown };
  const lr = g.lowRange ?? DEFAULT_LOW_RANGE_GRID;
  const put = (patch: Partial<typeof DEFAULT_LOW_RANGE_GRID>) =>
    props.set(["grid", "lowRange"], { ...lr, ...patch });
  return (
    <div className="v2-lines" style={{ gap: 9, marginBottom: 18 }}>
      <SwitchRow
        label="Low-Range"
        title="Low-Range coordination"
        help="Independent short-distance protection cells. Every indication, inverse, hold and protection config requires its own cost-adjusted Base and later evaluations."
        checked={lr.enabled}
        onChange={(enabled) => put({ enabled })}
      />
      {lr.enabled && lr.coordination !== "independent" && !g.short && (
        <div className="v2-warn">Enable the Short range to calculate Low-Range cells.</div>
      )}
      {lr.enabled && props.disabledKinds?.includes("low-range") && (
        <div className="v2-warn">The Low-Range indication kind is disabled.</div>
      )}
      {lr.enabled &&
        props.focus &&
        indicationFocusCoverage(props.focus, LOW_RANGE_IDS, props.pinned).covered === 0 && (
          <div className="v2-warn">
            No Low-Range source is in focus, so this grid cannot produce candidates.
          </div>
        )}
      {props.focus && (
        <div>
          <button
            type="button"
            className="v2-btn"
            onClick={() => {
              props.set(["focus"], includeIndicationsInFocus(props.focus ?? [], LOW_RANGE_IDS));
              props.set(
                ["disabledKinds"],
                (props.disabledKinds ?? []).filter((kind) => kind !== "low-range"),
              );
            }}
          >
            Include all Low-Range sources
          </button>
          <span className="v2-muted" style={{ marginLeft: 8 }}>
            {indicationFocusCoverage(props.focus, LOW_RANGE_IDS, props.pinned).covered}/
            {LOW_RANGE_IDS.length} in focus
          </span>
        </div>
      )}
      <div className="v2-muted" style={{ fontSize: "var(--v-fs-xs)" }}>
        Price target = cost + step × target steps. Stop = max(price target × stop ratio, cost +
        minimum net stop distance). Trailing peak gap = cost + max(two steps, net target × trailing
        ratio). Cost is deducted once from the executed return. Trailing-only sets qualify
        separately. Auto hold evaluates independent time limits; it never transfers PF between
        configs.
      </div>
      <div className="v2-grid v2-cols-3">
        <Field
          label="Low-Range coordination"
          hint="Independent has its own range, PF, lane floor and sizing. Legacy Short preserves existing configurations."
        >
          <select
            className="v2-select"
            aria-label="Low-Range coordination"
            value={lr.coordination ?? "short"}
            onChange={(e) => put({ coordination: e.target.value as "short" | "independent" })}
          >
            <option value="independent">Low-Range · independent</option>
            <option value="short">Short · legacy</option>
          </select>
        </Field>
        {lr.coordination === "independent" && (
          <>
            <Field
              label="Low-Range minimum timeframe (minutes)"
              hint="Closed 1/5/15/30m lanes; a hold shorter than a lane is excluded."
            >
              <Num
                int
                min={0}
                max={30}
                value={lr.minTf ?? 1}
                onChange={(minTf) => put({ minTf })}
              />
            </Field>
            <Field
              label="Low-Range volume ratio"
              hint="Applies once to independent Low-Range cells."
            >
              <VolumeFactorInput
                value={lr.volumeFactor ?? 1}
                onChange={(volumeFactor) => put({ volumeFactor })}
              />
            </Field>
          </>
        )}
        <Field
          label="Low-Range hold calculation"
          hint="Auto enabled for new Low-Range settings. Each candidate is independently evaluated, including its later PF."
        >
          <select
            className="v2-select"
            aria-label="Low-Range hold calculation"
            value={lr.holdAuto ? "auto" : "manual"}
            onChange={(e) => put({ holdAuto: e.target.value === "auto" })}
          >
            <option value="auto">Auto · independent candidates</option>
            <option value="manual">Manual · maximum hold</option>
          </select>
        </Field>
        {lr.holdAuto && (
          <Field
            label="Low-Range hold candidates (minutes)"
            hint="Distinct whole minutes at or below the maximum. Faster limits cannot run on slower lanes."
          >
            <List
              value={lr.holdCandidatesMin ?? [lr.maxHoldMin]}
              onChange={(holdCandidatesMin) => put({ holdCandidatesMin })}
            />
          </Field>
        )}
        <Field
          label="Low-Range maximum SL / target"
          hint="Effective hard cap after cost floors and feedback. Incompatible cells are excluded."
        >
          <Num
            min={0.2}
            max={2.5}
            step={0.1}
            value={lr.maxSlRatio ?? 2.5}
            onChange={(maxSlRatio) => put({ maxSlRatio })}
          />
        </Field>
        <Field
          label="Low-Range maximum trailing gap / target"
          hint="Independent of the stop ratio. Captured with each config; feedback cannot widen it beyond this cap."
        >
          <Num
            min={0.01}
            max={1}
            step={0.05}
            value={lr.maxTrailRatio ?? 1}
            onChange={(maxTrailRatio) => put({ maxTrailRatio })}
          />
        </Field>
        <Field
          label="Low-Range step (%)"
          hint="Fraction of price; default 0.20%. Independent of the configured round-trip cost."
        >
          <Num
            pct
            step={0.01}
            min={0.000001}
            max={0.008}
            value={lr.step}
            onChange={(step) => put({ step })}
          />
        </Field>
        <Field
          label="Low-Range own minimum stop distance (% net of cost)"
          hint="Low-Range's own minimum net initial-stop distance, 0.1–1 %. Unset = the global minimum."
        >
          <Num
            pct
            step={0.05}
            min={0.1}
            max={1}
            value={lr.minSlDistancePct ?? 0.1}
            onChange={(v) => put({ minSlDistancePct: v })}
          />
        </Field>
        <Field
          label="Low-Range maximum hold (minutes)"
          hint="A timeframe longer than this hold is ineligible."
        >
          <Num
            int
            min={1}
            max={1440}
            value={lr.maxHoldMin}
            onChange={(maxHoldMin) => put({ maxHoldMin })}
          />
        </Field>
        <StepHolds title="Low-Range" value={lr.maxHoldByStep} onChange={(maxHoldByStep) => put({ maxHoldByStep })} />
        <TrailingHolds title="Low-Range" value={lr} set={(key, v) => put({ [key]: v })} />
        <Field label="Target steps" hint="Whole numbers from 2 to 6, comma separated.">
          <List value={lr.steps} onChange={(steps) => put({ steps })} />
        </Field>
        <SlRatioEditor title="Low-Range" spec={{slOfTp:lr.slRatios,slAuto:lr.slAuto}} fine
          set={(field,value)=>put(field==="slOfTp"?{slRatios:value as number[]}:{slAuto:value as AutoSlRatios})}/>
        <StepList
          label="Trailing ratios · minimum / maximum / increment"
          lo={0}
          hi={1}
          max={64}
          value={lr.trailRatios}
          onChange={(trailRatios) => put({ trailRatios })}
        />
      </div>
    </div>
  );
}

/** how the universe is chosen (settings.symbolRank; default 1H volatility) */
const SYMBOL_RANK: Record<string, string> = {
  volatility1h: "1H volatility",
  change1h5m: "1H average 5m price distance",
  volume: "24h quote volume",
  market: "market majors",
  gainers: "24h gainers",
  losers: "24h losers",
};

/** Bot types the engine runs (src/core/bots/bots.ts); the Real-stage filter takes any subset. */
const BOT_TYPES = [
  "follow",
  "revert",
  "pivot",
  "magnet",
  "clamp",
  "sweep",
  "ribbon",
  "pulse",
  "snap",
  "sandwich",
] as const;

const TOGGLE_HELP: Record<string, string> = {
  normal:
    "the plain base (Normal and Trailing entries); off = neither executes unless Block raises it — Block, DCA, DCA Active and Axis keep processing (every set is still computed and evaluated)",
  trailing:
    "trailing with TP and trailing-only without TP; off = no new trailing execution anywhere (base, Block-raised, signals), still computed; held positions retain their protection",
  block: "adds +ratio volume per passing last-n window (1..max)",
  blockActive:
    "Active: engine entries below the minimum Block level are skipped even when Normal is on. Signal bases follow their own eligibility rules and retain the independent Signal base exception.",
  dca: "adds legs at deeper levels, target re-anchored to the average",
  dcaActive: "Active: skip the base leg, trade only the higher-level (better-priced) fill",
  axis: "Axis: mean-reversion ladder toward the axis (EMA centre), rungs at ATR spacing",
};

/** Free text while typing; parsed into pairs on blur (typing commas / spaces is never eaten). */
/** Forced symbols as a controlled text field: follows the saved list (presets, import, reload) unless typing. */
function ForcedSymbols(props: { value: readonly string[]; onChange: (v: string[]) => void }) {
  const toText = (xs: readonly string[]) => xs.join(", ");
  const [text, setText] = useState(toText(props.value));
  const [focus, setFocus] = useState(false);
  useEffect(() => {
    if (!focus) setText(toText(props.value));
  }, [props.value, focus]);
  return (
    <input
      className="v2-input"
      value={text}
      placeholder="XRP, SOL, BCH"
      onFocus={() => setFocus(true)}
      onChange={(e) => setText(e.target.value)}
      onBlur={() => {
        setFocus(false);
        const xs = text
          .split(/[\s,;]+/)
          .map((x) => x.trim().toUpperCase())
          .filter(Boolean)
          .map((x) => (x.includes("-") ? x : `${x.replace(/USDT$/, "")}-USDT`));
        props.onChange(xs);
        setText(toText(xs));
      }}
    />
  );
}

export function FocusText(props: { value: readonly string[]; onChange: (v: string[]) => void }) {
  const [text, setText] = useState(props.value.join(", "));
  const [focus, setFocus] = useState(false);
  useEffect(() => {
    if (!focus) setText(props.value.join(", "));
  }, [props.value, focus]);
  return (
    <textarea
      className="v2-input"
      rows={4}
      value={text}
      onFocus={() => setFocus(true)}
      onChange={(e) => setText(e.target.value)}
      onBlur={() => {
        setFocus(false);
        props.onChange(
          text
            .split(/[,\s]+/)
            .map((x) => x.trim())
            .filter(Boolean),
        );
      }}
    />
  );
}

const TACTIC_HELP: Record<string, string> = {
  session: "EU/US session only — signals on bars opening 07:00–20:59 UTC",
  volRegime: "volatility regime — ATR% in the upper half of its last ~2 weeks",
  trendStrength: "trend strength — ADX(14) ≥ 20",
  chopRegime: "choppiness regime — no entry while CHOP(14) ≥ 61.8 (a sideways range)",
  onRun:
    "tactics on the whole state run — follow / revert enter on the first bar of a state run the tactics keep, not only on its onset bar",
  cooldown: "pacing — after an exit the config waits N bars before re-entering the symbol",
};

export function SettingsPage() {
  const [s, setS] = useState<Any>(null);
  const [wf, setWf] = useState<Any>(null);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [base, setBase] = useState<string>("");
  const [ask, setAsk] = useState<null | "live" | "reset" | "mainnet">(null);
  // server status at save time (server clock): applied once a compute newer than it used the saved settings
  const [savedAt, setSavedAt] = useState<null | { settingsAt: number; lastComputeAt: number }>(
    null,
  );
  const fileRef = useRef<HTMLInputElement>(null);
  const { data: st } = usePoll(() => coreStatus(), 2500);
  const status = st as Any;
  /** `sent`: the form as it was saved; edits made since then stay on top of the reloaded settings. */
  const load = (sent?: { s: Any; wf: Any }) =>
    coreSettings()
      .then((d: Any) => {
        setS((cur: Any) => (sent ? keepEdits(cur, sent.s, d.settings) : d.settings));
        setWf((cur: Any) => (sent ? keepEdits(cur, sent.wf, d.wf) : d.wf));
        setBase(JSON.stringify({ settings: d.settings, wf: d.wf }));
      })
      .catch((e) => setError(String(e?.message ?? e)));
  useEffect(() => {
    void load();
  }, []);
  if (!s || !wf) return <>{error ? <ErrorNote error={error} /> : <Empty>Loading…</Empty>}</>;
  const dirty = base !== "" && JSON.stringify({ settings: s, wf }) !== base;
  const onMainnet = s.live?.connId === MAINNET_CONN;
  const applied =
    !!savedAt &&
    !!status &&
    status.appliedSettingsAt >= status.settingsAt &&
    (status.settingsAt > savedAt.settingsAt || status.lastComputeAt > savedAt.lastComputeAt) &&
    !status.pending;
  const applyState = !savedAt
    ? null
    : applied
      ? `applied in compute #${status.computes}`
      : status?.state === "computing"
        ? `applying… ${progressText(status)}`
        : "applying…";
  const set = (path: string[], v: unknown) => {
    setS((prev: Any) => {
      const next = structuredClone(prev);
      let o = next;
      for (const k of path.slice(0, -1)) o = o[k] ??= {};
      o[path[path.length - 1]] = v;
      return next;
    });
    setSaved(null);
  };
  const setW = (k: string, v: unknown) => {
    setWf((p: Any) => ({ ...p, [k]: v }));
    setSaved(null);
  };
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      // send only what changed on this page (another tab / an applied preset is not overwritten)
      const b = base ? JSON.parse(base) : { settings: {}, wf: {} };
      const diff = (cur: Any, old: Any) =>
        Object.fromEntries(
          Object.keys(cur)
            .filter((k) => JSON.stringify(cur[k]) !== JSON.stringify(old?.[k]))
            .map((k) => [k, cur[k]]),
        );
      const pre = (await coreStatus().catch(() => status)) as Any;
      await saveCoreSettings({ data: { settings: diff(s, b.settings), wf: diff(wf, b.wf) } });
      setSavedAt({ settingsAt: pre?.settingsAt ?? 0, lastComputeAt: pre?.lastComputeAt ?? 0 });
      setSaved("Saved");
      await load({ s, wf });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const importFile = (f: File) =>
    f.text().then((t) => {
      try {
        const j = JSON.parse(t);
        // older exports lack newer sections (axis, tactics …): merge over the loaded settings, never replace them
        const merge = (a: Any, b: Any): Any => {
          if (!b || typeof b !== "object" || Array.isArray(b)) return b ?? a;
          const out: Any = { ...(a ?? {}) };
          for (const k of Object.keys(b))
            out[k] =
              a && typeof a[k] === "object" && !Array.isArray(a[k]) ? merge(a[k], b[k]) : b[k];
          return out;
        };
        // an import never switches Live on by itself: enabling goes through the Live confirmation
        const wantLive = j.settings?.live?.enabled === true && !s.live.enabled;
        if (j.settings?.live && j.settings.live.enabled === true) delete j.settings.live.enabled;
        // switching to the mainnet connection while Live is on is confirmed too
        const toMainnet =
          j.settings?.live?.connId === "bingx-x01" &&
          s.live.connId !== "bingx-x01" &&
          s.live.enabled;
        if (toMainnet) delete j.settings.live.connId;
        if (j.settings) setS((cur: Any) => merge(cur, j.settings));
        if (j.wf) setWf((cur: Any) => ({ ...cur, ...j.wf }));
        setSaved("Imported — press Save to apply");
        if (toMainnet) setAsk("mainnet");
        else if (wantLive) setAsk("live");
      } catch {
        setError("Not a settings JSON");
      }
    });
  return (
    <>
      <ErrorNote error={error} />
      <Confirm
        open={ask !== null}
        title={
          ask === "live"
            ? `Enable the Live stage on ${s.live.connId}?`
            : ask === "mainnet"
              ? "Switch the Live connection to bingx-x01 (mainnet)?"
              : "Discard unsaved changes?"
        }
        danger={ask === "live" || ask === "mainnet"}
        confirm={
          ask === "live" ? "Enable Live" : ask === "mainnet" ? "Switch to mainnet" : "Discard"
        }
        body={
          ask === "mainnet" ? (
            <>
              <p className="v2-down" style={{ fontWeight: 600 }}>
                Live is on — after Save, orders go to the MAINNET account with real money.
              </p>
              <p>
                Up to {s.live.maxPositions > 0 ? s.live.maxPositions : "unlimited"} positions, each sized{" "}
                {sizeText(s.live, s.sizing?.mode)}. Takes effect after Save.
              </p>
            </>
          ) : ask === "live" ? (
            <>
              {s.live.connId === "bingx-x01" ? (
                <p className="v2-down" style={{ fontWeight: 600 }}>
                  This is the MAINNET account — real money.
                </p>
              ) : null}
              <p>
                Orders are only sent when the host also has CTS_CORE_LIVE=1 and API keys, and only
                while the rolling simulated run holds PF ≥ {s.gates.minPf} and is stable. Up to{" "}
                {s.live.maxPositions > 0 ? s.live.maxPositions : "unlimited"} positions, each sized{" "}
                {sizeText(s.live, s.sizing?.mode)}. Takes effect after Save.
              </p>
            </>
          ) : (
            "Your edits on this page are lost and the saved settings are loaded again."
          )
        }
        onCancel={() => setAsk(null)}
        onConfirm={() => {
          if (ask === "live") set(["live", "enabled"], true);
          else if (ask === "mainnet") set(["live", "connId"], "bingx-x01");
          else void load();
          setAsk(null);
        }}
      />
      <Panel
        title="Settings"
        sub="stored in the in-memory SQLite (kv) and applied on the next compute"
        right={
          <>
            {dirty && <Pill kind="acc">unsaved changes</Pill>}
            {!dirty && saved && (
              <Pill kind={applied ? "ok" : undefined}>
                {saved} · {applyState}
              </Pill>
            )}
            <button type="button" className="v2-btn" onClick={() => fileRef.current?.click()}>
              Import
            </button>
            <input
              ref={fileRef}
              type="file"
              accept="application/json"
              hidden
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) void importFile(f);
                e.target.value = ""; // the same file can be imported again
              }}
            />
            <button
              type="button"
              className="v2-btn"
              onClick={() =>
                downloadFile("cts-core-settings.json", JSON.stringify({ settings: s, wf }, null, 2))
              }
            >
              Export
            </button>
            <button
              type="button"
              className="v2-btn"
              disabled={!dirty}
              onClick={() => setAsk("reset")}
            >
              Discard
            </button>
            <button
              type="button"
              className="v2-btn primary"
              disabled={busy || !dirty}
              onClick={save}
            >
              {busy ? "Saving…" : "Save"}
            </button>
          </>
        }
      >
        <div className="v2-grid v2-cols-4">
          <Field
            label="Symbols"
            hint={`top by ${SYMBOL_RANK[s.symbolRank ?? "volatility1h"] ?? s.symbolRank}`}
          >
            <Num int value={s.symbols} min={1} max={120} onChange={(v) => set(["symbols"], v)} />
          </Field>
          <Field label="Base data" hint="1m candles; covers the longest lane history">
            <div className="v2-input" style={{ display: "flex", alignItems: "center" }}>
              {Math.max(...(s.tfs ?? [1]).map((tf: number) => s.tfDays?.[String(tf)] ?? 0))} days of
              1m
            </div>
          </Field>
          <Field label="Symbol ranking" hint={s.symbolRank === "change1h5m" ? "sum of 12 absolute 5m percentage changes ÷12 over the last completed hour; native exchange 5m candles; ties by volume" : "how the universe of symbols is picked"}>
            <select
              className="v2-select"
              aria-label="Symbol ranking"
              value={s.symbolRank ?? "volatility1h"}
              onChange={(e) => set(["symbolRank"], e.target.value)}
            >
              {SYMBOL_RANK_CHOICES.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.label}
                </option>
              ))}
            </select>
          </Field>
          <Field
            label="Symbol offset"
            hint="skip this many symbols at the top of the ranking (desks sharing one account take disjoint slices) · 0 = none"
          >
            <Num
              int
              value={s.symbolOffset ?? 0}
              min={0}
              max={200}
              onChange={(v) => set(["symbolOffset"], Math.round(v))}
            />
          </Field>
          <Field
            label="Forced symbols"
            hint="always in the universe whatever their rank (comma separated, e.g. XRP, SOL, BCH); the ranking fills the rest up to the symbol count"
          >
            <ForcedSymbols
              value={s.forceSymbols ?? []}
              onChange={(v) => set(["forceSymbols"], v)}
            />
          </Field>
          <Field label="Cycle (ms)" hint="checks for newly closed bars · 100 – 600000">
            <Num
              value={s.cycleMs}
              step={50}
              min={100}
              max={600_000}
              onChange={(v) => set(["cycleMs"], v)}
            />
          </Field>
          <Field label="Tick (ms)" hint="paper positions marked to market · 50 – 10000 · active order execution checks run independently every 100 ms">
            <Num
              value={s.tickMs ?? 100}
              step={50}
              min={50}
              max={10_000}
              onChange={(v) => set(["tickMs"], v)}
            />
          </Field>
          <Field
            label="Position cost (round trip, %)"
            hint="Modeled cost deducted once per round trip. The fee model combines entry and exit rates with per-side slippage."
          >
            <Num pct min={0} max={MAX_MODEL_RT_COST} value={s.cost} onChange={(v) => set(["cost"], v)} />
          </Field>
          <Field
            label="Base order unit (% of balance)"
            hint="each order unit is this share of account wallet balance at entry and compounds with realized balance; range and strategy volume factors multiply it"
          >
            <Num
              pct
              step={0.1}
              min={0.001}
              max={0.25}
              value={s.sizing?.pct ?? 0.002}
              onChange={(v) => set(["sizing", "pct"], v)}
            />
          </Field>
          <Field label="Paper balance ($)" hint="starting equity of the paper book">
            <Num
              value={s.paperBalance ?? 1000}
              min={1}
              max={100_000_000}
              onChange={(v) => set(["paperBalance"], v)}
            />
          </Field>
          <Field
            label="Main config sets"
            hint="validated pairs given strategy sets · 0 = every validated"
          >
            <Num
              value={s.mainTop}
              min={0}
              max={100_000}
              onChange={(v) => set(["mainTop"], Math.round(v))}
            />
          </Field>
          <Field label="Main refine top" hint="eligible indication lanes · 0 = all">
            <Num
              value={s.refineTop}
              min={0}
              max={100_000}
              onChange={(v) => set(["refineTop"], Math.round(v))}
            />
          </Field>
          <Field label="Evaluated top" hint="Last-N and continuous evaluation · 0 = every refined config">
            <Num
              value={s.evalTop}
              min={0}
              max={100_000}
              onChange={(v) => set(["evalTop"], Math.round(v))}
            />
          </Field>
          <Field label="Armed portfolio" hint="max bots in the armed portfolio · 1 – 40">
            <Num
              value={s.armTop ?? 10}
              min={1}
              max={40}
              onChange={(v) => set(["armTop"], Math.round(v))}
            />
          </Field>
        </div>
      </Panel>

      <Panel
        title="Timeframes"
        sub="every lane is processed: independent, and combined where it agrees with every higher enabled timeframe"
      >
        <Timeframes tfs={s.tfs} tfDays={s.tfDays} set={set} />
      </Panel>

      <Panel
        title="Signals"
        sub="Signals range + independent Exit · own candidate grid, historical ranking and entry gates"
      >
        <SignalsSettings signals={s.signals} set={set} status={status?.signals} grid={s.grid} positionMode={!!s.gates.positionWindows} positionMainN={s.gates.positionWindows?.main} signalMinDaily={s.tactics?.signalMinDaily} />
      </Panel>

      <div className="v2-grid v2-cols-2">
        <Panel
          title="Gates"
          sub="Base can discover low Micro targets at their own floor; post-Base qualification stays above neutral PF 1"
          right={
            <select
              className="v2-select"
              aria-label="Gate preset"
              onChange={(e) =>
                e.target.value && set(["gates"], { ...s.gates, ...GATE_PRESETS[e.target.value] })
              }
              defaultValue=""
            >
              <option value="">preset…</option>
              {Object.keys(GATE_PRESETS).map((k) => (
                <option key={k} value={k}>
                  {k}
                </option>
              ))}
            </select>
          }
        >
          {s.gates.positionWindows ? (
            <PositionWindowSettings value={s.gates.positionWindows} set={set} />
          ) : (
            <Panel title="Historical evaluation policy" sub="This imported research configuration still uses legacy windows. Enable completed-position evaluation to use Last-N settings.">
              <button type="button" className="v2-btn" onClick={() => set(["gates", "positionWindows"], structuredClone(DEFAULT_POSITION_WINDOWS))}>
                Use completed position windows
              </button>
            </Panel>
          )}
      <div className="v2-grid v2-cols-2">
            <StepPfSettings value={s.gates.stepPf} set={set} />
            <IndependentPfSettings gates={s.gates} set={set} />
            <Field label="Min PF" hint="1.05 – 1.50">
              <select
                className="v2-select"
                value={MIN_PF_CHOICES.reduce((a, b) =>
                  Math.abs(b - s.gates.minPf) < Math.abs(a - s.gates.minPf) ? b : a,
                )}
                onChange={(e) => set(["gates", "minPf"], Number(e.target.value))}
              >
                {MIN_PF_CHOICES.map((v) => (
                  <option key={v} value={v}>
                    {v.toFixed(2)}
                  </option>
                ))}
              </select>
            </Field>
            {(
              [
                ["micro", "Micro min PF"],
                ["minimal", "Minimal min PF"],
                ["minimalPlus", "Minimal Plus min PF"],
                ["short", "Short min PF"],
                ["general", "General min PF"],
                ["long", "Long min PF"],
                ["lowRange", "Low-Range min PF"],
              ] as const
            ).map(([k, label]) => {
              const v = s.gates.rangeMinPf?.[k];
              const choices = k === "short" ? RANGE_PF_CHOICES.filter((c) => c >= 1.1) : RANGE_PF_CHOICES;
              const effective = k === "short" && v !== undefined ? Math.max(1.1, v) : v;
              return (
                <Field key={k} label={label} hint={k === "short" ? "stage min PF, at least 1.10 (empty = Min PF, floored at 1.10)" : k === "minimalPlus" ? "this range's stage min PF (empty = Minimal's)" : "this range's stage min PF (empty = Min PF)"}>
                  <select
                    className="v2-select"
                    value={
                      effective === undefined
                        ? ""
                        : String(
                            choices.reduce((a, b) =>
                              Math.abs(b - effective) < Math.abs(a - effective) ? b : a,
                            ),
                          )
                    }
                    onChange={(e) =>
                      set(
                        ["gates", "rangeMinPf", k],
                        e.target.value === "" ? undefined : Number(e.target.value),
                      )
                    }
                  >
                    <option value="">{k === "minimalPlus" ? "= Minimal" : "= Min PF"}</option>
                    {choices.map((c) => (
                      <option key={c} value={String(c)}>
                        {c.toFixed(2)}
                      </option>
                    ))}
                  </select>
                </Field>
              );
            })}
            <Field label="Micro Base PF at net TP ≤0.3%" hint="Base discovery only for the lowest configured Micro net targets. Main, Real and Exec still require the Micro range floor above PF 1.">
              <Num min={0.5} max={1.5} step={0.05} value={s.gates.baseMicroMinPf ?? 0.9}
                onChange={(v) => set(["gates", "baseMicroMinPf"], v)} />
            </Field>
            <Field hidden={!!s.gates.positionWindows} label="Max DDT (hours)" hint="longest drawdown time, 2 – 35 h">
              <select
                className="v2-select"
                value={MAX_DDT_CHOICES.reduce((a, b) =>
                  Math.abs(b - s.gates.maxDdtH) < Math.abs(a - s.gates.maxDdtH) ? b : a,
                )}
                onChange={(e) => set(["gates", "maxDdtH"], Number(e.target.value))}
              >
                {MAX_DDT_CHOICES.map((v) => (
                  <option key={v} value={v}>
                    {v} h
                  </option>
                ))}
              </select>
            </Field>
            <Field hidden={!!s.gates.positionWindows}
              label="Min DDT (hours)"
              hint="floor under the DDT limit: it scales with a config's history (max DDT per 72 h), and never drops below this · 0 = no floor · 0 – 72 h"
            >
              <Num
                step={1}
                min={0}
                max={72}
                value={s.gates.minDdtH ?? 0}
                onChange={(v) => set(["gates", "minDdtH"], v)}
              />
            </Field>
            <Field
              label="Max DDR"
              hint="max drawdown ratio: a config's largest drawdown ÷ its net result over the window (Base, seat selection, validation and the Real last-N) · off = no limit"
            >
              <select
                className="v2-select"
                aria-label="Max drawdown ratio"
                value={String(s.gates.maxDdr ?? 0)}
                onChange={(e) => set(["gates", "maxDdr"], Number(e.target.value))}
              >
                {[0, 3, 2, 1.5, 1, 0.75, 0.5].map((v) => (
                  <option key={v} value={String(v)}>
                    {v ? v.toFixed(2) : "off"}
                  </option>
                ))}
              </select>
            </Field>
            <Field hidden={!!s.gates.positionWindows} label="Min trades" hint="closed trades a config needs · 1 – 500">
              <Num
                int
                value={s.gates.minTrades}
                min={1}
                max={500}
                onChange={(v) => set(["gates", "minTrades"], v)}
              />
            </Field>
            <Field label="Eval quorum (0–1)" hint="share of eval windows that must pass">
              <Num
                step={0.05}
                min={0}
                max={1}
                value={s.gates.quorum}
                onChange={(v) => set(["gates", "quorum"], v)}
              />
            </Field>
            <Field
              label="Base sets min PF"
              hint="Default 1.10. Base construction floor for untagged / Wide sets; tagged ranges retain their separately configured floors. Every set must pass its own later validation before execution · 0.5 – 1.5"
            >
              <Num
                step={0.01}
                min={0.5}
                max={1.5}
                value={s.gates.baseSetsMinPf ?? s.gates.minPf}
                onChange={(v) => set(["gates", "baseSetsMinPf"], v)}
              />
            </Field>
            <Field hidden={!!s.gates.positionWindows} label="Base last-N (closes)"
              hint="the latest completed closes of each exact Base cell must also pass its own PF floor; partial samples use the Last-N floor below · 0 = off · 0 – 500">
              <Num int min={0} max={500} value={s.gates.baseLastN ?? 40}
                onChange={(v) => set(["gates", "baseLastN"], v)} />
            </Field>
            <Field hidden={!!s.gates.positionWindows} label="Micro Base last-N"
              hint="each Micro Base cell uses its own latest closes; the overall Base last-N switch can turn this off · default 30 · 0 – 500">
              <Num int min={0} max={500} value={s.gates.baseRangeLastN?.micro ?? s.gates.baseLastN ?? 40}
                onChange={(v) => set(["gates", "baseRangeLastN"], { ...s.gates.baseRangeLastN, micro: v })} />
            </Field>
            <Field hidden={!!s.gates.positionWindows} label="Minimal Base last-N"
              hint="each Minimal Base cell uses its own latest closes; the overall Base last-N switch can turn this off · default 30 · 0 – 500">
              <Num int min={0} max={500} value={s.gates.baseRangeLastN?.minimal ?? s.gates.baseLastN ?? 40}
                onChange={(v) => set(["gates", "baseRangeLastN"], { ...s.gates.baseRangeLastN, minimal: v })} />
            </Field>
            <Field hidden={!!s.gates.positionWindows}
              label="Sample warm-up"
              hint="a check that cannot be computed yet counts as valid until the closes are there, then is judged normally: the drawdown of a last-N window shorter than N, a symbol with no close of this config yet, fewer than two stability blocks. The result itself is always judged on the closes there are · off = strict (a short sample fails)"
            >
              <Switch
                label="warm-up"
                checked={s.gates.warmup !== false}
                onChange={(v) => set(["gates", "warmup"], v)}
              />
            </Field>
            <Field hidden={!!s.gates.positionWindows}
              label="Last-N floor (closes)"
              hint="a config with fewer than N closes but at least this many is judged on all of them in every last-N gate (validation, entry, range gate, Normal base), and this wins over the warm-up for those gates · 0 = strict (fewer than N fails, or waits under the warm-up) · default 5 · 0 – 100"
            >
              <Num
                int
                min={0}
                max={100}
                value={s.gates.lastNFloor ?? 0}
                onChange={(v) => set(["gates", "lastNFloor"], v)}
              />
            </Field>
          </div>
        </Panel>
        <Panel
          title="Independent Historic Exit"
          sub="Separate, opt-in category · each configured source lane and side has its own Base, prehistory fit and holdout gate"
        >
          {(() => {
            const exits = s.exitStrategy ?? DEFAULT_SETTINGS.exitStrategy;
            const timeframes: number[] = exits.timeframes?.length ? exits.timeframes : [1, 5, 15];
            const toggleTimeframe = (tf: number, on: boolean) => {
              const next = on
                ? [...new Set([...timeframes, tf])].sort((a, b) => a - b)
                : timeframes.filter((value) => value !== tf);
              if (next.length) set(["exitStrategy", "timeframes"], next);
            };
            return (
              <div className="v2-grid v2-cols-3">
                <Field
                  label="Historic Exit"
                  hint="builds independently qualified Exit configs only for configured source lanes; turning this off retains protection for held Exit positions"
                >
                  <Switch
                    label="Build independent Exit"
                    checked={exits.enabled !== false}
                    onChange={(v) => set(["exitStrategy", "enabled"], v)}
                  />
                </Field>
                <Field
                  label="Exit timeframes"
                  hint="allowed configured source lanes; combined lanes confirm with completed higher bars"
                >
                  <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
                    {[1, 5, 15, 30].map((tf) => (
                      <Switch
                        key={tf}
                        label={`${tf}m`}
                        checked={timeframes.includes(tf)}
                        disabled={!s.tfs?.includes(tf) && !timeframes.includes(tf)}
                        onChange={(v) => toggleTimeframe(tf, v)}
                      />
                    ))}
                  </div>
                </Field>
                <Field
                  label="Independent tactics and relations"
                  hint="allow configured Tactic, Micro and relation sources and combined lanes within this category"
                >
                  <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
                    <Switch
                      label="Tactics"
                      checked={exits.includeTactics !== false}
                      onChange={(v) => set(["exitStrategy", "includeTactics"], v)}
                    />
                    <Switch
                      label="Micro"
                      checked={exits.includeMicro === true}
                      onChange={(v) => set(["exitStrategy", "includeMicro"], v)}
                    />
                    <Switch
                      label="Relations"
                      checked={exits.includeRelations !== false}
                      onChange={(v) => set(["exitStrategy", "includeRelations"], v)}
                    />
                    <Switch
                      label="Combined lanes"
                      checked={exits.includeCombined !== false}
                      onChange={(v) => set(["exitStrategy", "includeCombined"], v)}
                    />
                  </div>
                </Field>
                <Field
                  label="Prehistory lookback (h)"
                  hint="0 = all available prehistory; only completed bars before the run are used"
                >
                  <Num
                    int
                    min={0}
                    max={720}
                    value={exits.lookbackH}
                    onChange={(v) => set(["exitStrategy", "lookbackH"], Math.round(v))}
                  />
                </Field>
                <Field
                  label="Fit fraction"
                  hint="older segment fits candidates; newer prehistory validates them"
                >
                  <Num
                    step={0.05}
                    min={0.5}
                    max={0.8}
                    value={exits.trainFraction}
                    onChange={(v) => set(["exitStrategy", "trainFraction"], v)}
                  />
                </Field>
                <Field
                  label="Minimum Base / holdout PF"
                  hint="return-based after modeled costs; Tactic sources retain at least 1.1"
                >
                  <Num
                    step={0.05}
                    min={1.05}
                    max={10}
                    value={exits.minPf}
                    onChange={(v) => set(["exitStrategy", "minPf"], v)}
                  />
                </Field>
                <Field label="Exit maximum hold (hours)" hint="Exit's own time horizon, 0.5 – 96 h; shortened when the fit history is short.">
                  <Num min={0.5} max={96} step={0.5} value={exits.holdH} onChange={(v) => set(["exitStrategy", "holdH"], v)} />
                </Field>
                <StepHolds title="Exit" value={exits.maxHoldByStep} onChange={(v) => set(["exitStrategy", "maxHoldByStep"], v)} />
                <Field
                  label="Fit entries / side"
                  hint="minimum completed source moves used to fit each direction"
                >
                  <Num
                    int
                    min={5}
                    max={1000}
                    value={exits.minEntries}
                    onChange={(v) => set(["exitStrategy", "minEntries"], Math.round(v))}
                  />
                </Field>
                <Field
                  label="Holdout closes / config"
                  hint="minimum executed simulated closes before the candidate can qualify"
                >
                  <Num
                    int
                    min={2}
                    max={500}
                    value={exits.minValidationTrades}
                    onChange={(v) => set(["exitStrategy", "minValidationTrades"], Math.round(v))}
                  />
                </Field>
                <Field
                  label="MFE fit quantiles"
                  hint="candidate target distances from fitted favorable moves; 0.2–0.95"
                >
                  <List
                    value={exits.quantiles}
                    onChange={(v) => set(["exitStrategy", "quantiles"], v)}
                  />
                </Field>
                <div style={{ gridColumn: "1 / -1" }}>
                  <div style={{ fontWeight: 600 }}>Additional Signal Exit ranges</div>
                  <p className="v2-muted">
                    The original fit remains enabled. Each added horizon fits its own price moves;
                    distance scales fitted favorable and adverse moves before existing protection caps.
                    Close changes use completed closes for fitting and real OHLC for validation.
                    All configs retain independent holdout and Last-N gates. The config cap below is
                    shared across these ranges; identical economic configs are counted once.
                  </p>
                  {(exits.signalRanges ?? []).map((range: Any, i: number) => {
                    const update = (patch: Any) => set(["exitStrategy", "signalRanges"],
                      exits.signalRanges.map((r: Any, j: number) => j === i ? { ...r, ...patch } : r));
                    return <div key={i} className="v2-grid v2-cols-4" style={{ marginBottom: 8 }}>
                      <Field label={`Range ${i + 1} horizon (h)`}>
                        <Num min={0.5} max={96} step={0.5} value={range.holdH} onChange={(holdH) => update({ holdH })} />
                      </Field>
                      <Field label="Distance multiplier">
                        <Num min={1} max={3} step={0.25} value={range.distance} onChange={(distance) => update({ distance })} />
                      </Field>
                      <Field label="Price structure">
                        <select className="v2-select" aria-label={`Signal Exit range ${i + 1} price structure`}
                          value={range.basis} onChange={(e) => update({ basis: e.target.value })}>
                          <option value="extrema">High / low excursions</option>
                          <option value="close">Completed close changes</option>
                        </select>
                      </Field>
                      <button type="button" className="v2-btn" onClick={() => set(["exitStrategy", "signalRanges"],
                        exits.signalRanges.filter((_: Any, j: number) => j !== i))}>Remove range {i + 1}</button>
                    </div>;
                  })}
                  <button type="button" className="v2-btn" disabled={(exits.signalRanges?.length ?? 0) >= 6}
                    onClick={() => {
                      const current = exits.signalRanges ?? [];
                      const holdH = [3, 6, 12, 24, 48, 96].find((h) => !current.some((r: Any) =>
                        r.holdH === h && r.distance === 1.5 && r.basis === "close"));
                      if (holdH) set(["exitStrategy", "signalRanges"], [...current, { holdH, distance: 1.5, basis: "close" }]);
                    }}>Add Signal Exit range</button>
                </div>
                <Field
                  label="MAE stop quantiles"
                  hint="adaptive stop distances from fitted adverse moves; 0.2–0.95"
                >
                  <List
                    value={exits.stopQuantiles}
                    onChange={(v) => set(["exitStrategy", "stopQuantiles"], v)}
                  />
                </Field>
                <Field
                  label="Max qualified Exit configs / source"
                  hint="Retain up to 6–512 independently qualified configurations per source across Exit tactics and directions. Every generated fit is tested on held-out history first; failed fits consume no slots. Entry-time gates still apply."
                >
                  <Num
                    int
                    min={6}
                    max={512}
                    value={exits.maxConfigsPerPair}
                    onChange={(v) => set(["exitStrategy", "maxConfigsPerPair"], Math.round(v))}
                  />
                </Field>
                <Field label="Exit range volume ratio" hint="Independent of Wide and Signal parameter ranges. Base order volume × indication ratio × Exit ratio; default 1.0.">
                  <VolumeFactorInput value={exits.volumeFactor ?? 1}
                    onChange={v => set(["exitStrategy","volumeFactor"],v)} />
                </Field>
                <Field
                  label="Fitted TP range (%)"
                  hint="target-distance floor and cap fitted from prehistory"
                >
                  <div className="v2-grid v2-cols-2" style={{ gap: 6 }}>
                    <Num
                      pct
                      step={0.1}
                      min={0.001}
                      max={0.5}
                      value={exits.minTp}
                      onChange={(v) => set(["exitStrategy", "minTp"], v)}
                    />
                    <Num
                      pct
                      step={0.1}
                      min={0.002}
                      max={1}
                      value={exits.maxTp}
                      onChange={(v) => set(["exitStrategy", "maxTp"], v)}
                    />
                  </div>
                </Field>
                <Field label="Maximum fitted SL (%)" hint="upper bound on fitted stop distance">
                  <Num
                    pct
                    step={0.1}
                    min={0.005}
                    max={1}
                    value={exits.maxSl}
                    onChange={(v) => set(["exitStrategy", "maxSl"], v)}
                  />
                </Field>
                <Field label="Trail shares × fitted TP" hint="0.1–0.95 of the candidate target">
                  <List
                    pct
                    value={exits.trailShares}
                    onChange={(v) => set(["exitStrategy", "trailShares"], v)}
                  />
                </Field>
                <Field
                  label="Static stop multiples × fitted TP"
                  hint="0.25–5 times the candidate target"
                >
                  <List
                    value={exits.stopMultiples}
                    onChange={(v) => set(["exitStrategy", "stopMultiples"], v)}
                  />
                </Field>
                <Field
                  label="Exit validation slices"
                  hint="Split held-out history into 1–4 chronological parts. Every part must independently meet minimum closes, PF and drawdown gates. PF 1 is neutral; above 1 is profitable after modeled costs."
                >
                  <Num min={1} max={4} step={1} value={exits.validationSlices ?? 1}
                    onChange={(v) => set(["exitStrategy", "validationSlices"], Math.round(v))} />
                </Field>
                <Field
                  label="Green active-hour share"
                  hint="0.5 = at least half of active UTC close-hours green when 6+ hours are present"
                >
                  <Num
                    step={0.05}
                    min={0}
                    max={1}
                    value={exits.minGreenHourShare}
                    onChange={(v) => set(["exitStrategy", "minGreenHourShare"], v)}
                  />
                </Field>
              </div>
            );
          })()}
        </Panel>
        <Panel
          title="Strategies"
          sub="Ordinary processing uses enabled strategy ranges + Exit, excluding Signals. Signals has its own grid above. Base computes every configured sub-strategy."
          right={
            <select
              className="v2-select"
              aria-label="Strategy preset"
              onChange={(e) =>
                e.target.value && set(["toggles"], { ...STRATEGY_PRESETS[e.target.value].toggles })
              }
              defaultValue=""
            >
              <option value="">preset…</option>
              {Object.entries(STRATEGY_PRESETS).map(([k, v]) => (
                <option key={k} value={k}>
                  {v.label}
                </option>
              ))}
            </select>
          }
        >
              <VolumeRatioSliders value={s.relationalVolumeRatios} onChange={v=>set(["relationalVolumeRatios"],v)} buckets={{strategies:['normal','trailing','axis','block','dca','exit'],ranges:['wide','mc','mn','mp','sh','gn','lg','lr','sig','exit']}}/>
          <p className="v2-muted">Normal off keeps its calculations for enabled Block, DCA and Axis strategies, including their own validation. It blocks standalone Normal and Trailing entries. Trailing off excludes trailing from every strategy. Overall and range switches must both allow progression.</p>
          <div className="v2-lines" style={{ gap: 8 }}>
            {([['wide','Wide'],['mc','Micro'],['mn','Minimal'],['mp','Minimal plus'],['sh','Short / Low-Range'],['gn','General / Normal'],['lg','Long'],['lr','Low-Range'],['sig','Signals'],['exit','Exit']] as const).map(([tag,label]) => <div key={tag} className="v2-grid v2-cols-3">
              <span>{label}</span>{(['normal','trailing'] as const).map(key=><Switch key={key} label={`${label} ${key} processing`} checked={wf.rangeOpts?.[tag]?.[key] !== false} onChange={v=>setW('rangeOpts',{...wf.rangeOpts,[tag]:{...wf.rangeOpts?.[tag],[key]:v}})} />)}
            </div>)}
          </div>
          <div className="v2-lines" style={{ gap: 8 }}>
            {Object.keys(TOGGLE_HELP).map((k) => (
              <div key={k} style={{ display: "flex", gap: 10, alignItems: "center" }}>
                <Switch
                  label={k}
                  checked={k === "axis" ? s.toggles[k] !== false : !!s.toggles[k]}
                  onChange={(v) => set(["toggles", k], v)}
                />
                <div>
                  <div style={{ fontWeight: 600 }}>{k}</div>
                  <div className="v2-muted" style={{ fontSize: "var(--v-fs-xs)" }}>
                    {TOGGLE_HELP[k]}
                  </div>
                </div>
              </div>
            ))}
          </div>
        </Panel>
      </div>

      <div className="v2-grid v2-cols-2">
        <Panel
          title="Position cost"
          sub="Entry fee + exit fee + modeled slippage, deducted once per closed funded unit. Auto refreshes account rates; actual fills and fees determine executed results."
        >
          <div className="v2-grid v2-cols-3">
            <Field label="Position cost mode" hint="Auto uses the selected account's current schedule with configured fallbacks. Manual fixes modeled rates; measured execution still uses actual fees.">
              <select className="v2-select" aria-label="Position cost mode" value={s.fees?.mode ?? "auto"}
                onChange={e => { const mode = e.target.value as "auto" | "manual"; set(["fees", "mode"], mode);
                  set(["cost"], roundTripCostFromFees({...DEFAULT_MODEL_FEES, ...s.fees, mode})); }}>
                <option value="auto">Auto · account rates</option><option value="manual">Manual · configured rates</option>
              </select>
            </Field>
            {(["entry", "exit"] as const).map(role => <Field key={role} label={`Modeled ${role} fee role`} hint="Use taker for market orders. Maker requires an actual maker fill; choosing a model assumption does not change venue order type.">
              <select className="v2-select" aria-label={`Modeled ${role} fee role`} value={s.fees?.[role] ?? "taker"}
                onChange={e => { const feeRole = e.target.value as "maker" | "taker"; set(["fees", role], feeRole);
                  set(["cost"], roundTripCostFromFees({...DEFAULT_MODEL_FEES, ...s.fees, [role]: feeRole})); }}>
                <option value="taker">Taker</option><option value="maker">Maker</option>
              </select>
            </Field>)}
            <Field label="Configured taker fee (%)" hint="Default 0.08%; account-specific in Auto.">
              <Num
                pct
                step={0.001}
                min={0}
                max={0.01}
                value={s.fees?.taker ?? DEFAULT_MODEL_FEES.taker}
                onChange={(v) => {
                  set(["fees", "taker"], v);
                  set(["cost"], roundTripCostFromFees({ ...DEFAULT_MODEL_FEES, ...s.fees, taker: v }));
                }}
              />
            </Field>
            <Field label="Configured maker fee (%)" hint="Default 0.05%; account-specific in Auto.">
              <Num
                pct
                step={0.001}
                min={0}
                max={0.01}
                value={s.fees?.maker ?? DEFAULT_MODEL_FEES.maker}
                onChange={(v) => { set(["fees", "maker"], v); set(["cost"], roundTripCostFromFees({...DEFAULT_MODEL_FEES, ...s.fees, maker:v})); }}
              />
            </Field>
            <Field label="Slippage model" hint="Fee ratio or an absolute allowance per side. Measured fill prices already contain actual slippage.">
              <select className="v2-select" aria-label="Slippage model" value={s.fees?.slippageMode ?? (s.fees?.slippageRatio === undefined ? "absolute" : "ratio")}
                onChange={e => { const slippageMode = e.target.value as "ratio" | "absolute"; set(["fees", "slippageMode"], slippageMode);
                  set(["cost"], roundTripCostFromFees({...DEFAULT_MODEL_FEES, ...s.fees, slippageMode})); }}>
                <option value="ratio">Fee ratio</option><option value="absolute">Absolute per side</option>
              </select>
            </Field>
            <Field label="Absolute slippage per side (%)" hint="Used by the absolute model; default 0%.">
              <Num pct step={.001} min={0} max={.01} value={s.fees?.slippage ?? 0}
                onChange={slippage => {set(["fees", "slippage"], slippage); set(["cost"], roundTripCostFromFees({...DEFAULT_MODEL_FEES, ...s.fees, slippage})); }} />
            </Field>
            <Field label="Slippage / fee ratio" hint="0.1 means 10% of the applicable fee">
              <Num step={0.05} min={0} max={10}
                value={s.fees?.slippageRatio ?? DEFAULT_MODEL_FEES.slippageRatio}
                onChange={(v) => {
                  set(["fees", "slippageRatio"], v);
                  set(["cost"], roundTripCostFromFees({ ...DEFAULT_MODEL_FEES, ...s.fees, slippageRatio: v }));
                }} />
            </Field>
          </div>
          <div className="v2-muted" style={{ fontSize: "var(--v-fs-xs)", marginTop: 6 }}>
            Round trip deducted per position: <strong>{((s.cost ?? 0) * 100).toFixed(3)} %</strong>.
            Auto refreshes selected account schedules. Manual retains configured rates. Unknown rates use configured fallbacks. Measured fill prices already include slippage; actual fees are charged once.
          </div>
        </Panel>
        <Panel
          title="Auto-adjust (live feedback)"
          sub="per strategy config set: the last N positions, re-scored with the measured live cost"
          right={
            <Switch
              label="Auto-adjust enabled"
              checked={!!s.adjust?.enabled}
              onChange={(v) => set(["adjust", "enabled"], v)}
            />
          }
        >
          <div className="v2-grid v2-cols-3">
            <Field label="Positions (last N)" hint="positions per set judged · 5 – 100">
              <Num
                int
                value={s.adjust?.window ?? 15}
                min={5}
                max={100}
                onChange={(v) => set(["adjust", "window"], Math.round(v))}
              />
            </Field>
            <Field label="Adjust below PF" hint="step up (wider SL / trail) below this · 0.5 – 2">
              <Num
                step={0.05}
                min={0.5}
                max={2}
                value={s.adjust?.triggerPf ?? 1}
                onChange={(v) => set(["adjust", "triggerPf"], v)}
              />
            </Field>
            <Field label="Step back at PF" hint="at or above this · 0.5 – 3, ≥ the adjust PF">
              <Num
                step={0.05}
                min={0.5}
                max={3}
                value={s.adjust?.recoverPf ?? 1.2}
                onChange={(v) => set(["adjust", "recoverPf"], v)}
              />
            </Field>
            <Field label="Min SL step (%)" hint="0.01 – 2">
              <Num
                pct
                step={0.01}
                min={0.0001}
                max={0.02}
                value={s.adjust?.slStep ?? 0.002}
                onChange={(v) => set(["adjust", "slStep"], v)}
              />
            </Field>
            <Field label="Min SL max (%)" hint="cap · 0.1 – 20">
              <Num
                pct
                step={0.1}
                min={0.001}
                max={0.2}
                value={s.adjust?.slMax ?? 0.03}
                onChange={(v) => set(["adjust", "slMax"], v)}
              />
            </Field>
            <Field label="Pause at caps (h)" hint="pause a set still below at the caps · 0 – 168">
              <Num
                value={s.adjust?.pauseH ?? 12}
                min={0}
                max={168}
                onChange={(v) => set(["adjust", "pauseH"], v)}
              />
            </Field>
            <Field label="Min trail step (%)" hint="0.01 – 2">
              <Num
                pct
                step={0.01}
                min={0.0001}
                max={0.02}
                value={s.adjust?.trailStep ?? 0.001}
                onChange={(v) => set(["adjust", "trailStep"], v)}
              />
            </Field>
            <Field label="Min trail max (%)" hint="cap · 0.1 – 20">
              <Num
                pct
                step={0.1}
                min={0.001}
                max={0.2}
                value={s.adjust?.trailMax ?? 0.02}
                onChange={(v) => set(["adjust", "trailMax"], v)}
              />
            </Field>
            <Field
              label="SL scale per level (%)"
              hint="each level widens the set's own stop by this share of itself (0 = off: only the minimum above) · 0 – 200"
            >
              <Num
                pct
                step={5}
                min={0}
                max={2}
                value={s.adjust?.slScale ?? 0}
                onChange={(v) => set(["adjust", "slScale"], v)}
              />
            </Field>
            <Field
              label="Trail scale per level (%)"
              hint="each level widens the set's own trailing distance by this share of itself (0 = off) · 0 – 200"
            >
              <Num
                pct
                step={5}
                min={0}
                max={2}
                value={s.adjust?.trailScale ?? 0}
                onChange={(v) => set(["adjust", "trailScale"], v)}
              />
            </Field>
            <Field
              label="Scale max (×)"
              hint="the relative steps widen a set to at most this multiple · 1 – 5"
            >
              <Num
                step={0.25}
                min={1}
                max={5}
                value={s.adjust?.scaleMax ?? 2}
                onChange={(v) => set(["adjust", "scaleMax"], v)}
              />
            </Field>
            <Field
              label="Closes per step"
              hint="new closes a set needs after a step before the next one · 1 – 100"
            >
              <Num
                step={1}
                min={1}
                max={100}
                value={s.adjust?.stepEvery ?? 1}
                onChange={(v) => set(["adjust", "stepEvery"], Math.round(v))}
              />
            </Field>
            <Field label="Auto-cost" hint="raise the engine cost to the measured live cost">
              <Switch
                label="Auto-cost"
                checked={!!s.adjust?.autoCost}
                onChange={(v) => set(["adjust", "autoCost"], v)}
              />
            </Field>
          </div>
        </Panel>
      </div>

      <div className="v2-grid v2-cols-2">
        <Panel
          title="Tactics"
          sub="entry filters for every combo (Base → Live); each only removes entries — switch off to compute plain signals"
        >
          <div className="v2-lines" style={{ gap: 8 }}>
            {Object.keys(TACTIC_HELP).map((k) => (
              <div key={k} style={{ display: "flex", gap: 10, alignItems: "center" }}>
                <Switch
                  label={k}
                  checked={!!s.tactics?.[k]}
                  onChange={(v) => set(["tactics", k], v)}
                />
                <div style={{ flex: 1 }}>
                  <div style={{ fontWeight: 600 }}>{k}</div>
                  <div className="v2-muted" style={{ fontSize: "var(--v-fs-xs)" }}>
                    {TACTIC_HELP[k]}
                  </div>
                </div>
                {k === "cooldown" && (
                  <div style={{ width: 90 }}>
                    <Num
                      int
                      value={s.tactics?.cooldownBars ?? 4}
                      min={0}
                      max={96}
                      onChange={(v) => set(["tactics", "cooldownBars"], v)}
                    />
                  </div>
                )}
              </div>
            ))}
          </div>
        </Panel>
        <Panel
          title="Indication types"
          sub="switched-off types are not computed anywhere (Base → Live)"
        >
          <div className="v2-grid v2-cols-3" style={{ gap: 8 }}>
            {INDICATION_KINDS.map((k) => {
              const on = !(s.disabledKinds ?? []).includes(k);
              return (
                <div key={k} style={{ display: "flex", gap: 8, alignItems: "center" }}>
                  <Switch
                    label={`indication type ${indicationKindLabel(k)}`}
                    checked={on}
                    onChange={(v) =>
                      set(
                        ["disabledKinds"],
                        v
                          ? (s.disabledKinds ?? []).filter((x: string) => x !== k)
                          : [...(s.disabledKinds ?? []), k],
                      )
                    }
                  />
                  <span style={{ fontWeight: 600 }}>{indicationKindLabel(k)}</span>
                </div>
              );
            })}
          </div>
          <div style={{ marginTop: 10 }}>
            <MicroFocusInfo
              focus={s.focus ?? []}
              pinned={s.pinned ?? []}
              disabled={(s.disabledKinds ?? []).includes("micro")}
              onInclude={() => {
                set(["focus"], includeMicroInFocus(s.focus ?? [], MICRO_CONFIG_IDS));
                set(
                  ["disabledKinds"],
                  (s.disabledKinds ?? []).filter((kind: string) => kind !== "micro"),
                );
              }}
            />
            <div style={{ marginTop: 10 }}>
              <button type="button" className="v2-btn" onClick={() => {
                set(["focus"], includeIndicationsInFocus(s.focus ?? [], LOW_RANGE_IDS));
                set(["disabledKinds"], (s.disabledKinds ?? []).filter((kind: string) => kind !== "low-range"));
                set(["grid", "lowRange"], { ...DEFAULT_LOW_RANGE_GRID, ...(s.grid?.lowRange ?? {}), enabled: true });
              }}>Include Low-Range sources in focus</button>
              <div className="v2-muted" style={{ fontSize: "var(--v-fs-xs)", marginTop: 5 }}>
                {indicationFocusCoverage(s.focus ?? [], LOW_RANGE_IDS, s.pinned ?? []).covered}/{LOW_RANGE_IDS.length} variants in focus.
                Each source, lane and Short cell has independent Base and post-Base gates; candidate history is not a venue fill.
              </div>
            </div>
              <VolumeRatioSliders overall value={s.relationalVolumeRatios} onChange={v=>set(["relationalVolumeRatios"],v)} buckets={{indicationTypes:INDICATION_KINDS,indications:TACTIC_IDS}}/>
            <DcaTacticFocusInfo focus={s.focus??[]} pinned={s.pinned??[]} disabled={(s.disabledKinds??[]).includes('tactic')} onInclude={ids=>{set(['focus'],includeIndicationsInFocus(s.focus??[],ids));set(['disabledKinds'],(s.disabledKinds??[]).filter((kind:string)=>kind!=='tactic'));}}/>
            <TacticFocusInfo
              focus={s.focus ?? []}
              pinned={s.pinned ?? []}
              disabled={(s.disabledKinds ?? []).includes("tactic")}
              onInclude={() => {
                set(["focus"], includeTacticInFocus(s.focus ?? [], TACTIC_IDS));
                set(
                  ["disabledKinds"],
                  (s.disabledKinds ?? []).filter((kind: string) => kind !== "tactic"),
                );
              }}
            />
          </div>
          <div style={{ marginTop: 10 }}>
            <InverseFocusInfo focus={s.focus ?? []} pinned={s.pinned ?? []}
              disabled={(s.disabledKinds ?? []).includes("inverse")}
              onInclude={() => {
                set(["focus"], includeIndicationsInFocus(s.focus ?? [], INVERSE_CONFIG_IDS));
                set(["disabledKinds"], (s.disabledKinds ?? []).filter((kind: string) => kind !== "inverse"));
              }} />
          </div>
          <div style={{ marginTop: 10 }}>
            <RelateFocusInfo
              focus={s.focus ?? []}
              pinned={s.pinned ?? []}
              disabled={(s.disabledKinds ?? []).includes("relate")}
              onInclude={() => {
                set(["focus"], includeRelateInFocus(s.focus ?? [], RELATE_IDS));
                set(
                  ["disabledKinds"],
                  (s.disabledKinds ?? []).filter((kind: string) => kind !== "relate"),
                );
              }}
            />
          </div>
          <div style={{ marginTop: 10 }}>
            <BreakFocusInfo
              focus={s.focus ?? []}
              pinned={s.pinned ?? []}
              disabled={(s.disabledKinds ?? []).includes("break")}
              onInclude={() => {
                set(["focus"], includeBreakInFocus(s.focus ?? [], BREAK_IDS));
                set(
                  ["disabledKinds"],
                  (s.disabledKinds ?? []).filter((kind: string) => kind !== "break"),
                );
              }}
            />
          </div>
          <p className="v2-muted" style={{ fontSize: "var(--v-fs-xs)", margin: "10px 0 0" }}>
            Tactic indication: Short and Medium configurations run independently on each selected
            regular or combined timeframe lane. Relate: 1/5/15m trend combinations run on their
            anchor lane, with completed-bar higher-timeframe confirmation and separate
            drawdown/activity profiles. Break: Donchian, squeeze and retest configurations use their
            own anchor lane and drawdown horizon.
          </p>
          <details style={{ marginTop: 8, fontSize: "var(--v-fs-xs)" }}>
            <summary>Tactic techniques</summary>
            <div className="v2-lines" style={{ marginTop: 8 }}>
              {TACTIC_TECHNIQUES.map((technique) => (
                <div key={technique.id}>
                  <strong>{technique.label}</strong> ·{" "}
                  <span className="v2-muted">{technique.description}</span>
                </div>
              ))}
            </div>
          </details>
          <details style={{ marginTop: 8, fontSize: "var(--v-fs-xs)" }}>
            <summary>Relate timeframe combinations and ratio profiles</summary>
            <div className="v2-lines" style={{ marginTop: 8 }}>
              <div>
                <strong>Timeframes:</strong> {RELATE_SUBSETS.map((x) => x.join("+")).join(", ")}{" "}
                minutes; each config runs on the smallest timeframe in its subset.
              </div>
              {RELATE_MODES.map((mode) => (
                <div key={mode.id}>
                  <strong>{mode.label}:</strong> {mode.description}
                </div>
              ))}
              {RELATE_PROFILES.map((profile) => (
                <div key={profile.id}>
                  <strong>{profile.label}:</strong> price drawdown ≤ {profile.priceDrawdownMax} ATR;
                  market drawdown ≤ {profile.marketDrawdownMax} volatility units; last activity{" "}
                  {profile.lastActivityMin}–{profile.lastActivityMax}× prior volume; recent-part and
                  change ratios ≥ {profile.activityPartMin}× / {profile.activityChangeMin}×; market
                  activity ≤ {profile.marketActivityMax}×.
                </div>
              ))}
              <div className="v2-muted">
                The 40 exact IDs include 28 standard and 12 Micro aliases. Standard configs use each
                range's timeframe minimum; Micro aliases qualify for Micro and, with
                grid.minimal.microInds, Minimal.
              </div>
            </div>
          </details>
        </Panel>
        <Panel
          title="Focus"
          sub="restrict Base to these bot|indication pairs (empty = every combo) · pinned pairs always go on"
        >
          <Field
            label="Pairs"
            hint="comma separated, e.g. follow|rsi-mom-14-25 — presets fill this"
          >
            <FocusText value={s.focus ?? []} onChange={(v) => set(["focus"], v)} />
          </Field>
          <div className="v2-muted" style={{ fontSize: "var(--v-fs-xs)", marginTop: 6 }}>
            {(s.focus ?? []).length ? `${s.focus.length} pairs` : "all combos"}
          </div>
          <div style={{ marginTop: 10 }}>
            <Field
              label="Pinned pairs"
              hint="proven wide-trail pairs always taken through Main → Real besides whatever Base passes (they must still pass Base) · up to 80 · empty = none"
            >
              <FocusText value={s.pinned ?? []} onChange={(v) => set(["pinned"], v)} />
            </Field>
            <div className="v2-muted" style={{ fontSize: "var(--v-fs-xs)", marginTop: 6 }}>
              {(s.pinned ?? []).length} pinned
            </div>
          </div>
        </Panel>
      </div>

      <div className="v2-grid v2-cols-4">
        <Panel title="Block">
          <div className="v2-grid v2-cols-2">
            <Field label="Automatic Block counts"
              hint="Evaluate candidate counts from accepted, settled orders. Each source uses its own entry-time attribution.">
              <Switch label="Automatic Block counts" checked={!!s.block.windowAuto}
                onChange={(v) => set(["block", "windowAuto"], v)} />
            </Field>
            <Field label="Independent Block sources"
              hint="Select a count separately for each config, symbol, direction, indication, type and overall source.">
              <Switch label="Independent Block sources" checked={!!s.block.windowIndependent}
                onChange={(v) => set(["block", "windowIndependent"], v)} />
            </Field>
            <Field label="Block auto minimum completed samples"
              hint="At least 30 settled, attributed results for a candidate. Fewer results cannot select it.">
              <Num int min={30} max={5000} value={s.block.windowMinSamples ?? 30}
                onChange={(v) => { set(["block", "windowMinSamples"], v);
                  if ((s.block.windowLookback ?? 300) < v) set(["block", "windowLookback"], v); }} />
            </Field>
            <Field label="Block auto evaluation last-N" hint="Maximum retained sample for each candidate, at least the minimum samples.">
              <Num int min={s.block.windowMinSamples ?? 30} max={5000} value={s.block.windowLookback ?? 300}
                onChange={(v) => set(["block", "windowLookback"], v)} />
            </Field>
            <Field label="Block auto candidate counts" hint="Independent candidate windows, 1–500; each needs its own evidence.">
              <List value={s.block.windowCandidates ?? [5, 10, 15, 25, 35]}
                onChange={(v) => set(["block", "windowCandidates"], v)} />
            </Field>
          </div>
          <div className="v2-grid v2-cols-2">
            <Field
              label="Ratio per level"
              hint="common extra base volume per passing level · 0.2 = +20% with continuous steps · Shared can use its own override"
            >
              <Num
                step={0.05}
                min={0}
                max={2}
                value={s.block.ratio}
                onChange={(v) => set(["block", "ratio"], v)}
              />
            </Field>
            <Field
              label="Shared ratio per level"
              hint={
                s.block.sharedRatio === undefined
                  ? `Uses the common ratio (${s.block.ratio}) until edited. Editing saves a Shared-only override; choose a higher ratio here for stronger Shared stacking.`
                  : "Shared-only override · strongest qualifying source uses this ratio; Additive and Overall use the common ratio. Max stack still bounds the total."
              }
            >
              <Num
                step={0.05}
                min={0}
                max={2}
                value={s.block.sharedRatio ?? s.block.ratio}
                onChange={(v) => set(["block", "sharedRatio"], v)}
              />
            </Field>
            <Field label="Max level (last-n 1..N)">
              <Num
                value={s.block.maxLevel}
                min={1}
                max={12}
                onChange={(v) => set(["block", "maxLevel"], v)}
              />
            </Field>
            <Field
              label="Active min level"
              hint="Block Active: entries below this level are skipped"
            >
              <Num
                value={s.block.minActiveLevel}
                min={1}
                max={12}
                onChange={(v) => set(["block", "minActiveLevel"], v)}
              />
            </Field>
            <Field
              label="Volume steps"
              hint="equal steps up to Max stack; larger raises round down, positive raises below one step keep their exact ratio (0 = continuous)"
            >
              <Num
                value={s.block.steps ?? 0}
                min={0}
                max={12}
                onChange={(v) => set(["block", "steps"], v)}
              />
            </Field>
            <Field
              label="Pause after a win"
              hint="closes a source waits after a positive raised position (0 = none)"
            >
              <Num
                value={s.block.pause ?? 0}
                min={0}
                max={12}
                onChange={(v) => set(["block", "pause"], v)}
              />
            </Field>
            {(["mc", "mn", "other"] as const).flatMap(range => (["longWin", "longLoss", "shortWin", "shortLoss"] as const).map(outcome => (
              <Field key={range + outcome} label={`${range === "mc" ? "Micro" : range === "mn" ? "Minimal" : "Other ranges"} · minutes after ${outcome.startsWith("long") ? "long" : "short"} ${outcome.endsWith("Win") ? "win" : "loss"}`}
                hint="Pause new Block additions for the same config, indication, symbol and direction after an accepted close. Zero disables this timer.">
                <Num value={s.block.lanePauseMin?.[range]?.[outcome] ?? s.block.lanePauseMin?.[range]?.[outcome.endsWith("Win") ? "win" : "loss"] ?? 0} min={0} max={1440} int
                  onChange={v => set(["block", "lanePauseMin"], { ...s.block.lanePauseMin,
                    [range]: { ...s.block.lanePauseMin?.[range], [outcome]: v } })} />
              </Field>
            )))}
            <Field
              label="Pause after a loss"
              hint="Wait this many closes of the same raised source. Recovery rules take priority. Zero disables the pause."
            >
              <Num value={s.block.lossPause ?? 0} min={0} max={12} int
                onChange={(v) => set(["block", "lossPause"], v)} />
            </Field>
            <Field
              label="Max stack"
              hint="total base + all Block source additions (default 8×) · Overall: the whole stack of every source's leg within it, sources share this cap; additions never compound"
            >
              <Num
                step={0.1}
                min={1}
                max={MAX_EXTERNAL_STACK}
                value={s.block.maxMult}
                onChange={(v) => set(["block", "maxMult"], v)}
              />
            </Field>
            <Field
              label="Increase per relation"
              hint="volume added per passing relation (also the S2 relation-volume default) · 0.05 – 1"
            >
              <Num
                step={0.05}
                min={0.05}
                max={1}
                value={s.block.increase ?? 0.4}
                onChange={(v) => set(["block", "increase"], v)}
              />
            </Field>
          </div>
          {(() => {
            const ratio = blockRatioOf(s.block);
            const cap = blockStackCap(s.block);
            const extra = stepRaise(ratio, s.block, cap - 1);
            const continuous = Math.min(Math.max(0, cap - 1), ratio);
            const quantized = (s.block.steps ?? 0) > 0;
            const changed = Math.abs(extra - continuous) > 1e-9;
            return (
              <div
                className={changed ? "v2-warn" : "v2-muted"}
                style={{ fontSize: "var(--v-fs-xs)", marginTop: 8 }}
              >
                One passing level with the current {s.block.mode ?? "shared"} ratio gives{" "}
                {(1 + extra).toFixed(2)}× base volume
                {quantized
                  ? ` after volume-step rounding (${(1 + continuous).toFixed(2)}× before rounding)`
                  : "; continuous steps use the configured ratio within Max stack"}
                .
                {changed
                  ? " Volume steps round this raise down within the configured ratio; set Volume steps to 0 for the exact per-level ratio."
                  : ""}
                {quantized && !changed
                  ? " Volume steps never increase the configured raise; a positive raise smaller than one step is kept exactly."
                  : ""}
                {s.block.mode === "overall"
                  ? " Each source calculates its leg independently; all legs together remain inside Max stack."
                  : ""}
              </div>
            );
          })()}
          <BlockSources block={s.block} set={set} />
          <div className="v2-grid v2-cols-2" style={{ marginTop: 10 }}>
            {BLOCK_SOURCE_HELP.map(([source]) => (
              <Field key={source} label={`${source === "type" ? "Strategy type" : source} ratio multiplier`}
                hint={`Multiplies the standard ratio; effective addition per level ${blockRatioOf(s.block, source as Parameters<typeof blockRatioOf>[1]).toFixed(3)}× before steps and the shared cap.`}>
                <Num step={0.1} min={0} max={10}
                  value={s.block.sourceRatios?.[source as keyof NonNullable<typeof s.block.sourceRatios>] ?? 1}
                  onChange={(v) => set(["block", "sourceRatios"], { ...s.block.sourceRatios, [source]: v })} />
              </Field>
            ))}
          </div>
          <Field label="Retain group volume until net break-even"
            hint="Enabled by default. Each raised Block group keeps its last applied extra volume through losses until that group's accepted extra-leg net returns to zero. Groups recover independently; this does not double size after losses or change exits or PF gates.">
            <input type="checkbox" checked={!!s.block.holdUntilNet}
              onChange={(e) => set(["block", "holdUntilNet"], e.target.checked)} />
          </Field>
          {(() => {
            const r = { ...DEFAULT_BLOCK.ranges!, ...(s.block.ranges ?? {}) };
            const putR = (k: string, v: [number, number]) =>
              set(["block", "ranges"], { ...r, [k]: v });
            return (
              <div style={{ marginTop: 10 }}>
                <div style={{ fontWeight: 600, fontSize: "var(--v-fs-sm)" }}>Allowed ranges</div>
                <div className="v2-muted" style={{ fontSize: "var(--v-fs-xs)", marginBottom: 6 }}>
                  min · max each Block knob may take (presets and sweeps stay inside)
                </div>
                <div className="v2-grid v2-cols-2">
                  <Span
                    label="Levels"
                    hint="1 – 12"
                    value={r.levels}
                    lo={1}
                    hi={12}
                    onChange={(v) => putR("levels", v)}
                  />
                  <Span
                    label="Volume ratio"
                    hint="0.05 – 2"
                    value={r.volRatio}
                    lo={0.05}
                    hi={2}
                    step={0.05}
                    onChange={(v) => putR("volRatio", v)}
                  />
                  <Span
                    label="Volume steps"
                    hint="0 – 12"
                    value={r.steps}
                    lo={0}
                    hi={12}
                    onChange={(v) => putR("steps", v)}
                  />
                  <Span
                    label="Increase"
                    hint="0.05 – 1"
                    value={r.increase}
                    lo={0.05}
                    hi={1}
                    step={0.05}
                    onChange={(v) => putR("increase", v)}
                  />
                  <Span
                    label="Pause"
                    hint="0 – 12"
                    value={r.pause}
                    lo={0}
                    hi={12}
                    onChange={(v) => putR("pause", v)}
                  />
                </div>
              </div>
            );
          })()}
        </Panel>
        <Panel title="Axis" sub="ladder toward the axis price">
          <div className="v2-grid v2-cols-2">
            <Field
              label="Mode"
              hint={
                s.axis?.mode === "desk"
                  ? "desk: signal side, resting rungs at axis ∓ k × spacing, desk SL / TP (S2)"
                  : "revert: back toward the axis, base leg at the next open"
              }
            >
              <select
                className="v2-select"
                value={s.axis?.mode ?? "revert"}
                onChange={(e) => set(["axis", "mode"], e.target.value)}
              >
                <option value="revert">revert (mean reversion)</option>
                <option value="desk">desk (S2 ladder)</option>
              </select>
            </Field>
            <Field
              label="Range types"
              hint="each one its own tape · volume = ATR × (1.15 − min(vol × 8, 0.45))"
            >
              <div style={{ display: "flex", flexWrap: "wrap", gap: 10 }}>
                {AXIS_RANGES.map((r) => {
                  const cur = s.axis?.ranges?.length ? s.axis.ranges : AXIS_RANGES.slice(0, 4);
                  const on = cur.includes(r);
                  return (
                    <span key={r} style={{ display: "inline-flex", gap: 6, alignItems: "center" }}>
                      <Switch
                        label={`axis range ${r}`}
                        checked={on}
                        disabled={on && cur.length === 1}
                        onChange={(v) =>
                          set(
                            ["axis", "ranges"],
                            AXIS_RANGES.filter((x) => (x === r ? v : cur.includes(x))),
                          )
                        }
                      />
                      {r}
                    </span>
                  );
                })}
              </div>
            </Field>
            <Field
              label={s.axis?.mode === "desk" ? "Rungs (min 2)" : "Legs (incl. base)"}
              hint="1 – 8"
            >
              <Num
                int
                value={s.axis?.levels ?? 3}
                min={1}
                max={8}
                onChange={(v) => set(["axis", "levels"], v)}
              />
            </Field>
            <Field label="Spacing (ATR)" hint="0.1 – 5">
              <Num
                step={0.1}
                min={0.1}
                max={5}
                value={s.axis?.spacing ?? 0.7}
                onChange={(v) => set(["axis", "spacing"], v)}
              />
            </Field>
            <Field label="Axis volume per set" hint="relative to its base set · 0.1 =10% · captured at entry">
              <Num step={0.1} min={0.1} max={5} value={s.axis?.volumeFactor ?? 1}
                onChange={(v) => set(["axis", "volumeFactor"], v)} />
            </Field>
            <Field label="Rung size (× Axis base)" hint="0.1 – 5">
              <Num
                step={0.1}
                min={0.1}
                max={5}
                value={s.axis?.ratio ?? 1}
                onChange={(v) => set(["axis", "ratio"], v)}
              />
            </Field>
            <Field label="Axis EMA (bars)" hint="5 – 400 · used when the minutes below are 0">
              <Num
                min={5}
                max={400}
                value={s.axis?.center ?? 50}
                onChange={(v) => set(["axis", "center"], v)}
              />
            </Field>
            <Field
              label="Axis EMA (minutes)"
              hint="converted to each lane's bars (old desk ≈ 132) · 0 = the bar period above"
            >
              <Num
                min={0}
                max={1440}
                value={s.axis?.centerMin ?? 0}
                onChange={(v) => set(["axis", "centerMin"], Math.round(v))}
              />
            </Field>
            <Field
              label="Ladder depths"
              hint="every depth (legs, 1 – 8) its own tape per range type · empty = the legs above"
            >
              <List
                value={s.axis?.levelsSet?.length ? s.axis.levelsSet : [s.axis?.levels ?? 3]}
                onChange={(v) =>
                  set(
                    ["axis", "levelsSet"],
                    [...new Set(v.map((x) => Math.round(x)).filter((x) => x >= 1 && x <= 8))],
                  )
                }
              />
            </Field>
            <Field
              label="Exits"
              hint="managed: target just past the moving axis, breakeven at 0.85 risk · fixed: target = the axis at the signal (revert mode)"
            >
              <select
                className="v2-select"
                aria-label="Axis exits"
                value={s.axis?.exits ?? "managed"}
                onChange={(e) => set(["axis", "exits"], e.target.value)}
              >
                <option value="managed">managed</option>
                <option value="fixed">fixed</option>
              </select>
            </Field>
            <Field label="Axis maximum hold (minutes)" hint="Hard time limit of the Wide Axis ladders, independent of DCA. 0 = the shared 8 h (a winning leg up to 16 h). Per-range ladders have their own limits below.">
              <Num int min={0} max={1440} value={s.axis?.maxHoldMin ?? 0} onChange={(v) => set(["axis", "maxHoldMin"], v)} />
            </Field>
            {s.axis?.exits === "fixed" && (
              <StepHolds title="Axis" value={s.axis?.maxHoldByStep} onChange={(v) => set(["axis", "maxHoldByStep"], v)} />
            )}
            {s.axis?.perRange && ([["micro", "Micro"], ["minimal", "Minimal"], ["minimalPlus", "Minimal Plus"], ["short", "Short"], ["general", "General"], ["long", "Long"]] as const)
              .map(([k, label]) => (
                <Field key={k} label={`Axis ${label} maximum hold (minutes)`} hint="Time limit of the Axis ladders in this range. 0 = the range cell's own hold.">
                  <Num int min={0} max={1440} value={s.axis?.maxHoldByRange?.[k] ?? 0} onChange={(v) => set(["axis", "maxHoldByRange", k], v)} />
                </Field>
              ))}
            <Field label="Min displacement (ATR)" hint="0 – 10, below the max">
              <Num
                step={0.05}
                min={0}
                max={10}
                value={s.axis?.minDisp ?? 0.35}
                onChange={(v) => set(["axis", "minDisp"], v)}
              />
            </Field>
            <Field label="Max displacement (ATR)" hint="0.1 – 20">
              <Num
                step={0.1}
                min={0.1}
                max={20}
                value={s.axis?.maxDisp ?? 2.6}
                onChange={(v) => set(["axis", "maxDisp"], v)}
              />
            </Field>
            {s.axis?.mode === "desk" && (
              <>
                <Field
                  label="Desk SL (ATR)"
                  hint="slDist: min(ATR × this, 0.42 spacing), ≥ 0.35 ATR"
                >
                  <Num
                    step={0.1}
                    min={0.2}
                    max={2}
                    value={s.axis?.slAtr ?? 0.7}
                    onChange={(v) => set(["axis", "slAtr"], v)}
                  />
                </Field>
                <Field label="Desk TP / SL ratio" hint="0.2 – 3, step 0.2">
                  <Num
                    step={0.2}
                    min={0.2}
                    max={3}
                    value={s.axis?.tpRatio ?? 2.2}
                    onChange={(v) => set(["axis", "tpRatio"], v)}
                  />
                </Field>
                <Field label="Rung expiry (bars)" hint="0 = the protect's hold">
                  <Num
                    int
                    min={0}
                    max={500}
                    value={s.axis?.expiry ?? 0}
                    onChange={(v) => set(["axis", "expiry"], v)}
                  />
                </Field>
                <Field label="Hybrid trailing %" hint="0.4 – 2.4 (S2 trail)">
                  <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                    <Switch
                      label="axis hybrid"
                      checked={!!s.axis?.hybrid}
                      onChange={(v) => set(["axis", "hybrid"], v)}
                    />
                    <Num
                      step={0.2}
                      min={0.4}
                      max={2.4}
                      value={s.axis?.trailPct ?? 0.8}
                      onChange={(v) => set(["axis", "trailPct"], v)}
                    />
                  </div>
                </Field>
              </>
            )}
            <Field
              label="Axis per range"
              hint="besides the Wide ladders, each range a pair passed in Base (Micro, Minimal, Short, …) gets its own desk ladders, targets held inside that range's band, judged at the range's min PF and range gate. With it on, a pair builds Wide Axis / DCA only when it passed Base for Wide"
            >
              <Switch
                label="Axis per range"
                checked={s.axis?.perRange === true}
                onChange={(v) => set(["axis", "perRange"], v)}
              />
            </Field>
            <Field label="Axis range matrix" hint="With Axis per range, evaluate each eligible TP and hold across every selected depth, spacing type and hybrid mode. This increases tape count.">
              <Switch label="Axis range matrix" checked={s.axis?.rangeMatrix === true}
                onChange={(v) => set(["axis", "rangeMatrix"], v)} />
            </Field>
          </div>
        </Panel>
        <Panel title="DCA">
          <div className="v2-grid v2-cols-2">
            <Field
              label="Levels"
              hint="deeper legs after the base leg · the stack is at most 5 stages (base + 4)"
            >
              <Num
                int
                value={s.dca.levels}
                min={1}
                max={4}
                onChange={(v) => set(["dca", "levels"], v)}
              />
            </Field>
            <Field label="Addition × original base" hint="each added leg uses this many original base notional units; never compounds · default: two additions of 2.5×, total 6×; compare drawdown before enabling">
              <Num step={0.1} min={0.1} max={2.5} value={s.dca.addRatio ?? 1}
                onChange={(v) => set(["dca", "addRatio"], v)} />
            </Field>
            <Field label="Maximum addition distance (%)"
              hint="Caps the deepest level from original entry. Defaults: 1% and 2%. Signals shorten spacing if needed to fit their configured stop (0.8% and 1.6% with a 2% cap). Zero preserves legacy uncapped spacing; this is not the stop distance.">
              <Num pct min={0} max={0.1} value={s.dca.maxDistance ?? 0}
                onChange={(v) => set(["dca", "maxDistance"], v)} />
            </Field>
            <Field
              label="Step (%)"
              hint="distance between levels (unless a step × target is set) · 0.1 – 10"
            >
              <Num
                pct
                min={0.001}
                max={0.1}
                value={s.dca.step}
                onChange={(v) => set(["dca", "step"], v)}
              />
            </Field>
            <Field
              label="Targets (%)"
              hint="DCA take-profit targets, each its own config · up to 12, 0.2 – 20"
            >
              <List
                pct
                value={s.dca.tp?.length ? s.dca.tp : DCA_TP_DEFAULT}
                onChange={(v) =>
                  set(["dca", "tp"], v.filter((x) => x >= 0.002 && x <= 0.2).slice(0, 12))
                }
              />
            </Field>
            <Field label="DCA maximum hold (minutes)" hint="Hard time limit of the DCA ladders, independent of Axis. 0 = the shared 8 h.">
              <Num int min={0} max={1440} value={s.dca.maxHoldMin ?? 0} onChange={(v) => set(["dca", "maxHoldMin"], v)} />
            </Field>
            <Field label="DCA Active maximum hold (minutes)" hint="DCA Active's own time limit in place of DCA's. 0 = as DCA.">
              <Num int min={0} max={1440} value={s.dca.activeMaxHoldMin ?? 0} onChange={(v) => set(["dca", "activeMaxHoldMin"], v)} />
            </Field>
            <StepHolds title="DCA Active" value={s.dca.activeMaxHoldByStep} onChange={(v) => set(["dca", "activeMaxHoldByStep"], v)} />
            <StepHolds title="DCA" value={s.dca.maxHoldByStep} onChange={(v) => set(["dca", "maxHoldByStep"], v)} />
            <Field
              label="Step × target"
              hint="level distance as a multiple of the DCA target (0 = the % step)"
            >
              <Num
                step={0.25}
                min={0}
                max={5}
                value={s.dca.stepOfTp ?? 0}
                onChange={(v) => set(["dca", "stepOfTp"], v)}
              />
            </Field>
            <Field
              label="Stop gap (levels)"
              hint="the stop sits this many level steps beyond the deepest level"
            >
              <Num
                step={0.25}
                min={0}
                max={5}
                value={s.dca.stopGap ?? 0.5}
                onChange={(v) => set(["dca", "stopGap"], v)}
              />
            </Field>
            <Field
              label="Stop × target"
              hint="DCA stop as a multiple of its target (never inside the deepest level + gap)"
            >
              <Num
                step={0.25}
                min={0.25}
                max={5}
                value={s.dca.slOfTp ?? 1}
                onChange={(v) => set(["dca", "slOfTp"], v)}
              />
            </Field>
          </div>
        </Panel>
        <Panel
          title="Relate"
          sub="post-Base volume adjustment from accepted Real-stage executions with exits"
        >
          <div className="v2-grid v2-cols-2">
            <Field label="Enable Relate" hint="Off by default. Uses only accepted simulated Real executions with exits; it does not read candidate-only or open-position marks.">
              <Switch label="Enable Relate" checked={s.relate.enabled}
                onChange={(v) => set(["relate", "enabled"], v)} />
            </Field>
            <Field label="Auto Mode" hint="Tests loss-step depth and Active thresholds independently for each relation at a 0.2 increment. Both the historical unit PF and modeled sized PF must clear the floor.">
              <Switch label="Relate Auto Mode" checked={s.relate.auto}
                onChange={(v) => set(["relate", "auto"], v)} />
            </Field>
            <Field label="Stack mode" hint="Shared distributes the increase across configured relation weights. Additive sums the weighted increases within the stack cap.">
              <select className="v2-select" aria-label="Relate stack mode" value={s.relate.mode}
                onChange={(e) => set(["relate", "mode"], e.target.value)}>
                <option value="additive">Additive</option>
                <option value="shared">Shared</option>
              </select>
            </Field>
            <Field label="Relation scope" hint="Overall evaluates all relation windows. Each entry still needs qualified evidence from its exact Set.">
              <select className="v2-select" aria-label="Relate relation scope" value={s.relate.scope ?? "selected"}
                onChange={(e) => set(["relate", "scope"], e.target.value)}>
                <option value="selected">Selected relations</option>
                <option value="overall">Overall · all relations</option>
              </select>
            </Field>
            <Field label="Volume increment ratio" hint="Each settled loss adds one step. Each step increases the relation's allocation by this ratio. A win or flat close resets the step.">
              <Num step={0.2} min={0.2} max={6} value={s.relate.ratio}
                onChange={(v) => set(["relate", "ratio"], Math.round(v * 5) / 5)} />
            </Field>
            <Field label="Maximum loss steps" hint="Default 12. Auto uses this value as its maximum depth.">
              <Num int min={2} max={15} value={s.relate.steps}
                onChange={(v) => set(["relate"], { ...s.relate, steps: v, activeStep: Math.min(s.relate.activeStep, v) })} />
            </Field>
            <Field label="Relate Active positions to skip" hint="0 disables skipping. Relate allocates its portion after this many losses. Internal tracking and ordinary orders continue while the portion is inactive.">
              <Num int min={0} max={Math.min(6, s.relate.steps)} value={s.relate.activeStep}
                onChange={(v) => set(["relate", "activeStep"], v)} />
            </Field>
            <Field label="Minimum PF" hint="A relation cannot size orders unless its accepted executed-close unit returns clear this PF. Auto candidates must also clear it.">
              <Num step={0.1} min={0} max={100} value={s.relate.minPf}
                onChange={(v) => set(["relate", "minPf"], v)} />
            </Field>
            <Field label="Last-N evaluation" hint="Executed-close window. The supported range is 60–250; default 250.">
              <Num int min={60} max={250} value={s.relate.lastN}
                onChange={(v) => set(["relate"], { ...s.relate, lastN: v, minTrades: Math.min(s.relate.minTrades, v), recoveryMinTrades: Math.min(s.relate.recoveryMinTrades ?? 12, v) })} />
            </Field>
            <Field label="Minimum sample" hint="The relation needs at least this many executed closes before PF is judged; minimum 60 and no more than Last-N.">
              <Num int min={60} max={s.relate.lastN} value={s.relate.minTrades}
                onChange={(v) => set(["relate", "minTrades"], v)} />
            </Field>
            <Field label="Relate recovery closes" hint="minimum closes at the same loss step, split into earlier and later samples">
              <Num int min={6} max={s.relate.lastN} value={s.relate.recoveryMinTrades ?? 12}
                onChange={(v) => set(["relate"], { ...s.relate, recoveryMinTrades: v })} />
            </Field>
            <Field label="Relate maximum recovery drawdown" hint="fraction of gross sized profit allowed as drawdown in each sample">
              <Num min={0} max={1} step={.05} value={s.relate.recoveryMaxDrawdown ?? .5}
                onChange={(v) => set(["relate"], { ...s.relate, recoveryMaxDrawdown: v })} />
            </Field>
            <Field label="Max external stack × base" hint="Caps the combined Block, coordination, strategy, range, and Relate sizing groups whether Relate adjustments are on or off. The same 8× limit includes possible DCA and Axis ladder fills, which reserve a smaller external base. Venue minimums and account risk caps still apply.">
              <Num int step={1} min={1} max={MAX_EXTERNAL_STACK} value={s.relate.maxStack}
                onChange={(v) => set(["relate", "maxStack"], v)} />
            </Field>
            <Field label="Max SL (%)" hint="For modeled Relate volume raises, the existing fixed entry stop must already be within this distance from the original entry. Wider or unverified stops receive no Relate raise; Active admission still applies, and Max stack may still reserve capacity. This does not move stops; ATR and ladder stops are not yet qualified, and live venue enforcement is not verified.">
              <Num pct step={0.25} min={0.0025} max={0.015} value={s.relate.maxSl}
                onChange={(v) => set(["relate", "maxSl"], Math.round(v * 400) / 400)} />
            </Field>
          </div>
          <div className="v2-muted" style={{ fontSize: "var(--v-fs-xs)", marginTop: 8 }}>
            {(() => {
              const requested = (1 + s.relate.ratio) ** s.relate.steps;
              const applied = Math.min(requested, s.relate.maxStack);
              return `Manual example for one relation and a 1× starting base: ${fmt.num(requested, 2)}× at step ${s.relate.steps}, limited to ${fmt.num(applied, 2)}× by Max stack. Other sizing factors and relations can reach the limit sooner.`;
            })()}
          </div>
          <div className="v2-muted" style={{ fontSize: "var(--v-fs-xs)", marginTop: 8 }}>
            {status?.relateAdjustment
              ? `Last compute: ${status.relateAdjustment.qualified}/${status.relateAdjustment.relations} relations clear PF and sample gates · ${fmt.num(status.relateAdjustment.closes)} relation-key closes · ${fmt.num(status.relateAdjustment.shadowCloses ?? 0)} shadow-only closes · max stack ${fmt.num(status.relateAdjustment.maxStack)}×.`
              : `Auto Mode is ${s.relate.auto ? "on" : "off"}; execution is ${s.relate.enabled ? "on" : "off"}.`}
          </div>
          <div className="v2-lines" style={{ gap: 6, marginTop: 10 }}>
            {RELATE_SOURCE_HELP.map(([source, help]) => (
              <div key={source} style={{ display: "flex", gap: 10, alignItems: "center" }}>
                {s.relate.scope !== "overall" && <Switch label={`Relate source ${source}`} checked={s.relate.sources?.[source] !== false}
                  onChange={(v) => set(["relate", "sources", source], v)} />}
                {(s.relate.scope === "overall" || s.relate.sources?.[source] !== false) && <Field
                  label={`${source === "overall" ? "All symbols" : source === "symbol" ? "Single symbol" : source} volume factor`}>
                  <Num min={0} max={8} step={0.1} value={s.relate.volumeFactors?.[source] ?? 1}
                    onChange={(v) => set(["relate", "volumeFactors", source], v)} />
                </Field>}
                <div>
                  <div style={{ fontWeight: 600, textTransform: "capitalize" }}>{source}</div>
                  <div className="v2-muted" style={{ fontSize: "var(--v-fs-xs)" }}>{help}</div>
                </div>
              </div>
            ))}
          </div>
        </Panel>
        <Panel
          title="Protect grid"
          sub="wide targets, short range, and a minimal range under it — every combination is its own tape (max 20,000 variants)"
        >
          <div className="v2-grid" style={{ gap: 8 }}>
            <Field
              label="Wide volume factor × normal"
              hint="Multiplies the base order unit (default 0.2% of account balance); 1 = neutral. Optional balance-relative budgets apply only when enabled."
            >
              <VolumeFactorInput
                value={s.grid.volumeFactor ?? 1}
                onChange={(v) => set(["grid", "volumeFactor"], v)}
              />
            </Field>
            <Field
              label="TP (%)"
              hint="empty = no wide targets (the position-cost ranges cover them; the default)"
            >
              <List pct allowEmpty value={s.grid.tp} onChange={(v) => set(["grid", "tp"], v)} />
            </Field>
            <SlRatioEditor title="Wide" spec={s.grid} set={(field,value)=>set(["grid",field],value)}/>
            <Field label="Trail share of TP (0 = off)">
              <List value={s.grid.trailOfTp} onChange={(v) => set(["grid", "trailOfTp"], v)} />
            </Field>
            <div className="v2-grid v2-cols-3">
              <Field label="Min trail (%)" hint="0 – 10">
                <Num
                  pct
                  min={0}
                  max={0.1}
                  value={s.grid.minTrail}
                  onChange={(v) => set(["grid", "minTrail"], v)}
                />
              </Field>
              <p className="v2-hint">Initial stops use the overall minimum SL above costs.</p>
              <Field
                label="Base trailed cells"
                hint="Base measures every range cell at trail 0; on, it also measures one trailed cell per target (the middle trail at the middle stop), so a target whose edge needs a trailing stop can pass Base too · one extra Base cell per target"
              >
                <Switch
                  label="trailed cells"
                  checked={!!s.grid.baseTrailCells}
                  onChange={(v) => set(["grid", "baseTrailCells"], v)}
                />
              </Field>
              <Field
                label="Every indication's full config sets"
                hint="measurement: every indication's best Base pair and every passed pair build every range they apply to, every target × stop × trail × hold — the evaluation alone decides the seats · heavy: the whole grid of every indication in memory (sessions, not desks)"
              >
                <Switch
                  label="all sets"
                  checked={!!s.grid.allSets}
                  onChange={(v) => set(["grid", "allSets"], v)}
                />
              </Field>
              <Field
                label="Base-passed ranges only"
                hint="on: a pair builds only the ranges it passed in Base · off: it also builds applicable unpassed ranges for measurement · tagged ranges need their own Base pass; independent untagged DCA / Axis retain their separate policy"
              >
                <Switch
                  label="passed ranges"
                  checked={s.grid.baseRanges !== false}
                  onChange={(v) => set(["grid", "baseRanges"], v)}
                />
              </Field>
              <p className="v2-hint">Initial stops use the overall minimum SL above costs.</p>
              <Field label="Hold (h)">
                <List value={s.grid.holdH} onChange={(v) => set(["grid", "holdH"], v)} />
              </Field>
              <StepHolds title="Wide" value={s.grid.maxHoldByStep} onChange={(v) => set(["grid", "maxHoldByStep"], v)} />
              <TrailingHolds title="Wide" value={s.grid} set={(key, v) => set(["grid", key], v)} />
              <Field
                label="Wide shortest lane"
                hint="the Wide grid's Normal / Trailing cells are built only on this lane and slower · every lane = no floor (the default; Short, General and Long default to 15m)"
              >
                <select
                  className="v2-select"
                  aria-label="Wide shortest lane"
                  value={String(s.grid.wideMinTf ?? 0)}
                  onChange={(e) => set(["grid", "wideMinTf"], Number(e.target.value))}
                >
                  {[...new Set([...MIN_TF_CHOICES, s.grid.wideMinTf ?? 0])]
                    .sort((a, b) => a - b)
                    .map((m) => (
                      <option key={m} value={String(m)}>
                        {m === 0 ? "every lane" : `${m}m and slower`}
                      </option>
                    ))}
                </select>
              </Field>
            </div>
            <div className="v2-grid v2-cols-2">
              <Field label="Micro minimum SL (% of entry)" hint="Independent absolute Micro stop floor. Fees remain in net returns once; other ranges keep their own policy.">
                <Num step={0.01} min={0} max={10} value={s.microMinSlDistancePct ?? 0.1}
                  onChange={(v) => set(["microMinSlDistancePct"], v)} />
              </Field>
              <Field label="Micro minimum trailing gap (% of entry)" hint="Independent gap floor shared by Micro Base evaluation and execution. Held positions retain their captured protection.">
                <Num step={0.01} min={0} max={10} value={s.microMinTrailDistancePct ?? 0.05}
                  onChange={(v) => set(["microMinTrailDistancePct"], v)} />
              </Field>
              <Field
                label="Minimum SL above costs (%)"
                hint="Initial SL adds this net price distance to modeled costs. TP keeps its requested distance; trailing may tighten after entry."
              >
                <Num
                  step={0.1}
                  min={0.1}
                  max={1}
                  value={s.minSlDistancePct ?? 0.1}
                  onChange={(v) => set(["minSlDistancePct"], v)}
                />
              </Field>
              <Field
                label="Trailing floor, every lane (%)"
                hint="no config's trailing distance closer than this after lane scaling"
              >
                <Num
                  pct
                  step={0.05}
                  min={0}
                  max={0.1}
                  value={s.protectFloor?.minTrail ?? 0.005}
                  onChange={(v) => set(["protectFloor", "minTrail"], v)}
                />
              </Field>
            </div>
            <div className="v2-grid v2-cols-2">
              <Field
                label="Trail step (× activation)"
                hint="stop distance once active; 1 = plain trail (best after selection), 0.5 locks in half the move"
              >
                <Num
                  step={0.05}
                  min={0.1}
                  max={1}
                  value={s.grid.trailStep ?? 1}
                  onChange={(v) => set(["grid", "trailStep"], v)}
                />
              </Field>
              <Field label="Trailing distance" hint="Choose whether the gap uses the position's entry or each new peak.">
                <select aria-label="Trailing distance" value={s.grid.trailGapBasis ?? "peak"}
                  onChange={event => set(["grid", "trailGapBasis"], event.target.value)}>
                  <option value="peak">Dynamic · peak-relative</option>
                  <option value="entry">Fixed · entry-relative</option>
                </select>
              </Field>
              <div>
                <div style={{ fontWeight: 600 }}>Independent Trailing-only sets</div>
                <Switch label="Independent Trailing-only sets" checked={!!s.grid.trailingOnly}
                  onChange={(v) => set(["grid", "trailingOnly"], v)} />
                <div className="v2-muted">Own config and Last-N evaluation, no TP from entry, hard start stop at most 3%.</div>
              </div>
              <div style={{ display: "flex", gap: 10, alignItems: "center" }}>
                <Switch
                  label="Trail runs free"
                  checked={!!s.grid.trailFree}
                  onChange={(v) => set(["grid", "trailFree"], v)}
                />
                <div>
                  <div style={{ fontWeight: 600 }}>Trail runs free</div>
                  <div className="v2-muted" style={{ fontSize: "var(--v-fs-xs)" }}>
                    drop the target once the trail is active
                  </div>
                </div>
              </div>
            </div>
            <ProtectRanges grid={s.grid} set={set} focus={s.focus ?? []} pinned={s.pinned ?? []} disabledKinds={s.disabledKinds ?? []} />
          </div>
        </Panel>
      </div>

      <div className="v2-grid v2-cols-2">
        <Panel title="Real stage (walk-forward)" sub="Completed-position samples and independent replay/book limits">
          <ProcessedStageSettings value={wf.processedStages} onChange={(value) => setW("processedStages", value)} />
          <div className="v2-grid v2-cols-3">
            <Field hidden={!!s.gates.positionWindows} label="Pre-calc (h)" hint="Legacy evaluation window">
              <Num value={wf.preH} min={1} max={240} onChange={(v) => setW("preH", v)} />
            </Field>
            <Field hidden={!!s.gates.positionWindows} label="Long window (h)" hint="Legacy evaluation window">
              <Num value={wf.longH} min={24} max={1440} onChange={(v) => setW("longH", v)} />
            </Field>
            <Field label="Sim run (h)" hint="1 – 240">
              <Num value={wf.simH} min={1} max={240} onChange={(v) => setW("simH", v)} />
            </Field>
            <Field
              label="Re-evaluate every (min)"
              hint="≥ 1 min; never finer than one bar (BingX has no sub-minute history)"
            >
              <Num
                value={Math.round((wf.stepH ?? 1) * 60)}
                min={1}
                max={2880}
                onChange={(v) => setW("stepH", Math.max(1, v) / 60)}
              />
            </Field>
            <Field label="Real seats / family" hint="0 = no limit">
              <Num
                value={wf.portfolio}
                min={0}
                max={10_000}
                onChange={(v) => setW("portfolio", Math.round(v))}
              />
            </Field>
            <Field hidden={!!s.gates.positionWindows}
              label="Validate last-N"
              hint={`pre-historic / best set: last closes must clear min PF and DDT · 0 = off · 0 – 200 · mainnet (${MAINNET_CONN}): at least ${MAINNET_VALID_LAST_N} enforced${onMainnet ? " — active now" : ""}`}
            >
              <Num
                value={wf.validLastN ?? 12}
                min={0}
                max={200}
                onChange={(v) => setW("validLastN", Math.round(v))}
              />
            </Field>
            <Field hidden={!!s.gates.positionWindows}
              label="Signals range · validation N"
              hint={`Signals range only: config validation uses this many of its own closed results · 0 = off · 0 – 200 · mainnet (${MAINNET_CONN}): at least ${MAINNET_SIGNAL_VALID_LAST_N} enforced${onMainnet ? " — active now" : ""}`}
            >
              <Num
                value={wf.rangeOpts?.sig?.validLastN ?? wf.signalValidLastN ?? wf.validLastN ?? 0}
                min={0}
                max={200}
                onChange={(v) => setW("rangeOpts", {
                  ...(wf.rangeOpts ?? {}),
                  sig: { ...(wf.rangeOpts?.sig ?? {}), validLastN: Math.round(v) },
                })}
              />
            </Field>
            <Field hidden={!!s.gates.positionWindows}
              label="Signals range · entry N"
              hint={`Signals range only: skip new entries unless this config's own latest results pass · 0 = off · 0 – 200 · mainnet (${MAINNET_CONN}): at least ${MAINNET_LAST_N} enforced${onMainnet ? " — active now" : ""}`}
            >
              <Num
                value={wf.rangeOpts?.sig?.lastN ?? wf.signalValidLastN ?? wf.lastN}
                min={0}
                max={200}
                onChange={(v) => setW("rangeOpts", {
                  ...(wf.rangeOpts ?? {}),
                  sig: { ...(wf.rangeOpts?.sig ?? {}), lastN: Math.round(v) },
                })}
              />
            </Field>
            <Field hidden={!!s.gates.positionWindows}
              label="Live last-N"
              hint={`end stage and live: last closes must clear min PF and DDT again · 0 = off · 0 – 200 · mainnet (${MAINNET_CONN}): at least ${MAINNET_LAST_N} enforced${onMainnet ? " — active now" : ""}`}
            >
              <Num
                int
                value={wf.lastN}
                min={0}
                max={200}
                onChange={(v) => setW("lastN", Math.round(v))}
              />
            </Field>
            <Field label="Last-N min PF" hint="0 – 5">
              <Num
                step={0.05}
                min={0}
                max={5}
                value={wf.lastNMinPf}
                onChange={(v) => setW("lastNMinPf", v)}
              />
            </Field>
            <Field
              label="Robust share"
              hint="hourly pair-seat coordination: share of sibling variants that must pass · 0 – 1; config seats evaluate independently"
            >
              <Num
                step={0.05}
                min={0}
                max={1}
                value={wf.robustFrac}
                onChange={(v) => setW("robustFrac", v)}
              />
            </Field>
            <Field label="Max orders / symbol" hint="0 = no limit">
              <Num
                value={wf.maxPerSymbol}
                min={0}
                max={1000}
                onChange={(v) => setW("maxPerSymbol", Math.round(v))}
              />
            </Field>
            <Field label="Max orders / side" hint="0 = no limit">
              <Num
                value={wf.maxPerSide}
                min={0}
                max={10_000}
                onChange={(v) => setW("maxPerSide", Math.round(v))}
              />
            </Field>
            <Field
              label="Max positions"
              hint="engine positions: symbol × direction, long and short apart; orders on an open one add no position · signals have their own cap · 0 = no limit"
            >
              <Num
                int
                value={wf.maxPositions ?? 0}
                min={0}
                max={10_000}
                onChange={(v) => setW("maxPositions", Math.round(v))}
              />
            </Field>
            <Field label="Max open orders" hint="0 = no limit">
              <Num
                int
                value={wf.maxOpen}
                min={0}
                max={100_000}
                onChange={(v) => setW("maxOpen", Math.round(v))}
              />
            </Field>
            <Field label="Hour guard (%)" hint="0 = off · 0 – 100">
              <Num
                step={0.1}
                min={0}
                max={100}
                value={wf.guardPct}
                onChange={(v) => setW("guardPct", v)}
              />
            </Field>
            <Field label="Selection" hint="fixed = focus pairs trade continuously">
              <select
                className="v2-select"
                value={wf.mode}
                onChange={(e) => setW("mode", e.target.value)}
              >
                <option value="durable">durable winners</option>
                <option value="hourly">re-rank hourly</option>
                <option value="fixed">fixed set</option>
              </select>
            </Field>
            <Field label="Rank by">
              <select
                className="v2-select"
                value={wf.rank}
                onChange={(e) => setW("rank", e.target.value)}
              >
                <option value="lcb">confidence bound</option>
                <option value="score">composite score</option>
                <option value="net">net result</option>
              </select>
            </Field>
            <Field
              label="Durable splits"
              hint="durable selection: consecutive parts of the last-N positions · 2 – 12"
            >
              <Num
                value={wf.durableSplits ?? 4}
                min={2}
                max={12}
                onChange={(v) => setW("durableSplits", Math.round(v))}
              />
            </Field>
            <Field
              label="Durable positive share"
              hint="durable selection: share of consecutive position samples that must pass · 0 – 1"
            >
              <Num
                step={0.05}
                min={0}
                max={1}
                value={wf.durableFrac ?? 0.75}
                onChange={(v) => setW("durableFrac", v)}
              />
            </Field>
            <Field
              label="Seats per lane"
              hint="minimum Real seats per timeframe lane group (validated configs only) · 0 – 40"
            >
              <Num
                value={wf.laneSeats ?? 3}
                min={0}
                max={40}
                onChange={(v) => setW("laneSeats", Math.round(v))}
              />
            </Field>
            <Field
              label="Micro sets cap"
              hint="cap on the Micro seats per step (a Micro cell is its own seat) · 0 = no cap (every validated Micro set trades)"
            >
              <Num
                value={wf.microSeats ?? 0}
                min={0}
                max={100_000}
                onChange={(v) => setW("microSeats", Math.round(v))}
              />
            </Field>
            <Field
              label="Symbol gate"
              hint="Real, per symbol: veto = a proven loser on the symbol does not open · proven = the symbol must already clear min PF · per side = judged on that direction only · off = no symbol gate"
            >
              <select
                className="v2-select"
                aria-label="Symbol gate"
                value={wf.symGate ?? "provenSide"}
                onChange={(e) => setW("symGate", e.target.value)}
              >
                <option value="proven">proven symbols only</option>
                <option value="provenSide">proven, per side</option>
                <option value="veto">veto losers</option>
                <option value="vetoSide">veto losers, per side</option>
                <option value="off">off</option>
              </select>
            </Field>
            <Field
              label="Direction gate (last N)"
              hint="Real, engine configs: a side whose last N candidates across every symbol sum negative opens nothing new until they recover (long and short judged apart). It never closes a position, it only stops new entries on the losing side · 0 = off (default) · up to 64"
            >
              <Num
                value={wf.sideGateN ?? 0}
                min={0}
                max={64}
                onChange={(v) => setW("sideGateN", Math.round(v))}
              />
            </Field>
            <Field
              label="Direction acceptance (engine)"
              hint="Real, engine configs. ON: each type family (Normal + Trailing / DCA / Axis) × range × side opens new entries only while its candidates' PF over the last hours clears the min PF — a side that loses (shorts in a rally) pauses in that family and range alone and reopens once its record recovers; the other side and the other ranges keep trading. Too few closes in the window: it is judged on twice the hours, and still too few counts as valid. OFF (default): both directions always trade, every config judged on its own gates only. Measured 5–6 Oct on the same tapes (12 symbols, 6 h + 6 h): turning it off let in 187 shorts at PF 0.05 and the window's PF fell 3.62 → 1.82 — in a rally it is what keeps losing shorts out. Long and short positions are never closed by it."
            >
              <Switch
                label="Engine direction acceptance"
                checked={wf.engineSideAccept?.enabled === true}
                onChange={(v) =>
                  setW("engineSideAccept", {
                    minPf: 1.05,
                    hours: 24,
                    minTrades: 30,
                    ...wf.engineSideAccept,
                    enabled: v,
                  })
                }
              />
            </Field>
            <Field
              label={s.gates.positionWindows ? "Direction acceptance: min PF · last-N positions" : "Direction acceptance: min PF · hours · min closes"}
              hint={s.gates.positionWindows ? "Complete position sample; idle time never changes membership" : "PF 0 – 10 · 1 – 336 h · closes before it judges"}
            >
              <div className="v2-grid v2-cols-3">
                <Num
                  value={wf.engineSideAccept?.minPf ?? 1.05}
                  min={0}
                  max={10}
                  step={0.05}
                  onChange={(v) =>
                    setW("engineSideAccept", {
                      enabled: false,
                      hours: 24,
                      minTrades: 30,
                      ...wf.engineSideAccept,
                      minPf: v,
                    })
                  }
                />
                <Num
                  int
                  value={s.gates.positionWindows ? wf.engineSideAccept?.lastN ?? wf.engineSideAccept?.minTrades ?? 30 : wf.engineSideAccept?.hours ?? 24}
                  min={1}
                  max={s.gates.positionWindows ? 500 : 336}
                  onChange={(v) =>
                    setW("engineSideAccept", {
                      enabled: false,
                      minPf: 1.05,
                      minTrades: 30,
                      ...wf.engineSideAccept,
                      ...(s.gates.positionWindows ? {lastN: Math.round(v)} : {hours: Math.round(v)}),
                    })
                  }
                />
                {!s.gates.positionWindows && <Num
                  int
                  value={wf.engineSideAccept?.minTrades ?? 30}
                  min={1}
                  max={100000}
                  onChange={(v) =>
                    setW("engineSideAccept", {
                      enabled: false,
                      minPf: 1.05,
                      hours: 24,
                      ...wf.engineSideAccept,
                      minTrades: Math.round(v),
                    })
                  }
                />}
              </div>
            </Field>
            <Field
              label="Symbol gate sample"
              hint="closes a config needs on the symbol before the symbol gate judges it · 1 – 50"
            >
              <Num
                value={wf.symMinN ?? 2}
                min={1}
                max={50}
                onChange={(v) => setW("symMinN", Math.round(v))}
              />
            </Field>
            <Field hidden={!!s.gates.positionWindows}
              label="Symbol gate window (h)"
              hint="how far back the symbol gate looks · 0 = the long window · up to 1440"
            >
              <Num value={wf.symH ?? 0} min={0} max={1440} onChange={(v) => setW("symH", v)} />
            </Field>
          </div>
          <div className="v2-grid v2-cols-2" style={{ marginTop: 10 }}>
            <SwitchRow
              label="Pre-window gate"
              title="Pre-window gate"
              help="a config must still work (PF ≥ 1) in the pre-calc window before it takes a seat"
              checked={wf.preGate !== false}
              onChange={(v) => setW("preGate", v)}
            />
            <SwitchRow
              label="Family seats"
              title="Family seats"
              help="separate untagged-family portfolio limits; strategy types always keep independent seat identities"
              checked={wf.familySeats !== false}
              onChange={(v) => setW("familySeats", v)}
            />
            <SwitchRow
              label="DCA / Axis need a base"
              title="DCA / Axis need a base"
              help="optional pair-seat coordination: DCA / Axis must beat a Normal result on the same pair and range; off leaves their own validation independent"
              checked={wf.familyNeedsBase === true}
              onChange={(v) => setW("familyNeedsBase", v)}
            />
            <SwitchRow
              label="Best first"
              title="Best first"
              help="at the same entry time the best-ranked config enters first (off = by config id)"
              checked={wf.bestFirst !== false}
              onChange={(v) => setW("bestFirst", v)}
            />
          </div>
          <div style={{ marginTop: 10 }}>
            <div style={{ fontWeight: 600, fontSize: "var(--v-fs-sm)" }}>Bot types</div>
            <div className="v2-muted" style={{ fontSize: "var(--v-fs-xs)", marginBottom: 6 }}>
              which bots may take Real seats · every bot is still computed and evaluated (all on =
              no filter)
            </div>
            <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
              {BOT_TYPES.map((b) => {
                const cur: string[] = wf.bots ?? [];
                const on = !cur.length || cur.includes(b);
                return (
                  <Switch
                    key={b}
                    label={b}
                    checked={on}
                    onChange={(v) => {
                      const all = cur.length ? cur : [...BOT_TYPES];
                      const next = v ? [...new Set([...all, b])] : all.filter((x) => x !== b);
                      // every bot on = no filter; at least one stays on
                      if (!next.length) return;
                      setW("bots", next.length === BOT_TYPES.length ? [] : next);
                    }}
                  />
                );
              })}
            </div>
          </div>
        </Panel>
        <Panel
          title="Coordination"
          sub="portfolio-level tactics on every order · realized results before each entry only"
        >
          {(() => {
            const c = {
              enabled: true,
              hourLock: 0,
              cooldown: "off",
              conflict: false,
              confirm: true,
              ...(wf.coord ?? {}),
            };
            const setC = (k: string, v: unknown) => setW("coord", { ...c, [k]: v });
            return (
              <div className="v2-grid v2-cols-3">
                <Field label="Coordination" hint="switches every tactic below">
                  <Switch
                    label="Coordination tactics"
                    checked={c.enabled}
                    onChange={(v) => setC("enabled", v)}
                  />
                </Field>
                <Field
                  label="Signal confirmation"
                  hint="a signal enters only while an engine position agrees (symbol + direction)"
                >
                  <Switch
                    label="Signal confirmation"
                    checked={c.confirm}
                    onChange={(v) => setC("confirm", v)}
                  />
                </Field>
                <Field
                  label="No opposite entries"
                  hint="skip an entry against an open position on the symbol"
                >
                  <Switch
                    label="No opposite entries"
                    checked={c.conflict}
                    onChange={(v) => setC("conflict", v)}
                  />
                </Field>
                <Field
                  label="Hour profit lock (Σ %)"
                  hint="no new entries once the hour made this · 0 = off"
                >
                  <Num
                    step={0.5}
                    min={0}
                    max={100}
                    value={c.hourLock}
                    onChange={(v) => setC("hourLock", v)}
                  />
                </Field>
                <Field
                  label="S2 windows"
                  hint="a symbol whose last 6 closes lost (or PF < 1) takes no entries for its next 6 closes"
                >
                  <Switch
                    label="S2 last-N windows"
                    checked={!!c.s2Windows}
                    onChange={(v) => setC("s2Windows", v)}
                  />
                </Field>
                <Field
                  label="S2 relation volume"
                  hint="winning relations add 0.4× volume each (≤ 1.8×), re-judged every 2 h"
                >
                  <Switch
                    label="S2 relation volume"
                    checked={!!c.s2RelVolume}
                    onChange={(v) => setC("s2RelVolume", v)}
                  />
                </Field>
                <Field
                  label="S2 window (closes)"
                  hint="closes judged per symbol window · default 6 · 1 – 100"
                >
                  <Num
                    int
                    min={1}
                    max={100}
                    value={c.s2Steps ?? 6}
                    onChange={(v) => setC("s2Steps", Math.round(v))}
                  />
                </Field>
                <Field
                  label="S2 pause (closes)"
                  hint="closes a losing symbol waits · default = the window (6) · 1 – 100"
                >
                  <Num
                    int
                    min={1}
                    max={100}
                    value={c.s2Pause ?? c.s2Steps ?? 6}
                    onChange={(v) => setC("s2Pause", Math.round(v))}
                  />
                </Field>
                <Field
                  label="S2 volume per relation"
                  hint="added per winning relation (≤ 1.8× in total) · default 0.4"
                >
                  <Num
                    step={0.05}
                    min={0.05}
                    max={1}
                    value={c.s2Increase ?? 0.4}
                    onChange={(v) => setC("s2Increase", v)}
                  />
                </Field>
                <Field
                  label="Negative-hour hedge"
                  hint="signals that were positive in the book's losing hours trade while the book is losing"
                >
                  <Switch
                    label="Negative-hour hedge"
                    checked={!!c.hedge}
                    onChange={(v) => setC("hedge", v)}
                  />
                </Field>
                <Field
                  label="Hedge volume factor"
                  hint="scales only hedge-selected Signal entries · 0.1–5× in 0.1 steps · 1× is neutral; position and account caps still apply"
                >
                  <CoordVolumeFactorInput
                    value={c.hedgeVolumeFactor ?? 1}
                    onChange={(v) => setC("hedgeVolumeFactor", v)}
                  />
                </Field>
                <Field
                  label="Hedge: min PF"
                  hint="a signal's PF in the book's losing hours · 1 – 5"
                >
                  <Num
                    step={0.1}
                    min={1}
                    max={5}
                    value={c.hedgeMinPf ?? 2}
                    onChange={(v) => setC("hedgeMinPf", v)}
                  />
                </Field>
                <Field label="Hedge: min results" hint="results in losing hours needed · 1 – 100">
                  <Num
                    min={1}
                    max={100}
                    value={c.hedgeMinN ?? 10}
                    onChange={(v) => setC("hedgeMinN", Math.round(v))}
                  />
                </Field>
                <Field
                  label="Hedge: previous hour only"
                  hint="hedge only after a losing previous hour (off = also while the current hour is negative)"
                >
                  <Switch
                    label="Hedge previous hour only"
                    checked={!!c.hedgePrevOnly}
                    onChange={(v) => setC("hedgePrevOnly", v)}
                  />
                </Field>
                <Field label="After a losing hour" hint="pause entries for the next hour">
                  <select
                    className="v2-select"
                    aria-label="After a losing hour"
                    value={c.cooldown}
                    onChange={(e) => setC("cooldown", e.target.value)}
                  >
                    <option value="off">keep trading</option>
                    <option value="signals">pause signals</option>
                    <option value="all">pause all entries</option>
                  </select>
                </Field>
              </div>
            );
          })()}
        </Panel>
        <Panel title="Live stage" sub="off by default · also requires CTS_CORE_LIVE=1 on the host">
          <div className="v2-grid v2-cols-2">
            <Field label="Enabled">
              <Switch
                label="Live enabled"
                checked={!!s.live.enabled}
                onChange={(v) => (v ? setAsk("live") : set(["live", "enabled"], false))}
              />
            </Field>
            <Field
              label="Connection"
              hint="these settings belong to the connection selected at the top"
            >
              <input className="v2-input" value={s.live.connId} readOnly aria-readonly />
            </Field>
            <Field label="Notional per entry ($)" hint="1 – 500">
              <Num
                min={1}
                max={500}
                value={s.live.notionalUsd}
                onChange={(v) => set(["live", "notionalUsd"], v)}
              />
            </Field>
            <Field
              label="Exchange positions"
              hint="final Live Exchange stage cap · at most 100 occupied symbol-direction slots across all indications and strategies; thousands of config/lane orders can share each slot · hedge-mode long and short count separately"
            >
              <Num
                int
                value={s.live.maxPositions}
                min={1}
                max={MAX_EXCHANGE_POSITIONS}
                onChange={(v) => set(["live", "maxPositions"], Math.round(v))}
              />
            </Field>
            <Field
              label="Live strategy kinds"
              hint="only these kinds reach the exchange · all = every kind. The engine keeps computing, validating and paper-trading all of them; a position already held is still managed and closed whatever its kind"
            >
              <select
                className="v2-select"
                aria-label="Live strategy kinds"
                value={(s.live.kinds ?? []).join(",")}
                onChange={(e) =>
                  set(["live", "kinds"], e.target.value ? e.target.value.split(",") : [])
                }
              >
                {(() => {
                  // a saved list that is none of the choices (a patch, a preset) is shown as it is, not as "all kinds"
                  const cur = (s.live.kinds ?? []).join(",");
                  return cur && !LIVE_KIND_CHOICES.some(([v]) => v === cur) ? (
                    <option value={cur}>custom: {(s.live.kinds ?? []).join(", ")}</option>
                  ) : null;
                })()}
                {LIVE_KIND_CHOICES.map(([v, l]) => (
                  <option key={v} value={v}>
                    {l}
                  </option>
                ))}
              </select>
            </Field>
            <Field
              label="Live source"
              hint="which configs reach the exchange by their source: signal-source configs, engine indications, or both. Narrows only what is sent — the engine keeps computing and paper-trading everything, and a held position is still managed whatever its source"
            >
              <select
                className="v2-select"
                aria-label="Live source"
                value={s.live.source ?? "all"}
                onChange={(e) => set(["live", "source"], e.target.value)}
              >
                <option value="all">all (signals + engine)</option>
                <option value="signals">signals only</option>
                <option value="engine">engine only</option>
              </select>
            </Field>
            <Field
              label="Live excluded ranges"
              hint="ranges whose configs are not sent to the exchange — only the range's own Normal / Trailing configs, never the signals; Axis and DCA ladders follow the live kinds (and source) instead. They keep computing and paper-trading; a held position is still managed until its lanes exit · none = every range"
            >
              <div style={{ display: "flex", flexWrap: "wrap", gap: 10 }}>
                {LIVE_RANGE_CHOICES.map(([r, l]) => {
                  const xs = s.live.excludeRanges ?? [];
                  const off = xs.includes(r);
                  return (
                    <label key={r} style={{ display: "flex", gap: 6, alignItems: "center" }}>
                      <Switch
                        label={`exclude ${l}`}
                        checked={off}
                        onChange={(v) =>
                          set(
                            ["live", "excludeRanges"],
                            v
                              ? [...xs.filter((x: string) => x !== r), r]
                              : xs.filter((x: string) => x !== r),
                          )
                        }
                      />
                      <span>{l}</span>
                    </label>
                  );
                })}
              </div>
            </Field>
            <Field
              label="Live last N"
              hint="uses each config, symbol and direction's last N accepted post-Base modeled closes; a short sample is unjudged paper warm-up, not promotion proof. Held positions are never cut · 0 = off · default 25 · 0 – 200"
            >
              <Num
                int
                min={0}
                max={200}
                value={s.live.liveLastN ?? 25}
                onChange={(v) => set(["live", "liveLastN"], v)}
              />
            </Field>
            <Field
              label="Plain lanes only"
              hint="a lane Block raised (volume multiple above 1) is not sent to the exchange; it keeps paper-trading. Held positions are still managed"
            >
              <Switch
                label="plain only"
                checked={!!s.live.plainOnly}
                onChange={(v) => set(["live", "plainOnly"], v)}
              />
            </Field>
            <Field label="Margin" hint="per symbol, applied before its first order">
              <select
                className="v2-select"
                value={s.live.marginMode ?? "cross"}
                onChange={(e) => set(["live", "marginMode"], e.target.value)}
              >
                <option value="cross">Cross margin</option>
                <option value="isolated">Isolated margin</option>
              </select>
            </Field>
            <Field
              label="Leverage"
              hint="per symbol and side, set before its first order · maximum = the exchange maximum (least margin per position)"
            >
              <select
                className="v2-select"
                aria-label="Leverage"
                value={String(s.live.leverage ?? "max")}
                onChange={(e) =>
                  set(
                    ["live", "leverage"],
                    e.target.value === "max" ? "max" : Number(e.target.value),
                  )
                }
              >
                <option value="max">Maximum</option>
                {[
                  ...new Set([
                    ...LEVERAGE_CHOICES,
                    ...(typeof s.live.leverage === "number" ? [s.live.leverage] : []),
                  ]),
                ]
                  .sort((a, b) => a - b)
                  .map((n) => (
                    <option key={n} value={n}>
                      {n}×
                    </option>
                  ))}
              </select>
            </Field>
            <Field
              label="Position mode"
              hint="hedge: long + short side by side · one-way: one net position per symbol"
            >
              <select
                className="v2-select"
                value={s.live.positionMode ?? "hedge"}
                onChange={(e) => set(["live", "positionMode"], e.target.value)}
              >
                <option value="hedge">Hedge mode</option>
                <option value="oneway">One-way mode</option>
              </select>
            </Field>
            <Field
              label="Mode"
              hint="Overall combines lanes per symbol + direction and applies the Control ratio. Entries sizes each signal from its order unit; the Control ratio does not apply. Account and risk caps bound both modes."
            >
              <select
                className="v2-select"
                value={s.live.mode ?? "overall"}
                onChange={(e) => set(["live", "mode"], e.target.value)}
              >
                <option value="overall">overall (control orders)</option>
                <option value="entries">entries (one per signal)</option>
              </select>
            </Field>
            <Field
              label="Control orders"
              hint="overall = per symbol + direction only: one stop beyond the position's outer stop range and one take-profit beyond its outer target, the partials (each lane's own exits) by the system · partials = each lane's own stop and take-profit on the exchange (the venue caps an account's TP/SL orders: the nearest to triggering first), the position's stop behind them"
            >
              <select
                className="v2-select"
                value={s.live.laneOrders ? "partials" : "overall"}
                onChange={(e) => set(["live", "laneOrders"], e.target.value === "partials")}
              >
                <option value="overall">overall (per position; partials by the system)</option>
                <option value="partials">partials (each lane on the exchange)</option>
              </select>
            </Field>
            {s.live.laneOrders ? (
              <Field
                label="Venue TP/SL orders at most"
                hint="partials: the own TP/SL orders kept on the account (BingX caps an account at 200) — every position's stop first, then the lane orders nearest to triggering; a lane without one exits through the system · 10 – 200"
              >
                <Num
                  step={1}
                  min={10}
                  max={200}
                  value={s.live.maxVenueOrders ?? 190}
                  onChange={(v) => set(["live", "maxVenueOrders"], v)}
                />
              </Field>
            ) : null}
            <Field
              label="Exposure scaler"
              hint="on: total gross notional stays within the balance multiple (every position scaled by one factor, and the top-config fill budgeted to it) · off: no gross exposure limit"
            >
              <Switch
                label="Exposure scaler"
                checked={s.live.exposureScaler !== false}
                onChange={(v) => set(["live", "exposureScaler"], v)}
              />
            </Field>
            <Field
              label="Max position × balance"
              hint="optional cap per symbol + direction, as a multiple of wallet balance · default off · 0 = off"
            >
              <Num
                step={0.05}
                min={0}
                max={50}
                value={s.live.maxPositionX ?? 0}
                onChange={(v) => set(["live", "maxPositionX"], v)}
              />
            </Field>
            <Field
              label="Stop-risk budget (% of balance)"
              hint="every stop hit at once costs at most this share of wallet balance: the positions' Σ notional × stop distance stays within it, every target scaled by one factor · 0 = off · 0 – 100"
            >
              <Num
                pct
                step={1}
                min={0}
                max={1}
                value={s.live.maxRiskPct ?? 0}
                onChange={(v) => set(["live", "maxRiskPct"], v)}
              />
            </Field>
            <Field
              label="Worst-case loss budget (% of balance)"
              hint="every exchange backstop filled at once costs at most this share of wallet balance (Σ notional × backstop distance), whatever the volume factor · 0 = off · 0 – 100"
            >
              <Num
                pct
                step={1}
                min={0}
                max={1}
                value={s.live.maxBackstopLossPct ?? 0}
                onChange={(v) => set(["live", "maxBackstopLossPct"], v)}
              />
            </Field>
            <Field
              label="Max exposure × balance"
              hint="optional gross notional cap across all open positions as a multiple of wallet balance · default off · 0 = off"
            >
              <Num
                min={0}
                max={500}
                value={s.live.maxExposureX ?? 0}
                onChange={(v) => set(["live", "maxExposureX"], v)}
              />
            </Field>
            <Field
              label="Position size"
              hint="lanes = the lanes' volume × unit × factor · min = one unit × factor per position (minQty: the venue minimum) · risk = every position risks B × risk per position × factor at its stop (B = min(wallet, equity)); the venue minimum only while it risks ≤ 2 × that"
            >
              <select
                className="v2-select"
                value={s.live.positionSize ?? "lanes"}
                onChange={(e) => set(["live", "positionSize"], e.target.value)}
              >
                <option value="lanes">lanes (volume × unit × factor)</option>
                <option value="min">min (one unit × factor)</option>
                <option value="risk" disabled={s.live.laneOrders === true}>
                  risk (B × risk % × factor at the stop)
                </option>
              </select>
            </Field>
            {s.live.positionSize === "risk" ? (
              <Field
                label="Risk per position (% of B)"
                hint="what each position loses at its stop, as a share of B = min(wallet, equity), × the volume factor · 0.05 – 5"
              >
                <Num
                  step={0.05}
                  min={0.05}
                  max={5}
                  value={Math.round((s.live.riskPerPositionPct ?? 0.01) * 10000) / 100}
                  onChange={(v) => set(["live", "riskPerPositionPct"], v / 100)}
                />
              </Field>
            ) : null}
            <Field
              label="Control ratio (volume factor)"
              hint={
                s.live.positionSize === "risk"
                  ? "risk multiple: each position risks B × risk per position × this at its stop · 0.1 – 500 · the per-position cap and the account budgets on B bound the size · Entries does not use this ratio"
                  : "Overall mode only: control volume per lane volume unit, 0.1 – 500. Balance-% units follow verified account wallet balance; fixed units and exchange-minimum lots use their configured basis. The per-position cap, the exposure cap and the risk budget bound the size. Entries does not use this ratio."
              }
            >
              <Num
                step={0.1}
                min={0.1}
                max={500}
                value={s.live.ratio ?? 1}
                onChange={(v) => set(["live", "ratio"], v)}
              />
            </Field>
            <Field
              label="Rebalance beyond (%)"
              hint="adjust only when the target moves more than this · 0 – 100"
            >
              <Num
                pct
                step={1}
                min={0}
                max={1}
                value={s.live.rebalancePct ?? 0.25}
                onChange={(v) => set(["live", "rebalancePct"], v)}
              />
            </Field>
            <Field
              label="Aggregate simulation check"
              hint="Native entries use each exact set's current validation and owned-execution PF. This extra aggregate check applies to adapters without exact-set promotion."
            >
              <Switch
                label="Require simulated readiness"
                checked={s.live.requireReady !== false}
                onChange={(v) => set(["live", "requireReady"], v)}
              />
            </Field>
            <Field
              label="Minimum stop (%)"
              hint="exchange stops are never closer than this · 0.1 – 20"
            >
              <Num
                pct
                step={0.1}
                min={0.001}
                max={0.2}
                value={s.live.minStopPct ?? 0.01}
                onChange={(v) => set(["live", "minStopPct"], v)}
              />
            </Field>
            <Field
              label="Exchange sync (ms)"
              hint="positions / orders re-read over REST at most this often (own orders re-read at once); decisions run every tick"
            >
              <Num
                step={250}
                min={250}
                max={60_000}
                value={s.live.syncMs ?? 1000}
                onChange={(v) => set(["live", "syncMs"], v)}
              />
            </Field>
            <Field
              label="Min free margin ($)"
              hint="no opening or increasing while the account's free margin (USDT) is below this; closing always runs · 0 = off"
            >
              <Num
                min={0}
                max={1_000_000}
                value={s.live.minFreeMargin ?? 0}
                onChange={(v) => set(["live", "minFreeMargin"], v)}
              />
            </Field>
            <Field
              label="Openings paused"
              hint={
                typeof s.live.openPaused === "string" && s.live.openPaused
                  ? `paused: ${s.live.openPaused} · held positions, closes and stops keep running`
                  : "no opening or increasing; held positions, closes, reduces and stops keep running (a coordinator may set this)"
              }
            >
              <Switch
                label="Openings paused"
                checked={!!s.live.openPaused}
                onChange={(v) => set(["live", "openPaused"], v)}
              />
            </Field>
          </div>
        </Panel>
      </div>
    </>
  );
}

function DcaTacticFocusInfo({focus,pinned,disabled,onInclude}:{focus:string[];pinned:string[];disabled:boolean;onInclude:(ids:string[])=>void}){
 const [filters,setFilters]=useState<Record<string,string>>({});
 const all=dcaTacticConfigs(),selected=all.filter(c=>Object.entries(filters).every(([key,value])=>!value||String(c[key as keyof typeof c])===value));
 const ids=selected.map(dcaTacticId),coverage=indicationFocusCoverage(focus,ids,pinned);
 const dimensions={lookback:DCA_TACTIC_GRID.lookbacks,basis:DCA_TACTIC_GRID.bases,spacing:DCA_TACTIC_GRID.spacings,level:DCA_TACTIC_GRID.levels,recovery:DCA_TACTIC_GRID.recoveries,method:DCA_TACTIC_GRID.methods};
 return <fieldset style={{border:'1px solid var(--v-border,#345)',borderRadius:8,padding:12,marginBottom:12}}><legend>Tactic · DCA decline / recovery sources</legend>
  <p className="v2-muted">{all.length} independent source configurations, in addition to the existing ten Tactic sources. Decline spacing and recovery are source distances; order volume is controlled separately. Completed candles, costs and ordinary Base/Main/Real validation apply.</p>
  <div className="v2-grid v2-cols-3">{Object.entries(dimensions).map(([key,values])=><label key={key}>{key}<select className="v2-select" value={filters[key]??''} onChange={e=>setFilters({...filters,[key]:e.target.value})}><option value="">All</option>{values.map(value=><option key={value} value={value}>{value}</option>)}</select></label>)}</div>
  <button type="button" className="v2-btn" disabled={!ids.length||!disabled&&coverage.full===coverage.total} onClick={()=>onInclude(ids)}>Include {ids.length} DCA Tactic sources in Base focus</button>
  <p className="v2-muted">{coverage.covered}/{coverage.total} selected sources represented in focus. Broader grids add independent lanes and evaluation work. Save to apply.</p>
 </fieldset>;
}
