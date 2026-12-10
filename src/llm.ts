import type { DatabaseSync } from "node:sqlite";
import type { AtlasConfig } from "./config.js";
import { getOutcomes, getPoolById, getSignalById, utcNow } from "./db.js";
import { patternStats } from "./engine.js";
import { replaySignal } from "./replay.js";
import { buildFieldReport } from "./report.js";

/**
 * Phase 5 — LLM synthesis. Narrative layer ONLY, never analytical authority.
 *
 * - Input is ONLY the compact, validated JSON payload built here from the
 *   deterministic engine + SQLite. Raw candle datasets are never sent.
 * - Confidence (survival rate, Wilson CI) is computed by the engine and
 *   passed in; the LLM may explain it but must never modify it. The returned
 *   text is validated against the payload numbers; a contradiction falls
 *   back to the deterministic Markdown report.
 * - No LLM key configured => deterministic fallback, stated plainly.
 */

export const LLM_PROMPT_VERSION = "llm-field-report/1.0";
export const LLM_MODEL_FALLBACK = "deterministic-markdown/1.0";
/** Hard cap on the payload sent to the LLM (characters of JSON). */
export const MAX_PAYLOAD_CHARS = 12_000;

export interface LlmPayload {
  promptVersion: string;
  engineVersion: string;
  evaluationVersion: string;
  signal: {
    id: number;
    type: string;
    date: string;
    poolAddress: string;
    poolSymbols: string;
    network: string;
  };
  observed: {
    dailyVolumeUsd: number;
    volumeBaselineUsd: number | null;
    volumeAcceleration: number | null;
    dailyPriceChangePct: number | null;
    volatilityPct: number | null;
    vlr: number | null;
    vlrAcceleration: number | null;
    vlrNote: string;
    completeness: number;
    baselineCandles: number;
    thresholds: { volumeAccelMultiplier: number; vlrMultiplier: number; priceChangeCapPct: number; minCompleteness: number };
    interpretation: string;
  };
  historicalMatches: { date: string; poolAddress: string; similarity: number; outcome7d: string | null; outcome14d: string | null; explanation: string }[];
  outcomes: { windowDays: number; label: string; reason: string }[];
  patternStats: ReturnType<typeof patternStats>;
  context: { poolsTracked: number; signalsTotal: number; candlesForPool: number };
  limitations: string[];
}

