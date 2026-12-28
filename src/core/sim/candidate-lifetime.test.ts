import { it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

it("releasing processed Real candidates preserves every settled order, deduplicated feed and step diagnostic", () => {
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const script = fileURLToPath(new URL("../../../scripts/perf/candidate-lifetime-bench.ts", import.meta.url));
  const r = JSON.parse(execFileSync(process.execPath, [
    "--expose-gc", "--experimental-strip-types", "--no-warnings", script, root, "--small",
  ], { cwd: root, encoding: "utf8", maxBuffer: 1024 * 1024 }));
  // Every config/symbol/direction has thirty causal warm-up closes before the measured window.
  // Snapshot includes the merged fixture's explicitly frozen history and Exit-option inputs. Candidate counts,
  // settled trades, feed and step sequence remain pinned below; the result hash also includes current diagnostic
  // attribution fields, so it follows the intentionally expanded result schema.
  // Three Signal configs repeat across four disjoint hours, with one duplicate per config/hour: 60 candidates,
  // 48 feed entries, including candidates whose positions span entry windows; 42 are taken. Every output
  // field/row is hashed, including the accepted markers, skips, PF and gross sums.
  assert.equal(r.input.candidates, 60);
  assert.equal(r.settled, 42);
  assert.equal(r.feed, 48);
  assert.equal(r.inactive, 0);
  // The current receipt includes the fully enabled Long Signal range and its independent default PF policy.
  // Counts, per-step progress and every settled order remain fixed; only the full policy-bearing result schema changed.
  // 28 Dec: the echoed options gained the "Top" group. With `top` left out the hash is the former cd6c7ca3…, and this
  // fixture holds no member, so no order or size changed.
  assert.equal(r.fullResultSha256, "a9bb844364265f817b38454353fb9fbd58a6b4ab0186aec0abd4b47a7f639061");
  assert.equal(r.stepProgressSha256, "9b11bef4ae499a18825a4df9d13223436fe392839fbdbd07240611de0404a59a");
  assert.deepEqual(r.heap.map((x: { step: number }) => x.step), [1, 2, 3, 4]);
});
