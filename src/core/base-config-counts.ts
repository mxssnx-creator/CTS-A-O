import { protectSlRatio, protectStepPct } from "./step-pf.ts";
// Exact configured-cell accounting for the full Base calculation. Returns are already net of the supplied cost;
// the counter never simulates, subtracts cost again, promotes a cell, or substitutes a sibling's qualification.
import type { BotType, Gates, Protect } from "./domain/types.ts";
import { statsOf, type TradeLike } from "./metrics/stats.ts";
import { minPfOf, typedMinPfOf } from "./minimal-coord.ts";
import { configId, passesBase } from "./pipeline/pipeline.ts";
import { baseLastNForRange, baseLastNOf } from "./pipeline/base-lastn.ts";
import { SIGNAL_VALID_LAST_N, signalMinPfForInd, type SignalRange } from "./signal-policy.ts";

export type BaseConfigCountOptions = {
  gates: Pick<Gates, "minPf" | "minTrades" | "maxDdr" | "rangeMinPf" | "baseLastN" | "baseRangeLastN" | "lastNFloor" | "lossPrior" | "stepPf" | "typeMinPf" | "positionWindows">;
  cost: number;
  cutT: number;
  fromT: number;
  signalLastN?: number;
  signalRangeMinPf?: Partial<Record<SignalRange, number>>;
};

export interface BaseConfigCountRow {
  bot: string;
  ind: string;
  tag: string;
  kind: string;
  configured: number;
  evaluated: number;
  pfPassed: number;
  passed: number;
  notEvaluated: Record<string, number>;
  minPf: number;
  /** Per-cell policy can differ within this aggregate. */
  minPfMax?: number;
  floorPf: number;
  cost: number;
  cutT: number;
  fromT: number;
  closes: number;
  gp: number;
  gl: number;
  firstEntryT: number | null;
  lastExitT: number | null;
}

const FLOOR_PF = 1.05;

export class BaseConfigCounter {
  private readonly options: BaseConfigCountOptions;
  private readonly counts = new Map<string, BaseConfigCountRow>();

  constructor(options: BaseConfigCountOptions) {
    this.options = {
      ...options,
      gates: { ...options.gates, ...(options.gates.positionWindows ? {positionWindows:structuredClone(options.gates.positionWindows)} : {}), ...(options.gates.stepPf ? { stepPf: structuredClone(options.gates.stepPf) } : {}), rangeMinPf: { ...options.gates.rangeMinPf },
        ...(options.gates.baseRangeLastN ? { baseRangeLastN: { ...options.gates.baseRangeLastN } } : {}) },
    };
  }

