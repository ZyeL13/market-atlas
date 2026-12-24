import test from "node:test";
import assert from "node:assert/strict";
import { detectSignals, evaluateOutcome, matchPatterns, patternStats, wilsonInterval, type MatchCandidate } from "../src/engine.js";
import { computeFeatures } from "../src/features.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { makeFixtureCandles, FIXTURE_START_TS } from "./fixture.js";
import type { CandleRow } from "../src/db.js";

const DAY = 86400;

function candlesFromFixture(spec: Parameters<typeof makeFixtureCandles>[1]): CandleRow[] {
  return makeFixtureCandles(1, spec).map((c, i) => ({ ...c, id: i + 1 }));
}

test("signal detection: volume spike with small price move triggers UNUSUAL_TURNOVER", () => {
  const candles = candlesFromFixture({ startTs: FIXTURE_START_TS, days: 60, baseVolume: 1000, spikeDay: 30, spikeMultiplier: 5, postVolume: 1200, postPriceDrift: 0, seed: 42 });
  const signals = detectSignals("FIXTURE", candles, [], DEFAULT_CONFIG);
  assert.equal(signals.length, 1);
  assert.equal(signals[0].detectedAt, FIXTURE_START_TS + 30 * DAY);
  assert.ok((signals[0].evidence.feature.volumeAccel ?? 0) >= 3);
  assert.equal(signals[0].evidence.checks.vlrPass, null); // no liquidity: check skipped, recorded
  assert.match(signals[0].evidence.liquidityNote, /No fresh liquidity snapshot/);
});

test("signal detection: spike with >10% price move does NOT trigger", () => {
  const candles = candlesFromFixture({ startTs: FIXTURE_START_TS, days: 60, baseVolume: 1000, spikeDay: 30, spikeMultiplier: 5, postVolume: 1200, postPriceDrift: 0, seed: 42 });
  // Force a +25% day on the spike day.
  const spiked = candles.map((c) => (c.timestamp === FIXTURE_START_TS + 30 * DAY ? { ...c, close: c.open * 1.25, high: c.open * 1.26 } : c));
  assert.equal(detectSignals("FIXTURE", spiked, [], DEFAULT_CONFIG).length, 0);
});

test("signal detection: insufficient history (<14 prior candles) yields no signal", () => {
  const candles = candlesFromFixture({ startTs: FIXTURE_START_TS, days: 10, baseVolume: 1000, spikeDay: 5, spikeMultiplier: 10, postVolume: 1200, postPriceDrift: 0, seed: 7 });
  assert.equal(detectSignals("FIXTURE", candles, [], DEFAULT_CONFIG).length, 0);
});

test("signal detection is deterministic: same input => identical output", () => {
  const candles = candlesFromFixture({ startTs: FIXTURE_START_TS, days: 60, baseVolume: 1000, spikeDay: 30, spikeMultiplier: 5, postVolume: 1200, postPriceDrift: 0, seed: 42 });
  const a = JSON.stringify(detectSignals("FIXTURE", candles, [], DEFAULT_CONFIG));
  const b = JSON.stringify(detectSignals("FIXTURE", candles, [], DEFAULT_CONFIG));
  assert.equal(a, b);
});

test("signal detection: VLR acceleration below the multiplier BLOCKS the signal (audit H1)", () => {
  // 16 daily candles, baseline volume 1000, spike day 15: volume 5000 (5x),
  // price +2% (inside the cap), completeness 1.0. Liquidity jumps at the
  // event so VLR acceleration is only 1.5x (< vlrMultiplier 3).
  const base = FIXTURE_START_TS;
  const candles: CandleRow[] = Array.from({ length: 16 }, (_, i) => ({
    id: i + 1, pool_id: 1, timeframe: "day", timestamp: base + i * DAY,
    open: 1, high: 1.03, low: 0.99, close: i === 15 ? 1.02 : 1.01,
    volume: i === 15 ? 5000 : 1000, source: "test", ingested_at: new Date((base + (i + 1) * DAY) * 1000).toISOString(),
  }));
  const snaps = [
    { id: 1, pool_id: 1, timestamp: base, liquidity_usd: 10000, volume_24h: null, price_usd: null, source: "test", ingested_at: new Date(base * 1000).toISOString() },
    // vlrAccel = (5000/L1) / (1000/10000) = 1.5  =>  L1 = 5*10000/1.5
    { id: 2, pool_id: 1, timestamp: base + 15 * DAY, liquidity_usd: 50000 / 1.5, volume_24h: null, price_usd: null, source: "test", ingested_at: new Date(base * 1000).toISOString() },
  ];
  const signals = detectSignals("FIXTURE", candles, snaps, DEFAULT_CONFIG);
  assert.equal(signals.length, 0);
});

