import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync, readdirSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, storeRaw } from "../src/db.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { GeckoTerminalClient, normalizeOhlcv, MAX_RESPONSE_BYTES, MAX_OHLCV_ROWS, MAX_RAW_FILES, MAX_RAW_RESPONSES } from "../src/gecko.js";

/** Stub GeckoTerminal server with selectable behaviour per test. */
function startStub(mode: string): Promise<{ server: Server; base: string }> {
  const server: Server = createServer((req, res) => {
    if (mode === "ok") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ attributes: { address: "POOL1", name: "A / SOL" } }] }));
      return;
    }
    if (mode === "error404") {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ errors: [{ status: "404", title: "not found" }] }));
      return;
    }
    if (mode === "big-length") {
      // Lies about the size up front: the Content-Length pre-check must reject
      // without reading the body.
      res.writeHead(200, { "Content-Type": "application/json", "Content-Length": String(MAX_RESPONSE_BYTES + 1_000_000) });
      res.end(JSON.stringify({ data: [] }));
      return;
    }
    if (mode === "big-stream") {
      // Chunked (no Content-Length): the stream reader must abort past the cap.
      res.on("error", () => { /* client aborts mid-stream; expected */ });
      res.writeHead(200, { "Content-Type": "application/json" });
      const chunk = Buffer.alloc(1024 * 1024, "x");
      for (let i = 0; i < 11; i++) res.write(chunk);
      res.end();
      return;
    }
    res.writeHead(500);
    res.end("unknown mode");
  });
  return new Promise((resolvePromise) => {
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as { port: number }).port;
      resolvePromise({ server, base: `http://127.0.0.1:${port}` });
    });
  });
}

function setupClient(mode: string) {
  const dir = mkdtempSync(join(tmpdir(), "atlas-gecko-"));
  const dbPath = join(dir, "test.db");
  const rawDir = join(dir, "raw");
  const db = openDb({ ...DEFAULT_CONFIG, dbPath, rawDir });
  const config = { ...DEFAULT_CONFIG, geckoTerminalBaseUrl: "", rawDir, minRequestIntervalMs: 0, maxRetries: 0, requestTimeoutMs: 10_000 };
  return { dir, db, rawDir, config, mode };
}

