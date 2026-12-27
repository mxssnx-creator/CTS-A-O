import { profitFactorRatio } from "./metrics/profit-factor.mjs";
export interface CountSource {
  n: number;
  exitT: ArrayLike<number>;
  r: ArrayLike<number>;
  side?: ArrayLike<number>;
  wantSide?: number;
}
/**
 * One group's closes in selection order (exit time, then the order sources were added, then position): every close
 * from `fromT` on, plus the newest `keep` before it — all a last-`keep` question at or after `fromT` can reach.
 */
type Merged = { fromT: number; keep: number; invalid: boolean; t: Float64Array; r: Float64Array };
/** kept at least this many closes before `fromT`, so a different count does not rebuild the group */
const KEEP_MIN = 64;
/**
 * A group is merged from this far before the clock first asked: candidates within a step (and the paper step) do not
 * ask in clock order, and every earlier clock would otherwise merge the whole group again (each merge reads every
 * source, spilled ones from disk).
 */
const BACK_MS = 48 * 3_600_000;

const lowerBound = (x: ArrayLike<number>, hi: number, t: number) => {
  let lo = 0;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (x[mid] < t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
};

/**
 * Immutable source columns. A group is merged once, for the clocks it is asked about, instead of searching every
 * source on every question: a direction group holds one source per config (thousands), and the walk-forward asks it
 * once per candidate clock. Sources may read their columns lazily (spilled tapes), so they are only read while merging.
 */
export class CountAcceptanceIndex {
  private groups = new Map<string, CountSource[]>();
  private merged = new Map<string, Merged>();
  private memo = new Map<string, { n: number; pf: number }>();
  /** group lists this instance may push to in place; a fork shares the arrays, so both sides copy before the next add */
  private owned = new Set<string>();
  fork() {
    const out = new CountAcceptanceIndex();
    out.groups = new Map(this.groups);
    this.owned.clear();
    return out;
  }
  add(key: string, source: CountSource) {
    // amortized O(1): copying the list on every add was quadratic in a direction group's tape count
    if (this.owned.has(key)) this.groups.get(key)!.push(source);
    else {
      this.groups.set(key, [...(this.groups.get(key) ?? []), source]);
      this.owned.add(key);
    }
    this.merged.delete(key);
    this.memo.clear();
  }
  private build(key: string, fromT: number, keep: number): Merged {
    const empty = new Float64Array(0);
    const invalid: Merged = { fromT: -Infinity, keep: Infinity, invalid: true, t: empty, r: empty };
    let size = 1024;
    let t = new Float64Array(size),
      r = new Float64Array(size),
      count = 0;
    for (const source of this.groups.get(key) ?? []) {
      const { n, side, wantSide } = source;
      const exitT = source.exitT,
        results = source.r;
      if (
        !Number.isSafeInteger(n) ||
        n < 0 ||
        n > exitT.length ||
        n > results.length ||
        (side && (n > side.length || ![1, -1].includes(wantSide ?? 0)))
      )
        return invalid;
      for (let i = 0; i < n; i++)
        if (!Number.isFinite(exitT[i]) || (i > 0 && exitT[i] < exitT[i - 1])) return invalid;
      // walk back from the newest: everything from fromT on, then this source's newest `keep` before it
      const cut = lowerBound(exitT, n, fromT);
      let first = cut;
      for (let have = 0; first > 0 && have < keep; ) {
        first--;
        if (!side || side[first] === wantSide) have++;
      }
      for (let i = first; i < n; i++) {
        if (side && side[i] !== wantSide) continue;
        if (count === size) {
          size *= 2;
          const wt = new Float64Array(size),
            wr = new Float64Array(size);
          wt.set(t);
          wr.set(r);
          t = wt;
          r = wr;
        }
        t[count] = exitT[i];
        r[count++] = results[i];
      }
    }
    // closes were appended source by source in position order, so a stable sort by time keeps the tie order
    const order = new Uint32Array(count);
    for (let i = 0; i < count; i++) order[i] = i;
    order.sort((a, b) => t[a] - t[b] || a - b);
    // of the closes before fromT only the newest `keep` of the whole group can ever be reached
    let before = 0;
    while (before < count && t[order[before]] < fromT) before++;
    const skip = Math.max(0, before - keep);
    const out: Merged = {
      fromT,
      keep,
      invalid: false,
      t: new Float64Array(count - skip),
      r: new Float64Array(count - skip),
    };
    for (let i = skip; i < count; i++) {
      out.t[i - skip] = t[order[i]];
      out.r[i - skip] = r[order[i]];
    }
    return out;
  }
  stats(key: string, t: number, n: number): { n: number; pf: number } {
    if (!Number.isSafeInteger(n) || n < 1 || n > 500 || !Number.isFinite(t))
      return { n: 0, pf: NaN };
    const cache = JSON.stringify([key, t, n]),
      hit = this.memo.get(cache);
    if (hit) return hit;
    let group = this.merged.get(key);
    if (!group || t < group.fromT || n > group.keep)
      this.merged.set(
        key,
        (group = this.build(key, Math.min(t - BACK_MS, group?.fromT ?? Infinity), Math.max(n, KEEP_MIN))),
      );
    if (group.invalid) return { n: 0, pf: NaN };
    const end = lowerBound(group.t, group.t.length, t);
    const count = Math.min(n, end);
    let gp = 0,
      gl = 0;
    for (let i = end - count; i < end; i++) {
      gp += Math.max(0, group.r[i]);
      gl += Math.max(0, -group.r[i]);
    }
    const out = { n: count, pf: profitFactorRatio(gp, gl) };
    if (this.memo.size > 10000) this.memo.clear();
    this.memo.set(cache, out);
    return out;
  }
}
