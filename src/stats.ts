import type { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { rulerForEvaluationVersion, timeframeParams, type AtlasConfig } from "./config.js";
import {
  dbStats, dbStatsByTimeframe, excavationCandleFingerprint, finalObservedCandleRows,
  parseEvidence, type CandleRow, type SignalRow, type SnapshotRow, type ProspectiveEnrollmentRow, type ProspectiveOutcomeFreezeRow,
} from "./db.js";
import {
  detectSignals, evaluateOutcome, isFinalObserved, patternStats, SPIKE_DETECTOR_NOTE,
  type OutcomeLabel, type PatternStats,
} from "./engine.js";
import { computeFeatures, SNAPSHOT_MAX_AGE_SECONDS } from "./features.js";
import { MAX_RAW_FILES, MAX_RAW_RESPONSES } from "./gecko.js";
import { windowLabel, type Timeframe } from "./timeframe.js";

/**
 * Population statistics (v1.8.0 statistical-validity round).
 *
 * What changed vs Phase 0 (v1.7.0), per the b4d68f2 re-audit:
 * - H-1: ordinary controls no longer chain into one episode per pool.
 *   Every group is sampled NON-OVERLAPPING per pool with separation
 *   >= the evaluation window (deterministic greedy from the earliest
 *   eligible observation), so control episodes spread over calendar
 *   time / pool age like signal episodes. Alternative-separation and
 *   phase-shift sensitivities are reported alongside.
 * - H-2: the baseline ruler mechanically favours spike-selected groups
 *   vs ordinary candles (stationary-null oracle: +22.4pp raw lift under
 *   pure noise). The HEADLINE comparator is therefore price-moved
 *   spikes everywhere; ordinary lift is demoted, labelled non-headline
 *   with the quantified mechanical-bias warning. Matched-vs-ordinary
 *   is ALSO non-headline sensitivity only (v1.9.0, v1.8 re-audit H-1):
 *   accel support is disjoint by definition (signal >=3x, ordinary
 *   <3x), so matching cannot remove persistence-driven post volume —
 *   under AR(0.7) log-volume nulls it manufactures +11.7/+12.5pp with
 *   CIs excluding 0. It is NOT selection-adjusted and live matched
 *   numbers are uninterpretable as lift evidence.
 * - H-3: matched controls are an optimal (min-cost max-cardinality)
 *   bipartite match on the ruler-driving covariates with exact
 *   liquidity/age strata (unknown matches only unknown), calipers,
 *   pre/post balance (SMD) and common-support/discard reporting.
 *   Liquidity snapshots older than SNAPSHOT_MAX_AGE_SECONDS are stale:
 *   band = unknown, VLR unavailable.
 * - A-4..A-13: symmetric estimand (onset outcome, same separation rule
 *   all groups), same-pool matched controls separated by more than
 *   baseline+window, time-block CI sensitivity next to pool-cluster CI,
 *   per-side pool gates + degenerate-CI handling + validated bootstrap
 *   reps, frozen-cutoff temporal holdout with purge/embargo, single
 *   recomputed baseline vintage, VLR-FAIL spikes excluded from every
 *   control group, controls from all pools with candles (not only
 *   signal pools), insufficient lifts never printed numerically,
 *   strata carry Wilson CI + min-n gate.
 *
 * UNUSUAL_TURNOVER is described as a volume-spike detector
 * (SPIKE_DETECTOR_NOTE): price-stillness is unproven.
 */

export const SELECTION_BIAS_NOTE =
  "Selection bias: pools enter this database from GeckoTerminal trending/new lists, so every survival rate here is CONDITIONAL survival among pools that were visible enough to be discovered — pools that died before ever trending are never observed. Do not read these rates as survival among all Solana pools.";

export const MECHANICAL_BIAS_NOTE =
  "NON-HEADLINE (mechanical bias): the pre-event-baseline ruler mechanically favours spike-selected groups vs ordinary candles — selecting event/baseline >= 3 selects depressed baselines, so post volume only has to exceed a selected-low baseline. Stationary-null oracle (iid lognormal volumes, no post effect, 7d): raw signal-vs-ordinary lift +22.4pp under pure noise, while signal vs price-moved spikes was ~zero. Matched-vs-ordinary is likewise NON-HEADLINE sensitivity, NOT selection-adjusted: accel support is disjoint by definition (signal >=3x, ordinary <3x), and under autocorrelated AR(0.7) log-volume nulls (the realistic case) matched-vs-ordinary manufactures +11.7pp (7d) / +12.5pp (14d) with CIs excluding 0, and +6.8/+8.6pp under a common AR shock, while headline vs price-moved stays ~zero in every null variant. Live matched-vs-ordinary numbers are therefore uninterpretable as lift evidence; only lift vs price-moved spikes is headlineable.";

export { SPIKE_DETECTOR_NOTE };

/**
 * Episode gap for CHAINING sparse spike events (signal / price-moved /
 * prospective spikes): two events from the same pool + timeframe belong
 * to one episode when chained within this gap. Ordinary candles are
 * dense, so chaining them collapses a pool's whole history into one
 * episode (audit H-1) — ordinary controls are instead sampled
 * non-overlapping (sampleNonOverlapping). After chaining, spike
 * episodes are thinned to the same >= window separation as ordinary
 * samples, so every group's estimand is: onset outcome of
 * non-overlapping episodes separated by at least the evaluation window.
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

/** Minimum-sample policy: a lift is headlineable only when BOTH sides
 * have at least this many conclusive episodes across at least this many
 * pools PER SIDE (audit A-8: union-pool counting let 30 episodes from
 * one pool pass). Below that: INSUFFICIENT, lift not printed numerically. */
export const MIN_CONCLUSIVE_EPISODES = 30;
export const MIN_CLUSTER_POOLS = 10;
export const BOOTSTRAP_REPS = 2000;
export const BOOTSTRAP_SEED = 20261224;

/** Temporal-holdout cutoff, FROZEN 2026-12-24 (audit A-9): it never
 * moves with future data (the old full-sample median split did). Train
 * episodes must END their outcome window by the cutoff (purge);
 * validation episodes start at least one evaluation window after it
 * (embargo). No parameters are trained — detection thresholds are the
 * frozen config — so this is a temporal holdout of a frozen rule, not
 * walk-forward training. Note honestly: at freeze time part of the
 * validation period was already observed, so it is not pristine; the
 * prospective candidate tracker below is the pristine leg. */
export const HOLDOUT_CUTOFF_TS = Math.floor(Date.UTC(2026, 11, 1) / 1000);
export const HOLDOUT_FROZEN_AT = "2026-12-24";

/**
 * Prospective candidate definition, FROZEN 2026-12-24 (user decision):
 * daily spike (volume acceleration >= 3x the 14-candle baseline,
 * completeness >= 0.8, VLR not FAIL) whose close is ABOVE its baseline
 * mean close, vs plain daily spikes (same spike gates, close at/below
 * baseline mean close). Only episodes detected on/after 2026-12-25 UTC
 * count — nothing already observed can enter. Same validation bar as
 * every lift (>= 30 conclusive episodes/side, >= 10 pools/side,
 * pool-cluster CI); never headlined before the bar is met. The
 * definition (ALL membership/label parameters) is frozen in code, not
 * read from mutable config, and hashed into every enrollment row
 * (rule_hash + params_json), so a config change cannot redefine it.
 */
export const PROSPECTIVE_CANDIDATE = {
  frozenAt: "2026-12-24",
  startTs: Math.floor(Date.UTC(2026, 11, 25) / 1000),
  timeframe: "day" as Timeframe,
  baselinePeriods: 14,
  volumeAccelMultiplier: 3,
  minCompleteness: 0.8,
  windowsPeriods: [7, 14],
  primaryWindowPeriods: 14,
  vlrMultiplier: 3,
  survivalMinVolumeUsd: 500,
  survivalMinLiquidityUsd: 1000,
  evaluationVersion: "atlas-eval/2.0.0",
  snapshotMaxAgeSeconds: 7 * 86400,
  episodeSeparationSeconds: 14 * 86400,
  provenanceEpsilonSeconds: 86400,
  enrollmentDeadlineSeconds: 2 * 86400,
  outcomeProvenanceBoundSeconds: 7 * 86400,
  definition:
    "Daily spike (volume acceleration >= 3x nearest-14-valid-prior-candle baseline, completeness >= 0.8, VLR not FAIL) with close above baseline mean close, vs plain daily spikes (same gates, close at/below baseline mean close). Only episodes detected on/after 2026-12-25 UTC. Non-overlapping episodes across BOTH arms, separation >= 14d (primary window). Membership fixed by hash-chained enrollment registry row created by event+2d (event candle final at event+1d; enrollment deadline tightened v1.10.0 so membership cannot be fixed after peeking at the 7d outcome), with pool first-seen and baseline/event inputs provenanced <= event+1d; backfill/discovery-after-outcome excluded, VLR-FAIL attempts recorded excluded, input/chain mismatch flagged/excluded, outcome labels frozen with bounded-provenance input fingerprints (inputs ingested <= window-end+7d). Bar: >=30 conclusive episodes/side and >=10 pools/side with non-degenerate pool-cluster AND time-block CIs; INSUFFICIENT (no numeric lift/rates, never headline) until then. Unkeyed hash chain detects edits/deletions unless the whole chain is recomputed — export/compare chain heads as external anchor.",
} as const;

export interface GroupWindowStats {
  episodes: PatternStats;
  episodeCount: number;
  observationCount: number;
  /** Pools represented among conclusive episodes. */
  conclusivePools: number;
}

export interface LiftStats {
  /** Signal minus control survival, pp. Null when insufficient —
   * insufficient lifts are never printed numerically (A-13). */
  liftPp: number | null;
  ci95Pp: { lower: number; upper: number } | null;
  /** Time-block cluster bootstrap CI (A-7 sensitivity to cross-pool
   * calendar/regime dependence). "Excludes 0" is conclusive only when
   * pool-cluster and time-block CIs agree. */
  ci95TimeBlockPp: { lower: number; upper: number } | null;
  timeBlockSeconds: number;
  bothCisExcludeZero: boolean;
  conclusiveSignal: number;
  conclusiveControl: number;
  /** Union pools (legacy field); gates use per-side counts below. */
  pools: number;
  signalPools: number;
  controlPools: number;
  sufficient: boolean;
  degenerateCi: boolean;
  headline: boolean;
  verdict: string;
}

export interface BalanceRow {
  covariate: string;
  signalMeanPre: number | null;
  controlMeanPre: number | null;
  smdPre: number | null;
  signalMeanPost: number | null;
  controlMeanPost: number | null;
  smdPost: number | null;
  signalKnownPre: number;
  controlKnownPre: number;
}

export interface MatchedLiftStats extends LiftStats {
  matchedPairs: number;
  unmatchedSignals: number;
  matchRate: number | null;
  /** 1 - matchRate over conclusive signal episodes considered. */
  discardRate: number | null;
  commonSupport: { signalConsidered: number; withCandidate: number; discardedNoCandidate: number };
  balance: BalanceRow[];
  maxAbsSmdPre: number | null;
  maxAbsSmdPost: number | null;
  separationStrata: { samePoolBefore: number; samePoolAfter: number; otherPool: number };
  candidateCap: number;
  capBinding: boolean;
  truncatedSignals: number;
  balanceAchieved: boolean;
  interpretation: string;
}

export interface StratumStats {
  dimension: "vlrState" | "liquidityBand" | "poolAgeBand";
  key: string;
  stats: PatternStats;
  pools: number;
  /** Min-n gate (A-13): rate is not printed when insufficient. */
  sufficient: boolean;
}

export interface WalkForwardSplit {
  split: "train" | "validation";
  groups: Record<ControlGroup, PatternStats>;
  liftVsOrdinaryPp: number | null;
  liftVsPriceMovedPp: number | null;
  liftVsOrdinary: LiftStats;
  liftVsPriceMoved: LiftStats;
  /** Episodes purged between train end and validation start. */
  purgedEpisodes: number;
  sufficient: boolean;
}

export interface OrdinarySensitivity {
  label: string;
  separationSeconds: number;
  phaseOffsetSeconds: number;
  episodeCount: number;
  conclusive: number;
  survivalRate: number | null;
  liftVsOrdinary: LiftStats;
}

export interface WindowPopulationStats {
  windowPeriods: number;
  raw: PatternStats;
  episodes: PatternStats;
  episodeCount: number;
  signalCount: number;
  nullBaseline: PatternStats & { eligibleCandles: number };
  /** Legacy fields: numeric only when the ordinary lift is sufficient. */
  liftPp: number | null;
  episodeLiftPp: number | null;
  groups: Record<ControlGroup, GroupWindowStats>;
  /** Headline comparator (H-2): price-moved spikes. */
  headline: { comparator: "priceMovedSpike"; primaryWindow: boolean; lift: LiftStats };
  liftVsOrdinary: LiftStats;
  liftVsPriceMoved: LiftStats;
  matchedVsOrdinary: MatchedLiftStats;
  matchedVsPriceMoved: MatchedLiftStats;
  ordinarySensitivity: OrdinarySensitivity[];
  walkForward: WalkForwardSplit[];
  strata: StratumStats[];
  /** Multiplicity accounting (A-13): lifts computed for this window;
   * the single predeclared primary estimand is headline lift at the
   * longest window. Everything else is secondary/sensitivity. */
  comparisonsComputed: number;
}

export interface ProspectiveWindowStats {
  windowPeriods: number;
  candidate: GroupWindowStats;
  plainSpike: GroupWindowStats;
  lift: LiftStats;
  barMet: boolean;
  verdict: string;
}

export interface ProspectiveStats {
  frozenAt: string;
  startTs: number;
  definition: string;
  ruleHash: string;
  params: Record<string, unknown>;
  registry: {
    enrolled: number; excluded: number; flaggedInputMismatch: number; registryPresent: boolean;
    frozenOutcomes: number; chainHead: string | null; freezeChainHead: string | null;
    anchorNote: string;
  };
  survivorshipCaveat: string;
  windows: ProspectiveWindowStats[];
}

export interface TimeframePopulationStats {
  timeframe: Timeframe;
  signalCount: number;
  currentSignalCount: number;
  staleSignals: number;
  episodeCount: number;
  episodeGapSeconds: number;
  windows: WindowPopulationStats[];
  corruptSignals: number;
  excavationCoverage: {
    poolsWithCandles: number;
    excavatedPools: number;
    staleExcavationPools: number;
    signalPools: number;
    /** Pools contributing control observations (all pools with candles). */
    controlPools: number;
  };
  rules: {
    survivalMinVolumeUsd: number; survivalRelativeVolumePct: number;
    survivalMinLiquidityUsd: number; evaluationVersion: string; ruler: string;
    baselineVintage: string; snapshotMaxAgeSeconds: number;
  };
  vlrStates: Record<VlrState, number>;
  /** Frozen holdout cutoff (never moves with data). */
  walkForwardCutoff: number;
  holdoutFrozenAt: string;
  minSample: { minConclusiveEpisodes: number; minClusterPools: number; bootstrapReps: number; bootstrapSeed: number };
  /** Daily only; null for hourly. */
  prospective: ProspectiveStats | null;
  spikeDetectorNote: string;
  mechanicalBiasNote: string;
}

/* ------------------------------------------------------------------ */
/* Observations                                                        */
/* ------------------------------------------------------------------ */

export interface Observation {
  group: ControlGroup | "prospectiveCandidate" | "prospectivePlainSpike";
  poolId: number;
  timestamp: number;
  vlrState: VlrState;
  liquidityBand: string;
  poolAgeBand: string;
  liquidityUsd: number | null;
  poolAgeDays: number | null;
  baselineVolumeUsd: number | null;
  volumeAccel: number | null;
  /** Log volume pre-trend over the baseline (matching covariate). */
  preTrend: number | null;
  pricePreTrendPct: number | null;
  volatilityPct: number | null;
  priceChangePct: number | null;
  close: number;
  baselineMeanClose: number | null;
  labels: Map<number, OutcomeLabel>;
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

export function poolAgeDaysOf(poolCreatedAt: string | null, eventTs: number): number | null {
  const created = poolCreatedAt ? Date.parse(poolCreatedAt) / 1000 : NaN;
  if (!Number.isFinite(created) || created > eventTs) return null;
  return (eventTs - created) / 86400;
}

export function poolAgeBandOf(poolCreatedAt: string | null, eventTs: number): string {
  const ageDays = poolAgeDaysOf(poolCreatedAt, eventTs);
  if (ageDays === null) return "unknown";
  if (ageDays < 30) return "<30d";
  if (ageDays < 180) return "30-180d";
  return ">=180d";
}

/** Deterministic PRNG (mulberry32) so bootstrap CIs are reproducible. */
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

/**
 * Non-overlapping deterministic sampling (H-1): per pool, take the
 * earliest eligible observation, then the next at least
 * `separationSeconds` later, and so on. Dense ordinary candles therefore
 * yield episodes spread across the pool's whole history instead of one
 * chained episode anchored at the first candle. `phaseOffsetSeconds`
 * shifts the sampling phase (sensitivity): observations before
 * poolFirst + phase are skipped before greedy selection starts.
 */
export function sampleNonOverlapping<T extends { poolId: number; timestamp: number }>(
  obs: T[], separationSeconds: number, phaseOffsetSeconds = 0,
): T[] {
  const sorted = [...obs].sort((a, b) => a.poolId - b.poolId || a.timestamp - b.timestamp);
  const out: T[] = [];
  let poolId = -1;
  let poolFirst = 0;
  let lastTaken = -Infinity;
  for (const o of sorted) {
    if (o.poolId !== poolId) { poolId = o.poolId; poolFirst = o.timestamp; lastTaken = -Infinity; }
    if (o.timestamp < poolFirst + phaseOffsetSeconds) continue;
    if (o.timestamp - lastTaken >= separationSeconds) { out.push(o); lastTaken = o.timestamp; }
  }
  return out;
}

/** Chained-episode onsets for sparse spike groups (first member is the
 * observation — symmetric estimand, A-4), then thinned to the same
 * non-overlapping separation as ordinary samples. */
export function episodeOnsets(obs: Observation[], timeframe: Timeframe, separationSeconds: number): Observation[] {
  const sorted = [...obs].sort((a, b) => a.poolId - b.poolId || a.timestamp - b.timestamp);
  const onsets: Observation[] = [];
  let openPool = -1;
  let openEnd = -Infinity;
  for (const o of sorted) {
    if (o.poolId === openPool && o.timestamp - openEnd <= EPISODE_GAP_SECONDS[timeframe]) {
      openEnd = o.timestamp;
    } else {
      onsets.push(o);
      openPool = o.poolId;
      openEnd = o.timestamp;
    }
  }
  return sampleNonOverlapping(onsets, separationSeconds);
}

interface ConclusiveRow { poolId: number; timestamp: number; survived: boolean }

function conclusive(obs: Observation[], w: number): ConclusiveRow[] {
  const out: ConclusiveRow[] = [];
  for (const o of obs) {
    const l = o.labels.get(w);
    if (l === "SURVIVED" || l === "DEAD_END") {
      out.push({ poolId: o.poolId, timestamp: o.timestamp, survived: l === "SURVIVED" });
    }
  }
  return out;
}

function rateOf(rows: { survived: boolean }[]): number | null {
  return rows.length ? rows.filter((r) => r.survived).length / rows.length : null;
}

export function validateBootstrapParams(seed: number, reps: number): void {
  if (!Number.isInteger(reps) || reps < 100 || reps > 100000) {
    throw new RangeError(`bootstrap reps must be an integer in [100, 100000], got ${reps}`);
  }
  if (!Number.isInteger(seed)) throw new RangeError(`bootstrap seed must be an integer, got ${seed}`);
}

interface BootstrapResult {
  ci: { lower: number; upper: number } | null;
  degenerate: boolean;
  validReps: number;
}

/** Cluster bootstrap lift CI: resample CLUSTERS (pools, or calendar time
 * blocks) with replacement; every row of a drawn cluster enters together.
 * Degenerate resamples (all lifts identical, e.g. every episode survived
 * on both sides) yield ci=null + degenerate=true instead of a fake-exact
 * [0,0] interval (A-8). Invalid reps/seed throw (A-8). */
function clusterBootstrap(
  signal: ConclusiveRow[], control: ConclusiveRow[],
  clusterOf: (r: ConclusiveRow) => number,
  seed: number, reps: number,
): BootstrapResult {
  validateBootstrapParams(seed, reps);
  const clusters = new Map<number, { sigN: number; sigS: number; ctlN: number; ctlS: number }>();
  const add = (r: ConclusiveRow, side: "sig" | "ctl") => {
    const k = clusterOf(r);
    const c = clusters.get(k) ?? { sigN: 0, sigS: 0, ctlN: 0, ctlS: 0 };
    if (side === "sig") { c.sigN++; if (r.survived) c.sigS++; }
    else { c.ctlN++; if (r.survived) c.ctlS++; }
    clusters.set(k, c);
  };
  signal.forEach((r) => add(r, "sig"));
  control.forEach((r) => add(r, "ctl"));
  const cells = [...clusters.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v);
  if (cells.length === 0 || signal.length === 0 || control.length === 0) {
    return { ci: null, degenerate: false, validReps: 0 };
  }
  const rand = mulberry32(seed);
  const lifts: number[] = [];
  for (let rep = 0; rep < reps; rep++) {
    let sigN = 0, sigS = 0, ctlN = 0, ctlS = 0;
    for (let i = 0; i < cells.length; i++) {
      const c = cells[Math.floor(rand() * cells.length)];
      sigN += c.sigN; sigS += c.sigS; ctlN += c.ctlN; ctlS += c.ctlS;
    }
    if (sigN > 0 && ctlN > 0) lifts.push((sigS / sigN - ctlS / ctlN) * 100);
  }
  if (lifts.length < reps / 2) return { ci: null, degenerate: false, validReps: lifts.length };
  lifts.sort((a, b) => a - b);
  if (lifts[0] === lifts[lifts.length - 1]) {
    return { ci: null, degenerate: true, validReps: lifts.length };
  }
  return {
    ci: {
      lower: lifts[Math.floor(0.025 * lifts.length)],
      upper: lifts[Math.min(lifts.length - 1, Math.floor(0.975 * lifts.length))],
    },
    degenerate: false,
    validReps: lifts.length,
  };
}

/** Pool-cluster bootstrap CI for (signal rate - control rate) in pp. */
export function clusterBootstrapLiftCi(
  signal: { poolId: number; survived: boolean }[],
  control: { poolId: number; survived: boolean }[],
  seed = BOOTSTRAP_SEED,
  reps = BOOTSTRAP_REPS,
): { lower: number; upper: number } | null {
  const rows = (xs: { poolId: number; survived: boolean }[]): ConclusiveRow[] =>
    xs.map((r) => ({ poolId: r.poolId, timestamp: 0, survived: r.survived }));
  return clusterBootstrap(rows(signal), rows(control), (r) => r.poolId, seed, reps).ci;
}

/** Time-block cluster bootstrap CI (A-7): resample calendar blocks. */
export function timeBlockBootstrapLiftCi(
  signal: { poolId: number; timestamp: number; survived: boolean }[],
  control: { poolId: number; timestamp: number; survived: boolean }[],
  blockSeconds: number,
  seed = BOOTSTRAP_SEED + 1,
  reps = BOOTSTRAP_REPS,
): { lower: number; upper: number } | null {
  if (!Number.isFinite(blockSeconds) || blockSeconds <= 0) {
    throw new RangeError(`blockSeconds must be > 0, got ${blockSeconds}`);
  }
  return clusterBootstrap(signal, control, (r) => Math.floor(r.timestamp / blockSeconds), seed, reps).ci;
}

/** Time-block length for the A-7 sensitivity CI: calendar blocks long
 * enough to contain a full evaluation window plus regime persistence. */
export function timeBlockSecondsFor(timeframe: Timeframe, windowSeconds: number): number {
  return Math.max(windowSeconds, timeframe === "day" ? 30 * 86400 : 7 * 86400);
}

export function computeLiftStats(
  signalObs: Observation[], controlObs: Observation[], w: number,
  opts: { headline: boolean; timeframe: Timeframe; windowSeconds: number },
): LiftStats {
  const sig = conclusive(signalObs, w);
  const ctl = conclusive(controlObs, w);
  const signalPools = new Set(sig.map((r) => r.poolId)).size;
  const controlPools = new Set(ctl.map((r) => r.poolId)).size;
  const pools = new Set([...sig, ...ctl].map((r) => r.poolId)).size;
  const blockSeconds = timeBlockSecondsFor(opts.timeframe, opts.windowSeconds);
  const countsOk = sig.length >= MIN_CONCLUSIVE_EPISODES
    && ctl.length >= MIN_CONCLUSIVE_EPISODES
    && signalPools >= MIN_CLUSTER_POOLS
    && controlPools >= MIN_CLUSTER_POOLS;
  const poolBoot = countsOk
    ? clusterBootstrap(sig, ctl, (r) => r.poolId, BOOTSTRAP_SEED, BOOTSTRAP_REPS)
    : { ci: null, degenerate: false, validReps: 0 };
  const timeBoot = countsOk
    ? clusterBootstrap(sig, ctl, (r) => Math.floor(r.timestamp / blockSeconds), BOOTSTRAP_SEED + 1, BOOTSTRAP_REPS)
    : { ci: null, degenerate: false, validReps: 0 };
  const degenerateCi = poolBoot.degenerate || timeBoot.degenerate;
  const sufficient = countsOk && !degenerateCi && poolBoot.ci !== null && timeBoot.ci !== null;
  const rs = rateOf(sig);
  const rc = rateOf(ctl);
  const excludes = (ci: { lower: number; upper: number } | null): boolean =>
    ci !== null && (ci.lower > 0 || ci.upper < 0);
  return {
    liftPp: sufficient && rs !== null && rc !== null ? (rs - rc) * 100 : null,
    ci95Pp: sufficient ? poolBoot.ci : null,
    ci95TimeBlockPp: sufficient ? timeBoot.ci : null,
    timeBlockSeconds: blockSeconds,
    bothCisExcludeZero: sufficient && excludes(poolBoot.ci) && excludes(timeBoot.ci),
    conclusiveSignal: sig.length,
    conclusiveControl: ctl.length,
    pools, signalPools, controlPools,
    sufficient, degenerateCi,
    headline: opts.headline,
    verdict: sufficient
      ? "sufficient (global single-regime shock can still defeat both pool and time-block CIs — both-exclude is not conclusive proof under one-regime data)"
      : degenerateCi
        ? `DEGENERATE CI (conclusive episodes signal=${sig.length}, control=${ctl.length}, pools signal=${signalPools}, control=${controlPools}; bootstrap lifts are constant — no exact interval is claimed) — do not headline this lift`
        : `INSUFFICIENT SAMPLE (conclusive episodes signal=${sig.length}, control=${ctl.length}, pools signal=${signalPools}, control=${controlPools}; need >=${MIN_CONCLUSIVE_EPISODES}/${MIN_CONCLUSIVE_EPISODES} episodes and >=${MIN_CLUSTER_POOLS}/${MIN_CLUSTER_POOLS} pools per side) — lift not printed, do not headline`,
  };
}

/* ------------------------------------------------------------------ */
/* Optimal matched controls (H-3, A-4, A-5, A-6)                      */
/* ------------------------------------------------------------------ */

interface CovariateDef {
  name: string;
  value: (o: Observation) => number | null;
  /** Caliper in pooled-SD units; null = balance-only, no caliper. */
  caliperSd: number | null;
}

const logOrNull = (x: number | null): number | null =>
  x !== null && Number.isFinite(x) && x > 0 ? Math.log(x) : null;

export const MATCH_COVARIATES: CovariateDef[] = [
  { name: "logBaselineVolume", value: (o) => logOrNull(o.baselineVolumeUsd), caliperSd: 0.75 },
  { name: "logVolumeAccel", value: (o) => logOrNull(o.volumeAccel), caliperSd: 0.75 },
  { name: "baselineVolumePreTrend", value: (o) => o.preTrend, caliperSd: 0.75 },
  // No caliper on event volatility: the price-moved group's range is
  // mechanically larger by group definition, so a volatility caliper
  // destroys common support by construction (oracle: 0 matched pairs).
  // It stays in the balance table and the distance, and residual
  // imbalance is reported, not hidden.
  { name: "volatilityPct", value: (o) => o.volatilityPct, caliperSd: null },
  { name: "logLiquidityUsd", value: (o) => logOrNull(o.liquidityUsd), caliperSd: null },
  { name: "logPoolAgeDays", value: (o) => logOrNull(o.poolAgeDays === null ? null : o.poolAgeDays + 1), caliperSd: null },
  { name: "eventTimeDays", value: (o) => o.timestamp / 86400, caliperSd: null },
];

function meanSd(xs: number[]): { mean: number; sd: number } {
  if (xs.length === 0) return { mean: 0, sd: 1 };
  const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
  const varr = xs.reduce((a, b) => a + (b - mean) ** 2, 0) / xs.length;
  return { mean, sd: Math.sqrt(varr) || 1 };
}

function balanceTable(
  signalPre: Observation[], controlPre: Observation[],
  signalPost: Observation[], controlPost: Observation[],
): BalanceRow[] {
  return MATCH_COVARIATES.map((cov) => {
    const vals = (obs: Observation[]): number[] =>
      obs.map(cov.value).filter((v): v is number => v !== null && Number.isFinite(v));
    const sPre = vals(signalPre), cPre = vals(controlPre);
    const sPost = vals(signalPost), cPost = vals(controlPost);
    // Standard pooled within-group SD (NEW-2): combined-sample SD caps
    // |SMD| near 2 and understates large imbalance.
    const varOf = (xs: number[]): number => {
      if (!xs.length) return 0;
      const m = meanSd(xs).mean;
      return xs.reduce((a, b) => a + (b - m) ** 2, 0) / xs.length;
    };
    const pooledSd = Math.sqrt((varOf(sPre) + varOf(cPre)) / 2);
    // Near-constant covariate (F-A4): pooled SD ~0 makes SMD astronomic
    // and meaningless — report null (balance undefined), never 1e15.
    const smd = (a: number[], b: number[]): number | null =>
      a.length && b.length && pooledSd > 1e-9 ? (meanSd(a).mean - meanSd(b).mean) / pooledSd : null;
    return {
      covariate: cov.name,
      signalMeanPre: sPre.length ? meanSd(sPre).mean : null,
      controlMeanPre: cPre.length ? meanSd(cPre).mean : null,
      smdPre: smd(sPre, cPre),
      signalMeanPost: sPost.length ? meanSd(sPost).mean : null,
      controlMeanPost: cPost.length ? meanSd(cPost).mean : null,
      smdPost: smd(sPost, cPost),
      signalKnownPre: sPre.length,
      controlKnownPre: cPre.length,
    };
  });
}

export interface MatchedPair { signal: Observation; control: Observation }

export interface MatchResult {
  pairs: MatchedPair[];
  unmatched: number;
  commonSupport: { signalConsidered: number; withCandidate: number; discardedNoCandidate: number };
  balance: BalanceRow[];
  separationStrata: { samePoolBefore: number; samePoolAfter: number; otherPool: number };
  candidateCap: number;
  capBinding: boolean;
  truncatedSignals: number;
}

/** Per-signal candidate cap before optimal assignment (nearest by
 * distance). Bounds the flow graph on hourly data; the assignment is
 * optimal within the retained candidate graph, and the cap is far
 * above the feasible-set size in the audit's greedy-discard trigger. */
export const MATCH_CANDIDATE_CAP = 50;
export const MATCH_MAX_TIME_DIFF_SECONDS = 30 * 86400;

/**
 * Optimal matched controls (optimal WITHIN the retained candidate graph;
 * per-signal candidate cap disclosed via capBinding/truncatedSignals,
 * audit A-6 residual): min-cost max-cardinality bipartite matching
 * (successive shortest augmenting paths, deterministic tie-breaks), so
 * a feasible pair is never discarded because an earlier signal grabbed
 * its only control (A-6). Eligibility:
 * - exact liquidity band AND pool-age band; unknown matches ONLY
 *   unknown (never claimed same-band, H-3);
 * - |event time difference| <= 30d (regime proximity);
 * - same-pool controls separated by > baseline + window, so neither the
 *   control's baseline nor its outcome window contains the signal event
 *   or its post window (A-5); other-pool controls have no contamination
 *   path and need no separation. Separation strata are reported;
 * - calipers (0.75 pooled SD) on baseline volume, acceleration,
 *   pre-trend, volatility — the variables that drive the ruler (H-2/H-3).
 * Distance = sum of squared standardized covariate differences
 * (liquidity/age included when both known; time included scaled by the
 * 30d window). Inputs should already be conclusive for the window.
 */
export function matchControlsOptimal(
  signalObs: Observation[], controlObs: Observation[],
  opts: { baselineSeconds: number; windowSeconds: number },
): MatchResult {
  const signals = [...signalObs].sort((a, b) => a.timestamp - b.timestamp || a.poolId - b.poolId);
  const controls = [...controlObs].sort((a, b) => a.timestamp - b.timestamp || a.poolId - b.poolId);
  const minSamePoolSeparation = opts.baselineSeconds + opts.windowSeconds;
  // Caliper/distance SDs over ELIGIBLE rows only (NEW-3): a control that
  // can never match (wrong band, >30d from every signal, same-pool
  // separation) must not widen the caliper and create a pair.
  const eligibleControl = new Set<number>();
  const eligibleSignal = new Set<number>();
  signals.forEach((sg, si) => {
    controls.forEach((c, ci) => {
      if (sg.liquidityBand !== c.liquidityBand || sg.poolAgeBand !== c.poolAgeBand) return;
      const dt = Math.abs(c.timestamp - sg.timestamp);
      if (dt > MATCH_MAX_TIME_DIFF_SECONDS) return;
      if (c.poolId === sg.poolId && dt <= minSamePoolSeparation) return;
      eligibleControl.add(ci); eligibleSignal.add(si);
    });
  });
  // Scale over eligible rows, caliper SD capped at 2 covariate units
  // (F-A4): caliper-infeasible extremes added to the control pool must
  // not widen the scale without bound and manufacture a pair; ordinary
  // eligible variation (SD ~1) still sets the caliper as before.
  const eligibleRows = [
    ...signals.filter((_, i) => eligibleSignal.has(i)),
    ...controls.filter((_, i) => eligibleControl.has(i)),
  ];
  const sds = MATCH_COVARIATES.map((cov) => {
    const vals = eligibleRows.map(cov.value)
      .filter((v): v is number => v !== null && Number.isFinite(v));
    const sd = meanSd(vals).sd;
    return cov.caliperSd !== null ? Math.min(sd, 2) : sd;
  });
  // Candidate edges per signal.
  const edges: { control: number; cost: number }[][] = signals.map(() => []);
  const withCandidate = new Array<boolean>(signals.length).fill(false);
  let truncatedSignals = 0;
  // Controls sorted by time: binary-search the +-30d window per signal.
  const ctlTimes = controls.map((c) => c.timestamp);
  const lowerBound = (x: number): number => {
    let lo = 0, hi = ctlTimes.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (ctlTimes[m] < x) lo = m + 1; else hi = m; }
    return lo;
  };
  signals.forEach((s, si) => {
    const from = lowerBound(s.timestamp - MATCH_MAX_TIME_DIFF_SECONDS);
    const cand: { control: number; cost: number }[] = [];
    for (let ci = from; ci < controls.length && ctlTimes[ci] <= s.timestamp + MATCH_MAX_TIME_DIFF_SECONDS; ci++) {
      const c = controls[ci];
      if (s.liquidityBand !== c.liquidityBand) continue;
      if (s.poolAgeBand !== c.poolAgeBand) continue;
      const dt = Math.abs(c.timestamp - s.timestamp);
      if (c.poolId === s.poolId && dt <= minSamePoolSeparation) continue;
      let dist = 0;
      let ok = true;
      for (let k = 0; k < MATCH_COVARIATES.length; k++) {
        const cov = MATCH_COVARIATES[k];
        const a = cov.value(s);
        const b = cov.value(c);
        if (a === null || b === null) {
          // Asymmetric missingness on a caliper covariate = no common
          // support on a ruler-driving variable: ineligible. Liquidity/
          // age missingness is already exact-stratified by band.
          if (cov.caliperSd !== null && (a === null) !== (b === null)) { ok = false; break; }
          continue;
        }
        const d = (a - b) / sds[k];
        if (cov.caliperSd !== null && Math.abs(d) > cov.caliperSd) { ok = false; break; }
        dist += cov.name === "eventTimeDays" ? (dt / MATCH_MAX_TIME_DIFF_SECONDS) ** 2 : d * d;
      }
      if (ok) cand.push({ control: ci, cost: Math.round(dist * 1000) });
    }
    cand.sort((a, b) => a.cost - b.cost || a.control - b.control);
    if (cand.length > MATCH_CANDIDATE_CAP) truncatedSignals++;
    edges[si] = cand.slice(0, MATCH_CANDIDATE_CAP);
    withCandidate[si] = edges[si].length > 0;
  });
  // Min-cost max-flow: source -> signals -> controls -> sink.
  const S = signals.length, C = controls.length;
  const N = 2 + S + C;
  const SRC = 0, SNK = N - 1;
  interface FlowEdge { to: number; rev: number; cap: number; cost: number }
  const graph: FlowEdge[][] = Array.from({ length: N }, () => []);
  const addEdge = (u: number, v: number, cap: number, cost: number) => {
    graph[u].push({ to: v, rev: graph[v].length, cap, cost });
    graph[v].push({ to: u, rev: graph[u].length - 1, cap: 0, cost: -cost });
  };
  for (let i = 0; i < S; i++) addEdge(SRC, 1 + i, 1, 0);
  for (let j = 0; j < C; j++) addEdge(1 + S + j, SNK, 1, 0);
  const pairEdgeIndex: { signal: number; control: number; edgePos: number }[] = [];
  edges.forEach((list, si) => {
    for (const e of list) {
      pairEdgeIndex.push({ signal: si, control: e.control, edgePos: graph[1 + si].length });
      addEdge(1 + si, 1 + S + e.control, 1, e.cost);
    }
  });
  // Successive Dijkstra with potentials (non-negative reduced costs).
  const potential = new Array<number>(N).fill(0);
  for (;;) {
    const dist = new Array<number>(N).fill(Infinity);
    const prevNode = new Array<number>(N).fill(-1);
    const prevEdge = new Array<number>(N).fill(-1);
    const done = new Array<boolean>(N).fill(false);
    dist[SRC] = 0;
    for (;;) {
      let u = -1;
      for (let i = 0; i < N; i++) if (!done[i] && dist[i] < (u === -1 ? Infinity : dist[u])) u = i;
      if (u === -1 || dist[u] === Infinity) break;
      done[u] = true;
      graph[u].forEach((e, ei) => {
        if (e.cap <= 0) return;
        const nd = dist[u] + e.cost + potential[u] - potential[e.to];
        if (nd < dist[e.to]) { dist[e.to] = nd; prevNode[e.to] = u; prevEdge[e.to] = ei; }
      });
    }
    if (dist[SNK] === Infinity) break;
    for (let i = 0; i < N; i++) if (dist[i] < Infinity) potential[i] += dist[i];
    let v = SNK;
    while (v !== SRC) {
      const e = graph[prevNode[v]][prevEdge[v]];
      e.cap -= 1;
      graph[v][e.rev].cap += 1;
      v = prevNode[v];
    }
  }
  const pairs: MatchedPair[] = [];
  for (const pe of pairEdgeIndex) {
    if (graph[1 + pe.signal][pe.edgePos].cap === 0) {
      pairs.push({ signal: signals[pe.signal], control: controls[pe.control] });
    }
  }
  pairs.sort((a, b) => a.signal.timestamp - b.signal.timestamp || a.signal.poolId - b.signal.poolId);
  const separationStrata = { samePoolBefore: 0, samePoolAfter: 0, otherPool: 0 };
  for (const p of pairs) {
    if (p.control.poolId !== p.signal.poolId) separationStrata.otherPool++;
    else if (p.control.timestamp < p.signal.timestamp) separationStrata.samePoolBefore++;
    else separationStrata.samePoolAfter++;
  }
  return {
    pairs,
    unmatched: signals.length - pairs.length,
    commonSupport: {
      signalConsidered: signals.length,
      withCandidate: withCandidate.filter(Boolean).length,
      discardedNoCandidate: withCandidate.filter((x) => !x).length,
    },
    balance: balanceTable(signals, controls, pairs.map((p) => p.signal), pairs.map((p) => p.control)),
    separationStrata,
    candidateCap: MATCH_CANDIDATE_CAP,
    capBinding: truncatedSignals > 0,
    truncatedSignals,
  };
}

function matchedLiftStats(
  result: MatchResult, signalEpisodes: number, w: number,
  opts: { headline: boolean; timeframe: Timeframe; windowSeconds: number; comparator?: string },
): MatchedLiftStats {
  const lift = computeLiftStats(
    result.pairs.map((p) => p.signal), result.pairs.map((p) => p.control), w, opts,
  );
  const maxAbs = (key: "smdPre" | "smdPost"): number | null => {
    const vals = result.balance.map((b) => b[key]).filter((v): v is number => v !== null);
    return vals.length ? Math.max(...vals.map(Math.abs)) : null;
  };
  return {
    ...lift,
    verdict: lift.sufficient ? lift.verdict : lift.verdict.replace("INSUFFICIENT SAMPLE", "INSUFFICIENT MATCHED SAMPLE"),
    matchedPairs: result.pairs.length,
    unmatchedSignals: result.unmatched,
    matchRate: signalEpisodes > 0 ? result.pairs.length / signalEpisodes : null,
    discardRate: signalEpisodes > 0 ? 1 - result.pairs.length / signalEpisodes : null,
    commonSupport: result.commonSupport,
    balance: result.balance,
    maxAbsSmdPre: maxAbs("smdPre"),
    maxAbsSmdPost: maxAbs("smdPost"),
    separationStrata: result.separationStrata,
    candidateCap: result.candidateCap,
    capBinding: result.capBinding,
    truncatedSignals: result.truncatedSignals,
    balanceAchieved: (maxAbs("smdPost") ?? Infinity) <= 0.1,
    interpretation: opts.comparator === "ordinary"
      ? "NON-HEADLINE sensitivity only — NOT selection-adjusted: accel support is disjoint (signal >=3x, ordinary <3x); under AR(0.7) autocorrelated-volume nulls matched-vs-ordinary manufactures +11.7/+12.5pp with CIs excluding 0. Live matched-vs-ordinary numbers are uninterpretable as lift evidence."
      : "Non-headline sensitivity (optimal within retained candidate graph; balance reported, achieved only if max |SMD| post <= 0.1).",
  };
}

/* ------------------------------------------------------------------ */
/* Pool loading + observation building                                 */
/* ------------------------------------------------------------------ */

interface PoolData {
  poolId: number; address: string; poolCreatedAt: string | null; firstSeenAt: string;
  candles: CandleRow[]; snaps: SnapshotRow[];
  detectedAt: Set<number>;
  storedSignalAt: Set<number>;
  features: ReturnType<typeof computeFeatures>;
}

/** ALL pools with candles in this timeframe (A-12: control scope no
 * longer depends on which pools happen to hold stored signals). */
function loadPools(
  db: DatabaseSync, config: AtlasConfig, timeframe: Timeframe, nowTs: number,
  storedSignals: SignalRow[],
): PoolData[] {
  const params = timeframeParams(config, timeframe);
  const poolRows = db.prepare(
    `SELECT p.id, p.pool_address, p.pool_created_at, p.first_seen_at FROM pools p
     WHERE EXISTS (SELECT 1 FROM candles c WHERE c.pool_id = p.id AND c.timeframe = ?)
     ORDER BY p.id`,
  ).all(timeframe) as unknown as { id: number; pool_address: string; pool_created_at: string | null; first_seen_at: string }[];
  return poolRows.map((p) => {
    const all = db.prepare("SELECT * FROM candles WHERE pool_id = ? AND timeframe = ? ORDER BY timestamp ASC")
      .all(p.id, timeframe) as unknown as CandleRow[];
    const candles = all.filter((c) => isFinalObserved(c, timeframe, nowTs));
    const snaps = db.prepare("SELECT * FROM snapshots WHERE pool_id = ? ORDER BY timestamp ASC")
      .all(p.id) as unknown as SnapshotRow[];
    const detectedAt = new Set(detectSignals(p.pool_address, candles, snaps, config, timeframe, nowTs).map((d) => d.detectedAt));
    const storedSignalAt = new Set(storedSignals.filter((s) => s.pool_id === p.id).map((s) => s.detected_at));
    const features = computeFeatures(candles, snaps, params.baselinePeriods, params.periodSeconds);
    return { poolId: p.id, address: p.pool_address, poolCreatedAt: p.pool_created_at, firstSeenAt: p.first_seen_at, candles, snaps, detectedAt, storedSignalAt, features };
  });
}

function windowSlice(candles: CandleRow[], ts: number, windowEnd: number): CandleRow[] {
  let lo = 0, hi = candles.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (candles[m].timestamp <= ts) lo = m + 1; else hi = m; }
  const start = lo; hi = candles.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (candles[m].timestamp <= windowEnd) lo = m + 1; else hi = m; }
  return candles.slice(start, lo);
}

