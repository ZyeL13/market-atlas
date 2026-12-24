import { writeFileSync, readFileSync, mkdirSync, rmSync, lstatSync } from "node:fs";
import { createHash } from "node:crypto";
import { resolve, join, basename } from "node:path";
import type { AtlasConfig } from "./config.js";
import type { DatabaseSync } from "node:sqlite";
import { storeRaw, utcNow } from "./db.js";

/** F1 caps — a hostile or broken upstream must never OOM the process or
 * flood the disk. Documented in docs/API.md and docs/METHODOLOGY.md. */
export const MAX_RESPONSE_BYTES = 10 * 1024 * 1024; // 10 MB per response
export const MAX_OHLCV_ROWS = 1000; // GeckoTerminal daily-OHLCV max per response
export const MAX_RAW_FILES = 200; // newest manifest-recorded data/raw files kept
export const MAX_RAW_RESPONSES = 1000; // newest raw_responses rows kept
/** Manifest of raw files THIS process family created (audit M-11). Pruning
 * may only ever delete files listed here — a filename pattern is not proof
 * of ownership: shipped history and foreign files that happen to match the
 * pattern must survive. The manifest lives in rawDir next to the files.
 *
 * v1.6.1: a manifest listing alone is not proof either — the manifest is a
 * plain file in the same directory, so anyone who can plant a foreign file
 * can also list it. Each entry therefore records the SHA-256 of the file's
 * content at creation time, and pruning deletes an entry only if the file
 * currently at that name is a regular file whose content still hashes to
 * the recorded value. Legacy entries (plain name strings, pre-v1.6.1) carry
 * no hash and are untrusted: they are inert (never deleted) and are dropped
 * on the next manifest rewrite, so pre-v1.6.1 files simply become
 * unprunable history, like shipped files. */
export const RAW_MANIFEST_NAME = ".atlas-raw-manifest.json";
const RAW_FILE_PATTERN = /^\d{4}-\d{2}-\d{2}T[\d-]+Z_(trending_pools|new_pools|ohlcv_day|ohlcv_hour|pool)_[a-z0-9]{6}\.json$/;

/** One manifest entry: a raw file we created + hash of its content then. */
export interface RawManifestEntry {
  name: string;
  sha256: string;
}

/** SHA-256 of the regular file at dir/name, or null if it is missing, not a
 * regular file (symlinks are never followed: lstat, so a link planted at a
 * recorded name cannot bless its target), or unreadable. */
function hashRawFile(dir: string, name: string): string | null {
  try {
    if (!lstatSync(join(dir, name)).isFile()) return null;
    return createHash("sha256").update(readFileSync(join(dir, name))).digest("hex");
  } catch { return null; }
}

function readManifestEntries(dir: string): RawManifestEntry[] {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(dir, RAW_MANIFEST_NAME), "utf-8"));
    if (!Array.isArray(parsed)) return [];
    const entries: RawManifestEntry[] = [];
    for (const e of parsed) {
      // Only well-formed {name, sha256} entries count. Legacy string
      // entries and malformed objects are untrusted and inert (see above).
      // Names must be plain basenames matching our naming scheme, so a
      // tampered manifest cannot point pruning at arbitrary paths.
      if (typeof e !== "object" || e === null) continue;
      const { name, sha256 } = e as Record<string, unknown>;
      if (typeof name !== "string" || basename(name) !== name || !RAW_FILE_PATTERN.test(name)) continue;
      if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256)) continue;
      entries.push({ name, sha256 });
    }
    return entries;
  } catch { return []; }
}

/** Names of the hash-recorded raw files we own, oldest first. A
 * missing/corrupt manifest means "we own nothing" (fail closed: delete
 * nothing), never "delete by pattern". Legacy string entries are excluded:
 * without a recorded hash they prove nothing. */
export function readRawManifest(dir: string): string[] {
  return readManifestEntries(dir).map((e) => e.name);
}

/**
 * Record `createdName` (just written by this process, hashed now) in the
 * manifest and prune entries beyond `cap`, oldest first. An entry beyond
 * the cap is deleted ONLY if the file at that name is still a regular file
 * whose content hashes to the recorded value; a replaced, tampered, or
 * symlinked file is left in place and its entry dropped (it becomes inert
 * foreign history). Files not in the manifest — shipped history, foreign
 * pattern-matching files, anything — are never touched. Returns the
 * surviving manifest entry names.
 */