test("gecko: 2xx response is persisted to raw_responses + data/raw (F1)", async () => {
  const { dir, db, rawDir, config } = setupClient("ok");
  const { server, base } = await startStub("ok");
  try {
    const client = new GeckoTerminalClient({ ...config, geckoTerminalBaseUrl: base }, db);
    const out = await client.get("/networks/solana/trending_pools?page=1");
    assert.ok((out as { data: unknown[] }).data.length === 1);
    const rows = (db.prepare("SELECT COUNT(*) AS n FROM raw_responses").get() as unknown as { n: number }).n;
    assert.equal(rows, 1);
    // 1 raw JSON + the prune manifest that records files this client created.
    assert.equal(readdirSync(rawDir).filter((f) => f.endsWith(".json") && !f.startsWith(".")).length, 1);
  } finally { server.close(); db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("gecko: error (404) bodies are NOT persisted (F1)", async () => {
  const { dir, db, rawDir, config } = setupClient("error404");
  const { server, base } = await startStub("error404");
  try {
    const client = new GeckoTerminalClient({ ...config, geckoTerminalBaseUrl: base }, db);
    await assert.rejects(() => client.get("/networks/solana/pools/NOPE"), /HTTP 404/);
    const rows = (db.prepare("SELECT COUNT(*) AS n FROM raw_responses").get() as unknown as { n: number }).n;
    assert.equal(rows, 0, "error bodies must not land in raw_responses");
    assert.equal(existsSync(rawDir) ? readdirSync(rawDir).length : 0, 0, "error bodies must not land in data/raw");
  } finally { server.close(); db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("gecko: oversized Content-Length is rejected before reading (F1)", async () => {
  const { dir, db, rawDir, config } = setupClient("big-length");
  const { server, base } = await startStub("big-length");
  try {
    const client = new GeckoTerminalClient({ ...config, geckoTerminalBaseUrl: base }, db);
    await assert.rejects(() => client.get("/x"), /too large/);
    const rows = (db.prepare("SELECT COUNT(*) AS n FROM raw_responses").get() as unknown as { n: number }).n;
    assert.equal(rows, 0);
    assert.equal(existsSync(rawDir) ? readdirSync(rawDir).length : 0, 0);
  } finally { server.close(); db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("gecko: chunked oversized body aborts cleanly past the cap, nothing persisted (F1)", async () => {
  const { dir, db, rawDir, config } = setupClient("big-stream");
  const { server, base } = await startStub("big-stream");
  try {
    const client = new GeckoTerminalClient({ ...config, geckoTerminalBaseUrl: base }, db);
    await assert.rejects(() => client.get("/x"), /exceeded.*cap/);
    const rows = (db.prepare("SELECT COUNT(*) AS n FROM raw_responses").get() as unknown as { n: number }).n;
    assert.equal(rows, 0);
    assert.equal(existsSync(rawDir) ? readdirSync(rawDir).length : 0, 0);
  } finally { server.close(); db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("gecko: normalizeOhlcv caps rows at the API max, keeping the most recent (F1)", () => {
  const base = 1600000000; // past timestamps: future candles are rejected (v1.6)
  // Newest-first, 1500 rows.
  const rows = Array.from({ length: 1500 }, (_, i) => [base + (1499 - i) * 86400, 1, 1.01, 0.99, 1.01, 100]);
  const out = normalizeOhlcv({ data: { attributes: { ohlcv_list: rows } } });
  assert.equal(out.length, MAX_OHLCV_ROWS);
  assert.equal(out[0].timestamp, base + 500 * 86400, "oldest kept row is the 1000th newest");
  assert.equal(out[out.length - 1].timestamp, base + 1499 * 86400, "newest row is kept");
});

test("gecko: raw retention prunes only manifest-created files; shipped/foreign pattern files preserved; raw_responses to 1000 rows (F1/M-11)", async () => {
  const { dir, db, rawDir, config } = setupClient("ok");
  const { server, base } = await startStub("ok");
  try {
    // Pre-fill beyond both caps.
    const { mkdirSync } = await import("node:fs");
    mkdirSync(rawDir, { recursive: true });
    for (let i = 0; i < MAX_RAW_FILES + 5; i++) writeFileSync(join(rawDir, `2026-01-01T00-00-${String(i % 60).padStart(2, "0")}-000Z_pool_${String(i).padStart(6, "0")}.json`), "{}");
    writeFileSync(join(rawDir, "user-keepme.json"), "{}");
    for (let i = 0; i < MAX_RAW_RESPONSES + 5; i++) storeRaw(db, "pool", null, "https://example.invalid/x", "{}");
    const client = new GeckoTerminalClient({ ...config, geckoTerminalBaseUrl: base }, db);
    await client.get("/networks/solana/trending_pools?page=1");
    // Pre-existing pattern files were NOT created by this client (no manifest
    // entry) — shipped history must survive even beyond the cap (M-11).
    const after = readdirSync(rawDir);
    assert.ok(after.filter((f) => f.endsWith("_pool_000000.json") || /_pool_\d{6}\.json$/.test(f)).length >= MAX_RAW_FILES + 5, "pre-existing pattern files preserved");
    assert.ok(after.includes("user-keepme.json"), "foreign files are never pruned");
    const rows = (db.prepare("SELECT COUNT(*) AS n FROM raw_responses").get() as unknown as { n: number }).n;
    assert.equal(rows, MAX_RAW_RESPONSES, "raw_responses pruned to newest 1000 rows");
  } finally { server.close(); db.close(); rmSync(dir, { recursive: true, force: true }); }
});
