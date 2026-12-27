import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_GATES, MICRO_LOW_TP_FOCUS } from "./config.ts";
import { baseMinPfOf, minPfOf } from "./minimal-coord.ts";
import { passesBase, basePassTags } from "./pipeline/pipeline.ts";
import { processedGateVerdict, processedWindowVerdict, ProcessedWindowIndex } from "./sim/processed-set.ts";
import { blockPolicyKey } from "../../shared/cts-lastn/blocks.ts";

const IND = "mc-brk-5@m5";

test("each low Micro target has an independent later-stage floor below 1.27 and Base alone may discover at 0.9", () => {
  const gates = DEFAULT_GATES;
  const later = [0.1, 0.15, 0.2, 0.25, 0.3, 0.35, 0.4, 0.45, 0.5, 0.55, 0.6]
    .map(tpPct => minPfOf(gates, "mc", IND, tpPct));
  assert.ok(later.every(pf => pf > 1 && pf < 1.27), JSON.stringify(later));
  assert.equal(new Set(later).size, later.length, "each exact TP step receives its own value");
  assert.deepEqual([.1, .2, .3].map(tpPct => baseMinPfOf(gates, "mc", IND, tpPct)), [.9, .9, .9]);
  assert.ok(baseMinPfOf(gates, "mc", IND, .35) > 1, "the lower discovery floor stops above 0.3%");
  assert.ok(baseMinPfOf(gates, "mc", "sig-mc-source", .1) > 1, "Signal floors never use Micro's Base exception");

  const low = { n: 12, pf: .95, net: -1, mdd: 0 } as const;
  assert.equal(passesBase(low, { minPf: .9, minTrades: 12 }), true);
  assert.deepEqual(basePassTags({ full: { n: 12, pf: .95, net: -1, mdd: 0 } as never,
    ranges: { mc: { n: 12, pf: .95, net: -1, mdd: 0, stepPct: .1 } as never }, ind: IND },
    { minPf: 1.25, minTrades: 12, baseMicroMinPf: .9, rangeMinPf: { micro: 1.05 } }, ["mc"]), ["mc"]);
});

test("every additional low-TP candidate keeps independent above-neutral later-stage PF at each exact target", () => {
  const targets = [0.1, 0.15, 0.2, 0.25, 0.3, 0.35, 0.4, 0.45, 0.5, 0.55, 0.6];
  for (const pair of MICRO_LOW_TP_FOCUS) {
    const lane = pair.slice(pair.indexOf("|") + 1);
    const gates = targets.map((tpPct) => minPfOf(DEFAULT_GATES, "mc", lane, tpPct));
    assert.ok(gates.every((pf) => pf > 1), `${pair}: ${JSON.stringify(gates)}`);
    assert.equal(new Set(gates).size, targets.length, `${pair}: exact TP floors stay independent`);
  }
});

test("sub-neutral processed verdicts are opt-in for Base, including independent signed windows", () => {
  const history = [.091, -.1].map((unitReturn, exitT) => ({ unitReturn, exitT }));
  assert.throws(() => processedWindowVerdict(history, 2, 2, .9, 2), /invalid processed-set policy/);
  assert.equal(processedWindowVerdict(history, 2, 2, .9, 2, undefined, undefined, undefined, true).state, "qualified");
  const block = { long: 2, short: 0, minimal: 0, shortPolarity: "positive", minimalPolarity: "positive" } as const;
  const index = new ProcessedWindowIndex(history, 2, 2, .9, undefined, undefined, true);
  assert.equal(index.evaluate(block, blockPolicyKey(block)).state, "qualified");
  assert.equal(index.qualifies(block, blockPolicyKey(block)), true);
  const policy = { validationN: 2, realN: 2, minPf: .9, blocks: { validation: block } };
  assert.equal(processedGateVerdict(history, 2, policy, "validation", 2, undefined, true).state, "qualified");
  assert.throws(() => processedGateVerdict(history, 2, policy, "validation", 2), /invalid processed-set policy/);
});
