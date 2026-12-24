-- Schema v5 (v1.6.1): excavation candle fingerprint.
-- SHA-256 over the final-observed candles an excavation ran over
-- (timestamp + OHLCV + ingested_at). Coverage freshness compares count
-- AND fingerprint, so revising an existing final candle makes coverage
-- stale instead of leaving it "fresh" on count alone. NULL (pre-v5 rows)
-- counts as stale/unknown coverage, never fresh, until re-excavation
-- stamps the fingerprint. Applied via column-presence check in openDb
-- (SQLite has no ADD COLUMN IF NOT EXISTS), same pattern as 004.
ALTER TABLE excavation_log ADD COLUMN candle_fingerprint TEXT;
