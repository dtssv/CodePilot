#!/usr/bin/env node
// Re-run install scripts for whitelisted packages after an `--ignore-scripts`
// install. The whitelist is the single source of truth: only packages a human
// reviewed ever execute lifecycle scripts in this repo.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const whitelist = JSON.parse(readFileSync(join(root, "scripts", "lifecycle-whitelist.json"), "utf-8")).packages ?? {};
const names = Object.entries(whitelist)
  .filter(([, meta]) => meta.rebuild)
  .map(([name]) => name);

if (names.length === 0) {
  process.stdout.write("no whitelisted packages marked for rebuild\n");
  process.exit(0);
}

// `pnpm rebuild` re-runs install scripts for exactly the named packages.
// Presence is probed on disk (node_modules/<name>), which is correct for
// direct deps; transitive-only packages (esbuild through vite/tsdown) are
// still rebuilt because pnpm rebuild resolves them through the store. A
// package absent from the tree errors the rebuild, so probe conservatively:
// if neither the top-level path nor any .pnpm entry exists, skip it.
import { existsSync, readdirSync } from "node:fs";
function isPresent(name) {
  if (existsSync(join(root, "node_modules", name, "package.json"))) return true;
  const storeDir = join(root, "node_modules", ".pnpm");
  if (!existsSync(storeDir)) return false;
  const prefix = name.startsWith("@") ? name.replace("/", "+") + "@" : name + "@";
  return readdirSync(storeDir).some((e) => e.startsWith(prefix));
}
const targets = names.filter(isPresent);
const missing = names.filter((n) => !isPresent(n));
if (missing.length) process.stdout.write(`skip (not in this tree): ${missing.join(", ")}\n`);
if (targets.length === 0) process.exit(0);
process.stdout.write(`rebuilding whitelisted: ${targets.join(", ")}\n`);

// Honour the store the tree was actually installed from: a project-local
// store (hermetic installs) mismatches pnpm's global default and rebuild
// fails before doing any work.
function installedStoreDir() {
  try {
    const yaml = readFileSync(join(root, "node_modules", ".modules.yaml"), "utf-8");
    const line = yaml.split("\n").find((l) => l.startsWith("storeDir:"));
    return line ? line.slice("storeDir:".length).trim() : null;
  } catch {
    return null;
  }
}
const storeDir = installedStoreDir();
const args = ["pnpm", "rebuild", ...(storeDir ? ["--store-dir", storeDir] : []), ...targets];
execFileSync("corepack", args, { cwd: root, stdio: "inherit" });
