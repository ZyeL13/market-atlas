import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import {
  openDb, upsertPool, insertCandles, getCandles, insertSignal, getOutcomes,
  parseEvidence, recordExcavation, utcNow, SCHEMA_VERSION, type CandleRow,
} from "../src/db.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { detectSignals } from "../src/engine.js";
import { evaluatePendingOutcomesDetailed } from "../src/evaluate.js";
import { buildCandidates } from "../src/matches.js";
import { replaySignal } from "../src/replay.js";
import { buildFieldReport } from "../src/report.js";
import { timeframePopulationStats, formatPopulationStats, honestyReport, formatHonestyReport } from "../src/stats.js";
import { FIXTURE_START_TS } from "./fixture.js";

const DAY = 86400;
const T0 = FIXTURE_START_TS; // 2025-12-01 00:00 UTC
const REPO = resolve(import.meta.dirname, "..", ".."); // dist/tests/ -> repo root
const iso = (ts: number) => new Date(ts * 1000).toISOString();

function tempDb() {
  const dir = mkdtempSync(join(tmpdir(), "atlas-v16-"));
  const dbPath = join(dir, "test.db");
  return { dir, dbPath, db: openDb({ ...DEFAULT_CONFIG, dbPath }) };
}

/** Final-observed by default (ingested long after every period end). */
const candle = (pool_id: number, d: number, volume: number, ingestedAt = iso(T0 + 100 * DAY)): Omit<CandleRow, "id"> => ({
  pool_id, timeframe: "day", timestamp: T0 + d * DAY, open: 1, high: 1.03, low: 0.99, close: 1.01,
  volume, source: "test", ingested_at: ingestedAt,
});

const evidence = (volume: number, opts: { thresholds?: unknown; baselineCount?: number } = {}) => JSON.stringify({
  feature: {
    volume, volumeBaseline: 1000, volumeAccel: volume / 1000, priceChangePct: 1,
    volatilityPct: 2, vlr: null, vlrAccel: null, completeness: 1,
    baselineCount: opts.baselineCount ?? 14,
  },
  ...(opts.thresholds === undefined
    ? { thresholds: { volumeAccelMultiplier: 3, vlrMultiplier: 3, priceChangeCapPct: 10, minCompleteness: 0.8, minBaselineCandles: 14 } }
    : opts.thresholds === null ? {} : { thresholds: opts.thresholds }),
  liquidityNote: "", interpretation: "",
});

