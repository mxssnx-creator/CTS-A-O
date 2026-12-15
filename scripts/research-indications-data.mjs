#!/usr/bin/env node
// Frozen public OHLCV feed for the 2026-12-14 research6 protocol. No auth, account, or order routes.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { candlesOf, hourlyOf } from "./core-22-symbol-data.mjs";

const BASE = "https://open-api.bingx.com";
const CONTRACTS = `${BASE}/openApi/swap/v2/quote/contracts`;
const KLINES = `${BASE}/openApi/swap/v3/quote/klines`;
const SYMBOLS = [
  "AVAX-USDT", "LINK-USDT", "LTC-USDT", "SUI-USDT", "NEAR-USDT", "DOT-USDT", "ATOM-USDT", "APT-USDT", "BTC-USDT", "ETH-USDT",
  "SOL-USDT", "XRP-USDT", "BNB-USDT", "DOGE-USDT", "ADA-USDT", "BCH-USDT", "TRX-USDT", "ETC-USDT", "OP-USDT", "ARB-USDT",
];
const M = 60_000;
const H = 60 * M;
const START = Date.parse("2026-11-23T00:00:00Z");
const END = Date.parse("2026-12-14T00:00:00Z");
const EVALUATION_START = Date.parse("2026-11-30T00:00:00Z");
const OUT = resolve(process.argv[2] ?? "docs/indication-research-20261214");
const RAW_CACHE = resolve("runs/research6-market-cache");
const hash = (value) => createHash("sha256").update(value).digest("hex");
const requests = [];
let nextAt = 0;

async function get(url, label, cacheName) {
  const cachePath = resolve(RAW_CACHE, cacheName);
  try {
    const body = await readFile(cachePath, "utf8");
    return { data: JSON.parse(body), body, cached: true };
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  const wait = Math.max(0, nextAt - Date.now());
  if (wait) await new Promise((ok) => setTimeout(ok, wait));
  nextAt = Date.now() + 1100;
  const startedAt = new Date().toISOString();
  let bytes;
  try {
    bytes = execFileSync("curl", ["--silent", "--show-error", "--fail", "--max-time", "25", "--write-out", "\n%{http_code}", url], {
      encoding: "buffer", maxBuffer: 8 * 1024 * 1024,
    });
  } catch (error) {
    requests.push({ label, startedAt, method: "GET", credentials: false, error: String(error) });
    throw error;
  }
  const text = bytes.toString("utf8");
  const end = text.lastIndexOf("\n");
  const body = text.slice(0, end);
  const http = Number(text.slice(end + 1));
  if (http !== 200) throw new Error(`${label}: HTTP ${http}`);
  requests.push({ label, startedAt, method: "GET", credentials: false, http, bytes: Buffer.byteLength(body), sha256: hash(body), url });
  return { data: JSON.parse(body), body, cached: false };
}

async function getPage(url, label, cacheName, from, to) {
  let error;
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      const reply = await get(url, label, cacheName);
      const candles = candlesOf(reply.data, from, to);
      if (!reply.cached) {
        const path = resolve(RAW_CACHE, cacheName);
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path + ".tmp", reply.body);
        await rename(path + ".tmp", path);
      }
      return { candles, sha256: hash(reply.body), cached: reply.cached };
    } catch (cause) {
      error = cause;
      if (attempt < 5) await new Promise((ok) => setTimeout(ok, attempt * 2000));
    }
  }
  throw new Error(`${label}: five public requests failed: ${error}`);
}

