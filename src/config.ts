import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { PERIOD_SECONDS, parseTimeframe, type Timeframe } from "./timeframe.js";

export type { Timeframe };

/** Per-timeframe period parameters. All counts are in PERIODS of that
 * timeframe (days for "day", hours for "hour"). */
export interface TimeframeConfig {
  /** Prior periods in the rolling baseline (day: 14, hour: 168 = 7 days). */
  baselinePeriods: number;
  /** Outcome evaluation windows in periods (day: [7, 14], hour: [24, 72]). */
  evaluationWindowsPeriods: number[];
  /** Minimum candles before excavation is attempted (baselinePeriods + 1). */
  minCandles: number;
}

/** Resolved parameters for one timeframe, incl. period length in seconds. */
export interface TimeframeParams extends TimeframeConfig {
  timeframe: Timeframe;
  periodSeconds: number;
}

export interface AtlasConfig {
  dbPath: string;
  rawDir: string;
  network: string;
  geckoTerminalBaseUrl: string;
  minRequestIntervalMs: number;
  requestTimeoutMs: number;
  maxRetries: number;
  scanPages: number;
  scanPerPage: number;
  minLiquidityUsd: number;
  maxLiquidityUsd: number | null;
  minAgeDays: number;
  /** Legacy daily alias of timeframes.day.minCandles (kept in sync; validated). */
  minCandles: number;
  minCompleteness: number;
  /** Legacy daily alias of timeframes.day.baselinePeriods (kept in sync; validated). */
  baselineDays: number;
  /** Per-timeframe period parameters (day + hour). */
  timeframes: Record<Timeframe, TimeframeConfig>;
  volumeAccelMultiplier: number;
  vlrMultiplier: number;
  priceChangeCapPct: number;
  survivalMinLiquidityUsd: number;
  survivalMinVolumeUsd: number;
  /** Mean daily volume over the evaluation window must also be >= this % of
   * the event-day volume (relative survival rule, atlas-eval/1.1.0). */
  survivalRelativeVolumePct: number;
  /** Legacy daily alias of timeframes.day.evaluationWindowsPeriods (kept in sync; validated). */
  evaluationWindowsDays: number[];
  engineVersion: string;
  evaluationVersion: string;
  /** How long SQLite waits on a locked DB before failing (ms). */
  dbBusyTimeoutMs: number;
}

export const DEFAULT_CONFIG: AtlasConfig = {
  dbPath: "data/market-atlas.db",
  rawDir: "data/raw",
  network: "solana",
  geckoTerminalBaseUrl: "https://api.geckoterminal.com/api/v2",
  minRequestIntervalMs: 2100,
  requestTimeoutMs: 15000,
  maxRetries: 3,
  scanPages: 1,
  scanPerPage: 20,
  minLiquidityUsd: 1000,
  maxLiquidityUsd: null,
  minAgeDays: 0,
  minCandles: 15,
  minCompleteness: 0.8,
  baselineDays: 14,
  timeframes: {
    day: { baselinePeriods: 14, evaluationWindowsPeriods: [7, 14], minCandles: 15 },
    // Hourly: 168h baseline (7 days of hours) + 24h/72h windows. The API caps
    // hourly history at ~1000 candles/pool, so a 336h baseline + 72h window
    // would leave little excavation room; 168h balances depth vs coverage.
    hour: { baselinePeriods: 168, evaluationWindowsPeriods: [24, 72], minCandles: 169 },
  },
  volumeAccelMultiplier: 3,
  vlrMultiplier: 3,
  priceChangeCapPct: 10,
  survivalMinLiquidityUsd: 1000,
  survivalMinVolumeUsd: 500,
  survivalRelativeVolumePct: 10,
  evaluationWindowsDays: [7, 14],
  engineVersion: "atlas-engine/1.4.1",
  evaluationVersion: "atlas-eval/1.3.1",
  dbBusyTimeoutMs: 5000,
};

/**
 * Validate the merged config. Every numeric field must be a finite number of
 * the right kind; null / wrong-type / out-of-range values fail LOUDLY (throw)
 * instead of being coerced, so a bad atlas.config.json can never silently
 * change detection or evaluation behaviour. The CLI exits non-zero on this.
 */
