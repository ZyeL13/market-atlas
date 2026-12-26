# Test Report — Market Atlas v1.9.0 re-audit fix (v1.10.0)

Date: 2026-12-26 (WIB). Engine atlas-engine/1.7.0, eval atlas-eval/2.0.0, schema v8. Tests: 182/182 pass, 0 skipped (178 + 4 v1.10 auditor-trigger: post-event edit/delete/snapshot/arm/field/freeze tamper + forged row flagged, row-deletion chain break, late-backfill bound, deadline event+2d, VLR-FAIL recorded, JSON/web rate gating, true multiplicity, SMD/caliper LOWs).

## Result: 178 tests, 178 pass, 0 fail, 0 skipped, 0 todo

New: AR(0.7) oracle (headline ~zero, matched-vs-ordinary manufactures lift, demoted/uninterpretable); auditor backfill trigger excluded (enrolled=0, counts only, survivorship caveat); genuine enrollment + cross-arm separation + edit hash-mismatch flagged + config cannot redefine; SMD pooled denominator / eligible-only caliper / cap disclosure; demo SIGPIPE helpers, --version/-v, future snapshot provenance, web per-cell survival, ack truncation.

Live verification (2026-12-26 ~14:48 WIB): backup `market-atlas-20261226T074845Z.db` integrity ok; schema v8; `atlas prospective` enrolled=0/excluded=1/frozen=0 INSUFFICIENT counts-only, chainHead exported; `atlas honesty` headline daily -2.8/+4.5pp, hourly -9.7/-7.5pp, matched demoted.

Unverified: CLI `--llm` end-to-end real key; web visual rendering; shipped-raw rebuild not re-measured under v1.10.0; prospective bar unmet by design (enrolled=0). Not pushed.

# Test Report — Market Atlas statistical-validity round (v1.8.0)

Date: 2026-12-24 (WIB). Engine atlas-engine/1.7.0, eval atlas-eval/2.0.0, schema v6.

## Result: 169 tests, 169 pass, 0 fail, 0 skipped, 0 todo

157 pre-existing tests stay green (assertions updated only where v1.8.0 deliberately changed semantics, reasons in-test: engine version pin, 7d snapshot recency, baseline-required outcome helpers under the 2.0.0 stamp, ordinary sampled-episode counts, all-pool control scope, insufficient lift = null, headline wording) plus 12 new in `tests/upgrade-v18.test.ts`:

1. H-1: 185 dense ordinary candles sample to exactly 27 episodes at 7d separation (14 at 14d, 26 phase-shifted, 3 hourly at 72h) — no collapse to first candle.
2. H-2 stationary-null oracle end-to-end (60 pools x 220 daily candles, iid lognormal, seed 20261224): headline +1.8pp with both CIs including 0, raw ordinary +16.7pp (mechanical bias reproduced), matched ordinary 0.0pp, balance max |SMD| 1.86 -> 0.56, ordinary sampled episodes >1,000.
3. H-3/A-6: optimal matching finds both pairs in the greedy-discard trigger (exact mapping asserted); unknown band never matches known; same-pool 10d separation ineligible, 25d eligible.
4. H-3/A-14: 8d-old snapshot = VLR unavailable/unknown band, 6d-old used with exact age; baseline mean close/pre-trend exact.
5. A-7/A-8: per-side pool gate, degenerate CI = null + insufficient, bootstrap reps validation throws, time-block CI brackets ~0.
6. A-9/C-1: frozen holdout cutoff/purge/embargo counts exact (train n=2, validation n=1, purged >=1), insufficient splits print no numeric lift.
7. A-10: compare candidate outcome hidden until window elapsed by target time.
8. A-11/B-1: single baseline vintage (raw = group despite stored-evidence baseline differing), future `ingested_at` clamped/never final, ruler follows the stamp, malformed version rejected, legacy-config evaluate stamps legacy-ruler labels.
9. A-12/A-13: VLR-FAIL price-moved spike in no control group; insufficient strata hide rates.
10. B-2/B-3: web overview counts current-ruler outcomes only (2, not 4) with ruler label; LLM payload stale=false with legacy present; no permanent replay stale note.
11. B-4/B-5/C-3: leftover `outcomes_new` recovered on reopen; fingerprint ruler-scoped; genuine pre-v6 DB migrates with rows preserved and triple-key insert working.
12. Prospective: frozen definition/start asserted, pre-freeze spike excluded, candidate/plain counted exactly, INSUFFICIENT with no numeric lift; honesty carries prospective + spike-detector + mechanical-bias wording.

