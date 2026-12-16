// Bot portfolio: many uncorrelated configs trading together raise the order count AND smooth the
// hourly result. Members are picked greedily on IN-SAMPLE data to maximise the hour-aware score of
// the combined gated tape; the out-of-sample half reports what that portfolio actually did.
//
// Hour guard (honest): within a clock hour, once trades that have ALREADY CLOSED in that hour are down
// by `stop`%, new entries wait for the next hour. Open trades keep their own exits.
import type { Gates, Stats, Trade } from "../domain/types.ts";
import { gatedTrades } from "../lastn/optimizer.ts";
import { hourlyNet, scoreStats, statsOf } from "../metrics/stats.ts";

const H = 3_600_000;

export interface PortfolioCandidate {
  id: string;
  /** Existing in-memory path. */
  trades?: readonly Trade[];
  /** Exhaustive catalogs hold a compact tape and expand only one candidate at a time. */
  loadTrades?: () => readonly Trade[];
  /** Optional already-gated compact view, also expanded one candidate at a time. */
  loadGatedTrades?: () => readonly Trade[];
  bestN: number;
}

export interface HourPoint {
  t: number;
  net: number;
  n: number;
}

export interface Portfolio {
  members: string[];
  guardPct: number;
  is: Stats;
  oos: Stats;
  full: Stats;
  hourly: HourPoint[];
  tape: Trade[];
}

/** Apply the hour guard; `tape` in any order, result in exit order. stopPct 0 = off. */
export function applyHourGuard(tape: readonly Trade[], stopPct: number): Trade[] {
  const byExit = [...tape].sort((a, b) => a.exitT - b.exitT);
  if (stopPct <= 0) return byExit;
  const byEntry = [...tape].sort((a, b) => a.entryT - b.entryT || a.exitT - b.exitT);
  const taken: Trade[] = [];
  const open: Trade[] = []; // taken, not yet counted; sorted by exit
  const hourNet = new Map<number, number>();
  for (const tr of byEntry) {
    while (open.length && open[0].exitT <= tr.entryT) {
      const x = open.shift()!;
      const k = Math.floor(x.exitT / H);
      hourNet.set(k, (hourNet.get(k) ?? 0) + x.r * 100);
    }
    if ((hourNet.get(Math.floor(tr.entryT / H)) ?? 0) <= -stopPct) continue;
    taken.push(tr);
    let j = open.length;
    open.push(tr);
    while (j > 0 && open[j - 1].exitT > tr.exitT) {
      open[j] = open[j - 1];
      j--;
    }
    open[j] = tr;
  }
  return taken.sort((a, b) => a.exitT - b.exitT);
}

/** Merge two exit-ordered tapes (statsOf needs exit order for DDT / MDD). */
function mergeByExit(a: readonly Trade[], b: readonly Trade[]): Trade[] {
  const out: Trade[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (j >= b.length || (i < a.length && a[i].exitT <= b[j].exitT)) out.push(a[i++]);
    else out.push(b[j++]);
  }
  return out;
}

const GUARD_OPTIONS = [0, 0.3, 0.6, 1.0];
// This cache is only a memory budget: exhaustive candidate/portfolio counts stay unlimited.
// The estimate is deliberately larger than the usual Trade object's retained footprint.
const ARCHIVE_TAPE_CACHE_BYTES = 256 * 1024 * 1024;
const ESTIMATED_TRADE_BYTES = 512;

export interface PortfolioProgress {
  round: number;
  candidate: number;
  candidates: number;
  selected: number;
  phase: "scan" | "guard";
  label: string;
}

function split(tape: readonly Trade[], splitT: number) {
  const is: Trade[] = [];
  const oos: Trade[] = [];
  // in-sample = closed before the split; out-of-sample = entered after it; straddlers belong to neither
  for (const t of tape) {
    if (t.exitT <= splitT) is.push(t);
    else if (t.entryT >= splitT) oos.push(t);
  }
  return { is, oos };
}

