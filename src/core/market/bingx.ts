// BingX perpetual-swap PUBLIC market data (no keys). Used for real historical and live bars.
import type { Candle } from "../domain/types.ts";

export const BINGX_HOSTS = {
  mainnet: "https://open-api.bingx.com",
  testnet: "https://open-api-vst.bingx.com",
} as const;

export interface Ticker {
  sym: string; // venue symbol, e.g. BTC-USDT
  last: number;
  quoteVol: number;
  changePct: number;
}

const TF: Record<number, string> = { 1: "1m", 3: "3m", 5: "5m", 15: "15m", 30: "30m", 60: "1h" };

async function getJson(url: string, timeoutMs = 12_000): Promise<unknown> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  let late: ReturnType<typeof setTimeout> | undefined;
  try {
    // raced against a hard deadline as well: the abort alone did not always settle a read (x01, 6 Oct: the live
    // step waited on tickers past its 180 s watchdog)
    const read = (async () => {
      const res = await fetch(url, { signal: ctl.signal, headers: { accept: "application/json" } });
      const text = await res.text();
      const body = JSON.parse(text) as { code?: number; msg?: string; data?: unknown };
      // the endpoint travels with the message, as on signed calls: a ban (100410 "请稍后重试", which names no
      // endpoint itself) is then held to this endpoint and never taken for a ban of every call
      if (body.code !== 0) throw new Error(`BingX ${body.code}: ${body.msg || res.status} [GET ${new URL(url).pathname}]`);
      return body.data;
    })();
    const deadline = new Promise<never>((_, reject) => {
      late = setTimeout(
        () => reject(new Error(`${url.replace(/\?.*$/, "")}: no answer within ${Math.round((timeoutMs + 2_000) / 1000)} s`)),
        timeoutMs + 2_000,
      );
    });
    return await Promise.race([read, deadline]);
  } finally {
    clearTimeout(timer);
    clearTimeout(late);
    ctl.abort();
  }
}

export async function fetchTickers(host: string = BINGX_HOSTS.mainnet): Promise<Ticker[]> {
  const data = (await getJson(`${host}/openApi/swap/v2/quote/ticker`)) as Array<
    Record<string, string>
  >;
  return data
    .filter((r) => /-USDT$/.test(r.symbol))
    .map((r) => ({
      sym: r.symbol,
      last: Number(r.lastPrice),
      quoteVol: Number(r.quoteVolume),
      changePct: Number(r.priceChangePercent),
    }))
    .filter((t) => Number.isFinite(t.last) && t.last > 0 && Number.isFinite(t.quoteVol));
}

/** Top symbols by 24h quote volume (skips stable/stable pairs and index-like tickers). */
export function pickUniverse(tickers: readonly Ticker[], n: number): string[] {
  const skip = /^(USDC|FDUSD|TUSD|DAI|BUSD|USDE|NCCO|NCSK|NCFX|NCSI)/;
  return [...tickers]
    .filter((t) => !skip.test(t.sym))
    .sort((a, b) => b.quoteVol - a.quoteVol)
    .slice(0, n)
    .map((t) => t.sym);
}

export type SymbolRank = "volatility1h" | "change1h5m" | "volume" | "market" | "gainers" | "losers";
export const SYMBOL_RANKS: ReadonlyArray<{ id: SymbolRank; label: string }> = [
  { id: "volatility1h", label: "1H volatility" },
  { id: "change1h5m", label: "1H average 5m price distance" },
  { id: "volume", label: "24h volume" },
  { id: "market", label: "Market (majors first)" },
  { id: "gainers", label: "24h gainers" },
  { id: "losers", label: "24h losers" },
];
/** Market leaders, in order, for the "market" ranking. */
export const MAJORS = [
  "BTC-USDT",
  "ETH-USDT",
  "SOL-USDT",
  "XRP-USDT",
  "BNB-USDT",
  "DOGE-USDT",
  "ADA-USDT",
  "TRX-USDT",
  "LINK-USDT",
  "AVAX-USDT",
  "SUI-USDT",
  "TON-USDT",
  "LTC-USDT",
  "BCH-USDT",
  "DOT-USDT",
  "NEAR-USDT",
  "APT-USDT",
  "UNI-USDT",
  "AAVE-USDT",
  "ETC-USDT",
];

