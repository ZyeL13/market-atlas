import type { CandleRow, SnapshotRow } from "./db.js";

/**
 * Feature extraction — deterministic, point-in-time correct.
 * Every baseline uses ONLY observations strictly before the current candle.
 * A missing value is null, never zero.
 */

export interface DayFeatures {
  timestamp: number;
  open: number; high: number; low: number; close: number; volume: number;
  priceChangePct: number | null; // (close-open)/open * 100
  volatilityPct: number | null; // (high-low)/open * 100
  volumeBaseline: number | null; // mean period volume of previous N valid candles
  volumeAccel: number | null; // volume / volumeBaseline
  baselineCount: number; // valid prior candles used
  vlr: number | null; // volume / liquidity, only if a snapshot exists at/before this candle
  vlrBaseline: number | null; // mean VLR of previous N valid candles with liquidity
  vlrAccel: number | null;
  completeness: number; // candles present / candles expected over the lookback window
}

export function mean(xs: number[]): number | null {
  if (xs.length === 0) return null;
  return xs.reduce((a, b) => a + b, 0) / xs.length;
}

export function priceChangePct(open: number, close: number): number | null {
  if (!Number.isFinite(open) || open === 0) return null;
  return ((close - open) / open) * 100;
}

/** Expected candles in the calendar window ending at the candle at
 * `upToIndex` (event period + `lookbackPeriods` prior periods =
 * `lookbackPeriods + 1` periods, inclusive) — gaps are missing data, never
 * zero-filled. Candles before the window start do not count toward
 * completeness. `periodSeconds` is 86400 for daily, 3600 for hourly
 * (the H2 calendar-window fix, generalized to any timeframe). */
export function completenessRatio(candles: CandleRow[], upToIndex: number, lookbackPeriods: number, periodSeconds = 86400): number {
  if (upToIndex < 0) return 0;
  const end = candles[upToIndex].timestamp;
  const start = end - lookbackPeriods * periodSeconds;
  const expected = lookbackPeriods + 1;
  if (expected <= 0) return 1;
  let present = 0;
  for (let i = upToIndex; i >= 0; i--) {
    if (candles[i].timestamp < start) break;
    present++;
  }
  return Math.min(1, present / expected);
}

export function computeFeatures(
  candles: CandleRow[],
  snapshots: SnapshotRow[],
  baselinePeriods: number,
  periodSeconds = 86400,
): DayFeatures[] {
  const out: DayFeatures[] = [];
  // Snapshots sorted ascending; pointer walks with the candle index (point-in-time).
  const snaps = [...snapshots].sort((a, b) => a.timestamp - b.timestamp);
  for (let i = 0; i < candles.length; i++) {
    const c = candles[i];
    const prior = candles.slice(Math.max(0, i - baselinePeriods), i);
    const priorVolumes = prior.map((p) => p.volume).filter((v) => Number.isFinite(v));
    const volumeBaseline = mean(priorVolumes);
    const volumeAccel = volumeBaseline !== null && volumeBaseline > 0 ? c.volume / volumeBaseline : null;

    // VLR: only the latest snapshot at/before THIS candle's timestamp. A snapshot taken
    // today must never be used to compute VLR for a candle from last month (look-ahead).
    let snap: SnapshotRow | undefined;
    for (const s of snaps) { if (s.timestamp <= c.timestamp) snap = s; else break; }
    const vlr = snap && snap.liquidity_usd !== null && snap.liquidity_usd > 0 ? c.volume / snap.liquidity_usd : null;

    // VLR baseline: VLR of each prior candle, each using the snapshot valid at THAT candle.
    const priorVlrs: number[] = [];
    for (const p of prior) {
      let ps: SnapshotRow | undefined;
      for (const s of snaps) { if (s.timestamp <= p.timestamp) ps = s; else break; }
      if (ps && ps.liquidity_usd !== null && ps.liquidity_usd > 0) priorVlrs.push(p.volume / ps.liquidity_usd);
    }
    const vlrBaseline = mean(priorVlrs);
    const vlrAccel = vlr !== null && vlrBaseline !== null && vlrBaseline > 0 ? vlr / vlrBaseline : null;

    out.push({
      timestamp: c.timestamp,
      open: c.open, high: c.high, low: c.low, close: c.close, volume: c.volume,
      priceChangePct: priceChangePct(c.open, c.close),
      volatilityPct: c.open !== 0 ? ((c.high - c.low) / c.open) * 100 : null,
      volumeBaseline,
      volumeAccel,
      baselineCount: priorVolumes.length,
      vlr,
      vlrBaseline,
      vlrAccel,
      completeness: completenessRatio(candles, i, baselinePeriods, periodSeconds),
    });
  }
  return out;
}
