import type { DatabaseSync } from "node:sqlite";
import { timeframeParams, type AtlasConfig } from "./config.js";
import {
  dbStats, dbStatsByTimeframe, excavationCandleFingerprint, finalObservedCandleRows,
  parseEvidence, type CandleRow, type SignalRow, type SnapshotRow,
} from "./db.js";
import { detectSignals, evaluateOutcome, isFinalObserved, patternStats, type OutcomeLabel, type PatternStats } from "./engine.js";
import { computeFeatures } from "./features.js";
import { isFinalPeriod } from "./timeframe.js";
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
  /** All stored signals in this timeframe. */
  signalCount: number;
  /** Stored signals current detection still fires on (the raw/episode population). */
  currentSignalCount: number;
  /** Stored signals current detection no longer fires on (data revised /
   * config changed since storage). Excluded from raw, episodes AND the
   * null baseline — never counted as a signal in one and a non-signal
   * candle in the other. Re-excavation retracts them. */
  staleSignals: number;
  episodeCount: number;
  episodeGapSeconds: number;
  windows: WindowPopulationStats[];
  /** Signals excluded from recomputation due to corrupt evidence. */
  corruptSignals: number;
  excavationCoverage: {
    poolsWithCandles: number;
    /** Pools whose excavation log matches the current final candles
     * (count AND candle fingerprint). */
    excavatedPools: number;
    /** Pools excavated once but whose final candles have since changed
     * (new final candle, revised existing candle, or no fingerprint on
     * record): coverage is stale, not current — reported, never counted
     * as covered. */
    staleExcavationPools: number;
    signalPools: number;
  };
  rules: { survivalMinVolumeUsd: number; survivalRelativeVolumePct: number; survivalMinLiquidityUsd: number; evaluationVersion: string };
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
interface PoolData {
  poolId: number; address: string;
  candles: CandleRow[]; snaps: SnapshotRow[];
  /** Timestamps current detection fires on. */
  detectedAt: Set<number>;
  /** Timestamps of ALL stored signals (current, stale, corrupt): none of
   * them is a "non-signal candle" for the null baseline. */
  storedSignalAt: Set<number>;
  features: ReturnType<typeof computeFeatures>;
}

function loadSignalPools(
  db: DatabaseSync, config: AtlasConfig, timeframe: Timeframe, nowTs: number,
  storedSignals: SignalRow[],
): PoolData[] {
  const params = timeframeParams(config, timeframe);
  const poolRows = db.prepare(
    "SELECT DISTINCT p.id, p.pool_address FROM pools p JOIN signals s ON s.pool_id = p.id WHERE s.timeframe = ? ORDER BY p.id",
  ).all(timeframe) as unknown as { id: number; pool_address: string }[];
  return poolRows.map((p) => {
    const all = db.prepare("SELECT * FROM candles WHERE pool_id = ? AND timeframe = ? ORDER BY timestamp ASC")
      .all(p.id, timeframe) as unknown as CandleRow[];
    const candles = all.filter((c) => isFinalObserved(c, timeframe, nowTs));
    const snaps = db.prepare("SELECT * FROM snapshots WHERE pool_id = ? ORDER BY timestamp ASC")
      .all(p.id) as unknown as SnapshotRow[];
    // Would-be signals under CURRENT detection logic — excluded from null
    // even if never stored (un-excavated spike is not a "non-signal candle").
    const detectedAt = new Set(detectSignals(p.pool_address, candles, snaps, config, timeframe, nowTs).map((d) => d.detectedAt));
    const storedSignalAt = new Set(storedSignals.filter((s) => s.pool_id === p.id).map((s) => s.detected_at));
    const features = computeFeatures(candles, snaps, params.baselinePeriods, params.periodSeconds);
    return { poolId: p.id, address: p.pool_address, candles, snaps, detectedAt, storedSignalAt, features };
  });
}

