import { writeFileSync, mkdirSync, readdirSync, statSync, rmSync } from "node:fs";
import { resolve, join } from "node:path";
import type { AtlasConfig } from "./config.js";
import type { DatabaseSync } from "node:sqlite";
import { storeRaw, utcNow } from "./db.js";

/** F1 caps — a hostile or broken upstream must never OOM the process or
 * flood the disk. Documented in docs/API.md and docs/METHODOLOGY.md. */
export const MAX_RESPONSE_BYTES = 10 * 1024 * 1024; // 10 MB per response
export const MAX_OHLCV_ROWS = 1000; // GeckoTerminal daily-OHLCV max per response
export const MAX_RAW_FILES = 200; // newest data/raw/*.json files kept
export const MAX_RAW_RESPONSES = 1000; // newest raw_responses rows kept

export class GeckoError extends Error {
  constructor(message: string, public readonly status?: number) { super(message); this.name = "GeckoError"; }
}

export interface PoolInfo {
  poolAddress: string;
  name: string;
  baseTokenAddress: string | null;
  quoteTokenAddress: string | null;
  baseTokenSymbol: string | null;
  quoteTokenSymbol: string | null;
  dex: string | null;
  poolCreatedAt: string | null;
  reserveUsd: number | null;
  volume24hUsd: number | null;
  priceUsd: number | null;
}

export interface OhlcvCandle {
  timestamp: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

function isFiniteNumber(x: unknown): x is number {
  return typeof x === "number" && Number.isFinite(x);
}

function toNum(x: unknown): number | null {
  if (isFiniteNumber(x)) return x;
  if (typeof x === "string" && x !== "" && Number.isFinite(Number(x))) return Number(x);
  return null;
}

/** Validate + normalize one pool object from a GeckoTerminal list/detail response. Throws on bad shape. */
export function normalizePool(item: unknown): PoolInfo {
  if (typeof item !== "object" || item === null) throw new GeckoError("pool item is not an object");
  const rec = item as Record<string, unknown>;
  const attrs = rec.attributes as Record<string, unknown> | undefined;
  if (!attrs || typeof attrs !== "object") throw new GeckoError("pool item missing attributes");
  const address = attrs.address;
  if (typeof address !== "string" || address.length === 0) throw new GeckoError("pool item missing address");
  const rel = (rec.relationships ?? {}) as Record<string, unknown>;
  const baseRel = (rel.base_token as Record<string, unknown> | undefined)?.data as Record<string, unknown> | undefined;
  const quoteRel = (rel.quote_token as Record<string, unknown> | undefined)?.data as Record<string, unknown> | undefined;
  const tokenId = (r?: Record<string, unknown>): string | null => {
    if (!r || typeof r.id !== "string") return null;
    const parts = r.id.split("_");
    return parts.length > 1 ? parts.slice(1).join("_") : r.id;
  };
  const vol = attrs.volume_usd as Record<string, unknown> | undefined;
  return {
    poolAddress: address,
    name: typeof attrs.name === "string" ? attrs.name : "",
    baseTokenAddress: tokenId(baseRel),
    quoteTokenAddress: tokenId(quoteRel),
    baseTokenSymbol: null,
    quoteTokenSymbol: null,
    dex: null,
    poolCreatedAt: typeof attrs.pool_created_at === "string" ? attrs.pool_created_at : null,
    reserveUsd: toNum(attrs.reserve_in_usd),
    volume24hUsd: vol ? toNum(vol.h24) : null,
    priceUsd: toNum(attrs.base_token_price_usd),
  };
}

/**
 * Normalize a pool LIST response, skipping malformed items (audit L16).
 * One bad item must not abort the whole scan — same skip-malformed policy
 * as normalizeOhlcv. Skipped items are counted and reported by the caller,
 * never silently dropped. (Single-pool detail still throws via
 * normalizePool: there, a malformed response IS the whole answer.)
 */
export function normalizePoolList(data: unknown): { pools: PoolInfo[]; skipped: number } {
  if (!Array.isArray(data)) throw new GeckoError("pool list response missing data array");
  const pools: PoolInfo[] = [];
  let skipped = 0;
  for (const item of data) {
    try {
      pools.push(normalizePool(item));
    } catch {
      skipped++;
    }
  }
  return { pools, skipped };
}

/** Split "BASE / QUOTE" pool name into symbols. */
export function splitPoolName(name: string): { base: string | null; quote: string | null } {
  const parts = name.split("/").map((s) => s.trim()).filter(Boolean);
  return { base: parts[0] ?? null, quote: parts[1] ?? null };
}

/**
 * Sane unix-SECONDS timestamp range for candles (audit L7). The lower bound
 * predates Solana (2020) with margin; the upper bound (2100) rejects
 * millisecond-scale timestamps (~1.7e12), which would otherwise silently
 * break completeness and render dates centuries out.
 */
export const MIN_CANDLE_TIMESTAMP = 1420070400; // 2015-01-01 UTC
export const MAX_CANDLE_TIMESTAMP = 4102444800; // 2100-01-01 UTC

/** Validate + normalize an OHLCV list: [ts, open, high, low, close, volume]. Skips malformed rows, never invents values. */
export function normalizeOhlcv(data: unknown): OhlcvCandle[] {
  // Real shape (verified live): { data: { type: "ohlcv_request_response",
  // attributes: { ohlcv_list: [...] } } }. Accept a bare attributes object too.
  const root = data as Record<string, unknown> | undefined;
  const inner = ((root?.data ?? root) as Record<string, unknown> | undefined);
  const attrs = inner?.attributes as Record<string, unknown> | undefined;
  const rows = attrs?.ohlcv_list;
  if (!Array.isArray(rows)) throw new GeckoError("ohlcv response missing ohlcv_list array");
  const out: OhlcvCandle[] = [];
  for (const row of rows) {
    if (!Array.isArray(row) || row.length < 6) continue; // malformed row: skip, do not zero-fill
    const [ts, o, h, l, c, v] = row;
    if (!isFiniteNumber(ts) || !isFiniteNumber(o) || !isFiniteNumber(h) || !isFiniteNumber(l) || !isFiniteNumber(c) || !isFiniteNumber(v)) continue;
    // L7: reject absurd timestamps and impossible values instead of letting
    // them drag baselines or break completeness. Prices must be > 0 (a zero
    // price is a broken row, and price-change math divides by open).
    // Volume may be exactly 0 — a period with no trades is legitimate data,
    // not corruption — but never negative.
    if (!Number.isInteger(ts) || ts < MIN_CANDLE_TIMESTAMP || ts > MAX_CANDLE_TIMESTAMP) continue;
    if (o <= 0 || h <= 0 || l <= 0 || c <= 0 || v < 0) continue;
    if (h < Math.max(o, c) || l > Math.min(o, c)) continue; // internally inconsistent candle: skip
    out.push({ timestamp: ts, open: o, high: h, low: l, close: c, volume: v });
  }
  // Cap rows per response (F1). GeckoTerminal returns newest-first, so the
  // first MAX_OHLCV_ROWS are the most recent — keep those, drop older rows.
  const capped = out.slice(0, MAX_OHLCV_ROWS);
  // GeckoTerminal returns newest-first; store oldest-first for the engine.
  capped.sort((a, b) => a.timestamp - b.timestamp);
  return capped;
}

export class GeckoTerminalClient {
  private lastCallAt = 0;
  constructor(private readonly config: AtlasConfig, private readonly db?: DatabaseSync) {}

