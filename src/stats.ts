import type { DatabaseSync } from "node:sqlite";
import { timeframeParams, type AtlasConfig } from "./config.js";
import { dbStats, dbStatsByTimeframe, type CandleRow, type SignalRow, type SnapshotRow } from "./db.js";
import { evaluateOutcome, patternStats, type OutcomeLabel, type PatternStats } from "./engine.js";
import { MAX_RAW_FILES, MAX_RAW_RESPONSES } from "./gecko.js";
import { windowLabel, type Timeframe } from "./timeframe.js";

/**
 * Population statistics (v1.4.0): episode clustering + null baseline.
 *
 * Raw signal counts overstate independence: hourly signals cluster in
 * volatile episodes (consecutive hours from one pool), so a Wilson interval
 * over raw outcomes is too optimistic. Episodes collapse each cluster to
 * one observation. The null baseline answers "what would survival have
 * been on ordinary, non-signal candles in the same pools under the exact
 * same rules?" — without it, a high survival rate may only say these pools
 * generally stay active.
 */

export const SELECTION_BIAS_NOTE =
  "Selection bias: pools enter this database from GeckoTerminal trending/new lists, so every survival rate here is CONDITIONAL survival among pools that were visible enough to be discovered — pools that died before ever trending are never observed. Do not read these rates as survival among all Solana pools.";

/**
 * Episode gap: two signals from the same pool + timeframe belong to one
 * episode when their detections are at most this far apart, CHAINED
 * (a signal joins the open episode if it is within the gap of the PREVIOUS
 * signal in that episode, so an episode can span longer than one gap).
 * - hour: 24h — a volatile episode's hourly signals recur within a day;
 *   a full quiet day separates episodes.
 * - day: 7d — the shortest daily evaluation window; daily signals inside
 *   one week share most of their outcome window, so they are not
 *   independent observations of "what happened after".
 */
export const EPISODE_GAP_SECONDS: Record<Timeframe, number> = {
  day: 7 * 86400,
  hour: 24 * 3600,
};

export interface Episode {
  poolId: number;
  timeframe: Timeframe;
  startAt: number;
  endAt: number;
  signalIds: number[];
  /** Episode outcome = the FIRST signal's outcome (the episode's onset is
   * the observation; later signals in the cluster are the same event
   * still unfolding, and using them would look ahead into the episode). */
  firstSignalId: number;
}

type SignalRef = Pick<SignalRow, "id" | "pool_id" | "timeframe" | "detected_at">;

/** Cluster signals into episodes per (pool, timeframe), chained by gap. */
export function clusterEpisodes(signals: SignalRef[]): Episode[] {
  const sorted = [...signals].sort((a, b) =>
    a.pool_id - b.pool_id ||
    a.timeframe.localeCompare(b.timeframe) ||
    a.detected_at - b.detected_at ||
    a.id - b.id);
  const episodes: Episode[] = [];
  let open: Episode | null = null;
  for (const s of sorted) {
    if (
      open !== null &&
      open.poolId === s.pool_id &&
      open.timeframe === s.timeframe &&
      s.detected_at - open.endAt <= EPISODE_GAP_SECONDS[s.timeframe]
    ) {
      open.endAt = s.detected_at;
      open.signalIds.push(s.id);
    } else {
      open = {
        poolId: s.pool_id, timeframe: s.timeframe,
        startAt: s.detected_at, endAt: s.detected_at,
        signalIds: [s.id], firstSignalId: s.id,
      };
      episodes.push(open);
    }
  }
  return episodes;
}

export interface WindowPopulationStats {
  windowPeriods: number;
  /** Stored outcomes of all signals (clustered; not independent). */
  raw: PatternStats;
  /** One observation per episode (first signal's outcome). */
  episodes: PatternStats;
  episodeCount: number;
  signalCount: number;
  /** Same survival rules applied to eligible non-signal candles. */
  nullBaseline: PatternStats & { eligibleCandles: number };
  /** Raw survival minus null-baseline survival, percentage points. */
  liftPp: number | null;
  /** Episode survival minus null-baseline survival, percentage points. */
  episodeLiftPp: number | null;
}

export interface TimeframePopulationStats {
  timeframe: Timeframe;
  signalCount: number;
  episodeCount: number;
  episodeGapSeconds: number;
  windows: WindowPopulationStats[];
}

