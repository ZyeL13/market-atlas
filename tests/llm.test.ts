import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, upsertPool, insertCandles, insertSignal, upsertOutcome, getOutcomes, utcNow } from "../src/db.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { detectSignals, evaluateOutcome } from "../src/engine.js";
import {
  buildLlmPayload, buildLlmPrompt, validateLlmReport, OpenAiCompatibleProvider,
  generateFieldReport, resolveLlmProvider, LLM_PROMPT_VERSION, MAX_PAYLOAD_CHARS,
  type LlmPayload, type LlmProvider,
} from "../src/llm.js";
import { makeFixtureCandles, FIXTURE_START_TS } from "./fixture.js";
import type { CandleRow, SnapshotRow } from "../src/db.js";

const DAY = 86400;

/** Temp DB with one labelled-simulated fixture signal + evaluated outcomes. */
function setupFixture() {
  const dir = mkdtempSync(join(tmpdir(), "atlas-llm-"));
  const dbPath = join(dir, "test.db");
  const db = openDb({ ...DEFAULT_CONFIG, dbPath });
  const pool = upsertPool(db, { network: "solana", pool_address: "FIXTUREPOOL", base_token_symbol: "FIX", quote_token_symbol: "SOL" });
  const rows = makeFixtureCandles(pool.id, { startTs: FIXTURE_START_TS, days: 60, baseVolume: 1000, spikeDay: 30, spikeMultiplier: 5, postVolume: 1200, postPriceDrift: 0.2, seed: 42 });
  insertCandles(db, rows);
  const candles = db.prepare("SELECT * FROM candles WHERE pool_id = ? ORDER BY timestamp ASC").all(pool.id) as unknown as CandleRow[];
  const detected = detectSignals("FIXTUREPOOL", candles, [], DEFAULT_CONFIG);
  assert.equal(detected.length, 1);
  const id = insertSignal(db, { pool_id: pool.id, signal_type: "UNUSUAL_TURNOVER", detected_at: detected[0].detectedAt, baseline_value: detected[0].baselineValue, observed_value: detected[0].observedValue, price_change_pct: detected[0].priceChangePct, evidence_json: JSON.stringify(detected[0].evidence), engine_version: DEFAULT_CONFIG.engineVersion, created_at: utcNow() });
  const eventTs = detected[0].detectedAt;
  for (const w of [7, 14]) {
    const after = candles.filter((c) => c.timestamp > eventTs && c.timestamp <= eventTs + w * DAY);
    const out = evaluateOutcome(eventTs, detected[0].observedValue ?? 0, after, [] as unknown as SnapshotRow[], w, DEFAULT_CONFIG, "day", { baselineVolumeUsd: detected[0].baselineValue });
    upsertOutcome(db, { signal_id: id, evaluation_window_days: w, evaluated_at: utcNow(), outcome_label: out.label, observed_metrics_json: JSON.stringify(out.metrics), evaluation_version: DEFAULT_CONFIG.evaluationVersion });
  }
  return { dir, db, id };
}

/** Faithful report text built ONLY from payload numbers (as a good LLM would write). */
function faithfulText(p: LlmPayload): string {
  const o = p.observed;
  const s = p.patternStats;
  return [
    `# Field Report — Signal #${p.signal.id}`,
    `## 1. Investigation Summary`,
    `Signal #${p.signal.id} on ${p.signal.date} showed unusual turnover in pool ${p.signal.poolAddress}.`,
    `## 2. What Was Observed`,
    `Daily volume was $${o.dailyVolumeUsd.toFixed(2)} against a 14-day baseline of $${(o.volumeBaselineUsd ?? 0).toFixed(2)} (${(o.volumeAcceleration ?? 0).toFixed(2)}x), with a daily price change of ${(o.dailyPriceChangePct ?? 0).toFixed(2)}%. Data completeness was ${(o.completeness * 100).toFixed(0)}%. VLR is null because no liquidity snapshot existed at or before the event.`,
    `## 3. Historical Comparisons`,
    `No comparable historical events were available at detection time.`,
    `## 4. What Happened After Similar Events`,
    `The 7-day window was ${p.outcomes[0]?.label ?? "unevaluated"} and the 14-day window was ${p.outcomes[1]?.label ?? "unevaluated"}. Survival rate (conclusive outcomes only) was ${(s.survivalRate ?? 0) * 100}% with a Wilson 95% confidence interval. The sample is small, so this rate is unreliable.`,
    `## 5. Evidence Supporting the Finding`,
    `Signal #${p.signal.id} is stored with its full evidence JSON, and the replay reproduces it from point-in-time data.`,
    `## 6. Uncertainties and Limitations`,
    `Historical liquidity is unavailable, so VLR is null. This is not evidence of accumulation and not a prediction. The survival thresholds are absolute, so SURVIVED discriminates weakly at these volumes.`,
  ].join("\n");
}

