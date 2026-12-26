# Market Atlas

**Deterministic market intelligence for Solana token pools: find where turnover suddenly spiked without a price move, match it against history, and measure what actually happened next — every number reproducible from stored CoinGecko Onchain data and explicit rules.**

Market Atlas discovers overlooked Solana pools, reconstructs their trading history, detects *unusual turnover* events (volume ≥3× its baseline while price barely moves), finds comparable past events, and evaluates whether activity survived or died afterwards. It is an analytics and evidence tool: no trading, no price prediction, no BUY/SELL, no accumulation claims. An LLM may narrate a Field Report, but only from a validated deterministic payload — it computes nothing and every number in its text is checked against the payload.

![Market Atlas dashboard overview](docs/screenshots/dashboard-overview.png)

*Read-only dashboard over the stored SQLite database (live data, 14 Dec 2026).*

![Signal detail with evidence, historical matches, and Field Report](docs/screenshots/signal-detail.png)

*Signal #1 detail: metrics, point-in-time replay proof, historical matches with outcomes, and the stored LLM-narrated Field Report.*

## How it works

**DISCOVER → EXCAVATE → COMPARE → EVALUATE → REPORT**

1. **Discover** — pull trending + new Solana pools from CoinGecko Onchain (GeckoTerminal), filter by liquidity, ingest candidates.
2. **Excavate** — reconstruct daily and hourly OHLCV history per pool and detect `UNUSUAL_TURNOVER` events: volume acceleration ≥3× the baseline (the nearest 14 valid prior daily candles / 168 valid prior hourly candles — calendar gaps stretch the baseline span, which is stored with its start/end timestamps, while completeness is judged on the calendar window separately), |price change| <10%, calendar-window data completeness ≥0.8, and a volume/liquidity (VLR) gate with explicit states: `PASS` / `FAIL` (blocks) / `UNAVAILABLE` (no snapshot at/before the event — gate skipped, never counted as passed).
3. **Compare** — normalized-Euclidean pattern matching against earlier events of the same timeframe, **point-in-time by default** (candidates detected before the target only; `--retrospective` also includes later events and is labelled as not point-in-time evidence). A match needs ≥3 shared features; features missing on one side are never imputed and each adds a 1-standard-deviation missingness penalty, so dropping a feature can never inflate similarity. Same-pool overlapping events are excluded.
4. **Evaluate** — what happened after similar events: 7d/14d windows (daily) and 24h/72h windows (hourly) labelled `SURVIVED` / `DEAD_END` / `INCONCLUSIVE` under **atlas-eval/2.0.0**: post-event mean volume must be ≥ the pre-event baseline mean AND ≥ the $500 floor, plus the latest observed liquidity ≥ $1,000 where observed. The same ruler applies to signal, ordinary, and price-moved-spike control episodes alike (the legacy ≤1.4.0 ruler — % of event volume — is kept versioned in the DB, schema v6/v7, and is not comparable). Missing data is `INCONCLUSIVE`, never `DEAD_END`; a price rise alone is never `SURVIVED`.
5. **Report** — deterministic Markdown Field Reports from stored evidence, plus optional LLM narration validated number-by-number against the deterministic payload, with automatic fallback. Any signal can be **replayed** from point-in-time data only — no look-ahead — to prove the detection was knowable at the time.

## Live data (as of 25 Dec 2026, ~12:40 WIB, v1.9.0 honesty readout)

The database accumulates continuously via a 6-hourly scan. At the readout (`atlas honesty`, stored data only; backup `data/backups/market-atlas-20261225T053641Z.db`, integrity ok; schema migrated v7 with prospective enrollment registry, enrolled=0/excluded=0 — no genuinely prospective episode yet):

| Metric | Value |
|---|---:|
| Pools tracked | 186 |
| Candles stored | 79,081 (8,062 daily + 71,019 hourly) |
| Liquidity snapshots | 2,058 |
| Signals detected | 2,103 (141 daily in 105 chained episodes + 1,962 hourly) |
| Stored outcome rows | 8,066 (3,996 legacy atlas-eval/1.4.0 + 4,070 atlas-eval/2.0.0) |
| VLR states | PASS=139 · FAIL=0 · UNAVAILABLE=1,964 (coverage 6.6%; UNAVAILABLE = no fresh (<=7d) liquidity snapshot at/before the event, gate skipped, not passed) |

