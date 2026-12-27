// OS-level sandboxing for tool execution. Two layers driven by one
// SandboxConfig: process layer (bash via sandbox-exec/bwrap/WSL) and tool
// layer (assertPathAllowed validates paths before I/O). Pure Node;
// dependency-free; never throws from detection.

export type SandboxMode = "off" | "workspace-write" | "read-only";

/** Enforcement capabilities an OS sandbox backend can claim. Consumers gate
 * behavior on membership, so the catalog is closed: a launcher contract
 * reporting anything outside this union cannot influence policy. */
export type SandboxCapability = "filesystem-write" | "sensitive-read-deny" | "process-tree-termination";

/** Degradation strings the enforcement probe can produce — the closed
 * vocabulary of what a backend cannot guarantee. The wire schema pins the
 * same set; new degradation kinds are a deliberate contract change in both. */
export type SandboxMissingCapability =
  | "os-sandbox"
  | "network-namespace"
  | "network-proxy-os-enforcement"
  | "filesystem-write"
  | "filesystem-write-unverified"
  | "sensitive-read-floor-unverified";

export const SANDBOX_CAPABILITIES: readonly SandboxCapability[] = ["filesystem-write", "sensitive-read-deny", "process-tree-termination"];

/** Which fence of the OS jail a failed command appears to have hit. */
export type SandboxDenialKind = "network" | "read" | "write" | "other";

/** How a network-denial retry widens egress for its one escalated command:
 * `proxy-allowlist` adds the named HTTP host(s) to the proxy allowlist;
 * `host-network` opens host network egress for the retry (raw sockets, ICMP
 * and DNS cannot traverse the HTTP proxy) while filesystem fences stay up. */
export type SandboxNetworkWidening = "proxy-allowlist" | "host-network";

export interface ResolvedSandbox {
  mode: SandboxMode;
  /** Seatbelt deny-default read hardening (see SandboxConfig.strictReadModel). */
  strictReadModel?: boolean | undefined;
  /** True when the command may use the network at all ("full" or "proxy").
   * False only for "off" — kept as the switch for `--unshare-net`. */
  network: boolean;
  /** Normalized network policy. "proxy" carries the allowlist. */
  networkPolicy: {
    mode: "off" | "full" | "proxy";
    allow: string[];
    allowPorts: number[];
    denyLog: boolean;
    allowLocal?: boolean | undefined;
    /** Credential injection rules for the egress proxy (brokered hosts). */
    inject?:
      | {
          host: string;
          env?: string | undefined;
          command?: string | undefined;
          header?: string | undefined;
          prefix?: string | undefined;
        }[]
      | undefined;
    /** True when `sandbox.network` was not configured and this is the built-in
     * default: "proxy" with an empty allowlist, or "full" on the Landlock
     * backend (which cannot restrict egress at all). */
    defaulted?: boolean | undefined;
  };
  writablePaths: string[];
  /** Temp-write posture resolved from config. */
  tmpWrite: "private" | "host" | "off";
  /** Project-private temp directory used when `tmpWrite` is "private". */
  privateTmpDir: string;
  /** The one writable slice of ~/.codepilot: per-project scratch for temp
   * scripts and heredoc outputs. Everything else under the control-plane
   * root is read-only at the OS layer. */
  scratchDir: string;
  fallback: "deny" | "allow-unsandboxed";
  /** Normalized `.git` protection posture used to refresh metadata paths as
   * repositories appear after the session policy was first resolved. */
  gitWrite?: "protect" | "protect-metadata" | "allow-git-cli" | "ask" | undefined;
  /** Absolute paths that file tools may write to (cwd + tmp + extras). */
  writableRoots: string[];
  /** Extra read-only roots from `sandbox.readablePaths`, applied by the
   * strict read model on every backend that implements one. The escape hatch
   * for toolchains living outside the built-in system/toolchain allowlist —
   * carries the same weight as a policy decision, so resolution normalizes
   * them to absolute paths once here. */
  readableRoots?: string[] | undefined;
  /** Absolute paths carved out of the writable roots as read-only at the OS
   * layer, even though they sit inside a writable root. Protects repository
   * control metadata (hooks, config and gitdir pointers) so an approved bash
   * command cannot redirect later execution; `gitWrite: "protect"` expands the
   * carve to the whole resolved `.git` directory. */
  protectedSubpaths: string[];
  /** CodePilot's own control files (settings, trust stores, plugins, the
   * installed binary, daemon credentials), carved out read-only. `~/.codepilot`
   * is a writable root for project state, so without this a jailed command
   * could widen its own permissions or plant a plugin for the next session. */
  controlPaths?: string[] | undefined;
  /** Loopback proxy URL (http://127.0.0.1:PORT) when a "proxy" network policy
   * is active and the proxy has been started. Injected into bash as
   * HTTP(S)_PROXY. Absent until the host starts the proxy and sets it. */
  proxyUrl?: string | undefined;
  /** How strongly the "proxy" policy is enforced: "enforced" = OS sandbox
   * forces all egress through the proxy; "best-effort" = cooperative only
   * (env vars injected but a raw socket can bypass). Undefined when not "proxy". */
  proxyEnforcement?: "enforced" | "best-effort" | "unavailable" | undefined;
}

