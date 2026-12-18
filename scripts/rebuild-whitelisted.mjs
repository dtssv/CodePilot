#!/usr/bin/env node
// Re-run install scripts for whitelisted packages after an `--ignore-scripts`
// install. The whitelist is the single source of truth: only packages a human
// reviewed ever execute lifecycle scripts in this repo.

import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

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

function quoteCmd(arg) {
  if (arg.length === 0) return '""';
  if (!/[\s"&|<>^%]/.test(arg)) return arg;
  return `"${arg.replace(/"/g, '""')}"`;
}

function fail(detail) {
  if (process.env.GITHUB_ACTIONS) process.stdout.write(`::error::${detail}\n`);
  process.stderr.write(`${detail}\n`);
  process.exit(1);
}

// pnpm store layout: node_modules/.pnpm/<name>@<version>/node_modules/<name>
function packageDir(name) {
  const storeDir = join(root, "node_modules", ".pnpm");
  if (!existsSync(storeDir)) return null;
  const prefix = name.startsWith("@") ? `${name.replace("/", "+")}@` : `${name}@`;
  const entry = readdirSync(storeDir).find((e) => e.startsWith(prefix));
  if (!entry) return null;
  const dir = join(storeDir, entry, "node_modules", ...name.split("/"));
  return existsSync(join(dir, "package.json")) ? dir : null;
}

// pnpm 9 runs `node-gyp` from its own dist (10.2.0). That copy does not
// recognize Visual Studio 2026, which is the only compiler on windows-latest.
// Its wrapper only consults npm_config_node_gyp when the script shells out to
// the name `node-gyp`; the log shows pnpm invoking the bundled file directly.
// Run the install script ourselves with node-gyp 12.1.0, which maps VS 18.
let nodeGyp12;
function ensureNodeGyp12() {
  if (nodeGyp12) return nodeGyp12;
  const dir = join(tmpdir(), "codepilot-node-gyp-12.1.0");
  const gyp = join(dir, "node_modules", "node-gyp", "bin", "node-gyp.js");
  if (!existsSync(gyp)) {
    mkdirSync(dir, { recursive: true });
    const line = `npm install --silent --prefix ${quoteCmd(dir)} node-gyp@12.1.0`;
    const result = spawnSync("cmd.exe", ["/d", "/s", "/c", line], {
      cwd: root,
      stdio: "inherit",
      windowsVerbatimArguments: true,
    });
    if (result.status !== 0 || !existsSync(gyp)) fail(`failed to install node-gyp@12.1.0 (${gyp})`);
  }
  nodeGyp12 = gyp;
  return gyp;
}

function runNativeInstall(name) {
  const dir = packageDir(name);
  if (!dir) fail(`cannot find ${name} in the pnpm store`);
  const script = readPkg(join(dir, "package.json")).scripts?.install ?? "";
  const gyp = ensureNodeGyp12();
  const rewritten = script.replace(/\bnode-gyp\b/g, `node ${quoteCmd(gyp)}`);
  const bin = join(dir, "..", ".bin");
  const pathValue = `${bin};${process.env.Path ?? process.env.PATH ?? ""}`;
  process.stdout.write(`${name} install: ${rewritten}\n`);
  const result = spawnSync("cmd.exe", ["/d", "/s", "/c", rewritten], {
    cwd: dir,
    stdio: "inherit",
    env: { ...process.env, PATH: pathValue, Path: pathValue },
    windowsVerbatimArguments: true,
  });
  if (result.status !== 0) fail(`${name} install exited ${result.status ?? "null"}`);
}

// Windows cannot spawn pnpm.cmd without a shell, and shell:true concatenates
// arguments without quoting, so `--filter @scope/pkg` is re-parsed by cmd.
// One quoted command line avoids that. Prefer the pnpm already on PATH (the
// one that just installed the tree); corepack is only the fallback.
function runPnpm(args) {
  const pnpm = spawnSync("pnpm", ["--version"], { stdio: "ignore", shell: true });
  const command = pnpm.status === 0 ? ["pnpm", ...args] : ["corepack", "pnpm", ...args];
  const line = command.map(quoteCmd).join(" ");
  const result = process.platform === "win32"
    ? spawnSync("cmd.exe", ["/d", "/s", "/c", line], {
        cwd: root,
        stdio: "inherit",
        windowsVerbatimArguments: true,
      })
    : spawnSync(command[0], command.slice(1), { cwd: root, stdio: "inherit" });
  if (result.status !== 0) {
    const detail = `${line} exited ${result.status ?? "null"}`;
    if (process.env.GITHUB_ACTIONS) process.stdout.write(`::error::${detail}\n`);
    process.exit(result.status || 1);
  }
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
  const dir = packageDir(name);
  const script = dir ? (readPkg(join(dir, "package.json")).scripts?.install ?? "") : "";
  // Only the Windows compiler lookup is broken. Linux and macOS keep using
  // `pnpm rebuild`, which compiles Node 20 (no prebuild) with the system toolchain.
  if (process.platform === "win32" && script.includes("node-gyp")) {
    runNativeInstall(name);
    continue;
  }
  process.stdout.write(`pnpm --filter ${owner} rebuild ${name}\n`);
  runPnpm(["--filter", owner, "rebuild", name]);
}