**Spike-detector acknowledgement: `UNUSUAL_TURNOVER` is a volume-spike detector. The price-stillness condition has no demonstrated added value beyond the volume spike itself; the edge, if any, is the spike. Headline comparator is therefore price-moved spikes. Lift vs ordinary candles is NON-HEADLINE: the pre-event-baseline ruler mechanically favours spike-selected groups (selecting event/baseline >= 3 selects depressed baselines), +22.4pp under a stationary-null oracle with no post effect at all.**

Estimand (v1.9.0, all groups symmetric): onset outcome of non-overlapping episodes separated by >= the evaluation window; ordinary controls sampled deterministically across calendar time (no dense chaining — v1.7.x ordinary episodes collapsed to ~the first eligible candle per pool, which is why the v1.7.0 ordinary numbers are superseded). Primary estimand predeclared: headline lift at the longest window.

| Window | Signal | Price-moved spike (headline comparator) | HEADLINE lift vs price-moved (pool-cluster CI; time-block CI) | Ordinary (non-headline) | Raw lift vs ordinary (mechanically biased) | Matched vs ordinary (NON-HEADLINE sensitivity, NOT selection-adjusted — uninterpretable, see below) |
|---|---:|---:|---:|---:|---:|---:|
| Daily 7d | 78.0% (n=100, pools=35) | 81.8% (n=137, pools=47) | -3.8pp [-12.0 to +4.8]; [-12.1 to +4.8] | 36.4% (n=868 sampled eps) | +41.6pp | +18.0pp (50 pairs, balance NOT achieved) — uninterpretable |
| Daily 14d (primary) | 80.2% (n=86, pools=34) | 77.1% (n=105, pools=43) | **+3.1pp [-6.4 to +13.5]; [-5.5 to +15.3]** | 41.1% (n=426) | +39.2pp | INSUFFICIENT (25 pairs; lift not printed) |
| Hourly 24h | 49.6% (n=446, pools=53) | 60.1% (n=238, pools=58) | -10.5pp [-18.3 to -2.0]; [-16.8 to -4.1] (both exclude 0) | 29.5% (n=1,837) | +20.1pp | -4.2pp (359 pairs, cap binding) — uninterpretable |
| Hourly 72h (primary) | 48.9% (n=272, pools=52) | 56.1% (n=164, pools=53) | **-7.2pp [-15.1 to +1.2]; [-14.5 to +0.9]** | 32.9% (n=601) | +15.7pp | -0.7pp (140 pairs) — uninterpretable |

Reading it plainly: daily headline lift straddles 0 at both windows; hourly headline lift is negative. **Matched-vs-ordinary is demoted to non-headline sensitivity and is NOT selection-adjusted**: accel support is disjoint by definition (signal >=3x, ordinary <3x), and under autocorrelated AR(0.7) log-volume nulls it manufactures +11.7pp (7d) / +12.5pp (14d) with CIs excluding 0 (+6.8/+8.6pp under a common AR shock), while headline vs price-moved stays ~zero in every null variant — live matched numbers above are uninterpretable as lift evidence, and post-match balance is NOT achieved (max |SMD| post 0.79-0.93 vs ordinary). **Prospective candidate (frozen 2026-12-24, enrollment registry schema v8): membership is fixed by a hash-chained registry row created by event+2d, hashing frozen rule+params+baseline/event inputs, with pool first-seen and input provenance <= event+1d; backfill/discovery-after-outcome and VLR-FAIL attempts are recorded excluded, outcome labels frozen with bounded-provenance fingerprints, any chain/input/freeze mismatch flagged/excluded, cross-arm separation >=14d, counts only below the bar — currently enrolled=0, INSUFFICIENT (`atlas prospective` enrolls then reads; scan/ingest/excavate/evaluate also enroll). Survivorship: only pools discovered before/during the event can enroll.** **Selection bias: pools enter from GeckoTerminal trending/new lists, so every rate here is conditional survival among pools visible enough to be discovered; pools that died before ever trending are never observed.** Measurements of the past under stated rules — not predictions, not BUY/SELL. Run `atlas honesty` for the full readout (balance tables, common support, strata, multiplicity count).

## How CoinGecko data is used

All market data comes from the public **CoinGecko Onchain / GeckoTerminal API** (`https://api.geckoterminal.com/api/v2`, keyless):

- `GET /networks/solana/trending_pools` and `/new_pools` — pool discovery
- `GET /networks/solana/pools/{address}` — pool detail, current liquidity (`reserve_in_usd`) snapshots
- `GET /networks/solana/pools/{address}/ohlcv/day` and `/ohlcv/hour` — historical candles (USD)

