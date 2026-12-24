# Methodology

All calculations are deterministic TypeScript. Given identical input data, engine version, and configuration, the engine returns identical features, signals, matches, outcomes, and statistics. No LLM is involved in any number in this MVP.

## Timeframes

Two candle resolutions are supported: **daily** (`day`, 86400s periods) and **hourly** (`hour`, 3600s periods). Every period-based parameter is expressed in periods of the signal's timeframe:

| Parameter | Daily | Hourly |
|---|---|---|
| Baseline | 14 periods (14 days) | 168 periods (7 days of hours) |
| Evaluation windows | 7 / 14 periods (7d / 14d) | 24 / 72 periods (24h / 72h) |
| Minimum candles to excavate | 15 | 169 |
| Overlap exclusion | same pool within 14 days | same pool within 168 hours |

Hourly rationale: the API caps hourly history at ~1000 candles per pool (~41 days). A 336h (14-day) baseline plus a 72h evaluation window would consume 408 of those candles before a single signal could be both detected and evaluated, leaving little excavation room; a 168h baseline (one week of hours, still long enough to average out intraday cycles) balances depth vs coverage. Thresholds are identical across timeframes (volume acceleration 3x, VLR acceleration 3x, |price change| < 10%, completeness ≥ 0.8, survival $500 floor + 10% relative + $1000 liquidity) — there is no evidence yet that hourly turnover needs different bars, and inventing separate thresholds without data would be tuning, not methodology. Hourly and daily signals **never mix**: match candidates, overlap exclusion, and evaluation are restricted to the target signal's timeframe, because a 24h outcome and a 7d outcome are not comparable observations. Invalid timeframe values fail loudly everywhere; they are never coerced to daily.

## Features (per candle, either timeframe)

Computed in `src/features.ts`, oldest-first:

- **Price change %** (per period) = (close − open) / open × 100. Null when open is 0.
- **Volatility %** = (high − low) / open × 100.
- **Rolling volume baseline** = mean period volume of the previous N valid candles (N = 14 daily, 168 hourly), **excluding the current candle**. A candle never enters its own baseline.
- **Volume acceleration** = current volume / volume baseline. Null when the baseline is 0 or missing.
- **VLR** = period volume / observed liquidity, **only when a liquidity snapshot with timestamp ≤ the candle's timestamp exists**. Snapshots are point-in-time: a snapshot recorded today is never used for a candle from last month. No snapshot ⇒ VLR is null, never estimated.
- **VLR baseline / VLR acceleration**: same rule applied per prior candle (each prior candle uses the snapshot valid at *its* time).
- **Data completeness** = candles present / candles expected over the **calendar window ending at the candle** (event period + N prior periods = N+1 periods inclusive; 15 calendar days daily, 169 hours hourly). Gaps count as missing; missing candles are never zero-filled; candles before the window start do not count. (v1.1.0 sliced the last 15 candles by index and derived the expected count from their span, which under-counted completeness when the history was gapped — fixed in v1.2.0, audit H2; generalized to hourly periods in v1.3.0.)

## Signal: UNUSUAL_TURNOVER

A candle is a signal when **all** of these hold (thresholds from `atlas.config.json`):

1. ≥ N prior valid candles exist (14 daily, 168 hourly).
2. Volume acceleration ≥ `volumeAccelMultiplier` (default 3x).
3. |price change| < `priceChangeCapPct` (default 10%).
4. Data completeness ≥ `minCompleteness` (default 0.8).
5. VLR acceleration ≥ `vlrMultiplier` (default 3x) **when VLR data exists**; when it does not, this check is recorded as skipped (`vlrPass: null`), never as a pass or a fail. **The VLR check gates the signal**: `vlrPass === false` blocks it (v1.2.0, audit H1 — in v1.1.0 the check was computed and stored but never applied to the gate).

The signal means *unusual turnover*: volume far above its recent baseline while the price barely moved. It is **not** accumulation, **not** buying pressure, and says nothing about buyer/seller dominance — OHLCV alone cannot show that. The exact inputs, thresholds, baseline, and per-check results are stored in `signals.evidence_json`.

## Pattern matching

For a target event, every other stored signal **of the same timeframe** is a candidate, except the target itself and windows overlapping it (same pool, detected within one baseline window: 14 days daily, 168 hours hourly). Each event is a feature vector: log₁₀(volume acceleration), price change %, volatility %, log₁₀(VLR acceleration) where available. Distance is **normalized Euclidean distance** (true Euclidean since v1.4.0, audit L9 — earlier versions reported RMS, which inflated similarity; scaling excludes the target from the candidate population since v1.4.0, audit L8): each feature is scaled by the candidate population's standard deviation, and features missing on either side are **excluded from the comparison and named in the explanation — never imputed**. Similarity = 1 / (1 + distance), in [0, 1]. The explanation string states the distance, the shared features, and any exclusions, so any match can be audited by hand.

## Outcome evaluation (daily 7d/14d, hourly 24h/72h)

Evaluated only once a window has fully elapsed. Rules, in order:

