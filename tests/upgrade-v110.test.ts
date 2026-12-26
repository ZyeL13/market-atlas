import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, upsertPool, insertCandles, type CandleRow } from "../src/db.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import {
  enrollProspectiveEpisodes, prospectiveCandidateStats, timeframePopulationStats,
  matchControlsOptimal, PROSPECTIVE_CANDIDATE, type Observation,
} from "../src/stats.js";

const DAY = 86400;
const iso = (ts: number) => new Date(ts * 1000).toISOString();
function tempDb() {
  const dir = mkdtempSync(join(tmpdir(), "atlas-v110-"));
  return { dir, db: openDb({ ...DEFAULT_CONFIG, dbPath: join(dir, "test.db") }) };
}
const candle = (pool_id: number, ts: number, volume: number, close = 1.01, ingested = ts + DAY): Omit<CandleRow, "id"> => ({
  pool_id, timeframe: "day", timestamp: ts, open: 1, high: Math.max(1.02, close), low: 0.99,
  close, volume, source: "test", ingested_at: iso(ingested),
});
function spikePool(db: ReturnType<typeof openDb>, address: string, eventTs: number,
  close: number, postVolume: number | null = null) {
  const pool = upsertPool(db, { network: "solana", pool_address: address });
  db.prepare("UPDATE pools SET first_seen_at = ? WHERE id = ?").run(iso(eventTs - 30 * DAY), pool.id);
  const rows: Omit<CandleRow, "id">[] = [];
  for (let d = 14; d >= 1; d--) rows.push(candle(pool.id, eventTs - d * DAY, 1000, 1.0));
  rows.push(candle(pool.id, eventTs, 5000, close));
  if (postVolume !== null) {
    for (let d = 1; d <= 14; d++) rows.push(candle(pool.id, eventTs + d * DAY, postVolume, 1.0));
  }
  insertCandles(db, rows);
  const upd = db.prepare("UPDATE candles SET ingested_at = ? WHERE pool_id = ? AND timestamp = ?");
  for (const r of rows) upd.run(r.ingested_at, pool.id, r.timestamp);
  return pool;
}
function genuine(db: ReturnType<typeof openDb>, event: number) {
  spikePool(db, "GEN1", event, 1.2, 2000);
  const res = enrollProspectiveEpisodes(db, DEFAULT_CONFIG, event + 2 * DAY);
  assert.equal(res.enrolled, 1);
  const freeze = enrollProspectiveEpisodes(db, DEFAULT_CONFIG, event + 15 * DAY);
  assert.equal(freeze.frozenOutcomes, 2, "7d+14d labels frozen at first conclusive pass");
  const stats = prospectiveCandidateStats(db, DEFAULT_CONFIG, event + 15 * DAY);
  assert.equal(stats.registry.flaggedInputMismatch, 0);
  assert.equal(stats.windows[1].candidate.episodeCount, 1);
  assert.ok(stats.registry.chainHead && stats.registry.freezeChainHead);
  return stats;
}

test("v1.10 H-2 post-event edit/delete/snapshot/arm/field tamper all flagged after freeze", () => {
  const event = PROSPECTIVE_CANDIDATE.startTs + 2 * DAY;
  const attacks: [string, (db: ReturnType<typeof openDb>) => void][] = [
    ["post volume edit", (db) => db.prepare(
      "UPDATE candles SET volume = 10 WHERE timestamp > ? AND timestamp <= ?").run(event, event + 14 * DAY)],
    ["post candle delete", (db) => db.prepare(
      "DELETE FROM candles WHERE timestamp > ?").run(event)],
    ["low-liquidity snapshot backfill within bound", (db) => db.prepare(
      `INSERT INTO snapshots (pool_id, timestamp, liquidity_usd, volume_24h, price_usd, source, ingested_at)
       SELECT id, ?, 10, NULL, NULL, 'test', ? FROM pools WHERE pool_address='GEN1'`)
      .run(event + 14 * DAY, iso(event + 15 * DAY))],
    ["arm flip", (db) => db.prepare(
      "UPDATE prospective_enrollments SET arm = 'plainSpike'").run()],
    ["enrolled_at tamper", (db) => db.prepare(
      "UPDATE prospective_enrollments SET enrolled_at = enrolled_at + 86400").run()],
    ["params tamper", (db) => db.prepare(
      "UPDATE prospective_enrollments SET params_json = '{}'").run()],
    ["freeze label edit", (db) => db.prepare(
      "UPDATE prospective_outcome_freezes SET label = 'DEAD_END'").run()],
    ["status flip excluded->enrolled forged row", (db) => db.prepare(
      `INSERT INTO prospective_enrollments (pool_id, pool_address, event_ts, arm, rule_hash, params_json,
        input_hash, provenance_ts, enrolled_at, status, flag_reason, prev_hash, row_hash)
       SELECT pool_id, pool_address, event_ts + 86400, arm, rule_hash, params_json, input_hash,
        provenance_ts, enrolled_at, 'enrolled', NULL, 'GENESIS', 'bogus' FROM prospective_enrollments LIMIT 1`).run()],
  ];
  for (const [name, attack] of attacks) {
    const { dir, db } = tempDb();
    try {
      genuine(db, event);
      attack(db);
      const stats = prospectiveCandidateStats(db, DEFAULT_CONFIG, event + 16 * DAY);
      assert.ok(stats.registry.flaggedInputMismatch >= 1, `${name}: flagged=${stats.registry.flaggedInputMismatch}`);
      assert.equal(stats.windows[1].candidate.episodeCount,
        name.startsWith("status flip") ? 1 : 0, `${name}: tampered/forged not counted`);
    } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
  }
});

