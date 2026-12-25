import { rulerForEvaluationVersion, timeframeParams, type AtlasConfig, type SurvivalRuler } from "./config.js";
import { isFinalPeriod, windowLabel, PERIOD_SECONDS, type Timeframe } from "./timeframe.js";
import type { CandleRow } from "./db.js";
import { computeFeatures, type DayFeatures } from "./features.js";

/* ------------------------------------------------------------------ */
/* Signals                                                             */
/* ------------------------------------------------------------------ */

export interface SignalEvidence {
  signalType: "UNUSUAL_TURNOVER";
  /** Candle timeframe this signal was detected on ("day" | "hour"). */
  timeframe: Timeframe;
  detectedAt: number;
  poolAddress: string;
  feature: DayFeatures;
  thresholds: { volumeAccelMultiplier: number; vlrMultiplier: number; priceChangeCapPct: number; minCompleteness: number; minBaselineCandles: number };
  checks: {
    volumeAccelPass: boolean;
    vlrPass: boolean | null; // null = no valid liquidity data, VLR check skipped (not failed)
    /** Explicit VLR state (Phase 0): PASS/FAIL only when VLR acceleration
     * was actually computed; otherwise UNAVAILABLE, never implied pass. */
    vlrState: "PASS" | "FAIL" | "UNAVAILABLE";
    priceChangePass: boolean;
    completenessPass: boolean;
    baselinePass: boolean;
  };
  liquidityNote: string;
  interpretation: string;
}

/**
 * Spike-detector acknowledgement (v1.8.0, user decision 2026-12-24):
 * UNUSUAL_TURNOVER keeps its name, but it is described honestly as what
 * the evidence supports — a VOLUME-SPIKE detector. The price-stillness
 * condition (|price| < cap) has no demonstrated added value over
 * price-moved spikes: daily lift vs price-moved straddles 0 and hourly
 * lift is negative (see `atlas honesty`, headline comparator =
 * price-moved spikes). Any edge is the volume spike itself, conditional
 * on discovery. This wording travels with the signal everywhere.
 */
export const SPIKE_DETECTOR_NOTE =
  "UNUSUAL_TURNOVER is a volume-spike detector: the price-stillness condition has no demonstrated added value beyond the volume spike itself (lift vs price-moved spikes is ~zero daily and negative hourly; price-stillness is unproven). Treat this as a spike event, not as evidence that stillness predicts survival.";

/** Clock-skew allowance for ingested_at stamps (seconds). A stamp further
 * in the future than this is not evidence of observation (A-11). */
export const INGESTED_AT_FUTURE_SKEW_SECONDS = 300;

/** Final AND observed after period end: a candle fetched mid-period and
 * never revised is partial forever, even after its period ends. An
 * ingested_at in the future (beyond clock skew vs the REAL clock) is
 * never final-observed evidence — a 2100 stamp cannot launder a candle
 * into the past (A-11); write paths clamp such stamps to now (see
 * db.insertCandles). The future check is against the real clock, not
 * the analysis horizon `nowTs`: backfilled history legitimately has
 * ingested_at after a replay cutoff, and the horizon's job is only to
 * bound which periods were complete by then. */
export function isFinalObserved(c: CandleRow, timeframe: Timeframe, nowTs: number): boolean {
  if (!isFinalPeriod(c.timestamp, timeframe, nowTs)) return false;
  const ing = Date.parse(c.ingested_at) / 1000;
  const realNow = Math.floor(Date.now() / 1000);
  return Number.isFinite(ing)
    && ing >= c.timestamp + PERIOD_SECONDS[timeframe]
    && ing <= Math.max(nowTs, realNow) + INGESTED_AT_FUTURE_SKEW_SECONDS; // caller future nowTs cannot legitimize future provenance (A-11)
}

/** The only candle set any feature/detection/match computation may use:
 * final-observed candles as of `nowTs`. Partial-observed candles are
 * excluded everywhere (detection, compare/replay candidates, stats), so a
 * partial spike can neither fire a signal nor supply a match feature. */
export function finalObservedCandles(candles: CandleRow[], timeframe: Timeframe, nowTs: number): CandleRow[] {
  return candles.filter((c) => isFinalObserved(c, timeframe, nowTs));
}

