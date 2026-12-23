import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { runInNewContext } from "node:vm";
import { DEFAULT_GATES, DEFAULT_SETTINGS } from "../src/core/config.ts";
import { statsOf } from "../src/core/metrics/stats.ts";
import { rangeCellPass, configId } from "../src/core/pipeline/pipeline.ts";
import { ALL_RANGE_TAGS, basePass } from "../src/core/server/runtime.server.ts";
import { readSessionDump, writeSessionDump } from "./lib/session-dump.mjs";
import { createMinuteBookCache } from "./lib/session-minute-book.mjs";
import { sessionUnitNotional } from "./lib/session-owned-returns.mjs";
import {
  SESSION_QUALIFICATION,
  recordSessionMinimum,
  sessionBaseTags,
  sessionOwnRangePassed,
  sessionQualificationEvidence,
  sessionBasePairRows,
  sessionReturnEvidence,
} from "./lib/session-qualification.mjs";

const H = 3_600_000;
const M = 60_000;
const script = new URL("./core-session.mjs", import.meta.url).pathname;

describe("session heap for the full indication grid", () => {
  it("re-execs with a larger heap when Node's default ceiling would abort a wide session", () => {
    const source = readFileSync(script, "utf8");
    assert.match(source, /raising heap from/);
    assert.match(source, /--max-old-space-size=\$\{heapMb\}/);
    assert.match(source, /limitMb < 4096/);
    assert.match(source, /--expose-gc/);
    assert.match(source, /hostMb - 4096/);
    assert.match(source, /writeRecordedFeed/);
    assert.match(source, /refusing a reduced indication set/);
  });
});

describe("session replay universe (regression: 60-symbol run never left backfill)", () => {
  it("ranks the replayed window's tickers once, in every feed mode that reads the exchange", () => {
    const source = readFileSync(script, "utf8");
    assert.match(source, /frozenTickers\(store, bx\.fetchTickers\)/);
    assert.doesNotMatch(source, /:\s*bx\.fetchTickers;/, "no mode may re-rank live tickers on each retry");
  });
});

describe("session engine-error patience (regression: aborted at 51/60 while still loading)", () => {
  it("aborts on an engine error only when it will not retry or made no progress for 10 minutes", () => {
    const source = readFileSync(script, "utf8");
    assert.match(source, /Date\.now\(\) - errSeen\.since > 600_000/);
    assert.doesNotMatch(source, /Date\.now\(\) - t0 > 600_000/, "the run's age must not decide an engine error");
    assert.match(source, /rt\.candles\.size !== errSeen\.size/, "a newly loaded symbol is progress");
  });
});

describe("session CLI settings precedence", () => {
  it("applies --focus all after a frozen --settings focus", () => {
    const source = readFileSync(script, "utf8");
    const settingsPatch = source.indexOf('const settingsExtra = JSON.parse(arg("settings", "{}"));');
    const focusOverride = source.indexOf('if (arg("focus") === "all") rt.updateSettings({ focus: [] });');
    assert.ok(settingsPatch >= 0 && focusOverride > settingsPatch, "explicit all-focus override must win over the settings snapshot");
    assert.match(source, /rt\.updateSettings\(\{\}, studyWithRequestedWindow\(wfExtra, preH, runH\)\)/,
      "the requested replay interval must override stale preH/simH values from the desk");
  });
});

describe("immutable minute book lookup cache", () => {
  it("caches each order and each minute-symbol including zero and missing prices", () => {
    const a = { cfg: "a", sym: "A", side: 1, vol: 0 }, b = { cfg: "b", sym: "B", side: -1 };
    let keys = 0, units = 0;
    const calls = [];
    const cache = createMinuteBookCache([a, b, a], {
      keyOf: (x) => { keys++; return x.cfg; },
      unitOf: (x, key) => { units++; assert.equal(key, x.cfg); return x === a ? 0 : NaN; },
      priceOf: (sym, t) => { calls.push([sym, t]); return sym === "A" ? 0 : sym === "B" ? null : undefined; },
    });
    assert.equal(keys, 2); assert.equal(units, 2);
    assert.deepEqual(cache.order(a), { key: "a", unit: 0, volume: 0, positionKey: "A|1" });
    assert.ok(Number.isNaN(cache.order(b).unit)); assert.equal(cache.order(b).volume, 1);
    assert.equal(cache.order(b).positionKey, "B|-1"); assert.ok(Object.isFrozen(cache.order(a)));
    for (let i = 0; i < 3; i++) {
      assert.equal(cache.price("A", M), 0); assert.equal(cache.price("B", M), null); assert.equal(cache.price("C", M), undefined);
    }
    assert.deepEqual(calls, [["A", M], ["B", M], ["C", M]]);
    cache.price("A", 2 * M); cache.price("A", M);
    assert.equal(calls.length, 5, "a changed minute, including moving backward, invalidates prior prices");
    assert.throws(() => cache.order({}), /not prepared/);
  });

  it("keeps the production minute loop's order, volume, missing-price and unknown-allocation arithmetic", () => {
    const source = readFileSync(script, "utf8"), begin = source.indexOf("// minute-by-minute equity:");
    const from = source.indexOf("    let mtm = 0;", begin), to = source.indexOf("    const eq = balance0 + realized + mtm;", from);
    assert.ok(begin > 0 && from > begin && to > from);
    const body = source.slice(from, to);
    const evaluate = runInNewContext(`(function(open,t,cost,leverage,minuteBook){let mtmMissing=0;${body};return {mtm,margin,posKeys:[...posKeys],oaeN,oaeMtm,oaePos:[...oaePos],mtmMissing};})`);
    const orders = [
      { cfg: "long", sym: "A", side: 1, entry: 100, vol: 3 },
      { cfg: "short", sym: "A", side: -1, entry: 100, openAtEnd: true },
      { cfg: "fraction", sym: "B", side: -1, entry: 50, vol: .2, openAtEnd: true },
      { cfg: "zero", sym: "Z", side: 1, entry: 1 },
      { cfg: "missing-zero", sym: "MISSING", side: 1, entry: 1 },
      { cfg: "missing", sym: "MISSING", side: -1, entry: 1, openAtEnd: true },
    ];
    const allocations = new Map([["long", 2], ["short", 1], ["fraction", 5], ["zero", 0], ["missing-zero", 0], ["missing", 2]]);
    const price = (sym) => ({ A: 110, B: 45, Z: 0 })[sym] ?? null;
    const direct = { order: (x) => ({ unit: sessionUnitNotional(x, allocations, (o) => o.cfg), volume: x.vol ?? 1, positionKey: `${x.sym}|${x.side}` }), price };
    let priceCalls = 0;
    const cached = createMinuteBookCache(orders, { keyOf: (x) => x.cfg,
      unitOf: (x, key) => sessionUnitNotional(x, allocations, () => key),
      priceOf: (sym, t) => { priceCalls++; return price(sym, t); } });
    const run = (cache) => evaluate(orders, M, .0015, 10, cache);
    const expected = run(direct), got = run(cached);
    assert.deepEqual(got, expected);
    assert.equal(got.mtmMissing, 2, "known-zero orders still retain their missing-mark counter");
    assert.equal(got.oaeN, 3); assert.deepEqual([...got.posKeys], ["A|1", "A|-1", "B|-1", "Z|1", "MISSING|1", "MISSING|-1"]);
    assert.equal(priceCalls, 4, "two same-symbol directions reuse the identical last-closed price");
    const unknown = { cfg: "unknown", sym: "A", side: 1, entry: 100 };
    const bad = createMinuteBookCache([unknown], { keyOf: (x) => x.cfg,
      unitOf: (x, key) => sessionUnitNotional(x, allocations, () => key), priceOf: price });
    const missing = evaluate([unknown], M, .0015, 10, bad);
    assert.ok(Number.isNaN(missing.mtm)); assert.ok(Number.isNaN(missing.margin));
  });

  it("keeps secondary capped and uncapped minute passes independent with the legacy multiplication order", () => {
    const source = readFileSync(script, "utf8"), begin = source.indexOf("function equityPass(");
    const from = source.indexOf("    let mtm = 0;", begin), to = source.indexOf("    const eq = balance0 + rl + mtm;", from);
    assert.ok(begin > 0 && from > begin && to > from);
    const evaluate = runInNewContext(`(function(op,t,cost,leverage,minuteBook){${source.slice(from, to)};return {mtm,margin};})`);
    const orders = [{ cfg: "L", sym: "A", side: 1, entry: 100, vol: .2 },
      { cfg: "S", sym: "A", side: -1, entry: 100, vol: 3 },
      { cfg: "Z", sym: "MISSING", side: 1, entry: 1 },
      { cfg: "M", sym: "MISSING", side: -1, entry: 1 }];
    const price = (sym) => sym === "A" ? 110 : null;
    const legacy = (units) => {
      let mtm = 0, margin = 0;
      for (const x of orders) {
        const p = price(x.sym), v = units.get(x.cfg) * (x.vol ?? 1);
        if (p !== null) mtm += ((x.side * (p - x.entry)) / x.entry - .0015) * v;
        margin += v / 10;
      }
      return { mtm, margin };
    };
    const capped = new Map([["L", 2], ["S", .25], ["Z", 0], ["M", .5]]);
    const uncapped = new Map([["L", 5], ["S", 3], ["Z", 0], ["M", 7]]);
    const results = [];
    for (const allocations of [capped, uncapped]) {
      let snapshots = 0, marks = 0;
      const cache = createMinuteBookCache(orders, { keyOf: (x) => x.cfg,
        unitOf: (x) => { snapshots++; return allocations.get(x.cfg); },
        priceOf: (sym) => { marks++; return price(sym); } });
      for (const t of [M, M, 2 * M]) {
        const got = evaluate(orders, t, .0015, 10, cache);
        assert.deepEqual({ ...got }, legacy(allocations));
        results.push(got.mtm);
      }
      assert.equal(snapshots, orders.length); assert.equal(marks, 4);
    }
    assert.notEqual(results[0], results[3], "uncapped must not reuse the capped unit snapshot");
    const missing = createMinuteBookCache([orders[3]], { keyOf: (x) => x.cfg, unitOf: () => NaN, priceOf: price });
    const unknown = evaluate([orders[3]], M, .0015, 10, missing);
    assert.equal(unknown.mtm, 0, "a missing price still takes the legacy null branch");
    assert.ok(Number.isNaN(unknown.margin), "unknown allocation cannot become a zero margin");
  });
});

