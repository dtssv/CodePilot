/** Version of the append-only session file format. Bumped only by a migration
 * step that rewrites existing events; readers refuse anything newer. Kept in
 * the contracts layer: every stamping, migration and diagnostics path must
 * agree on one source. */
export const SESSION_FORMAT_VERSION = 1;

import type { CodepilotConfig } from "./config.js";
import type { AgentMode } from "./modes.js";
import type { PermissionRequest, PermissionResolution, QuestionAnswers, QuestionRequest } from "./permissions.js";

/** Where a forked session inherits history from. The child file stores only
 * its own new events; at load time the parent's events are read up to the
 * exclusive cutoff and merged in memory. */
export interface ForkOrigin {
  sessionId: string;
  /** Exclusive index into the chosen parent view (live transcript by default,
   * full persisted log when `fullHistory` is true). Omit to inherit all. */
  atEventIndex?: number;
  /** Inherit the parent's full append-only log instead of its model-facing
   * live transcript (which may already start at a compaction summary). */
  fullHistory?: boolean;
}

export interface SessionOptions {
  /** Per-config-layer permission rule decomposition for rule-scope
   * attribution on decision provenance (managed → policy, user, repo →
   * project; highest precedence first). Computed by the session factory
   * from the layered config load — embedders that bypass it simply get
   * provenance without a scope, never a guessed one. */
  permissionRuleScopes?: Array<{
    scope: import("./permissions.js").PermissionRuleScope;
    rules: { allow?: string[]; ask?: string[]; deny?: string[] };
  }>;
  cwd: string;
  config?: CodepilotConfig;
 /** Resume an existing session. */
  sessionId?: string;
 /** Create this session as a fork of another: history is read from the parent
  * up to `atEventIndex` (exclusive) instead of being copied into this file. */
  forkedFrom?: ForkOrigin;
  systemPromptExtra?: string;
  model?: string;
 /** Initial collaboration mode (default: "agent"). Override at runtime via Session.setAgentMode. */
  agentMode?: AgentMode;
 /** Host surface this session runs in: "cli" (default) | "tui" | "vscode" | "idea".
 * Surfaced into the system prompt so the model can tailor advice (e.g.
 * "open the diff" only makes sense in an IDE). */
  hostSurface?: "cli" | "tui" | "vscode" | "idea";
  onPermissionRequest?: (req: PermissionRequest) => Promise<PermissionResolution>;
 /** Host handler for structured user questions (ask_user_question / plan action=done). */
  onAskUser?: (req: QuestionRequest) => Promise<QuestionAnswers>;
 /** Handler for MCP server-initiated requests (`elicitation/create`,
 * `sampling/createMessage`). When unset, such requests are rejected
 * with a JSON-RPC error. The handler receives the server name, the
 * method, and the params object, and should return the JSON-RPC
 * `result` field. */
  onMcpServerRequest?: (
    serverName: string,
    method: string,
    params: unknown
  ) => Promise<unknown>;
 /** Host handler for MCP OAuth: called when a remote MCP server requires
 * authorization. The host opens `authorizationUrl` (browser or print) and
 * returns; the core handles the redirect listener + token exchange. When unset,
 * OAuth-requiring servers fail with a 401 instead of launching a browser flow. */
  onMcpOpenAuthUrl?: (serverName: string, authorizationUrl: string) => void | Promise<void>;
 /** Host handler for `goal` action=start: the model asked to escalate the current
  * task into a long-horizon goal loop. The host should drive rounds (e.g. via
  * `runGoal` on this session) and return true if it accepted. When unset, the
  * `goal_request` event still emits for stream consumers, but the tool tells
  * the model no loop was started so it continues in the current turn. */
  onGoalRequest?: (req: { objective: string; maxRounds?: number; reason?: string }) => boolean | Promise<boolean>;
 /** Host-supplied LSP diagnostics provider. When set, the `diagnostics`
 * tool reads from it; otherwise the tool reports unavailability. */
  diagnosticsProvider?: import("./diagnostics.js").DiagnosticsProvider;
  /** Override the chat provider. When set, skips `buildProvider` entirely.
 * Used by the Agent SDK for replay mode and custom provider injection. */
  provider?: import("./chatProvider.js").ChatProvider;
 /** Name of a registered `AgentRuntime` to use for this session's prompt
 * loop. Overrides `config.runtime`. Undefined/"default"
 * keeps the standard `runAgent` loop. */
  runtime?: string;
 /** Whether `createSession` should discover plugins and register the agent
 * runtimes they declare. Default true. Set
 * false to keep the process registry untouched — plugin runtime modules
 * execute host code, so hosts that never opt into plugins can skip it. */
  pluginRuntimes?: boolean;
 /** Content-trust gate for plugin hooks / MCP servers / runtimes. Default: the
  * `~/.codepilot/plugins/.trust.json` store. */
  pluginTrust?: import("./pluginTrust.js").PluginTrustGate;
 /** Extra skill directories (e.g. installed plugins' `skills/` dirs) to merge
  * into discovery during `init()`. Set by `createSession` from discovered
  * plugins; hosts rarely pass this directly. */
  pluginSkillDirs?: string[];
 /** Extra custom-agent directories (plugins' `agents/` dirs) to merge into
  * discovery during `init()`. Set by `createSession` from discovered plugins. */
  pluginAgentDirs?: string[];
  /** Runtime-name → owning plugin manifest name, derived during trusted plugin
   * runtime discovery. Internal host wiring. */
  pluginRuntimeOwners?: Record<string, string>;
  /** Plugin-name → whether the plugin declared the `ui` permission under the
   * session's strict-permissions posture, snapshotted during trusted plugin
   * discovery. Internal host wiring for the plugin-UI mediation gate; absent
   * entries deny. */
  pluginUiAllowed?: Record<string, boolean>;
 /** Read-only open: do NOT acquire the single-writer lease and never append to
  * the JSONL. Used to inspect a session already owned by another process (or
  * for pure read tooling). A read-only session that attempts a write-path
  * action (prompt, mode/model change persist, reconcile seal) is inert. */
  readOnly?: boolean;
 /** Identity recorded in the write-lease lock file so a second opener can be
  * redirected to attach to this owner as a subscriber. A daemon passes its
  * discovery url + token here. Ignored for read-only opens. */
  lockIdentity?: { host?: string; url?: string; token?: string };
  /** Resume paint path: return after the transcript is loaded. Hooks, skills,
   * custom agents, and the system prompt assemble in the background; the first
   * prompt waits for that work. Default false so embedders keep a fully
   * initialized session when `createSession` resolves. */
  deferMachinery?: boolean;
}

