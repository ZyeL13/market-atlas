import { DatabaseSync } from "node:sqlite";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, resolve } from "node:path";
import { DEFAULT_CONFIG, rulerForEvaluationVersion, timeframeParams, type AtlasConfig } from "./config.js";
import { parseTimeframe, PERIOD_SECONDS, type Timeframe } from "./timeframe.js";

export type { Timeframe };
export const SCHEMA_VERSION = 8;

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

/** Migration 003 — excavation coverage log (schema v3, v1.5.0): which
 * pool/timeframes have actually been excavated, so statistics can report
 * coverage instead of assuming every ingested pool was analysed. */
const MIGRATION_003 = `
CREATE TABLE IF NOT EXISTS excavation_log (
  pool_id INTEGER NOT NULL REFERENCES pools(id),
  timeframe TEXT NOT NULL CHECK (timeframe IN ('day','hour')),
  excavated_at TEXT NOT NULL,
  candle_count INTEGER NOT NULL,
  signal_count INTEGER NOT NULL,
  PRIMARY KEY (pool_id, timeframe)
);
`;

/** Migration 004 — outcome input fingerprint (schema v4, v1.6.0): hash of
 * every input an outcome was computed from (event + window candles incl.
 * final-observed status, snapshots, survival thresholds, evaluation
 * version/windows). Nullable: pre-v4 rows carry NULL and are recomputed
 * once by the next evaluate, which stamps the fingerprint. Applied as a
 * column-presence check in openDb (SQLite has no ADD COLUMN IF NOT EXISTS). */
const MIGRATION_004 = `ALTER TABLE outcomes ADD COLUMN input_fingerprint TEXT;`;

/** Migration 005 — excavation candle fingerprint (schema v5, v1.6.1):
 * hash of the final-observed candles an excavation actually ran over
 * (timestamp + OHLCV + ingested_at), so coverage freshness notices a
 * REVISED existing candle, not only a changed final-candle count.
 * Nullable: pre-v5 rows carry NULL and count as stale/unknown coverage
 * (never fresh) until the next excavation stamps the fingerprint.
 * Applied as a column-presence check in openDb, same self-heal pattern
 * as migration 004. Canonical copy in
 * migrations/005_excavation_candle_fingerprint.sql. */
const MIGRATION_005 = `ALTER TABLE excavation_log ADD COLUMN candle_fingerprint TEXT;`;

/** Migration 006 — versioned outcomes (schema v6, v1.7.0 Phase 0): the
 * outcomes unique key becomes (signal_id, window_periods,
 * evaluation_version) so re-evaluating under atlas-eval/2.0.0 (pre-event
 * baseline ruler) ADDS rows instead of silently overwriting the legacy
 * ruler's outcomes. Old and new labels stay comparable side by side.
 * Canonical copy in migrations/006_versioned_outcomes.sql. Applied in
 * openDb when the existing outcomes table lacks the triple unique key. */
const MIGRATION_006 = `
PRAGMA foreign_keys = OFF;
BEGIN IMMEDIATE;
CREATE TABLE outcomes_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  signal_id INTEGER NOT NULL REFERENCES signals(id),
  evaluation_window_days INTEGER NOT NULL,
  window_periods INTEGER NOT NULL,
  evaluated_at TEXT NOT NULL,
  outcome_label TEXT NOT NULL,
  observed_metrics_json TEXT NOT NULL,
  evaluation_version TEXT NOT NULL,
  input_fingerprint TEXT,
  UNIQUE (signal_id, window_periods, evaluation_version)
);
INSERT INTO outcomes_new (id, signal_id, evaluation_window_days, window_periods, evaluated_at, outcome_label, observed_metrics_json, evaluation_version, input_fingerprint)
  SELECT id, signal_id, evaluation_window_days, window_periods, evaluated_at, outcome_label, observed_metrics_json, evaluation_version, input_fingerprint FROM outcomes;
DROP TABLE outcomes;
ALTER TABLE outcomes_new RENAME TO outcomes;
CREATE INDEX IF NOT EXISTS idx_outcomes_signal ON outcomes(signal_id);
COMMIT;
PRAGMA foreign_keys = ON;
`;

