import type { DatabaseSync } from "node:sqlite";
import type { AtlasConfig } from "./config.js";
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
  poolAddress: string;
  detectedAt: number;
  detectedAtIso: string;
  cutoffIso: string;
  reproduced: boolean;
  featureAtDetection: ReturnType<typeof computeFeatures>[number] | null;
  thresholds: Record<string, number>;
  matchesAtDetectionTime: ReturnType<typeof matchPatterns>;
  outcomes: { windowDays: number; label: string; evaluatedAt: string }[];
  engineVersion: string;
  notes: string[];
}

export function replaySignal(db: DatabaseSync, signalId: number, config: AtlasConfig): ReplayResult {
  const signal = getSignalById(db, signalId);
  if (!signal) throw new Error(`signal not found: ${signalId}`);
  const pool = getPoolById(db, signal.pool_id);
  if (!pool) throw new Error(`pool not found for signal ${signalId}`);
  const cutoff = signal.detected_at;

  // Point-in-time data only.
  const candles = getCandles(db, pool.id, "day", cutoff);
  const allSnapshots = db.prepare("SELECT * FROM snapshots WHERE pool_id = ? AND timestamp <= ? ORDER BY timestamp ASC")
    .all(pool.id, cutoff) as unknown as import("./db.js").SnapshotRow[];
  const features = computeFeatures(candles, allSnapshots, config.baselineDays);
  const featureAtDetection = features.find((f) => f.timestamp === cutoff) ?? null;

  // Re-run detection on cutoff data: does the same signal re-appear?
  const redetected = detectSignals(pool.pool_address, candles, allSnapshots, config);
  const reproduced = redetected.some((s) => s.detectedAt === cutoff);

  // Historical matches available at detection time: other signals strictly
  // before the cutoff, from any pool, with features computed at THEIR time.
  const otherSignals = db.prepare(
    "SELECT s.*, p.pool_address FROM signals s JOIN pools p ON p.id = s.pool_id WHERE s.detected_at < ? AND NOT (s.pool_id = ? AND s.detected_at = ?) ORDER BY s.detected_at ASC",
  ).all(cutoff, pool.id, cutoff) as unknown as (import("./db.js").SignalRow & { pool_address: string })[];
  const candidates: MatchCandidate[] = [];
  const notes: string[] = [];
  for (const other of otherSignals) {
    // Same 14-day overlap exclusion as matches.ts buildCandidates: a same-pool
    // signal detected within 14 days of the target overlaps its window and
    // must not be a replay match (M4). Kept identical to matches.ts on purpose.
    if (other.pool_id === pool.id && Math.abs(other.detected_at - cutoff) < 14 * 86400) continue;
    const oc = getCandles(db, other.pool_id, "day", other.detected_at);
    const os = db.prepare("SELECT * FROM snapshots WHERE pool_id = ? AND timestamp <= ? ORDER BY timestamp ASC")
      .all(other.pool_id, other.detected_at) as unknown as import("./db.js").SnapshotRow[];
    const of = computeFeatures(oc, os, config.baselineDays).find((f) => f.timestamp === other.detected_at);
    if (!of) continue;
    // Outcome known at cutoff only if the full window had elapsed by then.
    const outcomeKnown = (windowDays: number): string | null => {
      if (other.detected_at + windowDays * 86400 > cutoff) return null;
      const rows = getOutcomes(db, other.id).filter((o) => o.evaluation_window_days === windowDays);
      return rows.length ? rows[0].outcome_label : null;
    };
    candidates.push({
      poolId: other.pool_id, poolAddress: other.pool_address, detectedAt: other.detected_at,
      features: of, outcome7d: outcomeKnown(7), outcome14d: outcomeKnown(14),
    });
  }
  const matches = featureAtDetection ? matchPatterns(featureAtDetection, candidates) : [];
  if (matches.some((m) => m.outcome7d === null || m.outcome14d === null)) {
    notes.push("Some matches show a null outcome: their evaluation window had not fully elapsed by the detection-time cutoff, so the outcome was not yet knowable then.");
  }
  if (!reproduced) notes.push("WARNING: the signal did NOT reproduce from cutoff data — investigate data or engine-version drift before trusting this replay.");
  if (featureAtDetection?.vlr === null) notes.push("VLR was null at detection time: no liquidity snapshot existed at or before the event. See docs/METHODOLOGY.md — historical liquidity is not reconstructable from OHLCV.");

  const outcomes = getOutcomes(db, signalId).map((o) => ({ windowDays: o.evaluation_window_days, label: o.outcome_label, evaluatedAt: o.evaluated_at }));
  return {
    signalId, signalType: signal.signal_type, poolAddress: pool.pool_address,
    detectedAt: cutoff, detectedAtIso: new Date(cutoff * 1000).toISOString(), cutoffIso: new Date(cutoff * 1000).toISOString(),
    reproduced, featureAtDetection,
    thresholds: {
      volumeAccelMultiplier: config.volumeAccelMultiplier, vlrMultiplier: config.vlrMultiplier,
      priceChangeCapPct: config.priceChangeCapPct, minCompleteness: config.minCompleteness,
      baselineDays: config.baselineDays,
    },
    matchesAtDetectionTime: matches, outcomes, engineVersion: signal.engine_version, notes,
  };
}

export { snapshotAtOrBefore };
