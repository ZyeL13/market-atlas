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
4. **Evaluate** — what happened after similar events: 7d/14d windows (daily) and 24h/72h windows (hourly) labelled `SURVIVED` / `DEAD_END` / `INCONCLUSIVE` under **atlas-eval/2.0.0**: post-event mean volume must be ≥ the pre-event baseline mean AND ≥ the $500 floor, plus the latest observed liquidity ≥ $1,000 where observed. The same ruler applies to signal, ordinary, and price-moved-spike control episodes alike (the legacy ≤1.4.0 ruler — % of event volume — is kept versioned in the DB, schema v6, and is not comparable). Missing data is `INCONCLUSIVE`, never `DEAD_END`; a price rise alone is never `SURVIVED`.
5. **Report** — deterministic Markdown Field Reports from stored evidence, plus optional LLM narration validated number-by-number against the deterministic payload, with automatic fallback. Any signal can be **replayed** from point-in-time data only — no look-ahead — to prove the detection was knowable at the time.

## Live data (as of 24 Dec 2026, ~13:45 WIB, v1.7.0 Phase 0 honesty readout; packaging-time figures were 14 Dec)

The database accumulates continuously via a 6-hourly scan. At the readout (`atlas honesty`, stored data only):

| Metric | Value |
|---|---:|
| Pools tracked | 177 |
| Candles stored | 78,107 (8,018 daily + 70,089 hourly) |
| Liquidity snapshots | 1,955 |
| Signals detected | 2,083 (141 daily in 105 episodes + 1,942 hourly in 460 episodes) |
| Stored outcome rows | 7,992 (versioned by evaluation ruler, incl. legacy ≤1.4.0 rows; elapsed windows missing an outcome: 0) |
| VLR states | PASS=147 · FAIL=0 · UNAVAILABLE=1,936 (VLR-acceleration coverage 147/2,083, 7.1%; UNAVAILABLE = no liquidity snapshot at/before the event, gate skipped, not passed) |
| Field Reports stored | 12 |
| Raw API responses preserved | 1,000 (retention cap) |

**Phase 0 survival headline (atlas-eval/2.0.0, episode-clustered, recomputed same-ruler for all three groups): the signal beats ordinary candles but does NOT beat price-moved spikes — price-stillness adds no demonstrated value beyond the volume spike; the edge is the spike.**

| Window | Signal episodes | Ordinary episodes | Price-moved-spike episodes | Lift vs ordinary (pool-cluster bootstrap 95% CI) | Lift vs price-moved |
|---|---:|---:|---:|---:|---:|
| Daily 7d | 78.0% (n=100/105) | 46.2% (n=39/40) | 81.9% (n=116/123) | +31.8pp [+11.2 to +54.2] | −3.9pp [−12.6 to +5.2] |
| Daily 14d | 78.1% (n=96/105) | 35.9% (n=39/40) | 76.8% (n=99/123) | +42.2pp [+24.1 to +59.5] | +1.4pp [−9.0 to +10.6] |
| Hourly 24h | 49.8% (n=442/460) | 36.8% (n=57/64) | 62.1% (n=224/232) | +12.9pp [−1.2 to +27.8] | −12.3pp [−20.5 to −3.7] |
| Hourly 72h | 48.2% (n=419/460) | 30.9% (n=55/64) | 57.4% (n=209/232) | +17.3pp [+4.2 to +30.6] | −9.2pp [−17.3 to −1.2] |

Reading it plainly: vs ordinary, daily lift CIs exclude 0 at both windows and hourly 72h does too (hourly 24h +12.9pp includes 0); vs price-moved spikes, daily lifts straddle 0 (−3.9 / +1.4pp) and hourly lifts are negative with CIs excluding 0 (−12.3 / −9.2pp). Matched controls (same pool, ≤30d, same liquidity/age band where known, min separation = longest window) agree in direction: vs ordinary +61.8/+64.7pp daily and +31.3/+39.1pp hourly (CIs exclude 0, but match rates are low — 35.2% daily, 12.4% hourly — so matched lift describes the matched subset only); vs price-moved −7.7/+12.9pp daily (CIs include 0) and −12.4/−14.2pp hourly (CIs exclude 0). Walk-forward median splits and VLR/liquidity/age strata are printed by `atlas honesty`; validation splits are labelled INSUFFICIENT SAMPLE under the minimum-sample policy (≥30 conclusive episodes/side + ≥10 pools) and are not headlined. **Selection bias: pools enter from GeckoTerminal trending/new lists, so every rate here is conditional survival among pools visible enough to be discovered; pools that died before ever trending are never observed. Do not read these as survival among all Solana pools.** These are measurements of what happened after past events under the stated rules — not predictions, not BUY/SELL. Run `atlas honesty` for the full readout.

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
- **156 tests** (`node:test`), including audit-regression, migration, timeframe-isolation, Phase 0 statistics (matched controls, cluster bootstrap, walk-forward, strata), and clean-clone demo tests.

