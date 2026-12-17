#!/usr/bin/env node
// Run the frozen, uncapped 15-symbol/7-day replay with one-minute stage cycles and live progress output.
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { RT_COST } from "../src/core/model-cost.ts";
import { poolSize, workersAvailable } from "../src/core/server/pool.server.ts";
import { studyChild } from "./core-22-symbol-study.mjs";
import { writeJsonFile } from "./lib/session-dump.mjs";

const root = resolve(fileURLToPath(import.meta.url), "../..");
const out = resolve(root, "docs/indication-research-15x7d");
const protocolPath = resolve(out, "protocol.json");
const feedPath = resolve(out, "feed-15x7d.json.gz");
const deskPath = resolve(out, "desk-settings.json");
const preflightPath = resolve(out, "preflight.json");
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const shaFile = (file) => sha(readFileSync(resolve(root, file)));
const sourceFiles = (directory) => {
  const found = [];
  const visit = (relative) => {
    for (const entry of readdirSync(resolve(root, relative), { withFileTypes: true })) {
      const file = `${relative}/${entry.name}`;
      if (entry.isDirectory()) visit(file);
      else if (entry.isFile() && /\.(?:[cm]?js|[cm]?ts|tsx?)$/.test(entry.name) && !/\.test\./.test(entry.name)) found.push(file);
    }
  };
  visit(directory);
  return found.sort();
};
const protocolBytes = readFileSync(protocolPath);
const deskBytes = readFileSync(deskPath);
const feedBytes = readFileSync(feedPath);
const protocol = JSON.parse(protocolBytes.toString("utf8"));
const market = JSON.parse(readFileSync(resolve(out, "market-manifest.json"), "utf8"));
if (sha(feedBytes) !== market.feed.sha256 || sha(protocolBytes) !== market.protocol.sha256 || sha(deskBytes) !== market.deskSettings.sha256)
  throw new Error("Frozen feed, protocol or desk settings changed after generation");

const manifests = readdirSync(out)
  .filter((name) => /^run-manifest(?:-attempt-\d+)?\.json$/.test(name))
  .map((name) => ({ path: resolve(out, name), attempt: name === "run-manifest.json" ? 1 : Number(name.match(/attempt-(\d+)/)?.[1] ?? 0) }))
  .sort((a, b) => a.attempt - b.attempt);
const previous = manifests.length ? JSON.parse(readFileSync(manifests.at(-1).path, "utf8")) : null;
if (previous && !["interrupted", "failed"].includes(previous.status))
  throw new Error(`Latest replay attempt is ${previous.status}; preserve it before starting another`);
const attempt = (previous?.attempt ?? manifests.at(-1)?.attempt ?? 0) + 1;
const label = String(attempt).padStart(2, "0");
const manifestPath = resolve(out, attempt === 1 ? "run-manifest.json" : `run-manifest-attempt-${label}.json`);
const logPath = resolve(out, `attempt-${label}.log`);
const dumpPath = resolve(out, `engine-dump-attempt-${label}.json`);
const dbDirectory = resolve(root, "work/research-run");
mkdirSync(dbDirectory, { recursive: true });
const dbPath = resolve(dbDirectory, `engine-attempt-${label}.sqlite`);
const reportPath = resolve(out, `engine-report-attempt-${label}`);
const writeupPath = resolve(out, `summary-attempt-${label}.md`);
if (existsSync(manifestPath) || existsSync(logPath)) throw new Error(`Artifacts for attempt ${label} already exist`);
if (existsSync(dbPath)) throw new Error(`Temporary replay database already exists: ${dbPath}`);

