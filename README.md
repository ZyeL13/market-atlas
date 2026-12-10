# Market Atlas — MVP Core

Deterministic crypto market intelligence for Solana token pools. Discover → Excavate → Compare → Evaluate → Report. Every conclusion is reproducible from stored data and explicit calculation rules.

**Scope of this build (full MVP, Phases 1–4 + 5 + 6 + 7, v1.2.0):** GeckoTerminal ingestion, SQLite storage, deterministic signal engine, evidence replay, LLM-narrated Field Reports (validated against the deterministic payload, with a deterministic fallback when no LLM key is configured), full CLI, and a read-only web dashboard. **v1.2.0 is the audit-fix release** for the v1.1.0 end audit (verdict REJECT): it fixes both HIGH findings (VLR gate, calendar-window completeness) and all MEDIUM findings, including the relative survival rule — see [CHANGELOG.md](CHANGELOG.md) and [TEST-REPORT.md](TEST-REPORT.md).

**What Market Atlas is NOT:** a trading bot, a price-prediction engine, an LLM signal generator, a wallet surveillance tool. Signals mean *unusual turnover*, never accumulation and never a BUY/SELL recommendation.

## Quick start

```bash
node --version   # >= 24 (uses built-in node:sqlite, no native deps)
npm install
npm test         # build + 78 tests (node:test, built-in)
npm run build
node dist/src/cli.js init
node dist/src/cli.js scan --limit 5   # discover + ingest (respects ~30 req/min)
node dist/src/cli.js excavate <pool-address>
node dist/src/cli.js compare <signal-id>
node dist/src/cli.js evaluate
node dist/src/cli.js replay <signal-id>
node dist/src/cli.js report <signal-id>
node dist/src/cli.js report <signal-id> --llm   # LLM-narrated (needs LLM_API_KEY) or deterministic fallback
node dist/src/cli.js serve                      # read-only web dashboard at http://127.0.0.1:3000
node dist/src/cli.js status
```

Or `npm run demo` for the reproducible demo (see [DEMO.md](DEMO.md)).

## LLM reports (Phase 5)

Set `LLM_API_KEY` (and optionally `LLM_BASE_URL`, default `https://coarena.ai/api/v1`, and `LLM_MODEL`, default `gpt-6-luna`) to enable `atlas report <id> --llm`. The LLM receives only the compact validated JSON payload (signal metrics, matches, survival stats, Wilson CI, limitations) — never raw candles — and its text is validated against the payload numbers (no invented numbers, no BUY/SELL, no accumulation claims); any failure falls back to the deterministic report. Without a key the system is fully operational: `--llm` prints the deterministic report and says so. One live call was verified 2026-12-10 with gpt-6-luna via Coarena (free tier); the validated report is at `examples/llm-field-report-signal-1.md` and stored in the `reports` table.

## CLI