  private async throttle(): Promise<void> {
    const wait = this.config.minRequestIntervalMs - (Date.now() - this.lastCallAt);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    this.lastCallAt = Date.now();
  }

  /** Read a response body with a hard size cap (F1): Content-Length pre-check
   * plus an abort-on-overflow stream reader, so an unbounded body can never
   * OOM the process. Throws GeckoError (not retried) on overflow. */
  private async readBodyWithCap(res: Response): Promise<string> {
    const len = res.headers.get("content-length");
    if (len !== null && Number(len) > MAX_RESPONSE_BYTES) {
      throw new GeckoError(`GeckoTerminal response too large (Content-Length ${len} bytes > ${MAX_RESPONSE_BYTES} cap)`, res.status);
    }
    if (!res.body) return "";
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > MAX_RESPONSE_BYTES) {
          await reader.cancel();
          throw new GeckoError(`GeckoTerminal response exceeded the ${MAX_RESPONSE_BYTES} byte cap`, res.status);
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks).toString("utf-8");
  }

  /** GET with timeout, >=2s spacing, exponential backoff on 429/5xx/network errors. */
  async get(path: string): Promise<unknown> {
    const url = `${this.config.geckoTerminalBaseUrl}${path}`;
    let attempt = 0;
    let delayMs = 1000;
    for (;;) {
      attempt += 1;
      await this.throttle();
      try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), this.config.requestTimeoutMs);
        let res: Response;
        try {
          res = await fetch(url, {
            signal: ctrl.signal,
            headers: { Accept: "application/json;version=20230302", "User-Agent": "market-atlas/1.0" },
          });
        } finally { clearTimeout(timer); }
        const text = await this.readBodyWithCap(res);
        if (res.status === 429 || res.status >= 500) {
          // F1: error bodies are NOT persisted (the old code stored every 429
          // body into raw_responses + data/raw). Retried, then thrown.
          if (attempt > this.config.maxRetries) throw new GeckoError(`GeckoTerminal ${res.status} after ${attempt} attempts: ${path}`, res.status);
          await new Promise((r) => setTimeout(r, delayMs));
          delayMs *= 2;
          continue;
        }
        if (!res.ok) throw new GeckoError(`GeckoTerminal HTTP ${res.status}: ${path}`, res.status);
        this.persistRaw(path, url, text); // only 2xx bodies are persisted
        return JSON.parse(text) as unknown;
      } catch (err) {
        if (err instanceof GeckoError) throw err;
        if (attempt > this.config.maxRetries) throw new GeckoError(`GeckoTerminal request failed after ${attempt} attempts: ${path} (${(err as Error).message})`);
        await new Promise((r) => setTimeout(r, delayMs));
        delayMs *= 2;
      }
    }
  }

  private persistRaw(path: string, url: string, body: string): void {
    try {
      const kind = path.includes("ohlcv/hour") ? "ohlcv_hour" : path.includes("ohlcv") ? "ohlcv_day" : path.includes("trending") ? "trending_pools" : path.includes("new_pools") ? "new_pools" : "pool";
      if (this.db) {
        storeRaw(this.db, kind, null, url, body);
        // Prune raw_responses to the newest MAX_RAW_RESPONSES rows (F1).
        this.db.prepare("DELETE FROM raw_responses WHERE id NOT IN (SELECT id FROM raw_responses ORDER BY id DESC LIMIT ?)").run(MAX_RAW_RESPONSES);
      }
      const dir = resolve(process.cwd(), this.config.rawDir);
      mkdirSync(dir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const name = `${stamp}_${kind}_${Math.random().toString(36).slice(2, 8)}.json`;
      writeFileSync(join(dir, name), body);
      // Prune data/raw to the newest MAX_RAW_FILES files (F1).
      const files = readdirSync(dir)
        .filter((f) => f.endsWith(".json"))
        .map((f) => ({ f, t: statSync(join(dir, f)).mtimeMs }))
        .sort((a, b) => b.t - a.t);
      for (const extra of files.slice(MAX_RAW_FILES)) rmSync(join(dir, extra.f));
    } catch { /* audit persistence must never break ingestion */ }
  }

  async trendingPools(page = 1): Promise<{ pools: PoolInfo[]; skipped: number }> {
    const json = await this.get(`/networks/${this.config.network}/trending_pools?page=${page}`);
    return normalizePoolList((json as Record<string, unknown>).data);
  }

  async newPools(page = 1): Promise<{ pools: PoolInfo[]; skipped: number }> {
    const json = await this.get(`/networks/${this.config.network}/new_pools?page=${page}`);
    return normalizePoolList((json as Record<string, unknown>).data);
  }

  async poolDetail(poolAddress: string): Promise<PoolInfo> {
    const json = await this.get(`/networks/${this.config.network}/pools/${poolAddress}?include=base_token,quote_token,dex`);
    const data = (json as Record<string, unknown>).data;
    if (!data) throw new GeckoError(`pool not found: ${poolAddress}`, 404);
    const pool = normalizePool(data);
    const included = (json as Record<string, unknown>).included;
    if (Array.isArray(included)) {
      for (const inc of included) {
        const rec = inc as Record<string, unknown>;
        if (rec.type === "token" && typeof rec.id === "string") {
          const attrs = rec.attributes as Record<string, unknown> | undefined;
          const sym = attrs && typeof attrs.symbol === "string" ? attrs.symbol : null;
          if (rec.id.endsWith(`_${pool.baseTokenAddress ?? ""}`) || (pool.baseTokenAddress && rec.id === `${this.config.network}_${pool.baseTokenAddress}`)) pool.baseTokenSymbol = sym;
          if (rec.id.endsWith(`_${pool.quoteTokenAddress ?? ""}`) || (pool.quoteTokenAddress && rec.id === `${this.config.network}_${pool.quoteTokenAddress}`)) pool.quoteTokenSymbol = sym;
        }
        if (rec.type === "dex" && typeof rec.id === "string") pool.dex = rec.id;
      }
    }
    if (!pool.baseTokenSymbol || !pool.quoteTokenSymbol) {
      const { base, quote } = splitPoolName(pool.name);
      pool.baseTokenSymbol ??= base;
      pool.quoteTokenSymbol ??= quote;
    }
    return pool;
  }

  async dailyOhlcv(poolAddress: string, limit = 1000): Promise<OhlcvCandle[]> {
    const json = await this.get(`/networks/${this.config.network}/pools/${poolAddress}/ohlcv/day?aggregate=1&limit=${limit}&currency=usd`);
    return normalizeOhlcv(json);
  }

  async hourlyOhlcv(poolAddress: string, limit = 1000): Promise<OhlcvCandle[]> {
    const json = await this.get(`/networks/${this.config.network}/pools/${poolAddress}/ohlcv/hour?aggregate=1&limit=${limit}&currency=usd`);
    return normalizeOhlcv(json);
  }
}

export { utcNow };
