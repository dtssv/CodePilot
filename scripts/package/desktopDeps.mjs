/**
 * Stage the desktop app's runtime node_modules as a flat tree of real files.
 *
 * The pnpm workspace keeps each package's own node_modules beside it, so a
 * literal recursive copy nests @codepilot packages several levels deep. That
 * duplicates megabytes and pushes native files past Windows' 260-character
 * MAX_PATH, which NSIS cannot rename or remove while upgrading an install.
 * Resolve the production dependency closure from apps/desktop instead and copy
 * each package once at the root node_modules, nesting only a second version of
 * a package under its importer when two versions are installed.
 */

import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SKIP_EVERYWHERE = new Set(["node_modules", ".bin"]);
const SKIP_IN_WORKSPACE = new Set([...SKIP_EVERYWHERE, "src", "test", "tests", "coverage"]);

function nodeModulesPaths(fromDir) {
  const paths = [];
  let dir = resolve(fromDir);
  while (true) {
    if (basename(dir) !== "node_modules") paths.push(join(dir, "node_modules"));
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return paths;
}

/** Resolve a package directory the way Node does, without honoring exports. */
export function resolvePackageDir(name, fromDir) {
  for (const modulesDir of nodeModulesPaths(fromDir)) {
    const candidate = join(modulesDir, ...name.split("/"));
    const manifest = join(candidate, "package.json");
    if (!existsSync(manifest)) continue;
    try {
      return { dir: realpathSync(candidate), pkg: JSON.parse(readFileSync(manifest, "utf8")) };
    } catch {
      continue;
    }
  }
  return null;
}

function isWorkspacePackage(dir) {
  const rel = relative(REPO_ROOT, dir);
  if (!rel || rel.startsWith("..") || rel.includes(`..${sep}`)) return false;
  const top = rel.split(sep)[0];
  return top === "packages" || top === "apps";
}

function collectGraph(appDir) {
  const rootPkg = JSON.parse(readFileSync(join(appDir, "package.json"), "utf8"));
  const nodes = new Map();
  const rootDeps = [];
  const queue = [];

  const add = (name, fromDir, required) => {
    const resolved = resolvePackageDir(name, fromDir);
    if (!resolved) {
      if (required) throw new Error(`desktop runtime dependency ${name} is missing (from ${fromDir})`);
      return null;
    }
    let node = nodes.get(resolved.dir);
    if (!node) {
      node = { real: resolved.dir, pkg: resolved.pkg, deps: new Map() };
      nodes.set(resolved.dir, node);
      queue.push(node);
    }
    return node;
  };

  for (const name of Object.keys(rootPkg.dependencies ?? {})) {
    const node = add(name, appDir, true);
    if (node) rootDeps.push({ name, node });
  }
  if (rootDeps.length === 0) throw new Error("desktop package.json has no runtime dependencies");

  while (queue.length > 0) {
    const node = queue.shift();
    for (const name of Object.keys(node.pkg.dependencies ?? {})) {
      const dep = add(name, node.real, true);
      if (dep) node.deps.set(name, dep);
    }
    for (const name of Object.keys(node.pkg.optionalDependencies ?? {})) {
      if (node.deps.has(name)) continue;
      const dep = add(name, node.real, false);
      if (dep) node.deps.set(name, dep);
    }
  }
  return { nodes, rootDeps };
}

function chooseRootVersions(nodes, rootDeps) {
  const refs = new Map();
  const count = (name, node) => {
    let byNode = refs.get(name);
    if (!byNode) {
      byNode = new Map();
      refs.set(name, byNode);
    }
    byNode.set(node, (byNode.get(node) ?? 0) + 1);
  };
  for (const { name, node } of rootDeps) count(name, node);
  for (const node of nodes.values()) {
    for (const [name, dep] of node.deps) count(name, dep);
  }

  const rootByName = new Map();
  for (const [name, byNode] of refs) {
    let best = null;
    let bestCount = -1;
    for (const [node, n] of byNode) {
      if (n > bestCount) {
        best = node;
        bestCount = n;
      }
    }
    rootByName.set(name, best);
  }
  return rootByName;
}

function copyTree(from, to, compact, stack) {
  const real = realpathSync(from);
  if (stack.has(real)) return { files: 0, bytes: 0 };
  stack.add(real);
  mkdirSync(to, { recursive: true });
  const skip = compact ? SKIP_IN_WORKSPACE : SKIP_EVERYWHERE;
  let files = 0;
  let bytes = 0;
  for (const name of readdirSync(from)) {
    if (skip.has(name) || name.endsWith(".map")) continue;
    const src = join(from, name);
    const dest = join(to, name);
    const st = lstatSync(src);
    if (st.isSymbolicLink()) {
      const target = realpathSync(src);
      const targetStat = statSync(target);
      if (targetStat.isDirectory()) {
        const copied = copyTree(target, dest, compact, stack);
        files += copied.files;
        bytes += copied.bytes;
      } else if (targetStat.isFile()) {
        mkdirSync(dirname(dest), { recursive: true });
        copyFileSync(target, dest);
        if (process.platform !== "win32") chmodSync(dest, targetStat.mode);
        files += 1;
        bytes += targetStat.size;
      }
      continue;
    }
    if (st.isDirectory()) {
      const copied = copyTree(src, dest, compact, stack);
      files += copied.files;
      bytes += copied.bytes;
      continue;
    }
    if (!st.isFile()) continue;
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(src, dest);
    if (process.platform !== "win32") chmodSync(dest, st.mode);
    files += 1;
    bytes += st.size;
  }
  stack.delete(real);
  return { files, bytes };
}

/**
 * Replace deployDir/node_modules with the flat production dependency closure.
 * @param {string} appDir
 * @param {string} deployDir
 */
export function stageProductionNodeModules(appDir, deployDir) {
  const { nodes, rootDeps } = collectGraph(appDir);
  const rootByName = chooseRootVersions(nodes, rootDeps);

  const planned = new Map();
  const placements = [];
  const plan = (rel, node) => {
    const existing = planned.get(rel);
    if (existing) {
      if (existing !== node) throw new Error(`conflicting package versions planned at ${rel}`);
      return;
    }
    planned.set(rel, node);
    placements.push({ rel, node });
  };

  for (const [name, node] of rootByName) {
    plan(join("node_modules", ...name.split("/")), node);
  }
  for (let i = 0; i < placements.length; i++) {
    const { rel, node } = placements[i];
    for (const [name, dep] of node.deps) {
      if (rootByName.get(name) === dep) continue;
      plan(join(rel, "node_modules", ...name.split("/")), dep);
    }
  }

  const destModules = join(deployDir, "node_modules");
  mkdirSync(destModules, { recursive: true });
  let files = 0;
  let bytes = 0;
  for (const { rel, node } of placements) {
    const copied = copyTree(
      node.real,
      join(deployDir, rel),
      isWorkspacePackage(node.real),
      new Set(),
    );
    files += copied.files;
    bytes += copied.bytes;
  }
  return { packages: placements.length, files, bytes };
}
