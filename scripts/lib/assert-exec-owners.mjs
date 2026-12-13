import assert from "node:assert/strict";

// Check each logical owner, including positions still open at the window boundary.
// Quantities are simulated in six-decimal lots by replay-native-exchange.
export function assertExecOwners({ trades, openEnd }, fills) {
  const identity = (x) => [x.cfg, x.sym, x.side, x.entryT].join("|");
  const pending = new Map([...trades, ...openEnd].map((x) => [identity(x), x]));
  assert.equal(pending.size, trades.length + openEnd.length, "duplicate Exec identity");
  const held = new Map();
  for (const f of fills) {
    assert.ok(f.ps === "LONG" || f.ps === "SHORT");
    const side = f.ps === "LONG" ? 1 : -1;
    const k = f.sym + "|" + side;
    const lots = Math.round(f.qty * 1e6);
    assert.ok(
      Number.isSafeInteger(lots) && lots > 0 && Math.abs(f.qty - lots / 1e6) < 1e-10,
      "invalid lot",
    );
    let p = held.get(k);
    if (f.into) {
      if (!p) {
        const x = pending.get(f.owner);
        assert.ok(
          x && x.sym === f.sym && x.side === side && f.t >= x.entryT,
          "unknown, early or repeated opening",
        );
        pending.delete(f.owner);
        p = { id: f.owner, lots: 0 };
        held.set(k, p);
      }
      assert.equal(p.id, f.owner, "unrelated parent added to an occupied side");
      p.lots += lots;
    } else {
      assert.ok(p && p.lots >= lots, "unowned reduction");
      p.lots -= lots;
      if (!p.lots) held.delete(k);
    }
  }
  assert.equal(pending.size, 0, "Exec parent never filled");
  assert.deepEqual(
    [...held.values()].map((p) => p.id).sort(),
    openEnd.map(identity).sort(),
    "wrong parent remains open",
  );
}
