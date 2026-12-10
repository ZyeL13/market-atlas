> LLM-narrated Field Report — model `gpt-6-luna` (via Coarena, free tier, request chatcmpl-foYEU0et5HoKRsoJiu7rizWs, 2026-12-10), prompt `llm-field-report/1.0`. All numbers below come from the deterministic engine and were validated against its payload; the LLM only narrated them. Confidence was computed deterministically, not by the LLM.

## 1. Investigation Summary

Signal #1 is an unusual-turnover signal for TripleT / SOL on Solana, dated 2026-10-24. It records elevated volume relative to baseline alongside a small daily price move. This is an observation of turnover, not evidence of accumulation or buyer/seller dominance.

## 2. What Was Observed

Daily volume was $878953.8773970879 against a 14-day baseline of $204393.78975051836; volume acceleration was 4.3002963958441836. Daily price change was -0.025449561977012175, and volatility was 20.538840885324987. Completeness was 1.

VLR is null: no liquidity snapshot existed at or before the event, so VLR could not be computed. It was not estimated.

## 3. Historical Comparisons

The payload lists matches dated 2026-10-17, 2026-07-20, and 2026-10-20, with similarity values of 0.5719302572258683, 0.41816173222439434, and 0.3285111800459207, respectively. VLR acceleration was excluded from each comparison because it was missing; the comparisons used 3 shared features.

## 4. What Happened After Similar Events

The 2026-10-17 match was marked SURVIVED at 7 days; its 14-day outcome is missing. The 2026-07-20 match was marked SURVIVED at both 7 and 14 days. No outcomes are recorded for the 2026-10-20 match.

For Signal #1, the 7-day and 14-day outcomes are both SURVIVED, judged on activity because no liquidity observations existed in either window. These outcomes do not establish anything about liquidity.

## 5. Evidence Supporting the Finding

The engine recorded unusual turnover because volume was far above its 14-day baseline while the daily price move stayed small. The payload’s historical pattern statistics show a survival rate of 1, with a Wilson 95% confidence interval of 0.3423719528896193 to 1.

## 6. Uncertainties and Limitations

The historical statistics are based on 2 samples, so the survival rate is unreliable. The confidence interval is wide. The payload also cautions that the absolute survival thresholds are easily cleared at the volumes in this dataset, so SURVIVED outcomes discriminate weakly. Historical liquidity is unavailable from OHLCV backfill, and daily resolution leaves intraday structure invisible.
