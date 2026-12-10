import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, DEFAULT_CONFIG } from "../src/config.js";

function loadWith(overrides: Record<string, unknown>): () => ReturnType<typeof loadConfig> {
  const dir = mkdtempSync(join(tmpdir(), "atlas-config-"));
  const path = join(dir, "atlas.config.json");
  writeFileSync(path, JSON.stringify(overrides));
  return () => {
    try { return loadConfig(path); } finally { rmSync(dir, { recursive: true, force: true }); }
  };
}

test("config: defaults load and validate", () => {
  const cfg = loadConfig(join(mkdtempSync(join(tmpdir(), "atlas-config-")), "missing.json"));
  assert.equal(cfg.volumeAccelMultiplier, DEFAULT_CONFIG.volumeAccelMultiplier);
  assert.equal(cfg.survivalRelativeVolumePct, 10);
  assert.equal(cfg.engineVersion, "atlas-engine/1.1.0");
  assert.equal(cfg.evaluationVersion, "atlas-eval/1.1.0");
  assert.equal(cfg.dbBusyTimeoutMs, 5000);
});

test("config: a valid override loads", () => {
  const cfg = loadWith({ volumeAccelMultiplier: 4, minCompleteness: 0.9 })();
  assert.equal(cfg.volumeAccelMultiplier, 4);
  assert.equal(cfg.minCompleteness, 0.9);
});

test("config: out-of-range multipliers fail loudly (M1)", () => {
  assert.throws(loadWith({ volumeAccelMultiplier: 0 }), /Invalid config: volumeAccelMultiplier must be > 0/);
  assert.throws(loadWith({ volumeAccelMultiplier: -3 }), /Invalid config: volumeAccelMultiplier must be > 0/);
  assert.throws(loadWith({ vlrMultiplier: 0 }), /Invalid config: vlrMultiplier must be > 0/);
});

test("config: minCompleteness must be in (0, 1] (M1)", () => {
  assert.throws(loadWith({ minCompleteness: 0 }), /Invalid config: minCompleteness/);
  assert.throws(loadWith({ minCompleteness: 1.5 }), /Invalid config: minCompleteness/);
  assert.equal(loadWith({ minCompleteness: 1 })().minCompleteness, 1);
});

test("config: baselineDays must be a positive integer (M1)", () => {
  assert.throws(loadWith({ baselineDays: 0 }), /Invalid config: baselineDays/);
  assert.throws(loadWith({ baselineDays: 2.5 }), /Invalid config: baselineDays must be an integer/);
});

test("config: money floors must be >= 0 (M1)", () => {
  assert.throws(loadWith({ minLiquidityUsd: -1 }), /Invalid config: minLiquidityUsd must be >= 0/);
  assert.throws(loadWith({ survivalMinVolumeUsd: -100 }), /Invalid config: survivalMinVolumeUsd must be >= 0/);
  assert.throws(loadWith({ survivalMinLiquidityUsd: -1 }), /Invalid config: survivalMinLiquidityUsd must be >= 0/);
  assert.throws(loadWith({ survivalRelativeVolumePct: 101 }), /Invalid config: survivalRelativeVolumePct/);
  assert.throws(loadWith({ survivalRelativeVolumePct: -5 }), /Invalid config: survivalRelativeVolumePct/);
});

test("config: evaluationWindowsDays must be a non-empty array of positive integers (M1)", () => {
  assert.throws(loadWith({ evaluationWindowsDays: [] }), /Invalid config: evaluationWindowsDays must be a non-empty array/);
  assert.throws(loadWith({ evaluationWindowsDays: [7, 0] }), /Invalid config: evaluationWindowsDays entry/);
  assert.throws(loadWith({ evaluationWindowsDays: [7, "14"] }), /Invalid config: evaluationWindowsDays entry must be a finite number/);
  assert.throws(loadWith({ evaluationWindowsDays: 7 }), /Invalid config: evaluationWindowsDays must be a non-empty array/);
});

test("config: scanPerPage >= 1 and minRequestIntervalMs >= 0 (M1)", () => {
  assert.throws(loadWith({ scanPerPage: 0 }), /Invalid config: scanPerPage/);
  assert.throws(loadWith({ minRequestIntervalMs: -1 }), /Invalid config: minRequestIntervalMs must be >= 0/);
});

test("config: null / wrong-type values fail, never coerce (M1)", () => {
  assert.throws(loadWith({ volumeAccelMultiplier: null }), /Invalid config: volumeAccelMultiplier must be a finite number/);
  assert.throws(loadWith({ volumeAccelMultiplier: "3" }), /Invalid config: volumeAccelMultiplier must be a finite number/);
  assert.throws(loadWith({ survivalMinVolumeUsd: null }), /Invalid config: survivalMinVolumeUsd must be a finite number/);
  assert.throws(loadWith({ baselineDays: "14" }), /Invalid config: baselineDays must be a finite number/);
  assert.throws(loadWith({ dbBusyTimeoutMs: -1 }), /Invalid config: dbBusyTimeoutMs must be >= 0/);
});
