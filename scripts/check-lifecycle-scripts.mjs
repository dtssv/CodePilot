#!/usr/bin/env node
// Supply-chain gate: no dependency may run install-time lifecycle scripts
// (preinstall/install/postinstall) unless it is whitelisted in
// scripts/lifecycle-whitelist.json. `prepublish` is ignored: it runs at the
// author's publish time, not on install.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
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

export function findLifecycleOffenders(storeDir, whitelistPackages) {
  const offenders = new Map();
  for (const pj of iterInstalledPackageJsons(storeDir)) {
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
    if (whitelistPackages[name]) continue;
    const version = parsed.version ?? "?";
    if (!offenders.has(name)) offenders.set(name, new Set());
    offenders.get(name).add(`${version} [${hits.join(",")}]`);
  }
  return offenders;
}

function writeInstalledPackage(storeDir, artifactDir, packageName, packageJson) {
  const packageDir = join(storeDir, artifactDir, "node_modules", ...packageName.split("/"));
  mkdirSync(packageDir, { recursive: true });
  writeFileSync(join(packageDir, "package.json"), JSON.stringify(packageJson));
}

function selfTest() {
  const fixture = mkdtempSync(join(tmpdir(), "lifecycle-gate-"));
  try {
    const store = join(fixture, ".pnpm");
    writeInstalledPackage(store, "bad@1.0.0", "bad", {
      name: "bad",
      version: "1.0.0",
      scripts: { postinstall: "node evil.js" },
    });
    writeInstalledPackage(store, "good@1.0.0", "@scope/good", {
      name: "@scope/good",
      version: "1.0.0",
      scripts: { postinstall: "node approved.js" },
    });
    writeInstalledPackage(store, "clean@1.0.0", "clean", {
      name: "clean",
      version: "1.0.0",
      scripts: { prepublish: "echo publish-time only" },
    });
    const offenders = findLifecycleOffenders(store, { "@scope/good": { reason: "fixture" } });
    if (!offenders.has("bad") || offenders.size !== 1) {
      throw new Error(`lifecycle self-test offenders wrong: ${[...offenders.keys()].join(",")}`);
    }
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
}

selfTest();
const offenders = findLifecycleOffenders(join(root, "node_modules", ".pnpm"), whitelist);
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
