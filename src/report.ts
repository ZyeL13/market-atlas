import type { DatabaseSync } from "node:sqlite";
import { timeframeParams, type AtlasConfig } from "./config.js";
import { parseTimeframe, windowLabel } from "./timeframe.js";
import { getOutcomes, getPoolById, getSignalById } from "./db.js";
import { patternStats } from "./engine.js";
import { replaySignal } from "./replay.js";
import { timeframePopulationStats, formatPopulationStats, SELECTION_BIAS_NOTE } from "./stats.js";

/**
 * Deterministic Markdown Field Report. No LLM, no invented numbers:
 * every figure comes from the stored signal evidence, replay, and outcomes.
 * No BUY/SELL recommendation, no prediction certainty.
 */
export function buildFieldReport(db: DatabaseSync, signalId: number, config: AtlasConfig): string {
  const signal = getSignalById(db, signalId);
  if (!signal) throw new Error(`signal not found: ${signalId}`);
  const pool = getPoolById(db, signal.pool_id);
  const evidence = JSON.parse(signal.evidence_json) as unknown as {
    feature: { volume: number; volumeBaseline: number | null; volumeAccel: number | null; priceChangePct: number | null; volatilityPct: number | null; vlr: number | null; vlrAccel: number | null; completeness: number; baselineCount: number };
    liquidityNote: string; interpretation: string;
  };
  const replay = replaySignal(db, signalId, config);
  const outcomes = getOutcomes(db, signalId);
  const stats = patternStats(outcomes.map((o) => o.outcome_label as "SURVIVED" | "DEAD_END" | "INCONCLUSIVE"));
  const f = evidence.feature;
  const tf = parseTimeframe(signal.timeframe, "signal timeframe");
  const params = timeframeParams(config, tf);
  const per = tf === "day" ? "daily" : "hourly";
  const baselineLabel = tf === "day" ? `${params.baselinePeriods}-day` : `${params.baselinePeriods}-hour`;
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
  lines.push("");
  lines.push("## 1. Investigation Summary");
  lines.push("");
  lines.push(`On ${date}, pool \`${pool?.pool_address}\` showed unusual turnover: ${per} volume $${f.volume.toFixed(2)} against a ${baselineLabel} baseline of $${fmt(f.volumeBaseline)} (acceleration ${fmtX(f.volumeAccel)}), with ${tf === "day" ? "a daily" : "an hourly"} price change of ${fmt(f.priceChangePct)}%. ${evidence.interpretation}`);
  lines.push("");
  lines.push("## 2. What Was Observed");
  lines.push("");
  lines.push(`- ${tf === "day" ? "Daily" : "Hourly"} volume: $${f.volume.toFixed(2)}`);
  lines.push(`- ${baselineLabel} rolling volume baseline (prior observations only): $${fmt(f.volumeBaseline)} (${f.baselineCount} candles)`);
  lines.push(`- Volume acceleration: ${fmtX(f.volumeAccel)} (threshold: ${config.volumeAccelMultiplier}x)`);
  lines.push(`- ${tf === "day" ? "Daily" : "Hourly"} price change: ${fmt(f.priceChangePct)}% (threshold: |change| < ${config.priceChangeCapPct}%)`);
  lines.push(`- Volatility (high-low)/open: ${fmt(f.volatilityPct)}%`);
  lines.push(`- VLR (volume/liquidity): ${fmt(f.vlr, 4)}${f.vlr === null ? " — no liquidity snapshot existed at or before the event" : ""}`);
  lines.push(`- VLR acceleration: ${fmtX(f.vlrAccel)} (threshold: ${config.vlrMultiplier}x, only when liquidity data exists)`);
  lines.push(`- Data completeness: ${(f.completeness * 100).toFixed(0)}% (threshold: ${(config.minCompleteness * 100).toFixed(0)}%)`);
  lines.push(`- ${evidence.liquidityNote}`);
  lines.push("");
  lines.push("## 3. Historical Comparisons");
  lines.push("");
  if (replay.matchesAtDetectionTime.length === 0) {
    lines.push("No comparable historical events were available at detection time.");
  } else {
    for (const m of replay.matchesAtDetectionTime) {
      const outcomeText = m.outcomes.map((o) => `${windowLabel(tf, o.windowPeriods)} outcome: ${o.label ?? "not yet known at detection time"}`).join(" · ");
      lines.push(`- ${m.eventDate} · pool \`${m.poolAddress}\` · similarity ${m.similarity.toFixed(3)} · ${outcomeText} — ${m.explanation}`);
    }
  }
  lines.push("");
  lines.push("## 4. What Happened After Similar Events");
  lines.push("");
  if (outcomes.length === 0) {
    lines.push(`This signal has not been evaluated yet — run \`atlas evaluate\` once its ${params.evaluationWindowsPeriods.map((w) => windowLabel(tf, w)).join(" and ")} windows have elapsed.`);
  } else {
    for (const o of outcomes) {
      const m = JSON.parse(o.observed_metrics_json) as unknown as { reason: string; meanVolumeUsd: number | null; completeness: number };
      lines.push(`- ${windowLabel(tf, o.window_periods)} window: **${o.outcome_label}** — ${m.reason}`);
    }
    lines.push("");
    lines.push(`Pattern statistics for this signal's own outcomes: ${stats.totalSamples} evaluated window(s), ${stats.survived} SURVIVED, ${stats.deadEnd} DEAD_END, ${stats.inconclusive} INCONCLUSIVE. ` +
      (stats.survivalRate === null
        ? "No conclusive outcomes yet, so no survival rate can be stated."
        : `Survival rate (conclusive outcomes only): ${(stats.survivalRate * 100).toFixed(1)}% (Wilson 95% CI ${stats.wilson95 ? `${(stats.wilson95.lower * 100).toFixed(1)}%–${(stats.wilson95.upper * 100).toFixed(1)}%` : "n/a"}; n=${stats.conclusive}). ` +
        (stats.conclusive < 10 ? "Sample size is small — do not treat this rate as reliable." : "")));
  }
  lines.push("");
  lines.push(`Population context (${tf}, all stored signals — raw vs episodes vs null baseline under the same survival rules):`);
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
  lines.push(`- ${SELECTION_BIAS_NOTE}`);
  lines.push("- This report makes no BUY/SELL recommendation and no prediction. It describes what was observed and what happened after similar past events, nothing more.");
  for (const n of replay.notes) lines.push(`- ${n}`);
  lines.push("");
  return lines.join("\n");
}