function windowSlice(candles: CandleRow[], ts: number, windowEnd: number): CandleRow[] {
  // candles sorted; binary-search bounds
  let lo = 0, hi = candles.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (candles[m].timestamp <= ts) lo = m + 1; else hi = m; }
  const start = lo; hi = candles.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (candles[m].timestamp <= windowEnd) lo = m + 1; else hi = m; }
  return candles.slice(start, lo);
}

/**
 * Null baseline: eligible non-signal candles in pools that HAVE signals in
 * this timeframe (same pools), where eligibility uses the same history
 * gates as detection and "non-signal" means current detection logic does
 * not fire on that candle. Signal and null survival are BOTH recomputed
 * under the current config/rules, so lift is a same-rules comparison.
 */
function nullBaseline(
  pools: PoolData[], config: AtlasConfig, timeframe: Timeframe, nowTs: number,
): Map<number, { labels: OutcomeLabel[]; eligible: number }> {
  const params = timeframeParams(config, timeframe);
  const out = new Map<number, { labels: OutcomeLabel[]; eligible: number }>();
  for (const w of params.evaluationWindowsPeriods) out.set(w, { labels: [], eligible: 0 });
  for (const pool of pools) {
    for (const f of pool.features) {
      if (f.baselineCount < params.baselinePeriods) continue;
      if (f.completeness < config.minCompleteness) continue;
      if (pool.detectedAt.has(f.timestamp)) continue;
      // A stored signal candle is never a null observation — including a
      // STALE stored signal current detection no longer fires on (it is
      // excluded from raw too; counting it here would double-classify it).
      if (pool.storedSignalAt.has(f.timestamp)) continue;
      for (const w of params.evaluationWindowsPeriods) {
        const windowEnd = f.timestamp + w * params.periodSeconds;
        if (nowTs < windowEnd) continue;
        const bucket = out.get(w)!;
        bucket.eligible++;
        bucket.labels.push(evaluateOutcome(f.timestamp, f.volume,
          windowSlice(pool.candles, f.timestamp, windowEnd),
          pool.snaps.filter((s) => s.timestamp > f.timestamp && s.timestamp <= windowEnd),
          w, config, timeframe).label);
      }
    }
  }
  return out;
}

/** Raw vs episode vs null-baseline survival per window, one timeframe.
 * Signal outcomes are recomputed under current rules (not read from stored
 * outcomes), so lift vs null is always a same-rules comparison. */
