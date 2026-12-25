import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, upsertPool, insertCandles, insertSignal, utcNow, type CandleRow } from "../src/db.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { detectSignals } from "../src/engine.js";
import {
  mulberry32, timeframePopulationStats, matchControlsOptimal,
  enrollProspectiveEpisodes, prospectiveCandidateStats, formatProspectiveStats,
  PROSPECTIVE_CANDIDATE, PROSPECTIVE_RULE_HASH, type Observation,
} from "../src/stats.js";

const DAY = 86400;
const iso = (ts: number) => new Date(ts * 1000).toISOString();
function tempDb() {
  const dir = mkdtempSync(join(tmpdir(), "atlas-v19-"));
  const dbPath = join(dir, "test.db");
  return { dir, db: openDb({ ...DEFAULT_CONFIG, dbPath }) };
}
const candle = (pool_id: number, ts: number, volume: number, close = 1.01, ingested = ts + DAY): Omit<CandleRow, "id"> => ({
  pool_id, timeframe: "day", timestamp: ts, open: 1, high: Math.max(1.02, close), low: 0.99,
  close, volume, source: "test", ingested_at: iso(ingested),
});
function obs(patch: Partial<Observation>): Observation {
  return {
    group: "ordinary", poolId: 1, timestamp: 0, vlrState: "UNAVAILABLE",
    liquidityBand: "unknown", poolAgeBand: "unknown", liquidityUsd: null, poolAgeDays: null,
    baselineVolumeUsd: 1000, volumeAccel: 1, preTrend: 0, pricePreTrendPct: 0,
    volatilityPct: 2, priceChangePct: 1, close: 1.01, baselineMeanClose: 1,
    labels: new Map([[7, "SURVIVED"]]), ...patch,
  };
}