/**
 * Null baseline for one timeframe: EVERY eligible non-signal candle in the
 * same pools (no sampling, no cap — deterministic by construction).
 * Eligible = the candle could have been a signal on history grounds:
 * at least `baselinePeriods` prior candles and calendar completeness
 * >= minCompleteness over the baseline window (same gates as detection),
 * the evaluation window has fully elapsed by `nowTs`, and the candle is
 * not itself a signal candle. Survival is then judged by the identical
 * evaluateOutcome rules ($500 floor AND 10% of the candle's volume, plus
 * the liquidity rule where snapshots exist in the window).
 *
 * Caveat (stated wherever this is shown): eligible candles overlap each
 * other and overlap signal outcome windows, so null observations are not
 * independent either — the null rate is a base-rate comparator, not a
 * clean control group, and its Wilson interval is likewise optimistic.
 */
function nullBaseline(
  db: DatabaseSync, config: AtlasConfig, timeframe: Timeframe, nowTs: number,
): Map<number, { labels: OutcomeLabel[]; eligible: number }> {
  const params = timeframeParams(config, timeframe);
  const period = params.periodSeconds;
  const baseline = params.baselinePeriods;
  const out = new Map<number, { labels: OutcomeLabel[]; eligible: number }>();
  for (const w of params.evaluationWindowsPeriods) out.set(w, { labels: [], eligible: 0 });

  const poolIds = (db.prepare("SELECT DISTINCT pool_id FROM candles WHERE timeframe = ?").all(timeframe) as unknown as { pool_id: number }[])
    .map((r) => r.pool_id);
  const signalTs = new Map<number, Set<number>>();
  for (const s of db.prepare("SELECT pool_id, detected_at FROM signals WHERE timeframe = ?").all(timeframe) as unknown as { pool_id: number; detected_at: number }[]) {
    if (!signalTs.has(s.pool_id)) signalTs.set(s.pool_id, new Set());
    signalTs.get(s.pool_id)!.add(s.detected_at);
  }

  for (const poolId of poolIds) {
    const candles = db.prepare("SELECT * FROM candles WHERE pool_id = ? AND timeframe = ? ORDER BY timestamp ASC")
      .all(poolId, timeframe) as unknown as CandleRow[];
    const snaps = db.prepare("SELECT * FROM snapshots WHERE pool_id = ? ORDER BY timestamp ASC")
      .all(poolId) as unknown as SnapshotRow[];
    const signalsHere = signalTs.get(poolId) ?? new Set<number>();
    // Two-pointer window bounds over the sorted candle timestamps.
    let lo = 0; // first candle >= ts - baseline*period
    for (let i = 0; i < candles.length; i++) {
      const c = candles[i];
      while (candles[lo].timestamp < c.timestamp - baseline * period) lo++;
      const presentInWindow = i - lo + 1; // candles in [ts-baseline*period, ts]
      const completeness = Math.min(1, presentInWindow / (baseline + 1));
      if (i < baseline) continue; // fewer than baselinePeriods prior candles
      if (completeness < config.minCompleteness) continue;
      if (signalsHere.has(c.timestamp)) continue; // signal candle: not null
      for (const w of params.evaluationWindowsPeriods) {
        const windowEnd = c.timestamp + w * period;
        if (nowTs < windowEnd) continue; // window not fully elapsed yet
        const bucket = out.get(w)!;
        bucket.eligible++;
        const future = candles.slice(i + 1).filter((f) => f.timestamp <= windowEnd);
        const snapsAfter = snaps.filter((s) => s.timestamp > c.timestamp && s.timestamp <= windowEnd);
        bucket.labels.push(evaluateOutcome(c.timestamp, c.volume, future, snapsAfter, w, config, timeframe).label);
      }
    }
  }
  return out;
}