## Quick start

```bash
node --version   # >= 24 (uses built-in node:sqlite, no native deps)
npm ci
npm test         # build + 156 tests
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
node dist/src/cli.js honesty                    # VLR states, 3-group matched controls, bootstrap CIs, walk-forward, strata, selection bias, limits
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
- Signals cluster in episodes (1,942 hourly signals = 460 episodes, 141 daily = 105 episodes at 24 Dec 2026 ~13:45 WIB); all Phase 0 groups (signal / ordinary / price-moved spike) are episode-clustered and lift CIs are pool-cluster bootstraps (seed 20261224, 2000 reps). Under the fair pre-event-baseline ruler the signal beats ordinary candles but not price-moved spikes (see Live data) — the old "null beats signal" result was partly the legacy ruler's mechanical bias. Similarity scores are explainable but low-information, and are flagged as such.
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
| `atlas status [--timeframe day\|hour]` | Ingestion + database health, per-timeframe breakdown, Phase 0 three-group control survival |
| `atlas honesty` | One-screen honesty readout: counts, VLR states/coverage, unevaluated signals, signal vs ordinary vs price-moved-spike episodes, matched lift, pool-cluster bootstrap CIs, walk-forward, strata, selection bias, limits |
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
- Price-stillness has no demonstrated added value: signal episodes do not beat price-moved-spike episodes (daily CIs include 0, hourly negative excluding 0, matched hourly also negative — see Live data). The demonstrated edge is the volume spike vs ordinary candles, conditional on discovery (selection bias).
- VLR is UNAVAILABLE for most historical signals (1,936/2,083 at 24 Dec 2026) unless a liquidity snapshot existed at or before the event; snapshots accumulate over real operation. Coverage/states in the Live data table are dated — run `atlas honesty` for current.
- Matched controls match same pool + ≤30d + liquidity/age band where known, with min separation = longest window; unmatched signals are excluded from matched lift and reported via match rate (as low as 12.4% hourly vs ordinary). Regime is proxied by time proximity only — no market-regime series exists in stored data yet. Episodes from one pool/regime still correlate despite episode clustering + pool-cluster bootstrap.
- Minimum-sample policy: lifts with <30 conclusive episodes per side or <10 pools are labelled INSUFFICIENT and must not be headlined (current walk-forward validation splits are).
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

### Acceptance status (2026-12-24, Phase 0 statistical foundation v1.7.0)

Phase 0 (GPT-review roadmap): atlas-eval/2.0.0 pre-event-baseline ruler (post-event mean ≥ pre-event baseline AND ≥$500 floor, liquidity rule kept; legacy outcomes versioned, schema v6), three episode-clustered groups (signal / ordinary / price-moved spike), matched controls (same pool, ≤30d, same liquidity/age band where known, min separation = longest window), pool-cluster bootstrap lift CIs (seed 20261224, 2000 reps), walk-forward median split, VLR/liquidity/age strata, minimum-sample policy (≥30 conclusive episodes/side + ≥10 pools else INSUFFICIENT), compare point-in-time by default (`--retrospective` labelled), matchPatterns ≥3 shared features + missingness penalty, baseline contract (nearest N valid prior candles, stored timestamps/span, calendar completeness), VLR states PASS/FAIL/UNAVAILABLE. Live headline (24 Dec 2026 ~13:45 WIB, see Live data): signal beats ordinary (daily +31.8/+42.2pp, CIs exclude 0; hourly +12.9pp CI includes 0 / +17.3pp excludes 0) but does NOT beat price-moved spikes (daily −3.9/+1.4pp, CIs include 0; hourly −12.3/−9.2pp, CIs exclude 0; matched hourly also negative) — price-stillness adds no demonstrated value beyond the volume spike; the edge is the spike. Selection bias stands. Tests: 156. Local only, not pushed (awaiting operator go-ahead).

### Previously (2026-12-24, validator residual fix v1.6.1)

Re-audit of v1.6.0 (`8dbff0f`, PASS WITH WARNINGS, no HIGH; data-integrity family closed) residuals fixed at mechanism level: LLM validator V-1..V-6 (headings judged like body, non-Latin scripts fail closed, payload strings never seed vocabulary/numbers — identifiers only in subject position, percents/fractions trace to their semantic role only, double/twice/triple trace to observed acceleration, threshold citation requires threshold syntax not proximity), plus LOWs (stale label marked on every human surface incl. LLM payload, revision recency monotonic within finality class, excavation coverage candle fingerprint schema v5, rebuild filename calendar/future validation, hash-bound raw manifest, no-skip gate on runner counts). Tests: 149/149 pass, 0 skipped/todo. Not yet pushed to GitHub (awaiting operator go-ahead). Under the then-current legacy ruler the null baseline beat the signal at every window (superseded by the v1.7.0 fair-ruler readout above); thresholds untouched.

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
