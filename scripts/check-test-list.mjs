#!/usr/bin/env node
// Guard: every tests/*.mjs file must be run by `npm test`, and every
// file `npm test` names must exist. Fails CI when a test file is added
// (or dropped from package.json by a rewrite) without being wired in.
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

export function testListProblems(dir = root) {
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  const listed = String(pkg.scripts?.test || "")
    .split(/\s+/)
    .filter((t) => t.startsWith("tests/"));
  const onDisk = readdirSync(join(dir, "tests"))
    .filter((f) => f.endsWith(".mjs"))
    .map((f) => `tests/${f}`);
  return {
    notRun: onDisk.filter((f) => !listed.includes(f)).sort(),
    missing: listed.filter((f) => !existsSync(join(dir, f))).sort(),
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const { notRun, missing } = testListProblems();
  if (notRun.length || missing.length) {
    if (notRun.length) console.error("tests/*.mjs not in npm test:\n  " + notRun.join("\n  "));
    if (missing.length) console.error("npm test names missing files:\n  " + missing.join("\n  "));
    process.exit(1);
  }
  console.log("test list OK");
}
