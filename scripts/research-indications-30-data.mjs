#!/usr/bin/env node
// Extend the frozen 20-symbol research feed with ten public BingX contracts without changing its 21-day window.
// Public market-data GETs only; this script never reads accounts or sends orders.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { candlesOf, hourlyOf } from "./core-22-symbol-data.mjs";

const BASE = "https://open-api.bingx.com";
const CONTRACTS = `${BASE}/openApi/swap/v2/quote/contracts`;
const KLINES = `${BASE}/openApi/swap/v3/quote/klines`;
const EXTRA = ["UNI-USDT", "FIL-USDT", "ICP-USDT", "XLM-USDT", "XMR-USDT", "INJ-USDT", "AAVE-USDT", "LDO-USDT", "HBAR-USDT", "SEI-USDT"];
const M = 60_000;
const H = 60 * M;
const ROOT = resolve("docs/indication-research-20261214");
const OUT = resolve("docs/indication-research-30x21d");
const SOURCE_FEED = resolve(ROOT, "feed-20x21d.json.gz");
const SOURCE_MANIFEST = resolve(ROOT, "market-manifest.json");
const CACHE = resolve("runs/research30-market-cache");
const hash = (value) => createHash("sha256").update(value).digest("hex");
const requests = [];
let nextAt = 0;

async function get(url, label, cacheName) {
  const cachePath = resolve(CACHE, cacheName);
  try {
    const body = await readFile(cachePath, "utf8");
    return { data: JSON.parse(body), body, cached: true };
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  const wait = Math.max(0, nextAt - Date.now());
  if (wait) await new Promise((ok) => setTimeout(ok, wait));
  nextAt = Date.now() + 1_100;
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
  const data = JSON.parse(body);
  const evidence = { label, startedAt, method: "GET", credentials: false, http, bytes: Buffer.byteLength(body), sha256: hash(body), url };
  if (data?.code !== 0) {
    requests.push({ ...evidence, apiCode: data?.code ?? null, apiMessage: data?.msg ?? null });
    throw new Error(`${label}: BingX API code ${data?.code}: ${data?.msg}`);
  }
  requests.push(evidence);
  await mkdir(dirname(cachePath), { recursive: true });
  await writeFile(`${cachePath}.tmp`, body);
  await rename(`${cachePath}.tmp`, cachePath);
  return { data, body, cached: false };
}

async function getPage(url, label, cacheName, from, to) {
  let error;
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      const reply = await get(url, label, cacheName);
      const rows = candlesOf(reply.data, from, to);
      return { rows, sha256: hash(reply.body), cached: reply.cached };
    } catch (cause) {
      error = cause;
      if (attempt < 5) await new Promise((ok) => setTimeout(ok, attempt * 10_000));
    }
  }
  throw new Error(`${label}: five public requests failed: ${error}`);
}

