import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFile } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { openDb, upsertPool, insertCandles, insertSignal, upsertOutcome, getOutcomes, getSignalById, utcNow, type CandleRow, type SnapshotRow } from "../src/db.js";
import { DEFAULT_CONFIG, loadConfig, timeframeParams } from "../src/config.js";
import { detectSignals } from "../src/engine.js";
import { completenessRatio, computeFeatures } from "../src/features.js";
import { evaluatePendingOutcomes } from "../src/evaluate.js";
import { buildCandidates } from "../src/matches.js";
import { replaySignal } from "../src/replay.js";
import { buildFieldReport } from "../src/report.js";
import { makeFixtureCandles, FIXTURE_START_TS } from "./fixture.js";

const HOUR = 3600;
const DAY = 86400;
const REPO = resolve(process.cwd());

function hourlyCandles(poolId: number, hours: number, spikeHour: number | null, opts: { base?: number; spikeVolume?: number; postVolume?: number; startTs?: number } = {}): Omit<CandleRow, "id">[] {
  const base = opts.base ?? 1000;
  const start = opts.startTs ?? FIXTURE_START_TS;
  return Array.from({ length: hours }, (_, h) => {
    const spike = spikeHour !== null && h === spikeHour;
    const volume = spike ? (opts.spikeVolume ?? 5000) : spikeHour !== null && h > spikeHour ? (opts.postVolume ?? base) : base;
    return {
      pool_id: poolId, timeframe: "hour", timestamp: start + h * HOUR,
      open: 1, high: 1.03, low: 0.99, close: spike ? 1.03 : 1.01,
      volume, source: "test/simulated", ingested_at: utcNow(),
    };
  });
}

function tempDb() {
  const dir = mkdtempSync(join(tmpdir(), "atlas-hourly-"));
  const dbPath = join(dir, "test.db");
  const db = openDb({ ...DEFAULT_CONFIG, dbPath });
  return { dir, dbPath, db };
}

test("hourly completeness: calendar window over hours, gaps are missing (H2 generalized)", () => {
  // 169 hourly slots in the 168h lookback window; drop 50 of them.
  const all = hourlyCandles(1, 300, null) as CandleRow[];
  const gapped = all.filter((_, i) => i < 131 || i % 3 !== 0); // gaps inside the window
  const idx = gapped.length - 1;
  const ratio = completenessRatio(gapped, idx, 168, HOUR);
  const end = gapped[idx].timestamp;
  const present = gapped.filter((c) => c.timestamp >= end - 168 * HOUR).length;
  assert.ok(Math.abs(ratio - present / 169) < 1e-9, `expected ${present}/169, got ${ratio}`);
  assert.ok(ratio < 0.8, "gapped hourly history must fail the completeness gate");
  // Full window = 1.0; candles before the window start do not count.
  assert.equal(completenessRatio(all, 299, 168, HOUR), 1);
  assert.equal(completenessRatio(all, 168, 168, HOUR), 1);
  // computeFeatures carries the same hourly completeness.
  const feats = computeFeatures(gapped, [], 168, HOUR);
  assert.ok(Math.abs(feats[idx].completeness - ratio) < 1e-9);
});

test("hourly detection: UNUSUAL_TURNOVER on hourly candles with 168h baseline", () => {
  const candles = hourlyCandles(1, 300, 200) as CandleRow[];
  const signals = detectSignals("POOL", candles, [], DEFAULT_CONFIG, "hour");
  assert.equal(signals.length, 1);
  assert.equal(signals[0].timeframe, "hour");
  assert.equal(signals[0].evidence.timeframe, "hour");
  assert.equal(signals[0].detectedAt, FIXTURE_START_TS + 200 * HOUR);
  assert.equal(signals[0].evidence.thresholds.minBaselineCandles, 168);
  assert.equal(signals[0].evidence.checks.vlrPass, null, "no liquidity: VLR check skipped, recorded");
  // The same candles under daily parameters must not be treated as hourly:
  // baseline is 14 periods, so detection differs — timeframe is not cosmetic.
  const dailyParams = timeframeParams(DEFAULT_CONFIG, "day");
  const hourlyParams = timeframeParams(DEFAULT_CONFIG, "hour");
  assert.equal(dailyParams.baselinePeriods, 14);
  assert.equal(hourlyParams.baselinePeriods, 168);
  assert.deepEqual(hourlyParams.evaluationWindowsPeriods, [24, 72]);
  assert.equal(hourlyParams.minCandles, 169);
});

