import type { DatabaseSync } from "node:sqlite";
import { timeframeParams, type AtlasConfig } from "./config.js";
import { parseTimeframe, type Timeframe } from "./timeframe.js";
import { getCandles, getPoolById, getSignalById, getOutcomes, snapshotAtOrBefore } from "./db.js";
import { computeFeatures } from "./features.js";
import { detectSignals, matchPatterns, type MatchCandidate } from "./engine.js";

/**
 * Evidence Replay — reconstruct a signal using ONLY data available at
 * detection time (point-in-time cutoff = the signal's detected_at timestamp).
 * Any candle, snapshot, or match with a timestamp after the cutoff is
 * excluded. A match's outcome is shown only if its full evaluation window
 * had elapsed by the cutoff (otherwise "not yet known at detection time").
 */
export interface ReplayResult {
  signalId: number;
  signalType: string;
  timeframe: Timeframe;
  poolAddress: string;
  detectedAt: number;
  detectedAtIso: string;
  cutoffIso: string;
  reproduced: boolean;
  featureAtDetection: ReturnType<typeof computeFeatures>[number] | null;
  thresholds: Record<string, number>;
  matchesAtDetectionTime: ReturnType<typeof matchPatterns>;
  outcomes: { windowPeriods: number; windowDays: number; label: string; evaluatedAt: string }[];
  engineVersion: string;
  notes: string[];
}

export function replaySignal(db: DatabaseSync, signalId: number, config: AtlasConfig): ReplayResult {
  const signal = getSignalById(db, signalId);
  if (!signal) throw new Error(`signal not found: ${signalId}`);
  const pool = getPoolById(db, signal.pool_id);
  if (!pool) throw new Error(`pool not found for signal ${signalId}`);
  const cutoff = signal.detected_at;
  const tf = parseTimeframe(signal.timeframe, "signal timeframe");
  const params = timeframeParams(config, tf);
  const overlapSeconds = params.baselinePeriods * params.periodSeconds;

  // Point-in-time data only, in the signal's own timeframe.
  const candles = getCandles(db, pool.id, tf, cutoff);
  const allSnapshots = db.prepare("SELECT * FROM snapshots WHERE pool_id = ? AND timestamp <= ? ORDER BY timestamp ASC")
    .all(pool.id, cutoff) as unknown as import("./db.js").SnapshotRow[];
  const features = computeFeatures(candles, allSnapshots, params.baselinePeriods, params.periodSeconds);
  const featureAtDetection = features.find((f) => f.timestamp === cutoff) ?? null;

  // Re-run detection on cutoff data: does the same signal re-appear?
  const redetected = detectSignals(pool.pool_address, candles, allSnapshots, config, tf);
  const reproduced = redetected.some((s) => s.detectedAt === cutoff);

  // Historical matches available at detection time: other signals strictly
  // before the cutoff, from any pool, with features computed at THEIR time.
  const otherSignals = db.prepare(
    "SELECT s.*, p.pool_address FROM signals s JOIN pools p ON p.id = s.pool_id WHERE s.detected_at < ? AND s.timeframe = ? AND NOT (s.pool_id = ? AND s.detected_at = ?) ORDER BY s.detected_at ASC",
  ).all(cutoff, tf, pool.id, cutoff) as unknown as (import("./db.js").SignalRow & { pool_address: string })[];
  const candidates: MatchCandidate[] = [];
  const notes: string[] = [];
  for (const other of otherSignals) {
    // Same overlap exclusion as matches.ts buildCandidates: a same-pool
    // signal detected within one baseline window of the target overlaps its
    // window and must not be a replay match (M4). Kept identical to
    // matches.ts on purpose (baselinePeriods * periodSeconds for this tf).
    if (other.pool_id === pool.id && Math.abs(other.detected_at - cutoff) < overlapSeconds) continue;
    const oc = getCandles(db, other.pool_id, tf, other.detected_at);
    const os = db.prepare("SELECT * FROM snapshots WHERE pool_id = ? AND timestamp <= ? ORDER BY timestamp ASC")
      .all(other.pool_id, other.detected_at) as unknown as import("./db.js").SnapshotRow[];
    const of = computeFeatures(oc, os, params.baselinePeriods, params.periodSeconds).find((f) => f.timestamp === other.detected_at);
    if (!of) continue;
    // Outcome known at cutoff only if the full window had elapsed by then.
    const outcomeKnown = (windowPeriods: number): string | null => {
      if (other.detected_at + windowPeriods * params.periodSeconds > cutoff) return null;
      const rows = getOutcomes(db, other.id).filter((o) => o.window_periods === windowPeriods);
      return rows.length ? rows[0].outcome_label : null;
    };
    const windows = params.evaluationWindowsPeriods;
    candidates.push({
      poolId: other.pool_id, poolAddress: other.pool_address, detectedAt: other.detected_at,
      features: of, outcome7d: outcomeKnown(windows[0]), outcome14d: outcomeKnown(windows[1] ?? windows[0]),
      outcomes: windows.map((w) => ({ windowPeriods: w, label: outcomeKnown(w) })),
      timeframe: tf,
    });
  }
  const matches = featureAtDetection ? matchPatterns(featureAtDetection, candidates) : [];
  if (matches.some((m) => m.outcome7d === null || m.outcome14d === null)) {
    notes.push("Some matches show a null outcome: their evaluation window had not fully elapsed by the detection-time cutoff, so the outcome was not yet knowable then.");
  }
  if (!reproduced) notes.push("WARNING: the signal did NOT reproduce from cutoff data — investigate data or engine-version drift before trusting this replay.");
  if (featureAtDetection?.vlr === null) notes.push("VLR was null at detection time: no liquidity snapshot existed at or before the event. See docs/METHODOLOGY.md — historical liquidity is not reconstructable from OHLCV.");

  const outcomes = getOutcomes(db, signalId).map((o) => ({ windowPeriods: o.window_periods, windowDays: o.window_periods, label: o.outcome_label, evaluatedAt: o.evaluated_at }));
  return {
    signalId, signalType: signal.signal_type, timeframe: tf, poolAddress: pool.pool_address,
    detectedAt: cutoff, detectedAtIso: new Date(cutoff * 1000).toISOString(), cutoffIso: new Date(cutoff * 1000).toISOString(),
    reproduced, featureAtDetection,
    thresholds: {
      volumeAccelMultiplier: config.volumeAccelMultiplier, vlrMultiplier: config.vlrMultiplier,
      priceChangeCapPct: config.priceChangeCapPct, minCompleteness: config.minCompleteness,
      baselineDays: params.baselinePeriods,
      baselinePeriods: params.baselinePeriods,
    },
    matchesAtDetectionTime: matches, outcomes, engineVersion: signal.engine_version, notes,
  };
}

export { snapshotAtOrBefore };