test("signal detection: VLR acceleration above the multiplier lets the signal through (audit H1)", () => {
  const base = FIXTURE_START_TS;
  const candles: CandleRow[] = Array.from({ length: 16 }, (_, i) => ({
    id: i + 1, pool_id: 1, timeframe: "day", timestamp: base + i * DAY,
    open: 1, high: 1.03, low: 0.99, close: i === 15 ? 1.02 : 1.01,
    volume: i === 15 ? 5000 : 1000, source: "test", ingested_at: new Date((base + (i + 1) * DAY) * 1000).toISOString(),
  }));
  const snaps = [
    { id: 1, pool_id: 1, timestamp: base, liquidity_usd: 10000, volume_24h: null, price_usd: null, source: "test", ingested_at: new Date(base * 1000).toISOString() },
    // vlrAccel = (5000/L1) / (1000/10000) = 4  =>  L1 = 5*10000/4 = 12500
    { id: 2, pool_id: 1, timestamp: base + 15 * DAY, liquidity_usd: 12500, volume_24h: null, price_usd: null, source: "test", ingested_at: new Date(base * 1000).toISOString() },
  ];
  const signals = detectSignals("FIXTURE", candles, snaps, DEFAULT_CONFIG);
  assert.equal(signals.length, 1);
  assert.equal(signals[0].evidence.checks.vlrPass, true);
});

test("signal detection: no liquidity data (vlrPass null) still emits the signal (audit H1)", () => {
  const base = FIXTURE_START_TS;
  const candles: CandleRow[] = Array.from({ length: 16 }, (_, i) => ({
    id: i + 1, pool_id: 1, timeframe: "day", timestamp: base + i * DAY,
    open: 1, high: 1.03, low: 0.99, close: i === 15 ? 1.02 : 1.01,
    volume: i === 15 ? 5000 : 1000, source: "test", ingested_at: new Date((base + (i + 1) * DAY) * 1000).toISOString(),
  }));
  const signals = detectSignals("FIXTURE", candles, [], DEFAULT_CONFIG);
  assert.equal(signals.length, 1);
  assert.equal(signals[0].evidence.checks.vlrPass, null);
});

test("pattern matching: identical feature vectors score similarity 1; missing features excluded, not imputed", () => {
  const candles = candlesFromFixture({ startTs: FIXTURE_START_TS, days: 60, baseVolume: 1000, spikeDay: 30, spikeMultiplier: 5, postVolume: 1200, postPriceDrift: 0, seed: 42 });
  const feats = computeFeatures(candles, [], 14);
  const target = feats[30];
  const cand: MatchCandidate = { poolId: 2, poolAddress: "OTHER", detectedAt: FIXTURE_START_TS + 10 * DAY, features: feats[30], outcome7d: "SURVIVED", outcome14d: null };
  const matches = matchPatterns(target, [cand]);
  assert.equal(matches.length, 1);
  assert.ok(Math.abs(matches[0].similarity - 1) < 1e-9);
  assert.match(matches[0].explanation, /Missing on both sides \(uninformative\)/); // VLR missing on both sides
});

test("outcomes: missing data is INCONCLUSIVE, never DEAD_END", () => {
  const ev = evaluateOutcome(FIXTURE_START_TS + 30 * DAY, 5000, [], [], 7, DEFAULT_CONFIG);
  assert.equal(ev.label, "INCONCLUSIVE");
  assert.match(ev.metrics.reason, /Missing data is not classified as failure/);
});

test("outcomes: collapsed activity is DEAD_END; sustained activity is SURVIVED", () => {
  const eventTs = FIXTURE_START_TS + 30 * DAY;
  const mk = (vol: number): CandleRow[] => Array.from({ length: 7 }, (_, i) => ({ id: i, pool_id: 1, timeframe: "day", timestamp: eventTs + (i + 1) * DAY, open: 1, high: 1, low: 1, close: 1, volume: vol, source: "test", ingested_at: new Date((eventTs + (i + 2) * DAY) * 1000).toISOString() }));
  assert.equal(evaluateOutcome(eventTs, 5000, mk(10), [], 7, DEFAULT_CONFIG, "day", { baselineVolumeUsd: 1000 }).label, "DEAD_END");
  assert.equal(evaluateOutcome(eventTs, 5000, mk(2000), [], 7, DEFAULT_CONFIG, "day", { baselineVolumeUsd: 1000 }).label, "SURVIVED");
});