Live verification (2026-12-24 ~21:15 WIB): no scan process running; backup `data/backups/market-atlas-20261224T141100Z.db` (48,730,112 bytes, integrity ok) before any mutation; `atlas evaluate` added 14 windows, 0 label flips vs backup, legacy 3,996 byte-identical, integrity ok; `atlas honesty` corrected headline daily 14d +3.3pp / hourly 72h -7.9pp vs price-moved, ordinary demoted, prospective n=0/0 INSUFFICIENT; `atlas prospective` ~1s. Build finished well before the 01:18 WIB scan cron; dist is the v1.8.0 build.

Unverified: CLI `--llm` end-to-end with a real key (validator untouched this round except stale-scope + one limitation sentence; payload tests green); web dashboard visual check (API + HTML wording only); shipped-raw rebuild not re-measured under v1.8.0 (demo script prints exact counts; DEMO similarity qualified as time-dependent); prospective candidate has zero eligible episodes until 2026-12-25 UTC by design; honesty readout ~30-50s on live DB (hourly matching/bootstrap) — scan cron does not run it. Not pushed.

# Test Report — Market Atlas legacy-outcome deletion fix (v1.7.1)

Date: 2026-12-24. Runner: `npm test` = `tsc` build + `node scripts/run-tests.mjs` (skipped/todo fail the suite).

## Result: 157 tests, 157 pass, 0 fail, 0 skipped, 0 todo

Root cause: `insertSignal` evidence refresh deleted all outcome versions for a signal (pre-versioning invalidation); first post-v1.7.0 scan excavate wiped legacy rows (7,992 → 4,018), evaluate recreated only 2.0.0. Fix: refresh deletes nothing; current version recomputes via fingerprint. New regression in `tests/phase0.test.ts` (legacy+current coexist through evidence refresh + evaluate, legacy byte-identical, current flips on window revision); v1.5 evidence-integrity assertion updated accordingly. Live: backup `data/backups/market-atlas-20261224T124114Z.db` (integrity ok) first, restored 3,996 `atlas-eval/1.4.0` rows from `market-atlas-20261224T063521Z.db` (0 orphan FKs, integrity ok), total 8,014; evaluate both timeframes + sample re-excavation left legacy stable at 3,996.

---

# Test Report — Market Atlas Phase 0 statistical foundation (v1.7.0)

Date: 2026-12-24. Runner: `npm test` = `tsc` build + `node scripts/run-tests.mjs` (skipped/todo fail the suite).

## Result: 156 tests, 156 pass, 0 fail, 0 skipped, 0 todo

149 pre-existing tests stay green (assertions updated only where Phase 0 deliberately changed semantics: engine/eval/schema version pins, ordinary-control episode clustering replacing unclustered null counts, baseline label wording, threshold-change recompute under the pre-event-baseline ruler, old-version evaluate now adding versioned rows) plus 7 new in `tests/phase0.test.ts`: bent-ruler spike-vs-ordinary same yardstick + floor/liquidity/INCONCLUSIVE, versioned outcomes legacy rows survive 2.0.0 re-evaluation, three-group classification + VLR UNAVAILABLE + min-sample INSUFFICIENT + matched/walk-forward/strata surfaces, compare point-in-time leakage blocked + retrospective flag, matchPatterns >=3 shared + missingness penalty, bootstrap determinism/CI bracket + VLR states, baseline timestamps/span with gaps.