/** Migration 007 — prospective enrollment registry (schema v7, v1.9.0):
 * membership in the prospective candidate leg is fixed by an enrollment
 * row created before the outcome window elapses, hashing the frozen
 * rule+parameters and the exact baseline/event inputs. Backfilled or
 * revised history can therefore never create/move/remove a counted
 * episode silently (v1.8.0 re-audit H-2). Canonical copy in
 * migrations/007_prospective_registry.sql. */
export const MIGRATION_007 = `
CREATE TABLE IF NOT EXISTS prospective_enrollments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  pool_id INTEGER NOT NULL REFERENCES pools(id),
  pool_address TEXT NOT NULL,
  event_ts INTEGER NOT NULL,
  arm TEXT NOT NULL CHECK (arm IN ('candidate','plainSpike')),
  rule_hash TEXT NOT NULL,
  params_json TEXT NOT NULL,
  input_hash TEXT NOT NULL,
  provenance_ts INTEGER NOT NULL,
  enrolled_at INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('enrolled','excluded')),
  flag_reason TEXT,
  UNIQUE (pool_id, event_ts, rule_hash)
);
CREATE INDEX IF NOT EXISTS idx_prospective_enrollments_event ON prospective_enrollments(event_ts);
`;
export interface ProspectiveEnrollmentRow {
  id: number; pool_id: number; pool_address: string; event_ts: number;
  arm: "candidate" | "plainSpike"; rule_hash: string; params_json: string;
  input_hash: string; provenance_ts: number; enrolled_at: number;
  status: "enrolled" | "excluded"; flag_reason: string | null;
  /** Schema v8 hash chain (null only on pre-v8 legacy rows, which readout
   * flags/excludes as unchained — never silently trusted). */
  prev_hash: string | null; row_hash: string | null;
}
export interface ProspectiveOutcomeFreezeRow {
  id: number; enrollment_id: number; window_periods: number;
  label: string; outcome_hash: string; recorded_at: number;
  prev_hash: string; row_hash: string;
}
/** Migration 008 — prospective registry hash chain + outcome freezes
 * (schema v8, v1.10.0; v1.9.0 re-audit H-2 residual): enrollment rows
 * gain prev_hash/row_hash (append-only chain over every registry field)
 * and outcome labels are frozen in prospective_outcome_freezes, itself
 * hash-chained, with a fingerprint of the bounded outcome inputs.
 * Canonical copy in migrations/008_prospective_chain_freeze.sql. */
