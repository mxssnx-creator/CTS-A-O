// Offline reconciliation of independent model orders. This never submits an order.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { resolve } from "node:path";
import { readSessionDump } from "./lib/session-dump.mjs";
import { modeledFillRates } from "../src/core/model-cost.ts";
import { liveLedger, settledLivePf } from "../src/core/statistics.ts";

const key = (cfg, sym, side, t) => JSON.stringify([cfg, sym, side, t]);
const stats = (values) => {
  let gain = 0,
    loss = 0;
  for (const r of values) {
    assert.ok(Number.isFinite(r));
    if (r > 0) gain += r;
    else loss -= r;
  }
  return { n: values.length, gain, loss, pf: loss ? gain / loss : null, net: gain - loss };
};
// Replay every order as an addition/reduction on the symbol-side average-cost
// book. These synthetic fills have one unit of notional per volume multiplier.
// Unfinished groups stay open even after many fully realized constituent orders.
function stackedLedger(raw, fees, cost, rates) {
  const events = [];
  for (const t of [...raw.trades, ...raw.openEnd]) {
    const qty = t.mult / t.entry;
    assert.ok(qty > 0 && Number.isFinite(qty));
    events.push({ t, qty, at: t.entryT, px: t.entry, into: true });
    if (t.exitT != null) events.push({ t, qty, at: t.exitT, px: t.exit, into: false });
  }
  events.sort((a, b) => a.at - b.at || Number(a.into) - Number(b.into));
  const held = new Map();
  const rows = events.map(({ t, qty, at, px, into }, i) => {
    const k = t.sym + "|" + t.side;
    const prev = held.get(k) ?? 0,
      next = prev + (into ? 1 : -1);
    assert.ok(next >= 0);
    if (next) held.set(k, next);
    else held.delete(k);
    return {
      cfg: t.cfg,
      sym: t.sym,
      side: t.side,
      coid: "STACK" + i,
      at,
      px,
      qty,
      kind: into ? (prev ? "I" : "O") : next ? "R" : "X",
      status: "ok",
      fillPx: px,
      fee: qty * px * (into ? rates.entry : rates.exit),
      feeKnown: true,
    };
  });
  const result = liveLedger(rows, 5, cost, { fees });
  assert.equal(result.closed.length, raw.trades.length);
  assert.equal(result.open.length, held.size);
  assert.equal(result.settled.length, rows.filter((r) => r.kind === "X").length);
  return {
    orders: result.closed.length,
    openSides: result.open.length,
    positions: settledLivePf(result.settled, -Infinity, Infinity),
  };
}
for (const arg of process.argv.slice(2)) {
  const dir = resolve(arg);
  const summary = JSON.parse(readFileSync(dir + "/session.json"));
  const { startT, endT } = summary.window;
  const raw = await readSessionDump(dir + "/raw.json", { fields: ["trades", "openEnd"] });
  const { fees, cost } = raw.settings.effective;
  const rates = modeledFillRates(fees);
  assert.ok(
    Math.abs(rates.entry + rates.exit - cost) < 1e-12,
    "fee assumptions differ from recorded round trip",
  );
  const { lanes } = summary.processedStageProgress;
  const quote = new Map(Object.entries(raw.closes).map(([s, bars]) => [s, new Map(bars)]));
  const pending = new Map(),
    admitted = new Set(),
    settled = new Map();
  let deferred = 0;
  const input = createInterface({
    input: createReadStream(dir + "/admissions.jsonl"),
    crlfDelay: Infinity,
  });
  for await (const line of input) {
    const row = JSON.parse(line);
    if (row[0] === "policy") {
      assert.deepEqual(row[1].lanes.map((l) => l.id).sort(), lanes.map((l) => l.id).sort());
      assert.equal(new Set(lanes.map((l) => l.id)).size, lanes.length);
    } else if (row[0] === "enter" && row[7] >= startT && row[7] < endT) {
      if (!row[10]) deferred++;
      if (row[11] !== "active") continue;
      const k = key(row[2], row[5], row[6], row[7]);
      assert.ok(!admitted.has(k), "duplicate Exec");
      admitted.add(k);
      pending.set(row[1], k);
    } else if (row[0] === "close" && pending.has(row[1])) {
      settled.set(pending.get(row[1]), row);
      pending.delete(row[1]);
    }
  }
  const normalized = [],
    gross = [],
    weighted = [],
    minute = [],
    fills = [],
    byTp = new Map();
  // Exploratory cohorts only. No result or exit participates in membership.
  const event = (t) => JSON.stringify([t.sym, t.side, t.entryT]);
  const indications = new Map();
  for (const t of [...raw.trades, ...raw.openEnd]) {
    const id = event(t);
    if (!indications.has(id)) indications.set(id, new Set());
    indications.get(id).add(t.cfg.split("|")[1]);
  }
  const cohorts = {
    consensus: [],
    headroom: [],
    trend: [],
    reversal: [],
    pullback: [],
    consensusTrend: [],
  };
  for (const t of raw.trades) {
    const k = key(t.cfg, t.sym, t.side, t.entryT);
    const close = settled.get(k);
    assert.ok(close && admitted.delete(k), "missing or duplicate close " + k);
    assert.equal(close[2], t.exitT);
    assert.equal(close[3], t.unitR);
    assert.ok(t.mult > 0 && Math.abs(t.r - t.mult * t.unitR) < 1e-10, "volume mismatch");
    // Tapes save Float32 prices. Multi-fill strategies require their own leg ledger.
    assert.ok(
      ["normal", "trailing"].includes(t.kind),
      "a separate multi-leg reconciliation is required",
    );
    assert.ok(
      Math.abs(t.unitR + cost - t.side * (t.exit / t.entry - 1)) < 3e-7,
      "round-trip mismatch",
    );
    normalized.push(t.unitR);
    gross.push(t.unitR + cost);
    weighted.push(t.r);
    const tp = t.cfg.split("|")[2];
    if (!byTp.has(tp)) byTp.set(tp, []);
    byTp.get(tp).push(t.unitR);
    // One independent ledger per model parent. Never treat these as exchange fills.
    const book = (entry, exit) => {
      const qty = t.mult / entry;
      const rows = [entry, exit].map((px, i) => ({
        cfg: t.cfg,
        sym: t.sym,
        side: t.side,
        coid: "SIM" + i,
        kind: i ? "X" : "O",
        status: "ok",
        at: i ? t.exitT : t.entryT,
        qty,
        px,
        fillPx: px,
        feeKnown: true,
        fee: px * qty * (i ? rates.exit : rates.entry),
      }));
      const ledger = liveLedger(rows, 3, cost, { fees });
      assert.equal(ledger.open.length, 0);
      assert.equal(ledger.settled.length, 1);
      const result = ledger.settled[0];
      assert.ok(
        Number.isFinite(result.unitR) && Math.abs(result.pnl - t.mult * result.unitR) < 1e-9,
      );
      return result.unitR;
    };
    fills.push(book(t.entry, t.exit));
    const prices = quote.get(t.sym);
    const before = (n) => prices.get(t.entryT - (n + 1) * 60000);
    const move = (n) => t.side * (before(0) / before(n) - 1);
    const consensus = indications.get(event(t)).size >= 3;
    if (consensus) cohorts.consensus.push(t.unitR);
    if (Number(tp.slice(2)) / 100 >= 3 * cost) cohorts.headroom.push(t.unitR);
    if (move(10) >= cost && move(5) > 0) {
      cohorts.trend.push(t.unitR);
      if (consensus) cohorts.consensusTrend.push(t.unitR);
    }
    if (move(10) <= -2 * cost && move(1) > 0) cohorts.reversal.push(t.unitR);
    if (move(10) >= cost && move(5) <= 0) cohorts.pullback.push(t.unitR);
    minute.push(book(prices.get(t.entryT - 60000), prices.get(t.exitT - 60000)));
  }
  for (const t of raw.openEnd) assert.ok(admitted.delete(key(t.cfg, t.sym, t.side, t.entryT)));
  assert.equal(admitted.size, 0);
  assert.equal(pending.size, raw.openEnd.length);
  assert.equal(settled.size, raw.trades.length);
  const result = {
    stacked: stackedLedger(raw, fees, cost, rates),
    window: summary.window,
    lanes: lanes.length,
    deferred,
    open: pending.size,
    gross: stats(gross),
    net: stats(normalized),
    weighted: stats(weighted),
    perFill: stats(fills),
    lastMinute: stats(minute),
    cohorts: Object.fromEntries(Object.entries(cohorts).map(([k, rs]) => [k, stats(rs)])),
    byTp: Object.fromEntries([...byTp].map(([tp, rs]) => [tp, stats(rs)])),
  };
  writeFileSync(dir + "/settlement-audit.json", JSON.stringify(result, null, 2));
  console.log(arg, JSON.stringify({ ...result, byTp: undefined, cohorts: undefined }));
}
