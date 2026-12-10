import test from "node:test";
import assert from "node:assert/strict";
import { computeFeatures, priceChangePct, completenessRatio, mean } from "../src/features.js";
import type { CandleRow, SnapshotRow } from "../src/db.js";

function candle(ts: number, volume: number, open = 1, close = 1.02): CandleRow {
  return { id: 0, pool_id: 1, timeframe: "day", timestamp: ts, open, high: Math.max(open, close) * 1.01, low: Math.min(open, close) * 0.99, close, volume, source: "test", ingested_at: "2026-01-01T00:00:00.000Z" };
}
const DAY = 86400;
const base = 1764547200;

test("priceChangePct: basic, zero open is null (no division by zero)", () => {
  assert.equal(priceChangePct(100, 110), 10);
  assert.equal(priceChangePct(100, 90), -10);
  assert.equal(priceChangePct(0, 10), null);
});

test("mean: empty is null", () => {
  assert.equal(mean([]), null);
  assert.equal(mean([2, 4]), 3);
});

test("volume baseline excludes the current observation", () => {
  const candles = Array.from({ length: 15 }, (_, i) => candle(base + i * DAY, 100));
  candles[14].volume = 1000; // spike today must not enter its own baseline
  const feats = computeFeatures(candles, [], 14);
  assert.equal(feats[14].volumeBaseline, 100);
  assert.equal(feats[14].volumeAccel, 10);
  assert.equal(feats[14].baselineCount, 14);
});

test("volume acceleration is null when baseline is zero", () => {
  const candles = Array.from({ length: 15 }, (_, i) => candle(base + i * DAY, 0));
  candles[14].volume = 500;
  const feats = computeFeatures(candles, [], 14);
  assert.equal(feats[14].volumeBaseline, 0);
  assert.equal(feats[14].volumeAccel, null);
});

test("VLR is null with no liquidity snapshot — never fabricated", () => {
  const candles = Array.from({ length: 20 }, (_, i) => candle(base + i * DAY, 100));
  const feats = computeFeatures(candles, [], 14);
  for (const f of feats) assert.equal(f.vlr, null);
});

test("VLR uses only snapshots at/before the candle (point-in-time)", () => {
  const candles = Array.from({ length: 20 }, (_, i) => candle(base + i * DAY, 1000));
  // Snapshot recorded on day 15 must NOT apply to days 0-14.
  const snaps: SnapshotRow[] = [{ id: 1, pool_id: 1, timestamp: base + 15 * DAY, liquidity_usd: 500, volume_24h: null, price_usd: null, source: "test", ingested_at: "2026-01-01T00:00:00.000Z" }];
  const feats = computeFeatures(candles, snaps, 14);
  assert.equal(feats[10].vlr, null);
  assert.equal(feats[15].vlr, 2); // 1000 / 500
  assert.equal(feats[19].vlr, 2);
});

test("completeness drops when candles are missing", () => {
  const candles = [candle(base, 100), candle(base + 2 * DAY, 100), candle(base + 3 * DAY, 100)];
  assert.ok(completenessRatio(candles, 2, 14) < 1);
  const full = Array.from({ length: 15 }, (_, i) => candle(base + i * DAY, 100));
  assert.equal(completenessRatio(full, 14, 14), 1);
});
