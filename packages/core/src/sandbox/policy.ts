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
 * Lean sandbox posture for volatile session notes. Advertise mode/network and
 * a one-line jail rule; list only *extra* granted roots (capped) — never the
 * full `writableRoots` dump. Permission tier lives in `<runtime>permission:`,
 * not here. Extras stay listed while granted: `<runtime_context>` is rebuilt
 * each turn and is not cumulative in the transcript.
 */
export function formatSandboxPromptNote(opts: {
  mode: SandboxMode;
  network: boolean;
  /** User/config extras only (`writablePaths`), not cwd/tmp/.codepilot. */
  extraWritablePaths: readonly string[];
  /** Temp posture to describe in the jail rule. Default matches resolveSandbox. */
  tmpWrite?: "private" | "host" | "off";
  /** Project-private temp directory, included in the rule when private. */
  privateTmpDir?: string;
  /** When set, append the unavailable-backend warning. */
  unavailableHint?: string;
  /** Cap on how many extras to list (default {@link SANDBOX_PROMPT_EXTRA_ROOTS_CAP}). */
  extraCap?: number;
  /** Backend enforcement strength (Landlock = partial). */
  enforcement?: "full" | "partial" | "unavailable";
  /** Backend id for the note (seatbelt / bwrap / landlock / …). */
  backend?: string;
  /** What the partial backend cannot enforce (e.g. network-namespace). */
  missing?: readonly string[];
  /** Normalized network mode. "proxy" is spelled out so the model knows bash
   * egress is limited to the allowlist. Omit → allowed/blocked from `network`. */
  networkMode?: "off" | "full" | "proxy";
  /** Number of proxy allowlist entries (0 = no bash egress). */
  proxyAllowCount?: number;
  /** Whether the proxy is OS-enforced or only cooperative environment variables. */
  proxyEnforcement?: "enforced" | "best-effort" | "unavailable";
}): string {
  const cap = opts.extraCap ?? SANDBOX_PROMPT_EXTRA_ROOTS_CAP;
  const extras = opts.extraWritablePaths.filter((p) => p.trim().length > 0);
  const shown = extras.slice(0, cap);
  const omitted = extras.length - shown.length;
  const enforce =
    opts.enforcement && opts.enforcement !== "full"
      ? `, enforcement=${opts.enforcement}`
      : "";
  const backend = opts.backend ? `, backend=${opts.backend}` : "";
  const net =
    opts.networkMode === "proxy"
      ? `proxy(${opts.proxyAllowCount ? `${opts.proxyAllowCount} allowed host pattern(s)` : "no hosts allowed"})`
      : opts.network
        ? "allowed"
        : "blocked";
  const tmpWrite = opts.tmpWrite ?? "private";
  const tempLabel =
    tmpWrite === "host"
      ? "OS temp"
      : tmpWrite === "off"
        ? "no OS temp"
        : "project-private TMPDIR";
  const lines: string[] = [
    `Sandbox: mode=${opts.mode}, network=${net}${backend}${enforce}.`,
    `OS jail: cwd + ${tempLabel} + ~/.codepilot` +
      (extras.length > 0 ? ` + ${extras.length} extra` : "") +
      `. Outside → request access; do not tweak-and-retry.`,
  ];
  if (tmpWrite === "private" && opts.privateTmpDir) {
    const rewritesTmp = opts.backend === "bwrap" || opts.backend === "wsl-bwrap";
    lines.push(
      `bash TMPDIR/TMP/TEMP are redirected to the project-private temp directory: ${opts.privateTmpDir}` +
        (rewritesTmp
          ? "; hardcoded /tmp is bound to the same private directory inside the sandbox."
          : "; use it instead of hardcoded host /tmp paths."),
    );
  }
  if (opts.networkMode === "proxy") {
    lines.push(
      `bash egress goes through an allowlist proxy: a download/install refused by it (403 / proxy error) ` +
        `needs \`escalate_sandbox\` (user-approved) or a sandbox.network.allow entry; do not retry blindly. ` +
        `web_fetch / web_search are gated by per-domain approval instead.`,
    );
    if (opts.proxyEnforcement === "best-effort") {
      lines.push(
        "WARNING: the network proxy is cooperative on this backend; proxy environment variables are set, but raw sockets can bypass it.",
      );
    } else if (opts.proxyEnforcement === "unavailable") {
      lines.push(
        "WARNING: the network proxy cannot be enforced on this backend; sandboxed bash commands will be refused rather than run with unrestricted egress.",
      );
    }
  }
  if (opts.enforcement === "partial") {
    const missing = opts.missing && opts.missing.length > 0 ? [...opts.missing] : ["network-namespace"];
    lines.push(`WARNING: OS sandbox enforcement is partial (${missing.join(", ")} not covered).`);
    if (missing.includes("network-namespace")) {
      lines.push("Network egress is not restricted by the OS sandbox on this backend.");
    }
    if (missing.includes("sensitive-read-floor-unverified")) {
      lines.push("Sensitive-read blocking is not verified for bash on this backend; do not rely on the OS jail for credential files.");
    }
    if (missing.includes("filesystem-write-unverified")) {
      lines.push("Filesystem write confinement is unverified because the launcher did not answer the capability contract.");
    }
  }
  if (opts.enforcement === "unavailable" && opts.mode !== "off" && !opts.unavailableHint) {
    lines.push(
      "WARNING: no OS sandbox backend is enforcing bash; filesystem and network restrictions are not OS-enforced.",
    );
  }
  if (shown.length > 0) {
    lines.push("Extra writable roots:");
    for (const r of shown) lines.push(`  - ${r}`);
    if (omitted > 0) {
      lines.push(`  (+${omitted} more not listed; request access for a specific path if needed)`);
    }
  }
  if (opts.unavailableHint) {
    lines.push(
      `WARNING: no OS sandbox backend is available on this host; \`bash\` commands will be REFUSED. ${opts.unavailableHint}`,
    );
  }
  return lines.join("\n");
}

