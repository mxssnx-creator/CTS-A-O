#!/usr/bin/env node
// N consecutive 24 h sessions (each with its own 24 h pre-history and its own Base selection, as the measured 24 h
// runs), over one window of N days. Public BingX 1m klines only: nothing is traded.
//
//   node --experimental-strip-types --no-warnings scripts/sim-multiday.mjs collect --end 2026-12-24T16:00:00Z \
//     --days 14 --symbols 30 --desk desk.json --work runs/sim14d
//   node --experimental-strip-types --no-warnings scripts/sim-multiday.mjs run --work runs/sim14d [--jobs 2] [--only 1,2]
//
// Universe: ranked at each day's trade start (1 h volatility of the bars closed by then), the desk's forced symbols
// first — no look-ahead. The pool itself is today's liquid symbols (a delisted symbol is not in it).
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, createWriteStream } from "node:fs";
import { gunzipSync, gzipSync } from "node:zlib";
import { once } from "node:events";

process.env.CTS_CORE_STATE = "off";
process.env.CTS_CORE_AUTOSTART = "0";

const argv = process.argv.slice(2);
const cmd = argv[0];
const arg = (k, d) => {
  const i = argv.indexOf(`--${k}`);
  return i >= 0 ? argv[i + 1] : d;
};
const H = 3_600_000;
const work = arg("work", "runs/sim-multiday");
mkdirSync(`${work}/raw`, { recursive: true });
const writeGz = (file, value) => {
  writeFileSync(`${file}.tmp`, gzipSync(JSON.stringify(value), { level: 1 }));
  renameSync(`${file}.tmp`, file);
};
const readGz = (file) => JSON.parse(gunzipSync(readFileSync(file)).toString("utf8"));

