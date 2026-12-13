-- Market Atlas — migration 002 (schema v2, v1.3.0 hourly timeframe support)
-- Canonical copy of the migration embedded in src/db.ts (MIGRATION_002).
-- The CLI applies it automatically on openDb when the v1 signals table lacks
-- the timeframe column. Manual apply: sqlite3 data/market-atlas.db < migrations/002_hourly_timeframe.sql
--
-- - signals gains `timeframe` ('day' | 'hour', existing rows backfilled
--   'day') and UNIQUE becomes (pool_id, signal_type, timeframe, detected_at)
--   so an hourly signal at a day boundary cannot collide with a daily one.
-- - outcomes gains `window_periods`: the evaluation window counted in
--   PERIODS of the signal's timeframe (7/14 daily, 24/72 hourly), backfilled
--   from evaluation_window_days. The legacy evaluation_window_days column is
--   kept with the same value; window_periods + signal timeframe is the
--   unambiguous unit.
-- Table rebuilds preserve every existing row and id.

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
INSERT OR IGNORE INTO schema_version (version, applied_at) VALUES (2, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
COMMIT;
PRAGMA foreign_keys = ON;
