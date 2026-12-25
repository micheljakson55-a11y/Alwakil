#!/usr/bin/env node
// One asset version for the whole app shell.
//
// Single source of truth: VERSION in sw.js ("alwakil-shell-vNN").
// Every ?v=NN cache-buster in the shell files below must equal NN, so a
// bump busts every asset at once and installed PWAs pick up the update.
//
//   npm run stamp            re-stamp all files to sw.js's current NN
//   npm run stamp -- 59      bump sw.js to v59 and stamp every file
//   npm run stamp -- --check exit 1 if any file disagrees (CI/tests)
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

// Files that carry ?v= cache-busters for shell assets.
export const STAMPED_FILES = [
  "index.html",
  "sw.js",
  "manifest.webmanifest",
  "app.js",
  "schedule-ui.js",
  "functions/preview.js",
];

const SW_VERSION_RE = /var VERSION = "alwakil-shell-v(\d+)";/;
const BUST_RE = /\?v=(\d+)/g;

// User-visible version labels (Settings → About: «الإصدار vNN.» /
// "Version vNN."). Stamped with the same NN so About never shows a
// stale release (it read v54 while v62 was live).
export const LABEL_FILES = ["i18n.js"];
const LABEL_RE = /(الإصدار v|Version v)(\d+)/g;

export function currentVersion(dir = root) {
  const m = readFileSync(join(dir, "sw.js"), "utf8").match(SW_VERSION_RE);
  if (!m) throw new Error("sw.js: VERSION alwakil-shell-vNN not found");
  return m[1];
}

// Returns [{ file, found: [versions that differ] }] for every mismatch.
export function versionMismatches(dir = root) {
  const v = currentVersion(dir);
  const out = [];
  for (const f of STAMPED_FILES) {
    const text = readFileSync(join(dir, f), "utf8");
    const bad = [...text.matchAll(BUST_RE)].map((m) => m[1]).filter((n) => n !== v);
    if (bad.length) out.push({ file: f, found: [...new Set(bad)] });
  }
  for (const f of LABEL_FILES) {
    const text = readFileSync(join(dir, f), "utf8");
    const bad = [...text.matchAll(LABEL_RE)].map((m) => m[2]).filter((n) => n !== v);
    if (bad.length) out.push({ file: f, found: [...new Set(bad)] });
  }
  return out;
}

// Local ?v= assets index.html loads that the SW shell list does not
// precache with the same URL.
export function shellGaps(dir = root) {
  const html = readFileSync(join(dir, "index.html"), "utf8");
  const sw = readFileSync(join(dir, "sw.js"), "utf8");
  const refs = [...html.matchAll(/(?:src|href)="\/?([A-Za-z0-9_./-]+\?v=\d+)"/g)]
    .map((m) => "/" + m[1]);
  return [...new Set(refs)].filter((u) => !sw.includes(`"${u}"`));
}

export function stamp(dir = root, next) {
  if (next != null) {
    if (!/^\d+$/.test(String(next))) throw new Error(`bad version: ${next}`);
    const p = join(dir, "sw.js");
    writeFileSync(p, readFileSync(p, "utf8")
      .replace(SW_VERSION_RE, `var VERSION = "alwakil-shell-v${next}";`));
  }
  const v = currentVersion(dir);
  const changed = [];
  for (const f of STAMPED_FILES) {
    const p = join(dir, f);
    const before = readFileSync(p, "utf8");
    const after = before.replace(BUST_RE, `?v=${v}`);
    if (after !== before) { writeFileSync(p, after); changed.push(f); }
  }
  for (const f of LABEL_FILES) {
    const p = join(dir, f);
    const before = readFileSync(p, "utf8");
    const after = before.replace(LABEL_RE, (_, label) => `${label}${v}`);
    if (after !== before) { writeFileSync(p, after); changed.push(f); }
  }
  return { version: v, changed };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const arg = process.argv[2];
  if (arg === "--check") {
    const bad = versionMismatches();
    const gaps = shellGaps();
    if (bad.length || gaps.length) {
      for (const b of bad) console.error(`${b.file}: v${b.found.join(",")} != v${currentVersion()}`);
      for (const g of gaps) console.error(`sw.js SHELL missing ${g}`);
      console.error("Run: npm run stamp");
      process.exit(1);
    }
    console.log(`asset version v${currentVersion()} OK`);
  } else {
    const r = stamp(root, arg);
    console.log(`stamped v${r.version}: ${r.changed.join(", ") || "no changes"}`);
  }
}
