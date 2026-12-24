import type { DatabaseSync } from "node:sqlite";
import { timeframeParams, type AtlasConfig } from "./config.js";
import { parseTimeframe, windowLabel } from "./timeframe.js";
import { getOutcomes, getPoolById, getSignalById, parseEvidence } from "./db.js";
import { formatOutcomeLabel } from "./engine.js";
import { isStoredOutcomeStale } from "./evaluate.js";
import { replaySignal } from "./replay.js";
import { timeframePopulationStats, formatPopulationStats, SELECTION_BIAS_NOTE, SPIKE_DETECTOR_NOTE } from "./stats.js";

/**
 * Deterministic Markdown Field Report. No LLM, no invented numbers:
 * every figure comes from the stored signal evidence, replay, and outcomes.
 * No BUY/SELL recommendation, no prediction certainty.
 */
export function buildFieldReport(db: DatabaseSync, signalId: number, config: AtlasConfig): string {
  const signal = getSignalById(db, signalId);
  if (!signal) throw new Error(`signal not found: ${signalId}`);
  const pool = getPoolById(db, signal.pool_id);
  const evidence = parseEvidence(signal.evidence_json, signalId);
  // Legacy evidence carries no stored thresholds: current config is shown
  // only as a labelled fallback, never as "threshold at detection" fact.
  const legacy = evidence.thresholds === undefined;
  const thr = evidence.thresholds ?? {
    volumeAccelMultiplier: config.volumeAccelMultiplier, vlrMultiplier: config.vlrMultiplier,
    priceChangeCapPct: config.priceChangeCapPct, minCompleteness: config.minCompleteness,
    minBaselineCandles: timeframeParams(config, parseTimeframe(signal.timeframe)).baselinePeriods,
  };
  const thrNote = legacy ? "; legacy evidence — current config, not stored at detection" : "";
  const replay = replaySignal(db, signalId, config);
  const outcomes = getOutcomes(db, signalId);
  const f = evidence.feature;
  const tf = parseTimeframe(signal.timeframe, "signal timeframe");
  const params = timeframeParams(config, tf);
  const per = tf === "day" ? "daily" : "hourly";
  // Baseline label from the STORED evidence (stored baseline length; for
  // legacy rows the stored baselineCount), not current config.
  const baselinePeriodsLabel = evidence.thresholds?.minBaselineCandles
    ?? (f.baselineCount > 0 ? f.baselineCount : thr.minBaselineCandles);
  // Phase 0 baseline contract: nearest N valid prior candles, labelled
  // as such — never "14-day" when gaps stretched the calendar span.
  const baselineLabel = `${baselinePeriodsLabel} valid prior ${tf === "day" ? "daily" : "hourly"} candles`;
  const baselineSpanNote = f.baselineStartAt && f.baselineEndAt
    ? ` (actual baseline candles ${new Date(f.baselineStartAt * 1000).toISOString().slice(0, 16).replace("T", " ")} to ${new Date(f.baselineEndAt * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC, span ${((f.baselineSpanSeconds ?? 0) / params.periodSeconds).toFixed(1)} periods)`
    : " (baseline timestamps not stored in this legacy evidence)";
  const checks = (evidence as { checks?: { vlrState?: string; vlrPass?: boolean | null } }).checks;
  const vlrState = checks?.vlrState ?? (f.vlrAccel === null ? "UNAVAILABLE" : (checks?.vlrPass ? "PASS" : "FAIL"));
  const date = tf === "day"
    ? new Date(signal.detected_at * 1000).toISOString().slice(0, 10)
    : new Date(signal.detected_at * 1000).toISOString().slice(0, 16).replace("T", " ") + " UTC";
  const fmt = (x: number | null, digits = 2): string => (x === null ? "n/a" : x.toFixed(digits));
  // "n/a", never "n/ax": the x suffix belongs to a real number only.
  const fmtX = (x: number | null): string => (x === null ? "n/a" : `${x.toFixed(2)}x`);
  const lines: string[] = [];
  lines.push(`# Field Report — Signal #${signal.id} (${signal.signal_type})`);
  lines.push("");
  lines.push(`Pool: ${pool?.pool_address ?? "?"} (${pool?.base_token_symbol ?? "?"} / ${pool?.quote_token_symbol ?? "?"}) · Network: ${pool?.network ?? "?"} · Event date: ${date} · Timeframe: ${tf} · Engine: ${signal.engine_version}`);
  if (legacy) lines.push("Legacy evidence: this signal predates stored thresholds — every threshold below is current config shown for reference, NOT the threshold at detection, and reproduction is judged under current config.");
  lines.push("");
  lines.push("## 1. Investigation Summary");
  lines.push("");
  lines.push(`On ${date}, pool \`${pool?.pool_address}\` showed unusual turnover: ${per} volume $${f.volume.toFixed(2)} against a ${baselineLabel} baseline of $${fmt(f.volumeBaseline)} (acceleration ${fmtX(f.volumeAccel)}), with ${tf === "day" ? "a daily" : "an hourly"} price change of ${fmt(f.priceChangePct)}%. ${evidence.interpretation}`);
  lines.push("");
  lines.push("## 2. What Was Observed");
  lines.push("");
  lines.push(`- ${tf === "day" ? "Daily" : "Hourly"} volume: $${f.volume.toFixed(2)}`);
  lines.push(`- Rolling volume baseline (nearest ${baselineLabel}, prior observations only): $${fmt(f.volumeBaseline)} (${f.baselineCount} candles)${baselineSpanNote}`);
  lines.push(`- Volume acceleration: ${fmtX(f.volumeAccel)} (threshold at detection: ${thr.volumeAccelMultiplier}x${thrNote})`);
  lines.push(`- ${tf === "day" ? "Daily" : "Hourly"} price change: ${fmt(f.priceChangePct)}% (threshold at detection: |change| < ${thr.priceChangeCapPct}%${thrNote})`);
  lines.push(`- Volatility (high-low)/open: ${fmt(f.volatilityPct)}%`);
  lines.push(`- VLR (volume/liquidity): ${fmt(f.vlr, 4)}${f.vlr === null ? " — no liquidity snapshot existed at or before the event" : ""}`);
  lines.push(`- VLR acceleration: ${fmtX(f.vlrAccel)} (threshold at detection: ${thr.vlrMultiplier}x, only when liquidity data exists${thrNote}); VLR state: ${vlrState}`);
  lines.push(`- Data completeness: ${(f.completeness * 100).toFixed(0)}% (threshold at detection: ${(thr.minCompleteness * 100).toFixed(0)}%${thrNote})`);
  lines.push(`- ${evidence.liquidityNote}`);
  lines.push("");
  lines.push("## 3. Historical Comparisons");
  lines.push("");
  if (replay.matchesAtDetectionTime.length === 0) {
    lines.push("No comparable historical events were available at detection time.");
  } else {
    for (const m of replay.matchesAtDetectionTime) {
      const outcomeText = m.outcomes.map((o) => `${windowLabel(tf, o.windowPeriods)} outcome: ${formatOutcomeLabel(o.label, o.stale, "not yet known at detection time")}`).join(" · ");
      lines.push(`- ${m.eventDate} · pool \`${m.poolAddress}\` · similarity ${m.similarity.toFixed(3)} · ${outcomeText} — ${m.explanation}`);
    }
  }
  lines.push("");
  lines.push("## 4. What Happened After Similar Events");
  lines.push("");
  if (outcomes.length === 0) {
    lines.push(`This signal has not been evaluated yet — run \`atlas evaluate\` (both timeframes) once its ${params.evaluationWindowsPeriods.map((w) => windowLabel(tf, w)).join(" and ")} windows have elapsed.`);
  } else {
    for (const o of outcomes) {
      let reason = "(stored outcome metrics corrupt — re-run atlas evaluate)";
      try { const m = JSON.parse(o.observed_metrics_json) as { reason?: unknown }; if (typeof m.reason === "string") reason = m.reason; } catch { /* keep corrupt note */ }
      // Flag outcomes whose input fingerprint no longer matches current
      // inputs/config instead of presenting the stale label as current.
      const stale = isStoredOutcomeStale(db, signal, o, config);
      const versionNote = o.evaluation_version === config.evaluationVersion
        ? o.evaluation_version
        : `${o.evaluation_version} (legacy ruler, kept for comparison; current is ${config.evaluationVersion})`;
      lines.push(`- ${windowLabel(tf, o.window_periods)} window [${versionNote}]: **${o.outcome_label}**${stale && o.evaluation_version === config.evaluationVersion ? " (STALE — inputs/thresholds changed since evaluation; run `atlas evaluate` to recompute)" : ""} — ${reason}`);
    }
    lines.push("");
    lines.push("Each window above is one observation of THIS signal; windows are not pooled into a survival rate (that would mix horizons). Population rates below are the defensible aggregate.");
  }
  lines.push("");
  lines.push(`Population context (${tf}, non-overlapping episodes; HEADLINE comparator price-moved spikes, ordinary lift non-headline/mechanically biased; matched lift with balance, pool-cluster + time-block CIs, recomputed under ${config.evaluationVersion}):`);
  for (const l of formatPopulationStats(timeframePopulationStats(db, config, tf, Math.floor(Date.now() / 1000)))) lines.push(`- ${l}`);
  lines.push("");
  lines.push("## 5. Evidence Supporting the Finding");
  lines.push("");
  lines.push(`- Signal ID: ${signal.id}; detection reproduced from point-in-time data: ${replay.reproduced ? "yes" : "NO — see replay notes"}.`);
  lines.push(`- Evidence JSON stored in SQLite (signals.evidence_json) records the exact inputs, thresholds, baseline, and calculation results.`);
  lines.push(`- Raw API responses are preserved in the raw_responses table and data/raw/ for audit.`);
  lines.push(`- Replay command: \`atlas replay ${signal.id}\` (cutoff: ${replay.cutoffIso}).`);
  lines.push("");
  lines.push("## 6. Uncertainties and Limitations");
  lines.push("");
  lines.push("- Historical liquidity is not available from OHLCV backfill; VLR is null unless a liquidity snapshot was recorded at or before the event. Do not read a VLR into this report where none is stated.");
  lines.push("- A high historical survival rate is not a prediction guarantee; sample sizes here are small and the market regime may differ.");
  lines.push(`- ${SPIKE_DETECTOR_NOTE}`);
  lines.push(`- ${SELECTION_BIAS_NOTE}`);
  lines.push("- This report makes no BUY/SELL recommendation and no prediction. It describes what was observed and what happened after similar past events, nothing more.");
  for (const n of replay.notes) lines.push(`- ${n}`);
  lines.push("");
  return lines.join("\n");
}
