interface Profile { id: string; family: string; period: number; timeframes: number[]; feature: string }
export function signalProfile(id: string): Profile | undefined;
export function observeMinute(state: object, bar: {
  timestamp: number; open: number; high: number; low: number; close: number; volume: number;
}): void;
export function directionFor(state: object, profile: Profile): number;