export const MIGRATION_008_COLUMNS = [
  "ALTER TABLE prospective_enrollments ADD COLUMN prev_hash TEXT;",
  "ALTER TABLE prospective_enrollments ADD COLUMN row_hash TEXT;",
];
export const MIGRATION_008 = `
CREATE TABLE IF NOT EXISTS prospective_outcome_freezes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  enrollment_id INTEGER NOT NULL REFERENCES prospective_enrollments(id),
  window_periods INTEGER NOT NULL,
  label TEXT NOT NULL CHECK (label IN ('SURVIVED','DEAD_END','INCONCLUSIVE')),
  outcome_hash TEXT NOT NULL,
  recorded_at INTEGER NOT NULL,
  prev_hash TEXT NOT NULL,
  row_hash TEXT NOT NULL,
  UNIQUE (enrollment_id, window_periods)
);
CREATE INDEX IF NOT EXISTS idx_prospective_freezes_enrollment ON prospective_outcome_freezes(enrollment_id);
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
  /** Hash of the inputs this outcome was computed from (schema v4).
   * NULL on pre-v4 rows: evaluate recomputes those once and stamps it. */
  input_fingerprint: string | null;
}

export function utcNow(): string {
  return new Date().toISOString();
}

export function openDb(config: AtlasConfig, opts: { readOnly?: boolean } = {}): DatabaseSync {
  const dbPath = resolve(process.cwd(), process.env.ATLAS_DB ?? config.dbPath);
  if (opts.readOnly) {
    if (!existsSync(dbPath)) throw new Error(`database not found: ${dbPath} — run 'atlas init' first`);
    const db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec(`PRAGMA busy_timeout = ${Math.trunc(config.dbBusyTimeoutMs)};`);
    assertSchemaSupported(db);
    return db;
  }
  mkdirSync(dirname(dbPath), { recursive: true });
  const existed = existsSync(dbPath);
  const db = new DatabaseSync(dbPath);
  try { chmodSync(dbPath, 0o600); } catch { /* perms best-effort on exotic fs */ }
  db.exec("PRAGMA foreign_keys = ON;");
  if (existed) assertSchemaSupported(db);
  const jm = db.prepare("PRAGMA journal_mode = WAL;").get() as unknown as { journal_mode: string } | undefined;
  if (jm && jm.journal_mode !== "wal") {
    // Not fatal (some filesystems refuse WAL) but never silent.
    console.error(`atlas: warning: journal_mode is ${jm.journal_mode}, not wal`);
  }
  db.exec("PRAGMA synchronous = NORMAL;");
  db.exec(`PRAGMA busy_timeout = ${Math.trunc(config.dbBusyTimeoutMs)};`);
  db.exec(MIGRATION_001);
  // Leftover *_new table recovery (audit B-4): migrations 002/006 rebuild
  // tables via a *_new staging table inside a transaction, so a leftover
  // can only come from manual/external interference — but it must not
  // brick every future openDb (CREATE TABLE outcomes_new would throw).
  // If the real table exists, the staging table is debris: drop it. If
  // the real table is missing, the staging table is the only copy:
  // rename it into place. Same mechanism for both rebuild migrations.
  for (const base of ["signals", "outcomes"]) {
    const staging = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name = ?").get(`${base}_new`);
    if (!staging) continue;
    const real = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name = ?").get(base);
    if (real) db.exec(`DROP TABLE ${base}_new`);
    else db.exec(`ALTER TABLE ${base}_new RENAME TO ${base}`);
  }
  const signalCols = db.prepare("PRAGMA table_info(signals)").all() as unknown as { name: string }[];
  if (!signalCols.some((c) => c.name === "timeframe")) {
    db.exec(MIGRATION_002);
    db.exec("PRAGMA foreign_keys = ON;");
  }
  db.exec(MIGRATION_003);
  const outcomeCols = db.prepare("PRAGMA table_info(outcomes)").all() as unknown as { name: string }[];
  if (!outcomeCols.some((c) => c.name === "input_fingerprint")) db.exec(MIGRATION_004);
  const excavationCols = db.prepare("PRAGMA table_info(excavation_log)").all() as unknown as { name: string }[];
  if (!excavationCols.some((c) => c.name === "candle_fingerprint")) db.exec(MIGRATION_005);
  const outcomesSql = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='outcomes'").get() as unknown as { sql: string } | undefined;
  if (outcomesSql && !/UNIQUE\s*\(\s*signal_id\s*,\s*window_periods\s*,\s*evaluation_version\s*\)/i.test(outcomesSql.sql)) {
    db.exec(MIGRATION_006);
    db.exec("PRAGMA foreign_keys = ON;");
  }
  db.exec(MIGRATION_007);
  const enrollmentCols = db.prepare("PRAGMA table_info(prospective_enrollments)").all() as unknown as { name: string }[];
  for (const col of ["prev_hash", "row_hash"]) {
    if (!enrollmentCols.some((c) => c.name === col)) {
      db.exec(`ALTER TABLE prospective_enrollments ADD COLUMN ${col} TEXT;`);
    }
  }
  db.exec(MIGRATION_008);
  const row = db.prepare("SELECT version FROM schema_version ORDER BY version DESC LIMIT 1").get() as unknown as { version: number } | undefined;
  if (!row || row.version < SCHEMA_VERSION) {
    db.prepare("INSERT OR IGNORE INTO schema_version (version, applied_at) VALUES (?, ?)").run(SCHEMA_VERSION, utcNow());
  }
  return db;
}

/** Refuse a DB written by a newer schema instead of mangling it. */
function assertSchemaSupported(db: DatabaseSync): void {
  const has = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='schema_version'").get();
  if (!has) return;
  const row = db.prepare("SELECT MAX(version) AS v FROM schema_version").get() as unknown as { v: number | null };
  if (row.v !== null && row.v > SCHEMA_VERSION) {
    throw new Error(`database schema v${row.v} is newer than this build supports (v${SCHEMA_VERSION}); refusing to open`);
  }
}

/** Final-observed candles for a pool/timeframe as of `nowTs`: period fully
 * elapsed AND the stored revision was ingested at/after period end (same
 * predicate as engine.isFinalObserved, expressed over db rows so db/stats
 * share one definition). This is the exact candle set detection runs over. */
export function finalObservedCandleRows(db: DatabaseSync, poolId: number, timeframe: Timeframe, nowTs: number): CandleRow[] {
  return getCandles(db, poolId, timeframe).filter(
    (c) => c.timestamp + PERIOD_SECONDS[timeframe] <= nowTs
      && isFinalObservedRevision(c.timestamp, timeframe, c.ingested_at)
      && Date.parse(c.ingested_at) / 1000 <= Math.max(nowTs, Math.floor(Date.now() / 1000)) + 300,
  );
}

/** SHA-256 over the final candles an excavation ran over (timestamp +
 * OHLCV + ingested_at, pool/timeframe domain-separated). Any revision to
 * an existing final candle — value or provenance stamp — changes it, so
 * coverage freshness is no longer count-only. */
export function excavationCandleFingerprint(poolId: number, timeframe: Timeframe, candles: CandleRow[]): string {
  const canonical = {
    v: 1, poolId, timeframe,
    candles: [...candles].sort((a, b) => a.timestamp - b.timestamp)
      .map((c) => [c.timestamp, c.open, c.high, c.low, c.close, c.volume, c.ingested_at]),
  };
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

/** Record an excavation and the fingerprint of the final candles it ran
 * over. Callers that already computed that set (cli excavate) pass it so
 * the stored count+fingerprint describe exactly the detection inputs;
 * other callers (rebuild script) omit it and the set is read back from
 * the DB as of now. When `finalCandles` is given its length is the
 * stored count, keeping the count/fingerprint pair consistent. */
export function recordExcavation(
  db: DatabaseSync, poolId: number, timeframe: Timeframe,
  candleCount: number, signalCount: number, finalCandles?: CandleRow[],
): void {
  const finals = finalCandles
    ?? finalObservedCandleRows(db, poolId, timeframe, Math.floor(Date.now() / 1000));
  const fingerprint = excavationCandleFingerprint(poolId, timeframe, finals);
  db.prepare(`INSERT INTO excavation_log (pool_id, timeframe, excavated_at, candle_count, signal_count, candle_fingerprint)
    VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(pool_id, timeframe) DO UPDATE SET
    excavated_at = excluded.excavated_at, candle_count = excluded.candle_count,
    signal_count = excluded.signal_count, candle_fingerprint = excluded.candle_fingerprint`)
    .run(poolId, timeframe, utcNow(), finalCandles ? finals.length : candleCount, signalCount, fingerprint);
}

/** Validated evidence parse: corrupt rows fail with a clear, attributable
 * error (callers isolate per-signal) instead of a bare TypeError. */
export interface ParsedEvidence {
  feature: { volume: number; volumeBaseline: number | null; volumeAccel: number | null; priceChangePct: number | null; volatilityPct: number | null; vlr: number | null; vlrAccel: number | null; completeness: number; baselineCount: number; timestamp?: number; baselineStartAt?: number | null; baselineEndAt?: number | null; baselineSpanSeconds?: number | null };
  /** Absent on legacy rows predating stored thresholds: any threshold
   * shown for those comes from current config, NOT detection time, and
   * must be labelled legacy wherever displayed (derive: !thresholds). */
  thresholds?: { volumeAccelMultiplier: number; vlrMultiplier: number; priceChangeCapPct: number; minCompleteness: number; minBaselineCandles: number };
  liquidityNote: string; interpretation: string;
  [k: string]: unknown;
}
export function parseEvidence(json: string, signalId?: number): ParsedEvidence {
  let ev: unknown;
  try { ev = JSON.parse(json); } catch { throw new Error(`corrupt evidence${signalId ? ` for signal #${signalId}` : ""}: not valid JSON`); }
  const e = ev as ParsedEvidence;
  const f = e?.feature as ParsedEvidence["feature"] | undefined;
  const numOrNull = (v: unknown) => v === null || (typeof v === "number" && Number.isFinite(v));
  if (!e || typeof e !== "object" || Array.isArray(e) || !f || typeof f !== "object"
    || typeof f.volume !== "number" || !Number.isFinite(f.volume) || f.volume < 0
    || !numOrNull(f.volumeBaseline) || !numOrNull(f.volumeAccel) || !numOrNull(f.priceChangePct)
    || !numOrNull(f.volatilityPct) || !numOrNull(f.vlr) || !numOrNull(f.vlrAccel)
    || typeof f.completeness !== "number" || !Number.isFinite(f.completeness)
    || typeof f.baselineCount !== "number" || !Number.isInteger(f.baselineCount) || f.baselineCount < 0) {
    throw new Error(`corrupt evidence${signalId ? ` for signal #${signalId}` : ""}: missing/invalid feature fields`);
  }
  // Thresholds, when present, must be sane numbers: a corrupt thresholds
  // object is corrupt evidence (counted/reported as such), never rendered
  // as "xx" / "NaN%" or fed into replay drift math. Absent thresholds are
  // legacy evidence (labelled by callers), not corruption.
  const t = (e as { thresholds?: unknown }).thresholds;
  if (t !== undefined) {
    const th = t as Record<string, unknown> | null;
    const pos = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v > 0;
    if (!th || typeof th !== "object" || Array.isArray(th)
      || !pos(th.volumeAccelMultiplier) || !pos(th.vlrMultiplier) || !pos(th.priceChangeCapPct)
      || typeof th.minCompleteness !== "number" || !Number.isFinite(th.minCompleteness)
      || th.minCompleteness <= 0 || th.minCompleteness > 1
      || typeof th.minBaselineCandles !== "number" || !Number.isInteger(th.minBaselineCandles)
      || th.minBaselineCandles < 1) {
      throw new Error(`corrupt evidence${signalId ? ` for signal #${signalId}` : ""}: invalid thresholds`);
    }
  }
  for (const k of ["baselineStartAt", "baselineEndAt", "baselineSpanSeconds"] as const) {
    const v = (f as Record<string, unknown>)[k];
    if (v !== undefined && !numOrNull(v)) {
      throw new Error(`corrupt evidence${signalId ? ` for signal #${signalId}` : ""}: invalid ${k}`);
    }
  }
  if (typeof e.liquidityNote !== "string") e.liquidityNote = "";
  if (typeof e.interpretation !== "string") e.interpretation = "";
  return e;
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

/** True when a candle revision was OBSERVED at/after its period end, i.e.
 * it can be the finalized candle. Observed before period end (or with an
 * unparseable ingested_at) = partial-observed, never final evidence. */
export function isFinalObservedRevision(timestamp: number, timeframe: Timeframe, ingestedAt: string): boolean {
  const ing = Date.parse(ingestedAt) / 1000;
  return Number.isFinite(ing) && ing >= timestamp + PERIOD_SECONDS[timeframe];
}

/** Insert candles; REVISED values for an existing period overwrite the
 * stored row (candle finalization: a partial in-progress candle first seen
 * mid-period must converge to its finalized values on re-ingest, never
 * freeze) — with two hard exceptions, both about provenance recency:
 *
 * 1. A PARTIAL-observed revision (ingested_at before period end) must
 *    never overwrite a FINAL-observed stored row. A stale partial value
 *    re-ingested later (rebuild from an old raw file, boundary-crossing
 *    fetch) would otherwise launder itself into final evidence.
 * 2. Within one finality class (final-over-final, partial-over-partial)
 *    an OLDER ingested_at must never overwrite a newer stored revision:
 *    re-ingesting an old raw file must not roll a candle back to the
 *    values that fetch saw. Equal ingested_at is last-wins, matching the
 *    batch dedupe tie-break below. An unparseable ingested_at counts as
 *    oldest (-Infinity) and partial-class, so it can only replace an
 *    equally unparseable stored stamp.
 *
 * Final-over-partial always overwrites: a final stamp (>= period end) is
 * necessarily newer than any parseable partial stamp (< period end), so
 * it is monotonic by construction, and it must also replace a stored
 * partial whose stamp is unparseable.
 *
 * Duplicate rows for one period inside a single batch are resolved
 * deterministically BEFORE writing: final-observed beats partial, then
 * latest ingested_at, then last in the batch — the same recency order
 * the stored-row guard enforces. Returns # newly inserted (revisions
 * and rejected stale revisions do not count as new). */
/** Clamp a future ingested_at stamp to now (audit A-11): a stamp beyond
 * clock skew (300s) claims observation that has not happened; storing it
 * verbatim would make the row final-observed evidence from the future.
 * Unparseable stamps pass through (they already count as partial/oldest). */
export function clampIngestedAt(ingestedAt: string, nowMs: number = Date.now()): string {
  const t = Date.parse(ingestedAt);
  if (Number.isFinite(t) && t > nowMs + 300_000) return new Date(nowMs).toISOString();
  return ingestedAt;
}

export function insertCandles(db: DatabaseSync, candlesIn: Omit<CandleRow, "id">[]): number {
  const candles = candlesIn.map((c) => ({ ...c, ingested_at: clampIngestedAt(c.ingested_at) }));
  const byKey = new Map<string, { row: Omit<CandleRow, "id">; index: number }>();
  candles.forEach((c, index) => {
    const tf = parseTimeframe(c.timeframe, "candle timeframe");
    const key = `${c.pool_id}|${tf}|${c.timestamp}`;
    const prev = byKey.get(key);
    if (!prev) { byKey.set(key, { row: c, index }); return; }
    const rank = (r: Omit<CandleRow, "id">): [number, number] => [
      isFinalObservedRevision(r.timestamp, tf, r.ingested_at) ? 1 : 0,
      Number.isFinite(Date.parse(r.ingested_at)) ? Date.parse(r.ingested_at) : -Infinity,
    ];
    const [pf, pi] = rank(prev.row);
    const [nf, ni] = rank(c);
    if (nf > pf || (nf === pf && ni >= pi)) byKey.set(key, { row: c, index });
  });
  const rows = [...byKey.values()].map((v) => v.row)
    .sort((a, b) => a.pool_id - b.pool_id || a.timeframe.localeCompare(b.timeframe) || a.timestamp - b.timestamp);
  let inserted = 0;
  const existing = db.prepare("SELECT ingested_at FROM candles WHERE pool_id = ? AND timeframe = ? AND timestamp = ?");
  const stmt = db.prepare(`INSERT INTO candles
    (pool_id, timeframe, timestamp, open, high, low, close, volume, source, ingested_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(pool_id, timeframe, timestamp) DO UPDATE SET
      open = excluded.open, high = excluded.high, low = excluded.low,
      close = excluded.close, volume = excluded.volume,
      source = excluded.source, ingested_at = excluded.ingested_at`);
  db.exec("BEGIN IMMEDIATE");
  try {
    const ingestedMs = (s: string): number => {
      const t = Date.parse(s);
      return Number.isFinite(t) ? t : -Infinity;
    };
    for (const c of rows) {
      const tf = parseTimeframe(c.timeframe, "candle timeframe");
      const prev = existing.get(c.pool_id, c.timeframe, c.timestamp) as unknown as { ingested_at: string } | undefined;
      if (prev) {
        const prevFinal = isFinalObservedRevision(c.timestamp, tf, prev.ingested_at);
        const newFinal = isFinalObservedRevision(c.timestamp, tf, c.ingested_at);
        if (prevFinal && !newFinal) continue; // partial must not overwrite final-observed row
        if (prevFinal === newFinal && ingestedMs(c.ingested_at) < ingestedMs(prev.ingested_at)) {
          continue; // older revision must not roll back a newer one in its class
        }
      }
      stmt.run(c.pool_id, c.timeframe, c.timestamp, c.open, c.high, c.low, c.close, c.volume, c.source, c.ingested_at);
      if (!prev) inserted++;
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
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run(s.pool_id, s.timestamp, s.liquidity_usd, s.volume_24h, s.price_usd, s.source, clampIngestedAt(s.ingested_at));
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
  // Evidence refresh NEVER deletes outcomes (v1.7.1 fix). Outcomes are
  // versioned by evaluation_version (schema v6): legacy-ruler rows are a
  // historical record and must survive re-excavation untouched. The
  // current version's row needs no deletion either — its input
  // fingerprint covers event/baseline volume, so if the refreshed
  // evidence actually changes outcome inputs, the next evaluate sees
  // the fingerprint mismatch and recomputes that version's row in
  // place; if inputs are unchanged, keeping it is correct. (The old
  // delete-all here wiped every version on the first post-v1.7.0
  // excavate, because Phase 0 evidence gained baseline-span fields;
  // evaluate then recreated only atlas-eval/2.0.0 rows.)
  return row.id;
}

/** Retract stored signals for a pool/timeframe that current detection no
 * longer produces (data finalized, config changed, engine fixed). Their
 * outcomes and reports go with them. Returns retracted signal ids. */
export function retractStaleSignals(db: DatabaseSync, poolId: number, timeframe: Timeframe, keepDetectedAt: Set<number>): number[] {
  const rows = db.prepare("SELECT id, detected_at FROM signals WHERE pool_id = ? AND timeframe = ?")
    .all(poolId, timeframe) as unknown as { id: number; detected_at: number }[];
  const stale = rows.filter((r) => !keepDetectedAt.has(r.detected_at));
  if (stale.length === 0) return [];
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const r of stale) {
      db.prepare("DELETE FROM outcomes WHERE signal_id = ?").run(r.id);
      db.prepare("DELETE FROM reports WHERE signal_id = ?").run(r.id);
      db.prepare("DELETE FROM signals WHERE id = ?").run(r.id);
    }
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  return stale.map((r) => r.id);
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

/**
 * Outcome input fingerprint: SHA-256 over everything an outcome label
 * depends on — signal identity/event volume, the event candle, every
 * window candle (values, timestamps, ingested_at + final-observed status),
 * every snapshot in the window, the survival thresholds, the evaluation
 * version and the configured windows. Any revision to those inputs (a
 * window candle finalized to different values, a late snapshot, a
 * threshold config change under the same evaluation version) changes the
 * fingerprint, which is how evaluate/report know a stored outcome is
 * stale. Final-observed status is period-relative (ingested_at vs period
 * end), never now-relative, so the fingerprint is stable over time.
 */
export function fingerprintOutcomeInputs(args: {
  poolId: number; timeframe: Timeframe; detectedAt: number; eventVolume: number;
  baselineVolume?: number | null;
  windowPeriods: number; eventCandle: CandleRow | null;
  windowCandles: CandleRow[]; snapshots: SnapshotRow[]; config: AtlasConfig;
}): string {
  const { config, timeframe } = args;
  const candleTuple = (c: CandleRow) => [
    c.timestamp, c.open, c.high, c.low, c.close, c.volume, c.ingested_at,
    isFinalObservedRevision(c.timestamp, timeframe, c.ingested_at),
  ];
  // atlas-eval/2.x labels depend on the pre-event baseline, so it joins
  // the fingerprint; legacy-version fingerprints keep the exact v1
  // canonical form so stored legacy rows do not spuriously go stale.
  const baselineRuler = rulerForEvaluationVersion(config.evaluationVersion) === "pre-event-baseline";
  const canonical = {
    // v3 (baseline ruler, v1.8.0): legacy-only survivalRelativeVolumePct
    // no longer churns baseline-ruler fingerprints (audit B-5). Legacy
    // canonical form (v1) is byte-identical to before so stored legacy
    // rows do not spuriously go stale.
    v: baselineRuler ? 3 : 1,
    poolId: args.poolId, timeframe, detectedAt: args.detectedAt,
    eventVolume: args.eventVolume,
    ...(baselineRuler ? { baselineVolume: args.baselineVolume ?? null, ruler: "pre-event-baseline" } : {}),
    windowPeriods: args.windowPeriods,
    evaluationWindowsPeriods: timeframeParams(config, timeframe).evaluationWindowsPeriods,
    evaluationVersion: config.evaluationVersion,
    thresholds: baselineRuler
      ? {
        survivalMinVolumeUsd: config.survivalMinVolumeUsd,
        survivalMinLiquidityUsd: config.survivalMinLiquidityUsd,
        minCompleteness: config.minCompleteness,
      }
      : {
        survivalMinVolumeUsd: config.survivalMinVolumeUsd,
        survivalRelativeVolumePct: config.survivalRelativeVolumePct,
        survivalMinLiquidityUsd: config.survivalMinLiquidityUsd,
        minCompleteness: config.minCompleteness,
      },
    eventCandle: args.eventCandle ? candleTuple(args.eventCandle) : null,
    windowCandles: [...args.windowCandles].sort((a, b) => a.timestamp - b.timestamp).map(candleTuple),
    snapshots: [...args.snapshots].sort((a, b) => a.timestamp - b.timestamp || a.id - b.id)
      .map((s) => [s.timestamp, s.liquidity_usd, s.volume_24h, s.price_usd, s.ingested_at]),
  };
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

/** Load the outcome inputs for one signal/window from the DB and fingerprint
 * them under `config`. Returns null when the signal or its evidence is
 * missing/corrupt (no trustworthy fingerprint can be formed). */
export function computeOutcomeFingerprint(
  db: DatabaseSync, signal: SignalRow, windowPeriods: number, config: AtlasConfig,
): string | null {
  let eventVolume: number;
  let baselineVolume: number | null;
  try {
    const f = parseEvidence(signal.evidence_json, signal.id).feature;
    eventVolume = f.volume;
    baselineVolume = f.volumeBaseline;
  } catch { return null; }
  const tf = parseTimeframe(signal.timeframe, "signal timeframe");
  const windowEnd = signal.detected_at + windowPeriods * PERIOD_SECONDS[tf];
  const candles = db.prepare("SELECT * FROM candles WHERE pool_id = ? AND timeframe = ? AND timestamp >= ? AND timestamp <= ? ORDER BY timestamp ASC")
    .all(signal.pool_id, tf, signal.detected_at, windowEnd) as unknown as CandleRow[];
  const snapshots = db.prepare("SELECT * FROM snapshots WHERE pool_id = ? AND timestamp > ? AND timestamp <= ? ORDER BY timestamp ASC")
    .all(signal.pool_id, signal.detected_at, windowEnd) as unknown as SnapshotRow[];
  return fingerprintOutcomeInputs({
    poolId: signal.pool_id, timeframe: tf, detectedAt: signal.detected_at, eventVolume, baselineVolume,
    windowPeriods,
    eventCandle: candles.find((c) => c.timestamp === signal.detected_at) ?? null,
    windowCandles: candles.filter((c) => c.timestamp > signal.detected_at),
    snapshots, config,
  });
}

export function upsertOutcome(
  db: DatabaseSync,
  o: Omit<OutcomeRow, "id" | "window_periods" | "input_fingerprint"> & { window_periods?: number; input_fingerprint?: string | null },
): number {
  const windowPeriods = o.window_periods ?? o.evaluation_window_days;
  // Stamp the fingerprint of the inputs as they stand at write time when
  // the caller did not supply one (evaluate supplies its own, computed
  // under the live config). Direct writers get default-config thresholds
  // with the row's own evaluation version; if the live config later
  // differs, evaluate sees the mismatch and recomputes once. An explicit
  // null stays null (legacy row simulation / unknown provenance).
  let fingerprint = o.input_fingerprint;
  if (fingerprint === undefined) {
    const signal = getSignalById(db, o.signal_id);
    fingerprint = signal
      ? computeOutcomeFingerprint(db, signal, windowPeriods, { ...DEFAULT_CONFIG, evaluationVersion: o.evaluation_version })
      : null;
  }
  const r = db.prepare(`INSERT INTO outcomes (signal_id, evaluation_window_days, window_periods, evaluated_at, outcome_label, observed_metrics_json, evaluation_version, input_fingerprint)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(signal_id, window_periods, evaluation_version) DO UPDATE SET
      evaluation_window_days = excluded.evaluation_window_days,
      evaluated_at = excluded.evaluated_at, outcome_label = excluded.outcome_label,
      observed_metrics_json = excluded.observed_metrics_json, evaluation_version = excluded.evaluation_version,
      input_fingerprint = excluded.input_fingerprint`)
    .run(o.signal_id, windowPeriods, windowPeriods, o.evaluated_at, o.outcome_label, o.observed_metrics_json, o.evaluation_version, fingerprint);
  return Number(r.lastInsertRowid);
}

export function getOutcomes(db: DatabaseSync, signalId: number): OutcomeRow[] {
  return db.prepare("SELECT * FROM outcomes WHERE signal_id = ? ORDER BY window_periods ASC, evaluated_at ASC, id ASC").all(signalId) as unknown as OutcomeRow[];
}

/** The outcome to display for one window: the configured evaluation
 * version's row when present, otherwise the most recently evaluated row
 * (labelled by its own version wherever shown). Never silently mixes
 * rulers within one window. */
export function pickOutcome(outcomes: OutcomeRow[], windowPeriods: number, evaluationVersion?: string): OutcomeRow | undefined {
  const rows = outcomes.filter((o) => o.window_periods === windowPeriods);
  if (evaluationVersion) {
    const exact = rows.find((o) => o.evaluation_version === evaluationVersion);
    if (exact) return exact;
  }
  return rows[rows.length - 1];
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
