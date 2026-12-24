import type { DatabaseSync } from "node:sqlite";
import { timeframeParams, type AtlasConfig } from "./config.js";
import { parseTimeframe, type Timeframe } from "./timeframe.js";
import { getCandles, getPoolById, getSignalById, getOutcomes, parseEvidence, pickOutcome, snapshotAtOrBefore } from "./db.js";
import { computeFeatures } from "./features.js";
import { detectSignals, finalObservedCandles, matchPatterns, type MatchCandidate } from "./engine.js";
import { isStoredOutcomeStale } from "./evaluate.js";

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
  reproducedUnderCurrentConfig: boolean;
  configDrift: string[];
  /** Legacy evidence: no thresholds were stored at detection time, so
   * reproduction was judged under CURRENT config — explicitly labelled,
   * never silently presented as stored-threshold reproduction. */
  legacyEvidence: boolean;
  thresholdsSource: "stored" | "legacy-current-config";
  featureAtDetection: ReturnType<typeof computeFeatures>[number] | null;
  thresholds: Record<string, number>;
  matchesAtDetectionTime: ReturnType<typeof matchPatterns>;
  outcomes: { windowPeriods: number; windowDays: number; label: string; evaluatedAt: string; stale: boolean; evaluationVersion: string }[];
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

  // Judge reproduction under the thresholds STORED in the evidence (what
  // actually fired), and separately under current config. Drift between
  // them is reported as drift, never as non-reproduction. Legacy evidence
  // without stored thresholds is judged under current config and labelled
  // legacy — never silently treated as stored-threshold reproduction.
  const evidence = parseEvidence(signal.evidence_json, signalId);
  const stored = evidence.thresholds;
  const legacyEvidence = stored === undefined;
  const storedConfig: AtlasConfig = stored ? {
    ...config,
    volumeAccelMultiplier: stored.volumeAccelMultiplier,
    vlrMultiplier: stored.vlrMultiplier,
    priceChangeCapPct: stored.priceChangeCapPct,
    minCompleteness: stored.minCompleteness,
    timeframes: { ...config.timeframes, [tf]: { ...config.timeframes[tf], baselinePeriods: stored.minBaselineCandles } },
  } : config;
  const configDrift: string[] = [];
  if (stored) {
    const pairs: [string, number, number][] = [
      ["volumeAccelMultiplier", stored.volumeAccelMultiplier, config.volumeAccelMultiplier],
      ["vlrMultiplier", stored.vlrMultiplier, config.vlrMultiplier],
      ["priceChangeCapPct", stored.priceChangeCapPct, config.priceChangeCapPct],
      ["minCompleteness", stored.minCompleteness, config.minCompleteness],
      ["baselinePeriods", stored.minBaselineCandles, params.baselinePeriods],
    ];
    for (const [k, a, b] of pairs) if (a !== b) configDrift.push(`${k}: stored ${a} vs current config ${b}`);
  }
  const storedParams = timeframeParams(storedConfig, tf);
  // Overlap exclusion uses the STORED baseline length when present (the
  // baseline that actually fired), current config only for legacy rows.
  const overlapSeconds = storedParams.baselinePeriods * params.periodSeconds;
  // Point-in-time data only, in the signal's own timeframe, final-observed
  // filtering identical to detection: a partial-observed candle supplies
  // neither the target feature nor any baseline volume. Detection at
  // detection time could only use the then-current period as complete at
  // period end, so the observation horizon is cutoff + one period.
  const candles = getCandles(db, pool.id, tf, cutoff);
  const finalCandles = finalObservedCandles(candles, tf, cutoff + params.periodSeconds);
  const allSnapshots = db.prepare("SELECT * FROM snapshots WHERE pool_id = ? AND timestamp <= ? ORDER BY timestamp ASC")
    .all(pool.id, cutoff) as unknown as import("./db.js").SnapshotRow[];
  const features = computeFeatures(finalCandles, allSnapshots, params.baselinePeriods, params.periodSeconds);
  const featureAtDetection = features.find((f) => f.timestamp === cutoff) ?? null;
  const featuresStored = computeFeatures(finalCandles, allSnapshots, storedParams.baselinePeriods, storedParams.periodSeconds);
  const featureStored = featuresStored.find((f) => f.timestamp === cutoff) ?? null;
  // Detection at detection time could only use the then-current period as
  // complete at period end; replay allows the event candle itself.
  const redetected = detectSignals(pool.pool_address, candles, allSnapshots, storedConfig, tf, cutoff + params.periodSeconds);
  const reproduced = redetected.some((s) => s.detectedAt === cutoff);
  const redetectedCurrent = detectSignals(pool.pool_address, candles, allSnapshots, config, tf, cutoff + params.periodSeconds);
  const reproducedUnderCurrentConfig = redetectedCurrent.some((s) => s.detectedAt === cutoff);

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
    // window and must not be a replay match (M4). Baseline length is the
    // target's STORED baseline when present, as in matches.ts.
    if (other.pool_id === pool.id && Math.abs(other.detected_at - cutoff) <= overlapSeconds) continue;
    // Candidate features: final-observed filtering identical to detection
    // (horizon = the candidate's own period end), baseline length = the
    // target's stored baseline so both sides share one feature definition.
    const oc = finalObservedCandles(
      getCandles(db, other.pool_id, tf, other.detected_at), tf, other.detected_at + params.periodSeconds);
    const os = db.prepare("SELECT * FROM snapshots WHERE pool_id = ? AND timestamp <= ? ORDER BY timestamp ASC")
      .all(other.pool_id, other.detected_at) as unknown as import("./db.js").SnapshotRow[];
    const of = computeFeatures(oc, os, storedParams.baselinePeriods, params.periodSeconds).find((f) => f.timestamp === other.detected_at);
    if (!of) continue;
    // Outcome known at cutoff only if the full window had elapsed by then.
    // A shown label also carries its CURRENT stale flag: the label was
    // knowable at detection time, but if its inputs were revised since
    // evaluation it must not be presented as current fact in replay or
    // the report's historical comparisons.
    const outcomeKnown = (windowPeriods: number): { label: string | null; stale: boolean } => {
      if (other.detected_at + windowPeriods * params.periodSeconds > cutoff) return { label: null, stale: false };
      const row = pickOutcome(getOutcomes(db, other.id), windowPeriods, config.evaluationVersion);
      if (!row) return { label: null, stale: false };
      return { label: row.outcome_label, stale: isStoredOutcomeStale(db, other, row, config) };
    };
    const windows = params.evaluationWindowsPeriods;
    candidates.push({
      poolId: other.pool_id, poolAddress: other.pool_address, detectedAt: other.detected_at,
      features: of, outcome7d: outcomeKnown(windows[0]).label, outcome14d: outcomeKnown(windows[1] ?? windows[0]).label,
      outcomes: windows.map((w) => ({ windowPeriods: w, ...outcomeKnown(w) })),
      timeframe: tf,
    });
  }
  const targetFeature = featureStored ?? featureAtDetection;
  const matches = targetFeature ? matchPatterns(targetFeature, candidates) : [];
  if (matches.some((m) => m.outcome7d === null || m.outcome14d === null)) {
    notes.push("Some matches show a null outcome: either their evaluation window had not fully elapsed by the detection-time cutoff (not yet knowable then), or it had elapsed but evaluation had not been run/stored.");
  }
  if (legacyEvidence) notes.push("Legacy evidence: no thresholds were stored at detection time, so reproduction and match features above are judged under CURRENT config — this is not stored-threshold reproduction and config drift since detection cannot be distinguished from data drift for this signal.");
  if (configDrift.length) notes.push(`Config drift since detection (${configDrift.join("; ")}). Reproduction above is judged under the stored thresholds; under current config it ${reproducedUnderCurrentConfig ? "also reproduces" : "would NOT fire"}.`);
  if (!reproduced) notes.push("WARNING: the signal did NOT reproduce from cutoff data — investigate data or engine-version drift before trusting this replay.");
  if (targetFeature?.vlr === null) notes.push("VLR was null at detection time: no liquidity snapshot existed at or before the event. See docs/METHODOLOGY.md — historical liquidity is not reconstructable from OHLCV.");

  if (matches.some((m) => m.outcomes.some((o) => o.stale))) {
    notes.push("Some historical match outcome(s) are STALE: their inputs or survival thresholds changed since evaluation — run `atlas evaluate` to recompute before trusting the label(s).");
  }
  // Stored outcomes are flagged stale when their input fingerprint no
  // longer matches current inputs/config (evaluate recomputes them).
  const outcomes = getOutcomes(db, signalId).map((o) => ({
    windowPeriods: o.window_periods, windowDays: o.window_periods, label: o.outcome_label,
    evaluatedAt: o.evaluated_at, stale: isStoredOutcomeStale(db, signal, o, config),
    evaluationVersion: o.evaluation_version,
  }));
  // B-3: only CURRENT-version staleness is actionable. Legacy-ruler rows
  // are historical record (version-mismatched by design); flagging them
  // made this note permanent and unactionable.
  if (outcomes.some((o) => o.stale && o.evaluationVersion === config.evaluationVersion)) {
    notes.push("Stored outcome(s) under the current evaluation version are STALE: their inputs or survival thresholds changed since evaluation — run `atlas evaluate` to recompute before trusting the label(s). Legacy-ruler rows are historical record, not stale.");
  }
  return {
    signalId, signalType: signal.signal_type, timeframe: tf, poolAddress: pool.pool_address,
    detectedAt: cutoff, detectedAtIso: new Date(cutoff * 1000).toISOString(), cutoffIso: new Date(cutoff * 1000).toISOString(),
    reproduced, reproducedUnderCurrentConfig, configDrift,
    legacyEvidence, thresholdsSource: legacyEvidence ? "legacy-current-config" : "stored",
    featureAtDetection: featureStored ?? featureAtDetection,
    thresholds: {
      volumeAccelMultiplier: storedConfig.volumeAccelMultiplier, vlrMultiplier: storedConfig.vlrMultiplier,
      priceChangeCapPct: storedConfig.priceChangeCapPct, minCompleteness: storedConfig.minCompleteness,
      baselineDays: storedParams.baselinePeriods,
      baselinePeriods: storedParams.baselinePeriods,
    },
    matchesAtDetectionTime: matches, outcomes, engineVersion: signal.engine_version, notes,
  };
}

export { snapshotAtOrBefore };