interface BuiltObservations {
  groups: Record<ControlGroup, Observation[]>;
  prospectiveCandidate: Observation[];
  prospectivePlainSpike: Observation[];
}

/**
 * Build group observations from all pools with candles. Eligibility is
 * the detection history gate for every group; classification differs
 * only in the spike/price/VLR tests:
 * - signal: stored AND current detection fires;
 * - priceMovedSpike: accel >= threshold AND |price| >= cap, VLR not FAIL;
 * - ordinary: eligible candle that is not a spike at all;
 * - excluded from every group: stale stored signals, unstored would-be
 *   signals, and ALL VLR-FAIL spikes (still or price-moved, A-12) — a
 *   spike the VLR gate blocked is not an "ordinary" candle.
 * Labels use the ruler of the configured evaluation version (B-1) and
 * ONE baseline vintage: the recomputed current final-observed feature
 * baseline, identical for raw/episode/group surfaces (A-11).
 */
function buildObservations(
  pools: PoolData[], config: AtlasConfig, timeframe: Timeframe, nowTs: number,
): BuiltObservations {
  const params = timeframeParams(config, timeframe);
  const groups: Record<ControlGroup, Observation[]> = { signal: [], ordinary: [], priceMovedSpike: [] };
  const prospectiveCandidate: Observation[] = [];
  const prospectivePlainSpike: Observation[] = [];
  for (const pool of pools) {
    const liqSnaps = pool.snaps.filter((s) => s.liquidity_usd !== null && Number.isFinite(s.liquidity_usd));
    let snapIdx = -1;
    for (const f of pool.features) {
      while (snapIdx + 1 < liqSnaps.length && liqSnaps[snapIdx + 1].timestamp <= f.timestamp) snapIdx++;
      if (f.baselineCount < params.baselinePeriods) continue;
      if (f.completeness < config.minCompleteness) continue;
      if (f.volumeAccel === null || f.priceChangePct === null || f.volumeBaseline === null) continue;
      const vlrState = vlrStateOf(f.vlrAccel, config.vlrMultiplier);
      const isSpike = f.volumeAccel >= config.volumeAccelMultiplier;
      // Fresh liquidity only: a stale snapshot defines no band (H-3).
      const freshSnap = snapIdx >= 0 && f.timestamp - liqSnaps[snapIdx].timestamp <= SNAPSHOT_MAX_AGE_SECONDS
        ? liqSnaps[snapIdx] : null;
      const liquidityUsd = freshSnap ? freshSnap.liquidity_usd : null;
      const makeObs = (group: Observation["group"]): Observation => {
        const labels = new Map<number, OutcomeLabel>();
        for (const w of params.evaluationWindowsPeriods) {
          const windowEnd = f.timestamp + w * params.periodSeconds;
          if (nowTs < windowEnd) continue;
          labels.set(w, evaluateOutcome(f.timestamp, f.volume,
            windowSlice(pool.candles, f.timestamp, windowEnd),
            pool.snaps.filter((s) => s.timestamp > f.timestamp && s.timestamp <= windowEnd),
            w, config, timeframe,
            { baselineVolumeUsd: f.volumeBaseline, evaluationVersion: config.evaluationVersion, nowTs }).label);
        }
        return {
          group, poolId: pool.poolId, timestamp: f.timestamp, vlrState,
          liquidityBand: liquidityBandOf(liquidityUsd),
          poolAgeBand: poolAgeBandOf(pool.poolCreatedAt, f.timestamp),
          liquidityUsd,
          poolAgeDays: poolAgeDaysOf(pool.poolCreatedAt, f.timestamp),
          baselineVolumeUsd: f.volumeBaseline,
          volumeAccel: f.volumeAccel,
          preTrend: f.baselineVolumeTrend ?? null,
          pricePreTrendPct: f.baselinePriceTrendPct ?? null,
          volatilityPct: f.volatilityPct,
          priceChangePct: f.priceChangePct,
          close: f.close,
          baselineMeanClose: f.baselineMeanClose ?? null,
          labels,
        };
      };
      let group: ControlGroup;
      if (pool.detectedAt.has(f.timestamp) && pool.storedSignalAt.has(f.timestamp)) {
        group = "signal";
      } else if (pool.storedSignalAt.has(f.timestamp) || pool.detectedAt.has(f.timestamp)) {
        continue;
      } else if (isSpike && vlrState === "FAIL") {
        continue;
      } else if (isSpike && Math.abs(f.priceChangePct) >= config.priceChangeCapPct) {
        group = "priceMovedSpike";
      } else if (isSpike) {
        continue; // spike+still not detected/stored (gate edge): no group
      } else {
        group = "ordinary";
      }
      groups[group].push(makeObs(group));
    }
  }
  return { groups, prospectiveCandidate, prospectivePlainSpike };
}

