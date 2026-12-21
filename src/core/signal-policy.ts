/** Absolute neutral floor. Actual Signal admission uses its independent parameter-range floor below. */
export const SIGNAL_MIN_PF = 1;
export type SignalRange = "short" | "medium" | "long";
export type SignalRangeMinPf = Readonly<Record<SignalRange, number>>;
/** Independent Signal defaults, matching the CTS-A-O Short / General-Medium / Long economic floors. */
export const SIGNAL_RANGE_MIN_PF_DEFAULTS: SignalRangeMinPf = {
  short: 1.12,
  medium: 1.25,
  long: 1.5,
};

/** Resolve the configured floor for one independent source range or coordinator input mask. */
export function signalMinPfForInd(ind: string, floors: Partial<Record<SignalRange, number>> = SIGNAL_RANGE_MIN_PF_DEFAULTS): number {
  const base = ind.split("@", 1)[0];
  const suffix = /-([sml])$/.exec(base)?.[1];
  if (suffix) {
    const range: SignalRange = suffix === "s" ? "short" : suffix === "m" ? "medium" : "long";
    return Math.max(SIGNAL_MIN_PF, floors[range] ?? SIGNAL_RANGE_MIN_PF_DEFAULTS[range]);
  }
  // Coordination IDs include one or more parameter ranges in their input mask. A mixed vote must
  // satisfy the strictest range that contributes to it; unknown legacy IDs retain the Long floor.
  const mask = /-i([1-7])-/.exec(base)?.[1];
  if (mask) {
    const bits = Number(mask);
    const used: SignalRange[] = [];
    if (bits & 1) used.push("short");
    if (bits & 2) used.push("medium");
    if (bits & 4) used.push("long");
    return Math.max(SIGNAL_MIN_PF, ...used.map((range) => floors[range] ?? SIGNAL_RANGE_MIN_PF_DEFAULTS[range]));
  }
  return Math.max(SIGNAL_MIN_PF, floors.long ?? SIGNAL_RANGE_MIN_PF_DEFAULTS.long);
}

/** Base-stage Signal floor: the stricter of the generic Base floor and this lane's own range floor. */
export function signalBaseMinPfForInd(
  ind: string,
  genericBaseMinPf: number,
  floors: Partial<Record<SignalRange, number>> = SIGNAL_RANGE_MIN_PF_DEFAULTS,
): number {
  return Math.max(genericBaseMinPf, signalMinPfForInd(ind, floors));
}
/** Operator, 24 Oct: 150 hours of evidence, independently from candle/indicator warmup. */
export const SIGNAL_HISTORY_H = 150;
/** Default completed-close sample for each independent Signal/Exit validation context. */
export const SIGNAL_VALID_LAST_N = 12;
/** Default completed-position sample for each Signals evaluation stage. */
export const SIGNAL_EVALUATION_LAST_N = 15;
