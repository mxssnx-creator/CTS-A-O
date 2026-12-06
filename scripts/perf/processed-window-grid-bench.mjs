// node --experimental-strip-types --no-warnings scripts/perf/processed-window-grid-bench.mjs [repository-root] [contexts]
// A dense signed grid with shared and split parent histories. Compare hashes before comparing timings.
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const root = resolve(process.argv[2] ?? '.');
const dir = path => pathToFileURL(resolve(root, 'src/core/sim', path)).href;
const [{ ProcessedWindowGridReplay }, { defaultProcessedWindowGrid }] = await Promise.all([
  import(dir('processed-window-grid.ts')), import(dir('processed-replay.ts')),
]);
const count = Number(process.argv[3] ?? 8);
if (!Number.isSafeInteger(count) || count < 1) throw new RangeError('context count must be a positive integer');
const replay = new ProcessedWindowGridReplay({ validationN: 12, realN: 12, execN: 12, reportDetail: 'summary',
  windowGrid: defaultProcessedWindowGrid(), autoPf: { mode: 'independent', ratio: 4 } });
let at = 1_000_000;
const start = performance.now();
const entryCpu = process.cpuUsage();
const rows = Array.from({ length: count }, (_, i) => ({ tp: { id: `row${i}`, kind: 'normal', ind: 'ema-9-21@m1' },
  symbol: `S${i}-USDT`, side: i % 2 ? -1 : 1, minPf: 1.15, baseAt: () => () => true }));
const receipts = [];
for (let sample = 0; sample < 180; sample++) {
  for (const { tp, symbol, side, minPf } of rows) {
    const base = (b) => (sample + b.long + 13*b.short + 19*b.minimal + (b.shortPolarity === 'negative' ? 3 : 0)) % 43 !== 0;
    at += 100;
    const preview = replay.preview(tp, symbol, side, at, minPf, base);
    if (!preview) continue;
    const open = replay.enter(tp, symbol, side, at, minPf, base);
    receipts.push(open);
    replay.settle(open, at + 1, sample % 13 === 4 ? -.005 : sample % 47 === 9 ? null : .014 + .001 * (sample % 5));
  }
}
const entryMs = performance.now() - start;
const entryCpuUs = process.cpuUsage(entryCpu);
const began = performance.now();
const reportCpu = process.cpuUsage();
const snapshots = [], runs = [];
let maxSlice = 0, slices = 0;
for (let repeat = 0; repeat < 7; repeat++) {
  const t = performance.now();
  const g = replay.reportGen(at + 1 + repeat % 2, () => rows);
  while (true) {
    const tick = performance.now();
    const r = g.next();
    maxSlice = Math.max(maxSlice, performance.now() - tick);
    if (r.done) { snapshots.push(r.value); break; }
    slices++;
  }
  runs.push(performance.now() - t);
}
const sha = x => createHash('sha256').update(JSON.stringify(x)).digest('hex');
const reportCpuUs = process.cpuUsage(reportCpu);
console.log(JSON.stringify({
  entryMs,
  entryCpuMs: (entryCpuUs.user + entryCpuUs.system) / 1000,
  medianReportMs: runs.sort((a, b) => a - b).at(3),
  totalReportMs: performance.now() - began,
  reportCpuMs: (reportCpuUs.user + reportCpuUs.system) / 1000,
  maxSlice, slices,
  peakRssMiB: process.resourceUsage().maxRSS / 1024,
  reportHash: sha(snapshots),
  receiptHash: sha(receipts),
  qualified: ['validation', 'real', 'exec'].map(stage => snapshots.at(-1)[stage].qualified),
  execContexts: snapshots.at(-1).exec.contexts,
}));
