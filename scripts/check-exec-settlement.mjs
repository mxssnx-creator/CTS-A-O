import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { modeledUnitReturn, profitFactor } from "../src/core/metrics/stats.ts";
import { iterateSessionTapeTrades } from "./lib/session-dump.mjs";
import { readFundedSession } from "./lib/session-funded-cohort.mjs";
import { sessionCashPnl } from "./lib/session-owned-returns.mjs";

const orderKey = (t) => JSON.stringify([t.cfg, t.sym, t.side, t.entryT]);
const sameNumber = (a, b, absolute = 0) =>
  Number.isFinite(a) &&
  Number.isFinite(b) &&
  Math.abs(a - b) <= Math.max(absolute, 1e-9 * Math.max(Math.abs(a), Math.abs(b)));

function factor(values) {
  let gains = 0;
  let losses = 0;
  for (const value of values) {
    assert.ok(Number.isFinite(value), "Missing or invalid settlement return");
    gains += Math.max(0, value);
    losses += Math.max(0, -value);
  }
  const score = profitFactor(gains, losses);
  assert.ok(Number.isFinite(score) && Number.isFinite(gains - losses), "Invalid settlement totals");
  return {
    score,
    ratio: losses > 0 ? score : null,
    state: losses > 0 ? "ratio" : gains > 0 ? "no-loss" : values.length ? "flat" : "empty",
    net: gains - losses,
  };
}

export async function auditExecSettlement(root) {
  const file = join(root, "raw.json");
  const { raw, book, trades, virtualTrades, funding } = await readFundedSession(file);
  assert.ok(raw.processedStageProgress?.exec, "Missing Exec stage");
  assert.ok(Array.isArray(book.sizedOrders), "Missing per-close allocation evidence");
  const summary = JSON.parse(await readFile(join(root, "session.json"), "utf8"));
  assert.deepEqual(summary.window, raw.window, "Summary window differs");
  const { total, execSettlement } = summary;
  const counts = total.fundedCounts;
  assert.equal(counts.settledOrders, funding.fundedCloses, "Funded settlement count differs");
  assert.equal(
    total.zeroAllocatedOrders,
    funding.zeroAllocatedCloses,
    "Zero allocation count differs",
  );
  assert.equal(total.unknownAllocations, 0, "Unknown allocation cannot certify execution PF");

  const admitted = new Map(virtualTrades.map((t) => [orderKey(t), t]));
  assert.equal(admitted.size, virtualTrades.length, "Duplicate settled Exec order");
  for (const t of raw.openEnd) {
    assert.ok(!admitted.has(orderKey(t)), "Settled Exec order is still open");
  }
  const configs = new Set(virtualTrades.map((t) => t.cfg));
  const source = new Map();
  for await (const tape of iterateSessionTapeTrades(file)) {
    if (!configs.has(tape.id)) continue;
    for (const [sym, side, entryT, exitT, net] of tape.trades) {
      const key = orderKey({ cfg: tape.id, sym, side, entryT });
      const trade = admitted.get(key);
      if (!trade) continue;
      assert.ok(!source.has(key), `Ambiguous Exec tape outcome ${key}`);
      assert.ok(
        exitT === trade.exitT &&
          sameNumber(net, modeledUnitReturn(trade)) &&
          Number.isFinite(trade.mult) &&
          trade.mult > 0 &&
          sameNumber(net * trade.mult, trade.r),
        `Exec exit or return differs from tape ${key}`,
      );
      source.set(key, net);
    }
  }
  assert.equal(source.size, admitted.size, "Missing Exec tape outcomes");

  const units = new Map(book.sizedOrders.map((a) => [orderKey(a), a.unitNotional]));
  const virtual = factor([...source.values()]);
  const unit = factor(trades.map((t) => source.get(orderKey(t))));
  const cash = factor(trades.map((t) => sessionCashPnl(t, units, orderKey)));
  if (trades.length) {
    assert.ok(sameNumber(unit.score, total.pfR), "Funded unit PF differs from summary");
    assert.ok(
      sameNumber(cash.score, total.cashPfDiagnostic),
      "Funded cash PF differs from summary",
    );
  }
  assert.equal(unit.state, total.pfState, "Funded unit PF state differs from summary");
  assert.ok(sameNumber(cash.net, total.net, 1e-10), "Funded cash net differs from summary");

  const distinctOnsets = new Set(trades.map((t) => JSON.stringify([t.sym, t.side, t.entryT]))).size;
  assert.equal(execSettlement.distinctOnsets, distinctOnsets, "Funded onset count differs");
  return {
    execSettled: virtualTrades.length,
    matched: source.size,
    funded: trades.length,
    distinctOnsets,
    execOutcomePf: virtual.ratio,
    execOutcomePfState: virtual.state,
    fundedPf: unit.ratio,
    fundedPfState: unit.state,
    cashPf: cash.ratio,
    cashPfState: cash.state,
    held: counts.openOrders,
    net: cash.net,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = process.argv[2];
  assert.ok(root, "check-exec-settlement.mjs SESSION_FOLDER");
  console.log(JSON.stringify(await auditExecSettlement(root)));
}