/** "xrp", "XRPUSDT", "xrp-usdt" → "XRP-USDT" */
export const normSymbol = (s: string) => {
  const u = s.trim().toUpperCase().replace(/[^A-Z0-9-]/g, "");
  if (!u) return "";
  return u.includes("-") ? u : `${u.replace(/USDT$/, "")}-USDT`;
};

/**
 * The universe with forced symbols: the forced ones first (always traded, whatever their rank), then the ranking
 * without them, n in all (never fewer than the forced ones).
 */
export function forceSymbols(ranked: readonly string[], forced: readonly string[] | undefined, n: number): string[] {
  const f = [...new Set((forced ?? []).map(normSymbol).filter(Boolean))];
  if (!f.length) return ranked.slice(0, n);
  const set = new Set(f);
  return [...f, ...ranked.filter((x) => !set.has(x))].slice(0, Math.max(n, f.length));
}

/** Mean of the last hour's 12 absolute 5m close-to-close returns: sum(|close/previousClose - 1|) /12. */
export function priceChange1h5m(candles: readonly Candle[], cutT: number): number | null {
  const M = 60_000;
  if (!Number.isSafeInteger(cutT) || cutT % (5 * M)) return null;
  const from = cutT - 65 * M;
  const rows = candles.filter((c) => c.t >= from && c.t < cutT);
  // Thirteen completed native 5m closes supply twelve consecutive distances over exactly one hour.
  if (rows.length !== 13 || rows.some((c, i) => c.t !== from + i * 5 * M || !Number.isFinite(c.c) || c.c <= 0)) return null;
  let sum = 0;
  for (let i = 1; i < rows.length; i++) sum += Math.abs(rows[i].c / rows[i - 1].c - 1);
  const change = sum / 12;
  return Number.isFinite(change) ? change : null;
}

// Shared by connections using the same feed. A completed five-minute endpoint is immutable; concurrent ranks
// reuse the same promise. The existing feed/REST pager still owns global request pacing and rate-limit handling.
const changeRanks = new WeakMap<typeof fetchKlines, Map<string, { cutT: number; value: Promise<number | null> }>>();

/**
 * Symbols for the universe by the chosen ranking. Only liquid pairs (≥ $2M 24h volume, among the 150 most
 * traded) are candidates, so a ranking never picks an untradeable coin. "volatility1h" = mean high-low range of the
 * last 3 closed hours (falls back to |24h change| for a symbol whose klines are unavailable).
 */
