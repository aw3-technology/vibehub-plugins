#!/usr/bin/env node
// Vendors the files the action needs from elsewhere in the repo into
// action/vendor/, so `uses: ./action` (or `uses: <owner>/<repo>/action@<ref>`)
// runs with no npm install step:
//   sdk/src/index.js       → vendor/vibehub-sdk.mjs   (capture mode)
//   scripts/vb-notes.mjs   → vendor/vb-notes.mjs      (pr-context mode)
//   scripts/vb-redact.mjs  → vendor/vb-redact.mjs     (imported by vb-notes)
//
//   node action/scripts/sync-sdk.mjs          copy them in
//   node action/scripts/sync-sdk.mjs --check  exit 1 if a copy is stale
//
// tests/action/sdk-sync.test.mjs runs the same comparison in CI.
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ACTION = join(dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = join(ACTION, "..");
export const VENDORED = [
  ["sdk/src/index.js", "action/vendor/vibehub-sdk.mjs"],
  ["scripts/vb-notes.mjs", "action/vendor/vb-notes.mjs"],
  ["scripts/vb-redact.mjs", "action/vendor/vb-redact.mjs"],
];

let stale = 0;
for (const [from, to] of VENDORED) {
  const src = readFileSync(join(ROOT, from), "utf8");
  const target = join(ROOT, to);
  const current = existsSync(target) ? readFileSync(target, "utf8") : null;
  if (current === src) continue;
  if (process.argv.includes("--check")) {
    console.error(`${to} is out of date; run node action/scripts/sync-sdk.mjs`);
    stale++;
  } else {
    writeFileSync(target, src);
    console.log(`updated ${to}`);
  }
}
if (stale) process.exit(1);
if (process.argv.includes("--check")) console.log("action/vendor is in sync");
