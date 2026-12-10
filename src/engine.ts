import type { AtlasConfig } from "./config.js";
import type { CandleRow } from "./db.js";
import { computeFeatures, type DayFeatures } from "./features.js";

/* ------------------------------------------------------------------ */
/* Signals                                                             */
/* ------------------------------------------------------------------ */

export interface SignalEvidence {
  signalType: "UNUSUAL_TURNOVER";
  detectedAt: number;
  poolAddress: string;
  feature: DayFeatures;
  thresholds: { volumeAccelMultiplier: number; vlrMultiplier: number; priceChangeCapPct: number; minCompleteness: number; minBaselineCandles: number };
  checks: {
    volumeAccelPass: boolean;
    vlrPass: boolean | null; // null = no valid liquidity data, VLR check skipped (not failed)
    priceChangePass: boolean;
    completenessPass: boolean;
    baselinePass: boolean;
  };
  liquidityNote: string;
  interpretation: string;
}

export interface DetectedSignal {
  detectedAt: number;
  baselineValue: number | null;
  observedValue: number | null;
  priceChangePct: number | null;
  evidence: SignalEvidence;
}

/**
 * UNUSUAL_TURNOVER: volume acceleration >= multiplier AND |price change| < cap
 * AND completeness gate met AND >= baselineDays prior candles.
 * VLR gates the signal when valid liquidity data exists at/before the event
 * (vlrPass === false blocks it); when no VLR data exists (vlrPass === null)
 * the check is skipped, never failed. This signal means unusual turnover,
 * NOT accumulation and NOT buying pressure.
 */
