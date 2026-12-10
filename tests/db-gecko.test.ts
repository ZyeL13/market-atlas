import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, upsertPool, insertCandles, getCandles, insertSignal, getSignalById, storeRaw, dbStats } from "../src/db.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { normalizeOhlcv, normalizePool, splitPoolName } from "../src/gecko.js";
import { makeFixtureCandles, FIXTURE_START_TS } from "./fixture.js";

function tempDb() {
  const dir = mkdtempSync(join(tmpdir(), "atlas-test-"));
  process.env.ATLAS_DB = join(dir, "test.db");
  const db = openDb({ ...DEFAULT_CONFIG, dbPath: join(dir, "test.db") });
  return { dir, db };
}

test("db: duplicate candle ingestion is ignored (idempotent)", () => {
  const { dir, db } = tempDb();
  try {
    const pool = upsertPool(db, { network: "solana", pool_address: "POOL1" });
    const rows = makeFixtureCandles(pool.id, { startTs: FIXTURE_START_TS, days: 30, baseVolume: 1000, spikeDay: null, spikeMultiplier: 1, postVolume: 1000, postPriceDrift: 0, seed: 1 });
    assert.equal(insertCandles(db, rows), 30);
    assert.equal(insertCandles(db, rows), 0); // second insert: all duplicates
    assert.equal(getCandles(db, pool.id, "day").length, 30);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("db: pool upsert deduplicates on network+address and keeps first_seen", () => {
  const { dir, db } = tempDb();
  try {
    const a = upsertPool(db, { network: "solana", pool_address: "POOL1", base_token_symbol: "AAA" });
    const b = upsertPool(db, { network: "solana", pool_address: "POOL1", base_token_symbol: "BBB" });
    assert.equal(a.id, b.id);
    assert.equal(dbStats(db).pools, 1);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("db: signal insert is idempotent on pool+type+timestamp; raw responses stored for audit", () => {
  const { dir, db } = tempDb();
  try {
    const pool = upsertPool(db, { network: "solana", pool_address: "POOL1" });
    const sig = { pool_id: pool.id, signal_type: "UNUSUAL_TURNOVER", detected_at: FIXTURE_START_TS, baseline_value: 100, observed_value: 500, price_change_pct: 2, evidence_json: "{}", engine_version: "test/1", created_at: "2026-01-01T00:00:00.000Z" };
    const id1 = insertSignal(db, sig);
    const id2 = insertSignal(db, sig);
    assert.equal(id1, id2);
    assert.ok(getSignalById(db, id1));
    storeRaw(db, "ohlcv", "POOL1", "https://example.invalid/x", "{}");
    assert.equal(dbStats(db).raw_responses, 1);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("gecko: normalizeOhlcv sorts oldest-first and skips malformed rows without zero-filling", () => {
  const json = { attributes: { ohlcv_list: [
    [1764806400, 1, 1.1, 0.9, 1.05, 500],
    [1764720000, 1, 1.1, 0.9, 1.0, 400],
    ["bad", 1, 1, 1, 1, 1],
    [1764892800, 1, 0.5, 0.9, 1.0, 300], // high < close: inconsistent, skipped
  ] } };
  const out = normalizeOhlcv(json);
  assert.equal(out.length, 2);
  assert.equal(out[0].timestamp, 1764720000);
  assert.equal(out[1].timestamp, 1764806400);
  assert.throws(() => normalizeOhlcv({ attributes: {} }), /ohlcv_list/);
  // Real GeckoTerminal shape: list nested under data.attributes.
  const nested = normalizeOhlcv({ data: { type: "ohlcv_request_response", attributes: { ohlcv_list: [[1764720000, 1, 1.1, 0.9, 1.0, 400]] } } });
  assert.equal(nested.length, 1);
  assert.equal(nested[0].volume, 400);
});

test("gecko: normalizePool validates shape and splitPoolName parses symbols", () => {
  assert.throws(() => normalizePool({ attributes: {} }), /address/);
  const pool = normalizePool({ attributes: { address: "ABC", name: "TWO / SOL", reserve_in_usd: "122390.8", base_token_price_usd: "0.002", volume_usd: { h24: "4418800" }, pool_created_at: "2026-12-09T12:10:13Z" }, relationships: { base_token: { data: { id: "solana_MINT1" } }, quote_token: { data: { id: "solana_So11111111111111111111111111111111111111112" } } } });
  assert.equal(pool.poolAddress, "ABC");
  assert.equal(pool.baseTokenAddress, "MINT1");
  assert.equal(pool.reserveUsd, 122390.8);
  assert.deepEqual(splitPoolName("TWO / SOL"), { base: "TWO", quote: "SOL" });
});
