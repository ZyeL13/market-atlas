/**
 * Test runner gate: `node --test` exits 0 even when tests are skipped or
 * marked todo, and a source scan for skip/todo spellings is evadable
 * (options objects, t.skip(), computed names...). So gate on the runner's
 * own counts instead: run the suite with the TAP reporter, stream output
 * through untouched, parse the TAP summary, and exit non-zero if any test
 * failed, was cancelled, skipped, or todo — or if no summary appears
 * (runner crashed before reporting).
 *
 * Usage: node scripts/run-tests.mjs [test-file ...]
 * With no arguments, runs dist/tests/*.test.js (glob expanded here, not by
 * the shell, so it behaves the same everywhere). Explicit file arguments
 * run exactly those files (still gated).
 */
import { spawn } from "node:child_process";
import { readdirSync } from "node:fs";
import { join, resolve } from "node:path";

const repoRoot = resolve(import.meta.dirname, "..");
const explicit = process.argv.slice(2);
const files = explicit.length
  ? explicit.map((f) => resolve(process.cwd(), f))
  : readdirSync(join(repoRoot, "dist", "tests"))
      .filter((f) => f.endsWith(".test.js"))
      .sort()
      .map((f) => join(repoRoot, "dist", "tests", f));

if (files.length === 0) {
  console.error("run-tests: no test files found (did the build run?)");
  process.exit(1);
}

// Strip the parent test-runner's context marker: when this script is
// itself invoked from inside a test (the gate's own regression test),
// node --test would otherwise refuse as a recursive run.
const env = { ...process.env };
delete env.NODE_TEST_CONTEXT;
const child = spawn(process.execPath, ["--test", "--test-reporter=tap", ...files], {
  cwd: repoRoot,
  env,
  stdio: ["inherit", "pipe", "inherit"],
});

let tap = "";
child.stdout.setEncoding("utf-8");
child.stdout.on("data", (chunk) => {
  tap += chunk;
  process.stdout.write(chunk);
});

child.on("error", (err) => {
  console.error(`run-tests: failed to spawn test runner: ${err.message}`);
  process.exit(1);
});

child.on("close", (code, signal) => {
  if (signal) {
    console.error(`run-tests: test runner killed by ${signal}`);
    process.exit(1);
  }
  // TAP summary lines are at column 0 ("# skipped 2"); take the last
  // occurrence of each so per-file chatter can never shadow the totals.
  const summary = {};
  for (const m of tap.matchAll(/^# (tests|pass|fail|cancelled|skipped|todo) (\d+)$/gm)) {
    summary[m[1]] = Number(m[2]);
  }
  const missing = ["tests", "fail", "skipped", "todo"].filter((k) => summary[k] === undefined);
  if (missing.length) {
    console.error(`run-tests: no TAP summary (${missing.join(", ")} missing) — treating as failure`);
    process.exit(1);
  }
  if (summary.tests === 0) {
    console.error("run-tests: runner reported 0 tests — treating as failure");
    process.exit(1);
  }
  const gated = summary.skipped + summary.todo;
  if (gated > 0) {
    console.error(
      `run-tests: ${summary.skipped} skipped + ${summary.todo} todo test(s) — ` +
      "skipped/todo tests must fail the suite, not pass silently",
    );
    process.exit(1);
  }
  if (code !== 0 || summary.fail > 0 || (summary.cancelled ?? 0) > 0) {
    process.exit(code !== 0 ? code : 1);
  }
  process.exit(0);
});