/** Build the ONLY data the LLM ever sees: aggregates + stored outcomes, no raw candles. */
export function buildLlmPayload(db: DatabaseSync, signalId: number, config: AtlasConfig): LlmPayload {
  const signal = getSignalById(db, signalId);
  if (!signal) throw new Error(`signal not found: ${signalId}`);
  const pool = getPoolById(db, signal.pool_id);
  const evidence = JSON.parse(signal.evidence_json) as unknown as {
    feature: {
      volume: number; volumeBaseline: number | null; volumeAccel: number | null;
      priceChangePct: number | null; volatilityPct: number | null; vlr: number | null;
      vlrAccel: number | null; completeness: number; baselineCount: number;
    };
    liquidityNote: string; interpretation: string;
  };
  const replay = replaySignal(db, signalId, config);
  const outcomes = getOutcomes(db, signalId);
  const stats = patternStats(outcomes.map((o) => o.outcome_label as "SURVIVED" | "DEAD_END" | "INCONCLUSIVE"));
  const f = evidence.feature;
  const candlesForPool = (db.prepare("SELECT COUNT(*) AS n FROM candles WHERE pool_id = ?").get(signal.pool_id) as unknown as { n: number }).n;
  const poolsTracked = (db.prepare("SELECT COUNT(*) AS n FROM pools").get() as unknown as { n: number }).n;
  const signalsTotal = (db.prepare("SELECT COUNT(*) AS n FROM signals").get() as unknown as { n: number }).n;
  const payload: LlmPayload = {
    promptVersion: LLM_PROMPT_VERSION,
    engineVersion: signal.engine_version,
    evaluationVersion: config.evaluationVersion,
    signal: {
      id: signal.id,
      type: signal.signal_type,
      date: new Date(signal.detected_at * 1000).toISOString().slice(0, 10),
      poolAddress: pool?.pool_address ?? "?",
      poolSymbols: `${pool?.base_token_symbol ?? "?"} / ${pool?.quote_token_symbol ?? "?"}`,
      network: pool?.network ?? config.network,
    },
    observed: {
      dailyVolumeUsd: f.volume,
      volumeBaselineUsd: f.volumeBaseline,
      volumeAcceleration: f.volumeAccel,
      dailyPriceChangePct: f.priceChangePct,
      volatilityPct: f.volatilityPct,
      vlr: f.vlr,
      vlrAcceleration: f.vlrAccel,
      vlrNote: evidence.liquidityNote,
      completeness: f.completeness,
      baselineCandles: f.baselineCount,
      thresholds: {
        volumeAccelMultiplier: config.volumeAccelMultiplier,
        vlrMultiplier: config.vlrMultiplier,
        priceChangeCapPct: config.priceChangeCapPct,
        minCompleteness: config.minCompleteness,
      },
      interpretation: evidence.interpretation,
    },
    historicalMatches: replay.matchesAtDetectionTime.slice(0, 5).map((m) => ({
      date: m.eventDate, poolAddress: m.poolAddress, similarity: m.similarity,
      outcome7d: m.outcome7d, outcome14d: m.outcome14d, explanation: m.explanation,
    })),
    outcomes: outcomes.map((o) => {
      const m = JSON.parse(o.observed_metrics_json) as unknown as { reason: string };
      return { windowDays: o.evaluation_window_days, label: o.outcome_label, reason: m.reason };
    }),
    patternStats: stats,
    context: { poolsTracked, signalsTotal, candlesForPool },
    limitations: [
      "Historical liquidity is not available from OHLCV backfill; VLR is null unless a liquidity snapshot was recorded at or before the event.",
      "A high historical survival rate is not a prediction guarantee; sample sizes are small and the market regime may differ.",
      "Survival thresholds are absolute (survivalMinVolumeUsd $500, survivalMinLiquidityUsd $1000) — at the volumes in this dataset the floor is easily cleared, so a SURVIVED outcome here discriminates weakly. This is a known limitation, pending the end audit; do not hide it.",
      "Daily resolution only; intraday structure is invisible.",
    ],
  };
  const json = JSON.stringify(payload);
  if (json.length > MAX_PAYLOAD_CHARS) throw new Error(`LLM payload too large (${json.length} chars > ${MAX_PAYLOAD_CHARS} cap) — refusing to send`);
  if (/open|high|low|close/.test(json) && json.includes('"candles"')) throw new Error("LLM payload must not contain raw candle data");
  return payload;
}

export function buildLlmPrompt(payload: LlmPayload): { system: string; user: string } {
  const system = [
    "You are the narrative writer for Market Atlas, a deterministic market-intelligence system. You NEVER compute, invent, or modify numbers.",
    "You are given ONE compact JSON payload produced by a deterministic engine. Every number in your report MUST come from that payload. Do not introduce any other number, date, percentage, or dollar amount.",
    "Rules, all mandatory:",
    "1. Structure the report with exactly these six sections, in order: 1. Investigation Summary, 2. What Was Observed, 3. Historical Comparisons, 4. What Happened After Similar Events, 5. Evidence Supporting the Finding, 6. Uncertainties and Limitations.",
    "2. Cite the signal ID (e.g. \"Signal #1\") and the historical event dates from the payload.",
    "3. Do NOT claim accumulation, buying pressure, or seller/buyer dominance. The signal means unusual turnover only.",
    "4. Do NOT give any BUY/SELL recommendation, rating, or prediction. Do not say what will happen next.",
    "5. Distinguish observation (what the data shows) from interpretation (what it might mean). State plainly when evidence is weak, the sample is small, or a value is missing (VLR null means no liquidity snapshot existed — say so, do not estimate one).",
    "6. Use the survival rate and Wilson confidence interval exactly as given. If the sample is small, say the rate is unreliable.",
    "7. If an outcome is INCONCLUSIVE, say the evidence was insufficient — never present it as failure.",
    "Keep the report concise (under ~600 words). Plain Markdown, no tables unless they only repeat payload values.",
  ].join("\n");
  const user = `Write the Field Report for the following payload. All facts below are the ONLY facts you may state.\n\n${JSON.stringify(payload, null, 2)}`;
  return { system, user };
}