test("outcomes: relative survival rule — mean volume must clear 10% of the event-day volume (M-SURV, legacy ruler)", () => {
  // B-1 (v1.8.0): the relative rule applies only under a legacy
  // evaluation version stamp; the current 2.0.0 stamp is baseline ruler.
  const LEGACY = { ...DEFAULT_CONFIG, evaluationVersion: "atlas-eval/1.4.0" };
  const eventTs = FIXTURE_START_TS + 30 * DAY;
  const mk = (vol: number): CandleRow[] => Array.from({ length: 7 }, (_, i) => ({ id: i, pool_id: 1, timeframe: "day", timestamp: eventTs + (i + 1) * DAY, open: 1, high: 1, low: 1, close: 1, volume: vol, source: "test", ingested_at: new Date((eventTs + (i + 2) * DAY) * 1000).toISOString() }));
  // Event day $100k, post-event mean $2k: clears the $500 absolute floor but
  // is only 2% of the event day -> DEAD_END under the relative rule (was
  // SURVIVED under the absolute-only rule).
  const collapsed = evaluateOutcome(eventTs, 100000, mk(2000), [], 7, LEGACY);
  assert.equal(collapsed.label, "DEAD_END");
  assert.match(collapsed.metrics.reason, /10% of the event-day volume/);
  assert.equal(collapsed.metrics.relativeVolumeThresholdUsd, 10000);
  // Mean $15k = 15% of the event day -> SURVIVED.
  assert.equal(evaluateOutcome(eventTs, 100000, mk(15000), [], 7, LEGACY).label, "SURVIVED");
  // Exactly at the 10% threshold -> SURVIVED (rule is "below threshold fails").
  assert.equal(evaluateOutcome(eventTs, 100000, mk(10000), [], 7, LEGACY).label, "SURVIVED");
  // Event-day volume <= 0: relative rule is vacuous, absolute floor still applies.
  const zeroEvent = evaluateOutcome(eventTs, 0, mk(2000), [], 7, LEGACY);
  assert.equal(zeroEvent.label, "SURVIVED");
  assert.equal(zeroEvent.metrics.relativeVolumeThresholdUsd, null);
  assert.equal(evaluateOutcome(eventTs, 0, mk(10), [], 7, LEGACY).label, "DEAD_END");
});

test("outcomes: a price rise alone never makes SURVIVED (evaluation ignores price)", () => {
  const eventTs = FIXTURE_START_TS + 30 * DAY;
  const rising = Array.from({ length: 7 }, (_, i) => ({ id: i, pool_id: 1, timeframe: "day", timestamp: eventTs + (i + 1) * DAY, open: 1, high: 2, low: 1, close: 2, volume: 5, source: "test", ingested_at: new Date((eventTs + (i + 2) * DAY) * 1000).toISOString() }));
  assert.equal(evaluateOutcome(eventTs, 5000, rising, [], 7, DEFAULT_CONFIG, "day", { baselineVolumeUsd: 1000 }).label, "DEAD_END");
});

test("outcomes: liquidity below minimum after the event is DEAD_END", () => {
  const eventTs = FIXTURE_START_TS + 30 * DAY;
  const candles = Array.from({ length: 7 }, (_, i) => ({ id: i, pool_id: 1, timeframe: "day", timestamp: eventTs + (i + 1) * DAY, open: 1, high: 1, low: 1, close: 1, volume: 2000, source: "test", ingested_at: new Date((eventTs + (i + 2) * DAY) * 1000).toISOString() }));
  const snaps = [{ id: 1, pool_id: 1, timestamp: eventTs + 7 * DAY, liquidity_usd: 100, volume_24h: null, price_usd: null, source: "test", ingested_at: new Date((eventTs + 7 * DAY) * 1000).toISOString() }];
  assert.equal(evaluateOutcome(eventTs, 5000, candles, snaps, 7, DEFAULT_CONFIG, "day", { baselineVolumeUsd: 1000 }).label, "DEAD_END");
});

test("Wilson interval: null on n=0, contains the observed rate, widens on small n", () => {
  assert.equal(wilsonInterval(0, 0), null);
  const big = wilsonInterval(80, 100)!;
  assert.ok(big.lower < 0.8 && big.upper > 0.8);
  const small = wilsonInterval(1, 1)!;
  assert.ok(small.lower < big.lower); // 1/1 is far less certain than 80/100
  const stats = patternStats(["SURVIVED", "DEAD_END", "INCONCLUSIVE", "SURVIVED"]);
  assert.equal(stats.totalSamples, 4);
  assert.equal(stats.conclusive, 3);
  assert.equal(stats.survivalRate, 2 / 3);
  assert.equal(stats.coverage, 0.75);
  assert.ok(stats.wilson95 !== null);
});
