import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DEFAULT_SIGNALS, SIGNAL_SOURCES, signalId, signalSettings, signalSourceEnabled } from "./signal-config.ts";
import { INDICATION_BY_ID, laneOf, signalSourceOf } from "./indications/registry.ts";
import { parseSignalCoordinationId, isSignalCoordinationInd } from "./signal-coordination.ts";
import { signalCombos, signalProtects } from "./signals.ts";
import { SeriesCache } from "./indications/cache.ts";
import { makeUniverse, parseConfigId } from "./pipeline/pipeline.ts";
import { barsFromCandles, syntheticCandles } from "./market/bars.ts";
import { buildTapes, packTapes, unpackTapes, type ConfigTape } from "./sim/walkforward.ts";
import { closePool, runOnWorkers } from "./server/pool.server.ts";

const NAMES = ["r-laguerre", "r-chand", "r-klinger", "r-rvi"];
const CTS_PROFILES = [
  ["cts-trend-40-drawdown-recovery", "trend/40/1/drawdown-recovery-strict"],
  ["cts-trend-20-5x15-efficiency", "trend/20/5+15/efficiency"],
  ["cts-breakout-10-5x15-plain", "breakout/10/5+15/plain"],
  ["cts-trend-10-5x15x30-efficiency", "trend/10/5+15+30/efficiency-strict"],
  ["cts-breakout-20-recent-activity", "breakout/20/1/recent-activity"],
  ["cts-trend-10-5x15-efficiency", "trend/10/5+15/efficiency-strict"],
] as const;
const CTS_NAMES = CTS_PROFILES.map(([name]) => name);
const at = Date.UTC(2026, 9, 1);

