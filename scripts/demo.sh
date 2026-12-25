#!/usr/bin/env bash
# Market Atlas — reproducible demo (see DEMO.md).
# Part 1 uses the stored LIVE database (data/market-atlas.db, real GeckoTerminal
# data from 2026-12-10). Part 2 uses a clearly-labelled SIMULATED fixture DB
# (data/fixture.db) so the DEAD_END path can be shown without fabricating a live signal.
set -euo pipefail
cd "$(dirname "$0")/.."
ATLAS="node dist/src/cli.js"

# F-C1: never pipe a producer into `head` under `set -o pipefail` — head
# exits after N lines/bytes, the producer dies with SIGPIPE (curl exit 23)
# and the demo aborts. Capture the FULL output to a temp file first
# (producer exit status is checked exactly), then preview from the file.
preview_lines() {
  local n="$1"; shift
  local tmp rc=0
  tmp="$(mktemp)"
  "$@" >"$tmp" || rc=$?
  head -n "$n" "$tmp"
  rm -f "$tmp"
  return "$rc"
}
preview_bytes() {
  local n="$1"; shift
  local tmp rc=0
  tmp="$(mktemp)"
  "$@" >"$tmp" || rc=$?
  head -c "$n" "$tmp"; echo
  rm -f "$tmp"
  return "$rc"
}

echo "=== 0:00-0:30  Market Atlas: deterministic market intelligence ==="
echo "Discover -> Excavate -> Compare -> Evaluate -> Report. No LLM, no trading, no predictions."
npm run build >/dev/null 2>&1
$ATLAS version

# M-DEMO: the live DB is gitignored, so a fresh clone has none. Rebuild it
# from the shipped data/raw/*.json files (no live API calls) when missing/empty.
if [ ! -s data/market-atlas.db ]; then
  echo "Live database missing — rebuilding from shipped data/raw/*.json (no live API calls)..."
  ATLAS_DB=data/market-atlas.db node scripts/rebuild-db-from-raw.mjs
fi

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
preview_lines 20 $ATLAS replay 1

echo
echo "=== 2:45-3:00  Field Report: LLM-narrated, or deterministic fallback ==="
echo "No LLM key is configured in this environment, so --llm falls back to the deterministic report and says so."
echo "A live LLM-narrated report for signal #1 (gpt-6-luna, validated 0 issues) is saved at examples/llm-field-report-signal-1.md."
preview_lines 12 $ATLAS report 1 --llm

echo
echo "=== 3:00-3:30  Web dashboard (read-only, same stored data) ==="
(node dist/src/cli.js serve --port 3101 >/tmp/atlas-demo-serve.log 2>&1 & echo $! > /tmp/atlas-demo-serve.pid)
trap 'kill $(cat /tmp/atlas-demo-serve.pid) 2>/dev/null || true' EXIT
sleep 2
preview_bytes 300 curl -s http://127.0.0.1:3101/api/overview
preview_bytes 300 curl -s http://127.0.0.1:3101/api/signals/1
curl -s -o /dev/null -w "dashboard index HTTP:%{http_code} (open http://127.0.0.1:3101/ in a browser)\n" http://127.0.0.1:3101/
kill $(cat /tmp/atlas-demo-serve.pid) 2>/dev/null || true
trap - EXIT

echo
echo "=== Bonus: SIMULATED fixture (labelled, separate DB) — DEAD_END path ==="
rm -f data/fixture.db
ATLAS_DB=data/fixture.db node scripts/load-fixture.mjs
ATLAS_DB=data/fixture.db $ATLAS status
preview_lines 25 env ATLAS_DB=data/fixture.db $ATLAS report 2 || true
echo "Demo complete."