/** Rate gating (F-A2/A-13): below the min-n bar (conclusive + pools),
 * survivalRate/wilson95 are null in EVERY surface — JSON and web carry
 * counts only, exactly like human formatting. */
export function gatePatternStats(stats: PatternStats, conclusivePools: number): PatternStats {
  if (stats.conclusive >= MIN_CONCLUSIVE_EPISODES && conclusivePools >= MIN_CLUSTER_POOLS) return stats;
  return { ...stats, survivalRate: null, wilson95: null };
}

function groupWindowStats(sampled: Observation[], observationCount: number, w: number): GroupWindowStats {
  const labels = sampled.map((o) => o.labels.get(w)).filter((l): l is OutcomeLabel => l !== undefined);
  const conclusivePools = new Set(conclusive(sampled, w).map((r) => r.poolId)).size;
  return {
    episodes: gatePatternStats(patternStats(labels), conclusivePools),
    episodeCount: sampled.length,
    observationCount,
    conclusivePools,
  };
}


/* ------------------------------------------------------------------ */
/* Prospective enrollment registry (v1.9.0, audit H-2/P-2/P-3/P-4)    */
/* ------------------------------------------------------------------ */

export const PROSPECTIVE_PARAMS = {
  frozenAt: PROSPECTIVE_CANDIDATE.frozenAt,
  startTs: PROSPECTIVE_CANDIDATE.startTs,
  timeframe: "day",
  baselinePeriods: PROSPECTIVE_CANDIDATE.baselinePeriods,
  volumeAccelMultiplier: PROSPECTIVE_CANDIDATE.volumeAccelMultiplier,
  minCompleteness: PROSPECTIVE_CANDIDATE.minCompleteness,
  vlrMultiplier: PROSPECTIVE_CANDIDATE.vlrMultiplier,
  survivalMinVolumeUsd: PROSPECTIVE_CANDIDATE.survivalMinVolumeUsd,
  survivalMinLiquidityUsd: PROSPECTIVE_CANDIDATE.survivalMinLiquidityUsd,
  evaluationVersion: PROSPECTIVE_CANDIDATE.evaluationVersion,
  snapshotMaxAgeSeconds: PROSPECTIVE_CANDIDATE.snapshotMaxAgeSeconds,
  windowsPeriods: [...PROSPECTIVE_CANDIDATE.windowsPeriods],
  primaryWindowPeriods: PROSPECTIVE_CANDIDATE.primaryWindowPeriods,
  episodeSeparationSeconds: PROSPECTIVE_CANDIDATE.episodeSeparationSeconds,
  provenanceEpsilonSeconds: PROSPECTIVE_CANDIDATE.provenanceEpsilonSeconds,
  enrollmentDeadlineSeconds: PROSPECTIVE_CANDIDATE.enrollmentDeadlineSeconds,
  outcomeProvenanceBoundSeconds: PROSPECTIVE_CANDIDATE.outcomeProvenanceBoundSeconds,
  minConclusiveEpisodes: MIN_CONCLUSIVE_EPISODES,
  minClusterPools: MIN_CLUSTER_POOLS,
} as const;

