import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { DatabaseSync } from "node:sqlite";
import type { AtlasConfig } from "./config.js";
import { dbStats, dbStatsByTimeframe, getOutcomes, getPoolById, getSignalById, listSignals, parseEvidence } from "./db.js";
import { matchPatterns, patternStats, type OutcomeLabel } from "./engine.js";
import { buildCandidates } from "./matches.js";
import { isStoredOutcomeStale } from "./evaluate.js";
import { replaySignal } from "./replay.js";
import { buildFieldReport } from "./report.js";
import { populationStats, gatePatternStats, SELECTION_BIAS_NOTE, SPIKE_DETECTOR_NOTE, MECHANICAL_BIAS_NOTE } from "./stats.js";
import { rulerForEvaluationVersion } from "./config.js";
import { LLM_MODEL_FALLBACK } from "./llm.js";

/**
 * Phase 7 — minimal web interface. Read-only: it ONLY exposes data already
 * stored in SQLite, through the same engine code paths the CLI uses.
 * It never computes signals, features, or outcomes of its own — the overview
 * counts come from dbStats/listSignals, signal detail replays stored evidence,
 * and matches come from the shared buildCandidates + matchPatterns path.
 */

const WEB_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../../web");

const SECURITY_HEADERS = {
  "Content-Security-Policy": "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
};
function json(res: ServerResponse, status: number, obj: unknown, extraHeaders: Record<string, string> = {}): void {
  const body = JSON.stringify(obj);
  res.writeHead(status, { ...SECURITY_HEADERS, ...extraHeaders, "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(body) });
  res.end(body);
}

/** Per-IP fixed-window rate limit (audit L-1). The dashboard needs ~3
 * requests per page view, so 30/minute/IP is generous for a human and
 * still stops hammering/scraping loops. Loopback default mitigates, but
 * --allow-remote exists, so the limit applies regardless of bind host. */
export const WEB_RATE_LIMIT_MAX = 30;
export const WEB_RATE_LIMIT_WINDOW_MS = 60_000;

export class RateLimiter {
  private readonly hits = new Map<string, { count: number; windowStart: number }>();
  constructor(
    private readonly max: number = WEB_RATE_LIMIT_MAX,
    private readonly windowMs: number = WEB_RATE_LIMIT_WINDOW_MS,
  ) {}
  /** Returns retry-after seconds when limited, else null (request allowed). */
  check(ip: string, now: number = Date.now()): number | null {
    // Opportunistic cleanup so a long-lived server does not grow unbounded.
    if (this.hits.size > 10_000) {
      for (const [k, v] of this.hits) if (now - v.windowStart >= this.windowMs) this.hits.delete(k);
    }
    const entry = this.hits.get(ip);
    if (!entry || now - entry.windowStart >= this.windowMs) {
      this.hits.set(ip, { count: 1, windowStart: now });
      return null;
    }
    entry.count += 1;
    if (entry.count > this.max) return Math.max(1, Math.ceil((entry.windowStart + this.windowMs - now) / 1000));
    return null;
  }
}

function overview(db: DatabaseSync, config: AtlasConfig) {
  const stats = dbStats(db);
  // B-2: overview survival is filtered to the CURRENT evaluation
  // version's ruler only, and is NEVER pooled across windows or
  // timeframes — a 7d SURVIVED + 14d DEAD_END for one signal is not
  // "50% over 2 samples". Each (timeframe, window) cell gets its own
  // patternStats; the ruler/version travel with the breakdown.
  const outcomeRows = db.prepare(
    `SELECT s.timeframe AS timeframe, o.window_periods AS window_periods, o.outcome_label AS outcome_label, s.pool_id AS pool_id
     FROM outcomes o JOIN signals s ON s.id = o.signal_id
     WHERE o.evaluation_version = ?
     ORDER BY s.timeframe ASC, o.window_periods ASC`,
  ).all(config.evaluationVersion) as unknown as { timeframe: string; window_periods: number; outcome_label: string; pool_id: number }[];
  const cells = new Map<string, { timeframe: string; windowPeriods: number; labels: OutcomeLabel[]; pools: Set<number> }>();
  for (const r of outcomeRows) {
    const key = `${r.timeframe}:${r.window_periods}`;
    let cell = cells.get(key);
    if (!cell) { cell = { timeframe: r.timeframe, windowPeriods: r.window_periods, labels: [], pools: new Set() }; cells.set(key, cell); }
    cell.labels.push(r.outcome_label as OutcomeLabel);
    if (r.outcome_label === "SURVIVED" || r.outcome_label === "DEAD_END") cell.pools.add(r.pool_id);
  }
  const survivalByTimeframeWindow = [...cells.values()].map((c) => ({
    timeframe: c.timeframe,
    windowPeriods: c.windowPeriods,
    windowLabel: `${c.windowPeriods}${c.timeframe === "hour" ? "h" : "d"}`,
    conclusivePools: c.pools.size,
    ...gatePatternStats(patternStats(c.labels), c.pools.size),
  }));
  const recent = listSignals(db, 10).map((s) => {
    const pool = getPoolById(db, s.pool_id);
    return {
      id: s.id, type: s.signal_type, timeframe: s.timeframe, detectedAt: s.detected_at,
      date: new Date(s.detected_at * 1000).toISOString().slice(0, 10),
      poolAddress: pool?.pool_address ?? null,
      symbols: pool ? `${pool.base_token_symbol ?? "?"} / ${pool.quote_token_symbol ?? "?"}` : null,
      observedValue: s.observed_value, baselineValue: s.baseline_value, priceChangePct: s.price_change_pct,
    };
  });
  return {
    ...stats, byTimeframe: dbStatsByTimeframe(db), survivalByTimeframeWindow,
    survivalRuler: { evaluationVersion: config.evaluationVersion, ruler: rulerForEvaluationVersion(config.evaluationVersion) },
    // Config-derived survival thresholds so the page text never hardcodes
    // an eval version or dollar floor that config may have changed.
    survivalConfig: {
      evaluationVersion: config.evaluationVersion,
      ruler: rulerForEvaluationVersion(config.evaluationVersion),
      survivalMinVolumeUsd: config.survivalMinVolumeUsd,
      survivalMinLiquidityUsd: config.survivalMinLiquidityUsd,
      survivalRelativeVolumePct: config.survivalRelativeVolumePct,
    },
    population: populationStats(db, config, Math.floor(Date.now() / 1000)),
    selectionBias: SELECTION_BIAS_NOTE, spikeDetectorNote: SPIKE_DETECTOR_NOTE,
    mechanicalBiasNote: MECHANICAL_BIAS_NOTE, recentSignals: recent,
  };
}

function signalDetail(db: DatabaseSync, config: AtlasConfig, id: number) {
  const signal = getSignalById(db, id);
  if (!signal) return null;
  const pool = getPoolById(db, signal.pool_id);
  const evidence = parseEvidence(signal.evidence_json, id) as unknown as Record<string, unknown>;
  // Stored labels carry their stale flag so the page never presents a
  // revised-inputs label as current (matches already carry it via
  // buildCandidates outcomes[]).
  const outcomes = getOutcomes(db, id).map((o) => ({ ...o, stale: isStoredOutcomeStale(db, signal, o, config) }));
  const candidates = buildCandidates(db, config, id, signal.pool_id, signal.detected_at);
  const feature = (evidence.feature ?? null) as Parameters<typeof matchPatterns>[0] | null;
  const matches = feature ? matchPatterns(feature, candidates) : [];
  const replay = replaySignal(db, id, config);
  return {
    signal: { ...signal, timeframe: signal.timeframe, evidence },
    pool,
    outcomes,
    matches,
    replay: { reproduced: replay.reproduced, cutoffIso: replay.cutoffIso, notes: replay.notes },
  };
}

export function createAtlasServer(db: DatabaseSync, config: AtlasConfig): Server {
  const indexHtml = readFileSync(resolve(WEB_DIR, "index.html"), "utf-8");
  const limiter = new RateLimiter();
  return createServer((req: IncomingMessage, res: ServerResponse) => {
    try {
      const retryAfter = limiter.check(req.socket.remoteAddress ?? "unknown");
      if (retryAfter !== null) {
        json(res, 429, { error: "rate limit exceeded" }, { "Retry-After": String(retryAfter) });
        return;
      }
      const url = new URL(req.url ?? "/", "http://localhost");
      if (req.method !== "GET") { json(res, 405, { error: "method not allowed — this API is read-only" }); return; }
      if (url.pathname === "/" || url.pathname === "/index.html") {
        res.writeHead(200, { ...SECURITY_HEADERS, "Content-Type": "text/html; charset=utf-8", "Content-Length": Buffer.byteLength(indexHtml) });
        res.end(indexHtml);
        return;
      }
      if (url.pathname === "/api/overview") { json(res, 200, overview(db, config)); return; }
      if (url.pathname === "/api/status") {
        json(res, 200, { stats: dbStats(db), byTimeframe: dbStatsByTimeframe(db), engineVersion: config.engineVersion, evaluationVersion: config.evaluationVersion, network: config.network });
        return;
      }
      const signalMatch = url.pathname.match(/^\/api\/signals\/(\d+)(\/report)?$/);
      if (signalMatch) {
        const id = Number(signalMatch[1]);
        if (signalMatch[2] === "/report") {
          // W1: every `report --llm` appends a row, including deterministic
          // fallbacks — and the latest-by-id row would shadow a validated
          // live LLM report. Serve the latest LLM (non-fallback) report when
          // one exists; fall back to the latest deterministic row only when
          // no LLM report exists for the signal.
          type ReportRow = { model: string; prompt_version: string; generated_at: string; report_json: string };
          const latestLlm = db.prepare("SELECT * FROM reports WHERE signal_id = ? AND model != ? ORDER BY id DESC LIMIT 1").get(id, LLM_MODEL_FALLBACK) as unknown as ReportRow | undefined;
          const latest = latestLlm ?? (db.prepare("SELECT * FROM reports WHERE signal_id = ? ORDER BY id DESC LIMIT 1").get(id) as unknown as ReportRow | undefined);
          if (latest) {
            const parsed = JSON.parse(latest.report_json) as { markdown?: string };
            const isFallback = latest.model === LLM_MODEL_FALLBACK;
            json(res, 200, { signalId: id, model: latest.model, promptVersion: latest.prompt_version, generatedAt: latest.generated_at, markdown: parsed.markdown ?? null, stored: true, source: isFallback ? "deterministic-fallback" : "llm" });
          } else {
            const signal = getSignalById(db, id);
            if (!signal) { json(res, 404, { error: `signal not found: ${id}` }); return; }
            json(res, 200, { signalId: id, model: "deterministic-markdown/1.0", promptVersion: "field-report/1.0", generatedAt: null, markdown: buildFieldReport(db, id, config), stored: false, source: "deterministic-fallback" });
          }
          return;
        }
        const detail = signalDetail(db, config, id);
        if (!detail) { json(res, 404, { error: `signal not found: ${id}` }); return; }
        json(res, 200, detail);
        return;
      }
      json(res, 404, { error: "not found" });
    } catch (e) {
      console.error("atlas web error:", (e as Error).message);
      json(res, 500, { error: "internal error" });
    }
  });
}

/** Start the server; resolves with the listening server once bound. */
export function serveAtlas(db: DatabaseSync, config: AtlasConfig, host: string, port: number): Promise<Server> {
  return new Promise((resolvePromise, reject) => {
    const server = createAtlasServer(db, config);
    server.once("error", reject);
    server.listen(port, host, () => resolvePromise(server));
  });
}
