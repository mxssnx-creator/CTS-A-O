// The engine's Base evaluates the same combos on the worker cores as in-process (its fallback while the workers are
// down). The worker Base dropped the Micro indications on lanes under Micro's 5m floor and the in-process one kept
// them; with Minimal running Micro's indications (grid.minimal.microInds, no lane floor) they can pass Base in
// Minimal, so which Minimal configs traded depended on whether the workers ran. Each tape message carries only its
// own pairs' share of the floors.
import { after, afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { Worker } from "node:worker_threads";
import { CoreRuntime } from "./runtime.server.ts";
import { pinSyntheticEnd, trackRuntimes } from "../test-support.ts";
import { CoreDb } from "./db.server.ts";
import { closePool } from "./pool.server.ts";
import { allCombos, microLaneFloor } from "../pipeline/pipeline.ts";
import { DEFAULT_SETTINGS, MINIMAL_RANGE, indicationOffByDefault } from "../config.ts";
import { isMicroInd, microSpecs, MICRO_LOW_TP_CANDIDATE_IDS } from "../indications/micro.ts";
import { laneOf } from "../indications/registry.ts";

pinSyntheticEnd();
after(() => closePool());

// Micro on its own indications and Minimal running them too (x01's grid: rule "minimal"), small grids
const micro = { tp: [0.002], slOfTp: [1], trailOfTp: [0], trailSlOfTp: 1, minSl: 0.001, minTrail: 0.0005 };
const grid = { micro, minimal: { ...MINIMAL_RANGE, tp: [0.008] }, short: false as const, general: false as const, long: false as const };
const settings = {
  symbols: 2,
  historyDays: 2,
  tfs: [1, 5],
  tfDays: { "1": 1, "5": 2 },
  // one Micro pair in every lane (1m, 1m combined, 5m); Base adds every Micro indication on Micro's lanes (5m)
  focus: ["follow|mc-tpull-8"],
  pinned: [],
  mainTop: 4,
  refineTop: 2,
  evalTop: 2,
  cycleMs: 60_000,
  grid,
  tactics: { session: false, volRegime: false, trendStrength: false, cooldown: false, cooldownBars: 4 },
  gates: { minPf: 1.05, minTrades: 3, maxDdr: 0 },
  signals: { enabled: false },
};
const until = async (cond: () => boolean, ms = 240_000) => {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("timeout");
    await new Promise((r) => setTimeout(r, 25));
  }
};
// (stopped and released after each test: a stopped runtime stayed in memory until the file ended)
const tracked = trackRuntimes();
afterEach(() => tracked.disposeAll());

/** the pairs of one compute's Base, on the workers or in-process */
async function basePairs(inProcess: boolean): Promise<string[]> {
  const rt = new CoreRuntime(new CoreDb(":memory:"), settings as never, { market: "synthetic" });
  tracked.track(rt);
  if (inProcess) Object.assign(rt, { workersBroken: true, workersBrokenAt: Date.now() });
  rt.start();
  await until(() => rt.status.computes >= 1);
  rt.stop();
  assert.match(rt.status.workers ?? "", inProcess ? /in-process/ : /cores/);
  // This test compares the ordinary engine Base grid. The independent Historic Exit source is intentionally
  // appended to S1, and is covered by its own source/worker assertions below.
  return rt.pipeline!.s1.filter((r) => r.bot !== "exit").map((r) => `${r.bot}|${r.ind}`).sort();
}

