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
2. **Excavate** — reconstruct daily and hourly OHLCV history per pool and detect `UNUSUAL_TURNOVER` events: volume acceleration ≥3× the prior-period baseline (14 days daily / 168 hours hourly), |price change| <10%, calendar-window data completeness ≥0.8, and a volume/liquidity (VLR) gate whenever real liquidity data exists.
3. **Compare** — normalized-Euclidean pattern matching against earlier events of the same timeframe, with missing features excluded and explained, never imputed. Same-pool overlapping events are excluded.
4. **Evaluate** — what happened after similar events: 7d/14d windows (daily) and 24h/72h windows (hourly) labelled `SURVIVED` / `DEAD_END` / `INCONCLUSIVE`. Survival requires mean window volume to clear both a $500 floor and 10% of event-day volume. Missing data is `INCONCLUSIVE`, never `DEAD_END`; a price rise alone is never `SURVIVED`. Rates carry Wilson 95% confidence intervals over conclusive outcomes only.
5. **Report** — deterministic Markdown Field Reports from stored evidence, plus optional LLM narration validated number-by-number against the deterministic payload, with automatic fallback. Any signal can be **replayed** from point-in-time data only — no look-ahead — to prove the detection was knowable at the time.

## Live data (as of 24 Dec 2026, ~03:30 WIB, after v1.6.0 re-excavate/evaluate; packaging-time figures were 14 Dec)

The database accumulates continuously via a 6-hourly scan. At packaging time:

| Metric | Value |
|---|---:|
| Pools tracked | 171 |
| Candles stored | 74,937 (7,587 daily + 67,350 hourly) |
| Liquidity snapshots | 1,888 |
| Signals detected | 1,974 (134 daily in 100 episodes + 1,840 hourly in 438 episodes) |
| Outcome windows evaluated | 3,767 (3,058 SURVIVED · 662 DEAD_END · 47 INCONCLUSIVE) |
| VLR-acceleration coverage | 146/1,974 signals (7.4%) |
| Raw API responses preserved | 1,000 (retention cap) |

Survival by window, raw signals vs episodes vs null baseline (both recomputed under current rules; null = eligible non-signal candles in signal pools only, would-be and stale signals excluded; v1.6.0): daily 7d raw **92.2%** / episodes **93.8%** / null **98.4%**; daily 14d **93.5% / 93.5% / 98.9%**; hourly 24h **81.3% / 74.2% / 86.4%**; hourly 72h **81.5% / 74.7% / 88.0%**. The null baseline still beats the signal at every window — partly mechanical (an ordinary candle's 10%-of-event survival bar is far lower than a spike's), partly selection. **Selection bias: pools enter from trending/new lists, so these are conditional survival rates among discovered pools; pools that died before trending are never observed.** These are measurements of what happened after past events under the stated rules — not predictions. Run `atlas honesty` for the full readout.

## How CoinGecko data is used

All market data comes from the public **CoinGecko Onchain / GeckoTerminal API** (`https://api.geckoterminal.com/api/v2`, keyless):

- `GET /networks/solana/trending_pools` and `/new_pools` — pool discovery
- `GET /networks/solana/pools/{address}` — pool detail, current liquidity (`reserve_in_usd`) snapshots
- `GET /networks/solana/pools/{address}/ohlcv/day` and `/ohlcv/hour` — historical candles (USD)

The client respects the free tier: ≥2.1s between calls, 15s timeout, exponential backoff on 429/5xx, response-size caps. **Every raw API response is preserved** (SQLite `raw_responses` table + JSON files under `data/raw/`, retention-capped at the newest 200 files this client created, tracked in a manifest — shipped/foreign files in `data/raw/` are never pruned, which is why the shipped set holds 251 files above the 200 cap) as an audit store — a working database with pools, candles, signals, and outcomes rebuilds deterministically from the shipped raw files with no API calls (`scripts/rebuild-db-from-raw.mjs`), which is what makes the demo reproducible from a fresh clone. (The rebuild is a subset of the live DB once retention pruning has rotated older raw files out; it reproduces the full pipeline, not every accumulated row.)