export function timeframePopulationStats(
  db: DatabaseSync, config: AtlasConfig, timeframe: Timeframe, nowTs: number,
): TimeframePopulationStats {
  const params = timeframeParams(config, timeframe);
  const signals = db.prepare("SELECT * FROM signals WHERE timeframe = ? ORDER BY detected_at ASC, id ASC")
    .all(timeframe) as unknown as SignalRow[];
  const pools = loadSignalPools(db, config, timeframe, nowTs, signals);
  const poolById = new Map(pools.map((p) => [p.poolId, p]));
  // Current = current detection still fires at the stored timestamp.
  // Stale stored signals are excluded from raw/episodes here and from the
  // null baseline in nullBaseline() — both sides, never one.
  const isCurrent = (s: SignalRow): boolean => poolById.get(s.pool_id)?.detectedAt.has(s.detected_at) ?? false;
  const currentSignals = signals.filter(isCurrent);
  const episodes = clusterEpisodes(currentSignals);
  let corruptSignals = 0;
  let staleSignals = 0;
  const recomputed = new Map<string, OutcomeLabel>();
  for (const s of signals) {
    let eventVolume: number;
    try { eventVolume = parseEvidence(s.evidence_json, s.id).feature.volume; }
    catch { corruptSignals++; continue; }
    if (!isCurrent(s)) { staleSignals++; continue; }
    const pool = poolById.get(s.pool_id);
    if (!pool) continue;
    for (const w of params.evaluationWindowsPeriods) {
      const windowEnd = s.detected_at + w * params.periodSeconds;
      if (nowTs < windowEnd) continue;
      recomputed.set(`${s.id}:${w}`, evaluateOutcome(s.detected_at, eventVolume,
        windowSlice(pool.candles, s.detected_at, windowEnd),
        pool.snaps.filter((x) => x.timestamp > s.detected_at && x.timestamp <= windowEnd),
        w, config, timeframe).label);
    }
  }
  const nulls = nullBaseline(pools, config, timeframe, nowTs);
  const windows = params.evaluationWindowsPeriods.map((w) => {
    const rawLabels = signals.map((s) => recomputed.get(`${s.id}:${w}`)).filter((l): l is OutcomeLabel => l !== undefined);
    const episodeLabels: OutcomeLabel[] = [];
    for (const e of episodes) {
      // First member with a recomputed outcome (usually the first signal;
      // fallback keeps the episode counted instead of silently dropping it).
      for (const id of e.signalIds) {
        const l = recomputed.get(`${id}:${w}`);
        if (l !== undefined) { episodeLabels.push(l); break; }
      }
    }
    const raw = patternStats(rawLabels);
    const episodeStats = patternStats(episodeLabels);
    const nb = nulls.get(w) ?? { labels: [], eligible: 0 };
    const nullStats = { ...patternStats(nb.labels), eligibleCandles: nb.eligible };
    const lift = (rate: number | null): number | null =>
      rate !== null && nullStats.survivalRate !== null ? (rate - nullStats.survivalRate) * 100 : null;
    return {
      windowPeriods: w, raw, episodes: episodeStats,
      episodeCount: episodes.length, signalCount: currentSignals.length,
      nullBaseline: nullStats, liftPp: lift(raw.survivalRate), episodeLiftPp: lift(episodeStats.survivalRate),
    };
  });
  const poolsWithCandles = (db.prepare("SELECT COUNT(DISTINCT pool_id) AS n FROM candles WHERE timeframe = ?").get(timeframe) as unknown as { n: number }).n;
  // Coverage freshness: an excavation only covers the final candles it
  // ran over. Fresh requires BOTH the recorded final-candle count and
  // the recorded candle fingerprint (timestamp+OHLCV+ingested_at) to
  // match the current final set — revising an existing candle's volume
  // changes detection inputs without moving the count, and must stale
  // the coverage. A NULL fingerprint (pre-v5 row) or a missing column
  // (pre-v5 DB opened read-only, so openDb could not self-heal it) is
  // stale/unknown, never fresh.
  let excavatedPools = 0;
  let staleExcavationPools = 0;
  try {
    const logCols = db.prepare("PRAGMA table_info(excavation_log)").all() as unknown as { name: string }[];
    const fingerprintExpr = logCols.some((c) => c.name === "candle_fingerprint")
      ? "candle_fingerprint" : "NULL AS candle_fingerprint";
    const logRows = db.prepare(`SELECT pool_id, candle_count, ${fingerprintExpr} FROM excavation_log WHERE timeframe = ?`)
      .all(timeframe) as unknown as { pool_id: number; candle_count: number; candle_fingerprint: string | null }[];
    for (const row of logRows) {
      const finals = finalObservedCandleRows(db, row.pool_id, timeframe, nowTs);
      const fresh = finals.length === row.candle_count
        && row.candle_fingerprint !== null
        && row.candle_fingerprint === excavationCandleFingerprint(row.pool_id, timeframe, finals);
      if (fresh) {
        const hasCandles = db.prepare("SELECT 1 FROM candles WHERE pool_id = ? AND timeframe = ? LIMIT 1").get(row.pool_id, timeframe);
        if (hasCandles) excavatedPools++;
      } else {
        staleExcavationPools++;
      }
    }
  } catch { excavatedPools = 0; staleExcavationPools = 0; }
  return {
    timeframe, signalCount: signals.length, currentSignalCount: currentSignals.length,
    staleSignals, episodeCount: episodes.length,
    episodeGapSeconds: EPISODE_GAP_SECONDS[timeframe], windows, corruptSignals,
    excavationCoverage: { poolsWithCandles, excavatedPools, staleExcavationPools, signalPools: pools.length },
    rules: {
      survivalMinVolumeUsd: config.survivalMinVolumeUsd,
      survivalRelativeVolumePct: config.survivalRelativeVolumePct,
      survivalMinLiquidityUsd: config.survivalMinLiquidityUsd,
      evaluationVersion: config.evaluationVersion,
    },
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
    `${stats.timeframe}: ${stats.currentSignalCount} current signals in ${stats.episodeCount} episodes (same pool, chained gap <= ${gapLabel}; episode outcome = first member with an outcome)${stats.staleSignals ? `; ${stats.staleSignals} stale stored signal(s) excluded from raw, episodes and null (current detection no longer fires — re-excavate to retract)` : ""}`,
    `  rules (recomputed, same for signal + null): mean volume >= $${stats.rules.survivalMinVolumeUsd} AND >= ${stats.rules.survivalRelativeVolumePct}% of event volume, latest observed liquidity >= $${stats.rules.survivalMinLiquidityUsd} where observed (${stats.rules.evaluationVersion}); null = eligible non-signal candles in signal pools only; excavation coverage ${stats.excavationCoverage.excavatedPools}/${stats.excavationCoverage.poolsWithCandles} pools with candles (${stats.excavationCoverage.signalPools} signal pools)${stats.excavationCoverage.staleExcavationPools ? `; ${stats.excavationCoverage.staleExcavationPools} pool(s) with STALE excavation coverage (final candles changed since excavation — not counted as covered)` : ""}${stats.corruptSignals ? `; ${stats.corruptSignals} corrupt-evidence signal(s) excluded` : ""}`,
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
  corruptEvidence: number;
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
  let corruptEvidence = 0;
  for (const s of signals) {
    try {
      const ev = parseEvidence(s.evidence_json, s.id);
      if (typeof ev.feature.vlrAccel === "number") vlrNonNull++;
    } catch { corruptEvidence++; }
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
    corruptEvidence,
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
      "Null-baseline candles overlap each other and signal windows; the null rate is a base-rate comparator, not a clean control group. The comparison is also partly mechanical: an ordinary candle's relative-volume bar is far lower than a spike signal's, so negative lift does not prove the signal is harmful — it shows survival is defined relative to the event.",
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
  lines.push(`VLR-acceleration coverage: ${r.vlrCoverage.nonNull}/${r.vlrCoverage.totalSignals} signals have non-null VLR acceleration (gate actually applied) (${r.vlrCoverage.pct === null ? "n/a" : r.vlrCoverage.pct.toFixed(1) + "%"}) — the rest had no liquidity snapshot at/before the event`);
  lines.push(`Signals without any outcome: day=${r.signalsWithoutOutcomes.day}, hour=${r.signalsWithoutOutcomes.hour} (recent signals whose windows have not elapsed yet are expected here)`);
  lines.push(`Elapsed windows missing an outcome: day=${r.missingElapsedWindows.day}, hour=${r.missingElapsedWindows.hour} (non-zero = run \`atlas evaluate\`, which covers both timeframes)`);
  if (r.corruptEvidence) lines.push(`Corrupt evidence rows: ${r.corruptEvidence} signal(s) excluded from recomputed stats`);
  lines.push("Survival: raw signals vs episodes vs null baseline (both recomputed under current config rules; see per-timeframe rule line):");
  for (const tf of ["day", "hour"] as const) lines.push(...formatPopulationStats(r.population[tf]).map((l) => `  ${l}`));
  lines.push(r.selectionBias);
  lines.push("Known limits:");
  for (const l of r.knownLimits) lines.push(`  - ${l}`);
  return lines.join("\n");
}