/* ------------------------------------------------------------------ */
/* Validation — the LLM's text is checked against the payload numbers. */
/* ------------------------------------------------------------------ */

function collectAllowedNumbers(payload: LlmPayload): { numbers: number[]; dates: Set<string> } {
  const numbers: number[] = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 95, 100, 1.96, 2025, 2026];
  const dates = new Set<string>();
  const walk = (v: unknown): void => {
    if (typeof v === "number" && Number.isFinite(v)) {
      numbers.push(v);
      if (v >= 0 && v <= 1) numbers.push(v * 100); // rates may be written as percentages
    } else if (typeof v === "string") {
      if (/^\d{4}-\d{2}-\d{2}$/.test(v)) dates.add(v);
      // Numbers embedded in payload strings (e.g. "$500" in a limitation note)
      // are payload facts too — a report repeating them is not inventing numbers.
      for (const m of v.matchAll(/\$?\d[\d,]*(\.\d+)?/g)) numbers.push(Number(m[0].replace(/[$,]/g, "")));
    } else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === "object") Object.values(v).forEach(walk);
  };
  walk(payload);
  return { numbers, dates };
}

function numberAllowed(n: number, allowed: number[]): boolean {
  for (const a of allowed) {
    for (const d of [0, 1, 2, 3]) {
      const r = Number(a.toFixed(d));
      if (Math.abs(n - r) < 0.001) return true;
    }
  }
  return false;
}

const NEGATED_CLAIM_WORDS = ["accumulat", "buying pressure", "selling pressure", "predict"];
const NEGATIONS = ["not", "no", "never", "cannot", "can't", "neither", "nothing"];

/** Returns a list of validation problems; empty means the text passed. */
export function validateLlmReport(text: string, payload: LlmPayload): string[] {
  const issues: string[] = [];
  if (!text || text.trim().length < 200) issues.push("report too short to be a Field Report");
  if (!text.includes(`Signal #${payload.signal.id}`)) issues.push(`report does not cite Signal #${payload.signal.id}`);
  for (const section of ["summary", "observed", "historical", "after", "evidence", "uncertaint"]) {
    if (!text.toLowerCase().includes(section)) issues.push(`missing section containing "${section}"`);
  }
  // Recommendation / trading advice.
  if (/\brecommend(?:s|ed|ation)?\s+(to\s+)?(buy\w*|sell\w*|long|short)\b/i.test(text)
    || /\bshould (buy|sell)\b/i.test(text)
    || /\bconsider (buying|selling)\b/i.test(text)
    || /rating:\s*(buy|sell)/i.test(text)) {
    issues.push("report contains a BUY/SELL recommendation");
  }
  // Negation-aware check for forbidden claims (accumulation, pressure, prediction).
  const sentences = text.split(/(?<=[.!?])\s+/);
  for (const s of sentences) {
    const lower = s.toLowerCase();
    for (const word of NEGATED_CLAIM_WORDS) {
      if (lower.includes(word) && !NEGATIONS.some((n) => lower.includes(n))) {
        issues.push(`unnegated claim about "${word}" in: "${s.trim().slice(0, 120)}"`);
      }
    }
  }
  // Numeric contradiction: every number in the text must be traceable to the payload.
  const { numbers: allowed, dates } = collectAllowedNumbers(payload);
  let stripped = text.replace(/\d{4}-\d{2}-\d{2}/g, (d) => {
    if (!dates.has(d)) issues.push(`date ${d} is not in the payload`);
    return " ";
  });
  stripped = stripped.replace(/signal #\d+/gi, " ");
  const found = stripped.match(/-?\$?\d[\d,]*(\.\d+)?/g) ?? [];
  for (const raw of found) {
    const n = Number(raw.replace(/[$,]/g, ""));
    if (!Number.isFinite(n)) continue;
    if (!numberAllowed(n, allowed)) issues.push(`number ${raw} is not in the payload data`);
    if (issues.length > 25) break;
  }
  return issues.slice(0, 25);
}

/* ------------------------------------------------------------------ */
/* Provider abstraction                                                */
/* ------------------------------------------------------------------ */

export interface LlmProvider {
  name: string;
  model: string;
  complete(system: string, user: string): Promise<string>;
}

export interface OpenAiCompatibleConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs?: number;
  maxTokens?: number;
  maxRetries?: number;
}

