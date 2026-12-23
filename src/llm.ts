import type { DatabaseSync } from "node:sqlite";
import type { AtlasConfig } from "./config.js";
import { parseTimeframe, type Timeframe } from "./timeframe.js";
import { getOutcomes, getPoolById, getSignalById, utcNow } from "./db.js";
import { patternStats, WILSON_Z } from "./engine.js";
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
    timeframe: Timeframe;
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
  historicalMatches: { date: string; poolAddress: string; similarity: number; outcome7d: string | null; outcome14d: string | null; outcomes: { windowPeriods: number; label: string | null }[]; explanation: string }[];
  outcomes: { windowPeriods: number; windowDays: number; label: string; reason: string }[];
  patternStats: ReturnType<typeof patternStats>;
  /** Wilson confidence level: the "95%" in "Wilson 95% confidence interval"
   * is a methodology constant (z = 1.96), stated here so a report citing it
   * is repeating a payload fact, not inventing a number. */
  confidence: { levelPct: number; z: number };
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
  const tf = parseTimeframe(signal.timeframe, "signal timeframe");
  const candlesForPool = (db.prepare("SELECT COUNT(*) AS n FROM candles WHERE pool_id = ? AND timeframe = ?").get(signal.pool_id, tf) as unknown as { n: number }).n;
  const poolsTracked = (db.prepare("SELECT COUNT(*) AS n FROM pools").get() as unknown as { n: number }).n;
  const signalsTotal = (db.prepare("SELECT COUNT(*) AS n FROM signals").get() as unknown as { n: number }).n;
  const payload: LlmPayload = {
    promptVersion: LLM_PROMPT_VERSION,
    engineVersion: signal.engine_version,
    evaluationVersion: config.evaluationVersion,
    signal: {
      id: signal.id,
      type: signal.signal_type,
      timeframe: tf,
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
      outcome7d: m.outcome7d, outcome14d: m.outcome14d, outcomes: m.outcomes, explanation: m.explanation,
    })),
    outcomes: outcomes.map((o) => {
      const m = JSON.parse(o.observed_metrics_json) as unknown as { reason: string };
      return { windowPeriods: o.window_periods, windowDays: o.window_periods, label: o.outcome_label, reason: m.reason };
    }),
    patternStats: stats,
    confidence: { levelPct: 95, z: WILSON_Z },
    context: { poolsTracked, signalsTotal, candlesForPool },
    limitations: [
      "Historical liquidity is not available from OHLCV backfill; VLR is null unless a liquidity snapshot was recorded at or before the event.",
      "A high historical survival rate is not a prediction guarantee; sample sizes are small and the market regime may differ.",
      "Selection bias: pools enter from trending/new lists, so survival here is conditional on a pool being discovered — pools that died before trending are never observed.",
      tf === "day"
        ? "Survival requires mean daily volume over the evaluation window to clear BOTH the absolute $500 floor AND 10% of the event-day volume (survivalRelativeVolumePct), plus $1000 latest liquidity where observed — the absolute floor alone barely discriminates at these volumes."
        : "Survival requires mean hourly volume over the evaluation window to clear BOTH the absolute $500 floor AND 10% of the event-hour volume (survivalRelativeVolumePct), plus $1000 latest liquidity where observed — the absolute floor alone barely discriminates at these volumes.",
      tf === "day"
        ? "Daily resolution only; intraday structure is invisible."
        : "Hourly resolution; structure inside one hour is invisible, and hourly history is capped at about 1000 candles per pool.",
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

/**
 * Numbers the report may use, grouped by what they may describe.
 * M2 fix: NOTHING is allowed unless it is traceable to the payload. There is
 * no blanket seed (the old [0..20, 95, 100, 1.96, 2025, 2026] let any small
 * fabricated number pass). A number is allowed only as a value that appears
 * in the payload, or as a derivation the validator itself computes from
 * payload values (rate -> percent, rounding to <=3 decimals).
 *
 * - `any`: every payload number (+ rate*100 expansions + numbers embedded in
 *   payload strings, e.g. "$500" in a limitation note). Bare numbers with no
 *   unit must match this list.
 * - `accelerations`: volume/vlr acceleration only — a number followed by "x"
 *   must match one of these (so "7x" fails even though 7 is a payload
 *   windowDays value: 7 is not an acceleration).
 * - `dayValues`: baselineCandles / evaluation windowDays — "N days" must match.
 * - `counts`: poolsTracked / signalsTotal / candlesForPool — "N pools" etc.
 * - `percents`: rates*100 + pct fields + the Wilson level — "N%" must match.
 */
interface AllowedNumbers {
  any: number[];
  accelerations: number[];
  dayValues: number[];
  hourValues: number[];
  counts: { pools: number; signals: number; candles: number };
  percents: number[];
}

function collectAllowedNumbers(payload: LlmPayload): { numbers: AllowedNumbers; dates: Set<string> } {
  const any: number[] = [];
  const percents: number[] = [];
  const dates = new Set<string>();
  const rateToPct = (v: number): void => { if (v >= 0 && v <= 1) { any.push(v * 100); percents.push(v * 100); } };
  const walk = (v: unknown): void => {
    if (typeof v === "number" && Number.isFinite(v)) {
      any.push(v);
      rateToPct(v);
    } else if (typeof v === "string") {
      if (/^\d{4}-\d{2}-\d{2}$/.test(v)) dates.add(v);
      // Numbers embedded in payload strings (e.g. "$500" in a limitation note)
      // are payload facts too — a report repeating them is not inventing numbers.
      for (const m of v.matchAll(/\$?\d[\d,]*(\.\d+)?%?/g)) {
        const n = Number(m[0].replace(/[$,%]/g, ""));
        if (Number.isFinite(n)) { any.push(n); if (m[0].endsWith("%")) percents.push(n); }
      }
    } else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === "object") Object.values(v).forEach(walk);
  };
  walk(payload);
  const accelerations = [payload.observed.volumeAcceleration, payload.observed.vlrAcceleration]
    .filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  const periodValues = [
    payload.observed.baselineCandles,
    ...payload.outcomes.map((o) => o.windowPeriods),
  ];
  // "N days" is only traceable for a daily signal, "N hours" only for hourly.
  const dayValues = payload.signal.timeframe === "day" ? periodValues : [];
  const hourValues = payload.signal.timeframe === "hour" ? periodValues : [];
  const counts = {
    pools: payload.context.poolsTracked,
    signals: payload.context.signalsTotal,
    candles: payload.context.candlesForPool,
  };
  // Percent-only fields: price change / volatility are already percentages,
  // and the Wilson level (95) is a methodology constant carried in the payload.
  percents.push(payload.observed.dailyPriceChangePct ?? NaN, payload.observed.volatilityPct ?? NaN, payload.confidence.levelPct);
  rateToPct(payload.observed.completeness);
  rateToPct(payload.observed.thresholds.minCompleteness);
  if (payload.patternStats.survivalRate !== null) rateToPct(payload.patternStats.survivalRate);
  if (payload.patternStats.wilson95) { rateToPct(payload.patternStats.wilson95.lower); rateToPct(payload.patternStats.wilson95.upper); }
  return {
    numbers: {
      any: any.filter((n) => Number.isFinite(n)),
      accelerations,
      dayValues,
      hourValues,
      counts,
      percents: percents.filter((n) => Number.isFinite(n)),
    },
    dates,
  };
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

/** The six required sections, as Markdown headings, in the documented order. */
const SECTION_HEADINGS: { key: string; pattern: RegExp }[] = [
  { key: "summary", pattern: /investigation\s+summary/i },
  { key: "observed", pattern: /what\s+was\s+observed/i },
  { key: "historical", pattern: /historical\s+comparisons/i },
  { key: "after", pattern: /what\s+happened\s+after\s+similar\s+events/i },
  { key: "evidence", pattern: /evidence/i },
  { key: "uncertaint", pattern: /uncertaint/i },
];

/** Heading-based section check (M5): narrative prose never satisfies a section. */
function checkSections(text: string): string[] {
  const issues: string[] = [];
  const headings: string[] = [];
  for (const line of text.split("\n")) {
    const m = /^#{1,6}\s+(.*)$/.exec(line.trim());
    if (m) headings.push(m[1]);
  }
  let cursor = 0;
  for (const s of SECTION_HEADINGS) {
    let found = -1;
    for (let i = cursor; i < headings.length; i++) {
      if (s.pattern.test(headings[i])) { found = i; break; }
    }
    if (found === -1) issues.push(`missing section containing "${s.key}"`);
    else cursor = found + 1;
  }
  return issues;
}

const NEGATED_CLAIM_WORDS = ["accumulat", "buying pressure", "selling pressure", "predict"];
const NEGATIONS = ["not", "no", "never", "cannot", "can't", "neither", "nothing"];

/** BUY/SELL advice patterns (M3). Trigger-word patterns may use long/short;
 * bare verdict patterns only buy/sell, so "long run" prose is not flagged. */
const BUY_SELL_PATTERNS: RegExp[] = [
  /\brecommend(?:s|ed|ation)?\s*:?\s+(to\s+)?(buy\w*|sell\w*|long|short)\b/i,
  /\bverdict\s*:?\s+(buy|sell|long|short)\b/i,
  /\brating\s*:?\s*(buy|sell|long|short)\b/i,
  /\bshould (buy|sell)\b/i,
  /\bconsider (buying|selling)\b/i,
  /\b(is|was)\s+(a|an|the)\s+(buy|sell)\b/i,
  /\b(buy|sell)\s+now\b/i,
  /\btime to (buy|sell)\b/i,
  /\b(outlook|call)\s*:?\s+(buy|sell|long|short)\b/i,
];

/** Returns a list of validation problems; empty means the text passed. */
export function validateLlmReport(text: string, payload: LlmPayload): string[] {
  const issues: string[] = [];
  if (!text || text.trim().length < 200) issues.push("report too short to be a Field Report");
  if (!text.includes(`Signal #${payload.signal.id}`)) issues.push(`report does not cite Signal #${payload.signal.id}`);
  // Sections must be Markdown headings in the documented order (M5).
  issues.push(...checkSections(text));
  // Recommendation / trading advice (M3): trigger-word and bare verdicts.
  if (BUY_SELL_PATTERNS.some((re) => re.test(text))) {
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
  // Numeric contradiction (M2): every number must be traceable to the payload,
  // and unit-qualified numbers must match the payload value for that unit.
  const { numbers: allowed, dates } = collectAllowedNumbers(payload);
  let stripped = text.replace(/\d{4}-\d{2}-\d{2}/g, (d) => {
    if (!dates.has(d)) issues.push(`date ${d} is not in the payload`);
    return " ";
  });
  stripped = stripped.replace(/signal #\d+/gi, " ");
  // Markdown heading ordinals ("## 1. Investigation Summary") are structure,
  // not facts — strip them before the numeric scan.
  stripped = stripped.replace(/^#{1,6}\s+\d+\.\s*/gm, "## ");
  const numRe = /-?\$?\d[\d,]*(\.\d+)?/g;
  for (const m of stripped.matchAll(numRe)) {
    const raw = m[0];
    const n = Number(raw.replace(/[$,]/g, ""));
    if (!Number.isFinite(n)) continue;
    const after = stripped.slice(m.index + raw.length, m.index + raw.length + 12);
    let list: number[];
    let unit = "bare";
    if (after.startsWith("%")) { list = allowed.percents; unit = "%"; }
    else if (/^x\b/i.test(after)) { list = allowed.accelerations; unit = "x"; }
    else if (/^-\s*days?\b/i.test(after) || /^\s+days?\b/i.test(after)) { list = allowed.dayValues; unit = "days"; }
    else if (/^-\s*hours?\b/i.test(after) || /^\s+hours?\b/i.test(after)) { list = allowed.hourValues; unit = "hours"; }
    else if (/^\s+pools?\b/i.test(after)) { list = [allowed.counts.pools]; unit = "pools"; }
    else if (/^\s+signals?\b/i.test(after)) { list = [allowed.counts.signals]; unit = "signals"; }
    else if (/^\s+candles?\b/i.test(after)) { list = [allowed.counts.candles]; unit = "candles"; }
    else if (/^\s+windows?\b/i.test(after)) { list = [...allowed.dayValues, ...allowed.hourValues]; unit = "windows"; }
    else { list = allowed.any; }
    if (!numberAllowed(n, list)) {
      const shown = unit === "bare" ? raw : unit === "x" ? `${raw}x` : unit === "%" ? `${raw}%` : `${raw} ${unit}`;
      issues.push(`number ${shown} is not in the payload data`);
    }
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
