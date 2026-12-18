#!/usr/bin/env node
// Re-run install scripts for whitelisted packages after an `--ignore-scripts`
// install. The whitelist is the single source of truth: only packages a human
// reviewed ever execute lifecycle scripts in this repo.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync, spawnSync } from "node:child_process";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const whitelist = JSON.parse(readFileSync(join(root, "scripts", "lifecycle-whitelist.json"), "utf-8")).packages ?? {};
const names = Object.entries(whitelist)
  .filter(([, meta]) => meta.rebuild)
  .map(([name]) => name);

if (names.length === 0) {
  process.stdout.write("no whitelisted packages marked for rebuild\n");
  process.exit(0);
}

// Presence is probed on disk. A root `pnpm rebuild <name>` is a no-op for
// packages that are only workspace dependencies (better-sqlite3 under
// session-store): it exits 0 without running their install script, so the
// native binding never appears and callers fail soft. Rebuild through the
// workspace package that declares the dependency instead.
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

function readPkg(path) {
  return JSON.parse(readFileSync(path, "utf-8"));
}

function dependsOn(pkg, name) {
  return Boolean(
    pkg.dependencies?.[name] || pkg.devDependencies?.[name] || pkg.optionalDependencies?.[name],
  );
}

/** Workspace packages that declare `name` directly. `pnpm --filter <pkg> rebuild`
 * re-runs that package's dependency install scripts; a root `pnpm rebuild <name>`
 * does not, for transitive names. */
function workspaceImporters(depName) {
  const found = [];
  const rootPkg = readPkg(join(root, "package.json"));
  if (dependsOn(rootPkg, depName)) found.push(rootPkg.name);
  for (const group of ["packages", "apps"]) {
    const dir = join(root, group);
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir)) {
      const pkgPath = join(dir, entry, "package.json");
      if (!existsSync(pkgPath)) continue;
      const pkg = readPkg(pkgPath);
      if (pkg.name && dependsOn(pkg, depName)) found.push(pkg.name);
    }
  }
  return found;
}

const orphans = [];
for (const name of targets) {
  if (workspaceImporters(name).length === 0) orphans.push(name);
}
if (orphans.length) {
  process.stdout.write(
    `skip (no direct workspace importer; a root pnpm rebuild would no-op): ${orphans.join(", ")}\n`,
  );
}
if (orphans.length === targets.length) process.exit(0);

// shell:true — Windows rejects spawn of pnpm.cmd / corepack.cmd without a shell.
// Prefer corepack so the packageManager pin is honoured when it is installed;
// GitHub's pnpm/action-setup puts pnpm itself on PATH when corepack is absent.
function runPnpm(args) {
  const corepack = spawnSync("corepack", ["--version"], { stdio: "ignore", shell: true });
  const cmd = corepack.status === 0 ? "corepack" : "pnpm";
  const full = corepack.status === 0 ? ["pnpm", ...args] : args;
  execFileSync(cmd, full, { cwd: root, stdio: "inherit", shell: true });
}

// One importer per native package is enough: the binding lives in the shared
// pnpm store, not in the importer.
const rebuilt = new Set();
for (const name of targets) {
  if (orphans.includes(name)) continue;
  const owner = workspaceImporters(name)[0];
  const key = `${owner}\0${name}`;
  if (rebuilt.has(key)) continue;
  rebuilt.add(key);
  process.stdout.write(`pnpm --filter ${owner} rebuild ${name}\n`);
  runPnpm(["--filter", owner, "rebuild", name]);
}
