import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  openDb, upsertPool, insertCandles, insertSignal, insertSnapshot, upsertOutcome,
  getOutcomes, fingerprintOutcomeInputs, clampIngestedAt, utcNow, type CandleRow,
} from "../src/db.js";
import { DEFAULT_CONFIG, rulerForEvaluationVersion, validateConfig } from "../src/config.js";
import { detectSignals, evaluateOutcome, isFinalObserved } from "../src/engine.js";
import { computeFeatures, SNAPSHOT_MAX_AGE_SECONDS } from "../src/features.js";
import { evaluatePendingOutcomes } from "../src/evaluate.js";
import { buildCandidates } from "../src/matches.js";
import { replaySignal } from "../src/replay.js";
import { buildLlmPayload } from "../src/llm.js";
import { createAtlasServer } from "../src/web.js";
import {
  sampleNonOverlapping, matchControlsOptimal, computeLiftStats, mulberry32,
  clusterBootstrapLiftCi, timeBlockBootstrapLiftCi, timeframePopulationStats,
  formatPopulationStats, honestyReport, formatHonestyReport,
  HOLDOUT_CUTOFF_TS, PROSPECTIVE_CANDIDATE, enrollProspectiveEpisodes, type Observation,
} from "../src/stats.js";
import { FIXTURE_START_TS } from "./fixture.js";

const DAY = 86400;
const T0 = FIXTURE_START_TS; // 2025-12-01
const iso = (ts: number) => new Date(ts * 1000).toISOString();

function tempDb() {
  const dir = mkdtempSync(join(tmpdir(), "atlas-v18-"));
  const dbPath = join(dir, "test.db");
  return { dir, dbPath, db: openDb({ ...DEFAULT_CONFIG, dbPath }) };
}

const candle = (pool_id: number, ts: number, volume: number, close = 1.01): Omit<CandleRow, "id"> => ({
  pool_id, timeframe: "day", timestamp: ts, open: 1, high: Math.max(1.02, close), low: 0.99,
  close, volume, source: "test", ingested_at: iso(ts + DAY),
});

const evidence = (volume: number, baseline = 1000) => JSON.stringify({
  feature: {
    volume, volumeBaseline: baseline, volumeAccel: volume / baseline, priceChangePct: 1,
    volatilityPct: 2, vlr: null, vlrAccel: null, completeness: 1, baselineCount: 14,
  },
  thresholds: { volumeAccelMultiplier: 3, vlrMultiplier: 3, priceChangeCapPct: 10, minCompleteness: 0.8, minBaselineCandles: 14 },
  liquidityNote: "", interpretation: "",
});

function obs(patch: Partial<Observation>): Observation {
  return {
    group: "ordinary", poolId: 1, timestamp: T0, vlrState: "UNAVAILABLE",
    liquidityBand: "unknown", poolAgeBand: "unknown", liquidityUsd: null, poolAgeDays: null,
    baselineVolumeUsd: 1000, volumeAccel: 1, preTrend: 0, pricePreTrendPct: 0,
    volatilityPct: 2, priceChangePct: 1, close: 1.01, baselineMeanClose: 1,
    labels: new Map([[7, "SURVIVED"]]),
    ...patch,
  };
}

test("v1.8 H-1: 185 dense ordinary candles sample across history, never collapse to first candle", () => {
  const dense = Array.from({ length: 185 }, (_, d) => obs({ poolId: 1, timestamp: T0 + d * DAY }));
  const sampled = sampleNonOverlapping(dense, 7 * DAY);
  // Exact numeric expectation (mutant-killing): days 0,7,...,182.
  assert.equal(sampled.length, 27);
  assert.equal(sampled[0].timestamp, T0);
  assert.equal(sampled[sampled.length - 1].timestamp, T0 + 182 * DAY);
  for (let i = 1; i < sampled.length; i++) {
    assert.ok(sampled[i].timestamp - sampled[i - 1].timestamp >= 7 * DAY);
  }
  // Sensitivity shapes differ deterministically.
  assert.equal(sampleNonOverlapping(dense, 14 * DAY).length, 14);
  const phase = sampleNonOverlapping(dense, 7 * DAY, Math.floor(7 * DAY / 2));
  assert.equal(phase[0].timestamp, T0 + 4 * DAY);
  assert.equal(phase.length, 26);
  // Hourly sibling: 185 hourly candles, 72h separation.
  const hourly = Array.from({ length: 185 }, (_, h) => obs({ poolId: 1, timestamp: T0 + h * 3600 }));
  assert.equal(sampleNonOverlapping(hourly, 72 * 3600).length, 3);
});