const preflight = spawnSync(process.execPath, ["--experimental-strip-types", "scripts/research-indications-15x7d-preflight.mjs"], {
  cwd: root,
  encoding: "utf8",
  env: { ...process.env, MALLOC_ARENA_MAX: "2", MALLOC_MMAP_THRESHOLD_: "1048576" },
});
writeFileSync(preflightPath, preflight.stdout ?? "");
if (preflight.status !== 0) {
  writeFileSync(resolve(out, "preflight-error.txt"), `${preflight.stderr ?? "preflight failed"}\n`);
  throw new Error(`Replay preflight failed with exit status ${preflight.status}`);
}
const evidence = JSON.parse(preflight.stdout);
const requestedWorkers = Number(process.env.CTS_RESEARCH_WORKERS);
const processingWorkers = Number.isInteger(requestedWorkers) && requestedWorkers > 0 ? requestedWorkers : Math.min(3, poolSize());
if (!workersAvailable()) throw new Error("Replay worker module is unavailable; refusing an in-process policy change");
if (processingWorkers < 1 || processingWorkers > poolSize()) throw new Error(`Requested ${processingWorkers} workers; pool has ${poolSize()}`);

const coreFiles = [
  "scripts/core-session.mjs",
  ...sourceFiles("src/core"),
  ...sourceFiles("shared"),
  ...sourceFiles("scripts/lib"),
];
const researchFiles = [
  "scripts/core-22-symbol-study.mjs",
  "scripts/research-indications-15x7d-data.mjs",
  "scripts/research-indications-15x7d-preflight.mjs",
  "scripts/research-indications-15x7d-run.mjs",
  "scripts/research-indications-15x7d-audit.mjs",
];
const stat = statfsSync(root);
const minStartDiskBytes = 8 * 1024 ** 3;
const minReserveDiskBytes = 3 * 1024 ** 3;
const diskAvailableAtStart = stat.bavail * stat.bsize;
if (diskAvailableAtStart < minStartDiskBytes)
  throw new Error(`Replay needs at least ${minStartDiskBytes} bytes free for its disk-backed SQLite tape store; found ${diskAvailableAtStart}`);
// The exhaustive no-cap matrix needs more wall time when concurrency is reduced to stay inside the 16 GiB cgroup.
const maxWaitMin = 720;
const paperWaitS = 21_600;
const oldSpaceMiB = 12_288;
const memSoftMiB = 7_000;
const memHardMiB = 1_200;
const wf = { stepH: 1 / 60, continuous: true, decisionMin: 1, recordValidation: false };
const args = [
  `--max-old-space-size=${oldSpaceMiB}`,
  "--expose-gc",
  "--experimental-strip-types",
  "--no-warnings",
  "scripts/core-session.mjs",
  "src/core/server/db.server.ts",
  "--feed", feedPath,
  "--symbols", "15",
  "--pre", String(protocol.fitAndWarmup.hours),
  "--run", String(protocol.forwardScoring.hours),
  "--end-at", protocol.dataWindow.toExclusive,
  "--evaluation-from", protocol.fitAndWarmup.from,
  "--selection-hours", String(protocol.fitAndWarmup.hours),
  "--desk", deskPath,
  "--tactics", "all",
  "--signals", "on",
  "--wf", JSON.stringify(wf),
  "--max-wait-min", String(maxWaitMin),
  "--paper-wait-s", String(paperWaitS),
  "--balance", "10000",
  "--sizing", "fixed",
  "--notional", "5",
  "--leverage", "1",
  "--dump", dumpPath,
  "--tape-trades-all",
  "--compress-dump-sidecars",
  "--no-persist-pipeline-tapes",
  "--no-persist-pipeline-results",
  "--db-path", dbPath,
  "--out", reportPath,
  "--writeup", writeupPath,
  "--no-archive",
  "--quiet", "true",
];
const env = {
  ...process.env,
  MALLOC_ARENA_MAX: "2",
  MALLOC_MMAP_THRESHOLD_: "1048576",
  CTS_CORE_HISTORY_MEMORY_MB: "32",
  CTS_HISTORY_CACHE_MB: "64",
  CTS_CORE_MEM_SOFT_MB: String(memSoftMiB),
  CTS_CORE_MEM_HARD_MB: String(memHardMiB),
  CTS_CORE_COMPARE: "0",
  CTS_CORE_LIVE: "0",
  CTS_CORE_WORKERS: String(processingWorkers),
  // The full Base candidate universe and every exact Base-passed downstream set are required. Never retry with fewer lanes.
  CTS_CORE_STRICT_COMPLETE: "1",
  CTS_CORE_TAPE_MEMORY_TRACE: "1",
};
// Reuse only source-worker batches from a known, clean engine revision. The runtime
// additionally keys each batch by its options and exact OHLCV bytes.
delete env.CTS_CORE_BASE_CHECKPOINT_DIR;
delete env.CTS_CORE_BASE_CHECKPOINT_REVISION;
const engineStatus = spawnSync("git", ["status", "--porcelain", "--untracked-files=all", "--",
  "src/core", "shared", "scripts/core-session.mjs", "scripts/lib", "package.json", "package-lock.json"], { cwd: root, encoding: "utf8" });
