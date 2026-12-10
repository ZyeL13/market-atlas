import type { DatabaseSync } from "node:sqlite";
import type { AtlasConfig } from "./config.js";
import { getOutcomes, listSignals, upsertOutcome, utcNow, type CandleRow, type SnapshotRow } from "./db.js";
import { evaluateOutcome, type OutcomeLabel } from "./engine.js";

/**
 * Outcome evaluation, shared by the CLI (`atlas evaluate`) and the demo
 * rebuild script so both evaluate through the same code path.
 *
 * Version-aware re-evaluation (L3 mechanism): an outcome is recomputed when
 * its stored `evaluation_version` differs from the configured one — this is
 * what makes `atlas evaluate` pick up rule changes (e.g. the relative
 * survival rule in atlas-eval/1.1.0) on already-evaluated signals. An outcome
 * already computed under the current version is left untouched.
 */
export interface EvaluationResult {
  signalId: number;
  windowDays: number;
  label: OutcomeLabel;
  /** True when an outcome from an older evaluation version was recomputed. */
  reevaluated: boolean;
}

export function evaluatePendingOutcomes(
  db: DatabaseSync,
  config: AtlasConfig,
  nowTs: number,
): EvaluationResult[] {
  const signals = listSignals(db, 500);
  const results: EvaluationResult[] = [];
  for (const s of signals) {
    for (const w of config.evaluationWindowsDays) {
      if (nowTs < s.detected_at + w * 86400) continue; // window not yet elapsed
      const existing = getOutcomes(db, s.id).find((o) => o.evaluation_window_days === w);
      if (existing && existing.evaluation_version === config.evaluationVersion) continue;
      const candles = db.prepare("SELECT * FROM candles WHERE pool_id = ? AND timeframe = 'day' AND timestamp > ? AND timestamp <= ? ORDER BY timestamp ASC")
        .all(s.pool_id, s.detected_at, s.detected_at + w * 86400) as unknown as CandleRow[];
      const snaps = db.prepare("SELECT * FROM snapshots WHERE pool_id = ? AND timestamp > ? AND timestamp <= ? ORDER BY timestamp ASC")
        .all(s.pool_id, s.detected_at, s.detected_at + w * 86400) as unknown as SnapshotRow[];
      const ev = JSON.parse(s.evidence_json) as unknown as { feature: { volume: number } };
      const out = evaluateOutcome(s.detected_at, ev.feature.volume, candles, snaps, w, config);
      upsertOutcome(db, { signal_id: s.id, evaluation_window_days: w, evaluated_at: utcNow(), outcome_label: out.label, observed_metrics_json: JSON.stringify(out.metrics), evaluation_version: config.evaluationVersion });
      results.push({ signalId: s.id, windowDays: w, label: out.label, reevaluated: existing !== undefined });
    }
  }
  return results;
}
