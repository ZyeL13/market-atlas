import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Gate: a skipped/todo test must fail the suite, not pass silently.
// node --test exits 0 with skips, so scan test sources for skip/todo calls.
test("no skipped or todo tests in suite", () => {
  const dir = join(process.cwd(), "tests");
  const offenders: string[] = [];
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".test.ts"))) {
    if (f === "no-skip.test.ts") continue;
    const src = readFileSync(join(dir, f), "utf8");
    if (/\b(?:test|it|describe)\s*\.\s*(?:skip|todo)\s*\(/.test(src)) offenders.push(f);
    if (/\{\s*skip\s*:/.test(src)) offenders.push(`${f} (skip option)`);
  }
  assert.deepEqual(offenders, [], `skipped/todo tests found: ${offenders.join(", ")}`);
});
