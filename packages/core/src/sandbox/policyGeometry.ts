// OS-level sandboxing for tool execution. Two layers driven by one
// SandboxConfig: process layer (bash via sandbox-exec/bwrap/WSL) and tool
// layer (assertPathAllowed validates paths before I/O). Pure Node;
// dependency-free; never throws from detection.

import { existsSync, readFileSync, statSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, resolve, sep } from "node:path";
import type { SandboxConfig } from "../types.js";
import { filterSpuriousWritablePaths } from "../workspace/deliveryRoots.js";
import { projectStatePath } from "../workspace/projectState.js";
import { detectSandboxBackend, slirp4netnsPath } from "./backend.js";
import { assertPathAllowed } from "./pathEnforcement.js";
import { isUnder, join2, normPath } from "./pathUtils.js";
import { parseShell } from "./shellParse.js";
import {
  type DangerCheck,
  type PathCheckResult,
  type ResolvedSandbox,
  SANDBOX_PROMPT_EXTRA_ROOTS_CAP,
  type SandboxBackend,
  type SandboxMode,
} from "./types.js";


/**
 * Directory to grant when the user allows a write outside the sandbox: the
 * parent of the file path (so sibling files work). {@link addWritableRoot}
 * also grants a non-existent parent so the OS sandbox can `mkdir` it.
 */
export function writableRootForTarget(inputPath: string, cwd: string): string {
  const abs = isAbsolute(inputPath) ? resolve(inputPath) : resolve(cwd, inputPath);
  const parent = dirname(abs);
  return parent === abs ? abs : parent;
}

/** True when `inputPath` resolves outside every writable root (write would fail). */
export function isWriteOutsideSandbox(
  inputPath: string,
  policy: ResolvedSandbox,
  cwd: string,
): boolean {
  if (policy.mode === "off" || policy.mode === "read-only") return false;
  return !assertPathAllowed(inputPath, "write", policy, cwd).ok;
}

/**
 * True when `inputPath` is inside the working set (cwd ∪ extra dirs ∪ `roots`).
 * Prefix check with platform-aware normalization (no symlink resolution — use
 * the async guard).
 */
export function isInsideWorkingSet(
  inputPath: string,
  cwd: string,
  roots: readonly string[],
): boolean {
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

/** Mutate `policy` to include an extra writable root (idempotent).
 * If `root` does not exist yet, also records its parent in the policy so
 * path-guard checks and the OS profile (see {@link buildSeatbeltProfile})
 * agree that creating `root` is allowed. */
export function addWritableRoot(policy: ResolvedSandbox, root: string): void {
  const abs = resolve(root);
  const toAdd = [abs];
  if (!existsSync(abs)) {
    const parent = dirname(abs);
    if (parent !== abs) toAdd.push(parent);
  }
  for (const p of toAdd) {
    if (!policy.writableRoots.some((r) => normPath(r) === normPath(p))) {
      policy.writableRoots.push(p);
    }
    if (!policy.writablePaths.some((r) => normPath(r) === normPath(p))) {
      policy.writablePaths.push(p);
    }
  }
}
