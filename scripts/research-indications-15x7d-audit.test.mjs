import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ProcessedLaneReplay, ProcessedReplay } from "../src/core/sim/processed-replay.ts";
import { writeSessionDump } from "./lib/session-dump.mjs";

const script = fileURLToPath(new URL("./research-indications-15x7d-audit.mjs", import.meta.url));
const fields = ["processedStageSets", "processedStageContextChecks", "processedStageSnapshotSets", "processedStageOpen", "trades"];

function fixture(named = false, overlapping = false, firstReturn = 0.02) {
  const policy = { validationN: 1, realN: 1, execN: 1, stageIncreasePct: 20 };
  const replay = named
    ? new ProcessedLaneReplay({ ...policy, lanes: [{ id: "fast" }, { id: "cold", validationN: overlapping ? 1 : 8 }] }, 0.001)
    : new ProcessedReplay(policy, 0.001);
  const tp = { id: "follow|ema-9-21@m1|tp1|sl1|tr0|h32", kind: "normal", ind: "ema-9-21@m1" };
  const sym = "A-USDT", minPf = 1.1;
  for (let t = 10; t <= 50; t += 10) {
    const order = replay.enter(tp, sym, 1, t, minPf);
    replay.settle(order, t + 1, t === 10 ? firstReturn : 0.02);
  }
  const sides = [1, -1];
  const report = replay instanceof ProcessedReplay
    ? replay.report(60, sides.map(side => ({ identity: replay.identity(tp, sym, side, minPf), minPf })))
    : finish(replay.reportGen(60, () => sides.map(side => ({ tp, symbol: sym, side, minPf }))));
  return {
    at: 61,
    symbols: [sym],
    window: { startT: 10, endT: 60 },
    processedStageProgress: {
      at: report.at, validation: report.validation, real: report.real, exec: report.exec, lanes: report.lanes,
    },
    processedStageContextChecks: report.contextChecks,
    processedStageSets: report.sets,
    processedStageSnapshotSets: report.snapshot.sets,
    processedStageOpen: report.snapshot.open,
    trades: [{ cfg: tp.id, kind: tp.kind, sym, side: 1, entryT: 50, exitT: 51, unitR: 0.02 }],
  };
}

function finish(generator) {
  for (;;) {
    const step = generator.next();
    if (step.done) return step.value;
  }
}