test("v1.10 H-2 registry row deletion breaks chain; late backfill bounded", () => {
  const event = PROSPECTIVE_CANDIDATE.startTs + 2 * DAY;
  const { dir, db } = tempDb();
  try {
    spikePool(db, "DEL1", event, 1.2, 2000);
    spikePool(db, "DEL2", event, 1.2, 2000);
    spikePool(db, "DEL3", event, 0.9, 100);
    assert.equal(enrollProspectiveEpisodes(db, DEFAULT_CONFIG, event + 2 * DAY).enrolled, 3);
    enrollProspectiveEpisodes(db, DEFAULT_CONFIG, event + 15 * DAY);
    db.exec("PRAGMA foreign_keys = OFF");
    db.prepare("DELETE FROM prospective_enrollments WHERE pool_address = 'DEL2'").run();
    const stats = prospectiveCandidateStats(db, DEFAULT_CONFIG, event + 15 * DAY);
    assert.ok(stats.registry.flaggedInputMismatch >= 1, "chain break flagged");
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }

  const t2 = tempDb();
  try {
    const pool = spikePool(t2.db, "LATE1", event, 1.2, null); // no post candles
    assert.equal(enrollProspectiveEpisodes(t2.db, DEFAULT_CONFIG, event + 2 * DAY).enrolled, 1);
    const freeze = enrollProspectiveEpisodes(t2.db, DEFAULT_CONFIG, event + 22 * DAY);
    assert.equal(freeze.frozenOutcomes, 2, "INCONCLUSIVE frozen after provenance bound");
    // Backfill post candles ingested E+100: must not convert to SURVIVED.
    const rows: Omit<CandleRow, "id">[] = [];
    for (let d = 1; d <= 14; d++) rows.push(candle(pool.id, event + d * DAY, 2000, 1.0, event + 100 * DAY));
    insertCandles(t2.db, rows);
    const upd = t2.db.prepare("UPDATE candles SET ingested_at = ? WHERE pool_id = ? AND timestamp = ?");
    for (const r of rows) upd.run(r.ingested_at, pool.id, r.timestamp);
    const stats = prospectiveCandidateStats(t2.db, DEFAULT_CONFIG, event + 120 * DAY);
    assert.equal(stats.registry.flaggedInputMismatch, 0);
    assert.equal(stats.windows[1].candidate.episodes.inconclusive, 1);
    assert.equal(stats.windows[1].candidate.episodes.survived, 0);
  } finally { t2.db.close(); rmSync(t2.dir, { recursive: true, force: true }); }
});

