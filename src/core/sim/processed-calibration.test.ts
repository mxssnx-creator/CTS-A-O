import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultProcessedReplayPolicy } from "./processed-replay.ts";
import { appendProcessedHistory, calibrationCapacity, checkProcessedAutoPf, processedGateVerdict,
  PROCESSED_AUTO_PF_RECALC_EVERY, PROCESSED_AUTO_PF_SAMPLES, trainingSamples, type ProcessedHistoryRow } from "./processed-set.ts";

test("new Auto PF defaults use a larger sample and a per-set 30-close recalculation interval", () => {
  const autoPf = { mode: "independent" as const, ratio: 3 };
  assert.equal(PROCESSED_AUTO_PF_SAMPLES, 32);
  assert.equal(PROCESSED_AUTO_PF_RECALC_EVERY, 30);
  assert.equal(trainingSamples(autoPf), 32);
  assert.equal(calibrationCapacity(autoPf), 61);
  assert.deepEqual(defaultProcessedReplayPolicy().autoPf,
    { mode: "independent", ratio: 3, samples: 32, recalcEvery: 30 });
  for (const recalcEvery of [0, 1.5, 501])
    assert.throws(() => checkProcessedAutoPf({ ...autoPf, recalcEvery }), /invalid processed Auto PF policy/);
  for (const ratio of [.8, 1.1, 10.2, NaN])
    assert.throws(() => checkProcessedAutoPf({ ...autoPf, ratio }), /invalid processed Auto PF policy/);
  assert.doesNotThrow(() => checkProcessedAutoPf({ ...autoPf, ratio: 3.2 }));
});

test("cached independent calibrations match exact full-prefix fits across close intervals and copy-on-write", () => {
  const policy = { minPf: 1.2, validationN: 2, realN: 2, execN: 2,
    autoPf: { mode: "independent" as const, ratio: 4, samples: 10, recalcEvery: 3 } };
  let rows: ProcessedHistoryRow[] = [];
  const full: ProcessedHistoryRow[] = [];
  for (let i = 1; i <= 100; i++) {
    const row = { exitT: i, unitReturn: i <= 10 ? (i % 5 ? .02 : -.01) : i % 2 ? .015 : -.01 };
    const next = rows.slice();
    appendProcessedHistory(next, row, 14, true, rows);
    rows = next;
    assert.equal("sequence" in row, false, "the shared close row is immutable");
    full.push(row);
    const verdict = processedGateVerdict(rows, 14, policy, "validation", i + 1);
    const anchor = i < 12 ? i : i - (i - 12) % 3;
    const reference = processedGateVerdict(full.slice(0, anchor), 100,
      { ...policy, autoPf: { ...policy.autoPf, recalcEvery: 1 } }, "validation", i + 1);
    assert.deepEqual(verdict.autoPf, reference.autoPf, `calibration after close ${i}`);
    if (i === 11) assert.equal(verdict.autoPf?.source, "fallback");
    if (i === 12) assert.equal(verdict.autoPf?.floor, 1.7);
    if (i >= 12) assert.ok(Math.abs(verdict.pf! - 1.5) < 1e-8);
  }
  assert.equal(rows.at(-1)?.sequence, 100);
});