Live verification (2026-12-24 ~13:45 WIB, backup `data/backups/market-atlas-20261224T063521Z.db` integrity ok first): `atlas evaluate` added 3,996 atlas-eval/2.0.0 windows (0 errors, elapsed-missing 0 after), `atlas honesty` produced the Phase 0 group/matched/walk-forward/strata readout quoted in CHANGELOG 1.7.0. Unverified: CLI `--llm` end-to-end with a real key; web dashboard visual check (API tests only); shipped-raw rebuild under v1.7.0 not re-measured (demo script prints exact counts); regime is time-proximity proxy only.

---

# Test Report — Market Atlas validator residual fix (v1.6.1)

Date: 2026-12-24. Runner: `npm test` = `tsc` build + `node scripts/run-tests.mjs` (TAP reporter; skipped/todo counts fail the suite).

## Result: 149 tests, 149 pass, 0 fail, 0 skipped, 0 todo

130 pre-existing tests stay green (schema-version asserts updated 4→5 for migration 005) plus 19 new: `tests/upgrade-v161-llm.test.ts` (9: V-1 headings, V-2 non-Latin fail-closed, V-3 payload seeding incl. poisoned stored prose + structured thresholds, V-4 percent roles, V-5 double/twice/triple, V-6 threshold syntax, LOW prediction/year-less/honest narration, novel siblings, L-8 salad anchors), `tests/upgrade-v161-low-a.test.ts` (4: stale label on compare/replay/report/web + JSON, monotonic revision both classes, coverage fingerprint stale/fresh, schema v5 migration), `tests/upgrade-v161-low-b.test.ts` (6: rebuild filename calendar/future, manifest hash tamper/legacy/symlink, run-tests runner-count gate).

Coordinator novel-sibling probes (31 cases beyond the suite): leaks found and fixed before ship — colon-label symbol strip ("## Evidence: scoop up 5x"), mixed-role percent noun phrase ("95% confidence survival rate"), "volume rose 3x threshold", fraction-of-baseline, vulgar-fraction slash (NFKC U+2044). Two probe cases accepted as true statements, not leaks: nearest-role completeness percent ("Survival completeness was 80%") and a heading percent tracing to its role ("100% survival"). Unverified: CLI `--llm` end-to-end with a real key (never expose key; validator allowlist-strict, fallback is safe failure); web dashboard visual check (API tests only); live boundary-crossing fetch (stub-verified); shipped-raw rebuild under v1.6.1 not re-measured (outcome count is time-dependent, script prints exact counts).

---

# Test Report — Market Atlas residual fix (v1.6.0)

Date: 2026-12-24. Runner: `npm test` = `tsc` build + `node --test dist/tests/*.test.js`.

## Result: 130 tests, 130 pass, 0 fail, 0 skipped

107 pre-existing tests stay green (assertions updated only for version stamps, schema v4 pin, and 3 legacy gecko tests moved to the new invariants: manifest-only prune, future-candle rejection) plus 23 new tests: `tests/upgrade-v16-core.test.ts` (10: rebuild provenance mid-period-only + guard all-tables/junk, upsert partial/final/batch determinism, fetch-start ingest stamps, matches/replay partial candidate + stored baseline + stale flag, outcome fingerprint window-revision/threshold-change/null recompute, v3→v4 migration, insufficient-history retract, stale-signal raw+null exclusion + coverage freshness, legacy/corrupt-thresholds), `tests/upgrade-v16-llm.test.ts` (12: validator allowlist auditor siblings + controls, quantitative traceability, injection delimiter escape, section padding, manifest prune, config proto/private-IP/scanPerPage, future candles, web rate limit), and `tests/no-skip.test.ts` (1: skipped/todo tests fail the suite).

