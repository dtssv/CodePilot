/** Version of the append-only session file format. Bumped only by a migration
 * step that rewrites existing events; readers refuse anything newer. Kept in
 * the contracts layer: every stamping, migration and diagnostics path must
 * agree on one source. */
export const SESSION_FORMAT_VERSION = 1;

/** Session ids become file names under the sessions dir — keep them free of
 * path separators and traversal. Matches generateSessionId (`<iso>_<8hex>`). */
export const SESSION_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

import type { CodepilotConfig } from "./config.js";
import type { AgentMode } from "./modes.js";
import type { PermissionRequest, PermissionResolution, QuestionAnswers, QuestionRequest } from "./permissions.js";

/** Where a forked session inherits history from. The child file stores only
 * its own new events; at load time the parent's events are read up to the
 * exclusive cutoff and merged in memory. */
export interface ForkOrigin {
  sessionId: string;
  /** Exclusive index into the chosen parent view (live transcript by default,
   * full persisted log when `fullHistory` is true). Omit to inherit all.
   * Kept for forks written before physical cuts; new forks also record
   * `atByteOffset` and readers prefer that cut. */
  atEventIndex?: number | undefined;
  /** Exclusive byte offset in the parent JSONL. The child inherits the
   * parent file prefix ending at this offset, then projects. Later parent
   * appends, rewinds, and compaction cannot move this cut. */
  atByteOffset?: number | undefined;
  /** Number of parent event lines inside `atByteOffset`. */
  atEventSeq?: number | undefined;
  /** Inherit the parent's full append-only log instead of its model-facing
   * live transcript (which may already start at a compaction summary). */
  fullHistory?: boolean | undefined;
}