/**
 * Max extra writable roots listed in the prompt. Defaults (cwd / temp /
 * ~/.codepilot) are described in prose and never enumerated — listing every
 * temp symlink variant bloated the prompt without helping the model.
 */
export const SANDBOX_PROMPT_EXTRA_ROOTS_CAP = 8;

export interface WrappedCommand {
  /** The command to pass to the host shell (already wrapped if sandboxed). */
  command: string;
  /** Executable to spawn (default /bin/sh; "wsl.exe" for the WSL backend). */
  shell?: string | undefined;
  /** Shell args prefix (e.g. ["-e"] for wsl.exe). */
  shellArgs?: string[] | undefined;
  sandboxed: boolean;
  /** "seatbelt" | "bwrap" | "landlock" | "wsl-bwrap" | "win32-acl" | "win32-jobobject" | "none" */
  backend: "seatbelt" | "bwrap" | "landlock" | "wsl-bwrap" | "win32-acl" | "win32-jobobject" | "none";
  /** Human-readable note to prefix to output when unsandboxed. */
  warning?: string | undefined;
  /** When no backend could sandbox the command (fail-closed), a structured
   * description of why — surfaced to the host UI so it can show an actionable
   * banner instead of only the model-facing refusal. */
  unavailable?: SandboxUnavailable | undefined;
}

export type SandboxBackend = WrappedCommand["backend"];

/**
 * How completely the selected OS backend can enforce the configured policy.
 * - `full`: filesystem + network jailing available (seatbelt / bwrap±slirp)
 * - `partial`: filesystem only (Landlock has no network namespace)
 * - `unavailable`: no backend; bash refused when fallback=deny
 */
export type SandboxEnforcement = "full" | "partial" | "unavailable";

/**
 * Structured "no sandbox backend available" descriptor. Carried on a fail-closed
 * WrappedCommand (and mirrored on the session's sandbox status) so a host can
 * render platform-specific install guidance rather than parsing a message.
 */
export interface SandboxUnavailable {
  /** The backend that was attempted/expected for this platform (here "none"). */
  backend: SandboxBackend;
  /** The host platform the probe ran on (`process.platform`). */
  platform: NodeJS.Platform;
  /** One-line actionable guidance for restoring a working sandbox. */
  hint: string;
}

export interface ShellEnvOptions {
  /** Withhold secret-looking variables (KEY/SECRET/TOKEN/…). Default true. */
  excludeSecrets?: boolean | undefined;
  /** Names or `*` globs still forwarded when `excludeSecrets` is on. */
  passthrough?: string[] | undefined;
}

export interface PathCheckResult {
  ok: boolean;
  reason?: string | undefined;
}

export interface DangerCheck {
  dangerous: boolean;
  why?: string | undefined;
}