export async function rankUniverse(
  tickers: readonly Ticker[],
  n: number,
  rank: SymbolRank,
  klines: typeof fetchKlines = fetchKlines,
  rankingAt = Date.now(),
  minReady = n,
): Promise<string[]> {
  const skip = /^(USDC|FDUSD|TUSD|DAI|BUSD|USDE|NCCO|NCSK|NCFX|NCSI)/;
  const liquid = [...tickers]
    .filter((t) => !skip.test(t.sym))
    .sort((a, b) => b.quoteVol - a.quoteVol);
  const pool = liquid
    .filter((t, i) => i < 150 && (t.quoteVol >= 2e6 || i < n))
    .slice(0, Math.max(150, n));
  const take = (xs: readonly Ticker[]) => xs.slice(0, n).map((t) => t.sym);
  switch (rank) {
    case "change1h5m": {
      const cutT = Math.floor(rankingAt / 300_000) * 300_000;
      let cache = changeRanks.get(klines);
      if (!cache) changeRanks.set(klines, (cache = new Map()));
      for (const [sym, entry] of cache) if (entry.cutT !== cutT || !pool.some((t) => t.sym === sym)) cache.delete(sym);
      const scores = new Map<string, number>();
      let i = 0;
      await Promise.all(Array.from({ length: Math.min(4, pool.length) }, async () => {
        while (i < pool.length) {
          const t = pool[i++];
          let entry = cache.get(t.sym);
          if (!entry) {
            const value = Promise.resolve().then(() => klines(t.sym, 5, {
              startT: cutT - 65 * 60_000, endT: cutT - 1, nowT: cutT, limit: 13,
            })).then((cs) => priceChange1h5m(cs, cutT)).catch(() => null);
            entry = { cutT, value };
            cache.set(t.sym, entry);
          }
          const score = await entry.value;
          if (score !== null) scores.set(t.sym, Math.abs(score));
        }
      }));
      const ready = pool.filter((t) => scores.has(t.sym));
      const required = Math.min(minReady, pool.length);
      if (ready.length < required || !ready.length)
        throw new Error(`1H average 5m price distance: complete history for ${ready.length}/${required} required symbols; retry after the next 5m close`);
      return take(ready.sort((a, b) => scores.get(b.sym)! - scores.get(a.sym)! || b.quoteVol - a.quoteVol || a.sym.localeCompare(b.sym)));
    }
    case "volume":
      return take(pool);
    case "market": {
      const by = new Map(pool.map((t) => [t.sym, t]));
      const majors = MAJORS.map((s) => by.get(s)).filter((t): t is Ticker => !!t);
      return take([...majors, ...pool.filter((t) => !MAJORS.includes(t.sym))]);
    }
    case "gainers":
      return take([...pool].sort((a, b) => b.changePct - a.changePct));
    case "losers":
      return take([...pool].sort((a, b) => a.changePct - b.changePct));
    case "volatility1h": {
      const vol = new Map<string, number>();
      let i = 0;
      const now = rankingAt;
      await Promise.all(
        Array.from({ length: Math.min(8, pool.length) }, async () => {
          while (i < pool.length) {
            const t = pool[i++];
            try {
              const cs = (await klines(t.sym, 60, { limit: 4, nowT: now })).slice(-3);
              if (cs.length)
                vol.set(t.sym, cs.reduce((a, c) => a + (c.h - c.l) / c.c, 0) / cs.length);
            } catch {
              /* fallback below */
            }
          }
        }),
      );
      const score = (t: Ticker) => vol.get(t.sym) ?? Math.abs(t.changePct) / 100 / 24;
      return take([...pool].sort((a, b) => score(b) - score(a)));
    }
  }
}

/**
 * The shortest gap between two kline requests from this process, across every caller (the backfill, the gap repair and
 * the realtime pull). x01, 20 Oct: the per-symbol pacing (klines-pace.ts) does not bound the sum, so the backfill's
 * pages and a repair's pages went out together, and BingX banned the endpoint for 2 minutes every ~5 minutes.
 */
export const KLINES_MIN_GAP_MS = 250;
let klinesNextAt = 0;

/** Reserve the next request slot: resolves when this request may be sent (requests are spaced, never dropped). */
async function klinesSlot(gapMs: number): Promise<void> {
  const now = Date.now();
  const start = Math.max(now, klinesNextAt);
  klinesNextAt = start + gapMs;
  if (start > now) await new Promise((r) => setTimeout(r, start - now));
}

/** One kline page (max 1440), ascending by time. Only CLOSED bars are returned. */
/** Waits after each BingX rate-limit answer (100410, "please retry later"): 2 s doubling to 32 s, then 60 s. */
export const RATE_LIMIT_DELAYS_MS = [2_000, 4_000, 8_000, 16_000, 32_000, 60_000] as const;

/**
 * Retries only the rate-limit answer. Any other failure propagates at once. A symbol whose history was merely rate-limited
 * used to count as having no history and was excluded from the replay universe.
 */