test("v1.10 enrollment deadline event+2d and VLR-FAIL recorded excluded", () => {
  const event = PROSPECTIVE_CANDIDATE.startTs + 2 * DAY;
  const { dir, db } = tempDb();
  try {
    spikePool(db, "LATE-ENROLL", event, 1.2, 2000);
    const res = enrollProspectiveEpisodes(db, DEFAULT_CONFIG, event + 3 * DAY);
    assert.equal(res.enrolled, 0, "E+3 enrollment is outcome peek, excluded");
    assert.equal(res.excluded, 1);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }

  const t2 = tempDb();
  try {
    const pool = spikePool(t2.db, "VLRFAIL", event, 1.2, 2000);
    const ins = t2.db.prepare(
      `INSERT INTO snapshots (pool_id, timestamp, liquidity_usd, volume_24h, price_usd, source, ingested_at)
       VALUES (?, ?, ?, NULL, NULL, 'test', ?)`);
    for (let d = 14; d >= 1; d--) ins.run(pool.id, event - d * DAY, 10000, iso(PROSPECTIVE_CANDIDATE.startTs));
    ins.run(pool.id, event, 100000, iso(PROSPECTIVE_CANDIDATE.startTs)); // VLR accel 0.5 = FAIL (stamp <= real clock for feature horizon)
    enrollProspectiveEpisodes(t2.db, DEFAULT_CONFIG, event + 2 * DAY);
    const failRow = t2.db.prepare(
      "SELECT status, flag_reason FROM prospective_enrollments WHERE event_ts = ?").get(event) as unknown as { status: string; flag_reason: string };
    assert.equal(failRow.status, "excluded", "VLR-FAIL attempt recorded");
    assert.match(failRow.flag_reason, /VLR FAIL/);
    t2.db.prepare("DELETE FROM snapshots WHERE pool_id = ?").run(pool.id);
    enrollProspectiveEpisodes(t2.db, DEFAULT_CONFIG, event + 2 * DAY);
    const row = t2.db.prepare(
      "SELECT status FROM prospective_enrollments WHERE event_ts = ?").get(event) as unknown as { status: string };
    assert.equal(row.status, "excluded", "deleting FAIL evidence cannot erase exclusion");
  } finally { t2.db.close(); rmSync(t2.dir, { recursive: true, force: true }); }
});

test("v1.10 F-A2 rate gating in JSON stats + true multiplicity; F-A4 SMD/caliper", () => {
  const { dir, db } = tempDb();
  try {
    const event = PROSPECTIVE_CANDIDATE.startTs + 2 * DAY;
    spikePool(db, "TINY1", event, 1.2, 2000);
    const stats = timeframePopulationStats(db, DEFAULT_CONFIG, "day", event + 20 * DAY);
    const w = stats.windows[0];
    assert.equal(w.raw.survivalRate, null, "tiny-n raw rate gated in JSON");
    assert.equal(w.groups.signal.episodes.survivalRate, null);
    assert.equal(w.groups.signal.episodes.wilson95, null);
    assert.ok(w.comparisonsComputed > 15, `comparisons=${w.comparisonsComputed} true count`);
    for (const s of w.strata) assert.equal(s.stats.survivalRate, null);
    for (const split of w.walkForward) {
      for (const g of Object.values(split.groups)) assert.equal(g.survivalRate, null);
    }
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }

  const obs = (patch: Partial<Observation>): Observation => ({
    group: "ordinary", poolId: 1, timestamp: 0, vlrState: "UNAVAILABLE",
    liquidityBand: "unknown", poolAgeBand: "unknown", liquidityUsd: null, poolAgeDays: null,
    baselineVolumeUsd: 1000, volumeAccel: 1, preTrend: 0, pricePreTrendPct: 0,
    volatilityPct: 2, priceChangePct: 1, close: 1.01, baselineMeanClose: 1,
    labels: new Map([[7, "SURVIVED"]]), ...patch,
  });
  // Near-constant volatility: SMD null, never astronomic.
  const bal = matchControlsOptimal(
    [obs({ poolId: 1, volatilityPct: 2 }), obs({ poolId: 2, volatilityPct: 2 })],
    [obs({ poolId: 3, volatilityPct: 2.0000001 }), obs({ poolId: 4, volatilityPct: 2.0000001 })],
    { baselineSeconds: 14 * DAY, windowSeconds: 7 * DAY });
  const vol = bal.balance.find((b) => b.covariate === "volatilityPct");
  assert.equal(vol?.smdPre, null);
  // Same-band extremes must not widen caliper scale to create a pair.
  const sig = [obs({ poolId: 1, volumeAccel: Math.exp(2) })];
  const ctl = [
    obs({ poolId: 2, volumeAccel: Math.exp(-2) }),
    ...Array.from({ length: 40 }, (_, i) => obs({
      poolId: 100 + i, volumeAccel: Math.exp(i % 2 ? 10 : -10),
    })),
  ];
  const r = matchControlsOptimal(sig, ctl, { baselineSeconds: 14 * DAY, windowSeconds: 7 * DAY });
  assert.equal(r.pairs.length, 0, "extremes do not manufacture caliper pair");
});
