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

export type ControlGroup = "signal" | "ordinary" | "priceMovedSpike";
export type VlrState = "PASS" | "FAIL" | "UNAVAILABLE";

/** Minimum-sample policy (Phase 0): a lift is only headlineable when both
 * sides have at least this many conclusive EPISODES across at least this
 * many pools. Below that it is labelled insufficient, CI withheld. */
export const MIN_CONCLUSIVE_EPISODES = 30;
export const MIN_CLUSTER_POOLS = 10;
export const BOOTSTRAP_REPS = 2000;
export const BOOTSTRAP_SEED = 20261224;

export interface GroupWindowStats {
  /** One observation per episode (first member), same ruler all groups. */
  episodes: PatternStats;
  episodeCount: number;
  /** Eligible observations before episode clustering. */
  observationCount: number;
}

export interface LiftStats {
  /** Signal episode survival minus control episode survival, pp. */
  liftPp: number | null;
  /** Pool-cluster bootstrap 95% CI for the lift (pp); null if insufficient. */
  ci95Pp: { lower: number; upper: number } | null;
  conclusiveSignal: number;
  conclusiveControl: number;
  pools: number;
  sufficient: boolean;
  /** "sufficient" or the exact reason the lift must not be headlined. */
  verdict: string;
}

export interface MatchedLiftStats extends LiftStats {
  matchedPairs: number;
  unmatchedSignals: number;
  /** matchedPairs / signal episodes considered. */
  matchRate: number | null;
}

export interface StratumStats {
  dimension: "vlrState" | "liquidityBand" | "poolAgeBand";
  key: string;
  stats: PatternStats;
}

export interface WalkForwardSplit {
  split: "train" | "validation";
  groups: Record<ControlGroup, PatternStats>;
  liftVsOrdinaryPp: number | null;
  liftVsPriceMovedPp: number | null;
  sufficient: boolean;
}

export interface WindowPopulationStats {
  windowPeriods: number;
  /** Stored outcomes of all signals (clustered; not independent). */
  raw: PatternStats;
  /** One observation per episode (first signal's outcome). */
  episodes: PatternStats;
  episodeCount: number;
  signalCount: number;
  /** Legacy alias: ordinary-control EPISODE stats under the current ruler.
   * eligibleCandles = eligible ordinary observations before clustering. */
  nullBaseline: PatternStats & { eligibleCandles: number };
  /** Raw survival minus null-baseline survival, percentage points. */
  liftPp: number | null;
  /** Episode survival minus null-baseline survival, percentage points. */
  episodeLiftPp: number | null;
  /** Phase 0: all three groups, episode-clustered, same ruler/pools. */
  groups: Record<ControlGroup, GroupWindowStats>;
  liftVsOrdinary: LiftStats;
  liftVsPriceMoved: LiftStats;
  matchedVsOrdinary: MatchedLiftStats;
  matchedVsPriceMoved: MatchedLiftStats;
  walkForward: WalkForwardSplit[];
  strata: StratumStats[];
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
  rules: { survivalMinVolumeUsd: number; survivalRelativeVolumePct: number; survivalMinLiquidityUsd: number; evaluationVersion: string; ruler: string };
  /** Explicit VLR states over current signals (Phase 0). */
  vlrStates: Record<VlrState, number>;
  /** Walk-forward split point (median signal-episode date); null if none. */
  walkForwardCutoff: number | null;
  minSample: { minConclusiveEpisodes: number; minClusterPools: number; bootstrapReps: number; bootstrapSeed: number };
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
  poolId: number; address: string; poolCreatedAt: string | null;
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
    "SELECT DISTINCT p.id, p.pool_address, p.pool_created_at FROM pools p JOIN signals s ON s.pool_id = p.id WHERE s.timeframe = ? ORDER BY p.id",
  ).all(timeframe) as unknown as { id: number; pool_address: string; pool_created_at: string | null }[];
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
    return { poolId: p.id, address: p.pool_address, poolCreatedAt: p.pool_created_at, candles, snaps, detectedAt, storedSignalAt, features };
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
/* ------------------------------------------------------------------ */
/* Phase 0: three-group episode observations, matched controls,        */
/* pool-cluster bootstrap lift CI, walk-forward, stratification.       */
/* ------------------------------------------------------------------ */