/**
 * OS temp locations shells/CLIs use (`curl -o /tmp/…`, `mktemp`). `os.tmpdir()`
 * alone is insufficient on macOS (often `/var/folders/…` while scripts write
 * `/tmp` → `/private/tmp`). Used only when tmpWrite is "host".
 */
function defaultTempWritableRoots(): string[] {
  const roots = new Set<string>();
  roots.add(resolve(tmpdir()));
  if (process.env.TMPDIR) roots.add(resolve(process.env.TMPDIR));
  if (process.platform === "darwin" || process.platform === "linux") {
    roots.add("/tmp");
    roots.add("/private/tmp");
  }
  if (process.platform === "win32") {
    if (process.env.TEMP) roots.add(resolve(process.env.TEMP));
    if (process.env.TMP) roots.add(resolve(process.env.TMP));
  }
  return [...roots];
}

/** Resolve a (possibly partial) config into a complete policy for a cwd. */
export function resolveSandbox(
  config: SandboxConfig | undefined,
  cwd: string,
  /** Overrides for the network default (tests / callers that already probed).
   * Omit → {@link detectSandboxBackend} / {@link slirp4netnsPath}, probed only
   * when `sandbox.network` is unset. */
  opts?: { backend?: SandboxBackend; slirpAvailable?: boolean },
): ResolvedSandbox {
  const mode: SandboxMode = config?.mode ?? "workspace-write";
  // Drop prose-slash false positives that used to be persisted into
  // sandbox.writablePaths (attempt/claim, Seatbelt/bwrap, /plan, …).
  const cleanedExtras = filterSpuriousWritablePaths(
    (config?.writablePaths ?? []).map((p) => resolve(p)),
    cwd,
  );
  const tmpWrite = config?.tmpWrite ?? "private";
  const privateTmpDir = projectStatePath(cwd, "tmp");
  const writableRoots = [
    resolve(cwd),
    ...(tmpWrite === "host"
      ? defaultTempWritableRoots()
      : tmpWrite === "private"
        ? [privateTmpDir]
        : []),
    resolve(homedir(), ".codepilot"),
    ...cleanedExtras,
  ];
  // Default network mode, computed only when `sandbox.network` is unset.
  const networkPolicy = normalizeNetworkPolicy(config?.network, () =>
    defaultNetworkMode(mode, opts?.backend ?? detectSandboxBackend(), opts?.slirpAvailable),
  );
  // Precedence: `gitWrite` wins when set; otherwise legacy `protectGit`
  // (true ≡ "protect", false ≡ "allow-git-cli"). Unset protects the metadata
  // that can redirect execution while leaving object/index/ref writes usable.
  const gitWrite =
    config?.gitWrite ??
    (config?.protectGit === true ? "protect" : config?.protectGit === false ? "allow-git-cli" : "protect-metadata");
  const protectGit = gitWrite === "protect";
  const protectGitMetadata = gitWrite === "protect-metadata" || gitWrite === "ask";
  return {
    mode,
    // Deny-default with an explicit allow list is the default; the old
    // allow-default blacklist stays available as an escape hatch.
    strictReadModel: config?.strictReadModel !== false,
    network: networkPolicy.mode !== "off",
    networkPolicy,
    writablePaths: cleanedExtras,
    tmpWrite,
    privateTmpDir,
    fallback: config?.fallback ?? "deny",
    gitWrite,
    writableRoots,
    protectedSubpaths: protectGit
      ? resolveProtectedGitPaths(writableRoots)
      : protectGitMetadata
        ? resolveProtectedGitMetadataPaths(writableRoots)
        : [],
    controlPaths: codepilotControlPaths(cwd),
  };
}