async function main() {
  await mkdir(OUT, { recursive: true });
  const contractReply = await get(CONTRACTS, "perpetual-contract-list", "contracts.json");
  if (contractReply.data?.code !== 0 || !Array.isArray(contractReply.data.data)) throw new Error("Malformed contract-list reply");
  const available = new Map(contractReply.data.data.map((row) => [row.symbol, row]));
  const contracts = SYMBOLS.map((symbol) => {
    const row = available.get(symbol);
    if (!row || Number(row.status) !== 1 || String(row.apiStateOpen) !== "true" || Number(row.launchTime) > START)
      throw new Error(`Contract is unavailable or too new for the frozen sample: ${symbol}`);
    return { symbol, contractId: String(row.contractId), launchTime: Number(row.launchTime), status: Number(row.status) };
  });
  const feed = { tickers: [], candles: {} };
  const symbols = {};
  const days = (END - START) / (24 * H);
  if (!Number.isInteger(days) || days !== 21) throw new Error("Unexpected frozen 21-day market window");
  for (const [symbolIndex, sym] of SYMBOLS.entries()) {
    const all = [];
    const pageRows = [];
    for (let day = 0; day < days; day++) {
      const from = START + day * 24 * H;
      const to = from + 24 * H;
      const url = `${KLINES}?${new URLSearchParams({ symbol: sym, interval: "1m", startTime: String(from), endTime: String(to - 1), limit: "1440" })}`;
      const cacheName = `pages/${sym}/${new Date(from).toISOString().slice(0, 10)}.json`;
      const result = await getPage(url, `${sym}|1m|${new Date(from).toISOString()}`, cacheName, from, to);
      all.push(...result.candles);
      pageRows.push({ from, toExclusive: to, candles: result.candles.length, sha256: result.sha256, cached: result.cached });
      process.stderr.write(`${sym}: day ${day + 1}/${days}\n`);
    }
    if (all.length !== days * 1440 || all[0]?.t !== START || all.at(-1)?.t !== END - M)
      throw new Error(`Incomplete frozen window for ${sym}`);
    const hourly = hourlyOf(all);
    feed.candles[`${sym}|1`] = all;
    feed.candles[`${sym}|60`] = hourly;
    // Frozen symbol-ranking facts use only the last complete pre-evaluation day.
    const priorDay = all.filter((c) => c.t >= EVALUATION_START - 24 * H && c.t < EVALUATION_START);
    feed.tickers.push({ sym, last: priorDay.at(-1).c, quoteVol: priorDay.reduce((n, c) => n + c.v * c.c, 0), changePct: (priorDay.at(-1).c / priorDay[0].o - 1) * 100 });
    symbols[sym] = { candles1m: all.length, candles60m: hourly.length, firstT: all[0].t, lastT: all.at(-1).t, gaps: 0, duplicates: 0, pages: pageRows };
    process.stderr.write(`complete ${sym}: ${symbolIndex + 1}/${SYMBOLS.length}\n`);
  }
  const feedBytes = gzipSync(Buffer.from(JSON.stringify(feed)), { level: 9 });
  const feedPath = resolve(OUT, "feed-20x21d.json.gz");
  await writeFile(feedPath, feedBytes);
  const protocolPath = resolve(OUT, "protocol.json");
  const protocolBytes = await readFile(protocolPath);
  const protocol = JSON.parse(protocolBytes.toString("utf8"));
  const manifest = {
    schema: "cts-indication-research-market-manifest-v1",
    downloadedAt: new Date().toISOString(),
    provider: "BingX public perpetual contracts and OHLCV endpoints",
    credentials: false,
    contractsEndpoint: CONTRACTS,
    klinesEndpoint: KLINES,
    method: "GET",
    interval: "1m",
    startT: START,
    endTExclusive: END,
    evaluationStartT: EVALUATION_START,
    symbols: SYMBOLS,
    contracts,
    perSymbol: symbols,
    requestCount: requests.length,
    requestCadenceMsMinimum: 1100,
    requests,
    feed: { path: "feed-20x21d.json.gz", compressedBytes: feedBytes.length, sha256: hash(feedBytes) },
    protocol: { path: "protocol.json", sha256: hash(protocolBytes) },
    quality: { contiguous: true, exactRowsPerSymbol: 30240, allCompletedCandles: true, duplicates: 0, gaps: 0, futureBars: 0 },
  };
  await writeFile(resolve(OUT, "market-manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  process.stdout.write(JSON.stringify({ complete: true, symbols: SYMBOLS.length, days, requests: requests.length, feed: manifest.feed }, null, 2) + "\n");
}

main().catch(async (error) => {
  await mkdir(OUT, { recursive: true });
  await writeFile(resolve(OUT, "acquisition-failure.json"), JSON.stringify({ at: new Date().toISOString(), error: String(error), completedRequests: requests.length, requests }, null, 2) + "\n");
  process.stderr.write(`${error?.stack ?? error}\n`);
  process.exitCode = 1;
});