test("v1.9 H-1 AR(0.7) oracle: headline ~zero, matched-vs-ordinary manufactures lift and is demoted", () => {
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
      const pool = upsertPool(db, { network: "solana", pool_address: `AR${p}` });
      const rows: Omit<CandleRow, "id">[] = [];
      let x = 0;
      for (let d = 0; d < 220; d++) {
        x = 0.7 * x + Math.sqrt(1 - 0.49) * gauss();
        const close = rand() < 0.5 ? 1.15 : 1.02; // price flag independent of volume
        rows.push(candle(pool.id, start + d * DAY, 10000 * Math.exp(x), close));
      }
      insertCandles(db, rows);
      const detected = detectSignals(`AR${p}`, rows.map((r, i) => ({ ...r, id: i + 1 })),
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
    const w7 = timeframePopulationStats(db, DEFAULT_CONFIG, "day", start + 220 * DAY).windows[0];
    assert.ok(Math.abs(w7.liftVsPriceMoved.liftPp ?? 99) < 8,
      `headline ${w7.liftVsPriceMoved.liftPp}pp ~zero under AR null`);
    assert.ok((w7.matchedVsOrdinary.liftPp ?? 0) > 4,
      `matched-vs-ordinary ${w7.matchedVsOrdinary.liftPp}pp manufactures lift under AR null (auditor +11.7pp at 300 pools)`);
    assert.equal(w7.matchedVsOrdinary.headline, false);
    assert.match(w7.matchedVsOrdinary.interpretation, /NOT selection-adjusted/);
    assert.match(w7.matchedVsOrdinary.interpretation, /uninterpretable/);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

function spikePool(db: ReturnType<typeof openDb>, address: string, eventTs: number,
  close: number, firstSeenTs: number, ingestedTs: (ts: number) => number) {
  const pool = upsertPool(db, { network: "solana", pool_address: address });
  db.prepare("UPDATE pools SET first_seen_at = ? WHERE id = ?").run(iso(firstSeenTs), pool.id);
  const rows: Omit<CandleRow, "id">[] = [];
  for (let d = 14; d >= 1; d--) {
    const ts = eventTs - d * DAY;
    rows.push(candle(pool.id, ts, 1000, 1.0, ingestedTs(ts)));
  }
  rows.push(candle(pool.id, eventTs, 5000, close, ingestedTs(eventTs)));
  for (let d = 1; d <= 14; d++) {
    const ts = eventTs + d * DAY;
    rows.push(candle(pool.id, ts, close > 1 ? 2000 : 100, 1.0, ingestedTs(ts)));
  }
  insertCandles(db, rows);
  // insertCandles clamps future stamps to real clock; these synthetic
  // episodes are dated after the real clock, so restore intended
  // provenance directly (registry logic is what is under test).
  const upd = db.prepare("UPDATE candles SET ingested_at = ? WHERE pool_id = ? AND timestamp = ?");
  for (const r of rows) upd.run(r.ingested_at, pool.id, r.timestamp);
  return pool;
}

test("v1.9 H-2 backfill trigger: discovery-after-outcome never enters registry leg", () => {
  const { dir, db } = tempDb();
  try {
    const start = PROSPECTIVE_CANDIDATE.startTs;
    const event = start + 10 * DAY;
    // Auditor trigger: full history ingested start+40d, first-seen start+40d.
    spikePool(db, "BACKFILL1", event, 1.2, start + 40 * DAY, () => start + 40 * DAY);
    spikePool(db, "BACKFILL2", event, 0.9, start + 40 * DAY, () => start + 40 * DAY);
    const res = enrollProspectiveEpisodes(db, DEFAULT_CONFIG, start + 40 * DAY);
    assert.equal(res.enrolled, 0);
    assert.equal(res.excluded, 2);
    const stats = prospectiveCandidateStats(db, DEFAULT_CONFIG, start + 40 * DAY);
    assert.equal(stats.registry.enrolled, 0);
    assert.equal(stats.windows[1].candidate.episodeCount, 0);
    assert.equal(stats.windows[1].plainSpike.episodeCount, 0);
    assert.equal(stats.windows[1].candidate.episodes.survivalRate, null);
    const text = formatProspectiveStats(stats).join("\n");
    assert.match(text, /counts only/);
    assert.doesNotMatch(text, /100\.0%|0\.0%/);
    assert.match(text, /Survivorship/);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("v1.9 H-2 genuine enrollment, cross-arm separation, edit flagged, config cannot redefine", () => {
  const { dir, db } = tempDb();
  try {
    const start = PROSPECTIVE_CANDIDATE.startTs;
    const event = start + 2 * DAY;
    spikePool(db, "GENUINE1", event, 1.2, start - 30 * DAY, (ts) => ts + DAY);
    spikePool(db, "GENUINE2", event, 0.9, start - 30 * DAY, (ts) => ts + DAY);
    // Cross-arm: same pool candidate at event, plain spike next day.
    const pool3 = spikePool(db, "GENUINE3", event, 1.2, start - 30 * DAY, (ts) => ts + DAY);
    insertCandles(db, [candle(pool3.id, event + DAY, 9000, 0.9, event + 2 * DAY)]);
    db.prepare("UPDATE candles SET ingested_at = ? WHERE pool_id = ? AND timestamp = ?")
      .run(iso(event + 2 * DAY), pool3.id, event + DAY);
    const mutatedConfig = {
      ...DEFAULT_CONFIG, minCompleteness: 0.1, vlrMultiplier: 99,
      survivalMinVolumeUsd: 1, evaluationVersion: "atlas-eval/1.4.0",
    };
    const res = enrollProspectiveEpisodes(db, mutatedConfig, event + 2 * DAY);
    assert.equal(res.enrolled, 3, `enrolled=${res.enrolled} excluded=${res.excluded}`);
    const stats = prospectiveCandidateStats(db, mutatedConfig, event + 20 * DAY);
    assert.equal(stats.ruleHash, PROSPECTIVE_RULE_HASH);
    assert.equal(stats.registry.enrolled, 3);
    assert.equal(stats.windows[1].candidate.episodeCount, 2);
    assert.equal(stats.windows[1].plainSpike.episodeCount, 1);
    assert.equal(stats.windows[1].candidate.episodes.survivalRate, null, "counts only below bar");
    // Edit enrolled event close: hash mismatch flagged/excluded, not moved.
    db.prepare("UPDATE candles SET close = 0.5 WHERE pool_id = (SELECT id FROM pools WHERE pool_address='GENUINE1') AND timestamp = ?")
      .run(event);
    const after = prospectiveCandidateStats(db, DEFAULT_CONFIG, event + 20 * DAY);
    assert.equal(after.registry.flaggedInputMismatch, 1);
    assert.equal(after.windows[1].candidate.episodeCount, 1);
    assert.equal(after.windows[1].plainSpike.episodeCount, 1, "edited candidate does not become plain");
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("v1.9 NEW-2/NEW-3/A-6: SMD pooled denominator, eligible-only caliper SD, cap disclosed", () => {
  // Caliper: eligible pair far apart in logAccel; ineligible extremes
  // (wrong band) must not widen SD to create the pair.
  const sig = [obs({ poolId: 1, volumeAccel: Math.exp(2), baselineVolumeUsd: 1000 })];
  const ctl = [
    obs({ poolId: 2, volumeAccel: Math.exp(-2), baselineVolumeUsd: 1000 }),
    ...Array.from({ length: 100 }, (_, i) => obs({
      poolId: 100 + i, liquidityBand: ">=$1m",
      volumeAccel: Math.exp(i % 2 ? 10 : -10), baselineVolumeUsd: Math.exp(i % 2 ? 20 : 0),
    })),
  ];
  const r = matchControlsOptimal(sig, ctl, { baselineSeconds: 14 * DAY, windowSeconds: 7 * DAY });
  assert.equal(r.pairs.length, 0, "ineligible extremes must not create a caliper pair");
  // Cap: 51x51 identical eligible -> 50 pairs, cap binding disclosed.
  const sigs = Array.from({ length: 51 }, (_, i) => obs({ poolId: i + 1, timestamp: 0 }));
  const ctls = Array.from({ length: 51 }, (_, i) => obs({ poolId: 1000 + i, timestamp: 0 }));
  const capped = matchControlsOptimal(sigs, ctls, { baselineSeconds: 14 * DAY, windowSeconds: 7 * DAY });
  assert.equal(capped.pairs.length, 50);
  assert.equal(capped.capBinding, true);
  assert.ok(capped.truncatedSignals >= 1);
  // SMD can exceed combined-sample cap ~2 with pooled within-group SD.
  const bal = matchControlsOptimal(
    [obs({ poolId: 1, baselineVolumeUsd: Math.exp(10) }), obs({ poolId: 2, baselineVolumeUsd: Math.exp(10.01) })],
    [obs({ poolId: 3, baselineVolumeUsd: Math.exp(0) }), obs({ poolId: 4, baselineVolumeUsd: Math.exp(0.01) })],
    { baselineSeconds: 14 * DAY, windowSeconds: 7 * DAY });
  const row = bal.balance.find((b) => b.covariate === "logBaselineVolume");
  assert.ok(Math.abs(row?.smdPre ?? 0) > 2, `SMD ${row?.smdPre} not capped at ~2`);
});