/** Files under `~/.codepilot` that only the host process may write: config
 * and MCP settings, trust stores (global + this project's), user plugins and
 * skills, scheduled prompts, the self-updating binary, daemon credentials. */
export function codepilotControlPaths(cwd: string): string[] {
  const root = resolve(homedir(), ".codepilot");
  return [
    ...[...CODEPILOT_CONTROL_FILES, ...CODEPILOT_CREDENTIAL_FILES].map((n) => join2(root, n)),
    projectStatePath(cwd, "mcp-trust.json"),
    projectStatePath(cwd, "hook_trust.json"),
    // The repo config can carry `permissions.allow` — a sandboxed write here
    // would be self-escalation on the next load. Same for the folder-trust
    // store, which decides which directories may run unattended.
    resolve(cwd, ".codepilot", "config.json"),
    join2(root, "trusted-folders.json"),
  ];
}

const CODEPILOT_CONTROL_FILES = [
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
const CODEPILOT_CREDENTIAL_FILES = ["server.json", "serve.json", "remote-control.json"];

/**
 * For each writable root, resolve the `.git` directory that must stay
 * read-only — handles a plain dir and a linked-worktree `.git` file (follows
 * the `gitdir:` pointer). Returns absolute, deduplicated, existing paths.
 */
function resolveProtectedGitPaths(writableRoots: string[]): string[] {
  const out = new Set<string>();
  for (const root of writableRoots) {
    const dotGit = join2(root, ".git");
    let stat: ReturnType<typeof statSync> | null = null;
    try {
      stat = statSync(dotGit);
    } catch {
      continue; // no .git here
    }
    if (stat.isDirectory()) {
      out.add(dotGit);
      continue;
    }
    // `.git` is a file (linked worktree / submodule) — follow the gitdir pointer.
    out.add(dotGit); // the pointer file itself must not be rewritten
    try {
      const text = readFileSync(dotGit, "utf8");
      const m = text.match(/^gitdir:\s*(.+)\s*$/m);
      if (m && m[1]) {
        const target = m[1].trim();
        const abs = target.startsWith("/") ? resolve(target) : resolve(root, target);
        // Protect the worktree's own gitdir and the shared common dir (…/.git).
        out.add(abs);
        const commonIdx = abs.lastIndexOf(`${sep}.git${sep}`);
        if (commonIdx >= 0) out.add(abs.slice(0, commonIdx + `${sep}.git`.length));
      }
    } catch {
      /* unreadable pointer — the pointer file is still protected above */
    }
  }
  return [...out];
}


/** Read `core.hooksPath` from a git config file when it is written as a
 * literal value in the `[core]` section. Includes, quoting edge cases and
 * conditional config are left to git; this protects the common resolvable path
 * without depending on a git subprocess while sandbox policy is assembled. */
function readHooksPath(configPath: string): string | null {
  let text: string;
  try {
    text = readFileSync(configPath, "utf8");
  } catch {
    return null;
  }
  let inCore = false;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith("[")) {
      inCore = trimmed.toLowerCase() === "[core]";
      continue;
    }
    if (!inCore) continue;
    const setting = trimmed.match(/^hooksPath\s*=\s*([^;#]+)/i);
    if (!setting?.[1]) continue;
    const value = setting[1].trim().replace(/^(['"])([\s\S]*)\1$/, "$2");
    return value.length > 0 ? value : null;
  }
  return null;
}

function addGitMetadataPaths(gitdir: string, worktreeRoot: string, out: Set<string>): void {
  for (const name of ["hooks", "config", "config.worktree", "commondir", "gitdir"]) {
    out.add(join2(gitdir, name));
  }
  const hooksPath =
    readHooksPath(join2(gitdir, "config.worktree")) ?? readHooksPath(join2(gitdir, "config"));
  if (hooksPath) {
    out.add(hooksPath.startsWith("/") ? resolve(hooksPath) : resolve(worktreeRoot, hooksPath));
  }
}

/** Metadata paths whose replacement can change later command execution:
 * hooks, config and the pointer files that select a linked worktree's gitdir.
 * Object stores, index and refs stay writable for ordinary git CLI use. */
function resolveProtectedGitMetadataPaths(writableRoots: string[]): string[] {
  const out = new Set<string>();
  for (const root of writableRoots) {
    const dotGit = join2(root, ".git");
    let stat: ReturnType<typeof statSync>;
    try {
      stat = statSync(dotGit);
    } catch {
      continue;
    }
    if (stat.isDirectory()) {
      addGitMetadataPaths(dotGit, root, out);
      continue;
    }
    out.add(dotGit);
    try {
      const text = readFileSync(dotGit, "utf8");
      const m = text.match(/^gitdir:\s*(.+)\s*$/m);
      if (!m?.[1]) continue;
      const target = m[1].trim();
      const abs = target.startsWith("/") ? resolve(target) : resolve(root, target);
      addGitMetadataPaths(abs, root, out);
      const commons = new Set<string>();
      try {
        const commonText = readFileSync(join2(abs, "commondir"), "utf8").split(/\r?\n/, 1)[0]?.trim();
        if (commonText) commons.add(resolve(abs, commonText));
      } catch {
        /* a standalone gitdir has no commondir pointer */
      }
      const commonIdx = abs.lastIndexOf(`${sep}.git${sep}`);
      if (commonIdx >= 0) commons.add(abs.slice(0, commonIdx + `${sep}.git`.length));
      for (const common of commons) {
        addGitMetadataPaths(common, root, out);
        const commonHooks = readHooksPath(join2(common, "config"));
        if (commonHooks) {
          out.add(commonHooks.startsWith("/") ? resolve(commonHooks) : resolve(root, commonHooks));
        }
      }
    } catch {
      /* unreadable pointer — the pointer file is still protected above */
    }
  }
  return [...out];
}

/** Re-scan repository metadata protection for an existing policy. The set of
 * gitdirs can change after session startup (`git init`, a new worktree or a
 * changed `core.hooksPath`), while writable roots and the configured posture
 * stay stable. */
export function refreshGitProtectedSubpaths(policy: ResolvedSandbox): ResolvedSandbox {
  const gitWrite = policy.gitWrite ?? "protect-metadata";
  const protectedSubpaths =
    gitWrite === "protect"
      ? resolveProtectedGitPaths(policy.writableRoots)
      : gitWrite === "protect-metadata" || gitWrite === "ask"
        ? resolveProtectedGitMetadataPaths(policy.writableRoots)
        : [];
  return { ...policy, protectedSubpaths };
}

/**
 * P0-2b default egress for an unset `sandbox.network`: "proxy" with an empty
 * allowlist wherever the backend can enforce it, otherwise the strongest mode
 * that still lets commands run (an empty-allowlist proxy and "off" give bash
 * the same reach — none — so "off" is no loss):
 * - sandbox mode "off" → "full" (there is no jail to restrict; no proxy started);
 * - Landlock → "full": a filesystem-only jail that refuses EVERY command under
 *   "proxy" and "off" (wrap.ts), so the permission layer (curl/wget upload ask,
 *   web-tool domain approval) is the guard there;
 * - bwrap without slirp4netns → "off": "proxy" would refuse every command;
 * - WSL bwrap → "off": its proxy would be cooperative only;
 * - Seatbelt / bwrap + slirp4netns (enforced) and "none" → "proxy".
 */
export function defaultNetworkMode(
  sandboxMode: SandboxMode,
  backend: SandboxBackend,
  slirpAvailable?: boolean,
): ResolvedSandbox["networkPolicy"]["mode"] {
  if (sandboxMode === "off") return "full";
  switch (backend) {
    case "landlock":
      return "full";
    case "wsl-bwrap":
      return "off";
    case "bwrap":
      return (slirpAvailable ?? slirp4netnsPath() !== null) ? "proxy" : "off";
    default:
      return "proxy";
  }
}

/** Whether jailed commands get no network at all: mode "off", or "proxy"
 * egress requested while no proxy is running (fail closed — never fall back
 * to full egress because the proxy failed to start). */
export function networkDenied(policy: ResolvedSandbox): boolean {
  return !policy.network || (policy.networkPolicy.mode === "proxy" && !policy.proxyUrl);
}

/**
 * Normalize the boolean / string / object network config into a single shape.
 * Legacy booleans map: true → "full", false → "off"; `"off" | "full" | "proxy"`
 * are shorthands (proxy with an empty allowlist).
 *
 * Unset → the P0-2b default from {@link defaultNetworkMode} (single source of
 * truth; DEFAULT_CONFIG leaves `sandbox.network` unset), marked `defaulted`.
 */
function normalizeNetworkPolicy(
  net: SandboxConfig["network"],
  defaultMode: () => ResolvedSandbox["networkPolicy"]["mode"],
): ResolvedSandbox["networkPolicy"] {
  if (net === undefined) {
    return { mode: defaultMode(), allow: [], allowPorts: [80, 443], denyLog: true, defaulted: true };
  }
  if (net === true || net === "full") {
    return { mode: "full", allow: [], allowPorts: [80, 443], denyLog: true };
  }
  if (net === false || net === "off") {
    return { mode: "off", allow: [], allowPorts: [80, 443], denyLog: true };
  }
  if (net === "proxy") {
    return { mode: "proxy", allow: [], allowPorts: [80, 443], denyLog: true };
  }
  return {
    mode: net.mode,
    allow: net.allow ?? [],
    allowPorts: net.allowPorts && net.allowPorts.length > 0 ? net.allowPorts : [80, 443],
    denyLog: net.denyLog ?? true,
  };
}

// ---------------------------------------------------------------------------
// Layer 2: file-tool path guard
// ---------------------------------------------------------------------------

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
 * {@link checkNetworkUpload}; the network policy (P0-2b) closes the rest.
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

function join2(...parts: string[]): string {
  return parts.join(sep);
}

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
function normPath(p: string): string {
  const r = resolve(p);
  return process.platform === "win32" || process.platform === "darwin"
    ? r.toLowerCase()
    : r;
}

function isUnder(path: string, root: string): boolean {
  const p = normPath(path);
  const r = normPath(root);
  if (p === r) return true;
  return p.startsWith(r.endsWith(sep) ? r : r + sep);
}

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

/** Cross-command / syntax patterns that cannot be seen on a single argv. */
const RAW_DANGEROUS_PATTERNS: Array<{ re: RegExp; why: string }> = [
  { re: /:\(\)\s*\{\s*:\|:&\s*\}\s*;:/, why: "fork bomb" },
  { re: />\s*\/dev\/(sd|nvme|disk)/, why: "raw disk write" },
  { re: /\bcurl\b[^|]*\|\s*(sudo\s+)?(sh|bash)\b/, why: "curl pipe to shell" },
  { re: /\bwget\b[^|]*\|\s*(sudo\s+)?(sh|bash)\b/, why: "wget pipe to shell" },
  { re: /\bDROP\s+(TABLE|DATABASE)\b/i, why: "database drop" },
];

const SYSTEM_SHRED_ROOT = /^\/(?:etc|boot|bin|sbin|usr|System)(?:\/|$)/;
const SYSTEM_TRUNCATE_ROOT = /^\/(?:etc|boot|bin|sbin|usr)(?:\/|$)/;
const GIT_GLOBAL_VALUE_OPTS = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--config-env",
]);

/** Split a single command string into argv tokens, respecting shell quotes. */
function splitDangerArgv(cmd: string): string[] {
  const argv: string[] = [];
  let cur = "";
  let inToken = false;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i]!;
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < cmd.length) {
        cur += cmd[++i]!;
      } else if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === "\\" && i + 1 < cmd.length) {
      cur += cmd[++i]!;
      inToken = true;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
    } else if (/\s/.test(ch)) {
      if (inToken) {
        argv.push(cur);
        cur = "";
        inToken = false;
      }
    } else {
      cur += ch;
      inToken = true;
    }
  }
  if (inToken) argv.push(cur);
  return argv;
}

