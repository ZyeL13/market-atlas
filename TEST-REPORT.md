# Test Report — Market Atlas full MVP (v1.1.0)

Date: 2026-12-10. Runner: `npm test` = `tsc` build + `node --test dist/tests/*.test.js` (Node built-in test runner, no test framework dependency).

## Result: 38 tests, 38 pass, 0 fail

| Suite | Tests | What is covered |
|---|---|---|
| `tests/features.test.ts` | 7 | price-change (incl. zero-open → null), mean, baseline excludes current candle, zero baseline → null acceleration, VLR null without snapshot, VLR point-in-time snapshot rule, completeness with gaps |
| `tests/engine.test.ts` | 10 | signal triggers on spike; no trigger when price move > 10%; no signal with < 14 prior candles; determinism (identical JSON twice); similarity = 1 for identical vectors; missing-data outcome = INCONCLUSIVE; collapsed activity = DEAD_END; sustained activity = SURVIVED; price rise alone never SURVIVED; liquidity below minimum = DEAD_END; Wilson interval properties + pattern stats |
| `tests/db-gecko.test.ts` | 5 | duplicate candle ingestion ignored; pool upsert dedupes; signal insert idempotent; raw responses stored; OHLCV normalization (malformed/inconsistent rows skipped, newest-first → oldest-first) + real nested `data.attributes` shape regression test; pool validation + name splitting |
| `tests/replay-pipeline.test.ts` | 3 | replay reproduces signal from cutoff data; **look-ahead guard** — injecting a huge future candle leaves the replay byte-identical; full pipeline (detect → evaluate 7d/14d → report) with no BUY/SELL recommendation |
| `tests/llm.test.ts` (new, Phase 5) | 9 | payload compact + no raw candles + under 12,000-char cap; faithful text passes validation; fabricated number (9.99x) caught; BUY recommendation / accumulation claim / missing section / missing signal citation caught; negative payload numbers pass (regression from the live run); mock OpenAI-compatible server — success, retry after 500, 50ms timeout, empty reply; provider resolution (no key → null, key → provider, default model gpt-6-luna); no-provider generation → deterministic fallback stored with fallback model; mock-provider faithful text → stored as LLM report (model + prompt version), fabricated text → fallback with validation issues |
| `tests/web.test.ts` (new, Phase 7) | 4 | overview counts match the stored DB exactly (2 pools, 2 signals, 4 outcomes, 120 candles, survival 2/2, rate 0.5); signal detail returns stored evidence verbatim + stored DEAD_END outcomes + replay reproduced; **read-through proof** — editing a stored outcome label changes the overview API response (API reads the DB, does not recompute); index page 200 HTML, unknown signal 404, POST 405, unknown route 404, `/api/status` |

## Live verification (2026-12-10)

### LLM — one real call, verified live

- Provider: gpt-6-luna via Coarena (free tier, `custom.coarena-answering` account; $0.977 of the $1/day allowance remaining before the call). Request id `chatcmpl-foYEU0et5HoKRsoJiu7rizWs`, max_tokens 2000, temperature 0.2, prompt = the exact system prompt + compact payload for live signal #1 (3,603 chars).
- Result: 2,174-char report, all six sections, cites Signal #1, states VLR null honestly, states the sample is small and the absolute survival floor discriminates weakly. Atlas validator: **0 issues**. Stored in the `reports` table (id 5, model `gpt-6-luna`, prompt `llm-field-report/1.0`) and saved at `examples/llm-field-report-signal-1.md`.
- Two real validator bugs were caught by the live output and the tests and fixed before this report: (1) a loose ±0.011 numeric tolerance let a fabricated `9.99x` pass as the payload's `10` — tolerance removed, matching is now by rounding to 0–3 decimals only; (2) negative numbers lost their minus sign during extraction, so the live report's `-0.0254…` price change was falsely flagged — the extractor now captures the sign, with a regression test.
- Atlas's own provider HTTP path was verified against a mock OpenAI-compatible server in tests (success / retry / timeout / empty). The end-to-end `atlas report 1 --llm` with a real Coarena key was NOT run, because the key lives in the registered connector and must never be placed in an env var or file; the live call above used the sanctioned connector helper with the identical prompt and payload, and the fallback path was verified through the real CLI.

### Web — serve smoke test (real CLI + live DB)

- `atlas serve --port 3101`: `/api/overview` returns the stored counts (8 pools, 565 candles, 5 signals, 10 outcomes, survival 10/10), `/api/signals/1` returns stored evidence, `/api/signals/1/report` returns the latest stored report, index returns HTTP 200 HTML. Server started and stopped cleanly.
- `atlas report 1 --llm` with no key configured: deterministic fallback, stated plainly in the output (`source: deterministic-fallback`, `fallbackReason: no LLM key configured`).
- `atlas compare 1` still works after the `buildCandidates` refactor (shared `src/matches.ts`).

### Demo — full MVP sequence

- `bash scripts/demo.sh` runs end-to-end, exit 0: status → excavate → compare → evaluate → replay → `report 1 --llm` (fallback shown, live LLM example referenced) → web serve smoke (`/api/overview`, `/api/signals/1`, index 200) → labelled-simulated fixture DEAD_END path. See [DEMO.md](DEMO.md).

## Not tested / out of scope

- Hourly candles — client method exists, CLI does not use it.
- Behaviour under sustained 429s from GeckoTerminal (backoff is implemented and unit-adjacent, but no live rate-limit episode occurred during testing).
- Survival-threshold revision — deliberately not built, reserved for the end audit (see `docs/METHODOLOGY.md`).
## Live smoke test — MVP core (real GeckoTerminal API, 2026-12-10, unchanged)

- `atlas init`, `atlas scan --limit 8`: 40 pools discovered, 5 filtered, 8 ingested, **565 daily candles**, 14 snapshots, 51 raw responses stored. Two pools had 183 candles each (6-month cap); three trending pools had only 2 candles (young-pool limitation, as predicted in Phase 0).
- `atlas excavate` on the 5 pools with ≥ 15 candles: **5 UNUSUAL_TURNOVER signals** (e.g. signal #1: 2026-10-24, volume $878,953.88 vs $204,393.79 baseline, 4.30x, price change −0.03%).
- `atlas evaluate`: **10/10 outcome windows evaluated, all SURVIVED** (see the absolute-threshold limitation in METHODOLOGY.md — the $500 floor is trivially cleared at these volumes).
- `atlas compare 1`: 4 matches, similarities 0.33–0.55, each with a written explanation; VLR excluded as missing, not imputed.
- `atlas replay 1`: **reproduced: YES**; matches/outcomes correctly restricted to what was knowable at the 2026-10-24 cutoff.
- `atlas report 1` and `atlas export 1`: written to `examples/` (Markdown + JSON).
- One real bug caught by the live run: OHLCV list is nested under `data.attributes`, not top-level `attributes` — fixed in `src/gecko.ts`, regression test added, full suite re-run green.
