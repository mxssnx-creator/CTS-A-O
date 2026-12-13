// Feed the matching --desk and --desk --exec-prices outputs from replay-native-exchange.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { readSessionDump } from "./lib/session-dump.mjs";
import { assertExecOwners } from "./lib/assert-exec-owners.mjs";
import { modeledFillRates } from "../src/core/model-cost.ts";

const id = (t) => [t.cfg, t.sym, t.side, t.entryT].join("|");
assert.ok(process.argv.length > 2, "Pass one or more replay directories");
for (const path of process.argv.slice(2)) {
  const dir = resolve(path);
  const raw = await readSessionDump(dir + "/raw.json", { fields: ["trades", "openEnd"] });
  const parents = new Map([...raw.trades, ...raw.openEnd].map((x) => [id(x), x]));
  const read = (name) => JSON.parse(readFileSync(dir + "/" + name + ".json", "utf8"));
  const control = read("exec-prices"),
    desk = read("desk-exchange");
  const fees = modeledFillRates({ ...raw.settings.effective.fees, entry: "taker", exit: "taker" });
  assert.deepEqual(control.window, desk.window);
  let late = 0;
  for (const sample of [desk, control]) {
    assert.ok(sample.parity && sample.desk);
    assertExecOwners(raw, sample.fills);
    const held = new Map();
    let gain = 0,
      loss = 0;
    for (const f of sample.fills) {
      const k = f.sym + "|" + f.ps;
      const pos = held.get(k) ?? { lots: 0, parent: parents.get(f.owner), cash: 0, notional: 0 };
      const t = pos.parent;
      assert.ok(t);
      if (f.into) {
        if (!pos.lots && f.t >= t.entryT + 60000) {
          assert.equal(sample === desk, true, "late entry in matched price control");
          late++;
        }
        if (sample === control) assert.equal(f.px, t.entry);
        pos.lots += Math.round(f.qty * 1e6);
        pos.notional += f.qty * f.px;
      } else {
        pos.lots -= Math.round(f.qty * 1e6);
        if (sample === control) {
          assert.equal(f.px, t.exit, "unexpected reduction price");
          assert.ok(f.t >= t.exitT && f.t < t.exitT + 60000, "wrong exit minute");
          pos.cash +=
            f.qty * (t.side * (t.exit - t.entry) - fees.entry * t.entry - fees.exit * t.exit);
        }
      }
      if (pos.lots) held.set(k, pos);
      else {
        const r = pos.cash / pos.notional;
        if (r > 0) gain += r;
        else loss -= r;
        held.delete(k);
      }
    }
    if (sample === control) {
      assert.ok(Math.abs(gain - sample.settledPositions.gp) < 1e-10);
      assert.ok(Math.abs(loss - sample.settledPositions.gl) < 1e-10);
    }
  }
  console.log(
    JSON.stringify({
      window: desk.window,
      entries: parents.size,
      closed: raw.trades.length,
      open: raw.openEnd.length,
      model: desk.matchedExec.pf,
      matchedPrices: control.settledPositions.pf,
      minutePrices: desk.settledPositions.pf,
      late,
    }),
  );
}
