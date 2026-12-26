import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFile } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import {
  openDb, upsertPool, insertCandles, getCandles, insertSignal, recordExcavation,
  finalObservedCandleRows, utcNow, SCHEMA_VERSION, type CandleRow,
} from "../src/db.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { formatOutcomeLabel } from "../src/engine.js";
import { evaluatePendingOutcomesDetailed } from "../src/evaluate.js";
import { buildCandidates } from "../src/matches.js";
import { replaySignal } from "../src/replay.js";
import { buildFieldReport } from "../src/report.js";
import { timeframePopulationStats, formatPopulationStats } from "../src/stats.js";
import { createAtlasServer } from "../src/web.js";
import { FIXTURE_START_TS } from "./fixture.js";

const DAY = 86400;
const T0 = FIXTURE_START_TS; // 2025-12-01 00:00 UTC
const REPO = resolve(import.meta.dirname, "..", ".."); // dist/tests/ -> repo root
const iso = (ts: number) => new Date(ts * 1000).toISOString();

function tempDb() {
  const dir = mkdtempSync(join(tmpdir(), "atlas-v161a-"));
  const dbPath = join(dir, "test.db");
  return { dir, dbPath, db: openDb({ ...DEFAULT_CONFIG, dbPath }) };
}

/** Final-observed by default (ingested long after every period end). */
const candle = (pool_id: number, d: number, volume: number, ingestedAt = iso(T0 + 100 * DAY)): Omit<CandleRow, "id"> => ({
  pool_id, timeframe: "day", timestamp: T0 + d * DAY, open: 1, high: 1.03, low: 0.99, close: 1.01,
  volume, source: "test", ingested_at: ingestedAt,
});

