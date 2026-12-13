type Minutes = { n: number; t: ArrayLike<number>; o: ArrayLike<number>; c: ArrayLike<number> };

/** A directional 0.5% impulse over ten completed minutes with a five-minute retracement.
 * The bar opening at entryT and all later prices are deliberately excluded. */
export function execPullback(b: Minutes | undefined, entryT: number, side: number): boolean {
  if (!b || b.n < 10 || (side !== 1 && side !== -1) || !Number.isSafeInteger(entryT)) return false;
  let lo = 0, hi = b.n;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (b.t[mid] < entryT) lo = mid + 1;
    else hi = mid;
  }
  if (lo < 10) return false;
  for (let i = 1; i <= 10; i++) {
    if (b.t[lo-i] !== entryT - i * 60_000) return false;
  }
  const start = b.o[lo-10], mid = b.o[lo-5], end = b.c[lo-1];
  if (!(start > 0 && mid > 0 && end > 0 && Number.isFinite(start + mid + end))) return false;
  return side * (end - start) >= start * .005 && side * (end - mid) <= 0;
}
