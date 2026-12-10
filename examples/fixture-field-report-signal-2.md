# Field Report — Signal #2 (UNUSUAL_TURNOVER)

Pool: FIXTURE-DEAD-END (FIX / SOL) · Network: solana · Event date: 2025-12-31 · Engine: atlas-engine/1.0.0

## 1. Investigation Summary

On 2025-12-31, pool `FIXTURE-DEAD-END` showed unusual turnover: daily volume $6000.00 against a 14-day baseline of $1013.20 (acceleration 5.92x), with a daily price change of 3.00%. Unusual turnover: daily volume was far above its 14-day baseline while the daily price move stayed small. This is NOT evidence of accumulation and says nothing about buyer/seller dominance — OHLCV alone cannot show that.

## 2. What Was Observed

- Daily volume: $6000.00
- 14-day rolling volume baseline (prior observations only): $1013.20 (14 candles)
- Volume acceleration: 5.92x (threshold: 3x)
- Daily price change: 3.00% (threshold: |change| < 10%)
- Volatility (high-low)/open: 4.82%
- VLR (volume/liquidity): n/a — no liquidity snapshot existed at or before the event
- VLR acceleration: n/ax (threshold: 3x, only when liquidity data exists)
- Data completeness: 100% (threshold: 80%)
- No liquidity snapshot existed at or before this event, so VLR could not be computed. Historical liquidity is not available from OHLCV backfill; VLR is recorded as null, not estimated.

## 3. Historical Comparisons

No comparable historical events were available at detection time.

## 4. What Happened After Similar Events

- 7-day window: **DEAD_END** — Mean daily volume $19.93 over 7d is below the survival minimum $500 — trading activity collapsed after the event.
- 14-day window: **DEAD_END** — Mean daily volume $20.02 over 14d is below the survival minimum $500 — trading activity collapsed after the event.

Pattern statistics for this signal's own outcomes: 2 evaluated window(s), 0 SURVIVED, 2 DEAD_END, 0 INCONCLUSIVE. Survival rate (conclusive outcomes only): 0.0% (Wilson 95% CI 0.0%–65.8%; n=2). Sample size is small — do not treat this rate as reliable.

## 5. Evidence Supporting the Finding

- Signal ID: 2; detection reproduced from point-in-time data: yes.
- Evidence JSON stored in SQLite (signals.evidence_json) records the exact inputs, thresholds, baseline, and calculation results.
- Raw API responses are preserved in the raw_responses table and data/raw/ for audit.
- Replay command: `atlas replay 2` (cutoff: 2025-12-31T00:00:00.000Z).

## 6. Uncertainties and Limitations

- Historical liquidity is not available from OHLCV backfill; VLR is null unless a liquidity snapshot was recorded at or before the event. Do not read a VLR into this report where none is stated.
- A high historical survival rate is not a prediction guarantee; sample sizes here are small and the market regime may differ.
- This report makes no BUY/SELL recommendation and no prediction. It describes what was observed and what happened after similar past events, nothing more.
- VLR was null at detection time: no liquidity snapshot existed at or before the event. See docs/METHODOLOGY.md — historical liquidity is not reconstructable from OHLCV.
