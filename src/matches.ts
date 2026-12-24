import type { DatabaseSync } from "node:sqlite";
import { timeframeParams, type AtlasConfig } from "./config.js";
import { getCandles, getOutcomes, getSignalById, parseEvidence, pickOutcome, type SnapshotRow } from "./db.js";
import { parseTimeframe, type Timeframe } from "./timeframe.js";
import { computeFeatures, type DayFeatures } from "./features.js";
import { finalObservedCandles, type MatchCandidate } from "./engine.js";
import { isStoredOutcomeStale } from "./evaluate.js";

/**
 * Build match candidates from STORED signals for one target signal.
 * Shared by the CLI (`atlas compare`) and the web API so both read the same
 * stored data through the same code path — the web UI never computes its own
 * features or outcomes. Excludes the target itself and windows overlapping
 * it (same pool, detected within one baseline window). Candidates are
 * restricted to the target signal's timeframe: hourly and daily signals
 * never mix in match candidates or overlap exclusion.
 *
 * Candidate features use the SAME final-observed filtering as detection:
 * a partial-observed candle (fetched mid-period, never finalized) supplies
 * neither a candidate event feature nor baseline volume, exactly as it
 * could not have fired a signal. Candidate features use the TARGET's
 * stored baseline length when present (legacy target evidence falls back
 * to current config) so both sides of the distance share one feature
 * definition; corrupt candidate evidence excludes the candidate.
 */
export function buildCandidates(
  db: DatabaseSync,
  config: AtlasConfig,
  excludeSignalId: number,
  excludePoolId: number,
  excludeDetectedAt: number,
  timeframe?: Timeframe,
  nowTs: number = Math.floor(Date.now() / 1000),
  opts: { retrospective?: boolean } = {},
): MatchCandidate[] {
  // Phase 0 temporal-leakage fix: compare is point-in-time by default —
  // candidates must have been detected strictly BEFORE the target.
  // Retrospective comparison (including later events) requires the
  // explicit flag and is labelled as such by callers.
  const target = getSignalById(db, excludeSignalId);
  const tf = parseTimeframe(timeframe ?? target?.timeframe ?? "day", "target timeframe");
  const params = timeframeParams(config, tf);
  // Overlap window from the target's stored baseline when it has one.
  let targetBaseline = params.baselinePeriods;
  if (target) {
    try { targetBaseline = parseEvidence(target.evidence_json, target.id).thresholds?.minBaselineCandles ?? params.baselinePeriods; }
    catch { /* corrupt target evidence: current-config baseline */ }
  }
  const overlapSeconds = targetBaseline * params.periodSeconds;
  const rows = (opts.retrospective
    ? db.prepare(
      "SELECT s.*, p.pool_address FROM signals s JOIN pools p ON p.id = s.pool_id WHERE s.id != ? AND s.timeframe = ? ORDER BY s.detected_at ASC",
    ).all(excludeSignalId, tf)
    : db.prepare(
      "SELECT s.*, p.pool_address FROM signals s JOIN pools p ON p.id = s.pool_id WHERE s.id != ? AND s.timeframe = ? AND s.detected_at < ? ORDER BY s.detected_at ASC",
    ).all(excludeSignalId, tf, excludeDetectedAt)) as unknown as (import("./db.js").SignalRow & { pool_address: string })[];
  const out: MatchCandidate[] = [];
  for (const r of rows) {
    if (r.pool_id === excludePoolId && Math.abs(r.detected_at - excludeDetectedAt) <= overlapSeconds) continue; // exactly one baseline apart still shares baseline candles // overlapping window
    try { parseEvidence(r.evidence_json, r.id); }
    catch { continue; } // corrupt evidence: not a trustworthy candidate
    const candles = finalObservedCandles(getCandles(db, r.pool_id, tf, r.detected_at), tf, nowTs);
    const snaps = db.prepare("SELECT * FROM snapshots WHERE pool_id = ? AND timestamp <= ? ORDER BY timestamp ASC")
      .all(r.pool_id, r.detected_at) as unknown as SnapshotRow[];
    const feat = computeFeatures(candles, snaps, targetBaseline, params.periodSeconds).find((f) => f.timestamp === r.detected_at);
    if (!feat) continue;
    const outcomes = getOutcomes(db, r.id);
    // Outcome visibility (audit A-10): a candidate outcome is shown only
    // once its full evaluation window had elapsed by the TARGET event
    // time (point-in-time mode) — a candidate detected 1d before the
    // target must not expose a 14d outcome ending 13d after it. In
    // explicitly-labelled retrospective mode the horizon is now.
    const outcomeHorizon = opts.retrospective ? nowTs : excludeDetectedAt;
    const outcomeVisible = (w: number): boolean =>
      r.detected_at + w * params.periodSeconds <= outcomeHorizon;
    const pick = (w: number): string | null => outcomeVisible(w)
      ? pickOutcome(outcomes, w, config.evaluationVersion)?.outcome_label ?? null
      : null;
    // Flag stored outcomes whose input fingerprint went stale (window
    // revision / threshold change) instead of presenting them as current;
    // `atlas evaluate` is the recompute point.
    const stale = (w: number): boolean => {
      if (!outcomeVisible(w)) return false;
      const o = pickOutcome(outcomes, w, config.evaluationVersion);
      return o ? isStoredOutcomeStale(db, r, o, config) : false;
    };
    const windows = params.evaluationWindowsPeriods;
    out.push({
      poolId: r.pool_id, poolAddress: r.pool_address, detectedAt: r.detected_at, features: feat,
      outcome7d: pick(windows[0]), outcome14d: pick(windows[1] ?? windows[0]),
      outcomes: windows.map((w) => ({ windowPeriods: w, label: pick(w), stale: stale(w) })),
      timeframe: tf,
    });
  }
  return out;
}

export type { DayFeatures };