export function detectSignals(
  poolAddress: string,
  candles: CandleRow[],
  snapshots: import("./db.js").SnapshotRow[],
  config: AtlasConfig,
): DetectedSignal[] {
  const features = computeFeatures(candles, snapshots, config.baselineDays);
  const out: DetectedSignal[] = [];
  for (const f of features) {
    if (f.baselineCount < config.baselineDays) continue; // insufficient history: explicit skip
    if (f.volumeAccel === null || f.priceChangePct === null) continue;
    const volumeAccelPass = f.volumeAccel >= config.volumeAccelMultiplier;
    const vlrPass = f.vlrAccel === null ? null : f.vlrAccel >= config.vlrMultiplier;
    const priceChangePass = Math.abs(f.priceChangePct) < config.priceChangeCapPct;
    const completenessPass = f.completeness >= config.minCompleteness;
    const baselinePass = f.baselineCount >= config.baselineDays;
    if (!volumeAccelPass || vlrPass === false || !priceChangePass || !completenessPass || !baselinePass) continue;
    const evidence: SignalEvidence = {
      signalType: "UNUSUAL_TURNOVER",
      detectedAt: f.timestamp,
      poolAddress,
      feature: f,
      thresholds: {
        volumeAccelMultiplier: config.volumeAccelMultiplier,
        vlrMultiplier: config.vlrMultiplier,
        priceChangeCapPct: config.priceChangeCapPct,
        minCompleteness: config.minCompleteness,
        minBaselineCandles: config.baselineDays,
      },
      checks: { volumeAccelPass, vlrPass, priceChangePass, completenessPass, baselinePass },
      liquidityNote: f.vlr === null
        ? "No liquidity snapshot existed at or before this event, so VLR could not be computed. Historical liquidity is not available from OHLCV backfill; VLR is recorded as null, not estimated."
        : `VLR ${f.vlr.toFixed(4)} from a liquidity snapshot at or before the event; VLR acceleration ${f.vlrAccel === null ? "n/a (no VLR baseline)" : f.vlrAccel.toFixed(2) + "x"}.`,
      interpretation: "Unusual turnover: daily volume was far above its 14-day baseline while the daily price move stayed small. This is NOT evidence of accumulation and says nothing about buyer/seller dominance — OHLCV alone cannot show that.",
    };
    out.push({
      detectedAt: f.timestamp,
      baselineValue: f.volumeBaseline,
      observedValue: f.volume,
      priceChangePct: f.priceChangePct,
      evidence,
    });
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Pattern matching                                                    */
/* ------------------------------------------------------------------ */

export interface MatchCandidate {
  poolId: number;
  poolAddress: string;
  detectedAt: number;
  features: DayFeatures;
  /** Outcome of this historical event, if already evaluated and known at the query time. */
  outcome7d: string | null;
  outcome14d: string | null;
}

export interface PatternMatch {
  poolAddress: string;
  eventDate: string;
  similarity: number; // 0..1, 1 = identical on normalized features
  distance: number;
  featureDiffs: Record<string, number>;
  outcome7d: string | null;
  outcome14d: string | null;
  explanation: string;
}

function featureVector(f: DayFeatures): Record<string, number | null> {
  return {
    volumeAccel: f.volumeAccel === null ? null : Math.log10(Math.max(f.volumeAccel, 1e-6)),
    priceChangePct: f.priceChangePct,
    volatilityPct: f.volatilityPct,
    vlrAccel: f.vlrAccel === null ? null : Math.log10(Math.max(f.vlrAccel, 1e-6)),
  };
}

function meanStd(xs: number[]): { mean: number; std: number } {
  const m = xs.reduce((a, b) => a + b, 0) / xs.length;
  const v = xs.reduce((a, b) => a + (b - m) ** 2, 0) / xs.length;
  return { mean: m, std: Math.sqrt(v) || 1 };
}

/**
 * Normalized Euclidean distance over the features present in BOTH vectors.
 * Features missing on either side are excluded from the comparison and named
 * in the explanation — never imputed. Similarity = 1 / (1 + distance).
 * The current event and any window overlapping it are excluded by the caller.
 */
export function matchPatterns(
  target: DayFeatures,
  candidates: MatchCandidate[],
  maxResults = 10,
): PatternMatch[] {
  const targetVec = featureVector(target);
  const keys = Object.keys(targetVec);
  // Scale: per-feature mean/std across candidates that have the feature.
  const scales: Record<string, { mean: number; std: number }> = {};
  for (const k of keys) {
    const vals = candidates.map((c) => featureVector(c.features)[k]).filter((v): v is number => v !== null);
    if (targetVec[k] !== null) vals.push(targetVec[k] as number);
    scales[k] = vals.length > 0 ? meanStd(vals) : { mean: 0, std: 1 };
  }
  const scored: PatternMatch[] = [];
  for (const c of candidates) {
    const vec = featureVector(c.features);
    const diffs: Record<string, number> = {};
    let sq = 0;
    let used = 0;
    for (const k of keys) {
      const a = targetVec[k];
      const b = vec[k];
      if (a === null || b === null) continue; // missing on either side: excluded, not imputed
      const d = ((a - b) / scales[k].std);
      diffs[k] = d;
      sq += d * d;
      used += 1;
    }
    if (used === 0) continue; // no comparable features at all
    const distance = Math.sqrt(sq / used);
    const similarity = 1 / (1 + distance);
    const missing = keys.filter((k) => targetVec[k] === null || vec[k] === null);
    scored.push({
      poolAddress: c.poolAddress,
      eventDate: new Date(c.detectedAt * 1000).toISOString().slice(0, 10),
      similarity,
      distance,
      featureDiffs: diffs,
      outcome7d: c.outcome7d,
      outcome14d: c.outcome14d,
      explanation: `Normalized Euclidean distance ${distance.toFixed(3)} over ${used} shared feature(s) ` +
        `(${keys.filter((k) => !missing.includes(k)).join(", ")}), scaled by the candidate population std. ` +
        (missing.length ? `Excluded (missing on one side, not imputed): ${missing.join(", ")}. ` : "") +
        `Similarity = 1/(1+distance) = ${similarity.toFixed(3)}.`,
    });
  }
  scored.sort((a, b) => b.similarity - a.similarity);
  return scored.slice(0, maxResults);
}

/* ------------------------------------------------------------------ */
/* Outcomes                                                            */
/* ------------------------------------------------------------------ */

export type OutcomeLabel = "SURVIVED" | "DEAD_END" | "INCONCLUSIVE";

export interface OutcomeEvaluation {
  label: OutcomeLabel;
  metrics: {
    windowDays: number;
    candlesExpected: number;
    candlesObserved: number;
    completeness: number;
    meanVolumeUsd: number | null;
    eventVolumeUsd: number;
    /** Mean volume must clear BOTH the absolute floor and this relative
     * threshold (survivalRelativeVolumePct % of the event-day volume).
     * Null when the event-day volume is <= 0 (relative rule vacuous). */
    relativeVolumeThresholdUsd: number | null;
    latestLiquidityUsd: number | null;
    liquidityObservations: number;
    reason: string;
  };
}

/**
 * Explicit rules (see docs/METHODOLOGY.md):
 * - completeness < minCompleteness -> INCONCLUSIVE (missing data is never DEAD_END)
 * - mean volume in window < survivalMinVolumeUsd -> DEAD_END (activity collapsed)
 * - mean volume in window < survivalRelativeVolumePct% of the event-day volume -> DEAD_END
 *   (the absolute floor alone barely discriminates: a pool can "survive" on
 *   $500/day after a $900k event day. The mean must clear BOTH thresholds.)
 * - liquidity observed in window and latest < survivalMinLiquidityUsd -> DEAD_END
 * - otherwise SURVIVED (on activity + liquidity where observed; a price rise alone never suffices)
 * - liquidity absent entirely -> evaluated on volume only, noted in reason.
 */
export function evaluateOutcome(
  eventTimestamp: number,
  eventVolume: number,
  candlesAfter: CandleRow[],
  snapshotsAfter: import("./db.js").SnapshotRow[],
  windowDays: number,
  config: AtlasConfig,
): OutcomeEvaluation {
  const expected = windowDays;
  const observed = candlesAfter.length;
  const completeness = expected > 0 ? observed / expected : 0;
  const meanVolume = observed > 0 ? candlesAfter.reduce((a, c) => a + c.volume, 0) / observed : null;
  const relativeThreshold = eventVolume > 0 ? (eventVolume * config.survivalRelativeVolumePct) / 100 : null;
  const latestLiquidity = snapshotsAfter.length > 0
    ? snapshotsAfter[snapshotsAfter.length - 1].liquidity_usd
    : null;
  let label: OutcomeLabel;
  let reason: string;
  if (completeness < config.minCompleteness) {
    label = "INCONCLUSIVE";
    reason = `Only ${observed}/${expected} candles observed in the ${windowDays}d window (completeness ${(completeness * 100).toFixed(0)}% < ${(config.minCompleteness * 100).toFixed(0)}% required). Missing data is not classified as failure.`;
  } else if (meanVolume !== null && meanVolume < config.survivalMinVolumeUsd) {
    label = "DEAD_END";
    reason = `Mean daily volume $${meanVolume.toFixed(2)} over ${windowDays}d is below the survival minimum $${config.survivalMinVolumeUsd} — trading activity collapsed after the event.`;
  } else if (relativeThreshold !== null && meanVolume !== null && meanVolume < relativeThreshold) {
    label = "DEAD_END";
    reason = `Mean daily volume $${meanVolume.toFixed(2)} over ${windowDays}d is below ${config.survivalRelativeVolumePct}% of the event-day volume $${eventVolume.toFixed(2)} ($${relativeThreshold.toFixed(2)}) — activity collapsed relative to the event day, even though it cleared the $${config.survivalMinVolumeUsd} absolute floor.`;
  } else if (latestLiquidity !== null && latestLiquidity < config.survivalMinLiquidityUsd) {
    label = "DEAD_END";
    reason = `Latest observed liquidity $${latestLiquidity.toFixed(2)} in the ${windowDays}d window is below the survival minimum $${config.survivalMinLiquidityUsd}.`;
  } else {
    label = "SURVIVED";
    const relNote = relativeThreshold !== null
      ? ` and ${config.survivalRelativeVolumePct}% of the event-day volume ($${relativeThreshold.toFixed(2)})`
      : "";
    reason = snapshotsAfter.length === 0
      ? `Mean daily volume $${meanVolume?.toFixed(2)} over ${windowDays}d stayed above $${config.survivalMinVolumeUsd}${relNote}; no liquidity observations exist in the window, so survival is judged on activity only.`
      : `Mean daily volume $${meanVolume?.toFixed(2)} over ${windowDays}d stayed above $${config.survivalMinVolumeUsd}${relNote} and latest liquidity $${latestLiquidity?.toFixed(2)} stayed above $${config.survivalMinLiquidityUsd}.`;
  }
  return {
    label,
    metrics: {
      windowDays, candlesExpected: expected, candlesObserved: observed, completeness,
      meanVolumeUsd: meanVolume, eventVolumeUsd: eventVolume,
      relativeVolumeThresholdUsd: relativeThreshold,
      latestLiquidityUsd: latestLiquidity, liquidityObservations: snapshotsAfter.length, reason,
    },
  };
}

/* ------------------------------------------------------------------ */
/* Pattern statistics                                                  */
/* ------------------------------------------------------------------ */

export interface PatternStats {
  totalSamples: number;
  survived: number;
  deadEnd: number;
  inconclusive: number;
  conclusive: number;
  survivalRate: number | null; // conclusive outcomes only
  wilson95: { lower: number; upper: number } | null;
  coverage: number; // conclusive / total
}

/** Wilson score interval (95%, z=1.96) for a binomial proportion. */
export const WILSON_Z = 1.96;

export function wilsonInterval(successes: number, n: number, z = WILSON_Z): { lower: number; upper: number } | null {
  if (n <= 0) return null;
  const p = successes / n;
  const denom = 1 + (z * z) / n;
  const centre = p + (z * z) / (2 * n);
  const margin = z * Math.sqrt((p * (1 - p) + (z * z) / (4 * n)) / n);
  return {
    lower: Math.max(0, (centre - margin) / denom),
    upper: Math.min(1, (centre + margin) / denom),
  };
}

export function patternStats(outcomes: OutcomeLabel[]): PatternStats {
  const survived = outcomes.filter((o) => o === "SURVIVED").length;
  const deadEnd = outcomes.filter((o) => o === "DEAD_END").length;
  const inconclusive = outcomes.filter((o) => o === "INCONCLUSIVE").length;
  const conclusive = survived + deadEnd;
  return {
    totalSamples: outcomes.length,
    survived, deadEnd, inconclusive, conclusive,
    survivalRate: conclusive > 0 ? survived / conclusive : null,
    wilson95: conclusive > 0 ? wilsonInterval(survived, conclusive) : null,
    coverage: outcomes.length > 0 ? conclusive / outcomes.length : 0,
  };
}