describe("engine Base: the worker and the in-process path", { timeout: 600_000 }, () => {
  it("the lane floor: Micro's under its own rule, none with Minimal on Micro's indications, none without the rule", () => {
    assert.equal(microLaneFloor({ ...DEFAULT_SETTINGS.grid, micro }), 0, "Minimal (every lane) runs them");
    assert.equal(microLaneFloor({ ...DEFAULT_SETTINGS.grid, micro, minimal: { ...MINIMAL_RANGE, minTf: 15 } }), 5);
    assert.equal(microLaneFloor({ ...DEFAULT_SETTINGS.grid, micro, minimal: { ...MINIMAL_RANGE, microInds: false } }), 5);
    assert.equal(microLaneFloor({ ...DEFAULT_SETTINGS.grid, micro: { ...micro, ownInds: false } }), 0);
    assert.equal(microLaneFloor(DEFAULT_SETTINGS.grid), 0, "the code defaults (no Micro): unchanged, every lane");
    // Every eligible Micro family, including newer dedicated aliases, loses exactly
    // its under-floor lanes. Non-Micro families keep their complete lane coverage.
    const tfs = [1, 5, 15, 30];
    const all = allCombos([], [], tfs);
    const floored = new Set(allCombos([], [], tfs, 5).map((c) => `${c.bot}|${c.ind}`));
    const dropped = all.filter((c) => !floored.has(`${c.bot}|${c.ind}`));
    assert.ok(dropped.length > 0);
    assert.deepEqual(dropped, all.filter((c) => isMicroInd(c.ind) && (laneOf(c.ind).tf ?? 1) < 5));
  });

  it("evaluates the same combos on both paths: the Micro indications on 1m included under the Minimal rule", async () => {
    const workers = await basePairs(false);
    const local = await basePairs(true);
    for (const k of ["follow|mc-tpull-8@m1", "follow|mc-tpull-8@m1c", "follow|mc-tpull-8@m5"])
      assert.ok(local.includes(k), `in-process: ${k}`);
    // Minimal's rule admits the automatic Micro family on all three lanes (1m, 1m combined, 5m); the off list and the
    // experimental low-TP candidates stay out until explicitly focused.
    assert.equal(local.length, microSpecs().filter((m) => !indicationOffByDefault(m.id) &&
      !MICRO_LOW_TP_CANDIDATE_IDS.includes(m.id as typeof MICRO_LOW_TP_CANDIDATE_IDS[number])).length * 3);
    assert.deepEqual(workers, local);
  });
});

describe("engine tapes on the worker cores", { timeout: 600_000 }, () => {
  it("each tape message carries only its own pairs' floors (every message cloned every pair's)", async () => {
    type Floors = {
      pairTags?: Record<string, unknown>;
      pairTps?: Record<string, unknown>;
      pairProtects?: Record<string, unknown>;
      heldIds?: ReadonlySet<string>;
      heldOnlyIds?: ReadonlySet<string>;
    };
    const sent: Array<{ pairs: string[]; floors: Floors }> = [];
    const post = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (this: Worker, m: unknown, transfer?: never) {
      const x = m as { type?: string; pairs?: string[]; floors?: Floors };
      if (x?.type === "tapes" && x.floors) sent.push({ pairs: x.pairs ?? [], floors: x.floors });
      return post.call(this, m, transfer);
    };
    const rt = new CoreRuntime(new CoreDb(":memory:"), settings as never, { market: "synthetic" });
    tracked.track(rt);
    try {
      rt.start();
      await until(() => rt.status.computes >= 1);
      rt.stop();
    } finally {
      Worker.prototype.postMessage = post;
    }
    assert.match(rt.status.workers ?? "", /cores/);
    // Historic Exit is opt-in; worker/local fitting parity is covered by pool.test and preset-exit.test.
    const tagged = new Set(sent.flatMap((m) => Object.keys(m.floors.pairTags ?? {})));
    assert.ok(sent.length >= 2 && tagged.size >= 2, `${sent.length} tape messages, ${tagged.size} pairs with Base ranges`);
    for (const m of sent) {
      const own = new Set(m.pairs);
      const keys: Array<[string, string[]]> = [
        ["pairTags", Object.keys(m.floors.pairTags ?? {})],
        ["pairTps", Object.keys(m.floors.pairTps ?? {})],
        ["pairProtects", Object.keys(m.floors.pairProtects ?? {})],
        ["heldIds", [...(m.floors.heldIds ?? [])].map((id) => id.split("|").slice(0, 2).join("|"))],
        ["heldOnlyIds", [...(m.floors.heldOnlyIds ?? [])].map((id) => id.split("|").slice(0, 2).join("|"))],
      ];
      for (const [what, ks] of keys)
        for (const k of ks) assert.ok(own.has(k), `${what}: ${k} rides along a message for ${m.pairs.join(", ")}`);
    }
  });
});
