-- Market Atlas — migration 001 (schema v1, 2026-12-10)
-- Canonical copy of the migration embedded in src/db.ts (MIGRATION_001).
-- Apply with: sqlite3 data/market-atlas.db < migrations/001_initial_schema.sql
-- (The CLI runs the same SQL automatically on `atlas init`.)
-- All timestamps stored in UTC (ISO-8601 text, or unix seconds for candle/signal times).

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
