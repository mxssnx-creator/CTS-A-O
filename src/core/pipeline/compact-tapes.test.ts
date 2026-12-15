import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Trade } from "../domain/types.ts";
import { compactTradeTape, CompactTradeTapeMap, expandTradeTape } from "./compact-tapes.ts";

const sample = (): Trade[] => {
  const rows: Trade[] = [
  { cfg: "pivot|rsi@m1|tp1|sl1", sym: "BTCUSDT", side: 1, entryT: 1_000, exitT: 2_000,
    entry: 100, exit: 102, r: 0.018, reason: "tp", bars: 2, mfe: 0.03, mae: -0.01, entryStopMax: 0.02,
    vol: 2, unitR: 0.018, mult: 1.2, relateMeasured: true, legs: { pivot: 1, trend: 0.2 }, markedOpen: false },
  { cfg: "pivot|rsi@m1|tp1|sl1", sym: "ETHUSDT", side: -1, entryT: 3_000, exitT: 4_000,
    entry: 50, exit: 52, r: -0.042, reason: "sl", bars: 2, mfe: 0.01, mae: -0.05, kind: "trailing", unitR: null,
    hedge: false, blockLevels: { pivot: 2 }, relateVol: undefined },
  { cfg: "pivot|rsi@m1|tp1|sl1", sym: "BTCUSDT", side: 1, entryT: 5_000, exitT: 6_000,
    entry: 100, exit: 99, r: -0.012, reason: "time", bars: 1, mfe: 0.01, mae: -0.02 },
  ];
  Object.assign(rows[0], { customAudit: { source: "fixture", revision: 2 } });
  return rows;
};

describe("compact exhaustive pipeline tapes", () => {
  it("round-trips trade fields, optional provenance, and extra fields exactly", () => {
    const source = sample();
    const packed = compactTradeTape(source[0].cfg, source);
    assert.deepEqual(expandTradeTape(packed), source);
  });

  it("keeps the public Map view raw while exposing a compact gated subset", () => {
    const source = sample();
    const gated = [source[0], source[2]];
    const packed = compactTradeTape(source[0].cfg, source, gated);
    assert.deepEqual(expandTradeTape(packed), source);
    assert.deepEqual(expandTradeTape(packed, packed.gatedIndexes), gated);
    const tapes = new CompactTradeTapeMap(new Map([[packed.id, packed]]));
    assert.ok(tapes instanceof Map);
    assert.equal(tapes.size, 1);
    assert.deepEqual([...tapes.keys()], [packed.id]);
    assert.deepEqual(tapes.get(packed.id), source);
    assert.throws(() => tapes.set("x", []), /read-only/);
  });

  it("rejects mixed config identities and a gated trade outside the source tape", () => {
    const source = sample();
    assert.throws(() => compactTradeTape("other", source), /different config identity/);
    assert.throws(() => compactTradeTape(source[0].cfg, source, [{ ...source[0] }]), /outside its source rows/);
  });
});