test("hourly detection: VLR gate blocks when VLR acceleration is too low (H1 hourly)", () => {
  const candles = hourlyCandles(1, 300, 200) as CandleRow[];
  const eventTs = FIXTURE_START_TS + 200 * HOUR;
  const snap = (timestamp: number, liquidity: number): SnapshotRow => ({
    id: 0, pool_id: 1, timestamp, liquidity_usd: liquidity, volume_24h: null, price_usd: null, source: "test", ingested_at: utcNow(),
  });
  // Liquidity triples just before the event: VLR accel = 5x volume / 3.33x
  // liquidity = 1.5x < 3x multiplier -> blocked, even though volume accel is 5x.
  const blocked = detectSignals("POOL", candles, [snap(FIXTURE_START_TS, 1_000_000), snap(eventTs - 1, 3_333_333)], DEFAULT_CONFIG, "hour");
  assert.equal(blocked.length, 0, "vlrPass === false must block the hourly signal");
  // Constant liquidity: VLR accel = volume accel = 5x -> passes.
  const passed = detectSignals("POOL", candles, [snap(eventTs - 168 * HOUR, 1_000_000)], DEFAULT_CONFIG, "hour"); // fresh within 7d recency limit (v1.8.0)
  assert.equal(passed.length, 1);
  assert.equal(passed[0].evidence.checks.vlrPass, true);
});

