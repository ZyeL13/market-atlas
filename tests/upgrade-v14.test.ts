import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openDb, upsertPool, insertCandles, insertSignal, getOutcomes, utcNow, type CandleRow } from "../src/db.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { matchPatterns, type MatchCandidate } from "../src/engine.js";
import { evaluatePendingOutcomes } from "../src/evaluate.js";
import { normalizeOhlcv, normalizePoolList } from "../src/gecko.js";
import { clusterEpisodes, timeframePopulationStats, honestyReport, formatHonestyReport } from "../src/stats.js";
import { backupDatabase } from "../src/backup.js";
import type { DayFeatures } from "../src/features.js";
import { FIXTURE_START_TS } from "./fixture.js";

const DAY = 86400;
const HOUR = 3600;

function tempDb() {
  const dir = mkdtempSync(join(tmpdir(), "atlas-v14-"));
  const dbPath = join(dir, "test.db");
  const db = openDb({ ...DEFAULT_CONFIG, dbPath });
  return { dir, dbPath, db };
}

test("L2: evaluate covers ALL signals — the oldest of >500 gets outcomes", () => {
  const { dir, db } = tempDb();
  try {
    const pool = upsertPool(db, { network: "solana", pool_address: "POOL", base_token_symbol: "X", quote_token_symbol: "SOL" });
    const n = 505;
    const candles: Omit<CandleRow, "id">[] = Array.from({ length: n + 20 }, (_, d) => ({
      pool_id: pool.id, timeframe: "day", timestamp: FIXTURE_START_TS + d * DAY,
      open: 1, high: 1.01, low: 0.99, close: 1, volume: 2000, source: "test", ingested_at: utcNow(),
    }));
    insertCandles(db, candles);
    let oldestId = -1;
    for (let i = 0; i < n; i++) {
      const id = insertSignal(db, {
        pool_id: pool.id, signal_type: "UNUSUAL_TURNOVER", timeframe: "day",
        detected_at: FIXTURE_START_TS + i * DAY, baseline_value: 1000, observed_value: 5000,
        price_change_pct: 1, evidence_json: JSON.stringify({ feature: { volume: 5000, volumeBaseline: 1000, volumeAccel: 5, priceChangePct: 1, volatilityPct: 2, vlr: null, vlrAccel: null, completeness: 1, baselineCount: 14 }, liquidityNote: "", interpretation: "" }),
        engine_version: DEFAULT_CONFIG.engineVersion, created_at: utcNow(),
      });
      if (i === 0) oldestId = id;
    }
    const results = evaluatePendingOutcomes(db, DEFAULT_CONFIG, FIXTURE_START_TS + (n + 20) * DAY, "day");
    assert.equal(results.length, n * 2, "every signal, both windows");
    assert.equal(getOutcomes(db, oldestId).length, 2, "oldest signal evaluated (was permanently capped out pre-L2-fix)");
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("L16: one malformed pool item is skipped + counted, scan list survives", () => {
  const good = { attributes: { address: "ABC", name: "X / SOL", reserve_in_usd: "5000" } };
  const { pools, skipped } = normalizePoolList([good, { attributes: {} }, null, "junk", good]);
  assert.equal(pools.length, 2);
  assert.equal(skipped, 3);
  assert.throws(() => normalizePoolList({ not: "an array" }), /data array/);
});

test("L7: normalizeOhlcv rejects negative/zero prices, negative volume, absurd timestamps; zero volume is legit", () => {
  const ts = FIXTURE_START_TS;
  const rows = [
    [ts, 1, 1.1, 0.9, 1, 100],               // valid
    [ts + DAY, 1, 1.1, 0.9, 1, 0],           // zero volume: legitimate no-trade period
    [ts + 2 * DAY, 1, 1.1, 0.9, 1, -5],      // negative volume
    [ts + 3 * DAY, -1, 1.1, 0.9, 1, 100],    // negative price
    [ts + 4 * DAY, 0, 1.1, 0.9, 1, 100],     // zero price
    [ts * 1000, 1, 1.1, 0.9, 1, 100],        // millisecond timestamp
    [1000000000, 1, 1.1, 0.9, 1, 100],       // 2001: before sane range
    [ts + 5 * DAY + 0.5, 1, 1.1, 0.9, 1, 100], // fractional timestamp
  ];
  const out = normalizeOhlcv({ data: { attributes: { ohlcv_list: rows } } });
  assert.deepEqual(out.map((c) => c.timestamp), [ts, ts + DAY]);
  assert.equal(out[1].volume, 0);
});

function feat(volumeAccel: number, priceChangePct: number, volatilityPct: number): DayFeatures {
  return {
    timestamp: FIXTURE_START_TS, open: 1, high: 1, low: 1, close: 1, volume: 1000,
    priceChangePct, volatilityPct, volumeBaseline: 1000, volumeAccel,
    baselineCount: 14, vlr: null, vlrBaseline: null, vlrAccel: null, completeness: 1,
  };
}

test("L8+L9: scaling excludes the target; distance is true Euclidean, not RMS", () => {
  // log10(volumeAccel): target 2, candidate A 0, candidate B 2.
  // Candidate-population std of [0, 2] is 1 (including the target would
  // give std([0,2,2]) = 0.943 and a different distance).
  const target = feat(100, 0, 0);
  const cand = (accel: number, addr: string): MatchCandidate => ({
    poolId: 2, poolAddress: addr, detectedAt: FIXTURE_START_TS, features: feat(accel, 0, 0),
    outcome7d: null, outcome14d: null,
  });
  const matches = matchPatterns(target, [cand(1, "A"), cand(100, "B")]);
  const a = matches.find((m) => m.poolAddress === "A")!;
  const b = matches.find((m) => m.poolAddress === "B")!;
  // Only volumeAccel differs: scaled diff = (2-0)/1 = 2 over 3 shared
  // features. Euclidean distance = 2; old RMS would be 2/sqrt(3) = 1.155.
  assert.ok(Math.abs(a.distance - 2) < 1e-9, `distance ${a.distance}`);
  assert.ok(Math.abs(a.similarity - 1 / 3) < 1e-9);
  assert.equal(b.distance, 0);
  assert.equal(b.similarity, 1);
});

test("episodes: chaining, gap boundary, pool + timeframe isolation", () => {
  const sig = (id: number, pool_id: number, timeframe: "day" | "hour", detected_at: number) =>
    ({ id, pool_id, timeframe, detected_at });
  const t0 = FIXTURE_START_TS;
  const episodes = clusterEpisodes([
    sig(1, 1, "hour", t0),
    sig(2, 1, "hour", t0 + 12 * HOUR),
    sig(3, 1, "hour", t0 + 36 * HOUR), // 24h after previous: chained in, span 36h > gap
    sig(4, 1, "hour", t0 + 61 * HOUR), // 25h gap: new episode
    sig(5, 2, "hour", t0 + HOUR),      // different pool: own episode
    sig(6, 1, "day", t0),              // different timeframe: own episode
    sig(7, 1, "day", t0 + 7 * DAY),    // exactly 7d: same episode
    sig(8, 1, "day", t0 + 15 * DAY),   // 8d gap: new episode
  ]);
  assert.equal(episodes.length, 5);
  const first = episodes.find((e) => e.firstSignalId === 1)!;
  assert.deepEqual(first.signalIds, [1, 2, 3]);
  assert.equal(first.endAt - first.startAt, 36 * HOUR);
  assert.deepEqual(episodes.find((e) => e.firstSignalId === 6)!.signalIds, [6, 7]);
});

test("null baseline + episodes + honesty on a known fixture (signal dies, base rate mixed)", () => {
  const { dir, db } = tempDb();
  try {
    const pool = upsertPool(db, { network: "solana", pool_address: "POOL", base_token_symbol: "X", quote_token_symbol: "SOL" });
    // 60 daily candles: $1000 baseline, spike $5000 at day 30, then $100.
    const candles: Omit<CandleRow, "id">[] = Array.from({ length: 60 }, (_, d) => ({
      pool_id: pool.id, timeframe: "day", timestamp: FIXTURE_START_TS + d * DAY,
      open: 1, high: 1.03, low: 0.99, close: 1.01,
      volume: d === 30 ? 5000 : d > 30 ? 100 : 1000, source: "test", ingested_at: utcNow(),
    }));
    insertCandles(db, candles);
    insertSignal(db, {
      pool_id: pool.id, signal_type: "UNUSUAL_TURNOVER", timeframe: "day",
      detected_at: FIXTURE_START_TS + 30 * DAY, baseline_value: 1000, observed_value: 5000,
      price_change_pct: 1, evidence_json: JSON.stringify({ feature: { volume: 5000, volumeBaseline: 1000, volumeAccel: 5, priceChangePct: 1, volatilityPct: 2, vlr: null, vlrAccel: null, completeness: 1, baselineCount: 14 }, liquidityNote: "", interpretation: "" }),
      engine_version: DEFAULT_CONFIG.engineVersion, created_at: utcNow(),
    });
    const now = FIXTURE_START_TS + 60 * DAY;
    evaluatePendingOutcomes(db, DEFAULT_CONFIG, now, "day");

    const stats = timeframePopulationStats(db, DEFAULT_CONFIG, "day", now);
    assert.equal(stats.signalCount, 1);
    assert.equal(stats.episodeCount, 1);
    const w7 = stats.windows.find((w) => w.windowPeriods === 7)!;
    assert.equal(w7.raw.survivalRate, null, "tiny-n gated (F-A2)"); assert.equal(w7.raw.deadEnd, 1);
    assert.equal(w7.episodes.survivalRate, null); assert.equal(w7.episodes.deadEnd, 1);
    // Eligible ordinary candles (i>=14, window elapsed, excl. day 30):
    // 7d: i=14..53 excl 30 = 39. v1.8.0 (H-1): ordinary controls are
    // sampled NON-OVERLAPPING with separation >= window (7d), not
    // chained into one first-candle episode: sampled days 14,21,28,35,
    // 42,49 -> survived 14,21; dead 28 (post mean below baseline), 35,
    // 42, 49 (post $100 floor). Lift is INSUFFICIENT (1 signal episode)
    // and therefore not printed numerically (A-13).
    assert.equal(w7.nullBaseline.eligibleCandles, 39);
    assert.equal(w7.groups.ordinary.episodeCount, 7, "sampled days 14..56 step 7; day 56 window not yet elapsed, 6 conclusive");
    assert.equal(w7.nullBaseline.survived, 2);
    assert.equal(w7.nullBaseline.deadEnd, 4);
    assert.equal(w7.nullBaseline.survivalRate, null); // 2/6 counts asserted above, rate gated
    assert.equal(w7.liftPp, null, "insufficient lift is not printed numerically");
    assert.equal(w7.liftVsOrdinary.sufficient, false);
    const w14 = stats.windows.find((w) => w.windowPeriods === 14)!;
    assert.equal(w14.nullBaseline.eligibleCandles, 32);

    const honesty = honestyReport(db, DEFAULT_CONFIG, now);
    assert.equal(honesty.vlrCoverage.nonNull, 0);
    assert.equal(honesty.vlrCoverage.totalSignals, 1);
    assert.equal(honesty.signalsWithoutOutcomes.day, 0);
    assert.equal(honesty.missingElapsedWindows.day, 0);
    const text = formatHonestyReport(honesty);
    for (const needle of ["VLR-acceleration coverage: 0/1", "HEADLINE lift vs price-moved spikes", "Selection bias", "CONDITIONAL survival", "Known limits", "No historical liquidity"]) {
      assert.ok(text.includes(needle), `honesty text missing: ${needle}`);
    }
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("backup: VACUUM INTO copy, integrity ok, refuses overwrite", () => {
  const { dir, db } = tempDb();
  try {
    upsertPool(db, { network: "solana", pool_address: "POOL", base_token_symbol: "X", quote_token_symbol: "SOL" });
    const when = new Date("2026-12-23T12:00:00Z");
    const result = backupDatabase(db, join(dir, "backups"), when);
    assert.ok(existsSync(result.path));
    assert.ok(result.sizeBytes > 0);
    assert.equal(result.integrity, "ok");
    const copy = new DatabaseSync(result.path, { readOnly: true });
    try {
      const n = (copy.prepare("SELECT COUNT(*) AS n FROM pools").get() as unknown as { n: number }).n;
      assert.equal(n, 1);
    } finally { copy.close(); }
    assert.throws(() => backupDatabase(db, join(dir, "backups"), when), /refusing to overwrite/);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("CLI: honesty, status, backup run against a temp DB", () => {
  const { dir, dbPath, db } = tempDb();
  const pool = upsertPool(db, { network: "solana", pool_address: "POOL", base_token_symbol: "X", quote_token_symbol: "SOL" });
  insertCandles(db, Array.from({ length: 40 }, (_, d) => ({
    pool_id: pool.id, timeframe: "day" as const, timestamp: FIXTURE_START_TS + d * DAY,
    open: 1, high: 1.01, low: 0.99, close: 1, volume: 2000, source: "test", ingested_at: utcNow(),
  })));
  db.close();
  try {
    const cli = resolve(process.cwd(), "dist/src/cli.js");
    const run = (args: string[]) => spawnSync(process.execPath, [cli, ...args], {
      cwd: process.cwd(), env: { ...process.env, ATLAS_DB: dbPath }, encoding: "utf-8",
    });
    const honesty = run(["honesty"]);
    assert.equal(honesty.status, 0, honesty.stderr);
    assert.match(honesty.stdout, /Selection bias/);
    assert.match(honesty.stdout, /HEADLINE lift vs price-moved spikes/);
    const status = run(["status"]);
    assert.equal(status.status, 0, status.stderr);
    assert.match(status.stdout, /episodes/);
    const backup = run(["backup"]);
    assert.equal(backup.status, 0, backup.stderr);
    assert.match(backup.stdout, /integrity_check: ok/);
    assert.ok(existsSync(join(dir, "backups")), "default backup dir sits next to the DB");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
