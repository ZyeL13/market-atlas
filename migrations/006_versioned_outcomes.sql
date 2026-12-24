-- Schema v6 (v1.7.0 Phase 0): versioned outcomes.
-- Unique key becomes (signal_id, window_periods, evaluation_version) so
-- re-evaluating under atlas-eval/2.0.0 (pre-event-baseline ruler) adds rows
-- instead of silently overwriting legacy-ruler (<=1.4.0) outcomes. Both
-- rulers' labels stay stored and comparable. Applied in openDb when the
-- existing outcomes table lacks the triple unique key.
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