/** Inspect one parsed simple command's argv for catastrophic operations. */
function checkDangerousArgv(rawArgv: string[]): DangerCheck {
  let start = 0;
  while (start < rawArgv.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(rawArgv[start]!)) {
    start++;
  }
  const argv = rawArgv.slice(start);
  if (argv.length === 0) return { dangerous: false };
  const rawProg = argv[0]!;
  const prog = rawProg.includes("/") ? rawProg.slice(rawProg.lastIndexOf("/") + 1) : rawProg;
  const args = argv.slice(1);

  if (prog === "rm") {
    let hasRecursive = false;
    let hasForce = false;
    let endOpts = false;
    const operands: string[] = [];
    for (const a of args) {
      if (!endOpts && a === "--") {
        endOpts = true;
        continue;
      }
      if (!endOpts && a.startsWith("--")) {
        if (a === "--recursive") hasRecursive = true;
        else if (a === "--force") hasForce = true;
        continue;
      }
      if (!endOpts && a.startsWith("-") && a.length > 1) {
        const flags = a.slice(1);
        if (flags.includes("r") || flags.includes("R")) hasRecursive = true;
        if (flags.includes("f")) hasForce = true;
        continue;
      }
      operands.push(a);
    }
    const hasRF = hasRecursive || hasForce;
    for (const op of operands) {
      if (/^\/+$/.test(op)) return { dangerous: true, why: "recursive delete of /" };
      if (!hasRF) continue;
      if (
        op === "~" ||
        op.startsWith("~/") ||
        op === "$HOME" ||
        op.startsWith("$HOME/") ||
        op === "${HOME}" ||
        op.startsWith("${HOME}/")
      ) {
        return { dangerous: true, why: "recursive delete of $HOME" };
      }
      if (op.startsWith("/") && op.includes("*")) {
        return { dangerous: true, why: "recursive delete of a root glob" };
      }
      if (op === "." || op === "./" || op === "*" || op === "./*") {
        return { dangerous: true, why: "recursive delete of the working directory" };
      }
      if (op === ".." || op.startsWith("../")) {
        return { dangerous: true, why: "recursive delete of the parent directory" };
      }
      if (/(?:^|\/)\.git(?:\/.*)?$/.test(op)) {
        return { dangerous: true, why: "delete of a .git directory" };
      }
    }
    return { dangerous: false };
  }

  if (prog === "mkfs" || prog.startsWith("mkfs.")) {
    return { dangerous: true, why: "filesystem format" };
  }

  if (prog === "dd") {
    if (args.some((a) => /^of=\/dev\//.test(a))) {
      return { dangerous: true, why: "raw disk write" };
    }
    return { dangerous: false };
  }

  if (prog === "git") {
    let idx = 0;
    while (idx < args.length) {
      const a = args[idx]!;
      if (a === "--") {
        idx++;
        break;
      }
      if (!a.startsWith("-")) break;
      idx += GIT_GLOBAL_VALUE_OPTS.has(a) ? 2 : 1;
    }
    const sub = args[idx];
    const rest = args.slice(idx + 1);
    if (sub === "push") {
      if (rest.some((a) => a === "--force-with-lease" || a.startsWith("--force-with-lease="))) {
        return { dangerous: true, why: "force push (with lease)" };
      }
      if (
        rest.some(
          (a) =>
            a === "--force" ||
            a === "--force-if-includes" ||
            (a.startsWith("-") && !a.startsWith("--") && a.slice(1).includes("f")),
        )
      ) {
        return { dangerous: true, why: "force push" };
      }
    } else if (sub === "reset") {
      if (rest.includes("--hard")) return { dangerous: true, why: "hard reset" };
    } else if (sub === "clean") {
      if (
        rest.some(
          (a) =>
            a === "--force" ||
            (a.startsWith("-") && !a.startsWith("--") && /[fx]/.test(a.slice(1))),
        )
      ) {
        return { dangerous: true, why: "git clean -fx" };
      }
    }
    return { dangerous: false };
  }

  if (prog === "shutdown" || prog === "reboot" || prog === "halt" || prog === "poweroff") {
    return { dangerous: true, why: "power state change" };
  }

  if (prog === "chmod") {
    let recursive = false;
    let endOpts = false;
    const operands: string[] = [];
    for (const a of args) {
      if (!endOpts && a === "--") {
        endOpts = true;
        continue;
      }
      if (!endOpts && (a === "--recursive" || (a.startsWith("-") && !a.startsWith("--") && a.slice(1).includes("R")))) {
        recursive = true;
        continue;
      }
      if (!endOpts && a.startsWith("-")) continue;
      operands.push(a);
    }
    const mode = operands[0];
    const targets = operands.slice(1);
    if (recursive && (mode === "777" || mode === "0777") && targets.some((t) => /^\/+$/.test(t))) {
      return { dangerous: true, why: "recursive chmod of /" };
    }
    return { dangerous: false };
  }

  if (prog === "shred") {
    let endOpts = false;
    for (const a of args) {
      if (!endOpts && a === "--") {
        endOpts = true;
        continue;
      }
      if (!endOpts && a.startsWith("-")) continue;
      if (SYSTEM_SHRED_ROOT.test(a)) {
        return { dangerous: true, why: "secure-delete of system path" };
      }
    }
    return { dangerous: false };
  }

  if (prog === "truncate") {
    let zeroSize = false;
    let endOpts = false;
    const targets: string[] = [];
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!;
      if (!endOpts && a === "--") {
        endOpts = true;
        continue;
      }
      if (!endOpts && (a === "-s" || a === "--size")) {
        if (args[i + 1] === "0") zeroSize = true;
        i++;
        continue;
      }
      if (!endOpts && (a === "-s0" || a === "--size=0")) {
        zeroSize = true;
        continue;
      }
      if (!endOpts && a.startsWith("-")) continue;
      targets.push(a);
    }
    if (zeroSize && targets.some((t) => SYSTEM_TRUNCATE_ROOT.test(t))) {
      return { dangerous: true, why: "truncate of system path" };
    }
    return { dangerous: false };
  }

  return { dangerous: false };
}

