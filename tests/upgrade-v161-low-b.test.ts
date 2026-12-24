import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, mkdirSync,
  symlinkSync, lstatSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { openDb } from "../src/db.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { recordAndPruneRawFile, readRawManifest, RAW_MANIFEST_NAME } from "../src/gecko.js";
import { FIXTURE_START_TS } from "./fixture.js";

// v1.6.1 slice B: manifest content-hash ownership, rebuild filename
// provenance (invalid calendar dates / future fetch stamps), and the
// runner-count no-skip gate. Note: this file deliberately never spells
// the gated test options literally — tests/no-skip.test.ts scans sources
// for them, so the gate fixtures below build the words by concatenation.

const DAY = 86400;
const T0 = FIXTURE_START_TS; // 2025-12-01 00:00 UTC
const REPO = resolve(import.meta.dirname, "..", ".."); // dist/tests/ -> repo root
const iso = (ts: number) => new Date(ts * 1000).toISOString();
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

function runNode(args: string[], env: Record<string, string> = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    execFile(process.execPath, args, { cwd: REPO, env: { ...process.env, ...env }, timeout: 60_000 }, (err, stdout, stderr) => {
      if (err && typeof (err as { code?: unknown }).code !== "number") { reject(err); return; }
      resolvePromise({ code: (err as { code?: number } | null)?.code ?? 0, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

test("v1.6.1 manifest: own files recorded with content hash, pruned beyond cap", () => {
  const dir = mkdtempSync(join(tmpdir(), "atlas-v161-manifest-"));
  try {
    const own: string[] = [];
    for (let i = 0; i < 4; i++) {
      const name = `2026-12-24T00-00-0${i}-000Z_pool_own00${i}.json`;
      writeFileSync(join(dir, name), `{"i":${i}}`);
      own.push(name);
      recordAndPruneRawFile(dir, name, 2);
    }
    assert.ok(!existsSync(join(dir, own[0])) && !existsSync(join(dir, own[1])), "oldest own files pruned beyond cap");
    assert.ok(existsSync(join(dir, own[2])) && existsSync(join(dir, own[3])), "newest own files kept");
    assert.deepEqual(readRawManifest(dir), own.slice(2));
    const entries = JSON.parse(readFileSync(join(dir, RAW_MANIFEST_NAME), "utf-8")) as unknown;
    assert.deepEqual(entries, [
      { name: own[2], sha256: sha256('{"i":2}') },
      { name: own[3], sha256: sha256('{"i":3}') },
    ], "manifest records the content hash at creation");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("v1.6.1 manifest tamper: wrong-hash, hash-less, and legacy entries never delete", () => {
  const dir = mkdtempSync(join(tmpdir(), "atlas-v161-tamper-"));
  try {
    const foreignWrongHash = "2020-01-01T00-00-00-000Z_pool_frn001.json";
    const foreignNoHash = "2020-01-01T00-00-01-000Z_pool_frn002.json";
    const legacy = "2020-01-01T00-00-02-000Z_pool_leg001.json";
    for (const f of [foreignWrongHash, foreignNoHash, legacy]) writeFileSync(join(dir, f), '{"foreign":true}');
    // Tampered manifest: a foreign file listed with a hash of other
    // content, one listed with no hash at all, one legacy string entry
    // (pre-v1.6.1 format), and a traversal attempt with a well-formed hash.
    writeFileSync(join(dir, RAW_MANIFEST_NAME), JSON.stringify([
      { name: foreignWrongHash, sha256: sha256("not the file content") },
      { name: foreignNoHash },
      legacy,
      { name: "../atlas-evil-target.json", sha256: sha256("{}") },
    ]));
    assert.deepEqual(readRawManifest(dir), [foreignWrongHash],
      "only well-formed hash entries are reported; legacy/hash-less are inert");
    const own = "2026-12-24T00-00-00-000Z_pool_own000.json";
    writeFileSync(join(dir, own), "{}");
    recordAndPruneRawFile(dir, own, 1); // forces the tampered entry beyond cap
    for (const f of [foreignWrongHash, foreignNoHash, legacy])
      assert.ok(existsSync(join(dir, f)), `${f} must survive pruning`);
    assert.deepEqual(readRawManifest(dir), [own], "tampered/legacy entries dropped on rewrite");
    const entries = JSON.parse(readFileSync(join(dir, RAW_MANIFEST_NAME), "utf-8")) as Array<{ name: string }>;
    assert.deepEqual(entries.map((e) => e.name), [own]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("v1.6.1 manifest: replaced content and planted symlink are never deleted", () => {
  const dir = mkdtempSync(join(tmpdir(), "atlas-v161-replaced-"));
  try {
    const a = "2026-12-24T00-00-00-000Z_pool_own00a.json";
    const b = "2026-12-24T00-00-01-000Z_pool_own00b.json";
    const c = "2026-12-24T00-00-02-000Z_pool_own00c.json";
    writeFileSync(join(dir, a), '{"v":1}');
    recordAndPruneRawFile(dir, a, 10);
    writeFileSync(join(dir, a), '{"v":2,"tampered":true}'); // content swapped after recording
    writeFileSync(join(dir, b), "{}");
    recordAndPruneRawFile(dir, b, 10);
    writeFileSync(join(dir, c), "{}");
    recordAndPruneRawFile(dir, c, 1); // a and b beyond cap
    assert.equal(readFileSync(join(dir, a), "utf-8"), '{"v":2,"tampered":true}',
      "hash mismatch: replaced file survives");
    assert.ok(!existsSync(join(dir, b)), "unchanged own file still pruned");
    assert.ok(existsSync(join(dir, c)));
  } finally { rmSync(dir, { recursive: true, force: true }); }

  const dir2 = mkdtempSync(join(tmpdir(), "atlas-v161-symlink-"));
  try {
    const d = "2026-12-24T00-00-00-000Z_pool_own00d.json";
    const e = "2026-12-24T00-00-01-000Z_pool_own00e.json";
    const target = join(dir2, "precious-target.txt");
    writeFileSync(target, "precious");
    writeFileSync(join(dir2, d), "{}");
    recordAndPruneRawFile(dir2, d, 10);
    rmSync(join(dir2, d));
    symlinkSync(target, join(dir2, d)); // link planted at the recorded name
    writeFileSync(join(dir2, e), "{}");
    recordAndPruneRawFile(dir2, e, 1); // d beyond cap
    assert.equal(readFileSync(target, "utf-8"), "precious", "symlink target never followed/deleted");
    assert.ok(lstatSync(join(dir2, d)).isSymbolicLink(), "planted link itself left in place");
    assert.ok(existsSync(join(dir2, e)));
  } finally { rmSync(dir2, { recursive: true, force: true }); }
});

// --- Rebuild filename provenance (end-to-end spawn, as in v1.6 core) ---

function writePoolFile(rawDir: string, poolFile: string): void {
  writeFileSync(join(rawDir, poolFile), JSON.stringify({
    data: {
      attributes: { address: "POOLADDR", name: "TOK / SOL", reserve_in_usd: "50000", pool_created_at: "2025-01-01T00:00:00Z" },
      relationships: { base_token: { data: { id: "solana_MINTADDR" } }, quote_token: { data: { id: "solana_SOLMINT" } } },
    },
  }));
}

function writeOhlcvFile(rawDir: string, ohlcvFile: string): void {
  // 40 daily candles from 2025-12-01, volume spike on day 30 (2025-12-31).
  const rows = Array.from({ length: 40 }, (_, d) => [T0 + d * DAY, 1, 1.03, 0.99, 1.01, d === 30 ? 5000 : 1200]).reverse();
  writeFileSync(join(rawDir, ohlcvFile), JSON.stringify({
    data: { attributes: { ohlcv_list: rows } }, meta: { base: { address: "MINTADDR" } },
  }));
}

async function rebuildCounts(dir: string, rawDir: string, label: string) {
  const cfgPath = join(dir, `config-${label}.json`);
  writeFileSync(cfgPath, JSON.stringify({ rawDir }));
  const dbPath = join(dir, `rebuilt-${label}.db`);
  const r = await runNode(["scripts/rebuild-db-from-raw.mjs"], { ATLAS_DB: dbPath, ATLAS_CONFIG: cfgPath });
  assert.equal(r.code, 0, r.stderr);
  const db = openDb({ ...DEFAULT_CONFIG, dbPath });
  try {
    const counts = db.prepare(
      "SELECT (SELECT COUNT(*) FROM signals) s, (SELECT COUNT(*) FROM outcomes) o, (SELECT COUNT(*) FROM snapshots) snap",
    ).get() as unknown as { s: number; o: number; snap: number };
    const spike = db.prepare("SELECT ingested_at FROM candles WHERE timestamp = ?")
      .get(T0 + 30 * DAY) as unknown as { ingested_at: string };
    return { ...counts, spikeIngestedAt: spike.ingested_at };
  } finally { db.close(); }
}

test("v1.6.1 rebuild: future-dated filenames cannot launder a partial spike into final", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atlas-v161-future-"));
  try {
    const rawDir = join(dir, "raw"); mkdirSync(rawDir);
    writePoolFile(rawDir, "2099-01-01T00-00-00-000Z_pool_abc123.json");
    writeOhlcvFile(rawDir, "2099-01-01T00-00-00-000Z_ohlcv_day_def456.json");
    const got = await rebuildCounts(dir, rawDir, "future");
    assert.equal(got.s, 0, "2099 fetch stamp must not make the spike final");
    assert.equal(got.o, 0);
    assert.equal(got.snap, 0, "future-dated pool file contributes no snapshot");
    assert.equal(got.spikeIngestedAt, iso(T0 + 30 * DAY), "period-start stamp: partial-observed");

    // Control: same candles under a valid past fetch stamp DO fire.
    const raw2 = join(dir, "raw2"); mkdirSync(raw2);
    writePoolFile(raw2, "2026-01-15T00-00-00-000Z_pool_abc123.json");
    writeOhlcvFile(raw2, "2026-01-15T00-00-00-000Z_ohlcv_day_def456.json");
    const control = await rebuildCounts(dir, raw2, "control");
    assert.equal(control.s, 1, "valid fetch stamp still finalizes (control)");
    assert.equal(control.snap, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("v1.6.1 rebuild: invalid calendar filenames do not roll over into final stamps", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atlas-v161-invalid-"));
  try {
    const rawDir = join(dir, "raw"); mkdirSync(rawDir);
    writePoolFile(rawDir, "2026-02-31T00-00-00-000Z_pool_abc123.json");
    // Each of these rolls over to a date after every candle period ended
    // under naive Date parsing (Feb 31 -> Mar 3, month 13 -> next January,
    // Feb 00 -> Jan 31, T24 -> next day, minute/second 60 -> next unit).
    // If any one were accepted, its stamp would finalize the spike.
    const invalid = [
      "2026-02-31T00-00-00-000Z_ohlcv_day_inv001.json",
      "2026-13-15T00-00-00-000Z_ohlcv_day_inv002.json",
      "2026-02-00T00-00-00-000Z_ohlcv_day_inv003.json",
      "2026-01-15T24-00-00-000Z_ohlcv_day_inv004.json",
      "2026-01-15T00-60-00-000Z_ohlcv_day_inv005.json",
      "2026-01-15T00-00-60-000Z_ohlcv_day_inv006.json",
    ];
    for (const f of invalid) writeOhlcvFile(rawDir, f);
    const got = await rebuildCounts(dir, rawDir, "invalid");
    assert.equal(got.s, 0, "no rolled-over stamp may finalize the spike");
    assert.equal(got.o, 0);
    assert.equal(got.snap, 0, "invalid-date pool file contributes no snapshot");
    assert.equal(got.spikeIngestedAt, iso(T0 + 30 * DAY), "period-start stamp: partial-observed");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// --- Runner-count gate (scripts/run-tests.mjs) ---

test("v1.6.1 run-tests gate: runner counts fail the suite on skipped/todo tests", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atlas-v161-gate-"));
  try {
    const SK = "sk" + "ip";
    const TD = "to" + "do";
    const head = 'import { test } from "node:test";\nimport assert from "node:assert/strict";\n';
    const cases: Array<[string, string, boolean]> = [
      ["pass", head + 'test("ok", () => { assert.equal(1, 1); });\n', true],
      // Options-object form with the gated key NOT first (evaded old scan).
      ["opt", head + `test("x", { timeout: 1000, ${SK}: true }, () => {});\n`, false],
      ["ctx", head + `test("x", (t) => { t.${SK}(); });\n`, false],
      ["later", head + `test("x", { ${TD}: "later" }, () => {});\n`, false],
      ["fail", head + 'test("x", () => { assert.equal(1, 2); });\n', false],
    ];
    for (const [label, src, shouldPass] of cases) {
      const file = join(dir, `${label}.test.mjs`);
      writeFileSync(file, src);
      const r = await runNode(["scripts/run-tests.mjs", file]);
      if (shouldPass) assert.equal(r.code, 0, `${label}: ${r.stdout}\n${r.stderr}`);
      else assert.notEqual(r.code, 0, `${label} must fail the gate:\n${r.stdout}\n${r.stderr}`);
      if (label === "opt") assert.match(r.stderr, /skipped/, "gate explains itself");
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
