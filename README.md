# Market Atlas — MVP Core

Deterministic crypto market intelligence for Solana token pools. Discover → Excavate → Compare → Evaluate → Report. Every conclusion is reproducible from stored data and explicit calculation rules.

**Scope of this build (full MVP, Phases 1–4 + 5 + 6 + 7, v1.1.0):** GeckoTerminal ingestion, SQLite storage, deterministic signal engine, evidence replay, LLM-narrated Field Reports (validated against the deterministic payload, with a deterministic fallback when no LLM key is configured), full CLI, and a read-only web dashboard. **Out of scope / pending end audit:** the survival-threshold revision (the absolute $500 floor barely discriminates — deliberately NOT retuned in this build, per the user's decision; see [docs/METHODOLOGY.md](docs/METHODOLOGY.md)).

**What Market Atlas is NOT:** a trading bot, a price-prediction engine, an LLM signal generator, a wallet surveillance tool. Signals mean *unusual turnover*, never accumulation and never a BUY/SELL recommendation.

## Quick start

```bash
node --version   # >= 24 (uses built-in node:sqlite, no native deps)
npm install
npm test         # build + 25 tests (node:test, built-in)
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

`atlas.config.json` — all thresholds live here, not in engine code: `minLiquidityUsd` (1000), `minCandles` (15), `minCompleteness` (0.8), `baselineDays` (14), `volumeAccelMultiplier` (3), `vlrMultiplier` (3), `priceChangeCapPct` (10), `survivalMinLiquidityUsd` (1000), `survivalMinVolumeUsd` (500), `evaluationWindowsDays` ([7, 14]). No API keys are needed for the public GeckoTerminal API; none are stored anywhere in this repo.

## Data model

SQLite (`data/market-atlas.db`, schema v1, migrations in `src/db.ts`, canonical SQL in `migrations/001_initial_schema.sql`): `pools` (unique network+address), `candles` (unique pool+timeframe+timestamp), `snapshots`, `signals`, `outcomes`, `reports`, `raw_responses` (full API responses preserved for audit; raw JSON files also under `data/raw/`). UTC timestamps, foreign keys on, WAL mode, transactions for multi-row writes.

## Phase 0 findings (verified live 2026-12-10, preserved)

1. **Historical liquidity does not exist in OHLCV.** Only the *current* `reserve_in_usd` snapshot is available. VLR (volume/liquidity) and its 14-day baseline therefore cannot be reconstructed from backfill. The engine computes VLR only when a liquidity snapshot existed at or before the event; otherwise VLR is `null` — never estimated, never proxied. Volume acceleration is the primary historical signal.
2. **Trending/new pools are often days old** (a top trending pool had 2 daily candles). The 60–90-day window is unattainable for them; the engine enforces minimum-history and completeness gates and returns INCONCLUSIVE honestly instead of inventing history.
3. **Public GeckoTerminal is keyless, ~30 req/min.** The client enforces ≥2.1s between calls, 15s timeout, exponential backoff on 429/5xx. A real OHLCV-shape bug was caught by the live smoke test (list nested under `data.attributes`) and fixed with a regression test.
4. The CoinGecko Pro Analyst key is alive but **expires 31 Dec 2026** — nothing in this build depends on it.

## Known limitations

- Survival thresholds are absolute (`survivalMinVolumeUsd: $500`), not relative to a pool's own baseline. For the large pools in the live run this made SURVIVED near-automatic (10/10 windows). A relative threshold (e.g. mean volume ≥ 10% of event-day volume) would discriminate better; intentionally **not** retuned in the full-MVP build either — per the user's explicit decision ("finish the MVP, audit at the end"), the absolute floor is a known limitation reserved for the end audit. See [docs/METHODOLOGY.md](docs/METHODOLOGY.md).
- VLR is null for all historical signals until daily snapshots accumulate over real operation.
- Pattern matching currently has few historical samples (5 live signals); similarity scores are explainable but low-information. Wilson CIs are reported and flagged when n is small.
- Daily candles only in this MVP (hourly endpoint exists in the client, unused by the CLI).

## Layout

```
src/          config, db+migrations, gecko client, features, engine, replay, report, llm, web, cli
tests/        node:test suites + deterministic fixture generator
scripts/      demo.sh, load-fixture.mjs (labelled simulated data, separate DB)
web/          index.html (static single-page dashboard, no build step)
docs/         API.md, METHODOLOGY.md
examples/     live evidence + Field Reports (signal #1: deterministic + LLM-narrated), fixture evidence + report
migrations/   001_initial_schema.sql
```

## Acceptance status (2026-12-10, full MVP v1.1.0)

Live smoke test passed: 8 pools, 565 candles, 5 real UNUSUAL_TURNOVER signals, 10/10 outcome windows evaluated, replay reproduces signal #1, compare + report + export all work. Tests: 38/38 pass (25 core + 13 new: LLM payload/validation/provider/fallback, web API). One live LLM call verified (gpt-6-luna via Coarena free tier, request `chatcmpl-foYEU0et5HoKRsoJiu7rizWs`, validation 0 issues). `atlas serve` smoke-tested (overview + signal + report endpoints, index 200). Full detail: [TEST-REPORT.md](TEST-REPORT.md). Pending: end audit — including the survival-threshold revision, which was deliberately left untouched in this build.