/** Raw vs episode vs null-baseline survival per window, one timeframe. */
export function timeframePopulationStats(
  db: DatabaseSync, config: AtlasConfig, timeframe: Timeframe, nowTs: number,
): TimeframePopulationStats {
  const params = timeframeParams(config, timeframe);
  const signals = db.prepare("SELECT * FROM signals WHERE timeframe = ? ORDER BY detected_at ASC, id ASC")
    .all(timeframe) as unknown as SignalRow[];
  const episodes = clusterEpisodes(signals);
  const outcomeBySignalWindow = new Map<string, OutcomeLabel>();
  for (const o of db.prepare(
    "SELECT o.signal_id, o.window_periods, o.outcome_label FROM outcomes o JOIN signals s ON s.id = o.signal_id WHERE s.timeframe = ?",
  ).all(timeframe) as unknown as { signal_id: number; window_periods: number; outcome_label: OutcomeLabel }[]) {
    outcomeBySignalWindow.set(`${o.signal_id}:${o.window_periods}`, o.outcome_label);
  }
  const nulls = nullBaseline(db, config, timeframe, nowTs);

  const windows = params.evaluationWindowsPeriods.map((w) => {
    const rawLabels = signals
      .map((s) => outcomeBySignalWindow.get(`${s.id}:${w}`))
      .filter((l): l is OutcomeLabel => l !== undefined);
    const episodeLabels = episodes
      .map((e) => outcomeBySignalWindow.get(`${e.firstSignalId}:${w}`))
      .filter((l): l is OutcomeLabel => l !== undefined);
    const raw = patternStats(rawLabels);
    const episodeStats = patternStats(episodeLabels);
    const nb = nulls.get(w) ?? { labels: [], eligible: 0 };
    const nullStats = { ...patternStats(nb.labels), eligibleCandles: nb.eligible };
    const lift = (rate: number | null): number | null =>
      rate !== null && nullStats.survivalRate !== null ? (rate - nullStats.survivalRate) * 100 : null;
    return {
      windowPeriods: w,
      raw,
      episodes: episodeStats,
      episodeCount: episodes.length,
      signalCount: signals.length,
      nullBaseline: nullStats,
      liftPp: lift(raw.survivalRate),
      episodeLiftPp: lift(episodeStats.survivalRate),
    };
  });
  return {
    timeframe,
    signalCount: signals.length,
    episodeCount: episodes.length,
    episodeGapSeconds: EPISODE_GAP_SECONDS[timeframe],
    windows,
  };
}

export function populationStats(
  db: DatabaseSync, config: AtlasConfig, nowTs: number,
): Record<Timeframe, TimeframePopulationStats> {
  return {
    day: timeframePopulationStats(db, config, "day", nowTs),
    hour: timeframePopulationStats(db, config, "hour", nowTs),
  };
}

const pct = (x: number | null): string => (x === null ? "n/a" : `${(x * 100).toFixed(1)}%`);
const ci = (s: PatternStats): string =>
  s.wilson95 ? ` [${pct(s.wilson95.lower)}–${pct(s.wilson95.upper)}]` : "";
const liftStr = (x: number | null): string =>
  x === null ? "n/a" : `${x >= 0 ? "+" : ""}${x.toFixed(1)}pp`;

/** Human lines for one timeframe's raw/episode/null survival. */
export function formatPopulationStats(stats: TimeframePopulationStats): string[] {
  const gapLabel = stats.timeframe === "day" ? "7d" : "24h";
  const lines = [
    `${stats.timeframe}: ${stats.signalCount} signals in ${stats.episodeCount} episodes (same pool, chained gap <= ${gapLabel}; episode outcome = first signal's)`,
  ];
  for (const w of stats.windows) {
    lines.push(
      `  ${windowLabel(stats.timeframe, w.windowPeriods)} raw ${pct(w.raw.survivalRate)}${ci(w.raw)} (conclusive n=${w.raw.conclusive}/${w.raw.totalSamples})` +
      ` · episodes ${pct(w.episodes.survivalRate)}${ci(w.episodes)} (n=${w.episodes.conclusive}/${w.episodes.totalSamples})` +
      ` · null baseline ${pct(w.nullBaseline.survivalRate)}${ci(w.nullBaseline)} (n=${w.nullBaseline.conclusive}/${w.nullBaseline.eligibleCandles} eligible non-signal candles)` +
      ` · lift vs null: raw ${liftStr(w.liftPp)}, episodes ${liftStr(w.episodeLiftPp)}`,
    );
  }
  return lines;
}

export interface HonestyReport {
  counts: Record<string, number>;
  byTimeframe: ReturnType<typeof dbStatsByTimeframe>;
  vlrCoverage: { nonNull: number; totalSignals: number; pct: number | null };
  signalsWithoutOutcomes: Record<Timeframe, number>;
  /** Elapsed evaluation windows with no stored outcome (should be 0 after
   * `atlas evaluate`; non-zero means evaluation has not caught up). */
  missingElapsedWindows: Record<Timeframe, number>;
  population: Record<Timeframe, TimeframePopulationStats>;
  rawRetention: { maxRawResponses: number; maxRawFiles: number };
  selectionBias: string;
  knownLimits: string[];
}

/** One-screen deterministic honesty readout. No invented scores: every
 * number is a count or a rate over stored/computed outcomes. */
