#!/usr/bin/env node
// Test-shard manifest generator. CI parallelizes `pnpm -r test` across package-
// granularity shards — never finer than a package, so every test process keeps
// its package-cwd invocation contract and the leaf-dist build ordering stays
// uniform across shards. Packages are bin-packed greedily (largest first into
// the lightest shard) by test-file count, so the balance self-adjusts as
// suites grow; ties break by name for determinism.
//
// Usage:
//   node scripts/test-shards.mjs [--shards N] [--json]   emit the manifest
//   node scripts/test-shards.mjs --verify                exit 1 when the
//                                                        largest shard outweighs
//                                                        the mean by >2x minus core
//
// The dominant package (core) is atomic under this contract: no split within
// a package, because intra-package file lists would reintroduce the exact
// per-file invocation drift this design exists to avoid.

import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

function testFileCount(dir) {
  let count = 0;
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.name === "node_modules" || e.name === "dist" || e.name === "dist-embed") continue;
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.test\.tsx?$/.test(e.name)) count += 1;
    }
  };
  walk(dir);
  return count;
}

export function collectPackages() {
  const rows = [];
  for (const base of ["packages", "apps"]) {
    const baseDir = join(ROOT, base);
    for (const name of readdirSync(baseDir)) {
      const dir = join(baseDir, name);
      const pj = join(dir, "package.json");
      if (!existsSync(pj)) continue;
      const pkg = JSON.parse(readFileSync(pj, "utf8"));
      if (!pkg.scripts?.test) continue;
      const count = testFileCount(dir);
      if (count === 0) continue;
      rows.push({ name: pkg.name, count });
    }
  }
  rows.sort((a, b) => b.count - a.count || (a.name < b.name ? -1 : 1));
  return rows;
}

export function packShards(rows, shardCount) {
  const bins = Array.from({ length: shardCount }, (_, i) => ({ id: i + 1, packages: [], count: 0 }));
  for (const row of rows) {
    let lightest = bins[0];
    for (const bin of bins) {
      if (bin.count < lightest.count) lightest = bin;
    }
    lightest.packages.push(row.name);
    lightest.count += row.count;
  }
  return bins.filter((b) => b.packages.length > 0);
}

function main() {
  const args = process.argv.slice(2);
  const shardIdx = args.indexOf("--shards");
  const shardCount = shardIdx >= 0 ? Number.parseInt(args[shardIdx + 1], 10) : 5;
  if (!Number.isFinite(shardCount) || shardCount < 1) {
    console.error("--shards must be a positive integer");
    process.exit(2);
  }
  const rows = collectPackages();
  const bins = packShards(rows, shardCount);
  const total = rows.reduce((s, r) => s + r.count, 0);
  const manifest = {
    shardCount: bins.length,
    totalFiles: total,
    shards: bins.map((b) => ({ id: b.id, count: b.count, packages: b.packages })),
  };
  if (args.includes("--verify")) {
    const mean = total / bins.length;
    const worst = Math.max(...bins.map((b) => b.count));
    console.log(`shards: ${bins.map((b) => b.count).join("/")} (mean ${Math.round(mean)})`);
    if (worst > mean * 2 && !bins.find((b) => b.count === worst)?.packages.includes("@codepilot/core")) {
      console.error("unbalanced beyond core's atomic weight — shard count or packing needs revision");
      process.exit(1);
    }
    return;
  }
  // GitHub Actions matrix consumption: a flat include-list one entry per shard.
  // The label is what CI job names display: the bin's anchor package (rows are
  // packed in descending weight, so packages[0] is always the heaviest member)
  // plus the remaining-member count — never the bare bin number, which says
  // nothing about what the runner actually executes.
  const label = (b) => {
    const short = (n) => n.replace(/^@codepilot\//, "");
    const anchor = short(b.packages[0]);
    return b.packages.length === 1 ? anchor : `${anchor} & ${b.packages.length - 1} more`;
  };
  const matrix = bins.map((b) => ({ id: b.id, label: label(b), packages: b.packages.join(" ") }));
  console.log(JSON.stringify(args.includes("--json") ? manifest : matrix));
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === join(process.argv[1]);
if (isMain) main();