The client respects the free tier: ≥2.1s between calls, 15s timeout, exponential backoff on 429/5xx, response-size caps. **Every raw API response is preserved** (SQLite `raw_responses` table + JSON files under `data/raw/`, retention-capped at the newest 200 files this client created, tracked in a manifest — shipped/foreign files in `data/raw/` are never pruned, which is why the shipped set holds 251 files above the 200 cap) as an audit store — a working database with pools, candles, signals, and outcomes rebuilds deterministically from the shipped raw files with no API calls (`scripts/rebuild-db-from-raw.mjs`), which is what makes the demo reproducible from a fresh clone. (The rebuild is a subset of the live DB once retention pruning has rotated older raw files out; it reproduces the full pipeline, not every accumulated row.)

One discovery-phase finding shaped the design: **OHLCV carries no historical liquidity** — only the current reserve snapshot exists. So volume acceleration is the primary historical signal, and VLR is computed only when a real snapshot existed at or before the event; otherwise it is recorded as `null`, never estimated or proxied. Snapshots accumulate with each scan, so VLR coverage grows over real operation (VLR-acceleration coverage is reported live by `atlas honesty`; see Live data table above, dated).

## Architecture

- **TypeScript + Node ≥24**, built-in `node:sqlite` — zero native dependencies, no Docker/Redis/Postgres.
- **CLI-first** (`atlas` commands below, all `--json`-capable), minimalist **read-only web dashboard** secondary (`atlas serve`, GET-only API over stored data).
- **Deterministic core**: detection, matching, evaluation, confidence intervals, and replay are pure functions of stored data + `atlas.config.json` thresholds. Engine/evaluation versions are stamped on every signal/outcome.
- **LLM as narrator only**: receives a compact validated JSON payload (≤12,000 chars, no raw candles); output is validated against payload numbers (no invented figures, no BUY/SELL, no accumulation claims, six required sections); any failure falls back to the deterministic report and records why.
- **182 tests** (`node:test`), including audit-regression, migration, timeframe-isolation, statistical-validity oracles (stationary-null known-truth, optimal matching, frozen holdout, prospective tracker), and clean-clone demo tests.

## Quick start

```bash
node --version   # >= 24 (uses built-in node:sqlite, no native deps)
npm ci
npm test         # build + 182 tests
npm run demo     # reproducible demo: rebuilds DB from shipped data/raw, no API key needed
npm run build
node dist/src/cli.js init
node dist/src/cli.js scan --limit 5            # discover + ingest (respects ~30 req/min)
node dist/src/cli.js excavate <pool-address>   # detect historical signals
node dist/src/cli.js compare <signal-id>       # historical matches, point-in-time (add --retrospective for later events, labelled)
node dist/src/cli.js evaluate                  # outcomes, both timeframes by default (7d/14d daily, 24h/72h hourly)
node dist/src/cli.js replay <signal-id>        # point-in-time reconstruction proof
node dist/src/cli.js report <signal-id>        # deterministic Field Report
node dist/src/cli.js serve                     # read-only dashboard at http://127.0.0.1:3000
node dist/src/cli.js status
node dist/src/cli.js honesty                    # headline vs price-moved spikes, matched controls + balance, pool/time-block CIs, frozen holdout, strata, prospective, limits
node dist/src/cli.js prospective                # frozen prospective candidate tracker (INSUFFICIENT until its bar)
node dist/src/cli.js backup                     # VACUUM INTO data/backups/, integrity-checked
node dist/src/cli.js ingest <pool-address> --timeframe hour
node dist/src/cli.js excavate <pool-address> --timeframe hour
node dist/src/cli.js evaluate --timeframe hour # 24h / 72h outcomes
```

See [DEMO.md](DEMO.md) for the guided demo, [docs/METHODOLOGY.md](docs/METHODOLOGY.md) for the full method, [docs/API.md](docs/API.md) for CLI/config/API reference, [TEST-REPORT.md](TEST-REPORT.md) for verification evidence, and [CHANGELOG.md](CHANGELOG.md) for version history.

## Methodology honesty

- Signals mean *unusual turnover* — volume far above baseline with a small price move. That is **not** evidence of accumulation and says nothing about buyer/seller dominance; OHLCV alone cannot show that, and the reports say so.
- No price prediction, no BUY/SELL, no trading. Survival rates describe the past under explicit rules, with Wilson CIs and sample sizes attached.
- Missing data is never fabricated: incomplete history fails completeness gates or yields `INCONCLUSIVE`; historical liquidity is `null`, not estimated.
- `UNUSUAL_TURNOVER` is a **volume-spike detector**: price-stillness is unproven (headline lift vs price-moved spikes ~zero daily, negative hourly — see Live data). Ordinary-candle lift is non-headline because the baseline ruler mechanically favours spike-selected groups (+22.4pp stationary-null oracle). All groups use symmetric non-overlapping episodes (separation >= window); lift CIs are pool-cluster bootstraps (seed 20261224, 2000 reps) with a time-block sensitivity CI; "excludes 0" requires both. Similarity scores are explainable but low-information, and are flagged as such.
- Selection bias: pools are discovered via trending/new lists, so survival is conditional on discovery — pools that died before trending are never observed.
- Trending/new pools are often only days old; minimum-history gates skip them honestly instead of inventing history.