async function main() {
  await mkdir(OUT, { recursive: true });
  const sourceBytes = await readFile(SOURCE_FEED);
  const sourceManifest = JSON.parse(await readFile(SOURCE_MANIFEST, "utf8"));
  if (hash(sourceBytes) !== sourceManifest.feed.sha256 || sourceManifest.symbols.length !== 20)
    throw new Error("The frozen 20-symbol source feed does not match its provenance manifest");
  const source = JSON.parse(gunzipSync(sourceBytes).toString("utf8"));
  const startT = sourceManifest.startT;
  const endT = sourceManifest.endTExclusive;
  const evaluationStartT = sourceManifest.evaluationStartT;
  const days = (endT - startT) / (24 * H);
  if (!Number.isInteger(days) || days !== 21 || sourceManifest.interval !== "1m")
    throw new Error("Expected the frozen 21-day, one-minute source window");

  const contractReply = await get(CONTRACTS, "perpetual-contract-list", "contracts.json");
  if (contractReply.data?.code !== 0 || !Array.isArray(contractReply.data.data)) throw new Error("Malformed contract-list reply");
  const available = new Map(contractReply.data.data.map((row) => [row.symbol, row]));
  const contracts = EXTRA.map((symbol) => {
    const row = available.get(symbol);
    if (!row || Number(row.status) !== 1 || String(row.apiStateOpen) !== "true" || Number(row.launchTime) > startT)
      throw new Error(`Contract is unavailable or launched after the sample starts: ${symbol}`);
    return { symbol, contractId: String(row.contractId), launchTime: Number(row.launchTime), status: Number(row.status), apiStateOpen: true };
  });
  const extraSymbols = {};
  for (const [symbolIndex, sym] of EXTRA.entries()) {
    const all = [];
    const pages = [];
    for (let day = 0; day < days; day++) {
      const from = startT + day * 24 * H;
      const to = from + 24 * H;
      const url = `${KLINES}?${new URLSearchParams({ symbol: sym, interval: "1m", startTime: String(from), endTime: String(to - 1), limit: "1440" })}`;
      const date = new Date(from).toISOString().slice(0, 10);
      const page = await getPage(url, `${sym}|1m|${date}`, `pages/${sym}/${date}.json`, from, to);
      all.push(...page.rows);
      pages.push({ from, toExclusive: to, candles: page.rows.length, sha256: page.sha256, cached: page.cached });
      process.stderr.write(`${sym}: day ${day + 1}/${days}\n`);
    }
    if (all.length !== days * 1_440 || all[0]?.t !== startT || all.at(-1)?.t !== endT - M)
      throw new Error(`Incomplete source window for ${sym}: ${all.length} rows`);
    for (let i = 1; i < all.length; i++) if (all[i].t - all[i - 1].t !== M)
      throw new Error(`Gap, duplicate or out-of-order candle for ${sym} at ${all[i].t}`);
    source.candles[`${sym}|1`] = all;
    source.candles[`${sym}|60`] = hourlyOf(all);
    const priorDay = all.filter((c) => c.t >= evaluationStartT - 24 * H && c.t < evaluationStartT);
    if (priorDay.length !== 1_440) throw new Error(`Incomplete ranking window for ${sym}`);
    source.tickers.push({ sym, last: priorDay.at(-1).c, quoteVol: priorDay.reduce((n, c) => n + c.v * c.c, 0), changePct: (priorDay.at(-1).c / priorDay[0].o - 1) * 100 });
    extraSymbols[sym] = { candles1m: all.length, candles60m: hourlyOf(all).length, firstT: all[0].t, lastT: all.at(-1).t, gaps: 0, duplicates: 0, pages };
    process.stderr.write(`complete ${sym}: ${symbolIndex + 1}/${EXTRA.length}\n`);
  }

  const symbols = [...sourceManifest.symbols, ...EXTRA];
  if (symbols.length !== 30 || new Set(symbols).size !== 30) throw new Error("The final market universe must contain exactly 30 unique symbols");
  const feedBytes = gzipSync(Buffer.from(JSON.stringify(source)), { level: 9 });
  const feedPath = resolve(OUT, "feed-30x21d.json.gz");
  await writeFile(feedPath, feedBytes);
  const protocolPath = resolve(OUT, "protocol.json");
  const protocolBytes = await readFile(protocolPath);
  const protocol = JSON.parse(protocolBytes.toString("utf8"));
  if (protocol.universe.length !== 30 || protocol.dataWindow.hours !== 504)
    throw new Error("The frozen 30-symbol replay protocol does not match the acquired market feed");
  const manifest = {
    schema: "cts-indication-research-30-market-manifest-v1",
    downloadedAt: new Date().toISOString(),
    provider: "BingX public perpetual contracts and OHLCV endpoints",
    credentials: false,
    contractsEndpoint: CONTRACTS,
    klinesEndpoint: KLINES,
    method: "GET",
    interval: "1m",
    startT,
    endTExclusive: endT,
    evaluationStartT,
    symbols,
    source20: { feedSha256: hash(sourceBytes), manifestPath: "../indication-research-20261214/market-manifest.json" },
    addedContracts: contracts,
    addedPerSymbol: extraSymbols,
    requestCount: requests.length,
    requestCadenceMsMinimum: 1_100,
    requests,
    feed: { path: "feed-30x21d.json.gz", compressedBytes: feedBytes.length, sha256: hash(feedBytes) },
    protocol: { path: "protocol.json", sha256: hash(protocolBytes) },
    quality: {
      completeSymbols: symbols.length,
      exactRowsPerSymbol: days * 1_440,
      contiguous: true,
      duplicates: 0,
      gaps: 0,
      futureBars: 0,
      source20InheritedFromChecksummedManifest: true,
      added10CandleContinuityVerified: true,
    },
  };
  await writeFile(resolve(OUT, "market-manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify({ complete: true, symbols: symbols.length, days, requests: requests.length, feed: manifest.feed }, null, 2)}\n`);
}

main().catch(async (error) => {
  await mkdir(OUT, { recursive: true });
  await writeFile(resolve(OUT, "acquisition-failure.json"), `${JSON.stringify({ at: new Date().toISOString(), error: String(error), completedRequests: requests.length, requests }, null, 2)}\n`);
  process.stderr.write(`${error?.stack ?? error}\n`);
  process.exitCode = 1;
});
