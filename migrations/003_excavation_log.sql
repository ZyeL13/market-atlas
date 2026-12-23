-- Migration 003 — excavation coverage log (schema v3, v1.5.0)
CREATE TABLE IF NOT EXISTS excavation_log (
  pool_id INTEGER NOT NULL REFERENCES pools(id),
  timeframe TEXT NOT NULL CHECK (timeframe IN ('day','hour')),
  excavated_at TEXT NOT NULL,
  candle_count INTEGER NOT NULL,
  signal_count INTEGER NOT NULL,
  PRIMARY KEY (pool_id, timeframe)
);
