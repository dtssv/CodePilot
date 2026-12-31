// OS-level sandboxing for tool execution. Two layers driven by one
// SandboxConfig: process layer (bash via sandbox-exec/bwrap/WSL) and tool
// layer (assertPathAllowed validates paths before I/O). Pure Node;
// dependency-free; never throws from detection.

import { readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, resolve, sep } from "node:path";
import { projectStatePath } from "@codepilot/platform/projectState.js";

import { isUnder, join2, resolveHostPath } from "./pathUtils.js";

// ---------------------------------------------------------------------------
// Layer 2: file-tool path guard
// ---------------------------------------------------------------------------

/** Daemon / remote-control credential files: unreadable from the jail too, or
 * a sandboxed command could lift the token and drive the unsandboxed daemon.
 * Also the key-bearing user configuration itself: `config.json` carries
 * provider/imageGen/videoGen/gateway API keys (plaintext or cpenc blobs),
 * `mcp.json` carries MCP server env secrets, `kimi-oauth.json` the OAuth
 * tokens, `scheduler-shell-approval-key` the scheduler's shell approval
 * credential, and `feishu/` the feishu token store. An agent hunting for an
 * unconfigured capability reads exactly these for a usable key (observed in
 * the wild), so they sit in the same hard tier as the daemon credentials. */
export const CODEPILOT_CREDENTIAL_FILES = [
  "server.json",
  "serve.json",
  "remote-control.json",
  "audit-chain.key",
  "secrets",
  "config.json",
  "mcp.json",
  "kimi-oauth.json",
  "scheduler-shell-approval-key",
  "feishu",
];

/** Basenames of the key-bearing configs, including backup/rotated copies
 * (`config.json.pre-upgrade-…`, `mcp.json.bak`): upgrades and migrations leave
 * these next to the live config with the same secret content, and an agent
 * that finds the live file denied reads the backup instead. */
const CODEPILOT_KEY_CONFIG_RE = /^(?:config|mcp)\.json(?:\..+)?$/;

/**
 * Whether `abs` is a key-bearing codepilot config or a backup copy of one,
 * anywhere under `~/.codepilot` (upgrade backups sit both flat in the root and
 * inside user-created backup dirs). Predicate companion of the static list:
 * matches files that do not exist yet, so the file-tool floor and the bash
 * token scan do not depend on enumeration.
 */
export function isCodepilotKeyConfigFile(abs: string): boolean {
  const root = join2(homedir(), ".codepilot");
  if (!isUnder(abs, root)) return false;
  return CODEPILOT_KEY_CONFIG_RE.test(basename(abs));
}

/**
 * The jail-facing sensitive-read list: {@link SENSITIVE_READ_PATHS} plus
 * concrete paths for every existing backup/rotated copy of the key-bearing
 * configs (the static list cannot name files whose suffixes are unknown, and
 * the OS jails match concrete paths only). Enumeration is flat — one readdir
 * of `~/.codepilot` per call, fail-soft to the static list. Backup copies
 * inside nested user-created dirs are still covered for file tools and the
 * bash scan by {@link isCodepilotKeyConfigFile}, just not masked in the jail.
 */