Self-audit probes (2026-12-24, coordinator, novel variants not in the suite): 17 recommendation/prediction/accumulation phrasings (own-some, exposure attractive, consider entry, upside/downside, whales positioning, Indonesian/French imperatives, quintupled, most/nine-of-ten pools, hidden gem, momentum, risk-reward, leg-up) all flagged; emoji-only claim initially passed and was fixed (pictograph check) before ship; 4 honest controls pass. Live: backup first, re-excavate retracted 0, evaluate stamped all fingerprints, outcomes 3,761 → 3,767. Shipped-raw rebuild re-measured under v1.6.0 in a clean clone of `4a313c4` with v1.6.0 code: 29 pools / 13,971 candles / 106 snapshots / 526 signals / 1,051 outcomes, signal #1 reproduced, compare 10 matches top 0.680, 51 partial-observed candles non-final. Unverified: CLI `--llm` end-to-end with a real key (validator is allowlist-strict; legitimate narration may fall back more often — safe failure, by design); web dashboard visual check (API tests only); live GeckoTerminal boundary-crossing fetch (stub-server verified only).
---

# Test Report — Market Atlas hourly support (v1.3.0)

Date: 2026-12-12. Runner: `npm test` = `tsc` build + `node --test dist/tests/*.test.js` (Node built-in test runner, no test framework dependency).

## Result: 88 tests, 88 pass, 0 fail

78 pre-existing tests stay green (three assertions updated for the engine/eval version bump only: config defaults, evaluate stored-version stamp, rebuild engine stamp — no assertion weakened) plus 10 new tests in `tests/hourly.test.ts`:

| New test | What is covered |
|---|---|
| hourly completeness | calendar-window completeness over 168h lookback with gaps (present/169), full window 1.0, `computeFeatures` hourly completeness (H2 generalized) |
| hourly detection | UNUSUAL_TURNOVER on hourly candles, 168h baseline, evidence `timeframe: "hour"`, VLR null recorded as skipped |
| hourly VLR gate | VLR accel 1.5x blocks the hourly signal (H1 hourly), constant-liquidity 5x passes |
| migration 002 | genuine v1-schema DB (canonical 001 SQL + signal/outcome/LLM-report rows) migrates to v2 with all data/ids preserved, timeframe backfilled `day`, `window_periods` backfilled, hourly signal insertable at the same day-boundary timestamp without colliding, daily upsert still in place |
| config validation | hourly baseline/windows/minCandles fail loudly, unknown timeframe key rejected, legacy-vs-`timeframes.day` disagreement rejected, hourly defaults 168/[24,72] |
| CLI flag validation | `--timeframe week` and `--timeframe=minute` exit non-zero; `status --timeframe hour` prints per-timeframe breakdown |
| timeframe isolation | compare candidates and replay matches never mix hourly/daily in either direction; hourly replay reproduces |
| daily outcomes untouched | daily outcomes stamped atlas-eval/1.1.0 are byte-identical after `evaluate` under atlas-eval/1.2.0 (equivalence skip) |
| hourly evaluation | 24h window elapsed before 72h, both SURVIVED on sustained volume, `window_periods` [24, 72] stored; missing post-event hours → INCONCLUSIVE, never DEAD_END |
| report formatting | "VLR acceleration: n/a", never "n/ax"; timeframe stated in the report |

## Live hourly verification (2026-12-12, real GeckoTerminal API)

Pre-change live DB was snapshotted (counts + row hashes + full backup) before any hourly work. Migration 002 applied on first open: counts unchanged (8 pools, 565 daily candles, 5 daily signals, 10 outcomes, 9 reports).

