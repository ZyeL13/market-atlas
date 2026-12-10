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
  evaluationWindowsDays: number[];
  engineVersion: string;
  evaluationVersion: string;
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
  evaluationWindowsDays: [7, 14],
  engineVersion: "atlas-engine/1.0.0",
  evaluationVersion: "atlas-eval/1.0.0",
};

/** Load atlas.config.json from cwd (or ATLAS_CONFIG path), overlaid on defaults. */
export function loadConfig(configPath?: string): AtlasConfig {
  const path = configPath ?? process.env.ATLAS_CONFIG ?? resolve(process.cwd(), "atlas.config.json");
  if (!existsSync(path)) return { ...DEFAULT_CONFIG };
  const raw = JSON.parse(readFileSync(path, "utf-8")) as Partial<AtlasConfig>;
  return { ...DEFAULT_CONFIG, ...raw };
}
