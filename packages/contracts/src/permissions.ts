import type { PermissionMode } from "./modes.js";
import type { SandboxBackend, SandboxDenialKind, SandboxMissingCapability, SandboxMode } from "./sandbox.js";

/** Cross-client explanation view of the effective local execution posture.
 * Derived from the live permission mode and already-resolved sandbox policy;
 * it is descriptive only and is never consulted to authorize a tool call. */
export interface PermissionProfile {
  permissionMode: PermissionMode;
  sandboxMode: SandboxMode;
  backend: SandboxBackend;
  enforcement: "full" | "partial" | "unavailable";
  missing: SandboxMissingCapability[];
  network: {
    mode: "off" | "full" | "proxy";
    allowCount: number;
    enforcement?: "enforced" | "best-effort" | "unavailable" | undefined;
    defaulted?: boolean | undefined;
  };
  filesystem: {
    strictReadModel: boolean;
    writableRootCount: number;
    readableRootCount: number;
    protectedSubpathCount: number;
  };
  classifierActive: boolean;
  ignoringPersistedAllows: boolean;
  /** Short user-facing statements shared by CLI/TUI/Web/Desktop. */
  summary: string[];
  warnings: string[];
}

/**
 * Sandbox policy for shell commands and file tools.
 * `off` (legacy), `workspace-write` (read host, write cwd plus configured
 * writable roots), `read-only` (no writes). Two-layer enforcement: process + tool.
 */
export interface SandboxConfig {
  mode?: "off" | "workspace-write" | "read-only" | undefined;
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
        allow?: string[] | undefined;
        /** Allowed destination ports in "proxy" mode. Default [80, 443]. */
        allowPorts?: number[] | undefined;
        /** Log refused hosts to the bash output tail. Default true. */
        denyLog?: boolean | undefined;
        /** Permit destinations resolving into loopback/private/link-local
         * space. Default false: an allowlisted domain whose DNS points inward
         * is refused at connect time, so the proxy cannot be used as a deputy
         * against internal services. `localhost` and IP literals in `allow`
         * are explicit local intent regardless. */
        allowLocal?: boolean | undefined;
        /** Credential injection rules for the egress proxy. Matching hosts
         * get TLS-terminated relaying: the header is owned by the rule and
         * filled from the named host-process env var, so sandboxed commands
         * wield the credential's authority without ever seeing its value.
         * Requires openssl on the host for the local CA; without it the
         * rules are inert and traffic tunnels uninspected. */
        inject?:
          | {
              /** Host glob (same single-label `*` syntax as `allow`). */
              host: string;
              /** Env var in the host process holding the secret. Exactly one of
               * `env`/`command`. */
              env?: string | undefined;
              /** Shell command run in the host process whose stdout is the secret
               * (trimmed): `gh auth token`, `security find-generic-password -w …`,
               * `op read …`. Answers are cached briefly per command. Exactly one of
               * `env`/`command`. */
              command?: string | undefined;
              /** Header owned by this rule. Default "authorization". */
              header?: string | undefined;
              /** Value prefix, e.g. "Bearer ". */
              prefix?: string | undefined;
            }[]
          | undefined;
      }
    | undefined;
  /** Extra absolute paths that are writable in workspace-write mode. */
  writablePaths?: string[] | undefined;
  /**
   * Temp-write posture for workspace-write mode. "private" (default) gives
   * shell commands a project-private temp directory and keeps the host OS temp
   * root outside the writable set; "host" restores the legacy host temp grants;
   * "off" does not redirect temp variables or grant the host temp root.
   */
  tmpWrite?: "private" | "host" | "off" | undefined;
  /** Deny-default read hardening at the OS sandbox layer: the jail sees the
   * workspace, a system/toolchain allowlist, and `readablePaths`. Defaults to
   * false so workspace-write matches the usual coding-agent posture: reads
   * may leave the workspace, writes stay confined, and credential paths stay
   * denied. Set `true` to restore deny-default reads. */
  strictReadModel?: boolean | undefined;
  /** Extra absolute paths the strict read model mounts read-only. The escape
   * hatch for toolchains outside the built-in allowlist — read-only always,
   * never widened to write (that stays with writablePaths). */
  readablePaths?: string[] | undefined;
  fallback?: "deny" | "allow-unsandboxed" | undefined;
  /**
   * Legacy hardening switch: carve the resolved `.git` directory (incl. a linked
   * worktree's gitdir) out of the writable roots as OS-level read-only.
   */
  protectGit?: boolean | undefined;
  /**
   * How `.git` is treated at the OS sandbox layer; wins over `protectGit`.
   * "protect-metadata" (default) protects hooks and config while keeping object,
   * index and ref writes available to git. "protect" carves all of `.git`
   * read-only. "allow-git-cli" leaves `.git` writable. "ask" uses the metadata
   * posture while direct `.git` file writes still require confirmation.
   */
  gitWrite?: "protect" | "protect-metadata" | "allow-git-cli" | "ask" | undefined;
}

