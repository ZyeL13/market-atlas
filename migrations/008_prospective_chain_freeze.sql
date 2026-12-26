-- Schema v8 (v1.10.0): prospective registry hash chain + outcome freezes.
-- Enrollment rows chain over every registry field; outcome labels freeze
-- with a fingerprint of bounded outcome inputs, in their own chain.
ALTER TABLE prospective_enrollments ADD COLUMN prev_hash TEXT;
ALTER TABLE prospective_enrollments ADD COLUMN row_hash TEXT;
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
