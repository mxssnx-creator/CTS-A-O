// Margin leverage of the session's book. "max" (default, as live: settings.live.leverage "max") takes each
// contract's and side's exchange maximum from the recorded table; a symbol the table does not list is charged at
// FALLBACK_LEVERAGE and counted in the label, so the margin is never understated by an assumed maximum.
export const FALLBACK_LEVERAGE = 10;

export function sessionLeverage(value, table = {}, symbols = []) {
  if (value !== "max") {
    const n = Number(value);
    if (!Number.isFinite(n) || n < 1) throw new Error(`--leverage needs "max" or a number ≥ 1, got ${value}`);
    return { label: n, table: null, of: () => n };
  }
  const listed = symbols.filter((s) => table[s]);
  const all = listed.flatMap((s) => [table[s].long, table[s].short]);
  const missing = symbols.length - listed.length;
  const range = all.length ? `${Math.min(...all)}–${Math.max(...all)}` : "none recorded";
  return {
    label: `max ${range}${missing ? ` (${missing} unlisted at ${FALLBACK_LEVERAGE})` : ""}`,
    table: Object.fromEntries(listed.map((s) => [s, table[s]])),
    of: (order) => table[order.sym]?.[order.side > 0 ? "long" : "short"] ?? FALLBACK_LEVERAGE,
  };
}