export function validateConfig(config: AtlasConfig): void {
  const fail = (msg: string): never => { throw new Error(`Invalid config: ${msg}`); };
  const num = (name: string, v: unknown): number => {
    if (typeof v !== "number" || !Number.isFinite(v)) fail(`${name} must be a finite number, got ${JSON.stringify(v)}`);
    return v as number;
  };
  const int = (name: string, v: unknown): number => {
    const n = num(name, v);
    if (!Number.isInteger(n)) fail(`${name} must be an integer, got ${n}`);
    return n;
  };
  const pos = (name: string, v: unknown): void => { if (num(name, v) <= 0) fail(`${name} must be > 0, got ${v}`); };
  const nonNeg = (name: string, v: unknown): void => { if (num(name, v) < 0) fail(`${name} must be >= 0, got ${v}`); };
  const posInt = (name: string, v: unknown): void => { if (int(name, v) < 1) fail(`${name} must be a positive integer, got ${v}`); };

  pos("volumeAccelMultiplier", config.volumeAccelMultiplier);
  pos("vlrMultiplier", config.vlrMultiplier);
  pos("priceChangeCapPct", config.priceChangeCapPct);
  const mc = num("minCompleteness", config.minCompleteness);
  if (mc <= 0 || mc > 1) fail(`minCompleteness must be in (0, 1], got ${mc}`);
  posInt("baselineDays", config.baselineDays);
  posInt("minCandles", config.minCandles);
  nonNeg("minLiquidityUsd", config.minLiquidityUsd);
  if (config.maxLiquidityUsd !== null) nonNeg("maxLiquidityUsd", config.maxLiquidityUsd);
  nonNeg("minAgeDays", config.minAgeDays);
  nonNeg("survivalMinLiquidityUsd", config.survivalMinLiquidityUsd);
  nonNeg("survivalMinVolumeUsd", config.survivalMinVolumeUsd);
  const srp = num("survivalRelativeVolumePct", config.survivalRelativeVolumePct);
  if (srp < 0 || srp > 100) fail(`survivalRelativeVolumePct must be in [0, 100], got ${srp}`);
  if (!Array.isArray(config.evaluationWindowsDays) || config.evaluationWindowsDays.length === 0)
    fail(`evaluationWindowsDays must be a non-empty array of positive integers, got ${JSON.stringify(config.evaluationWindowsDays)}`);
  for (const w of config.evaluationWindowsDays) posInt("evaluationWindowsDays entry", w);
  posInt("scanPages", config.scanPages);
  posInt("scanPerPage", config.scanPerPage);
  nonNeg("minRequestIntervalMs", config.minRequestIntervalMs);
  nonNeg("requestTimeoutMs", config.requestTimeoutMs);
  const mr = int("maxRetries", config.maxRetries);
  if (mr < 0) fail(`maxRetries must be a non-negative integer, got ${mr}`);
  nonNeg("dbBusyTimeoutMs", config.dbBusyTimeoutMs);
  // Per-timeframe parameters: only "day"/"hour" may exist, each fully valid.
  const tfs = config.timeframes as unknown;
  if (typeof tfs !== "object" || tfs === null || Array.isArray(tfs)) fail(`timeframes must be an object with day/hour entries`);
  for (const key of Object.keys(tfs as Record<string, unknown>)) {
    if (key !== "day" && key !== "hour") fail(`timeframes.${key} is not a valid timeframe (expected "day" or "hour")`);
  }
  for (const tf of ["day", "hour"] as const) {
    const tRaw = (tfs as Record<string, unknown>)[tf];
    if (typeof tRaw !== "object" || tRaw === null) fail(`timeframes.${tf} must be an object`);
    const t = tRaw as TimeframeConfig;
    posInt(`timeframes.${tf}.baselinePeriods`, t.baselinePeriods);
    posInt(`timeframes.${tf}.minCandles`, t.minCandles);
    if (t.minCandles < t.baselinePeriods + 1)
      fail(`timeframes.${tf}.minCandles must be >= baselinePeriods + 1 (${t.baselinePeriods + 1}), got ${t.minCandles}`);
    if (!Array.isArray(t.evaluationWindowsPeriods) || t.evaluationWindowsPeriods.length === 0)
      fail(`timeframes.${tf}.evaluationWindowsPeriods must be a non-empty array of positive integers, got ${JSON.stringify(t.evaluationWindowsPeriods)}`);
    for (const w of t.evaluationWindowsPeriods) posInt(`timeframes.${tf}.evaluationWindowsPeriods entry`, w);
  }
  // Bounds: degenerate/absurd values fail loudly, not silently.
  const bounded = (name: string, v: number, lo: number, hi: number) => { if (v < lo || v > hi) fail(`${name} must be in [${lo}, ${hi}], got ${v}`); };
  bounded("volumeAccelMultiplier", config.volumeAccelMultiplier, 0.0001, 1000);
  bounded("vlrMultiplier", config.vlrMultiplier, 0.0001, 1000);
  bounded("priceChangeCapPct", config.priceChangeCapPct, 0.0001, 10000);
  bounded("scanPages", config.scanPages, 1, 20);
  bounded("scanPerPage", config.scanPerPage, 1, 100);
  bounded("maxRetries", config.maxRetries, 0, 5);
  bounded("requestTimeoutMs", int("requestTimeoutMs", config.requestTimeoutMs), 100, 120000);
  bounded("minRequestIntervalMs", int("minRequestIntervalMs", config.minRequestIntervalMs), 0, 60000);
  bounded("dbBusyTimeoutMs", int("dbBusyTimeoutMs", config.dbBusyTimeoutMs), 0, 60000);
  bounded("baselineDays", config.baselineDays, 1, 3650);
  bounded("minAgeDays", config.minAgeDays, 0, 36500);
  if (config.maxLiquidityUsd !== null && config.maxLiquidityUsd < config.minLiquidityUsd)
    fail(`maxLiquidityUsd (${config.maxLiquidityUsd}) must be >= minLiquidityUsd (${config.minLiquidityUsd})`);
  const checkWindows = (name: string, ws: number[]) => {
    for (let i = 0; i < ws.length; i++) {
      bounded(`${name} entry`, ws[i], 1, 100000);
      if (i > 0 && ws[i] <= ws[i - 1]) fail(`${name} must be strictly increasing (sorted, no duplicates), got ${JSON.stringify(ws)}`);
    }
  };
  checkWindows("evaluationWindowsDays", config.evaluationWindowsDays);
  for (const tf of ["day", "hour"] as const) {
    const t = config.timeframes[tf];
    bounded(`timeframes.${tf}.baselinePeriods`, t.baselinePeriods, 1, 100000);
    bounded(`timeframes.${tf}.minCandles`, t.minCandles, 1, 1000000);
    checkWindows(`timeframes.${tf}.evaluationWindowsPeriods`, t.evaluationWindowsPeriods);
    for (const k of Object.keys(t)) {
      if (!["baselinePeriods", "evaluationWindowsPeriods", "minCandles"].includes(k))
        fail(`timeframes.${tf}.${k} is not a known config key (typo?)`);
    }
  }
  if (typeof config.network !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(config.network))
    fail(`network must be a plain slug like "solana", got ${JSON.stringify(config.network)}`);
  assertSafeBaseUrl("geckoTerminalBaseUrl", config.geckoTerminalBaseUrl);
  for (const k of ["dbPath", "rawDir"] as const) {
    if (typeof config[k] !== "string" || config[k].length === 0 || config[k].includes("\0")) fail(`${k} must be a non-empty path string`);
  }
  // Legacy daily aliases must agree with timeframes.day — one source of truth.
  const day = config.timeframes.day;
  if (day.baselinePeriods !== config.baselineDays)
    fail(`baselineDays (${config.baselineDays}) disagrees with timeframes.day.baselinePeriods (${day.baselinePeriods})`);
  if (day.minCandles !== config.minCandles)
    fail(`minCandles (${config.minCandles}) disagrees with timeframes.day.minCandles (${day.minCandles})`);
  if (JSON.stringify(day.evaluationWindowsPeriods) !== JSON.stringify(config.evaluationWindowsDays))
    fail(`evaluationWindowsDays (${JSON.stringify(config.evaluationWindowsDays)}) disagrees with timeframes.day.evaluationWindowsPeriods (${JSON.stringify(day.evaluationWindowsPeriods)})`);
  if (typeof config.dbPath !== "string" || config.dbPath.length === 0) fail(`dbPath must be a non-empty string`);
  if (typeof config.rawDir !== "string" || config.rawDir.length === 0) fail(`rawDir must be a non-empty string`);
  if (typeof config.network !== "string" || config.network.length === 0) fail(`network must be a non-empty string`);
  if (typeof config.geckoTerminalBaseUrl !== "string" || config.geckoTerminalBaseUrl.length === 0) fail(`geckoTerminalBaseUrl must be a non-empty string`);
  if (typeof config.engineVersion !== "string" || config.engineVersion.length === 0) fail(`engineVersion must be a non-empty string`);
  if (typeof config.evaluationVersion !== "string" || config.evaluationVersion.length === 0) fail(`evaluationVersion must be a non-empty string`);
}

