/** Keep the registered first-class indication name visible in every type selector. */
export function indicationKindLabel(kind: string): string {
  if (kind === "low-range") return "Low-Range";
  if (kind === "inverse") return "Inverse";
  if (kind === "micro") return "Micro";
  if (kind === "tactic") return "Tactic";
  if (kind === "signal-coordination") return "Signals Coordination";
  if (kind === "relate") return "Relate";
  if (kind === "break") return "Break";
  if (kind === "pattern") return "Patterns";
  if (kind === "fibonacci") return "Fibonacci";
  if (kind === "forecast") return "Forecast";
  if (kind === "geometry") return "Geometry";
  if (kind === "confluence") return "Multi-calculation";
  if (kind === "rsi") return "RSI";
  if (kind === "sar") return "PSAR";
  if (kind === "bollinger") return "Bollinger Bands";
  if (kind === "trend") return "Trend / ADX";
  if (kind === "trend-reversal") return "Reversal";
  return kind;
}

/** Registry labels may already name their kind (Tactic does); keep option names concise. */
export function indicationOptionLabel(definition: { kind: string; label: string }): string {
  const kind = indicationKindLabel(definition.kind);
  return definition.label.startsWith(`${kind} ·`) ? definition.label : `${kind} · ${definition.label}`;
}

/** Simulated/paper configs retain their strategy; aggregate live ledger rows cannot recover a missing type. */
export function configStrategyLabel(row: { type?: string; kind?: string }, source: string): string {
  if (source === "live") return row.type === "Signals Coordination"
    ? "Signals Coordination · type unavailable"
    : row.type === "Signals" ? "Signals · type unavailable" : "Type unavailable";
  if (row.type === "Signals Coordination")
    return row.kind ? `Signals Coordination · ${row.kind}` : "Signals Coordination · type unavailable";
  if (row.type !== "Signals") return row.type ?? "Type unavailable";
  return row.kind ? `Signals · ${row.kind}` : "Signals · type unavailable";
}

/** Empty Focus means all indications; an explicit Focus gets the ten Follow Tactic bases additively. */
export function includeTacticInFocus(focus: readonly string[], ids: readonly string[]): string[] {
  return includeIndicationsInFocus(focus, ids);
}

/** Empty Focus already selects every indication; explicit Focus gets the Relate identities additively. */
export function includeRelateInFocus(focus: readonly string[], ids: readonly string[]): string[] {
  return includeIndicationsInFocus(focus, ids);
}

/** Empty Focus already selects every indication; explicit Focus gets the Break identities additively. */
export function includeBreakInFocus(focus: readonly string[], ids: readonly string[]): string[] {
  return includeIndicationsInFocus(focus, ids);
}

export const includeMicroInFocus = (focus: readonly string[], ids: readonly string[]) => includeIndicationsInFocus(focus, ids);
export const microFocusCoverage = (focus: readonly string[], ids: readonly string[], pinned: readonly string[] = []) => indicationFocusCoverage(focus, ids, pinned);

export function includeIndicationsInFocus(focus: readonly string[], ids: readonly string[]): string[] {
  return focus.length ? [...new Set([...focus, ...ids.map((id) => `follow|${id}`)])] : [];
}

/** A lane-specific entry represents its variant but does not enable every selected lane. */
export function tacticFocusCoverage(focus: readonly string[], ids: readonly string[], pinned: readonly string[] = []) {
  return indicationFocusCoverage(focus, ids, pinned);
}

export function relateFocusCoverage(focus: readonly string[], ids: readonly string[], pinned: readonly string[] = []) {
  return indicationFocusCoverage(focus, ids, pinned);
}

export function breakFocusCoverage(focus: readonly string[], ids: readonly string[], pinned: readonly string[] = []) {
  return indicationFocusCoverage(focus, ids, pinned);
}

export function indicationFocusCoverage(focus: readonly string[], ids: readonly string[], pinned: readonly string[] = []) {
  if (!focus.length) return { all: true, covered: ids.length, full: ids.length, total: ids.length };
  const effective = [...focus, ...pinned];
  const set = new Set(effective);
  // Parse the focus inventory once: settings can contain thousands of lanes and hundreds of source ids.
  // Preserve the former prefix semantics, including an id that itself contains an @m fragment.
  const coveredIndications = new Set<string>();
  for (const pair of effective) {
    const ind = pair.split("|")[1];
    if (ind === undefined) continue;
    coveredIndications.add(ind);
    for (let at = ind.indexOf("@m"); at !== -1; at = ind.indexOf("@m", at + 2))
      coveredIndications.add(ind.slice(0, at));
  }
  const bases = ids.map((id) => `follow|${id}`);
  return {
    all: false,
    covered: ids.filter((id) => coveredIndications.has(id)).length,
    full: bases.filter((base) => set.has(base)).length,
    total: ids.length,
  };
}
