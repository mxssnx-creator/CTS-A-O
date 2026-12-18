import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  checkedReplayEntryWindows,
  replayAllowsEntry,
  replayWindowIntersects,
} from "./replay-entry-windows.ts";

describe("replay entry windows", () => {
  it("uses inclusive starts and exclusive ends", () => {
    const windows = checkedReplayEntryWindows([
      { startT: 100, endT: 200 },
      { startT: 300, endT: 400 },
    ]);
    assert.equal(replayAllowsEntry(99, false, windows), false);
    assert.equal(replayAllowsEntry(100, false, windows), true);
    assert.equal(replayAllowsEntry(199, false, windows), true);
    assert.equal(replayAllowsEntry(200, false, windows), false);
    assert.equal(replayAllowsEntry(300, false, windows), true);
    assert.equal(replayAllowsEntry(400, false, windows), false);
  });

  it("always continues held positions, including in an excluded interval", () => {
    const windows = checkedReplayEntryWindows([{ startT: 100, endT: 200 }]);
    assert.equal(replayAllowsEntry(250, true, windows), true);
    assert.equal(replayAllowsEntry(250, false, undefined), true);
    assert.equal(replayAllowsEntry(250, false, []), false);
  });

  it("detects only batches that overlap an allowed interval", () => {
    const windows = checkedReplayEntryWindows([
      { startT: 100, endT: 200 },
      { startT: 300, endT: 400 },
    ]);
    assert.equal(replayWindowIntersects(0, 100, windows), false);
    assert.equal(replayWindowIntersects(0, 101, windows), true);
    assert.equal(replayWindowIntersects(200, 300, windows), false);
    assert.equal(replayWindowIntersects(250, 301, windows), true);
    assert.equal(
      replayWindowIntersects(200, 300),
      true,
      "undefined means the replay is unrestricted",
    );
  });

  it("rejects malformed, unordered, overlapping, and excessive windows", () => {
    assert.throws(() => checkedReplayEntryWindows(undefined), /array/);
    assert.throws(() => checkedReplayEntryWindows([{ startT: 1.5, endT: 2 }]), /safe non-negative/);
    assert.throws(() => checkedReplayEntryWindows([{ startT: 2, endT: 2 }]), /safe non-negative/);
    assert.throws(
      () =>
        checkedReplayEntryWindows([
          { startT: 10, endT: 20 },
          { startT: 19, endT: 30 },
        ]),
      /sorted and non-overlapping/,
    );
    assert.throws(
      () =>
        checkedReplayEntryWindows([
          { startT: 20, endT: 30 },
          { startT: 10, endT: 15 },
        ]),
      /sorted and non-overlapping/,
    );
    assert.throws(
      () =>
        checkedReplayEntryWindows(
          Array.from({ length: 2_001 }, (_, i) => ({ startT: i * 2, endT: i * 2 + 1 })),
        ),
      /at most 2000/,
    );
  });
});
