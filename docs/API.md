# API integration — GeckoTerminal (CoinGecko Onchain)

Base URL: `https://api.geckoterminal.com/api/v2` (configurable via `geckoTerminalBaseUrl` in `atlas.config.json`).
Auth: **none** — public keyless API. No key is used or stored. (A CoinGecko Pro Analyst key exists for the user but expires 31 Dec 2026 and is deliberately not used.)

## Endpoints used (all verified live 2026-12-10, HTTP 200)

| Endpoint | Purpose |
|---|---|
| `GET /networks/solana/trending_pools?page=N` | Discovery — trending pools |
| `GET /networks/solana/new_pools?page=N` | Discovery — newly created pools |
| `GET /networks/solana/pools/{address}?include=base_token,quote_token,dex` | Pool metadata + current `reserve_in_usd` snapshot |
| `GET /networks/solana/pools/{address}/ohlcv/day?aggregate=1&limit=1000&currency=usd` | Daily OHLCV backfill |
| `GET /networks/solana/pools/{address}/ohlcv/hour?aggregate=1&limit=1000&currency=usd` | Hourly OHLCV backfill (v1.3.0) |

Hourly OHLCV (`/ohlcv/hour`, client `hourlyOhlcv`) is wired into the CLI since v1.3.0 via `--timeframe hour` (verified live 2026-12-12: 5,221 hourly candles across the 8 live pools, 5 pools at the 1000-candle cap).

## Response shapes (do not assume — these were verified against live responses)

- Pool list/detail: `{ data: [{ id, type: "pool", attributes: { address, name, pool_created_at, reserve_in_usd, base_token_price_usd, volume_usd: { h24 }, price_change_percentage: {...} }, relationships: { base_token: { data: { id: "solana_<mint>" } }, quote_token: {...}, dex: {...} } }], included: [...] }`. Token symbols come from `included` tokens when present, otherwise from splitting the pool `name` ("BASE / QUOTE").
- OHLCV: `{ data: { type: "ohlcv_request_response", attributes: { ohlcv_list: [[timestamp, open, high, low, close, volume_usd], ...] } } }` — **nested under `data.attributes`**, newest-first. A first version of the client read top-level `attributes` and failed on the live smoke test; fixed and covered by a regression test. Rows that are malformed or internally inconsistent (high < max(open, close), etc.) are skipped, never zero-filled. Since v1.4.0 (audit L7) rows with non-positive prices, negative volume, or timestamps outside 2015–2100 unix seconds (rejects millisecond timestamps) are also skipped; zero volume is kept (a no-trade period is legitimate). Pool **list** items that are malformed are skipped and counted (`skippedMalformed` in scan output, audit L16) instead of aborting the scan; single-pool detail still throws.

## LLM provider (Phase 5, `src/llm.ts`)

- Provider abstraction: `LlmProvider` interface + `OpenAiCompatibleProvider` (OpenAI-compatible `/chat/completions`). Config via env: `LLM_API_KEY` (required to enable), `LLM_BASE_URL` (default `https://coarena.ai/api/v1`), `LLM_MODEL` (default `gpt-6-luna`), `LLM_TIMEOUT_MS` (default 30000), `LLM_MAX_TOKENS` (default 2000). Timeout via `AbortController`; retries with exponential backoff on 429/5xx (2 retries).
- Input is ONLY the compact validated JSON payload from `buildLlmPayload` (signal metadata, observed metrics incl. structured survival thresholds, historical matches with stale flags, outcomes with stale flags, survival stats, Wilson CI, completeness, limitations) — at most 12,000 chars, no raw candle data. Prompt version `llm-field-report/1.1` (v1.6.1; 1.0 before).
- Output validation (`validateLlmReport`, sentence-level allowlist since v1.6.0, hardened v1.6.1): every sentence — headings included, no exemption — must be composed of safe descriptive vocabulary; non-Latin scripts fail closed; payload strings (symbols, stored prose) never seed vocabulary or numbers, identifiers count only in subject position. Every quantitative expression must trace to the payload in its semantic role: "Nx"/double/twice/triple must match observed acceleration (threshold values only with threshold syntax), "N pools/signals/candles" the corresponding count, "N days" a payload day value, and a percent/fraction the payload value for the quantity it describes (survival vs completeness vs price change vs Wilson level are not interchangeable; a bare percent fails). Any failure falls back to the deterministic Markdown report and the reason is recorded.
- Storage: LLM reports go in the existing `reports` table with the real model name and prompt version; fallback rows use `deterministic-markdown/1.0` / `field-report/1.0`. The `reports` table is append-only history — the web API serves the **latest LLM (non-fallback) report** when one exists, falling back to the latest deterministic row only when no LLM report exists (v1.2.0, audit W1), so a no-key `--llm` fallback can never shadow a validated live LLM report.
- Live verification (2026-12-10): one real call, gpt-6-luna via Coarena free tier, request `chatcmpl-foYEU0et5HoKRsoJiu7rizWs`; the returned report validated with 0 issues and is stored (report id 5) and saved at `examples/llm-field-report-signal-1.md`.

