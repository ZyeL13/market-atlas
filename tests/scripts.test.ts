import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFile } from "node:child_process";
import { openDb, upsertPool, utcNow } from "../src/db.js";
import { DEFAULT_CONFIG } from "../src/config.js";

const REPO = resolve(import.meta.dirname, "..", ".."); // dist/tests/ -> repo root

function runLoadFixture(env: Record<string, string>): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    execFile("node", ["scripts/load-fixture.mjs"], {
      cwd: REPO,
      env: { ...process.env, ...env },
      timeout: 30_000,
    }, (err, stdout, stderr) => {
      if (err && typeof (err as { code?: unknown }).code !== "number") { reject(err); return; }
      resolvePromise({ code: (err as { code?: number } | null)?.code ?? 0, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

test("scripts: load-fixture refuses to run without ATLAS_DB (M7)", async () => {
  const env = { ...process.env };
  delete env.ATLAS_DB;
  // execFile with ATLAS_DB explicitly removed from env:
  const r2 = await new Promise<{ code: number; stdout: string; stderr: string }>((resolvePromise, reject) => {
    execFile("node", ["scripts/load-fixture.mjs"], {
      cwd: REPO,
      env,
      timeout: 30_000,
    }, (err, stdout, stderr) => {
      if (err && typeof (err as { code?: unknown }).code !== "number") { reject(err); return; }
      resolvePromise({ code: (err as { code?: number } | null)?.code ?? 0, stdout: String(stdout), stderr: String(stderr) });
    });
  });
  assert.notEqual(r2.code, 0, "must exit non-zero without ATLAS_DB");
  assert.match(r2.stderr + r2.stdout, /ATLAS_DB is not set/);
});

test("scripts: load-fixture loads into a fixture path (M7)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atlas-m7-"));
  try {
    const dbPath = join(dir, "fixture.db");
    const r = await runLoadFixture({ ATLAS_DB: dbPath });
    assert.equal(r.code, 0, `expected exit 0, got ${r.code}: ${r.stderr}`);
    assert.match(r.stdout, /Fixture DB ready/);
    const db = openDb({ ...DEFAULT_CONFIG, dbPath });
    try {
      const pools = (db.prepare("SELECT COUNT(*) AS n FROM pools").get() as unknown as { n: number }).n;
      const signals = (db.prepare("SELECT COUNT(*) AS n FROM signals").get() as unknown as { n: number }).n;
      assert.equal(pools, 2);
      assert.equal(signals, 2);
    } finally { db.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("scripts: load-fixture refuses a non-empty non-fixture DB (M7)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atlas-m7-"));
  try {
    const dbPath = join(dir, "live.db");
    const db = openDb({ ...DEFAULT_CONFIG, dbPath });
    upsertPool(db, { network: "solana", pool_address: "REAL-POOL" });
    db.close();
    const r = await runLoadFixture({ ATLAS_DB: dbPath });
    assert.notEqual(r.code, 0, "must exit non-zero for a non-empty non-fixture DB");
    assert.match(r.stderr + r.stdout, /already holds data/);
    const db2 = openDb({ ...DEFAULT_CONFIG, dbPath });
    try {
      const pools = (db2.prepare("SELECT pool_address FROM pools").all() as unknown as { pool_address: string }[]).map((p) => p.pool_address);
      assert.deepEqual(pools, ["REAL-POOL"], "no fixture pools were written into the live DB");
    } finally { db2.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("scripts: load-fixture allows an empty/new non-fixture path (M7)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atlas-m7-"));
  try {
    const dbPath = join(dir, "fresh.db");
    const r = await runLoadFixture({ ATLAS_DB: dbPath });
    assert.equal(r.code, 0, `expected exit 0 for a new DB, got ${r.code}: ${r.stderr}`);
    assert.match(r.stdout, /Fixture DB ready/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

function runRebuild(env: Record<string, string>, extraArgs: string[] = []): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    execFile("node", ["scripts/rebuild-db-from-raw.mjs", ...extraArgs], {
      cwd: REPO,
      env: { ...process.env, ...env },
      timeout: 60_000,
    }, (err, stdout, stderr) => {
      if (err && typeof (err as { code?: unknown }).code !== "number") { reject(err); return; }
      resolvePromise({ code: (err as { code?: number } | null)?.code ?? 0, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

test("scripts: rebuild-db-from-raw reproduces the live DB from shipped data/raw (M-DEMO)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atlas-m7-"));
  try {
    const dbPath = join(dir, "rebuilt.db");
    const r = await runRebuild({ ATLAS_DB: dbPath });
    assert.equal(r.code, 0, `expected exit 0, got ${r.code}: ${r.stderr}`);
    assert.match(r.stdout, /no live API calls/);
    const db = openDb({ ...DEFAULT_CONFIG, dbPath });
    try {
      const stats = (db.prepare("SELECT (SELECT COUNT(*) FROM pools) pools, (SELECT COUNT(*) FROM candles) candles, (SELECT COUNT(*) FROM snapshots) snapshots, (SELECT COUNT(*) FROM signals) signals, (SELECT COUNT(*) FROM outcomes) outcomes").get()) as unknown as Record<string, number>;
      // Shipped data/raw grows with every scheduled scan and is pruned to
      // the newest 200 files (F1 retention), so the rebuild reproduces a
      // substantial subset of the live DB, not an exact copy, and exact
      // counts would break on each accumulation run. Assert floors at the
      // 2026-12-12 hourly-ingest scale plus structural invariants instead.
      assert.ok(stats.pools >= 8, `expected >= 8 pools, got ${stats.pools}`);
      assert.ok(stats.candles >= 5786, `expected >= 5786 candles, got ${stats.candles}`);
      assert.ok(stats.snapshots >= 22, `expected >= 22 snapshots, got ${stats.snapshots}`);
      assert.ok(stats.signals >= 189, `expected >= 189 signals, got ${stats.signals}`);
      assert.ok(stats.outcomes >= 355, `expected >= 355 outcomes, got ${stats.outcomes}`);
      const byTf = (table: string) => Object.fromEntries((db.prepare(`SELECT timeframe, COUNT(*) AS n FROM ${table} GROUP BY timeframe`).all() as unknown as { timeframe: string; n: number }[]).map((r) => [r.timeframe, r.n]));
      const candlesByTf = byTf("candles");
      assert.ok(candlesByTf.day >= 565 && candlesByTf.hour >= 5221, `candles by timeframe ${JSON.stringify(candlesByTf)}`);
      const signalsByTf = byTf("signals");
      assert.ok(signalsByTf.day >= 5 && signalsByTf.hour >= 184, `signals by timeframe ${JSON.stringify(signalsByTf)}`);
      // A daily signal must be reproduced and stamped with the current
      // engine version. (Pre-v1.4.0 this anchored on signal #1, TripleT
      // 2026-10-24, but F1 raw retention rotated that pool's raw files out
      // of data/raw by 2026-12-23 — verified: oldest shipped raw file is
      // 2026-12-22 — so the anchor is now structural, not pool-specific.)
      const s1 = db.prepare("SELECT s.detected_at, s.engine_version FROM signals s WHERE s.timeframe = 'day' ORDER BY s.detected_at ASC LIMIT 1").get() as unknown as { detected_at: number; engine_version: string } | undefined;
      assert.ok(s1, "expected at least one reproduced daily signal");
      assert.equal(s1.engine_version, "atlas-engine/1.3.0");
      const survived = (db.prepare("SELECT COUNT(*) AS n FROM outcomes o JOIN signals s ON s.id = o.signal_id WHERE s.timeframe = 'day' AND o.outcome_label = 'SURVIVED'").get() as unknown as { n: number }).n;
      assert.ok(survived >= 1, `expected >= 1 SURVIVED daily outcome in rebuilt DB, got ${survived}`);
    } finally { db.close(); }
    // Second run without --force refuses (target already populated); with --force it is idempotent.
    const r2 = await runRebuild({ ATLAS_DB: dbPath });
    assert.notEqual(r2.code, 0, "rebuilding over a populated DB without --force must refuse");
    const r3 = await runRebuild({ ATLAS_DB: dbPath }, ["--force"]);
    assert.equal(r3.code, 0, `expected exit 0 with --force, got ${r3.code}: ${r3.stderr}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("scripts: rebuild-db-from-raw refuses without ATLAS_DB (M-DEMO)", async () => {
  const env = { ...process.env };
  delete env.ATLAS_DB;
  const r = await new Promise<{ code: number; stdout: string; stderr: string }>((resolvePromise, reject) => {
    execFile("node", ["scripts/rebuild-db-from-raw.mjs"], {
      cwd: REPO,
      env,
      timeout: 30_000,
    }, (err, stdout, stderr) => {
      if (err && typeof (err as { code?: unknown }).code !== "number") { reject(err); return; }
      resolvePromise({ code: (err as { code?: number } | null)?.code ?? 0, stdout: String(stdout), stderr: String(stderr) });
    });
  });
  assert.notEqual(r.code, 0, "must exit non-zero without ATLAS_DB");
  assert.match(r.stderr + r.stdout, /ATLAS_DB is not set/);
});