const revision = spawnSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).stdout?.trim();
const checkpointRevision = process.env.CTS_RESEARCH_BASE_CHECKPOINT_REVISION || revision;
if (!/^[a-f0-9]{40}$/.test(checkpointRevision ?? ""))
  throw new Error("CTS_RESEARCH_BASE_CHECKPOINT_REVISION must be a full Git commit ID");
if (!env.CTS_CORE_WORKER && engineStatus.status === 0 && !engineStatus.stdout.trim() && /^[a-f0-9]{40}$/.test(revision ?? "")) {
  env.CTS_CORE_BASE_CHECKPOINT_DIR = resolve(root, "work/replay-base-checkpoints");
  env.CTS_CORE_BASE_CHECKPOINT_REVISION = checkpointRevision;
}
const record = {
  schema: "cts-indication-research-15-run-v1",
  attempt,
  status: "running",
  startedAt: new Date().toISOString(),
  scoringEligible: false,
  protocolSha256: sha(protocolBytes),
  feedSha256: sha(feedBytes),
  deskSettingsSha256: sha(deskBytes),
  coreSourceSha256: Object.fromEntries(coreFiles.map((file) => [file, shaFile(file)])),
  researchScriptSha256: Object.fromEntries(researchFiles.map((file) => [file, shaFile(file)])),
  rtCost: RT_COST,
  preflight: evidence,
  node: process.version,
  nodeOldSpaceMiB: oldSpaceMiB,
  exposedGc: true,
  memoryGuard: { softMiB: memSoftMiB, hardMiB: memHardMiB },
  allocator: { MALLOC_ARENA_MAX: env.MALLOC_ARENA_MAX, MALLOC_MMAP_THRESHOLD_: env.MALLOC_MMAP_THRESHOLD_ },
  historyMemoryMiB: 32,
  derivedCacheMiB: 64,
  workerPolicy: requestedWorkers > 0 ? "explicit" : "pool-capped-at-three",
  processingWorkers,
  baseCheckpoint: env.CTS_CORE_BASE_CHECKPOINT_REVISION
    ? { revision: env.CTS_CORE_BASE_CHECKPOINT_REVISION, engineRevision: revision, directory: env.CTS_CORE_BASE_CHECKPOINT_DIR }
    : null,
  availableWorkerPool: poolSize(),
  workersAvailable: workersAvailable(),
  oneMinuteCycle: wf,
  resourceBaseline: {
    processRssBytes: process.memoryUsage().rss,
    cgroupCurrentBytes: Number(readFileSync("/sys/fs/cgroup/memory.current", "utf8")),
    cgroupLimitBytes: Number(readFileSync("/sys/fs/cgroup/memory.max", "utf8")),
    diskAvailableBytes: stat.bavail * stat.bsize,
    replayDatabase: {
      path: dbPath,
      storage: "file-backed SQLite, temp_store=FILE; full pipeline retained in memory and the dump; disposable SQLite pipeline result and tape copies omitted",
      reserveBytes: minReserveDiskBytes,
    },
  },
  command: [process.execPath, ...args],
  environment: {
    CTS_CORE_COMPARE: "0",
    CTS_CORE_LIVE: "0",
    CTS_CORE_WORKERS: String(processingWorkers),
    CTS_CORE_STRICT_COMPLETE: "1",
    CTS_CORE_MEM_SOFT_MB: String(memSoftMiB),
    CTS_CORE_MEM_HARD_MB: String(memHardMiB),
    CTS_CORE_TAPE_MEMORY_TRACE: "1",
  },
  log: `attempt-${label}.log`,
  output: { dump: `engine-dump-attempt-${label}.json`, report: `engine-report-attempt-${label}`, writeup: `summary-attempt-${label}.md` },
  results: { postBaseReturnPf: null, validatedCount: null, evaluatedCount: null, validatedPercent: null, executedOrders: null },
};
writeFileSync(manifestPath, `${JSON.stringify(record, null, 2)}\n`, { flag: "wx" });

