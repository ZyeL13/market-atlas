-- Schema v4 (v1.6.0): outcome input fingerprint.
-- SHA-256 over the exact inputs an outcome was derived from (event/window
-- candles + snapshots, survival thresholds, evaluation version/windows).
-- evaluate recomputes any outcome whose stored fingerprint no longer
-- matches current inputs; NULL (pre-v4 rows) recomputes once and is stamped.
ALTER TABLE outcomes ADD COLUMN input_fingerprint TEXT;
