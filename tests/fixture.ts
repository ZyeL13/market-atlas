import type { CandleRow } from "../src/db.js";

/** Deterministic pseudo-random generator (LCG) — same seed => same candles, every run. */
export function seededRandom(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

export interface FixtureSpec {
  /** Unix timestamp of day 0 (00:00 UTC). */
  startTs: number;
  days: number;
  baseVolume: number;
  /** Day index (0-based) of the volume spike, or null for none. */
  spikeDay: number | null;
  spikeMultiplier: number;
  /** Mean daily volume after the spike day (for outcome evaluation). */
  postVolume: number;
  /** Daily price drift applied after the spike (fraction, e.g. 0.5 = +50% over the window). */
  postPriceDrift: number;
  seed: number;
}

/**
 * Synthetic daily candles, clearly labelled simulated. Baseline volume
 * ~baseVolume with deterministic noise; one spike day with a small price
 * move (so it can trigger UNUSUAL_TURNOVER); post-event volume set by spec.
 */
export function makeFixtureCandles(poolId: number, spec: FixtureSpec): Omit<CandleRow, "id">[] {
  const rand = seededRandom(spec.seed);
  const out: Omit<CandleRow, "id">[] = [];
  let price = 0.01;
  for (let d = 0; d < spec.days; d++) {
    const ts = spec.startTs + d * 86400;
    const noise = 0.85 + rand() * 0.3;
    let volume = spec.baseVolume * noise;
    let drift = (rand() - 0.5) * 0.04; // +/-2% daily
    if (spec.spikeDay !== null && d === spec.spikeDay) {
      volume = spec.baseVolume * spec.spikeMultiplier;
      drift = 0.03; // +3%: inside the <10% price-change cap
    } else if (spec.spikeDay !== null && d > spec.spikeDay) {
      volume = spec.postVolume * noise;
      drift = spec.postPriceDrift / Math.max(1, spec.days - spec.spikeDay);
    }
    const open = price;
    const close = price * (1 + drift);
    const high = Math.max(open, close) * (1 + rand() * 0.01);
    const low = Math.min(open, close) * (1 - rand() * 0.01);
    price = close;
    out.push({ pool_id: poolId, timeframe: "day", timestamp: ts, open, high, low, close, volume, source: "fixture/simulated", ingested_at: new Date().toISOString() });
  }
  return out;
}

/** Two pools: one SURVIVED-shaped, one DEAD_END-shaped, for demo/tests. */
export const FIXTURE_START_TS = 1764547200; // 2025-12-01 00:00 UTC