export const PROSPECTIVE_RULE_HASH = createHash("sha256")
  .update(JSON.stringify(PROSPECTIVE_PARAMS)).digest("hex");

export const PROSPECTIVE_SURVIVORSHIP_CAVEAT =
  "Survivorship: only pools already discovered (first-seen <= event+1d) can enroll; pools dead before discovery never enter either arm, and backfilled/discovery-after-outcome episodes are excluded — rates are conditional on prior discovery, never population survival.";

function frozenProspectiveConfig(config: AtlasConfig): AtlasConfig {
  return {
    ...config,
    minCompleteness: PROSPECTIVE_CANDIDATE.minCompleteness,
    vlrMultiplier: PROSPECTIVE_CANDIDATE.vlrMultiplier,
    volumeAccelMultiplier: PROSPECTIVE_CANDIDATE.volumeAccelMultiplier,
    survivalMinVolumeUsd: PROSPECTIVE_CANDIDATE.survivalMinVolumeUsd,
    survivalMinLiquidityUsd: PROSPECTIVE_CANDIDATE.survivalMinLiquidityUsd,
    evaluationVersion: PROSPECTIVE_CANDIDATE.evaluationVersion,
  };
}

interface ProspectiveEpisodeInput {
  pool: PoolData;
  eventTs: number;
  arm: "candidate" | "plainSpike";
  inputHash: string;
  provenanceTs: number;
  baselineVolumeUsd: number;
  eventVolume: number;
  eligible: boolean;
  flagReason: string | null;
}