  record(
    bot: string,
    ind: string,
    protect: Protect,
    kind: string,
    trades: readonly TradeLike[],
    skipReason?: string,
  ): void {
    const o = this.options;
    const tag = protect.tag ?? "";
    const id = configId(bot as BotType, ind, protect);
    const countRange = ind.startsWith("sig-") ? "sig" : kind === "exit" ? "exit" : tag || "wide";
    const gates = { ...o.gates, baseLastN: baseLastNForRange(o.gates, o.gates.positionWindows ? countRange : tag, id) };
    const signed = !!gates.positionWindows?.blocks?.base;
    // a DCA / Axis ladder is judged at its own type's floor (Gates.typeMinPf), an Exit cell at Exit's step floors
    const ladder = kind === "dca" || kind === "dca-active" || kind === "axis" ? kind : undefined;
    const floorTag = kind === "exit" && !tag ? "exit" : tag;
    const key = JSON.stringify([bot, ind, tag, kind]);
    let row = this.counts.get(key);
    if (!row) {
      row = {
        bot,
        ind,
        tag,
        kind,
        configured: 0,
        evaluated: 0,
        pfPassed: 0,
        passed: 0,
        notEvaluated: {},
        minPf: Math.max(FLOOR_PF, typedMinPfOf(o.gates, ladder, floorTag, ind), ind.startsWith("sig-") ? signalMinPfForInd(ind, o.signalRangeMinPf) : 0),
        floorPf: ind.startsWith("sig-") ? signalMinPfForInd(ind, o.signalRangeMinPf) : minPfOf({ minPf: FLOOR_PF }, tag, ind),
        cost: o.cost,
        cutT: o.cutT,
        fromT: o.fromT,
        closes: 0,
        gp: 0,
        gl: 0,
        firstEntryT: null,
        lastExitT: null,
      };
      this.counts.set(key, row);
    }
    const cellMinPf = Math.max(FLOOR_PF, typedMinPfOf(o.gates, ladder, floorTag, ind, protectStepPct(protect), protectSlRatio(protect)),
      ind.startsWith("sig-") ? signalMinPfForInd(ind, o.signalRangeMinPf) : 0);
    row.minPfMax = Math.max(row.minPfMax ?? row.minPf, cellMinPf);
    row.minPf = row.configured === 0 ? cellMinPf : Math.min(row.minPf, cellMinPf);
    row.configured++;
    const skip = (reason: string) => {
      row.notEvaluated[reason] = (row.notEvaluated[reason] ?? 0) + 1;
    };
    if (skipReason !== undefined) {
      skip(skipReason);
      return;
    }
    const closed: TradeLike[] = [];
    for (const trade of trades) {
      // Unknown timestamps cannot be safely placed inside or outside the causal window. Reject that entire cell,
      // retaining an explicit reason; silently dropping only its invalid losing samples would inflate its PF.
      if (
        !Number.isFinite(trade.entryT) ||
        !Number.isFinite(trade.exitT) ||
        trade.exitT < trade.entryT
      ) {
        skip("invalid-trades");
        return;
      }
      if (trade.entryT < o.fromT || (gates.positionWindows ? trade.exitT >= o.cutT : trade.exitT > o.cutT)) continue;
      if (!gates.positionWindows && !Number.isFinite(trade.r)) {
        skip("invalid-trades");
        return;
      }
      closed.push(trade);
    }
    closed.sort((a, b) => a.exitT - b.exitT || a.entryT - b.entryT);
    if(gates.positionWindows && !ind.startsWith("sig-") && closed.slice(-gates.baseLastN).some(t=>!Number.isFinite(t.r))) {
      skip("invalid-trades");return;
    }
    const stats = statsOf(gates.positionWindows?closed.slice(-gates.baseLastN):closed, o.cutT);
    stats.rangeTag=countRange;
    stats.configId=id;
    stats.baseLast = baseLastNOf(closed, gates.baseLastN, Math.max(0, protect.sl) * 100, signed);
    row.evaluated++;
    // The floor is a return ratio from actual gross gains/losses. In particular, a no-loss sample's finite display
    // sentinel is not used to decide whether that sample clears the PF floor.
    const returnPf = stats.gl > 0 ? stats.gp / stats.gl : stats.gp > 0 ? Infinity : 0;
    if (ind.startsWith("sig-")) {
      const groups = new Map<string, TradeLike[]>();
      for (const tr of closed) {
        const own = tr as TradeLike & { sym?: string; side?: number };
        if (!own.sym || (own.side !== 1 && own.side !== -1)) continue;
        const key = `${own.sym}|${own.side}`, xs = groups.get(key) ?? [];
        if (!groups.has(key)) groups.set(key, xs);
        xs.push(tr);
      }
      const required = gates.positionWindows?gates.baseLastN:o.signalLastN ?? SIGNAL_VALID_LAST_N;
      const contexts = [...groups.values()].map((xs) => {
        const history = statsOf(gates.positionWindows?xs.slice(-required):xs, o.cutT);
        history.rangeTag=countRange;
        history.configId=id;
        history.baseLast = baseLastNOf(xs, gates.baseLastN, Math.max(0, protect.sl) * 100, signed);
        return { history, last: statsOf(required > 0 ? xs.slice(-required) : xs, o.cutT) };
      });
      if (contexts.some(({ history, last }) => history.n >= o.gates.minTrades && last.n >= required && history.pf >= row.floorPf && last.pf >= row.floorPf)) row.pfPassed++;
      if (contexts.some(({ history, last }) => last.n >= required && passesBase(history, { ...gates, minPf: cellMinPf }) && passesBase(last, { ...o.gates, positionWindows:null, baseLastN: 0, minTrades: required > 0 ? required : o.gates.minTrades, minPf: cellMinPf }))) row.passed++;
    } else {
      if (returnPf >= row.floorPf) row.pfPassed++;
    // The complete gate matches the running engine, including its disclosed no-loss score convention.
      if (passesBase(stats, { ...gates, minPf: cellMinPf })) row.passed++;
    }
    row.closes += stats.n;
    row.gp += stats.gp;
    row.gl += stats.gl;
    if (stats.n > 0) {
      row.firstEntryT =
        row.firstEntryT === null ? stats.firstT : Math.min(row.firstEntryT, stats.firstT);
      row.lastExitT = row.lastExitT === null ? stats.lastT : Math.max(row.lastExitT, stats.lastT);
    }
  }

  rows(): BaseConfigCountRow[] {
    return [...this.counts.values()]
      .sort(
        (a, b) =>
          a.bot.localeCompare(b.bot) ||
          a.ind.localeCompare(b.ind) ||
          a.tag.localeCompare(b.tag) ||
          a.kind.localeCompare(b.kind),
      )
      .map((row) => ({ ...row, notEvaluated: { ...row.notEvaluated } }));
  }
}
