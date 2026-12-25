// Runs several settings and variants of scripts/core-session.mjs over several non-overlapping windows of one
// recorded feed and prints one table: executed orders and unit PF per window, and on how many windows a row
// beats the baseline. A default is only worth changing when it wins on most windows it was not chosen on.
//   node scripts/sim-matrix.mjs spec.json
// spec = { feed, outDir, symbols, preH, runH, ends: [ISO], signals: "on"|"off", toggles: {},
//          settings: { "<run name>": {settings patch} }, variants: [{id,label,patch}] }
// The first entry of `settings` is the baseline; `variants` (walk-forward option patches on the same tapes) run on
// the baseline only. Existing session logs in outDir are reused, so an interrupted matrix continues.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const spec = JSON.parse(readFileSync(process.argv[2], "utf8"));
const session = join(dirname(fileURLToPath(import.meta.url)), "core-session.mjs");
const H = 3_600_000;
mkdirSync(spec.outDir, { recursive: true });

const LINE = /^\s+\[\d+\/\d+\] (.+?) · (\d+) orders · PF ([\d.]+|∞|n\/a|—) · net (-?[\d.]+) %/gm;
const rows = new Map(); // row name -> per window {n, pf, net}
const names = Object.keys(spec.settings);
for (const [wi, end] of spec.ends.entries()) {
  for (const [si, name] of names.entries()) {
    const dir = join(spec.outDir, `w${wi + 1}-${name}`);
    const log = `${dir}.log`;
    const variants = si === 0 && spec.variants?.length ? spec.variants : null;
    const done = existsSync(log) && readFileSync(log, "utf8").includes("\nchecks: ");
    if (!done) {
      mkdirSync(dir, { recursive: true });
      const from = new Date(Date.parse(end) - (spec.preH + spec.runH) * H).toISOString();
      const fd = openSync(log, "w");
      const r = spawnSync(
        process.execPath,
        [
          "--experimental-strip-types", "--no-warnings", "--max-old-space-size=6000", session,
          "--feed", spec.feed, "--end-at", end, "--evaluation-from", from,
          "--symbols", String(spec.symbols), "--pre", String(spec.preH), "--run", String(spec.runH),
          "--signals", spec.signals ?? "off", "--no-archive", "--quiet", "true",
          "--toggles", JSON.stringify(spec.toggles), "--settings", JSON.stringify(spec.settings[name]),
          "--out", join(dir, "session"), "--html", join(dir, "html"), "--dump", join(dir, "raw.json"),
          "--max-wait-min", "300",
        ],
        {
          stdio: ["ignore", fd, fd],
          env: {
            ...process.env,
            MALLOC_ARENA_MAX: "2",
            MALLOC_MMAP_THRESHOLD_: "1048576",
            // without extra variants: no variant runs at all (the built-in list is not part of the matrix)
            CTS_CORE_VARIANTS: variants ? "1" : "0",
            CTS_CORE_VARIANTS_EXTRA: variants ? JSON.stringify(variants) : "",
          },
        },
      );
      if (r.status !== 0) console.error(`w${wi + 1} ${name}: session exited ${r.status ?? r.signal} (see ${log})`);
    }
    const text = readFileSync(log, "utf8");
    // under memory pressure the engine drops Micro, Minimal and Low-Range and retries: such a run is not comparable
    if (/compute aborted/.test(text)) {
      console.error(`w${wi + 1} ${name}: compute aborted on memory, ranges were dropped — not counted (${log})`);
      renameSync(log, `${log}.aborted`);
      continue;
    }
    const put = (row, v) => {
      if (!rows.has(row)) rows.set(row, []);
      rows.get(row)[wi] = v;
    };
    let found = 0;
    for (const m of text.matchAll(LINE)) {
      put(m[1] === "baseline" ? name : m[1], { n: +m[2], pf: +m[3], net: +m[4] });
      found++;
    }
    if (!found) {
      // no variant runs: read the dump's executed orders
      const { readSessionDump } = await import("./lib/session-dump.mjs");
      const { modeledUnitReturn } = await import("../src/core/metrics/stats.ts");
      if (existsSync(join(dir, "raw.json"))) {
        const dump = await readSessionDump(join(dir, "raw.json"));
        let n = 0, gp = 0, gl = 0;
        for await (const t of dump.trades) {
          const u = modeledUnitReturn(t);
          n++;
          if (u > 0) gp += u;
          else gl -= u;
        }
        put(name, { n, pf: gl ? gp / gl : NaN, net: (gp - gl) * 100 });
        // the dump reads its trades from the run's side stores: drop them only after reading, keep the baseline's
        if (si > 0)
          for (const f of readdirSync(dir))
            if (/^session-(items|tapes)-/.test(f)) rmSync(join(dir, f), { recursive: true, force: true });
      }
    }
    console.error(`w${wi + 1} ${name} done`);
  }
}

const base = rows.get(names[0]) ?? [];
const head = spec.ends.map((e, i) => `w${i + 1} to ${e.slice(5, 10)}`);
console.log(["row".padEnd(34), ...head.map((h) => h.padStart(16)), "beats baseline"].join(" | "));
for (const [row, v] of rows) {
  const wins = spec.ends.filter((_, i) => v[i] && base[i] && v[i].pf > base[i].pf).length;
  console.log(
    [
      row.padEnd(34),
      ...spec.ends.map((_, i) => (v[i] ? `${v[i].pf.toFixed(2)} (${v[i].n})` : "—").padStart(16)),
      row === names[0] ? "" : `${wins}/${spec.ends.length}`,
    ].join(" | "),
  );
}
writeFileSync(join(spec.outDir, "matrix.json"), JSON.stringify({ spec, rows: Object.fromEntries(rows) }, null, 1));