const evidence = (volume: number) => JSON.stringify({
  feature: {
    volume, volumeBaseline: 1000, volumeAccel: volume / 1000, priceChangePct: 1,
    volatilityPct: 2, vlr: null, vlrAccel: null, completeness: 1, baselineCount: 14,
  },
  thresholds: { volumeAccelMultiplier: 3, vlrMultiplier: 3, priceChangeCapPct: 10, minCompleteness: 0.8, minBaselineCandles: 14 },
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

test("v1.6.1 stale label: marked on compare/replay/report/web surfaces, JSON keeps stale:true", async () => {
  assert.equal(formatOutcomeLabel("SURVIVED", true, "unevaluated"), "SURVIVED (STALE)");
  assert.equal(formatOutcomeLabel("SURVIVED", false, "unevaluated"), "SURVIVED");
  assert.equal(formatOutcomeLabel(null, true, "unevaluated"), "unevaluated", "no label shown, no marker");

  const { dir, dbPath, db: firstDb } = tempDb();
  let db = firstDb;
  try {
    const a = upsertPool(db, { network: "solana", pool_address: "A" });
    const b = upsertPool(db, { network: "solana", pool_address: "B" });
    insertCandles(db, Array.from({ length: 60 }, (_, d) => candle(a.id, d, d === 50 ? 5000 : d > 50 ? 1200 : 1000)));
    insertCandles(db, Array.from({ length: 60 }, (_, d) => candle(b.id, d, d === 30 ? 5000 : d > 30 ? 1200 : 1000)));
    const targetId = insertSignal(db, {
      pool_id: a.id, signal_type: "UNUSUAL_TURNOVER", timeframe: "day", detected_at: T0 + 50 * DAY,
      baseline_value: 1000, observed_value: 5000, price_change_pct: 1,
      evidence_json: evidence(5000), engine_version: "x", created_at: utcNow(),
    });
    const candidateId = insertSignal(db, {
      pool_id: b.id, signal_type: "UNUSUAL_TURNOVER", timeframe: "day", detected_at: T0 + 30 * DAY,
      baseline_value: 1000, observed_value: 5000, price_change_pct: 1,
      evidence_json: evidence(5000), engine_version: "x", created_at: utcNow(),
    });
    evaluatePendingOutcomesDetailed(db, DEFAULT_CONFIG, T0 + 60 * DAY, "day");

    // Control: fresh labels carry no marker anywhere.
    let replay = replaySignal(db, targetId, DEFAULT_CONFIG);
    assert.equal(replay.matchesAtDetectionTime.length, 1);
    assert.deepEqual(replay.matchesAtDetectionTime[0].outcomes.map((o) => [o.label, o.stale]),
      [["SURVIVED", false], ["SURVIVED", false]]);
    assert.ok(!buildFieldReport(db, targetId, DEFAULT_CONFIG).includes("STALE"));

    // Revise a candidate window candle after evaluation: its stored
    // label is now stale and every human surface must say so.
    insertCandles(db, [candle(b.id, 31, 10, iso(T0 + 101 * DAY))]);
    const cand = buildCandidates(db, DEFAULT_CONFIG, targetId, a.id, T0 + 50 * DAY, "day", T0 + 60 * DAY);
    assert.equal(cand[0].outcomes?.[0].stale, true);
    replay = replaySignal(db, targetId, DEFAULT_CONFIG);
    assert.deepEqual(replay.matchesAtDetectionTime[0].outcomes.map((o) => [o.label, o.stale]),
      [["SURVIVED", true], ["SURVIVED", true]], "replay match outcomes propagate stale");
    assert.ok(replay.notes.some((n) => n.includes("historical match outcome(s) are STALE")));
    assert.match(buildFieldReport(db, targetId, DEFAULT_CONFIG), /7d outcome: SURVIVED \(STALE\)/,
      "report historical comparisons mark the stale label");

    // Web API: match outcomes and the candidate's own outcomes carry stale.
    const server = createAtlasServer(db, DEFAULT_CONFIG);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const port = (server.address() as { port: number }).port;
      const detail = await (await fetch(`http://127.0.0.1:${port}/api/signals/${targetId}`)).json() as
        { matches: { outcomes: { label: string | null; stale?: boolean }[] }[] };
      assert.equal(detail.matches[0].outcomes[0].stale, true);
      const own = await (await fetch(`http://127.0.0.1:${port}/api/signals/${candidateId}`)).json() as
        { outcomes: { outcome_label: string; stale: boolean }[] };
      assert.deepEqual(own.outcomes.map((o) => [o.outcome_label, o.stale]),
        [["SURVIVED", true], ["SURVIVED", true]], "web own outcomes carry stale");
    } finally { server.close(); }
    // The page renders the marker for both matches and own outcomes.
    const html = readFileSync(join(REPO, "web", "index.html"), "utf-8");
    assert.ok((html.match(/o\.stale \? ' \(STALE\)'/g) ?? []).length >= 2,
      "web page marks stale match and own outcome labels");

    // CLI human surfaces (compare + replay match line); JSON keeps stale.
    db.close();
    let r = await runNode(["dist/src/cli.js", "compare", String(targetId)], { ATLAS_DB: dbPath });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /7d: SURVIVED \(STALE\)/, "human compare marks stale");
    r = await runNode(["dist/src/cli.js", "compare", String(targetId), "--json"], { ATLAS_DB: dbPath });
    assert.equal(r.code, 0, r.stderr);
    const payload = JSON.parse(r.stdout) as { matches: { outcomes: { stale?: boolean }[] }[] };
    assert.equal(payload.matches[0].outcomes[0].stale, true, "JSON still carries stale:true");
    r = await runNode(["dist/src/cli.js", "replay", String(targetId)], { ATLAS_DB: dbPath });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /7d SURVIVED \(STALE\)/, "human replay match line marks stale");
    assert.match(r.stdout, /Outcomes: 7d=SURVIVED(?!\s*\(STALE\))/, "target's own fresh label unmarked");

    // Revise the target's own window: replay own-outcome line marks it.
    db = openDb({ ...DEFAULT_CONFIG, dbPath });
    insertCandles(db, [candle(a.id, 51, 10, iso(T0 + 101 * DAY))]);
    db.close();
    r = await runNode(["dist/src/cli.js", "replay", String(targetId)], { ATLAS_DB: dbPath });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /Outcomes: 7d=SURVIVED \(STALE\)/, "human replay own outcomes mark stale");
  } finally {
    try { db.close(); } catch { /* already closed */ }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("v1.6.1 revision recency: older ingested_at never overwrites newer within a finality class", () => {
  const { dir, db } = tempDb();
  try {
    const pool = upsertPool(db, { network: "solana", pool_address: "POOL" });
    const vol = (d: number) => getCandles(db, pool.id, "day").find((c) => c.timestamp === T0 + d * DAY);

    // Final-over-final: day+60 revision (5,000) must survive an older
    // final revision stamped day+35 (1,200) — the audit trigger.
    insertCandles(db, [candle(pool.id, 30, 5000, iso(T0 + 60 * DAY))]);
    insertCandles(db, [candle(pool.id, 30, 1200, iso(T0 + 35 * DAY))]);
    assert.equal(vol(30)?.volume, 5000);
    assert.equal(vol(30)?.ingested_at, iso(T0 + 60 * DAY));
    // Newer final overwrites; equal stamp is last-wins (batch tie-break).
    insertCandles(db, [candle(pool.id, 30, 6000, iso(T0 + 61 * DAY))]);
    assert.equal(vol(30)?.volume, 6000);
    insertCandles(db, [candle(pool.id, 30, 7000, iso(T0 + 61 * DAY))]);
    assert.equal(vol(30)?.volume, 7000);

    // Partial-over-partial: older partial must not roll back a newer one.
    insertCandles(db, [candle(pool.id, 31, 100, iso(T0 + 31 * DAY + 3600))]);
    insertCandles(db, [candle(pool.id, 31, 50, iso(T0 + 31 * DAY + 1800))]);
    assert.equal(vol(31)?.volume, 100);
    insertCandles(db, [candle(pool.id, 31, 150, iso(T0 + 31 * DAY + 7200))]);
    assert.equal(vol(31)?.volume, 150);
    insertCandles(db, [candle(pool.id, 31, 175, iso(T0 + 31 * DAY + 7200))]);
    assert.equal(vol(31)?.volume, 175, "equal partial stamp: last wins");

    // Final-over-partial control: always converges, including over an
    // unparseable stored stamp.
    insertCandles(db, [candle(pool.id, 32, 100, iso(T0 + 32 * DAY + 3600))]);
    insertCandles(db, [candle(pool.id, 32, 9000, iso(T0 + 33 * DAY))]);
    assert.equal(vol(32)?.volume, 9000);
    insertCandles(db, [candle(pool.id, 33, 100, iso(T0 + 33 * DAY + 3600))]);
    db.prepare("UPDATE candles SET ingested_at = 'garbage' WHERE pool_id = ? AND timestamp = ?")
      .run(pool.id, T0 + 33 * DAY);
    insertCandles(db, [candle(pool.id, 33, 9000, iso(T0 + 34 * DAY))]);
    assert.equal(vol(33)?.volume, 9000);

    // Unparseable incoming stamp counts as oldest partial: blocked by a
    // parseable partial and by any final.
    insertCandles(db, [candle(pool.id, 34, 100, iso(T0 + 34 * DAY + 3600))]);
    insertCandles(db, [candle(pool.id, 34, 50, "not-a-date")]);
    assert.equal(vol(34)?.volume, 100);
    insertCandles(db, [candle(pool.id, 30, 1, "not-a-date")]);
    assert.equal(vol(30)?.volume, 7000);

    // Batch dedupe prefers newer ingested_at within class, either order;
    // equal stamps last-wins.
    insertCandles(db, [candle(pool.id, 35, 300, iso(T0 + 40 * DAY)), candle(pool.id, 35, 400, iso(T0 + 39 * DAY))]);
    assert.equal(vol(35)?.volume, 300, "final batch: newer wins (newer first)");
    insertCandles(db, [candle(pool.id, 36, 400, iso(T0 + 39 * DAY)), candle(pool.id, 36, 300, iso(T0 + 40 * DAY))]);
    assert.equal(vol(36)?.volume, 300, "final batch: newer wins (newer last)");
    insertCandles(db, [candle(pool.id, 37, 150, iso(T0 + 37 * DAY + 7200)), candle(pool.id, 37, 100, iso(T0 + 37 * DAY + 3600))]);
    assert.equal(vol(37)?.volume, 150, "partial batch: newer wins (newer first)");
    insertCandles(db, [candle(pool.id, 38, 100, iso(T0 + 38 * DAY + 3600)), candle(pool.id, 38, 150, iso(T0 + 38 * DAY + 7200))]);
    assert.equal(vol(38)?.volume, 150, "partial batch: newer wins (newer last)");
    insertCandles(db, [candle(pool.id, 39, 100, iso(T0 + 39 * DAY + 3600)), candle(pool.id, 39, 200, iso(T0 + 39 * DAY + 3600))]);
    assert.equal(vol(39)?.volume, 200, "partial batch tie: last wins");

    // Batch winner still loses to a newer stored row.
    insertCandles(db, [candle(pool.id, 35, 111, iso(T0 + 38 * DAY)), candle(pool.id, 35, 222, iso(T0 + 39 * DAY))]);
    assert.equal(vol(35)?.volume, 300, "stored newer final survives an older batch");
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("v1.6.1 excavation coverage: revising an existing candle stales coverage (fingerprint, not count-only)", () => {
  const { dir, db } = tempDb();
  try {
    assert.equal(SCHEMA_VERSION, 8); // v1.10.0 schema v8
    const pool = upsertPool(db, { network: "solana", pool_address: "POOL" });
    insertCandles(db, Array.from({ length: 60 }, (_, d) => candle(pool.id, d, 1200)));
    const now = T0 + 60 * DAY;
    recordExcavation(db, pool.id, "day", 60, 0);
    let stats = timeframePopulationStats(db, DEFAULT_CONFIG, "day", now);
    assert.equal(stats.excavationCoverage.excavatedPools, 1);
    assert.equal(stats.excavationCoverage.staleExcavationPools, 0);

    // Revise an EXISTING final candle's volume: count unchanged (60),
    // detection inputs changed -> coverage must go stale.
    insertCandles(db, [candle(pool.id, 10, 9999, iso(T0 + 101 * DAY))]);
    stats = timeframePopulationStats(db, DEFAULT_CONFIG, "day", now);
    assert.equal(stats.excavationCoverage.excavatedPools, 0, "revised candle: not covered");
    assert.equal(stats.excavationCoverage.staleExcavationPools, 1);
    assert.match(formatPopulationStats(stats).join("\n"), /STALE excavation coverage/);

    // Re-excavate (re-record) -> fresh again.
    recordExcavation(db, pool.id, "day", 60, 0);
    stats = timeframePopulationStats(db, DEFAULT_CONFIG, "day", now);
    assert.equal(stats.excavationCoverage.excavatedPools, 1);
    assert.equal(stats.excavationCoverage.staleExcavationPools, 0);

    // NULL fingerprint (pre-v5 row) is stale/unknown, never fresh.
    db.prepare("UPDATE excavation_log SET candle_fingerprint = NULL").run();
    stats = timeframePopulationStats(db, DEFAULT_CONFIG, "day", now);
    assert.equal(stats.excavationCoverage.excavatedPools, 0);
    assert.equal(stats.excavationCoverage.staleExcavationPools, 1);

    // Count path retained: a new final candle stales coverage.
    recordExcavation(db, pool.id, "day", 60, 0);
    insertCandles(db, [candle(pool.id, 60, 1200)]);
    stats = timeframePopulationStats(db, DEFAULT_CONFIG, "day", T0 + 61 * DAY);
    assert.equal(stats.excavationCoverage.excavatedPools, 0);
    assert.equal(stats.excavationCoverage.staleExcavationPools, 1);

    // Explicit final-candle set (cli excavate path): stored count comes
    // from the set, keeping count/fingerprint consistent.
    const finals = finalObservedCandleRows(db, pool.id, "day", T0 + 61 * DAY);
    recordExcavation(db, pool.id, "day", 999, 0, finals);
    const row = db.prepare("SELECT candle_count, candle_fingerprint FROM excavation_log WHERE pool_id = ?")
      .get(pool.id) as unknown as { candle_count: number; candle_fingerprint: string };
    assert.equal(row.candle_count, 61);
    assert.equal(row.candle_fingerprint.length, 64);
    stats = timeframePopulationStats(db, DEFAULT_CONFIG, "day", T0 + 61 * DAY);
    assert.equal(stats.excavationCoverage.excavatedPools, 1);
    assert.equal(stats.excavationCoverage.staleExcavationPools, 0);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("v1.6.1 schema v5 migration: pre-v5 DB self-heals, NULL fingerprint stale, future schema refused", () => {
  const { dir, dbPath, db } = tempDb();
  const pool = upsertPool(db, { network: "solana", pool_address: "POOL" });
  insertCandles(db, Array.from({ length: 10 }, (_, d) => candle(pool.id, d, 1200)));
  recordExcavation(db, pool.id, "day", 10, 0);
  db.close();
  const now = T0 + 10 * DAY;
  const rollbackToV4 = () => {
    const raw = new DatabaseSync(dbPath);
    raw.exec("ALTER TABLE excavation_log DROP COLUMN candle_fingerprint");
    raw.prepare("DELETE FROM schema_version WHERE version = 5").run();
    raw.prepare("INSERT OR IGNORE INTO schema_version (version, applied_at) VALUES (4, ?)").run(utcNow());
    raw.close();
  };
  try {
    // Read-only open of a pre-v5 DB cannot self-heal the column: stats
    // must still answer, with coverage stale (unknown), not fresh/zero.
    rollbackToV4();
    const ro = openDb({ ...DEFAULT_CONFIG, dbPath }, { readOnly: true });
    try {
      const stats = timeframePopulationStats(ro, DEFAULT_CONFIG, "day", now);
      assert.equal(stats.excavationCoverage.excavatedPools, 0);
      assert.equal(stats.excavationCoverage.staleExcavationPools, 1, "missing fingerprint column = stale coverage");
    } finally { ro.close(); }

    // RW open self-heals: column back, row preserved with NULL
    // fingerprint (stale), re-record stamps it (fresh). Idempotent.
    const rw = openDb({ ...DEFAULT_CONFIG, dbPath });
    try {
      const cols = rw.prepare("PRAGMA table_info(excavation_log)").all() as unknown as { name: string }[];
      assert.ok(cols.some((c) => c.name === "candle_fingerprint"));
      let stats = timeframePopulationStats(rw, DEFAULT_CONFIG, "day", now);
      assert.equal(stats.excavationCoverage.staleExcavationPools, 1, "NULL fingerprint after migration = stale");
      recordExcavation(rw, pool.id, "day", 10, 0);
      stats = timeframePopulationStats(rw, DEFAULT_CONFIG, "day", now);
      assert.equal(stats.excavationCoverage.excavatedPools, 1);
    } finally { rw.close(); }
    const rw2 = openDb({ ...DEFAULT_CONFIG, dbPath }); // second open: no-op
    rw2.close();

    // Future schema refused RW and RO, before any column is added.
    rollbackToV4();
    const raw = new DatabaseSync(dbPath);
    raw.prepare("INSERT INTO schema_version (version, applied_at) VALUES (99, ?)").run(utcNow());
    raw.close();
    assert.throws(() => openDb({ ...DEFAULT_CONFIG, dbPath }), /newer than this build supports/);
    assert.throws(() => openDb({ ...DEFAULT_CONFIG, dbPath }, { readOnly: true }), /newer than this build supports/);
    const check = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const cols = check.prepare("PRAGMA table_info(excavation_log)").all() as unknown as { name: string }[];
      assert.ok(!cols.some((c) => c.name === "candle_fingerprint"),
        "future-schema refusal happens before migration touches the DB");
    } finally { check.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