function prospectiveInputHash(pool: PoolData, eventTs: number): { hash: string; provenanceTs: number } | null {
  const prior = pool.candles.filter((c) => c.timestamp < eventTs);
  const baseline = prior.slice(-PROSPECTIVE_CANDIDATE.baselinePeriods);
  const event = pool.candles.find((c) => c.timestamp === eventTs);
  if (!event || baseline.length < PROSPECTIVE_CANDIDATE.baselinePeriods) return null;
  const baselineStart = baseline[0].timestamp;
  const snaps = pool.snaps.filter((x) =>
    x.timestamp <= eventTs && x.timestamp >= baselineStart - PROSPECTIVE_CANDIDATE.snapshotMaxAgeSeconds);
  const canonical = {
    ruleHash: PROSPECTIVE_RULE_HASH,
    poolAddress: pool.address,
    eventTs,
    candles: [...baseline, event].map((c) =>
      [c.timestamp, c.open, c.high, c.low, c.close, c.volume, c.ingested_at]),
    snapshots: snaps.map((x) =>
      [x.timestamp, x.liquidity_usd, x.volume_24h, x.price_usd, x.ingested_at]),
  };
  const stamps = [
    Date.parse(pool.firstSeenAt) / 1000,
    ...[...baseline, event].map((c) => Date.parse(c.ingested_at) / 1000),
    ...snaps.map((x) => Date.parse(x.ingested_at) / 1000),
  ];
  return {
    hash: createHash("sha256").update(JSON.stringify(canonical)).digest("hex"),
    provenanceTs: Math.max(...stamps),
  };
}

function prospectiveEpisodeInputs(pools: PoolData[], nowTs: number): ProspectiveEpisodeInput[] {
  const out: ProspectiveEpisodeInput[] = [];
  for (const pool of pools) {
    const features = computeFeatures(
      pool.candles, pool.snaps, PROSPECTIVE_CANDIDATE.baselinePeriods, 86400);
    for (const f of features) {
      if (f.timestamp < PROSPECTIVE_CANDIDATE.startTs) continue;
      if (nowTs < f.timestamp + 86400) continue; // event candle not final yet
      if (f.baselineCount < PROSPECTIVE_CANDIDATE.baselinePeriods) continue;
      if (f.completeness < PROSPECTIVE_CANDIDATE.minCompleteness) continue;
      if (f.volumeAccel === null || f.volumeAccel < PROSPECTIVE_CANDIDATE.volumeAccelMultiplier) continue;
      if (f.volumeBaseline === null || f.baselineMeanClose === null || f.baselineMeanClose === undefined) continue;
      const vlrFail = vlrStateOf(f.vlrAccel, PROSPECTIVE_CANDIDATE.vlrMultiplier) === "FAIL";
      const hashed = prospectiveInputHash(pool, f.timestamp);
      if (!hashed) continue;
      const firstSeen = Date.parse(pool.firstSeenAt) / 1000;
      let flagReason: string | null = vlrFail
        ? "VLR FAIL at event (recorded excluded; deleting the FAIL snapshot cannot erase this row)"
        : null;
      if (flagReason !== null) {
        // VLR-FAIL exclusion stands regardless of provenance/deadline.
      } else if (!Number.isFinite(firstSeen) || firstSeen > f.timestamp + PROSPECTIVE_CANDIDATE.provenanceEpsilonSeconds) {
        flagReason = "pool discovered after event+1d (backfill/discovery-after-event)";
      } else if (!Number.isFinite(hashed.provenanceTs)
        || hashed.provenanceTs > f.timestamp + PROSPECTIVE_CANDIDATE.provenanceEpsilonSeconds) {
        flagReason = "baseline/event inputs ingested after event+1d (backfilled history)";
      } else if (nowTs > f.timestamp + PROSPECTIVE_CANDIDATE.enrollmentDeadlineSeconds) {
        flagReason = "enrollment attempted after event+2d deadline (membership must be fixed before outcome peek)";
      }
      out.push({
        pool, eventTs: f.timestamp,
        arm: f.close > f.baselineMeanClose ? "candidate" : "plainSpike",
        inputHash: hashed.hash, provenanceTs: hashed.provenanceTs,
        baselineVolumeUsd: f.volumeBaseline, eventVolume: f.volume,
        eligible: flagReason === null, flagReason,
      });
    }
  }
  return out.sort((a, b) => a.eventTs - b.eventTs || a.pool.poolId - b.pool.poolId);
}

function prospectiveRegistryPresent(db: DatabaseSync): boolean {
  return db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='prospective_enrollments'")
    .get() !== undefined;
}

export const PROSPECTIVE_CHAIN_GENESIS = "GENESIS";
export const PROSPECTIVE_ANCHOR_NOTE =
  "Hash chain is unkeyed: it detects edits/deletions/reordering unless the whole chain is recomputed by someone with DB write access. Record chainHead/freezeChainHead externally (anchor) to detect even that; tail deletion is only detectable against an anchored head.";

type EnrollmentFields = Omit<ProspectiveEnrollmentRow, "id" | "prev_hash" | "row_hash">;
export function prospectiveRowHash(prevHash: string, r: EnrollmentFields): string {
  return createHash("sha256").update(JSON.stringify({
    v: 1, prevHash, pool_id: r.pool_id, pool_address: r.pool_address,
    event_ts: r.event_ts, arm: r.arm, rule_hash: r.rule_hash,
    params_json: r.params_json, input_hash: r.input_hash,
    provenance_ts: r.provenance_ts, enrolled_at: r.enrolled_at,
    status: r.status, flag_reason: r.flag_reason,
  })).digest("hex");
}
type FreezeFields = Omit<ProspectiveOutcomeFreezeRow, "id" | "prev_hash" | "row_hash">;
export function prospectiveFreezeHash(prevHash: string, r: FreezeFields): string {
  return createHash("sha256").update(JSON.stringify({
    v: 1, prevHash, enrollment_id: r.enrollment_id,
    window_periods: r.window_periods, label: r.label,
    outcome_hash: r.outcome_hash, recorded_at: r.recorded_at,
  })).digest("hex");
}

/** Bounded outcome inputs (H-2 residual): only candles/snapshots ingested
 * <= window-end+7d can enter a prospective label, so late backfill
 * (E+100) can never convert INCONCLUSIVE to SURVIVED at readout. */
function prospectiveOutcome(
  pool: PoolData, eventTs: number, w: number,
  baselineVolumeUsd: number, eventVolume: number, frozen: AtlasConfig, nowTs: number,
): { label: OutcomeLabel; hash: string } {
  const windowEnd = eventTs + w * 86400;
  const bound = windowEnd + PROSPECTIVE_CANDIDATE.outcomeProvenanceBoundSeconds;
  const ingestedBy = (iso: string): boolean => {
    const t = Date.parse(iso) / 1000;
    return Number.isFinite(t) && t <= bound;
  };
  const candles = windowSlice(pool.candles, eventTs, windowEnd).filter((c) => ingestedBy(c.ingested_at));
  const snaps = pool.snaps.filter((x) =>
    x.timestamp > eventTs && x.timestamp <= windowEnd && ingestedBy(x.ingested_at));
  const label = evaluateOutcome(eventTs, eventVolume, candles, snaps, w, frozen, "day",
    { baselineVolumeUsd, evaluationVersion: PROSPECTIVE_CANDIDATE.evaluationVersion, nowTs }).label;
  const hash = createHash("sha256").update(JSON.stringify({
    v: 1, ruleHash: PROSPECTIVE_RULE_HASH, poolAddress: pool.address, eventTs,
    windowPeriods: w, baselineVolumeUsd, eventVolume,
    candles: candles.map((c) => [c.timestamp, c.open, c.high, c.low, c.close, c.volume, c.ingested_at]),
    snapshots: snaps.map((x) => [x.timestamp, x.liquidity_usd, x.volume_24h, x.price_usd, x.ingested_at]),
  })).digest("hex");
  return { label, hash };
}

function prospectiveFreezesPresent(db: DatabaseSync): boolean {
  return db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='prospective_outcome_freezes'")
    .get() !== undefined;
}
function loadFreezes(db: DatabaseSync): ProspectiveOutcomeFreezeRow[] {
  if (!prospectiveFreezesPresent(db)) return [];
  return db.prepare("SELECT * FROM prospective_outcome_freezes ORDER BY id ASC")
    .all() as unknown as ProspectiveOutcomeFreezeRow[];
}
/** Verify a hash chain in id order. Returns ids from the first break
 * onward (a break invalidates the segment after it) plus head hash. */
function verifyChain<T extends { id: number; prev_hash: string | null; row_hash: string | null }>(
  rows: T[], hashOf: (prev: string, r: T) => string,
): { badIds: Set<number>; head: string | null } {
  const bad = new Set<number>();
  let prev = PROSPECTIVE_CHAIN_GENESIS;
  let broken = false;
  for (const r of rows) {
    if (broken || r.prev_hash !== prev || r.row_hash === null || r.row_hash !== hashOf(prev, r)) {
      broken = true;
      bad.add(r.id);
    }
    prev = r.row_hash ?? `LEGACY-UNCHAINED:${r.id}`;
  }
  return { badIds: bad, head: rows.length ? rows[rows.length - 1].row_hash : null };
}

/**
 * Enroll genuinely prospective episodes + freeze elapsed outcome labels.
 * Called from write paths (scan/ingest/excavate/evaluate/prospective CLI).
 * Membership deadline is event+2d (event candle final at event+1d), so
 * membership is fixed before the 7d outcome can be peeked. Enrollment
 * rows are append-only hash-chained; outcome freezes are recorded the
 * first write-path pass after a window is conclusive (or after the
 * provenance bound passes), fingerprinting bounded outcome inputs.
 */
