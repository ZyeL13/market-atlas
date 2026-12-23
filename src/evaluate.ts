import type { DatabaseSync } from "node:sqlite";
import { timeframeParams, type AtlasConfig } from "./config.js";
import { getOutcomes, listAllSignals, parseEvidence, upsertOutcome, utcNow, type CandleRow, type SnapshotRow } from "./db.js";
import { evaluateOutcome, type OutcomeLabel } from "./engine.js";
import { parseTimeframe, type Timeframe } from "./timeframe.js";

/**
 * Outcome evaluation, shared by the CLI (`atlas evaluate`) and the demo
 * rebuild script so both evaluate through the same code path.
 *
 * Version-aware re-evaluation (L3 mechanism): an outcome is recomputed when
 * its stored `evaluation_version` differs from the configured one — this is
 * what makes `atlas evaluate` pick up rule changes (e.g. the relative
 * survival rule in atlas-eval/1.1.0) on already-evaluated signals. An outcome
 * already computed under the current version is left untouched.
 *
 * Equivalence (v1.3.0): atlas-eval/1.2.0 added hourly evaluation; the DAILY
 * rules are identical to atlas-eval/1.1.0. A daily outcome stored under
 * 1.1.0 is therefore NOT churned just because the version string moved —
 * re-evaluating it would rewrite evaluated_at/metrics for zero rule change
 * and destroy the recorded history. Hourly outcomes have no 1.1.0
 * predecessor, so they are always computed under the current version.
 */
export interface EvaluationResult {
  signalId: number;
  timeframe: Timeframe;
  windowPeriods: number;
  /** Legacy alias of windowPeriods. */
  windowDays: number;
  label: OutcomeLabel;
  /** True when an outcome from an older evaluation version was recomputed. */
  reevaluated: boolean;
}

/** True when a stored outcome's version is rule-equivalent to the configured
 * one for that timeframe, so it must be left untouched. */
export function evaluationVersionEquivalent(stored: string, config: AtlasConfig, timeframe: Timeframe): boolean {
  if (stored === config.evaluationVersion) return true;
  // Daily rules unchanged between 1.1.0 and 1.2.0 (1.2.0 only added hourly).
  if (timeframe === "day" && stored === "atlas-eval/1.1.0" && config.evaluationVersion === "atlas-eval/1.2.0") return true;
  return false;
}

export interface EvaluationRun { results: EvaluationResult[]; errors: { signalId: number; error: string }[] }

export function evaluatePendingOutcomes(
  db: DatabaseSync,
  config: AtlasConfig,
  nowTs: number,
  timeframe?: Timeframe,
): EvaluationResult[] {
  return evaluatePendingOutcomesDetailed(db, config, nowTs, timeframe).results;
}

export function evaluatePendingOutcomesDetailed(
  db: DatabaseSync,
  config: AtlasConfig,
  nowTs: number,
  timeframe?: Timeframe,
): EvaluationRun {
  // ALL signals, oldest first (L2 fix): the old listSignals(db, 500, ...)
  // cap permanently excluded every signal older than the 500 most recent
  // in its timeframe from ever being evaluated.
  const signals = listAllSignals(db, timeframe);
  const results: EvaluationResult[] = [];
  const errors: { signalId: number; error: string }[] = [];
  for (const s of signals) {
   try {
    const tf = parseTimeframe(s.timeframe, "signal timeframe");
    const params = timeframeParams(config, tf);
    for (const w of params.evaluationWindowsPeriods) {
      const windowSeconds = w * params.periodSeconds;
      if (nowTs < s.detected_at + windowSeconds) continue; // window not yet elapsed
      const existing = getOutcomes(db, s.id).find((o) => o.window_periods === w);
      const ev = parseEvidence(s.evidence_json, s.id);
      if (existing && evaluationVersionEquivalent(existing.evaluation_version, config, tf)) {
        // Stale-metrics guard: if stored metrics were computed from a
        // different event volume than current evidence, recompute.
        let stale = false;
        try {
          const m = JSON.parse(existing.observed_metrics_json) as { eventVolumeUsd?: unknown };
          stale = typeof m.eventVolumeUsd !== "number" || Math.abs(m.eventVolumeUsd - ev.feature.volume) > 1e-9;
        } catch { stale = true; }
        if (!stale) continue;
      }
      const candles = db.prepare("SELECT * FROM candles WHERE pool_id = ? AND timeframe = ? AND timestamp > ? AND timestamp <= ? ORDER BY timestamp ASC")
        .all(s.pool_id, tf, s.detected_at, s.detected_at + windowSeconds) as unknown as CandleRow[];
      const snaps = db.prepare("SELECT * FROM snapshots WHERE pool_id = ? AND timestamp > ? AND timestamp <= ? ORDER BY timestamp ASC")
        .all(s.pool_id, s.detected_at, s.detected_at + windowSeconds) as unknown as SnapshotRow[];
      const out = evaluateOutcome(s.detected_at, ev.feature.volume, candles, snaps, w, config, tf);
      upsertOutcome(db, { signal_id: s.id, evaluation_window_days: w, window_periods: w, evaluated_at: utcNow(), outcome_label: out.label, observed_metrics_json: JSON.stringify(out.metrics), evaluation_version: config.evaluationVersion });
      results.push({ signalId: s.id, timeframe: tf, windowPeriods: w, windowDays: w, label: out.label, reevaluated: existing !== undefined });
    }
   } catch (e) {
     // One corrupt signal never blocks the rest.
     errors.push({ signalId: s.id, error: (e as Error).message });
   }
  }
  return { results, errors };
}
