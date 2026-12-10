# Changelog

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

- Phase 5 LLM synthesis (provider abstraction, prompt versioning, graceful fallback).
- Phase 7 web dashboard.
- Hourly-candle CLI support.