## Built during the hackathon

Market Atlas was started on **10 Dec 2026** for the Superteam × CoinGecko Long Tail hackathon and built in the open in this repo: MVP core (10 Dec), full MVP with LLM reports + dashboard (v1.1.0), an independent end audit (verdict REJECT) whose HIGH + MEDIUM findings were fixed in v1.2.0, and hourly-candle support in v1.3.0. It is a separate project with its own codebase. The live database has accumulated since 10 Dec via scheduled scans.

---

## Reference

### CLI

| Command | Purpose |
|---|---|
| `atlas init` | Initialize database + migrations |
| `atlas scan [--limit N] [--pages N] [--timeframe day\|hour]` | Discover trending + new pools, ingest candidates |
| `atlas ingest <pool-address> [--timeframe day\|hour]` | Fetch historical OHLCV for one pool (default daily) |
| `atlas excavate <pool-address> [--timeframe day\|hour]` | Detect historical UNUSUAL_TURNOVER signals |
| `atlas compare <signal-id> [--retrospective]` | Historical pattern matches, point-in-time by default (candidates detected before the target); `--retrospective` also includes later events, labelled not point-in-time evidence |
| `atlas evaluate [--timeframe day\|hour]` | Evaluate pending outcomes under atlas-eval/2.0.0 (daily 7d/14d, hourly 24h/72h; default both timeframes) |
| `atlas replay <signal-id>` | Reconstruct a signal from point-in-time data only |
| `atlas report <signal-id> [--llm] [--out file]` | Field Report (deterministic Markdown, or LLM-narrated with `--llm`) |
| `atlas serve [--port N] [--host H]` | Read-only web dashboard (default http://127.0.0.1:3000) |
| `atlas status [--timeframe day\|hour]` | Ingestion + database health, per-timeframe breakdown, headline (vs price-moved) control survival |
| `atlas honesty` | One-screen honesty readout: counts, VLR states/coverage, headline lift vs price-moved spikes, non-headline ordinary + sensitivity, matched lift with balance/common support, pool-cluster + time-block CIs, frozen-cutoff holdout, strata, prospective candidate, selection bias, limits |
| `atlas prospective` | Frozen prospective candidate tracker (daily spike + close above baseline mean close vs plain spikes, episodes on/after 2026-12-25 UTC; INSUFFICIENT, no numeric lift, until >=30 conclusive/side + >=10 pools/side) |
| `atlas backup [dest-dir]` | Consistent SQLite backup (VACUUM INTO + integrity check, default `data/backups/`) |
| `atlas export <signal-id> [--out file]` | Evidence as JSON (default) or Markdown (`.md` out) |

All commands accept `--json` for machine-readable output and exit non-zero on failure. `--timeframe` accepts only `day` or `hour` — anything else is a loud error. Compare/export/replay/report use the signal's own timeframe (a mismatched `--timeframe` on compare/export is rejected). Hourly and daily signals never mix in pattern matching. The database path can be overridden with `ATLAS_DB` (used by the demo for the separate fixture DB).

### LLM reports

Set `LLM_API_KEY` (and optionally `LLM_BASE_URL`, default `https://coarena.ai/api/v1`, and `LLM_MODEL`, default `gpt-6-luna`) to enable `atlas report <id> --llm`. The LLM receives only the compact validated JSON payload (signal metrics, matches, survival stats, Wilson CI, limitations) — never raw candles — and its text is validated against the payload numbers (no invented numbers, no BUY/SELL, no accumulation claims); any failure falls back to the deterministic report. Without a key the system is fully operational: `--llm` prints the deterministic report and says so. One live call was verified 2026-12-10 with gpt-6-luna via Coarena (free tier); the validated report is at `examples/llm-field-report-signal-1.md` and stored in the `reports` table.

### Configuration

`atlas.config.json` — all thresholds live here, not in engine code: `minLiquidityUsd` (1000), `minCandles` (15), `minCompleteness` (0.8), `baselineDays` (14), `volumeAccelMultiplier` (3), `vlrMultiplier` (3), `priceChangeCapPct` (10), `survivalMinLiquidityUsd` (1000), `survivalMinVolumeUsd` (500), `survivalRelativeVolumePct` (10 — **legacy ruler only**: % of event volume under atlas-eval ≤1.4.0; atlas-eval/2.0.0 survival is post-event mean ≥ pre-event baseline mean AND ≥ `survivalMinVolumeUsd` $500, so this value no longer gates current outcomes and is retained for versioned legacy rows/comparison), `evaluationWindowsDays` ([7, 14]), `dbBusyTimeoutMs` (5000), and per-timeframe period parameters under `timeframes` (day: baseline 14, windows [7, 14], minCandles 15; hour: baseline 168, windows [24, 72], minCandles 169 — the legacy daily fields are validated aliases of `timeframes.day`). Config values are validated on load: out-of-range, wrong-type, or null values fail loudly instead of being coerced (see [docs/API.md](docs/API.md)). No API keys are needed for the public GeckoTerminal API; none are stored anywhere in this repo.

### Data model

SQLite (`data/market-atlas.db`, **schema v6**, migrations in `src/db.ts`, canonical SQL in `migrations/001`–`006`): `pools` (unique network+address), `candles` (unique pool+timeframe+timestamp), `snapshots`, `signals` (unique pool+type+timeframe+detected_at), `outcomes` (unique signal+`window_periods`+`evaluation_version` since v6 — re-evaluating under atlas-eval/2.0.0 adds rows instead of overwriting legacy-ruler outcomes, so both rulers stay stored and comparable; `window_periods` = window in periods of the signal's timeframe; `input_fingerprint` = hash of the exact inputs the outcome was derived from, stale outcomes recompute on mismatch), `reports`, `raw_responses` (full API responses preserved for audit; raw JSON files also under `data/raw/`). UTC timestamps, foreign keys on, WAL mode, transactions for multi-row writes.

### Discovery-phase findings (verified live 2026-12-10, preserved; not the v1.7.0 Phase 0 statistics work)

1. **Historical liquidity does not exist in OHLCV.** Only the *current* `reserve_in_usd` snapshot is available. VLR (volume/liquidity) and its 14-day baseline therefore cannot be reconstructed from backfill. The engine computes VLR only when a liquidity snapshot existed at or before the event; otherwise VLR is `null` — never estimated, never proxied. Volume acceleration is the primary historical signal.
2. **Trending/new pools are often days old** (a top trending pool had 2 daily candles). The 60–90-day window is unattainable for them; the engine enforces minimum-history and completeness gates and returns INCONCLUSIVE honestly instead of inventing history.
3. **Public GeckoTerminal is keyless, ~30 req/min.** The client enforces ≥2.1s between calls, 15s timeout, exponential backoff on 429/5xx. A real OHLCV-shape bug was caught by the live smoke test (list nested under `data.attributes`) and fixed with a regression test.
4. The CoinGecko Pro Analyst key is alive but **expires 31 Dec 2026** — nothing in this build depends on it.

### Known limitations

- Survival (atlas-eval/2.0.0) requires post-event mean volume ≥ pre-event baseline mean AND ≥ the $500 floor, plus latest observed liquidity ≥ $1,000 where observed. Legacy-ruler outcomes (≤1.4.0, % of event volume) remain stored versioned (schema v6) and are not comparable to 2.0.0 rates.
- Price-stillness has no demonstrated added value: this is a volume-spike detector (daily headline lift vs price-moved spikes straddles 0, hourly negative — see Live data). Raw lift vs ordinary candles is mechanically biased upward by the baseline ruler (+22.4pp under a stationary null) and is never headlined; matched-vs-ordinary is non-headline sensitivity, NOT selection-adjusted (AR(0.7) null manufactures +11.7/+12.5pp), live numbers uninterpretable.
- VLR is UNAVAILABLE for most historical signals (1,936/2,083 at 24 Dec 2026) unless a liquidity snapshot existed at or before the event; snapshots accumulate over real operation. Coverage/states in the Live data table are dated — run `atlas honesty` for current.
- Matched controls: optimal-within-retained-graph (not greedy) assignment within exact liquidity/age strata (unknown only matches unknown, never claimed same-band; snapshots older than 7d are unknown), calipers on baseline volume/accel/pre-trend, volatility balanced and reported, <=30d apart, same-pool controls separated by > baseline+window. Pre/post balance (SMD), match/discard rates and common support are printed; matched lift describes the matched subset only, and residual imbalance remains (daily post-match max |SMD| 0.79-0.93, balance NOT achieved). Regime is proxied by time proximity + time-block CI only — no market-regime series exists in stored data yet.
- Minimum-sample policy: lifts with <30 conclusive episodes per side or <10 pools per side are INSUFFICIENT, the lift is not printed numerically, and strata below the same bar print no rate. Multiplicity is counted per window; only the predeclared primary (headline, longest window) is headlineable.
- Hourly history caps at ~1000 candles/pool (~41 days); pools younger than 169 hours cannot be excavated hourly.

### Layout

```
src/          config, timeframe, db+migrations, gecko client, features, engine, matches, replay, report, llm, web, cli, evaluate, stats (episodes/3-group controls/matched/bootstrap/honesty), backup
tests/        node:test suites + deterministic fixture generator
scripts/      demo.sh, load-fixture.mjs (labelled simulated data, separate DB), rebuild-db-from-raw.mjs (rebuild a working DB from shipped data/raw, no live API calls)
web/          index.html (static single-page dashboard, no build step)
docs/         API.md, METHODOLOGY.md, screenshots/
examples/     live evidence + Field Reports (signal #1: deterministic + LLM-narrated), fixture evidence + report
migrations/   001_initial_schema.sql, 002_hourly_timeframe.sql, 003_excavation_log.sql, 004_outcome_fingerprint.sql, 005_excavation_candle_fingerprint.sql, 006_versioned_outcomes.sql
```

### Acceptance status (2026-12-26, v1.10.0 — v1.9.0 re-audit REJECT fix)
Re-audit of v1.9.0 (`a8260a6`, REJECT, H-2 residual: prospective label/membership/arm could change silently after enrollment) fixed by mechanism: hash-chained enrollment registry + frozen outcome labels with bounded-provenance fingerprints (schema v8, migration 008), enrollment deadline tightened to event+2d, VLR-FAIL recorded excluded, readout re-verifies every registry field/arm/separation/chain; unkeyed-chain scope stated honestly with chain heads exported for external anchoring. F-A2 rate gating now applies in JSON + web at the same min-n bar, multiplicity is a true lift+rate count. Live 26 Dec ~14:48 WIB: registry enrolled=0/excluded=1 INSUFFICIENT; headline daily -2.8/+4.5pp (CIs include 0), hourly -9.7/-7.5pp. Tests: 182/182. Local only, not pushed. Validator residuals remain operator-accepted and untouched.

### Acceptance status (2026-12-25, v1.9.0 — v1.8.0 re-audit REJECT fix)
Re-audit of v1.8.0 (`44542e5`, REJECT, 2 HIGH) fixed by mechanism: matched-vs-ordinary demoted everywhere to non-headline sensitivity with quantified autocorrelation warning (AR(0.7) oracle in-suite; live matched uninterpretable, balance NOT achieved and claim withdrawn); prospective tracker rebuilt as enrollment registry (schema v7, migration 007: rule/params/input hashed, provenance <= event+1d, enrollment before 7d outcome, backfill excluded, hash-mismatch flagged, cross-arm 14d separation, counts only below bar, survivorship caveat). Mediums: frozen/hashed prospective params, counts-only, cap disclosure, global-shock CI caveat + time-CI required for sufficiency, future/backfilled snapshot provenance, true multiplicity + rate gating, web survival per timeframe+window never pooled, standard pooled-SD SMD, eligible-only caliper SD. Lows: demo SIGPIPE fixed, `--version`/`-v`, docs push-state, ack truncation. Live 25 Dec ~12:40 WIB: headline daily -3.8/+3.1pp (CIs include 0), hourly -10.5/-7.2pp; registry enrolled=0 INSUFFICIENT. Tests: see TEST-REPORT. Pushed to GitHub 2026-12-25 (`a8260a6`). Validator residuals remain operator-accepted and untouched.

### Acceptance status (2026-12-24, statistical-validity round v1.8.0)

Re-audit of v1.7.1 (`b4d68f2`, REJECT: Phase 0 claims failed known-truth oracles) fixed by mechanism: ordinary controls are non-overlapping sampled episodes across calendar time (H-1 dense-chaining collapse removed, sensitivity shown); headline comparator is price-moved spikes everywhere, ordinary lift demoted with quantified mechanical bias (+22.4pp stationary-null oracle, reproduced in-suite with ~zero adjusted/headline lift) (H-2); matched controls are optimal assignment with exact unknown strata, 7d snapshot recency, pre/post balance + common-support reporting (H-3); symmetric estimand, same-pool separation > baseline+window, time-block CI sensitivity, per-side pool gates + degenerate-CI handling, frozen-cutoff holdout with purge/embargo (replaces median-split walk-forward), compare outcomes hidden until elapsed by target time, single baseline vintage + future-`ingested_at` clamp, VLR-FAIL spikes in no control group, controls from all candle pools, multiplicity/insufficient-lift/strata gates, ruler as a function of stamped evaluation version everywhere, web overview ruler-filtered. Function upgrade: spike-detector acknowledgement on every surface; prospective candidate tracker frozen 2026-12-24 (episodes on/after 2026-12-25 UTC, INSUFFICIENT at n=0, never headline before its bar). Live headline (24 Dec 2026 ~21:15 WIB, backup first, 0 label flips, legacy byte-identical): daily 14d +3.3pp (CIs include 0), hourly 72h -7.9pp; ordinary demoted. Tests: 169/169, 0 skipped. Pushed to GitHub 2026-12-25 (`44542e5`). Validator residuals A-3/A-5/A-6/A-8/A-9 remain accepted by the operator and untouched.

### Acceptance status (2026-12-24, Phase 0 statistical foundation v1.7.0; superseded statistically by v1.8.0 above)

Phase 0 (GPT-review roadmap): atlas-eval/2.0.0 pre-event-baseline ruler (post-event mean ≥ pre-event baseline AND ≥$500 floor, liquidity rule kept; legacy outcomes versioned, schema v6), three episode-clustered groups (signal / ordinary / price-moved spike), matched controls (same pool, ≤30d, same liquidity/age band where known, min separation = longest window), pool-cluster bootstrap lift CIs (seed 20261224, 2000 reps), walk-forward median split, VLR/liquidity/age strata, minimum-sample policy (≥30 conclusive episodes/side + ≥10 pools else INSUFFICIENT), compare point-in-time by default (`--retrospective` labelled), matchPatterns ≥3 shared features + missingness penalty, baseline contract (nearest N valid prior candles, stored timestamps/span, calendar completeness), VLR states PASS/FAIL/UNAVAILABLE. Live headline (24 Dec 2026 ~13:45 WIB, see Live data): signal beats ordinary (daily +31.8/+42.2pp, CIs exclude 0; hourly +12.9pp CI includes 0 / +17.3pp excludes 0) but does NOT beat price-moved spikes (daily −3.9/+1.4pp, CIs include 0; hourly −12.3/−9.2pp, CIs exclude 0; matched hourly also negative) — price-stillness adds no demonstrated value beyond the volume spike; the edge is the spike. Selection bias stands. Tests: 156. Pushed to GitHub 2026-12-24 (v1.7.1 head `b4d68f2`); ordinary-episode and matched numbers in this paragraph are superseded by v1.8.0 (dense-chaining collapse + mechanical bias, see above).

### Previously (2026-12-24, validator residual fix v1.6.1)

Re-audit of v1.6.0 (`8dbff0f`, PASS WITH WARNINGS, no HIGH; data-integrity family closed) residuals fixed at mechanism level: LLM validator V-1..V-6 (headings judged like body, non-Latin scripts fail closed, payload strings never seed vocabulary/numbers — identifiers only in subject position, percents/fractions trace to their semantic role only, double/twice/triple trace to observed acceleration, threshold citation requires threshold syntax not proximity), plus LOWs (stale label marked on every human surface incl. LLM payload, revision recency monotonic within finality class, excavation coverage candle fingerprint schema v5, rebuild filename calendar/future validation, hash-bound raw manifest, no-skip gate on runner counts). Tests: 149/149 pass, 0 skipped/todo. Pushed to GitHub 2026-12-24 (included in `b4d68f2`). Under the then-current legacy ruler the null baseline beat the signal at every window (superseded by the v1.7.0 fair-ruler readout above); thresholds untouched.

### Previously (2026-12-24, residual fix v1.6.0)

Re-audit of v1.5.0 (`4a313c4`, PASS WITH WARNINGS, no HIGH) residuals fixed at mechanism level: provenance (partial-observed candles never final on any path — rebuild stamps fetch time from raw filenames, live ingest stamps fetch-start, partial revisions never overwrite final rows, compare/replay use final-observed filtering), stale state (outcome input fingerprints, schema v4 — any candle/snapshot/threshold revision recomputes stored outcomes; insufficient-history excavate retracts; stale signals excluded from raw and null; excavation coverage freshness), LLM validator redesigned as a sentence-level allowlist (anything outside safe descriptive patterns over payload facts falls back to the deterministic report; unicode-normalized; every quantitative expression must trace to the payload), plus LOW residuals (manifest-only raw prune, fixture/rebuild guards over all tables, private-IP base URLs rejected, web rate limit, future candles rejected, test-skip fails the suite). Live: backup first, re-excavate retracted 0 stale, evaluate stamped all outcome fingerprints (outcomes 3,761 → 3,767 from newly elapsed windows), elapsed windows missing an outcome 0. Shipped-raw rebuild re-measured under v1.6.0: 29 pools / 13,971 candles / 106 snapshots / 526 signals (24 daily + 502 hourly) / 1,051 outcomes at measurement time (1,052 by later that day as another window elapsed; the script prints exact counts), signal #1 reproduced, 51 partial-observed candles stay non-final. Null baseline still beat the signal at every window under the legacy ruler then in force (superseded by v1.7.0 above). Tests: 130/130 pass. Pushed to GitHub 2026-12-24 as commit `8dbff0f`.

### Previously (2026-12-23, comprehensive fix v1.5.0)

Full audit round 2 (`4f14be5`) fixed at mechanism level, not by enumerating triggers: candle finalization (upsert revisions; detection/evaluation/statistics use only final-observed periods — period elapsed AND observed after its end), evidence integrity (stale-signal retraction, evidence-change outcome invalidation, replay judged under stored thresholds with config drift reported, corrupt-row isolation), statistics honesty (null baseline in signal pools only with would-be signals excluded, same-rules recomputed lift, excavation coverage, null-liquidity is not an observation, distinct-period completeness), LLM validator as claim/number mechanism, ingestion/CLI/config robustness, web hardening. Live repair (backup first): 363 daily + 882 hourly frozen-partial candles across 155/153 pools re-fetched, 431 + 868 candle values revised, 8 hourly signals retracted, signals 1,786 → 1,854 after deeper history, outcomes 3,484 → 3,551, elapsed windows missing an outcome 0. Null baseline still beat the signal at every window under the legacy ruler then in force — reported as-is, thresholds untouched (superseded by v1.7.0 above). Tests: 107/107 pass. Pushed to GitHub 2026-12-23 as commit `4a313c4`.

### Previously (2026-12-23, statistics + ops v1.4.0)

Post-hackathon upgrade (Superteam Long Tail closed 22 Dec, no win): audit LOWs L2/L7/L8/L9/L16 fixed, episode clustering + null baseline + selection-bias statements everywhere survival is shown, `atlas backup` + `atlas honesty`. Live: backup taken first (35,168,256 bytes, integrity ok), then evaluate computed **864 previously-capped hourly outcome windows** (670 SURVIVED · 170 DEAD_END · 24 INCONCLUSIVE; daily nothing pending) — outcomes 2,619 → 3,483, elapsed windows missing an outcome now 0. Null baseline beat raw signal survival at every window under the legacy ruler then in force — reported as-is, not tuned away (superseded by v1.7.0 above). Tests: 96/96 pass. Pushed to GitHub 2026-12-23 as commit `4f14be5`.

### Previously (2026-12-12, hourly support v1.3.0)

Hourly live verification passed: 5,221 hourly candles ingested across the 8 live pools, 184 hourly signals excavated, 345 hourly outcome windows evaluated (85.8% survival, conclusive), daily data verified byte-identical before/after (daily outcomes still stamped atlas-eval/1.1.0 — not churned by the 1.2.0 bump). Tests: 88/88 pass. `npm run demo` verified from a clean copy (rebuild reproduces the live DB incl. hourly rows, exit 0).

#### Previously (2026-12-10, audit-fix v1.2.0)

Live smoke test passed: 8 pools, 565 candles, 5 real UNUSUAL_TURNOVER signals, 10/10 outcome windows evaluated, replay reproduces signal #1, compare + report + export all work. Tests: 78/78 pass (38 at v1.1.0 + 40 new regression tests for the audit fixes; an earlier doc revision wrongly said 37/+41 — corrected after the v1.4.0 audit executed the base suite). One live LLM call verified (gpt-6-luna via Coarena free tier, request `chatcmpl-foYEU0et5HoKRsoJiu7rizWs`, validation 0 issues). `atlas serve` smoke-tested (overview + signal + report endpoints, index 200). The v1.1.0 end audit (verdict REJECT) is addressed in v1.2.0: H1/H2 + all MEDIUMs fixed, live DB re-excavated and re-evaluated under engine/eval 1.1.0 — the 5 signals are unchanged (identical evidence, only the version stamp moved) and all 10 outcomes remain SURVIVED under the stricter relative rule. `npm run demo` verified from a clean copy of the tree (no `data/*.db`): the live DB rebuilds from shipped `data/raw/*.json` and the demo exits 0. Full detail: [TEST-REPORT.md](TEST-REPORT.md).
