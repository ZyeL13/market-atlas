import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { AtlasConfig } from "./config.js";
import { parseTimeframe, type Timeframe } from "./timeframe.js";

export type { Timeframe };
export const SCHEMA_VERSION = 2;

/** Migration 001 — full initial schema. Later versions append new migrations here. */
const MIGRATION_001 = `
CREATE TABLE IF NOT EXISTS schema_version (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS pools (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  network TEXT NOT NULL,
  pool_address TEXT NOT NULL,
  base_token_address TEXT,
  quote_token_address TEXT,
  base_token_symbol TEXT,
  quote_token_symbol TEXT,
  dex TEXT,
  pool_created_at TEXT,
  first_seen_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (network, pool_address)
);
CREATE TABLE IF NOT EXISTS candles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  pool_id INTEGER NOT NULL REFERENCES pools(id),
  timeframe TEXT NOT NULL,
  timestamp INTEGER NOT NULL,
  open REAL NOT NULL,
  high REAL NOT NULL,
  low REAL NOT NULL,
  close REAL NOT NULL,
  volume REAL NOT NULL,
  source TEXT NOT NULL,
  ingested_at TEXT NOT NULL,
  UNIQUE (pool_id, timeframe, timestamp)
);
CREATE TABLE IF NOT EXISTS snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  pool_id INTEGER NOT NULL REFERENCES pools(id),
  timestamp INTEGER NOT NULL,
  liquidity_usd REAL,
  volume_24h REAL,
  price_usd REAL,
  source TEXT NOT NULL,
  ingested_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS signals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  pool_id INTEGER NOT NULL REFERENCES pools(id),
  signal_type TEXT NOT NULL,
  detected_at INTEGER NOT NULL,
  baseline_value REAL,
  observed_value REAL,
  price_change_pct REAL,
  evidence_json TEXT NOT NULL,
  engine_version TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (pool_id, signal_type, detected_at)
);
CREATE TABLE IF NOT EXISTS outcomes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  signal_id INTEGER NOT NULL REFERENCES signals(id),
  evaluation_window_days INTEGER NOT NULL,
  evaluated_at TEXT NOT NULL,
  outcome_label TEXT NOT NULL,
  observed_metrics_json TEXT NOT NULL,
  evaluation_version TEXT NOT NULL,
  UNIQUE (signal_id, evaluation_window_days)
);
CREATE TABLE IF NOT EXISTS reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  signal_id INTEGER NOT NULL REFERENCES signals(id),
  generated_at TEXT NOT NULL,
  model TEXT NOT NULL,
  prompt_version TEXT NOT NULL,
  report_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS raw_responses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  pool_address TEXT,
  url TEXT NOT NULL,
  fetched_at TEXT NOT NULL,
  body TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_candles_pool_time ON candles(pool_id, timeframe, timestamp);
CREATE INDEX IF NOT EXISTS idx_candles_timestamp ON candles(timestamp);
CREATE INDEX IF NOT EXISTS idx_snapshots_pool_time ON snapshots(pool_id, timestamp);
CREATE INDEX IF NOT EXISTS idx_signals_pool_type ON signals(pool_id, signal_type);
CREATE INDEX IF NOT EXISTS idx_signals_detected ON signals(detected_at);
CREATE INDEX IF NOT EXISTS idx_outcomes_signal ON outcomes(signal_id);
`;

/**
 * Migration 002 — hourly timeframe support (schema v2, v1.3.0).
 * Canonical copy in migrations/002_hourly_timeframe.sql.
 *
 * - signals gains `timeframe` ('day' | 'hour', existing rows backfilled
 *   'day') and the unique constraint becomes
 *   (pool_id, signal_type, timeframe, detected_at) so an hourly signal at a
 *   day boundary cannot collide with a daily signal.
 * - outcomes gains `window_periods`: the evaluation window counted in
 *   PERIODS of the signal's timeframe (7/14 for daily, 24/72 for hourly),
 *   backfilled from evaluation_window_days. The legacy
 *   evaluation_window_days column is kept (same value) for compatibility;
 *   window_periods + the signal's timeframe is the unambiguous unit.
 * Table rebuilds preserve every existing row and id.
 */
