/**
 * Rebuild the live database from the shipped data/raw/*.json files.
 * Usage: ATLAS_DB=<path> node scripts/rebuild-db-from-raw.mjs [--force]
 *
 * No live API calls: every pool, candle, and snapshot comes from the raw
 * GeckoTerminal responses preserved under data/raw/ (M-DEMO). The rebuild is
 * deterministic — same files in, same pools/candles/signals/outcomes out —
 * so `npm run demo` works end-to-end from a fresh clone, where the live
 * database (data/market-atlas.db) is absent because it is gitignored.
 *
 * What is rebuilt:
 * - Pools: from pool-detail files only (data is an object, not a list).
 *   List files (trending/new pools) are skipped: they name pools that were
 *   discovered but never ingested, and the live DB holds only ingested pools.
 *   Files are processed in filename order (ISO-timestamp prefix), which
 *   reproduces the live DB's pool insertion order.
 * - Snapshots: one per successful pool-detail file, timestamped from the
 *   filename's ISO prefix (clone-independent; file mtimes are not preserved
 *   by git). Error bodies (429s, `{status: ...}`) are skipped and counted.
 * - Candles: from OHLCV files, mapped to pools via meta.base.address
 *   (base-token mint, unique across the 8 pools). The timeframe is inferred
 *   from candle spacing (3600s = hour, 86400s = day; raw filenames before
 *   v1.3.0 did not record it). Duplicates across re-fetched files are
 *   ignored by the UNIQUE (pool_id, timeframe, timestamp) constraint,
 *   exactly as live ingestion does.
 * - Signals: detection runs daily first, then hourly, per pool in
 *   candle-count-desc / address-asc order, which reproduces the live DB's
 *   daily signal ids 1-5 followed by the hourly signals.
 * - Outcomes: evaluated for every elapsed window under the current rules.
 *
 * Guard: ATLAS_DB must be explicitly set, and the target must be empty/new
 * unless --force is passed (rebuilding in place over a populated DB would
 * silently mix rebuilt rows with live ones).
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { existsSync, realpathSync } from "node:fs";
import { resolve as resolvePath } from "node:path";
import { DatabaseSync } from "node:sqlite";
function guardTarget(atlasDb, { allowLive = false, force = false } = {}) {
  const target = resolvePath(process.cwd(), atlasDb);
  const live = resolvePath(process.cwd(), "data/market-atlas.db");
  const real = (p) => { try { return realpathSync(p); } catch { return p; } };
  if (!allowLive && real(target) === real(live)) {
    console.error(`Refusing to run: target resolves to the live database (${live}).`);
    process.exit(1);
  }
  if (existsSync(target) && !force) {
    // Inspect WITHOUT migrating/writing: read-only open, count rows if tables exist.
    let rows = 0;
    try {
      const ro = new DatabaseSync(target, { readOnly: true });
      for (const t of ["pools", "candles", "signals", "outcomes", "reports"]) {
        const has = ro.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(t);
        if (has) rows += ro.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n;
      }
      ro.close();
    } catch { /* unreadable/empty file: openDb will surface real errors */ }
    if (rows > 0) {
      console.error(`Refusing to run: target ${target} already holds ${rows} rows. Delete it first${allowLive ? " or pass --force" : ""}.`);
      process.exit(1);
    }
  }
  return target;
}

import { openDb, upsertPool, insertCandles, insertSnapshot, insertSignal, getCandles, dbStats, utcNow, recordExcavation, retractStaleSignals } from "../dist/src/db.js";
import { loadConfig } from "../dist/src/config.js";
import { normalizePool, normalizeOhlcv } from "../dist/src/gecko.js";
import { detectSignals } from "../dist/src/engine.js";
import { evaluatePendingOutcomes } from "../dist/src/evaluate.js";

const DAY = 86400;

const atlasDb = process.env.ATLAS_DB;
if (!atlasDb) {
  console.error("Refusing to run: ATLAS_DB is not set.");
  console.error("Usage: ATLAS_DB=data/market-atlas.db node scripts/rebuild-db-from-raw.mjs [--force]");
  process.exit(1);
}
const force = process.argv.includes("--force");

// Guard BEFORE opening: populated target refused unless --force (demo
// rebuilds the live path only when it is missing/empty).
guardTarget(atlasDb, { allowLive: true, force });
const config = loadConfig();
const db = openDb(config);

/** Timestamp encoded in a raw-file name prefix, e.g. 2026-12-10T11-52-15-840Z_... */
function fileTimestamp(name) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z/.exec(name);
  if (!m) return null;
  const [, y, mo, d, h, mi, s, ms] = m;
  return Math.floor(new Date(`${y}-${mo}-${d}T${h}:${mi}:${s}.${ms}Z`).getTime() / 1000);
}

const rawDir = resolve(process.cwd(), config.rawDir);
const files = readdirSync(rawDir).filter((f) => f.endsWith(".json")).sort();

let poolFiles = 0;
let ohlcvFiles = 0;
let skipped = 0;
/** base-token mint -> pool row (built from pool-detail files). */
const byMint = new Map();
/** pool address -> pool row, in first-seen (filename) order. */
const poolsByAddress = new Map();

