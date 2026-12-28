#!/usr/bin/env node
// Pack a self-contained @codepilot/sdk tarball. Workspace packages are private,
// so the published artifact vendors them (and their production npm deps) via
// bundledDependencies. An empty project can then install the tarball alone.

import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SDK_ROOT = join(REPO_ROOT, "packages", "sdk");
export const DEFAULT_SDK_PACK_DIR = join(REPO_ROOT, "dist", "release", "sdk");

/** Directory the SDK tarball is written to. `CODEPILOT_SDK_PACK_DIR` overrides
 * the default (used by tests and callers staging a release elsewhere). */
export function sdkPackDir(env = process.env) {
  return env.CODEPILOT_SDK_PACK_DIR ? resolve(env.CODEPILOT_SDK_PACK_DIR) : DEFAULT_SDK_PACK_DIR;
}

const OUT_DIR = sdkPackDir();

function fail(msg) {
  throw new Error(msg);
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function resolvePackageDir(fromPkgJson, name) {
  let dir = dirname(fromPkgJson);
  while (true) {
    const candidate = join(dir, "node_modules", name);
    if (existsSync(join(candidate, "package.json"))) return candidate;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  for (const start of [fromPkgJson, join(REPO_ROOT, "package.json")]) {
    const req = createRequire(start);
    try {
      let resolved = dirname(req.resolve(name));
      while (resolved !== dirname(resolved)) {
        const candidate = join(resolved, "package.json");
        if (existsSync(candidate) && readJson(candidate).name === name) return resolved;
        resolved = dirname(resolved);
      }
    } catch {
      /* try the next resolver root */
    }
  }
  throw new Error(`cannot resolve ${name} from ${fromPkgJson}`);
}

/** Strip Windows' `\\?\` namespace prefix: Node 20's fs.cpSync hands the
 * filter namespace-prefixed source paths while realpathSync returns plain
 * paths, which broke prefix-relative filtering and copied node_modules. */
function plainPath(p) {
  if (p.startsWith("\\\\?\\UNC\\")) return `\\\\${p.slice(8)}`;
  if (p.startsWith("\\\\?\\")) return p.slice(4);
  return p;
}

function copyPackage(srcDir, destDir) {
  mkdirSync(destDir, { recursive: true });
  const root = plainPath(srcDir);
  cpSync(srcDir, destDir, {
    recursive: true,
    dereference: true,
    filter: (src) => {
      const rel = relative(root, plainPath(src));
      if (!rel) return true;
      const parts = rel.split(/[/\\]/);
      if (parts.includes("node_modules") || parts.includes(".turbo")) return false;
      return !["src", "test", "tests", "coverage"].includes(parts[0]) && !rel.endsWith(".tsbuildinfo");
    },
  });
}

function rewriteWorkspaceDeps(pkg) {
  const next = { ...pkg, private: false };
  for (const field of ["dependencies", "optionalDependencies", "peerDependencies"]) {
    if (!next[field]) continue;
    const rewritten = {};
    for (const [name, spec] of Object.entries(next[field])) {
      rewritten[name] = typeof spec === "string" && spec.startsWith("workspace:")
        ? next.version ?? "1.0.0"
        : spec;
    }
    next[field] = rewritten;
  }
  delete next.devDependencies;
  delete next.scripts;
  // npm pack honours `files`; native prebuilds and catalogs live outside dist.
  delete next.files;
  return next;
}

function vendorTree(rootPkgJson, stageModules, seen) {
  const pkg = readJson(rootPkgJson);
  const deps = {
    ...(pkg.dependencies ?? {}),
    ...(pkg.optionalDependencies ?? {}),
  };
  for (const name of Object.keys(deps)) {
    if (seen.has(name)) continue;
    let srcDir;
    try {
      srcDir = resolvePackageDir(rootPkgJson, name);
    } catch (err) {
      if (pkg.optionalDependencies?.[name]) continue;
      throw err;
    }
    const realDir = realpathSync(srcDir);
    seen.set(name, realDir);
    const destDir = join(stageModules, name);
    copyPackage(realDir, destDir);
    const vendored = rewriteWorkspaceDeps(readJson(join(realDir, "package.json")));
    writeFileSync(join(destDir, "package.json"), JSON.stringify(vendored, null, 2));
    vendorTree(join(realDir, "package.json"), stageModules, seen);
  }
}

function main() {
  if (process.argv.includes("--print-out-dir")) {
    console.log(OUT_DIR);
    return;
  }
  if (!existsSync(join(SDK_ROOT, "dist", "index.js"))) {
    fail("packages/sdk/dist/index.js missing — build @codepilot/sdk first");
  }
  const stage = mkdtempSync(join(tmpdir(), "cp-sdk-pack-"));
  try {
    const sdkPkg = rewriteWorkspaceDeps(readJson(join(SDK_ROOT, "package.json")));
    cpSync(join(SDK_ROOT, "dist"), join(stage, "dist"), { recursive: true });
    if (existsSync(join(SDK_ROOT, "README.md"))) {
      cpSync(join(SDK_ROOT, "README.md"), join(stage, "README.md"));
    }
    const stageModules = join(stage, "node_modules");
    mkdirSync(stageModules, { recursive: true });
    const seen = new Map();
    vendorTree(join(SDK_ROOT, "package.json"), stageModules, seen);
    const bundled = [...seen.keys()].sort();
    sdkPkg.dependencies = Object.fromEntries(
      bundled.map((name) => [name, readJson(join(stageModules, name, "package.json")).version ?? "1.0.0"]),
    );
    sdkPkg.bundledDependencies = bundled;
    sdkPkg.files = ["dist", "README.md"];
    writeFileSync(join(stage, "package.json"), JSON.stringify(sdkPkg, null, 2));

    mkdirSync(OUT_DIR, { recursive: true });
    for (const name of readdirSync(OUT_DIR)) {
      if (name.endsWith(".tgz")) rmSync(join(OUT_DIR, name), { force: true });
    }
    // npm pack silently fails on this tree when bundledDependencies lists the
    // full vendored graph, so emit an npm-compatible tarball directly.
    const packRoot = mkdtempSync(join(tmpdir(), "cp-sdk-tar-"));
    try {
      const pkgDir = join(packRoot, "package");
      cpSync(stage, pkgDir, { recursive: true });
      // Keep tar's paths relative: GNU tar on Windows treats an archive path
      // like `C:\...` as a remote host. Stage locally and copy into OUT_DIR.
      const filename = `codepilot-sdk-${sdkPkg.version ?? "1.0.0"}.tgz`;
      const outFile = join(OUT_DIR, filename);
      const packed = spawnSync("tar", ["-czf", "package.tgz", "-C", ".", "package"], {
        cwd: packRoot,
        encoding: "utf8",
      });
      if (packed.status !== 0) {
        fail(packed.stderr || packed.stdout || "tar pack failed");
      }
      const localTar = join(packRoot, "package.tgz");
      if (!existsSync(localTar)) fail(`SDK tarball missing after tar pack: ${localTar}`);
      cpSync(localTar, outFile);
      console.log(outFile);
    } finally {
      rmSync(packRoot, { recursive: true, force: true });
    }
  } finally {
    if (process.env.CODEPILOT_SDK_KEEP_STAGE === "1") {
      console.error(`[package-sdk] kept stage ${stage}`);
    } else {
      rmSync(stage, { recursive: true, force: true });
    }
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    main();
  } catch (err) {
    console.error(`[package-sdk] ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
    process.exit(1);
  }
}
