#!/usr/bin/env node
import { writeFileSync, mkdirSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { loadConfig, type AtlasConfig } from "./config.js";
import {
  openDb, upsertPool, getPoolByAddress, getPoolById, insertCandles, getCandles,
  insertSnapshot, insertSignal, getSignalById, listSignals, upsertOutcome, getOutcomes,
  dbStats, utcNow, type CandleRow, type SnapshotRow,
} from "./db.js";
import { GeckoTerminalClient, splitPoolName } from "./gecko.js";
import { detectSignals, matchPatterns, evaluateOutcome, patternStats } from "./engine.js";
import { buildCandidates } from "./matches.js";
import { replaySignal } from "./replay.js";
import { buildFieldReport } from "./report.js";
import { generateFieldReport, resolveLlmProvider } from "./llm.js";
import { serveAtlas } from "./web.js";
import type { DatabaseSync } from "node:sqlite";

const VERSION = "market-atlas 1.1.0 (full MVP: phases 1-4 + 5 + 6 + 7)";

interface Flags { json: boolean; out?: string; limit?: number; pages?: number; replay: boolean; llm: boolean; port?: number; host?: string; }

function parseFlags(args: string[]): { positional: string[]; flags: Flags } {
  const positional: string[] = [];
  const flags: Flags = { json: false, replay: false, llm: false };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--json") flags.json = true;
    else if (a === "--replay") flags.replay = true;
    else if (a === "--llm") flags.llm = true;
    else if (a === "--out" && args[i + 1]) flags.out = args[++i];
    else if (a === "--limit" && args[i + 1]) flags.limit = Number(args[++i]);
    else if (a === "--pages" && args[i + 1]) flags.pages = Number(args[++i]);
    else if (a === "--port" && args[i + 1]) flags.port = Number(args[++i]);
    else if (a === "--host" && args[i + 1]) flags.host = args[++i];
    else if (a.startsWith("--")) throw new Error(`unknown flag: ${a}`);
    else positional.push(a);
  }
  return { positional, flags };
}

function emit(flags: Flags, obj: unknown, human: string): void {
  if (flags.json) {
    console.log(JSON.stringify(obj, null, 2));
  } else {
    console.log(human);
  }
}

function fail(msg: string): never {
  console.error(`atlas: error: ${msg}`);
  process.exit(1);
}

/** The DB path actually opened (ATLAS_DB env overrides config). */
function dbPathLabel(config: AtlasConfig): string {
  return resolve(process.cwd(), process.env.ATLAS_DB ?? config.dbPath);
}

function dateStr(ts: number): string {
  return new Date(ts * 1000).toISOString().slice(0, 10);
}

async function ingestPool(db: DatabaseSync, config: AtlasConfig, client: GeckoTerminalClient, address: string): Promise<{ poolId: number; candlesNew: number; candlesTotal: number; liquidityUsd: number | null }> {
  const detail = await client.poolDetail(address);
  const { base, quote } = splitPoolName(detail.name);
  const pool = upsertPool(db, {
    network: config.network, pool_address: detail.poolAddress,
    base_token_address: detail.baseTokenAddress, quote_token_address: detail.quoteTokenAddress,
    base_token_symbol: detail.baseTokenSymbol ?? base, quote_token_symbol: detail.quoteTokenSymbol ?? quote,
    dex: detail.dex, pool_created_at: detail.poolCreatedAt,
  });
  const nowTs = Math.floor(Date.now() / 1000);
  if (detail.reserveUsd !== null || detail.volume24hUsd !== null || detail.priceUsd !== null) {
    insertSnapshot(db, { pool_id: pool.id, timestamp: nowTs, liquidity_usd: detail.reserveUsd, volume_24h: detail.volume24hUsd, price_usd: detail.priceUsd, source: "geckoterminal/pool", ingested_at: utcNow() });
  }
  const ohlcv = await client.dailyOhlcv(address, 1000);
  const rows: Omit<CandleRow, "id">[] = ohlcv.map((c) => ({
    pool_id: pool.id, timeframe: "day", timestamp: c.timestamp, open: c.open, high: c.high,
    low: c.low, close: c.close, volume: c.volume, source: "geckoterminal/ohlcv/day", ingested_at: utcNow(),
  }));
  const candlesNew = insertCandles(db, rows);
  const candlesTotal = getCandles(db, pool.id, "day").length;
  return { poolId: pool.id, candlesNew, candlesTotal, liquidityUsd: detail.reserveUsd };
}

