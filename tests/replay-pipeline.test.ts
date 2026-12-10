import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, upsertPool, insertCandles, insertSignal, upsertOutcome, getOutcomes, utcNow } from "../src/db.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { detectSignals, evaluateOutcome } from "../src/engine.js";
import { replaySignal } from "../src/replay.js";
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
      const out = evaluateOutcome(eventTs, detected[0].observedValue ?? 0, after, [] as unknown as SnapshotRow[], w, DEFAULT_CONFIG);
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
