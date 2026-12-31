import { homedir, tmpdir } from "node:os";
import { dirname, parse, relative, resolve, sep } from "node:path";
import { type ResolvedSandbox } from "@codepilot/contracts/sandbox.js";
import { assertPathAllowed } from "./pathEnforcement.js";
import { isUnder, normPath, resolveHostPath } from "./pathUtils.js";

const BROAD_TOP_LEVEL_NAMES = new Set([
  "etc",
  "usr",
  "var",
  "bin",
  "sbin",
  "lib",
  "lib32",
  "lib64",
  "boot",
  "dev",
  "proc",
  "sys",
  "root",
  "opt",
  "applications",
  "library",
  "system",
  "private",
  "snap",
  "run",
  "home",
  "users",
  "windows",
  "program files",
  "program files (x86)",
  "programdata",
  "tmp",
  "temp",
]);

/** True when a writable-root grant would cover a system, home, temp, or
 * workspace-ancestor directory instead of a scoped project folder. User
 * approvals for single files must never silently widen to these trees. */
export function isBroadWritableRoot(root: string, cwd: string): boolean {
  const abs = resolve(root);
  const norm = normPath(abs);
  const rootDir = parse(abs).root;
  if (!rootDir || norm === normPath(rootDir)) return true;
  const home = resolve(homedir());
  const homeParent = dirname(home);
  const temp = resolve(tmpdir());
  if (norm === normPath(home) || norm === normPath(homeParent)) return true;
  if (norm === normPath(temp)) return true;
  // Any strict ancestor of the workspace, home, or temp tree is too broad.
  if (norm !== normPath(cwd) && isUnder(cwd, abs)) return true;
  if (norm !== normPath(home) && isUnder(home, abs)) return true;
  if (norm !== normPath(temp) && isUnder(temp, abs)) return true;
  // A direct child of the home parent is a user-profile directory (another
  // account's home on multi-user hosts), not a project folder. Skip this when
  // the home itself is rooted in the temp tree (isolated test/CI homes), where
  // the parent is just the shared temp directory holding throwaway projects.
  if (normPath(homeParent) !== normPath(temp) && isUnder(abs, homeParent) && norm !== normPath(home)) {
    const rel = relative(homeParent, abs).split(sep).filter(Boolean);
    if (rel.length === 1) return true;
  }
  const relFromRoot = relative(rootDir, abs).split(sep).filter(Boolean);
  if (relFromRoot.length === 1 && BROAD_TOP_LEVEL_NAMES.has(relFromRoot[0]!.toLowerCase())) return true;
  return false;
}

/**
 * Directory to grant when the user allows a write outside the sandbox: the
 * parent of the file path (so sibling files work). Returns undefined when the
 * parent would be an overly broad grant (filesystem/drive root, home, temp
 * root, system tree, or workspace ancestor).
 */
export function writableRootForTarget(inputPath: string, cwd: string): string | undefined {
  const abs = resolveHostPath(inputPath, cwd);
  const parent = dirname(abs);
  const root = parent === abs ? abs : parent;
  return isBroadWritableRoot(root, cwd) ? undefined : root;
}

/** True when `inputPath` resolves outside every writable root (write would fail). */
export function isWriteOutsideSandbox(inputPath: string, policy: ResolvedSandbox, cwd: string): boolean {
  if (policy.mode === "off" || policy.mode === "read-only") return false;
  return !assertPathAllowed(inputPath, "write", policy, cwd).ok;
}

/**
 * True when `inputPath` is inside the working set (cwd ∪ extra dirs ∪ `roots`).
 * Prefix check with platform-aware normalization (no symlink resolution — use
 * the async guard).
 */
export function isInsideWorkingSet(inputPath: string, cwd: string, roots: readonly string[]): boolean {
  const abs = resolveHostPath(inputPath, cwd);
  if (isUnder(abs, cwd)) return true;
  for (const r of roots) {
    if (r && isUnder(abs, r)) return true;
  }
  return false;
}

/** Deep-copy a resolved policy so the copy can be mutated (e.g. {@link
 * addWritableRoot}) without widening the original. The nested arrays and the
 * networkPolicy object are copied — a shallow spread would alias the parent's
 * `writableRoots`/`writablePaths` and leak the extra root back into it. */
export function cloneSandbox(policy: ResolvedSandbox): ResolvedSandbox {
  return {
    ...policy,
    networkPolicy: {
      ...policy.networkPolicy,
      allow: [...policy.networkPolicy.allow],
      allowPorts: [...policy.networkPolicy.allowPorts],
    },
    writablePaths: [...policy.writablePaths],
    writableRoots: [...policy.writableRoots],
    protectedSubpaths: [...policy.protectedSubpaths],
  };
}

/** Mutate `policy` to include an extra writable root (idempotent). Grants are
 * exact: a root that does not exist yet is inert — enforcement never widens
 * to its ancestors, so a mistyped path cannot turn a parent directory
 * writable. Interactive grants that must be creatable create the directory
 * chain at grant time (see expandWritablePath). */
export function addWritableRoot(policy: ResolvedSandbox, root: string, cwd: string = policy.writableRoots[0] ?? process.cwd()): void {
  const abs = resolve(root);
  if (isBroadWritableRoot(abs, cwd)) {
    throw new Error(`refusing to grant an overly broad writable root: ${abs}`);
  }
  if (!policy.writableRoots.some((r) => normPath(r) === normPath(abs))) {
    policy.writableRoots.push(abs);
  }
  if (!policy.writablePaths.some((r) => normPath(r) === normPath(abs))) {
    policy.writablePaths.push(abs);
  }
}
