# Field Report — Signal #1 (UNUSUAL_TURNOVER)

Pool: 3KFCgJ5R3zshW8hTDbzjSrrKSRYmKvsMfhc4Vo4iddxD (TripleT / SOL) · Network: solana · Event date: 2026-10-24 · Engine: atlas-engine/1.0.0

## 1. Investigation Summary

On 2026-10-24, pool `3KFCgJ5R3zshW8hTDbzjSrrKSRYmKvsMfhc4Vo4iddxD` showed unusual turnover: daily volume $878953.88 against a 14-day baseline of $204393.79 (acceleration 4.30x), with a daily price change of -0.03%. Unusual turnover: daily volume was far above its 14-day baseline while the daily price move stayed small. This is NOT evidence of accumulation and says nothing about buyer/seller dominance — OHLCV alone cannot show that.

## 2. What Was Observed

- Daily volume: $878953.88
- 14-day rolling volume baseline (prior observations only): $204393.79 (14 candles)
- Volume acceleration: 4.30x (threshold: 3x)
- Daily price change: -0.03% (threshold: |change| < 10%)
- Volatility (high-low)/open: 20.54%
- VLR (volume/liquidity): n/a — no liquidity snapshot existed at or before the event
- VLR acceleration: n/ax (threshold: 3x, only when liquidity data exists)
- Data completeness: 100% (threshold: 80%)
- No liquidity snapshot existed at or before this event, so VLR could not be computed. Historical liquidity is not available from OHLCV backfill; VLR is recorded as null, not estimated.

## 3. Historical Comparisons

- 2026-10-17 · pool `A6KHMiFzn9AM7VKBtVP4fZNY9bCo2jP63R9dphaW1vrq` · similarity 0.572 · 7d outcome: SURVIVED · 14d outcome: not yet known at detection time — Normalized Euclidean distance 0.748 over 3 shared feature(s) (volumeAccel, priceChangePct, volatilityPct), scaled by the candidate population std. Excluded (missing on one side, not imputed): vlrAccel. Similarity = 1/(1+distance) = 0.572.
- 2026-07-20 · pool `A6KHMiFzn9AM7VKBtVP4fZNY9bCo2jP63R9dphaW1vrq` · similarity 0.418 · 7d outcome: SURVIVED · 14d outcome: SURVIVED — Normalized Euclidean distance 1.391 over 3 shared feature(s) (volumeAccel, priceChangePct, volatilityPct), scaled by the candidate population std. Excluded (missing on one side, not imputed): vlrAccel. Similarity = 1/(1+distance) = 0.418.
- 2026-10-20 · pool `A6KHMiFzn9AM7VKBtVP4fZNY9bCo2jP63R9dphaW1vrq` · similarity 0.329 · 7d outcome: not yet known at detection time · 14d outcome: not yet known at detection time — Normalized Euclidean distance 2.044 over 3 shared feature(s) (volumeAccel, priceChangePct, volatilityPct), scaled by the candidate population std. Excluded (missing on one side, not imputed): vlrAccel. Similarity = 1/(1+distance) = 0.329.

## 4. What Happened After Similar Events

- 7-day window: **SURVIVED** — Mean daily volume $170406.15 over 7d stayed above $500; no liquidity observations exist in the window, so survival is judged on activity only.
- 14-day window: **SURVIVED** — Mean daily volume $136892.99 over 14d stayed above $500; no liquidity observations exist in the window, so survival is judged on activity only.

Pattern statistics for this signal's own outcomes: 2 evaluated window(s), 2 SURVIVED, 0 DEAD_END, 0 INCONCLUSIVE. Survival rate (conclusive outcomes only): 100.0% (Wilson 95% CI 34.2%–100.0%; n=2). Sample size is small — do not treat this rate as reliable.

## 5. Evidence Supporting the Finding

- Signal ID: 1; detection reproduced from point-in-time data: yes.
- Evidence JSON stored in SQLite (signals.evidence_json) records the exact inputs, thresholds, baseline, and calculation results.
- Raw API responses are preserved in the raw_responses table and data/raw/ for audit.
- Replay command: `atlas replay 1` (cutoff: 2026-10-24T00:00:00.000Z).

## 6. Uncertainties and Limitations

- Historical liquidity is not available from OHLCV backfill; VLR is null unless a liquidity snapshot was recorded at or before the event. Do not read a VLR into this report where none is stated.
- A high historical survival rate is not a prediction guarantee; sample sizes here are small and the market regime may differ.
- This report makes no BUY/SELL recommendation and no prediction. It describes what was observed and what happened after similar past events, nothing more.
- Some matches show a null outcome: their evaluation window had not fully elapsed by the detection-time cutoff, so the outcome was not yet knowable then.
- VLR was null at detection time: no liquidity snapshot existed at or before the event. See docs/METHODOLOGY.md — historical liquidity is not reconstructable from OHLCV.