const MIGRATION_002 = `
PRAGMA foreign_keys = OFF;
BEGIN IMMEDIATE;
CREATE TABLE signals_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  pool_id INTEGER NOT NULL REFERENCES pools(id),
  signal_type TEXT NOT NULL,
  timeframe TEXT NOT NULL DEFAULT 'day' CHECK (timeframe IN ('day', 'hour')),
  detected_at INTEGER NOT NULL,
  baseline_value REAL,
  observed_value REAL,
  price_change_pct REAL,
  evidence_json TEXT NOT NULL,
  engine_version TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (pool_id, signal_type, timeframe, detected_at)
);
INSERT INTO signals_new (id, pool_id, signal_type, timeframe, detected_at, baseline_value, observed_value, price_change_pct, evidence_json, engine_version, created_at)
  SELECT id, pool_id, signal_type, 'day', detected_at, baseline_value, observed_value, price_change_pct, evidence_json, engine_version, created_at FROM signals;
DROP TABLE signals;
ALTER TABLE signals_new RENAME TO signals;
CREATE TABLE outcomes_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  signal_id INTEGER NOT NULL REFERENCES signals(id),
  evaluation_window_days INTEGER NOT NULL,
  window_periods INTEGER NOT NULL,
  evaluated_at TEXT NOT NULL,
  outcome_label TEXT NOT NULL,
  observed_metrics_json TEXT NOT NULL,
  evaluation_version TEXT NOT NULL,
  UNIQUE (signal_id, window_periods)
);
INSERT INTO outcomes_new (id, signal_id, evaluation_window_days, window_periods, evaluated_at, outcome_label, observed_metrics_json, evaluation_version)
  SELECT id, signal_id, evaluation_window_days, evaluation_window_days, evaluated_at, outcome_label, observed_metrics_json, evaluation_version FROM outcomes;
DROP TABLE outcomes;
ALTER TABLE outcomes_new RENAME TO outcomes;
CREATE INDEX IF NOT EXISTS idx_signals_pool_type ON signals(pool_id, signal_type);
CREATE INDEX IF NOT EXISTS idx_signals_detected ON signals(detected_at);
CREATE INDEX IF NOT EXISTS idx_signals_timeframe ON signals(timeframe, detected_at);
CREATE INDEX IF NOT EXISTS idx_outcomes_signal ON outcomes(signal_id);
COMMIT;
PRAGMA foreign_keys = ON;
`;

export interface PoolRow {
  id: number;
  network: string;
  pool_address: string;
  base_token_address: string | null;
  quote_token_address: string | null;
  base_token_symbol: string | null;
  quote_token_symbol: string | null;
  dex: string | null;
  pool_created_at: string | null;
  first_seen_at: string;
  created_at: string;
  updated_at: string;
}

export interface CandleRow {
  id: number;
  pool_id: number;
  timeframe: string;
  timestamp: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  source: string;
  ingested_at: string;
}

export interface SnapshotRow {
  id: number;
  pool_id: number;
  timestamp: number;
  liquidity_usd: number | null;
  volume_24h: number | null;
  price_usd: number | null;
  source: string;
  ingested_at: string;
}

export interface SignalRow {
  id: number;
  pool_id: number;
  signal_type: string;
  timeframe: Timeframe;
  detected_at: number;
  baseline_value: number | null;
  observed_value: number | null;
  price_change_pct: number | null;
  evidence_json: string;
  engine_version: string;
  created_at: string;
}

export interface OutcomeRow {
  id: number;
  signal_id: number;
  /** Legacy column, same value as window_periods (kept for compatibility). */
  evaluation_window_days: number;
  /** Evaluation window in periods of the signal's timeframe (unambiguous unit). */
  window_periods: number;
  evaluated_at: string;
  outcome_label: string;
  observed_metrics_json: string;
  evaluation_version: string;
}

export function utcNow(): string {
  return new Date().toISOString();
}

export function openDb(config: AtlasConfig): DatabaseSync {
  const dbPath = resolve(process.cwd(), process.env.ATLAS_DB ?? config.dbPath);
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA synchronous = NORMAL;");
  // A second writer waits (up to this timeout) instead of failing instantly
  // with "database is locked" (M6). Default 5000ms, via config.dbBusyTimeoutMs.
  db.exec(`PRAGMA busy_timeout = ${config.dbBusyTimeoutMs};`);
  db.exec(MIGRATION_001);
  // Migration 002 applies iff the v1 signals table lacks the timeframe column
  // (fresh DBs get v1 from MIGRATION_001, then upgrade through the same path
  // as existing live DBs, so both are exercised identically).
  const signalCols = db.prepare("PRAGMA table_info(signals)").all() as unknown as { name: string }[];
  if (!signalCols.some((c) => c.name === "timeframe")) {
    db.exec(MIGRATION_002);
    db.exec("PRAGMA foreign_keys = ON;");
  }
  const row = db.prepare("SELECT version FROM schema_version ORDER BY version DESC LIMIT 1").get() as unknown as { version: number } | undefined;
  if (!row || row.version < SCHEMA_VERSION) {
    db.prepare("INSERT OR IGNORE INTO schema_version (version, applied_at) VALUES (?, ?)").run(SCHEMA_VERSION, utcNow());
  }
  return db;
}