/**
 * Static scan of a shell command for catastrophic patterns. Uses `parseShell`
 * so wrappers (`sudo`, `env`, `bash -c`, `eval`, substitutions) and split/long
 * flags (`rm -r -f /`, `rm --recursive --force /`) are inspected per argv. A
 * hit does NOT auto-deny — it forces an interactive permission ask even in yolo
 * mode, unless a deny rule kills it first or an explicit allow rule covers it.
 */
export function checkDangerousCommand(command: string): DangerCheck {
  const parsed = parseShell(command);
  for (const cmd of parsed.commands) {
    const hit = checkDangerousArgv(splitDangerArgv(cmd));
    if (hit.dangerous) return hit;
  }
  const candidates = [command, ...parsed.commands];
  for (const text of candidates) {
    for (const { re, why } of RAW_DANGEROUS_PATTERNS) {
      if (re.test(text)) return { dangerous: true, why };
    }
  }
  return { dangerous: false };
}

// ---------------------------------------------------------------------------
// Network upload detection (carve-out from the sandboxed-bash auto-allow)
// ---------------------------------------------------------------------------

export interface NetworkUploadCheck {
  upload: boolean;
  why?: string;
}

/** curl long options that send a request body or upload a file: `--data*`
 * (--data, --data-ascii, --data-binary, --data-raw, --data-urlencode),
 * `--form*` (--form, --form-string), `--json`, `--upload-file`; `--config`
 * because a config file can carry any of them. */
