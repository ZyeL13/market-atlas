import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, upsertPool, insertCandles, insertSignal, getOutcomes, upsertOutcome, utcNow, type CandleRow } from "../src/db.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { detectSignals, evaluateOutcome, matchPatterns, MIN_SHARED_FEATURES, type MatchCandidate } from "../src/engine.js";
import { computeFeatures, type DayFeatures } from "../src/features.js";
import { buildCandidates } from "../src/matches.js";
import { evaluatePendingOutcomes } from "../src/evaluate.js";
import {
  clusterBootstrapLiftCi, timeframePopulationStats, formatPopulationStats,
  vlrStateOf, MIN_CONCLUSIVE_EPISODES,
} from "../src/stats.js";
import { FIXTURE_START_TS } from "./fixture.js";

const DAY = 86400;
const T0 = FIXTURE_START_TS;

function tempDb() {
  const dir = mkdtempSync(join(tmpdir(), "atlas-phase0-"));
  const db = openDb({ ...DEFAULT_CONFIG, dbPath: join(dir, "test.db") });
  return { dir, db };
}

function candle(poolId: number, d: number, volume: number, close = 1.01): Omit<CandleRow, "id"> {
  return {
    pool_id: poolId, timeframe: "day", timestamp: T0 + d * DAY,
    open: 1, high: Math.max(1.02, close), low: 0.99, close, volume,
    source: "test", ingested_at: new Date((T0 + (d + 1) * DAY) * 1000).toISOString(),
  };
}

test("Phase 0 bent ruler: post mean vs PRE-EVENT baseline, same yardstick for spike and ordinary", () => {
  const eventTs = T0 + 30 * DAY;
  const mk = (vol: number): CandleRow[] => Array.from({ length: 7 }, (_, i) => ({
    ...candle(1, 31 + i, vol), id: i + 1,
  }));
  // Spike event $100k, baseline $1k, post mean $2k: legacy ruler (10% of
  // event = $10k) says DEAD_END; 2.0.0 ruler says SURVIVED (activity held
  // at 2x its own pre-event baseline). This asymmetry was the bent ruler.
  const spike = evaluateOutcome(eventTs, 100000, mk(2000), [], 7, DEFAULT_CONFIG, "day", { baselineVolumeUsd: 1000 });
  assert.equal(spike.label, "SURVIVED");
  assert.equal(spike.metrics.ruler, "pre-event-baseline");
  assert.equal(spike.metrics.baselineVolumeUsd, 1000);
  // B-1: legacy label only under a legacy stamp; omitting the baseline
  // under the current 2.0.0 stamp is INCONCLUSIVE, never legacy.
  assert.equal(evaluateOutcome(eventTs, 100000, mk(2000), [], 7, { ...DEFAULT_CONFIG, evaluationVersion: "atlas-eval/1.4.0" }).label, "DEAD_END");
  assert.equal(evaluateOutcome(eventTs, 100000, mk(2000), [], 7, DEFAULT_CONFIG).label, "INCONCLUSIVE");
  // Ordinary candle, same baseline, post mean below baseline: DEAD_END —
  // the ordinary group no longer gets an easier bar than the signal.
  assert.equal(evaluateOutcome(eventTs, 1000, mk(900), [], 7, DEFAULT_CONFIG, "day", { baselineVolumeUsd: 1000 }).label, "DEAD_END");
  // Exactly at baseline survives; $500 floor still applies; liquidity rule kept.
  assert.equal(evaluateOutcome(eventTs, 5000, mk(1000), [], 7, DEFAULT_CONFIG, "day", { baselineVolumeUsd: 1000 }).label, "SURVIVED");
  assert.equal(evaluateOutcome(eventTs, 5000, mk(400), [], 7, DEFAULT_CONFIG, "day", { baselineVolumeUsd: 300 }).label, "DEAD_END");
  const liq = [{ id: 1, pool_id: 1, timestamp: eventTs + 7 * DAY, liquidity_usd: 100, volume_24h: null, price_usd: null, source: "test", ingested_at: new Date((eventTs + 7 * DAY) * 1000).toISOString() }];
  assert.equal(evaluateOutcome(eventTs, 5000, mk(2000), liq, 7, DEFAULT_CONFIG, "day", { baselineVolumeUsd: 1000 }).label, "DEAD_END");
  // No usable baseline: INCONCLUSIVE, never DEAD_END.
  assert.equal(evaluateOutcome(eventTs, 5000, mk(2000), [], 7, DEFAULT_CONFIG, "day", { baselineVolumeUsd: null }).label, "INCONCLUSIVE");
});