export async function withRateLimitRetry<T>(
  call: () => Promise<T>,
  delays: readonly number[] = RATE_LIMIT_DELAYS_MS,
  pause: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await call();
    } catch (e) {
      const limited = e instanceof Error && e.message.startsWith("BingX 100410");
      if (!limited || attempt >= delays.length) throw e;
      await pause(delays[attempt]);
    }
  }
}

export async function fetchKlines(
  sym: string,
  tfMin: number,
  opt: { startT?: number; endT?: number; limit?: number; host?: string; nowT?: number; gapMs?: number } = {},
): Promise<Candle[]> {
  const iv = TF[tfMin];
  if (!iv) throw new Error(`unsupported timeframe ${tfMin}m`);
  const q = new URLSearchParams({
    symbol: sym,
    interval: iv,
    limit: String(Math.min(opt.limit ?? 1440, 1440)),
  });
  if (opt.startT) q.set("startTime", String(opt.startT));
  if (opt.endT) q.set("endTime", String(opt.endT));
  await klinesSlot(opt.gapMs ?? KLINES_MIN_GAP_MS);
  const data = (await withRateLimitRetry(() =>
    getJson(`${opt.host ?? BINGX_HOSTS.mainnet}/openApi/swap/v3/quote/klines?${q}`),
  )) as Array<Record<string, string | number>>;
  const now = opt.nowT ?? Date.now();
  const tfMs = tfMin * 60_000;
  const out: Candle[] = [];
  for (const r of data) {
    const t = Number(r.time);
    if (!(t + tfMs <= now)) continue; // still forming
    const c: Candle = {
      t,
      o: Number(r.open),
      h: Number(r.high),
      l: Number(r.low),
      c: Number(r.close),
      // a missing or bad volume is 0, never NaN: one NaN made every running volume sum NaN for the whole history
      v: Number.isFinite(Number(r.volume)) && Number(r.volume) >= 0 ? Number(r.volume) : 0,
    };
    if ([c.o, c.h, c.l, c.c].every((x) => Number.isFinite(x) && x > 0)) out.push(c);
  }
  out.sort((a, b) => a.t - b.t);
  return dedupe(out);
}

function dedupe(xs: Candle[]): Candle[] {
  const out: Candle[] = [];
  for (const x of xs) if (!out.length || out[out.length - 1].t !== x.t) out.push(x);
  return out;
}

/** Backfill `bars` closed bars ending now, paging backwards. */
export async function fetchHistory(
  sym: string,
  tfMin: number,
  bars: number,
  opt: { host?: string; nowT?: number; pauseMs?: number } = {},
): Promise<Candle[]> {
  const tfMs = tfMin * 60_000;
  const now = opt.nowT ?? Date.now();
  let endT = Math.floor(now / tfMs) * tfMs - 1;
  const pages: Candle[][] = [];
  let got = 0;
  // Long Signal/preset histories can exceed 20 full pages (480h at 1m).
  // Keep a bounded allowance for sparse/broken venues while admitting the
  // requested number of normal pages, plus two overlap/recovery pages.
  const maxPages = Math.max(20, Math.ceil(bars / 1440) + 2);
  for (let guard = 0; guard < maxPages && got < bars; guard++) {
    const need = Math.min(1440, bars - got);
    const startT = endT - need * tfMs + 1;
    const page = await fetchKlines(sym, tfMin, {
      startT,
      endT,
      limit: need,
      host: opt.host,
      nowT: now,
    });
    if (!page.length) break;
    pages.unshift(page);
    got += page.length;
    endT = page[0].t - 1;
    if (opt.pauseMs) await new Promise((r) => setTimeout(r, opt.pauseMs));
  }
  const all = dedupe(pages.flat().sort((a, b) => a.t - b.t));
  return all.slice(Math.max(0, all.length - bars));
}
