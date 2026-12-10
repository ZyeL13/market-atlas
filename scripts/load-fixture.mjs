/**
 * Load the clearly-labelled SIMULATED fixture dataset into a fresh DB.
 * Usage: ATLAS_DB=<path> node scripts/load-fixture.mjs
 * This is test/demo data only — never mixed into the live database.
 *
 * Guard (M7): refuses to run unless ATLAS_DB is explicitly set AND the target
 * is a fixture path (basename contains "fixture") or an empty/new database.
 * It NEVER defaults to the live DB (data/market-atlas.db): running it without
 * ATLAS_DB exits non-zero with instructions instead of writing anywhere.
 */
import { openDb, upsertPool, insertCandles, insertSignal, upsertOutcome, dbStats, utcNow } from "../dist/src/db.js";
import { loadConfig } from "../dist/src/config.js";
import { detectSignals, evaluateOutcome } from "../dist/src/engine.js";
import { makeFixtureCandles, FIXTURE_START_TS } from "../dist/tests/fixture.js";
import { basename } from "node:path";

const DAY = 86400;

const atlasDb = process.env.ATLAS_DB;
if (!atlasDb) {
  console.error("Refusing to run: ATLAS_DB is not set.");
  console.error("load-fixture writes SIMULATED data and must never touch the live database.");
  console.error("Usage: ATLAS_DB=data/fixture.db node scripts/load-fixture.mjs");
  process.exit(1);
}

const config = loadConfig();
const db = openDb(config);

// A non-fixture path is only allowed when the target DB is empty/new.
// "Fixture path" means the DB filename contains "fixture" (e.g. data/fixture.db).
if (!/fixture/i.test(basename(atlasDb))) {
  const stats = dbStats(db);
  const rows = (stats.pools ?? 0) + (stats.candles ?? 0) + (stats.signals ?? 0) + (stats.outcomes ?? 0) + (stats.reports ?? 0);
  if (rows > 0) {
    console.error(`Refusing to run: ATLAS_DB=${atlasDb} is not a fixture path and already holds data (${rows} rows).`);
    console.error("Point ATLAS_DB at a fixture path (e.g. data/fixture.db) or an empty/new database.");
    db.close();
    process.exit(1);
  }
}

const pools = [
  { address: "FIXTURE-SURVIVED", spec: { startTs: FIXTURE_START_TS, days: 60, baseVolume: 1000, spikeDay: 30, spikeMultiplier: 5, postVolume: 1200, postPriceDrift: 0.2, seed: 42 } },
  { address: "FIXTURE-DEAD-END", spec: { startTs: FIXTURE_START_TS, days: 60, baseVolume: 1000, spikeDay: 30, spikeMultiplier: 6, postVolume: 20, postPriceDrift: -0.5, seed: 7 } },
];

for (const p of pools) {
  const pool = upsertPool(db, { network: "solana", pool_address: p.address, base_token_symbol: "FIX", quote_token_symbol: "SOL" });
  const rows = makeFixtureCandles(pool.id, p.spec);
  const n = insertCandles(db, rows);
  const candles = db.prepare("SELECT * FROM candles WHERE pool_id = ? ORDER BY timestamp ASC").all(pool.id);
  const detected = detectSignals(p.address, candles, [], config);
  console.log(`${p.address}: +${n} candles, ${detected.length} signal(s)`);
  for (const d of detected) {
    const id = insertSignal(db, { pool_id: pool.id, signal_type: "UNUSUAL_TURNOVER", detected_at: d.detectedAt, baseline_value: d.baselineValue, observed_value: d.observedValue, price_change_pct: d.priceChangePct, evidence_json: JSON.stringify(d.evidence), engine_version: config.engineVersion, created_at: utcNow() });
    for (const w of config.evaluationWindowsDays) {
      const after = candles.filter((c) => c.timestamp > d.detectedAt && c.timestamp <= d.detectedAt + w * DAY);
      const out = evaluateOutcome(d.detectedAt, d.observedValue ?? 0, after, [], w, config);
      upsertOutcome(db, { signal_id: id, evaluation_window_days: w, evaluated_at: utcNow(), outcome_label: out.label, observed_metrics_json: JSON.stringify(out.metrics), evaluation_version: config.evaluationVersion });
      console.log(`  signal #${id} ${w}d -> ${out.label}`);
    }
  }
}
db.close();
console.log("Fixture DB ready (SIMULATED data — see scripts/load-fixture.mjs).");
