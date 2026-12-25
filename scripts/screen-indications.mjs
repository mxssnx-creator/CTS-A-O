// Screens every default-focus entry (bot|indication@lane) on a recorded 1m feed, with the engine's own signal and
// fill simulation at a few fixed protects (no stage gating, no Last-N): which entries make money after cost at all.
//   node --experimental-strip-types --no-warnings scripts/screen-indications.mjs --feed F --symbols 8 --end ISO --out J
// Three periods: "sel1" / "sel2" = the two halves of the last --days (10), "conf" = the --confirm (8) days before.
// An entry passes a protect when its pooled unit PF is above 1 in every period with at least --min closes each.
import { readFileSync, writeFileSync } from "node:fs";

const arg = (k, d) => {
  const i = process.argv.indexOf(`--${k}`);
  return i >= 0 ? process.argv[i + 1] : d;
};
const src = (p) => import(`../src/core/${p}`);
const { barsFromCandles, resample } = await src("market/bars.ts");
const { makeUniverse, evaluationSignal, seriesOf, laneProtect } = await src("pipeline/pipeline.ts");
const { entrySignal } = await src("bots/bots.ts");
const { cappedExecution } = await src("sim/capped-execution.ts");
const { simulate, splitSides } = await src("sim/backtest.ts");
const { tacticCooldown } = await src("indications/filters.ts");
const { baseFocus } = await src("server/runtime.server.ts");
const { DEFAULT_SETTINGS } = await src("config.ts");

const DAY = 86_400_000;
const end = Date.parse(arg("end"));
const days = +arg("days", 10);
const confirmDays = +arg("confirm", 8);
const minCloses = +arg("min", 20);
const cost = +arg("cost", 0.001);
const from = end - days * DAY;
const confFrom = from - confirmDays * DAY;
const feed = JSON.parse(readFileSync(arg("feed"), "utf8"));
const symbols = [...new Set(Object.keys(feed.candles).map((k) => k.split("|")[0]))].slice(0, +arg("symbols", 8));

const lanes = DEFAULT_SETTINGS.tfs?.length ? DEFAULT_SETTINGS.tfs : [1, 5, 15, 30];
const barsAll = [];
for (const sym of symbols) {
  const base = feed.candles[`${sym}|1`].filter((c) => c.t >= confFrom - DAY && c.t < end);
  for (const tf of new Set([1, ...lanes])) {
    const cs = tf === 1 ? base : resample(base, 1, tf);
    if (cs.length > 2) barsAll.push(barsFromCandles(sym, tf, cs));
  }
}
// take-profit / stop distances of the four ranges, fixed holds in 15m-lane bars (scaled per lane by laneProtect)
const protects = {
  "tp0.6": { tp: 0.006, sl: 0.0072, trail: 0, hold: 16 },
  "tp2": { tp: 0.02, sl: 0.024, trail: 0, hold: 32 },
  "tp3.5": { tp: 0.035, sl: 0.035, trail: 0, hold: 64 },
  "tp5": { tp: 0.05, sl: 0.05, trail: 0, hold: 96 },
  "trail": { tp: 0.035, sl: 0.035, trail: 0.014, hold: 64 },
};
const periodOf = (t) => (t >= from + (days / 2) * DAY ? 2 : t >= from ? 1 : 0);
const focus = baseFocus(DEFAULT_SETTINGS);
const only = arg("limit") ? focus.slice(0, +arg("limit")) : focus;
const tactics = DEFAULT_SETTINGS.tactics;
const cooldown = tacticCooldown(tactics);
const result = {};
const errors = {};
let u;
const t0 = Date.now();
for (let i = 0; i < only.length; i++) {
  // a fresh universe per slice keeps the indicator caches bounded
  if (i % 64 === 0) u = makeUniverse(barsAll, confFrom);
  const [bot, ind] = only[i].split("|");
  const acc = Object.fromEntries(Object.keys(protects).map((k) => [k, [0, 1, 2].map(() => [0, 0, 0])]));
  try {
    for (const s of seriesOf(u, ind)) {
      const raw = entrySignal(bot, ind, u.caches[s], tactics);
      if (!raw) continue;
      for (const sg of splitSides(evaluationSignal(u, u.bars[s], raw))) {
        for (const [name, ref] of Object.entries(protects)) {
          const p = laneProtect(ref, ind);
          if (p.hold < 1) continue;
          const view = cappedExecution(u, s, sg, p, cooldown);
          const res = simulate(only[i], view.bars, view.signal, view.protect, { cost, cooldown: view.cooldown });
          for (const t of res.trades) {
            if (t.exitT >= end) continue;
            const a = acc[name][periodOf(t.entryT)];
            a[0]++;
            if (t.r > 0) a[1] += t.r;
            else a[2] -= t.r;
          }
        }
      }
    }
  } catch (e) {
    errors[only[i]] = String(e.message).slice(0, 100);
    continue;
  }
  const rows = {};
  let pass = false;
  for (const [name, a] of Object.entries(acc)) {
    const pf = a.map(([, gp, gl]) => (gl ? gp / gl : 0));
    const ok = a.every(([n], k) => n >= minCloses && pf[k] > 1);
    pass ||= ok;
    rows[name] = { conf: [a[0][0], +pf[0].toFixed(3)], sel1: [a[1][0], +pf[1].toFixed(3)], sel2: [a[2][0], +pf[2].toFixed(3)], ok };
  }
  result[only[i]] = { pass, closes: Object.values(acc).reduce((x, a) => x + a[0][0] + a[1][0] + a[2][0], 0), rows };
  if (i % 100 === 99) console.error(`${i + 1}/${only.length} · ${Math.round((Date.now() - t0) / 1000)} s · rss ${Math.round(process.memoryUsage().rss / 1e6)} MB`);
}
const ids = Object.keys(result);
const summary = {
  symbols, end: new Date(end).toISOString(), days, confirmDays, cost, minCloses,
  entries: ids.length,
  traded: ids.filter((k) => result[k].closes > 0).length,
  passed: ids.filter((k) => result[k].pass).length,
  errors: Object.keys(errors).length,
};
writeFileSync(arg("out", "screen.json"), JSON.stringify({ summary, result, errors }));
console.log(JSON.stringify(summary));
process.exit(0);