- `atlas ingest <pool> --timeframe hour` for the 8 live pools (client spacing ≥2.1s respected): **5,221 hourly candles** stored — CLAUDIA 1000, TripleT 1000, SI 1000, mihao 1000, Punch 1000 (API cap), TWO 75, LDR 82, QEPE 64. Snapshots 14 → 22 (one per ingest, as usual); raw_responses 51 → 67.
- `atlas excavate --timeframe hour`: **184 hourly signals** — Punch 60, TripleT 53, SI 37, mihao 18, CLAUDIA 16. TWO/LDR/QEPE honestly skipped (75/82/64 hourly candles < 169 minimum — insufficient history, not a negative finding). Thresholds were not tuned.
- `atlas evaluate --timeframe hour`: **345 outcome windows** evaluated — 24h: 159 SURVIVED / 24 DEAD_END; 72h: 137 SURVIVED / 25 DEAD_END; survival 85.8% (conclusive n=345). Remaining windows had not fully elapsed yet.
- `atlas evaluate` (daily): "Nothing to evaluate" — daily outcomes under atlas-eval/1.1.0 were not churned by the 1.2.0 bump.
- **Daily data verified byte-identical before/after**: 565 daily candles, 5 daily signals (all pre-existing columns incl. evidence_json), 10 daily outcomes (incl. evaluated_at, metrics, evaluation_version atlas-eval/1.1.0), reports, and pools all identical to the pre-change snapshot.
- Spot checks: `atlas compare 189`, `atlas replay 189` (reproduced YES, hourly matches with 24h/72h outcomes), `atlas report 189` (hourly wording, 168-hour baseline) all work on an hourly signal.

## Demo from a clean copy (v1.3.0)

Re-verified for v1.3.0: fresh copy without `data/*.db`/`node_modules`, `npm ci` + `npm run demo` exits 0. The rebuild script now infers OHLCV timeframe from candle spacing and reproduces the live DB including hourly rows (8 pools, 5,786 candles, 22 snapshots, 189 signals, 355 outcomes at verification time); schema migrates to v2 on open.

---

# Test Report — Market Atlas audit-fix (v1.2.0, historical)

Date: 2026-12-10. Runner: `npm test` = `tsc` build + `node --test dist/tests/*.test.js` (Node built-in test runner, no test framework dependency).

## Result: 78 tests, 78 pass, 0 fail