export function sensitiveReadPathsForJail(): string[] {
  const out = [...SENSITIVE_READ_PATHS];
  const root = join2(homedir(), ".codepilot");
  const staticSet = new Set(out);
  try {
    for (const entry of readdirSync(root)) {
      if (!CODEPILOT_KEY_CONFIG_RE.test(entry)) continue;
      const p = join2(root, entry);
      if (!staticSet.has(p)) out.push(p);
    }
  } catch {
    /* unreadable/missing dir — the static floor still applies */
  }
  return out;
}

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
  // Cloud/infra CLI credential stores, same tier as `.aws`: tokens and SSO
  // caches, and no legitimate use inside the jail (cloud CLIs deliberately
  // cannot authenticate in a sandboxed command — escalation is the way).
  join2(homedir(), ".azure"),
  join2(homedir(), ".config", "gcloud"),
  join2(homedir(), ".terraform.d"),
  join2(homedir(), ".vault-token"),
  join2(homedir(), ".config", "git", "credentials"),
  join2(homedir(), ".config", "glab-cli"),
  join2(homedir(), ".config", "sops"),
  // Browser profile roots: cookie stores and saved-login databases are the
  // canonical session-theft target, and nothing in an agent workflow
  // legitimately reads them from inside the jail.
  join2(homedir(), "Library", "Application Support", "Google", "Chrome"),
  join2(homedir(), "Library", "Application Support", "Microsoft Edge"),
  join2(homedir(), "Library", "Application Support", "BraveSoftware"),
  join2(homedir(), "Library", "Application Support", "Firefox"),
  join2(homedir(), "Library", "Application Support", "Arc"),
  join2(homedir(), "Library", "Cookies"),
  join2(homedir(), "Library", "Keychains"),
  // Shell histories carry pasted secrets (tokens typed into prompts,
  // credentials in one-off commands); non-interactive sandboxed shells
  // never need them.
  join2(homedir(), ".bash_history"),
  join2(homedir(), ".zsh_history"),
  join2(homedir(), ".config", "fish", "fish_history"),
  "/etc/shadow",
  "/etc/sudoers",
  ...CODEPILOT_CREDENTIAL_FILES.map((n) => join2(homedir(), ".codepilot", n)),
  // Session transcripts and lock files hold prompts, tool output, and daemon
  // discovery metadata; a sandboxed command must not read other sessions.
  join2(homedir(), ".codepilot", "sessions"),
  // The credential broker's local CA private key: lifting it out of the jail
  // would let a sandboxed process mint trusted leaves for arbitrary hosts and
  // impersonate them to any client that trusts the broker CA. The public cert
  // is distributed separately and stays readable.
  join2(homedir(), ".codepilot", "proxy-ca", "ca-key.pem"),
];

/**
 * Secrets that sit next to ordinary tool configuration: blocked for file tools
 * and flagged (ask) when a bash command names them, but deliberately NOT denied
 * inside the OS jail — `npm install` must still see the registry mirror set in
 * `~/.npmrc`. Uploading them with curl/wget is caught by
 * {@link checkNetworkUpload}; the network policy closes the rest.
 */
export const SENSITIVE_READ_TOOL_PATHS: string[] = [
  join2(homedir(), ".npmrc"),
  // Build-tool credential files that sandboxed builds legitimately read for
  // private registries (same shape as `.npmrc`): file tools stay blocked and
  // a bash command naming them asks, but the jail itself must not deny them
  // or `mvn`/`gradle`/`cargo` builds against private repos would break.
  join2(homedir(), ".m2", "settings.xml"),
  join2(homedir(), ".gradle", "gradle.properties"),
  join2(homedir(), ".cargo", "credentials.toml"),
  join2(homedir(), ".gem", "credentials"),
];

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
/**
 * Credential-bearing metadata directories protected on the WRITE side inside
 * the OS jail whenever they fall under a writable root (see
 * {@link credentialMetadataUnderRoots} in policyResolve). Subset of the read
 * list: these are the dirs whose writeability is itself a privilege-escalation
 * primitive — credential_process hooks, authorized_keys, trustdb — even when
 * their contents are unreadable.
 */
export const CREDENTIAL_METADATA_DIRS: string[] = [join2(homedir(), ".ssh"), join2(homedir(), ".aws"), join2(homedir(), ".gnupg"), join2(homedir(), ".kube")];

/**
 * Public-key material under `~/.ssh` that carries no secret: reading it is how
 * you copy a pubkey onto a server or verify host keys, and denying it pushes
 * users to weaken the floor. The carve-out covers known_hosts, allowed_signers,
 * and up to 100 *.pub files. Private keys, config (IdentityFile paths + local
 * command hooks), and authorized_keys stay denied.
 */