const CURL_UPLOAD_LONG = /^--(?:data(?:-[a-z]+)?|form(?:-string)?|json|upload-file|config)(?:=|$)/;
/** curl short upload options: -d (data), -F (form), -T (upload-file), -K (config). */
const CURL_UPLOAD_SHORT = new Set(["d", "F", "T", "K"]);
/** Other curl short options that take an argument: the rest of the cluster
 * (or the next argv) is that argument, not more flags. */
const CURL_SHORT_WITH_ARG = new Set([..."AbcCDeEHmoPQrtuUwxXyYz"]);
/** wget body options: --post-data / --post-file / --body-data / --body-file. */
const WGET_UPLOAD_LONG = /^--(?:post|body)-(?:data|file)(?:=|$)/;
/** wgetrc commands (`-e` / `--execute`) that set a request body. wgetrc names
 * are case-, underscore- and dash-insensitive. */
const WGET_RC_UPLOAD = /^\s*(?:post|body)[-_]?(?:data|file)\s*=/i;
/** Fallback for commands `parseShell` marks opaque (substitutions, redirects). */
const RAW_UPLOAD_RE =
  /\b(?:curl|wget)\b[\s\S]*?\s(?:-[A-Za-z]*[dFTK]|--(?:data|form|json|upload-file|config|post-|body-))|\b(?:scp|sftp|ssh|nc|ncat|netcat|socat|rsync)\b/;