export function enrollProspectiveEpisodes(
  db: DatabaseSync, config: AtlasConfig, nowTs: number,
): { enrolled: number; excluded: number; alreadyRecorded: number; frozenOutcomes: number } {
  if (!prospectiveRegistryPresent(db)) return { enrolled: 0, excluded: 0, alreadyRecorded: 0, frozenOutcomes: 0 };
  const pools = loadPools(db, config, "day", nowTs, []);
  const inputs = prospectiveEpisodeInputs(pools, nowTs);
  const existing = db.prepare(
    "SELECT * FROM prospective_enrollments ORDER BY id ASC",
  ).all() as unknown as ProspectiveEnrollmentRow[];
  const recorded = new Set(existing
    .filter((r) => r.rule_hash === PROSPECTIVE_RULE_HASH)
    .map((r) => `${r.pool_id}:${r.event_ts}`));
  const enrolledByPool = new Map<number, number[]>();
  for (const r of existing) {
    if (r.status !== "enrolled" || r.rule_hash !== PROSPECTIVE_RULE_HASH) continue;
    const list = enrolledByPool.get(r.pool_id) ?? [];
    list.push(r.event_ts);
    enrolledByPool.set(r.pool_id, list);
  }
  let chainHead = existing.length
    ? (existing[existing.length - 1].row_hash ?? `LEGACY-UNCHAINED:${existing[existing.length - 1].id}`)
    : PROSPECTIVE_CHAIN_GENESIS;
  const insert = db.prepare(
    `INSERT OR IGNORE INTO prospective_enrollments
     (pool_id, pool_address, event_ts, arm, rule_hash, params_json, input_hash,
      provenance_ts, enrolled_at, status, flag_reason, prev_hash, row_hash)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  let enrolled = 0, excluded = 0, alreadyRecorded = 0;
  for (const input of inputs) {
    const key = `${input.pool.poolId}:${input.eventTs}`;
    if (recorded.has(key)) { alreadyRecorded++; continue; }
    let status: "enrolled" | "excluded" = input.eligible ? "enrolled" : "excluded";
    let flagReason = input.flagReason;
    if (status === "enrolled") {
      const prior = enrolledByPool.get(input.pool.poolId) ?? [];
      if (prior.some((ts) => Math.abs(ts - input.eventTs) < PROSPECTIVE_CANDIDATE.episodeSeparationSeconds)) {
        status = "excluded";
        flagReason = "within 14d separation of an enrolled episode (cross-arm non-overlap)";
      }
    }
    const fields: EnrollmentFields = {
      pool_id: input.pool.poolId, pool_address: input.pool.address,
      event_ts: input.eventTs, arm: input.arm, rule_hash: PROSPECTIVE_RULE_HASH,
      params_json: JSON.stringify(PROSPECTIVE_PARAMS), input_hash: input.inputHash,
      provenance_ts: Math.floor(input.provenanceTs), enrolled_at: nowTs,
      status, flag_reason: flagReason,
    };
    const rowHash = prospectiveRowHash(chainHead, fields);
    const res = insert.run(
      fields.pool_id, fields.pool_address, fields.event_ts, fields.arm,
      fields.rule_hash, fields.params_json, fields.input_hash,
      fields.provenance_ts, fields.enrolled_at, fields.status, fields.flag_reason,
      chainHead, rowHash,
    ) as unknown as { changes: number };
    if (res.changes > 0) {
      chainHead = rowHash;
      recorded.add(key);
      if (status === "enrolled") {
        enrolled++;
        const list = enrolledByPool.get(input.pool.poolId) ?? [];
        list.push(input.eventTs);
        enrolledByPool.set(input.pool.poolId, list);
      } else excluded++;
    }
  }
  // Freeze outcome labels for enrolled rows (first conclusive pass).
  let frozenOutcomes = 0;
  if (prospectiveFreezesPresent(db)) {
    const rows = db.prepare(
      "SELECT * FROM prospective_enrollments WHERE rule_hash = ? AND status = 'enrolled' ORDER BY id ASC",
    ).all(PROSPECTIVE_RULE_HASH) as unknown as ProspectiveEnrollmentRow[];
    const freezes = loadFreezes(db);
    const frozenKeys = new Set(freezes.map((f) => `${f.enrollment_id}:${f.window_periods}`));
    let freezeHead = freezes.length
      ? freezes[freezes.length - 1].row_hash : PROSPECTIVE_CHAIN_GENESIS;
    const poolById = new Map(pools.map((p) => [p.poolId, p]));
    const frozenCfg = frozenProspectiveConfig(config);
    const insertFreeze = db.prepare(
      `INSERT OR IGNORE INTO prospective_outcome_freezes
       (enrollment_id, window_periods, label, outcome_hash, recorded_at, prev_hash, row_hash)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const row of rows) {
      const pool = poolById.get(row.pool_id);
      if (!pool) continue;
      const hashed = prospectiveInputHash(pool, row.event_ts);
      if (!hashed || hashed.hash !== row.input_hash) continue; // flagged at readout, never frozen
      const features = computeFeatures(pool.candles, pool.snaps, PROSPECTIVE_CANDIDATE.baselinePeriods, 86400);
      const f = features.find((x) => x.timestamp === row.event_ts);
      if (!f || f.volumeBaseline === null) continue;
      for (const w of PROSPECTIVE_CANDIDATE.windowsPeriods) {
        if (frozenKeys.has(`${row.id}:${w}`)) continue;
        const windowEnd = row.event_ts + w * 86400;
        if (nowTs < windowEnd) continue;
        const outcome = prospectiveOutcome(pool, row.event_ts, w, f.volumeBaseline, f.volume, frozenCfg, nowTs);
        const boundPassed = nowTs > windowEnd + PROSPECTIVE_CANDIDATE.outcomeProvenanceBoundSeconds;
        if (outcome.label === "INCONCLUSIVE" && !boundPassed) continue;
        const fields: FreezeFields = {
          enrollment_id: row.id, window_periods: w, label: outcome.label,
          outcome_hash: outcome.hash, recorded_at: nowTs,
        };
        const rowHash = prospectiveFreezeHash(freezeHead, fields);
        const res = insertFreeze.run(fields.enrollment_id, fields.window_periods,
          fields.label, fields.outcome_hash, fields.recorded_at, freezeHead, rowHash,
        ) as unknown as { changes: number };
        if (res.changes > 0) { freezeHead = rowHash; frozenOutcomes++; }
      }
    }
  }
  return { enrolled, excluded, alreadyRecorded, frozenOutcomes };
}

function prospectiveStatsFromRegistry(
  db: DatabaseSync, config: AtlasConfig, nowTs: number,
): ProspectiveStats {
  const present = prospectiveRegistryPresent(db);
  const allRows = present
    ? db.prepare("SELECT * FROM prospective_enrollments ORDER BY id ASC")
      .all() as unknown as ProspectiveEnrollmentRow[]
    : [];
  const rows = allRows.filter((r) => r.rule_hash === PROSPECTIVE_RULE_HASH);
  const chain = verifyChain(allRows, (prev, r) => prospectiveRowHash(prev, r));
  const freezes = loadFreezes(db);
  const freezeChain = verifyChain(freezes, (prev, r) => prospectiveFreezeHash(prev, r));
  const freezeByKey = new Map(freezes.map((f) => [`${f.enrollment_id}:${f.window_periods}`, f]));
  const pools = loadPools(db, config, "day", nowTs, []);
  const poolById = new Map(pools.map((p) => [p.poolId, p]));
  const frozen = frozenProspectiveConfig(config);
  let flaggedInputMismatch = 0;
  const counted: { row: ProspectiveEnrollmentRow; obs: Observation }[] = [];
  const countedByPool = new Map<number, number[]>();
  for (const row of rows) {
    if (row.status !== "enrolled") continue;
    const pool = poolById.get(row.pool_id);
    const hashed = pool ? prospectiveInputHash(pool, row.event_ts) : null;
    const features = pool
      ? computeFeatures(pool.candles, pool.snaps, PROSPECTIVE_CANDIDATE.baselinePeriods, 86400)
      : [];
    const f = features.find((x) => x.timestamp === row.event_ts);
    const paramsHashOk = (() => {
      try {
        return createHash("sha256").update(JSON.stringify(JSON.parse(row.params_json))).digest("hex") === row.rule_hash
          && row.params_json === JSON.stringify(PROSPECTIVE_PARAMS);
      } catch { return false; }
    })();
    const firstSeen = pool ? Date.parse(pool.firstSeenAt) / 1000 : NaN;
    const armOk = f !== undefined && f.baselineMeanClose !== null && f.baselineMeanClose !== undefined
      && row.arm === (f.close > f.baselineMeanClose ? "candidate" : "plainSpike");
    const priorCounted = countedByPool.get(row.pool_id) ?? [];
    const separationOk = !priorCounted.some(
      (ts) => Math.abs(ts - row.event_ts) < PROSPECTIVE_CANDIDATE.episodeSeparationSeconds);
    if (!pool || !hashed || hashed.hash !== row.input_hash || row.pool_address !== pool.address
      || chain.badIds.has(row.id)
      || row.event_ts < PROSPECTIVE_CANDIDATE.startTs
      || row.enrolled_at > row.event_ts + PROSPECTIVE_CANDIDATE.enrollmentDeadlineSeconds
      || row.enrolled_at < row.event_ts + 86400
      || row.enrolled_at > nowTs + 300
      || row.provenance_ts > row.event_ts + PROSPECTIVE_CANDIDATE.provenanceEpsilonSeconds
      || !Number.isFinite(firstSeen)
      || firstSeen > row.event_ts + PROSPECTIVE_CANDIDATE.provenanceEpsilonSeconds
      || !paramsHashOk || !armOk || !separationOk
      || !f || f.volumeBaseline === null) {
      flaggedInputMismatch++;
      continue;
    }
    const labels = new Map<number, OutcomeLabel>();
    let freezeMismatch = false;
    for (const w of PROSPECTIVE_CANDIDATE.windowsPeriods) {
      const windowEnd = row.event_ts + w * 86400;
      if (nowTs < windowEnd) continue;
      const outcome = prospectiveOutcome(pool, row.event_ts, w, f.volumeBaseline, f.volume, frozen, nowTs);
      const freeze = freezeByKey.get(`${row.id}:${w}`);
      if (freeze) {
        if (freezeChain.badIds.has(freeze.id)
          || freeze.recorded_at < windowEnd || freeze.recorded_at > nowTs + 300
          || freeze.outcome_hash !== outcome.hash || freeze.label !== outcome.label) {
          freezeMismatch = true;
          break;
        }
        labels.set(w, freeze.label as OutcomeLabel);
      } else {
        labels.set(w, outcome.label);
      }
    }
    if (freezeMismatch) { flaggedInputMismatch++; continue; }
    countedByPool.set(row.pool_id, [...priorCounted, row.event_ts]);
    counted.push({
      row,
      obs: {
        group: row.arm === "candidate" ? "prospectiveCandidate" : "prospectivePlainSpike",
        poolId: row.pool_id, timestamp: row.event_ts, vlrState: "UNAVAILABLE",
        liquidityBand: "unknown", poolAgeBand: "unknown", liquidityUsd: null,
        poolAgeDays: null, baselineVolumeUsd: f.volumeBaseline,
        volumeAccel: f.volumeAccel, preTrend: null, pricePreTrendPct: null,
        volatilityPct: f.volatilityPct, priceChangePct: f.priceChangePct,
        close: f.close, baselineMeanClose: f.baselineMeanClose ?? null, labels,
      },
    });
  }
  const windows = PROSPECTIVE_CANDIDATE.windowsPeriods.map((w) => {
    const cand = counted.filter((c) => c.row.arm === "candidate").map((c) => c.obs);
    const plain = counted.filter((c) => c.row.arm === "plainSpike").map((c) => c.obs);
    const lift = computeLiftStats(cand, plain, w, {
      headline: false, timeframe: "day", windowSeconds: w * 86400,
    });
    const gateRates = (g: GroupWindowStats): GroupWindowStats => lift.sufficient ? g : {
      ...g,
      episodes: { ...g.episodes, survivalRate: null, wilson95: null },
    };
    return {
      windowPeriods: w,
      candidate: gateRates(groupWindowStats(cand, cand.length, w)),
      plainSpike: gateRates(groupWindowStats(plain, plain.length, w)),
      lift,
      barMet: lift.sufficient,
      verdict: lift.sufficient
        ? "BAR MET (enrollment-registered by event+2d, labels frozen; still not a headline until replicated)"
        : `INSUFFICIENT — counts only, no rates/lift printed (conclusive candidate=${lift.conclusiveSignal}, plain spike=${lift.conclusiveControl}, pools candidate=${lift.signalPools}, plain=${lift.controlPools}; need >=${MIN_CONCLUSIVE_EPISODES}/${MIN_CONCLUSIVE_EPISODES} and >=${MIN_CLUSTER_POOLS}/${MIN_CLUSTER_POOLS} per side AND non-degenerate pool-cluster + time-block CIs)`,
    };
  });
  return {
    frozenAt: PROSPECTIVE_CANDIDATE.frozenAt,
    startTs: PROSPECTIVE_CANDIDATE.startTs,
    definition: PROSPECTIVE_CANDIDATE.definition,
    ruleHash: PROSPECTIVE_RULE_HASH,
    params: { ...PROSPECTIVE_PARAMS },
    registry: {
      enrolled: rows.filter((r) => r.status === "enrolled").length,
      excluded: rows.filter((r) => r.status === "excluded").length,
      flaggedInputMismatch,
      registryPresent: present,
      frozenOutcomes: freezes.length,
      chainHead: chain.head,
      freezeChainHead: freezeChain.head,
      anchorNote: PROSPECTIVE_ANCHOR_NOTE,
    },
    survivorshipCaveat: PROSPECTIVE_SURVIVORSHIP_CAVEAT,
    windows,
  };
}

/** Standalone prospective readout (CLI `atlas prospective` enrolls/freezes
 * first on its write path, then reads the registry; honesty/status read only). */
export function prospectiveCandidateStats(
  db: DatabaseSync, config: AtlasConfig, nowTs: number,
): ProspectiveStats {
  return prospectiveStatsFromRegistry(db, config, nowTs);
}