function sidecarReplayRaw() {
  const cfgs = ["combo|ema-9-21@m1|win", "combo|ema-9-21@m1|loss"];
  const trades = [
    { cfg: cfgs[0], sym: "TEST-USDT", side: 1, entryT: H + M, exitT: H + 2 * M, entry: 100, exit: 150, r: 0.5, reason: "tp", vol: 1, mult: 1, kind: "normal" },
    { cfg: cfgs[1], sym: "TEST-USDT", side: -1, entryT: H + 3 * M, exitT: H + 4 * M, entry: 150, exit: 180, r: -0.2, reason: "sl", vol: 1, mult: 1, kind: "normal" },
  ];
  return {
    at: "2026-10-14T00:00:00.000Z", symbols: ["TEST-USDT"],
    settings: {
      preH: 1, runH: 1, tactics: "off", signals: false, toggles: {}, block: {},
      wf: { longH: 1 }, gates: { minPf: 1.1 }, lanes: [1], cost: 0, focus: 0, disabledKinds: [], ranges: {},
      live: { maxPositionX: 0.75, maxExposureX: 7 },
      book: { balance: 100, notional: 5, sizing: { mode: "equityPct", pct: 0.25 }, leverage: 10 },
    },
    window: { startT: H, endT: 2 * H }, trades,
    closes: { "TEST-USDT": Array.from({ length: 60 }, (_, i) => [H + i * M, i < 1 ? 100 : i < 3 ? 150 : 180]) },
    openEnd: [], engine: { basePassed: 0, baseEvaluated: 0, mainPairs: 0, tapes: 2, real: 0, computeMs: 0 },
    tapeTrades: trades.map((x) => ({ id: x.cfg, trades: [
      ...Array.from({ length: 30 }, (_, i) => ["TEST-USDT", x.side, i * M, i * M + M / 2, (i % 3 - 1) / 1000]),
      [x.sym, x.side, x.entryT, x.exitT, x.r],
    ] })),
    validation: [
      { t: H, real: cfgs, checks: Array.from({ length: 32 }, (_, i) => [cfgs[i % 2], 1, 25 + i, 1.2, 0.2, 0.1]) },
      { t: H + 30 * M, real: [], checks: [] },
    ],
  };
}
function sidecarReplayCli(file, out, dump, { chunkAllocations = false } = {}) {
  const result = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", script,
    "--replay", file, "--caps", "off", "--out", join(out, "report"),
    ...(dump ? ["--dump", dump] : []),
    ...(chunkAllocations ? ["--chunk-allocations"] : []),
    "--html", join(out, "html"), "--signal-progress", "--quiet", "true"], {
    encoding: "utf8", timeout: 15_000, env: { ...process.env, CTS_CORE_VARIANTS: "0" },
  });
  return {
    result,
    report: () => JSON.parse(readFileSync(join(out, "report.json"), "utf8")),
    data: () => JSON.parse(readFileSync(join(out, "html/data.json"), "utf8")),
    html: () => readFileSync(join(out, "html/index.html"), "utf8"),
  };
}
function sidecarUnitRowsSha(tapes) {
  const hash = createHash("sha256");
  for (const [configIndex, tape] of tapes.entries()) {
    hash.update(JSON.stringify([configIndex, tape.id]) + "\n");
    for (const [rowIndex, row] of tape.trades.entries()) hash.update(JSON.stringify([configIndex, rowIndex, row]) + "\n");
  }
  return hash.digest("hex");
}

describe("session CLI sidecar replay preserves complete evidence", () => {
  it("matches legacy report data and unit-row SHA while retaining all physical validation history", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "cts-sidecar-replay-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const raw = sidecarReplayRaw();
    raw.engine.signalSteps = [{ t: H, keys: [raw.trades[0].cfg, raw.trades[1].cfg] }, { t: H + M, keys: [] }];
    raw.signalProgress = { version: 3, definitions: { configured: 'Complete own Signal catalog' },
      configs: [{ id: 'same-币', r: -1e-12 }, { id: 'same-币', r: 0.01 }],
      requestedConfigs: [{ requestedId: 'raw-a', effectiveId: 'same-币' }, { requestedId: 'raw-b', effectiveId: 'same-币' }] };
    const legacy = join(dir, "legacy.json"), chunked = join(dir, "chunked.json");
    writeFileSync(legacy, JSON.stringify(raw));
    await writeSessionDump(chunked, raw, { maxChunkBytes: 256 });
    const physical = JSON.parse(readFileSync(chunked, "utf8"));
    assert.deepEqual(physical.tapeTrades, []);
    assert.deepEqual(physical.validation, []);
    assert.deepEqual(physical.signalProgress.configs, []);
    assert.equal(physical.signalProgressSidecars.configs.items, 2);
    assert.equal(physical.validationSidecar.steps, 2);
    assert.equal(physical.validationSidecar.rows, 32);
    assert.ok(physical.validationSidecar.chunks.length > 2);
    const restored = await readSessionDump(chunked);
    assert.deepEqual(restored, raw);
    assert.equal(sidecarUnitRowsSha(restored.tapeTrades), sidecarUnitRowsSha(raw.tapeTrades));
    const plain = sidecarReplayCli(legacy, join(dir, "plain"));
    const rewritten = join(dir, "rewritten.json");
    const split = sidecarReplayCli(chunked, join(dir, "split"), rewritten);
    assert.equal(plain.result.status, 0, plain.result.stderr || plain.result.stdout);
    assert.equal(split.result.status, 0, split.result.stderr || split.result.stdout);
    assert.deepEqual(split.report(), plain.report());
    assert.deepEqual(split.data(), plain.data());
    const exactData = split.data();
    assert.equal(exactData.sizedOrders.length, 2, "data.json keeps every exact settled allocation row");
    assert.equal(exactData.sizedOpenOrders.length, 0);
    assert.deepEqual(exactData.sizedOrders.map((row) => [row.closeIndex, row.unitR]), [[0, 0.5], [1, -0.2]]);
    const payload = split.html().match(/\bconst DATA = ([^\n]+);\n/);
    assert.ok(payload, "the standalone HTML includes its browser summary payload");
    const browserData = JSON.parse(payload[1]);
    assert.equal(Object.hasOwn(browserData, "sizedOrders"), false);
    assert.equal(Object.hasOwn(browserData, "sizedOpenOrders"), false);
    assert.deepEqual(browserData.allocationEvidence, { file: "data.json", settledRows: 2, openRows: 0 });
    assert.deepEqual(browserData.hours, exactData.hours, "hourly results are unchanged by allocation projection");
    assert.deepEqual(browserData.total, exactData.total);
    assert.equal(Object.hasOwn(browserData.engine, "signalSteps"), false);
    assert.deepEqual(browserData.selectionEvidence, { file: "data.json", steps: 2, keys: 2 });
    assert.deepEqual(exactData.engine.signalSteps, raw.engine.signalSteps);
    assert.equal(summaryOf(split.html()), summaryOf(plain.html()));
    assert.equal(split.data().checksOk, true);
    assert.ok(split.data().checks.find((x) => x.name === "stages consistent: every executed order is its config's tape trade")?.ok);
    assert.deepEqual(await readSessionDump(chunked), raw, "reporting must not drop or rewrite validation evidence");
    assert.deepEqual(await readSessionDump(rewritten), raw, "CLI re-dump preserves every tape, validation check, and executed slice");
    const rewrittenHeader = JSON.parse(readFileSync(rewritten, "utf8"));
    assert.equal(rewrittenHeader.validationSidecar.rows, 32);
    assert.equal(rewrittenHeader.arraySidecars.trades.items, 2);
    assert.equal(rewrittenHeader.signalProgressSidecars.configs.items, 2);
    assert.equal(rewrittenHeader.signalProgressSidecars.requestedConfigs.items, 2);

    const allocationDir = join(dir, "allocation-chunks");
    const allocationRun = sidecarReplayCli(chunked, allocationDir, undefined, { chunkAllocations: true });
    assert.equal(allocationRun.result.status, 0, allocationRun.result.stderr || allocationRun.result.stdout);
    const allocationFile = join(allocationDir, "html/data.json"), allocationHeader = allocationRun.data();
    assert.deepEqual(allocationHeader.engine.signalSteps, []);
    assert.ok(allocationHeader.signalStepsSidecar);
    assert.deepEqual(await readSessionDump(join(allocationDir, "report.json")), plain.report());
    assert.deepEqual(allocationHeader.sizedOrders, []);
    assert.deepEqual(allocationHeader.sizedOpenOrders, []);
    assert.equal(allocationHeader.arraySidecars.sizedOrders.items, 2);
    assert.equal(allocationHeader.arraySidecars.sizedOpenOrders.items, 0);
    assert.deepEqual(await readSessionDump(allocationFile), exactData, "optional allocation chunking preserves every exact legacy data field and row");
    const allocationPayload = JSON.parse(allocationRun.html().match(/\bconst DATA = ([^\n]+);\n/)[1]);
    assert.deepEqual(allocationPayload, browserData, "chunking storage cannot change the browser counts or hourly summary");
    assert.equal(summaryOf(allocationRun.html()), summaryOf(split.html()));

    const renderedDir = join(dir, "rendered-allocation-chunks");
    const rendered = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", script,
      "--render", allocationFile, "--html", renderedDir, "--quiet", "true"], {
      encoding: "utf8", timeout: 15_000, env: { ...process.env, CTS_CORE_VARIANTS: "0" },
    });
    assert.equal(rendered.status, 0, rendered.stderr || rendered.stdout);
    const renderedHtml = readFileSync(join(renderedDir, "index.html"), "utf8");
    const renderedPayload = JSON.parse(renderedHtml.match(/\bconst DATA = ([^\n]+);\n/)[1]);
    assert.deepEqual(renderedPayload, browserData, "--render hydrates allocation sidecars before building the same HTML summary");
    assert.equal(summaryOf(renderedHtml), summaryOf(split.html()));
  });

  it("fails replay when a tape chunk is corrupted instead of skipping stage evidence", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "cts-sidecar-corrupt-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, "raw.json");
    const raw = sidecarReplayRaw();
    raw.tapeTrades.push({ id: "unused-config-after-all-executed-tapes", trades: [["TEST-USDT", 1, 0, M, 0.001]] });
    await writeSessionDump(file, raw, { maxChunkBytes: 256 });
    const physical = JSON.parse(readFileSync(file, "utf8"));
    const chunk = join(dir, physical.tapeTradesSidecar.chunks.at(-1).path);
    writeFileSync(chunk, readFileSync(chunk, "utf8") + "\n");
    const replayed = sidecarReplayCli(file, join(dir, "report"));
    assert.notEqual(replayed.result.status, 0);
    assert.match(replayed.result.stderr + replayed.result.stdout, /sidecar|chunk|checksum|sha256|byte size/i);
  });

  it("still fails the stage check when valid sidecar data disagrees with an executed unit return", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "cts-sidecar-mismatch-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, "raw.json"), raw = sidecarReplayRaw();
    raw.tapeTrades[0].trades.at(-1)[4] = 0.125;
    await writeSessionDump(file, raw, { maxChunkBytes: 256 });
    const replayed = sidecarReplayCli(file, join(dir, "report"));
    assert.equal(replayed.result.status, 1, replayed.result.stderr || replayed.result.stdout);
    const check = replayed.data().checks.find((x) => x.name === "stages consistent: every executed order is its config's tape trade");
    assert.equal(check?.ok, false);
    assert.equal(check.actual, 1);
    assert.equal(replayed.data().checksOk, false);
  });
});

