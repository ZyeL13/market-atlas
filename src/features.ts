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
  /** Actual baseline candle timestamps (Phase 0 contract): baseline is the
   * nearest N valid prior candles, NOT necessarily N calendar periods;
   * gaps stretch baselineSpanSeconds. Completeness stays calendar-based. */
  baselineStartAt?: number | null;
  baselineEndAt?: number | null;
  baselineSpanSeconds?: number | null;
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
  const periods = new Set<number>();
  for (let i = upToIndex; i >= 0; i--) {
    const ts = candles[i].timestamp;
    if (ts < start) break;
    if (ts <= end && ts % periodSeconds === 0) periods.add(ts);
  }
  return Math.min(1, periods.size / expected);
}

export function computeFeatures(
  candlesIn: CandleRow[],
  snapshots: SnapshotRow[],
  baselinePeriods: number,
  periodSeconds = 86400,
): DayFeatures[] {
  // Canonical candle set: aligned, sane, one row per distinct period
  // (last revision wins). Off-grid/duplicate/corrupt rows can never inflate
  // completeness or baselines.
  const byTs = new Map<number, CandleRow>();
  for (const c of candlesIn) {
    if (!Number.isInteger(c.timestamp) || c.timestamp % periodSeconds !== 0) continue;
    if (![c.open, c.high, c.low, c.close, c.volume].every(Number.isFinite)) continue;
    if (c.open <= 0 || c.high <= 0 || c.low <= 0 || c.close <= 0 || c.volume < 0) continue;
    byTs.set(c.timestamp, c);
  }
  const candles = [...byTs.values()].sort((a, b) => a.timestamp - b.timestamp);
  const out: DayFeatures[] = [];
  // Only snapshots that actually OBSERVE liquidity count; a null-liquidity
  // snapshot is not an observation and must not mask an earlier real one.
  const snaps = snapshots
    .filter((s) => s.liquidity_usd !== null && Number.isFinite(s.liquidity_usd) && s.liquidity_usd > 0)
    .sort((a, b) => a.timestamp - b.timestamp);
  const snapAt = (ts: number): SnapshotRow | undefined => {
    let lo = 0, hi = snaps.length - 1, ans: SnapshotRow | undefined;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (snaps[mid].timestamp <= ts) { ans = snaps[mid]; lo = mid + 1; } else hi = mid - 1; }
    return ans;
  };
  // Sliding baseline over prior distinct periods inside the calendar window.
  let winLo = 0;
  let volSum = 0;
  const vlrOf = candles.map((c) => { const s = snapAt(c.timestamp); return s ? c.volume / (s.liquidity_usd as number) : null; });
  let vlrSum = 0, vlrCount = 0;
  for (let i = 0; i < candles.length; i++) {
    const c = candles[i];
    // Baseline = nearest baselinePeriods prior distinct periods (calendar
    // gaps are judged by completeness, not by shrinking the baseline —
    // requiring all N inside the calendar window would silently tighten
    // the gate to completeness 1.0).
    while (winLo < i && i - winLo > baselinePeriods) {
      volSum -= candles[winLo].volume;
      if (vlrOf[winLo] !== null) { vlrSum -= vlrOf[winLo] as number; vlrCount--; }
      winLo++;
    }
    const baselineCount = i - winLo;
    const volumeBaseline = baselineCount > 0 ? volSum / baselineCount : null;
    const volumeAccel = volumeBaseline !== null && volumeBaseline > 0 ? c.volume / volumeBaseline : null;
    const vlr = vlrOf[i];
    const vlrBaseline = vlrCount > 0 ? vlrSum / vlrCount : null;
    const vlrAccel = vlr !== null && vlrBaseline !== null && vlrBaseline > 0 ? vlr / vlrBaseline : null;
    out.push({
      timestamp: c.timestamp,
      open: c.open, high: c.high, low: c.low, close: c.close, volume: c.volume,
      priceChangePct: priceChangePct(c.open, c.close),
      volatilityPct: Number.isFinite(c.open) && c.open !== 0 && Number.isFinite(c.high) && Number.isFinite(c.low) ? ((c.high - c.low) / c.open) * 100 : null,
      volumeBaseline, volumeAccel, baselineCount,
      baselineStartAt: baselineCount > 0 ? candles[winLo].timestamp : null,
      baselineEndAt: baselineCount > 0 ? candles[i - 1].timestamp : null,
      baselineSpanSeconds: baselineCount > 0 ? candles[i - 1].timestamp - candles[winLo].timestamp + periodSeconds : null,
      vlr, vlrBaseline, vlrAccel,
      completeness: completenessRatio(candles, i, baselinePeriods, periodSeconds),
    });
    volSum += c.volume;
    if (vlr !== null) { vlrSum += vlr; vlrCount++; }
  }
  return out;
}