interface Observation {
  group: ControlGroup;
  poolId: number;
  timestamp: number;
  vlrState: VlrState;
  liquidityBand: string;
  poolAgeBand: string;
  labels: Map<number, OutcomeLabel>;
  /** Episode members when this observation is an episode representative
   * (first member). Matching may use the member nearest the signal —
   * ordinary episodes span long stretches, so matching only against the
   * first member would destroy match coverage — while group rates still
   * count the episode once. */
  members?: Observation[];
}

export function vlrStateOf(vlrAccel: number | null, vlrMultiplier: number): VlrState {
  if (vlrAccel === null || !Number.isFinite(vlrAccel)) return "UNAVAILABLE";
  return vlrAccel >= vlrMultiplier ? "PASS" : "FAIL";
}

export function liquidityBandOf(liquidityUsd: number | null): string {
  if (liquidityUsd === null || !Number.isFinite(liquidityUsd)) return "unknown";
  if (liquidityUsd < 10000) return "<$10k";
  if (liquidityUsd < 100000) return "$10k-$100k";
  if (liquidityUsd < 1000000) return "$100k-$1m";
  return ">=$1m";
}

export function poolAgeBandOf(poolCreatedAt: string | null, eventTs: number): string {
  const created = poolCreatedAt ? Date.parse(poolCreatedAt) / 1000 : NaN;
  if (!Number.isFinite(created) || created > eventTs) return "unknown";
  const ageDays = (eventTs - created) / 86400;
  if (ageDays < 30) return "<30d";
  if (ageDays < 180) return "30-180d";
  return ">=180d";
}

/** Deterministic PRNG (mulberry32) so bootstrap CIs are reproducible
 * byte-for-byte from the same stored data + seed. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function conclusive(obs: Observation[], w: number): { poolId: number; survived: boolean }[] {
  const out: { poolId: number; survived: boolean }[] = [];
  for (const o of obs) {
    const l = o.labels.get(w);
    if (l === "SURVIVED" || l === "DEAD_END") out.push({ poolId: o.poolId, survived: l === "SURVIVED" });
  }
  return out;
}

function rateOf(rows: { survived: boolean }[]): number | null {
  return rows.length ? rows.filter((r) => r.survived).length / rows.length : null;
}

/** Pool-cluster bootstrap CI for (signal rate - control rate) in pp:
 * resample POOLS with replacement (all episodes of a drawn pool enter
 * together), which respects within-pool correlation that a naive
 * binomial/Wilson interval ignores. Deterministic given the seed. */
export function clusterBootstrapLiftCi(
  signal: { poolId: number; survived: boolean }[],
  control: { poolId: number; survived: boolean }[],
  seed = BOOTSTRAP_SEED,
  reps = BOOTSTRAP_REPS,
): { lower: number; upper: number } | null {
  const pools = [...new Set([...signal, ...control].map((r) => r.poolId))].sort((a, b) => a - b);
  if (pools.length === 0 || signal.length === 0 || control.length === 0) return null;
  const byPool = (rows: { poolId: number; survived: boolean }[]) => {
    const m = new Map<number, { poolId: number; survived: boolean }[]>();
    for (const r of rows) { const a = m.get(r.poolId) ?? []; a.push(r); m.set(r.poolId, a); }
    return m;
  };
  const sigByPool = byPool(signal);
  const ctlByPool = byPool(control);
  const rand = mulberry32(seed);
  const lifts: number[] = [];
  for (let rep = 0; rep < reps; rep++) {
    const sig: { survived: boolean }[] = [];
    const ctl: { survived: boolean }[] = [];
    for (let i = 0; i < pools.length; i++) {
      const p = pools[Math.floor(rand() * pools.length)];
      sig.push(...(sigByPool.get(p) ?? []));
      ctl.push(...(ctlByPool.get(p) ?? []));
    }
    const rs = rateOf(sig);
    const rc = rateOf(ctl);
    if (rs !== null && rc !== null) lifts.push((rs - rc) * 100);
  }
  if (lifts.length < reps / 2) return null;
  lifts.sort((a, b) => a - b);
  return {
    lower: lifts[Math.floor(0.025 * lifts.length)],
    upper: lifts[Math.min(lifts.length - 1, Math.floor(0.975 * lifts.length))],
  };
}

