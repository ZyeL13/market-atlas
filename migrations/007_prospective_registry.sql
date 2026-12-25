-- Schema v7 (v1.9.0): prospective enrollment registry.
-- Membership fixed before outcome elapses; rule/params/input hashed.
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
