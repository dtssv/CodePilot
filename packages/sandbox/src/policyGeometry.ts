import { dirname, isAbsolute, resolve } from "node:path";
import { assertPathAllowed } from "./pathEnforcement.js";
import { isUnder, normPath } from "./pathUtils.js";
import { type ResolvedSandbox } from "@codepilot/contracts/sandbox.js";

/**
 * Directory to grant when the user allows a write outside the sandbox: the
 * parent of the file path (so sibling files work).
 */
export function writableRootForTarget(inputPath: string, cwd: string): string {
  const abs = isAbsolute(inputPath) ? resolve(inputPath) : resolve(cwd, inputPath);
  const parent = dirname(abs);
  return parent === abs ? abs : parent;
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
  const abs = isAbsolute(inputPath) ? resolve(inputPath) : resolve(cwd, inputPath);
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
export function addWritableRoot(policy: ResolvedSandbox, root: string): void {
  const abs = resolve(root);
  if (!policy.writableRoots.some((r) => normPath(r) === normPath(abs))) {
    policy.writableRoots.push(abs);
  }
  if (!policy.writablePaths.some((r) => normPath(r) === normPath(abs))) {
    policy.writablePaths.push(abs);
  }
}
