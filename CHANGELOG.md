# Changelog

## 1.2.0 — 2026-12-10 (audit-fix: v1.1.0 end audit, verdict REJECT → all HIGHs + all MEDIUMs fixed)

- **H1 — VLR gate enforced** (`src/engine.ts`): `vlrPass === false` now blocks the signal; `vlrPass === null` (no VLR data) still skips the check. Regression tests: VLR accel 1.5x blocks, 4x passes, no-snapshot passes.
- **H2 — calendar-window completeness** (`src/features.ts`): `completenessRatio` now counts candles in the 14-day calendar window ending at the candle (15 calendar days inclusive), not the span of the last 15 candles. Audit worked examples now pass (days {12, 17..30} → 14/15 = 0.933; gap at window start → 11/15 = 0.733).
- **M-SURV — relative survival rule**: mean daily volume over the evaluation window must clear BOTH the absolute $500 floor AND 10% of the event-day volume (new config `survivalRelativeVolumePct: 10`); $1000 liquidity rule unchanged. `engineVersion` → `atlas-engine/1.1.0`, `evaluationVersion` → `atlas-eval/1.1.0`. Live DB re-excavated + re-evaluated: the 5 signals are unchanged (identical evidence, only the version stamp moved) and all 10 outcomes remain SURVIVED under the stricter rule (post-event means 15.6–77.7% of event-day volume).
- **M-DEMO — demo from a clean clone**: new `scripts/rebuild-db-from-raw.mjs` rebuilds the live DB from shipped `data/raw/*.json` (no live API calls; 17× 429 error bodies skipped); `scripts/demo.sh` Part 1 runs it when the DB is missing/empty. Verified: rebuilt DB matches the live DB exactly (8 pools, 565 candles, 14 snapshots, 5 signals, 10 outcomes, identical evidence), and `npm run demo` exits 0 from a fresh copy of the tree.
- **M1 — config validation** (`src/config.ts`): `loadConfig` validates ranges/types and throws loudly (CLI exits non-zero) on out-of-range, wrong-type, or null values; never coerces.
- **M2/M3/M5 — LLM validator** (`src/llm.ts`): the blanket number seed is gone — a number is allowed only if traceable to the payload, with unit-aware checks ("7x", "12 pools", "9 days" are now caught; genuine payload numbers pass); BUY/SELL detection covers bare verdicts ("Recommendation: BUY", "Verdict: SELL", "This is a buy."); the six sections must be Markdown headings in order (narrative "after" never satisfies a section). Payload now carries the Wilson confidence level (`confidence: { levelPct: 95, z: 1.96 }`) so "95%" is traceable.
- **M4 — replay overlap exclusion** (`src/replay.ts`): the identical 14-day same-pool exclusion from `matches.ts` now applies to replay matches; replay and compare agree.
- **M6 — busy_timeout** (`src/db.ts`): `PRAGMA busy_timeout = 5000` (config `dbBusyTimeoutMs`); a second writer waits instead of failing instantly.
- **M7 — load-fixture guard** (`scripts/load-fixture.mjs`): refuses without `ATLAS_DB`, and refuses a non-empty non-fixture DB; never defaults to the live DB.
- **F1 — ingestion caps** (`src/gecko.ts`): 10 MB response cap (Content-Length pre-check + abort-on-overflow streaming), 1000-row OHLCV cap (most recent kept), error (non-2xx) bodies are no longer persisted, retention capped at newest 200 `data/raw` files / 1000 `raw_responses` rows.
- **W1 — report serving** (`src/web.ts`): `/api/signals/<id>/report` serves the latest LLM (non-fallback) report when one exists, falling back to the latest deterministic row only otherwise; response marks the source.
- **L3 mechanism (enabling work for re-evaluation)**: `insertSignal` upserts (re-excavation refreshes stored evidence in place, same id); new `src/evaluate.ts` (`evaluatePendingOutcomes`) recomputes outcomes whose stored `evaluation_version` differs from the configured one; `atlas evaluate` reports re-evaluated windows.
- **Docs/version**: `package.json` 1.2.0, `package-lock.json` regenerated (was stale at 1.0.0, audit F8); README test count fixed; TEST-REPORT's false "no live rate-limit episode" line corrected (17× 429 bodies were received and preserved during the 2026-12-10 live run); v1.1.0 "38 tests" corrected to 37 (the runner counts 37 test cases in that tree).
- **Tests: 78/78 pass** (37 at v1.1.0 + 41 new regression tests, one per audit repro case). Not pushed to GitHub — the fixed tree stays local pending the user's decision on push / audit round 2.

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

- Survival-threshold revision (relative floor) — DONE in v1.2.0 (see above).
- Hourly-candle CLI support.