export interface DetectedSignal {
  timeframe: Timeframe;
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
  timeframe: Timeframe = "day",
  nowTs: number = Math.floor(Date.now() / 1000),
): DetectedSignal[] {
  const params = timeframeParams(config, timeframe);
  // Only FINAL periods are evidence: an in-progress candle's partial volume
  // must never fire (or suppress) a signal as if the period had completed.
  const finalCandles = finalObservedCandles(candles, timeframe, nowTs);
  const features = computeFeatures(finalCandles, snapshots, params.baselinePeriods, params.periodSeconds);
  const out: DetectedSignal[] = [];
  for (const f of features) {
    if (f.baselineCount < params.baselinePeriods) continue; // insufficient history: explicit skip
    if (f.volumeAccel === null || f.priceChangePct === null) continue;
    const volumeAccelPass = f.volumeAccel >= config.volumeAccelMultiplier;
    const vlrPass = f.vlrAccel === null ? null : f.vlrAccel >= config.vlrMultiplier;
    const priceChangePass = Math.abs(f.priceChangePct) < config.priceChangeCapPct;
    const completenessPass = f.completeness >= config.minCompleteness;
    const baselinePass = f.baselineCount >= params.baselinePeriods;
    if (!volumeAccelPass || vlrPass === false || !priceChangePass || !completenessPass || !baselinePass) continue;
    const evidence: SignalEvidence = {
      signalType: "UNUSUAL_TURNOVER",
      timeframe,
      detectedAt: f.timestamp,
      poolAddress,
      feature: f,
      thresholds: {
        volumeAccelMultiplier: config.volumeAccelMultiplier,
        vlrMultiplier: config.vlrMultiplier,
        priceChangeCapPct: config.priceChangeCapPct,
        minCompleteness: config.minCompleteness,
        minBaselineCandles: params.baselinePeriods,
      },
      checks: { volumeAccelPass, vlrPass, vlrState: vlrPass === null ? "UNAVAILABLE" : vlrPass ? "PASS" : "FAIL", priceChangePass, completenessPass, baselinePass },
      liquidityNote: f.vlr === null
        ? "No fresh liquidity snapshot existed at or before this event (none, or older than the 7-day recency limit), so VLR could not be computed. Historical liquidity is not available from OHLCV backfill; VLR is recorded as null, not estimated."
        : `VLR ${f.vlr.toFixed(4)} from a liquidity snapshot at or before the event; VLR acceleration ${f.vlrAccel === null ? "n/a (no VLR baseline)" : f.vlrAccel.toFixed(2) + "x"}.`,
      interpretation: `Unusual turnover: ${timeframe === "day" ? "daily" : "hourly"} volume was far above its baseline of the nearest ${params.baselinePeriods} valid prior candles (actual span ${f.baselineSpanSeconds !== null && f.baselineSpanSeconds !== undefined ? `${(f.baselineSpanSeconds / params.periodSeconds).toFixed(1)} periods` : "unknown"}; gaps stretch the calendar span, completeness is judged on the calendar window) while the price move stayed small. This is NOT evidence of accumulation and says nothing about buyer/seller dominance — OHLCV alone cannot show that. ${SPIKE_DETECTOR_NOTE}`,
    };
    out.push({
      timeframe,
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
  /** All evaluation windows for the candidate's timeframe, in periods.
   * stale = stored outcome's input fingerprint no longer matches. */
  outcomes?: { windowPeriods: number; label: string | null; stale?: boolean }[];
  timeframe?: Timeframe;
}

export interface PatternMatch {
  poolAddress: string;
  eventDate: string;
  similarity: number; // 0..1, 1 = identical on normalized features
  distance: number;
  featureDiffs: Record<string, number>;
  outcome7d: string | null;
  outcome14d: string | null;
  outcomes: { windowPeriods: number; label: string | null; stale?: boolean }[];
  timeframe: Timeframe;
  /** Features present on BOTH sides (Phase 0: >= MIN_SHARED_FEATURES). */
  sharedFeatures: string[];
  /** Features missing on exactly one side; each adds a 1-std penalty. */
  missingFeatures: string[];
  explanation: string;
}

/** Minimum features present on both sides for a match to be reported.
 * Below this, similarity is an artifact of missingness, not resemblance. */
export const MIN_SHARED_FEATURES = 3;

/** Human rendering of a stored outcome label: a stale label is ALWAYS
 * marked, on every surface (compare, replay, report, web) — a bare
 * SURVIVED whose inputs were revised since evaluation reads as current
 * fact. The marker attaches only when a label is actually shown; a
 * null label renders the caller's fallback ("unevaluated", "not yet
 * known") unmarked, since there is no stored label to distrust. */
export function formatOutcomeLabel(label: string | null, stale: boolean | undefined, fallback: string): string {
  if (label === null) return fallback;
  return stale ? `${label} (STALE)` : label;
}

function featureVector(f: DayFeatures): Record<string, number | null> {
  const fin = (v: number | null): number | null => (v !== null && Number.isFinite(v) ? v : null);
  const log = (v: number | null): number | null => { const x = fin(v); return x === null || x <= 0 ? null : Math.log10(Math.max(x, 1e-6)); };
  return {
    volumeAccel: log(f.volumeAccel),
    priceChangePct: fin(f.priceChangePct),
    volatilityPct: fin(f.volatilityPct),
    vlrAccel: log(f.vlrAccel),
  };
}

function meanStd(xs: number[]): { mean: number; std: number } {
  const m = xs.reduce((a, b) => a + b, 0) / xs.length;
  const v = xs.reduce((a, b) => a + (b - m) ** 2, 0) / xs.length;
  return { mean: m, std: Math.sqrt(v) || 1 };
}

/**
 * Normalized Euclidean distance over the features present in BOTH vectors.
 * Phase 0 missingness mechanism: at least MIN_SHARED_FEATURES shared
 * features are required, and every feature missing on exactly ONE side
 * adds a 1-standard-deviation penalty term (sq += 1) — under plain
 * sqrt(sum) a candidate with fewer comparable features had fewer terms
 * and therefore looked MORE similar. Features missing on both sides are
 * uninformative for every candidate and are not penalized. Missing values
 * are never imputed. Similarity = 1 / (1 + distance).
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
    // Candidate population ONLY (audit L8): the target is not a candidate,
    // so it must not perturb the scale it is measured against.
    const vals = candidates.map((c) => featureVector(c.features)[k]).filter((v): v is number => v !== null);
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
    if (used < MIN_SHARED_FEATURES) continue; // too little shared evidence to call it a match
    const missing = keys.filter((k) => (targetVec[k] === null) !== (vec[k] === null));
    const missingBoth = keys.filter((k) => targetVec[k] === null && vec[k] === null);
    // True normalized Euclidean distance (audit L9) plus the Phase 0
    // missingness penalty: one squared std per asymmetrically-missing
    // feature, so dropping a feature can never shrink the distance.
    const distance = Math.sqrt(sq + missing.length);
    const similarity = 1 / (1 + distance);
    scored.push({
      poolAddress: c.poolAddress,
      eventDate: new Date(c.detectedAt * 1000).toISOString().slice(0, 10),
      similarity,
      distance,
      featureDiffs: diffs,
      outcome7d: c.outcome7d,
      outcome14d: c.outcome14d,
      outcomes: c.outcomes ?? [
        { windowPeriods: 7, label: c.outcome7d },
        { windowPeriods: 14, label: c.outcome14d },
      ],
      timeframe: c.timeframe ?? "day",
      sharedFeatures: keys.filter((k) => targetVec[k] !== null && vec[k] !== null),
      missingFeatures: missing,
      explanation: `Normalized Euclidean distance ${distance.toFixed(3)} over ${used} shared feature(s) ` +
        `(${keys.filter((k) => targetVec[k] !== null && vec[k] !== null).join(", ")}), scaled by the candidate population std. ` +
        (missing.length ? `Missing on one side (not imputed, +1 std penalty each): ${missing.join(", ")}. ` : "") +
        (missingBoth.length ? `Missing on both sides (uninformative): ${missingBoth.join(", ")}. ` : "") +
        `Similarity = 1/(1+distance) = ${similarity.toFixed(3)}.`,
    });
  }
  // Deterministic total order: similarity, then pool, then date (ties never input-dependent).
  scored.sort((a, b) => b.similarity - a.similarity || a.poolAddress.localeCompare(b.poolAddress) || a.eventDate.localeCompare(b.eventDate));
  return scored.slice(0, maxResults);
}

/* ------------------------------------------------------------------ */
/* Outcomes                                                            */
/* ------------------------------------------------------------------ */

export type OutcomeLabel = "SURVIVED" | "DEAD_END" | "INCONCLUSIVE";

export interface OutcomeEvaluation {
  label: OutcomeLabel;
  metrics: {
    timeframe: Timeframe;
    windowPeriods: number;
    /** Legacy alias of windowPeriods (for daily signals: the window in days). */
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
    /** Pre-event baseline mean volume (atlas-eval/2.0.0 ruler); null on
     * legacy-ruler evaluations that did not supply one. */
    baselineVolumeUsd: number | null;
    /** Which survival ruler produced this label (function of the stamped
     * evaluation version, B-1). */
    ruler: SurvivalRuler;
    /** The evaluation version whose ruler produced this label. */
    evaluationVersion: string;
    latestLiquidityUsd: number | null;
    liquidityObservations: number;
    reason: string;
  };
}

/**
 * Explicit rules (see docs/METHODOLOGY.md):
 * - completeness < minCompleteness -> INCONCLUSIVE (missing data is never DEAD_END)
 * - Ruler is a pure function of the stamped evaluation version (B-1,
 *   rulerForEvaluationVersion): atlas-eval/2.x = post-event mean >= the
 *   PRE-EVENT baseline mean AND >= survivalMinVolumeUsd; atlas-eval/1.x
 *   (legacy) = mean >= survivalRelativeVolumePct% of EVENT volume.
 *   Passing or omitting baselineVolumeUsd NEVER selects the ruler: under
 *   a 2.x stamp a missing baseline is INCONCLUSIVE, and under a 1.x stamp
 *   a supplied baseline is ignored for the label. (The legacy ruler was
 *   bent in the opposite direction — spike signals faced a far higher
 *   bar than ordinary candles; the baseline ruler is the same yardstick
 *   for all groups, though vs ordinary it still mechanically favours
 *   spike-selected groups, see stats.ts H-2.)
 * - liquidity observed in window and latest < survivalMinLiquidityUsd -> DEAD_END
 *   (kept under both rulers; absent liquidity -> volume only, noted).
 * - otherwise SURVIVED (a price rise alone never suffices).
 */
export function evaluateOutcome(
  eventTimestamp: number,
  eventVolume: number,
  candlesAfter: CandleRow[],
  snapshotsAfter: import("./db.js").SnapshotRow[],
  windowPeriods: number,
  config: AtlasConfig,
  timeframe: Timeframe = "day",
  opts: { baselineVolumeUsd?: number | null; evaluationVersion?: string; nowTs?: number } = {},
): OutcomeEvaluation {
  const windowDays = windowPeriods; // legacy name in reason strings / metrics
  const win = windowLabel(timeframe, windowPeriods); // "7d" daily, "24h" hourly
  const per = timeframe === "day" ? "daily" : "hourly";
  const eventPer = timeframe === "day" ? "event-day" : "event-hour";
  const expected = windowPeriods;
  // Distinct aligned calendar periods inside (event, event+window] only:
  // duplicate/off-grid/out-of-window rows cannot inflate completeness.
  const periodSeconds = PERIOD_SECONDS[timeframe];
  const byPeriod = new Map<number, CandleRow>();
  for (const c of candlesAfter) {
    if (c.timestamp <= eventTimestamp || c.timestamp > eventTimestamp + windowPeriods * periodSeconds) continue;
    if (c.timestamp % periodSeconds !== 0 || !Number.isFinite(c.volume) || c.volume < 0) continue;
    const ing = Date.parse(c.ingested_at) / 1000;
    const nowTs = opts.nowTs ?? Math.floor(Date.now() / 1000);
    if (!Number.isFinite(ing) || ing < c.timestamp + periodSeconds) continue; // partial-frozen, not final evidence
    if (ing > Math.max(nowTs, Math.floor(Date.now() / 1000)) + INGESTED_AT_FUTURE_SKEW_SECONDS) continue; // future stamp vs real clock: not observed (A-11)
    byPeriod.set(c.timestamp, c);
  }
  const windowCandles = [...byPeriod.values()];
  const observed = windowCandles.length;
  const completeness = expected > 0 ? Math.min(1, observed / expected) : 0;
  const meanVolume = observed > 0 ? windowCandles.reduce((a, c) => a + c.volume, 0) / observed : null;
  const evaluationVersion = opts.evaluationVersion ?? config.evaluationVersion;
  const ruler = rulerForEvaluationVersion(evaluationVersion);
  const useBaselineRuler = ruler === "pre-event-baseline";
  const baselineVolume = useBaselineRuler ? (opts.baselineVolumeUsd ?? null) : null;
  const relativeThreshold = !useBaselineRuler && eventVolume > 0 ? (eventVolume * config.survivalRelativeVolumePct) / 100 : null;
  // Latest OBSERVED liquidity: null-liquidity snapshots are not observations.
  const liqObs = snapshotsAfter
    .filter((s) => s.timestamp > eventTimestamp && s.timestamp <= eventTimestamp + windowPeriods * periodSeconds)
    // Provenance (A-11/H-2 sibling): future-stamped or backfilled
    // snapshots (ingested >7d after window end) are not observations.
    .filter((s) => {
      const ing = Date.parse(s.ingested_at) / 1000;
      return Number.isFinite(ing)
        && ing <= eventTimestamp + windowPeriods * periodSeconds + 7 * 86400;
    })
    .filter((s) => s.liquidity_usd !== null && Number.isFinite(s.liquidity_usd) && (s.liquidity_usd as number) >= 0)
    .sort((a, b) => a.timestamp - b.timestamp);
  const latestLiquidity = liqObs.length > 0 ? liqObs[liqObs.length - 1].liquidity_usd : null;
  let label: OutcomeLabel;
  let reason: string;
  if (completeness < config.minCompleteness) {
    label = "INCONCLUSIVE";
    reason = `Only ${observed}/${expected} candles observed in the ${win} window (completeness ${(completeness * 100).toFixed(0)}% < ${(config.minCompleteness * 100).toFixed(0)}% required). Missing data is not classified as failure.`;
  } else if (useBaselineRuler && (baselineVolume === null || !Number.isFinite(baselineVolume) || baselineVolume <= 0)) {
    label = "INCONCLUSIVE";
    reason = `No usable pre-event baseline volume, so the atlas-eval/2.0.0 ruler (post-event mean vs pre-event baseline) cannot be applied. Missing baseline is not classified as failure.`;
  } else if (meanVolume !== null && meanVolume < config.survivalMinVolumeUsd) {
    label = "DEAD_END";
    reason = `Mean ${per} volume $${meanVolume.toFixed(2)} over ${win} is below the survival minimum $${config.survivalMinVolumeUsd} — trading activity collapsed after the event.`;
  } else if (useBaselineRuler && baselineVolume !== null && meanVolume !== null && meanVolume < baselineVolume) {
    label = "DEAD_END";
    reason = `Mean ${per} volume $${meanVolume.toFixed(2)} over ${win} fell below the pre-event baseline mean $${baselineVolume.toFixed(2)} (atlas-eval/2.0.0 ruler), even though it cleared the $${config.survivalMinVolumeUsd} absolute floor.`;
  } else if (relativeThreshold !== null && meanVolume !== null && meanVolume < relativeThreshold) {
    label = "DEAD_END";
    reason = `Mean ${per} volume $${meanVolume.toFixed(2)} over ${win} is below ${config.survivalRelativeVolumePct}% of the ${eventPer} volume $${eventVolume.toFixed(2)} ($${relativeThreshold.toFixed(2)}) — activity collapsed relative to the event day, even though it cleared the $${config.survivalMinVolumeUsd} absolute floor.`;
  } else if (latestLiquidity !== null && latestLiquidity < config.survivalMinLiquidityUsd) {
    label = "DEAD_END";
    reason = `Latest observed liquidity $${latestLiquidity.toFixed(2)} in the ${win} window is below the survival minimum $${config.survivalMinLiquidityUsd}.`;
  } else {
    label = "SURVIVED";
    const relNote = useBaselineRuler && baselineVolume !== null
      ? ` and at or above the pre-event baseline mean $${baselineVolume.toFixed(2)} (atlas-eval/2.0.0 ruler)`
      : relativeThreshold !== null
        ? ` and ${config.survivalRelativeVolumePct}% of the ${eventPer} volume ($${relativeThreshold.toFixed(2)})`
        : "";
    reason = latestLiquidity === null
      ? `Mean ${per} volume $${meanVolume?.toFixed(2)} over ${win} stayed above $${config.survivalMinVolumeUsd}${relNote}; no liquidity observations exist in the window, so survival is judged on activity only.`
      : `Mean ${per} volume $${meanVolume?.toFixed(2)} over ${win} stayed above $${config.survivalMinVolumeUsd}${relNote} and latest observed liquidity $${latestLiquidity.toFixed(2)} stayed at or above $${config.survivalMinLiquidityUsd}.`;
  }
  return {
    label,
    metrics: {
      timeframe, windowPeriods, windowDays, candlesExpected: expected, candlesObserved: observed, completeness,
      meanVolumeUsd: meanVolume, eventVolumeUsd: eventVolume,
      relativeVolumeThresholdUsd: relativeThreshold,
      baselineVolumeUsd: baselineVolume,
      ruler, evaluationVersion,
      latestLiquidityUsd: latestLiquidity, liquidityObservations: liqObs.length, reason,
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
  if (!Number.isFinite(successes) || !Number.isFinite(n) || n <= 0 || successes < 0 || successes > n) return null;
  const p = successes / n;
  const denom = 1 + (z * z) / n;
  const centre = p + (z * z) / (2 * n);
  const margin = z * Math.sqrt((p * (1 - p) + (z * z) / (4 * n)) / n);
  return {
    lower: Math.max(0, (centre - margin) / denom),
    upper: Math.min(1, (centre + margin) / denom),
  };
}

export function patternStats(outcomesIn: OutcomeLabel[]): PatternStats {
  const outcomes = outcomesIn.filter((o) => o === "SURVIVED" || o === "DEAD_END" || o === "INCONCLUSIVE");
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