export function upsertPool(db: DatabaseSync, p: {
  network: string; pool_address: string; base_token_address?: string | null;
  quote_token_address?: string | null; base_token_symbol?: string | null;
  quote_token_symbol?: string | null; dex?: string | null; pool_created_at?: string | null;
}): PoolRow {
  const now = utcNow();
  db.prepare(`INSERT INTO pools (network, pool_address, base_token_address, quote_token_address,
      base_token_symbol, quote_token_symbol, dex, pool_created_at, first_seen_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(network, pool_address) DO UPDATE SET
      base_token_symbol = COALESCE(excluded.base_token_symbol, pools.base_token_symbol),
      quote_token_symbol = COALESCE(excluded.quote_token_symbol, pools.quote_token_symbol),
      dex = COALESCE(excluded.dex, pools.dex),
      pool_created_at = COALESCE(excluded.pool_created_at, pools.pool_created_at),
      updated_at = excluded.updated_at`)
    .run(p.network, p.pool_address, p.base_token_address ?? null, p.quote_token_address ?? null,
      p.base_token_symbol ?? null, p.quote_token_symbol ?? null, p.dex ?? null,
      p.pool_created_at ?? null, now, now, now);
  const row = db.prepare("SELECT * FROM pools WHERE network = ? AND pool_address = ?").get(p.network, p.pool_address) as unknown as PoolRow;
  return row;
}

export function getPoolByAddress(db: DatabaseSync, network: string, address: string): PoolRow | undefined {
  return db.prepare("SELECT * FROM pools WHERE network = ? AND pool_address = ?").get(network, address) as PoolRow | undefined;
}

export function getPoolById(db: DatabaseSync, id: number): PoolRow | undefined {
  return db.prepare("SELECT * FROM pools WHERE id = ?").get(id) as PoolRow | undefined;
}