for (const [name, corrupt, error, named, overlapping] of [
  ["reconciles all stages and reports no-loss windows", () => {}, null],
  ["rejects a published passing count that disagrees with exact rows",
    raw => { raw.processedStageProgress.real.qualified++; }, /processed real passing windows/],
  ["rejects an Exec pass without a qualifying Real parent",
    raw => { raw.processedStageContextChecks[0].real = { state: "failed", n: 1, pf: 0 }; }, /Invalid exec predecessor/],
  ["checks the stricter automatic floor",
    raw => { raw.processedStageContextChecks[0].validation.autoPf = { floor: 4.1, source: "own" }; }, /validation PF below its floor/],
  ["reconciles independent lanes with different Last-N policies", () => {}, null, true],
  ["rejects a wrong lane passing count even when the aggregate matches",
    raw => { raw.processedStageProgress.lanes[1].validation.qualified = 1; }, /passing windows in lane cold/, true],
  ["counts one funded close when both Last-N lanes are Active", () => {}, null, true, true],
  ["uses the actual entry receipt when another lane also qualified by the end",
    raw => { raw.trades[0].processedActiveLanes = ["fast"]; }, null, true, true],
  ["credits both admitting lanes but counts a shared close once",
    raw => { raw.trades[0].processedActiveLanes = ["fast", "cold"]; }, null, true, true],
  ["rejects a receipt that borrows an unrelated lane",
    raw => { raw.trades[0].processedActiveLanes = ["unrelated"]; }, /Unknown Active lane in funded receipt/, true, true],
]) {
  test(name, async () => {
    const dir = await mkdtemp(join(tmpdir(), "cts-stage-audit-"));
    try {
      const dump = join(dir, "dump.json"), prefix = join(dir, "audit");
      const raw = fixture(named, overlapping);
      corrupt(raw);
      await writeSessionDump(dump, raw, { arrayFields: fields });
      const result = spawnSync(process.execPath, ["--experimental-strip-types", script, dump, prefix], { encoding: "utf8" });
      if (error) {
        assert.notEqual(result.status, 0);
        assert.match(result.stderr, error);
        return;
      }
      assert.equal(result.status, 0, result.stderr);
      const audit = JSON.parse(await readFile(`${prefix}.json`, "utf8"));
      for (const stage of ["validation", "real", "exec"]) {
        assert.equal(audit.validatedWindows[stage].passed, overlapping ? 2 : 1);
        assert.equal(audit.validatedWindows[stage].evaluated, named ? 4 : 2);
        assert.equal(audit.validatedWindows[stage].noLoss, true);
        assert.equal(audit.validatedWindows[stage].pf, null);
      }
      if (named) assert.deepEqual(audit.validatedLanes.map(lane => [lane.id, lane.windows.validation.passed]), [
        ["fast", 1], ["cold", overlapping ? 1 : 0],
      ]);
      assert.equal(audit.totals.forwardActiveClosed, 1);
      assert.equal(audit.fundedExecSettlement, null);
      assert.equal(audit.configurations[0].forwardStages.real.closedOrders, null);
      if (overlapping) {
        const receipt = raw.trades[0].processedActiveLanes;
        for (const row of audit.configurations) {
          assert.equal(row.forwardStages.active.closedOrders,
            receipt ? Number(receipt.includes(JSON.parse(row.lane)[4])) : null);
        }
      }
      assert.match(await readFile(`${prefix}.md`, "utf8"), /PF no losses · [12]\/[24] passing windows/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}

test("keeps raw tape diagnostics, settled stage returns and funded Exec distinct", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cts-stage-funding-audit-"));
  try {
    const raw = fixture();
    raw.processedStageProgress.warmup = null;
    const [{ cfg, sym, side, kind }] = raw.trades;
    raw.tapeTrades = [{ id: cfg, kind, trades: [[sym, side, 11, 12, 0.01], [sym, side, 13, 14, -0.02]] }];
    const dump = join(dir, "engine-dump-attempt-01.json");
    const report = join(dir, "engine-report-attempt-01.json");
    const prefix = join(dir, "audit");
    await writeSessionDump(dump, raw, { arrayFields: fields });
    await writeFile(report, JSON.stringify({
      at: raw.at, symbols: raw.symbols, window: raw.window, evidence: { actualExecution: false },
      execSettlement: { basis: "funded-modeled-closed-orders", settledOrders: 0, heldOrders: 0, unitPf: null },
    }));
    const run = () => spawnSync(process.execPath, ["--experimental-strip-types", script, dump, prefix], { encoding: "utf8" });
    const result = run();
    assert.equal(result.status, 0, result.stderr);
    const audit = JSON.parse(await readFile(`${prefix}.json`, "utf8"));
    assert.equal(audit.activeReturnsBasis, "modeled-exec-admissions-before-funding");
    assert.equal(audit.validatedWindows.exec.passed, 1);
    assert.equal(audit.totals.forwardActiveClosed, 1);
    assert.equal(audit.fundedExecSettlement.settledOrders, 0);
    assert.equal(audit.configurations[0].forwardStages.real.closedOrders, 3);
    assert.equal(audit.configurations[0].forwardStages.active.closedOrders, 1);
    assert.equal(audit.configurations[0].baseEligibleTapeDiagnostic.pf, 0.5);
    assert.equal(audit.totals.baseEligibleTapeDiagnosticCloses, 2);
    assert.equal(audit.configurations[0].forwardStages.postBase.closedOrders, 5);
    assert.equal(audit.configurations[0].forwardStages.postBase.noLoss, true);
    const markdown = await readFile(`${prefix}.md`, "utf8");
    assert.match(markdown, /config \| Last-N lane/);
    assert.ok(markdown.includes(cfg.replaceAll("|", "\\|")));
    assert.match(markdown, /\| 5 \| no losses \| 1 \| no losses \|/);
    assert.equal(audit.modeledForwardStageReturns.active.closedOrders, 1);
    const badReport = JSON.parse(await readFile(report, "utf8"));
    badReport.execSettlement = { ...badReport.execSettlement, settledOrders: 1, unitPf: 4, pfState: "no-loss" };
    await writeFile(report, JSON.stringify(badReport));
    const noLoss = run();
    assert.equal(noLoss.status, 0, noLoss.stderr);
    const funded = JSON.parse(await readFile(`${prefix}.json`, "utf8")).fundedExecSettlement;
    assert.equal(funded.unitPf, null);
    assert.equal(funded.pfState, "no-loss");
    await writeFile(report, JSON.stringify(badReport).slice(0, -1) + ',"unused":[1,');
    assert.notEqual(run().status, 0, "reject a truncated report after the settlement evidence");
    badReport.at++;
    await writeFile(report, JSON.stringify(badReport));
    const rejected = run();
    assert.notEqual(rejected.status, 0);
    assert.match(rejected.stderr, /Funded Exec report does not match/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("publishes manifest results only after verifying every forward minute and complete Base", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cts-stage-manifest-audit-"));
  try {
    const raw = fixture(false, false, -0.1);
    const { startT } = raw.window;
    raw.window.endT = startT + 180_000;
    raw.processedStageProgress.at = raw.window.endT;
    for (const context of raw.processedStageContextChecks) context.at = raw.window.endT;
    raw.stepsByRange = [0, 60_000, 120_000].map(delta => ({ t: startT + delta }));
    raw.engine = { coverage: { expectedCombos: 12, evaluated: 12 }, mem: { computeLevel: 0, aborts: 0 } };
    const dump = join(dir, "engine-dump-attempt-19.json");
    const report = join(dir, "engine-report-attempt-19.json");
    const manifestFile = join(dir, "run-manifest-attempt-19.json");
    const prefix = join(dir, "audit");
    await writeFile(report, JSON.stringify({
      at: raw.at, symbols: raw.symbols, window: raw.window, evidence: { actualExecution: false },
      execSettlement: { basis: "funded-modeled-closed-orders", settledOrders: 0, heldOrders: 0, unitPf: null },
    }));
    const manifest = {
      schema: "cts-indication-research-15-run-v1", status: "completed", exitCode: 0, scoringEligible: false,
      report: { dump: true, json: true },
      feedSha256: "frozen-fixture",
      preflight: { verified: true, completeProcessing: true, oneMinuteCycles: 3, symbols: 1, feedSha256: "frozen-fixture" },
      output: { dump: "engine-dump-attempt-19.json", report: "engine-report-attempt-19" },
      results: { validatedCount: null },
    };
    const run = () => spawnSync(process.execPath, ["--experimental-strip-types", script, dump, prefix], { encoding: "utf8" });
    for (const [invalidSteps, invalidBase, hasForwardBook] of [
      [true, false, true], [false, true, true], [false, false, true], [false, false, false],
    ]) {
      const evidence = structuredClone(raw);
      if (hasForwardBook) evidence.processedStageProgress.warmup = null;
      if (invalidSteps) evidence.stepsByRange[1].t++;
      if (invalidBase) evidence.engine.coverage.evaluated--;
      await writeSessionDump(dump, evidence, { arrayFields: fields });
      await writeFile(manifestFile, JSON.stringify(manifest));
      const result = run();
      const current = JSON.parse(await readFile(manifestFile, "utf8"));
      if (invalidSteps || invalidBase) {
        assert.notEqual(result.status, 0);
        assert.match(result.stderr, /complete Base coverage, or forward minute cycles could not be verified/);
        assert.deepEqual(current, manifest);
        continue;
      }
      assert.equal(result.status, 0, result.stderr);
      assert.equal(current.audit.forwardCycles, 3);
      assert.equal(current.audit.auditReportSha256,
        createHash("sha256").update(await readFile(`${prefix}.json`)).digest("hex"));
      assert.equal(current.results.validatedCount, 1);
      assert.equal(current.results.evaluatedCount, 2);
      assert.equal(current.results.validatedPercent, 50);
      assert.equal(current.results.qualifiedWindowNoLoss, true);
      assert.equal(current.results.qualifiedWindowPf, null);
      assert.equal(current.results.postBaseNoLoss, hasForwardBook ? false : null);
      assert.equal(current.results.postBaseClosedOrders, hasForwardBook ? 5 : null);
      if (hasForwardBook) assert.ok(Math.abs(current.results.postBaseReturnPf - 0.8) < 1e-12);
      else assert.equal(current.results.postBaseReturnPf, null);
      assert.equal(current.results.executedOrders, 0);
      assert.equal(current.results.modeledExecAdmissionsClosed, 1);
      assert.equal(current.scoringEligible, false);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("verifies a sizing report larger than the audit heap", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cts-large-funding-audit-"));
  try {
    const raw = fixture();
    const dump = join(dir, "dump.json");
    const report = join(dir, "report.json");
    const prefix = join(dir, "audit");
    await writeSessionDump(dump, raw, { arrayFields: fields });
    const file = await open(report, "wx");
    const hash = createHash("sha256");
    const write = async chunk => {
      await file.writeFile(chunk);
      hash.update(chunk);
    };
    try {
      await write('{"unused":"');
      const block = Buffer.alloc(1024 * 1024, "x");
      for (let i = 0; i < 80; i++) await write(block);
      await write('",' + JSON.stringify({
        at: raw.at, symbols: raw.symbols, window: raw.window, evidence: { actualExecution: false },
        execSettlement: { basis: "funded-modeled-closed-orders", settledOrders: 0, heldOrders: 0, unitPf: null },
      }).slice(1));
    } finally {
      await file.close();
    }
    const result = spawnSync(process.execPath,
      ["--max-old-space-size=64", "--experimental-strip-types", script, dump, prefix, report], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    const audit = JSON.parse(await readFile(`${prefix}.json`, "utf8"));
    assert.equal(audit.fundedExecSettlement.settledOrders, 0);
    assert.equal(audit.fundedExecSettlement.reportSha256, hash.digest("hex"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("refuses corrupt sidecars during analysis and in the remaining verification pass", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cts-stage-audit-checksum-"));
  try {
    for (const field of ["processedStageContextChecks", "processedStageSnapshotSets"]) {
      const dump = join(dir, `${field}.json`), prefix = join(dir, `audit-${field}`);
      const header = await writeSessionDump(dump, fixture(), { arrayFields: fields });
      const chunk = join(dir, header.arraySidecars[field].chunks[0].path);
      const bytes = await readFile(chunk);
      bytes[0] ^= 1;
      await writeFile(chunk, bytes);
      const result = spawnSync(process.execPath, ["--experimental-strip-types", script, dump, prefix], { encoding: "utf8" });
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /Sidecar chunk SHA256\/bytes mismatch/);
      await assert.rejects(readFile(`${prefix}.json`), { code: "ENOENT" });
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
