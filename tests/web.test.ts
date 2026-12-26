import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "node:http";
import { openDb, upsertPool, insertCandles, insertSignal, upsertOutcome, utcNow } from "../src/db.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { detectSignals, evaluateOutcome } from "../src/engine.js";
import { createAtlasServer } from "../src/web.js";
import { makeFixtureCandles, FIXTURE_START_TS } from "./fixture.js";
import type { CandleRow, SnapshotRow } from "../src/db.js";

const DAY = 86400;

/** Temp DB with two labelled-simulated pools: one SURVIVED-shaped, one DEAD_END-shaped. */
function setupTwoPools() {
  const dir = mkdtempSync(join(tmpdir(), "atlas-web-"));
  const dbPath = join(dir, "test.db");
  const db = openDb({ ...DEFAULT_CONFIG, dbPath });
  const ids: Record<string, number> = {};
  for (const [name, spec] of Object.entries({
    SURV: { startTs: FIXTURE_START_TS, days: 60, baseVolume: 1000, spikeDay: 30, spikeMultiplier: 5, postVolume: 1200, postPriceDrift: 0.2, seed: 42 },
    DEAD: { startTs: FIXTURE_START_TS, days: 60, baseVolume: 1000, spikeDay: 30, spikeMultiplier: 6, postVolume: 100, postPriceDrift: -0.4, seed: 7 },
  })) {
    const pool = upsertPool(db, { network: "solana", pool_address: `FIXTURE-${name}`, base_token_symbol: name, quote_token_symbol: "SOL" });
    const rows = makeFixtureCandles(pool.id, spec);
    insertCandles(db, rows);
    const candles = db.prepare("SELECT * FROM candles WHERE pool_id = ? ORDER BY timestamp ASC").all(pool.id) as unknown as CandleRow[];
    const detected = detectSignals(`FIXTURE-${name}`, candles, [], DEFAULT_CONFIG);
    assert.equal(detected.length, 1, `${name} should produce exactly one signal`);
    const id = insertSignal(db, { pool_id: pool.id, signal_type: "UNUSUAL_TURNOVER", detected_at: detected[0].detectedAt, baseline_value: detected[0].baselineValue, observed_value: detected[0].observedValue, price_change_pct: detected[0].priceChangePct, evidence_json: JSON.stringify(detected[0].evidence), engine_version: DEFAULT_CONFIG.engineVersion, created_at: utcNow() });
    const eventTs = detected[0].detectedAt;
    for (const w of [7, 14]) {
      const after = candles.filter((c) => c.timestamp > eventTs && c.timestamp <= eventTs + w * DAY);
      const out = evaluateOutcome(eventTs, detected[0].observedValue ?? 0, after, [] as unknown as SnapshotRow[], w, DEFAULT_CONFIG, "day", { baselineVolumeUsd: detected[0].baselineValue });
      upsertOutcome(db, { signal_id: id, evaluation_window_days: w, evaluated_at: utcNow(), outcome_label: out.label, observed_metrics_json: JSON.stringify(out.metrics), evaluation_version: DEFAULT_CONFIG.evaluationVersion });
    }
    ids[name] = id;
  }
  return { dir, db, ids };
}

async function startServer(db: ReturnType<typeof setupTwoPools>["db"]) {
  const server: Server = createAtlasServer(db, DEFAULT_CONFIG);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  return { server, base: `http://127.0.0.1:${port}` };
}

