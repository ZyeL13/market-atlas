# Changelog

## 1.1.0 — 2026-12-10 (full MVP: Phases 5 + 7 + 8 + 9)

- Phase 5 LLM synthesis (`src/llm.ts`): provider abstraction (`LlmProvider` + OpenAI-compatible provider, env `LLM_API_KEY` / `LLM_BASE_URL` / `LLM_MODEL`, 30s timeout, retry with backoff, prompt `llm-field-report/1.0`). Input is only the compact validated JSON payload (≤12,000 chars, no raw candles). Output validated against payload numbers (no invented numbers, no BUY/SELL, no accumulation claims, all six sections, signal ID cited); any provider error or validation failure falls back to the deterministic Markdown report and records the reason. Reports stored in the existing `reports` table with real model + prompt version.
- Phase 7 web dashboard (`src/web.ts`, `web/index.html`, `atlas serve`): built-in Node HTTP server, static single-page frontend, read-only GET-only JSON API (`/api/overview`, `/api/signals/<id>`, `/api/signals/<id>/report`, `/api/status`) over the stored SQLite data via the same code paths as the CLI. Shared match-candidate builder extracted to `src/matches.ts` (CLI + web use it).
- Phase 8 tests: 13 new tests (LLM payload/validation/provider/fallback, web API incl. read-through proof); suite now 38/38 pass.
- Phase 9 demo refresh: `scripts/demo.sh` + `DEMO.md` now cover the full MVP (scan → excavate → compare → replay → report `--llm` incl. fallback → web serve smoke) plus the labelled-simulated DEAD_END fixture.
- Live LLM verification: one real call, gpt-6-luna via Coarena free tier (request `chatcmpl-foYEU0et5HoKRsoJiu7rizWs`), validated 0 issues, stored (report id 5) and saved at `examples/llm-field-report-signal-1.md`. Two validator bugs found and fixed by the live output + tests (loose numeric tolerance let 9.99 pass as 10; negative numbers lost their sign).
- NOT changed, per the user's explicit decision: survival thresholds (`survivalMinVolumeUsd` $500, `survivalMinLiquidityUsd` $1000) and all outcome-evaluation rules. The absolute floor is a known limitation reserved for the end audit.

## 1.0.0 — 2026-12-10 (MVP core: Phases 1–4 + 6)

- Scaffold: TypeScript 5.9, Node 24, built-in `node:sqlite`, no native dependencies, no Docker/Redis/Postgres.
- GeckoTerminal client: trending/new pools, pool detail, daily (+hourly, unused) OHLCV; ≥2.1s call spacing, 15s timeout, exponential backoff, response validation, raw-response audit store (DB + `data/raw/`).
- SQLite schema v1 with migrations: pools, candles, snapshots, signals, outcomes, reports, raw_responses; unique constraints, indexes, FKs, WAL.
- Deterministic engine: 14-day baselines excluding the current candle, volume acceleration, point-in-time VLR (null when no snapshot — never fabricated), UNUSUAL_TURNOVER detection, normalized-Euclidean pattern matching with missing-feature exclusion, 7d/14d SURVIVED/DEAD_END/INCONCLUSIVE outcomes, Wilson 95% CIs.
- Evidence replay with point-in-time cutoff and look-ahead tests.
- Deterministic Markdown Field Reports (no LLM, no BUY/SELL).
- Full CLI: init, scan, ingest, excavate, compare, evaluate, replay, report, status, export (+ `--json`, `--out`, `--limit`, `--pages`).
- Config file `atlas.config.json` — all thresholds configurable, none hardcoded in the engine.
- 25 tests, all passing (node:test). Live smoke test: 8 pools, 565 candles, 5 real signals, 10/10 outcomes evaluated, replay reproduces.
- Fixed during live testing: OHLCV response is nested under `data.attributes` (regression test added).
- Known limitations documented in `docs/METHODOLOGY.md`: absolute survival floor ($500) barely discriminates at live volumes; VLR null for historical signals; small match population; daily resolution only.

## Unreleased / out of scope for this build

- Survival-threshold revision (relative floor) — reserved for the end audit, per user decision.
- Hourly-candle CLI support.
