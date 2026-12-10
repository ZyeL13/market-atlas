# Test Report — Market Atlas MVP core

Date: 2026-12-10. Runner: `npm test` = `tsc` build + `node --test dist/tests/*.test.js` (Node built-in test runner, no test framework dependency).

## Result: 25 tests, 25 pass, 0 fail

| Suite | Tests | What is covered |
|---|---|---|
| `tests/features.test.ts` | 7 | price-change (incl. zero-open → null), mean, baseline excludes current candle, zero baseline → null acceleration, VLR null without snapshot, VLR point-in-time snapshot rule, completeness with gaps |
| `tests/engine.test.ts` | 10 | signal triggers on spike; no trigger when price move > 10%; no signal with < 14 prior candles; determinism (identical JSON twice); similarity = 1 for identical vectors; missing-data outcome = INCONCLUSIVE; collapsed activity = DEAD_END; sustained activity = SURVIVED; price rise alone never SURVIVED; liquidity below minimum = DEAD_END; Wilson interval properties + pattern stats |
| `tests/db-gecko.test.ts` | 5 | duplicate candle ingestion ignored; pool upsert dedupes; signal insert idempotent; raw responses stored; OHLCV normalization (malformed/inconsistent rows skipped, newest-first → oldest-first) + real nested `data.attributes` shape regression test; pool validation + name splitting |
| `tests/replay-pipeline.test.ts` | 3 | replay reproduces signal from cutoff data; **look-ahead guard** — injecting a huge future candle leaves the replay byte-identical; full pipeline (detect → evaluate 7d/14d → report) with no BUY/SELL recommendation |

## Live smoke test (real GeckoTerminal API, 2026-12-10)

- `atlas init`, `atlas scan --limit 8`: 40 pools discovered, 5 filtered, 8 ingested, **565 daily candles**, 14 snapshots, 51 raw responses stored. Two pools had 183 candles each (6-month cap); three trending pools had only 2 candles (young-pool limitation, as predicted in Phase 0).
- `atlas excavate` on the 5 pools with ≥ 15 candles: **5 UNUSUAL_TURNOVER signals** (e.g. signal #1: 2026-10-24, volume $878,953.88 vs $204,393.79 baseline, 4.30x, price change −0.03%).
- `atlas evaluate`: **10/10 outcome windows evaluated, all SURVIVED** (see the absolute-threshold limitation in METHODOLOGY.md — the $500 floor is trivially cleared at these volumes).
- `atlas compare 1`: 4 matches, similarities 0.33–0.55, each with a written explanation; VLR excluded as missing, not imputed.
- `atlas replay 1`: **reproduced: YES**; matches/outcomes correctly restricted to what was knowable at the 2026-10-24 cutoff.
- `atlas report 1` and `atlas export 1`: written to `examples/` (Markdown + JSON).
- One real bug caught by the live run: OHLCV list is nested under `data.attributes`, not top-level `attributes` — fixed in `src/gecko.ts`, regression test added, full suite re-run green.
- Demo: `bash scripts/demo.sh` runs end-to-end (live DB + labelled-simulated fixture DB showing the DEAD_END path, signal #2).

## Not tested / out of scope

- LLM report generation (Phase 5) and web UI (Phase 7) — not built, per chosen scope.
- Hourly candles — client method exists, CLI does not use it.
- Behaviour under sustained 429s from GeckoTerminal (backoff is implemented and unit-adjacent, but no live rate-limit episode occurred during testing).
