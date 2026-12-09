// Group the bots of each indication so a worker can share its calculated series.
export const BASE_WORKER_MAX_COMBOS = 256;

export function partitionByIndication<T extends { ind: string }>(items: readonly T[], parts: number): T[][] {
  const count = Math.max(1, parts, Math.ceil(items.length / BASE_WORKER_MAX_COMBOS));
  if (!items.length) return Array.from({ length: count }, () => []);
  const target = Math.ceil(items.length / count);
  const sorted = [...items].sort((a, b) => (a.ind < b.ind ? -1 : a.ind > b.ind ? 1 : 0));
  const result: T[][] = [];
  let batch: T[] = [];
  for (let start = 0; start < sorted.length;) {
    let end = start + 1;
    while (end < sorted.length && sorted[end].ind === sorted[start].ind) end++;
    while (start < end) {
      const length = Math.min(end - start, BASE_WORKER_MAX_COMBOS);
      const combined = batch.length + length;
      if (batch.length && (combined > BASE_WORKER_MAX_COMBOS ||
        (combined > target && target - batch.length < combined - target))) {
        result.push(batch);
        batch = [];
      }
      for (let i = start; i < start + length; i++) batch.push(sorted[i]);
      start += length;
    }
  }
  if (batch.length) result.push(batch);
  return result;
}
