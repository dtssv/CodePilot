// OS-level sandboxing for tool execution. Two layers driven by one
// SandboxConfig: process layer (bash via sandbox-exec/bwrap/WSL) and tool
// layer (assertPathAllowed validates paths before I/O). Pure Node;
// dependency-free; never throws from detection.

import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, sep } from "node:path";
import type { SandboxConfig } from "@codepilot/contracts/permissions.js";
import { type ResolvedSandbox, SANDBOX_PROMPT_EXTRA_ROOTS_CAP, type SandboxBackend, type SandboxMode } from "@codepilot/contracts/sandbox.js";
import { filterSpuriousWritablePaths } from "@codepilot/platform/deliveryRoots.js";
import { projectStatePath } from "@codepilot/platform/projectState.js";
import { detectSandboxBackend, jobObjectLauncherPath, slirp4netnsPath, winAclNetProvisioned } from "./backend.js";
import { isUnder, join2, winPathToWsl } from "./pathUtils.js";
import { isBroadWritableRoot } from "./policyGeometry.js";
import { CREDENTIAL_METADATA_DIRS, codepilotControlRoots } from "./sensitivePaths.js";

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
  tmpWrite?: "private" | "host" | "off" | undefined;
  /** Project-private temp directory, included in the rule when private. */
  privateTmpDir?: string | undefined;
  /** When set, append the unavailable-backend warning. */
  unavailableHint?: string | undefined;
  /** Cap on how many extras to list (default {@link SANDBOX_PROMPT_EXTRA_ROOTS_CAP}). */
  extraCap?: number | undefined;
  /** Backend enforcement strength (Landlock = partial). */
  enforcement?: "full" | "partial" | "unavailable" | undefined;
  /** Backend id for the note (seatbelt / bwrap / landlock / …). */
  backend?: string | undefined;
  /** What the partial backend cannot enforce (e.g. network-namespace). */
  missing?: readonly string[] | undefined;
  /** Normalized network mode. "proxy" is spelled out so the model knows bash
   * egress is limited to the allowlist. Omit → allowed/blocked from `network`. */
  networkMode?: "off" | "full" | "proxy" | undefined;
  /** Number of proxy allowlist entries (0 = no bash egress). */
  proxyAllowCount?: number | undefined;
  /** Whether the proxy is OS-enforced or only cooperative environment variables. */
  proxyEnforcement?: "enforced" | "best-effort" | "unavailable" | undefined;
  /** Deny-default reads. Omit/false → host-readable except credential paths. */
  strictReadModel?: boolean | undefined;
}): string {
  const cap = opts.extraCap ?? SANDBOX_PROMPT_EXTRA_ROOTS_CAP;
  const extras = opts.extraWritablePaths.filter((p) => p.trim().length > 0);
  const shown = extras.slice(0, cap);
  const omitted = extras.length - shown.length;
  const enforce = opts.enforcement && opts.enforcement !== "full" ? `, enforcement=${opts.enforcement}` : "";
  const backend = opts.backend ? `, backend=${opts.backend}` : "";
  const net =
    opts.networkMode === "proxy"
      ? `proxy(${opts.proxyAllowCount ? `${opts.proxyAllowCount} allowed host pattern(s)` : "no hosts allowed"})`
      : opts.network
        ? "allowed"
        : "blocked";
  const tmpWrite = opts.tmpWrite ?? "private";
  const tempLabel = tmpWrite === "host" ? "OS temp" : tmpWrite === "off" ? "no OS temp" : "project-private TMPDIR";
  // Inside the WSL distro the Windows form of the path means nothing to bash;
  // the note shows the form the shell actually sees.
  const shownTmpDir =
    tmpWrite === "private" && opts.privateTmpDir ? (opts.backend === "wsl-bwrap" ? winPathToWsl(opts.privateTmpDir) : opts.privateTmpDir) : undefined;
  const bindsTmp = opts.backend === "bwrap" || opts.backend === "wsl-bwrap";
  const tmpDetail = shownTmpDir ? ` (${shownTmpDir}${bindsTmp ? "; /tmp maps to it" : "; use it instead of /tmp"})` : "";
  // Spell out the read scope so the model does not escalate merely to list
  // or inspect a path outside the workspace.
  const reads =
    opts.strictReadModel === true
      ? " Reads: workspace, system toolchains, and configured readablePaths."
      : opts.backend === "win32-acl"
        ? " Reads: not limited to these roots."
        : " Reads: anywhere except credential paths.";
  const lines: string[] = [
    `Sandbox: mode=${opts.mode}, network=${net}${backend}${enforce}.`,
    `Writable: cwd + ${tempLabel}${tmpDetail} + project scratch (~/.codepilot itself is read-only)` +
      (extras.length > 0 ? ` + ${extras.length} extra` : "") +
      `.${reads} Writes elsewhere → request access (file tools prompt the user; bash: escalate_sandbox); do not tweak-and-retry.`,
  ];
  if (opts.networkMode === "proxy") {
    lines.push(
      `bash egress goes through an allowlist proxy: a download/install refused by it (403 / proxy error) ` +
        `needs a one-command widening (\`escalate_sandbox\` after the sandboxed run fails) or a sandbox.network.allow entry; ` +
        `do not set it preemptively or retry blindly. web_fetch / web_search are gated by per-domain approval instead.`,
    );
    if (opts.proxyEnforcement === "best-effort") {
      lines.push("WARNING: the network proxy is cooperative on this backend; proxy environment variables are set, but raw sockets can bypass it.");
    } else if (opts.proxyEnforcement === "unavailable") {
      lines.push(
        "WARNING: the network proxy cannot be enforced on this backend; sandboxed bash runs with ALL egress denied (or is refused on filesystem-only backends) rather than running with unrestricted egress.",
      );
    }
  } else if (opts.networkMode === "off" || (!opts.networkMode && opts.network === false)) {
    lines.push(
      `bash egress is blocked by the OS jail. Run commands sandboxed first; if the jail blocks one, the sandbox ` +
        `failure path adjudicates a one-command widening — do not set \`escalate_sandbox\` preemptively.`,
    );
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
    lines.push("WARNING: no OS sandbox backend is enforcing bash; filesystem and network restrictions are not OS-enforced.");
  }
  if (shown.length > 0) {
    lines.push("Extra writable roots:");
    for (const r of shown) lines.push(`  - ${r}`);
    if (omitted > 0) {
      lines.push(`  (+${omitted} more not listed; request access for a specific path if needed)`);
    }
  }
  if (opts.unavailableHint) {
    lines.push(`WARNING: no OS sandbox backend is available on this host; \`bash\` commands will be REFUSED. ${opts.unavailableHint}`);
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
  opts?: {
    backend?: SandboxBackend | undefined;
    slirpAvailable?: boolean | undefined;
  },
): ResolvedSandbox {
  const mode: SandboxMode = config?.mode ?? "workspace-write";
  // Drop prose-slash false positives (attempt/claim, Seatbelt/bwrap, /plan, …)
  // before they reach sandbox.writablePaths.
  const cleanedExtras = filterSpuriousWritablePaths(
    (config?.writablePaths ?? []).map((p) => resolve(p)),
    cwd,
  ).filter((p) => !isBroadWritableRoot(p, cwd));
  const readableRoots = [...new Set((config?.readablePaths ?? []).map((p) => resolve(p)))];
  const tmpWrite = config?.tmpWrite ?? "private";
  const privateTmpDir = projectStatePath(cwd, "tmp");
  const scratchDir = projectStatePath(cwd, "scratch");
  // Create eagerly: seatbelt profiles resolve write roots against the live
  // filesystem and wrap-time creation would be too late — the profile is
  // already built by then. Resolution happens once per session, not per command.
  try {
    mkdirSync(scratchDir, { recursive: true });
  } catch {
    /* read-only home surfaces as a wrap-time denial, not a resolution crash */
  }
  // Minimal-writable posture: ~/.codepilot as a whole is NOT writable. Sessions,
  // audit, memory, artifacts, trust and credentials are host-mediated control
  // planes — a jailed command writing them is poisoning, not productivity.
  // The only writable slice is the project scratch dir (temp scripts, heredoc
  // outputs); the private tmp root is added separately when tmpWrite=private.
  const writableRoots = [
    resolve(cwd),
    ...(tmpWrite === "host" ? defaultTempWritableRoots() : tmpWrite === "private" ? [privateTmpDir] : []),
    scratchDir,
    ...cleanedExtras,
  ];
  // Default network mode, computed only when `sandbox.network` is unset.
  const networkPolicy = normalizeNetworkPolicy(config?.network, () => defaultNetworkMode(mode, opts?.backend ?? detectSandboxBackend(), opts?.slirpAvailable));
  // Precedence: `gitWrite` wins when set; otherwise legacy `protectGit`
  // (true ≡ "protect", false ≡ "allow-git-cli"). Unset protects the metadata
  // that can redirect execution while leaving object/index/ref writes usable.
  const gitWrite = config?.gitWrite ?? (config?.protectGit === true ? "protect" : config?.protectGit === false ? "allow-git-cli" : "protect-metadata");
  const protectGit = gitWrite === "protect";
  const protectGitMetadata = gitWrite === "protect-metadata" || gitWrite === "ask";
  return {
    mode,
    // Workspace-write reads the host except credential paths, matching the
    // usual coding-agent posture. `strictReadModel: true` restores deny-default
    // reads for environments that want the jail closed to other trees.
    strictReadModel: config?.strictReadModel === true,
    readableRoots,
    network: networkPolicy.mode !== "off",
    networkPolicy,
    writablePaths: cleanedExtras,
    tmpWrite,
    privateTmpDir,
    scratchDir,
    fallback: config?.fallback ?? "deny",
    gitWrite,
    writableRoots,
    protectedSubpaths: [
      ...(protectGit ? resolveProtectedGitPaths(writableRoots) : protectGitMetadata ? resolveProtectedGitMetadataPaths(writableRoots) : []),
      ...credentialMetadataUnderRoots(writableRoots),
    ],
    controlPaths: codepilotControlPaths(cwd),
  };
}

/** Trees only the host process may write. Scratch and tmp are re-opened by
 * the backends after these roots are carved out. */
export function codepilotControlPaths(cwd: string): string[] {
  return codepilotControlRoots(cwd);
}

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
  const hooksPath = readHooksPath(join2(gitdir, "config.worktree")) ?? readHooksPath(join2(gitdir, "config"));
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
/**
 * Credential-bearing metadata directories that must stay read-only inside the
 * jail even when a writable root contains them (an AWS profile can name a
 * credential_process — a writeable `.aws` is RCE, and a writeable
 * `.ssh`/`authorized_keys` or `.gnupg` is account takeover). The
 * file-tool/bash floor already forces interactive confirmation for these; the
 * carve-out matters for the case that floor cannot see — a sandboxed command
 * writing through shell redirection or a compiler output when the workspace
 * itself is (or contains) the home directory. Only existing directories are
 * listed: bwrap's ro-bind of a missing path fails the whole wrap.
 */
export function credentialMetadataUnderRoots(writableRoots: string[]): string[] {
  const out: string[] = [];
  for (const base of CREDENTIAL_METADATA_DIRS) {
    try {
      if (!existsSync(base)) continue;
    } catch {
      continue;
    }
    if (writableRoots.some((root) => isUnder(base, root) || isUnder(root, base))) {
      out.push(base);
    }
  }
  return out;
}

export function refreshGitProtectedSubpaths(policy: ResolvedSandbox): ResolvedSandbox {
  const gitWrite = policy.gitWrite ?? "protect-metadata";
  const protectedSubpaths = [
    ...(gitWrite === "protect"
      ? resolveProtectedGitPaths(policy.writableRoots)
      : gitWrite === "protect-metadata" || gitWrite === "ask"
        ? resolveProtectedGitMetadataPaths(policy.writableRoots)
        : []),
    ...credentialMetadataUnderRoots(policy.writableRoots),
  ];
  return { ...policy, protectedSubpaths };
}

/**
 * Default egress for an unset `sandbox.network`:
 * - sandbox mode "off" → "full" (there is no jail to restrict);
 * - a backend that can force traffic through the local proxy → "proxy"
 *   with an empty allowlist;
 * - any other backend → "off". Direct egress is never the fallback.
 */
export function defaultNetworkMode(sandboxMode: SandboxMode, backend: SandboxBackend, slirpAvailable?: boolean): ResolvedSandbox["networkPolicy"]["mode"] {
  if (sandboxMode === "off") return "full";
  const slirp = slirpAvailable ?? slirp4netnsPath() !== null;
  if (backend === "seatbelt" || (backend === "bwrap" && slirp)) return "proxy";
  if (backend === "win32-acl") {
    const helper = jobObjectLauncherPath();
    if (helper && winAclNetProvisioned(helper)) return "proxy";
  }
  // A backend that cannot force traffic through the local proxy must not
  // fall back to direct egress.
  return "off";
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
 * Unset → the default from {@link defaultNetworkMode} (single source of
 * truth; DEFAULT_CONFIG leaves `sandbox.network` unset), marked `defaulted`.
 */
function normalizeNetworkPolicy(net: SandboxConfig["network"], defaultMode: () => ResolvedSandbox["networkPolicy"]["mode"]): ResolvedSandbox["networkPolicy"] {
  if (net === undefined) {
    return {
      mode: defaultMode(),
      allow: [],
      allowPorts: [80, 443],
      denyLog: true,
      defaulted: true,
    };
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
    ...(net.allowLocal !== undefined ? { allowLocal: net.allowLocal } : {}),
    ...(net.inject && net.inject.length > 0 ? { inject: net.inject } : {}),
  };
}