export interface SessionOptions {
  /** Per-config-layer permission rule decomposition for rule-scope
   * attribution on decision provenance (managed → policy, user, repo and local →
   * project; highest precedence first). Computed by the session factory
   * from the layered config load — embedders that bypass it simply get
   * provenance without a scope, never a guessed one. */
  permissionRuleScopes?:
    | Array<{
        scope: import("./permissions.js").PermissionRuleScope;
        rules: {
          allow?: string[] | undefined;
          ask?: string[] | undefined;
          deny?: string[] | undefined;
        };
      }>
    | undefined;
  cwd: string;
  config?: CodepilotConfig | undefined;
  /** What the config files alone say. A reload compares against it to tell the
   * files' settings from those of the caller or the user. */
  fileConfig?: CodepilotConfig | undefined;
  /** Resume an existing session. */
  sessionId?: string | undefined;
  /** Create this session as a fork of another: history is read from the parent
   * up to `atEventIndex` (exclusive) instead of being copied into this file. */
  forkedFrom?: ForkOrigin | undefined;
  systemPromptExtra?: string | undefined;
  model?: string | undefined;
  /** Initial collaboration mode (default: "agent"). Override at runtime via Session.setAgentMode. */
  agentMode?: AgentMode | undefined;
  /** Host surface this session runs in: "cli" (default) | "tui" | "vscode" | "idea".
   * Surfaced into the system prompt so the model can tailor advice (e.g.
   * "open the diff" only makes sense in an IDE). */
  hostSurface?: "cli" | "tui" | "vscode" | "idea" | undefined;
  onPermissionRequest?: ((req: PermissionRequest) => Promise<PermissionResolution>) | undefined;
  /** Host handler for structured user questions (ask_user_question / plan action=done). */
  onAskUser?: ((req: QuestionRequest) => Promise<QuestionAnswers>) | undefined;
  /** Handler for MCP server-initiated requests (`elicitation/create`,
   * `sampling/createMessage`). When unset, such requests are rejected
   * with a JSON-RPC error. The handler receives the server name, the
   * method, and the params object, and should return the JSON-RPC
   * `result` field. */
  onMcpServerRequest?: ((serverName: string, method: string, params: unknown) => Promise<unknown>) | undefined;
  /** Host handler for MCP OAuth: called when a remote MCP server requires
   * authorization. The host opens `authorizationUrl` (browser or print) and
   * returns; the core handles the redirect listener + token exchange. When unset,
   * OAuth-requiring servers fail with a 401 instead of launching a browser flow. */
  onMcpOpenAuthUrl?: ((serverName: string, authorizationUrl: string) => void | Promise<void>) | undefined;
  /** Host handler for `goal` action=start: the model asked to escalate the current
   * task into a long-horizon goal loop. The host should drive rounds (e.g. via
   * `runGoal` on this session) and return true if it accepted. `goalId` is the
   * persistent id the session assigned to this request; the host should drive
   * the loop under the same id so `goal_request`, `goal_progress`, and
   * `goal_status` events correlate across persistence/replay. When unset, the
   * `goal_request` event still emits for stream consumers, but the tool tells
   * the model no loop was started so it continues in the current turn. */
  onGoalRequest?:
    | ((req: { objective: string; maxRounds?: number | undefined; reason?: string | undefined; goalId?: string | undefined }) => boolean | Promise<boolean>)
    | undefined;
  /** Host-supplied LSP diagnostics provider. When set, the `diagnostics`
   * tool reads from it; otherwise the tool reports unavailability. */
  diagnosticsProvider?: import("./diagnostics.js").DiagnosticsProvider | undefined;
  /** Override the chat provider. When set, skips `buildProvider` entirely.
   * Used by the Agent SDK for replay mode and custom provider injection. */
  provider?: import("./chatProvider.js").ChatProvider | undefined;
  /** Provider-enforced structured output for every model step in this session. */
  responseFormat?: import("./chatProvider.js").StreamChatOptions["responseFormat"] | undefined;
  /** Name of a registered `AgentRuntime` to use for this session's prompt
   * loop. Overrides `config.runtime`. Undefined/"default"
   * keeps the standard `runAgent` loop. */
  runtime?: string | undefined;
  /** Whether `createSession` should discover plugins and register the agent
   * runtimes they declare. Default true. Set
   * false to keep the process registry untouched — plugin runtime modules
   * execute host code, so hosts that never opt into plugins can skip it. */
  pluginRuntimes?: boolean | undefined;
  /** Content-trust gate for plugin hooks / MCP servers / runtimes. Default: the
   * `~/.codepilot/plugins/.trust.json` store. */
  pluginTrust?: import("./pluginTrust.js").PluginTrustGate | undefined;
  /** Extra skill directories (e.g. installed plugins' `skills/` dirs) to merge
   * into discovery during `init()`. Set by `createSession` from discovered
   * plugins; hosts rarely pass this directly. */
  pluginSkillDirs?: string[] | undefined;
  /** Extra custom-agent directories (plugins' `agents/` dirs) to merge into
   * discovery during `init()`. Set by `createSession` from discovered plugins. */
  pluginAgentDirs?: string[] | undefined;
  /** Runtime-name → owning plugin manifest name, derived during trusted plugin
   * runtime discovery. Internal host wiring. */
  pluginRuntimeOwners?: Record<string, string> | undefined;
  /** Plugin-name → whether the plugin declared the `ui` permission under the
   * session's strict-permissions posture, snapshotted during trusted plugin
   * discovery. Internal host wiring for the plugin-UI mediation gate; absent
   * entries deny. */
  pluginUiAllowed?: Record<string, boolean> | undefined;
  /** Read-only open: do NOT acquire the single-writer lease and never append to
   * the JSONL. Used to inspect a session already owned by another process (or
   * for pure read tooling). A read-only session that attempts a write-path
   * action (prompt, mode/model change persist, reconcile seal) is inert. */
  readOnly?: boolean | undefined;
  /** Identity recorded in the write-lease lock file so a second opener can be
   * redirected to attach to this owner as a subscriber. A daemon passes its
   * discovery url + token here. Ignored for read-only opens. */
  lockIdentity?:
    | {
        host?: string | undefined;
        url?: string | undefined;
        token?: string | undefined;
      }
    | undefined;
  /** Resume paint path: return after the transcript is loaded. Hooks, skills,
   * custom agents, and the system prompt assemble in the background; the first
   * prompt waits for that work. Default false so embedders keep a fully
   * initialized session when `createSession` resolves. */
  deferMachinery?: boolean | undefined;
}

/** Owner recorded in a session's write-lease lock file, re-exported on the
 * SessionLockedError a write-open throws when a live owner already holds it. */
export interface SessionLockOwnerInfo {
  pid: number;
  acquiredAt: number;
  host?: string | undefined;
  url?: string | undefined;
  token?: string | undefined;
}

export interface GoalRunOptions extends SessionOptions {
  objective: string;
  maxRounds?: number | undefined;
  onRound?: ((round: number, status: string) => void) | undefined;
  /** Force the loop to `blocked` after this many CONSECUTIVE rounds that made
   * no observable progress (no write/edit, no successful shell, no plan step
   * advanced, and an empty or marker-less reply). Any round with progress resets
   * the counter. Default 3; set 0 to disable stall detection. */
  maxStalls?: number | undefined;
}

export interface GoalRunResult {
  status: "completed" | "blocked" | "round_limit";
  reason?: string | undefined;
}

export interface SessionSummary {
  id: string;
  title: string;
  updatedAt: number;
  cwd: string;
  /** Pinned within its workspace (at most one per cwd). */
  pinned?: boolean | undefined;
  /** Archived: hidden from the main list, shown under an "Archived" section. */
  archived?: boolean | undefined;
  /** A live turn is currently executing for this session (best-effort live
   * status attached by the daemon's session list; absent when idle/unknown). */
  running?: boolean | undefined;
}

/** Prompt delivery lane: auto (default routing), queue (next turn),
 * steer (mid-run correction), interrupt (cut in-flight). */
export type PromptDelivery = "auto" | "queue" | "steer" | "interrupt";
