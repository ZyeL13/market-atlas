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

## What the API does NOT provide

- **Historical liquidity.** OHLCV carries no liquidity field. Only the current `reserve_in_usd` is available, captured as a `snapshots` row at ingest time. See `docs/METHODOLOGY.md` for how VLR handles this.
- OHLCV history beyond ~6 months (1000 daily candles max per call).

## Rate limits and client behaviour (`src/gecko.ts`)

- Free tier: ~30 requests/minute. The client enforces `minRequestIntervalMs` (2100 ms) between calls, a 15-second request timeout (`AbortController`), and up to `maxRetries` (3) with exponential backoff (1s → 2s → 4s) on 429 / 5xx / network errors. Non-retryable 4xx errors fail immediately with a clear message.
- Header `Accept: application/json;version=20230302` pins the response version.
- Every response body is preserved: full JSON in the `raw_responses` table and as a file under `data/raw/` (audit trail; failures to persist audit data never break ingestion).
- `scan` dedupes by pool address across trending + new lists, then filters: reserve below `minLiquidityUsd` (or unverifiable — null reserve is excluded, not assumed), above `maxLiquidityUsd` when set, younger than `minAgeDays` when set. Ingestion is incremental: `INSERT OR IGNORE` on the (pool, timeframe, timestamp) unique constraint, so re-running a scan/ingest only adds new candles.