export function timeframePopulationStats(
  db: DatabaseSync, config: AtlasConfig, timeframe: Timeframe, nowTs: number,
): TimeframePopulationStats {
  const params = timeframeParams(config, timeframe);
  const signals = db.prepare("SELECT * FROM signals WHERE timeframe = ? ORDER BY detected_at ASC, id ASC")
    .all(timeframe) as unknown as SignalRow[];
  const pools = loadPools(db, config, timeframe, nowTs, signals);
  const poolById = new Map(pools.map((p) => [p.poolId, p]));
  const isCurrent = (s: SignalRow): boolean => poolById.get(s.pool_id)?.detectedAt.has(s.detected_at) ?? false;
  const currentSignals = signals.filter(isCurrent);
  const episodes = clusterEpisodes(currentSignals);
  let corruptSignals = 0;
  let staleSignals = 0;
  const recomputed = new Map<string, OutcomeLabel>();
  for (const s of signals) {
    try { parseEvidence(s.evidence_json, s.id); }
    catch { corruptSignals++; continue; }
    if (!isCurrent(s)) { staleSignals++; continue; }
    const pool = poolById.get(s.pool_id);
    if (!pool) continue;
    // Single baseline vintage (A-11): the recomputed feature at the
    // signal timestamp — the same baseline the group surfaces use.
    // Stored-evidence baselines are historical record (replay/report),
    // never mixed into population rates.
    const feature = pool.features.find((f) => f.timestamp === s.detected_at);
    if (!feature) continue;
    for (const w of params.evaluationWindowsPeriods) {
      const windowEnd = s.detected_at + w * params.periodSeconds;
      if (nowTs < windowEnd) continue;
      recomputed.set(`${s.id}:${w}`, evaluateOutcome(s.detected_at, feature.volume,
        windowSlice(pool.candles, s.detected_at, windowEnd),
        pool.snaps.filter((x) => x.timestamp > s.detected_at && x.timestamp <= windowEnd),
        w, config, timeframe,
        { baselineVolumeUsd: feature.volumeBaseline, evaluationVersion: config.evaluationVersion, nowTs }).label);
    }
  }
  const built = buildObservations(pools, config, timeframe, nowTs);
  const observations = built.groups;
  const vlrStates: Record<VlrState, number> = { PASS: 0, FAIL: 0, UNAVAILABLE: 0 };
  for (const o of observations.signal) vlrStates[o.vlrState]++;
  const maxWindow = Math.max(...params.evaluationWindowsPeriods);
  const windows = params.evaluationWindowsPeriods.map((w) => {
    const windowSeconds = w * params.periodSeconds;
    // Symmetric estimand per window: onset outcome, non-overlapping
    // episodes separated by >= the evaluation window, every group.
    const sampled: Record<ControlGroup, Observation[]> = {
      signal: episodeOnsets(observations.signal, timeframe, windowSeconds),
      ordinary: sampleNonOverlapping(observations.ordinary, windowSeconds),
      priceMovedSpike: episodeOnsets(observations.priceMovedSpike, timeframe, windowSeconds),
    };
    const rawLabels = signals.map((s) => recomputed.get(`${s.id}:${w}`)).filter((l): l is OutcomeLabel => l !== undefined);
    const episodeLabels: OutcomeLabel[] = [];
    for (const e of episodes) {
      for (const id of e.signalIds) {
        const l = recomputed.get(`${id}:${w}`);
        if (l !== undefined) { episodeLabels.push(l); break; }
      }
    }
    const rawPools = new Set(signals.filter((sg) => {
      const l = recomputed.get(`${sg.id}:${w}`);
      return l === "SURVIVED" || l === "DEAD_END";
    }).map((sg) => sg.pool_id)).size;
    const raw = gatePatternStats(patternStats(rawLabels), rawPools);
    const episodeStats = gatePatternStats(patternStats(episodeLabels), rawPools);
    const groups: Record<ControlGroup, GroupWindowStats> = {
      signal: groupWindowStats(sampled.signal, observations.signal.length, w),
      ordinary: groupWindowStats(sampled.ordinary, observations.ordinary.length, w),
      priceMovedSpike: groupWindowStats(sampled.priceMovedSpike, observations.priceMovedSpike.length, w),
    };
    const nullStats = {
      ...groups.ordinary.episodes,
      eligibleCandles: observations.ordinary.filter((o) => o.labels.has(w)).length,
    };
    const liftOpts = { timeframe, windowSeconds };
    const liftVsPriceMoved = computeLiftStats(sampled.signal, sampled.priceMovedSpike, w, { ...liftOpts, headline: true });
    const liftVsOrdinary = computeLiftStats(sampled.signal, sampled.ordinary, w, { ...liftOpts, headline: false });
    // Matched on conclusive sampled episodes only (balance describes the
    // analysed sample; discard/common-support reported, H-3).
    const conclusiveObs = (obs: Observation[]): Observation[] =>
      obs.filter((o) => o.labels.get(w) === "SURVIVED" || o.labels.get(w) === "DEAD_END");
    const matchOpts = { baselineSeconds: params.baselinePeriods * params.periodSeconds, windowSeconds };
    const matchedOrdinary = matchControlsOptimal(conclusiveObs(sampled.signal), conclusiveObs(sampled.ordinary), matchOpts);
    const matchedPriceMoved = matchControlsOptimal(conclusiveObs(sampled.signal), conclusiveObs(sampled.priceMovedSpike), matchOpts);
    const matchedVsOrdinary = matchedLiftStats(matchedOrdinary, conclusiveObs(sampled.signal).length, w, { ...liftOpts, headline: false, comparator: "ordinary" });
    const matchedVsPriceMoved = matchedLiftStats(matchedPriceMoved, conclusiveObs(sampled.signal).length, w, { ...liftOpts, headline: false, comparator: "priceMoved" });
    // H-1 sensitivity: alternative separation + phase shift.
    const ordinarySensitivity: OrdinarySensitivity[] = [
      { label: "separation=2x window", separationSeconds: 2 * windowSeconds, phaseOffsetSeconds: 0 },
      { label: "phase-shifted half window", separationSeconds: windowSeconds, phaseOffsetSeconds: Math.floor(windowSeconds / 2) },
    ].map((s) => {
      const alt = sampleNonOverlapping(observations.ordinary, s.separationSeconds, s.phaseOffsetSeconds);
      const stats = groupWindowStats(alt, observations.ordinary.length, w);
      return {
        ...s,
        episodeCount: stats.episodeCount,
        conclusive: stats.episodes.conclusive,
        survivalRate: stats.conclusivePools >= MIN_CLUSTER_POOLS ? stats.episodes.survivalRate : null,
        liftVsOrdinary: computeLiftStats(sampled.signal, alt, w, { ...liftOpts, headline: false }),
      };
    });
    // Frozen-cutoff temporal holdout with purge + embargo (A-9).
    const walkForward: WalkForwardSplit[] = (["train", "validation"] as const).map((split) => {
      const inSplit = (o: Observation): boolean => split === "train"
        ? o.timestamp + windowSeconds <= HOLDOUT_CUTOFF_TS
        : o.timestamp >= HOLDOUT_CUTOFF_TS + windowSeconds;
      const splitObs = Object.fromEntries((Object.keys(sampled) as ControlGroup[]).map((g) => [
        g, sampled[g].filter(inSplit),
      ])) as Record<ControlGroup, Observation[]>;
      const splitGroups = Object.fromEntries((Object.keys(sampled) as ControlGroup[]).map((g) => [
        g, gatePatternStats(
          patternStats(splitObs[g].map((o) => o.labels.get(w)).filter((l): l is OutcomeLabel => l !== undefined)),
          new Set(conclusive(splitObs[g], w).map((r) => r.poolId)).size),
      ])) as Record<ControlGroup, PatternStats>;
      const liftOrd = computeLiftStats(splitObs.signal, splitObs.ordinary, w, { ...liftOpts, headline: false });
      const liftPm = computeLiftStats(splitObs.signal, splitObs.priceMovedSpike, w, { ...liftOpts, headline: false });
      const purged = (Object.keys(sampled) as ControlGroup[])
        .reduce((n, g) => n + sampled[g].filter((o) =>
          o.timestamp + windowSeconds > HOLDOUT_CUTOFF_TS
          && o.timestamp < HOLDOUT_CUTOFF_TS + windowSeconds).length, 0);
      return {
        split,
        groups: splitGroups,
        liftVsOrdinaryPp: liftOrd.liftPp,
        liftVsPriceMovedPp: liftPm.liftPp,
        liftVsOrdinary: liftOrd,
        liftVsPriceMoved: liftPm,
        purgedEpisodes: purged,
        sufficient: liftPm.sufficient,
      };
    });
    const strata: StratumStats[] = [];
    for (const dimension of ["vlrState", "liquidityBand", "poolAgeBand"] as const) {
      const keys = [...new Set(sampled.signal.map((o) => o[dimension]))].sort();
      for (const key of keys) {
        const inStratum = sampled.signal.filter((o) => o[dimension] === key);
        const stats = patternStats(inStratum.map((o) => o.labels.get(w))
          .filter((l): l is OutcomeLabel => l !== undefined));
        const stratumPools = new Set(conclusive(inStratum, w).map((r) => r.poolId)).size;
        strata.push({
          dimension, key, stats: gatePatternStats(stats, stratumPools), pools: stratumPools,
          sufficient: stats.conclusive >= MIN_CONCLUSIVE_EPISODES && stratumPools >= MIN_CLUSTER_POOLS,
        });
      }
    }
    return {
      windowPeriods: w, raw, episodes: episodeStats,
      episodeCount: episodes.length, signalCount: currentSignals.length,
      nullBaseline: nullStats,
      liftPp: liftVsOrdinary.liftPp,
      episodeLiftPp: liftVsOrdinary.liftPp,
      groups,
      headline: { comparator: "priceMovedSpike" as const, primaryWindow: w === maxWindow, lift: liftVsPriceMoved },
      liftVsOrdinary, liftVsPriceMoved,
      matchedVsOrdinary, matchedVsPriceMoved,
      ordinarySensitivity, walkForward, strata,
      // True count (F-A2): every lift AND rate object computed this
      // window — 4 lifts (vs ordinary/price-moved + 2 matched) + 6 group/
      // raw/episode/null rates + sensitivity (lift+rate each) + holdout
      // (2 lifts + 3 group rates per split) + strata rates; prospective
      // (lift + 2 rates per window) allocated to the primary daily window.
      comparisonsComputed: 4 + 6 + ordinarySensitivity.length * 2
        + walkForward.length * 5 + strata.length
        + (timeframe === "day" && w === maxWindow
          ? PROSPECTIVE_CANDIDATE.windowsPeriods.length * 3 : 0),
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
  const signalPools = new Set(signals.map((s) => s.pool_id)).size;
  const ruler = rulerForEvaluationVersion(config.evaluationVersion);
  return {
    timeframe, signalCount: signals.length, currentSignalCount: currentSignals.length,
    staleSignals, episodeCount: episodes.length,
    episodeGapSeconds: EPISODE_GAP_SECONDS[timeframe], windows, corruptSignals,
    excavationCoverage: {
      poolsWithCandles, excavatedPools, staleExcavationPools, signalPools,
      controlPools: pools.length,
    },
    rules: {
      survivalMinVolumeUsd: config.survivalMinVolumeUsd,
      survivalRelativeVolumePct: config.survivalRelativeVolumePct,
      survivalMinLiquidityUsd: config.survivalMinLiquidityUsd,
      evaluationVersion: config.evaluationVersion,
      ruler: ruler === "pre-event-baseline"
        ? "post-event mean volume >= pre-event baseline mean AND >= survival floor; latest observed liquidity >= minimum where observed"
        : `LEGACY ruler: post-event mean volume >= ${config.survivalRelativeVolumePct}% of event volume AND >= survival floor; latest observed liquidity >= minimum where observed`,
      baselineVintage: "recomputed current final-observed candles (single vintage for raw/episode/group surfaces; stored evidence baseline is historical record only)",
      snapshotMaxAgeSeconds: SNAPSHOT_MAX_AGE_SECONDS,
    },
    vlrStates,
    walkForwardCutoff: HOLDOUT_CUTOFF_TS,
    holdoutFrozenAt: HOLDOUT_FROZEN_AT,
    minSample: {
      minConclusiveEpisodes: MIN_CONCLUSIVE_EPISODES,
      minClusterPools: MIN_CLUSTER_POOLS,
      bootstrapReps: BOOTSTRAP_REPS,
      bootstrapSeed: BOOTSTRAP_SEED,
    },
    prospective: timeframe === "day" ? prospectiveStatsFromRegistry(db, config, nowTs) : null,
    spikeDetectorNote: SPIKE_DETECTOR_NOTE,
    mechanicalBiasNote: MECHANICAL_BIAS_NOTE,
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

/* ------------------------------------------------------------------ */
/* Formatting + honesty report                                         */
/* ------------------------------------------------------------------ */

const pct = (x: number | null): string => (x === null ? "n/a" : `${(x * 100).toFixed(1)}%`);
const liftStr = (x: number | null): string =>
  x === null ? "n/a" : `${x >= 0 ? "+" : ""}${x.toFixed(1)}pp`;

/** Insufficient lifts are NEVER printed numerically (A-13): the verdict
 * carries counts only. Sufficient lifts show pool-cluster CI plus the
 * time-block sensitivity CI; "excludes 0" needs both. */
const liftCiStr = (l: LiftStats): string => {
  if (!l.sufficient || l.liftPp === null) return `INSUFFICIENT — lift not printed (${l.verdict})`;
  const pool = l.ci95Pp ? `pool-cluster 95% CI [${liftStr(l.ci95Pp.lower)} to ${liftStr(l.ci95Pp.upper)}]` : "no CI";
  const block = l.ci95TimeBlockPp
    ? `time-block 95% CI [${liftStr(l.ci95TimeBlockPp.lower)} to ${liftStr(l.ci95TimeBlockPp.upper)}]`
    : "time-block CI n/a";
  return `${liftStr(l.liftPp)} (${pool}; ${block}${l.bothCisExcludeZero ? "; both exclude 0 — still not conclusive under a global single-regime shock, which defeats both CIs" : "; CIs do not both exclude 0"})`;
};

export function formatProspectiveStats(p: ProspectiveStats): string[] {
  const lines = [
    `Prospective candidate (frozen ${p.frozenAt}, rule_hash=${p.ruleHash.slice(0, 12)}…, enrollment-registry membership only, episodes on/after ${new Date(p.startTs * 1000).toISOString().slice(0, 10)} UTC; never headline before the bar): ${p.definition}`,
    `  registry: enrolled=${p.registry.enrolled}, excluded=${p.registry.excluded}, flagged mismatch=${p.registry.flaggedInputMismatch}, frozen outcomes=${p.registry.frozenOutcomes}, chainHead=${p.registry.chainHead?.slice(0, 12) ?? "none"}…, freezeChainHead=${p.registry.freezeChainHead?.slice(0, 12) ?? "none"}…${p.registry.registryPresent ? "" : " (registry table absent — pre-v7 DB opened read-only; enroll via a write command)"}`,
    `  ${p.registry.anchorNote}`,
    `  ${p.survivorshipCaveat}`,
  ];
  for (const w of p.windows) {
    if (!w.barMet) {
      // Counts only below the bar (P-3): no per-side rates, no lift.
      lines.push(
        `  ${w.windowPeriods}d: candidate conclusive n=${w.candidate.episodes.conclusive} (episodes=${w.candidate.episodeCount}, pools=${w.candidate.conclusivePools})`
        + ` vs plain spike conclusive n=${w.plainSpike.episodes.conclusive} (episodes=${w.plainSpike.episodeCount}, pools=${w.plainSpike.conclusivePools})`
        + ` · INSUFFICIENT — counts only, rates/lift not printed · ${w.verdict}`,
      );
    } else {
      lines.push(
        `  ${w.windowPeriods}d: candidate ${pct(w.candidate.episodes.survivalRate)} (conclusive n=${w.candidate.episodes.conclusive}, pools=${w.candidate.conclusivePools})`
        + ` vs plain spike ${pct(w.plainSpike.episodes.survivalRate)} (conclusive n=${w.plainSpike.episodes.conclusive}, pools=${w.plainSpike.conclusivePools})`
        + ` · lift ${liftCiStr(w.lift)} · ${w.verdict}`,
      );
    }
  }
  return lines;
}

/** Human lines for one timeframe's population statistics. Headline
 * comparator first (price-moved spikes); ordinary demoted with the
 * mechanical-bias warning (H-2). */
export function formatPopulationStats(stats: TimeframePopulationStats): string[] {
  const gapLabel = stats.timeframe === "day" ? "7d" : "24h";
  const lines = [
    `${stats.timeframe}: ${stats.currentSignalCount} current signals in ${stats.episodeCount} chained episodes (same pool, gap <= ${gapLabel}); VLR states PASS=${stats.vlrStates.PASS} FAIL=${stats.vlrStates.FAIL} UNAVAILABLE=${stats.vlrStates.UNAVAILABLE}${stats.staleSignals ? `; ${stats.staleSignals} stale stored signal(s) excluded from all groups` : ""}`,
    `  ${SPIKE_DETECTOR_NOTE}`,
    `  rules (recomputed, ${stats.rules.evaluationVersion}): ${stats.rules.ruler} (floor $${stats.rules.survivalMinVolumeUsd}, liquidity $${stats.rules.survivalMinLiquidityUsd}); baseline vintage: ${stats.rules.baselineVintage}; liquidity snapshot recency limit ${stats.rules.snapshotMaxAgeSeconds / 86400}d (older = unknown band / VLR unavailable); controls from all ${stats.excavationCoverage.controlPools} pools with candles; excavation coverage ${stats.excavationCoverage.excavatedPools}/${stats.excavationCoverage.poolsWithCandles} pools${stats.excavationCoverage.staleExcavationPools ? `; ${stats.excavationCoverage.staleExcavationPools} pool(s) with STALE excavation coverage (final candles changed since excavation — not counted as covered)` : ""}${stats.corruptSignals ? `; ${stats.corruptSignals} corrupt-evidence signal(s) excluded` : ""}`,
    `  estimand (all groups): onset outcome of non-overlapping episodes separated by >= the evaluation window; ordinary controls sampled deterministically across calendar time (no dense chaining); headline comparator = price-moved spikes; ordinary lift is NON-HEADLINE (mechanical bias, see honesty limits). Primary estimand predeclared: headline lift at the longest window; other lifts are secondary/sensitivity (multiplicity counted per window).`,
  ];
  for (const w of stats.windows) {
    const g = w.groups;
    // Rates gated by min-n (A-13): below the bar, counts only.
    const rate = (x: GroupWindowStats): string =>
      x.episodes.conclusive >= MIN_CONCLUSIVE_EPISODES && x.conclusivePools >= MIN_CLUSTER_POOLS
        ? pct(x.episodes.survivalRate) : "INSUFFICIENT (rate not printed)";
    lines.push(
      `  ${windowLabel(stats.timeframe, w.windowPeriods)} episodes: signal ${rate(g.signal)} (n=${g.signal.episodes.conclusive}/${g.signal.episodeCount} eps, pools=${g.signal.conclusivePools})`
      + ` · price-moved spike ${rate(g.priceMovedSpike)} (n=${g.priceMovedSpike.episodes.conclusive}/${g.priceMovedSpike.episodeCount} eps, pools=${g.priceMovedSpike.conclusivePools})`
      + ` · ordinary ${rate(g.ordinary)} (n=${g.ordinary.episodes.conclusive}/${g.ordinary.episodeCount} sampled eps from ${g.ordinary.observationCount} eligible candles, pools=${g.ordinary.conclusivePools})`,
    );
    lines.push(
      `    HEADLINE lift vs price-moved spikes${w.headline.primaryWindow ? " (primary window)" : ""}: ${liftCiStr(w.liftVsPriceMoved)}`,
    );
    lines.push(
      `    non-headline lift vs ordinary (mechanically biased upward, +22.4pp under stationary null — do not headline): ${liftCiStr(w.liftVsOrdinary)}`
      + ` · sensitivity: ${w.ordinarySensitivity.map((s) => `${s.label}: ordinary ${s.conclusive >= MIN_CONCLUSIVE_EPISODES ? pct(s.survivalRate) : "INSUFFICIENT (rate not printed)"} (n=${s.conclusive}/${s.episodeCount} eps), lift ${s.liftVsOrdinary.sufficient ? liftStr(s.liftVsOrdinary.liftPp) : "INSUFFICIENT"}`).join(" · ")}`,
    );
    const matchedLine = (label: string, m: MatchedLiftStats): string =>
      `${label} ${liftCiStr(m)} (pairs=${m.matchedPairs}, unmatched=${m.unmatchedSignals}, match rate ${pct(m.matchRate)}, discard ${pct(m.discardRate)}, common support ${m.commonSupport.withCandidate}/${m.commonSupport.signalConsidered} signals had a retained candidate, max |SMD| pre=${m.maxAbsSmdPre?.toFixed(2) ?? "n/a"} post=${m.maxAbsSmdPost?.toFixed(2) ?? "n/a"} balance ${m.balanceAchieved ? "achieved" : "NOT achieved"}, candidate cap ${m.candidateCap}${m.capBinding ? ` BINDING (${m.truncatedSignals} signals truncated; optimal within retained graph only)` : " not binding"}, separation same-pool before=${m.separationStrata.samePoolBefore} after=${m.separationStrata.samePoolAfter} other-pool=${m.separationStrata.otherPool})`;
    lines.push(
      `    matched sensitivity (optimal within retained candidate graph, exact liquidity/age strata incl. unknown-only-unknown, calipers on baseline/accel/pre-trend; <=30d, same-pool separation > baseline+window): ${matchedLine("vs ordinary — NON-HEADLINE, NOT selection-adjusted (AR(0.7) null manufactures +11.7/+12.5pp; live number uninterpretable)", w.matchedVsOrdinary)} · ${matchedLine("vs price-moved (non-headline sensitivity)", w.matchedVsPriceMoved)}`,
    );
    const wf = w.walkForward.map((s) =>
      `${s.split} signal ${s.groups.signal.conclusive >= MIN_CONCLUSIVE_EPISODES ? pct(s.groups.signal.survivalRate) : "INSUFFICIENT (rate not printed)"} (n=${s.groups.signal.conclusive}) lift vs price-moved ${s.liftVsPriceMoved.sufficient ? liftStr(s.liftVsPriceMovedPp) : "INSUFFICIENT"}, vs ordinary ${s.liftVsOrdinary.sufficient ? liftStr(s.liftVsOrdinaryPp) : "INSUFFICIENT"} (purged ${s.purgedEpisodes})`,
    ).join(" · ");
    lines.push(
      `    temporal holdout (frozen cutoff ${new Date(stats.walkForwardCutoff * 1000).toISOString().slice(0, 10)}, frozen ${stats.holdoutFrozenAt}, purge train windows crossing cutoff, embargo one window, frozen rule — nothing trained): ${wf}`,
    );
    const strata = w.strata.map((s) => s.sufficient
      ? `${s.dimension}=${s.key} ${pct(s.stats.survivalRate)}${s.stats.wilson95 ? ` [${pct(s.stats.wilson95.lower)}–${pct(s.stats.wilson95.upper)}]` : ""} (n=${s.stats.conclusive}, pools=${s.pools})`
      : `${s.dimension}=${s.key} INSUFFICIENT (n=${s.stats.conclusive}, pools=${s.pools}; rate not printed)`,
    ).join(" · ");
    if (strata) lines.push(`    signal strata (Wilson CI + min-n gate; VLR FAIL stratum is structurally impossible for signals — FAIL blocks detection): ${strata}`);
    lines.push(`    multiplicity: ${w.comparisonsComputed} lift/rate comparisons computed this window; only the predeclared primary (headline, longest window) is headlineable.`);
  }
  if (stats.prospective) lines.push(...formatProspectiveStats(stats.prospective).map((l) => `  ${l}`));
  return lines;
}

export interface HonestyReport {
  counts: Record<string, number>;
  byTimeframe: ReturnType<typeof dbStatsByTimeframe>;
  vlrCoverage: { nonNull: number; totalSignals: number; pct: number | null; states: Record<VlrState, number> };
  corruptEvidence: number;
  signalsWithoutOutcomes: Record<Timeframe, number>;
  missingElapsedWindows: Record<Timeframe, number>;
  population: Record<Timeframe, TimeframePopulationStats>;
  prospective: ProspectiveStats | null;
  rawRetention: { maxRawResponses: number; maxRawFiles: number };
  selectionBias: string;
  spikeDetectorNote: string;
  mechanicalBiasNote: string;
  knownLimits: string[];
}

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
  const population = populationStats(db, config, nowTs);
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
    population,
    prospective: population.day.prospective,
    rawRetention: { maxRawResponses: MAX_RAW_RESPONSES, maxRawFiles: MAX_RAW_FILES },
    selectionBias: SELECTION_BIAS_NOTE,
    spikeDetectorNote: SPIKE_DETECTOR_NOTE,
    mechanicalBiasNote: MECHANICAL_BIAS_NOTE,
    knownLimits: [
      SPIKE_DETECTOR_NOTE,
      MECHANICAL_BIAS_NOTE,
      "No historical liquidity: OHLCV backfill carries no reserve history, so VLR is null unless a fresh (<=7d) snapshot existed at/before the event — never estimated. Unknown liquidity/age is its own matching stratum, never claimed same-band; missingness shares are in the matched balance table (known counts per covariate).",
      "Episodes are non-overlapping per pool (separation >= evaluation window) and lift CIs are pool-cluster bootstraps with a time-block sensitivity CI; a global single-regime shock defeats BOTH CIs (0% coverage in oracle), so both-exclude-0 is not conclusive proof under one-regime live data.",
      "atlas-eval/2.0.0 ruler: post-event mean vs PRE-EVENT baseline. Legacy-ruler outcomes (<=1.4.0, % of event volume) are kept versioned and are not comparable to 2.0.0 rates. The ruler is a function of the stamped evaluation version everywhere.",
      "Matched controls are NON-HEADLINE sensitivity only: matched-vs-ordinary is NOT selection-adjusted (accel support disjoint; AR(0.7) autocorrelated-volume null manufactures +11.7/+12.5pp, common-shock +6.8/+8.6pp) and live matched-vs-ordinary numbers are uninterpretable as lift evidence. Optimal assignment within retained candidate graph (cap disclosed when binding), exact strata, calipers over eligible rows only, standard pooled-SD SMD; balance achieved only if max |SMD| post <= 0.1, otherwise the balance claim is withdrawn.",
      `Minimum-sample policy: lifts with <${MIN_CONCLUSIVE_EPISODES} conclusive episodes per side or <${MIN_CLUSTER_POOLS} pools per side are INSUFFICIENT, the lift is not printed numerically, and strata below the same bar print no rate.`,
      "Temporal holdout cutoff is frozen (2026-12-01, frozen 2026-12-24) with purge/embargo; part of its validation period was already observed at freeze time, so it is not pristine. The prospective candidate leg is enrollment-registry based (schema v8): hash-chained membership fixed by event+2d with first-seen/input provenance <= event+1d, rule+params+inputs hashed, backfill/VLR-FAIL recorded excluded, outcome labels frozen with bounded-provenance (<= window-end+7d) input fingerprints in a second chain, any mismatch flagged/excluded, counts only below its bar. " + PROSPECTIVE_ANCHOR_NOTE + " " + PROSPECTIVE_SURVIVORSHIP_CAVEAT,
      "Chain-density asymmetry: sparse spike groups chain-then-thin while ordinary controls grid-sample, so episode counts are not directly comparable densities; estimand is onset outcome per non-overlapping episode in both cases.",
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
  lines.push(`VLR-acceleration coverage: ${r.vlrCoverage.nonNull}/${r.vlrCoverage.totalSignals} signals have non-null VLR acceleration (${r.vlrCoverage.pct === null ? "n/a" : r.vlrCoverage.pct.toFixed(1) + "%"}); VLR states PASS=${r.vlrCoverage.states.PASS} FAIL=${r.vlrCoverage.states.FAIL} UNAVAILABLE=${r.vlrCoverage.states.UNAVAILABLE} — UNAVAILABLE means no fresh liquidity snapshot at/before the event, gate skipped, not passed`);
  lines.push(`Signals without any outcome: day=${r.signalsWithoutOutcomes.day}, hour=${r.signalsWithoutOutcomes.hour} (recent signals whose windows have not elapsed yet are expected here)`);
  lines.push(`Elapsed windows missing an outcome: day=${r.missingElapsedWindows.day}, hour=${r.missingElapsedWindows.hour} (non-zero = run \`atlas evaluate\`, which covers both timeframes)`);
  if (r.corruptEvidence) lines.push(`Corrupt evidence rows: ${r.corruptEvidence} signal(s) excluded from recomputed stats`);
  lines.push("Survival: HEADLINE comparator is price-moved spikes (ordinary lift is non-headline, mechanically biased); non-overlapping episodes, matched lift + balance, pool-cluster + time-block CIs, frozen-cutoff holdout, strata, prospective candidate (recomputed under current evaluation version; see per-timeframe rule line):");
  for (const tf of ["day", "hour"] as const) lines.push(...formatPopulationStats(r.population[tf]).map((l) => `  ${l}`));
  lines.push(r.selectionBias);
  lines.push("Known limits:");
  for (const l of r.knownLimits) lines.push(`  - ${l}`);
  return lines.join("\n");
}