test("web: overview counts match the stored database exactly", async () => {
  const { dir, db } = setupTwoPools();
  const { server, base } = await startServer(db);
  try {
    const res = await fetch(`${base}/api/overview`);
    assert.equal(res.status, 200);
    const o = (await res.json()) as Record<string, unknown>;
    assert.equal(o.pools, 2);
    assert.equal(o.signals, 2);
    assert.equal(o.outcomes, 4);
    assert.equal(o.candles, 120);
    // B-2 (v1.9): no pooled survival — per timeframe+window cells only.
    assert.equal(o.survival, undefined, "pooled survival must not be served");
    const cells = o.survivalByTimeframeWindow as { timeframe: string; windowPeriods: number; survived: number; deadEnd: number; inconclusive: number; survivalRate: number }[];
    assert.deepEqual(cells.map((c) => [c.timeframe, c.windowPeriods, c.survived, c.deadEnd, c.survivalRate]),
      [["day", 7, 1, 1, null], ["day", 14, 1, 1, null]]); // tiny-n gated (F-A2)
    const recent = o.recentSignals as { id: number }[];
    assert.equal(recent.length, 2);
  } finally { server.close(); db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("web: signal detail returns the stored evidence verbatim, plus stored outcomes", async () => {
  const { dir, db, ids } = setupTwoPools();
  const { server, base } = await startServer(db);
  try {
    const stored = db.prepare("SELECT evidence_json FROM signals WHERE id = ?").get(ids.DEAD) as unknown as { evidence_json: string };
    const res = await fetch(`${base}/api/signals/${ids.DEAD}`);
    assert.equal(res.status, 200);
    const d = (await res.json()) as { signal: { evidence: unknown }; outcomes: { outcome_label: string }[]; replay: { reproduced: boolean } };
    assert.deepEqual(d.signal.evidence, JSON.parse(stored.evidence_json), "web detail must return the stored evidence, not recompute it");
    assert.deepEqual(d.outcomes.map((o) => o.outcome_label), ["DEAD_END", "DEAD_END"]);
    assert.equal(d.replay.reproduced, true);
    const rep = await fetch(`${base}/api/signals/${ids.DEAD}/report`);
    assert.equal(rep.status, 200);
    const repJson = (await rep.json()) as { markdown: string; stored: boolean };
    assert.match(repJson.markdown, new RegExp(`Signal #${ids.DEAD}`));
    assert.equal(repJson.stored, false, "no report row stored yet, so the API generates the deterministic one on demand");
  } finally { server.close(); db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("web: overview reads the database — editing a stored outcome changes the API response", async () => {
  const { dir, db, ids } = setupTwoPools();
  const { server, base } = await startServer(db);
  try {
    type Cell = { windowPeriods: number; deadEnd: number; inconclusive: number };
    const before = (await (await fetch(`${base}/api/overview`)).json()) as { survivalByTimeframeWindow: Cell[] };
    assert.deepEqual(before.survivalByTimeframeWindow.map((c) => c.deadEnd), [1, 1]);
    // Change stored data directly; the API must reflect the stored rows, proving it reads (not recomputes).
    db.prepare("UPDATE outcomes SET outcome_label = 'INCONCLUSIVE' WHERE signal_id = ?").run(ids.DEAD);
    const after = (await (await fetch(`${base}/api/overview`)).json()) as { survivalByTimeframeWindow: Cell[] };
    assert.deepEqual(after.survivalByTimeframeWindow.map((c) => [c.deadEnd, c.inconclusive]), [[0, 1], [0, 1]]);
  } finally { server.close(); db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("web: report endpoint serves the latest LLM report, not a newer fallback row (W1)", async () => {
  const { dir, db, ids } = setupTwoPools();
  const { server, base } = await startServer(db);
  try {
    // Store a validated LLM report, then run a no-key --llm fallback (which
    // appends a newer deterministic row). The API must still serve the LLM one.
    db.prepare("INSERT INTO reports (signal_id, generated_at, model, prompt_version, report_json) VALUES (?, ?, ?, ?, ?)")
      .run(ids.SURV, utcNow(), "mock-model", "llm-field-report/1.0", JSON.stringify({ markdown: "# LLM report\nGenuine LLM narration." }));
    const { generateFieldReport } = await import("../src/llm.js");
    const fallback = await generateFieldReport(db, ids.SURV, DEFAULT_CONFIG, null);
    assert.equal(fallback.source, "deterministic-fallback");
    const res = await fetch(`${base}/api/signals/${ids.SURV}/report`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { model: string; source: string; markdown: string };
    assert.equal(body.model, "mock-model", "fallback row must not shadow the LLM report");
    assert.equal(body.source, "llm");
    assert.match(body.markdown, /Genuine LLM narration/);
    // Fallback-only signal: the fallback row is served, marked as such.
    const fallbackOnly = await generateFieldReport(db, ids.DEAD, DEFAULT_CONFIG, null);
    assert.equal(fallbackOnly.source, "deterministic-fallback");
    const res2 = await fetch(`${base}/api/signals/${ids.DEAD}/report`);
    const body2 = (await res2.json()) as { model: string; source: string };
    assert.equal(body2.model, "deterministic-markdown/1.0");
    assert.equal(body2.source, "deterministic-fallback");
  } finally { server.close(); db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("web: index page, 404s, and read-only enforcement", async () => {
  const { dir, db } = setupTwoPools();
  const { server, base } = await startServer(db);
  try {
    const index = await fetch(`${base}/`);
    assert.equal(index.status, 200);
    assert.match(index.headers.get("content-type") ?? "", /text\/html/);
    assert.match(await index.text(), /Market Atlas/);
    const missing = await fetch(`${base}/api/signals/9999`);
    assert.equal(missing.status, 404);
    const post = await fetch(`${base}/api/overview`, { method: "POST" });
    assert.equal(post.status, 405);
    const unknown = await fetch(`${base}/api/nope`);
    assert.equal(unknown.status, 404);
    const status = (await (await fetch(`${base}/api/status`)).json()) as { stats: { pools: number }; engineVersion: string };
    assert.equal(status.stats.pools, 2);
    assert.equal(status.engineVersion, DEFAULT_CONFIG.engineVersion);
  } finally { server.close(); db.close(); rmSync(dir, { recursive: true, force: true }); }
});
