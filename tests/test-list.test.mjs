import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testListProblems } from "../scripts/check-test-list.mjs";

test("every tests/*.mjs is run by npm test, and every listed file exists", () => {
  assert.deepEqual(testListProblems(), { notRun: [], missing: [] });
});

test("guard catches an unlisted test file and a listed-but-missing one", () => {
  const dir = mkdtempSync(join(tmpdir(), "testlist-"));
  mkdirSync(join(dir, "tests"));
  writeFileSync(join(dir, "tests", "a.test.mjs"), "");
  writeFileSync(join(dir, "tests", "b.test.mjs"), "");
  writeFileSync(join(dir, "package.json"), JSON.stringify({
    scripts: { test: "node --test tests/a.test.mjs tests/gone.test.mjs" },
  }));
  assert.deepEqual(testListProblems(dir), {
    notRun: ["tests/b.test.mjs"], missing: ["tests/gone.test.mjs"],
  });
});
