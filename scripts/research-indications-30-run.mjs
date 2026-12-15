#!/usr/bin/env node
// Freeze and execute the uncapped 30-symbol/all-source replay; partial/failed output is never scored.
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { createWriteStream, existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { RT_COST } from "../src/core/model-cost.ts";

const root = resolve(fileURLToPath(import.meta.url), "../..");
const out = resolve(root, "docs/indication-research-30x21d");
const protocolPath = resolve(out, "protocol.json");
const feedPath = resolve(out, "feed-30x21d.json.gz");
const deskPath = resolve(out, "desk-settings.json");
const manifestPath = resolve(out, "run-manifest.json");
const preflightPath = resolve(out, "preflight.json");
const logPath = resolve(out, "attempt-01.log");
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const fileSha = (path) => sha(readFileSync(path));
const protocol = JSON.parse(readFileSync(protocolPath, "utf8"));
if (existsSync(manifestPath)) throw new Error("run-manifest.json already exists; preserve the prior attempt before starting another");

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
  "--dump", resolve(out, "engine-dump.json"),
  "--tape-trades-all",
  "--out", resolve(out, "engine-report"),
  "--writeup", resolve(out, "summary.md"),
  "--no-archive",
  "--quiet", "true",
];
const env = {
  ...process.env,
  MALLOC_ARENA_MAX: "2",
  MALLOC_MMAP_THRESHOLD_: "1048576",
  CTS_CORE_HISTORY_MEMORY_MB: "64",
  CTS_HISTORY_CACHE_MB: "128",
  CTS_CORE_WORKERS: "1",
  CTS_CORE_COMPARE: "0",
  CTS_CORE_LIVE: "0",
};
const record = {
  schema: "cts-indication-research-30-run-v1",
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
  processingWorkers: 1,
  command: [process.execPath, ...args],
  environment: { CTS_CORE_COMPARE: "0", CTS_CORE_LIVE: "0", CTS_CORE_VARIANTS: "default" },
  log: "attempt-01.log",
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
await new Promise((resolveDone) => log.once("finish", resolveDone));
record.finishedAt = new Date().toISOString();
record.exitCode = exit.code;
record.signal = exit.signal;
record.status = exit.code === 0 ? "completed" : exit.signal ? "interrupted" : "failed";
if (record.status === "completed") {
  record.report = {
    dump: existsSync(resolve(out, "engine-dump.json")),
    json: existsSync(resolve(out, "engine-report.json")),
    markdown: existsSync(resolve(out, "engine-report.md")),
    writeup: existsSync(resolve(out, "summary.md")),
  };
}
writeFileSync(manifestPath, `${JSON.stringify(record, null, 2)}\n`);
process.stdout.write(`${JSON.stringify({ status: record.status, exitCode: exit.code, signal: exit.signal, log: logPath, report: record.report ?? null }, null, 2)}\n`);
process.exitCode = exit.code ?? (exit.signal ? 128 : 1);