/** Inspect one simple command's argv for a curl/wget upload. */
function networkUploadArgv(rawArgv: string[]): NetworkUploadCheck {
  let start = 0;
  while (start < rawArgv.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(rawArgv[start]!)) {
    start++;
  }
  const argv = rawArgv.slice(start);
  if (argv.length === 0) return { upload: false };
  const rawProg = argv[0]!;
  const prog = (rawProg.includes("/") ? rawProg.slice(rawProg.lastIndexOf("/") + 1) : rawProg)
    .replace(/\.exe$/i, "");
  const args = argv.slice(1);

  if (prog === "curl") {
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!;
      if (a === "--") break;
      if (a.startsWith("--")) {
        if (CURL_UPLOAD_LONG.test(a)) {
          return { upload: true, why: `curl ${a.split("=")[0]} sends local data` };
        }
        continue;
      }
      if (a.length < 2 || !a.startsWith("-")) continue;
      for (let j = 1; j < a.length; j++) {
        const c = a[j]!;
        if (CURL_UPLOAD_SHORT.has(c)) return { upload: true, why: `curl -${c} sends local data` };
        if (CURL_SHORT_WITH_ARG.has(c)) {
          if (j === a.length - 1) i++; // the argument is the next argv
          break;
        }
      }
    }
    return { upload: false };
  }

  if (prog === "wget") {
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!;
      if (a === "--") break;
      if (WGET_UPLOAD_LONG.test(a)) {
        return { upload: true, why: `wget ${a.split("=")[0]} sends local data` };
      }
      const rc =
        a === "-e" || a === "--execute"
          ? args[i + 1]
          : a.startsWith("--execute=")
            ? a.slice("--execute=".length)
            : a.startsWith("-e") && a.length > 2
              ? a.slice(2)
              : undefined;
      if (rc !== undefined && WGET_RC_UPLOAD.test(rc)) {
        return { upload: true, why: "wget -e sets a request body" };
      }
    }
    return { upload: false };
  }

  // File transfer to or from a remote host, either direction: the sandbox
  // confines the filesystem but cannot tell which side of the transfer the
  // secrets are on, so neither direction gets the auto-allow.
  if (prog === "scp" || prog === "sftp") {
    return { upload: true, why: `${prog} moves files to or from a remote host` };
  }

  // Raw channels to a remote host. Nothing in the invocation reveals what the
  // channel carries — stdin is commonly piped straight into it.
  if (prog === "ssh" || prog === "nc" || prog === "ncat" || prog === "netcat" || prog === "socat") {
    return { upload: true, why: `${prog} opens a channel to a remote host` };
  }

  if (prog === "rsync") {
    for (const a of args) {
      if (a === "--") break;
      if (a.startsWith("-")) continue;
      // Remote spec: [user@]host:path or host::module. rsync itself reads a
      // bare `name:path` token as remote, so local paths never match this
      // shape from rsync's point of view either.
      if (/^(?:[\w.-]+@)?[\w.-]+::?/.test(a) && a.includes(":")) {
        return { upload: true, why: "rsync with a remote source or destination" };
      }
    }
    return { upload: false };
  }

  return { upload: false };
}

/**
 * Whether a shell command moves local data onto the network: curl/wget with a
 * request body or file upload, scp/sftp file transfer, ssh/nc-style remote
 * channels, or rsync with a remote spec. The OS jail confines the filesystem,
 * not egress, so such a command is never auto-allowed just because it runs
 * sandboxed. Parses like {@link checkDangerousCommand}, so wrappers (`sudo`,
 * `env`, `bash -c`, `xargs`) are seen through; an opaque command falls back to
 * a conservative regex. Unlike a danger hit this neither forces an ask under
 * yolo nor overrides an explicit allow rule — it only removes the sandbox
 * auto-allow. URL-embedded data (`curl "https://x/?q=$SECRET"`) is out of
 * reach here; the network policy (P0-2b) is the control for that.
 */
export function checkNetworkUpload(command: string): NetworkUploadCheck {
  const parsed = parseShell(command);
  for (const cmd of parsed.commands) {
    const hit = networkUploadArgv(splitDangerArgv(cmd));
    if (hit.upload) return hit;
  }
  if (parsed.opaque && RAW_UPLOAD_RE.test(command)) {
    return { upload: true, why: "curl/wget with upload flags (unparsed command)" };
  }
  return { upload: false };
}
