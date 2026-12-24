import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Gate: a skipped/todo test must fail the suite, not pass silently.
// Primary gate is scripts/run-tests.mjs, which fails on the runner's own
// skipped/todo counts (node --test alone exits 0 with skips). This source
// scan is belt-and-braces: it catches the spellings at review time, in the
// source, before a run. It covers test/it/describe .skip/.todo calls,
// skip/todo keys anywhere in an options object (e.g. {timeout, skip: true}
// — the old scan only matched when skip was the first key), and t.skip() /
// t.todo() inside a test body. Computed spellings evade any source scan;
// those are exactly what the runner-count gate exists for.
const PATTERNS: Array<[RegExp, string]> = [
  [/\b(?:test|it|describe)\s*\.\s*(?:skip|todo)\s*\(/, "skip/todo call"],
  [/\b(?:skip|todo)\s*:\s*(?!false\b)/, "skip/todo option"],
  [/\bt\s*\.\s*(?:skip|todo)\s*\(/, "t.skip/t.todo call"],
];

test("no skipped or todo tests in suite", () => {
  const dir = join(process.cwd(), "tests");
  const offenders: string[] = [];
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".test.ts"))) {
    if (f === "no-skip.test.ts") continue; // contains the patterns as literals
    const src = readFileSync(join(dir, f), "utf8");
    for (const [re, label] of PATTERNS) {
      if (re.test(src)) offenders.push(`${f} (${label})`);
    }
  }
  assert.deepEqual(offenders, [], `skipped/todo tests found: ${offenders.join(", ")}`);
});
