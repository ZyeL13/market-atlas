import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";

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
  minCandles: number;
  minCompleteness: number;
  baselineDays: number;
  volumeAccelMultiplier: number;
  vlrMultiplier: number;
  priceChangeCapPct: number;
  survivalMinLiquidityUsd: number;
  survivalMinVolumeUsd: number;
  /** Mean daily volume over the evaluation window must also be >= this % of
   * the event-day volume (relative survival rule, atlas-eval/1.1.0). */
  survivalRelativeVolumePct: number;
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
  volumeAccelMultiplier: 3,
  vlrMultiplier: 3,
  priceChangeCapPct: 10,
  survivalMinLiquidityUsd: 1000,
  survivalMinVolumeUsd: 500,
  survivalRelativeVolumePct: 10,
  evaluationWindowsDays: [7, 14],
  engineVersion: "atlas-engine/1.1.0",
  evaluationVersion: "atlas-eval/1.1.0",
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
  if (typeof config.dbPath !== "string" || config.dbPath.length === 0) fail(`dbPath must be a non-empty string`);
  if (typeof config.rawDir !== "string" || config.rawDir.length === 0) fail(`rawDir must be a non-empty string`);
  if (typeof config.network !== "string" || config.network.length === 0) fail(`network must be a non-empty string`);
  if (typeof config.geckoTerminalBaseUrl !== "string" || config.geckoTerminalBaseUrl.length === 0) fail(`geckoTerminalBaseUrl must be a non-empty string`);
  if (typeof config.engineVersion !== "string" || config.engineVersion.length === 0) fail(`engineVersion must be a non-empty string`);
  if (typeof config.evaluationVersion !== "string" || config.evaluationVersion.length === 0) fail(`evaluationVersion must be a non-empty string`);
}

/** Load atlas.config.json from cwd (or ATLAS_CONFIG path), overlaid on defaults. */
export function loadConfig(configPath?: string): AtlasConfig {
  const path = configPath ?? process.env.ATLAS_CONFIG ?? resolve(process.cwd(), "atlas.config.json");
  if (!existsSync(path)) {
    const cfg = { ...DEFAULT_CONFIG };
    validateConfig(cfg);
    return cfg;
  }
  const raw = JSON.parse(readFileSync(path, "utf-8")) as Partial<AtlasConfig>;
  const cfg = { ...DEFAULT_CONFIG, ...raw };
  validateConfig(cfg);
  return cfg;
}