async function collect() {
  const bx = await import("../src/core/market/bingx.ts");
  const rtm = await import("../src/core/server/runtime.server.ts");
  const { CoreDb } = await import("../src/core/server/db.server.ts");
  const end = Date.parse(arg("end"));
  const days = Number(arg("days", 14));
  const n = Number(arg("symbols", 30));
  const desk = JSON.parse(readFileSync(arg("desk"), "utf8"));
  if (!Number.isFinite(end) || end % H) throw new Error("--end needs a full UTC hour");

  // the history a 24 h session of this desk reads
  const rt = new rtm.CoreRuntime(new CoreDb(":memory:"), { symbols: n }, { market: "bingx", replay: true, priceStream: null });
  rt.updateSettings(desk.settings ?? {});
  rt.updateSettings({ symbols: n });
  rt.updateSettings({}, { causalBase: true, ...desk.wf, preH: 24, simH: 24 });
  const historyH = Math.ceil((rtm.marketHistoryBars(rt.settings, rt.wf) * rt.settings.tfMin) / 60);
  const forced = desk.settings?.forceSymbols ?? [];
  rt.dispose();

  const metaFile = `${work}/meta.json`;
  const meta = existsSync(metaFile)
    ? JSON.parse(readFileSync(metaFile, "utf8"))
    : { end, days, n, historyH, tickers: await bx.fetchTickers() };
  if (meta.end !== end || meta.days !== days || meta.n !== n) throw new Error(`${work} holds another window`);
  writeFileSync(metaFile, JSON.stringify(meta));

  // bars with t in [fromT, toT), paged backwards, as compact rows; cached per symbol
  const series = async (sym, tf, fromT, toT) => {
    const file = `${work}/raw/${sym}-${tf}.json.gz`;
    if (existsSync(file)) return readGz(file);
    // paged here, not through fetchHistory: a rate limit (BingX 100410) then repeats one page, not the whole series
    const tfMs = tf * 60_000;
    const rows = [];
    for (let endT = toT - 1; endT >= fromT; ) {
      let cs;
      for (let attempt = 1; !cs; attempt++) {
        try {
          cs = await bx.fetchKlines(sym, tf, { startT: Math.max(fromT, endT - 1440 * tfMs + 1), endT, limit: 1440, nowT: toT, gapMs: 600 });
        } catch (e) {
          // only a rate limit or a network fault is worth repeating: a symbol the venue does not serve has no bars
          if (/BingX (?!100410)\d+/.test(String(e.message))) {
            process.stderr.write(`${sym} ${tf}m: ${e.message}\n`);
            cs = [];
            break;
          }
          if (attempt >= 40) throw e;
          await new Promise((r) => setTimeout(r, Math.min(60_000, 5000 * attempt)));
        }
      }
      if (!cs.length) break;
      for (let i = cs.length - 1; i >= 0; i--) if (cs[i].t >= fromT) rows.push([cs[i].t, cs[i].o, cs[i].h, cs[i].l, cs[i].c, cs[i].v]);
      endT = cs[0].t - 1;
    }
    rows.reverse();
    writeGz(file, rows);
    return rows;
  };
  const candle = ([t, o, h, l, c, v]) => ({ t, o, h, l, c, v });
  const pool = (await bx.rankUniverse(meta.tickers, 150, "volume")).concat(forced);
  const firstT = end - days * 24 * H;
  const hourly = new Map();
  let done = 0;
  for (const sym of new Set(pool)) {
    hourly.set(sym, await series(sym, 60, firstT - 72 * H, end));
    if (++done % 25 === 0) process.stderr.write(`1h ${done}/${new Set(pool).size}\n`);
  }
  const klines = async (sym, tf, opt = {}) => {
    const cut = Math.min(opt.nowT ?? Infinity, opt.endT ?? Infinity);
    const rows = (hourly.get(sym) ?? []).filter((r) => r[0] >= (opt.startT ?? 0) && r[0] + tf * 60_000 <= cut + 1);
    return rows.slice(-(opt.limit ?? rows.length)).map(candle);
  };
  meta.plan = [];
  for (let d = 0; d < days; d++) {
    const t0 = firstT + d * 24 * H;
    // a symbol without the day's full history is left out before ranking (not yet listed then)
    const listed = meta.tickers.filter((t) => (hourly.get(t.sym)?.[0]?.[0] ?? Infinity) <= t0 - 48 * H);
    const ranked = await bx.rankUniverse(listed, n * 2, "volatility1h", klines, t0);
    meta.plan.push({ day: d + 1, startT: t0, endT: t0 + 24 * H, symbols: bx.forceSymbols(ranked, forced, n) });
  }
  const union = [...new Set(meta.plan.flatMap((p) => p.symbols))];
  process.stderr.write(`universe union ${union.length} symbols, history ${historyH} h\n`);
  const fromT = firstT - historyH * H;
  done = 0;
  for (const sym of union) {
    await series(sym, 1, fromT, end);
    if (++done % 10 === 0) process.stderr.write(`1m ${done}/${union.length}\n`);
  }

  // one feed per day (the session's --feed format): only that day's symbols and bars
  for (const p of meta.plan) {
    const file = `${work}/feed-${String(p.day).padStart(2, "0")}.json.gz`;
    const tmp = `${file}.tmp`;
    const gz = (await import("node:zlib")).createGzip({ level: 1 });
    const out = createWriteStream(tmp);
    gz.pipe(out);
    const put = async (s) => {
      if (!gz.write(s)) await once(gz, "drain");
    };
    const tickers = p.symbols.map((s) => meta.tickers.find((t) => t.sym === s) ?? { sym: s, last: 1, quoteVol: 1e7, changePct: 0 });
    await put(`{"tickers":${JSON.stringify(tickers)},"candles":{`);
    let first = true;
    for (const sym of p.symbols) {
      for (const tf of [1, 60]) {
        const from = tf === 1 ? p.startT - historyH * H : p.startT - 72 * H;
        const rows = (tf === 1 ? await series(sym, 1, fromT, end) : hourly.get(sym) ?? (await series(sym, 60, firstT - 72 * H, end)))
          .filter((r) => r[0] >= from && r[0] + tf * 60_000 <= p.endT);
        await put(`${first ? "" : ","}${JSON.stringify(`${sym}|${tf}`)}:${JSON.stringify(rows.map(candle))}`);
        first = false;
      }
    }
    gz.end("}}");
    await once(out, "finish");
    renameSync(tmp, file);
    process.stderr.write(`feed day ${p.day}/${days}\n`);
  }
  writeFileSync(metaFile, JSON.stringify(meta));
}

