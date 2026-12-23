import type { DatabaseSync } from "node:sqlite";
import { timeframeParams, type AtlasConfig } from "./config.js";
import { getCandles, getOutcomes, getSignalById, type SnapshotRow } from "./db.js";
import { parseTimeframe, type Timeframe } from "./timeframe.js";
import { computeFeatures, type DayFeatures } from "./features.js";
import type { MatchCandidate } from "./engine.js";

/**
 * Build match candidates from STORED signals for one target signal.
 * Shared by the CLI (`atlas compare`) and the web API so both read the same
 * stored data through the same code path — the web UI never computes its own
 * features or outcomes. Excludes the target itself and windows overlapping
 * it (same pool, detected within one baseline window). Candidates are
 * restricted to the target signal's timeframe: hourly and daily signals
 * never mix in match candidates or overlap exclusion.
 */
export function buildCandidates(
  db: DatabaseSync,
  config: AtlasConfig,
  excludeSignalId: number,
  excludePoolId: number,
  excludeDetectedAt: number,
  timeframe?: Timeframe,
): MatchCandidate[] {
  const tf = parseTimeframe(timeframe ?? getSignalById(db, excludeSignalId)?.timeframe ?? "day", "target timeframe");
  const params = timeframeParams(config, tf);
  const overlapSeconds = params.baselinePeriods * params.periodSeconds;
  const rows = db.prepare(
    "SELECT s.*, p.pool_address FROM signals s JOIN pools p ON p.id = s.pool_id WHERE s.id != ? AND s.timeframe = ? ORDER BY s.detected_at ASC",
  ).all(excludeSignalId, tf) as unknown as (import("./db.js").SignalRow & { pool_address: string })[];
  const out: MatchCandidate[] = [];
  for (const r of rows) {
    if (r.pool_id === excludePoolId && Math.abs(r.detected_at - excludeDetectedAt) <= overlapSeconds) continue; // exactly one baseline apart still shares baseline candles // overlapping window
    const candles = getCandles(db, r.pool_id, tf, r.detected_at);
    const snaps = db.prepare("SELECT * FROM snapshots WHERE pool_id = ? AND timestamp <= ? ORDER BY timestamp ASC")
      .all(r.pool_id, r.detected_at) as unknown as SnapshotRow[];
    const feat = computeFeatures(candles, snaps, params.baselinePeriods, params.periodSeconds).find((f) => f.timestamp === r.detected_at);
    if (!feat) continue;
    const outcomes = getOutcomes(db, r.id);
    const pick = (w: number): string | null => outcomes.find((o) => o.window_periods === w)?.outcome_label ?? null;
    const windows = params.evaluationWindowsPeriods;
    out.push({
      poolId: r.pool_id, poolAddress: r.pool_address, detectedAt: r.detected_at, features: feat,
      outcome7d: pick(windows[0]), outcome14d: pick(windows[1] ?? windows[0]),
      outcomes: windows.map((w) => ({ windowPeriods: w, label: pick(w) })),
      timeframe: tf,
    });
  }
  return out;
}

export type { DayFeatures };