export function recordAndPruneRawFile(dir: string, createdName: string, cap: number = MAX_RAW_FILES): string[] {
  const entries = readManifestEntries(dir).filter((e) => e.name !== createdName);
  const createdHash = hashRawFile(dir, createdName);
  // If the just-created file cannot be hashed as a regular file, do not
  // record it: an entry without a trustworthy hash must never be prunable.
  if (createdHash !== null) entries.push({ name: createdName, sha256: createdHash });
  while (entries.length > cap) {
    const oldest = entries.shift() as RawManifestEntry;
    if (hashRawFile(dir, oldest.name) === oldest.sha256) {
      // Content provably unchanged since we created it. (rmSync on a path
      // swapped for a symlink after the hash check unlinks the link only,
      // never its target.)
      try { rmSync(join(dir, oldest.name)); } catch { /* already gone: still drop the entry */ }
    }
    // Hash mismatch / non-regular / missing: delete nothing, drop entry.
  }
  // Drop entries whose files vanished externally so the manifest stays a
  // truthful ownership record and the cap counts real files. lstat (not
  // existsSync): a broken symlink at a recorded name still occupies it.
  const surviving = entries.filter((e) => {
    try { lstatSync(join(dir, e.name)); return true; } catch { return false; }
  });
  writeFileSync(join(dir, RAW_MANIFEST_NAME), JSON.stringify(surviving));
  return surviving.map((e) => e.name);
}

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
/** Non-negative bounded quantity (reserve/volume/price): negative or absurd
 * provider values become null (unknown), never a fake observation. */
function toNonNeg(x: unknown, cap = 1e15): number | null {
  const n = toNum(x);
  return n === null || n < 0 || n > cap ? null : n;
}
/** Provider-controlled strings (token symbols/names) are untrusted input:
 * strip control/markup characters and cap length at ingest so they can
 * never carry prompt-injection payloads or break downstream caps.
 * Zero-width and bidi-override characters are stripped too: they are a
 * classic way to smuggle instruction text past naive filters and to make
 * stored strings render differently from how they read. */
