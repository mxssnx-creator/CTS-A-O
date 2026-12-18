/** One UTC replay interval in which the simulator may adopt new positions. */
export type ReplayEntryWindow = { startT: number; endT: number };

/** Validate replay entry windows at the API boundary and return a detached copy. */
export function checkedReplayEntryWindows(value: unknown): ReplayEntryWindow[] {
  if (!Array.isArray(value) || value.length > 2_000)
    throw new Error("replayEntryWindows must be an array of at most 2000 windows");
  const windows: ReplayEntryWindow[] = [];
  let prevEnd = -1;
  for (const [i, raw] of value.entries()) {
    if (!raw || typeof raw !== "object")
      throw new Error(`replayEntryWindows[${i}] must be an object`);
    const { startT, endT } = raw as Record<string, unknown>;
    if (
      !Number.isSafeInteger(startT) ||
      (startT as number) < 0 ||
      !Number.isSafeInteger(endT) ||
      (endT as number) <= (startT as number)
    )
      throw new Error(
        `replayEntryWindows[${i}] requires safe non-negative startT and endT > startT`,
      );
    if ((startT as number) < prevEnd)
      throw new Error("replayEntryWindows must be sorted and non-overlapping");
    windows.push({ startT: startT as number, endT: endT as number });
    prevEnd = endT as number;
  }
  return windows;
}

/** Held positions always continue; new positions are admitted in [startT, endT). */
export function replayAllowsEntry(
  entryT: number,
  held: boolean,
  windows?: readonly ReplayEntryWindow[],
): boolean {
  if (held || windows === undefined) return true;
  if (windows.length === 0 || !Number.isFinite(entryT)) return false;
  let lo = 0,
    hi = windows.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const w = windows[mid];
    if (entryT < w.startT) hi = mid;
    else if (entryT >= w.endT) lo = mid + 1;
    else return true;
  }
  return false;
}

/** Whether a replay batch intersects any allowed interval; batch end is exclusive. */
export function replayWindowIntersects(
  startT: number,
  endT: number,
  windows?: readonly ReplayEntryWindow[],
): boolean {
  if (windows === undefined) return true;
  if (!(endT > startT) || windows.length === 0) return false;
  let lo = 0,
    hi = windows.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (windows[mid].endT <= startT) lo = mid + 1;
    else hi = mid;
  }
  return lo < windows.length && windows[lo].startT < endT;
}
