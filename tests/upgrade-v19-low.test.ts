import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { openDb, upsertPool, insertCandles, insertSignal, upsertOutcome, utcNow } from "../src/db.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { detectSignals, SPIKE_DETECTOR_NOTE } from "../src/engine.js";
import { computeFeatures } from "../src/features.js";
import { buildLlmPayload, payloadInterpretation } from "../src/llm.js";
import { createAtlasServer } from "../src/web.js";
import { makeFixtureCandles, FIXTURE_START_TS } from "./fixture.js";
import type { CandleRow, SnapshotRow } from "../src/db.js";

const DAY = 86400;
const BASE = 1764547200; // 2025-12-01 UTC

test("v1.9 F-C3: atlas --version / -v exit 0, identical to atlas version", () => {
  const cli = resolve(process.cwd(), "dist/src/cli.js");
  const run = (args: string[]) => spawnSync(process.execPath, [cli, ...args], { cwd: process.cwd(), encoding: "utf-8" });
  const plain = run(["version"]);
  assert.equal(plain.status, 0, plain.stderr);
  for (const flag of ["--version", "-v"]) {
    const r = run([flag]);
    assert.equal(r.status, 0, `${flag}: ${r.stderr}`);
    assert.equal(r.stdout, plain.stdout, `${flag} must print the same version line`);
  }
});

test("v1.9 F-C1: demo preview helpers survive a large producer under pipefail, propagate failure", () => {
  const demo = readFileSync(resolve(process.cwd(), "scripts/demo.sh"), "utf-8");
  assert.ok(!/\|\s*head\b/.test(demo), "demo.sh must not pipe any producer into head (SIGPIPE under pipefail)");
  const helpers = demo.match(/preview_lines\(\) \{[\s\S]*?\n\}\npreview_bytes\(\) \{[\s\S]*?\n\}/)?.[0];
  assert.ok(helpers, "preview helpers present in demo.sh");
  // 100k producer >> 300-byte preview: the old curl|head form died exit 23.
  const big = spawnSync("bash", ["-c",
    `set -euo pipefail\n${helpers}\npreview_bytes 300 python3 -c 'print("x" * 100000)'\necho DONE`],
    { encoding: "utf-8" });
  assert.equal(big.status, 0, big.stderr);
  assert.equal(big.stdout.length, 301 + "DONE\n".length);
  assert.ok(big.stdout.endsWith("DONE\n"));
  // Producer failure is not masked by the preview.
  const failing = spawnSync("bash", ["-c",
    `set -euo pipefail\n${helpers}\npreview_lines 2 bash -c 'echo hi; exit 7'`],
    { encoding: "utf-8" });
  assert.equal(failing.status, 7);
  assert.match(failing.stdout, /hi/);
});

test("v1.9 A-11: future-ingested snapshot is not a liquidity observation in features", () => {
  const candles: CandleRow[] = Array.from({ length: 20 }, (_, i) => ({
    id: i + 1, pool_id: 1, timeframe: "day", timestamp: BASE + i * DAY,
    open: 1, high: 1.01, low: 0.99, close: 1.02, volume: 1000,
    source: "test", ingested_at: "2026-01-01T00:00:00.000Z",
  }));
  const snap = (ingestedAt: string, ts = BASE + 15 * DAY, liq = 500): SnapshotRow => ({
    id: 1, pool_id: 1, timestamp: ts, liquidity_usd: liq, volume_24h: null,
    price_usd: null, source: "test", ingested_at: ingestedAt,
  });
  // Control: honestly-ingested snapshot applies.
  assert.equal(computeFeatures(candles, [snap("2026-01-01T00:00:00.000Z")], 14)[15].vlr, 2);
  // 2100 stamp: ignored entirely, even if the caller passes a future nowTs.
  const future = [snap("2100-01-01T00:00:00.000Z")];
  assert.equal(computeFeatures(candles, future, 14)[15].vlr, null);
  assert.equal(computeFeatures(candles, future, 14)[19].liquiditySnapshotAgeSeconds, null);
  assert.equal(
    computeFeatures(candles, future, 14, DAY, Math.floor(Date.parse("2100-06-01T00:00:00Z") / 1000))[15].vlr,
    null, "caller future nowTs must not legitimize future provenance");
  // Unparseable stamp is not evidence of observation either.
  assert.equal(computeFeatures(candles, [snap("not-a-date")], 14)[15].vlr, null);
  // A future-stamped snapshot must not mask an earlier real one.
  const mixed = [snap("2026-01-01T00:00:00.000Z", BASE + 13 * DAY, 1000),
    { ...snap("2100-01-01T00:00:00.000Z", BASE + 15 * DAY, 10), id: 2 }];
  assert.equal(computeFeatures(candles, mixed, 14)[19].vlr, 1, "1000 volume / 1000 earlier real liquidity");
});

