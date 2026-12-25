import type { CandleRow, SnapshotRow } from "./db.js";

/**
 * Feature extraction — deterministic, point-in-time correct.
 * Every baseline uses ONLY observations strictly before the current candle.
 * A missing value is null, never zero.
 */

/**
 * Maximum age of a liquidity snapshot for it to count as an observation
 * at a candle (audit H-3/A-14, v1.8.0): a snapshot older than this is
 * STALE — VLR is null (UNAVAILABLE, gate skipped) and the liquidity band
 * is "unknown", never a same-band claim built on years-old reserves.
 * 7 days: liquidity in these pools moves fast, and the scan cadence
 * refreshes snapshots far more often than weekly for tracked pools, so
 * a fresher-than-weekly snapshot is a reasonable recency bar. The limit
 * is a stated constant, not tuned per result; stats report how many
 * observations fall into unknown-liquidity because of it.
 */
export const SNAPSHOT_MAX_AGE_SECONDS = 7 * 86400;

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
  /** Mean close over the baseline candles (v1.8.0 prospective candidate:
   * "close above baseline mean close"). Null with no baseline. */
  baselineMeanClose?: number | null;
  /** Pre-event volume trend: log(mean volume of second half of baseline /
   * mean volume of first half). Matching covariate (H-3); null when the
   * baseline is too short or a half-mean is non-positive. */
  baselineVolumeTrend?: number | null;
  /** Pre-event price trend: (last baseline close / first baseline close
   * - 1) * 100. Matching covariate (H-3); null with no baseline. */
  baselinePriceTrendPct?: number | null;
  /** Age in seconds of the liquidity snapshot used for VLR at this candle
   * (null = none within SNAPSHOT_MAX_AGE_SECONDS). Recency is reported,
   * never hidden (A-14). */
  liquiditySnapshotAgeSeconds?: number | null;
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

/** Clock-skew allowance for snapshot ingested_at stamps (seconds, mirrors
 * engine.INGESTED_AT_FUTURE_SKEW_SECONDS). A stamp further in the future
 * than this is not evidence of observation (A-11). */
export const SNAPSHOT_INGESTED_AT_FUTURE_SKEW_SECONDS = 300;

export function computeFeatures(
  candlesIn: CandleRow[],
  snapshots: SnapshotRow[],
  baselinePeriods: number,
  periodSeconds = 86400,
  nowTs?: number,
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
  // A-11: a snapshot whose ingested_at is in the future (beyond clock skew
  // vs the REAL clock) is not an observation either — a 2100 stamp cannot
  // retroactively create/move a VLR exclusion. A caller-supplied future
  // nowTs does NOT legitimize it: the horizon is clamped to the real
  // clock. An unparseable stamp is likewise not evidence of observation.
  // (Backfilled history ingested after the candle but before now still
  // counts, as before: only future provenance is rejected.)
  const realNow = Math.floor(Date.now() / 1000);
  const ingestHorizon = Math.min(nowTs ?? realNow, realNow) + SNAPSHOT_INGESTED_AT_FUTURE_SKEW_SECONDS;
  const snaps = snapshots
    .filter((s) => s.liquidity_usd !== null && Number.isFinite(s.liquidity_usd) && s.liquidity_usd > 0)
    .filter((s) => {
      const ing = Date.parse(s.ingested_at) / 1000;
      return Number.isFinite(ing) && ing <= ingestHorizon;
    })
    .sort((a, b) => a.timestamp - b.timestamp);
  const snapAt = (ts: number): SnapshotRow | undefined => {
    let lo = 0, hi = snaps.length - 1, ans: SnapshotRow | undefined;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (snaps[mid].timestamp <= ts) { ans = snaps[mid]; lo = mid + 1; } else hi = mid - 1; }
    // Stale snapshot = no observation (H-3): reserves from weeks/years
    // ago must not gate a signal or define a liquidity band today.
    if (ans && ts - ans.timestamp > SNAPSHOT_MAX_AGE_SECONDS) return undefined;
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
    // Baseline aggregates over the exact baseline candle set (winLo..i-1):
    // mean close (prospective candidate), volume/price pre-trends
    // (matched-control covariates). Same vintage as volumeBaseline.
    let baselineMeanClose: number | null = null;
    let baselineVolumeTrend: number | null = null;
    let baselinePriceTrendPct: number | null = null;
    if (baselineCount > 0) {
      let closeSum = 0;
      for (let j = winLo; j < i; j++) closeSum += candles[j].close;
      baselineMeanClose = closeSum / baselineCount;
      baselinePriceTrendPct = candles[winLo].close > 0
        ? (candles[i - 1].close / candles[winLo].close - 1) * 100 : null;
      if (baselineCount >= 4) {
        const half = Math.floor(baselineCount / 2);
        let first = 0, second = 0;
        for (let j = winLo; j < winLo + half; j++) first += candles[j].volume;
        for (let j = i - half; j < i; j++) second += candles[j].volume;
        const m1 = first / half, m2 = second / half;
        baselineVolumeTrend = m1 > 0 && m2 > 0 ? Math.log(m2 / m1) : null;
      }
    }
    const snap = snapAt(c.timestamp);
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
      baselineMeanClose, baselineVolumeTrend, baselinePriceTrendPct,
      liquiditySnapshotAgeSeconds: snap ? c.timestamp - snap.timestamp : null,
    });
    volSum += c.volume;
    if (vlr !== null) { vlrSum += vlr; vlrCount++; }
  }
  return out;
}