export function sanitizeProviderString(x: unknown, maxLen = 32): string | null {
  if (typeof x !== "string") return null;
  const clean = x
    .replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff<>`\\]/g, " ")
    .replace(/\s+/g, " ").trim().slice(0, maxLen).trim();
  return clean.length ? clean : null;
}

/** Address-shaped provider strings (pool/token addresses, relationship
 * ids): sanitize + cap, and require an address charset. Anything else is
 * not an address we can safely store, put in a URL path, or show an LLM. */
export function sanitizeProviderAddress(x: unknown, maxLen = 128): string | null {
  // Strict, not cleaning: "<evil>" must be rejected, not laundered into
  // the valid-looking address "evil" by stripping the markup.
  if (typeof x !== "string") return null;
  const clean = x.trim();
  if (clean.length === 0 || clean.length > maxLen) return null;
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(clean)) return null;
  return clean;
}

/** Provider timestamps (pool_created_at): only a bounded, parseable
 * ISO-8601 string survives; anything else becomes null (unknown) instead
 * of an unbounded unsanitized string in the DB (audit M-9). */
export function sanitizeProviderTimestamp(x: unknown): string | null {
  if (typeof x !== "string" || x.length > 64) return null;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:?\d{2})$/.test(x)) return null;
  return Number.isFinite(Date.parse(x)) ? x : null;
}

/** Validate + normalize one pool object from a GeckoTerminal list/detail response. Throws on bad shape. */
export function normalizePool(item: unknown): PoolInfo {
  if (typeof item !== "object" || item === null) throw new GeckoError("pool item is not an object");
  const rec = item as Record<string, unknown>;
  const attrs = rec.attributes as Record<string, unknown> | undefined;
  if (!attrs || typeof attrs !== "object") throw new GeckoError("pool item missing attributes");
  const address = sanitizeProviderAddress(attrs.address);
  if (address === null) throw new GeckoError("pool item missing/invalid address");
  const rel = (rec.relationships ?? {}) as Record<string, unknown>;
  const baseRel = (rel.base_token as Record<string, unknown> | undefined)?.data as Record<string, unknown> | undefined;
  const quoteRel = (rel.quote_token as Record<string, unknown> | undefined)?.data as Record<string, unknown> | undefined;
  const tokenId = (r?: Record<string, unknown>): string | null => {
    if (!r || typeof r.id !== "string" || r.id.length > 256) return null;
    const parts = r.id.split("_");
    // Relationship ids are "<network>_<address>"; the address part is a
    // provider string like any other — sanitize + cap + charset-check it
    // instead of storing it verbatim (audit M-9).
    return sanitizeProviderAddress(parts.length > 1 ? parts.slice(1).join("_") : r.id);
  };
  const vol = attrs.volume_usd as Record<string, unknown> | undefined;
  return {
    poolAddress: address,
    name: sanitizeProviderString(attrs.name, 128) ?? "",
    baseTokenAddress: tokenId(baseRel),
    quoteTokenAddress: tokenId(quoteRel),
    baseTokenSymbol: null,
    quoteTokenSymbol: null,
    dex: null,
    poolCreatedAt: sanitizeProviderTimestamp(attrs.pool_created_at),
    reserveUsd: toNonNeg(attrs.reserve_in_usd),
    volume24hUsd: vol ? toNonNeg(vol.h24) : null,
    priceUsd: toNonNeg(attrs.base_token_price_usd, 1e12),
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
  const parts = name.split("/").map((s) => sanitizeProviderString(s)).filter((s): s is string => s !== null);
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
/** A candle starting more than this far in the future is not market data —
 * it is a broken/hostile upstream row (audit L-5: future candles were
 * accepted up to 2100). Small skew allowance for provider clock drift and
 * for the in-progress period candle, whose start is <= now anyway. */
export const FUTURE_CANDLE_SKEW_SECONDS = 300; // 5 minutes

/** Validate + normalize an OHLCV list: [ts, open, high, low, close, volume]. Skips malformed rows, never invents values.
 * `nowSeconds` is injectable for tests; production callers use wall clock. */
export function normalizeOhlcv(data: unknown, periodSeconds?: number, nowSeconds: number = Math.floor(Date.now() / 1000)): OhlcvCandle[] {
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
    if (ts > nowSeconds + FUTURE_CANDLE_SKEW_SECONDS) continue; // future candle: skip, never store
    if (periodSeconds !== undefined && ts % periodSeconds !== 0) continue; // off-grid period: not a period candle
    if (o <= 0 || h <= 0 || l <= 0 || c <= 0 || v < 0) continue;
    if (o > 1e12 || h > 1e12 || l > 1e12 || c > 1e12 || v > 1e15) continue; // absurd magnitudes
    if (h < Math.max(o, c) || l > Math.min(o, c)) continue; // internally inconsistent candle: skip
    out.push({ timestamp: ts, open: o, high: h, low: l, close: c, volume: v });
  }
  // Cap rows per response (F1). GeckoTerminal returns newest-first, so the
  // first MAX_OHLCV_ROWS are the most recent — keep those, drop older rows.
  const dedup = [...new Map(out.map((c) => [c.timestamp, c])).values()];
  const capped = dedup.slice(0, MAX_OHLCV_ROWS);
  // GeckoTerminal returns newest-first; store oldest-first for the engine.
  capped.sort((a, b) => a.timestamp - b.timestamp);
  return capped;
}

export class GeckoTerminalClient {
  private lastCallAt = 0;
  private queue: Promise<unknown> = Promise.resolve();
  constructor(private readonly config: AtlasConfig, private readonly db?: DatabaseSync) {}

  private async throttle(): Promise<void> {
    const wait = this.config.minRequestIntervalMs - (Date.now() - this.lastCallAt);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    this.lastCallAt = Date.now();
  }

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

  /** GET with timeout covering headers AND body, serialized spacing,
   * backoff on 429/5xx/network errors honoring Retry-After. */
  async get(path: string): Promise<unknown> {
    const run = () => this.getInner(path);
    const result = this.queue.then(run, run);
    this.queue = result.catch(() => undefined);
    return result;
  }

  private async getInner(path: string): Promise<unknown> {
    const url = `${this.config.geckoTerminalBaseUrl.replace(/\/$/, "")}${path}`;
    let attempt = 0;
    let delayMs = 1000;
    for (;;) {
      attempt += 1;
      await this.throttle();
      try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), this.config.requestTimeoutMs);
        let res: Response;
        let text: string;
        try {
          res = await fetch(url, {
            signal: ctrl.signal, redirect: "error",
            headers: { Accept: "application/json;version=20230302", "User-Agent": "market-atlas/1.5" },
          });
          text = await this.readBodyWithCap(res); // timeout still armed: slow body aborts
        } finally { clearTimeout(timer); }
        if (res.status === 429 || res.status >= 500) {
          if (attempt > this.config.maxRetries) throw new GeckoError(`GeckoTerminal ${res.status} after ${attempt} attempts: ${path}`, res.status);
          const ra = Number(res.headers.get("retry-after"));
          // Retry-After is a floor, never shortened; jitter is added on top
          // (and to plain backoff) so retries do not synchronise (L-5).
          const wait = Number.isFinite(ra) && ra > 0
            ? Math.min(ra * 1000, 120000) + Math.random() * 250
            : delayMs * (0.5 + Math.random());
          await new Promise((r) => setTimeout(r, wait));
          delayMs *= 2;
          continue;
        }
        if (!res.ok) throw new GeckoError(`GeckoTerminal HTTP ${res.status}: ${path}`, res.status);
        let parsed: unknown;
        try { parsed = JSON.parse(text) as unknown; }
        catch { throw new GeckoError(`GeckoTerminal returned invalid JSON: ${path}`, res.status); }
        this.persistRaw(path, url, text); // only valid 2xx JSON is persisted
        return parsed;
      } catch (err) {
        if (err instanceof GeckoError) throw err;
        if (attempt > this.config.maxRetries) throw new GeckoError(`GeckoTerminal request failed after ${attempt} attempts: ${path} (${(err as Error).message})`);
        await new Promise((r) => setTimeout(r, delayMs * (0.5 + Math.random()))); // jittered backoff (L-5)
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
      const name = `${stamp}_${kind}_${(Math.random().toString(36).slice(2) + "000000").slice(0, 6)}.json`;
      writeFileSync(join(dir, name), body);
      // Prune ONLY manifest-recorded files beyond the cap (M-11): pattern
      // matching alone deleted shipped/foreign history files.
      recordAndPruneRawFile(dir, name);
    } catch { /* audit persistence must never break ingestion */ }
  }

  async trendingPools(page = 1): Promise<{ pools: PoolInfo[]; skipped: number }> {
    const json = await this.get(`/networks/${encodeURIComponent(this.config.network)}/trending_pools?page=${encodeURIComponent(String(page))}`);
    return normalizePoolList((json as Record<string, unknown>).data);
  }

  async newPools(page = 1): Promise<{ pools: PoolInfo[]; skipped: number }> {
    const json = await this.get(`/networks/${encodeURIComponent(this.config.network)}/new_pools?page=${encodeURIComponent(String(page))}`);
    return normalizePoolList((json as Record<string, unknown>).data);
  }

  async poolDetail(poolAddress: string): Promise<PoolInfo> {
    const json = await this.get(`/networks/${encodeURIComponent(this.config.network)}/pools/${encodeURIComponent(poolAddress)}?include=base_token,quote_token,dex`);
    const data = (json as Record<string, unknown>).data;
    if (!data) throw new GeckoError(`pool not found: ${poolAddress}`, 404);
    const pool = normalizePool(data);
    const included = (json as Record<string, unknown>).included;
    if (Array.isArray(included)) {
      for (const inc of included) {
        const rec = inc as Record<string, unknown>;
        if (rec.type === "token" && typeof rec.id === "string") {
          const attrs = rec.attributes as Record<string, unknown> | undefined;
          const sym = attrs ? sanitizeProviderString(attrs.symbol) : null;
          if (rec.id.endsWith(`_${pool.baseTokenAddress ?? ""}`) || (pool.baseTokenAddress && rec.id === `${this.config.network}_${pool.baseTokenAddress}`)) pool.baseTokenSymbol = sym;
          if (rec.id.endsWith(`_${pool.quoteTokenAddress ?? ""}`) || (pool.quoteTokenAddress && rec.id === `${this.config.network}_${pool.quoteTokenAddress}`)) pool.quoteTokenSymbol = sym;
        }
        if (rec.type === "dex" && typeof rec.id === "string") pool.dex = sanitizeProviderAddress(rec.id, 64) ?? sanitizeProviderString(rec.id, 64);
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
    const json = await this.get(`/networks/${encodeURIComponent(this.config.network)}/pools/${encodeURIComponent(poolAddress)}/ohlcv/day?aggregate=1&limit=${encodeURIComponent(String(limit))}&currency=usd`);
    return normalizeOhlcv(json, 86400);
  }

  async hourlyOhlcv(poolAddress: string, limit = 1000): Promise<OhlcvCandle[]> {
    const json = await this.get(`/networks/${encodeURIComponent(this.config.network)}/pools/${encodeURIComponent(poolAddress)}/ohlcv/hour?aggregate=1&limit=${encodeURIComponent(String(limit))}&currency=usd`);
    return normalizeOhlcv(json, 3600);
  }
}

export { utcNow };
