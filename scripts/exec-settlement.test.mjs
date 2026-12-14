import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auditExecSettlement } from "./check-exec-settlement.mjs";
import { execSettlementStats } from "./lib/exec-settlement.mjs";
import { writeSessionDump } from "./lib/session-dump.mjs";
const a = { sym: "X", side: 1, entryT: 10 };
const totals = { pf: 3, cashPfDiagnostic: 2, pfState: "finite", unknownAllocations: 0 };
test("stacked configurations stay funded but share one onset", () => {
  const rows = [a, { ...a, cfg: "second" }, { ...a, side: -1 }, { ...a, sym: "Y" }, { ...a, entryT: 11 }];
  const x = execSettlementStats(rows, {settledOrders:5}, totals, () => assert.fail());
  assert.equal(x.distinctOnsets, 4);
  assert.equal(x.tradedSymbols, 2);
  assert.equal(x.largestSymbolShare, 0.8);
  assert.equal(x.unitPf, 3);
});
test("unknown allocations cannot inflate or suppress verified PF", () => {
  const x = execSettlementStats([a], {settledOrders:1}, {...totals, unknownAllocations:1}, rows => {
    assert.deepEqual(rows,[a]);
    return {pf:1.2,cashPfDiagnostic:0.9,pfState:"finite"};
  });
  assert.equal(x.unitPf,1.2);
  assert.equal(x.cashPf,0.9);
  assert.equal(x.unknownAllocations,1);
});
test("open exposure has no settled PF or concentration", () => {
  const x = execSettlementStats([], {settledOrders:0,openOrders:2}, totals);
  assert.equal(x.unitPf,null);
  assert.equal(x.largestSymbolShare,null);
  assert.equal(x.heldOrders,2);
});

test("Exec audit verifies exact funded allocations and recomputes both PFs", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "cts-exec-audit-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const orders = [
    { ...a, cfg: "funded-win", exitT: 20, unitR: 0.125, r: 0.25, mult: 2, vol: 2 },
    { ...a, cfg: "funded-loss", exitT: 21, unitR: -0.25, r: -0.25, mult: 1 },
    { ...a, cfg: "unfunded-win", entryT: 11, exitT: 22, unitR: 0.75, r: 0.75, mult: 1 },
  ];
  const raw = {
    window: { startT: 0, endT: 30 },
    processedStageProgress: { exec: {} },
    trades: orders,
    openEnd: [],
    tapeTrades: orders.map((o) => ({
      id: o.cfg,
      trades: [[o.sym, o.side, o.entryT, o.exitT, o.unitR]],
    })),
  };
  const allocations = orders.map((order, closeIndex) => {
    const unitNotional = [6, 8, 0][closeIndex];
    const volume = order.vol ?? 1;
    return { ...order, closeIndex, unitNotional, volume, allocatedNotional: unitNotional * volume };
  });
  const total = {
    orders: 2,
    fundedOrders: 2,
    zeroAllocatedOrders: 1,
    unknownAllocations: 0,
    fundedCounts: { settledOrders: 2, openOrders: 0 },
    pfR: 0.5,
    pfState: "ratio",
    cashPfDiagnostic: 0.75,
    net: -0.5,
  };
  const writeSummary = (changes = {}) =>
    writeFile(
      join(dir, "session.json"),
      JSON.stringify({
        window: raw.window,
        execSettlement: { distinctOnsets: 1 },
        total: { ...total, ...changes },
      }),
    );
  const writeBook = (sizedOrders) =>
    writeSessionDump(
      join(dir, "report/data.json"),
      { window: raw.window, total, sizedOrders },
      { arrayFields: ["sizedOrders"] },
    );
  await writeSessionDump(join(dir, "raw.json"), raw, { arrayFields: ["trades"] });
  await writeBook(allocations);
  await writeSummary();

  const result = await auditExecSettlement(dir);
  assert.equal(result.execSettled, 3);
  assert.equal(result.funded, 2);
  assert.equal(result.distinctOnsets, 1);
  assert.equal(result.execOutcomePf, 3.5);
  assert.equal(result.fundedPf, 0.5);
  assert.equal(result.cashPf, 0.75);
  assert.equal(result.net, -0.5);

  await writeSummary({ pfR: 3.5 });
  await assert.rejects(auditExecSettlement(dir), /Funded unit PF differs/);
  await writeSummary({ cashPfDiagnostic: 9 });
  await assert.rejects(auditExecSettlement(dir), /Funded cash PF differs/);
  await writeSummary();
  await writeBook([{ ...allocations[0], cfg: "sibling" }, ...allocations.slice(1)]);
  await assert.rejects(auditExecSettlement(dir), /Funding identity/);
});