function liftStats(signalObs: Observation[], controlObs: Observation[], w: number): LiftStats {
  const sig = conclusive(signalObs, w);
  const ctl = conclusive(controlObs, w);
  const pools = new Set([...sig, ...ctl].map((r) => r.poolId)).size;
  const rs = rateOf(sig);
  const rc = rateOf(ctl);
  const sufficient = sig.length >= MIN_CONCLUSIVE_EPISODES
    && ctl.length >= MIN_CONCLUSIVE_EPISODES && pools >= MIN_CLUSTER_POOLS;
  return {
    liftPp: rs !== null && rc !== null ? (rs - rc) * 100 : null,
    ci95Pp: sufficient ? clusterBootstrapLiftCi(sig, ctl) : null,
    conclusiveSignal: sig.length,
    conclusiveControl: ctl.length,
    pools,
    sufficient,
    verdict: sufficient
      ? "sufficient"
      : `INSUFFICIENT SAMPLE (conclusive episodes signal=${sig.length}, control=${ctl.length}, pools=${pools}; need >=${MIN_CONCLUSIVE_EPISODES}/${MIN_CONCLUSIVE_EPISODES}/${MIN_CLUSTER_POOLS}) — do not headline this lift`,
  };
}

interface MatchedPair { signal: Observation; control: Observation }

/** Match each signal episode to one control episode: same pool, within
 * 30 days (regime/time-proximity proxy available in stored data), same
 * liquidity band and pool-age band where both are known. Nearest in time,
 * deterministic tie-break, without replacement. Unmatched signals are
 * reported, never silently dropped from the coverage count. */
export function matchControls(
  signalObs: Observation[], controlObs: Observation[], minSeparationSeconds = 0,
): { pairs: MatchedPair[]; unmatched: number } {
  // Candidate options: every member of each control episode, tagged with
  // its episode so an episode can be matched at most once.
  const byPool = new Map<number, { episode: Observation; member: Observation }[]>();
  for (const episode of controlObs) {
    for (const member of episode.members ?? [episode]) {
      const a = byPool.get(member.poolId) ?? [];
      a.push({ episode, member });
      byPool.set(member.poolId, a);
    }
  }
  for (const a of byPool.values()) a.sort((x, y) => x.member.timestamp - y.member.timestamp);
  const used = new Set<Observation>();
  const pairs: MatchedPair[] = [];
  let unmatched = 0;
  const ordered = [...signalObs].sort((a, b) => a.timestamp - b.timestamp || a.poolId - b.poolId);
  for (const s of ordered) {
    let best: { episode: Observation; member: Observation } | null = null;
    let bestDist = Infinity;
    for (const cand of byPool.get(s.poolId) ?? []) {
      if (used.has(cand.episode)) continue;
      const c = cand.member;
      const dist = Math.abs(c.timestamp - s.timestamp);
      if (dist > 30 * 86400) continue;
      // No outcome-window overlap with the signal event: a control just
      // before the spike would "survive" on the spike itself.
      if (dist <= minSeparationSeconds) continue;
      if (s.liquidityBand !== "unknown" && c.liquidityBand !== "unknown" && s.liquidityBand !== c.liquidityBand) continue;
      if (s.poolAgeBand !== "unknown" && c.poolAgeBand !== "unknown" && s.poolAgeBand !== c.poolAgeBand) continue;
      if (dist < bestDist || (dist === bestDist && best !== null && c.timestamp < best.member.timestamp)) {
        best = cand; bestDist = dist;
      }
    }
    if (best) { used.add(best.episode); pairs.push({ signal: s, control: best.member }); }
    else unmatched++;
  }
  return { pairs, unmatched };
}

function matchedLiftStats(pairs: MatchedPair[], unmatched: number, signalEpisodes: number, w: number): MatchedLiftStats {
  const both = pairs.filter((p) => {
    const a = p.signal.labels.get(w);
    const b = p.control.labels.get(w);
    return (a === "SURVIVED" || a === "DEAD_END") && (b === "SURVIVED" || b === "DEAD_END");
  });
  const sig = both.map((p) => ({ poolId: p.signal.poolId, survived: p.signal.labels.get(w) === "SURVIVED" }));
  const ctl = both.map((p) => ({ poolId: p.control.poolId, survived: p.control.labels.get(w) === "SURVIVED" }));
  const pools = new Set(sig.map((r) => r.poolId)).size;
  const rs = rateOf(sig);
  const rc = rateOf(ctl);
  const sufficient = both.length >= MIN_CONCLUSIVE_EPISODES && pools >= MIN_CLUSTER_POOLS;
  return {
    liftPp: rs !== null && rc !== null ? (rs - rc) * 100 : null,
    ci95Pp: sufficient ? clusterBootstrapLiftCi(sig, ctl) : null,
    conclusiveSignal: sig.length,
    conclusiveControl: ctl.length,
    pools,
    sufficient,
    verdict: sufficient
      ? "sufficient"
      : `INSUFFICIENT MATCHED SAMPLE (conclusive pairs=${both.length}, pools=${pools}; need >=${MIN_CONCLUSIVE_EPISODES}/${MIN_CLUSTER_POOLS}) — do not headline this lift`,
    matchedPairs: pairs.length,
    unmatchedSignals: unmatched,
    matchRate: signalEpisodes > 0 ? pairs.length / signalEpisodes : null,
  };
}