async function run() {
  const meta = JSON.parse(readFileSync(`${work}/meta.json`, "utf8"));
  const desk = JSON.parse(readFileSync(arg("desk"), "utf8"));
  const jobs = Number(arg("jobs", 1));
  const only = arg("only")?.split(",").map(Number);
  const queue = meta.plan.filter((p) => !only || only.includes(p.day));
  const one = async (p) => {
    const id = String(p.day).padStart(2, "0");
    const dump = `${work}/day-${id}.dump.json`;
    if (existsSync(`${work}/day-${id}.ok`)) return;
    const deskFile = `${work}/desk-${id}.json`;
    writeFileSync(deskFile, JSON.stringify({ ...desk, settings: { ...desk.settings, forceSymbols: p.symbols } }));
    const log = createWriteStream(`${work}/day-${id}.log`);
    await once(log, "open");
    const t0 = Date.now();
    const child = spawn(
      process.execPath,
      ["--max-old-space-size=7168", "--expose-gc", "--experimental-strip-types", "--no-warnings",
        "scripts/core-session.mjs", "--feed", `${work}/feed-${id}.json.gz`, "--end-at", new Date(p.endT).toISOString(),
        "--symbols", String(meta.n), "--pre", "24", "--run", "24", "--desk", deskFile, "--balance", "10",
        "--pct", "0.02", "--leverage", "10", "--no-archive", "--quiet", "true", "--out", `${work}/day-${id}`,
        "--dump", dump],
      {
        env: { MALLOC_ARENA_MAX: "2", MALLOC_MMAP_THRESHOLD_: "1048576", CTS_CORE_VARIANTS: "0", ...process.env },
        stdio: ["ignore", log, log],
      },
    );
    const [code] = await once(child, "close");
    process.stderr.write(`day ${p.day}: exit ${code} after ${Math.round((Date.now() - t0) / 1000)} s\n`);
    if (code === 0) writeFileSync(`${work}/day-${id}.ok`, "");
    else process.exitCode = 1;
  };
  await Promise.all(
    Array.from({ length: jobs }, async () => {
      for (let p; (p = queue.shift()); ) await one(p);
    }),
  );
}

