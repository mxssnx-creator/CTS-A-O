#!/usr/bin/env node
// Freeze and execute the uncapped 30-symbol/all-source replay; partial/failed output is never scored.
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { createWriteStream, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { finished } from "node:stream/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { RT_COST } from "../src/core/model-cost.ts";
import { poolSize, workersAvailable } from "../src/core/server/pool.server.ts";

const root = resolve(fileURLToPath(import.meta.url), "../..");
const out = resolve(root, "docs/indication-research-30x21d");
const protocolPath = resolve(out, "protocol.json");
const feedPath = resolve(out, "feed-30x21d.json.gz");
const deskPath = resolve(out, "desk-settings.json");
const preflightPath = resolve(out, "preflight.json");
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const fileSha = (path) => sha(readFileSync(path));
const protocol = JSON.parse(readFileSync(protocolPath, "utf8"));
const manifestFiles = readdirSync(out)
  .filter((name) => /^run-manifest(?:-attempt-\d+)?\.json$/.test(name))
  .map((name) => ({
    path: resolve(out, name),
    attempt: name === "run-manifest.json" ? 1 : Number(name.match(/attempt-(\d+)/)?.[1] ?? 0),
  }))
  .sort((a, b) => a.attempt - b.attempt);
const previous = manifestFiles.length
  ? JSON.parse(readFileSync(manifestFiles.at(-1).path, "utf8"))
  : null;
if (previous && !["interrupted", "failed"].includes(previous.status)) {
  throw new Error(`Latest replay attempt is ${previous.status}; preserve it before starting another`);
}
const attempt = (previous?.attempt ?? manifestFiles.at(-1)?.attempt ?? 0) + 1;
const attemptLabel = String(attempt).padStart(2, "0");
const manifestPath = resolve(out, attempt === 1 ? "run-manifest.json" : `run-manifest-attempt-${attemptLabel}.json`);
const logPath = resolve(out, `attempt-${attemptLabel}.log`);
const dumpPath = resolve(out, `engine-dump-attempt-${attemptLabel}.json`);
const reportPath = resolve(out, `engine-report-attempt-${attemptLabel}`);
const writeupPath = resolve(out, `summary-attempt-${attemptLabel}.md`);
if (existsSync(manifestPath) || existsSync(logPath)) throw new Error(`Artifacts for attempt ${attemptLabel} already exist`);

const preflight = spawnSync(process.execPath, ["--experimental-strip-types", "scripts/research-indications-30-preflight.mjs"], {
  cwd: root,
  encoding: "utf8",
  env: { ...process.env, MALLOC_ARENA_MAX: "2", MALLOC_MMAP_THRESHOLD_: "1048576" },
});
writeFileSync(preflightPath, preflight.stdout ?? "");
if (preflight.status !== 0) {
  writeFileSync(resolve(out, "preflight-error.txt"), `${preflight.stderr ?? "preflight failed"}\n`);
  throw new Error(`Replay preflight failed with exit status ${preflight.status}`);
}
const preflightEvidence = JSON.parse(preflight.stdout);
const protocolBytes = readFileSync(protocolPath);
const deskBytes = readFileSync(deskPath);
const feedBytes = readFileSync(feedPath);
const coreFiles = [
  "scripts/core-session.mjs",
  "src/core/config.ts",
  "src/core/indications/registry.ts",
  "src/core/indications/research7.ts",
  "src/core/indications/technical-catalog.ts",
  "src/core/pipeline/pipeline.ts",
  "src/core/sim/walkforward.ts",
  "src/core/server/runtime.server.ts",
  "src/core/signal-config.ts",
  "src/core/model-cost.ts",
];
const hashes = Object.fromEntries(coreFiles.map((file) => [file, fileSha(resolve(root, file))]));
const researchFiles = [
  "scripts/research-indications-30-data.mjs",
  "scripts/research-indications-30-preflight.mjs",
  "scripts/research-indications-30-run.mjs",
];
const researchHashes = Object.fromEntries(researchFiles.map((file) => [file, fileSha(resolve(root, file))]));
const args = [
  "--max-old-space-size=12288",
  "--experimental-strip-types",
  "--no-warnings",
  "scripts/core-session.mjs",
  "--feed", feedPath,
  "--symbols", "30",
  "--pre", String(protocol.fitAndWarmup.hours),
  "--run", String(protocol.forwardScoring.hours),
  "--end-at", protocol.dataWindow.toExclusive,
  "--evaluation-from", protocol.forwardScoring.from,
  "--selection-hours", String(protocol.fitAndWarmup.hours),
  "--desk", deskPath,
  "--tactics", "all",
  "--signals", "on",
  "--max-wait-min", "4320",
  "--paper-wait-s", "21600",
  "--balance", "10000",
  "--sizing", "fixed",
  "--notional", "5",
  "--leverage", "1",
  "--dump", dumpPath,
  "--tape-trades-all",
  "--out", reportPath,
  "--writeup", writeupPath,
  "--no-archive",
  "--quiet", "true",
];
process.env.MALLOC_ARENA_MAX = "2";
process.env.MALLOC_MMAP_THRESHOLD_ = "1048576";
const requestedWorkers = Number(process.env.CTS_RESEARCH_WORKERS);
const processingWorkers = Number.isInteger(requestedWorkers) && requestedWorkers > 0
  ? requestedWorkers
  : poolSize();
if (!workersAvailable()) throw new Error("Replay worker module is unavailable; refusing to run under a different processing policy");
const env = {
  ...process.env,
  MALLOC_ARENA_MAX: "2",
  MALLOC_MMAP_THRESHOLD_: "1048576",
  CTS_CORE_HISTORY_MEMORY_MB: "64",
  CTS_HISTORY_CACHE_MB: "128",
  CTS_CORE_COMPARE: "0",
  CTS_CORE_LIVE: "0",
  CTS_CORE_WORKERS: String(processingWorkers),
};
const record = {
  schema: "cts-indication-research-30-run-v1",
  attempt,
  status: "running",
  startedAt: new Date().toISOString(),
  protocolSha256: sha(protocolBytes),
  feedSha256: sha(feedBytes),
  deskSettingsSha256: sha(deskBytes),
  coreSourceSha256: hashes,
  researchScriptSha256: researchHashes,
  rtCost: RT_COST,
  preflight: preflightEvidence,
  node: process.version,
  nodeOldSpaceMiB: 12_288,
  allocator: { MALLOC_ARENA_MAX: "2", MALLOC_MMAP_THRESHOLD_: "1048576" },
  historyMemoryMiB: 64,
  derivedCacheMiB: 128,
  workerPolicy: requestedWorkers > 0 ? "explicit" : "memory-budgeted",
  processingWorkers,
  workersAvailable: workersAvailable(),
  command: [process.execPath, ...args],
  environment: {
    CTS_CORE_COMPARE: "0",
    CTS_CORE_LIVE: "0",
    CTS_CORE_VARIANTS: "default",
    CTS_CORE_WORKERS: String(processingWorkers),
    CTS_CORE_TAPE_MEMORY_TRACE: process.env.CTS_CORE_TAPE_MEMORY_TRACE ?? "0",
  },
  log: `attempt-${attemptLabel}.log`,
  output: {
    dump: `engine-dump-attempt-${attemptLabel}.json`,
    report: `engine-report-attempt-${attemptLabel}`,
    writeup: `summary-attempt-${attemptLabel}.md`,
  },
  results: { postBaseReturnPf: null, validatedCount: null, evaluatedCount: null, validatedPercent: null },
};
writeFileSync(manifestPath, `${JSON.stringify(record, null, 2)}\n`);
const log = createWriteStream(logPath, { flags: "wx" });
const child = spawn(process.execPath, args, { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
child.stdout.pipe(log);
child.stderr.pipe(log);
const exit = await new Promise((resolveExit, reject) => {
  child.once("error", reject);
  child.once("close", (code, signal) => resolveExit({ code, signal }));
});
log.end();
await finished(log);
record.finishedAt = new Date().toISOString();
record.exitCode = exit.code;
record.signal = exit.signal;
record.status = exit.code === 0 ? "completed" : exit.signal ? "interrupted" : "failed";
if (record.status === "completed") {
  record.report = {
    dump: existsSync(dumpPath),
    json: existsSync(`${reportPath}.json`),
    markdown: existsSync(`${reportPath}.md`),
    writeup: existsSync(writeupPath),
  };
}
writeFileSync(manifestPath, `${JSON.stringify(record, null, 2)}\n`);
process.stdout.write(`${JSON.stringify({ status: record.status, exitCode: exit.code, signal: exit.signal, log: logPath, report: record.report ?? null }, null, 2)}\n`);
process.exitCode = exit.code ?? (exit.signal ? 128 : 1);
