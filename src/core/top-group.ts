// "Top": a coordination group of chosen indications that trade at a higher external volume (operator, 27 Dec).
// It sizes only: entries, gates, unit returns and every other indication are unchanged.
import { volumeRatio } from "./volume-ratio.ts";

export interface TopGroup {
  enabled: boolean;
  /** extra volume multiplier of a member, multiplied onto its range factor (0.1–5) */
  volumeFactor: number;
  /** exact indication ids with their lane, the second field of a config id; edit this list to change membership */
  indications: string[];
}

/**
 * The 11 members, ranked on 28 Dec by summed net of executed orders over 14 × 24 h replays (10–24 Dec, 20 symbols),
 * with at least 10 distinct entries and PF above 1. No earlier list of "performing" indications was found.
 * The ranking did NOT hold out of sample (top 11 of days 1–7 ran at PF 0.69 on days 8–14):
 * docs/top-group.md.
 */
export const TOP_INDICATIONS_DEFAULT: readonly string[] = [
  "r-session-trend@m30",
  "r-session-trend-m@m15c",
  "mfi-14-20@m30",
  "r-fakeout@m15c",
  "inverse-micro-5-break-direction-fast@m5",
  "r-pdhl@m15",
  "rel-div-48@m15",
  "sig-r-awesome-m@m15",
  "trend-st-21-5@m15",
  "r-cvd-div-m@m30",
  "rel-div-48@m30",
];

export const DEFAULT_TOP: TopGroup = {
  enabled: true,
  volumeFactor: 4,
  indications: [...TOP_INDICATIONS_DEFAULT],
};

const MEMBERS = new WeakMap<readonly string[], ReadonlySet<string>>();

/** The multiplier of one indication (1 = not a member, or the group is off). */
export function topVolumeFactor(top: TopGroup | undefined, ind: string): number {
  if (!top?.enabled) return 1;
  let set = MEMBERS.get(top.indications);
  if (!set) MEMBERS.set(top.indications, (set = new Set(top.indications)));
  return set.has(ind) ? volumeRatio(top.volumeFactor) : 1;
}