## Web API (Phase 7, `src/web.ts` + `web/index.html`)

- `atlas serve [--port N] [--host H]` (default `http://127.0.0.1:3000`) runs a built-in Node HTTP server with a static single-page frontend (`web/index.html`, no build step, no framework). Read-only: only GET routes; POST/anything else returns 405.
- `GET /` — dashboard HTML. `GET /api/overview` — stored totals (`dbStats`), per-timeframe candle/signal counts (`byTimeframe`), survival stats from stored outcomes, `population` (Phase 0 episode-clustered signal/ordinary/price-moved groups, matched lift + pool-cluster bootstrap CI, walk-forward, strata per timeframe/window, v1.7.0), `selectionBias` statement, recent signals (each with its `timeframe`). `GET /api/signals/<id>` — stored signal (incl. `timeframe`) + evidence verbatim, stored outcomes, historical matches via the shared `buildCandidates` + `matchPatterns` path (the same code `atlas compare` uses, restricted to the signal's timeframe), replay reproduction flag. `GET /api/signals/<id>/report` — the latest stored **LLM** report when one exists, else the latest deterministic row, or the deterministic report generated on demand if none is stored. The response marks the source (`"llm"` or `"deterministic-fallback"`). `GET /api/status` — DB stats + `byTimeframe` counts + engine/evaluation versions.
- The UI computes nothing of its own: overview counts are `dbStats`/`listSignals` reads, and a test proves the API reflects a directly edited stored outcome (read-through, not recomputation).

## What the API does NOT provide

- **Historical liquidity.** OHLCV carries no liquidity field. Only the current `reserve_in_usd` is available, captured as a `snapshots` row at ingest time. See `docs/METHODOLOGY.md` for how VLR handles this.
- OHLCV history beyond ~6 months daily / ~41 days hourly (1000 candles max per call either way).

## Rate limits and client behaviour (`src/gecko.ts`)

- Free tier: ~30 requests/minute. The client enforces `minRequestIntervalMs` (2100 ms) between calls, a 15-second request timeout (`AbortController`), and up to `maxRetries` (3) with exponential backoff (1s → 2s → 4s) on 429 / 5xx / network errors. Non-retryable 4xx errors fail immediately with a clear message.
- Header `Accept: application/json;version=20230302` pins the response version.
- Every **successful (2xx)** response body is preserved: full JSON in the `raw_responses` table and as a file under `data/raw/` (audit trail; failures to persist audit data never break ingestion). Error (non-2xx) bodies are **not** persisted (v1.2.0, audit F1 — the v1.1.0 client stored every 429 body; 17 such bodies from the 2026-12-10 live run remain in the shipped `data/raw/` as evidence of that rate-limit episode).
- **Caps (v1.2.0, audit F1):** a response body is capped at 10 MB (`MAX_RESPONSE_BYTES`, via Content-Length pre-check plus abort-on-overflow streaming — an oversized body fails cleanly, is not retried, and is not persisted); OHLCV rows are capped at 1000 per response (`MAX_OHLCV_ROWS`, the API max — the most recent rows are kept); raw retention is capped at the newest 200 files **this client created** in `data/raw/` (tracked in `.atlas-raw-manifest.json`, each entry recording the file's SHA-256 at creation; pruning deletes an entry only if the file at that name is still a regular file with matching content hash, so a tampered manifest cannot get foreign/shipped files deleted, and pre-v1.6.1 hash-less manifest entries are inert — v1.6.0/v1.6.1, which is why the shipped set holds 251 files) and the newest 1000 rows in `raw_responses`.
- `scan` dedupes by pool address across trending + new lists, then filters: reserve below `minLiquidityUsd` (or unverifiable — null reserve is excluded, not assumed), above `maxLiquidityUsd` when set, younger than `minAgeDays` when set. Ingestion upserts on the (pool, timeframe, timestamp) unique constraint: re-running a scan/ingest adds new candles AND revises stored ones, so a partial in-progress candle converges to its finalized values (v1.5.0). Detection/evaluation/statistics/compare/replay only ever use final-observed periods (period fully elapsed AND observed after its end; ingest stamps fetch-start, a partial revision never overwrites a final row — v1.6.0). Future candles beyond a small clock skew are rejected.

## CLI `--timeframe` flag (v1.3.0)

`scan`, `ingest`, `excavate`, `evaluate` accept `--timeframe day|hour` (default `day`; `--timeframe=hour` also works). `status --timeframe hour` filters the latest-signals list and always prints the per-timeframe breakdown. `compare`/`export` use the signal's own timeframe — passing a mismatched `--timeframe` is a loud error; `replay`/`report` read the timeframe from the signal row. Any other value (e.g. `--timeframe week`) exits non-zero with `invalid --timeframe value`. Hourly parameters: baseline 168 periods, evaluation windows [24, 72] periods, minCandles 169 (config `timeframes.hour`).

## Configuration validation (`src/config.ts`, v1.2.0, audit M1; timeframes v1.3.0)

`loadConfig` validates the merged config and throws (the CLI exits non-zero with a clear message) on: `volumeAccelMultiplier` / `vlrMultiplier` / `priceChangeCapPct` ≤ 0; `minCompleteness` outside (0, 1]; `baselineDays` / `minCandles` / `scanPages` / `scanPerPage` not positive integers; `minLiquidityUsd` / `survivalMin*` / `minAgeDays` / `minRequestIntervalMs` / `requestTimeoutMs` / `dbBusyTimeoutMs` < 0; `survivalRelativeVolumePct` outside [0, 100]; `evaluationWindowsDays` empty or containing non-positive integers; `timeframes` containing keys other than `day`/`hour`, per-timeframe `baselinePeriods`/`minCandles` not positive integers, `minCandles < baselinePeriods + 1`, empty/non-positive `evaluationWindowsPeriods`, or legacy daily fields disagreeing with `timeframes.day`. Null and wrong-type values fail — they are never coerced.

`scanPerPage` is **deprecated accept-and-ignore** (v1.6.0): it is still validated (positive integer, 1–100) so existing config files containing it keep loading — and nonsense values still fail loudly — but no code path reads it. GeckoTerminal list endpoints expose no page-size parameter we can rely on; scan breadth is controlled by `scanPages` alone. It is scheduled for removal in the next major config revision.

## Demo rebuild (`scripts/rebuild-db-from-raw.mjs`, v1.2.0, audit M-DEMO)

The live database (`data/market-atlas.db`) is gitignored, so a fresh clone has none. `npm run demo` rebuilds it from the shipped `data/raw/*.json` files when the DB is missing/empty — no live API calls. The script (`ATLAS_DB=<path> node scripts/rebuild-db-from-raw.mjs [--force]`) replays pool-detail files (one snapshot each, timestamped from the filename's ISO prefix), OHLCV files (mapped to pools by base-token mint; revisions upsert, latest file wins), then re-runs detection + evaluation under current rules. A populated target is refused before opening unless `--force`. Re-measured from the shipped raw set (251 files) under v1.6.0 (2026-12-24): 29 pools, 13,971 candles, 106 snapshots, 526 signals (24 daily + 502 hourly), 1,051 outcomes at measurement time (grows as windows elapse; script prints exact counts); rebuild stamps fetch time from filenames (calendar-validated, future names rejected — v1.6.1), so 51 partial-observed candles stay non-final. See [DEMO.md](../DEMO.md).

## Database behaviour notes (schema v6 in v1.7.0)

- Schema v2 (migration 002): `signals.timeframe`, `outcomes.window_periods`. Schema v3 (003): `excavation_log`. Schema v4 (004, v1.6.0): `outcomes.input_fingerprint` — SHA-256 over the exact inputs (event/window candles + snapshots, survival thresholds, eval version/windows); `atlas evaluate` recomputes any outcome whose fingerprint no longer matches, so candle revisions and threshold-config changes never leave stale stored outcomes. Existing rows and ids are preserved; NULL fingerprints recompute once. Schema v5 (005, v1.6.1): `excavation_log.candle_fingerprint` — excavation coverage is fresh only when count and final-candle fingerprint both match; NULL (pre-v5) is stale. Candle revisions are recency-monotonic within a finality class (older `ingested_at` never overwrites newer).
- Daily outcomes stored under `atlas-eval/1.1.0` are rule-equivalent to `atlas-eval/1.2.0` (daily rules unchanged; 1.2.0 added hourly) and are not re-evaluated by `atlas evaluate` — no churn of recorded history.
- Schema v6 (006, v1.7.0): outcomes unique key is (signal_id, window_periods, evaluation_version). `atlas-eval/2.0.0` survival = post-event mean >= pre-event baseline mean AND >= $500 floor (liquidity rule kept); legacy-ruler rows (<=1.4.0) remain stored/comparable and are never overwritten by 2.0.0 evaluation. Fingerprints for 2.x include the baseline volume.
- `atlas compare <id>` is point-in-time by default (candidates detected strictly before the target); `--retrospective` includes later events and labels the output retrospective. Pattern matching requires >=3 shared features and penalizes asymmetrically-missing features.

- `openDb` sets `PRAGMA busy_timeout = <dbBusyTimeoutMs>` (default 5000 ms), so a second writer waits instead of failing instantly with "database is locked" (audit M6).
- `insertSignal` upserts: re-running detection refreshes a stored signal's evidence in place (same id) instead of keeping the stale row. `atlas evaluate` recomputes outcomes whose stored `evaluation_version` differs from the configured one (audit L3 mechanism).
- `scripts/load-fixture.mjs` and `scripts/rebuild-db-from-raw.mjs` refuse unless `ATLAS_DB` is explicitly set; guards run before opening, resolve realpath identity vs the live DB, count rows in ALL user tables (snapshots/raw_responses/excavation_log included), and refuse junk/non-SQLite targets with a clean error (v1.6.0).

## CLI honesty + backup (v1.4.0)

- `atlas honesty [--json]` — one-screen deterministic readout: counts, VLR coverage + PASS/FAIL/UNAVAILABLE states, signals without outcomes, elapsed windows missing outcomes, Phase 0 control-group survival with matched lift/CI/walk-forward/strata, selection-bias statement, raw-retention caps, known limits. No invented scores.
- `atlas backup [dest-dir]` — consistent SQLite backup via `VACUUM INTO` to `<db-dir>/backups/market-atlas-<UTC-stamp>.db` (default; `data/backups/` for the live DB, gitignored), integrity-checked (`PRAGMA integrity_check` on the copy) before success is reported; refuses to overwrite an existing file. Prints path + size.
- `atlas status` prints Phase 0 control-group survival and the selection-bias statement; `--timeframe` filters which timeframe's population lines are shown.
- `atlas evaluate` evaluates **all** signals oldest-first (audit L2 fix — the old 500-most-recent cap permanently excluded older signals once a timeframe passed 500).