One Phase 0 finding shaped the design: **OHLCV carries no historical liquidity** — only the current reserve snapshot exists. So volume acceleration is the primary historical signal, and VLR is computed only when a real snapshot existed at or before the event; otherwise it is recorded as `null`, never estimated or proxied. Snapshots accumulate with each scan, so VLR coverage grows over real operation (VLR-acceleration coverage is reported live by `atlas honesty`; see Live data table above, dated).

## Architecture

- **TypeScript + Node ≥24**, built-in `node:sqlite` — zero native dependencies, no Docker/Redis/Postgres.
- **CLI-first** (`atlas` commands below, all `--json`-capable), minimalist **read-only web dashboard** secondary (`atlas serve`, GET-only API over stored data).
- **Deterministic core**: detection, matching, evaluation, confidence intervals, and replay are pure functions of stored data + `atlas.config.json` thresholds. Engine/evaluation versions are stamped on every signal/outcome.
- **LLM as narrator only**: receives a compact validated JSON payload (≤12,000 chars, no raw candles); output is validated against payload numbers (no invented figures, no BUY/SELL, no accumulation claims, six required sections); any failure falls back to the deterministic report and records why.
- **130 tests** (`node:test`), including audit-regression, migration, timeframe-isolation, and clean-clone demo tests.

## Quick start

```bash
node --version   # >= 24 (uses built-in node:sqlite, no native deps)
npm ci
npm test         # build + 130 tests
npm run demo     # reproducible demo: rebuilds DB from shipped data/raw, no API key needed
npm run build
node dist/src/cli.js init
node dist/src/cli.js scan --limit 5            # discover + ingest (respects ~30 req/min)
node dist/src/cli.js excavate <pool-address>   # detect historical signals
node dist/src/cli.js compare <signal-id>       # historical pattern matches
node dist/src/cli.js evaluate                  # 7d/14d outcomes
node dist/src/cli.js replay <signal-id>        # point-in-time reconstruction proof
node dist/src/cli.js report <signal-id>        # deterministic Field Report
node dist/src/cli.js serve                     # read-only dashboard at http://127.0.0.1:3000
node dist/src/cli.js status
node dist/src/cli.js honesty                    # coverage, episodes, null baseline, selection bias, limits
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
- Hourly signals cluster heavily in volatile episodes (1,840 hourly signals = 438 episodes at 24 Dec 2026); episode survival and a null baseline are reported alongside raw rates, and the null baseline currently beats the signal at every window (see Live data). Similarity scores are explainable but low-information, and are flagged as such.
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
| `atlas compare <signal-id>` | Historical pattern matches |
| `atlas evaluate [--timeframe day\|hour]` | Evaluate pending outcomes (daily 7d/14d, hourly 24h/72h; default daily) |
| `atlas replay <signal-id>` | Reconstruct a signal from point-in-time data only |
| `atlas report <signal-id> [--llm] [--out file]` | Field Report (deterministic Markdown, or LLM-narrated with `--llm`) |
| `atlas serve [--port N] [--host H]` | Read-only web dashboard (default http://127.0.0.1:3000) |
| `atlas status [--timeframe day\|hour]` | Ingestion + database health, per-timeframe breakdown, raw/episode/null survival |
| `atlas honesty` | One-screen honesty readout: VLR coverage, unevaluated signals, episodes, null baseline, selection bias, limits |
| `atlas backup [dest-dir]` | Consistent SQLite backup (VACUUM INTO + integrity check, default `data/backups/`) |
| `atlas export <signal-id> [--out file]` | Evidence as JSON (default) or Markdown (`.md` out) |

All commands accept `--json` for machine-readable output and exit non-zero on failure. `--timeframe` accepts only `day` or `hour` — anything else is a loud error. Compare/export/replay/report use the signal's own timeframe (a mismatched `--timeframe` on compare/export is rejected). Hourly and daily signals never mix in pattern matching. The database path can be overridden with `ATLAS_DB` (used by the demo for the separate fixture DB).

### LLM reports

Set `LLM_API_KEY` (and optionally `LLM_BASE_URL`, default `https://coarena.ai/api/v1`, and `LLM_MODEL`, default `gpt-6-luna`) to enable `atlas report <id> --llm`. The LLM receives only the compact validated JSON payload (signal metrics, matches, survival stats, Wilson CI, limitations) — never raw candles — and its text is validated against the payload numbers (no invented numbers, no BUY/SELL, no accumulation claims); any failure falls back to the deterministic report. Without a key the system is fully operational: `--llm` prints the deterministic report and says so. One live call was verified 2026-12-10 with gpt-6-luna via Coarena (free tier); the validated report is at `examples/llm-field-report-signal-1.md` and stored in the `reports` table.