describe("session CLI background comparison policy", () => {
  it("defaults off before runtime startup and preserves explicit diagnostic opt-in", () => {
    for (const requested of [undefined, "0", "1"]) {
      const env = { ...process.env };
      if (requested === undefined) delete env.CTS_CORE_COMPARE;
      else env.CTS_CORE_COMPARE = requested;
      const result = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "--eval",
        `process.argv=[process.execPath,${JSON.stringify(script)},"--help"];process.once("exit",()=>process.stdout.write("\\nSESSION_COMPARE="+process.env.CTS_CORE_COMPARE+"\\n"));await import(${JSON.stringify(new URL("./core-session.mjs", import.meta.url).href)});`],
      { env, encoding: "utf8", timeout: 10_000 });
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /Usage: node/);
      assert.ok(result.stdout.includes(`SESSION_COMPARE=${requested ?? "0"}\n`));
    }
  });
});
function replay({ signalExitSets = false, postGateRejected, exitOrders = false, endpointOccupancy = false, caps = false, weighted = false, invalidReturn = false, qualification, thresholds, thresholdRange = "Short", variants, presets, exhaustedCap = false, zeroOnlyType = false, allocationOnly = false, noBase = false, legacyRangeRows = false, baseNoLoss = false, signalCoverage = false, exitCoverage = false, signalHistory = false, liveValidation, selectionPhases = false, marketData, positionWindows, lowRange = false, processedStageEvidence } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "cts-session-report-"));
  try {
    const raw = {
      at: "2026-10-14T00:00:00.000Z", symbols: ["TEST-USDT"],
      settings: {
        preH: 1, runH: 1, tactics: "off", signals: false, toggles: {}, block: {},
        wf: { longH: 1 }, gates: { minPf: 1.1 }, lanes: [1], cost: 0, focus: 0, disabledKinds: [], ranges: {},
        live: { maxPositionX: 0.75, maxExposureX: 7 },
        book: { balance: 100, notional: 5, sizing: { mode: "equityPct", pct: 0.25 }, leverage: 10 },
      },
      window: { startT: H, endT: 2 * H },
      trades: [
        { cfg: "combo|ema-9-21@m1|win", sym: "TEST-USDT", side: 1, entryT: H + M, exitT: H + 2 * M, entry: 100, exit: 150, r: 0.5, reason: "tp", vol: 1, mult: 1, kind: "normal" },
        { cfg: "combo|ema-9-21@m1|loss", sym: "TEST-USDT", side: 1, entryT: H + 3 * M, exitT: H + 4 * M, entry: 150, exit: 120, r: -0.2, reason: "sl", vol: 1, mult: 1, kind: "normal" },
      ],
      closes: { "TEST-USDT": Array.from({ length: 60 }, (_, i) => [H + i * M, i < 1 ? 100 : i < 3 ? 150 : 120]) },
      openEnd: [], engine: { basePassed: 0, baseEvaluated: 0, mainPairs: 0, tapes: 0, real: 0, computeMs: 0 },
    };
    if (processedStageEvidence) {
      raw.settings.wfPatch = { processedStages: { validationN: 12, realN: 12 } };
      if (processedStageEvidence !== "missing") raw.processedStageProgress = processedStageEvidence;
    }
    if (exitOrders) {
      const protect = { tp: .01, sl: .02, trail: 0, hold: 60, exitType: "historic", exitSide: 1, exitSet: 0 };
      raw.trades = raw.trades.map((x, i) => ({ ...x, kind: "exit", cfg: configId("follow", i ? "sig-ema-cross-s@m1" : "ema-9-21@m1", protect) }));
      raw.tapeAgg = { heat: [{ range: "Wide", kind: "exit", tp: 1, slx: 2, trx: 0,
        all: { cfgs: 1, pos: 1, n: 1, w: 1, gp: .5, gl: 0 },
        passed: { cfgs: 1, pos: 1, n: 1, w: 1, gp: .5, gl: 0 } }] };

    }
    if (exitOrders === "missing") raw.tapeAgg.heat = [];
    if (weighted) {
      // The engine stores execution r already multiplied by Block/coordination volume.
      raw.trades[0] = { ...raw.trades[0], r: 1, mult: 2, vol: 2 };
      raw.trades[1].mult = 1;
      raw.settings.book.sizing = { mode: "fixed" };
      raw.executionReturns = { version: 1, encoding: "tape-return-times-execution-mult" };
    }
    if (invalidReturn) raw.trades[0].mult = 0;
    if (exhaustedCap) {
      raw.settings.book = { balance: 1, notional: 0.1, sizing: { mode: "fixed" }, leverage: 10 };
      raw.settings.live = { maxPositionX: 0.3, maxExposureX: 0 };
      raw.trades = [
        { cfg: "follow|ema-9-21@m1|a", sym: "TEST-USDT", side: 1, entryT: H + M, exitT: H + 10 * M, entry: 100, exit: 100, r: 0, vol: 1, mult: 1, kind: "normal" },
        { cfg: "follow|ema-9-21@m1|b", sym: "TEST-USDT", side: 1, entryT: H + M, exitT: H + 20 * M, entry: 100, exit: 100, r: 0, vol: 2, mult: 2, kind: "normal" },
        { cfg: "follow|ema-9-21@m1|ghost", sym: "TEST-USDT", side: 1, entryT: H + 2 * M, exitT: H + 15 * M, entry: 100, exit: 110, r: 0.1, vol: 1, mult: 1, kind: "normal" },
      ];
      raw.closes = { "TEST-USDT": Array.from({ length: 60 }, (_, i) => [H + i * M, 100]) };
      if (zeroOnlyType) raw.trades[2].kind = "exit";
    }
    if (endpointOccupancy) {
      raw.settings.book = { balance: 1, notional: 0.1, sizing: { mode: "fixed" }, leverage: 10 };
      raw.settings.live = { maxPositionX: 0.2, maxExposureX: 0 };
      raw.trades = [];
      raw.openEnd = [
        { cfg: "follow|sig-ema-cross-s@m1|first", sym:"TEST-USDT", side:1, entryT:H+M, entry:100, vol:1, mult:1, kind:"normal" },
        { cfg: "follow|sig-ema-cross-s@m1|second", sym:"TEST-USDT", side:1, entryT:H+2*M, entry:100, vol:1, mult:1, kind:"normal" },
        { cfg: "follow|sig-ema-cross-s@m1|zero", sym:"TEST-USDT", side:1, entryT:H+3*M, entry:100, vol:1, mult:1, kind:"trailing" },
        { cfg: "follow|sig-ema-cross-s@m1|endpoint", sym:"TEST-USDT", side:-1, entryT:2*H, entry:100, vol:1, mult:1, kind:"trailing-only" },
      ];
      raw.closes = { "TEST-USDT": Array.from({ length:60 }, (_,i)=>[H+i*M,100]) };
    }
    if (marketData) {
      raw.settings.marketDataSource = marketData.source;
      raw.settings.marketDataDetails = marketData.details;
    }
    if (signalHistory) {
      raw.settings.signals = true;
      raw.settings.preH = 1;
      raw.settings.effectiveWf = { preH: 1, signalLongH: 336 };
      raw.settings.provenance = { indicatorStartT: 0, evaluationFromT: 0, tradeStartT: H };
    }
    if (selectionPhases) {
      raw.engine.real = 9;
      raw.engine.realEngine = 8;
      raw.engine.realSignal = 1;
      raw.engine.realPhase = "paper-current-after-compute";
      raw.engine.realFirstStep = { t: H, ids: ["first-a", "first-b"], configs: 2, engineConfigs: 2, signalConfigs: 0 };
      raw.engine.paperSelectionAfterCompute = { t: 2 * H, ids: ["current-a"], configs: 1, engineConfigs: 1,
        signalConfigs: 0, phase: "paper-current-after-compute", capturedAt: "2026-10-14T00:00:00.000Z", compute: 1, complete: true };
      raw.engine.configEvalPhase = { phase: "run-start", t: H, evaluated: 3, passed: 2 };
      raw.tapeAgg = { evalStats: { configs: 3, evaluated: 3, passed: 2, signalTapes: 0, signalActive: 0 }, evalRule: { preH: 336 } };
    }
    if (lowRange) {
      raw.settings.ranges = { ...raw.settings.ranges, lowRange: true };
      raw.engine.baseByRange = [...(raw.engine.baseByRange ?? []), { tag: "lr", range: "Low-Range", enabled: true, evaluated: 1, passed: 0, ownCells: 1, minPf: 1.08 }];
    }
    if (positionWindows) raw.tapeAgg = { ...raw.tapeAgg, evalRule: {
      ...raw.tapeAgg?.evalRule, windowBasis: "positions", positionWindows,
      legacyWindowControlsInactive: true,
    } };
    if (qualification) raw.qualification = qualification;
    if (liveValidation) raw.engine.liveValidation = liveValidation;
    if (variants) raw.variants = variants;
    if (presets) raw.presets = presets;
    if (thresholds) {
      const tag = thresholdRange === "Micro" ? "mc" : "sh";
      if (thresholdRange === "Micro") raw.settings.gates = { minPf: 1.05, rangeMinPf: { micro: 1.05, short: 1.1 } };
      raw.engine.baseByRange = [{ tag, range: thresholdRange, enabled: true, passed: 2, evaluated: 3, pfPassedPooled: 1.2 }];
      raw.tapeAgg = { evalAfterBase: { [`${thresholdRange}|normal`]: thresholds } };
    }
    if (baseNoLoss) {
      raw.settings.ranges.micro = true;
      raw.settings.replaySelectionHours = 1;
      raw.settings.replayMinGreen = 1;
      raw.settings.live = { ...raw.settings.live, liveLastN: 25, liveGroupLastN: 0, replaySinceT: H };
      raw.trades = [
        { cfg: "follow|break-mc-rel-don8-5-dd24-balanced@m5|tp0.7|sl2.5|tr0.75|h1|mc", sym: "TEST-USDT", side: 1, entryT: H + M, exitT: H + 2 * M, entry: 100, exit: 102, r: 0.02, reason: "tp", vol: 1, mult: 1, kind: "normal" },
      ];
      raw.engine.baseEvaluated = 3;
      raw.engine.basePassed = 1;
      raw.engine.baseByRange = [
        { tag: "mc", range: "Micro", enabled: true, evaluated: 3, passed: 1, pfPassedPooled: null, pfPassedMedian: 4, passedGp: 0.02, passedGl: 0, ownCells: 1 },
      ];
      raw.tapeAgg = {
        evalStats: { signalUnitsRun: 0 },
        evalAfterBase: { "Micro|normal": { configs: 2, passed: 1, okGp: 0.02, okGl: 0, minPf: 1.1, minPfMax: 1.1 } },
      };
      const empty = { n: 0, w: 0, gp: 0, gl: 0 };
      raw.funnel = {
        nH: 1,
        pool: [{ n: 1, w: 1, gp: 0.02, gl: 0 }],
        poolNormal: [{ n: 1, w: 1, gp: 0.02, gl: 0 }],
        poolTrailing: [empty],
        poolTrailingOnly: [empty],
        seated: [{ n: 1, w: 1, gp: 0.02, gl: 0 }],
        counts: { basePairs: 3, basePassed: 1, poolConfigs: 2, seatedConfigs: 1, causalBase: true },
      };
    }
    if (noBase) {
      raw.trades = [];
      raw.openEnd = [];
      raw.settings.signals = signalCoverage ? { enabled: true, trailingOnly: { enabled: false } } : false;
      raw.settings.toggles = { normal: true, block: false, trailing: true, dca: true, dcaActive: false, axis: false };
      const engineTape = { configs: 1, activeConfigs: 1, closes: 0 };
      const signalTape = { configs: 1, activeConfigs: 1, closes: 0 };
      raw.engine.coverage = {
        expectedCombos: signalCoverage ? 2 : 1, evaluated: signalCoverage ? 2 : 1,
        kindsAll: signalCoverage ? ["break", "signal"] : ["break"],
        byKind: signalCoverage
          ? { break: { evaluated: 1, passed: 0 }, signal: { evaluated: 1, passed: 0 } }
          : { break: { evaluated: 1, passed: 0 } },
        toggles: raw.settings.toggles, ranges: { mc: true },
        sets: signalCoverage ? [{ ind: "break-x", tag: "wide", kind: "normal", lanes: 1, grid: 1, built: 1, kept: 1, few: 0, skip: {} }] : [],
        noSets: [],
        tapes: signalCoverage ? { "normal|wide": { configs: 2, activeConfigs: 2, closes: 0 } } : {},
        ...(signalCoverage ? { engineTapes: { "normal|wide": engineTape }, signalTapes: { "normal|wide": signalTape }, signalCombos: 1 } : {}),
      };
      if (postGateRejected !== undefined) {
        raw.engine.coverage.sets[0] = { ...raw.engine.coverage.sets[0], grid: 3, built: 3, kept: 3, postGateRejected };
      }
      if (signalExitSets) {
        raw.engine.coverage.sets.push({ ind: "sig-test@m1", tag: "wide", kind: "exit", lanes: 1, grid: 2, built: 2, kept: 2, few: 0, skip: {} });
        raw.engine.coverage.signalTapes["exit|wide"] = { configs: 2, activeConfigs: 2, closes: 0 };
        raw.engine.coverage.tapes["exit|wide"] = { configs: 2, activeConfigs: 2, closes: 0 };
        raw.engine.coverage.ranges.wide = true;
      }
      raw.engine.baseEvaluated = 1;
      raw.engine.basePassed = 0;
      raw.engine.baseBuilt = 0;
      raw.engine.baseByRange = [
        { tag: "", range: "Wide", enabled: true, evaluated: 1, passed: 0, ownCells: legacyRangeRows ? undefined : 1 },
        { tag: "mc", range: "Micro", enabled: true, evaluated: 1, passed: 0, ownCells: legacyRangeRows ? undefined : 1 },
      ];
    }
    if (exitCoverage) {
      raw.settings.signals = { enabled: true, trailingOnly: { enabled: false } };
      raw.engine.independentExit = { enabled: true, pairs: 1, baseEvaluated: 1, basePassed: 0 };
      raw.engine.coverage = {
        expectedCombos: 2, evaluated: 1, engineCombos: 0, signalCombos: 1, exitCombos: 1,
        kindsAll: [], byKind: { signal: { evaluated: 1, passed: 0 } },
        toggles: raw.settings.toggles,
        ranges: { mc: false, mn: false, sh: false, gn: false, lg: false },
        sets: [], noSets: [], tapes: {}, engineTapes: {}, signalTapes: {},
      };
    }
    writeFileSync(join(dir, "raw.json"), JSON.stringify(raw));
    const result = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", script,
      "--replay", join(dir, "raw.json"), "--caps", caps ? "on" : "off", "--out", join(dir, "report"),
      ...(allocationOnly ? ["--chunk-allocations"] : exhaustedCap ? ["--signal-progress"] : []),
      "--html", join(dir, "html"), "--writeup", join(dir, "writeup.md"), "--quiet", "true"], {
      encoding: "utf8", timeout: 15_000, env: { ...process.env, CTS_CORE_VARIANTS: "0" },
    });
    assert.equal(result.status, invalidReturn || exitOrders === "missing" || postGateRejected === 1 ? 1 : 0, result.stderr || result.stdout);
    return {
      data: JSON.parse(readFileSync(join(dir, "html/data.json"), "utf8")),
      report: JSON.parse(readFileSync(join(dir, "report.json"), "utf8")),
      md: readFileSync(join(dir, "report.md"), "utf8"),
      writeup: readFileSync(join(dir, "writeup.md"), "utf8"),
      html: readFileSync(join(dir, "html/index.html"), "utf8"),
    };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