const stop = new AbortController();
const interrupt = signal => stop.abort(signal);
const interruptSignals = ["SIGINT", "SIGTERM", "SIGHUP"];
for (const signal of interruptSignals) process.on(signal, interrupt);
let exit;
let diskReserveBreached = false;
const diskGuard = setInterval(() => {
  const space = statfsSync(root);
  const available = space.bavail * space.bsize;
  if (available < minReserveDiskBytes) {
    diskReserveBreached = true;
    stop.abort(`temporary disk reserve breached (${available} bytes available)`);
  }
}, 15_000);
try {
  exit = await studyChild(args, logPath, undefined, stop.signal, undefined, env);
} finally {
  clearInterval(diskGuard);
  for (const signal of interruptSignals) process.off(signal, interrupt);
  for (const suffix of ["", "-journal", "-wal", "-shm"]) rmSync(dbPath + suffix, { force: true });
}
record.finishedAt = new Date().toISOString();
record.exitCode = exit.exitCode;
record.signal = stop.signal.reason ?? exit.signal;
const logText = readFileSync(logPath, "utf8");
const heapOom = /FATAL ERROR:.*(?:heap out of memory|Allocation failed)/s.test(logText);
record.status = exit.exitCode === 0 ? "completed" : (exit.interrupted || exit.signal) && !heapOom ? "interrupted" : "failed";
if (exit.spawnError) record.failure = { kind: "engine-spawn-error", message: exit.spawnError };
if (diskReserveBreached) record.failure = { kind: "temporary-disk-reserve-breached", message: String(stop.signal.reason) };
if (heapOom) record.failure = {
  kind: "node-heap-out-of-memory",
  message: "Node failed at the V8 heap limit; no report or scores are eligible.",
};
if (record.status === "completed") {
  record.report = {
    dump: existsSync(dumpPath),
    json: existsSync(`${reportPath}.json`),
    markdown: existsSync(`${reportPath}.md`),
    writeup: existsSync(writeupPath),
  };
}
record.resourceFinal = {
  processRssBytes: process.memoryUsage().rss,
  cgroupCurrentBytes: Number(readFileSync("/sys/fs/cgroup/memory.current", "utf8")),
  cgroupEvents: readFileSync("/sys/fs/cgroup/memory.events", "utf8").trim().split("\n"),
  diskAvailableBytes: statfsSync(root).bavail * statfsSync(root).bsize,
};
const memorySamples = [...logText.matchAll(/\[session-memory\]\s+(\{[^\n]+\})/g)]
  .map((match) => { try { return JSON.parse(match[1]); } catch { return null; } })
  .filter(Boolean);
if (memorySamples.length) record.resourcePeak = {
  sessionSamples: memorySamples.length,
  ...Object.fromEntries(["rssMb", "heapMb", "externalMb", "buffersMb"].map((key) =>
    [key, Math.max(...memorySamples.map((sample) => Number(sample[key]) || 0))])),
};
await writeJsonFile(manifestPath, record);
if (record.status !== "completed") process.exitCode = exit.exitCode ?? 1;
if (record.status === "completed" && record.report.dump && record.report.json) {
  const audited = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings",
    "scripts/research-indications-15x7d-audit.mjs", dumpPath, resolve(out, `audit-attempt-${label}`),
    `${reportPath}.json`], { cwd: root, env, stdio: "inherit" });
  if (audited.error) throw audited.error;
  if (audited.status !== 0) process.exitCode = audited.status ?? 1;
}
process.stdout.write(`${JSON.stringify({ status: record.status, exitCode: record.exitCode, signal: record.signal,
  log: logPath, report: record.report ?? null }, null, 2)}\n`);