function report() {
  const meta = JSON.parse(readFileSync(`${work}/meta.json`, "utf8"));
  const sum = () => ({ n: 0, gp: 0, gl: 0 });
  const add = (a, r) => {
    a.n++;
    if (r > 0) a.gp += r;
    else a.gl -= r;
  };
  const pf = (a) => (a.gl ? (a.gp / a.gl).toFixed(2) : a.gp ? "no loss" : "–");
  const pct = (x) => `${x >= 0 ? "+" : ""}${x.toFixed(2)} %`;
  const total = sum(), withOpen = sum(), open = sum();
  const groups = { range: new Map(), type: new Map(), side: new Map() };
  const group = (by, key, r) => {
    let a = groups[by].get(key);
    if (!a) groups[by].set(key, (a = sum()));
    add(a, r);
  };
  const days = [];
  let closedBalance = 10, equity = 10, green = 0, checksOk = 0, checksAll = 0;
  for (const p of meta.plan) {
    const id = String(p.day).padStart(2, "0");
    if (!existsSync(`${work}/day-${id}.ok`)) continue;
    const dump = JSON.parse(readFileSync(`${work}/day-${id}.dump.json`, "utf8"));
    const rows = dump.arraySidecars?.trades
      ? dump.arraySidecars.trades.chunks.flatMap((c) =>
          readFileSync(`${work}/${c.path}`, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)[2]),
        )
      : dump.trades;
    const day = sum(), dayOpen = sum();
    for (const t of rows) {
      const r = t.unitR ?? t.r;
      add(day, r);
      add(total, r);
      add(withOpen, r);
      group("range", /\|(mc|mn|mp|sh|gn|lg|lr)(\||$)/.exec(t.cfg)?.[1] ?? (t.cfg.split("|")[1]?.startsWith("sig") ? "signals" : "wide"), r);
      group("type", t.kind ?? "?", r);
      group("side", t.side > 0 ? "long" : "short", r);
    }
    for (const t of dump.openEnd) {
      const r = t.unitR ?? t.mtmR;
      add(dayOpen, r);
      add(open, r);
      add(withOpen, r);
    }
    const md = readFileSync(`${work}/day-${id}.md`, "utf8");
    const money = /balance \$([\d.,]+) → \$([\d.,]+).*?equity at end \$([\d.,-]+)/.exec(md);
    if (!money) throw new Error(`day ${p.day}: no sized result in its report`);
    const [from, to, end] = money.slice(1).map((x) => Number(x.replaceAll(",", "")));
    // each day starts from 10.00; sizing is a share of the realized balance, so days chain by their ratio
    equity = closedBalance * (end / from);
    closedBalance *= to / from;
    if (to > from) green++;
    const checks = /checks: (\d+)\/(\d+) ok/.exec(readFileSync(`${work}/day-${id}.log`, "utf8"));
    if (checks) {
      checksOk += Number(checks[1]);
      checksAll += Number(checks[2]);
    }
    days.push(
      `| ${new Date(p.startT).toISOString().slice(0, 16).replace("T", " ")} | ${day.n} | ${pf(day)} | ${pct((day.gp - day.gl) * 100)} | ` +
        `${dayOpen.n} | ${pct((dayOpen.gp - dayOpen.gl) * 100)} | ${pct((to / from - 1) * 100)} | ${pct((end / from - 1) * 100)} |`,
    );
  }
  const table = (name, map) => [
    `| ${name} | orders | unit PF | net |`,
    "|---|---:|---:|---:|",
    ...[...map].sort((a, b) => b[1].n - a[1].n).map(([k, a]) => `| ${k} | ${a.n} | ${pf(a)} | ${pct((a.gp - a.gl) * 100)} |`),
  ];
  process.stdout.write(
    [
      `Days: ${days.length} of ${meta.plan.length} · consistency checks ${checksOk}/${checksAll}`,
      "",
      `Closed orders: ${total.n} · unit PF ${pf(total)} · net ${pct((total.gp - total.gl) * 100)} (sum of order returns)`,
      `Open at each day's end (marked to market): ${open.n} · net ${pct((open.gp - open.gl) * 100)}`,
      `Closed and open together: ${withOpen.n} · unit PF ${pf(withOpen)} · net ${pct((withOpen.gp - withOpen.gl) * 100)}`,
      `Sized, days chained from $10.00: closed $${closedBalance.toFixed(2)} · last day's equity with open $${equity.toFixed(2)} · ${green} of ${days.length} days up`,
      "",
      "| window start (UTC) | closed orders | unit PF | net | open at end | open net | sized closed | sized with open |",
      "|---|---:|---:|---:|---:|---:|---:|---:|",
      ...days,
      "",
      ...table("range", groups.range),
      "",
      ...table("type", groups.type),
      "",
      ...table("side", groups.side),
      "",
    ].join("\n"),
  );
}

if (cmd === "collect") await collect();
else if (cmd === "run") await run();
else if (cmd === "report") report();
else throw new Error("usage: sim-multiday.mjs collect|run|report");
process.exit(process.exitCode ?? 0);
