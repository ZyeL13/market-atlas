#!/usr/bin/env bash
# Market Atlas — reproducible 3-minute demo (see DEMO.md).
# Part 1 uses the stored LIVE database (data/market-atlas.db, real GeckoTerminal
# data from 2026-12-10). Part 2 uses a clearly-labelled SIMULATED fixture DB
# (data/fixture.db) so the DEAD_END path can be shown without fabricating a live signal.
set -euo pipefail
cd "$(dirname "$0")/.."
ATLAS="node dist/src/cli.js"

echo "=== 0:00-0:30  Market Atlas: deterministic market intelligence ==="
echo "Discover -> Excavate -> Compare -> Evaluate -> Report. No LLM, no trading, no predictions."
npm run build >/dev/null 2>&1
$ATLAS version

echo
echo "=== 0:30-1:00  Scan / ingest (stored live run; re-running is idempotent) ==="
$ATLAS status

echo
echo "=== 1:00-1:40  Excavate: a real unusual-turnover event ==="
$ATLAS excavate 3KFCgJ5R3zshW8hTDbzjSrrKSRYmKvsMfhc4Vo4iddxD

echo
echo "=== 1:40-2:20  Compare + evaluate ==="
$ATLAS compare 1
$ATLAS evaluate

echo
echo "=== 2:20-2:45  Replay: reproduce signal #1 from point-in-time data ==="
$ATLAS replay 1 | head -20

echo
echo "=== 2:45-3:00  Field Report (deterministic Markdown) ==="
$ATLAS report 1 | head -40

echo
echo "=== Bonus: SIMULATED fixture (labelled, separate DB) — DEAD_END path ==="
rm -f data/fixture.db
ATLAS_DB=data/fixture.db node scripts/load-fixture.mjs
ATLAS_DB=data/fixture.db $ATLAS status
ATLAS_DB=data/fixture.db $ATLAS report 2 | head -25 || true
echo "Demo complete."