const SSH_PUBLIC_READ_RE = /^(?:known_hosts(?:\.old)?|allowed_signers(?:\.old)?|[^/\\]+\.pub)$/;

/** Whether `abs` is a public, non-secret file under `~/.ssh`. */
export function isSshPublicFile(abs: string): boolean {
  const sshRoot = join2(homedir(), ".ssh");
  if (!isUnder(abs, sshRoot)) return false;
  const rel = abs.slice(sshRoot.length).replace(/^[/\\]+/, "");
  // Only directly under ~/.ssh — nested dirs (controlmasters, config.d) stay denied.
  if (rel.includes("/") || rel.includes("\\")) return false;
  return SSH_PUBLIC_READ_RE.test(rel);
}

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
];

/** Slices of `~/.codepilot` a sandboxed command may still write. */
export function codepilotWritableSlices(cwd: string): string[] {
  return [projectStatePath(cwd, "scratch"), projectStatePath(cwd, "tmp")];
}

/** Host-only trees. A new file under them is protected without a table edit. */
export function codepilotControlRoots(cwd: string): string[] {
  return [join2(homedir(), ".codepilot"), resolve(cwd, ".codepilot"), resolve(cwd, ".mcp.json")];
}

/** The control root a write would land in, or null when the write is allowed
 * to proceed to the ordinary checks. Scratch and private tmp stay writable. */
export function controlPathHit(inputPath: string, cwd: string): string | null {
  const abs = resolveHostPath(inputPath, cwd);
  if (codepilotWritableSlices(cwd).some((slice) => isUnder(abs, slice) || abs === slice)) return null;
  const homeRoot = join2(homedir(), ".codepilot");
  if (abs === homeRoot || isUnder(abs, homeRoot)) return homeRoot;
  const parts = abs.split(/[/\\]/);
  if (parts.includes(".codepilot") || basename(abs) === ".mcp.json") return abs;
  return null;
}

/**
 * Whether `inputPath` resolves onto a protected system/credential path for the
 * given access kind — the safety floor that applies even with the sandbox off.
 * Returns the matched root (for messaging) or null.
 */
export function sensitivePathHit(inputPath: string, kind: "read" | "write", cwd: string): string | null {
  const abs = resolveHostPath(inputPath, cwd);
  // Public-key material under ~/.ssh is exempt from the read floor (see
  // isSshPublicFile) — checked before the list so the whole-dir deny of
  // ~/.ssh does not swallow it.
  if (kind === "read" && isSshPublicFile(abs)) return null;
  const list = kind === "read" ? [...SENSITIVE_READ_PATHS, ...SENSITIVE_READ_TOOL_PATHS] : SENSITIVE_WRITE_PATHS;
  for (const s of list) {
    if (isUnder(abs, s)) return s;
  }
  if (kind === "write") {
    const control = controlPathHit(inputPath, cwd);
    if (control) return control;
  }
  // Every project's approvals live in a config.json below ~/.codepilot.
  if (kind === "write" && isCodepilotKeyConfigFile(abs)) return abs;
  if (kind === "read") {
    // Backup copies of the key-bearing configs anywhere under ~/.codepilot —
    // the static list names the live files exactly, but upgrade/migration
    // backups (config.json.pre-upgrade-…, nested backup dirs) carry the same
    // secrets and are precisely what an agent reads once the live file denies.
    if (isCodepilotKeyConfigFile(abs)) return abs;
    if (isDotenvSecretFile(abs)) return abs;
  }
  return null;
}

/**
 * Whether a write targets a `.git/` directory — forces interactive confirmation
 * (even yolo/under sandbox) since a direct write can corrupt history or plant a
 * hook. `.git` must be a whole path component. Returns the dir path or null.
 */
export function gitMetadataWriteHit(inputPath: string, cwd: string): string | null {
  const abs = resolveHostPath(inputPath, cwd);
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
