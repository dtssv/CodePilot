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
import { parseShell } from "./shellParse.js";
import {
  type DangerCheck,
  type PathCheckResult,
  type ResolvedSandbox,
  SANDBOX_PROMPT_EXTRA_ROOTS_CAP,
  type SandboxBackend,
  type SandboxMode,
} from "@codepilot/contracts/sandbox.js";


/** True when command output looks like an OS-sandbox write denial (not a
 * parsed path heuristic — just errno-style messages from seatbelt/bwrap). */
export function looksLikeSandboxWriteDenial(text: string): boolean {
  return (
    /Operation not permitted/i.test(text) ||
    /Read-only file system/i.test(text) ||
    /Permission denied/i.test(text) ||
    /\bEPERM\b|\bEROFS\b|\bEACCES\b/.test(text)
  );
}

/** True when command output looks like a network failure the sandbox likely
 * caused (disabled network / bwrap --unshare-net / proxy allowlist). Used to
 * nudge toward a one-command escalation. Deliberately broad. */
export function looksLikeSandboxNetworkDenial(text: string): boolean {
  return (
    /\b(ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|ETIMEDOUT)\b/.test(text) ||
    /Could not resolve host/i.test(text) ||
    /Temporary failure in name resolution/i.test(text) ||
    /Network is unreachable/i.test(text) ||
    /Connection refused/i.test(text) ||
    /(getaddrinfo|dns).{0,40}(failed|ENOTFOUND|EAI_AGAIN)/i.test(text) ||
    /proxy.{0,30}(refused|denied|blocked)/i.test(text)
  );
}