function runNode(args: string[], env: Record<string, string>): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    execFile(process.execPath, args, { cwd: REPO, env: { ...process.env, ...env }, timeout: 60_000 }, (err, stdout, stderr) => {
      if (err && typeof (err as { code?: unknown }).code !== "number") { reject(err); return; }
      resolvePromise({ code: (err as { code?: number } | null)?.code ?? 0, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

function writeRawPool(rawDir: string, poolFile: string, ohlcvFile: string): void {
  writeFileSync(join(rawDir, poolFile), JSON.stringify({
    data: {
      attributes: { address: "POOLADDR", name: "TOK / SOL", reserve_in_usd: "50000", pool_created_at: "2025-01-01T00:00:00Z" },
      relationships: { base_token: { data: { id: "solana_MINTADDR" } }, quote_token: { data: { id: "solana_SOLMINT" } } },
    },
  }));
  const rows = Array.from({ length: 40 }, (_, d) => [T0 + d * DAY, 1, 1.03, 0.99, 1.01, d === 30 ? 5000 : 1200]).reverse();
  writeFileSync(join(rawDir, ohlcvFile), JSON.stringify({
    data: { attributes: { ohlcv_list: rows } }, meta: { base: { address: "MINTADDR" } },
  }));
}

async function rebuild(rawDir: string, dbPath: string, extra: string[] = []) {
  const cfgPath = join(rawDir, "..", "config.json");
  writeFileSync(cfgPath, JSON.stringify({ rawDir }));
  return runNode(["scripts/rebuild-db-from-raw.mjs", ...extra], { ATLAS_DB: dbPath, ATLAS_CONFIG: cfgPath });
}

test("v1.6 rebuild: mid-period-only raw fetch never becomes final (no signal/outcome)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atlas-v16-rebuild-"));
  try {
    // Spike is day 30 (2025-12-31); the only OHLCV fetch is mid-spike-day.
    const rawDir = join(dir, "raw"); mkdirSync(rawDir);
    writeRawPool(rawDir, "2025-12-30T00-00-00-000Z_pool_abc123.json", "2025-12-31T12-00-00-000Z_ohlcv_day_def456.json");
    const dbPath = join(dir, "rebuilt.db");
    const r = await rebuild(rawDir, dbPath);
    assert.equal(r.code, 0, r.stderr);
    const db = openDb({ ...DEFAULT_CONFIG, dbPath });
    try {
      const counts = db.prepare("SELECT (SELECT COUNT(*) FROM signals) s, (SELECT COUNT(*) FROM outcomes) o").get() as unknown as { s: number; o: number };
      assert.equal(counts.s, 0, "partial-observed spike must not fire on rebuild");
      assert.equal(counts.o, 0);
      const spike = db.prepare("SELECT ingested_at FROM candles WHERE timestamp = ?").get(T0 + 30 * DAY) as unknown as { ingested_at: string };
      assert.equal(spike.ingested_at, "2025-12-31T12:00:00.000Z", "candle stamped with raw fetch time, not rebuild clock");
      const snap = db.prepare("SELECT timestamp, ingested_at FROM snapshots").get() as unknown as { timestamp: number; ingested_at: string };
      assert.equal(snap.timestamp, T0 + 29 * DAY);
      assert.equal(snap.ingested_at, "2025-12-30T00:00:00.000Z", "snapshot stamped with its fetch time");
    } finally { db.close(); }

    // Control: same candles fetched after every period ended DO fire.
    const raw2 = join(dir, "raw2"); mkdirSync(raw2);
    writeRawPool(raw2, "2025-12-30T00-00-00-000Z_pool_abc123.json", "2026-01-15T00-00-00-000Z_ohlcv_day_def456.json");
    const db2Path = join(dir, "rebuilt2.db");
    const r2 = await rebuild(raw2, db2Path);
    assert.equal(r2.code, 0, r2.stderr);
    const db2 = openDb({ ...DEFAULT_CONFIG, dbPath: db2Path });
    try {
      const counts = db2.prepare("SELECT (SELECT COUNT(*) FROM signals) s, (SELECT COUNT(*) FROM outcomes) o").get() as unknown as { s: number; o: number };
      assert.equal(counts.s, 1);
      assert.equal(counts.o, 2);
    } finally { db2.close(); }

    // Unparseable filename timestamps: candles stamped at period start
    // (partial-observed, never final), snapshot skipped entirely.
    const raw3 = join(dir, "raw3"); mkdirSync(raw3);
    writeRawPool(raw3, "raw_pool_abc123.json", "raw_ohlcv_day_def456.json");
    const db3Path = join(dir, "rebuilt3.db");
    const r3 = await rebuild(raw3, db3Path);
    assert.equal(r3.code, 0, r3.stderr);
    const db3 = openDb({ ...DEFAULT_CONFIG, dbPath: db3Path });
    try {
      const counts = db3.prepare("SELECT (SELECT COUNT(*) FROM signals) s, (SELECT COUNT(*) FROM snapshots) snap").get() as unknown as { s: number; snap: number };
      assert.equal(counts.s, 0);
      assert.equal(counts.snap, 0, "unknown-provenance snapshot is skipped, not clock-stamped");
      const spike = db3.prepare("SELECT ingested_at FROM candles WHERE timestamp = ?").get(T0 + 30 * DAY) as unknown as { ingested_at: string };
      assert.equal(spike.ingested_at, iso(T0 + 30 * DAY), "period-start stamp: partial-observed");
    } finally { db3.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("v1.6 rebuild guard: snapshots-only DB refused; junk target clean refusal", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atlas-v16-guard-"));
  try {
    const rawDir = join(dir, "raw"); mkdirSync(rawDir);
    writeRawPool(rawDir, "2026-01-15T00-00-00-000Z_pool_abc123.json", "2026-01-15T00-01-00-000Z_ohlcv_day_def456.json");
    // DB holding ONLY a snapshots row (previously invisible to the guard).
    const snapDb = join(dir, "snap.db");
    const raw = new DatabaseSync(snapDb);
    raw.exec("CREATE TABLE snapshots (id INTEGER PRIMARY KEY, pool_id INTEGER, timestamp INTEGER, ingested_at TEXT)");
    raw.prepare("INSERT INTO snapshots VALUES (1, 1, ?, ?)").run(T0, iso(T0));
    raw.close();
    const r = await rebuild(rawDir, snapDb);
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /already holds 1 rows/);
    // Junk target: clean refusal, no stack trace, even with --force.
    const junk = join(dir, "junk.db");
    writeFileSync(junk, "this is not sqlite at all, just text padding................");
    for (const extra of [[], ["--force"]]) {
      const rj = await rebuild(rawDir, junk, extra);
      assert.notEqual(rj.code, 0);
      assert.match(rj.stderr, /not a readable SQLite database/);
      assert.ok(!/^\s+at /m.test(rj.stderr), `no stack trace: ${rj.stderr}`);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("v1.6 upsert: partial-over-final rejected, final-over-partial accepted, batch deterministic", () => {
  const { dir, db } = tempDb();
  try {
    const pool = upsertPool(db, { network: "solana", pool_address: "POOL" });
    // Final-observed 99,999, then a partial-shaped revision stamped
    // mid-period: must NOT overwrite.
    insertCandles(db, [candle(pool.id, 30, 99999, iso(T0 + 31 * DAY))]);
    insertCandles(db, [candle(pool.id, 30, 100, iso(T0 + 30 * DAY + 3600))]);
    let row = getCandles(db, pool.id, "day").find((c) => c.timestamp === T0 + 30 * DAY)!;
    assert.equal(row.volume, 99999);
    assert.equal(row.ingested_at, iso(T0 + 31 * DAY));
    // Partial first, final revision overwrites (finalization converges).
    insertCandles(db, [candle(pool.id, 31, 100, iso(T0 + 31 * DAY + 3600))]);
    insertCandles(db, [candle(pool.id, 31, 8888, iso(T0 + 32 * DAY))]);
    row = getCandles(db, pool.id, "day").find((c) => c.timestamp === T0 + 31 * DAY)!;
    assert.equal(row.volume, 8888);
    // Duplicate batch rows: final beats partial in EITHER order.
    for (const [d, rows] of [
      [32, [candle(pool.id, 32, 111, iso(T0 + 32 * DAY + 3600)), candle(pool.id, 32, 222, iso(T0 + 33 * DAY))]],
      [33, [candle(pool.id, 33, 222, iso(T0 + 34 * DAY)), candle(pool.id, 33, 111, iso(T0 + 33 * DAY + 3600))]],
    ] as const) {
      insertCandles(db, [...rows]);
      assert.equal(getCandles(db, pool.id, "day").find((c) => c.timestamp === T0 + d * DAY)?.volume, 222);
    }
    // Same final status: latest ingested_at wins; exact tie: last wins.
    insertCandles(db, [candle(pool.id, 34, 300, iso(T0 + 36 * DAY)), candle(pool.id, 34, 400, iso(T0 + 35 * DAY))]);
    assert.equal(getCandles(db, pool.id, "day").find((c) => c.timestamp === T0 + 34 * DAY)?.volume, 300);
    insertCandles(db, [candle(pool.id, 35, 300, iso(T0 + 36 * DAY)), candle(pool.id, 35, 400, iso(T0 + 36 * DAY))]);
    assert.equal(getCandles(db, pool.id, "day").find((c) => c.timestamp === T0 + 35 * DAY)?.volume, 400);
    // A candle stamped at fetch-start mid-period stays partial forever:
    // detection after period end still excludes it.
    insertCandles(db, Array.from({ length: 30 }, (_, d) => candle(pool.id, d, 1000)));
    insertCandles(db, [candle(pool.id, 36, 9000, iso(T0 + 36 * DAY + 60))]);
    const detected = detectSignals("POOL", getCandles(db, pool.id, "day"), [], DEFAULT_CONFIG, "day", T0 + 60 * DAY);
    assert.ok(!detected.some((s) => s.detectedAt === T0 + 36 * DAY));
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("v1.6 ingest: candles/snapshot stamped at fetch-start, not post-fetch clock", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atlas-v16-ingest-"));
  const arrivals: Record<string, number> = {};
  const responses: Record<string, number> = {};
  const server = createServer((req, res) => {
    const kind = req.url?.includes("/ohlcv/") ? "ohlcv" : "pool";
    arrivals[kind] = Date.now();
    setTimeout(() => {
      responses[kind] = Date.now();
      res.setHeader("content-type", "application/json");
      if (kind === "pool") {
        res.end(JSON.stringify({
          data: {
            attributes: {
              address: "POOLADDR", name: "TOK / SOL", reserve_in_usd: "50000",
              volume_usd: { h24: "1234" }, base_token_price_usd: "0.5", pool_created_at: "2025-01-01T00:00:00Z",
            },
            relationships: { base_token: { data: { id: "solana_MINTADDR" } }, quote_token: { data: { id: "solana_SOLMINT" } } },
          },
        }));
      } else {
        const rows = Array.from({ length: 20 }, (_, d) => [T0 + d * DAY, 1, 1.03, 0.99, 1.01, 1200]).reverse();
        res.end(JSON.stringify({ data: { attributes: { ohlcv_list: rows } }, meta: { base: { address: "MINTADDR" } } }));
      }
    }, 1100);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    const port = (server.address() as { port: number }).port;
    const rawDir = join(dir, "raw"); mkdirSync(rawDir);
    const cfgPath = join(dir, "config.json");
    writeFileSync(cfgPath, JSON.stringify({
      rawDir, geckoTerminalBaseUrl: `http://127.0.0.1:${port}`, minRequestIntervalMs: 0, maxRetries: 0,
    }));
    const dbPath = join(dir, "ingest.db");
    const r = await runNode(["dist/src/cli.js", "ingest", "POOLADDR"], { ATLAS_DB: dbPath, ATLAS_CONFIG: cfgPath });
    assert.equal(r.code, 0, r.stderr);
    const db = openDb({ ...DEFAULT_CONFIG, dbPath });
    try {
      const snap = db.prepare("SELECT timestamp, ingested_at FROM snapshots").get() as unknown as { timestamp: number; ingested_at: string };
      const snapMs = Date.parse(snap.ingested_at);
      assert.ok(snapMs <= arrivals.pool + 600, `snapshot stamp ${snapMs} must be fetch-start (arrival ${arrivals.pool})`);
      assert.ok(snapMs < responses.pool - 400, "snapshot stamp must predate the delayed response");
      assert.equal(snap.timestamp, Math.floor(snapMs / 1000));
      const c = db.prepare("SELECT ingested_at FROM candles LIMIT 1").get() as unknown as { ingested_at: string };
      const candleMs = Date.parse(c.ingested_at);
      assert.ok(candleMs <= arrivals.ohlcv + 600, `candle stamp ${candleMs} must be fetch-start (arrival ${arrivals.ohlcv})`);
      assert.ok(candleMs < responses.ohlcv - 400, "candle stamp must predate the delayed response (boundary-crossing cannot launder)");
    } finally { db.close(); }
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("v1.6 matches/replay: partial-observed candidate excluded; stored baseline used", () => {
  const { dir, db } = tempDb();
  try {
    const a = upsertPool(db, { network: "solana", pool_address: "A" });
    const b = upsertPool(db, { network: "solana", pool_address: "B" });
    // A: poisoned 14d baseline (10k) but clean stored 7d baseline (1k), spike day 50.
    insertCandles(db, Array.from({ length: 60 }, (_, d) =>
      candle(a.id, d, d === 50 ? 5000 : d >= 43 && d < 50 ? 1000 : d > 50 ? 1200 : 10000)));
    // B: same shape around spike day 30.
    insertCandles(db, Array.from({ length: 60 }, (_, d) =>
      candle(b.id, d, d === 30 ? 5000 : d >= 23 && d < 30 ? 1000 : d > 30 ? 1200 : 10000)));
    const stored7 = { volumeAccelMultiplier: 3, vlrMultiplier: 3, priceChangeCapPct: 10, minCompleteness: 0.8, minBaselineCandles: 7 };
    const targetId = insertSignal(db, {
      pool_id: a.id, signal_type: "UNUSUAL_TURNOVER", timeframe: "day", detected_at: T0 + 50 * DAY,
      baseline_value: 1000, observed_value: 5000, price_change_pct: 1,
      evidence_json: evidence(5000, { thresholds: stored7, baselineCount: 7 }),
      engine_version: "x", created_at: utcNow(),
    });
    insertSignal(db, {
      pool_id: b.id, signal_type: "UNUSUAL_TURNOVER", timeframe: "day", detected_at: T0 + 30 * DAY,
      baseline_value: 1000, observed_value: 5000, price_change_pct: 1,
      evidence_json: evidence(5000, { thresholds: stored7, baselineCount: 7 }),
      engine_version: "x", created_at: utcNow(),
    });
    // Freeze B's spike candle as partial-observed (fetched mid-period).
    db.prepare("UPDATE candles SET ingested_at = ? WHERE pool_id = ? AND timestamp = ?")
      .run(iso(T0 + 30 * DAY + 3600), b.id, T0 + 30 * DAY);
    const partial = buildCandidates(db, DEFAULT_CONFIG, targetId, a.id, T0 + 50 * DAY, "day", T0 + 60 * DAY);
    assert.equal(partial.length, 0, "partial-observed candidate must not supply a match feature");
    assert.equal(replaySignal(db, targetId, DEFAULT_CONFIG).matchesAtDetectionTime.length, 0);
    // Finalize it: candidate appears, features at the stored 7d baseline
    // (accel 5x both sides -> near-identical), replay reproduces stored.
    db.prepare("UPDATE candles SET ingested_at = ? WHERE pool_id = ? AND timestamp = ?")
      .run(iso(T0 + 31 * DAY), b.id, T0 + 30 * DAY);
    const final = buildCandidates(db, DEFAULT_CONFIG, targetId, a.id, T0 + 50 * DAY, "day", T0 + 60 * DAY);
    assert.equal(final.length, 1);
    assert.equal(final[0].features.volume, 5000);
    assert.equal(final[0].features.baselineCount, 7, "candidate features use target stored baseline");
    assert.equal(final[0].features.volumeBaseline, 1000);
    const replay = replaySignal(db, targetId, DEFAULT_CONFIG);
    assert.equal(replay.reproduced, true);
    assert.equal(replay.featureAtDetection?.baselineCount, 7);
    assert.equal(replay.matchesAtDetectionTime.length, 1);
    assert.ok(replay.matchesAtDetectionTime[0].similarity > 0.9,
      `stored-baseline match similarity ${replay.matchesAtDetectionTime[0].similarity}`);
    // Compare flags a candidate outcome gone stale after window revision.
    evaluatePendingOutcomesDetailed(db, DEFAULT_CONFIG, T0 + 60 * DAY, "day");
    let cand = buildCandidates(db, DEFAULT_CONFIG, targetId, a.id, T0 + 50 * DAY, "day", T0 + 60 * DAY);
    assert.equal(cand[0].outcomes?.[0].stale, false);
    insertCandles(db, [candle(b.id, 31, 10, iso(T0 + 101 * DAY))]);
    cand = buildCandidates(db, DEFAULT_CONFIG, targetId, a.id, T0 + 50 * DAY, "day", T0 + 60 * DAY);
    assert.equal(cand[0].outcomes?.[0].stale, true);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("v1.6 outcomes: window revision and threshold change recompute via fingerprint", () => {
  const { dir, db } = tempDb();
  try {
    assert.equal(SCHEMA_VERSION, 8); // v1.10.0 migration 008 (registry chain+freeze)
    const pool = upsertPool(db, { network: "solana", pool_address: "POOL" });
    insertCandles(db, Array.from({ length: 60 }, (_, d) => candle(pool.id, d, d === 30 ? 5000 : d > 30 ? 1200 : 1000)));
    const id = insertSignal(db, {
      pool_id: pool.id, signal_type: "UNUSUAL_TURNOVER", timeframe: "day", detected_at: T0 + 30 * DAY,
      baseline_value: 1000, observed_value: 5000, price_change_pct: 1,
      evidence_json: evidence(5000), engine_version: "x", created_at: utcNow(),
    });
    const now = T0 + 60 * DAY;
    let run = evaluatePendingOutcomesDetailed(db, DEFAULT_CONFIG, now, "day");
    assert.deepEqual(run.results.map((r) => r.label), ["SURVIVED", "SURVIVED"]);
    assert.ok(getOutcomes(db, id).every((o) => typeof o.input_fingerprint === "string" && o.input_fingerprint.length === 64));
    // Unchanged inputs: untouched.
    assert.equal(evaluatePendingOutcomesDetailed(db, DEFAULT_CONFIG, now, "day").results.length, 0);
    // Window candles revised 1200 -> 10/day after evaluation: report flags
    // stale, evaluate flips the stored label.
    insertCandles(db, Array.from({ length: 14 }, (_, i) => candle(pool.id, 31 + i, 10, iso(T0 + 101 * DAY))));
    assert.match(buildFieldReport(db, id, DEFAULT_CONFIG), /STALE/);
    assert.ok(replaySignal(db, id, DEFAULT_CONFIG).outcomes.every((o) => o.stale));
    run = evaluatePendingOutcomesDetailed(db, DEFAULT_CONFIG, now, "day");
    assert.deepEqual(run.results.map((r) => r.label), ["DEAD_END", "DEAD_END"]);
    assert.ok(run.results.every((r) => r.reevaluated));
    assert.ok(!/STALE/.test(buildFieldReport(db, id, DEFAULT_CONFIG)));
    // Threshold config change under the SAME evaluation version recomputes.
    const lax = { ...DEFAULT_CONFIG, survivalMinVolumeUsd: 1, survivalRelativeVolumePct: 0, survivalMinLiquidityUsd: 0 };
    run = evaluatePendingOutcomesDetailed(db, lax, now, "day");
    // Phase 0 ruler: post mean $10 is below the $1000 pre-event baseline,
    // so lowering the $ floor alone cannot resurrect it — but the
    // threshold change must still recompute via fingerprint.
    assert.equal(run.results.length, 2);
    assert.deepEqual(run.results.map((r) => r.label), ["DEAD_END", "DEAD_END"]);
    assert.equal(evaluatePendingOutcomesDetailed(db, lax, now, "day").results.length, 0);
    // NULL fingerprint (pre-v4 row): recomputed once, then untouched.
    db.prepare("UPDATE outcomes SET input_fingerprint = NULL").run();
    assert.equal(evaluatePendingOutcomesDetailed(db, lax, now, "day").results.length, 2);
    assert.equal(evaluatePendingOutcomesDetailed(db, lax, now, "day").results.length, 0);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("v1.6 schema v4 migration: v3 DB gains fingerprint column, rows preserved", () => {
  const { dir, dbPath, db } = tempDb();
  const pool = upsertPool(db, { network: "solana", pool_address: "POOL" });
  insertCandles(db, Array.from({ length: 60 }, (_, d) => candle(pool.id, d, d === 30 ? 5000 : 1200)));
  const id = insertSignal(db, {
    pool_id: pool.id, signal_type: "UNUSUAL_TURNOVER", timeframe: "day", detected_at: T0 + 30 * DAY,
    baseline_value: 1000, observed_value: 5000, price_change_pct: 1,
    evidence_json: evidence(5000), engine_version: "x", created_at: utcNow(),
  });
  evaluatePendingOutcomesDetailed(db, DEFAULT_CONFIG, T0 + 60 * DAY, "day");
  // Roll the DB back to v3 shape.
  db.exec("ALTER TABLE outcomes DROP COLUMN input_fingerprint");
  db.prepare("DELETE FROM schema_version WHERE version = 4").run();
  db.prepare("INSERT OR IGNORE INTO schema_version (version, applied_at) VALUES (3, ?)").run(utcNow());
  db.close();
  const db2 = openDb({ ...DEFAULT_CONFIG, dbPath });
  try {
    const cols = db2.prepare("PRAGMA table_info(outcomes)").all() as unknown as { name: string }[];
    assert.ok(cols.some((c) => c.name === "input_fingerprint"));
    const outcomes = getOutcomes(db2, id);
    assert.equal(outcomes.length, 2, "rows preserved across migration");
    assert.ok(outcomes.every((o) => o.input_fingerprint === null));
    // First evaluate stamps them.
    assert.equal(evaluatePendingOutcomesDetailed(db2, DEFAULT_CONFIG, T0 + 60 * DAY, "day").results.length, 2);
    assert.ok(getOutcomes(db2, id).every((o) => o.input_fingerprint));
  } finally { db2.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("v1.6 excavate: insufficient history retracts stale signal + outcomes", async () => {
  const { dir, dbPath, db } = tempDb();
  const pool = upsertPool(db, { network: "solana", pool_address: "POOLADDR" });
  insertCandles(db, Array.from({ length: 5 }, (_, d) => candle(pool.id, d, 1000)));
  const id = insertSignal(db, {
    pool_id: pool.id, signal_type: "UNUSUAL_TURNOVER", timeframe: "day", detected_at: T0 + 30 * DAY,
    baseline_value: 1000, observed_value: 5000, price_change_pct: 1,
    evidence_json: evidence(5000), engine_version: "x", created_at: utcNow(),
  });
  db.prepare(`INSERT INTO outcomes (signal_id, evaluation_window_days, window_periods, evaluated_at, outcome_label, observed_metrics_json, evaluation_version)
    VALUES (?, 7, 7, ?, 'SURVIVED', '{}', ?)`).run(id, utcNow(), DEFAULT_CONFIG.evaluationVersion);
  db.close();
  try {
    const r = await runNode(["dist/src/cli.js", "excavate", "POOLADDR", "--json"], { ATLAS_DB: dbPath });
    assert.equal(r.code, 0, r.stderr);
    const payload = JSON.parse(r.stdout) as { retractedSignalIds: number[] };
    assert.deepEqual(payload.retractedSignalIds, [id]);
    const db2 = openDb({ ...DEFAULT_CONFIG, dbPath });
    try {
      const counts = db2.prepare("SELECT (SELECT COUNT(*) FROM signals) s, (SELECT COUNT(*) FROM outcomes) o").get() as unknown as { s: number; o: number };
      assert.equal(counts.s, 0);
      assert.equal(counts.o, 0);
    } finally { db2.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("v1.6 stats: stale signal excluded from raw AND null; coverage freshness", () => {
  const { dir, db } = tempDb();
  try {
    const pool = upsertPool(db, { network: "solana", pool_address: "POOL" });
    insertCandles(db, Array.from({ length: 60 }, (_, d) => candle(pool.id, d, d === 30 ? 5000 : 1200)));
    insertSignal(db, {
      pool_id: pool.id, signal_type: "UNUSUAL_TURNOVER", timeframe: "day", detected_at: T0 + 30 * DAY,
      baseline_value: 1000, observed_value: 5000, price_change_pct: 1,
      evidence_json: evidence(5000), engine_version: "x", created_at: utcNow(),
    });
    const now = T0 + 60 * DAY;
    let stats = timeframePopulationStats(db, DEFAULT_CONFIG, "day", now);
    assert.equal(stats.staleSignals, 0);
    assert.equal(stats.windows[0].raw.totalSamples, 1);
    assert.equal(stats.windows[0].nullBaseline.eligibleCandles, 39);
    // Spike candle revised away: stored signal is now stale.
    insertCandles(db, [candle(pool.id, 30, 1200, iso(T0 + 101 * DAY))]);
    stats = timeframePopulationStats(db, DEFAULT_CONFIG, "day", now);
    assert.equal(stats.staleSignals, 1);
    assert.equal(stats.currentSignalCount, 0);
    assert.equal(stats.windows[0].raw.totalSamples, 0, "stale excluded from raw");
    assert.equal(stats.windows[0].nullBaseline.eligibleCandles, 39, "stale candle must not enter the null");
    assert.match(formatPopulationStats(stats).join("\n"), /1 stale stored signal/);
    // Coverage: fresh when log count matches final count, stale after a
    // new final candle arrives.
    recordExcavation(db, pool.id, "day", 60, 0);
    stats = timeframePopulationStats(db, DEFAULT_CONFIG, "day", now);
    assert.equal(stats.excavationCoverage.excavatedPools, 1);
    assert.equal(stats.excavationCoverage.staleExcavationPools, 0);
    insertCandles(db, [candle(pool.id, 60, 1200)]);
    stats = timeframePopulationStats(db, DEFAULT_CONFIG, "day", T0 + 61 * DAY);
    assert.equal(stats.excavationCoverage.excavatedPools, 0, "stale coverage is not covered");
    assert.equal(stats.excavationCoverage.staleExcavationPools, 1);
    assert.match(formatPopulationStats(stats).join("\n"), /STALE excavation coverage/);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("v1.6 report/replay: legacy labelled, stored baseline label, corrupt thresholds counted", () => {
  const { dir, db } = tempDb();
  try {
    const pool = upsertPool(db, { network: "solana", pool_address: "POOL" });
    insertCandles(db, Array.from({ length: 60 }, (_, d) => candle(pool.id, d, d === 30 ? 5000 : d > 30 ? 1200 : 1000)));
    // Legacy evidence (no thresholds), stored baselineCount 7.
    const legacyId = insertSignal(db, {
      pool_id: pool.id, signal_type: "UNUSUAL_TURNOVER", timeframe: "day", detected_at: T0 + 30 * DAY,
      baseline_value: 1000, observed_value: 5000, price_change_pct: 1,
      evidence_json: evidence(5000, { thresholds: null, baselineCount: 7 }),
      engine_version: "x", created_at: utcNow(),
    });
    const legacyReport = buildFieldReport(db, legacyId, DEFAULT_CONFIG);
    assert.match(legacyReport, /Legacy evidence/);
    assert.match(legacyReport, /legacy evidence — current config, not stored at detection/);
    assert.match(legacyReport, /7 valid prior daily candles/);
    const legacyReplay = replaySignal(db, legacyId, DEFAULT_CONFIG);
    assert.equal(legacyReplay.legacyEvidence, true);
    assert.equal(legacyReplay.thresholdsSource, "legacy-current-config");
    assert.ok(legacyReplay.notes.some((n) => n.includes("Legacy evidence")));
    // Stored thresholds: baseline label from stored minBaselineCandles.
    const stored7 = { volumeAccelMultiplier: 3, vlrMultiplier: 3, priceChangeCapPct: 10, minCompleteness: 0.8, minBaselineCandles: 7 };
    const storedId = insertSignal(db, {
      pool_id: pool.id, signal_type: "UNUSUAL_TURNOVER", timeframe: "day", detected_at: T0 + 31 * DAY,
      baseline_value: 1000, observed_value: 5000, price_change_pct: 1,
      evidence_json: evidence(5000, { thresholds: stored7, baselineCount: 7 }),
      engine_version: "x", created_at: utcNow(),
    });
    const storedReport = buildFieldReport(db, storedId, DEFAULT_CONFIG);
    assert.match(storedReport, /7 valid prior daily candles/);
    assert.ok(!storedReport.includes("14 valid prior"), "baseline label must not come from current config");
    assert.ok(!storedReport.includes("Legacy evidence"));
    // Corrupt thresholds: parse fails loudly, counted in stats/honesty,
    // never rendered as xx/NaN.
    const corruptJson = evidence(5000, {
      thresholds: { volumeAccelMultiplier: "xx", vlrMultiplier: 3, priceChangeCapPct: 10, minCompleteness: 99, minBaselineCandles: 14 },
    });
    assert.throws(() => parseEvidence(corruptJson), /corrupt evidence.*invalid thresholds/);
    const corruptId = insertSignal(db, {
      pool_id: pool.id, signal_type: "UNUSUAL_TURNOVER", timeframe: "day", detected_at: T0 + 32 * DAY,
      baseline_value: 1000, observed_value: 5000, price_change_pct: 1,
      evidence_json: corruptJson, engine_version: "x", created_at: utcNow(),
    });
    assert.throws(() => buildFieldReport(db, corruptId, DEFAULT_CONFIG), /invalid thresholds/);
    assert.throws(() => replaySignal(db, corruptId, DEFAULT_CONFIG), /invalid thresholds/);
    const stats = timeframePopulationStats(db, DEFAULT_CONFIG, "day", T0 + 60 * DAY);
    assert.equal(stats.corruptSignals, 1);
    const honesty = formatHonestyReport(honestyReport(db, DEFAULT_CONFIG, T0 + 60 * DAY));
    assert.match(honesty, /Corrupt evidence rows: 1/);
    assert.ok(!honesty.includes("NaN"), honesty);
    assert.ok(!/\bxx\b/.test(honesty), honesty);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});