/** OpenAI-compatible chat completions over HTTP (used for Coarena and any compatible provider). */
export class OpenAiCompatibleProvider implements LlmProvider {
  readonly name = "openai-compatible";
  readonly model: string;
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly maxTokens: number;
  private readonly maxRetries: number;

  constructor(cfg: OpenAiCompatibleConfig) {
    this.baseUrl = cfg.baseUrl.replace(/\/$/, "");
    this.apiKey = cfg.apiKey;
    this.model = cfg.model;
    this.timeoutMs = cfg.timeoutMs ?? 30_000;
    this.maxTokens = cfg.maxTokens ?? 2000;
    this.maxRetries = cfg.maxRetries ?? 2;
  }

  async complete(system: string, user: string): Promise<string> {
    let lastErr: Error | null = null;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
        let resp: Response;
        try {
          resp = await fetch(`${this.baseUrl}/chat/completions`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.apiKey}` },
            body: JSON.stringify({
              model: this.model,
              messages: [
                { role: "system", content: system },
                { role: "user", content: user },
              ],
              temperature: 0.2,
              max_tokens: this.maxTokens,
            }),
            signal: ctrl.signal,
          });
        } finally {
          clearTimeout(timer);
        }
        if (resp.status === 429 || resp.status >= 500) {
          lastErr = new Error(`LLM provider HTTP ${resp.status}`);
          if (attempt < this.maxRetries) await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
          continue;
        }
        if (!resp.ok) throw new Error(`LLM provider HTTP ${resp.status}: ${(await resp.text()).slice(0, 300)}`);
        const body = (await resp.json()) as { choices?: { message?: { content?: string } }[] };
        const content = body.choices?.[0]?.message?.content;
        if (!content || !content.trim()) throw new Error("LLM provider returned an empty completion");
        return content;
      } catch (e) {
        if ((e as Error).name === "AbortError") lastErr = new Error(`LLM request timed out after ${this.timeoutMs}ms`);
        else lastErr = e as Error;
        if (attempt < this.maxRetries && /timed out|HTTP (429|5\d\d)/.test(lastErr.message)) {
          await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
          continue;
        }
        throw lastErr;
      }
    }
    throw lastErr ?? new Error("LLM provider failed");
  }
}

export interface LlmEnv {
  LLM_BASE_URL?: string;
  LLM_API_KEY?: string;
  LLM_MODEL?: string;
  LLM_TIMEOUT_MS?: string;
  LLM_MAX_TOKENS?: string;
}

/** Returns a provider when an LLM key is configured, otherwise null (fallback path). */
export function resolveLlmProvider(env: LlmEnv = process.env): LlmProvider | null {
  if (!env.LLM_API_KEY) return null;
  return new OpenAiCompatibleProvider({
    baseUrl: env.LLM_BASE_URL ?? "https://coarena.ai/api/v1",
    apiKey: env.LLM_API_KEY,
    model: env.LLM_MODEL ?? "gpt-6-luna",
    timeoutMs: env.LLM_TIMEOUT_MS ? Number(env.LLM_TIMEOUT_MS) : undefined,
    maxTokens: env.LLM_MAX_TOKENS ? Number(env.LLM_MAX_TOKENS) : undefined,
  });
}

/* ------------------------------------------------------------------ */
/* Generation with graceful fallback                                   */
/* ------------------------------------------------------------------ */

export interface GeneratedReport {
  source: "llm" | "deterministic-fallback";
  model: string;
  promptVersion: string;
  markdown: string;
  validationIssues: string[];
  fallbackReason: string | null;
  reportId: number;
}

function storeReport(db: DatabaseSync, signalId: number, model: string, promptVersion: string, reportJson: unknown): number {
  const r = db.prepare("INSERT INTO reports (signal_id, generated_at, model, prompt_version, report_json) VALUES (?, ?, ?, ?, ?)")
    .run(signalId, utcNow(), model, promptVersion, JSON.stringify(reportJson));
  return Number(r.lastInsertRowid);
}

/**
 * Generate a Field Report for a signal. With a provider configured, the LLM
 * narrates the deterministic payload; its text is validated and any failure
 * (provider error or validation) falls back to the deterministic report.
 * Without a provider, the deterministic report is used and the reason stated.
 */
export async function generateFieldReport(
  db: DatabaseSync,
  signalId: number,
  config: AtlasConfig,
  provider: LlmProvider | null,
): Promise<GeneratedReport> {
  const deterministic = buildFieldReport(db, signalId, config);
  if (!provider) {
    const markdown = `> Note: no LLM is configured (LLM_API_KEY is not set), so this is the deterministic Markdown Field Report. The system is fully operational without an LLM key.\n\n${deterministic}`;
    const reportId = storeReport(db, signalId, LLM_MODEL_FALLBACK, "field-report/1.0", { markdown, fallbackReason: "no LLM key configured" });
    return { source: "deterministic-fallback", model: LLM_MODEL_FALLBACK, promptVersion: "field-report/1.0", markdown, validationIssues: [], fallbackReason: "no LLM key configured", reportId };
  }
  const payload = buildLlmPayload(db, signalId, config);
  const { system, user } = buildLlmPrompt(payload);
  let text: string;
  try {
    text = await provider.complete(system, user);
  } catch (e) {
    const reason = `LLM provider failed: ${(e as Error).message}`;
    const markdown = `> Note: ${reason}. Falling back to the deterministic Markdown Field Report.\n\n${deterministic}`;
    const reportId = storeReport(db, signalId, LLM_MODEL_FALLBACK, "field-report/1.0", { markdown, fallbackReason: reason });
    return { source: "deterministic-fallback", model: LLM_MODEL_FALLBACK, promptVersion: "field-report/1.0", markdown, validationIssues: [], fallbackReason: reason, reportId };
  }
  const issues = validateLlmReport(text, payload);
  if (issues.length > 0) {
    const reason = `LLM output failed validation (${issues.length} issue(s): ${issues.slice(0, 3).join("; ")}). Falling back to the deterministic Markdown Field Report.`;
    const markdown = `> Note: ${reason}\n\n${deterministic}`;
    const reportId = storeReport(db, signalId, LLM_MODEL_FALLBACK, "field-report/1.0", { markdown, fallbackReason: reason, validationIssues: issues });
    return { source: "deterministic-fallback", model: LLM_MODEL_FALLBACK, promptVersion: "field-report/1.0", markdown, validationIssues: issues, fallbackReason: reason, reportId };
  }
  const markdown = [
    `> LLM-narrated Field Report — model \`${provider.model}\`, prompt \`${LLM_PROMPT_VERSION}\`. All numbers below come from the deterministic engine and were validated against its payload; the LLM only narrated them. Confidence was computed deterministically, not by the LLM.`,
    "",
    text.trim(),
  ].join("\n");
  const reportId = storeReport(db, signalId, provider.model, LLM_PROMPT_VERSION, { markdown, payload, validation: { passed: true } });
  return { source: "llm", model: provider.model, promptVersion: LLM_PROMPT_VERSION, markdown, validationIssues: [], fallbackReason: null, reportId };
}
