import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, upsertPool, insertCandles, insertSignal, upsertOutcome, getOutcomes, utcNow } from "../src/db.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { detectSignals } from "../src/engine.js";
import { evaluatePendingOutcomes } from "../src/evaluate.js";
import { makeFixtureCandles, FIXTURE_START_TS } from "./fixture.js";
import type { CandleRow } from "../src/db.js";

const DAY = 86400;

/** Temp DB with one fixture signal (event $5k, post-event mean $1.2k). */
function setupFixture() {
  const dir = mkdtempSync(join(tmpdir(), "atlas-evaluate-"));
  const dbPath = join(dir, "test.db");
  const db = openDb({ ...DEFAULT_CONFIG, dbPath });
  const pool = upsertPool(db, { network: "solana", pool_address: "FIXTUREPOOL", base_token_symbol: "FIX", quote_token_symbol: "SOL" });
  const rows = makeFixtureCandles(pool.id, { startTs: FIXTURE_START_TS, days: 60, baseVolume: 1000, spikeDay: 30, spikeMultiplier: 5, postVolume: 1200, postPriceDrift: 0.2, seed: 42 });
  insertCandles(db, rows);
  const candles = db.prepare("SELECT * FROM candles WHERE pool_id = ? ORDER BY timestamp ASC").all(pool.id) as unknown as CandleRow[];
  const detected = detectSignals("FIXTUREPOOL", candles, [], DEFAULT_CONFIG);
  assert.equal(detected.length, 1);
  const id = insertSignal(db, { pool_id: pool.id, signal_type: "UNUSUAL_TURNOVER", detected_at: detected[0].detectedAt, baseline_value: detected[0].baselineValue, observed_value: detected[0].observedValue, price_change_pct: detected[0].priceChangePct, evidence_json: JSON.stringify(detected[0].evidence), engine_version: DEFAULT_CONFIG.engineVersion, created_at: utcNow() });
  return { dir, db, pool, id, eventTs: detected[0].detectedAt };
}

