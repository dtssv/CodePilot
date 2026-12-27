#!/usr/bin/env node
// Every workspace package reports the root version so release artifacts and
// the published SDK cannot drift apart.
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const expected = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
const failures = [];
for (const group of ["packages", "apps"]) {
  const base = join(root, group);
  if (!existsSync(base)) continue;
  for (const entry of readdirSync(base)) {
    const file = join(base, entry, "package.json");
    if (!existsSync(file)) continue;
    const actual = JSON.parse(readFileSync(file, "utf8")).version;
    if (actual !== expected) failures.push(`${group}/${entry}: ${actual} != ${expected}`);
  }
}
if (failures.length > 0) {
  console.error(`version sync violated (root ${expected}):\n  ${failures.join("\n  ")}`);
  process.exit(1);
}
console.log(`version sync: clean (${expected})`);