/** Insert candles, skipping duplicates (UNIQUE pool_id+timeframe+timestamp). Returns # newly inserted. */
export function insertCandles(db: DatabaseSync, candles: Omit<CandleRow, "id">[]): number {
  let inserted = 0;
  const stmt = db.prepare(`INSERT OR IGNORE INTO candles
    (pool_id, timeframe, timestamp, open, high, low, close, volume, source, ingested_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  // Multi-row write in one explicit transaction (DatabaseSync has no
  // typed .transaction() in @types/node 24; BEGIN/COMMIT is equivalent).
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const c of candles) {
      const r = stmt.run(c.pool_id, c.timeframe, c.timestamp, c.open, c.high, c.low, c.close, c.volume, c.source, c.ingested_at);
      inserted += Number(r.changes);
    }
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
  return inserted;
}

export function getCandles(db: DatabaseSync, poolId: number, timeframe: string, upTo?: number): CandleRow[] {
  if (upTo !== undefined) {
    return db.prepare("SELECT * FROM candles WHERE pool_id = ? AND timeframe = ? AND timestamp <= ? ORDER BY timestamp ASC")
      .all(poolId, timeframe, upTo) as unknown as CandleRow[];
  }
  return db.prepare("SELECT * FROM candles WHERE pool_id = ? AND timeframe = ? ORDER BY timestamp ASC")
    .all(poolId, timeframe) as unknown as CandleRow[];
}

export function insertSnapshot(db: DatabaseSync, s: Omit<SnapshotRow, "id">): number {
  const r = db.prepare(`INSERT INTO snapshots (pool_id, timestamp, liquidity_usd, volume_24h, price_usd, source, ingested_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run(s.pool_id, s.timestamp, s.liquidity_usd, s.volume_24h, s.price_usd, s.source, s.ingested_at);
  return Number(r.lastInsertRowid);
}

/** Latest snapshot at or before a unix timestamp (point-in-time correct), or null. */
export function snapshotAtOrBefore(db: DatabaseSync, poolId: number, ts: number): SnapshotRow | undefined {
  return db.prepare("SELECT * FROM snapshots WHERE pool_id = ? AND timestamp <= ? ORDER BY timestamp DESC LIMIT 1")
    .get(poolId, ts) as SnapshotRow | undefined;
}

/**
 * Insert a signal, or refresh its stored evidence when it already exists.
 * Re-running detection (e.g. after an engine fix) recomputes the evidence
 * instead of silently keeping the stale row: the row keeps its id, but
 * baseline/observed/price/evidence/engine_version are overwritten with the
 * newly computed values. This is what makes `atlas excavate` a safe
 * re-excavation after an engine-version change.
 */
export function insertSignal(db: DatabaseSync, s: Omit<SignalRow, "id" | "timeframe"> & { timeframe?: Timeframe }): number {
  const timeframe = parseTimeframe(s.timeframe ?? "day", "signal timeframe");
  db.prepare(`INSERT INTO signals
    (pool_id, signal_type, timeframe, detected_at, baseline_value, observed_value, price_change_pct, evidence_json, engine_version, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(pool_id, signal_type, timeframe, detected_at) DO UPDATE SET
      baseline_value = excluded.baseline_value,
      observed_value = excluded.observed_value,
      price_change_pct = excluded.price_change_pct,
      evidence_json = excluded.evidence_json,
      engine_version = excluded.engine_version`)
    .run(s.pool_id, s.signal_type, timeframe, s.detected_at, s.baseline_value, s.observed_value, s.price_change_pct, s.evidence_json, s.engine_version, s.created_at);
  const row = db.prepare("SELECT id FROM signals WHERE pool_id = ? AND signal_type = ? AND timeframe = ? AND detected_at = ?")
    .get(s.pool_id, s.signal_type, timeframe, s.detected_at) as unknown as { id: number };
  return row.id;
}

export function getSignalById(db: DatabaseSync, id: number): SignalRow | undefined {
  return db.prepare("SELECT * FROM signals WHERE id = ?").get(id) as SignalRow | undefined;
}

export function listSignals(db: DatabaseSync, limit = 50, timeframe?: Timeframe): SignalRow[] {
  if (timeframe !== undefined) {
    return db.prepare("SELECT * FROM signals WHERE timeframe = ? ORDER BY detected_at DESC LIMIT ?")
      .all(parseTimeframe(timeframe), limit) as unknown as SignalRow[];
  }
  return db.prepare("SELECT * FROM signals ORDER BY detected_at DESC LIMIT ?").all(limit) as unknown as SignalRow[];
}

/**
 * ALL signals, oldest first, no cap (audit L2 fix, v1.4.0). Evaluation must
 * never use the capped newest-first listSignals: once a timeframe passed
 * 500 signals, the oldest ones fell out of the evaluation window forever
 * and survival stats silently biased toward recent signals. Oldest-first
 * also means an interrupted evaluation run leaves the newest pending,
 * never the oldest.
 */
export function listAllSignals(db: DatabaseSync, timeframe?: Timeframe): SignalRow[] {
  if (timeframe !== undefined) {
    return db.prepare("SELECT * FROM signals WHERE timeframe = ? ORDER BY detected_at ASC, id ASC")
      .all(parseTimeframe(timeframe)) as unknown as SignalRow[];
  }
  return db.prepare("SELECT * FROM signals ORDER BY detected_at ASC, id ASC").all() as unknown as SignalRow[];
}

export function upsertOutcome(db: DatabaseSync, o: Omit<OutcomeRow, "id" | "window_periods"> & { window_periods?: number }): number {
  const windowPeriods = o.window_periods ?? o.evaluation_window_days;
  const r = db.prepare(`INSERT INTO outcomes (signal_id, evaluation_window_days, window_periods, evaluated_at, outcome_label, observed_metrics_json, evaluation_version)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(signal_id, window_periods) DO UPDATE SET
      evaluation_window_days = excluded.evaluation_window_days,
      evaluated_at = excluded.evaluated_at, outcome_label = excluded.outcome_label,
      observed_metrics_json = excluded.observed_metrics_json, evaluation_version = excluded.evaluation_version`)
    .run(o.signal_id, windowPeriods, windowPeriods, o.evaluated_at, o.outcome_label, o.observed_metrics_json, o.evaluation_version);
  return Number(r.lastInsertRowid);
}

export function getOutcomes(db: DatabaseSync, signalId: number): OutcomeRow[] {
  return db.prepare("SELECT * FROM outcomes WHERE signal_id = ? ORDER BY window_periods ASC").all(signalId) as unknown as OutcomeRow[];
}

export function storeRaw(db: DatabaseSync, kind: string, poolAddress: string | null, url: string, body: string): void {
  db.prepare("INSERT INTO raw_responses (kind, pool_address, url, fetched_at, body) VALUES (?, ?, ?, ?, ?)")
    .run(kind, poolAddress, url, utcNow(), body);
}

export function dbStats(db: DatabaseSync): Record<string, number> {
  const out: Record<string, number> = {};
  for (const t of ["pools", "candles", "snapshots", "signals", "outcomes", "reports", "raw_responses"]) {
    out[t] = (db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as unknown as { n: number }).n;
  }
  return out;
}

/** Candle/signal counts broken down by timeframe (status/overview). */
export function dbStatsByTimeframe(db: DatabaseSync): { candles: Record<Timeframe, number>; signals: Record<Timeframe, number> } {
  const count = (table: string, tf: Timeframe): number =>
    (db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE timeframe = ?`).get(tf) as unknown as { n: number }).n;
  return {
    candles: { day: count("candles", "day"), hour: count("candles", "hour") },
    signals: { day: count("signals", "day"), hour: count("signals", "hour") },
  };
}