/**
 * Permission rules (`allow`/`ask`/`deny`), each a string:
 * "read_file" | "mcp__github__*" (wildcard) | "bash(npm test *)" (glob) |
 * "bash(/^…/ )" (regex). Order: deny > ask > allow > mode default.
 */
export interface PermissionApprovalCategories {
  /** Sandbox escalation and writable-root expansion prompts. False rejects them without asking. */
  sandbox?: boolean | undefined;
  /** Prompts caused by explicit ask rules. False rejects them without asking. */
  rules?: boolean | undefined;
  /** Network-domain approval prompts. False rejects them without asking. */
  network?: boolean | undefined;
  /** Permission prompts from plugin-contributed tools. False rejects them without asking. */
  plugin?: boolean | undefined;
  /** Permission prompts from MCP-contributed tools. False rejects them without asking. */
  mcp?: boolean | undefined;
}

export interface PermissionRules {
  /** Category-level approval posture for unattended/remote hosts. Every
   * category defaults to true; false only converts an ask into a denial and
   * never weakens an existing allow/deny/rule decision. */
  approval?: PermissionApprovalCategories | undefined;
  /** Additional binaries classified as read-only alongside the built-in
   * table (org tooling that only reads). Bare program names, not paths. */
  readOnlyPrograms?: string[] | undefined;
  allow?: string[] | undefined;
  ask?: string[] | undefined;
  deny?: string[] | undefined;
  /** Extra allow rules injected ONLY into non-interactive detached sub-agents
   * at spawn time — never into interactive sessions. Grants background agents
   * deterministic approvals (e.g. `bash(argv:ping)`) without widening the
   * interactive surface, where a human can approve case by case. */
  unattendedAllow?: string[] | undefined;
  /**
   * Policy for reads/writes outside the working set (cwd + extra dirs + sandbox
   * writable roots + delivery roots). `ask` (default) prompts + grants;
   * `deny-write`/`deny-read-write` hard-deny writes/both.
   */
  workspaceBoundary?: "ask" | "deny-write" | "deny-read-write" | undefined;
  /**
   * Policy for *reads* outside the working set — file read tools
   * (`read_file` / `grep` / `glob` / `ls` / `read_image` / `lsp_navigate` /
   * `diagnostics`), shell working directories / read targets, and
   * `harness_bridge` cwd. Default `"allow"` keeps reads silent; set `"ask"` to
   * prompt for every outside read. `workspaceBoundary: "deny-read-write"`
   * still hard-denies regardless.
   */
  workspaceBoundaryRead?: "allow" | "ask" | undefined;
  /**
   * Extra directories that count as in-boundary alongside cwd. "Allow this
   * directory" grants persist here.
   */
  additionalWorkingDirectories?: string[] | undefined;
  /**
   * Approval of network-tier tools (`web_fetch`, `web_search`).
   * `"ask"` (default): a GET `web_fetch` of a pre-approved documentation /
   * registry host runs; any other host (and every search provider) asks once,
   * with "allow once / allow this domain for the session / save to project".
   * `"full"`: legacy behaviour — every call is auto-allowed. Unset falls back
   * to `"full"` only when `sandbox.network` is explicitly full.
   */
  network?: "ask" | "full" | undefined;
}

/** Stable identifiers for the ordered generic preflight matrix stages. The
 * executable implementation lives in the permissions package; this vocabulary
 * is shared so durable audit rows and thin clients use the same stage names. */
export const PREFLIGHT_POLICY_MATRIX_STEPS = [
  "deny-rules",
  "sensitive-write-floor",
  "workspace-boundary",
  "ask-rules",
  "sandbox-escalation",
  "allow-rules",
  "read-before-write",
  "collaboration-memory-policy",
  "mode-network-sandbox-defaults",
] as const;

export type PreflightPolicyMatrixStep = (typeof PREFLIGHT_POLICY_MATRIX_STEPS)[number];

/** Machine-readable cause of a policy decision: which input determined the
 * outcome. `kind` is the deciding factor class; `detail` carries the matched
 * rule pattern, floor id, policy id, or mode; `subject` the path/host the
 * decision hinged on. Unlike the human-readable `reason`, this is stable
 * API — downstream audit, severity derivation, and UI grouping key off it. */
