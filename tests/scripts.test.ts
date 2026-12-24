import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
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
    assert.match(r.stderr + r.stdout, /already holds \d+ rows/);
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

test("scripts: rebuild-db-from-raw reproduces a DB from raw files (M-DEMO, synthetic exact)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atlas-rebuild-"));
  try {
    const rawDir = join(dir, "raw");
    mkdirSync(rawDir);
    const T0 = 1764547200, DAY = 86400;
    writeFileSync(join(rawDir, "2026-01-01T00-00-00-000Z_pool_abc123.json"), JSON.stringify({
      data: {
        attributes: { address: "POOLADDR", name: "TOK / SOL", reserve_in_usd: "50000", pool_created_at: "2025-01-01T00:00:00Z" },
        relationships: { base_token: { data: { id: "solana_MINTADDR" } }, quote_token: { data: { id: "solana_SOLMINT" } } },
      },
    }));
    const rows = Array.from({ length: 40 }, (_, d) => [T0 + d * DAY, 1, 1.03, 0.99, 1.01, d === 30 ? 5000 : 1200]).reverse();
    writeFileSync(join(rawDir, "2026-01-01T00-01-00-000Z_ohlcv_day_def456.json"), JSON.stringify({
      data: { attributes: { ohlcv_list: rows } }, meta: { base: { address: "MINTADDR" } },
    }));
    const cfgPath = join(dir, "config.json");
    writeFileSync(cfgPath, JSON.stringify({ rawDir }));
    const dbPath = join(dir, "rebuilt.db");
    const env = { ATLAS_DB: dbPath, ATLAS_CONFIG: cfgPath };
    const r = await runRebuild(env);
    assert.equal(r.code, 0, `expected exit 0, got ${r.code}: ${r.stderr}`);
    assert.match(r.stdout, /no live API calls/);
    const db = openDb({ ...DEFAULT_CONFIG, dbPath });
    try {
      const stats = db.prepare("SELECT (SELECT COUNT(*) FROM pools) pools, (SELECT COUNT(*) FROM candles) candles, (SELECT COUNT(*) FROM snapshots) snapshots, (SELECT COUNT(*) FROM signals) signals, (SELECT COUNT(*) FROM outcomes) outcomes").get() as unknown as Record<string, number>;
      assert.deepEqual({ ...stats }, { pools: 1, candles: 40, snapshots: 1, signals: 1, outcomes: 2 });
      const sig = db.prepare("SELECT detected_at, engine_version FROM signals").get() as unknown as { detected_at: number; engine_version: string };
      assert.equal(sig.detected_at, T0 + 30 * DAY);
      assert.equal(sig.engine_version, "atlas-engine/1.7.0");
    } finally { db.close(); }
    const r2 = await runRebuild(env);
    assert.notEqual(r2.code, 0, "rebuilding over a populated DB without --force must refuse");
    const r3 = await runRebuild(env, ["--force"]);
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
