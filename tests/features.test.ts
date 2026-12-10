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

test("completeness is over the 14-day CALENDAR window, not the candle span (audit H2)", () => {
  // Candles on days {12, 17..30} relative to base; event day is day 30.
  // True window is days 16-30 (15 calendar days); 14 candles inside it.
  const days = [12, ...Array.from({ length: 14 }, (_, i) => 17 + i)];
  const candles = days.map((d) => candle(base + d * DAY, 100));
  const ratio = completenessRatio(candles, candles.length - 1, 14);
  assert.ok(Math.abs(ratio - 14 / 15) < 1e-9, `expected 14/15, got ${ratio}`);
  assert.ok(ratio >= 0.8, "gate passes under the calendar window (old span-based code returned 0.789 and failed it)");
  // A candle before the window start (day 12) must not count toward completeness.
  const withoutOld = days.slice(1).map((d) => candle(base + d * DAY, 100));
  assert.ok(Math.abs(completenessRatio(withoutOld, withoutOld.length - 1, 14) - 14 / 15) < 1e-9);
});

test("completeness: gap at the window start counts as missing (audit H2)", () => {
  // Days 1..30 minus days 16-19: 11 candles inside the window days 16-30.
  const days = Array.from({ length: 30 }, (_, i) => i + 1).filter((d) => d < 16 || d > 19);
  const candles = days.map((d) => candle(base + d * DAY, 100));
  const ratio = completenessRatio(candles, candles.length - 1, 14);
  assert.ok(Math.abs(ratio - 11 / 15) < 1e-9, `expected 11/15, got ${ratio}`);
});

test("completeness: full 15-day window is 1.0; missing is missing (never zero-filled)", () => {
  const full = Array.from({ length: 15 }, (_, i) => candle(base + i * DAY, 100));
  assert.equal(completenessRatio(full, 14, 14), 1);
  // Only the event day present: 1/15, not inflated by a short span.
  assert.ok(Math.abs(completenessRatio([candle(base + 14 * DAY, 100)], 0, 14) - 1 / 15) < 1e-9);
});