/** Which layer a permission rule lives in — the approval card's "scope of
 * impact" answer. `policy` is the managed layer (not user-writable from a
 * prompt); `user` applies across every project; `project` is the repo
 * config; `session` is an in-memory grant dying with the session. */
export type PermissionRuleScope = "policy" | "user" | "project" | "session";

export interface PolicyProvenance {
  kind:
    | "deny-rule"
    | "ask-rule"
    | "allow-rule"
    | "fallback-allow"
    | "read-before-write"
    | "sensitive-floor"
    | "workspace-boundary"
    | "sandbox-expand"
    | "escalation"
    | "mode"
    | "tool-policy"
    | "tool-semantic"
    | "network"
    | "sandbox-confined"
    | "read-only"
    | "default";
  detail?: string | undefined;
  subject?: string | undefined;
  /** Present only on rule-caused provenance (deny-rule / ask-rule /
   * allow-rule) when the evaluation was given layer attribution data: which
   * config layer the matched rule lives in. Absent means "no attribution
   * data" — it never guesses. */
  ruleScope?: PermissionRuleScope | undefined;
}

/** Actual widening an escalation approval would grant, derived from the
 * denied fence. Present on `PermissionRequest.sandboxEscalationScope` so cards
 * render the real scope instead of assuming the whole jail is dropped. */
export interface SandboxEscalationScope {
  denialKind: SandboxDenialKind;
  /** Primary target named by the denial (host or path), when known. */
  target?: string | undefined;
  /** Network access is widened for the retry. */
  network?: boolean | undefined;
  /** Hosts the retry may contact when a proxy-allowlist widening is used.
   * Absent on a network scope means host network egress is opened for this
   * one command (raw sockets / ICMP / DNS bypass the proxy) while filesystem
   * confinement stays in force. */
  hosts?: string[] | undefined;
  /** Host reads are reopened (strict read fence lifted) while writes stay jailed. */
  read?: boolean | undefined;
  /** Write targets opened for the retry (write denial scope). */
  paths?: string[] | undefined;
  /** True only when the entire OS jail drops (read/write dimensions not narrowed). */
  fullHostAccess?: boolean | undefined;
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
  sandboxExpand?: { path: string } | undefined;
  /**
   * When set, this ask is a per-command sandbox jail drop (`escalate_sandbox`).
   * Always allow grants a session-scoped escalation rule (not a normal bash
   * allow); project-persist is disabled for this path.
   */
  sandboxEscalation?: true | undefined;
  /**
   * When present with `sandboxEscalation`, the actual scope the retry widens
   * (network hosts / host reads / write paths), never full host access unless
   * the denial actually drops the whole jail.
   */
  sandboxEscalationScope?: SandboxEscalationScope | undefined;
  /**
   * Precomputed human preview for the approval card (e.g. live-disk edit
   * diff). UI-only — does not affect rule matching on `input`.
   */
  preview?: string | undefined;
  /**
   * Set when this ask is a network-tier call gated by domain (`web_fetch`
   * URL host / `web_search` provider). Approval choices map onto the
   * decisions: `allow` = this request only; `always` = allow `rule` (this
   * host) for the rest of the session; `always-project` = also save `rule`
   * to the project config; `always-user` = also save `rule` to the global
   * user config. `hosts` lists every host the call may contact (a search
   * may fall back to further providers).
   */
  networkDomain?:
    | {
        host: string;
        hosts: string[];
        kind: "fetch" | "search" | "bash";
        rule: string;
      }
    | undefined;
  /**
   * Origin attribution when the asking tool is plugin-contributed (plugin-scoped
   * origin surfacing: the approval card can say WHO is asking, not just what).
   * Plugin tool names are arbitrary — unlike MCP tools they are not
   * self-namespacing — so without this the user cannot tell a plugin action
   * from a built-in one.
   */
  pluginName?: string | undefined;
  /**
   * What an "always" grant on this request would record — server-computed,
   * so the client never offers a button that cannot work. ABSENT means
   * "always" is unavailable for this
   * ask (hard floor the rules cannot settle, invisible-payload execution,
   * escalation/sandbox-expand flows with their own grant shape); the UI must
   * not render the button. When present:
   * - `rules`: the exact session rules the grant records. Clients should
   *   display them verbatim and the session stores exactly these — what you
   *   see is what you get.
   * - `exact`: true when coverage is pinned to the exact command line
   *   (interpreter payloads, execution-altering flags) rather than a
   *   semantic prefix — parameter variation will re-prompt.
   * - `triggers`: the command segments whose missing coverage forced this
   *   prompt — the "which command triggered this" display.
   * - `why`: optional human-readable reason the grant narrowed to exact or a
   *   detected capability profile (e.g. code_mode script effects).
   */
  alwaysProposal?:
    | {
        rules: string[];
        exact?: boolean | undefined;
        triggers?: string[] | undefined;
        why?: string | undefined;
      }
    | undefined;
  /** Decision-time explanation of the active execution posture. Snapshotted
   * with the request so every client renders the same permission/sandbox
   * context even if the mode changes while the prompt is pending. Descriptive
   * only — approval still uses the normal policy path. */
  profile?: PermissionProfile | undefined;
  /** Machine-readable "why this ask triggered": the deciding rule/floor/
   * boundary/mode, with the matched rule text in `detail` and — when the
   * engine was given layer attribution — which config layer the rule lives
   * in (`ruleScope`: policy / user / project / session). Server-computed so
   * every client renders the same explanation; clients must not re-derive
   * it from the English `reason`. Absent only on legacy construction paths. */
  provenance?: PolicyProvenance | undefined;
}