for (const name of files) {
  if (name.includes("_ohlcv_")) continue; // handled in the OHLCV pass below
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(join(rawDir, name), "utf-8"));
  } catch {
    skipped++;
    continue;
  }
  if (!parsed || typeof parsed !== "object" || parsed.data === undefined) { skipped++; continue; } // error body ({status: ...})
  if (Array.isArray(parsed.data)) continue; // list file (trending/new pools): intentionally skipped
  if (!parsed.data?.attributes || !parsed.data?.relationships) { skipped++; continue; } // malformed pool detail
  let info;
  try {
    info = normalizePool(parsed.data);
  } catch {
    skipped++;
    continue;
  }
  const pool = upsertPool(db, {
    network: config.network,
    pool_address: info.poolAddress,
    base_token_address: info.baseTokenAddress,
    quote_token_address: info.quoteTokenAddress,
    base_token_symbol: info.baseTokenSymbol,
    quote_token_symbol: info.quoteTokenSymbol,
    dex: info.dex,
    pool_created_at: info.poolCreatedAt,
  });
  poolsByAddress.set(info.poolAddress, pool);
  if (info.baseTokenAddress) byMint.set(info.baseTokenAddress, pool);
  // One snapshot per successful pool-detail fetch, as live ingestion records.
  const ts = fileTimestamp(name) ?? Math.floor(statSync(join(rawDir, name)).mtimeMs / 1000);
  if (info.reserveUsd !== null || info.volume24hUsd !== null || info.priceUsd !== null) {
    insertSnapshot(db, { pool_id: pool.id, timestamp: ts, liquidity_usd: info.reserveUsd, volume_24h: info.volume24hUsd, price_usd: info.priceUsd, source: "geckoterminal/pool", ingested_at: utcNow() });
  }
  poolFiles++;
}

let candlesNew = 0;
for (const name of files) {
  if (!name.includes("_ohlcv_")) continue;
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(join(rawDir, name), "utf-8"));
  } catch {
    skipped++;
    continue;
  }
  if (!parsed?.meta?.base?.address) { skipped++; continue; } // error body, not OHLCV
  const pool = byMint.get(parsed.meta.base.address);
  if (!pool) { skipped++; continue; } // OHLCV for a pool with no detail file
  let rows;
  try {
    rows = normalizeOhlcv(parsed);
  } catch {
    skipped++;
    continue;
  }
  // Timeframe from candle spacing: hourly files have 3600s between candles,
  // daily files 86400s. Anything else is not a shape we can trust — skip it.
  const deltas = rows.slice(1).map((c, i) => c.timestamp - rows[i].timestamp).sort((a, b) => a - b);
  const medianDelta = deltas.length ? deltas[Math.floor(deltas.length / 2)] : null;
  const timeframe = medianDelta === 3600 ? "hour" : medianDelta === 86400 ? "day" : null;
  if (!timeframe) { skipped++; continue; }
  const period = timeframe === "hour" ? 3600 : 86400;
  candlesNew += insertCandles(db, rows.filter((c) => c.timestamp % period === 0).map((c) => ({
    pool_id: pool.id, timeframe, timestamp: c.timestamp, open: c.open, high: c.high,
    low: c.low, close: c.close, volume: c.volume, source: `geckoterminal/ohlcv/${timeframe}`, ingested_at: utcNow(),
  })));
  ohlcvFiles++;
}

// Detection: daily first (reproduces live daily signal ids 1-5), then hourly,
// each in candle-count-desc / address-asc order.
let signalsNew = 0;
for (const timeframe of ["day", "hour"]) {
  const minCandles = config.timeframes[timeframe].minCandles;
  const poolsWithCandles = [...poolsByAddress.values()]
    .map((pool) => ({ pool, n: getCandles(db, pool.id, timeframe).length }))
    .filter((p) => p.n >= minCandles)
    .sort((a, b) => b.n - a.n || (a.pool.pool_address < b.pool.pool_address ? -1 : 1));
  for (const { pool } of poolsWithCandles) {
    const candles = getCandles(db, pool.id, timeframe);
    const snaps = db.prepare("SELECT * FROM snapshots WHERE pool_id = ? ORDER BY timestamp ASC").all(pool.id);
    const detected = detectSignals(pool.pool_address, candles, snaps, config, timeframe);
    retractStaleSignals(db, pool.id, timeframe, new Set(detected.map((d) => d.detectedAt)));
    recordExcavation(db, pool.id, timeframe, candles.length, detected.length);
    for (const d of detected) {
      insertSignal(db, {
        pool_id: pool.id, signal_type: "UNUSUAL_TURNOVER", timeframe, detected_at: d.detectedAt,
        baseline_value: d.baselineValue, observed_value: d.observedValue, price_change_pct: d.priceChangePct,
        evidence_json: JSON.stringify(d.evidence), engine_version: config.engineVersion, created_at: utcNow(),
      });
      signalsNew++;
    }
  }
}

const nowTs = Math.floor(Date.now() / 1000);
const evaluated = evaluatePendingOutcomes(db, config, nowTs);
const stats = dbStats(db);
db.close();
console.log(`Rebuilt ${atlasDb} from ${rawDir} (no live API calls):`);
console.log(`  pool-detail files: ${poolFiles}, ohlcv files: ${ohlcvFiles}, skipped (error bodies/unusable): ${skipped}`);
console.log(`  pools=${stats.pools} candles=${stats.candles} snapshots=${stats.snapshots} signals=${stats.signals} outcomes=${stats.outcomes} (+${candlesNew} candles, ${signalsNew} signals, ${evaluated.length} outcome windows this run)`);
