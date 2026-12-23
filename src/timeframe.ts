/**
 * Timeframe — first-class candle/signal resolution.
 *
 * Market Atlas supports exactly two timeframes: daily ("day") and hourly
 * ("hour"). Every period-based parameter (baseline length, evaluation
 * windows, overlap exclusion, completeness window) is expressed in PERIODS
 * of the signal's timeframe and converted to seconds via PERIOD_SECONDS.
 * Daily values are unchanged from the pre-hourly engine: a "period" for
 * timeframe "day" is exactly the old "day".
 */

export type Timeframe = "day" | "hour";

export const TIMEFRAMES: readonly Timeframe[] = ["day", "hour"];

export const PERIOD_SECONDS: Record<Timeframe, number> = {
  day: 86400,
  hour: 3600,
};

/** Singular period noun: "day" / "hour". */
export const PERIOD_LABEL: Record<Timeframe, string> = {
  day: "day",
  hour: "hour",
};

/** Short window suffix: "7d" for daily, "24h" for hourly. */
export const PERIOD_SUFFIX: Record<Timeframe, string> = {
  day: "d",
  hour: "h",
};

export function isTimeframe(v: unknown): v is Timeframe {
  return v === "day" || v === "hour";
}

/**
 * Parse a timeframe value from CLI/config/DB. Invalid values fail LOUDLY —
 * never coerced, never defaulted — so a typo can never silently run daily
 * analysis when hourly was asked for (or vice versa).
 */
export function parseTimeframe(v: unknown, what = "timeframe"): Timeframe {
  if (isTimeframe(v)) return v;
  throw new Error(`invalid ${what}: ${JSON.stringify(v)} (expected "day" or "hour")`);
}

/** A period candle is FINAL only once its whole period has elapsed.
 * In-progress candles may be stored (and revised by upsert), but must never
 * be treated as a completed period by detection/evaluation/statistics. */
export function isFinalPeriod(timestamp: number, timeframe: Timeframe, nowTs: number): boolean {
  return timestamp + PERIOD_SECONDS[timeframe] <= nowTs;
}
export function isAlignedPeriod(timestamp: number, timeframe: Timeframe): boolean {
  return Number.isInteger(timestamp) && timestamp % PERIOD_SECONDS[timeframe] === 0;
}

/** "7d" / "24h" style window label for a period count. */
export function windowLabel(timeframe: Timeframe, periods: number): string {
  return `${periods}${PERIOD_SUFFIX[timeframe]}`;
}
