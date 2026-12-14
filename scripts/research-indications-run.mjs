#!/usr/bin/env node
// Reproduce the frozen 20-symbol, 21-day discovery replay with the exact source identities and stage policy.
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { spawn } from "node:child_process";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { relative, resolve } from "node:path";
import { DEFAULT_SETTINGS } from "../src/core/config.ts";
import { INDICATION_KINDS } from "../src/core/domain/types.ts";
import { INDICATION_BY_ID } from "../src/core/indications/registry.ts";
import { RESEARCH6_IDS } from "../src/core/indications/research6.ts";
import { RT_COST } from "../src/core/model-cost.ts";

const root = resolve("docs/indication-research-20261214");
const protocolPath = resolve(root, "protocol.json");
const feedPath = resolve(root, "feed-20x21d.json.gz");
// Exhaustive cohorts are executed one indication family at a time across the complete symbol universe.
// This changes batching only; every family, symbol, source, lane, strategy, range and config is evaluated.
const nodeOldSpaceMb = 8192;
const hash = (value) => createHash("sha256").update(value).digest("hex");
const protocol = JSON.parse(await readFile(protocolPath, "utf8"));
const feed = await readFile(feedPath);
const families = ["pattern", "fibonacci", "forecast", "geometry", "confluence", "trend"];
const settings = {
  // Family-specific disabledKinds is applied per run; complete processing expands its registered identities and sets.
  // RESEARCH6_IDS remains the exact target cohort; pre-existing members of the selected family are comparators.
  focus: [],
  disabledKinds: [],
  tfs: [1, 5, 15, 30],
  // Keep the Last-N cohort exact: config × symbol × direction, through Base, Main, Real and Exec.
  gates: { positionWindows: { scope: "context" } },
  toggles: { normal: true, trailing: true, exit: true, block: true, blockActive: true, dca: true, dcaActive: true, axis: true },
  exitStrategy: { ...DEFAULT_SETTINGS.exitStrategy, enabled: true },
  signals: { enabled: false },
  refineTop: 0,
  mainTop: 0,
  evalTop: 0,
  armTop: 40,
  grid: {
    completeProcessing: true,
    allSets: true,
    baseTargets: false,
    baseRanges: false,
  },
};
const wf = {
  completeProcessing: true,
  causalBase: true,
  maxPositions: 0,
  maxOpen: 0,
  maxPerSymbol: 0,
  maxPerSide: 0,
  processedStages: { validationN: 12, realN: 12, execN: 12, tpDrawdownHours: [12, 20, 40] },
};
const run = {
  schema: "cts-indication-research-run-v1",
  startedAt: new Date().toISOString(),
  protocolSha256: hash(await readFile(protocolPath)),
  feedSha256: hash(feed),
  scriptSha256: hash(await readFile(new URL(import.meta.url))),
  engineScriptSha256: hash(await readFile(resolve("scripts/core-session.mjs"))),
  indicationSourceSha256: hash(await readFile(resolve("src/core/indications/research6.ts"))),
  cost: RT_COST,
  runtimeMemory: { nodeOldSpaceMb, mallocArenaMax: 2, mallocMmapThreshold: 1048576 },
  identityCount: RESEARCH6_IDS.length,
  identities: RESEARCH6_IDS,
  families,
  symbols: protocol.universe,
  priorAttempts: ["attempt-01-default-heap.json", "attempt-02-8gb-default-scope.json", "attempt-03-single-symbol-allfamilies.json"],
  familyRuns: [],
  settings,
  walkForward: wf,
  batching: "sequential one-family runs across all symbols; per-config validation is independent and Last-N scope is config × symbol × direction",
  outputs: { dumps: "engine-dumps/<family>.json (+ checksummed sidecars)", reports: "engine-reports/<family>.json/.md" },
  status: "running",
};
const manifestPath = resolve(root, "run-manifest.json");
const writeManifest = () => writeFile(manifestPath, JSON.stringify(run, null, 2) + "\n");
const hashFile = (path) => new Promise((ok, fail) => {
  const digest = createHash("sha256");
  const stream = createReadStream(path);
  stream.on("data", (part) => digest.update(part));
  stream.once("error", fail);
  stream.once("end", () => ok(digest.digest("hex")));
});
const runOne = (args) => new Promise((ok, fail) => {
  const child = spawn(process.execPath, args, {
    stdio: "inherit",
    env: {
      ...process.env,
      CTS_CORE_VARIANTS: "0", CTS_CORE_AUTOSTART: "0", CTS_CORE_STATE: "off",
      MALLOC_ARENA_MAX: "2", MALLOC_MMAP_THRESHOLD_: "1048576",
    },
  });
  child.once("error", fail);
  child.once("exit", (status, signal) => ok(status ?? (signal ? 1 : 0)));
});

await mkdir(resolve(root, "engine-dumps"), { recursive: true });
await mkdir(resolve(root, "engine-reports"), { recursive: true });
await writeManifest();
for (const family of families) {
  const dumpPath = resolve(root, "engine-dumps", `${family}.json`);
  const reportPath = resolve(root, "engine-reports", family);
  const familySettings = {
    ...settings,
    disabledKinds: INDICATION_KINDS.filter((kind) => kind !== family),
  };
  const args = [
    `--max-old-space-size=${nodeOldSpaceMb}`, "--experimental-strip-types", "--no-warnings", "scripts/core-session.mjs",
    "--feed", feedPath,
    "--symbols", String(protocol.universe.length),
    "--pre", "168",
    "--run", "336",
    "--end-at", "2026-12-14T00:00:00Z",
    "--evaluation-from", "2026-11-30T00:00:00Z",
    "--signals", "off",
    "--settings", JSON.stringify(familySettings),
    "--wf", JSON.stringify(wf),
    "--dump", dumpPath,
    "--tape-trades-all",
    "--out", reportPath,
    "--no-archive",
    "--quiet", "true",
  ];
  const item = { family, symbols: protocol.universe.length, targetIdentities: RESEARCH6_IDS.filter((id) => INDICATION_BY_ID.get(id)?.kind === family).length,
    startedAt: new Date().toISOString(), status: "running", command: [process.execPath, ...args] };
  run.familyRuns.push(item);
  await writeManifest();
  const code = await runOne(args);
  item.finishedAt = new Date().toISOString();
  item.exitCode = code;
  item.status = code === 0 ? "complete" : "failed";
  if (code === 0) {
    for (const [kind, path] of [["dump", dumpPath], ["reportJson", `${reportPath}.json`], ["reportMarkdown", `${reportPath}.md`]]) {
      item[kind] = { path: relative(root, path), bytes: (await stat(path)).size, sha256: await hashFile(path) };
    }
  }
  await writeManifest();
  if (code !== 0) {
    run.status = "failed";
    run.failedFamily = family;
    run.exitCode = code;
    await writeManifest();
    process.exitCode = code;
    break;
  }
}
if (run.familyRuns.length === families.length && run.familyRuns.every((x) => x.status === "complete")) {
  run.status = "complete";
  run.exitCode = 0;
}
run.finishedAt = new Date().toISOString();
await writeManifest();