### Configuration

`atlas.config.json` — all thresholds live here, not in engine code: `minLiquidityUsd` (1000), `minCandles` (15), `minCompleteness` (0.8), `baselineDays` (14), `volumeAccelMultiplier` (3), `vlrMultiplier` (3), `priceChangeCapPct` (10), `survivalMinLiquidityUsd` (1000), `survivalMinVolumeUsd` (500), `survivalRelativeVolumePct` (10 — mean window volume must also clear 10% of the event-day volume), `evaluationWindowsDays` ([7, 14]), `dbBusyTimeoutMs` (5000), and per-timeframe period parameters under `timeframes` (day: baseline 14, windows [7, 14], minCandles 15; hour: baseline 168, windows [24, 72], minCandles 169 — the legacy daily fields are validated aliases of `timeframes.day`). Config values are validated on load: out-of-range, wrong-type, or null values fail loudly instead of being coerced (see [docs/API.md](docs/API.md)). No API keys are needed for the public GeckoTerminal API; none are stored anywhere in this repo.

### Data model

SQLite (`data/market-atlas.db`, schema v4, migrations in `src/db.ts`, canonical SQL in `migrations/001`–`004`): `pools` (unique network+address), `candles` (unique pool+timeframe+timestamp), `snapshots`, `signals` (unique pool+type+timeframe+detected_at), `outcomes` (`window_periods` = window in periods of the signal's timeframe; `input_fingerprint` = hash of the exact inputs the outcome was derived from, stale outcomes recompute on mismatch), `reports`, `raw_responses` (full API responses preserved for audit; raw JSON files also under `data/raw/`). UTC timestamps, foreign keys on, WAL mode, transactions for multi-row writes.

### Phase 0 findings (verified live 2026-12-10, preserved)

1. **Historical liquidity does not exist in OHLCV.** Only the *current* `reserve_in_usd` snapshot is available. VLR (volume/liquidity) and its 14-day baseline therefore cannot be reconstructed from backfill. The engine computes VLR only when a liquidity snapshot existed at or before the event; otherwise VLR is `null` — never estimated, never proxied. Volume acceleration is the primary historical signal.
2. **Trending/new pools are often days old** (a top trending pool had 2 daily candles). The 60–90-day window is unattainable for them; the engine enforces minimum-history and completeness gates and returns INCONCLUSIVE honestly instead of inventing history.
3. **Public GeckoTerminal is keyless, ~30 req/min.** The client enforces ≥2.1s between calls, 15s timeout, exponential backoff on 429/5xx. A real OHLCV-shape bug was caught by the live smoke test (list nested under `data.attributes`) and fixed with a regression test.
4. The CoinGecko Pro Analyst key is alive but **expires 31 Dec 2026** — nothing in this build depends on it.

### Known limitations

- Survival requires mean volume over the evaluation window to clear BOTH the absolute $500 floor AND 10% of the event-day volume (`survivalRelativeVolumePct`, since v1.2.0), plus the $1000 liquidity rule where snapshot data exists. With the broader pool set accumulated since, outcomes discriminate: 169 DEAD_END windows recorded by 14 Dec 2026.
- VLR is null for historical signals unless a liquidity snapshot existed at or before the event; snapshots accumulate over real operation. Coverage in the Live data table is dated — run `atlas honesty` for current.
- Hourly signals cluster in volatile episodes (416 episodes for 1,724 signals, 23 Dec 2026); episode + null-baseline rates are reported with raw rates since v1.4.0. Wilson CIs are reported and flagged when n is small.
- Hourly history caps at ~1000 candles/pool (~41 days); pools younger than 169 hours cannot be excavated hourly.

### Layout

```
src/          config, timeframe, db+migrations, gecko client, features, engine, matches, replay, report, llm, web, cli, evaluate, stats (episodes/null/honesty), backup
tests/        node:test suites + deterministic fixture generator
scripts/      demo.sh, load-fixture.mjs (labelled simulated data, separate DB), rebuild-db-from-raw.mjs (rebuild a working DB from shipped data/raw, no live API calls)
web/          index.html (static single-page dashboard, no build step)
docs/         API.md, METHODOLOGY.md, screenshots/
examples/     live evidence + Field Reports (signal #1: deterministic + LLM-narrated), fixture evidence + report
migrations/   001_initial_schema.sql, 002_hourly_timeframe.sql, 003_excavation_log.sql, 004_outcome_fingerprint.sql, 005_excavation_candle_fingerprint.sql
```

### Acceptance status (2026-12-24, validator residual fix v1.6.1)

Re-audit of v1.6.0 (`8dbff0f`, PASS WITH WARNINGS, no HIGH; data-integrity family closed) residuals fixed at mechanism level: LLM validator V-1..V-6 (headings judged like body, non-Latin scripts fail closed, payload strings never seed vocabulary/numbers — identifiers only in subject position, percents/fractions trace to their semantic role only, double/twice/triple trace to observed acceleration, threshold citation requires threshold syntax not proximity), plus LOWs (stale label marked on every human surface incl. LLM payload, revision recency monotonic within finality class, excavation coverage candle fingerprint schema v5, rebuild filename calendar/future validation, hash-bound raw manifest, no-skip gate on runner counts). Tests: 149/149 pass, 0 skipped/todo. Not yet pushed to GitHub (awaiting operator go-ahead). Null baseline still beats the signal at every window (see Live data) — the signal has no demonstrated survival lift; thresholds untouched.

### Previously (2026-12-24, residual fix v1.6.0)

Re-audit of v1.5.0 (`4a313c4`, PASS WITH WARNINGS, no HIGH) residuals fixed at mechanism level: provenance (partial-observed candles never final on any path — rebuild stamps fetch time from raw filenames, live ingest stamps fetch-start, partial revisions never overwrite final rows, compare/replay use final-observed filtering), stale state (outcome input fingerprints, schema v4 — any candle/snapshot/threshold revision recomputes stored outcomes; insufficient-history excavate retracts; stale signals excluded from raw and null; excavation coverage freshness), LLM validator redesigned as a sentence-level allowlist (anything outside safe descriptive patterns over payload facts falls back to the deterministic report; unicode-normalized; every quantitative expression must trace to the payload), plus LOW residuals (manifest-only raw prune, fixture/rebuild guards over all tables, private-IP base URLs rejected, web rate limit, future candles rejected, test-skip fails the suite). Live: backup first, re-excavate retracted 0 stale, evaluate stamped all outcome fingerprints (outcomes 3,761 → 3,767 from newly elapsed windows), elapsed windows missing an outcome 0. Shipped-raw rebuild re-measured under v1.6.0: 29 pools / 13,971 candles / 106 snapshots / 526 signals (24 daily + 502 hourly) / 1,051 outcomes at measurement time (1,052 by later that day as another window elapsed; the script prints exact counts), signal #1 reproduced, 51 partial-observed candles stay non-final. Null baseline still beats the signal at every window (see Live data). Tests: 130/130 pass. Pushed to GitHub 2026-12-24 as commit `8dbff0f`.

### Previously (2026-12-23, comprehensive fix v1.5.0)

Full audit round 2 (`4f14be5`) fixed at mechanism level, not by enumerating triggers: candle finalization (upsert revisions; detection/evaluation/statistics use only final-observed periods — period elapsed AND observed after its end), evidence integrity (stale-signal retraction, evidence-change outcome invalidation, replay judged under stored thresholds with config drift reported, corrupt-row isolation), statistics honesty (null baseline in signal pools only with would-be signals excluded, same-rules recomputed lift, excavation coverage, null-liquidity is not an observation, distinct-period completeness), LLM validator as claim/number mechanism, ingestion/CLI/config robustness, web hardening. Live repair (backup first): 363 daily + 882 hourly frozen-partial candles across 155/153 pools re-fetched, 431 + 868 candle values revised, 8 hourly signals retracted, signals 1,786 → 1,854 after deeper history, outcomes 3,484 → 3,551, elapsed windows missing an outcome 0. Null baseline still beats the signal at every window (see Live data) — reported as-is, thresholds untouched. Tests: 107/107 pass. Pushed to GitHub 2026-12-23 as commit `4a313c4`.

### Previously (2026-12-23, statistics + ops v1.4.0)

Post-hackathon upgrade (Superteam Long Tail closed 22 Dec, no win): audit LOWs L2/L7/L8/L9/L16 fixed, episode clustering + null baseline + selection-bias statements everywhere survival is shown, `atlas backup` + `atlas honesty`. Live: backup taken first (35,168,256 bytes, integrity ok), then evaluate computed **864 previously-capped hourly outcome windows** (670 SURVIVED · 170 DEAD_END · 24 INCONCLUSIVE; daily nothing pending) — outcomes 2,619 → 3,483, elapsed windows missing an outcome now 0. Null baseline beats raw signal survival at every window (see Live data) — reported as-is, not tuned away. Tests: 96/96 pass. Pushed to GitHub 2026-12-23 as commit `4f14be5`.

### Previously (2026-12-12, hourly support v1.3.0)

Hourly live verification passed: 5,221 hourly candles ingested across the 8 live pools, 184 hourly signals excavated, 345 hourly outcome windows evaluated (85.8% survival, conclusive), daily data verified byte-identical before/after (daily outcomes still stamped atlas-eval/1.1.0 — not churned by the 1.2.0 bump). Tests: 88/88 pass. `npm run demo` verified from a clean copy (rebuild reproduces the live DB incl. hourly rows, exit 0).

#### Previously (2026-12-10, audit-fix v1.2.0)

Live smoke test passed: 8 pools, 565 candles, 5 real UNUSUAL_TURNOVER signals, 10/10 outcome windows evaluated, replay reproduces signal #1, compare + report + export all work. Tests: 78/78 pass (38 at v1.1.0 + 40 new regression tests for the audit fixes; an earlier doc revision wrongly said 37/+41 — corrected after the v1.4.0 audit executed the base suite). One live LLM call verified (gpt-6-luna via Coarena free tier, request `chatcmpl-foYEU0et5HoKRsoJiu7rizWs`, validation 0 issues). `atlas serve` smoke-tested (overview + signal + report endpoints, index 200). The v1.1.0 end audit (verdict REJECT) is addressed in v1.2.0: H1/H2 + all MEDIUMs fixed, live DB re-excavated and re-evaluated under engine/eval 1.1.0 — the 5 signals are unchanged (identical evidence, only the version stamp moved) and all 10 outcomes remain SURVIVED under the stricter relative rule. `npm run demo` verified from a clean copy of the tree (no `data/*.db`): the live DB rebuilds from shipped `data/raw/*.json` and the demo exits 0. Full detail: [TEST-REPORT.md](TEST-REPORT.md).
