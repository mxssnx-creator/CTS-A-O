// The wider session curve can retain unknown allocations. Never attribute those
// returns to a verified funded close. Reuse its totals on complete books.
export function execSettlementStats(closed, counts, total, curveStats) {
  const stats = total.unknownAllocations ? curveStats(closed) : total;
  const onsets = new Set();
  const bySymbol = new Map();
  let largest = 0;
  for (const x of closed) {
    onsets.add(JSON.stringify([x.sym, x.side, x.entryT]));
    const n = (bySymbol.get(x.sym) ?? 0) + 1;
    bySymbol.set(x.sym, n);
    largest = Math.max(largest, n);
  }
  return {
    basis: "funded-modeled-closed-orders",
    settledOrders: counts.settledOrders,
    heldOrders: counts.openOrders,
    closedPositions: counts.closedPositions,
    distinctOnsets: onsets.size,
    tradedSymbols: bySymbol.size,
    largestSymbolShare: closed.length ? largest / closed.length : null,
    unitPf: closed.length ? stats.pf : null,
    cashPf: closed.length ? stats.cashPfDiagnostic : null,
    pfState: stats.pfState,
    unfunded: total.zeroAllocatedOrders,
    unknownAllocations: total.unknownAllocations,
  };
}
