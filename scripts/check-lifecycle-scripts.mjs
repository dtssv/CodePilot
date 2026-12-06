#!/usr/bin/env node
// Supply-chain gate: no dependency may run install-time lifecycle scripts
// (preinstall/install/postinstall) unless it is whitelisted in
// scripts/lifecycle-whitelist.json. The scan walks the installed pnpm store
// layout — deterministic for the tree actually installed on this machine.
// `prepublish` is ignored: it runs at the author's publish time, not on install.

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const whitelistPath = join(root, "scripts", "lifecycle-whitelist.json");
const whitelist = JSON.parse(readFileSync(whitelistPath, "utf-8")).packages ?? {};

const LIFECYCLE_KEYS = ["preinstall", "install", "postinstall"];

function* iterInstalledPackageJsons(storeDir) {
  if (!existsSync(storeDir)) return;
  for (const entry of readdirSync(storeDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const pkgRoot = join(storeDir, entry.name, "node_modules");
    if (!existsSync(pkgRoot)) continue;
    for (const inner of readdirSync(pkgRoot, { withFileTypes: true })) {
      if (!inner.isDirectory()) continue;
      if (inner.name.startsWith("@")) {
        const scopeDir = join(pkgRoot, inner.name);
        for (const scoped of readdirSync(scopeDir, { withFileTypes: true })) {
          if (!scoped.isDirectory()) continue;
          const pj = join(scopeDir, scoped.name, "package.json");
          if (existsSync(pj)) yield pj;
        }
      } else {
        const pj = join(pkgRoot, inner.name, "package.json");
        if (existsSync(pj)) yield pj;
      }
    }
  }
}

const offenders = new Map();
for (const pj of iterInstalledPackageJsons(join(root, "node_modules", ".pnpm"))) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(pj, "utf-8"));
  } catch {
    continue;
  }
  const scripts = parsed.scripts ?? {};
  const hits = LIFECYCLE_KEYS.filter((k) => typeof scripts[k] === "string" && scripts[k].trim());
  if (hits.length === 0) continue;
  const name = parsed.name ?? pj;
  if (whitelist[name]) continue;
  const version = parsed.version ?? "?";
  if (!offenders.has(name)) offenders.set(name, new Set());
  offenders.get(name).add(`${version} [${hits.join(",")}]`);
}

if (offenders.size > 0) {
  process.stderr.write(
    "Lifecycle-script gate: dependencies outside the whitelist carry install-time scripts.\n" +
      "Review each one; if it is legitimate, add it to scripts/lifecycle-whitelist.json with a reason.\n\n",
  );
  for (const [name, versions] of [...offenders.entries()].sort()) {
    process.stderr.write(`  ${name}: ${[...versions].join(", ")}\n`);
  }
  process.exit(1);
}
process.stdout.write("lifecycle-script gate: clean\n");
