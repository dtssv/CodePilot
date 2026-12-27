#!/usr/bin/env node
// Coverage contract gate: every workspace package exposes test:coverage and
// declares per-package thresholds (leaf packages via coverage-thresholds.json,
// custom configs inline). Ensures coverage is not a core-only promise.

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const thresholds = JSON.parse(readFileSync(join(root, "scripts", "coverage-thresholds.json"), "utf8"));
const failures = [];
const packages = ["packages", "apps"];
const METRICS = ["lines", "functions", "statements", "branches"];
for (const group of packages) {
  const base = join(root, group);
  if (!existsSync(base)) continue;
  for (const name of readdirSync(base)) {
    const dir = join(base, name);
    const pj = join(dir, "package.json");
    if (!existsSync(pj)) continue;
    const pkg = JSON.parse(readFileSync(pj, "utf8"));
    if (!pkg.scripts?.test) continue;
    const label = `${group}/${name}`;
    if (!pkg.scripts?.["test:coverage"]) {
      failures.push(`${label}: missing test:coverage script`);
      continue;
    }
    const leaf = join(dir, "vitest.config.mjs");
    if (existsSync(leaf)) {
      const cfg = thresholds[pkg.name];
      if (!cfg) failures.push(`${label}: missing ${pkg.name} in scripts/coverage-thresholds.json`);
      else for (const m of METRICS) {
        if (!(typeof cfg[m] === "number" && cfg[m] > 0)) failures.push(`${label}: threshold ${m} must be a positive number`);
      }
      continue;
    }
    const custom = existsSync(join(dir, "vitest.config.ts"))
      ? readFileSync(join(dir, "vitest.config.ts"), "utf8")
      : "";
    if (!/thresholds\s*:/.test(custom)) failures.push(`${label}: custom coverage config has no thresholds`);
  }
}
if (failures.length > 0) {
  console.error(`coverage contract gate violations:\n  - ${failures.join("\n  - ")}`);
  process.exit(1);
}
console.log(`coverage contract gate: clean (${Object.keys(thresholds).length} leaf thresholds + custom configs)`);