/** Base URLs must be https (http only for explicit localhost dev). */
export function assertSafeBaseUrl(name: string, v: unknown): void {
  if (typeof v !== "string" || v.length === 0) throw new Error(`Invalid config: ${name} must be a non-empty URL string`);
  let u: URL;
  try { u = new URL(v); } catch { throw new Error(`Invalid config: ${name} is not a valid URL: ${JSON.stringify(v)}`); }
  const local = u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "::1";
  if (u.protocol !== "https:" && !(u.protocol === "http:" && local))
    throw new Error(`Invalid config: ${name} must use https (http only for localhost), got ${u.protocol}//${u.host}`);
  if (u.username || u.password) throw new Error(`Invalid config: ${name} must not embed credentials`);
}

/** Load atlas.config.json from cwd (or ATLAS_CONFIG path), overlaid on defaults. */
export function loadConfig(configPath?: string): AtlasConfig {
  const path = configPath ?? process.env.ATLAS_CONFIG ?? resolve(process.cwd(), "atlas.config.json");
  if (!existsSync(path)) {
    const cfg = { ...DEFAULT_CONFIG };
    validateConfig(cfg);
    return cfg;
  }
  const parsed: unknown = JSON.parse(readFileSync(path, "utf-8"));
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    throw new Error(`Invalid config: ${path} must contain a JSON object`);
  const raw = parsed as Partial<AtlasConfig>;
  // Unknown keys are almost always typos — fail loudly instead of silently
  // running with defaults the operator thinks they changed.
  for (const k of Object.keys(raw)) {
    if (!(k in DEFAULT_CONFIG)) throw new Error(`Invalid config: unknown key "${k}" in ${path} (typo?)`);
  }
  if (raw.timeframes !== undefined && (typeof raw.timeframes !== "object" || raw.timeframes === null || Array.isArray(raw.timeframes)))
    throw new Error(`Invalid config: timeframes must be an object`);
  const cfg: AtlasConfig = {
    ...DEFAULT_CONFIG,
    ...raw,
    timeframes: {
      day: { ...DEFAULT_CONFIG.timeframes.day, ...(raw.timeframes?.day ?? {}) },
      hour: { ...DEFAULT_CONFIG.timeframes.hour, ...(raw.timeframes?.hour ?? {}) },
      // Unknown timeframe keys survive the merge so validation can reject them loudly.
      ...Object.fromEntries(Object.entries(raw.timeframes ?? {}).filter(([k]) => k !== "day" && k !== "hour")),
    } as Record<Timeframe, TimeframeConfig>,
  };
  // Legacy daily fields mirror timeframes.day. If the file set only the legacy
  // fields, they win for "day"; if it set only timeframes.day, mirror back.
  // If it set both inconsistently, validateConfig fails loudly.
  const rawHasLegacy = raw.baselineDays !== undefined || raw.minCandles !== undefined || raw.evaluationWindowsDays !== undefined;
  const rawHasDayTf = raw.timeframes?.day !== undefined;
  if (rawHasLegacy && !rawHasDayTf) {
    cfg.timeframes.day = {
      baselinePeriods: cfg.baselineDays,
      evaluationWindowsPeriods: cfg.evaluationWindowsDays,
      minCandles: cfg.minCandles,
    };
  } else if (rawHasDayTf && !rawHasLegacy) {
    cfg.baselineDays = cfg.timeframes.day.baselinePeriods;
    cfg.minCandles = cfg.timeframes.day.minCandles;
    cfg.evaluationWindowsDays = cfg.timeframes.day.evaluationWindowsPeriods;
  }
  validateConfig(cfg);
  return cfg;
}

/** Resolved period parameters for a timeframe. Invalid timeframe fails loudly. */
export function timeframeParams(config: AtlasConfig, timeframe: Timeframe): TimeframeParams {
  const tf = parseTimeframe(timeframe);
  const t = config.timeframes?.[tf];
  if (!t) throw new Error(`Invalid config: timeframes.${tf} is missing`);
  return { timeframe: tf, periodSeconds: PERIOD_SECONDS[tf], ...t };
}