/** Episode-cluster observations of one group (same pool, chained gap,
 * first member is the observation) — identical rule for all groups. */
function clusterObservations(obs: Observation[], timeframe: Timeframe): Observation[] {
  const sorted = [...obs].sort((a, b) => a.poolId - b.poolId || a.timestamp - b.timestamp);
  const out: Observation[] = [];
  let open: Observation | null = null;
  let openEnd = -Infinity;
  for (const o of sorted) {
    if (open !== null && o.poolId === open.poolId && o.timestamp - openEnd <= EPISODE_GAP_SECONDS[timeframe]) {
      openEnd = o.timestamp;
      open.members?.push(o);
    } else {
      open = { ...o, members: [o] };
      out.push(open);
      openEnd = o.timestamp;
    }
  }
  return out;
}

/**
 * Build the three Phase 0 groups from signal pools. Eligibility is the
 * detection history gate for every group (baseline count + calendar
 * completeness); classification differs only in the spike/price tests:
 * - signal: current detection fires (stored + still fires);
 * - priceMovedSpike: accel >= threshold AND |price| >= cap, VLR not FAIL
 *   (same VLR treatment as signals) — isolates whether price-stillness
 *   adds anything beyond the volume spike itself;
 * - ordinary: eligible candle that is neither (non-signal, non-spike).
 * Stored/stale signal candles never enter a control group. Every label
 * uses the atlas-eval/2.0.0 pre-event-baseline ruler.
 */
function buildObservations(
  pools: PoolData[], config: AtlasConfig, timeframe: Timeframe, nowTs: number,
): Record<ControlGroup, Observation[]> {
  const params = timeframeParams(config, timeframe);
  const groups: Record<ControlGroup, Observation[]> = { signal: [], ordinary: [], priceMovedSpike: [] };
  for (const pool of pools) {
    const liqSnaps = pool.snaps.filter((s) => s.liquidity_usd !== null && Number.isFinite(s.liquidity_usd));
    let snapIdx = -1;
    for (const f of pool.features) {
      while (snapIdx + 1 < liqSnaps.length && liqSnaps[snapIdx + 1].timestamp <= f.timestamp) snapIdx++;
      if (f.baselineCount < params.baselinePeriods) continue;
      if (f.completeness < config.minCompleteness) continue;
      if (f.volumeAccel === null || f.priceChangePct === null || f.volumeBaseline === null) continue;
      const vlrState = vlrStateOf(f.vlrAccel, config.vlrMultiplier);
      let group: ControlGroup;
      if (pool.detectedAt.has(f.timestamp) && pool.storedSignalAt.has(f.timestamp)) {
        group = "signal";
      } else if (pool.storedSignalAt.has(f.timestamp) || pool.detectedAt.has(f.timestamp)) {
        continue; // stale stored / unstored would-be signal: no group
      } else if (f.volumeAccel >= config.volumeAccelMultiplier
        && Math.abs(f.priceChangePct) >= config.priceChangeCapPct && vlrState !== "FAIL") {
        group = "priceMovedSpike";
      } else if (f.volumeAccel >= config.volumeAccelMultiplier && Math.abs(f.priceChangePct) < config.priceChangeCapPct) {
        continue; // spike+still but VLR FAIL blocked it: neither signal nor ordinary
      } else {
        group = "ordinary";
      }
      const labels = new Map<number, OutcomeLabel>();
      for (const w of params.evaluationWindowsPeriods) {
        const windowEnd = f.timestamp + w * params.periodSeconds;
        if (nowTs < windowEnd) continue;
        labels.set(w, evaluateOutcome(f.timestamp, f.volume,
          windowSlice(pool.candles, f.timestamp, windowEnd),
          pool.snaps.filter((s) => s.timestamp > f.timestamp && s.timestamp <= windowEnd),
          w, config, timeframe, { baselineVolumeUsd: f.volumeBaseline }).label);
      }
      groups[group].push({
        group,
        poolId: pool.poolId,
        timestamp: f.timestamp,
        vlrState,
        liquidityBand: liquidityBandOf(snapIdx >= 0 ? liqSnaps[snapIdx].liquidity_usd : null),
        poolAgeBand: poolAgeBandOf(pool.poolCreatedAt, f.timestamp),
        labels,
      });
    }
  }
  return groups;
}