| Command | Purpose |
|---|---|
| `atlas init` | Initialize database + migrations |
| `atlas scan [--limit N] [--pages N]` | Discover trending + new pools, ingest candidates |
| `atlas ingest <pool-address>` | Fetch historical daily OHLCV for one pool |
| `atlas excavate <pool-address>` | Detect historical UNUSUAL_TURNOVER signals |
| `atlas compare <signal-id>` | Historical pattern matches |
| `atlas evaluate` | Evaluate pending 7d / 14d outcomes |
| `atlas replay <signal-id>` | Reconstruct a signal from point-in-time data only |
| `atlas report <signal-id> [--llm] [--out file]` | Field Report (deterministic Markdown, or LLM-narrated with `--llm`) |
| `atlas serve [--port N] [--host H]` | Read-only web dashboard (default http://127.0.0.1:3000) |
| `atlas status` | Ingestion + database health |
| `atlas export <signal-id> [--out file]` | Evidence as JSON (default) or Markdown (`.md` out) |

All commands accept `--json` for machine-readable output and exit non-zero on failure. The database path can be overridden with `ATLAS_DB` (used by the demo for the separate fixture DB).

## Configuration

`atlas.config.json` — all thresholds live here, not in engine code: `minLiquidityUsd` (1000), `minCandles` (15), `minCompleteness` (0.8), `baselineDays` (14), `volumeAccelMultiplier` (3), `vlrMultiplier` (3), `priceChangeCapPct` (10), `survivalMinLiquidityUsd` (1000), `survivalMinVolumeUsd` (500), `survivalRelativeVolumePct` (10 — mean window volume must also clear 10% of the event-day volume), `evaluationWindowsDays` ([7, 14]), `dbBusyTimeoutMs` (5000). Config values are validated on load: out-of-range, wrong-type, or null values fail loudly instead of being coerced (see [docs/API.md](docs/API.md)). No API keys are needed for the public GeckoTerminal API; none are stored anywhere in this repo.

## Data model

SQLite (`data/market-atlas.db`, schema v1, migrations in `src/db.ts`, canonical SQL in `migrations/001_initial_schema.sql`): `pools` (unique network+address), `candles` (unique pool+timeframe+timestamp), `snapshots`, `signals`, `outcomes`, `reports`, `raw_responses` (full API responses preserved for audit; raw JSON files also under `data/raw/`). UTC timestamps, foreign keys on, WAL mode, transactions for multi-row writes.

## Phase 0 findings (verified live 2026-12-10, preserved)

1. **Historical liquidity does not exist in OHLCV.** Only the *current* `reserve_in_usd` snapshot is available. VLR (volume/liquidity) and its 14-day baseline therefore cannot be reconstructed from backfill. The engine computes VLR only when a liquidity snapshot existed at or before the event; otherwise VLR is `null` — never estimated, never proxied. Volume acceleration is the primary historical signal.
2. **Trending/new pools are often days old** (a top trending pool had 2 daily candles). The 60–90-day window is unattainable for them; the engine enforces minimum-history and completeness gates and returns INCONCLUSIVE honestly instead of inventing history.
3. **Public GeckoTerminal is keyless, ~30 req/min.** The client enforces ≥2.1s between calls, 15s timeout, exponential backoff on 429/5xx. A real OHLCV-shape bug was caught by the live smoke test (list nested under `data.attributes`) and fixed with a regression test.
4. The CoinGecko Pro Analyst key is alive but **expires 31 Dec 2026** — nothing in this build depends on it.

## Known limitations

- Survival now requires mean daily volume over the evaluation window to clear BOTH the absolute $500 floor AND 10% of the event-day volume (`survivalRelativeVolumePct`, added in v1.2.0). The live run's 10 windows still all evaluate SURVIVED under the stricter rule — post-event means ran 15.6–77.7% of event-day volume (closest margin: signal #1, 14d, 15.6% vs the 10% bar) — so the rule discriminates more in principle but did not flip any recorded outcome. The $1000 liquidity rule is unchanged.
- VLR is null for all historical signals until daily snapshots accumulate over real operation.
- Pattern matching currently has few historical samples (5 live signals); similarity scores are explainable but low-information. Wilson CIs are reported and flagged when n is small.
- Daily candles only in this MVP (hourly endpoint exists in the client, unused by the CLI).

## Layout

```
src/          config, db+migrations, gecko client, features, engine, replay, report, llm, web, cli, evaluate
tests/        node:test suites + deterministic fixture generator
scripts/      demo.sh, load-fixture.mjs (labelled simulated data, separate DB), rebuild-db-from-raw.mjs (rebuild the live DB from shipped data/raw, no live API calls)
web/          index.html (static single-page dashboard, no build step)
docs/         API.md, METHODOLOGY.md
examples/     live evidence + Field Reports (signal #1: deterministic + LLM-narrated), fixture evidence + report
migrations/   001_initial_schema.sql
```

## Acceptance status (2026-12-10, audit-fix v1.2.0)

Live smoke test passed: 8 pools, 565 candles, 5 real UNUSUAL_TURNOVER signals, 10/10 outcome windows evaluated, replay reproduces signal #1, compare + report + export all work. Tests: 78/78 pass (37 at v1.1.0 + 41 new regression tests for the audit fixes; the v1.1.0 docs said "38" — the runner counts 37 test cases in that tree). One live LLM call verified (gpt-6-luna via Coarena free tier, request `chatcmpl-foYEU0et5HoKRsoJiu7rizWs`, validation 0 issues). `atlas serve` smoke-tested (overview + signal + report endpoints, index 200). The v1.1.0 end audit (verdict REJECT) is addressed in v1.2.0: H1/H2 + all MEDIUMs fixed, live DB re-excavated and re-evaluated under engine/eval 1.1.0 — the 5 signals are unchanged (identical evidence, only the version stamp moved) and all 10 outcomes remain SURVIVED under the stricter relative rule. `npm run demo` verified from a clean copy of the tree (no `data/*.db`): the live DB rebuilds from shipped `data/raw/*.json` and the demo exits 0. Full detail: [TEST-REPORT.md](TEST-REPORT.md). Pending: audit round 2.