1. **INCONCLUSIVE** — fewer than `minCompleteness` of the expected candles are present in the window. Missing data is never classified as failure.
2. **DEAD_END** — mean period volume in the window < `survivalMinVolumeUsd` (activity collapsed), *or* mean period volume < `survivalRelativeVolumePct`% of the event-period volume (activity collapsed relative to the event, even if it cleared the absolute floor — v1.2.0, audit M-SURV), *or* the latest observed liquidity in the window < `survivalMinLiquidityUsd`. The mean must clear BOTH volume thresholds. Note the $500 absolute floor is per period, so it is a much weaker bar hourly ($500/hour) than daily ($500/day); the 10% relative rule is the discriminating threshold at hourly resolution.
3. **SURVIVED** — otherwise. If no liquidity observations exist in the window, survival is judged on activity only and the reason says so. A price rise alone never produces SURVIVED: price is not an input to this evaluation at all.

Each window is stored separately (`outcomes` table, `window_periods` in periods of the signal's timeframe) with its `evaluation_version`. Evaluations use only candles/snapshots of the signal's timeframe with timestamps in (event, event + window] — never data from before the event as evidence about its future. **Re-evaluation:** `atlas evaluate` recomputes an outcome whose stored `evaluation_version` differs from the configured one, and leaves current-version outcomes untouched — so a rule change (e.g. atlas-eval/1.1.0) is applied to already-evaluated signals on the next run instead of being silently skipped (v1.2.0, L3 mechanism). One explicit equivalence: atlas-eval/1.2.0 (v1.3.0) added hourly evaluation with **identical daily rules**, so daily outcomes stored under atlas-eval/1.1.0 are not churned by the version bump. Re-running detection (`atlas excavate`) likewise refreshes a stored signal's evidence in place (same id) instead of keeping the stale row.

## Pattern statistics

Counts of SURVIVED / DEAD_END / INCONCLUSIVE, survival rate computed on **conclusive outcomes only**, and a **Wilson 95% confidence interval** (z = 1.96) for that rate. Coverage = conclusive / total. Reports state the sample size and warn explicitly when n < 10. A high survival rate is not a prediction guarantee.

### Episodes and null baseline (v1.4.0)

Raw signal outcomes are **not independent observations** — hourly signals cluster in volatile episodes, so a Wilson interval over raw outcomes is too optimistic. Two deterministic corrections are reported wherever survival is shown (`atlas status`, `atlas honesty`, Field Reports, web overview):

- **Episodes**: signals from the same pool + timeframe chained by detection gap (hourly: ≤24h between consecutive signals; daily: ≤7d, the shortest daily evaluation window) form one episode. Chaining means an episode can span longer than one gap. The episode's outcome is its first member's outcome with a recomputed result (usually the first signal — the onset is the observation; the fallback keeps an episode counted instead of silently dropping it when the first member's window has not elapsed). Episode survival is the defensible sample size.
- **Null baseline**: the identical survival rules ($500 floor AND 10% of the event candle's volume, plus the liquidity rule where snapshots exist) applied to **every eligible non-signal candle in pools that have signals in that timeframe** — eligible meaning ≥ baselinePeriods prior final candles, completeness ≥ `minCompleteness`, window fully elapsed, and current detection logic does not fire on that candle (a would-be signal is never a null candle). Signal and null survival are **both recomputed under the current config**, so lift is always a same-rules comparison; excavation coverage is printed with the rates. No sampling, no cap. Lift = signal (or episode) survival minus null survival, in percentage points. Caveats, stated in the output: null candles overlap each other and signal windows (base-rate comparator, not a clean control group), and the comparison is partly mechanical — an ordinary candle's 10%-of-event bar is far lower than a spike signal's, so negative lift does not prove the signal is harmful.

**Selection bias**: pools enter the database from trending/new lists, so every survival rate is **conditional survival among discovered pools** — pools that died before ever trending are never observed. This statement is printed wherever a survival headline appears.

## Evidence replay

`atlas replay <signal-id>` re-runs detection using only rows with timestamp ≤ the signal's `detected_at` (point-in-time cutoff). Historical matches are restricted to same-timeframe events strictly before the cutoff, with the same overlap exclusion as `compare` (same-pool signals within one baseline window of the target are excluded — v1.2.0, audit M4; generalized to hourly in v1.3.0), and a match's outcome is shown only if its full evaluation window had elapsed by the cutoff ("not yet known at detection time" otherwise). Tests inject a huge future candle and assert the replay is byte-identical.

## LLM synthesis (Phase 5)

The LLM is a narrative layer only, never the analytical authority. It receives the compact payload described in `docs/API.md` (aggregates and stored outcomes — never raw candles), narrates the six-section Field Report, and its text is validated against the payload: every number must be traceable to the payload (a number is allowed only as a payload value or a derivation the validator computes from payload values; unit-qualified numbers must match the payload value for that unit — "7x" fails even though 7 is a payload window value, because 7 is not an acceleration), all six sections must be present **as Markdown headings in the documented order** (narrative prose containing "after" never satisfies a section), the signal ID must be cited, and BUY/SELL recommendations (including bare verdicts such as "Recommendation: BUY", "Verdict: SELL", "This is a buy."), accumulation claims, and predictions are rejected. Confidence (survival rate, Wilson CI) is computed deterministically by the engine and passed in; the LLM may explain it but cannot change it. Any provider error or validation failure falls back to the deterministic Markdown report, and the fallback reason is recorded in the `reports` table. The system is fully operational with no LLM key configured.

## Web interface (Phase 7)

`atlas serve` exposes stored data read-only (see `docs/API.md`). The dashboard shows overview totals, survival statistics, recent investigations, and per-signal detail (metrics, evidence timeline, matches, outcomes, Field Report). It runs no calculations of its own: counts are database reads and matches reuse the CLI's shared matching path. The report endpoint serves the latest **LLM** (non-fallback) report when one exists and falls back to the latest deterministic row only when no LLM report exists — so a no-key `--llm` fallback can never shadow a validated live LLM report (v1.2.0, audit W1).

## Known limitations (updated for v1.6.0, 2026-12-24)

- **Relative survival rule — applied in v1.2.0.** `survivalMinVolumeUsd` ($500) is now a secondary minimum alongside the relative rule (mean window volume ≥ 10% of event-day volume, `survivalRelativeVolumePct`). The live run's 10 windows were re-evaluated under atlas-eval/1.1.0 and all remain SURVIVED (post-event means ran 15.6–77.7% of event-day volume; closest margin: signal #1, 14d, 15.6% vs the 10% bar), so the stricter rule did not flip any recorded outcome. The $1000 liquidity rule is unchanged.
- **VLR is null for most historical signals** until snapshots accumulate over real operation; `atlas honesty` reports VLR-acceleration coverage (the gate actually applied). A null-liquidity snapshot is not an observation and never masks an earlier real one.
- **Match population is clustered.** Hourly signals cluster in volatile episodes (see episode counts in `atlas honesty`); the overlap exclusion only removes same-pool candidates, it does not de-cluster the population — episode rates are the defensible sample size.
- **Hourly history is short.** ~1000 hourly candles per pool (~41 days) caps hourly excavation; pools younger than 169 hours cannot be excavated hourly at all (3 of the 8 live pools on 2026-12-12). Structure inside one hour remains invisible.
- **GeckoTerminal history caps at ~6 months daily / ~41 days hourly** (limit 1000 candles per call either way); pools older than that cannot be fully backfilled from this source.

- **Null baseline beats the signal (live, 2026-12-24).** Null-baseline survival exceeds raw signal survival at every window (daily 7d: null 98.4% vs raw 92.2%; hourly 72h: null 88.0% vs raw 81.5%, episodes 74.7%; 1,840 hourly signals in 438 episodes). Partly mechanical (see above), partly selection: these pools generally stay active. The honest claim is now "unusual turnover events are followed by continued activity at rates below the pools' own base rate under an event-relative survival definition" — not that the signal predicts survival.

## Candle finalization, provenance, and evidence integrity (v1.5.0, hardened v1.6.0/v1.6.1)

A period candle is evidence only once its period has fully elapsed. In-progress candles may be stored, but detection, evaluation, and statistics ignore them; re-ingest **upserts revisions**, so a partial candle first seen mid-period converges to its finalized values instead of freezing (the v1.4.0 audit's H-1: 363 daily + 882 hourly live candles had been frozen partial). `atlas repair` re-fetches OHLCV for affected pools, re-excavates (retracting signals current detection no longer produces, with their outcomes/reports), and re-evaluates. Evidence refresh invalidates dependent outcomes; replay judges reproduction under the thresholds stored in the evidence and reports config drift separately; corrupt evidence rows are isolated per-signal and reported, never blocking evaluation. Completeness counts distinct aligned calendar periods only — off-grid candles are rejected at ingest and ignored by the engine. Provenance (v1.6.0): a candle is final-observed only if it was fetched at/after its period end — live ingest stamps fetch-start, rebuild stamps the raw file's fetch timestamp, and a partial-observed revision never overwrites a final-observed row, so no path can launder a mid-period snapshot into final evidence. Outcomes carry input fingerprints; any input revision recomputes them, and every human surface (compare/replay/report/web/LLM payload) marks a stale stored label instead of presenting it as current. Candle revisions are recency-monotonic within a finality class; excavation coverage carries a final-candle fingerprint (schema v5), so revising an existing candle stales coverage. Rebuild filename timestamps are calendar-validated and future-dated names are rejected (provenance is filename trust within those bounds; the raw dir is operator-local). The LLM validator is a sentence-level allowlist over payload facts — headings included, non-Latin scripts fail closed, payload strings never seed vocabulary/numbers, percents trace to their semantic role, threshold citation requires threshold syntax — anything outside safe descriptive patterns falls back to the deterministic report. VLR spec note: an event-only snapshot (no baseline) yields `vlrPass=null` and the signal emits ungated; a single prior observation gates at full strength — both documented, coverage reported by `atlas honesty`.