function summaryOf(html) {
  const done = new Error("summary captured");
  let summary;
  const app = { set innerHTML(value) { summary = value; throw done; } };
  const document = { documentElement: { dataset: {} }, querySelector: () => app, getElementById: () => app };
  const client = html.match(/<script>\s*([\s\S]*?)<\/script>/)[1];
  try { runInNewContext(client, { document, localStorage: { getItem: () => null }, matchMedia: () => ({ matches: false }) }, { timeout: 2_000 }); }
  catch (error) { if (error !== done) throw error; }
  assert.ok(summary, "generated client rendered its summary");
  return summary;
}

describe("session reports: return PF primary, simulated provenance", () => {
  it("separates owned-stage coverage from hourly historical checks and handles missing archived evidence", () => {
    const coverage = { contexts: 2, qualified: 0, insufficient: 2, failed: 0, unknown: 0,
      passingWindows: { evaluated: 2, passed: 0, closes: 0, gp: 0, gl: 0 } };
    const evidence = { basis: "model", at: 2 * H, coverageScope: "visible-config-symbol-direction",
      seededFromCandidates: false, validation: coverage, real: coverage };
    const current = replay({ processedStageEvidence: evidence });
    assert.deepEqual(current.data.processedStageProgress, evidence);
    assert.deepEqual(current.report.processedStageProgress, evidence);
    assert.match(current.md, /Main: 0 \/ 2 contexts qualified \(0\.00%\)/);
    assert.match(current.md, /Hourly configuration checks below use raw historical tapes/);
    assert.match(current.writeup, /Hourly configuration checks describe raw historical tapes/);
    assert.match(current.html, /not owned-stage validation results/);
    assert.match(summaryOf(current.html), /Main: 0 \/ 2 contexts qualified/);
    const old = replay({ processedStageEvidence: "missing" });
    assert.equal(old.data.processedStageProgress, null);
    assert.match(old.md, /Owned modeled-stage aggregates were not retained/);
    assert.match(old.writeup, /Owned modeled-stage aggregates were not retained/);
    assert.match(old.html, /not owned-stage validation results/);
    assert.match(summaryOf(old.html), /Owned modeled-stage aggregates were not retained/);
  });
  it("renders count-based qualification without relabelling it as an hour-window gate", () => {
    const { md, report, writeup } = replay({ positionWindows: structuredClone(DEFAULT_GATES.positionWindows), lowRange: true });
    assert.match(md, /complete own Main \/ Real \/ Entry samples of 40 \/ 12 \/ 12/);
    assert.match(md, /drawdown recovery ≤ 40 completed positions/);
    assert.match(md, /Drawdown limit \(positions\)/);
    assert.doesNotMatch(md, /over the selection window \(undefined h\)/);
    assert.doesNotMatch(md, /green hours ≥/);
    assert.doesNotMatch(md, /Config-evaluation history is .* h/);
    assert.equal(report.configEvaluationHistoryH, null);
    assert.equal(report.configEvaluationPositionWindows.main, 40);
    assert.match(writeup, /Config evaluation uses complete own positions/);
    assert.match(md, /Low-Range/);
  });

  it("prints CLI help without starting a simulated session", () => {
    const result = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", script, "--help"], {
      encoding: "utf8",
      timeout: 5_000,
      env: { ...process.env, CTS_CORE_VARIANTS: "0" },
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /Usage: node .*core-session\.mjs/);
    assert.doesNotMatch(result.stdout, /computing Base|session: \d+ symbols/);
  });

  it("reports both ordinary and Signal Exit orders under the independent Exit range", () => {
    const { data } = replay({ exitOrders: true });
    assert.equal(data.checksOk, true);
    assert.deepEqual(data.ranges.map(x => [x.key, x.n]), [["Exit", 2]]);
    assert.deepEqual(data.types.filter(x => x.n).map(x => [x.key, x.n]), [["Exit", 1], ["Signal · Exit", 1]]);
    assert.equal(data.total.orders, 2);
    assert.equal(data.total.pf, 2.5);
    assert.equal(data.heat.exitRangeCorrections, 1);
    assert.equal(data.heat.cells[0].range, "Exit");
    assert.equal(data.heat.cells[0].all.gp, .5);
    assert.equal(data.heat.exec["Exit|exit|1|2|0"].n, 1);

  });

  it("still rejects an executed Exit cell with no computed heat evidence", () => {
    const { data } = replay({ exitOrders: "missing" });
    assert.equal(data.checksOk, false);
    const check = data.checks.find(x => x.name === "heatmap: every executed cell is a computed cell");
    assert.equal(check.actual, 1);
    assert.equal(check.ok, false);
  });

  it("keeps first simulated-step seats distinct from the later paper selection in every output", () => {
    const { data, report, md, writeup, html } = replay({ selectionPhases: true });
    for (const d of [data, report]) {
      assert.deepEqual(d.engine.realFirstStep.ids, ["first-a", "first-b"]);
      assert.equal(d.engine.realFirstStep.t, H);
      assert.equal(d.engine.realFirstStep.engineConfigs, 2);
      assert.equal(d.engine.paperSelectionAfterCompute.engineConfigs, 1);
      assert.equal(d.engine.configEvalPhase.t, H);
      assert.equal(d.engine.configEvalPhase.passed, 2);
      assert.equal(d.engine.realEngine, 8, "legacy snapshot is retained without reinterpreting its phase");
    }
    for (const text of [md, writeup, summaryOf(html)]) {
      assert.match(text, /First simulated step at 1970-01-01T01:00:00.000Z: 2 engine configs selected/);
      assert.match(text, /Paper selection after compute as of 1970-01-01T02:00:00.000Z: 1 engine configs/);
      assert.doesNotMatch(text, /initial[^\n]*8 engine/i);
    }
    assert.equal(data.configEvaluationHistoryH, 336, "recorded actual history takes precedence over an incomplete legacy WF snapshot");
    assert.match(writeup, /separately recorded 336 h selection lookback/);
    assert.match(writeup, /Config evaluation at run start \| 3 engine configs \| 2 passed/);
    assert.match(writeup, /First simulated-step selection \| – \| 2 engine configs/);
  });

  it("reports offline source metadata and never invents a provider for legacy dumps", () => {
    const details = { provider: "Binance USD-M archives", venueParity: "Distinct source from BingX; not venue-owned execution evidence", sha256: "source-checksum" };
    const current = replay({ marketData: { source: "offline-cached-feed", details } });
    assert.deepEqual(current.report.settings.marketDataDetails, details);
    assert.deepEqual(current.data.settings.marketDataDetails, details);
    for (const text of [current.md, current.writeup, summaryOf(current.html)]) {
      assert.match(text, /Offline replay from the supplied cached candle feed/);
      assert.match(text, /no market-data requests; source: Binance USD-M archives/);
      assert.match(text, /Distinct source from BingX/);
      assert.doesNotMatch(text, /Simulated orders on real BingX 1m market data/);
    }
    const legacy = replay();
    for (const text of [legacy.md, legacy.writeup, summaryOf(legacy.html)]) {
      assert.match(text, /Market-data source not recorded/);
      assert.match(text, /initial selection not recorded/);
      assert.doesNotMatch(text, /Simulated orders on real BingX 1m market data/);
    }
  });

  it("reports the configured Signal horizon separately from available input and engine prehistory", () => {
    const { md, writeup } = replay({ signalHistory: true });
    for (const text of [md, writeup]) {
      assert.match(text, /Configured Signal gate history 336 h; available evaluated prehistory 1 h, short by 335 h; indicator-only warm-up 0 h\. The 1 h general engine prehistory is a separate boundary/);
      assert.doesNotMatch(text, /Signals use the same 1 h minimal evaluated history/);
    }
  });

  it("rejects replay preload without a cached feed and both explicit replay boundaries before startup", () => {
    const dir = mkdtempSync(join(tmpdir(), "cts-session-preload-"));
    try {
      const feed = join(dir, "feed.json");
      writeFileSync(feed, JSON.stringify({ tickers: [], candles: {} }));
      for (const args of [
        ["--end-at", "2026-10-17T21:00:00Z"],
        ["--feed", feed, "--end-at", "2026-10-17T21:00:00Z"],
        ["--feed", feed, "--evaluation-from", "2026-10-15T21:00:00Z"],
      ]) {
        const result = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", script, "--replay-preload-all", ...args], {
          encoding: "utf8", timeout: 5_000,
          env: { ...process.env, CTS_CORE_VARIANTS: "0", NODE_OPTIONS: `--require ${new URL("./lib/core-test-offline-guard.cjs", import.meta.url).pathname}` },
        });
        assert.notEqual(result.status, 0, result.stdout);
        assert.match(result.stderr, /needs an offline --feed|need --end-at/);
        assert.doesNotMatch(result.stderr, /session: \d+ symbols|computing Base/);
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("reports an empty Base run as unavailable PF with passing consistency checks", () => {
    const { data, md } = replay({ noBase: true });
    assert.equal(data.total.orders, 0);
    assert.equal(data.total.pf, null);
    assert.equal(data.checksOk, true);
    assert.ok(data.checks.find((x) => x.name === "coverage: strategy type normal active tapes match kept sets")?.ok);
    assert.ok(data.checks.find((x) => x.name === "execution: strategy type normal output has config tapes")?.ok);
    assert.match(md, /Return PF –/);
    assert.doesNotMatch(md, /checks: [^\n]*FAILED/);
  });

  it("checks engine config sets separately from active Signal tapes", () => {
    const { data } = replay({ noBase: true, signalCoverage: true });
    const check = data.checks.find((x) => x.name === "coverage: strategy type normal active tapes match kept sets");
    assert.equal(check?.ok, true);
    assert.equal(check?.expected, 1);
    assert.equal(check?.actual, 1);
    assert.equal(data.coverage.tapes["normal|wide"].activeConfigs, 2, "combined rows still report both populations");
    assert.equal(data.coverage.engineTapes["normal|wide"].activeConfigs, 1);
    assert.equal(data.coverage.signalTapes["normal|wide"].activeConfigs, 1);
  });

  it("accounts for pre-run rejections without hiding missing active sets", () => {
    const passed = replay({ noBase: true, signalCoverage: true, postGateRejected: 2 });
    const check = name => name === "coverage: strategy type normal active tapes match kept sets";
    assert.equal(passed.data.checks.find(x => check(x.name))?.ok, true);
    const failed = replay({ noBase: true, signalCoverage: true, postGateRejected: 1 });
    assert.equal(failed.data.checks.find(x => check(x.name))?.ok, false);
    assert.match(passed.md, /gate rejected/);
  });

  it("counts the separately recorded Signal Exit Base pass in legacy replay coverage", () => {
    const { data } = replay({ noBase: true, exitCoverage: true });
    const check = data.checks.find((x) => x.name === "coverage: every combo evaluated at Base (engine + signal + independent Exit)");
    assert.equal(data.coverage.evaluated, 2);
    assert.equal(check?.expected, 2);
    assert.equal(check?.actual, 2);
    assert.equal(check?.ok, true);
    assert.deepEqual(data.coverage.kindsAll, ["signal"]);
  });

  it("reports measured no-loss PF separately from the finite Base gate score and labels later funnel stages", () => {
    const { data, md, html } = replay({ baseNoLoss: true });
    assert.equal(data.total.orders, 1);
    assert.equal(data.total.pf, 4, "the JSON gate-score convention remains finite");
    assert.equal(data.settings.wf.longH, 1, "reports preserve the actual config-selection history");
    assert.match(md, /\| Micro \| ∞ \(no loss\) \| 1 of 3 \(33\.33%\) \| 1\.10 \| ∞ \(no loss\) \| 1 of 2 \(50\.00%\) \| ∞ \(no loss\) \| 1 \|/);
    assert.match(md, /Micro min PF.*pooled PF ∞ \(no loss\), median gate score 4\.00/);
    assert.match(md, /candidate pool \(pre-validation\)/);
    assert.match(md, /post-Base config-pass instances \(hourly; may repeat\)/);
    assert.match(md, /post-gate virtual closes \(pre-funding\)/);
    assert.match(md, /funded settled orders and their PF are reported separately/);
    assert.match(md, /additional per-config entry last-N check is off \(wf\.lastN = 0\)/);
    assert.match(md, /Config-evaluation history is 1 h \(max of longH and preH\)/);
    assert.match(md, /Replay-only selection-window override: 1 h; it does not change normal runtime settings/);
    assert.match(md, /normal runtime settings\. The additional per-config entry last-N check/);
    assert.match(md, /Replay-only minimum green-hour fraction for config selection: 100% of the selection window/);
    assert.match(md, /Separate post-Base paper Live-entry replay: last 25 closes per config/);
    assert.doesNotMatch(md, /Native liveLastN is not replayed/);
    assert.match(html, /pooled PF ∞ \(no loss\)/);
  });

  it("reports the paper Live last-N gate separately from walk-forward order results", () => {
    const { md } = replay({ liveValidation: {
      lastN: 3, minPf: 1.1, since: H, judged: 4, passing: 3, paused: 1, skipped: 7,
      onExchange: 0, exchangeCloses: 0, groupLastN: 0, groups: [],
    } });
    assert.match(md, /## Post-Base paper Live gate/);
    assert.match(md, /4 config windows had enough closes to be judged: 3 passed and 1 were paused; 7 new entry candidates were rejected/);
    assert.match(md, /hourly order and PF tables above describe the causal walk-forward simulation/);
  });

  it("keeps equal current range counts labeled as independent measurements", () => {
    const { md, writeup, html } = replay({ noBase: true });
    for (const text of [md, writeup, summaryOf(html)]) {
      assert.match(text, /Wide min PF – · 0\/1 · Micro min PF – · 0\/1/);
      assert.doesNotMatch(text, /no per-range split/);
    }
  });

  it("marks equal legacy counts as copied when range provenance is absent", () => {
    const { md } = replay({ noBase: true, legacyRangeRows: true });
    assert.match(md, /no per-range split/);
  });

  it("a type with only zero-funded closes retains virtual hourly cells without inventing funded coverage", () => {
    const { data } = replay({ caps: true, exhaustedCap: true, zeroOnlyType: true });
    const zeroType = data.types.find((x) => x.key === "Exit");
    assert.equal(zeroType.n, 0);
    assert.equal(zeroType.virtual.n, 1);
    assert.equal(data.total.orders, 2);
    assert.equal(data.total.zeroAllocatedOrders, 1);
    assert.ok(data.checks.find((x) => x.name === "every type that traded has hourly cells")?.ok);
    assert.equal(data.checksOk, true);
  });

  it("chunk-allocations preserves complete allocation evidence without enabling Signal research", () => {
    const { data } = replay({ caps: true, exhaustedCap: true, allocationOnly: true });
    assert.equal(data.arraySidecars.sizedOrders.items, 3);
    assert.equal(data.total.fundedOrders, 2);
    assert.equal(data.total.zeroAllocatedOrders, 1);
    assert.ok(data.ownershipPrecision);
    assert.equal(data.checksOk, true);
  });

  it("zeros floating-point cap residue before cash/unit allocation and records the original ghost amount", () => {
    const { data, report, md, writeup, html } = replay({ caps: true, exhaustedCap: true });
    const ghost = data.sizedOrders.find((x) => x.cfg.endsWith("|ghost"));
    assert.ok(ghost.rawGot > 0 && ghost.rawGot <= 1e-9);
    assert.equal(ghost.unitNotional, 0); assert.equal(ghost.sizedPnl, 0); assert.equal(ghost.roundoffZeroed, true);
    assert.ok(data.ownershipPrecision.capped.roundoffZeroed > 0);
    assert.equal(data.ownershipPrecision.epsilonUsd, 1e-9);
    assert.equal(data.total.balanceEnd, 1);
    assert.equal(data.total.orders, 2);
    assert.equal(data.total.fundedOrders, 2);
    assert.equal(data.total.zeroAllocatedOrders, 1);
    assert.equal(data.total.pf, 0, "unfunded winner does not manufacture funded return evidence");
    assert.equal(data.total.virtual.n, 3);
    assert.equal(data.total.virtual.pf, 4);
    assert.equal(data.total.virtual.noLoss, true, "the numeric4 is explicitly the no-loss sentinel");
    assert.equal(data.total.virtual.exactPf, null);
    assert.equal(data.total.virtual.pfState, "no-loss");
    assert.equal(data.hours[0].noLoss, data.total.noLoss, "hour exports retain their own no-loss metadata");
    assert.equal(data.hours[0].pfState, data.total.pfState);
    assert.equal(data.hours[0].exactPf, data.total.exactPf);
    assert.equal(data.hours[0].cumPfState, data.total.pfState);
    assert.equal(data.hours[0].cumExactPf, data.total.exactPf);
    assert.equal(data.hours[0].cumNoLoss, data.total.noLoss);
    assert.equal(report.strategies.total.n, 2);
    assert.equal(data.hours[0].orders, 2); assert.equal(data.hours[0].virtual.n, 3);
    assert.equal(data.hours[0].pf, 0); assert.equal(data.typeHours[0].closes, 2);
    assert.equal(data.typeHours[0].pf, 0); assert.equal(data.types[0].n, 2);
    assert.equal(data.types[0].avgHoldMin, 14, "funded hold average excludes the unfunded ghost duration");
    assert.equal(data.types[0].mddU, 0);
    assert.equal(data.total.cashBasis, "funded-modeled-allocations");
    assert.equal(data.total.uncapped.n, 3); assert.equal(data.total.uncapped.pf, 4);
    assert.equal(data.checksOk, true);
    assert.ok(data.checks.find((x) => x.name === "hour × type: funded type columns add up to funded orders closed, every hour")?.ok);
    assert.ok(data.checks.find((x) => x.name === "hour × type: type columns add up to virtual closes, every hour")?.ok);
    assert.match(md, /\| hour \(UTC\) \| funded orders closed \| virtual closes \|/);
    assert.match(md, /\| 01:00 \| 2 \| 3 \| 2 · – · 0 % · \$0\.00/);
    assert.equal(data.total.fundedCounts.openedOrders, 2);
    assert.equal(data.total.fundedCounts.settledOrders, 2);
    assert.equal(data.total.fundedCounts.openOrders, 0);
    assert.match(md, /2 orders opened .*2 orders settled; 0 positions \/ 0 orders still open\) · 3 virtual closes/);
    assert.match(md, /Virtual diagnostic:.*3 closes · Return PF ∞ \(no loss\)/);
    assert.match(writeup, /Separate virtual diagnostic: 3 closes/);
    assert.match(summaryOf(html), /Separate virtual diagnostic:<\/b> 3 closes/);
    assert.match(summaryOf(html), /Virtual positions/);
    assert.match(md, /virtual positions \/ owned orders closed/);

  });
  it("keeps return PF primary across JSON, Markdown, write-up and the rendered HTML headline", () => {
    const { data, report, md, writeup, html } = replay();
    assert.equal(data.total.orders, 2);
    assert.equal(data.total.pf, 2.5);
    assert.equal(data.total.cashPf, 2.5, "equal $1 notional cash PF matches unit-return PF");
    assert.ok(Math.abs(data.total.cashPfDiagnostic - 12.5 / 5.625) < 1e-6, "sized-dollar PF keeps the actual allocation result");
    assert.equal(report.total.pf, 2.5);
    assert.equal(report.strategies.total.pf, 2.5);
    assert.equal(data.hours[0].pf, 2.5);
    assert.equal(data.hours[0].cashPf, 2.5);
    assert.ok(Math.abs(data.hours[0].cashPfDiagnostic - 12.5 / 5.625) < 1e-6);
    assert.equal(data.hours[0].cumCashPf, 2.5);
    assert.ok(Math.abs(data.hours[0].cumCashPfDiagnostic - 12.5 / 5.625) < 1e-6);
    assert.equal(data.typeHours[0].pf, 2.5);
    assert.equal(data.evidence.actualExecution, false);
    assert.equal(data.evidence.pfBasis, "net-returns");
    assert.equal(data.evidence.statisticsScope.primary, "all funded settled simulated book orders, including separately qualified Signals");
    assert.equal(data.evidence.statisticsScope.benchmark, "engine-only funded settled orders from the post-Base validated Base cohort; Signal orders are reported separately");
    assert.match(md, /Base-to-execution benchmark is engine-only, and Signal PF is separate/);
    assert.match(md, /Diagnostic: every config over the run window/);
    assert.match(md, /This all-candidate table is diagnostic only: it is not the PF benchmark/);
    assert.match(writeup, /Base-to-execution benchmark below isolates engine orders from Base-qualified pairs whose configs passed post-Base validation/);
    assert.match(md, /Return PF 2\.50.*cash PF \(base \$1\) 2\.50.*sized \$ PF diagnostic 2\.22/);
    assert.match(md, /\| Return PF \| cash PF \(base \$1\) \| sized \$ PF diagnostic \|/);
    assert.match(writeup, /\| Return PF \| cash PF \(base \$1\) \| sized \$ PF diagnostic \|/);
    assert.match(writeup, /2\.50 \| 2\.50 \| 2\.22/);
    assert.match(md, /no exchange execution proof/);
    assert.doesNotMatch(md, /PF \$|ate the edge|sizing.*flattered/);
    const summary = summaryOf(html);
    assert.match(summary, /Return PF<\/div>\s*<div class="v[^"]*">2\.50/);
    assert.match(summary, /Cash PF \(base \$1\)<\/div>\s*<div class="v[^"]*">2\.50/);
    assert.match(summary, /Sized \$ PF diagnostic<\/div>\s*<div class="v[^"]*">2\.22/);
    assert.match(summary, /no exchange execution proof/);
    assert.match(html, /cum sized \$ PF diagnostic/);
  });

  it("the uncapped comparison uses return PF first on the same closed-order sample", () => {
    const { data, md, html } = replay({ caps: true });
    assert.equal(data.total.uncapped.n, data.total.orders);
    assert.equal(data.total.uncapped.pf, data.total.pf);
    assert.equal(data.total.uncapped.gpR, data.total.gpR);
    assert.equal(data.total.uncapped.glR, data.total.glR);
    assert.match(md, /Without the caps:[^\n]*Return PF 2\.50.*cash PF \(base \$1\) 2\.50.*sized \$ PF diagnostic 2\.22/);
    assert.match(summaryOf(html), /Without the caps:[^\n]*Return PF 2\.50.*cash PF \(base \$1\) 2\.50.*sized \$ PF diagnostic 2\.22/);
  });

  it("removes the execution volume multiple from primary PF while retaining sized cash results", () => {
    const { data, report, md, html } = replay({ weighted: true, caps: true });
    assert.equal(data.total.pf, 2.5);
    assert.equal(data.total.gpR, 0.5);
    assert.equal(data.total.glR, 0.2);
    assert.equal(report.total.pf, 2.5);
    assert.equal(data.hours[0].pf, 2.5);
    assert.equal(data.typeHours[0].pf, 2.5);
    assert.equal(data.types[0].pf, 2.5);
    assert.equal(data.total.uncapped.pf, 2.5);
    assert.equal(data.evidence.returns.state, "recorded");
    assert.match(data.evidence.returns.note, /ladder\/tape leg semantics remain/);
    assert.equal(data.total.cashPf, 2.5, "normalized base-one PF removes execution volume like Return PF");
    assert.equal(data.total.cashPfDiagnostic, 5, "sized-dollar PF retains the raised winning order");
    assert.match(md, /Return PF 2\.50/);
    assert.match(summaryOf(html), /Return PF<\/div>\s*<div class="v[^"]*">2\.50/);
  });

  it("does not report a fabricated primary PF when an execution multiplier is invalid", () => {
    const { data, report, md, html } = replay({ weighted: true, invalidReturn: true });
    assert.equal(data.total.pf, null);
    assert.equal(data.total.pfR, null);
    assert.equal(report.total.pf, null);
    assert.equal(data.hours[0].pf, null);
    assert.equal(data.total.cashPf, null);
    assert.equal(data.total.cashPfDiagnostic, 5);
    assert.equal(data.total.pfBasis, "unavailable");
    assert.equal(data.evidence.returns.unknownReturns, 1);
    assert.equal(data.evidence.returns.state, "unavailable");
    assert.equal(data.checksOk, false, "unknown primary returns do not become a passing verified report");
    assert.match(md, /Return PF unavailable/);
    assert.match(summaryOf(html), /Return PF<\/div>\s*<div class="v[^"]*">unavailable/);
  });
});

describe("session qualification matches the runtime's full indication rules", () => {
  const tactic = "tactic-trend-s@m15";
  const other = "rsi-mom-14-20@m15";
  // These two-close synthetic samples isolate the independent PF/range gate; recent Base proof is tested separately.
  const gates = { ...DEFAULT_GATES, positionWindows:null, baseLastN: 0, minPf: 1.05, minTrades: 2, maxDdr: 0, baseSetsMinPf: undefined, rangeMinPf: { short: 1.05, general: 1.4 } };
  const sample = (pf) => statsOf([{ r: pf * 0.01, entryT: 0, exitT: 1 }, { r: -0.01, entryT: 2, exitT: 3 }], 4);
  const run = (ind, pf) => ({ bot: "follow", ind, full: sample(pf), ranges: { sh: sample(pf), gn: sample(pf) }, score: 1 });
  const applies = { enabled: () => true };
  const runtimeTags = (r, g = gates) => {
    const settings = { ...DEFAULT_SETTINGS, gates: g, grid: { ...DEFAULT_SETTINGS.grid, baseRanges: true, allSets: false } };
    return basePass([r], settings, applies).pairTags[`${r.bot}|${r.ind}`] ?? [];
  };

  it("matches actual runtime admission, Tactic 1.1, range floors and absent own-cell fallback", () => {
    for (const ind of [tactic, other]) for (const pf of [1.04, 1.08, 1.099, 1.1, 1.101, 1.45]) {
      const r = run(ind, pf);
      assert.deepEqual(sessionBaseTags(r, gates, applies, ALL_RANGE_TAGS), runtimeTags(r), `${ind} PF ${pf}`);
      assert.equal(sessionOwnRangePassed(r, gates), Object.entries(r.ranges).some(([tag, st]) => rangeCellPass(gates, ind)(tag, st)));
    }
    for (const ind of [tactic, other]) {
      assert.ok(!runtimeTags(run(ind, 1.08)).includes("sh"), "Short cannot pass below its 1.1 floor");
      assert.ok(runtimeTags(run(ind, 1.1)).includes("sh"), "Short admits an exact 1.1 when other gates pass");
    }
    assert.deepEqual(runtimeTags(run(tactic, 1.08)), [], "Tactic's independent floor still applies to every range");
    assert.ok(!runtimeTags(run(tactic, 1.1)).includes("gn"), "stricter range minimum stays in force");
    const fallback = { ...run(tactic, 1.45), ranges: undefined };
    assert.deepEqual(sessionBaseTags(fallback, gates, applies, ALL_RANGE_TAGS), runtimeTags(fallback));
    assert.ok(runtimeTags(fallback).includes("gn"));
  });

  it("uses runtime Base-set gates, sample/DD gates and the no-loss score rather than infinity", () => {
    const setsGates = { ...gates, minPf: 1.3, baseSetsMinPf: 1.05 };
    for (const ind of [tactic, other]) {
      const r = run(ind, 1.2);
      assert.deepEqual(sessionBaseTags(r, setsGates, applies, ALL_RANGE_TAGS), runtimeTags(r, setsGates));
      assert.ok(runtimeTags(r, setsGates).includes(""));
      const few = { ...r, full: { ...r.full, n: 1 }, ranges: {} };
      assert.deepEqual(sessionBaseTags(few, gates, applies, ALL_RANGE_TAGS), runtimeTags(few));
      assert.deepEqual(runtimeTags(few), []);
      const ddGates = { ...gates, maxDdr: 0.5 };
      const dd = { ...r, full: { ...r.full, mdd: r.full.net }, ranges: {} };
      assert.deepEqual(sessionBaseTags(dd, ddGates, applies, ALL_RANGE_TAGS), runtimeTags(dd, ddGates));
      assert.deepEqual(runtimeTags(dd, ddGates), []);
      const noLoss = { ...r, full: statsOf([{ r: 0.01, entryT: 0, exitT: 1 }, { r: 0.01, entryT: 2, exitT: 3 }], 4), ranges: {} };
      const strict = { ...gates, minPf: 5, rangeMinPf: {} };
      assert.equal(noLoss.full.pf, SESSION_QUALIFICATION.noLossGateScore);
      assert.deepEqual(sessionBaseTags(noLoss, strict, applies, ALL_RANGE_TAGS), runtimeTags(noLoss, strict));
      assert.deepEqual(runtimeTags(noLoss, strict), []);
    }
  });

  it("records every full indication's effective validation minimum without first-row bias", () => {
    for (const inds of [[tactic, other], [other, tactic]]) {
      const row = {};
      for (const ind of inds) recordSessionMinimum(row, gates, "sh", ind);
      assert.equal(row.minPf, 1.1);
      assert.equal(row.minPfMax, 1.1);
      assert.deepEqual(row.minPfByInd, { [tactic]: 1.1, [other]: 1.1 });
      const micro = {};
      for (const ind of inds) recordSessionMinimum(micro, gates, "mc", ind);
      assert.equal(micro.minPf, 1.05);
      assert.equal(micro.minPfMax, 1.05);
      assert.deepEqual(micro.minPfByInd, { [tactic]: 1.05, [other]: 1.05 });
      // Wide retains the independent Tactic floor; both insertion orders still exercise mixed minima.
      const mixed = {};
      for (const ind of inds) recordSessionMinimum(mixed, gates, "", ind);
      assert.equal(mixed.minPf, 1.05);
      assert.equal(mixed.minPfMax, 1.1);
      assert.deepEqual(mixed.minPfByInd, { [tactic]: 1.1, [other]: 1.05 });
      const strict = {};
      for (const ind of inds) recordSessionMinimum(strict, gates, "gn", ind);
      assert.equal(strict.minPf, 1.4);
      assert.equal(strict.minPfMax, 1.4);
    }
  });

  it("renders mixed current thresholds and marks historical aggregates as unverified without requalifying them", () => {
    const thresholds = { configs: 7, passed: 3, minPf: 1.1, minPfMax: 1.1, minPfByInd: { [tactic]: 1.1, [other]: 1.1 }, okGp: 0.12, okGl: 0.1 };
    const current = replay({ qualification: SESSION_QUALIFICATION, thresholds });
    assert.deepEqual(current.report.evalAfterBase["Short|normal"], thresholds);
    assert.equal(current.data.evidence.qualification.state, "recorded");
    assert.equal(current.data.evidence.qualification.shortMinPf, 1.1);
    assert.match(current.md, /2 of 3 \(66\.67%\)/);
    assert.match(current.md, /3 of 7 \(42\.86%\)/);
    assert.match(current.md, /post-Base validation PF/);
    assert.match(current.md, /settled execution PF/);
    assert.ok(Math.abs(current.report.evalAfterBase["Short|normal"].okGp / current.report.evalAfterBase["Short|normal"].okGl - 1.2) < 1e-12);
    assert.equal(current.data.total.pf, 2.5, "later settled PF stays distinct from the 1.2 post-Base validation PF");
    assert.match(current.writeup, /Tactic minimum return PF 1\.1/);
    assert.match(current.writeup, /Short minimum return PF 1\.1/);
    assert.match(summaryOf(current.html), /Tactic minimum return PF 1\.1/);
    const mixedThresholds = { ...thresholds, minPf: 1.05, minPfByInd: { [tactic]: 1.1, [other]: 1.05 } };
    const mixed = replay({ qualification: SESSION_QUALIFICATION, thresholds: mixedThresholds, thresholdRange: "Micro" });
    assert.deepEqual(mixed.report.evalAfterBase["Micro|normal"], mixedThresholds);
    assert.match(mixed.md, /1\.05–1\.10 \(varies by indication\)/);
    const oldQualification = { version: 1, rule: "full-indication-runtime-helpers", tacticMinPf: 1.1, noLossGateScore: SESSION_QUALIFICATION.noLossGateScore };
    const legacy = replay({ qualification: oldQualification, thresholds: mixedThresholds });
    assert.deepEqual(legacy.report.evalAfterBase["Short|normal"], mixedThresholds, "archived thresholds and counts are preserved");
    assert.equal(legacy.data.evidence.qualification.state, "legacy-unverified");
    assert.match(legacy.md, /Archived qualification counts and thresholds are retained, not recomputed/);
    assert.match(legacy.writeup, /Historical dump/);
    assert.match(summaryOf(legacy.html), /Historical dump/);
    assert.equal(legacy.data.evidence.returns.state, "legacy-unverified");
    assert.match(legacy.md, /Historical source encoding was not recorded/);
    assert.equal(legacy.data.total.pf, 2.5, "legacy provenance does not recompute later settled PF");
    assert.equal(sessionQualificationEvidence({}).state, "legacy-unverified");
    assert.equal(sessionQualificationEvidence({ ...SESSION_QUALIFICATION, shortMinPf: 1.05 }).state, "legacy-unverified");
    assert.equal(sessionQualificationEvidence({ ...SESSION_QUALIFICATION, shortMinPf: undefined }).state, "legacy-unverified");
  });

  it("discloses partial return normalization without changing or certifying missing multipliers", () => {
    const evidence = sessionReturnEvidence({ trades: [{ r: 0.2, mult: 2 }, { r: -0.1 }] });
    assert.equal(evidence.state, "unavailable");
    assert.equal(evidence.missingMultRows, 1);
    assert.equal(evidence.unknownReturns, 1);
    assert.match(evidence.note, /1 of 2 closed orders lack a valid execution multiplier/);
    assert.match(evidence.note, /Archived coverage, variant and preset aggregates are retained, not recomputed/);
    const verified = sessionReturnEvidence({ trades: [{ r: 1, unitR: .02 }, { r: -1, unitR: -.01 }] });
    assert.equal(verified.state, "recorded");
    assert.equal(verified.unknownReturns, 0);
    assert.equal(verified.verifiedUnitRows, 2);
  });

  it("retains legacy variant/preset aggregates while withholding an unrecorded primary unit PF", () => {
    const old = { orders: 2, pf: 5, net: 80, gp: 100, gl: 20, byType: {}, hourN: [2], hourNet: [80], longs: { n: 1, net: 100 }, shorts: { n: 1, net: -20 }, skips: [], openEnd: 0, openNet: 0, mdd: 20 };
    const variants = { v: 1, tapes: 1, signalTapes: 0, reproduces: true, totalMs: 1, session: { orders: 2, pf: 5, net: 80 }, rows: [{ id: "baseline", group: "baseline", label: "Baseline", status: "run", ms: 1, summary: old }] };
    const presets = { old: { label: "Archived", stats: { n: 2, gp: 100, gl: 20, pf: 5, net: 80 } } };
    const result = replay({ variants, presets });
    assert.equal(result.data.variants.rows[0].summary.pfBasis, "legacy-unverified");
    assert.equal(result.data.variants.rows[0].summary.pf, 5, "archived value retained, not reconstructed");
    assert.equal(result.report.presets.old.stats.pfBasis, "legacy-unverified");
    assert.equal(result.report.presets.old.stats.pf, 5);
    assert.match(result.md, /Archived \| 2 \| unit basis not recorded \| 80\.00/);
    assert.match(result.md, /stored preset sample may include endpoint marks/);
    assert.match(summaryOf(result.html), /Archived variants without recorded unit gross sums/);
  });
});

it("full tape dumps stream never-qualified own history without changing qualified outcomes", async () => {
  const source=readFileSync(script,"utf8"),begin=source.indexOf('    tapeTrades: (() => {'),end=source.indexOf('    variants,',begin);
  assert.ok(begin>0&&end>begin);
  const expression=source.slice(begin+'    tapeTrades: '.length,end).trim().replace(/,$/,"");
  const make=(id,values)=>({id,kind:"normal",protect:{tp:.01,sl:.02,trail:0,hold:4},fromT:0,heldOnly:id==="never-qualified",n:values.length,syms:["TEST-USDT"],symI:values.map(()=>0),side:values.map(()=>1),entryT:values.map((_,i)=>i*M),exitT:values.map((_,i)=>(i+1)*M),r:values});
  const win=make("qualified",[.01,-.001,.02]),loss=make("never-qualified",[-.02,-.01,-.03]);
  const evaluate=(all)=>runInNewContext(expression,{rt:{tapes:[win,loss]},sim:{trades:[{cfg:win.id}],steps:[{real:[win.id]}]},flag:key=>key==="tape-trades-all"&&all,arg:()=>"streamed-dump"});
  const materialize=items=>Array.from(items,x=>({...x,trades:Array.from(x.trades)}));
  const ordinary=materialize(evaluate(false)),all=materialize(evaluate(true));
  assert.deepEqual(JSON.parse(JSON.stringify(all.slice(0,1))),JSON.parse(JSON.stringify(ordinary)));
  assert.deepEqual(all.map(x=>x.id),[win.id,loss.id]);
  assert.deepEqual(all[1].trades.map(x=>x[4]),loss.r,"rejected losses remain visible to independent arithmetic");
  assert.equal(all[1].fromT,0,"the causal history boundary survives serialization");
  assert.equal(all[1].heldOnly,true,"held-only evaluation policy survives serialization");
  assert.deepEqual(Array.from(all[1].symbols),["TEST-USDT"]);
  assert.equal(all[1].kind,"normal");
  assert.deepEqual(JSON.parse(JSON.stringify(all[1].protect)),loss.protect);
  const dir=mkdtempSync(join(tmpdir(),"cts-complete-history-")),file=join(dir,"raw.json");
  try {
    await writeSessionDump(file,{tapeTrades:evaluate(true),validation:[],trades:[]});
    const restored=await readSessionDump(file);
    assert.deepEqual(restored.tapeTrades,JSON.parse(JSON.stringify(all)));
  } finally {rmSync(dir,{recursive:true,force:true});}
});

it("opening counts include endpoint-held and endpoint-entered orders while separating zero funding",()=>{
 const {data,report,md,html}=replay({endpointOccupancy:true,caps:true});
 const t=report.total;
 assert.equal(t.orders,0);
 assert.equal(t.openedOrders,3);
 assert.equal(t.virtualOpenedOrders,4);
 assert.equal(t.openEnd.orders,4);
 assert.equal(t.openEnd.fundedOrders,3);
 assert.equal(t.openEnd.zeroAllocatedOrders,1);
 assert.equal(t.maxOpenOrders,4);
 assert.equal(t.fundedOccupancy.maxOrders,3);
 assert.ok(Math.abs(t.fundedOccupancy.avgOrders-117/60)<1e-12);
 assert.equal(report.hours[0].ordersOpened,4);
 assert.equal(report.hours[0].fundedOrdersOpened,3);
 assert.equal(data.typeHours.reduce((n,x)=>n+x.opened,0),4);
 assert.equal(data.typeHours.reduce((n,x)=>n+x.fundedOpened,0),3);
 assert.ok(data.checks.every(x=>x.ok));
 assert.deepEqual(t.fundedCounts, {openedPositions:2,closedPositions:0,openPositions:2,openedOrders:3,settledOrders:0,openOrders:3,basis:"funded-modeled-allocations"});
 const hour=report.hours[0].fundedCounts;
 assert.equal(hour.positionsAtStart+hour.openedPositions-hour.closedPositions,hour.openPositions);
 assert.equal(hour.ordersAtStart+hour.openedOrders-hour.settledOrders,hour.openOrders);
 assert.match(md,/2 funded positions \/ 3 orders opened \(0 positions \/ 0 orders settled; 2 positions \/ 3 orders still open\)/);
 assert.match(summaryOf(html),/Positions \/ orders opened/);
});

it("margin usage alone never changes loss equity or drawdown for identical funded notionals", () => {
  const dir = mkdtempSync(join(tmpdir(), "cts-margin-not-loss-"));
  try {
    const results = [];
    for (const leverage of [1, 100]) {
      const raw = sidecarReplayRaw();
      raw.settings.book.leverage = leverage;
      const file = join(dir, `raw-${leverage}.json`);
      writeFileSync(file, JSON.stringify(raw));
      const run = sidecarReplayCli(file, join(dir, `report-${leverage}`));
      assert.equal(run.result.status, 0, run.result.stderr || run.result.stdout);
      results.push(run.data().total);
    }
    for (const key of ["pf", "eqMin", "equityEnd", "equityMaxDd", "equityMaxDdPct", "net"])
      assert.equal(results[0][key], results[1][key], key);
    assert.ok(Math.abs(results[0].marginMax - results[1].marginMax * 100) < 1e-4);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("records independent Exit Base proof without borrowing ordinary ranges or a profitable headline", () => {
  const rows = ["ordinary", "qualified", "rejected"].map((ind, i) => ({ bot: i ? "exit" : "follow", ind, full: { n: 100, pf: 4, net: 1 } }));
  const tags = { "follow|ordinary": ["mn"], "exit|rejected": ["mn"] };
  const got = sessionBasePairRows(rows, tags, true, new Set(["exit|qualified"]));
  assert.deepEqual(got.map(x => [x.pair, x.passed, x.tags]), [["follow|ordinary", true, ["mn"]], ["exit|qualified", true, ["exit"]], ["exit|rejected", false, []]]);
  assert.equal(got[1].qualificationRecorded, true);
  const missing = sessionBasePairRows(rows, tags, true, undefined);
  assert.equal(missing[1].passed, false);
  assert.equal(missing[2].passed, false);
  assert.equal(missing[1].qualificationRecorded, false);
});

it("independent Signal Exit built sets reconcile to Signal tapes without polluting engine coverage", () => {
  const { data } = replay({ noBase: true, signalCoverage: true, signalExitSets: true });
  assert.equal(data.checksOk, true);
  assert.ok(data.checks.find(x => x.name === "coverage: signal strategy type exit active tapes match kept sets")?.ok);
  assert.ok(data.checks.find(x => x.name === "coverage: range wide active tapes match kept sets")?.ok);
});


describe("session replay deadlines", () => {
  it("rejects incomplete universes with zero or earlier partial computes", async () => {
    const source = readFileSync(script, "utf8");
    const start = source.indexOf("  let feedReleased = false;");
    const end = source.indexOf("  // the dump reads the paper step", start);
    assert.ok(start >= 0 && end > start);
    for (const computes of [0, 1]) {
      const result = runInNewContext(`(async () => { ${source.slice(start, end)} })()`, {
        complete: () => false, Date: { now: () => 60_001 }, t0: 0, maxWaitMin: 1,
        rt: { status: { computes } }, progressLine: () => "incomplete",
      });
      await assert.rejects(result, /universe not complete.*refusing a partial report/);
    }
  });

  it("rejects stale paper state and removes its event listener after timeout", async () => {
    const source = readFileSync(script, "utf8");
    const start = source.indexOf("  const paperT0 = Date.now();");
    const end = source.indexOf("  clearInterval(rssT);", start);
    let removed = 0, stopped = 0;
    const result = runInNewContext(`(async () => { ${source.slice(start, end)} })()`, {
      Date, setInterval, clearInterval, setTimeout, clearTimeout, paperWaitS: 0.001,
      rt: { status: { computes: 2, paperCompute: 1 }, stop: () => { stopped++; } },
      onCoreEvent: () => () => { removed++; },
    });
    await assert.rejects(result, /paper step on compute #2.*refusing a stale report/);
    assert.equal(removed, 1);
    assert.equal(stopped, 1);
  });

  it("fails offline startup at its deadline, cleans up, and writes no successful dump", () => {
    const dir = mkdtempSync(join(tmpdir(), "cts-session-deadline-"));
    try {
      const feed = join(dir, "feed.json"), dump = join(dir, "raw.json");
      writeFileSync(feed, JSON.stringify({ tickers: [], candles: {} }));
      const result = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", script,
        "--feed", feed, "--end-at", "2026-10-17T21:00:00Z", "--max-wait-min", "0.000001",
        "--dump", dump, "--dump-only"], {
        encoding: "utf8", timeout: 10_000,
        env: { ...process.env, CTS_CORE_VARIANTS: "0", NODE_OPTIONS: `--require ${new URL("./lib/core-test-offline-guard.cjs", import.meta.url).pathname}` },
      });
      assert.equal(result.error, undefined, "child must terminate without the outer timeout killing it");
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /universe not complete.*refusing a partial report/);
      assert.equal(existsSync(dump), false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("rejects invalid deadline values before starting the runtime", () => {
    for (const [name, value] of [["max-wait-min", "NaN"], ["max-wait-min", "Infinity"], ["max-wait-min", "0"], ["paper-wait-s", "-1"]]) {
      const result = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", script, `--${name}`, value], {
        encoding: "utf8", timeout: 5_000,
        env: { ...process.env, NODE_OPTIONS: `--require ${new URL("./lib/core-test-offline-guard.cjs", import.meta.url).pathname}` },
      });
      assert.equal(result.error, undefined);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, new RegExp(`--${name} must be a finite positive number`));
      assert.doesNotMatch(result.stderr, /session: \d+ symbols/);
    }
  });
});
