# Methodology

All calculations are deterministic TypeScript. Given identical input data, engine version, and configuration, the engine returns identical features, signals, matches, outcomes, and statistics. No LLM is involved in any number in this MVP.

## Features (per daily candle)

Computed in `src/features.ts`, oldest-first:

- **Daily price change %** = (close − open) / open × 100. Null when open is 0.
- **Volatility %** = (high − low) / open × 100.
- **14-day rolling volume baseline** = mean daily volume of the previous 14 valid candles, **excluding the current candle**. A candle never enters its own baseline.
- **Volume acceleration** = current volume / volume baseline. Null when the baseline is 0 or missing.
- **VLR** = daily volume / observed liquidity, **only when a liquidity snapshot with timestamp ≤ the candle's timestamp exists**. Snapshots are point-in-time: a snapshot recorded today is never used for a candle from last month. No snapshot ⇒ VLR is null, never estimated.
- **VLR baseline / VLR acceleration**: same rule applied per prior candle (each prior candle uses the snapshot valid at *its* time).
- **Data completeness** = candles present / candles expected over the lookback window (gaps count as missing; missing candles are never zero-filled).

## Signal: UNUSUAL_TURNOVER

A candle is a signal when **all** of these hold (thresholds from `atlas.config.json`):

1. ≥ 14 prior valid candles exist.
2. Volume acceleration ≥ `volumeAccelMultiplier` (default 3x).
3. |daily price change| < `priceChangeCapPct` (default 10%).
4. Data completeness ≥ `minCompleteness` (default 0.8).
5. VLR acceleration ≥ `vlrMultiplier` (default 3x) **only when VLR data exists**; when it does not, this check is recorded as skipped (`vlrPass: null`), never as a pass or a fail.

The signal means *unusual turnover*: volume far above its recent baseline while the price barely moved. It is **not** accumulation, **not** buying pressure, and says nothing about buyer/seller dominance — OHLCV alone cannot show that. The exact inputs, thresholds, baseline, and per-check results are stored in `signals.evidence_json`.

## Pattern matching

For a target event, every other stored signal is a candidate, except the target itself and windows overlapping it (same pool, detected within 14 days). Each event is a feature vector: log₁₀(volume acceleration), price change %, volatility %, log₁₀(VLR acceleration) where available. Distance is **normalized Euclidean distance**: each feature is scaled by the candidate population's standard deviation, and features missing on either side are **excluded from the comparison and named in the explanation — never imputed**. Similarity = 1 / (1 + distance), in [0, 1]. The explanation string states the distance, the shared features, and any exclusions, so any match can be audited by hand.

## Outcome evaluation (7d and 14d)

Evaluated only once a window has fully elapsed. Rules, in order:

1. **INCONCLUSIVE** — fewer than `minCompleteness` of the expected candles are present in the window. Missing data is never classified as failure.
2. **DEAD_END** — mean daily volume in the window < `survivalMinVolumeUsd` (activity collapsed), *or* the latest observed liquidity in the window < `survivalMinLiquidityUsd`.
3. **SURVIVED** — otherwise. If no liquidity observations exist in the window, survival is judged on activity only and the reason says so. A price rise alone never produces SURVIVED: price is not an input to this evaluation at all.

Each window is stored separately (`outcomes` table). Evaluations use only candles/snapshots with timestamps in (event, event + window] — never data from before the event as evidence about its future.

## Pattern statistics

Counts of SURVIVED / DEAD_END / INCONCLUSIVE, survival rate computed on **conclusive outcomes only**, and a **Wilson 95% confidence interval** (z = 1.96) for that rate. Coverage = conclusive / total. Reports state the sample size and warn explicitly when n < 10. A high survival rate is not a prediction guarantee.

## Evidence replay

`atlas replay <signal-id>` re-runs detection using only rows with timestamp ≤ the signal's `detected_at` (point-in-time cutoff). Historical matches are restricted to events strictly before the cutoff, and a match's outcome is shown only if its full evaluation window had elapsed by the cutoff ("not yet known at detection time" otherwise). Tests inject a huge future candle and assert the replay is byte-identical.

## LLM synthesis (Phase 5)

The LLM is a narrative layer only, never the analytical authority. It receives the compact payload described in `docs/API.md` (aggregates and stored outcomes — never raw candles), narrates the six-section Field Report, and its text is validated against the payload: every number must be traceable to the payload, all six sections must be present, the signal ID must be cited, and BUY/SELL recommendations, accumulation claims, and predictions are rejected. Confidence (survival rate, Wilson CI) is computed deterministically by the engine and passed in; the LLM may explain it but cannot change it. Any provider error or validation failure falls back to the deterministic Markdown report, and the fallback reason is recorded in the `reports` table. The system is fully operational with no LLM key configured.

## Web interface (Phase 7)

`atlas serve` exposes stored data read-only (see `docs/API.md`). The dashboard shows overview totals, survival statistics, recent investigations, and per-signal detail (metrics, evidence timeline, matches, outcomes, Field Report). It runs no calculations of its own: counts are database reads and matches reuse the CLI's shared matching path.

## Known limitations (2026-12-10)

- **Absolute survival floor — pending end audit.** `survivalMinVolumeUsd` ($500) is absolute, not relative to the pool's own scale. In the live run the detected pools trade $10k–$800k/day, so all 10 evaluated windows came out SURVIVED. The outcomes are correct under the stated rule, but the rule barely discriminates at this scale. A relative rule (e.g. mean volume ≥ 10% of event-day volume, or ≥ 10% of the 14-day baseline) is the recommended next revision — deliberately not applied retroactively to the recorded outcomes, and deliberately NOT changed during the full-MVP build either: per the user's explicit decision (10 Dec 2026, "finish the MVP, audit at the end"), the threshold fix is reserved for the end audit. No outcome-evaluation rule was retuned and the DB was not re-evaluated under a new rule in v1.1.0.
- **VLR is null for all historical signals** until the operator accumulates daily liquidity snapshots by running `atlas ingest` over time. This is a data-availability fact, not a bug.
- **Small match population.** 5 live signals means pattern matching has few candidates; similarity scores are honest but low-information until the database grows.
- **Daily resolution only.** Intraday structure (e.g. a spike inside one day) is invisible.
- **GeckoTerminal history caps at ~6 months** (limit 1000 daily candles); pools older than that cannot be fully backfilled from this source.