test("v1.9 B-2: web overview survival is per timeframe+window, never pooled, ruler-filtered", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atlas-v19-web-"));
  const db = openDb({ ...DEFAULT_CONFIG, dbPath: join(dir, "test.db") });
  try {
    const pool = upsertPool(db, { network: "solana", pool_address: "V19POOL" });
    const evidence = JSON.stringify({ feature: { volume: 5000, volumeBaseline: 1000, volumeAccel: 5, priceChangePct: 1, volatilityPct: 2, vlr: null, vlrAccel: null, completeness: 1, baselineCount: 14 }, liquidityNote: "", interpretation: "" });
    const mk = (timeframe: "day" | "hour", detectedAt: number) => insertSignal(db, {
      pool_id: pool.id, signal_type: "UNUSUAL_TURNOVER", timeframe, detected_at: detectedAt,
      baseline_value: 1000, observed_value: 5000, price_change_pct: 1,
      evidence_json: evidence, engine_version: DEFAULT_CONFIG.engineVersion, created_at: utcNow(),
    });
    const dayId = mk("day", BASE + 30 * DAY);
    const hourId = mk("hour", BASE + 30 * DAY);
    const outcome = (signalId: number, w: number, label: string, version = DEFAULT_CONFIG.evaluationVersion) =>
      upsertOutcome(db, { signal_id: signalId, evaluation_window_days: w, window_periods: w, evaluated_at: utcNow(), outcome_label: label, observed_metrics_json: JSON.stringify({ reason: "t" }), evaluation_version: version });
    // Audit trigger: one signal, 7d SURVIVED + 14d DEAD_END (was "50% over 2").
    outcome(dayId, 7, "SURVIVED");
    outcome(dayId, 14, "DEAD_END");
    outcome(hourId, 24, "DEAD_END");
    outcome(hourId, 72, "SURVIVED");
    // Legacy-ruler row must stay excluded by the ruler filter.
    db.prepare("INSERT INTO outcomes (signal_id, evaluation_window_days, window_periods, evaluated_at, outcome_label, observed_metrics_json, evaluation_version) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(dayId, 21, 21, utcNow(), "SURVIVED", JSON.stringify({ reason: "legacy" }), "atlas-eval/1.4.0");
    const cfg = { ...DEFAULT_CONFIG, survivalMinVolumeUsd: 777 };
    const server = createAtlasServer(db, cfg);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const port = (server.address() as { port: number }).port;
      const o = await (await fetch(`http://127.0.0.1:${port}/api/overview`)).json() as Record<string, unknown>;
      assert.equal(o.survival, undefined, "no pooled survival rate");
      const cells = o.survivalByTimeframeWindow as { timeframe: string; windowLabel: string; totalSamples: number; survivalRate: number }[];
      assert.deepEqual(
        cells.map((c) => [c.timeframe, c.windowLabel, c.totalSamples, c.survivalRate]).sort(),
        [["day", "14d", 1, null], ["day", "7d", 1, null], ["hour", "24h", 1, null], ["hour", "72h", 1, null]]); // tiny-n gated (F-A2)
      assert.deepEqual(o.survivalRuler, { evaluationVersion: "atlas-eval/2.0.0", ruler: "pre-event-baseline" });
      const sc = o.survivalConfig as { survivalMinVolumeUsd: number; evaluationVersion: string };
      assert.equal(sc.survivalMinVolumeUsd, 777, "floor text derives from config, not hardcoded $500");
      assert.equal(sc.evaluationVersion, DEFAULT_CONFIG.evaluationVersion);
      const html = await (await fetch(`http://127.0.0.1:${port}/`)).text();
      assert.ok(!html.includes("atlas-eval/2.0.0") && !html.includes("$500"),
        "index page must not hardcode eval version / floor");
      assert.match(html, /survivalByTimeframeWindow/);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("v1.9 ack: full spike-detector note survives the LLM payload (and is added to pre-ack evidence)", () => {
  const dir = mkdtempSync(join(tmpdir(), "atlas-v19-llm-"));
  const db = openDb({ ...DEFAULT_CONFIG, dbPath: join(dir, "test.db") });
  try {
    const pool = upsertPool(db, { network: "solana", pool_address: "V19LLM" });
    insertCandles(db, makeFixtureCandles(pool.id,
      { startTs: FIXTURE_START_TS, days: 60, baseVolume: 1000, spikeDay: 30, spikeMultiplier: 5, postVolume: 1200, postPriceDrift: 0.2, seed: 42 }));
    const candles = db.prepare("SELECT * FROM candles WHERE pool_id = ? ORDER BY timestamp ASC").all(pool.id) as unknown as CandleRow[];
    const detected = detectSignals("V19LLM", candles, [], DEFAULT_CONFIG);
    assert.equal(detected.length, 1);
    assert.ok(detected[0].evidence.interpretation.length > 500,
      "fixture interpretation must exceed the old 500-char cap for this test to bite");
    assert.ok(detected[0].evidence.interpretation.includes(SPIKE_DETECTOR_NOTE));
    const id = insertSignal(db, {
      pool_id: pool.id, signal_type: "UNUSUAL_TURNOVER", detected_at: detected[0].detectedAt,
      baseline_value: detected[0].baselineValue, observed_value: detected[0].observedValue,
      price_change_pct: detected[0].priceChangePct,
      evidence_json: JSON.stringify(detected[0].evidence),
      engine_version: DEFAULT_CONFIG.engineVersion, created_at: utcNow(),
    });
    const payload = buildLlmPayload(db, id, DEFAULT_CONFIG);
    assert.ok(payload.observed.interpretation.endsWith(SPIKE_DETECTOR_NOTE),
      `ack truncated in payload: ...${payload.observed.interpretation.slice(-120)}`);
    // Pre-v1.8 evidence without the ack: payload gains the full note.
    const old = { ...detected[0].evidence, interpretation: "Unusual turnover. Old wording." };
    db.prepare("UPDATE signals SET evidence_json = ? WHERE id = ?").run(JSON.stringify(old), id);
    assert.ok(buildLlmPayload(db, id, DEFAULT_CONFIG).observed.interpretation.endsWith(SPIKE_DETECTOR_NOTE));
    // A poisoned oversized prefix is still capped; the ack stays whole.
    const poisoned = payloadInterpretation(`${"x".repeat(5000)} ${SPIKE_DETECTOR_NOTE}`);
    assert.ok(poisoned.endsWith(SPIKE_DETECTOR_NOTE));
    assert.ok(poisoned.length <= 500 + 1 + SPIKE_DETECTOR_NOTE.length);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});
