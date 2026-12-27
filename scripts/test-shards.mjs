#!/usr/bin/env node
// Test-shard manifest generator. CI parallelizes the suite across shards
// balanced by test-file count. Non-core packages stay atomic so every test
// process keeps its package-cwd invocation contract; core is large enough to
// shard its test files directly, and each shard runs its slice with the
// package as cwd.

import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

function testFiles(dir) {
  const files = [];
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.name === "node_modules" || e.name === "dist" || e.name === "dist-embed") continue;
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.test\.tsx?$/.test(e.name)) files.push(p);
    }
  };
  walk(dir);
  return files.sort();
}

export function collectPackages() {
  const packages = [];
  let coreTests = [];
  for (const base of ["packages", "apps"]) {
    const baseDir = join(ROOT, base);
    for (const name of readdirSync(baseDir)) {
      const dir = join(baseDir, name);
      const pj = join(dir, "package.json");
      if (!existsSync(pj)) continue;
      const pkg = JSON.parse(readFileSync(pj, "utf8"));
      if (!pkg.scripts?.test) continue;
      const files = testFiles(join(dir, "test"));
      if (files.length === 0) continue;
      if (pkg.name === "@codepilot/core") {
        coreTests = files.map((f) => f.slice(dir.length + 1));
        continue;
      }
      packages.push({ name: pkg.name, count: files.length });
    }
  }
  packages.sort((a, b) => b.count - a.count || (a.name < b.name ? -1 : 1));
  return { packages, coreTests };
}

export function packShards(packages, coreTests, shardCount) {
  const bins = Array.from({ length: shardCount }, (_, i) => ({
    id: i + 1,
    packages: [],
    coreTests: [],
    count: 0,
  }));
  for (const row of packages) {
    let lightest = bins[0];
    for (const bin of bins) {
      if (bin.count < lightest.count) lightest = bin;
    }
    lightest.packages.push(row.name);
    lightest.count += row.count;
  }
  let coreIndex = 0;
  for (const file of coreTests) {
    let lightest = bins[0];
    for (const bin of bins) {
      if (bin.count < lightest.count) lightest = bin;
      else if (bin.count === lightest.count && bin.coreTests.length < lightest.coreTests.length) lightest = bin;
    }
    lightest.coreTests.push(file);
    lightest.count += 1;
    coreIndex += 1;
  }
  bins.sort((a, b) => b.count - a.count || a.id - b.id);
  return bins.filter((b) => b.packages.length > 0 || b.coreTests.length > 0).map((b, i) => ({ ...b, id: i + 1 }));
}

export function manifest(shardCount) {
  const { packages, coreTests } = collectPackages();
  const bins = packShards(packages, coreTests, shardCount);
  const total = bins.reduce((sum, b) => sum + b.count, 0);
  return {
    shardCount: bins.length,
    totalFiles: total,
    shards: bins.map((b) => ({ id: b.id, count: b.count, packages: b.packages, coreTests: b.coreTests })),
  };
}

function main() {
  const args = process.argv.slice(2);
  const shardIdx = args.indexOf("--shards");
  const shardCount = shardIdx >= 0 ? Number.parseInt(args[shardIdx + 1], 10) : 5;
  if (!Number.isFinite(shardCount) || shardCount < 1) {
    console.error("--shards must be a positive integer");
    process.exit(2);
  }
  const result = manifest(shardCount);
  if (args.includes("--verify")) {
    const mean = result.totalFiles / result.shards.length;
    const worst = Math.max(...result.shards.map((s) => s.count));
    console.log(`shards: ${result.shards.map((s) => s.count).join("/")} (mean ${Math.round(mean)})`);
    if (worst > mean * 2) {
      console.error("unbalanced beyond 2x the mean — shard count or packing needs revision");
      process.exit(1);
    }
    return;
  }
  const label = (shard) => {
    const short = (n) => n.replace(/^@codepilot\//, "");
    const parts = [];
    if (shard.packages.length > 0) {
      const anchor = short(shard.packages[0]);
      parts.push(shard.packages.length === 1 ? anchor : `${anchor} & ${shard.packages.length - 1} more`);
    }
    if (shard.coreTests.length > 0) parts.push(`core[${shard.coreTests.length}]`);
    return parts.join(" + ");
  };
  const matrix = result.shards.map((shard) => ({
    id: shard.id,
    label: label(shard),
    packages: shard.packages.join(" "),
    coreTests: shard.coreTests.join(" "),
  }));
  console.log(JSON.stringify(args.includes("--json") ? result : matrix));
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === join(process.argv[1]);
if (isMain) main();
