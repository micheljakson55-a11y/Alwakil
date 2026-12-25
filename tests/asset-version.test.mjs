import test from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LABEL_FILES, STAMPED_FILES, currentVersion, shellGaps, stamp, versionMismatches,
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
  for (const f of [...STAMPED_FILES, ...LABEL_FILES]) cpSync(f, join(dir, f));
  const v = Number(currentVersion());
  const r = stamp(dir, String(v + 1));
  assert.equal(r.version, String(v + 1));
  assert.match(readFileSync(join(dir, "sw.js"), "utf8"), new RegExp(`alwakil-shell-v${v + 1}"`));
  assert.deepEqual(versionMismatches(dir), []);
  assert.deepEqual(shellGaps(dir), []);
  assert.ok(!readFileSync(join(dir, "index.html"), "utf8").includes(`?v=${v}"`));
});

test("asset version: About label (ar + en) shows the live shell version", () => {
  const v = currentVersion();
  const text = readFileSync("i18n.js", "utf8");
  assert.ok(text.includes(`الإصدار v${v}.`), "Arabic About label must match sw.js");
  assert.ok(text.includes(`Version v${v}.`), "English About label must match sw.js");
});

test("asset version: stamp rewrites a stale About label and --check catches it", () => {
  const dir = mkdtempSync(join(tmpdir(), "stamp-label-"));
  mkdirSync(join(dir, "functions"));
  for (const f of [...STAMPED_FILES, ...LABEL_FILES]) cpSync(f, join(dir, f));
  const p = join(dir, "i18n.js");
  writeFileSync(p, readFileSync(p, "utf8").replace(/الإصدار v\d+/, "الإصدار v1").replace(/Version v\d+/, "Version v1"));
  assert.deepEqual(versionMismatches(dir).map((m) => m.file), ["i18n.js"]);
  stamp(dir);
  assert.deepEqual(versionMismatches(dir), []);
  assert.ok(readFileSync(p, "utf8").includes(`الإصدار v${currentVersion(dir)}.`));
});