/** Build match candidates from stored signals — shared with the web API (see src/matches.ts). */
function buildCandidatesForCompare(db: DatabaseSync, config: AtlasConfig, excludeSignalId: number, excludePoolId: number, excludeDetectedAt: number) {
  return buildCandidates(db, config, excludeSignalId, excludePoolId, excludeDetectedAt);
}

async function main(): Promise<void> {
  const [, , cmd, ...rest] = process.argv;
  const config = loadConfig();
  const { positional, flags } = parseFlags(rest);

  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") {
    console.log(`${VERSION}\n\nUsage: atlas <command> [args] [--json] [--out <file>] [--limit N] [--pages N] [--llm] [--port N] [--host H]\n\n` +
      `  init                    Initialize database and migrations\n` +
      `  scan                    Discover trending + new pools and ingest candidates\n` +
      `  ingest <pool-address>   Fetch historical daily data for one pool\n` +
      `  excavate <pool-address> Analyze a pool and detect historical signals\n` +
      `  compare <signal-id>     Show historical pattern matches for a signal\n` +
      `  evaluate                Evaluate pending 7-day and 14-day outcomes\n` +
      `  replay <signal-id>      Reconstruct a signal using point-in-time data only\n` +
      `  report <signal-id> [--llm]  Generate a Field Report (deterministic Markdown, or LLM-narrated with --llm)\n` +
      `  serve [--port N] [--host H]  Start the read-only web dashboard (default http://127.0.0.1:3000)\n` +
      `  status                  Show ingestion and database health\n` +
      `  export <signal-id>      Export evidence as JSON or Markdown (--out to write a file)\n` +
      `  version                 Print version\n` +
      `\nLLM report: set LLM_API_KEY (and optionally LLM_BASE_URL, LLM_MODEL) to enable --llm. Without a key, --llm falls back to the deterministic report and says so.\n`);
    return;
  }
  if (cmd === "version") { console.log(VERSION); return; }

  const db = openDb(config);
  const client = new GeckoTerminalClient(config, db);

  switch (cmd) {
    case "init": {
      const stats = dbStats(db);
      emit(flags, { ok: true, schemaVersion: 1, db: dbPathLabel(config), stats }, `Database initialized at ${dbPathLabel(config)} (schema v1).\nTables: ${Object.entries(stats).map(([k, v]) => `${k}=${v}`).join(", ")}`);
      break;
    }
    case "scan": {
      const pages = flags.pages ?? config.scanPages;
      const limit = flags.limit ?? 5;
      const seen = new Map<string, { address: string; reserveUsd: number | null; createdAt: string | null }>();
      for (let p = 1; p <= pages; p++) {
        for (const pool of await client.trendingPools(p)) seen.set(pool.poolAddress, { address: pool.poolAddress, reserveUsd: pool.reserveUsd, createdAt: pool.poolCreatedAt });
        for (const pool of await client.newPools(p)) seen.set(pool.poolAddress, { address: pool.poolAddress, reserveUsd: pool.reserveUsd, createdAt: pool.poolCreatedAt });
      }
      const now = Date.now();
      let discovered = seen.size;
      let filtered = 0;
      const candidates: string[] = [];
      for (const c of seen.values()) {
        if (c.reserveUsd !== null && c.reserveUsd < config.minLiquidityUsd) { filtered++; continue; }
        if (config.maxLiquidityUsd !== null && c.reserveUsd !== null && c.reserveUsd > config.maxLiquidityUsd) { filtered++; continue; }
        if (c.reserveUsd === null) { filtered++; continue; } // cannot verify minimum liquidity: excluded, not assumed
        if (config.minAgeDays > 0 && c.createdAt) {
          const ageDays = (now - new Date(c.createdAt).getTime()) / 86400000;
          if (ageDays < config.minAgeDays) { filtered++; continue; }
        }
        candidates.push(c.address);
      }
      const ingested: { address: string; candlesNew: number; candlesTotal: number }[] = [];
      for (const address of candidates.slice(0, limit)) {
        try {
          const r = await ingestPool(db, config, client, address);
          ingested.push({ address, candlesNew: r.candlesNew, candlesTotal: r.candlesTotal });
        } catch (e) { console.error(`scan: ingest failed for ${address}: ${(e as Error).message}`); }
      }
      emit(flags, { discovered, filtered, candidates: candidates.length, ingested },
        `Scan complete: ${discovered} pools discovered, ${filtered} filtered out (liquidity/age unverifiable or below minimum), ${candidates.length} candidates, ${ingested.length} ingested (limit ${limit}).\n` +
        ingested.map((i) => `  ${i.address}: +${i.candlesNew} new candles, ${i.candlesTotal} total`).join("\n"));
      break;
    }
    case "ingest": {
      const address = positional[0];
      if (!address) fail("ingest requires a pool address");
      const r = await ingestPool(db, config, client, address);
      emit(flags, { poolAddress: address, ...r },
        `Ingested ${address}: +${r.candlesNew} new daily candles (${r.candlesTotal} total), current liquidity $${r.liquidityUsd ?? "n/a"}.`);
      break;
    }
    case "excavate": {
      const address = positional[0];
      if (!address) fail("excavate requires a pool address");
      const pool = getPoolByAddress(db, config.network, address);
      if (!pool) fail(`pool not in database: ${address} — run 'atlas ingest ${address}' first`);
      const candles = getCandles(db, pool.id, "day");
      const snaps = db.prepare("SELECT * FROM snapshots WHERE pool_id = ? ORDER BY timestamp ASC").all(pool.id) as unknown as SnapshotRow[];
      if (candles.length < config.minCandles) {
        emit(flags, { poolAddress: address, candles: candles.length, minCandles: config.minCandles, signals: [] },
          `Pool ${address} has only ${candles.length} daily candles (minimum ${config.minCandles}). No signals evaluated — insufficient history, not a negative finding.`);
        break;
      }
      const detected = detectSignals(address, candles, snaps, config);
      const ids: number[] = [];
      for (const d of detected) {
        ids.push(insertSignal(db, {
          pool_id: pool.id, signal_type: "UNUSUAL_TURNOVER", detected_at: d.detectedAt,
          baseline_value: d.baselineValue, observed_value: d.observedValue, price_change_pct: d.priceChangePct,
          evidence_json: JSON.stringify(d.evidence), engine_version: config.engineVersion, created_at: utcNow(),
        }));
      }
      const human = detected.length === 0
        ? `No UNUSUAL_TURNOVER signals in ${address} (${candles.length} candles). Volume never reached ${config.volumeAccelMultiplier}x its 14-day baseline with |price change| < ${config.priceChangeCapPct}%.`
        : detected.map((d, i) => `Signal #${ids[i]} · ${dateStr(d.detectedAt)} · volume $${(d.observedValue ?? 0).toFixed(2)} vs baseline $${(d.baselineValue ?? 0).toFixed(2)} (${((d.observedValue ?? 0) / (d.baselineValue ?? 1)).toFixed(2)}x) · price change ${d.priceChangePct?.toFixed(2)}%`).join("\n");
      emit(flags, { poolAddress: address, candles: candles.length, signals: detected.map((d, i) => ({ id: ids[i], detectedAt: d.detectedAt, date: dateStr(d.detectedAt), volumeAccel: d.evidence.feature.volumeAccel, vlr: d.evidence.feature.vlr })) },
        `${detected.length} signal(s) in ${address}:\n${human}`);
      break;
    }
    case "compare": {
      const id = Number(positional[0]);
      if (!Number.isInteger(id)) fail("compare requires a signal id");
      const signal = getSignalById(db, id);
      if (!signal) fail(`signal not found: ${positional[0]}`);
      const pool = getPoolById(db, signal.pool_id);
      const evidence = JSON.parse(signal.evidence_json) as unknown as { feature: import("./features.js").DayFeatures };
      const candidates = buildCandidatesForCompare(db, config, id, signal.pool_id, signal.detected_at);
      const matches = matchPatterns(evidence.feature, candidates);
      const human = matches.length === 0
        ? `No comparable historical events found for signal #${id}.`
        : matches.map((m) => `${m.eventDate} · ${m.poolAddress} · similarity ${m.similarity.toFixed(3)} · 7d: ${m.outcome7d ?? "unevaluated"} · 14d: ${m.outcome14d ?? "unevaluated"}\n    ${m.explanation}`).join("\n");
      emit(flags, { signalId: id, matches }, `Historical matches for signal #${id} (${dateStr(signal.detected_at)}, pool ${pool?.pool_address}):\n${human}`);
      break;
    }
    case "evaluate": {
      const signals = listSignals(db, 500);
      const now = Math.floor(Date.now() / 1000);
      const results: { signalId: number; windowDays: number; label: string }[] = [];
      for (const s of signals) {
        for (const w of config.evaluationWindowsDays) {
          if (now < s.detected_at + w * 86400) continue; // window not yet elapsed
          const existing = getOutcomes(db, s.id).find((o) => o.evaluation_window_days === w);
          if (existing) continue;
          const candles = db.prepare("SELECT * FROM candles WHERE pool_id = ? AND timeframe = 'day' AND timestamp > ? AND timestamp <= ? ORDER BY timestamp ASC")
            .all(s.pool_id, s.detected_at, s.detected_at + w * 86400) as unknown as CandleRow[];
          const snaps = db.prepare("SELECT * FROM snapshots WHERE pool_id = ? AND timestamp > ? AND timestamp <= ? ORDER BY timestamp ASC")
            .all(s.pool_id, s.detected_at, s.detected_at + w * 86400) as unknown as SnapshotRow[];
          const ev = JSON.parse(s.evidence_json) as unknown as { feature: { volume: number } };
          const out = evaluateOutcome(s.detected_at, ev.feature.volume, candles, snaps, w, config);
          upsertOutcome(db, { signal_id: s.id, evaluation_window_days: w, evaluated_at: utcNow(), outcome_label: out.label, observed_metrics_json: JSON.stringify(out.metrics), evaluation_version: config.evaluationVersion });
          results.push({ signalId: s.id, windowDays: w, label: out.label });
        }
      }
      const stats = patternStats(results.map((r) => r.label as "SURVIVED" | "DEAD_END" | "INCONCLUSIVE"));
      emit(flags, { evaluated: results, stats },
        results.length === 0
          ? "Nothing to evaluate: no signal has a fully elapsed 7-day or 14-day window without an outcome yet."
          : `Evaluated ${results.length} outcome window(s):\n` + results.map((r) => `  signal #${r.signalId} · ${r.windowDays}d → ${r.label}`).join("\n") +
            `\nSurvival (this run, conclusive only): ${stats.survivalRate === null ? "n/a" : `${(stats.survivalRate * 100).toFixed(1)}% (n=${stats.conclusive})`}`);
      break;
    }
    case "replay": {
      const id = Number(positional[0]);
      if (!Number.isInteger(id)) fail("replay requires a signal id");
      const r = replaySignal(db, id, config);
      const human = `Replay of signal #${r.signalId} (${r.signalType}) — pool ${r.poolAddress}, event ${r.detectedAtIso}\n` +
        `Cutoff (point-in-time): ${r.cutoffIso} — no data after this timestamp was used.\n` +
        `Reproduced from cutoff data: ${r.reproduced ? "YES" : "NO"}\n` +
        (r.featureAtDetection
          ? `Features at detection: volume $${r.featureAtDetection.volume.toFixed(2)}, baseline $${r.featureAtDetection.volumeBaseline?.toFixed(2) ?? "n/a"}, acceleration ${r.featureAtDetection.volumeAccel?.toFixed(2) ?? "n/a"}x, price change ${r.featureAtDetection.priceChangePct?.toFixed(2) ?? "n/a"}%, VLR ${r.featureAtDetection.vlr?.toFixed(4) ?? "null (no snapshot)"}, completeness ${(r.featureAtDetection.completeness * 100).toFixed(0)}%\n`
          : "No feature row at detection time.\n") +
        `Thresholds: volumeAccel >= ${r.thresholds.volumeAccelMultiplier}x, |price change| < ${r.thresholds.priceChangeCapPct}%, completeness >= ${r.thresholds.minCompleteness}\n` +
        `Matches available at detection time: ${r.matchesAtDetectionTime.length}\n` +
        r.matchesAtDetectionTime.map((m) => `  ${m.eventDate} · ${m.poolAddress} · sim ${m.similarity.toFixed(3)} · 7d ${m.outcome7d ?? "not yet known"} · 14d ${m.outcome14d ?? "not yet known"}`).join("\n") +
        `\nOutcomes: ${r.outcomes.map((o) => `${o.windowDays}d=${o.label}`).join(", ") || "none yet"}\n` +
        `Engine: ${r.engineVersion}\n` +
        (r.notes.length ? `Notes:\n${r.notes.map((n) => `  - ${n}`).join("\n")}` : "");
      emit(flags, r, human);
      break;
    }
    case "report": {
      const id = Number(positional[0]);
      if (!Number.isInteger(id)) fail("report requires a signal id");
      if (flags.llm) {
        const provider = resolveLlmProvider(process.env);
        const gen = await generateFieldReport(db, id, config, provider);
        if (flags.out) {
          mkdirSync(dirname(resolve(flags.out)), { recursive: true });
          writeFileSync(resolve(flags.out), gen.markdown);
          emit(flags, { signalId: id, source: gen.source, model: gen.model, promptVersion: gen.promptVersion, out: flags.out },
            `Field Report for signal #${id} (${gen.source}, model ${gen.model}) written to ${flags.out}`);
        } else if (flags.json) {
          emit(flags, { signalId: id, source: gen.source, model: gen.model, promptVersion: gen.promptVersion, validationIssues: gen.validationIssues, fallbackReason: gen.fallbackReason, markdown: gen.markdown }, "");
        } else {
          console.log(gen.markdown);
        }
        break;
      }
      const md = buildFieldReport(db, id, config);
      if (flags.out) {
        mkdirSync(dirname(resolve(flags.out)), { recursive: true });
        writeFileSync(resolve(flags.out), md);
        emit(flags, { signalId: id, out: flags.out }, `Field Report for signal #${id} written to ${flags.out}`);
      } else {
        console.log(md);
      }
      // Persist a record of the generated report (deterministic model, no LLM).
      const signal = getSignalById(db, id);
      if (signal) {
        db.prepare("INSERT INTO reports (signal_id, generated_at, model, prompt_version, report_json) VALUES (?, ?, ?, ?, ?)")
          .run(id, utcNow(), "deterministic-markdown/1.0", "field-report/1.0", JSON.stringify({ markdown: md }));
      }
      break;
    }
    case "serve": {
      const host = flags.host ?? "127.0.0.1";
      const port = flags.port ?? 3000;
      if (!Number.isInteger(port) || port < 1 || port > 65535) fail(`invalid --port: ${flags.port}`);
      const server = await serveAtlas(db, config, host, port);
      console.log(`Market Atlas web dashboard at http://${host}:${port}/ (read-only, Ctrl+C to stop)`);
      await new Promise<void>((resolvePromise) => {
        const shutdown = () => { server.close(() => resolvePromise()); };
        process.once("SIGINT", shutdown);
        process.once("SIGTERM", shutdown);
      });
      break;
    }
    case "status": {
      const stats = dbStats(db);
      const latest = listSignals(db, 5);
      emit(flags, { db: dbPathLabel(config), stats, latestSignals: latest.map((s) => ({ id: s.id, type: s.signal_type, detectedAt: s.detected_at })) },
        `Market Atlas status — DB: ${dbPathLabel(config)}\n` +
        Object.entries(stats).map(([k, v]) => `  ${k}: ${v}`).join("\n") +
        `\nLatest signals:\n${latest.length ? latest.map((s) => `  #${s.id} ${s.signal_type} ${dateStr(s.detected_at)}`).join("\n") : "  (none)"}`);
      break;
    }
    case "export": {
      const id = Number(positional[0]);
      if (!Number.isInteger(id)) fail("export requires a signal id");
      const signal = getSignalById(db, id);
      if (!signal) fail(`signal not found: ${positional[0]}`);
      const pool = getPoolById(db, signal.pool_id);
      const replay = replaySignal(db, id, config);
      const payload = { signal: { ...signal, evidence: JSON.parse(signal.evidence_json) }, pool, outcomes: getOutcomes(db, id), replay, exportedAt: utcNow(), engineVersion: config.engineVersion };
      const md = buildFieldReport(db, id, config);
      const isMd = flags.out?.endsWith(".md");
      const content = flags.json || !isMd ? JSON.stringify(payload, null, 2) : md;
      if (flags.out) {
        mkdirSync(dirname(resolve(flags.out)), { recursive: true });
        writeFileSync(resolve(flags.out), content);
        emit(flags, { signalId: id, out: flags.out }, `Exported signal #${id} to ${flags.out}`);
      } else {
        console.log(content);
      }
      break;
    }
    default:
      fail(`unknown command: ${cmd} (run 'atlas help')`);
  }
}

main().catch((e) => fail((e as Error).message));