test("evaluate: unevaluated elapsed windows are evaluated; unelapsed windows are skipped", () => {
  const { dir, db, id, eventTs } = setupFixture();
  try {
    // Only the 7d window has elapsed at event+8d.
    const results = evaluatePendingOutcomes(db, DEFAULT_CONFIG, eventTs + 8 * DAY);
    assert.equal(results.length, 1);
    assert.equal(results[0].windowDays, 7);
    assert.equal(results[0].label, "SURVIVED");
    assert.equal(results[0].reevaluated, false);
    assert.equal(getOutcomes(db, id).length, 1);
    // At event+15d the 14d window is evaluated too.
    const more = evaluatePendingOutcomes(db, DEFAULT_CONFIG, eventTs + 15 * DAY);
    assert.equal(more.length, 1);
    assert.equal(more[0].windowDays, 14);
    assert.equal(getOutcomes(db, id).length, 2);
    // Third run: nothing left to do.
    assert.equal(evaluatePendingOutcomes(db, DEFAULT_CONFIG, eventTs + 15 * DAY).length, 0);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("evaluate: an outcome stored under the CURRENT version is left untouched (L3)", () => {
  const { dir, db, id, eventTs } = setupFixture();
  try {
    // Deliberately wrong label, but stamped with the current evaluation version.
    upsertOutcome(db, { signal_id: id, evaluation_window_days: 7, evaluated_at: utcNow(), outcome_label: "DEAD_END", observed_metrics_json: JSON.stringify({ reason: "hand-written", eventVolumeUsd: 5000 }), evaluation_version: DEFAULT_CONFIG.evaluationVersion });
    const results = evaluatePendingOutcomes(db, DEFAULT_CONFIG, eventTs + 8 * DAY);
    assert.equal(results.length, 0, "current-version outcomes must not be recomputed");
    assert.equal(getOutcomes(db, id)[0].outcome_label, "DEAD_END");
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("evaluate: an outcome stored under an OLD version is recomputed under the current rules (L3/M-SURV)", () => {
  const dir = mkdtempSync(join(tmpdir(), "atlas-evaluate-"));
  const dbPath = join(dir, "test.db");
  const db = openDb({ ...DEFAULT_CONFIG, dbPath });
  try {
    // Event day $100k, baseline $1k, post-event mean $2k: SURVIVED under
    // the absolute-only 1.0.0 rule and under the Phase 0 pre-event-
    // baseline ruler (2.0.0); it was DEAD_END only under the bent
    // 1.1.0-1.4.0 relative-to-event ruler.
    const pool = upsertPool(db, { network: "solana", pool_address: "POOL", base_token_symbol: "X", quote_token_symbol: "SOL" });
    const rows: Omit<CandleRow, "id">[] = Array.from({ length: 60 }, (_, d) => {
      const spike = d === 30;
      return { pool_id: pool.id, timeframe: "day", timestamp: FIXTURE_START_TS + d * DAY, open: 1, high: 1.03, low: 0.99, close: spike ? 1.02 : 1.01, volume: spike ? 100000 : d > 30 ? 2000 : 1000, source: "test", ingested_at: utcNow() };
    });
    insertCandles(db, rows);
    const candles = db.prepare("SELECT * FROM candles WHERE pool_id = ? ORDER BY timestamp ASC").all(pool.id) as unknown as CandleRow[];
    const detected = detectSignals("POOL", candles, [], DEFAULT_CONFIG);
    assert.equal(detected.length, 1);
    const id = insertSignal(db, { pool_id: pool.id, signal_type: "UNUSUAL_TURNOVER", detected_at: detected[0].detectedAt, baseline_value: detected[0].baselineValue, observed_value: detected[0].observedValue, price_change_pct: detected[0].priceChangePct, evidence_json: JSON.stringify(detected[0].evidence), engine_version: DEFAULT_CONFIG.engineVersion, created_at: utcNow() });
    const eventTs = detected[0].detectedAt;
    // As the 1.0.0 engine recorded it: SURVIVED (absolute floor only).
    for (const w of [7, 14]) {
      upsertOutcome(db, { signal_id: id, evaluation_window_days: w, evaluated_at: utcNow(), outcome_label: "SURVIVED", observed_metrics_json: JSON.stringify({ reason: "old rule" }), evaluation_version: "atlas-eval/1.0.0" });
    }
    const results = evaluatePendingOutcomes(db, DEFAULT_CONFIG, eventTs + 15 * DAY);
    assert.equal(results.length, 2);
    assert.ok(results.every((r) => r.reevaluated), "both windows were re-evaluated");
    assert.ok(results.every((r) => r.label === "SURVIVED"), "pre-event-baseline ruler: post $2k >= baseline $1k");
    const stored = getOutcomes(db, id);
    // Versioned outcomes: legacy 1.0.0 rows kept, 2.0.0 rows added.
    assert.equal(stored.filter((o) => o.evaluation_version === "atlas-eval/1.0.0").length, 2);
    assert.equal(stored.filter((o) => o.evaluation_version === DEFAULT_CONFIG.evaluationVersion).length, 2);
    // Second run: now current-version, nothing to do.
    assert.equal(evaluatePendingOutcomes(db, DEFAULT_CONFIG, eventTs + 15 * DAY).length, 0);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("evaluate: insertSignal upsert keeps the id when re-excavating (L3 enabling)", () => {
  const { dir, db, pool, id } = setupFixture();
  try {
    const candles = db.prepare("SELECT * FROM candles WHERE pool_id = ? ORDER BY timestamp ASC").all(pool.id) as unknown as CandleRow[];
    const detected = detectSignals("FIXTUREPOOL", candles, [], DEFAULT_CONFIG);
    const id2 = insertSignal(db, { pool_id: pool.id, signal_type: "UNUSUAL_TURNOVER", detected_at: detected[0].detectedAt, baseline_value: detected[0].baselineValue, observed_value: detected[0].observedValue, price_change_pct: detected[0].priceChangePct, evidence_json: JSON.stringify(detected[0].evidence), engine_version: DEFAULT_CONFIG.engineVersion, created_at: utcNow() });
    assert.equal(id2, id, "re-excavation must not renumber the signal");
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});
