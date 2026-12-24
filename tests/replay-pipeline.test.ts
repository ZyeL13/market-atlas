import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, upsertPool, insertCandles, insertSignal, upsertOutcome, getOutcomes, utcNow } from "../src/db.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { detectSignals, evaluateOutcome } from "../src/engine.js";
import { replaySignal } from "../src/replay.js";
import { buildCandidates } from "../src/matches.js";
import { buildFieldReport } from "../src/report.js";
import { makeFixtureCandles, FIXTURE_START_TS } from "./fixture.js";
import type { CandleRow, SnapshotRow } from "../src/db.js";

const DAY = 86400;

/** Full pipeline on a temp DB with the labelled-simulated fixture. */
function setupFixture() {
  const dir = mkdtempSync(join(tmpdir(), "atlas-replay-"));
  const dbPath = join(dir, "test.db");
  const db = openDb({ ...DEFAULT_CONFIG, dbPath });
  const pool = upsertPool(db, { network: "solana", pool_address: "FIXTUREPOOL", base_token_symbol: "FIX", quote_token_symbol: "SOL" });
  const rows = makeFixtureCandles(pool.id, { startTs: FIXTURE_START_TS, days: 60, baseVolume: 1000, spikeDay: 30, spikeMultiplier: 5, postVolume: 1200, postPriceDrift: 0.2, seed: 42 });
  insertCandles(db, rows);
  return { dir, db, pool };
}

