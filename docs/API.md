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

Hourly OHLCV (`/ohlcv/hour`) is implemented in the client (`hourlyOhlcv`) but not wired into the CLI in this MVP.

## Response shapes (do not assume — these were verified against live responses)

- Pool list/detail: `{ data: [{ id, type: "pool", attributes: { address, name, pool_created_at, reserve_in_usd, base_token_price_usd, volume_usd: { h24 }, price_change_percentage: {...} }, relationships: { base_token: { data: { id: "solana_<mint>" } }, quote_token: {...}, dex: {...} } }], included: [...] }`. Token symbols come from `included` tokens when present, otherwise from splitting the pool `name` ("BASE / QUOTE").
- OHLCV: `{ data: { type: "ohlcv_request_response", attributes: { ohlcv_list: [[timestamp, open, high, low, close, volume_usd], ...] } } }` — **nested under `data.attributes`**, newest-first. A first version of the client read top-level `attributes` and failed on the live smoke test; fixed and covered by a regression test. Rows that are malformed or internally inconsistent (high < max(open, close), etc.) are skipped, never zero-filled.

## LLM provider (Phase 5, `src/llm.ts`)

- Provider abstraction: `LlmProvider` interface + `OpenAiCompatibleProvider` (OpenAI-compatible `/chat/completions`). Config via env: `LLM_API_KEY` (required to enable), `LLM_BASE_URL` (default `https://coarena.ai/api/v1`), `LLM_MODEL` (default `gpt-6-luna`), `LLM_TIMEOUT_MS` (default 30000), `LLM_MAX_TOKENS` (default 2000). Timeout via `AbortController`; retries with exponential backoff on 429/5xx (2 retries).
- Input is ONLY the compact validated JSON payload from `buildLlmPayload` (signal metadata, observed metrics, historical matches, survival stats, Wilson CI, completeness, limitations) — at most 12,000 chars, no raw candle data. Prompt version `llm-field-report/1.0`.
- Output validation (`validateLlmReport`): the text must cite the signal ID, contain all six report sections, contain no BUY/SELL recommendation, no unnegated accumulation / buying-pressure / prediction claims, and every number in the text must be traceable to the payload (dates, thresholds, and rates-as-percentages included). Any failure falls back to the deterministic Markdown report and the reason is recorded.
- Storage: LLM reports go in the existing `reports` table with the real model name and prompt version; fallback rows use `deterministic-markdown/1.0` / `field-report/1.0`. The `reports` table is append-only history — the web API serves the latest row per signal.
- Live verification (2026-12-10): one real call, gpt-6-luna via Coarena free tier, request `chatcmpl-foYEU0et5HoKRsoJiu7rizWs`; the returned report validated with 0 issues and is stored (report id 5) and saved at `examples/llm-field-report-signal-1.md`.

## Web API (Phase 7, `src/web.ts` + `web/index.html`)

- `atlas serve [--port N] [--host H]` (default `http://127.0.0.1:3000`) runs a built-in Node HTTP server with a static single-page frontend (`web/index.html`, no build step, no framework). Read-only: only GET routes; POST/anything else returns 405.
- `GET /` — dashboard HTML. `GET /api/overview` — stored totals (`dbStats`), survival stats from stored outcomes, recent signals. `GET /api/signals/<id>` — stored signal + evidence verbatim, stored outcomes, historical matches via the shared `buildCandidates` + `matchPatterns` path (the same code `atlas compare` uses), replay reproduction flag. `GET /api/signals/<id>/report` — latest stored report row, or the deterministic report generated on demand if none is stored. `GET /api/status` — DB stats + engine/evaluation versions.
- The UI computes nothing of its own: overview counts are `dbStats`/`listSignals` reads, and a test proves the API reflects a directly edited stored outcome (read-through, not recomputation).

## What the API does NOT provide

- **Historical liquidity.** OHLCV carries no liquidity field. Only the current `reserve_in_usd` is available, captured as a `snapshots` row at ingest time. See `docs/METHODOLOGY.md` for how VLR handles this.
- OHLCV history beyond ~6 months (1000 daily candles max per call).

## Rate limits and client behaviour (`src/gecko.ts`)

- Free tier: ~30 requests/minute. The client enforces `minRequestIntervalMs` (2100 ms) between calls, a 15-second request timeout (`AbortController`), and up to `maxRetries` (3) with exponential backoff (1s → 2s → 4s) on 429 / 5xx / network errors. Non-retryable 4xx errors fail immediately with a clear message.
- Header `Accept: application/json;version=20230302` pins the response version.
- Every response body is preserved: full JSON in the `raw_responses` table and as a file under `data/raw/` (audit trail; failures to persist audit data never break ingestion).
- `scan` dedupes by pool address across trending + new lists, then filters: reserve below `minLiquidityUsd` (or unverifiable — null reserve is excluded, not assumed), above `maxLiquidityUsd` when set, younger than `minAgeDays` when set. Ingestion is incremental: `INSERT OR IGNORE` on the (pool, timeframe, timestamp) unique constraint, so re-running a scan/ingest only adds new candles.
