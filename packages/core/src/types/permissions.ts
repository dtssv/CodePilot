/**
 * Sandbox policy for shell commands and file tools.
 * `off` (legacy), `workspace-write` (read host, write cwd plus configured
 * writable roots), `read-only` (no writes). Two-layer enforcement: process + tool.
 */
export interface SandboxConfig {
  mode?: "off" | "workspace-write" | "read-only";
  /**
   * Network policy. Boolean legacy form (`true`=full, `false`=none), a mode
   * shorthand (`"off"` / `"full"` / `"proxy"`), or the object form that
   * configures the allowlist egress proxy: `{ mode, allow, allowPorts }`.
   * Unset → `"proxy"` with an empty allowlist (no egress from `bash`), except
   * on the Landlock backend, which cannot restrict the network and keeps
   * `"full"`. An explicit `"full"` (or `true`) is also the compatibility
   * switch for network-tier tools — see `permissions.network`.
   */
  network?:
    | boolean
    | "off"
    | "full"
    | "proxy"
    | {
        mode: "off" | "full" | "proxy";
        /** Host globs reachable in "proxy" mode (e.g. "*.npmjs.org"). */
        allow?: string[];
        /** Allowed destination ports in "proxy" mode. Default [80, 443]. */
        allowPorts?: number[];
        /** Log refused hosts to the bash output tail. Default true. */
        denyLog?: boolean;
        /** Permit destinations resolving into loopback/private/link-local
         * space. Default false: an allowlisted domain whose DNS points inward
         * is refused at connect time, so the proxy cannot be used as a deputy
         * against internal services. `localhost` and IP literals in `allow`
         * are explicit local intent regardless. */
        allowLocal?: boolean;
        /** Credential injection rules for the egress proxy. Matching hosts
         * get TLS-terminated relaying: the header is owned by the rule and
         * filled from the named host-process env var, so sandboxed commands
         * wield the credential's authority without ever seeing its value.
         * Requires openssl on the host for the local CA; without it the
         * rules are inert and traffic blind-tunnels as before. */
        inject?: {
          /** Host glob (same single-label `*` syntax as `allow`). */
          host: string;
          /** Env var in the host process holding the secret. Exactly one of
           * `env`/`command`. */
          env?: string;
          /** Shell command run in the host process whose stdout is the secret
           * (trimmed): `gh auth token`, `security find-generic-password -w …`,
           * `op read …`. Answers are cached briefly per command. Exactly one of
           * `env`/`command`. */
          command?: string;
          /** Header owned by this rule. Default "authorization". */
          header?: string;
          /** Value prefix, e.g. "Bearer ". */
          prefix?: string;
        }[];
      };
 /** Extra absolute paths that are writable in workspace-write mode. */
  writablePaths?: string[];
  /**
   * Temp-write posture for workspace-write mode. "private" (default) gives
   * shell commands a project-private temp directory and keeps the host OS temp
   * root outside the writable set; "host" restores the legacy host temp grants;
   * "off" does not redirect temp variables or grant the host temp root.
   */
  tmpWrite?: "private" | "host" | "off";
  /** Build the macOS Seatbelt profile from `(deny default)` and allow only
   * known system/toolchain roots plus the workspace (default). Set `false` to
   * fall back to the legacy allow-default blacklist if an unusual toolchain
   * needs reads outside the built-in list. */
  strictReadModel?: boolean;
  fallback?: "deny" | "allow-unsandboxed";
 /**
  * Legacy hardening switch: carve the resolved `.git` directory (incl. a linked
  * worktree's gitdir) out of the writable roots as OS-level read-only.
  */
  protectGit?: boolean;
 /**
  * How `.git` is treated at the OS sandbox layer; wins over `protectGit`.
  * "protect-metadata" (default) protects hooks and config while keeping object,
  * index and ref writes available to git. "protect" carves all of `.git`
  * read-only. "allow-git-cli" leaves `.git` writable. "ask" uses the metadata
  * posture while direct `.git` file writes still require confirmation.
  */
  gitWrite?: "protect" | "protect-metadata" | "allow-git-cli" | "ask";
}

/**
 * Permission rules (`allow`/`ask`/`deny`), each a string:
 * "read_file" | "mcp__github__*" (wildcard) | "bash(npm test *)" (glob) |
 * "bash(/^…/ )" (regex). Order: deny > ask > allow > mode default.
 */
export interface PermissionApprovalCategories {
  /** Sandbox escalation and writable-root expansion prompts. False rejects them without asking. */
  sandbox?: boolean;
  /** Prompts caused by explicit ask rules. False rejects them without asking. */
  rules?: boolean;
  /** Network-domain approval prompts. False rejects them without asking. */
  network?: boolean;
  /** Permission prompts from plugin-contributed tools. False rejects them without asking. */
  plugin?: boolean;
  /** Permission prompts from MCP-contributed tools. False rejects them without asking. */
  mcp?: boolean;
}