/** Raw vs episode vs controls survival per window, one timeframe.
 * Signal outcomes are recomputed under current rules (not read from stored
 * outcomes), so every comparison is same-ruler. */
export function timeframePopulationStats(
  db: DatabaseSync, config: AtlasConfig, timeframe: Timeframe, nowTs: number,
): TimeframePopulationStats {
  const params = timeframeParams(config, timeframe);
  const signals = db.prepare("SELECT * FROM signals WHERE timeframe = ? ORDER BY detected_at ASC, id ASC")
    .all(timeframe) as unknown as SignalRow[];
  const pools = loadSignalPools(db, config, timeframe, nowTs, signals);
  const poolById = new Map(pools.map((p) => [p.poolId, p]));
  const isCurrent = (s: SignalRow): boolean => poolById.get(s.pool_id)?.detectedAt.has(s.detected_at) ?? false;
  const currentSignals = signals.filter(isCurrent);
  const episodes = clusterEpisodes(currentSignals);
  let corruptSignals = 0;
  let staleSignals = 0;
  const recomputed = new Map<string, OutcomeLabel>();
  for (const s of signals) {
    let ev: ReturnType<typeof parseEvidence>;
    try { ev = parseEvidence(s.evidence_json, s.id); }
    catch { corruptSignals++; continue; }
    if (!isCurrent(s)) { staleSignals++; continue; }
    const pool = poolById.get(s.pool_id);
    if (!pool) continue;
    for (const w of params.evaluationWindowsPeriods) {
      const windowEnd = s.detected_at + w * params.periodSeconds;
      if (nowTs < windowEnd) continue;
      recomputed.set(`${s.id}:${w}`, evaluateOutcome(s.detected_at, ev.feature.volume,
        windowSlice(pool.candles, s.detected_at, windowEnd),
        pool.snaps.filter((x) => x.timestamp > s.detected_at && x.timestamp <= windowEnd),
        w, config, timeframe, { baselineVolumeUsd: ev.feature.volumeBaseline }).label);
    }
  }
  const observations = buildObservations(pools, config, timeframe, nowTs);
  const episodeObs: Record<ControlGroup, Observation[]> = {
    signal: clusterObservations(observations.signal, timeframe),
    ordinary: clusterObservations(observations.ordinary, timeframe),
    priceMovedSpike: clusterObservations(observations.priceMovedSpike, timeframe),
  };
  const minSeparation = Math.max(...params.evaluationWindowsPeriods) * params.periodSeconds;
  const matchedOrdinary = matchControls(episodeObs.signal, episodeObs.ordinary, minSeparation);
  const matchedPriceMoved = matchControls(episodeObs.signal, episodeObs.priceMovedSpike, minSeparation);
  // Walk-forward: split signal episodes at their median detected date;
  // controls split at the same cutoff. No look-ahead in the split itself.
  const sigTimes = episodeObs.signal.map((o) => o.timestamp).sort((a, b) => a - b);
  const walkForwardCutoff = sigTimes.length ? sigTimes[Math.floor(sigTimes.length / 2)] : null;
  const vlrStates: Record<VlrState, number> = { PASS: 0, FAIL: 0, UNAVAILABLE: 0 };
  for (const o of observations.signal) vlrStates[o.vlrState]++;
  const groupStats = (g: ControlGroup, w: number): GroupWindowStats => ({
    episodes: patternStats(episodeObs[g].map((o) => o.labels.get(w)).filter((l): l is OutcomeLabel => l !== undefined)),
    episodeCount: episodeObs[g].length,
    observationCount: observations[g].length,
  });
  const windows = params.evaluationWindowsPeriods.map((w) => {
    const rawLabels = signals.map((s) => recomputed.get(`${s.id}:${w}`)).filter((l): l is OutcomeLabel => l !== undefined);
    const episodeLabels: OutcomeLabel[] = [];
    for (const e of episodes) {
      for (const id of e.signalIds) {
        const l = recomputed.get(`${id}:${w}`);
        if (l !== undefined) { episodeLabels.push(l); break; }
      }
    }
    const raw = patternStats(rawLabels);
    const episodeStats = patternStats(episodeLabels);
    const groups: Record<ControlGroup, GroupWindowStats> = {
      signal: groupStats("signal", w),
      ordinary: groupStats("ordinary", w),
      priceMovedSpike: groupStats("priceMovedSpike", w),
    };
    const nullStats = { ...groups.ordinary.episodes, eligibleCandles: observations.ordinary.filter((o) => o.labels.has(w)).length };
    const lift = (rate: number | null): number | null =>
      rate !== null && nullStats.survivalRate !== null ? (rate - nullStats.survivalRate) * 100 : null;
    const walkForward: WalkForwardSplit[] = (["train", "validation"] as const).map((split) => {
      const inSplit = (o: Observation) => walkForwardCutoff !== null
        && (split === "train" ? o.timestamp <= walkForwardCutoff : o.timestamp > walkForwardCutoff);
      const splitGroups = Object.fromEntries((Object.keys(episodeObs) as ControlGroup[]).map((g) => [
        g, patternStats(episodeObs[g].filter(inSplit).map((o) => o.labels.get(w)).filter((l): l is OutcomeLabel => l !== undefined)),
      ])) as Record<ControlGroup, PatternStats>;
      const liftVs = (g: ControlGroup): number | null =>
        splitGroups.signal.survivalRate !== null && splitGroups[g].survivalRate !== null
          ? (splitGroups.signal.survivalRate - splitGroups[g].survivalRate) * 100 : null;
      return {
        split,
        groups: splitGroups,
        liftVsOrdinaryPp: liftVs("ordinary"),
        liftVsPriceMovedPp: liftVs("priceMovedSpike"),
        sufficient: splitGroups.signal.conclusive >= MIN_CONCLUSIVE_EPISODES
          && splitGroups.ordinary.conclusive >= MIN_CONCLUSIVE_EPISODES
          && splitGroups.priceMovedSpike.conclusive >= MIN_CONCLUSIVE_EPISODES,
      };
    });
    const strata: StratumStats[] = [];
    for (const dimension of ["vlrState", "liquidityBand", "poolAgeBand"] as const) {
      const keys = [...new Set(episodeObs.signal.map((o) => o[dimension]))].sort();
      for (const key of keys) {
        strata.push({
          dimension, key,
          stats: patternStats(episodeObs.signal.filter((o) => o[dimension] === key)
            .map((o) => o.labels.get(w)).filter((l): l is OutcomeLabel => l !== undefined)),
        });
      }
    }
    return {
      windowPeriods: w, raw, episodes: episodeStats,
      episodeCount: episodes.length, signalCount: currentSignals.length,
      nullBaseline: nullStats, liftPp: lift(raw.survivalRate), episodeLiftPp: lift(episodeStats.survivalRate),
      groups,
      liftVsOrdinary: liftStats(episodeObs.signal, episodeObs.ordinary, w),
      liftVsPriceMoved: liftStats(episodeObs.signal, episodeObs.priceMovedSpike, w),
      matchedVsOrdinary: matchedLiftStats(matchedOrdinary.pairs, matchedOrdinary.unmatched, episodeObs.signal.length, w),
      matchedVsPriceMoved: matchedLiftStats(matchedPriceMoved.pairs, matchedPriceMoved.unmatched, episodeObs.signal.length, w),
      walkForward,
      strata,
    };
  });
  const poolsWithCandles = (db.prepare("SELECT COUNT(DISTINCT pool_id) AS n FROM candles WHERE timeframe = ?").get(timeframe) as unknown as { n: number }).n;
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
      ruler: "post-event mean volume >= pre-event baseline mean AND >= survival floor; latest observed liquidity >= minimum where observed",
    },
    vlrStates,
    walkForwardCutoff,
    minSample: {
      minConclusiveEpisodes: MIN_CONCLUSIVE_EPISODES,
      minClusterPools: MIN_CLUSTER_POOLS,
      bootstrapReps: BOOTSTRAP_REPS,
      bootstrapSeed: BOOTSTRAP_SEED,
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

const liftCiStr = (l: LiftStats): string =>
  `${liftStr(l.liftPp)}${l.ci95Pp ? ` [${liftStr(l.ci95Pp.lower)} to ${liftStr(l.ci95Pp.upper)}]` : ""}${l.sufficient ? "" : ` (${l.verdict})`}`;

/** Human lines for one timeframe's Phase 0 population statistics. */
export function formatPopulationStats(stats: TimeframePopulationStats): string[] {
  const gapLabel = stats.timeframe === "day" ? "7d" : "24h";
  const lines = [
    `${stats.timeframe}: ${stats.currentSignalCount} current signals in ${stats.episodeCount} episodes (same pool, chained gap <= ${gapLabel}; episode outcome = first member with an outcome); VLR states PASS=${stats.vlrStates.PASS} FAIL=${stats.vlrStates.FAIL} UNAVAILABLE=${stats.vlrStates.UNAVAILABLE}${stats.staleSignals ? `; ${stats.staleSignals} stale stored signal(s) excluded from all groups (current detection no longer fires — re-excavate to retract)` : ""}`,
    `  rules (recomputed, identical for signal + ordinary + price-moved-spike controls): ${stats.rules.ruler} (floor $${stats.rules.survivalMinVolumeUsd}, liquidity $${stats.rules.survivalMinLiquidityUsd}, ${stats.rules.evaluationVersion}); controls are eligible candles in signal pools only, episode-clustered like signals; lift CI = pool-cluster bootstrap (${stats.minSample.bootstrapReps} reps, seed ${stats.minSample.bootstrapSeed}); excavation coverage ${stats.excavationCoverage.excavatedPools}/${stats.excavationCoverage.poolsWithCandles} pools with candles (${stats.excavationCoverage.signalPools} signal pools)${stats.excavationCoverage.staleExcavationPools ? `; ${stats.excavationCoverage.staleExcavationPools} pool(s) with STALE excavation coverage (final candles changed since excavation — not counted as covered)` : ""}${stats.corruptSignals ? `; ${stats.corruptSignals} corrupt-evidence signal(s) excluded` : ""}`,
  ];
  for (const w of stats.windows) {
    const g = w.groups;
    lines.push(
      `  ${windowLabel(stats.timeframe, w.windowPeriods)} episodes: signal ${pct(g.signal.episodes.survivalRate)} (n=${g.signal.episodes.conclusive}/${g.signal.episodeCount} eps) · ordinary ${pct(g.ordinary.episodes.survivalRate)} (n=${g.ordinary.episodes.conclusive}/${g.ordinary.episodeCount} eps, ${g.ordinary.observationCount} eligible candles) · price-moved spike ${pct(g.priceMovedSpike.episodes.survivalRate)} (n=${g.priceMovedSpike.episodes.conclusive}/${g.priceMovedSpike.episodeCount} eps)` +
      ` · lift vs ordinary ${liftCiStr(w.liftVsOrdinary)} · lift vs price-moved ${liftCiStr(w.liftVsPriceMoved)}`,
    );
    lines.push(
      `    matched (same pool, <=30d, same liquidity/age band where known): vs ordinary ${liftCiStr(w.matchedVsOrdinary)} (pairs=${w.matchedVsOrdinary.matchedPairs}, unmatched=${w.matchedVsOrdinary.unmatchedSignals}, match rate ${pct(w.matchedVsOrdinary.matchRate)})` +
      ` · vs price-moved ${liftCiStr(w.matchedVsPriceMoved)} (pairs=${w.matchedVsPriceMoved.matchedPairs}, unmatched=${w.matchedVsPriceMoved.unmatchedSignals}, match rate ${pct(w.matchedVsPriceMoved.matchRate)})`,
    );
    const wf = w.walkForward.map((s) =>
      `${s.split} signal ${pct(s.groups.signal.survivalRate)} (n=${s.groups.signal.conclusive}) lift vs ordinary ${liftStr(s.liftVsOrdinaryPp)}, vs price-moved ${liftStr(s.liftVsPriceMovedPp)}${s.sufficient ? "" : " (INSUFFICIENT SAMPLE)"}`,
    ).join(" · ");
    lines.push(`    walk-forward (cutoff ${stats.walkForwardCutoff ? new Date(stats.walkForwardCutoff * 1000).toISOString().slice(0, 10) : "n/a"}): ${wf}`);
    const strata = w.strata.map((s) => `${s.dimension}=${s.key} ${pct(s.stats.survivalRate)} (n=${s.stats.conclusive})`).join(" · ");
    if (strata) lines.push(`    signal strata: ${strata}`);
  }
  return lines;
}

export interface HonestyReport {
  counts: Record<string, number>;
  byTimeframe: ReturnType<typeof dbStatsByTimeframe>;
  vlrCoverage: { nonNull: number; totalSignals: number; pct: number | null; states: Record<VlrState, number> };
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
  const vlrStates: Record<VlrState, number> = { PASS: 0, FAIL: 0, UNAVAILABLE: 0 };
  for (const s of signals) {
    try {
      const ev = parseEvidence(s.evidence_json, s.id);
      if (typeof ev.feature.vlrAccel === "number") vlrNonNull++;
      vlrStates[vlrStateOf(ev.feature.vlrAccel, config.vlrMultiplier)]++;
    } catch { corruptEvidence++; }
  }
  const outcomeKeys = new Set(
    (db.prepare("SELECT signal_id, window_periods FROM outcomes WHERE evaluation_version = ?").all(config.evaluationVersion) as unknown as { signal_id: number; window_periods: number }[])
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
      states: vlrStates,
    },
    signalsWithoutOutcomes: without,
    missingElapsedWindows: missingElapsed,
    population: populationStats(db, config, nowTs),
    rawRetention: { maxRawResponses: MAX_RAW_RESPONSES, maxRawFiles: MAX_RAW_FILES },
    selectionBias: SELECTION_BIAS_NOTE,
    knownLimits: [
      "No historical liquidity: OHLCV backfill carries no reserve history, so VLR is null unless a snapshot existed at/before the event — never estimated.",
      "Raw signals cluster in episodes and are not independent; all Phase 0 groups are episode-clustered and lift CIs are pool-cluster bootstraps, but episodes from one pool/regime still correlate.",
      "atlas-eval/2.0.0 ruler: post-event mean vs PRE-EVENT baseline (same yardstick for signal/ordinary/price-moved). Legacy-ruler outcomes (<=1.4.0, % of event volume) are kept versioned in the DB and are not comparable to 2.0.0 rates.",
      "Matched controls match same pool + <=30d + liquidity/age band where known; unmatched signals are excluded from matched lift and reported via match rate. Regime is proxied by time proximity only — no market-regime series exists in stored data yet.",
      `Minimum-sample policy: lifts with <${MIN_CONCLUSIVE_EPISODES} conclusive episodes per side or <${MIN_CLUSTER_POOLS} pools are labelled INSUFFICIENT and must not be headlined.`,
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
  lines.push(`VLR-acceleration coverage: ${r.vlrCoverage.nonNull}/${r.vlrCoverage.totalSignals} signals have non-null VLR acceleration (${r.vlrCoverage.pct === null ? "n/a" : r.vlrCoverage.pct.toFixed(1) + "%"}); VLR states PASS=${r.vlrCoverage.states.PASS} FAIL=${r.vlrCoverage.states.FAIL} UNAVAILABLE=${r.vlrCoverage.states.UNAVAILABLE} — UNAVAILABLE means no liquidity snapshot at/before the event, gate skipped, not passed`);
  lines.push(`Signals without any outcome: day=${r.signalsWithoutOutcomes.day}, hour=${r.signalsWithoutOutcomes.hour} (recent signals whose windows have not elapsed yet are expected here)`);
  lines.push(`Elapsed windows missing an outcome: day=${r.missingElapsedWindows.day}, hour=${r.missingElapsedWindows.hour} (non-zero = run \`atlas evaluate\`, which covers both timeframes)`);
  if (r.corruptEvidence) lines.push(`Corrupt evidence rows: ${r.corruptEvidence} signal(s) excluded from recomputed stats`);
  lines.push("Survival (Phase 0): episode-clustered signal vs ordinary and price-moved-spike controls, matched lift + pool-cluster bootstrap CI, walk-forward, strata (recomputed under current evaluation version; see per-timeframe rule line):");
  for (const tf of ["day", "hour"] as const) lines.push(...formatPopulationStats(r.population[tf]).map((l) => `  ${l}`));
  lines.push(r.selectionBias);
  lines.push("Known limits:");
  for (const l of r.knownLimits) lines.push(`  - ${l}`);
  return lines.join("\n");
}