/**
 * A permission decision from the host.
 * `always`: grants for the rest of THIS session (in-memory, not persisted).
 * `always-project`: additionally persists the narrowed rule to project config.
 * `always-user`: additionally persists the narrowed rule to the global user config.
 */
export type PermissionDecision = "allow" | "deny" | "always" | "always-project" | "always-user";

/**
 * What a host's permission handler may return: a plain
 * {@link PermissionDecision}; a deny with `feedback` (→ steering); or
 * `{ decision: "abort" }` — cancel the whole turn; session NOT cleared.
 */
export type PermissionResolution = PermissionDecision | { decision: "deny"; feedback: string } | { decision: "abort" };

/** A structured question posed to the user via the host UI. */
export interface QuestionSpec {
  /** Stable id echoed back in the answers map. */
  id: string;
  /** Optional short heading (e.g. "Confirm", "Scope"). */
  header?: string | undefined;
  question: string;
  /** Optional risk detail rendered with warning emphasis by approval UIs. */
  warning?: string | undefined;
  /** Optional choices; omitting them yields a free-text answer. */
  options?: Array<{ label: string; description?: string | undefined }> | undefined;
  /** Allow selecting more than one option (default false). */
  multiSelect?: boolean | undefined;
}

export interface QuestionSource {
  kind: "mcp";
  server: string;
}

export interface QuestionRequest {
  requestId: string;
  questions: QuestionSpec[];
  /** Who posed the question. Absent means CodePilot itself. MCP elicitation
   * sets this so clients can show the asking server. */
  source?: QuestionSource | undefined;
}

/** Answers keyed by question id: option label(s) or free text. */
export type QuestionAnswers = Record<string, string | string[]>;

/** Coarse side-effect tier every tool declares; the permission engine
 * classifies invocations against it. */
export type PermissionLevel = "read" | "write" | "execute" | "network";

/** What a network-tier call will contact. */
export interface NetworkTarget {
  /** Lower-cased hosts the call contacts. `hosts[0]` is the primary host and
   * the key of the `(domain:…)` rule a grant records. */
  hosts: string[];
  /** `fetch`: a GET of a model-chosen URL. `search`: the query is sent to the
   * configured search provider(s). */
  kind: "fetch" | "search";
  method: "GET" | "POST";
  /** URL path, for path-scoped pre-approved entries. */
  pathname?: string | undefined;
  /** True only when every host is a built-in provider endpoint shipped with
   * the binary — the closed curated inventory, never a user- or
   * project-configured custom endpoint / endpoint override. A builtin-only
   * search is pre-approved as a product capability: the egress destinations
   * are fixed and bounded, so approval is keyed on the tool, not the host. */
  builtinOnly?: boolean | undefined;
}

/** Detailed permission-policy decision: the verdict plus its provenance and
 * auto-mode adjudication severity. */
export interface PolicyDecisionDetailed {
  decision: PermissionDecision | "ask";
  reason: string;
  provenance: PolicyProvenance;
  /** Generic matrix stage reached before session-fallback settlement and
   * restrictive tool-semantic composition. This diagnoses where the base
   * policy evaluation stopped; `provenance` remains the final deciding cause. */
  matrixStep?: PreflightPolicyMatrixStep | undefined;
  dangerousCommand?: boolean | undefined;
  /** Auto-mode adjudication severity, present on `"ask"` outcomes. */
  severity?: "hard" | "soft" | undefined;
}