export interface PermissionRules {
  /** Category-level approval posture for unattended/remote hosts. Every
   * category defaults to true; false only converts an ask into a denial and
   * never weakens an existing allow/deny/rule decision. */
  approval?: PermissionApprovalCategories;
  /** Additional binaries classified as read-only alongside the built-in
   * table (org tooling that only reads). Bare program names, not paths. */
  readOnlyPrograms?: string[];
  allow?: string[];
  ask?: string[];
  deny?: string[];
  /**
   * Policy for reads/writes outside the working set (cwd + extra dirs + sandbox
   * writable roots + delivery roots). `ask` (default) prompts + grants;
   * `deny-write`/`deny-read-write` hard-deny writes/both.
   */
  workspaceBoundary?: "ask" | "deny-write" | "deny-read-write";
  /**
   * Policy for *reads* outside the working set on file read tools
   * (`read_file` / `grep` / `glob` / `ls` / `read_image`). Default `"ask"`
   * prompts; set `"allow"` to restore the previous silent-read behaviour.
   * `workspaceBoundary: "deny-read-write"` still hard-denies regardless.
   */
  workspaceBoundaryRead?: "allow" | "ask";
  /**
   * Extra directories that count as in-boundary alongside cwd. "Allow this
   * directory" grants persist here.
   */
  additionalWorkingDirectories?: string[];
  /**
   * Approval of network-tier tools (`web_fetch`, `web_search`).
   * `"ask"` (default): a GET `web_fetch` of a pre-approved documentation /
   * registry host runs; any other host (and every search provider) asks once,
   * with "allow once / allow this domain for the session / save to project".
   * `"full"`: legacy behaviour — every call is auto-allowed. Unset falls back
   * to `"full"` only when `sandbox.network` is explicitly full.
   */
  network?: "ask" | "full";
}

export interface PermissionRequest {
  requestId: string;
  toolName: string;
  input: unknown;
  reason: string;
 /**
 * When set, this ask is because the write target sits outside the sandbox
 * writable roots. Allow once → add `path` for this session only; Always →
 * also persist it under `sandbox.writablePaths`.
 */
  sandboxExpand?: { path: string };
 /**
  * When set, this ask is a per-command sandbox jail drop (`escalate_sandbox`).
  * Always allow grants a session-scoped escalation rule (not a normal bash
  * allow); project-persist is disabled for this path.
  */
  sandboxEscalation?: true;
  /**
   * Precomputed human preview for the approval card (e.g. live-disk edit
   * diff). UI-only — does not affect rule matching on `input`.
   */
  preview?: string;
  /**
   * Set when this ask is a network-tier call gated by domain (`web_fetch`
   * URL host / `web_search` provider). The three approval choices map onto
   * the existing decisions: `allow` = this request only; `always` = allow
   * `rule` (this host) for the rest of the session; `always-project` = also
   * save `rule` to the project config. `hosts` lists every host the call may
   * contact (a search may fall back to further providers).
   */
  networkDomain?: { host: string; hosts: string[]; kind: "fetch" | "search"; rule: string }
 /**
  * Origin attribution when the asking tool is plugin-contributed (plugin-scoped
  * origin surfacing: the approval card can say WHO is asking, not just what).
  * Plugin tool names are arbitrary — unlike MCP tools they are not
  * self-namespacing — so without this the user cannot tell a plugin action
  * from a built-in one.
  */
  pluginName?: string;
}

/**
 * A permission decision from the host.
 * `always`: grants for the rest of THIS session (in-memory, not persisted).
 * `always-project`: additionally persists the narrowed rule to project config.
 */
export type PermissionDecision = "allow" | "deny" | "always" | "always-project";

/**
 * What a host's permission handler may return: a plain
 * {@link PermissionDecision}; a deny with `feedback` (→ steering); or
 * `{ decision: "abort" }` — cancel the whole turn; session NOT cleared.
 */
export type PermissionResolution =
  | PermissionDecision
  | { decision: "deny"; feedback: string }
  | { decision: "abort" };

/** A structured question posed to the user via the host UI. */
export interface QuestionSpec {
 /** Stable id echoed back in the answers map. */
  id: string;
 /** Optional short heading (e.g. "Confirm", "Scope"). */
  header?: string;
  question: string;
 /** Optional risk detail rendered with warning emphasis by approval UIs. */
  warning?: string;
 /** Optional choices; omitting them yields a free-text answer. */
  options?: Array<{ label: string; description?: string }>;
 /** Allow selecting more than one option (default false). */
  multiSelect?: boolean;
}

export interface QuestionRequest {
  requestId: string;
  questions: QuestionSpec[];
}

/** Answers keyed by question id: option label(s) or free text. */
export type QuestionAnswers = Record<string, string | string[]>;

/** Coarse side-effect tier every tool declares; the permission engine
 * classifies invocations against it. */
export type PermissionLevel = "read" | "write" | "execute" | "network";
