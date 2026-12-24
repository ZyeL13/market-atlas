# Demo — Market Atlas (3 minutes)

Reproducible via `npm run demo` (or `bash scripts/demo.sh`). Uses stored real data; nothing in the demo is fabricated. If a step shows a limitation, that limitation is part of the demo.

**Fresh clone:** the live database (`data/market-atlas.db`) is gitignored, so a fresh clone has none. The demo rebuilds it first from the shipped `data/raw/*.json` files (`scripts/rebuild-db-from-raw.mjs`, no live API calls) when the DB is missing/empty. The rebuild is deterministic. From the shipped `data/raw` (251 files, oldest 2026-12-10), re-measured under v1.6.0 (2026-12-24): 29 pools, 13,971 candles (1,255 daily + 12,716 hourly), 106 snapshots, 526 signals (24 daily + 502 hourly), 1,051 outcomes at measurement time (the outcome count grows as evaluation windows elapse — 1,052 by later on 2026-12-24; the script prints exact counts), signal #1 reproduced exactly; 51 partial-observed candles stay non-final under fetch-time provenance. (An earlier revision of this file quoted the v1.2.0-era 8/565/14/5/10 — stale since hourly support and further accumulation.) Rebuild counts move with the shipped raw set; the script prints exact counts on every run. A full `npm run demo` from a fresh copy of the tree (no `data/*.db`, `npm ci` first) exits 0.

## 0:00–0:30 — Concept

Market Atlas is deterministic market intelligence: DISCOVER → EXCAVATE → COMPARE → EVALUATE → REPORT. It finds unusual turnover in Solana pools, compares it with similar past events, and reports what happened after them — with every number reproducible from the SQLite database. An LLM may narrate a Field Report, but it never computes a number; a read-only web dashboard exposes the same stored data. No trading, no predictions.

## 0:30–1:00 — Scan

`atlas status` shows the rebuilt database (counts printed by the rebuild step; see above). Young pools with too few candles are skipped honestly — insufficient history, not a negative finding.

## 1:00–1:40 — Excavate

`atlas excavate 3KFCgJ5R3zshW8hTDbzjSrrKSRYmKvsMfhc4Vo4iddxD` finds signal #1 (2026-10-24): daily volume $878,953.88 against a 14-day baseline of $204,393.79 — 4.30x — with a price change of −0.03%. Unusual turnover, not accumulation: the report says so explicitly.

## 1:40–2:20 — Compare + evaluate

`atlas compare 1` shows 10 historical matches with similarity scores and a written explanation for each (top match similarity is printed by the script (0.680 when last measured; it shifts as windows elapse and matches re-rank — do not quote it as a constant); VLR excluded because no liquidity snapshot existed — not imputed). `atlas evaluate` evaluates all outcome windows in the rebuilt DB (1,051 at measurement time, growing as windows elapse) under the configured evaluation version with input fingerprints (atlas-eval/2.0.0 since v1.7.0: post-event mean volume ≥ pre-event baseline mean, plus the $500 floor; exact labels/counts are printed by the script and grow as windows elapse).

## 2:20–2:45 — Replay

`atlas replay 1` reproduces signal #1 using only data available on 2026-10-24. Matches and outcomes that were not yet knowable then are shown as "not yet known at detection time". The replay test suite proves a future candle cannot change a replay.

## 2:45–3:00 — Field Report (LLM-narrated, or deterministic fallback)

`atlas report 1 --llm` narrates the deterministic payload with an LLM when `LLM_API_KEY` is set — the returned text is validated against the payload numbers (a contradiction falls back to the deterministic report). In this environment no LLM key is configured, so the demo shows the fallback and says so. A live LLM-narrated report for signal #1 already exists and passed validation with 0 issues: `examples/llm-field-report-signal-1.md` (gpt-6-luna via Coarena, free tier, 2026-12-10; stored in the `reports` table). The deterministic report is at `examples/field-report-signal-1.md`; machine-readable evidence at `examples/evidence-signal-1.json`.

## 3:00–3:30 — Web dashboard (read-only)

`atlas serve` starts a built-in HTTP server (default `http://127.0.0.1:3000`). The Overview page shows stored totals, survival statistics, and recent investigations; the Signal Detail page shows metrics, the evidence timeline, historical matches, outcome statistics, and the Field Report. The API (`/api/overview`, `/api/signals/<id>`, `/api/signals/<id>/report`, `/api/status`) reads only from SQLite through the same code paths as the CLI — it computes no signals, features, or outcomes of its own. The demo starts the server, curls the endpoints, and stops it.

## Bonus — the DEAD_END path (simulated, labelled)

Live data produced no DEAD_END in this run, so the demo loads a clearly-labelled **simulated** fixture into a separate database (`data/fixture.db`, via `scripts/load-fixture.mjs`) and shows signal #2: a 5.92x volume spike followed by collapsed activity → DEAD_END at both 7d and 14d. The fixture report is at `examples/fixture-field-report-signal-2.md`. Simulated data is never mixed into the live database.