export function* buildPortfolioSteps(
  cands: readonly PortfolioCandidate[],
  o: {
    gates: Gates;
    splitT: number;
    nowT: number;
    maxSize: number;
    tolerance?: number;
    ghSlack?: number;
  },
): Generator<PortfolioProgress, Portfolio> {
  // Keep the historical path for bounded runs. Exhaustive studies provide loadTrades so the greedy portfolio
  // does not retain one boxed Trade object for every qualified config at once.
  const gated = cands.map((c) => c.loadTrades || c.loadGatedTrades ? undefined : gatedTrades(c.trades ?? [], c.bestN, o.gates));
  const cached = new Map<number, readonly Trade[]>();
  let cachedBytes = 0;
  const gatedAt = (i: number) => {
    const held = cached.get(i);
    if (held) return held;
    const rows = cands[i].loadGatedTrades?.() ??
      gated[i] ?? gatedTrades(cands[i].loadTrades?.() ?? cands[i].trades ?? [], cands[i].bestN, o.gates);
    // Cache only a bounded amount of archive-backed expanded tape. The bound
    // changes memory use only; every candidate remains in every selection pass.
    const bytes = rows.length * ESTIMATED_TRADE_BYTES;
    if ((cands[i].loadTrades || cands[i].loadGatedTrades) && cachedBytes + bytes <= ARCHIVE_TAPE_CACHE_BYTES) {
      cached.set(i, rows);
      cachedBytes += bytes;
    }
    return rows;
  };
  const isScore = (tape: readonly Trade[]) => {
    const s = statsOf(split(tape, o.splitT).is, o.splitT);
    return { s, j: scoreStats(s, 8) };
  };
  const members: number[] = [];
  let combo: Trade[] = [];
  let cur = { s: statsOf([]), j: -Infinity };
  const used = new Set<number>();
  let round = 0;
  while (members.length < o.maxSize) {
    round++;
    let best = -1;
    let bestRes = { s: cur.s, j: -Infinity };
    let bestCandidateTape: readonly Trade[] | undefined;
    for (let i = 0; i < cands.length; i++) {
      if (used.has(i)) continue;
      const candidateTape = gatedAt(i);
      if (candidateTape.length === 0) {
        yield {
          round, candidate: i + 1, candidates: cands.length, selected: members.length,
          phase: "scan", label: `portfolio pass ${round} · ${i + 1}/${cands.length} candidates`,
        };
        continue;
      }
      const tape = mergeByExit(combo, candidateTape);
      const r = isScore(tape);
      // a new member may lower the score by at most (1 − tolerance) for more orders / green hours
      const accept =
        members.length === 0
          ? r.j > 0
          : r.j >= cur.j * (o.tolerance ?? 0.97) && r.s.gh >= cur.s.gh - (o.ghSlack ?? 0.02);
      if (accept && (best < 0 || r.j > bestRes.j)) {
        best = i;
        bestRes = r;
        bestCandidateTape = candidateTape;
      }
      yield {
        round, candidate: i + 1, candidates: cands.length, selected: members.length,
        phase: "scan", label: `portfolio pass ${round} · ${i + 1}/${cands.length} candidates`,
      };
    }
    if (best < 0 || bestRes.j <= 0) break;
    used.add(best);
    members.push(best);
    // Merge only the winning tape. Replacing bestTape on every improvement
    // used to copy the entire accumulated portfolio many times per pass.
    combo = mergeByExit(combo, bestCandidateTape ?? []);
    cur = bestRes;
  }
  // choose the hour guard in-sample
  let guardPct = 0;
  let guardJ = cur.j;
  for (let i = 0; i < GUARD_OPTIONS.length; i++) {
    const g = GUARD_OPTIONS[i];
    if (g !== 0) {
      const r = isScore(applyHourGuard(combo, g));
      if (r.j > guardJ * 1.02) {
        guardJ = r.j;
        guardPct = g;
      }
    }
    yield {
      round, candidate: i + 1, candidates: GUARD_OPTIONS.length, selected: members.length,
      phase: "guard", label: `portfolio guard ${i + 1}/${GUARD_OPTIONS.length} · ${g}%`,
    };
  }
  const tape = applyHourGuard(combo, guardPct);
  const parts = split(tape, o.splitT);
  const hn = hourlyNet(tape);
  const hourly: HourPoint[] = [...hn.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([t, e]) => ({ t, net: e.net, n: e.n }));
  return {
    members: members.map((i) => cands[i].id),
    guardPct,
    is: statsOf(parts.is, o.splitT),
    oos: statsOf(parts.oos, o.nowT),
    full: statsOf(tape, o.nowT),
    hourly,
    tape,
  };
}

/** Synchronous compatibility wrapper for tests and small, bounded callers. */
export function buildPortfolio(
  cands: readonly PortfolioCandidate[],
  o: {
    gates: Gates;
    splitT: number;
    nowT: number;
    maxSize: number;
    tolerance?: number;
    ghSlack?: number;
  },
): Portfolio {
  const work = buildPortfolioSteps(cands, o);
  for (;;) {
    const next = work.next();
    if (next.done) return next.value;
  }
}