describe("four frozen research Signal catalog candidates", () => {
  it("enables every default source, including reversal and CTS-S/CTS-K-N Signals, for independent evaluation", () => {
    assert.equal(SIGNAL_SOURCES.length, 123);
    for (const name of ["r-apz-reclaim", "r-frama-pullback", "r-st-pullback"])
      assert.notEqual(DEFAULT_SIGNALS.sources[name], false, `${name} included for independent evaluation`);
    assert.equal(SIGNAL_SOURCES.filter((s) => signalSourceEnabled(DEFAULT_SIGNALS, s.name)).length, 123);
    const enabled = signalCombos(signalSettings({}), [1, 5, 15, 30]);
    for (const name of NAMES) assert.ok(enabled.some(c => signalSourceOf(c.ind) === name));
    assert.ok(enabled.some(c => c.ind.startsWith("sig-trend-reversal-")));
    const disabled = signalCombos(signalSettings({ sources: Object.fromEntries(NAMES.map(n => [n, false])) }), [1,5,15,30]);
    assert.ok(disabled.every(c => !NAMES.includes(signalSourceOf(c.ind))), "explicit off selections survive expansion");
    const protocol = JSON.parse(
      readFileSync(
        new URL("../../docs/signal-research-protocol-20261015.json", import.meta.url),
        "utf8",
      ),
    );
    assert.deepEqual(
      protocol.candidates.map((c: { name: string }) => c.name),
      NAMES,
    );
    const b = barsFromCandles("R-USDT", 15, syntheticCandles("research-alias", 15, 1000, at, 4));
    for (const name of NAMES) {
      assert.notEqual(DEFAULT_SIGNALS.sources[name], false);
      const source = SIGNAL_SOURCES.find((s) => s.name === name)!;
      for (const range of ["short", "medium"] as const) {
        const base = INDICATION_BY_ID.get(source[range]!)!;
        const alias = INDICATION_BY_ID.get(signalId(name, range))!;
        assert.equal(alias.fn, base.fn, `${name}/${range}: no new formula behind the alias`);
        assert.deepEqual(
          alias.params,
          protocol.candidates.find((c: { name: string }) => c.name === name)[range],
        );
        assert.deepEqual([...alias.fn(new SeriesCache(b))], [...base.fn(new SeriesCache(b))]);
      }
    }
  });

  it("registers the six sibling-project shortlist profiles as short-only, one-minute Signal sources", () => {
    const candidates = JSON.parse(readFileSync(new URL("../../shared/cts-trend-breakout/candidates.json", import.meta.url), "utf8"));
    const shortlisted = new Set(candidates.candidates.map((c: { profile: { id: string } }) => c.profile.id));
    const bars = barsFromCandles("CTS-USDT", 1, syntheticCandles("cts-source-alias", 1, 1800, at, 4));
    for (const [name, profile] of CTS_PROFILES) {
      assert.ok(shortlisted.has(profile), `${profile} retained in CTS-S candidate evidence`);
      const evidence = candidates.candidates.find((c: { profile: { id: string } }) => c.profile.id === profile)!;
      const rows = Object.values(evidence.scores) as Array<{ net: number; closes: number }>;
      assert.ok(evidence.positiveFolds >= 4, `${profile}: multiple positive sibling folds`);
      assert.ok(evidence.positiveStressFolds >= 2, `${profile}: at least two positive cost-stress folds`);
      assert.ok(rows.reduce((n, row) => n + row.net, 0) > 0, `${profile}: positive pooled sibling net`);
      assert.ok(rows.reduce((n, row) => n + row.closes, 0) >= 30, `${profile}: at least 30 pooled sibling closes`);
      const source = SIGNAL_SOURCES.find((s) => s.name === name)!;
      assert.ok(source, name);
      assert.equal(source.short, `short-kn-${profile.replace(/[+/]/g, "-")}`);
      assert.equal(source.medium, undefined, "a Short-only sibling result is not duplicated as Medium evidence");
      assert.deepEqual(source.lanes, [1], "multi-timeframe confirmation is calculated on the native minute stream");
      assert.equal(signalSourceEnabled(DEFAULT_SIGNALS, name), true);
      const base = INDICATION_BY_ID.get(source.short!)!;
      const alias = INDICATION_BY_ID.get(signalId(name, "short"))!;
      assert.equal(alias.fn, base.fn, `${name}: Signal reuses the measured indication formula`);
      assert.deepEqual([...alias.fn(new SeriesCache(bars))], [...base.fn(new SeriesCache(bars))]);
      assert.ok(!INDICATION_BY_ID.has(signalId(name, "medium")), `${name} has no fabricated medium-range alias`);
    }
    const onlyCts = signalSettings({ sourcesMode: "allow", sources: Object.fromEntries(CTS_NAMES.map((n) => [n, true])),
      lanes: [1, 5, 15, 30], coordination: { ...DEFAULT_SIGNALS.coordination, enabled: false } });
    const combos = signalCombos(onlyCts, [1, 5, 15, 30]);
    assert.equal(combos.length, CTS_NAMES.length);
    assert.ok(combos.every((c) => laneOf(c.ind).tf === 1), "each profile enters only on its native minute lane");

    const coordinated = signalSettings({ ...onlyCts, coordination: { ...onlyCts.coordination, enabled: true, minSources: 3 } });
    const withCoordination = signalCombos(coordinated, [1, 5]);
    const coordIds = withCoordination.filter((c) => isSignalCoordinationInd(c.ind));
    assert.equal(withCoordination.length, CTS_NAMES.length + 5);
    assert.equal(coordIds.length, 5, "only the short-range, one-minute candidate pool gets coordination lanes");
    for (const { ind } of coordIds) {
      assert.equal(laneOf(ind).tf, 1);
      assert.deepEqual(parseSignalCoordinationId(ind)?.sourceNames, CTS_NAMES);
      assert.equal(parseSignalCoordinationId(ind)?.inputMask, 1);
    }
  });

  it("explicit enablement yields separate source/range/lane and Normal/Trailing/Trailing-only identities", () => {
    const settings = signalSettings({
      enabled: true,
      sourcesMode: "allow",
      sources: Object.fromEntries(NAMES.map((n) => [n, true])),
      lanes: [5, 15],
      coordination: { ...DEFAULT_SIGNALS.coordination, enabled: false },
    });
    const combos = signalCombos(settings, [5, 15]);
    assert.equal(combos.length, 16);
    assert.equal(new Set(combos.map((c) => c.ind)).size, 16);
    const protects = signalProtects(settings);
    for (const type of ["normal", "trailing", "trailing-only"]) {
      const p = protects.find((p) =>
        type === "normal"
          ? p.trail === 0
          : type === "trailing-only"
            ? p.trailOnly
            : p.trail > 0 && !p.trailOnly,
      )!;
      assert.ok(p);
    }
    assert.ok(combos.every((c) => NAMES.includes(signalSourceOf(c.ind))));
  });

  it("real workers and serialized tapes preserve exact source/range/type identities and return samples", async () => {
    const bars = [
      barsFromCandles("R-USDT", 15, syntheticCandles("research-worker", 15, 1800, at, 4)),
    ];
    const pairs = NAMES.flatMap((name) =>
      ["short", "medium"].map(
        (range) => `follow|${signalId(name, range as "short" | "medium")}@m15`,
      ),
    );
    const all = signalProtects(signalSettings({}));
    const protects = [
      all.find((p) => !p.trail)!,
      all.find((p) => p.trail > 0 && !p.trailOnly)!,
      all.find((p) => p.trailOnly)!,
    ];
    const local = buildTapes(makeUniverse(bars), protects, 0.002, undefined, new Set(pairs), null);
    assert.equal(local.length, 24);
    assert.equal(new Set(local.map((t) => t.id)).size, 24);
    assert.ok(
      local.some((t) => t.n > 0),
      "fixture must exercise actual settled samples",
    );
    try {
      const remote = (
        await runOnWorkers<{ tapes: ConfigTape[] }>(
          pairs.map((pair) => ({
            type: "tapes",
            bars,
            pairs: [pair],
            protects,
            cost: 0.002,
            dcaOpt: null,
            tactics: null,
          })),
          2,
        )
      ).flatMap((r) => r.tapes);
      for (const actual of [remote, unpackTapes(packTapes(remote))]) {
        assert.deepEqual(
          actual.map((t) => t.id),
          local.map((t) => t.id),
        );
        actual.forEach((t, i) => {
          assert.deepEqual(t.protect, local[i].protect);
          assert.deepEqual([...t.r], [...local[i].r]);
          assert.deepEqual([...t.entryT], [...local[i].entryT]);
          assert.deepEqual([...t.exitT], [...local[i].exitT]);
          assert.equal(parseConfigId(t.id)?.ind, t.ind);
        });
      }
    } finally {
      await closePool();
    }
  });

  it("CTS sibling Signals build real Normal, Trailing, and trailing-only tapes on the worker path", async () => {
    const bars = [barsFromCandles("R-USDT", 1, syntheticCandles("cts-worker", 1, 1800, at, 4))];
    const pairs = CTS_NAMES.map((name) => `follow|${signalId(name, "short")}@m1`);
    const protects = [
      { tp: 0.003, sl: 0.003, trail: 0, hold: 15 },
      { tp: 0.004, sl: 0.004, trail: 0.002, hold: 15 },
      { tp: 0, sl: 0.004, trail: 0.002, hold: 15, trailOnly: true },
    ];
    const local = buildTapes(makeUniverse(bars), protects, 0.0015, undefined, new Set(pairs), null);
    assert.equal(local.length, CTS_NAMES.length * protects.length);
    assert.ok(local.some((t) => t.n > 0), "candidate profiles create settled native-engine tape rows");
    try {
      const remote = (await runOnWorkers<{ tapes: ConfigTape[] }>(pairs.map((pair) => ({
        type: "tapes", bars, pairs: [pair], protects, cost: 0.0015, dcaOpt: null, tactics: null,
      })), 2)).flatMap((r) => r.tapes);
      for (const actual of [remote, unpackTapes(packTapes(remote))]) {
        assert.deepEqual(actual.map((t) => t.id), local.map((t) => t.id));
        actual.forEach((t, i) => {
          assert.deepEqual([...t.r], [...local[i].r]);
          assert.deepEqual([...t.entryT], [...local[i].entryT]);
          assert.deepEqual([...t.exitT], [...local[i].exitT]);
        });
      }
    } finally {
      await closePool();
    }
  });
});
