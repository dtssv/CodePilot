// OS-level sandboxing for tool execution. Two layers driven by one
// SandboxConfig: process layer (bash via sandbox-exec/bwrap/WSL) and tool
// layer (assertPathAllowed validates paths before I/O). Pure Node;
// dependency-free; never throws from detection.

import { existsSync, readFileSync, statSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, resolve, sep } from "node:path";
import type { SandboxConfig } from "@codepilot/contracts/permissions.js";
import { filterSpuriousWritablePaths } from "@codepilot/paths/deliveryRoots.js";
import { projectStatePath } from "@codepilot/paths/projectState.js";
import { detectSandboxBackend, slirp4netnsPath } from "./backend.js";
import { checkDangerousArgv, splitDangerArgv } from "./commandChecks.js";
import { isUnder, join2, normPath } from "./pathUtils.js";
import { sensitivePathHit } from "./sensitivePaths.js";
import { parseShell } from "./shellParse.js";
import {
  type DangerCheck,
  type PathCheckResult,
  type ResolvedSandbox,
  SANDBOX_PROMPT_EXTRA_ROOTS_CAP,
  type SandboxBackend,
  type SandboxMode,
} from "@codepilot/contracts/sandbox.js";


/**
 * Validate a path against the policy. `kind` is "read" or "write"; absolute and
 * relative paths resolve against `cwd`. Symlinks aren't resolved here — the
 * process sandbox catches escapes for bash, file tools use realpath callers.
 */
export function assertPathAllowed(
  inputPath: string,
  kind: "read" | "write",
  policy: ResolvedSandbox,
  cwd: string
): PathCheckResult {
  const abs = isAbsolute(inputPath) ? resolve(inputPath) : resolve(cwd, inputPath);

 // Sensitive reads are always blocked — defence in depth, and crucially this
 // applies EVEN when the sandbox is off (file tools would otherwise have no
 // floor at all with mode="off"). Process backends deny them for bash only
 // when their mechanism can express read denial; Landlock requires a launcher
 // that declares the sensitive-read-deny capability.
  if (kind === "read") {
    // Same floor as `sensitivePathHit`: the OS-jail list plus the tool-only
    // tier (`~/.npmrc`, dotenv files) — file tools never need raw secrets.
    if (sensitivePathHit(abs, "read", cwd)) {
      return {
        ok: false,
        reason:
          `sandbox: reading ${abs} is blocked (sensitive path). ` +
          `Ask the user to provide the needed information directly.`,
      };
    }
    return { ok: true };
  }

 // Reads aside, mode "off" imposes no writable-root constraint. The sensitive
 // WRITE floor is enforced upstream in PermissionEngine (forces an interactive
 // confirmation regardless of mode), so a confirmed write still reaches here
 // and is allowed through.
  if (policy.mode === "off") return { ok: true };

 // Writes.
  if (policy.mode === "read-only") {
    return {
      ok: false,
      reason: `sandbox: mode is read-only; writing ${abs} is not allowed.`,
    };
  }
  for (const root of policy.writableRoots) {
    if (isUnder(abs, root)) return { ok: true };
  }
  return {
    ok: false,
    reason:
      `sandbox: writing ${abs} is outside the writable roots ` +
      `(${policy.writableRoots.join(", ")}). ` +
      `Add it to sandbox.writablePaths or sandbox.mode="off" to allow.`,
  };
}

/**
 * Async variant that also resolves symlinks for existing paths, so a symlink
 * inside the workspace can't escape the writable roots. Non-existent paths
 * fall back to the lexical check on the deepest existing ancestor.
 */
export async function assertPathAllowedAsync(
  inputPath: string,
  kind: "read" | "write",
  policy: ResolvedSandbox,
  cwd: string
): Promise<PathCheckResult> {
  const lexical = assertPathAllowed(inputPath, kind, policy, cwd);
  if (!lexical.ok || policy.mode === "off") return lexical;
  const abs = isAbsolute(inputPath) ? resolve(inputPath) : resolve(cwd, inputPath);
 // Resolve the nearest existing ancestor and re-check the real location.
  let probe = abs;
  for (let i = 0; i < 32; i++) {
    try {
      const real = await realpath(probe);
      if (real !== probe) {
 // The roots need the same treatment: on macOS a workspace under
 // /var or /tmp really lives in /private/var, /private/tmp.
        const realRoots = await Promise.all(
          policy.writableRoots.map((r) => realpath(r).catch(() => r)),
        );
        const realPolicy = { ...policy, writableRoots: [...new Set([...policy.writableRoots, ...realRoots])] };
        return assertPathAllowed(real + abs.slice(probe.length), kind, realPolicy, cwd);
      }
      return lexical;
    } catch {
 // probe does not exist — walk up one level.
      const parent = resolve(probe, "..");
      if (parent === probe) break;
      probe = parent;
    }
  }
  return lexical;
}

// ---------------------------------------------------------------------------
// Dangerous command detection (belt-and-braces on top of both layers)
// ---------------------------------------------------------------------------
