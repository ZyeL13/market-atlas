import type { DatabaseSync } from "node:sqlite";
import { timeframeParams, type AtlasConfig } from "./config.js";
import {
  computeOutcomeFingerprint, fingerprintOutcomeInputs, getOutcomes, listAllSignals, parseEvidence,
  upsertOutcome, utcNow, type CandleRow, type OutcomeRow, type SignalRow, type SnapshotRow,
} from "./db.js";
import { evaluateOutcome, type OutcomeLabel } from "./engine.js";
import { parseTimeframe, type Timeframe } from "./timeframe.js";

/**
 * Outcome evaluation, shared by the CLI (`atlas evaluate`) and the demo
 * rebuild script so both evaluate through the same code path.
 *
 * Stale-outcome invalidation (input fingerprint, schema v4): every stored
 * outcome carries a hash of its inputs (event + window candles incl.
 * final-observed status, snapshots, survival thresholds, evaluation
 * version/windows). An outcome is recomputed whenever the fingerprint of
 * the CURRENT inputs differs from the stored one — a window candle
 * revised after evaluation, a late snapshot, or a threshold config change
 * under the same evaluation version all flip it, instead of the stored
 * label silently describing inputs that no longer exist. Pre-v4 rows
 * (NULL fingerprint) are recomputed once and stamped. An outcome whose
 * fingerprint still matches is left byte-identical.
 *
 * Equivalence (v1.3.0): atlas-eval/1.2.0 added hourly evaluation; the DAILY
 * rules are identical to atlas-eval/1.1.0. A daily outcome stored under
 * 1.1.0 is therefore NOT churned just because the version string moved —
 * its fingerprint is compared under its own stored version, so it is only
 * recomputed if its actual inputs changed. Hourly outcomes have no 1.1.0
 * predecessor, so they are always computed under the current version.
 */
export interface EvaluationResult {
  signalId: number;
  timeframe: Timeframe;
  windowPeriods: number;
  /** Legacy alias of windowPeriods. */
  windowDays: number;
  label: OutcomeLabel;
  /** True when an existing stored outcome was recomputed (stale inputs,
   * version change, or missing fingerprint). */
  reevaluated: boolean;
}

/** True when a stored outcome's version is rule-equivalent to the configured
 * one for that timeframe, so the version string alone must not churn it. */
export function evaluationVersionEquivalent(stored: string, config: AtlasConfig, timeframe: Timeframe): boolean {
  if (stored === config.evaluationVersion) return true;
  // Daily rules unchanged between 1.1.0 and 1.2.0 (1.2.0 only added hourly).
  if (timeframe === "day" && stored === "atlas-eval/1.1.0" && config.evaluationVersion === "atlas-eval/1.2.0") return true;
  return false;
}

/** THE stale definition for a stored outcome, shared by every surface
 * that displays one (compare/matches, replay, report, web, export):
 * no fingerprint (pre-v4 row), a non-equivalent evaluation version, or
 * a current-inputs fingerprint that no longer matches the stored one
 * (window revision / threshold change / unformable fingerprint). */
export function isStoredOutcomeStale(
  db: DatabaseSync, signal: SignalRow, outcome: OutcomeRow, config: AtlasConfig,
): boolean {
  if (!outcome.input_fingerprint) return true;
  const tf = parseTimeframe(signal.timeframe, "signal timeframe");
  if (!evaluationVersionEquivalent(outcome.evaluation_version, config, tf)) return true;
  return computeOutcomeFingerprint(
    db, signal, outcome.window_periods,
    { ...config, evaluationVersion: outcome.evaluation_version },
  ) !== outcome.input_fingerprint;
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
    const ev = parseEvidence(s.evidence_json, s.id);
    for (const w of params.evaluationWindowsPeriods) {
      const windowSeconds = w * params.periodSeconds;
      if (nowTs < s.detected_at + windowSeconds) continue; // window not yet elapsed
      // Versioned outcomes (schema v6): only the configured version's row
      // (or a rule-equivalent rename of it) is a candidate for reuse;
      // legacy-ruler rows stay intact and a new-version row is added.
      const windowOutcomes = getOutcomes(db, s.id).filter((o) => o.window_periods === w);
      const existing = windowOutcomes.find((o) => evaluationVersionEquivalent(o.evaluation_version, config, tf));
      const candles = db.prepare("SELECT * FROM candles WHERE pool_id = ? AND timeframe = ? AND timestamp >= ? AND timestamp <= ? ORDER BY timestamp ASC")
        .all(s.pool_id, tf, s.detected_at, s.detected_at + windowSeconds) as unknown as CandleRow[];
      const snaps = db.prepare("SELECT * FROM snapshots WHERE pool_id = ? AND timestamp > ? AND timestamp <= ? ORDER BY timestamp ASC")
        .all(s.pool_id, s.detected_at, s.detected_at + windowSeconds) as unknown as SnapshotRow[];
      const fingerprintWith = (cfg: AtlasConfig): string => fingerprintOutcomeInputs({
        poolId: s.pool_id, timeframe: tf, detectedAt: s.detected_at, eventVolume: ev.feature.volume,
        baselineVolume: ev.feature.volumeBaseline,
        windowPeriods: w,
        eventCandle: candles.find((c) => c.timestamp === s.detected_at) ?? null,
        windowCandles: candles.filter((c) => c.timestamp > s.detected_at),
        snapshots: snaps, config: cfg,
      });
      if (existing && evaluationVersionEquivalent(existing.evaluation_version, config, tf)
        && existing.input_fingerprint) {
        // Compare under the stored version string when it is merely an
        // equivalent rename (1.1.0 daily under a 1.2.0 config): only an
        // actual input change may churn the recorded outcome.
        const current = fingerprintWith({ ...config, evaluationVersion: existing.evaluation_version });
        if (current === existing.input_fingerprint) continue; // inputs unchanged: untouched
      }
      const out = evaluateOutcome(s.detected_at, ev.feature.volume,
        candles.filter((c) => c.timestamp > s.detected_at), snaps, w, config, tf,
        { baselineVolumeUsd: ev.feature.volumeBaseline, evaluationVersion: config.evaluationVersion, nowTs });
      upsertOutcome(db, {
        signal_id: s.id, evaluation_window_days: w, window_periods: w, evaluated_at: utcNow(),
        outcome_label: out.label, observed_metrics_json: JSON.stringify(out.metrics),
        evaluation_version: config.evaluationVersion, input_fingerprint: fingerprintWith(config),
      });
      results.push({ signalId: s.id, timeframe: tf, windowPeriods: w, windowDays: w, label: out.label, reevaluated: windowOutcomes.length > 0 });
    }
   } catch (e) {
     // One corrupt signal never blocks the rest.
     errors.push({ signalId: s.id, error: (e as Error).message });
   }
  }
  return { results, errors };
}