test("v1.8 H-2 oracle: stationary null — headline ~zero, raw ordinary bias reproduced, matched ordinary ~zero", () => {
  // Known truth: iid lognormal volumes, no post effect, price-moved flag
  // independent of volume. Any signal-vs-price-moved lift is noise; raw
  // signal-vs-ordinary lift is the mechanical ruler bias; covariate
  // matching on baseline/accel/pre-trend must remove it.
  const { dir, db } = tempDb();
  try {
    const start = Math.floor(Date.UTC(2025, 0, 1) / 1000);
    const rand = mulberry32(20261224);
    const gauss = () => {
      let u = 0, v = 0;
      while (!u) u = rand();
      while (!v) v = rand();
      return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
    };
    for (let p = 0; p < 60; p++) {
      const pool = upsertPool(db, { network: "solana", pool_address: `ORACLE${p}` });
      const rows: Omit<CandleRow, "id">[] = [];
      for (let d = 0; d < 220; d++) {
        const close = rand() < 0.5 ? 1.15 : 1.02;
        rows.push(candle(pool.id, start + d * DAY, 10000 * Math.exp(gauss()), close));
      }
      insertCandles(db, rows);
      const detected = detectSignals(`ORACLE${p}`, rows.map((r, i) => ({ ...r, id: i + 1 })),
        [], DEFAULT_CONFIG, "day", start + 220 * DAY);
      for (const det of detected) {
        insertSignal(db, {
          pool_id: pool.id, signal_type: "UNUSUAL_TURNOVER", timeframe: "day",
          detected_at: det.detectedAt, baseline_value: det.baselineValue,
          observed_value: det.observedValue, price_change_pct: det.priceChangePct,
          evidence_json: JSON.stringify(det.evidence),
          engine_version: DEFAULT_CONFIG.engineVersion, created_at: utcNow(),
        });
      }
    }
    const stats = timeframePopulationStats(db, DEFAULT_CONFIG, "day", start + 220 * DAY);
    const w7 = stats.windows[0];
    // Headline (price-moved): sufficient, near zero, CI includes 0.
    assert.equal(w7.headline.comparator, "priceMovedSpike");
    assert.equal(w7.liftVsPriceMoved.sufficient, true);
    assert.ok(Math.abs(w7.liftVsPriceMoved.liftPp ?? 99) < 8,
      `headline lift ${w7.liftVsPriceMoved.liftPp}pp should be ~zero under the null`);
    assert.ok(w7.liftVsPriceMoved.ci95Pp !== null
      && w7.liftVsPriceMoved.ci95Pp.lower < 0 && w7.liftVsPriceMoved.ci95Pp.upper > 0);
    assert.ok(w7.liftVsPriceMoved.ci95TimeBlockPp !== null, "time-block CI sensitivity present (A-7)");
    assert.equal(w7.liftVsPriceMoved.bothCisExcludeZero, false);
    // Raw ordinary: mechanical bias reproduced, demoted non-headline.
    assert.equal(w7.liftVsOrdinary.headline, false);
    assert.ok((w7.liftVsOrdinary.liftPp ?? 0) > 10,
      `raw ordinary lift ${w7.liftVsOrdinary.liftPp}pp should reproduce mechanical bias`);
    // Matched ordinary: ~zero under iid (but NOT selection-adjusted under AR — v1.9 demotion).
    assert.equal(w7.matchedVsOrdinary.sufficient, true);
    assert.ok(Math.abs(w7.matchedVsOrdinary.liftPp ?? 99) < 8,
      `matched ordinary lift ${w7.matchedVsOrdinary.liftPp}pp should be ~zero after adjustment`);
    assert.ok((w7.matchedVsOrdinary.maxAbsSmdPost ?? 99) < (w7.matchedVsOrdinary.maxAbsSmdPre ?? 0),
      "matching improves covariate balance");
    assert.ok(w7.matchedVsOrdinary.balance.length >= 7);
    assert.ok(w7.matchedVsOrdinary.discardRate !== null && w7.matchedVsOrdinary.discardRate > 0);
    // Ordinary sampling spread: hundreds of episodes, not ~60 firsts.
    assert.ok(w7.groups.ordinary.episodeCount > 1000);
    assert.equal(w7.ordinarySensitivity.length, 2);
    const text = formatPopulationStats(stats).join("\n");
    assert.match(text, /HEADLINE lift vs price-moved spikes/);
    assert.match(text, /non-headline lift vs ordinary \(mechanically biased/);
    assert.match(text, /volume-spike detector/);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("v1.8 H-3/A-6: optimal matching finds both pairs where greedy discards one; unknown only matches unknown", () => {
  const sig = (poolId: number, d: number, patch: Partial<Observation> = {}) =>
    obs({ group: "signal", poolId, timestamp: T0 + d * DAY, volumeAccel: 5, ...patch });
  const ctl = (poolId: number, d: number, patch: Partial<Observation> = {}) =>
    obs({ poolId, timestamp: T0 + d * DAY, volumeAccel: 5, ...patch }); // covariates identical: only time/strata bind
  // Greedy nearest-first: S1(day0) grabs C1(day15, dist15 < C2 dist29),
  // leaving S2(day29) with nothing in 30d. Optimal: S1-C2, S2-C1.
  const result = matchControlsOptimal(
    [sig(1, 0), sig(2, 29)],
    [ctl(3, 15), ctl(4, -29)],
    { baselineSeconds: 14 * DAY, windowSeconds: 7 * DAY },
  );
  assert.equal(result.pairs.length, 2, "optimal assignment must not discard a feasible pair");
  assert.equal(result.unmatched, 0);
  const bySignal = new Map(result.pairs.map((p) => [p.signal.poolId, p.control.poolId]));
  assert.equal(bySignal.get(1), 4);
  assert.equal(bySignal.get(2), 3);
  assert.equal(result.commonSupport.withCandidate, 2);
  // Unknown liquidity/age never matches a known band (H-3 trigger shape).
  const unknownVsKnown = matchControlsOptimal(
    [sig(1, 0, { liquidityBand: ">=$1m", liquidityUsd: 2_000_000, poolAgeBand: ">=180d", poolAgeDays: 200 })],
    [ctl(2, 1)],
    { baselineSeconds: 14 * DAY, windowSeconds: 7 * DAY },
  );
  assert.equal(unknownVsKnown.pairs.length, 0);
  assert.equal(unknownVsKnown.commonSupport.discardedNoCandidate, 1);
  // Same-pool contamination guard (A-5): control 10d after signal is
  // inside baseline+window (21d) and ineligible; 25d after is eligible.
  const contaminated = matchControlsOptimal(
    [sig(1, 0)], [ctl(1, 10), ctl(1, 25)],
    { baselineSeconds: 14 * DAY, windowSeconds: 7 * DAY },
  );
  assert.equal(contaminated.pairs.length, 1);
  assert.equal(contaminated.pairs[0].control.timestamp, T0 + 25 * DAY);
  assert.equal(contaminated.separationStrata.samePoolAfter, 1);
});

test("v1.8 H-3/A-14: stale liquidity snapshot is unknown band + VLR unavailable, fresh is used", () => {
  const rows: CandleRow[] = Array.from({ length: 30 }, (_, d) => ({ ...candle(1, T0 + d * DAY, d === 29 ? 5000 : 1000), id: d + 1 }));
  const snap = (ts: number) => [{
    id: 1, pool_id: 1, timestamp: ts, liquidity_usd: 10000, volume_24h: null,
    price_usd: null, source: "test", ingested_at: iso(ts),
  }];
  const stale = computeFeatures(rows, snap(T0 + 29 * DAY - SNAPSHOT_MAX_AGE_SECONDS - DAY), 14, DAY);
  assert.equal(stale[29].vlr, null, "8d-old snapshot must not define VLR");
  assert.equal(stale[29].liquiditySnapshotAgeSeconds, null);
  const fresh = computeFeatures(rows, snap(T0 + 23 * DAY), 14, DAY);
  assert.ok(fresh[29].vlr !== null, "6d-old snapshot is within the recency limit");
  assert.equal(fresh[29].liquiditySnapshotAgeSeconds, 6 * DAY);
  // Baseline mean close + pre-trend covariates exist and are exact here.
  assert.equal(fresh[29].baselineMeanClose, 1.01);
  assert.equal(fresh[29].baselineVolumeTrend, 0);
});

test("v1.8 A-7/A-8: per-side pool gate, degenerate CI, validated bootstrap reps, time-block CI", () => {
  // 30 signal episodes from ONE pool can never pass, however many
  // control pools exist (union counting was the A-8 hole).
  const sigOnePool = Array.from({ length: 30 }, (_, i) =>
    obs({ group: "signal", poolId: 1, timestamp: T0 + i * DAY, labels: new Map([[7, i % 2 ? "SURVIVED" : "DEAD_END"]]) }));
  const ctlManyPools = Array.from({ length: 30 }, (_, i) =>
    obs({ poolId: 100 + i, timestamp: T0 + i * DAY, labels: new Map([[7, i % 2 ? "DEAD_END" : "SURVIVED"]]) }));
  const gated = computeLiftStats(sigOnePool, ctlManyPools, 7,
    { headline: true, timeframe: "day", windowSeconds: 7 * DAY });
  assert.equal(gated.sufficient, false);
  assert.equal(gated.liftPp, null);
  assert.equal(gated.signalPools, 1);
  assert.match(gated.verdict, /INSUFFICIENT/);
  // Degenerate: everyone survives both sides -> no fake-exact [0,0] CI.
  const allSurvive = (poolBase: number) => Array.from({ length: 40 }, (_, i) =>
    obs({ poolId: poolBase + (i % 20), timestamp: T0 + i * DAY, labels: new Map([[7, "SURVIVED"]]) }));
  const degenerate = computeLiftStats(allSurvive(0), allSurvive(100), 7,
    { headline: true, timeframe: "day", windowSeconds: 7 * DAY });
  assert.equal(degenerate.sufficient, false);
  assert.equal(degenerate.degenerateCi, true);
  assert.equal(degenerate.ci95Pp, null);
  // Invalid reps/seed throw instead of silently conditioning.
  assert.throws(() => clusterBootstrapLiftCi([{ poolId: 1, survived: true }], [{ poolId: 2, survived: false }], 1, 0), RangeError);
  assert.throws(() => clusterBootstrapLiftCi([{ poolId: 1, survived: true }], [{ poolId: 2, survived: false }], 1.5, 500), RangeError);
  assert.throws(() => timeBlockBootstrapLiftCi([], [], 0), RangeError);
  // Time-block CI numeric sanity: identical groups -> CI brackets 0.
  const rows = Array.from({ length: 60 }, (_, i) => ({
    poolId: i % 12, timestamp: T0 + i * DAY, survived: i % 3 !== 0,
  }));
  const ctlRows = rows.map((r, i) => ({ ...r, survived: i % 3 !== 1 }));
  const blockCi = timeBlockBootstrapLiftCi(rows, ctlRows, 30 * DAY, 42, 500);
  assert.ok(blockCi !== null && blockCi.lower < 0 && blockCi.upper > 0,
    `time-block CI ${JSON.stringify(blockCi)} brackets the ~0 lift`);
  // Identical groups are degenerate (constant 0 lift): null, not [0,0].
  assert.equal(timeBlockBootstrapLiftCi(rows, rows, 30 * DAY, 42, 500), null);
});

test("v1.8 A-9/C-1: frozen holdout cutoff, purge/embargo counts and lift are numerically exact", () => {
  const { dir, db } = tempDb();
  try {
    // One pool, flat $1000 volume, spike signals at known offsets from
    // the frozen cutoff. Daily 7d window: train needs ts+7d <= cutoff,
    // validation needs ts >= cutoff+7d, between = purged.
    const cutoff = HOLDOUT_CUTOFF_TS;
    const start = cutoff - 80 * DAY;
    const pool = upsertPool(db, { network: "solana", pool_address: "HOLDOUT" });
    const spikeDays = new Set([40, 70, 76, 90]); // rel. start: cutoff-40d, -10d, -4d(purge), +10d
    const rows: Omit<CandleRow, "id">[] = [];
    for (let d = 0; d < 130; d++) {
      rows.push(candle(pool.id, start + d * DAY, spikeDays.has(d) ? 5000 : 1000));
    }
    insertCandles(db, rows);
    const detected = detectSignals("HOLDOUT", rows.map((r, i) => ({ ...r, id: i + 1 })),
      [], DEFAULT_CONFIG, "day", start + 130 * DAY);
    assert.deepEqual(detected.map((d) => (d.detectedAt - start) / DAY), [40, 70, 76, 90]);
    for (const det of detected) {
      insertSignal(db, {
        pool_id: pool.id, signal_type: "UNUSUAL_TURNOVER", timeframe: "day",
        detected_at: det.detectedAt, baseline_value: det.baselineValue,
        observed_value: det.observedValue, price_change_pct: det.priceChangePct,
        evidence_json: JSON.stringify(det.evidence),
        engine_version: DEFAULT_CONFIG.engineVersion, created_at: utcNow(),
      });
    }
    const stats = timeframePopulationStats(db, DEFAULT_CONFIG, "day", start + 130 * DAY);
    assert.equal(stats.walkForwardCutoff, cutoff, "cutoff is frozen, not a data median");
    const w7 = stats.windows[0];
    const [train, validation] = w7.walkForward;
    // Signal episodes sampled sep>=7d: all four spikes are episodes.
    // Train: cutoff-40d and cutoff-10d (window ends cutoff-3d) = 2.
    // Purged: cutoff-4d signal. Validation: cutoff+10d = 1.
    assert.equal(train.groups.signal.conclusive, 2);
    assert.equal(validation.groups.signal.conclusive, 1);
    assert.ok(train.purgedEpisodes >= 1, "purge band episodes are counted");
    // Insufficient splits print no numeric lift (A-13).
    assert.equal(train.liftVsPriceMovedPp, null);
    assert.equal(validation.liftVsOrdinaryPp, null);
    assert.equal(validation.sufficient, false);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("v1.8 A-10: compare candidate outcome hidden until its window elapsed by target time", () => {
  const { dir, db } = tempDb();
  try {
    const pool = upsertPool(db, { network: "solana", pool_address: "TARGET" });
    const pool2 = upsertPool(db, { network: "solana", pool_address: "CAND" });
    insertCandles(db, Array.from({ length: 120 }, (_, d) => candle(pool.id, T0 + d * DAY, 1000)));
    insertCandles(db, Array.from({ length: 120 }, (_, d) => candle(pool2.id, T0 + d * DAY, 1000)));
    const mkSignal = (poolId: number, d: number) => insertSignal(db, {
      pool_id: poolId, signal_type: "UNUSUAL_TURNOVER", timeframe: "day",
      detected_at: T0 + d * DAY, baseline_value: 1000, observed_value: 5000,
      price_change_pct: 1, evidence_json: evidence(5000),
      engine_version: DEFAULT_CONFIG.engineVersion, created_at: utcNow(),
    });
    const target = mkSignal(pool.id, 60);
    const recent = mkSignal(pool2.id, 59); // 1d before target: 7d/14d outcomes end after target
    const old = mkSignal(pool2.id, 40); // windows elapsed by target
    for (const id of [recent, old]) {
      for (const w of [7, 14]) {
        upsertOutcome(db, {
          signal_id: id, evaluation_window_days: w, window_periods: w, evaluated_at: utcNow(),
          outcome_label: "SURVIVED", observed_metrics_json: "{}",
          evaluation_version: DEFAULT_CONFIG.evaluationVersion,
        });
      }
    }
    const candidates = buildCandidates(db, DEFAULT_CONFIG, target, pool.id, T0 + 60 * DAY, "day", T0 + 120 * DAY);
    const recentCand = candidates.find((c) => c.detectedAt === T0 + 59 * DAY)!;
    const oldCand = candidates.find((c) => c.detectedAt === T0 + 40 * DAY)!;
    assert.equal(recentCand.outcome7d, null, "7d outcome ending 6d after target must be hidden");
    assert.equal(recentCand.outcome14d, null);
    assert.equal(oldCand.outcome7d, "SURVIVED");
    assert.equal(oldCand.outcome14d, "SURVIVED");
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("v1.8 A-11/B-1: single baseline vintage, future ingested_at clamped, ruler follows the stamp", () => {
  const { dir, db } = tempDb();
  try {
    const pool = upsertPool(db, { network: "solana", pool_address: "VINTAGE" });
    // Baseline $1000, spike day 30, post $1200: recomputed-baseline label
    // SURVIVED. Stored evidence claims baseline $5000 (would be DEAD_END
    // if the stored vintage leaked into population stats).
    insertCandles(db, Array.from({ length: 60 }, (_, d) =>
      candle(pool.id, T0 + d * DAY, d === 30 ? 5000 : d > 30 ? 1200 : 1000)));
    insertSignal(db, {
      pool_id: pool.id, signal_type: "UNUSUAL_TURNOVER", timeframe: "day",
      detected_at: T0 + 30 * DAY, baseline_value: 5000, observed_value: 5000,
      price_change_pct: 1, evidence_json: evidence(5000, 5000),
      engine_version: DEFAULT_CONFIG.engineVersion, created_at: utcNow(),
    });
    const stats = timeframePopulationStats(db, DEFAULT_CONFIG, "day", T0 + 60 * DAY);
    assert.equal(stats.windows[0].raw.survivalRate, null, "tiny-n gated"); assert.equal(stats.windows[0].raw.survived, 1, "raw uses recomputed baseline vintage");
    assert.equal(stats.windows[0].groups.signal.episodes.survivalRate, null); assert.equal(stats.windows[0].groups.signal.episodes.survived, 1, "group agrees with raw (one vintage)");
    assert.match(stats.rules.baselineVintage, /single vintage/);
    // Future ingested_at: clamped at write, never final-observed.
    assert.ok(Date.parse(clampIngestedAt("2100-01-01T00:00:00Z")) <= Date.now() + 1000);
    const futureCandle: CandleRow = { ...candle(pool.id, T0, 1000), id: 999, ingested_at: "2100-01-01T00:00:00Z" };
    assert.equal(isFinalObserved(futureCandle, "day", T0 + 60 * DAY), false);
    // Ruler is a function of the stamp everywhere (B-1).
    assert.equal(rulerForEvaluationVersion("atlas-eval/2.0.0"), "pre-event-baseline");
    assert.equal(rulerForEvaluationVersion("atlas-eval/1.4.0"), "legacy-relative-event");
    assert.throws(() => rulerForEvaluationVersion("banana"), /Invalid evaluationVersion/);
    assert.throws(() => validateConfig({ ...DEFAULT_CONFIG, evaluationVersion: "banana" }), /Invalid config/);
    // Legacy-config evaluate writes legacy-ruler labels stamped legacy,
    // even though a baseline is available in evidence.
    const legacyCfg = { ...DEFAULT_CONFIG, evaluationVersion: "atlas-eval/1.4.0" };
    evaluatePendingOutcomes(db, legacyCfg, T0 + 60 * DAY, "day");
    const legacyRow = getOutcomes(db, 1).find((o) => o.evaluation_version === "atlas-eval/1.4.0" && o.window_periods === 7)!;
    // Legacy: post $1200 >= 10% of event $5000 and >= $500 floor.
    assert.equal(legacyRow.outcome_label, "SURVIVED");
    assert.equal(JSON.parse(legacyRow.observed_metrics_json).ruler, "legacy-relative-event");
    // And a 2.0.0 evaluation of the same signal is baseline-ruler.
    evaluatePendingOutcomes(db, DEFAULT_CONFIG, T0 + 60 * DAY, "day");
    const currentRow = getOutcomes(db, 1).find((o) => o.evaluation_version === "atlas-eval/2.0.0" && o.window_periods === 7)!;
    assert.equal(JSON.parse(currentRow.observed_metrics_json).ruler, "pre-event-baseline");
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("v1.8 A-12: VLR-FAIL price-moved spike enters no control group; strata min-n hides rate", () => {
  const { dir, db } = tempDb();
  try {
    const pool = upsertPool(db, { network: "solana", pool_address: "VLRFAIL" });
    // Day 30: spike + price moved, but liquidity jumps 10x at the event
    // so VLR accel = 5/10 = 0.5x FAIL. It must not pollute ordinary.
    insertCandles(db, Array.from({ length: 80 }, (_, d) =>
      candle(pool.id, T0 + d * DAY, d === 30 ? 5000 : 1000, d === 30 ? 1.30 : 1.01)));
    insertSnapshot(db, {
      pool_id: pool.id, timestamp: T0 + 24 * DAY, liquidity_usd: 10000,
      volume_24h: null, price_usd: null, source: "test", ingested_at: iso(T0 + 24 * DAY),
    });
    insertSnapshot(db, {
      pool_id: pool.id, timestamp: T0 + 30 * DAY, liquidity_usd: 100000,
      volume_24h: null, price_usd: null, source: "test", ingested_at: iso(T0 + 30 * DAY),
    });
    const stats = timeframePopulationStats(db, DEFAULT_CONFIG, "day", T0 + 80 * DAY);
    const w7 = stats.windows[0];
    assert.equal(w7.groups.priceMovedSpike.observationCount, 0, "VLR-FAIL spike is not price-moved control");
    // Ordinary eligible: days 14..73 window-elapsed = 60, minus day 30.
    assert.equal(w7.nullBaseline.eligibleCandles, 59, "VLR-FAIL spike is not ordinary either");
    // Strata: any stratum present is insufficient here and prints no rate.
    const text = formatPopulationStats(stats).join("\n");
    if (w7.strata.length) assert.match(text, /INSUFFICIENT \(n=/);
    for (const s of w7.strata) assert.equal(s.sufficient, false);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("v1.8 B-2/B-3: web overview filters by ruler; LLM payload + replay stale only for current version", async () => {
  const { dir, db } = tempDb();
  try {
    const pool = upsertPool(db, { network: "solana", pool_address: "WEBPOOL" });
    insertCandles(db, Array.from({ length: 60 }, (_, d) =>
      candle(pool.id, T0 + d * DAY, d === 30 ? 5000 : d > 30 ? 1200 : 1000)));
    const rows = Array.from({ length: 60 }, (_, d) =>
      ({ ...candle(pool.id, T0 + d * DAY, d === 30 ? 5000 : d > 30 ? 1200 : 1000), id: d + 1 }));
    const detected = detectSignals("WEBPOOL", rows, [], DEFAULT_CONFIG, "day", T0 + 60 * DAY);
    assert.equal(detected.length, 1);
    const id = insertSignal(db, {
      pool_id: pool.id, signal_type: "UNUSUAL_TURNOVER", timeframe: "day",
      detected_at: detected[0].detectedAt, baseline_value: detected[0].baselineValue,
      observed_value: detected[0].observedValue, price_change_pct: detected[0].priceChangePct,
      evidence_json: JSON.stringify(detected[0].evidence),
      engine_version: DEFAULT_CONFIG.engineVersion, created_at: utcNow(),
    });
    // Legacy DEAD_END + current SURVIVED for both windows.
    for (const w of [7, 14]) {
      upsertOutcome(db, {
        signal_id: id, evaluation_window_days: w, window_periods: w, evaluated_at: utcNow(),
        outcome_label: "DEAD_END", observed_metrics_json: JSON.stringify({ reason: "legacy" }),
        evaluation_version: "atlas-eval/1.4.0",
      });
    }
    evaluatePendingOutcomes(db, DEFAULT_CONFIG, T0 + 60 * DAY, "day");
    // B-3: fresh current outcomes are NOT stale just because legacy exists.
    const payload = buildLlmPayload(db, id, DEFAULT_CONFIG);
    assert.ok(payload.outcomes.every((o) => o.stale === false),
      `payload stale flags: ${JSON.stringify(payload.outcomes)}`);
    const replay = replaySignal(db, id, DEFAULT_CONFIG);
    assert.ok(!replay.notes.some((n) => n.includes("are STALE")),
      "replay stale note must not be permanent legacy noise");
    // B-2: overview survival counts current-ruler rows only (2), not 4.
    const server = createAtlasServer(db, DEFAULT_CONFIG);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const port = (server.address() as { port: number }).port;
      const overview = await (await fetch(`http://127.0.0.1:${port}/api/overview`)).json() as {
        survival?: unknown;
        survivalByTimeframeWindow: { totalSamples: number; survived: number }[];
        survivalRuler: { evaluationVersion: string; ruler: string };
        spikeDetectorNote: string;
      };
      assert.equal(overview.survival, undefined, "v1.9 B-2: no pooled survival");
      const cells = overview.survivalByTimeframeWindow;
      assert.equal(cells.reduce((n: number, c: { totalSamples: number; survived: number }) => n + c.totalSamples, 0), 2);
      assert.equal(cells.reduce((n: number, c: { totalSamples: number; survived: number }) => n + c.survived, 0), 2);
      assert.equal(overview.survivalRuler.evaluationVersion, "atlas-eval/2.0.0");
      assert.equal(overview.survivalRuler.ruler, "pre-event-baseline");
      assert.match(overview.spikeDetectorNote, /volume-spike detector/);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("v1.8 B-4/B-5/C-3: leftover outcomes_new recovered, fingerprint ruler-scoped, genuine v5 DB migrates", () => {
  const { dir, dbPath, db } = tempDb();
  try {
    const pool = upsertPool(db, { network: "solana", pool_address: "LEFTOVER" });
    insertCandles(db, Array.from({ length: 40 }, (_, d) => candle(pool.id, T0 + d * DAY, 1000)));
    const id = insertSignal(db, {
      pool_id: pool.id, signal_type: "UNUSUAL_TURNOVER", timeframe: "day",
      detected_at: T0 + 30 * DAY, baseline_value: 1000, observed_value: 5000,
      price_change_pct: 1, evidence_json: evidence(5000),
      engine_version: DEFAULT_CONFIG.engineVersion, created_at: utcNow(),
    });
    upsertOutcome(db, {
      signal_id: id, evaluation_window_days: 7, window_periods: 7, evaluated_at: utcNow(),
      outcome_label: "SURVIVED", observed_metrics_json: "{}", evaluation_version: "atlas-eval/2.0.0",
    });
    db.exec("CREATE TABLE outcomes_new (id INTEGER PRIMARY KEY, junk TEXT)");
    db.close();
    // Reopen must recover (drop debris), not brick on CREATE outcomes_new.
    const reopened = openDb({ ...DEFAULT_CONFIG, dbPath });
    try {
      assert.equal(getOutcomes(reopened, id).length, 1);
      const staging = reopened.prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='outcomes_new'").get();
      assert.equal(staging, undefined);
    } finally { reopened.close(); }
    // B-5: legacy-only pct does not churn baseline-ruler fingerprint,
    // but does churn a legacy-ruler fingerprint.
    const fpArgs = {
      poolId: pool.id, timeframe: "day" as const, detectedAt: T0 + 30 * DAY,
      eventVolume: 5000, baselineVolume: 1000, windowPeriods: 7,
      eventCandle: null, windowCandles: [], snapshots: [],
    };
    const base = fingerprintOutcomeInputs({ ...fpArgs, config: DEFAULT_CONFIG });
    const pctChanged = fingerprintOutcomeInputs({
      ...fpArgs, config: { ...DEFAULT_CONFIG, survivalRelativeVolumePct: 55 },
    });
    assert.equal(base, pctChanged, "baseline ruler ignores legacy pct");
    const legacyCfg = { ...DEFAULT_CONFIG, evaluationVersion: "atlas-eval/1.4.0" };
    const legacyBase = fingerprintOutcomeInputs({ ...fpArgs, config: legacyCfg });
    const legacyChanged = fingerprintOutcomeInputs({
      ...fpArgs, config: { ...legacyCfg, survivalRelativeVolumePct: 55 },
    });
    assert.notEqual(legacyBase, legacyChanged, "legacy ruler still fingerprints its pct");
  } finally { rmSync(dir, { recursive: true, force: true }); }

  // C-3: genuine pre-v6 DB (outcomes unique signal+window, schema v5).
  const dir2 = mkdtempSync(join(tmpdir(), "atlas-v18-mig-"));
  const path2 = join(dir2, "old.db");
  try {
    const raw = new DatabaseSync(path2);
    raw.exec(`
      CREATE TABLE schema_version (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
      INSERT INTO schema_version VALUES (5, '2026-12-24T00:00:00Z');
      CREATE TABLE pools (id INTEGER PRIMARY KEY AUTOINCREMENT, network TEXT NOT NULL, pool_address TEXT NOT NULL,
        base_token_address TEXT, quote_token_address TEXT, base_token_symbol TEXT, quote_token_symbol TEXT,
        dex TEXT, pool_created_at TEXT, first_seen_at TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        UNIQUE (network, pool_address));
      CREATE TABLE candles (id INTEGER PRIMARY KEY AUTOINCREMENT, pool_id INTEGER NOT NULL, timeframe TEXT NOT NULL,
        timestamp INTEGER NOT NULL, open REAL NOT NULL, high REAL NOT NULL, low REAL NOT NULL, close REAL NOT NULL,
        volume REAL NOT NULL, source TEXT NOT NULL, ingested_at TEXT NOT NULL, UNIQUE (pool_id, timeframe, timestamp));
      CREATE TABLE snapshots (id INTEGER PRIMARY KEY AUTOINCREMENT, pool_id INTEGER NOT NULL, timestamp INTEGER NOT NULL,
        liquidity_usd REAL, volume_24h REAL, price_usd REAL, source TEXT NOT NULL, ingested_at TEXT NOT NULL);
      CREATE TABLE signals (id INTEGER PRIMARY KEY AUTOINCREMENT, pool_id INTEGER NOT NULL, signal_type TEXT NOT NULL,
        timeframe TEXT NOT NULL DEFAULT 'day', detected_at INTEGER NOT NULL, baseline_value REAL, observed_value REAL,
        price_change_pct REAL, evidence_json TEXT NOT NULL, engine_version TEXT NOT NULL, created_at TEXT NOT NULL,
        UNIQUE (pool_id, signal_type, timeframe, detected_at));
      CREATE TABLE outcomes (id INTEGER PRIMARY KEY AUTOINCREMENT, signal_id INTEGER NOT NULL,
        evaluation_window_days INTEGER NOT NULL, window_periods INTEGER NOT NULL, evaluated_at TEXT NOT NULL,
        outcome_label TEXT NOT NULL, observed_metrics_json TEXT NOT NULL, evaluation_version TEXT NOT NULL,
        input_fingerprint TEXT, UNIQUE (signal_id, window_periods));
      CREATE TABLE reports (id INTEGER PRIMARY KEY AUTOINCREMENT, signal_id INTEGER NOT NULL,
        generated_at TEXT NOT NULL, model TEXT NOT NULL, prompt_version TEXT NOT NULL, report_json TEXT NOT NULL);
      CREATE TABLE raw_responses (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, pool_address TEXT,
        url TEXT NOT NULL, fetched_at TEXT NOT NULL, body TEXT NOT NULL);
      CREATE TABLE excavation_log (pool_id INTEGER NOT NULL, timeframe TEXT NOT NULL, excavated_at TEXT NOT NULL,
        candle_count INTEGER NOT NULL, signal_count INTEGER NOT NULL, candle_fingerprint TEXT,
        PRIMARY KEY (pool_id, timeframe));
      INSERT INTO pools VALUES (1, 'solana', 'OLD', NULL, NULL, 'X', 'SOL', NULL, NULL, '2026-01-01', '2026-01-01', '2026-01-01');
      INSERT INTO signals VALUES (1, 1, 'UNUSUAL_TURNOVER', 'day', ${T0}, 1000, 5000, 1, '{}', 'atlas-engine/1.5.0', '2026-01-01');
      INSERT INTO outcomes VALUES (1, 1, 7, 7, '2026-01-02', 'DEAD_END', '{"reason":"legacy"}', 'atlas-eval/1.4.0', 'fp-old');
    `);
    raw.close();
    const migrated = openDb({ ...DEFAULT_CONFIG, dbPath: path2 });
    try {
      const rows = getOutcomes(migrated, 1);
      assert.equal(rows.length, 1, "legacy row preserved through migration 006");
      assert.equal(rows[0].outcome_label, "DEAD_END");
      assert.equal(rows[0].input_fingerprint, "fp-old");
      // Triple unique key now allows a second version for the same window.
      upsertOutcome(migrated, {
        signal_id: 1, evaluation_window_days: 7, window_periods: 7, evaluated_at: utcNow(),
        outcome_label: "SURVIVED", observed_metrics_json: "{}", evaluation_version: "atlas-eval/2.0.0",
        input_fingerprint: "fp-new",
      });
      assert.equal(getOutcomes(migrated, 1).length, 2);
      const version = migrated.prepare("SELECT MAX(version) AS v FROM schema_version").get() as unknown as { v: number };
      assert.equal(version.v, 8); // v1.10 schema v8 registry
    } finally { migrated.close(); }
  } finally { rmSync(dir2, { recursive: true, force: true }); }
});

test("v1.8 prospective: frozen definition, pre-freeze episodes excluded, INSUFFICIENT until bar", () => {
  const { dir, db } = tempDb();
  try {
    assert.equal(PROSPECTIVE_CANDIDATE.frozenAt, "2026-12-24");
    assert.equal(new Date(PROSPECTIVE_CANDIDATE.startTs * 1000).toISOString(), "2026-12-25T00:00:00.000Z");
    const start = PROSPECTIVE_CANDIDATE.startTs;
    // Pool A: spike BEFORE start (excluded) + candidate spike after
    // start (close 1.05 > baseline mean close 1.01). Pool B: plain spike
    // after start (close 0.99 <= baseline mean close). Flat baseline
    // volume $1000, post $1200.
    const mkPool = (address: string, spikes: Map<number, number>) => {
      const pool = upsertPool(db, { network: "solana", pool_address: address });
      const rows: Omit<CandleRow, "id">[] = [];
      for (let d = -40; d < 40; d++) {
        const ts = start + d * DAY;
        const spikeClose = spikes.get(d);
        rows.push(candle(pool.id, ts, spikeClose !== undefined ? 5000 : d > 10 ? 1200 : 1000, spikeClose ?? 1.01));
      }
      // Direct insert: these are simulated-future candles (post-freeze
      // dates are future vs the real clock at freeze time), and
      // insertCandles correctly clamps future ingested_at stamps to now,
      // which would make them partial-observed. The simulated `now`
      // below is after their period ends.
      const stmt = db.prepare(`INSERT INTO candles (pool_id, timeframe, timestamp, open, high, low, close, volume, source, ingested_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      for (const r of rows) {
        stmt.run(r.pool_id, r.timeframe, r.timestamp, r.open, r.high, r.low, r.close, r.volume, r.source, r.ingested_at);
      }
      return pool;
    };
    mkPool("PROSP-A", new Map([[-5, 1.05], [10, 1.05]]));
    mkPool("PROSP-B", new Map([[10, 0.99]]));
    const now = start + 40 * DAY;
    // v1.9 registry: enrollment must happen before outcome elapses.
    enrollProspectiveEpisodes(db, DEFAULT_CONFIG, start + 12 * DAY);
    const stats = timeframePopulationStats(db, DEFAULT_CONFIG, "day", now);
    const prospective = stats.prospective!;
    const w14 = prospective.windows.find((w) => w.windowPeriods === 14)!;
    assert.equal(w14.candidate.observationCount, 1, "only the post-freeze candidate spike counts");
    assert.equal(w14.plainSpike.observationCount, 1);
    assert.equal(w14.candidate.episodes.conclusive, 1);
    assert.equal(w14.barMet, false);
    assert.equal(w14.lift.liftPp, null, "no numeric lift before the bar");
    assert.match(w14.verdict, /INSUFFICIENT/);
    const honesty = formatHonestyReport(honestyReport(db, DEFAULT_CONFIG, now));
    assert.match(honesty, /Prospective candidate \(frozen 2026-12-24/);
    assert.match(honesty, /volume-spike detector/);
    assert.match(honesty, /NON-HEADLINE \(mechanical bias\)/);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});