test("replay: signal reproduces from point-in-time data only", () => {
  const { dir, db, pool } = setupFixture();
  try {
    const candles = db.prepare("SELECT * FROM candles WHERE pool_id = ? ORDER BY timestamp ASC").all(pool.id) as unknown as CandleRow[];
    const detected = detectSignals("FIXTUREPOOL", candles, [], DEFAULT_CONFIG);
    assert.equal(detected.length, 1);
    const id = insertSignal(db, { pool_id: pool.id, signal_type: "UNUSUAL_TURNOVER", detected_at: detected[0].detectedAt, baseline_value: detected[0].baselineValue, observed_value: detected[0].observedValue, price_change_pct: detected[0].priceChangePct, evidence_json: JSON.stringify(detected[0].evidence), engine_version: DEFAULT_CONFIG.engineVersion, created_at: utcNow() });
    const replay = replaySignal(db, id, DEFAULT_CONFIG);
    assert.equal(replay.reproduced, true);
    assert.equal(replay.detectedAt, FIXTURE_START_TS + 30 * DAY);
    assert.equal(replay.featureAtDetection?.vlr, null);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("replay look-ahead guard: candles added AFTER the event must not change the replay", () => {
  const { dir, db, pool } = setupFixture();
  try {
    const candles = db.prepare("SELECT * FROM candles WHERE pool_id = ? ORDER BY timestamp ASC").all(pool.id) as unknown as CandleRow[];
    const detected = detectSignals("FIXTUREPOOL", candles, [], DEFAULT_CONFIG);
    const id = insertSignal(db, { pool_id: pool.id, signal_type: "UNUSUAL_TURNOVER", detected_at: detected[0].detectedAt, baseline_value: detected[0].baselineValue, observed_value: detected[0].observedValue, price_change_pct: detected[0].priceChangePct, evidence_json: JSON.stringify(detected[0].evidence), engine_version: DEFAULT_CONFIG.engineVersion, created_at: utcNow() });
    const before = JSON.stringify(replaySignal(db, id, DEFAULT_CONFIG));
    // Inject a huge future candle (after the event, beyond the fixture range) — replay must be identical.
    const future: Omit<CandleRow, "id"> = { pool_id: pool.id, timeframe: "day", timestamp: FIXTURE_START_TS + 100 * DAY, open: 1, high: 100, low: 1, close: 99, volume: 99999999, source: "test", ingested_at: utcNow() };
    insertCandles(db, [future]);
    const after = JSON.stringify(replaySignal(db, id, DEFAULT_CONFIG));
    assert.equal(before, after);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("pipeline: evaluate 7d/14d on fixture, report contains evidence and no BUY/SELL", () => {
  const { dir, db, pool } = setupFixture();
  try {
    const candles = db.prepare("SELECT * FROM candles WHERE pool_id = ? ORDER BY timestamp ASC").all(pool.id) as unknown as CandleRow[];
    const detected = detectSignals("FIXTUREPOOL", candles, [], DEFAULT_CONFIG);
    const id = insertSignal(db, { pool_id: pool.id, signal_type: "UNUSUAL_TURNOVER", detected_at: detected[0].detectedAt, baseline_value: detected[0].baselineValue, observed_value: detected[0].observedValue, price_change_pct: detected[0].priceChangePct, evidence_json: JSON.stringify(detected[0].evidence), engine_version: DEFAULT_CONFIG.engineVersion, created_at: utcNow() });
    const eventTs = detected[0].detectedAt;
    for (const w of [7, 14]) {
      const after = candles.filter((c) => c.timestamp > eventTs && c.timestamp <= eventTs + w * DAY);
      const out = evaluateOutcome(eventTs, detected[0].observedValue ?? 0, after, [] as unknown as SnapshotRow[], w, DEFAULT_CONFIG, "day", { baselineVolumeUsd: detected[0].baselineValue });
      assert.equal(out.label, "SURVIVED"); // post-event volume 1200 > $500 minimum
      upsertOutcome(db, { signal_id: id, evaluation_window_days: w, evaluated_at: utcNow(), outcome_label: out.label, observed_metrics_json: JSON.stringify(out.metrics), evaluation_version: DEFAULT_CONFIG.evaluationVersion });
    }
    assert.equal(getOutcomes(db, id).length, 2);
    const report = buildFieldReport(db, id, DEFAULT_CONFIG);
    assert.match(report, /Field Report/);
    assert.match(report, /SURVIVED/);
    assert.doesNotMatch(report, /you should (buy|sell)|recommendation to (buy|sell)|Rating: (BUY|SELL)/i);
    assert.match(report, /no BUY\/SELL recommendation/);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("replay: same-pool signal within 14 days is excluded, exactly like compare (M4)", () => {
  const dir = mkdtempSync(join(tmpdir(), "atlas-replay-m4-"));
  const dbPath = join(dir, "test.db");
  const db = openDb({ ...DEFAULT_CONFIG, dbPath });
  try {
    // Pool A: spikes on days 20, 30, 35 (each 5x, +2% price move). The day-30
    // spike sits inside the day-35 target's 14-day window; day 20 does not.
    const mkCandles = (poolId: number, spikeDays: number[]): Omit<CandleRow, "id">[] =>
      Array.from({ length: 60 }, (_, d) => {
        const spike = spikeDays.includes(d);
        const open = 1;
        const close = spike ? 1.02 : 1.01;
        return { pool_id: poolId, timeframe: "day", timestamp: FIXTURE_START_TS + d * DAY, open, high: 1.03, low: 0.99, close, volume: spike ? 5000 : 1000, source: "test", ingested_at: utcNow() };
      });
    const poolA = upsertPool(db, { network: "solana", pool_address: "POOL-A", base_token_symbol: "A", quote_token_symbol: "SOL" });
    const poolB = upsertPool(db, { network: "solana", pool_address: "POOL-B", base_token_symbol: "B", quote_token_symbol: "SOL" });
    insertCandles(db, mkCandles(poolA.id, [20, 30, 35]));
    insertCandles(db, mkCandles(poolB.id, [32]));
    const insertDetected = (poolId: number, address: string): number[] => {
      const candles = db.prepare("SELECT * FROM candles WHERE pool_id = ? ORDER BY timestamp ASC").all(poolId) as unknown as CandleRow[];
      const detected = detectSignals(address, candles, [], DEFAULT_CONFIG);
      return detected.map((d) => insertSignal(db, { pool_id: poolId, signal_type: "UNUSUAL_TURNOVER", detected_at: d.detectedAt, baseline_value: d.baselineValue, observed_value: d.observedValue, price_change_pct: d.priceChangePct, evidence_json: JSON.stringify(d.evidence), engine_version: DEFAULT_CONFIG.engineVersion, created_at: utcNow() }));
    };
    const idsA = insertDetected(poolA.id, "POOL-A");
    insertDetected(poolB.id, "POOL-B");
    assert.equal(idsA.length, 3, "pool A should have signals on days 20, 30, 35");
    const targetId = db.prepare("SELECT id FROM signals WHERE pool_id = ? AND detected_at = ?").get(poolA.id, FIXTURE_START_TS + 35 * DAY) as unknown as { id: number };
    const day30 = new Date((FIXTURE_START_TS + 30 * DAY) * 1000).toISOString().slice(0, 10);
    const day20 = new Date((FIXTURE_START_TS + 20 * DAY) * 1000).toISOString().slice(0, 10);
    const day32 = new Date((FIXTURE_START_TS + 32 * DAY) * 1000).toISOString().slice(0, 10);
    // Compare (buildCandidates) excludes the overlapping same-pool signal.
    const compareDates = buildCandidates(db, DEFAULT_CONFIG, targetId.id, poolA.id, FIXTURE_START_TS + 35 * DAY)
      .map((c) => `${c.poolAddress}@${new Date(c.detectedAt * 1000).toISOString().slice(0, 10)}`);
    assert.ok(!compareDates.some((d) => d === `POOL-A@${day30}`), "compare must exclude the overlapping day-30 signal");
    assert.ok(compareDates.some((d) => d === `POOL-A@${day20}`), "compare must keep the day-20 signal (>= 14 days away)");
    assert.ok(compareDates.some((d) => d === `POOL-B@${day32}`), "compare must keep the other-pool day-32 signal");
    // Replay must apply the IDENTICAL rule (M4): before the fix it listed day-30.
    const replay = replaySignal(db, targetId.id, DEFAULT_CONFIG);
    assert.equal(replay.reproduced, true);
    const replayDates = replay.matchesAtDetectionTime.map((m) => `${m.poolAddress}@${m.eventDate}`);
    assert.ok(!replayDates.some((d) => d === `POOL-A@${day30}`), "replay must exclude the overlapping day-30 signal");
    assert.ok(replayDates.some((d) => d === `POOL-A@${day20}`), "replay must keep the day-20 signal");
    assert.ok(replayDates.some((d) => d === `POOL-B@${day32}`), "replay must keep the other-pool day-32 signal");
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});