| Suite | Tests | What is covered |
|---|---|---|
| `tests/features.test.ts` | 10 | price-change (incl. zero-open → null), mean, baseline excludes current candle, zero baseline → null acceleration, VLR null without snapshot, VLR point-in-time snapshot rule, completeness with gaps, **H2: calendar-window completeness (audit worked examples 14/15 and 11/15), full window 1.0, single candle 1/15** |
| `tests/engine.test.ts` | 14 | signal triggers on spike; no trigger when price move > 10%; no signal with < 14 prior candles; determinism (identical JSON twice); **H1: VLR accel 1.5x blocks, 4x passes, no-snapshot (null) passes**; **M-SURV: relative rule (mean $2k vs event $100k → DEAD_END; 15% → SURVIVED; at-threshold → SURVIVED; event volume 0 → relative rule vacuous)**; similarity = 1 for identical vectors; missing-data outcome = INCONCLUSIVE; collapsed activity = DEAD_END; sustained activity = SURVIVED; price rise alone never SURVIVED; liquidity below minimum = DEAD_END; Wilson interval properties + pattern stats |
| `tests/config.test.ts` (new, M1) | 9 | defaults validate (incl. `survivalRelativeVolumePct: 10`, engine/eval 1.1.0, `dbBusyTimeoutMs: 5000`); valid override loads; out-of-range multipliers / `minCompleteness` / `baselineDays` / money floors / `survivalRelativeVolumePct` / `evaluationWindowsDays` / `scanPerPage` / `minRequestIntervalMs` fail loudly; null/wrong-type values fail, never coerce |
| `tests/db-gecko.test.ts` | 5 | duplicate candle ingestion ignored; pool upsert dedupes; signal insert idempotent; raw responses stored; OHLCV normalization (malformed/inconsistent rows skipped, newest-first → oldest-first) + real nested `data.attributes` shape regression test; pool validation + name splitting |
| `tests/db.test.ts` (new, M6 + L3) | 3 | **busy_timeout: second writer waits ~200ms instead of failing instantly**; busy_timeout is 5000ms by default; **insertSignal upsert refreshes stored evidence, keeps the id** |
| `tests/replay-pipeline.test.ts` | 4 | replay reproduces signal from cutoff data; **look-ahead guard** — injecting a huge future candle leaves the replay byte-identical; full pipeline (detect → evaluate 7d/14d → report) with no BUY/SELL recommendation; **M4: same-pool signal within 14 days excluded from replay exactly like compare (day-30 excluded, day-20 and other-pool day-32 kept)** |
| `tests/evaluate.test.ts` (new, L3) | 4 | unevaluated elapsed windows evaluated, unelapsed skipped, idempotent re-run; **current-version outcome left untouched**; **old-version outcome recomputed under the current rules (M-SURV flip: SURVIVED → DEAD_END)**; re-excavation keeps the signal id |
| `tests/llm.test.ts` | 12 | payload compact + no raw candles + under 12,000-char cap; faithful text passes validation; fabricated number (9.99x) caught; BUY recommendation / accumulation claim / missing section / missing signal citation caught; negative payload numbers pass (regression from the live run); **M2: fabricated "7x", "12 pools", "9 days" caught; genuine payload numbers pass**; **M3: bare verdicts ("Recommendation: BUY", "Verdict: SELL", "This is a buy.", "Rating: BUY", "Verdict: long", "Buy now") caught; "long run" prose not flagged**; **M5: five headings + narrative "after" flagged; out-of-order headings flagged**; mock OpenAI-compatible server — success, retry after 500, 50ms timeout, empty reply; provider resolution (no key → null, key → provider, default model gpt-6-luna); no-provider generation → deterministic fallback stored with fallback model; mock-provider faithful text → stored as LLM report (model + prompt version), fabricated text → fallback with validation issues |
| `tests/web.test.ts` | 5 | overview counts match the stored DB exactly (2 pools, 2 signals, 4 outcomes, 120 candles, survival 2/2, rate 0.5); signal detail returns stored evidence verbatim + stored DEAD_END outcomes + replay reproduced; **W1: report endpoint serves the latest LLM report, not a newer fallback row; fallback-only case serves the fallback, marked as such**; **read-through proof** — editing a stored outcome label changes the overview API response (API reads the DB, does not recompute); index page 200 HTML, unknown signal 404, POST 405, unknown route 404, `/api/status` |
| `tests/gecko-client.test.ts` (new, F1) | 6 | 2xx response persisted to `raw_responses` + `data/raw`; **404 error body NOT persisted**; **oversized Content-Length rejected before reading**; **chunked oversized body aborts cleanly past the 10 MB cap, nothing persisted**; **normalizeOhlcv caps at 1000 rows, most recent kept**; **retention prunes `data/raw` to 200 files and `raw_responses` to 1000 rows** |
| `tests/scripts.test.ts` (new, M7 + M-DEMO) | 6 | **load-fixture refuses without ATLAS_DB; loads into a fixture path; refuses a non-empty non-fixture DB (live DB untouched); allows an empty/new non-fixture path**; **rebuild-db-from-raw reproduces the live DB from shipped `data/raw` (8 pools, 565 candles, 14 snapshots, 5 signals, 10 outcomes, signal #1 2026-10-24, all SURVIVED); second run without --force refuses, with --force is idempotent; rebuild refuses without ATLAS_DB** |

Test-count history (corrected in v1.5.0 after the v1.4.0 audit executed the base suite): v1.1.0 had **38** tests; v1.2.0 added 40, for 78 total. An intermediate doc revision claimed 37/+41 — that was wrong.

## Audit-fix verification (v1.2.0, 2026-12-10)

### Re-excavation + re-evaluation of the live DB (M-SURV)

Pre-fix state was snapshotted before any fix (`/tmp/atlas-prefix-state.txt`, plus a full DB backup). After the fixes, `atlas excavate` was re-run on the 5 pools with ≥ 15 candles and `atlas evaluate` re-ran all 10 windows:

- **Signals: unchanged — 5 signals, same ids, same dates, same volumes.** Evidence (features, checks, thresholds, baseline/observed/price values) is byte-identical to the pre-fix rows for all 5 signals; only `engine_version` moved `atlas-engine/1.0.0` → `atlas-engine/1.1.0`. (H1 cannot change live signals — VLR is null for all of them; H2 cannot remove signals for daily-spaced histories, and the live histories are daily-spaced, so no new signals appeared either.)
- **Outcomes: unchanged labels — 10/10 SURVIVED**, now under `atlas-eval/1.1.0` (all 10 windows re-evaluated, reported as such by the CLI). The audit predicted signal #1's outcomes would be unchanged; verified for all 5 signals. Post-event means ran 15.6–77.7% of event-day volume (closest margin: signal #1, 14d, 15.6% vs the 10% bar), so the relative rule bites in principle but flips nothing here. Stored metrics now carry `relativeVolumeThresholdUsd` and the reason cites both thresholds (e.g. signal #1 7d: mean $170,406.15 vs 10% of $878,953.88 = $87,895.39).
- Reports (8, incl. the live LLM report id 5) and `raw_responses` (51) were untouched by the re-run. `examples/` evidence files were not changed — the fixed engine did not change the live signal set.

### Demo from a clean clone (M-DEMO)

- `scripts/rebuild-db-from-raw.mjs` was run against a scratch DB: **8 pools, 565 candles, 14 snapshots, 5 signals, 10 outcomes** — identical to the live DB, including signal ids 1–5, evidence values, and per-pool candle counts. (Skipped: 17 error-body files — 6 pool-detail, 8 OHLCV, 3 new-pools, all 429s.)
- `npm run demo` was verified from a fresh copy of the tree (copied without `data/*.db` and without `node_modules`, then `npm ci` + `npm run demo`): the live DB rebuilds from shipped `data/raw/*.json` and the demo runs end-to-end, **exit 0** (status → excavate → compare → evaluate → replay → `report 1 --llm` fallback → web serve smoke → fixture DEAD_END path). See [DEMO.md](DEMO.md).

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

- Hourly candles — DONE in v1.3.0 (see top of this report).
- Behaviour under sustained 429s from GeckoTerminal (backoff is implemented and unit-adjacent, but no live rate-limit episode occurred during testing). **Correction (v1.2.0): this line was wrong.** A live rate-limit episode DID occur during the 2026-12-10 live run: **17× HTTP 429 responses** were received and preserved (6 pool-detail, 8 OHLCV, 3 new-pools — all with error_code 429 in `data/raw/` and in `raw_responses`, 17 of 51 rows). The client retried with backoff and the run completed; the v1.1.0 client also persisted those error bodies, which v1.2.0 no longer does (audit F1).
## Live smoke test — MVP core (real GeckoTerminal API, 2026-12-10, unchanged)

- `atlas init`, `atlas scan --limit 8`: 40 pools discovered, 5 filtered, 8 ingested, **565 daily candles**, 14 snapshots, 51 raw responses stored. Two pools had 183 candles each (6-month cap); three trending pools had only 2 candles (young-pool limitation, as predicted in Phase 0).
- `atlas excavate` on the 5 pools with ≥ 15 candles: **5 UNUSUAL_TURNOVER signals** (e.g. signal #1: 2026-10-24, volume $878,953.88 vs $204,393.79 baseline, 4.30x, price change −0.03%).
- `atlas evaluate`: **10/10 outcome windows evaluated, all SURVIVED** (re-evaluated under atlas-eval/1.1.0 in v1.2.0; see the audit-fix section above — the relative rule did not flip any outcome).
- `atlas compare 1`: 4 matches, similarities 0.33–0.55, each with a written explanation; VLR excluded as missing, not imputed.
- `atlas replay 1`: **reproduced: YES**; matches/outcomes correctly restricted to what was knowable at the 2026-10-24 cutoff.
- `atlas report 1` and `atlas export 1`: written to `examples/` (Markdown + JSON).
- One real bug caught by the live run: OHLCV list is nested under `data.attributes`, not top-level `attributes` — fixed in `src/gecko.ts`, regression test added, full suite re-run green.