/** Owner recorded in a session's write-lease lock file, re-exported on the
 * SessionLockedError a write-open throws when a live owner already holds it. */
export interface SessionLockOwnerInfo {
  pid: number;
  acquiredAt: number;
  host?: string;
  url?: string;
  token?: string;
}

export interface GoalRunOptions extends SessionOptions {
  objective: string;
  maxRounds?: number;
  onRound?: (round: number, status: string) => void;
  /** Force the loop to `blocked` after this many CONSECUTIVE rounds that made
   * no observable progress (no write/edit, no successful shell, no plan step
   * advanced, and an empty or marker-less reply). Any round with progress resets
   * the counter. Default 3; set 0 to disable stall detection. */
  maxStalls?: number;
}

export interface GoalRunResult {
  status: "completed" | "blocked" | "round_limit";
  reason?: string;
}

export interface SessionSummary {
  id: string;
  title: string;
  updatedAt: number;
  cwd: string;
  /** Pinned within its workspace (at most one per cwd). */
  pinned?: boolean;
  /** Archived: hidden from the main list, shown under an "Archived" section. */
  archived?: boolean;
}

/** Prompt delivery lane: auto (default routing), queue (next turn),
 * steer (mid-run correction), interrupt (cut in-flight). */
export type PromptDelivery = "auto" | "queue" | "steer" | "interrupt";
