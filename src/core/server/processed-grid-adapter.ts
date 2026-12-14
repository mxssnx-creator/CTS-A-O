import { ProcessedWindowGridReplay, type ProcessedGridCheckpoint } from "../sim/processed-window-grid.ts";
import type { ProcessedBaseCheck, ProcessedReplayContext, ProcessedReplayPolicy } from "../sim/processed-replay.ts";
import type { ProcessedStageDecision } from "../sim/processed-set.ts";
import { nativeProcessedRevision } from "./processed-stage-adapter.ts";

export interface NativeProcessedGridSnapshot {
  version: 1;
  books: { policy: ProcessedReplayPolicy; cost: number; checkpoint: ProcessedGridCheckpoint }[];
}

const entryId = (cfg: string, symbol: string, side: 1 | -1, at: number) => `${cfg}|${symbol}|${side}|${at}`;

interface GridBook {
  policy: ProcessedReplayPolicy;
  cost: number;
  grid: ProcessedWindowGridReplay;
  open: Map<string, ProcessedStageDecision>;
}

/** Same-side grids retain the compact path ownership used by replay, plus the frozen native entry receipts. */
export class NativeProcessedGridAdapter {
  readonly revision: string;
  readonly checksBase = true;
  readonly hasNativeSource = true;
  readonly separatesPortfolio = true;
  private readonly books = new Map<string, GridBook>();
  private readonly owners = new Map<string, GridBook>();
  private readonly current: GridBook;

  constructor(policy: ProcessedReplayPolicy, cost: number, snapshot?: NativeProcessedGridSnapshot) {
    if (policy.windowGridMode !== "same-side" || policy.rollingBase)
      throw new Error("native grids require same-side windows and validated Base sets");
    this.revision = nativeProcessedRevision(policy, cost);
    if (snapshot && snapshot.version !== 1) throw new Error("invalid native grid snapshot");
    for (const saved of snapshot?.books ?? []) {
      const revision = nativeProcessedRevision(saved.policy, saved.cost);
      for (const [id, , at, paths] of saved.checkpoint.entries) {
        const path = paths[0];
        const [cfg, , , symbol, side] = path ? JSON.parse(path.key) as unknown[] : [];
        if (paths.length !== 1 || path.inverse || typeof cfg !== "string" || typeof symbol !== "string" ||
            (side !== 1 && side !== -1) || id !== entryId(cfg, symbol, side, at))
          throw new Error("invalid native grid parent identity");
      }
      const grid = new ProcessedWindowGridReplay(saved.policy);
      const open = grid.restore(saved.checkpoint);
      if (this.books.has(revision)) throw new Error("duplicate native grid policy");
      const book = { policy: saved.policy, cost: saved.cost, grid, open };
      this.books.set(revision, book);
      for (const id of open.keys()) {
        if (this.owners.has(id)) throw new Error("duplicate native grid parent");
        this.owners.set(id, book);
      }
    }
    const existing = this.books.get(this.revision);
    this.current = existing ?? { policy, cost, grid: new ProcessedWindowGridReplay(policy), open: new Map() };
    this.books.set(this.revision, this.current);
  }

  preview(tp: ProcessedReplayContext, symbol: string, side: 1 | -1, at: number, minPf: number, base?: ProcessedBaseCheck) {
    return this.current.grid.preview(tp, symbol, side, at, minPf, base);
  }

  enter(tp: ProcessedReplayContext, symbol: string, side: 1 | -1, at: number, minPf: number,
    base?: ProcessedBaseCheck, allowExec = true) {
    const id = entryId(tp.id, symbol, side, at);
    if (this.owners.has(id)) throw new Error("duplicate native grid parent");
    const decision = this.current.grid.enter(tp, symbol, side, at, minPf, base, undefined, allowExec);
    this.current.open.set(id, decision);
    this.owners.set(id, this.current);
    return structuredClone(decision);
  }

  stageFor(id: string) {
    return this.owners.get(id)?.open.get(id)?.stage ?? null;
  }

  decisionFor(id: string) {
    const decision = this.current.open.get(id);
    return decision ? structuredClone(decision) : null;
  }

  settle(id: string, at: number, unitReturn: number | null) {
    const book = this.owners.get(id);
    if (!book) return "already-settled";
    book.grid.settle(book.open.get(id)!, at, unitReturn);
    book.open.delete(id);
    this.owners.delete(id);
    return "settled";
  }

  reconcile(known: ReadonlySet<string>, at: number) {
    const missing = [...this.owners.keys()].filter(id => !known.has(id));
    for (const id of missing) this.settle(id, at, null);
    return missing.length;
  }

  snapshot(): NativeProcessedGridSnapshot {
    return { version: 1, books: [...this.books.values()].filter(b => b === this.current || b.open.size)
      .map(({ policy, cost, grid, open }) => ({ policy, cost, checkpoint: grid.checkpoint(open) })) };
  }
}
