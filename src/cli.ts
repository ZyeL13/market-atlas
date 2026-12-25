#!/usr/bin/env node
import { writeFileSync, mkdirSync, existsSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { loadConfig, timeframeParams, type AtlasConfig } from "./config.js";
import { parseTimeframe, windowLabel, type Timeframe } from "./timeframe.js";
import {
  openDb, upsertPool, getPoolByAddress, getPoolById, insertCandles, getCandles,
  insertSnapshot, insertSignal, getSignalById, listSignals, upsertOutcome, getOutcomes,
  dbStats, dbStatsByTimeframe, SCHEMA_VERSION, utcNow, parseEvidence, recordExcavation,
  retractStaleSignals, type CandleRow, type SnapshotRow,
} from "./db.js";
import { GeckoTerminalClient, splitPoolName } from "./gecko.js";
import { detectSignals, isFinalObserved, matchPatterns, evaluateOutcome, formatOutcomeLabel, patternStats } from "./engine.js";
import { buildCandidates } from "./matches.js";
import { replaySignal } from "./replay.js";
import { buildFieldReport } from "./report.js";
import { generateFieldReport, resolveLlmProvider } from "./llm.js";
import { evaluatePendingOutcomesDetailed, isStoredOutcomeStale } from "./evaluate.js";
import { isFinalPeriod } from "./timeframe.js";
import { serveAtlas } from "./web.js";
import { populationStats, formatPopulationStats, honestyReport, formatHonestyReport, prospectiveCandidateStats, formatProspectiveStats, enrollProspectiveEpisodes, SELECTION_BIAS_NOTE } from "./stats.js";
import { backupDatabase } from "./backup.js";
import type { DatabaseSync } from "node:sqlite";

const VERSION = "market-atlas 1.9.0 (matched-vs-ordinary demoted non-headline sensitivity, prospective enrollment registry; headline vs price-moved spikes; spike-detector acknowledgement; engine 1.7.0, eval 2.0.0, schema v7)";

interface Flags { json: boolean; out?: string; limit?: number; pages?: number; replay: boolean; llm: boolean; port?: number; host?: string; timeframe?: Timeframe; force: boolean; allowRemote: boolean; all: boolean; retrospective: boolean; }

function parseFlags(args: string[]): { positional: string[]; flags: Flags } {
  const positional: string[] = [];
  const flags: Flags = { json: false, replay: false, llm: false, force: false, allowRemote: false, all: false, retrospective: false };
  const intFlag = (name: string, v: string | undefined, lo: number, hi: number): number => {
    if (v === undefined) throw new Error(`${name} requires a value`);
    const n = Number(v);
    if (!Number.isInteger(n) || n < lo || n > hi) throw new Error(`${name} must be an integer in [${lo}, ${hi}], got ${JSON.stringify(v)}`);
    return n;
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--json") flags.json = true;
    else if (a === "--replay") flags.replay = true;
    else if (a === "--llm") flags.llm = true;
    else if (a === "--force") flags.force = true;
    else if (a === "--allow-remote") flags.allowRemote = true;
    else if (a === "--all") flags.all = true;
    else if (a === "--retrospective") flags.retrospective = true;
    else if (a === "--out") { if (!args[i + 1]) throw new Error("--out requires a file path"); flags.out = args[++i]; }
    else if (a === "--limit") flags.limit = intFlag("--limit", args[++i], 1, 1000);
    else if (a === "--pages") flags.pages = intFlag("--pages", args[++i], 1, 20);
    else if (a === "--port") flags.port = intFlag("--port", args[++i], 1, 65535);
    else if (a === "--host") { if (!args[i + 1]) throw new Error("--host requires a value"); flags.host = args[++i]; }
    else if (a === "--timeframe") {
      if (!args[i + 1]) throw new Error("--timeframe requires a value: day or hour");
      flags.timeframe = parseTimeframe(args[++i], "--timeframe value");
    }
    else if (a.startsWith("--timeframe=")) flags.timeframe = parseTimeframe(a.slice("--timeframe=".length), "--timeframe value");
    else if (a.startsWith("--")) throw new Error(`unknown flag: ${a}`);
    else positional.push(a);
  }
  return { positional, flags };
}

function writeOut(flags: Flags, content: string): void {
  const path = resolve(flags.out as string);
  if (existsSync(path) && !flags.force) fail(`--out file already exists (refusing to overwrite; pass --force): ${path}`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, { flag: flags.force ? "w" : "wx" });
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

function dateStr(ts: number, timeframe: Timeframe = "day"): string {
  const iso = new Date(ts * 1000).toISOString();
  return timeframe === "day" ? iso.slice(0, 10) : iso.slice(0, 16).replace("T", " ") + " UTC";
}

async function ingestPool(db: DatabaseSync, config: AtlasConfig, client: GeckoTerminalClient, address: string, timeframe: Timeframe = "day"): Promise<{ poolId: number; candlesNew: number; candlesTotal: number; liquidityUsd: number | null }> {
  // Provenance: record fetch-START before each API call and stamp the
  // snapshot/candles with it. A fetch that crosses a period boundary must
  // not launder its partial in-progress candle into final-observed
  // evidence by stamping the post-fetch clock.
  const detailFetchStart = new Date();
  const detail = await client.poolDetail(address);
  const { base, quote } = splitPoolName(detail.name);
  const pool = upsertPool(db, {
    network: config.network, pool_address: detail.poolAddress,
    base_token_address: detail.baseTokenAddress, quote_token_address: detail.quoteTokenAddress,
    base_token_symbol: detail.baseTokenSymbol ?? base, quote_token_symbol: detail.quoteTokenSymbol ?? quote,
    dex: detail.dex, pool_created_at: detail.poolCreatedAt,
  });
  if (detail.reserveUsd !== null || detail.volume24hUsd !== null || detail.priceUsd !== null) {
    insertSnapshot(db, { pool_id: pool.id, timestamp: Math.floor(detailFetchStart.getTime() / 1000), liquidity_usd: detail.reserveUsd, volume_24h: detail.volume24hUsd, price_usd: detail.priceUsd, source: "geckoterminal/pool", ingested_at: detailFetchStart.toISOString() });
  }
  const ohlcvFetchStart = new Date();
  const ohlcv = timeframe === "hour" ? await client.hourlyOhlcv(address, 1000) : await client.dailyOhlcv(address, 1000);
  const rows: Omit<CandleRow, "id">[] = ohlcv.map((c) => ({
    pool_id: pool.id, timeframe, timestamp: c.timestamp, open: c.open, high: c.high,
    low: c.low, close: c.close, volume: c.volume, source: `geckoterminal/ohlcv/${timeframe}`, ingested_at: ohlcvFetchStart.toISOString(),
  }));
  const candlesNew = insertCandles(db, rows);
  const candlesTotal = getCandles(db, pool.id, timeframe).length;
  return { poolId: pool.id, candlesNew, candlesTotal, liquidityUsd: detail.reserveUsd };
}

/** Build match candidates from stored signals — shared with the web API (see src/matches.ts). */
function buildCandidatesForCompare(db: DatabaseSync, config: AtlasConfig, excludeSignalId: number, excludePoolId: number, excludeDetectedAt: number, retrospective = false) {
  return buildCandidates(db, config, excludeSignalId, excludePoolId, excludeDetectedAt, undefined, Math.floor(Date.now() / 1000), { retrospective });
}


function excavatePool(db: ReturnType<typeof openDb>, config: ReturnType<typeof loadConfig>, pool: { id: number; pool_address: string }, tf: Timeframe) {
  const params = timeframeParams(config, tf);
  const candles = getCandles(db, pool.id, tf);
  const snaps = db.prepare("SELECT * FROM snapshots WHERE pool_id = ? ORDER BY timestamp ASC").all(pool.id) as unknown as SnapshotRow[];
  const nowTs = Math.floor(Date.now() / 1000);
  const finalCandles = candles.filter((c) => isFinalObserved(c, tf, nowTs));
  if (finalCandles.length < params.minCandles) {
    // Insufficient history is still an excavation verdict: current
    // detection fires nothing here, so any stored signal for this
    // pool/timeframe is stale and must be retracted (with its outcomes),
    // not left for stats/report to keep counting.
    const retracted = retractStaleSignals(db, pool.id, tf, new Set());
    recordExcavation(db, pool.id, tf, finalCandles.length, 0, finalCandles);
    return { candles: candles.length, finalCandles: finalCandles.length, minCandles: params.minCandles, detected: [] as ReturnType<typeof detectSignals>, ids: [] as number[], retracted, insufficient: true };
  }
  const detected = detectSignals(pool.pool_address, candles, snaps, config, tf, nowTs);
  const retracted = retractStaleSignals(db, pool.id, tf, new Set(detected.map((d) => d.detectedAt)));
  recordExcavation(db, pool.id, tf, finalCandles.length, detected.length, finalCandles);
  const ids = detected.map((d) => insertSignal(db, {
    pool_id: pool.id, signal_type: "UNUSUAL_TURNOVER", timeframe: tf, detected_at: d.detectedAt,
    baseline_value: d.baselineValue, observed_value: d.observedValue, price_change_pct: d.priceChangePct,
    evidence_json: JSON.stringify(d.evidence), engine_version: config.engineVersion, created_at: utcNow(),
  }));
  return { candles: candles.length, finalCandles: finalCandles.length, minCandles: params.minCandles, detected, ids, retracted, insufficient: false };
}

async function main(): Promise<void> {
  const [, , cmd, ...rest] = process.argv;
  const config = loadConfig();
  const { positional, flags } = parseFlags(rest);

  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") {
    console.log(`${VERSION}\n\nUsage: atlas <command> [args] [--json] [--out <file>] [--limit N] [--pages N] [--llm] [--port N] [--host H] [--timeframe day|hour]\n\n` +
      `  init                    Initialize database and migrations\n` +
      `  scan [--timeframe day|hour]  Discover trending + new pools and ingest candidates\n` +
      `  ingest <pool-address> [--timeframe day|hour]  Fetch historical OHLCV for one pool (default daily)\n` +
      `  excavate <pool-address>|--all [--timeframe day|hour]  Analyze a pool and detect historical signals\n` +
      `  compare <signal-id> [--retrospective]  Historical pattern matches (point-in-time by default: candidates detected before the target; --retrospective also includes later events, labelled)\n` +
      `  evaluate [--timeframe day|hour]  Evaluate pending outcomes (default: BOTH timeframes)\n` +
      `  replay <signal-id>      Reconstruct a signal using point-in-time data only\n` +
      `  report <signal-id> [--llm]  Generate a Field Report (deterministic Markdown, or LLM-narrated with --llm)\n` +
      `  serve [--port N] [--host H]  Start the read-only web dashboard (default http://127.0.0.1:3000)\n` +
      `  status [--timeframe day|hour]  Show ingestion and database health (per-timeframe breakdown + headline control-group survival)\n` +
      `  honesty                 One-screen honesty readout: headline lift vs price-moved spikes, matched controls + balance, holdout, prospective candidate, selection bias, limits\n` +
      `  prospective             Prospective candidate registry (frozen 2026-12-24; enrolls genuinely prospective episodes, then counts-only readout below bar)\n` +
      `  backup [dest-dir]       Consistent SQLite backup (VACUUM INTO + integrity check; default <db-dir>/backups)\n` +
      `  repair [--timeframe day|hour]  Re-fetch OHLCV for pools with frozen partial candles, re-excavate + re-evaluate\n` +
      `  export <signal-id>      Export evidence as JSON or Markdown (--out to write a file)\n` +
      `  version [--version|-v]  Print version\n` +
      `\nLLM report: set LLM_API_KEY (and optionally LLM_BASE_URL, LLM_MODEL) to enable --llm. Without a key, --llm falls back to the deterministic report and says so.\n`);
    return;
  }
  if (cmd === "version" || cmd === "--version" || cmd === "-v") { console.log(VERSION); return; }

  const COMMANDS: Record<string, number> = {
    init: 0, scan: 0, ingest: 1, excavate: 1, compare: 1, evaluate: 0, replay: 1,
    report: 1, serve: 0, status: 0, honesty: 0, prospective: 0, backup: 1, repair: 0, export: 1,
  };
  if (!(cmd in COMMANDS)) fail(`unknown command: ${cmd} (run 'atlas help')`);
  if (positional.length > COMMANDS[cmd]) fail(`${cmd} takes at most ${COMMANDS[cmd]} argument(s), got: ${positional.join(" ")}`);
  const READ_ONLY = new Set(["compare", "replay", "status", "honesty", "serve", "export"]); // prospective enrolls (write) then reads registry
  const db = openDb(config, { readOnly: READ_ONLY.has(cmd) });
  const client = new GeckoTerminalClient(config, db);

  switch (cmd) {
    case "init": {
      const stats = dbStats(db);
      emit(flags, { ok: true, schemaVersion: SCHEMA_VERSION, db: dbPathLabel(config), stats }, `Database initialized at ${dbPathLabel(config)} (schema v${SCHEMA_VERSION}).\nTables: ${Object.entries(stats).map(([k, v]) => `${k}=${v}`).join(", ")}`);
      break;
    }
    case "scan": {
      const tf = flags.timeframe ?? "day";
      const pages = flags.pages ?? config.scanPages;
      const limit = flags.limit ?? 5;
      const seen = new Map<string, { address: string; reserveUsd: number | null; createdAt: string | null }>();
      let skippedMalformed = 0;
      for (let p = 1; p <= pages; p++) {
        for (const list of [await client.trendingPools(p), await client.newPools(p)]) {
          skippedMalformed += list.skipped;
          for (const pool of list.pools) seen.set(pool.poolAddress, { address: pool.poolAddress, reserveUsd: pool.reserveUsd, createdAt: pool.poolCreatedAt });
        }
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
          const r = await ingestPool(db, config, client, address, tf);
          ingested.push({ address, candlesNew: r.candlesNew, candlesTotal: r.candlesTotal });
        } catch (e) { console.error(`scan: ingest failed for ${address}: ${(e as Error).message}`); }
      }
      enrollProspectiveEpisodes(db, config, Math.floor(Date.now() / 1000));
      emit(flags, { timeframe: tf, discovered, skippedMalformed, filtered, candidates: candidates.length, ingested },
        `Scan complete (${tf}): ${discovered} pools discovered (${skippedMalformed} malformed skipped), ${filtered} filtered out (liquidity/age unverifiable or below minimum), ${candidates.length} candidates, ${ingested.length} ingested (limit ${limit}).\n` +
        ingested.map((i) => `  ${i.address}: +${i.candlesNew} new candles, ${i.candlesTotal} total`).join("\n"));
      break;
    }
    case "ingest": {
      const address = positional[0];
      if (!address) fail("ingest requires a pool address");
      const tf = flags.timeframe ?? "day";
      const r = await ingestPool(db, config, client, address, tf);
      enrollProspectiveEpisodes(db, config, Math.floor(Date.now() / 1000));
      emit(flags, { poolAddress: address, timeframe: tf, ...r },
        `Ingested ${address}: +${r.candlesNew} new ${tf === "day" ? "daily" : "hourly"} candles (${r.candlesTotal} total), current liquidity $${r.liquidityUsd ?? "n/a"}.`);
      break;
    }
    case "excavate": {
      const tf = flags.timeframe ?? "day";
      const params = timeframeParams(config, tf);
      if (flags.all) {
        if (positional[0]) fail("excavate --all takes no pool address");
        const pools = db.prepare("SELECT id, pool_address FROM pools ORDER BY id ASC").all() as unknown as { id: number; pool_address: string }[];
        let signals = 0, insufficient = 0;
        const retractedAll: number[] = [];
        for (const pool of pools) {
          const r = excavatePool(db, config, pool, tf);
          signals += r.detected.length;
          if (r.insufficient) insufficient++;
          retractedAll.push(...r.retracted);
        }
        enrollProspectiveEpisodes(db, config, Math.floor(Date.now() / 1000));
        emit(flags, { timeframe: tf, pools: pools.length, insufficientPools: insufficient, signals, retractedSignalIds: retractedAll },
          `Excavated ${pools.length} pools (${tf}): ${signals} signal(s), ${insufficient} insufficient-history, retracted ${retractedAll.length} stale.`);
        break;
      }
      const address = positional[0];
      if (!address) fail("excavate requires a pool address (or --all)");
      const pool = getPoolByAddress(db, config.network, address);
      if (!pool) fail(`pool not in database: ${address} — run 'atlas ingest ${address}' first`);
      const r = excavatePool(db, config, pool, tf);
      enrollProspectiveEpisodes(db, config, Math.floor(Date.now() / 1000));
      if (r.insufficient) {
        emit(flags, { poolAddress: address, timeframe: tf, candles: r.candles, finalCandles: r.finalCandles, minCandles: params.minCandles, retractedSignalIds: r.retracted, signals: [] },
          `Pool ${address} has only ${r.finalCandles} final ${tf === "day" ? "daily" : "hourly"} candles (minimum ${params.minCandles}). No signals evaluated — insufficient history, not a negative finding.${r.retracted.length ? ` Retracted stale signal(s): ${r.retracted.join(", ")}.` : ""}`);
        break;
      }
      const human = r.detected.length === 0
        ? `No UNUSUAL_TURNOVER signals in ${address} (${r.finalCandles} final ${tf} candles). Volume never reached ${config.volumeAccelMultiplier}x its ${params.baselinePeriods}-${tf} baseline with |price change| < ${config.priceChangeCapPct}%.`
        : r.detected.map((d, i) => `Signal #${r.ids[i]} · ${dateStr(d.detectedAt, tf)} · volume $${(d.observedValue ?? 0).toFixed(2)} vs baseline $${(d.baselineValue ?? 0).toFixed(2)} (${((d.observedValue ?? 0) / (d.baselineValue ?? 1)).toFixed(2)}x) · price change ${d.priceChangePct?.toFixed(2)}%`).join("\n");
      emit(flags, { poolAddress: address, timeframe: tf, candles: r.candles, finalCandles: r.finalCandles, retractedSignalIds: r.retracted, signals: r.detected.map((d, i) => ({ id: r.ids[i], timeframe: tf, detectedAt: d.detectedAt, date: dateStr(d.detectedAt, tf), volumeAccel: d.evidence.feature.volumeAccel, vlr: d.evidence.feature.vlr })) },
        `${r.detected.length} ${tf} signal(s) in ${address} (${r.finalCandles} final candles${r.retracted.length ? `; retracted stale signal(s): ${r.retracted.join(", ")}` : ""}):\n${human}`);
      break;
    }
    case "compare": {
      const id = Number(positional[0]);
      if (!Number.isInteger(id)) fail("compare requires a signal id");
      const signal = getSignalById(db, id);
      if (!signal) fail(`signal not found: ${positional[0]}`);
      if (flags.timeframe && flags.timeframe !== signal.timeframe)
        fail(`signal #${id} is a ${signal.timeframe} signal, not ${flags.timeframe} — compare uses the signal's own timeframe`);
      const pool = getPoolById(db, signal.pool_id);
      const evidence = parseEvidence(signal.evidence_json, id) as unknown as { feature: import("./features.js").DayFeatures };
      const candidates = buildCandidatesForCompare(db, config, id, signal.pool_id, signal.detected_at, flags.retrospective);
      const matches = matchPatterns(evidence.feature, candidates);
      const modeLabel = flags.retrospective
        ? "RETROSPECTIVE (includes events detected AFTER the target — not point-in-time evidence)"
        : "point-in-time (candidates detected before the target only)";
      const human = matches.length === 0
        ? `No comparable historical events found for signal #${id}.`
        : matches.map((m) => `${m.eventDate} · ${m.poolAddress} · similarity ${m.similarity.toFixed(3)} · ${m.outcomes.map((o) => `${windowLabel(signal.timeframe, o.windowPeriods)}: ${formatOutcomeLabel(o.label, o.stale, "unevaluated")}`).join(" · ")}\n    ${m.explanation}`).join("\n");
      emit(flags, { signalId: id, timeframe: signal.timeframe, retrospective: flags.retrospective, matches }, `Historical matches for signal #${id} (${dateStr(signal.detected_at, signal.timeframe)}, ${signal.timeframe}, pool ${pool?.pool_address}) — ${modeLabel}:\n${human}`);
      break;
    }
    case "evaluate": {
      const tfs: Timeframe[] = flags.timeframe ? [flags.timeframe] : ["day", "hour"];
      const now = Math.floor(Date.now() / 1000);
      const allResults: ReturnType<typeof evaluatePendingOutcomesDetailed>["results"] = [];
      const allErrors: { signalId: number; error: string }[] = [];
      for (const tf of tfs) {
        const run = evaluatePendingOutcomesDetailed(db, config, now, tf);
        allResults.push(...run.results);
        allErrors.push(...run.errors);
      }
      enrollProspectiveEpisodes(db, config, now);
      const reevaluated = allResults.filter((r) => r.reevaluated).length;
      const stats = patternStats(allResults.map((r) => r.label));
      emit(flags, { timeframes: tfs, evaluated: allResults, reevaluated, errors: allErrors, stats },
        (allResults.length === 0
          ? `Nothing to evaluate (${tfs.join("+")}): no signal has a fully elapsed evaluation window without a current-version outcome yet.`
          : `Evaluated ${allResults.length} outcome window(s)${reevaluated ? ` (${reevaluated} re-evaluated under ${config.evaluationVersion})` : ""}:\n` + allResults.map((r) => `  signal #${r.signalId} [${r.timeframe}] · ${windowLabel(r.timeframe, r.windowPeriods)} → ${r.label}${r.reevaluated ? " (re-evaluated)" : ""}`).join("\n") +
            `\nSurvival (this run, conclusive only): ${stats.survivalRate === null ? "n/a" : `${(stats.survivalRate * 100).toFixed(1)}% (n=${stats.conclusive})`}\n${SELECTION_BIAS_NOTE}`) +
        (allErrors.length ? `\nSkipped ${allErrors.length} corrupt signal(s): ${allErrors.map((e) => `#${e.signalId} (${e.error})`).join("; ")}` : ""));
      break;
    }
    case "replay": {
      const id = Number(positional[0]);
      if (!Number.isInteger(id)) fail("replay requires a signal id");
      const r = replaySignal(db, id, config);
      const human = `Replay of signal #${r.signalId} (${r.signalType}, ${r.timeframe}) — pool ${r.poolAddress}, event ${r.detectedAtIso}\n` +
        `Cutoff (point-in-time): ${r.cutoffIso} — no data after this timestamp was used.\n` +
        `Reproduced from cutoff data: ${r.reproduced ? "YES" : "NO"}\n` +
        (r.featureAtDetection
          ? `Features at detection: volume $${r.featureAtDetection.volume.toFixed(2)}, baseline $${r.featureAtDetection.volumeBaseline?.toFixed(2) ?? "n/a"}, acceleration ${r.featureAtDetection.volumeAccel?.toFixed(2) ?? "n/a"}x, price change ${r.featureAtDetection.priceChangePct?.toFixed(2) ?? "n/a"}%, VLR ${r.featureAtDetection.vlr?.toFixed(4) ?? "null (no snapshot)"}, completeness ${(r.featureAtDetection.completeness * 100).toFixed(0)}%\n`
          : "No feature row at detection time.\n") +
        `Thresholds: volumeAccel >= ${r.thresholds.volumeAccelMultiplier}x, |price change| < ${r.thresholds.priceChangeCapPct}%, completeness >= ${r.thresholds.minCompleteness}\n` +
        `Matches available at detection time: ${r.matchesAtDetectionTime.length}\n` +
        r.matchesAtDetectionTime.map((m) => `  ${m.eventDate} · ${m.poolAddress} · sim ${m.similarity.toFixed(3)} · ${m.outcomes.map((o) => `${windowLabel(r.timeframe, o.windowPeriods)} ${formatOutcomeLabel(o.label, o.stale, "not yet known")}`).join(" · ")}`).join("\n") +
        `\nOutcomes: ${r.outcomes.map((o) => `${windowLabel(r.timeframe, o.windowPeriods)}=${formatOutcomeLabel(o.label, o.stale, "none")}`).join(", ") || "none yet"}\n` +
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
          writeOut(flags, gen.markdown);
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
        writeOut(flags, md);
        emit(flags, { signalId: id, out: flags.out }, `Field Report for signal #${id} written to ${flags.out}`);
      } else if (flags.json) {
        emit(flags, { signalId: id, source: "deterministic", markdown: md }, "");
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
      const loopback = ["127.0.0.1", "localhost", "::1"].includes(host);
      if (!loopback && !flags.allowRemote) fail(`refusing to bind non-loopback host ${host} without --allow-remote (dashboard has no auth)`);
      if (!loopback) console.error(`atlas: WARNING binding ${host} — dashboard is unauthenticated, anyone who can reach it can read stored data`);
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
      const byTimeframe = dbStatsByTimeframe(db);
      const latest = listSignals(db, 5, flags.timeframe);
      const population = populationStats(db, config, Math.floor(Date.now() / 1000));
      const shownTfs = flags.timeframe ? [flags.timeframe] : (["day", "hour"] as Timeframe[]);
      emit(flags, { db: dbPathLabel(config), stats, byTimeframe, population, selectionBias: SELECTION_BIAS_NOTE, latestSignals: latest.map((s) => ({ id: s.id, type: s.signal_type, timeframe: s.timeframe, detectedAt: s.detected_at })) },
        `Market Atlas status — DB: ${dbPathLabel(config)}\n` +
        Object.entries(stats).map(([k, v]) => `  ${k}: ${v}`).join("\n") +
        `\nBy timeframe:\n  candles: day=${byTimeframe.candles.day}, hour=${byTimeframe.candles.hour}\n  signals: day=${byTimeframe.signals.day}, hour=${byTimeframe.signals.hour}` +
        `\nSurvival (headline vs price-moved spikes; ordinary non-headline; matched lift + balance + pool/time-block CIs):\n` +
        shownTfs.flatMap((tf) => formatPopulationStats(population[tf])).map((l) => `  ${l}`).join("\n") +
        `\n${SELECTION_BIAS_NOTE}` +
        `\nLatest signals${flags.timeframe ? ` (${flags.timeframe})` : ""}:\n${latest.length ? latest.map((s) => `  #${s.id} ${s.signal_type} [${s.timeframe}] ${dateStr(s.detected_at, s.timeframe)}`).join("\n") : "  (none)"}`);
      break;
    }
    case "honesty": {
      const report = honestyReport(db, config, Math.floor(Date.now() / 1000));
      emit(flags, report, formatHonestyReport(report));
      break;
    }
    case "prospective": {
      const nowTs = Math.floor(Date.now() / 1000);
      enrollProspectiveEpisodes(db, config, nowTs);
      const prospective = prospectiveCandidateStats(db, config, nowTs);
      emit(flags, prospective, formatProspectiveStats(prospective).join("\n"));
      break;
    }
    case "backup": {
      const destDir = positional[0] ?? resolve(dirname(dbPathLabel(config)), "backups");
      const result = backupDatabase(db, destDir);
      emit(flags, result,
        `Backup written: ${result.path} (${result.sizeBytes} bytes, integrity_check: ${result.integrity})`);
      break;
    }
    case "repair": {
      // Repair frozen partial candles: pools where a stored candle was first
      // ingested before its period ended. Re-fetch OHLCV only (1 call per
      // pool/timeframe, client spacing respected); upsert converges values.
      // Then re-excavate every affected pool (retracting stale signals) and
      // re-evaluate. Backup first is the operator's job — we say so.
      const tfs: Timeframe[] = flags.timeframe ? [flags.timeframe] : ["day", "hour"];
      const summary: Record<string, unknown> = {};
      for (const tf of tfs) {
        const period = tf === "day" ? 86400 : 3600;
        const rows = db.prepare("SELECT pool_id, timestamp, ingested_at FROM candles WHERE timeframe = ?").all(tf) as unknown as { pool_id: number; timestamp: number; ingested_at: string }[];
        const affected = new Map<number, number>();
        for (const r of rows) {
          const ing = Date.parse(r.ingested_at) / 1000;
          const nowSec = Math.floor(Date.now() / 1000);
          if (Number.isFinite(ing) && ing < r.timestamp + period && r.timestamp + period <= nowSec) affected.set(r.pool_id, (affected.get(r.pool_id) ?? 0) + 1);
        }
        let repairedPools = 0, revisedCandles = 0, failed = 0;
        const retractedAll: number[] = [];
        for (const [poolId] of affected) {
          const pool = getPoolById(db, poolId);
          if (!pool) continue;
          try {
            // Fetch-start stamp, same provenance rule as ingest: a repair
            // fetch crossing a period boundary must not final-launder the
            // partial candle it observed mid-period.
            const fetchStart = new Date();
            const ohlcv = tf === "hour" ? await client.hourlyOhlcv(pool.pool_address, 1000) : await client.dailyOhlcv(pool.pool_address, 1000);
            const before = new Map(getCandles(db, poolId, tf).map((c) => [c.timestamp, c.volume]));
            insertCandles(db, ohlcv.map((c) => ({
              pool_id: poolId, timeframe: tf, timestamp: c.timestamp, open: c.open, high: c.high,
              low: c.low, close: c.close, volume: c.volume, source: `geckoterminal/ohlcv/${tf}`, ingested_at: fetchStart.toISOString(),
            })));
            for (const c of ohlcv) if (before.has(c.timestamp) && before.get(c.timestamp) !== c.volume) revisedCandles++;
            repairedPools++;
          } catch (e) {
            failed++;
            console.error(`repair: ${pool.pool_address} [${tf}] failed: ${(e as Error).message}`);
          }
          // Re-excavate regardless (final-observed filter + retraction apply).
          retractedAll.push(...excavatePool(db, config, pool, tf).retracted);
        }
        summary[tf] = { affectedPools: affected.size, partialCandles: [...affected.values()].reduce((a, b) => a + b, 0), repairedPools, failedPools: failed, revisedCandles, retractedSignalIds: retractedAll };
      }
      const now = Math.floor(Date.now() / 1000);
      const evalRuns = tfs.map((tf) => evaluatePendingOutcomesDetailed(db, config, now, tf));
      const evaluated = evalRuns.reduce((a, r) => a + r.results.length, 0);
      const errors = evalRuns.flatMap((r) => r.errors);
      emit(flags, { repair: summary, evaluatedWindows: evaluated, errors },
        `Repair complete: ${JSON.stringify(summary)}\nEvaluated ${evaluated} outcome window(s)${errors.length ? `; skipped corrupt: ${errors.map((e) => `#${e.signalId}`).join(", ")}` : ""}.`);
      break;
    }
    case "export": {
      const id = Number(positional[0]);
      if (!Number.isInteger(id)) fail("export requires a signal id");
      const signal = getSignalById(db, id);
      if (!signal) fail(`signal not found: ${positional[0]}`);
      if (flags.timeframe && flags.timeframe !== signal.timeframe)
        fail(`signal #${id} is a ${signal.timeframe} signal, not ${flags.timeframe} — export uses the signal's own timeframe`);
      const pool = getPoolById(db, signal.pool_id);
      const replay = replaySignal(db, id, config);
      const payload = { signal: { ...signal, evidence: parseEvidence(signal.evidence_json, id) }, pool, outcomes: getOutcomes(db, id).map((o) => ({ ...o, stale: isStoredOutcomeStale(db, signal, o, config) })), replay, exportedAt: utcNow(), engineVersion: config.engineVersion };
      const md = buildFieldReport(db, id, config);
      const isMd = flags.out?.endsWith(".md");
      const content = flags.json || !isMd ? JSON.stringify(payload, null, 2) : md;
      if (flags.out) {
        writeOut(flags, content);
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