test("Phase 0 versioned outcomes: legacy ruler rows survive re-evaluation under 2.0.0", () => {
  const { dir, db } = tempDb();
  try {
    const pool = upsertPool(db, { network: "solana", pool_address: "POOL" });
    insertCandles(db, Array.from({ length: 60 }, (_, d) => candle(pool.id, d, d === 30 ? 5000 : 1200)));
    const id = insertSignal(db, {
      pool_id: pool.id, signal_type: "UNUSUAL_TURNOVER", timeframe: "day", detected_at: T0 + 30 * DAY,
      baseline_value: 1000, observed_value: 5000, price_change_pct: 1,
      evidence_json: JSON.stringify({ feature: { volume: 5000, volumeBaseline: 1000, volumeAccel: 5, priceChangePct: 1, volatilityPct: 2, vlr: null, vlrAccel: null, completeness: 1, baselineCount: 14 }, liquidityNote: "", interpretation: "" }),
      engine_version: DEFAULT_CONFIG.engineVersion, created_at: utcNow(),
    });
    upsertOutcome(db, {
      signal_id: id, evaluation_window_days: 7, window_periods: 7, evaluated_at: utcNow(),
      outcome_label: "DEAD_END", observed_metrics_json: JSON.stringify({ reason: "legacy" }),
      evaluation_version: "atlas-eval/1.4.0",
    });
    const results = evaluatePendingOutcomes(db, DEFAULT_CONFIG, T0 + 60 * DAY, "day");
    assert.ok(results.length >= 1);
    const outcomes = getOutcomes(db, id);
    const legacy = outcomes.find((o) => o.window_periods === 7 && o.evaluation_version === "atlas-eval/1.4.0");
    const current = outcomes.find((o) => o.window_periods === 7 && o.evaluation_version === "atlas-eval/2.0.0");
    assert.equal(legacy?.outcome_label, "DEAD_END", "legacy row not overwritten");
    assert.equal(current?.outcome_label, "SURVIVED", "2.0.0 ruler: post 1200 >= baseline 1000");
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("v1.7.1 regression: re-excavation (evidence refresh) + evaluate never deletes legacy outcomes", () => {
  const { dir, db } = tempDb();
  try {
    const pool = upsertPool(db, { network: "solana", pool_address: "POOL" });
    insertCandles(db, Array.from({ length: 60 }, (_, d) => candle(pool.id, d, d === 30 ? 5000 : 1200)));
    const ev = (volume: number, extra: object = {}) => JSON.stringify({
      feature: { volume, volumeBaseline: 1000, volumeAccel: volume / 1000, priceChangePct: 1, volatilityPct: 2, vlr: null, vlrAccel: null, completeness: 1, baselineCount: 14 },
      liquidityNote: "", interpretation: "", ...extra,
    });
    const sig = (evidence_json: string) => insertSignal(db, {
      pool_id: pool.id, signal_type: "UNUSUAL_TURNOVER", timeframe: "day", detected_at: T0 + 30 * DAY,
      baseline_value: 1000, observed_value: 5000, price_change_pct: 1,
      evidence_json, engine_version: DEFAULT_CONFIG.engineVersion, created_at: utcNow(),
    });
    const id = sig(ev(5000));
    upsertOutcome(db, {
      signal_id: id, evaluation_window_days: 7, window_periods: 7, evaluated_at: utcNow(),
      outcome_label: "DEAD_END", observed_metrics_json: JSON.stringify({ reason: "legacy" }),
      evaluation_version: "atlas-eval/1.4.0",
    });
    evaluatePendingOutcomes(db, DEFAULT_CONFIG, T0 + 60 * DAY, "day");
    const legacyBefore = getOutcomes(db, id).find((o) => o.evaluation_version === "atlas-eval/1.4.0");
    assert.ok(legacyBefore);
    assert.equal(getOutcomes(db, id).filter((o) => o.window_periods === 7).length, 2, "legacy + current coexist");
    // The 2026-12-24 incident shape: a new engine version's evidence gains
    // fields, so the first re-excavation refreshes every signal's evidence.
    // That refresh deleted ALL outcome versions; evaluate recreated only
    // 2.0.0. It must delete nothing now.
    sig(ev(5000, { baselineSpan: { start: T0 + 16 * DAY, end: T0 + 29 * DAY } }));
    assert.deepEqual(
      getOutcomes(db, id).find((o) => o.evaluation_version === "atlas-eval/1.4.0"),
      legacyBefore, "legacy row byte-identical after evidence refresh",
    );
    evaluatePendingOutcomes(db, DEFAULT_CONFIG, T0 + 60 * DAY, "day");
    assert.deepEqual(
      getOutcomes(db, id).find((o) => o.evaluation_version === "atlas-eval/1.4.0"),
      legacyBefore, "legacy row byte-identical after evaluate",
    );
    // Stale recompute still works WITHIN the current version: revise the
    // outcome-window candles below baseline; 2.0.0 flips, legacy untouched.
    insertCandles(db, Array.from({ length: 14 }, (_, i) => candle(pool.id, 31 + i, 100)));
    evaluatePendingOutcomes(db, DEFAULT_CONFIG, T0 + 60 * DAY, "day");
    const current = getOutcomes(db, id).find((o) => o.window_periods === 7 && o.evaluation_version === "atlas-eval/2.0.0");
    assert.equal(current?.outcome_label, "DEAD_END", "current version recomputed after window revision");
    assert.deepEqual(
      getOutcomes(db, id).find((o) => o.evaluation_version === "atlas-eval/1.4.0"),
      legacyBefore, "legacy row still byte-identical",
    );
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("Phase 0 controls: signal / ordinary / price-moved spike classified and clustered separately", () => {
  const { dir, db } = tempDb();
  try {
    const pool = upsertPool(db, { network: "solana", pool_address: "POOL", pool_created_at: new Date((T0 - 200 * DAY) * 1000).toISOString() });
    const candles = Array.from({ length: 80 }, (_, d) => {
      if (d === 30) return candle(pool.id, d, 5000, 1.02); // signal: spike, price still
      if (d === 55) return candle(pool.id, d, 6000, 1.30); // price-moved spike
      return candle(pool.id, d, d > 30 && d < 45 ? 1300 : 1000);
    });
    insertCandles(db, candles);
    const rows = candles.map((c, i) => ({ ...c, id: i + 1 }));
    const detected = detectSignals("POOL", rows, [], DEFAULT_CONFIG, "day", T0 + 80 * DAY);
    assert.equal(detected.length, 1);
    assert.equal(detected[0].evidence.checks.vlrState, "UNAVAILABLE");
    insertSignal(db, {
      pool_id: pool.id, signal_type: "UNUSUAL_TURNOVER", timeframe: "day", detected_at: detected[0].detectedAt,
      baseline_value: detected[0].baselineValue, observed_value: detected[0].observedValue,
      price_change_pct: detected[0].priceChangePct, evidence_json: JSON.stringify(detected[0].evidence),
      engine_version: DEFAULT_CONFIG.engineVersion, created_at: utcNow(),
    });
    const stats = timeframePopulationStats(db, DEFAULT_CONFIG, "day", T0 + 80 * DAY);
    const w7 = stats.windows[0];
    assert.equal(w7.groups.signal.episodeCount, 1);
    assert.ok(w7.groups.priceMovedSpike.episodeCount >= 1, "price-moved spike is its own control group");
    assert.ok(w7.groups.ordinary.observationCount > 10);
    assert.equal(stats.vlrStates.UNAVAILABLE, 1);
    assert.equal(stats.vlrStates.PASS, 0);
    // Min-sample policy: one signal episode can never headline a lift.
    assert.equal(w7.liftVsOrdinary.sufficient, false);
    assert.equal(w7.liftVsOrdinary.ci95Pp, null);
    assert.match(w7.liftVsOrdinary.verdict, /INSUFFICIENT SAMPLE/);
    assert.ok(MIN_CONCLUSIVE_EPISODES >= 30);
    assert.match(formatPopulationStats(stats).join("\n"), /INSUFFICIENT/);
    // Matched + walk-forward + strata surfaces exist with coverage counts.
    assert.ok(w7.matchedVsOrdinary.matchRate !== null);
    assert.equal(w7.walkForward.length, 2);
    assert.ok(w7.strata.some((s) => s.dimension === "vlrState" && s.key === "UNAVAILABLE"));
    assert.ok(w7.strata.some((s) => s.dimension === "poolAgeBand"));
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("Phase 0 leakage: compare candidates are point-in-time by default, retrospective only on flag", () => {
  const { dir, db } = tempDb();
  try {
    const pool = upsertPool(db, { network: "solana", pool_address: "POOL" });
    const pool2 = upsertPool(db, { network: "solana", pool_address: "POOL2" });
    insertCandles(db, Array.from({ length: 90 }, (_, d) => candle(pool.id, d, 1000)));
    insertCandles(db, Array.from({ length: 90 }, (_, d) => candle(pool2.id, d, 1000)));
    const ev = (vol: number) => JSON.stringify({ feature: { volume: vol, volumeBaseline: 1000, volumeAccel: 5, priceChangePct: 1, volatilityPct: 2, vlr: null, vlrAccel: null, completeness: 1, baselineCount: 14 }, liquidityNote: "", interpretation: "" });
    const target = insertSignal(db, {
      pool_id: pool.id, signal_type: "UNUSUAL_TURNOVER", timeframe: "day", detected_at: T0 + 40 * DAY,
      baseline_value: 1000, observed_value: 5000, price_change_pct: 1, evidence_json: ev(5000),
      engine_version: DEFAULT_CONFIG.engineVersion, created_at: utcNow(),
    });
    insertSignal(db, {
      pool_id: pool2.id, signal_type: "UNUSUAL_TURNOVER", timeframe: "day", detected_at: T0 + 60 * DAY,
      baseline_value: 1000, observed_value: 5000, price_change_pct: 1, evidence_json: ev(5000),
      engine_version: DEFAULT_CONFIG.engineVersion, created_at: utcNow(),
    });
    const pit = buildCandidates(db, DEFAULT_CONFIG, target, pool.id, T0 + 40 * DAY, "day", T0 + 90 * DAY);
    assert.equal(pit.length, 0, "future event must not be a default compare candidate");
    const retro = buildCandidates(db, DEFAULT_CONFIG, target, pool.id, T0 + 40 * DAY, "day", T0 + 90 * DAY, { retrospective: true });
    assert.equal(retro.length, 1, "explicit retrospective flag includes it");
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

function feat(patch: Partial<DayFeatures>): DayFeatures {
  return {
    timestamp: T0, open: 1, high: 1.02, low: 0.99, close: 1.01, volume: 5000,
    priceChangePct: 1, volatilityPct: 2, volumeBaseline: 1000, volumeAccel: 5,
    baselineCount: 14, vlr: 0.5, vlrBaseline: 0.1, vlrAccel: 5, completeness: 1,
    ...patch,
  };
}

test("Phase 0 matching: >=3 shared features required, missingness penalized not rewarded", () => {
  assert.equal(MIN_SHARED_FEATURES, 3);
  const target = feat({});
  const cand = (features: DayFeatures, addr: string): MatchCandidate => ({
    poolId: 2, poolAddress: addr, detectedAt: T0, features, outcome7d: null, outcome14d: null,
  });
  const full = cand(feat({}), "FULL");
  const missingOne = cand(feat({ vlrAccel: null, vlr: null }), "MISS1");
  const missingTwo = cand(feat({ vlrAccel: null, vlr: null, volatilityPct: null }), "MISS2");
  const matches = matchPatterns(target, [full, missingOne, missingTwo]);
  assert.ok(!matches.some((m) => m.poolAddress === "MISS2"), "2 shared features: excluded");
  const f = matches.find((m) => m.poolAddress === "FULL")!;
  const m1 = matches.find((m) => m.poolAddress === "MISS1")!;
  assert.equal(f.similarity, 1);
  assert.ok(m1.similarity < f.similarity, "identical on shared features but one missing must score lower");
  assert.deepEqual(m1.missingFeatures, ["vlrAccel"]);
  assert.equal(m1.sharedFeatures.length, 3);
});

test("Phase 0 bootstrap: deterministic for a seed, CI brackets the point lift", () => {
  const sig = Array.from({ length: 60 }, (_, i) => ({ poolId: i % 12, survived: i % 3 !== 0 }));
  const ctl = Array.from({ length: 60 }, (_, i) => ({ poolId: i % 12, survived: i % 3 === 0 }));
  const a = clusterBootstrapLiftCi(sig, ctl, 42, 500);
  const b = clusterBootstrapLiftCi(sig, ctl, 42, 500);
  assert.deepEqual(a, b, "same seed => identical CI");
  assert.ok(a !== null && a.lower < 33.4 && a.upper > 33.2, `CI ${JSON.stringify(a)} brackets ~33.3pp lift`);
  assert.equal(vlrStateOf(null, 3), "UNAVAILABLE");
  assert.equal(vlrStateOf(5, 3), "PASS");
  assert.equal(vlrStateOf(1, 3), "FAIL");
});

test("Phase 0 baseline contract: actual baseline timestamps/span stored, gaps stretch span", () => {
  // 20 daily candles with days 5..9 missing: baseline for day 19 is the
  // nearest 14 valid prior candles, spanning more than 14 calendar days.
  const rows: CandleRow[] = [];
  let id = 1;
  for (let d = 0; d < 20; d++) {
    if (d >= 5 && d <= 9) continue;
    rows.push({ ...candle(1, d, 1000), id: id++ });
  }
  const feats = computeFeatures(rows, [], 14, DAY);
  const f = feats[feats.length - 1];
  assert.equal(f.baselineCount, 14);
  assert.equal(f.baselineEndAt, T0 + 18 * DAY);
  assert.ok((f.baselineSpanSeconds ?? 0) > 14 * DAY, `span ${f.baselineSpanSeconds} exceeds 14 calendar days`);
  assert.ok(f.completeness < 1, "completeness stays calendar-based");
});
