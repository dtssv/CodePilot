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

// ---------------------------------------------------------------------------
// Layer 2: file-tool path guard
// ---------------------------------------------------------------------------


export const CODEPILOT_CONTROL_FILES = [
  "config.json",
  "mcp.json",
  "mcp-trust.json",
  "plugins",
  "skills",
  "bin",
  "scheduled-tasks.json",
];

/** Daemon / remote-control credential files: unreadable from the jail too, or
 * a sandboxed command could lift the token and drive the unsandboxed daemon. */
export const CODEPILOT_CREDENTIAL_FILES = ["server.json", "serve.json", "remote-control.json"];

/**
 * Paths that file tools (and the Seatbelt profile) refuse to read, no
 * matter the mode. Reads of these require the user to do it themselves.
 * Also masked inside the bwrap / WSL jails (`bwrapSensitiveMasks`). NOT
 * enforced by the Landlock backend, whose launcher can only grant access —
 * there the file-tool floor and the bash token ask are the only guards.
 */
export const SENSITIVE_READ_PATHS: string[] = [
  join2(homedir(), ".ssh"),
  // Whole directories: `~/.aws/config` (credential_process / SSO), the SSO and
  // CLI caches, and kubeconfig fragments under `~/.kube` carry tokens too.
  join2(homedir(), ".aws"),
  join2(homedir(), ".gnupg"),
  join2(homedir(), ".kube"),
  // Plaintext tokens read by curl/git (`.netrc`, `.git-credentials`), twine
  // (`.pypirc`), the GitHub CLI (`hosts.yml`) and docker (`auths`).
  join2(homedir(), ".netrc"),
  join2(homedir(), ".git-credentials"),
  join2(homedir(), ".pypirc"),
  join2(homedir(), ".config", "gh"),
  join2(homedir(), ".docker", "config.json"),
  "/etc/shadow",
  "/etc/sudoers",
  ...CODEPILOT_CREDENTIAL_FILES.map((n) => join2(homedir(), ".codepilot", n)),
];

/**
 * Secrets that sit next to ordinary tool configuration: blocked for file tools
 * and flagged (ask) when a bash command names them, but deliberately NOT denied
 * inside the OS jail — `npm install` must still see the registry mirror set in
 * `~/.npmrc`. Uploading them with curl/wget is caught by
 * {@link checkNetworkUpload}; the network policy closes the rest.
 */
export const SENSITIVE_READ_TOOL_PATHS: string[] = [join2(homedir(), ".npmrc")];

/** `.env`, `.env.local`, `.env.production`, … (in any directory). */
const DOTENV_RE = /^\.env(?:\..+)?$/;
/** Committed templates hold no secrets and stay readable. */
const DOTENV_TEMPLATE_RE = /^\.env\.(?:example|sample|template|dist|defaults)$/i;

/**
 * Whether `abs` names a dotenv secrets file. Same tier as
 * {@link SENSITIVE_READ_TOOL_PATHS} (file tools + bash ask, not the OS jail):
 * dev servers and test runners legitimately load `.env` under the sandbox. A
 * directory named `.env` (a Python virtualenv) is not a secrets file.
 */
export function isDotenvSecretFile(abs: string): boolean {
  const base = basename(abs);
  if (!DOTENV_RE.test(base) || DOTENV_TEMPLATE_RE.test(base)) return false;
  try {
    return !statSync(abs).isDirectory();
  } catch {
    return true;
  }
}

/**
 * System/credential/boot paths where an accidental write or delete is
 * catastrophic: forces interactive confirmation even with sandbox off or yolo
 * mode. Not a hard deny — a user who means it can confirm.
 */
export const SENSITIVE_WRITE_PATHS: string[] = [
  // Credentials / keys (clobbering authorized_keys or known_hosts is an attack).
  join2(homedir(), ".ssh"),
  join2(homedir(), ".aws"),
  join2(homedir(), ".gnupg"),
  join2(homedir(), ".kube"),
  // Shell / login startup files (a classic persistence vector).
  join2(homedir(), ".bashrc"),
  join2(homedir(), ".bash_profile"),
  join2(homedir(), ".zshrc"),
  join2(homedir(), ".profile"),
  // System configuration and binaries (POSIX).
  "/etc",
  "/boot",
  "/bin",
  "/sbin",
  "/usr/bin",
  "/usr/sbin",
  "/System",
  "/Library/LaunchDaemons",
  "/Library/LaunchAgents",
  ...CODEPILOT_CONTROL_FILES.map((n) => join2(homedir(), ".codepilot", n)),
];

/**
 * Whether `inputPath` resolves onto a protected system/credential path for the
 * given access kind — the safety floor that applies even with the sandbox off.
 * Returns the matched root (for messaging) or null.
 */
export function sensitivePathHit(
  inputPath: string,
  kind: "read" | "write",
  cwd: string,
): string | null {
  const abs = isAbsolute(inputPath) ? resolve(inputPath) : resolve(cwd, inputPath);
  const list =
    kind === "read" ? [...SENSITIVE_READ_PATHS, ...SENSITIVE_READ_TOOL_PATHS] : SENSITIVE_WRITE_PATHS;
  for (const s of list) {
    if (isUnder(abs, s)) return s;
  }
  if (kind === "read" && isDotenvSecretFile(abs)) return abs;
  return null;
}

/**
 * Whether a write targets a `.git/` directory — forces interactive confirmation
 * (even yolo/under sandbox) since a direct write can corrupt history or plant a
 * hook. `.git` must be a whole path component. Returns the dir path or null.
 */
export function gitMetadataWriteHit(inputPath: string, cwd: string): string | null {
  const abs = isAbsolute(inputPath) ? resolve(inputPath) : resolve(cwd, inputPath);
  const parts = abs.split(/[/\\]/);
  const idx = parts.indexOf(".git");
  // Must be a .git *directory* with something under it (or the dir itself).
  if (idx === -1) return null;
  return parts.slice(0, idx + 1).join(sep);
}

/** Case-insensitive path comparison on Windows (NTFS) and macOS (default APFS
 * volumes are case-preserving but case-insensitive). Lowercasing compares
 * equal where the filesystem would — the safe direction for a security floor;
 * a rare case-sensitive APFS volume only ever sees over-, never under-blocks. */

