import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, insertSignal, getSignalById, utcNow } from "../src/db.js";
import { DEFAULT_CONFIG } from "../src/config.js";

test("db: busy_timeout — a second writer waits instead of failing immediately (M6)", () => {
  const dir = mkdtempSync(join(tmpdir(), "atlas-db-busy-"));
  const dbPath = join(dir, "test.db");
  // Short timeout (200ms) so the test stays fast while still proving the wait.
  const db = openDb({ ...DEFAULT_CONFIG, dbPath, dbBusyTimeoutMs: 200 });
  const holder = openDb({ ...DEFAULT_CONFIG, dbPath, dbBusyTimeoutMs: 200 });
  try {
    // Holder takes the write lock and keeps it.
    holder.exec("BEGIN IMMEDIATE");
    holder.prepare("INSERT INTO pools (network, pool_address, first_seen_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
      .run("solana", "HOLDER", utcNow(), utcNow(), utcNow());
    // Second writer: with busy_timeout 0 this fails in <10ms; with the
    // timeout it must wait ~200ms before failing with "database is locked".
    const start = Date.now();
    assert.throws(
      () => db.prepare("INSERT INTO pools (network, pool_address, first_seen_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").run("solana", "WAITER", utcNow(), utcNow(), utcNow()),
      /database is locked/,
    );
    const elapsed = Date.now() - start;
    assert.ok(elapsed >= 150, `second writer should have waited ~200ms, failed after ${elapsed}ms`);
    holder.exec("ROLLBACK");
  } finally { holder.close(); db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("db: busy_timeout is set from config (default 5000ms)", () => {
  const dir = mkdtempSync(join(tmpdir(), "atlas-db-busy-"));
  const dbPath = join(dir, "test.db");
  const db = openDb({ ...DEFAULT_CONFIG, dbPath });
  try {
    const row = db.prepare("PRAGMA busy_timeout").get() as unknown as { timeout: number };
    assert.equal(row.timeout, 5000);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("db: insertSignal upsert — re-insert refreshes stored evidence, keeps the id (L3 enabling)", () => {
  const dir = mkdtempSync(join(tmpdir(), "atlas-db-upsert-"));
  const dbPath = join(dir, "test.db");
  const db = openDb({ ...DEFAULT_CONFIG, dbPath });
  try {
    const pool = db.prepare("INSERT INTO pools (network, pool_address, first_seen_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?) RETURNING id")
      .get("solana", "POOL", utcNow(), utcNow(), utcNow()) as unknown as { id: number };
    const base = { pool_id: pool.id, signal_type: "UNUSUAL_TURNOVER", detected_at: 1764547200, baseline_value: 1000, observed_value: 5000, price_change_pct: 2, evidence_json: JSON.stringify({ v: 1 }), engine_version: "atlas-engine/1.0.0", created_at: utcNow() };
    const id1 = insertSignal(db, base);
    const id2 = insertSignal(db, { ...base, observed_value: 6000, evidence_json: JSON.stringify({ v: 2 }), engine_version: "atlas-engine/1.1.0" });
    assert.equal(id1, id2, "same signal keeps its id on re-insert");
    const stored = getSignalById(db, id1)!;
    assert.equal(stored.observed_value, 6000, "re-insert refreshes the stored values");
    assert.equal(stored.evidence_json, JSON.stringify({ v: 2 }));
    assert.equal(stored.engine_version, "atlas-engine/1.1.0");
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM signals").get() as unknown as { n: number }).n, 1);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});