test("llm payload: compact, no raw candles, under the size cap", () => {
  const { dir, db, id } = setupFixture();
  try {
    const payload = buildLlmPayload(db, id, DEFAULT_CONFIG);
    const json = JSON.stringify(payload);
    assert.ok(json.length < MAX_PAYLOAD_CHARS, `payload ${json.length} chars`);
    assert.doesNotMatch(json, /"candles"\s*:/);
    assert.doesNotMatch(json, /"ohlcv"/);
    assert.equal(payload.signal.id, id);
    assert.equal(payload.observed.vlr, null);
    assert.equal(payload.patternStats.totalSamples, 2);
    assert.ok(payload.limitations.length >= 3);
    const { system, user } = buildLlmPrompt(payload);
    assert.match(system, /NEVER compute, invent, or modify numbers/);
    assert.match(system, /recommendation|accumulation/);
    assert.ok(user.includes(`"id": ${id}`));
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("llm validation: faithful text passes", () => {
  const { dir, db, id } = setupFixture();
  try {
    const payload = buildLlmPayload(db, id, DEFAULT_CONFIG);
    const issues = validateLlmReport(faithfulText(payload), payload);
    assert.deepEqual(issues, [], `unexpected issues: ${issues.join("; ")}`);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("llm validation: negative payload numbers (e.g. a negative price change) pass", () => {
  const { dir, db, id } = setupFixture();
  try {
    const payload = buildLlmPayload(db, id, DEFAULT_CONFIG);
    const neg: LlmPayload = JSON.parse(JSON.stringify(payload)) as LlmPayload;
    neg.observed.dailyPriceChangePct = -2.5;
    const issues = validateLlmReport(faithfulText(neg), neg);
    assert.deepEqual(issues, [], `unexpected issues: ${issues.join("; ")}`);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("llm validation: fabricated number is caught", () => {
  const { dir, db, id } = setupFixture();
  try {
    const payload = buildLlmPayload(db, id, DEFAULT_CONFIG);
    const issues = validateLlmReport(faithfulText(payload) + "\nVolume spiked 9.99x above normal.\n", payload);
    assert.ok(issues.some((i) => i.includes("9.99")), `expected 9.99 flagged, got: ${issues.join("; ")}`);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("llm validation: BUY recommendation, accumulation claim, missing section are caught", () => {
  const { dir, db, id } = setupFixture();
  try {
    const payload = buildLlmPayload(db, id, DEFAULT_CONFIG);
    const base = faithfulText(payload);
    assert.ok(validateLlmReport(base + "\nWe recommend buying this token now.\n", payload).some((i) => /recommendation|accumulation/.test(i)));
    assert.ok(validateLlmReport(base + "\nThis shows accumulation by large buyers.\n", payload).some((i) => /accumulat/.test(i)));
    const noSection6 = base.split("## 6.")[0];
    assert.ok(validateLlmReport(noSection6, payload).some((i) => /uncertaint/.test(i)));
    assert.ok(validateLlmReport(base.replaceAll(`Signal #${id}`, "Signal #999"), payload).some((i) => i.includes(`Signal #${id}`)));
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("llm validation: fabricated unit-qualified numbers are caught (M2)", () => {
  const { dir, db, id } = setupFixture();
  try {
    const payload = buildLlmPayload(db, id, DEFAULT_CONFIG);
    const base = faithfulText(payload);
    // "7x" — 7 is a payload windowDays value, but it is NOT an acceleration.
    assert.ok(validateLlmReport(base + "\nVolume spiked 7x above normal.\n", payload).some((i) => i.includes("7x")));
    // "12 pools" — only 1 pool is tracked in this fixture DB.
    assert.ok(validateLlmReport(base + "\nAcross 12 pools, this pattern held.\n", payload).some((i) => i.includes("12")));
    // "9 days" — no 9-day window or baseline exists in the payload.
    assert.ok(validateLlmReport(base + "\nThe pattern held for 9 days.\n", payload).some((i) => i.includes("9")));
    // Genuine payload numbers in the same units still pass.
    const genuine = base
      + `\nThe ${(payload.observed.volumeAcceleration ?? 0).toFixed(2)}x acceleration matches the payload.`
      + `\nAcross ${payload.context.poolsTracked} pools, ${payload.context.signalsTotal} signals were found in ${payload.context.candlesForPool} candles.`
      + `\nThe 7-day window and the 14-day baseline agree.`;
    assert.deepEqual(validateLlmReport(genuine, payload), [], `genuine numbers flagged: ${validateLlmReport(genuine, payload).join("; ")}`);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("llm validation: bare BUY/SELL verdicts are caught (M3)", () => {
  const { dir, db, id } = setupFixture();
  try {
    const payload = buildLlmPayload(db, id, DEFAULT_CONFIG);
    const base = faithfulText(payload);
    for (const line of [
      "Recommendation: BUY",
      "Verdict: SELL",
      "This is a buy.",
      "Rating: BUY",
      "Verdict: long",
      "Buy now before it moves.",
    ]) {
      assert.ok(validateLlmReport(base + `\n${line}\n`, payload).some((i) => /recommendation|accumulation/.test(i)), `"${line}" was not flagged`);
    }
    // "long run" prose without a trigger word must NOT be flagged.
    assert.deepEqual(validateLlmReport(base + "\nIn the long run, turnover tends to normalise.\n", payload), []);
    // Existing control still works.
    assert.ok(validateLlmReport(base + "\nWe recommend buying this token now.\n", payload).some((i) => /recommendation|accumulation/.test(i)));
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("llm validation: sections must be headings in order; narrative 'after' does not count (M5)", () => {
  const { dir, db, id } = setupFixture();
  try {
    const payload = buildLlmPayload(db, id, DEFAULT_CONFIG);
    const base = faithfulText(payload);
    // Five headings + a narrative sentence containing "after": the section-4
    // heading is missing, so "after" must be flagged despite the prose.
    const noSection4 = base.replace("## 4. What Happened After Similar Events\n", "After the event, volume stayed high for a while.\n");
    assert.ok(validateLlmReport(noSection4, payload).some((i) => i.includes('"after"')), `expected missing "after" section, got: ${validateLlmReport(noSection4, payload).join("; ")}`);
    // Headings out of order: section 3 before section 2 must be flagged.
    const swapped = base
      .replace("## 2. What Was Observed", "## 2. Historical Comparisons")
      .replace("## 3. Historical Comparisons", "## 3. What Was Observed");
    assert.ok(validateLlmReport(swapped, payload).length > 0, "out-of-order sections were not flagged");
    // The faithful text (six headings, in order) still passes.
    assert.deepEqual(validateLlmReport(base, payload), []);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("llm provider: mock OpenAI-compatible server — success, retry on 500, timeout, empty reply", async () => {
  let calls = 0;
  const server: Server = createServer((_req, res) => {
    calls++;
    const mode = (server as unknown as { mode?: string }).mode;
    if (mode === "flaky" && calls === 1) { res.writeHead(500, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: "boom" })); return; }
    if (mode === "slow") { setTimeout(() => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ choices: [{ message: { content: "late" } }] })); }, 300); return; }
    if (mode === "empty") { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ choices: [] })); return; }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message: { content: "mock report text" } }] }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;
  try {
    const ok = new OpenAiCompatibleProvider({ baseUrl: base, apiKey: "test-key", model: "mock-model" });
    assert.equal(await ok.complete("sys", "user"), "mock report text");
    (server as unknown as { mode?: string }).mode = "flaky";
    calls = 0;
    assert.equal(await ok.complete("sys", "user"), "mock report text");
    assert.equal(calls, 2, "retried once after the 500");
    (server as unknown as { mode?: string }).mode = "empty";
    await assert.rejects(() => ok.complete("sys", "user"), /empty completion/);
    (server as unknown as { mode?: string }).mode = "slow";
    const fast = new OpenAiCompatibleProvider({ baseUrl: base, apiKey: "k", model: "m", timeoutMs: 50, maxRetries: 0 });
    await assert.rejects(() => fast.complete("sys", "user"), /timed out/);
  } finally { server.close(); }
});

test("llm provider resolution: no key => null (fallback), key => provider", () => {
  assert.equal(resolveLlmProvider({}), null);
  assert.equal(resolveLlmProvider({ LLM_API_KEY: "" }), null);
  const p = resolveLlmProvider({ LLM_API_KEY: "k", LLM_MODEL: "gpt-6-luna" });
  assert.ok(p);
  assert.equal(p?.model, "gpt-6-luna");
  assert.equal(resolveLlmProvider({ LLM_API_KEY: "k" })?.model, "gpt-6-luna", "default model is gpt-6-luna");
});

test("llm generate: no provider => deterministic fallback, stored with fallback model", async () => {
  const { dir, db, id } = setupFixture();
  try {
    const gen = await generateFieldReport(db, id, DEFAULT_CONFIG, null);
    assert.equal(gen.source, "deterministic-fallback");
    assert.equal(gen.model, "deterministic-markdown/1.0");
    assert.match(gen.markdown, /no LLM is configured/);
    assert.match(gen.markdown, /Field Report/);
    const row = db.prepare("SELECT * FROM reports WHERE signal_id = ? ORDER BY id DESC LIMIT 1").get(id) as unknown as { model: string; prompt_version: string };
    assert.equal(row.model, "deterministic-markdown/1.0");
    assert.equal(row.prompt_version, "field-report/1.0");
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("llm generate: mock provider, faithful text => stored as LLM report; fabricated => fallback", async () => {
  const { dir, db, id } = setupFixture();
  try {
    const payload = buildLlmPayload(db, id, DEFAULT_CONFIG);
    const good: LlmProvider = { name: "mock", model: "mock-model", complete: async () => faithfulText(payload) };
    const gen = await generateFieldReport(db, id, DEFAULT_CONFIG, good);
    assert.equal(gen.source, "llm");
    assert.equal(gen.model, "mock-model");
    assert.equal(gen.promptVersion, LLM_PROMPT_VERSION);
    const row = db.prepare("SELECT * FROM reports WHERE signal_id = ? ORDER BY id DESC LIMIT 1").get(id) as unknown as { model: string; prompt_version: string };
    assert.equal(row.model, "mock-model");
    assert.equal(row.prompt_version, LLM_PROMPT_VERSION);

    const bad: LlmProvider = { name: "mock", model: "mock-model", complete: async () => faithfulText(payload) + "\nVolume spiked 9.99x.\n" };
    const gen2 = await generateFieldReport(db, id, DEFAULT_CONFIG, bad);
    assert.equal(gen2.source, "deterministic-fallback");
    assert.ok(gen2.validationIssues.length > 0);
    assert.match(gen2.fallbackReason ?? "", /failed validation/);
    assert.equal(getOutcomes(db, id).length, 2, "outcomes untouched by report generation");
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});
