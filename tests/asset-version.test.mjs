import test from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  STAMPED_FILES, currentVersion, shellGaps, stamp, versionMismatches,
} from "../scripts/stamp-version.mjs";

test("asset version: every ?v= matches sw.js VERSION", () => {
  assert.match(currentVersion(), /^\d+$/);
  assert.deepEqual(versionMismatches(), []);
});

test("asset version: every versioned asset index.html loads is in the SW shell list", () => {
  assert.deepEqual(shellGaps(), []);
});

test("asset version: stamp bumps sw.js and every stamped file together", () => {
  const dir = mkdtempSync(join(tmpdir(), "stamp-"));
  mkdirSync(join(dir, "functions"));
  for (const f of STAMPED_FILES) cpSync(f, join(dir, f));
  const v = Number(currentVersion());
  const r = stamp(dir, String(v + 1));
  assert.equal(r.version, String(v + 1));
  assert.match(readFileSync(join(dir, "sw.js"), "utf8"), new RegExp(`alwakil-shell-v${v + 1}"`));
  assert.deepEqual(versionMismatches(dir), []);
  assert.deepEqual(shellGaps(dir), []);
  assert.ok(!readFileSync(join(dir, "index.html"), "utf8").includes(`?v=${v}"`));
});