test("migration 002: v1 data preserved, hourly signal coexists at a day boundary", () => {
  const dir = mkdtempSync(join(tmpdir(), "atlas-migration-"));
  const dbPath = join(dir, "v1.db");
  try {
    // Build a genuine v1-schema DB from the canonical 001 SQL, with live-like data.
    const v1 = new DatabaseSync(dbPath);
    v1.exec(readFileSync(join(REPO, "migrations/001_initial_schema.sql"), "utf-8"));
    v1.prepare("INSERT INTO schema_version (version, applied_at) VALUES (1, ?)").run(utcNow());
    v1.prepare(`INSERT INTO pools (id, network, pool_address, base_token_symbol, quote_token_symbol, first_seen_at, created_at, updated_at)
      VALUES (1, 'solana', 'POOL', 'X', 'SOL', ?, ?, ?)`).run(utcNow(), utcNow(), utcNow());
    const detectedAt = FIXTURE_START_TS; // exactly a day boundary
    v1.prepare(`INSERT INTO signals (id, pool_id, signal_type, detected_at, baseline_value, observed_value, price_change_pct, evidence_json, engine_version, created_at)
      VALUES (5, 1, 'UNUSUAL_TURNOVER', ?, 1000, 5000, 2, '{"v":1}', 'atlas-engine/1.1.0', ?)`).run(detectedAt, utcNow());
    v1.prepare(`INSERT INTO outcomes (id, signal_id, evaluation_window_days, evaluated_at, outcome_label, observed_metrics_json, evaluation_version)
      VALUES (7, 5, 7, ?, 'SURVIVED', '{"reason":"recorded"}', 'atlas-eval/1.1.0')`).run(utcNow());
    v1.prepare(`INSERT INTO reports (id, signal_id, generated_at, model, prompt_version, report_json)
      VALUES (5, 5, ?, 'gpt-6-luna', 'llm-field-report/1.0', '{"markdown":"live llm report"}')`).run(utcNow());
    v1.close();

    const db = openDb({ ...DEFAULT_CONFIG, dbPath });
    try {
      const version = db.prepare("SELECT MAX(version) AS v FROM schema_version").get() as unknown as { v: number };
      assert.equal(version.v, 8); // v1.10 schema v8
      const daily = getSignalById(db, 5);
      assert.ok(daily, "existing signal preserved with its id");
      assert.equal(daily.timeframe, "day", "existing rows backfilled as daily");
      assert.equal(daily.evidence_json, '{"v":1}');
      const outcomes = getOutcomes(db, 5);
      assert.equal(outcomes.length, 1);
      assert.equal(outcomes[0].window_periods, 7, "window_periods backfilled from evaluation_window_days");
      assert.equal(outcomes[0].evaluation_version, "atlas-eval/1.1.0");
      const report = db.prepare("SELECT model FROM reports WHERE id = 5").get() as unknown as { model: string };
      assert.equal(report.model, "gpt-6-luna", "LLM report preserved");
      // Hourly signal at the SAME timestamp must not collide with the daily one.
      const hourlyId = insertSignal(db, {
        pool_id: 1, signal_type: "UNUSUAL_TURNOVER", timeframe: "hour", detected_at: detectedAt,
        baseline_value: 100, observed_value: 500, price_change_pct: 1,
        evidence_json: '{"v":2}', engine_version: "atlas-engine/1.2.0", created_at: utcNow(),
      });
      assert.notEqual(hourlyId, 5);
      assert.equal(getSignalById(db, hourlyId)?.timeframe, "hour");
      // Re-inserting the daily signal still upserts in place (same id).
      const again = insertSignal(db, {
        pool_id: 1, signal_type: "UNUSUAL_TURNOVER", timeframe: "day", detected_at: detectedAt,
        baseline_value: 1000, observed_value: 5000, price_change_pct: 2,
        evidence_json: '{"v":1}', engine_version: "atlas-engine/1.1.0", created_at: utcNow(),
      });
      assert.equal(again, 5);
    } finally { db.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("config: hourly parameters validate loudly; unknown timeframe rejected", () => {
  const loadWith = (overrides: Record<string, unknown>) => () => {
    const dir = mkdtempSync(join(tmpdir(), "atlas-config-hourly-"));
    const path = join(dir, "atlas.config.json");
    writeFileSync(path, JSON.stringify(overrides));
    try { return loadConfig(path); } finally { rmSync(dir, { recursive: true, force: true }); }
  };
  assert.throws(loadWith({ timeframes: { hour: { baselinePeriods: 0 } } }), /timeframes\.hour\.baselinePeriods/);
  assert.throws(loadWith({ timeframes: { hour: { evaluationWindowsPeriods: [] } } }), /timeframes\.hour\.evaluationWindowsPeriods/);
  assert.throws(loadWith({ timeframes: { hour: { minCandles: 100 } } }), /timeframes\.hour\.minCandles must be >= baselinePeriods \+ 1/);
  assert.throws(loadWith({ timeframes: { week: { baselinePeriods: 4 } } }), /timeframes\.week is not a valid timeframe/);
  assert.throws(loadWith({ baselineDays: 10, timeframes: { day: { baselinePeriods: 14, evaluationWindowsPeriods: [7, 14], minCandles: 15 } } }), /disagrees with timeframes\.day/);
  const cfg = loadWith({})();
  assert.equal(cfg.timeframes.hour.baselinePeriods, 168);
  assert.deepEqual(cfg.timeframes.hour.evaluationWindowsPeriods, [24, 72]);
});

test("CLI: --timeframe validation is loud; status breaks down by timeframe", async () => {
  const { dir, dbPath, db } = tempDb();
  db.close();
  const run = (args: string[]) => new Promise<{ code: number; stdout: string; stderr: string }>((resolvePromise) => {
    execFile("node", ["dist/src/cli.js", ...args], { cwd: REPO, env: { ...process.env, ATLAS_DB: dbPath }, timeout: 30_000 },
      (err, stdout, stderr) => resolvePromise({ code: (err as { code?: number } | null)?.code ?? 0, stdout: String(stdout), stderr: String(stderr) }));
  });
  try {
    const bad = await run(["status", "--timeframe", "week"]);
    assert.notEqual(bad.code, 0, "unknown --timeframe must exit non-zero");
    assert.match(bad.stderr + bad.stdout, /invalid --timeframe value/);
    const badEq = await run(["excavate", "POOL", "--timeframe=minute"]);
    assert.notEqual(badEq.code, 0);
    const ok = await run(["status", "--timeframe", "hour"]);
    assert.equal(ok.code, 0, ok.stderr);
    assert.match(ok.stdout, /candles: day=0, hour=0/);
    assert.match(ok.stdout, /signals: day=0, hour=0/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("timeframe isolation: compare/replay candidates never mix hourly and daily", () => {
  const { dir, db } = tempDb();
  try {
    const mkPool = (address: string) => upsertPool(db, { network: "solana", pool_address: address, base_token_symbol: "X", quote_token_symbol: "SOL" });
    // Daily target (pool A, spike day 35) + daily candidate (pool C, spike day 20).
    const poolA = mkPool("POOL-A");
    insertCandles(db, makeFixtureCandles(poolA.id, { startTs: FIXTURE_START_TS, days: 60, baseVolume: 1000, spikeDay: 35, spikeMultiplier: 5, postVolume: 1200, postPriceDrift: 0.2, seed: 42 }));
    const poolC = mkPool("POOL-C");
    insertCandles(db, makeFixtureCandles(poolC.id, { startTs: FIXTURE_START_TS, days: 60, baseVolume: 1000, spikeDay: 20, spikeMultiplier: 5, postVolume: 1200, postPriceDrift: 0.2, seed: 7 }));
    // Hourly candidate (pool B, spike hour 200 — before the daily target).
    const poolB = mkPool("POOL-B");
    insertCandles(db, hourlyCandles(poolB.id, 400, 200));

    const insertDetected = (poolId: number, address: string, tf: "day" | "hour") => {
      const candles = db.prepare("SELECT * FROM candles WHERE pool_id = ? AND timeframe = ? ORDER BY timestamp ASC").all(poolId, tf) as unknown as CandleRow[];
      const detected = detectSignals(address, candles, [], DEFAULT_CONFIG, tf);
      assert.equal(detected.length, 1, `${address} ${tf} fixture must yield one signal`);
      return insertSignal(db, {
        pool_id: poolId, signal_type: "UNUSUAL_TURNOVER", timeframe: tf, detected_at: detected[0].detectedAt,
        baseline_value: detected[0].baselineValue, observed_value: detected[0].observedValue,
        price_change_pct: detected[0].priceChangePct, evidence_json: JSON.stringify(detected[0].evidence),
        engine_version: DEFAULT_CONFIG.engineVersion, created_at: utcNow(),
      });
    };
    const dailyTarget = insertDetected(poolA.id, "POOL-A", "day");
    const dailyCandidate = insertDetected(poolC.id, "POOL-C", "day");
    const hourlyCandidate = insertDetected(poolB.id, "POOL-B", "hour");

    const target = getSignalById(db, dailyTarget)!;
    const candidates = buildCandidates(db, DEFAULT_CONFIG, dailyTarget, poolA.id, target.detected_at);
    assert.ok(candidates.some((c) => c.poolAddress === "POOL-C"), "daily candidate included");
    assert.ok(!candidates.some((c) => c.poolAddress === "POOL-B"), "hourly candidate must never mix into daily compare");

    const hourlyTarget = getSignalById(db, hourlyCandidate)!;
    const hourlyCandidates = buildCandidates(db, DEFAULT_CONFIG, hourlyCandidate, poolB.id, hourlyTarget.detected_at);
    assert.equal(hourlyCandidates.length, 0, "daily signals must never mix into hourly compare");

    const replay = replaySignal(db, dailyTarget, DEFAULT_CONFIG);
    assert.equal(replay.timeframe, "day");
    assert.ok(!replay.matchesAtDetectionTime.some((m) => m.poolAddress === "POOL-B"), "hourly match must not appear in daily replay");
    const hourlyReplay = replaySignal(db, hourlyCandidate, DEFAULT_CONFIG);
    assert.equal(hourlyReplay.timeframe, "hour");
    assert.equal(hourlyReplay.reproduced, true);
    assert.equal(hourlyReplay.matchesAtDetectionTime.length, 0);
    void dailyCandidate;
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("evaluate: daily outcomes under atlas-eval/1.1.0 are untouched by the 1.2.0 bump", () => {
  const { dir, db } = tempDb();
  try {
    const pool = upsertPool(db, { network: "solana", pool_address: "POOL", base_token_symbol: "X", quote_token_symbol: "SOL" });
    insertCandles(db, makeFixtureCandles(pool.id, { startTs: FIXTURE_START_TS, days: 60, baseVolume: 1000, spikeDay: 30, spikeMultiplier: 5, postVolume: 1200, postPriceDrift: 0.2, seed: 42 }));
    const candles = db.prepare("SELECT * FROM candles WHERE pool_id = ? ORDER BY timestamp ASC").all(pool.id) as unknown as CandleRow[];
    const detected = detectSignals("POOL", candles, [], DEFAULT_CONFIG);
    const id = insertSignal(db, {
      pool_id: pool.id, signal_type: "UNUSUAL_TURNOVER", timeframe: "day", detected_at: detected[0].detectedAt,
      baseline_value: detected[0].baselineValue, observed_value: detected[0].observedValue,
      price_change_pct: detected[0].priceChangePct, evidence_json: JSON.stringify(detected[0].evidence),
      engine_version: "atlas-engine/1.1.0", created_at: utcNow(),
    });
    for (const w of [7, 14]) {
      upsertOutcome(db, {
        signal_id: id, evaluation_window_days: w, window_periods: w,
        evaluated_at: "2026-12-10T14:22:03.000Z", outcome_label: "SURVIVED",
        observed_metrics_json: JSON.stringify({ reason: "recorded under 1.1.0", eventVolumeUsd: detected[0].evidence.feature.volume }),
        evaluation_version: "atlas-eval/1.1.0",
      });
    }
    const before = JSON.stringify(db.prepare("SELECT * FROM outcomes ORDER BY id").all());
    const results = evaluatePendingOutcomes(db, { ...DEFAULT_CONFIG, evaluationVersion: "atlas-eval/1.2.0" }, detected[0].detectedAt + 30 * DAY, "day");
    assert.equal(results.length, 0, "equivalent-version daily outcomes must not be recomputed");
    const after = JSON.stringify(db.prepare("SELECT * FROM outcomes ORDER BY id").all());
    assert.equal(after, before, "daily outcome rows must be byte-identical after evaluate");
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("evaluate hourly: 24h/72h windows from hourly candles; missing data is INCONCLUSIVE", () => {
  const { dir, db } = tempDb();
  try {
    const pool = upsertPool(db, { network: "solana", pool_address: "POOL-H", base_token_symbol: "X", quote_token_symbol: "SOL" });
    // Spike hour 200 ($5000), post-event mean $1200/h: clears $500 floor and
    // 10% of event-hour volume ($500) -> SURVIVED on both windows.
    insertCandles(db, hourlyCandles(pool.id, 400, 200, { postVolume: 1200 }));
    const candles = db.prepare("SELECT * FROM candles WHERE pool_id = ? AND timeframe = 'hour' ORDER BY timestamp ASC").all(pool.id) as unknown as CandleRow[];
    const detected = detectSignals("POOL-H", candles, [], DEFAULT_CONFIG, "hour");
    assert.equal(detected.length, 1);
    const id = insertSignal(db, {
      pool_id: pool.id, signal_type: "UNUSUAL_TURNOVER", timeframe: "hour", detected_at: detected[0].detectedAt,
      baseline_value: detected[0].baselineValue, observed_value: detected[0].observedValue,
      price_change_pct: detected[0].priceChangePct, evidence_json: JSON.stringify(detected[0].evidence),
      engine_version: DEFAULT_CONFIG.engineVersion, created_at: utcNow(),
    });
    const eventTs = detected[0].detectedAt;
    // At event+25h only the 24h window has elapsed.
    const first = evaluatePendingOutcomes(db, DEFAULT_CONFIG, eventTs + 25 * HOUR, "hour");
    assert.equal(first.length, 1);
    assert.equal(first[0].windowPeriods, 24);
    assert.equal(first[0].label, "SURVIVED");
    const rest = evaluatePendingOutcomes(db, DEFAULT_CONFIG, eventTs + 100 * HOUR, "hour");
    assert.equal(rest.length, 1);
    assert.equal(rest[0].windowPeriods, 72);
    assert.equal(rest[0].label, "SURVIVED");
    assert.deepEqual(getOutcomes(db, id).map((o) => o.window_periods), [24, 72]);

    // Missing post-event data: INCONCLUSIVE, never DEAD_END.
    const pool2 = upsertPool(db, { network: "solana", pool_address: "POOL-GAP", base_token_symbol: "Y", quote_token_symbol: "SOL" });
    insertCandles(db, hourlyCandles(pool2.id, 210, 200, { postVolume: 1200 })); // only 9 post-event hours
    const candles2 = db.prepare("SELECT * FROM candles WHERE pool_id = ? AND timeframe = 'hour' ORDER BY timestamp ASC").all(pool2.id) as unknown as CandleRow[];
    const detected2 = detectSignals("POOL-GAP", candles2, [], DEFAULT_CONFIG, "hour");
    assert.equal(detected2.length, 1);
    const id2 = insertSignal(db, {
      pool_id: pool2.id, signal_type: "UNUSUAL_TURNOVER", timeframe: "hour", detected_at: detected2[0].detectedAt,
      baseline_value: detected2[0].baselineValue, observed_value: detected2[0].observedValue,
      price_change_pct: detected2[0].priceChangePct, evidence_json: JSON.stringify(detected2[0].evidence),
      engine_version: DEFAULT_CONFIG.engineVersion, created_at: utcNow(),
    });
    const gapResults = evaluatePendingOutcomes(db, DEFAULT_CONFIG, detected2[0].detectedAt + 100 * HOUR, "hour")
      .filter((r) => r.signalId === id2);
    assert.equal(gapResults.length, 2);
    assert.ok(gapResults.every((r) => r.label === "INCONCLUSIVE"), "missing hourly data is never DEAD_END");
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("report: VLR acceleration renders n/a, never n/ax", () => {
  const { dir, db } = tempDb();
  try {
    const pool = upsertPool(db, { network: "solana", pool_address: "POOL", base_token_symbol: "X", quote_token_symbol: "SOL" });
    insertCandles(db, makeFixtureCandles(pool.id, { startTs: FIXTURE_START_TS, days: 60, baseVolume: 1000, spikeDay: 30, spikeMultiplier: 5, postVolume: 1200, postPriceDrift: 0.2, seed: 42 }));
    const candles = db.prepare("SELECT * FROM candles WHERE pool_id = ? ORDER BY timestamp ASC").all(pool.id) as unknown as CandleRow[];
    const detected = detectSignals("POOL", candles, [], DEFAULT_CONFIG);
    const id = insertSignal(db, {
      pool_id: pool.id, signal_type: "UNUSUAL_TURNOVER", timeframe: "day", detected_at: detected[0].detectedAt,
      baseline_value: detected[0].baselineValue, observed_value: detected[0].observedValue,
      price_change_pct: detected[0].priceChangePct, evidence_json: JSON.stringify(detected[0].evidence),
      engine_version: DEFAULT_CONFIG.engineVersion, created_at: utcNow(),
    });
    const report = buildFieldReport(db, id, DEFAULT_CONFIG);
    assert.match(report, /VLR acceleration: n\/a \(threshold at detection:/);
    assert.ok(!report.includes("n/ax"), "formatting slip must be gone");
    assert.match(report, /Timeframe: day/);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});