export function honestyReport(db: DatabaseSync, config: AtlasConfig, nowTs: number): HonestyReport {
  const signals = db.prepare("SELECT * FROM signals").all() as unknown as SignalRow[];
  let vlrNonNull = 0;
  for (const s of signals) {
    try {
      const ev = JSON.parse(s.evidence_json) as { feature?: { vlr?: unknown } };
      if (typeof ev.feature?.vlr === "number") vlrNonNull++;
    } catch { /* corrupt evidence counts as no VLR, never crashes honesty */ }
  }
  const outcomeKeys = new Set(
    (db.prepare("SELECT signal_id, window_periods FROM outcomes").all() as unknown as { signal_id: number; window_periods: number }[])
      .map((o) => `${o.signal_id}:${o.window_periods}`),
  );
  const signalsWithAnyOutcome = new Set(
    (db.prepare("SELECT DISTINCT signal_id FROM outcomes").all() as unknown as { signal_id: number }[]).map((o) => o.signal_id),
  );
  const without: Record<Timeframe, number> = { day: 0, hour: 0 };
  const missingElapsed: Record<Timeframe, number> = { day: 0, hour: 0 };
  for (const s of signals) {
    if (!signalsWithAnyOutcome.has(s.id)) without[s.timeframe]++;
    const params = timeframeParams(config, s.timeframe);
    for (const w of params.evaluationWindowsPeriods) {
      if (nowTs >= s.detected_at + w * params.periodSeconds && !outcomeKeys.has(`${s.id}:${w}`)) {
        missingElapsed[s.timeframe]++;
      }
    }
  }
  return {
    counts: dbStats(db),
    byTimeframe: dbStatsByTimeframe(db),
    vlrCoverage: {
      nonNull: vlrNonNull,
      totalSignals: signals.length,
      pct: signals.length > 0 ? (vlrNonNull / signals.length) * 100 : null,
    },
    signalsWithoutOutcomes: without,
    missingElapsedWindows: missingElapsed,
    population: populationStats(db, config, nowTs),
    rawRetention: { maxRawResponses: MAX_RAW_RESPONSES, maxRawFiles: MAX_RAW_FILES },
    selectionBias: SELECTION_BIAS_NOTE,
    knownLimits: [
      "No historical liquidity: OHLCV backfill carries no reserve history, so VLR is null unless a snapshot existed at/before the event — never estimated.",
      "Raw signals cluster in episodes and are not independent; episode rates are the defensible sample size, raw Wilson intervals are optimistic.",
      "Null-baseline candles overlap each other and signal windows; the null rate is a base-rate comparator, not a clean control group. The comparison is also partly mechanical: an ordinary candle's 10%-of-event bar is far lower than a spike signal's, so negative lift does not prove the signal is harmful — it shows survival is defined relative to the event.",
      "Hourly history caps at ~1000 candles/pool from the API; young pools cannot be excavated hourly.",
      `Raw-response retention is capped (newest ${MAX_RAW_RESPONSES} rows / ${MAX_RAW_FILES} files); rebuild-from-raw reproduces a subset once pruning rotates.`,
      "Survival describes past activity under explicit rules. It is not a prediction and not a BUY/SELL signal.",
    ],
  };
}

export function formatHonestyReport(r: HonestyReport): string {
  const lines: string[] = [];
  lines.push("Market Atlas — honesty readout (deterministic, stored data only)");
  lines.push(`Counts: ${Object.entries(r.counts).map(([k, v]) => `${k}=${v}`).join(", ")}`);
  lines.push(`Candles: day=${r.byTimeframe.candles.day}, hour=${r.byTimeframe.candles.hour} · Signals: day=${r.byTimeframe.signals.day}, hour=${r.byTimeframe.signals.hour}`);
  lines.push(`VLR coverage: ${r.vlrCoverage.nonNull}/${r.vlrCoverage.totalSignals} signals have non-null VLR (${r.vlrCoverage.pct === null ? "n/a" : r.vlrCoverage.pct.toFixed(1) + "%"}) — the rest had no liquidity snapshot at/before the event`);
  lines.push(`Signals without any outcome: day=${r.signalsWithoutOutcomes.day}, hour=${r.signalsWithoutOutcomes.hour} (recent signals whose windows have not elapsed yet are expected here)`);
  lines.push(`Elapsed windows missing an outcome: day=${r.missingElapsedWindows.day}, hour=${r.missingElapsedWindows.hour} (non-zero = run \`atlas evaluate\`)`);
  lines.push("Survival: raw signals vs episodes vs null baseline (same $500 + 10%-of-event rules on eligible non-signal candles):");
  for (const tf of ["day", "hour"] as const) lines.push(...formatPopulationStats(r.population[tf]).map((l) => `  ${l}`));
  lines.push(r.selectionBias);
  lines.push("Known limits:");
  for (const l of r.knownLimits) lines.push(`  - ${l}`);
  return lines.join("\n");
}
