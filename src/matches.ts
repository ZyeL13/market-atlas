import type { DatabaseSync } from "node:sqlite";
import type { AtlasConfig } from "./config.js";
import { getCandles, getOutcomes, type SnapshotRow } from "./db.js";
import { computeFeatures, type DayFeatures } from "./features.js";
import type { MatchCandidate } from "./engine.js";

/**
 * Build match candidates from STORED signals for one target signal.
 * Shared by the CLI (`atlas compare`) and the web API so both read the same
 * stored data through the same code path — the web UI never computes its own
 * features or outcomes. Excludes the target itself and windows overlapping
 * it (same pool, detected within 14 days).
 */
export function buildCandidates(
  db: DatabaseSync,
  config: AtlasConfig,
  excludeSignalId: number,
  excludePoolId: number,
  excludeDetectedAt: number,
): MatchCandidate[] {
  const rows = db.prepare(
    "SELECT s.*, p.pool_address FROM signals s JOIN pools p ON p.id = s.pool_id WHERE s.id != ? ORDER BY s.detected_at ASC",
  ).all(excludeSignalId) as unknown as (import("./db.js").SignalRow & { pool_address: string })[];
  const out: MatchCandidate[] = [];
  for (const r of rows) {
    if (r.pool_id === excludePoolId && Math.abs(r.detected_at - excludeDetectedAt) < 14 * 86400) continue; // overlapping window
    const candles = getCandles(db, r.pool_id, "day", r.detected_at);
    const snaps = db.prepare("SELECT * FROM snapshots WHERE pool_id = ? AND timestamp <= ? ORDER BY timestamp ASC")
      .all(r.pool_id, r.detected_at) as unknown as SnapshotRow[];
    const feat = computeFeatures(candles, snaps, config.baselineDays).find((f) => f.timestamp === r.detected_at);
    if (!feat) continue;
    const outcomes = getOutcomes(db, r.id);
    const pick = (w: number): string | null => outcomes.find((o) => o.evaluation_window_days === w)?.outcome_label ?? null;
    out.push({ poolId: r.pool_id, poolAddress: r.pool_address, detectedAt: r.detected_at, features: feat, outcome7d: pick(7), outcome14d: pick(14) });
  }
  return out;
}

export type { DayFeatures };
