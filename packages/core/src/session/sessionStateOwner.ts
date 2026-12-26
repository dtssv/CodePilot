import { CORE_VERSION } from "../buildinfo/version.js";
import { type AgentFactory, defaultAgentFactory } from "@codepilot/agentloop/agent.js";

import { DedupCache } from "@codepilot/agentkernel/doomLoop.js";
import { type AgentRuntime } from "@codepilot/agentloop/runtime.js";
import { type CacheTurn, } from "@codepilot/context/cacheStats.js";
import { visibleHistory } from "@codepilot/context/compaction.js";
import { type ResolvedCodepilotConfig, } from "../config/config.js";
import { setModelReasoningOverrides } from "@codepilot/providers/modelReasoning.js";
import { findProviderIdForFlat, resolveDefaultModel, } from "@codepilot/providers/providerCatalog.js";
import { HookEngine } from "@codepilot/hooks/hooks.js";
import type { McpManager } from "@codepilot/mcp/mcp.js";
import type { McpServerRequestHandler } from "@codepilot/mcp/mcp-types.js";
import { normalizeRoot } from "@codepilot/paths/deliveryRoots.js";
import { type PermissionClassifier } from "@codepilot/permissions/permissionClassifier.js";
import { PermissionEngine } from "@codepilot/permissions/permissions.js";
import { compileRedactionPatterns } from "@codepilot/trust/redact.js";
import { PersistentShell } from "@codepilot/sandbox/persistentShell.js";
import { type ResolvedSandbox } from "@codepilot/sandbox/sandbox.js";
import { type CustomAgent } from "@codepilot/skills/customAgents.js";
import { type Skill } from "@codepilot/skills/skills.js";
import type { OutputStyle } from "@codepilot/system-prompt/index.js";
import { AuditLogger } from "@codepilot/telemetry/audit.js";
import { getMeter } from "@codepilot/telemetry/meter.js";
import { MetricsProjection } from "@codepilot/telemetry/metricsProjection.js";
import { extractTouchedPaths } from "@codepilot/memory/pathRules.js";
import { ArtifactStore } from "@codepilot/workspace/artifacts.js";
import { BackgroundSubagentRegistry } from "../tools/index.js";
import { type SkillToolHandle } from "@codepilot/tools/skill.js";
import { ToolRegistry } from "@codepilot/toolkernel/types.js";
import type { CodepilotConfig } from "@codepilot/contracts/config.js";
import type { Event, FollowUpItem, InterruptedRunInfo, } from "@codepilot/contracts/events.js";
import type { AgentMode, } from "@codepilot/contracts/modes.js";
import type { PermissionRequest, PermissionResolution } from "@codepilot/contracts/permissions.js";
import type { ForkOrigin, SessionOptions, } from "@codepilot/contracts/session.js";
import { FileObservationStore } from "@codepilot/workspace/fsObservation.js";
import { LspManager } from "@codepilot/workspace/lsp.js";
import { createPostWrite, type PostWrite } from "@codepilot/workspace/postWrite.js";
import { WorkspaceTracker } from "@codepilot/workspace/workspaceTracker.js";
import { type CheckpointHook } from "@codepilot/context/checkpoints.js";
import { relativizeTouchedPath } from "./session-paths.js";
import { persistInboxImpl } from "./session-inbox.js";
import { type UndoEntry } from "./session-history.js";
import { lspDiagnosticsTimeoutMs as lspDiagnosticsTimeoutMsImpl, } from "./session-runtime.js";
import { type SteeringItem, } from "./session-steer.js";
import { type SessionLease } from "@codepilot/session-store/sessionLock.js";


export type SessionStateOwnerOptions = Required<Pick<SessionOptions, "cwd" | "config" | "model">> & SessionOptions & {
  agentFactory?: AgentFactory;
  toolResultReplay?: import("@codepilot/agentkernel/toolResultReplay.js").ToolResultReplay;
};

export class SessionStateOwner {
  readonly id: string;
  readonly cwd: string;
  readonly coreVersion = CORE_VERSION;
 /** Mutable runtime config — updated by setProvider / setEndpoint. */
  config: CodepilotConfig;
 /** Active model. Mutable via setModel and turn-scoped overrides. */
  model: string;
 /** Active named provider preset id, when known. */
  activeProviderId: string | undefined;
  readonly systemPromptExtra: string | undefined;
  readonly onPermissionRequest?: (
    req: PermissionRequest
  ) => Promise<PermissionResolution>;
  readonly onAskUser?: SessionOptions["onAskUser"];
  private readonly onGoalRequest?: SessionOptions["onGoalRequest"];
  readonly onMcpServerRequest?: SessionOptions["onMcpServerRequest"];
  readonly onMcpOpenAuthUrl?: SessionOptions["onMcpOpenAuthUrl"];
 /** Detaches this session's MCP reverse-request handler from the (possibly
  * shared) manager. Set once MCP starts; called on dispose so a shared manager
  * never routes a server reverse request to this disposed session. */
  mcpUnregisterRequestHandler: (() => void) | null = null;
  mcpUnregisterToolsChanged: (() => void) | null = null;
 /** Unregister fn for the opt-in inbound-notification handler (detached on
  * dispose, same rationale as the reverse-request cleanup). */
  mcpUnregisterNotification: (() => void) | null = null;
 /** This session's own MCP reverse-request handler, used to tag direct
  * `mgr.invoke` calls (the `mcp` meta-tool path) for per-call reverse-request
  * affinity on a shared manager. */
  mcpRequestHandler: McpServerRequestHandler | null = null;
  readonly diagnosticsProvider: SessionOptions["diagnosticsProvider"] | undefined;
  /** Deployment-configured extra redaction patterns, compiled once from
   * `config.redact.patterns`. Applied on top of the built-in secret floor. */
  readonly redactPatterns: readonly import("@codepilot/trust/redact.js").RedactionPattern[];
 /** Provider override (from Agent SDK / replay mode). When set, skips buildProvider. */
  readonly providerOverride: import("@codepilot/contracts/chatProvider.js").ChatProvider | undefined;
  readonly toolResultReplay?: import("@codepilot/agentkernel/toolResultReplay.js").ToolResultReplay;
 /** Files the agent has written/edited this session, for snapshot rewind. */
  touchedFiles: Set<string> = new Set();
  /** Pre-images (absolute path → bytes, null = did not exist) of every file a
   * file tool is about to change this turn, captured just before the first
   * such write; becomes the turn's undo baseline snapshot. */
  turnPreImages = new Map<string, Buffer | null>();
  /** Paths each pending file-tool call will write, keyed by tool-call id. */
  pendingWritePaths = new Map<string, string[]>();
  /** Shadow-git workspace tree taken just before the turn's first tool that may
   * change files (null when the turn has run none yet). */
  turnBaseTree: string | null = null;
  /** The current turn still owes its base tree capture. */
  turnTreePending = false;
  /** Whole-workspace tracker; undefined until first opened, null when unavailable. */
  workspaceTracker: WorkspaceTracker | null | undefined;
  /** Undo stack: baseline (pre-turn) + after (post-turn) snapshot ids. */
  undoStack: Array<UndoEntry> = [];
  redoStack: Array<UndoEntry> = [];
 /** Unsubscribe functions for background-job completion listeners. */
  jobListeners: Array<() => void> = [];

  events: Event[] = [];
 /** Append-only mirror of the session JSONL. `events` is the model view
 * (may start at the last compaction); this log keeps every turn. */
  persisted: Event[] = [];
 /** Every event in the file, including other branches. */
  allPersisted: Event[] = [];
 /** Current branch leaf node id; new events become its children. */
  treeLeafNodeId: string | undefined;
  nodeSeq = 0;
 /** Parent-chain tip for the next persisted event (`EventMeta.parentId`). */
  lastPersistedLinkId: string | undefined;
 /** Fork provenance persisted in the format header; the inherited parent
  * prefix is merged into `persisted` at load time. */
  forkedFrom?: ForkOrigin;
  /** Number of events inherited from fork ancestors in the merged log. */
  inheritedEventCount = 0;
 /** Cached `git rev-parse --abbrev-ref HEAD` for event metadata. */
  gitBranchCache: string | undefined;
  listeners = new Set<(e: Event) => void>();
  private readonly metricsProjection = new MetricsProjection(getMeter());
  /** Workspace-relative paths touched by tool calls this session — the
   * activation set for path-scoped rules (.codepilot/rules). */
  readonly touchedPaths = new Set<string>();
  auditLogger: AuditLogger | null = null;
  cancelController: AbortController | null = null;
 /** Set by the prompt runner when the latest execution attempt was user-cancelled. */
  lastTurnAborted = false;
 /** Incremented when user cancellation starts so in-flight admission can detect it. */
  cancelEpoch = 0;
 /** Set when fresh input arrives while cancellation cleanup is still finishing. */
  wakeAfterCancel = false;
 /** Session-scoped idempotent-result cache. Persists across prompts so a
 * file read in one turn is replayed (not re-read) in the next. */
  readonly dedupCache = new DedupCache();
  /** Read-before-write + staleness guard store (session-scoped). */
  readonly fileObservations = new FileObservationStore();
  /** Absolute paths dropped during context compaction until re-read. */
  readonly compactedDroppedPaths = new Set<string>();
/**
 * Mid-run steering messages drained each turn. `user` items enter the
 * transcript; `system` notices inject into runtime_context. `delivery`:
 * `"steer"` = this turn, `"followup"` = next top-level turn.
 */
  steeringQueue: SteeringItem[] = [];
 /** Aborts only the in-flight provider SSE so a mid-stream steer can be
  * injected without cancelling the whole run. Distinct from
  * `cancelController` (user Stop), so a steer never marks the run cancelled. */
  steerController: AbortController | null = null;
 /** Prompts waiting to run after the current busy `prompt()` finishes. */
  followUpQueue: FollowUpItem[] = [];
 /** Follow-ups claimed by the runner but not yet proven consumed in JSONL. */
  claimedFollowUps: import("@codepilot/contracts/events.js").ClaimedFollowUpItem[] = [];
 /** User steers claimed by the agent loop but not yet proven consumed in JSONL. */
  claimedSteering: import("./session-steer.js").ClaimedSteeringItem[] = [];
 /** Prevents overlapping drainFollowUps kicks. */
  drainingFollowUps = false;
  toolRegistry!: ToolRegistry;
  artifacts!: ArtifactStore;
  /** Cumulative chars attached via progressive recall this session (session byte gate). */
  recallSessionChars = 0;
  permissionEngine!: PermissionEngine;
 /** Lazily-built small-model classifier for `auto` permission mode. */
  permissionClassifier: PermissionClassifier | undefined;
 /** In-flight permission prompts awaiting a host decision, keyed by requestId.
  * When one is resolved with always/always-project/always-user the new rule re-preflights
  * the others; any now-allowed waiter auto-resolves (pending-batch unlock). */
  pendingPermissionWaiters = new Map<
    string,
    { tool: import("@codepilot/contracts/toolDescriptor.js").ToolPermissionDescriptor; input: unknown; resolve: (r: PermissionResolution) => void }
  >();
  sandboxResolution!: ResolvedSandbox;
  escalationClassifier: import("@codepilot/permissions/permissionClassifier.js").PermissionClassifier | undefined;
 /** Monotonic prompt/turn counter, stamped into each execution claim so a
  * resumer can order runs. Starts at the count of user messages already in the
  * loaded transcript so a resumed session does not restart at 1. */
  turnCounter = 0;
  hooks!: HookEngine;
  mcp: McpManager | null = null;
 /** Background MCP bring-up; session resume must not await this (npx is slow). */
  mcpReady: Promise<McpManager | null> = Promise.resolve(null);
  deferMachinery = false;
  machineryReady: Promise<void> = Promise.resolve();
  systemPromptCache: { staticPrefix: string; dynamicSuffix: string; full: string; stableContext?: string; volatileSuffix?: string } | null = null;
  disposed = false;
  /**
   * Tool names already placed on the provider wire this session. In-memory
   * only (empty on new/resume). Growth is monotonic so mode/lazy flips never
   * shrink the tools prefix mid-session; execute-time mode deny still applies.
   */
  advertisedToolNames: Set<string> = new Set();
  /** Deferred tools activated by discovery for direct-wire exposure. The set
   * is overlay state: static ToolDef exposure remains unchanged, while this
   * session admits the activated subset when later wires are built. */
  readonly activatedToolNames: Set<string> = new Set();
  readonly persistedToolSurface: Set<string> = new Set();
 /** Current Collaboration mode (default "agent"). */
  mode: AgentMode = "agent";
  /** When true, suggest_mode switches are applied without re-asking the user
   * (set via config, or the "Always switch" choice in the confirmation). */
  autoAcceptModeSuggestions = false;
 /** Output style (default "concise"). Controls verbosity/teaching posture. */
  outputStyle: OutputStyle = "concise";
 /** Auto-title, generated after the first prompt. */
  title: string | null = null;
 /** Cached checkpoint hook — initialised in `init`. */
  checkpointHook: CheckpointHook | null = null;
  /**
   * In-flight background checkpoint write, if any. Snapshot is built on the hot
   * path; the slow distillation + disk write runs here so a completed turn is
   * not blocked. At most one at a time; `dispose()` awaits it on shutdown.
   */
  pendingCheckpoint: Promise<void> | null = null;
 /** Latest provider rate-limit snapshot, when a recent response carried
  * rate-limit headers. Surfaced into the status-line payload. */
  rateLimitSnapshot:
    | { requestsRemaining?: number; tokensRemaining?: number; resetsInSeconds?: number }
    | undefined;
 /** Per-turn cache-relevant usage, for cache-waste attribution (`getCacheWaste`). */
  cacheTurns: CacheTurn[] = [];
 /** True when the context changed (compaction/branch) just before the next
  * recorded usage turn, so its re-bill is counted as expected, not waste. */
  contextChangedForNextTurn = false;
  /** Query-relevant memory notes selected for the current turn (progressive
   * recall). Set at the start of `prompt()` and consumed when building the
   * agent-loop deps; rides the volatile per-turn context only, never persisted. */
  pendingRelevantMemories: string | null = null;
  /** Latest single-request provider `input` tokens (not cumulative). */
  lastProviderInputTokens = 0;
  /**
   * Measured context anchor: provider's last prompt size + event-log length.
   * `contextReport` reads `anchor.input` as ground truth, heuristically adding
   * events appended after it. Cleared on model switch / compaction boundary.
   */
  contextAnchor: { input: number; eventCount: number } | null = null;
  /** Frozen folded tool_result stubs (toolCallId → stub) for prompt-cache. */
  foldedToolResultStubs = new Map<string, string>();
 /** Set when the session was loaded with a stale in-flight status (the prior
 * run was interrupted by a crash/restart). Drives a one-shot recovery
 * instruction in the system prompt so the next turn resumes from the
 * checkpoint instead of redoing work or drifting out of scope. Cleared
 * after the first prompt completes. */
  resumedFromInterrupt = false;
 /** Set during init() when loadFromDisk found a crash-interrupted run and the
  * reconcile sealed it to idle. Lets a host that attaches after init — and the
  * boot-time recovery sweep — retrieve the recovery outcome. */
  interruptedRecovery?: InterruptedRunInfo;
 /** Count of torn-tail repairs this session performed on load (a crash left an
  * incomplete final JSONL line that was truncated back to the last complete
  * record). Surfaced for observability; normally 0. */
  tornTailRepairs = 0;
 /** True for a read-only open: the single-writer lease is not acquired and no
  * event is ever appended to the JSONL (prompt / persisted mode-model changes /
  * reconcile seal are all inert). */
  readonly readOnly: boolean;
 /** Held single-writer lease (null for a read-only open). Acquired at the top
  * of init() before any load/append, released in dispose(). A crashed owner's
  * lock is reclaimed by the next acquirer via a pid-liveness check. */
  writerLease: SessionLease | null = null;
 /** Lock-file identity (daemon url/token) recorded in the lease so a second
  * opener can be redirected to attach to this owner as a subscriber. */
  readonly lockIdentity?: SessionOptions["lockIdentity"];
/**
 * Turn-boundary pre-compaction cache. After a turn over a soft threshold a
 * background compaction runs and is stashed here keyed by a history
 * fingerprint. The next turn reuses it iff unchanged; stale → synchronous.
 */
  precompact: import("./session-compaction.js").PrecompactCache = null;
 /** Guards against two overlapping background pre-compactions. */
  precompactInFlight = false;
  precompactAbort: AbortController | null = null;
/**
 * Auto-compaction circuit breaker. `compactFailStreak`/`compactNoopStreak`
 * count failures and "still full" results; reaching
 * `autoCompactMaxConsecutiveFailures` disables auto-compaction. Manual
 * `/compact` back under budget clears it.
 */
  compactFailStreak = 0;
  compactNoopStreak = 0;
  autoCompactDisabled = false;
 /** Guards against two overlapping background memory-pipeline runs. */
  memoryPipelineInFlight = false;
 /** Set when a background consolidation rewrote the progressive-memory index.
  * The next turn forces a system-prompt rebuild so the model sees the updated
  * memory instead of the stale index captured in `systemPromptCache`. */
  memoryIndexDirty = false;
 /** Cached project "compact instructions" (a `## Compact Instructions` section
  * in CODEPILOT.md / AGENTS.md / CLAUDE.md). Loaded lazily before compaction and
  * invalidated whenever memory changes (same trigger as `memoryIndexDirty`).
  * `undefined` means "not loaded yet"; a loaded-but-absent value is `null`. */
  compactInstructionsCache: string | null | undefined = undefined;
 /** Pending prompt-cache warm timer + its abort controller. Scheduled at a
  * turn end when a warm is cost-effective; cancelled when the next real turn
  * starts (it supersedes the warm) or on dispose. */
  cacheWarmTimer: ReturnType<typeof setTimeout> | null = null;
  cacheWarmAbort: AbortController | null = null;
 /** Measured probability the user continues within the cache TTL. Conservative
  * default; warming only fires when expected savings still clear the gate. */
  cacheWarmContinuationProb = 0.3;
 /** Custom sub-agents discovered from .codepilot/agents/ + ~/.codepilot/agents/. */
  customAgents: Map<string, CustomAgent> = new Map();
  /** Skills discovered for this session (advertised in the prompt + loadable
   * via the `skill` tool). Populated in init(); re-discovered is cheap. */
  discoveredSkills: Skill[] = [];
  /** Handle on the registered `skill` tool so init() can inject the store. */
  skillToolHandle: SkillToolHandle | null = null;
  /** Language-server manager backing the `lsp_navigate` tool. Lazily spawns
   * servers per language; stopped on dispose. */
  lspManager: LspManager | null = null;
 /** Controlled-browser manager for this session. Created lazily with the
  * tool registration when browser.enabled; disposed with the session so no
  * browser process outlives its owning session. */
  browserManager: import("@codepilot/browser/manager.js").BrowserSessionManager | null = null;
  readonly postWrite: PostWrite;
 /** Loopback egress proxy backing a "proxy" network policy. Started in
  * init() when configured; stopped on dispose. */
  netProxy: import("@codepilot/workspace/netProxy.js").RunningNetProxy | null = null;
  mitmCa: import("@codepilot/workspace/mitmCa.js").MitmCa | null = null;
 /** The host surface this session is running in: "cli" | "tui" | "vscode" | "idea".
 * Set by the host (TUI/IDE) so the prompt can tailor advice. Defaults to "cli". */
  hostSurface: "cli" | "tui" | "vscode" | "idea" = "cli";
  /** The persistent shell shared across foreground bash calls. Lazily started. */
  persistentShell: PersistentShell | null = null;
  pluginWatcher: { close(): Promise<void> } | null = null;
  /**
   * Where intentional project deliverables land for this task. Starts as
   * `[cwd]`; extended from path tokens in prompts and mid-turn approval of
   * out-of-cwd writes. Distinct from sandbox writable roots.
   */
  deliveryRoots: string[] = [];
 /** Per-session registry of background sub-agents dispatched with
  * `run: "background"`. Owned here (not a module singleton) so parallel
  * sessions never see each other's jobs; interrupted on dispose. */
  backgroundSubagents = new BackgroundSubagentRegistry();
 /** The permission mode active before the user entered plan mode, so we can
 * restore it on approval. */
  prePlanMode: AgentMode | null = null;
 /** The slug of the plan file most recently written by plan_done, so
 * setPlanFileStatus can update it after the user approves. */
  lastPlanSlug: string | null = null;
  treeCostLedger?: import("@codepilot/subagent/subagentCostLedger.js").TreeCostLedger;
 /** Turn-scoped overrides. Set by
 * `setTurnOverrides` (e.g. from a custom `/name` command's frontmatter
 * `model` / `allowed-tools`). Applied to the NEXT `prompt` only and
 * cleared in the finally block — so the session model + permission
 * grants resume on the user's next message. */
  turnOverrideModel: string | null = null;
  turnOverrideAllowedTools: string[] | null = null;
 /** Saved rule list + effect so clearTurnOverrides can pop exactly what
 * setTurnOverrides pushed (rules are append-only on the engine). */
  turnOverrideRuleCount = 0;
 /** Resolved agent runtime name (default loop when undefined). */
  runtimeName: string | undefined;
  readonly agentFactory: AgentFactory;
  pluginTrust: import("@codepilot/plugins/types.js").PluginTrustGate | undefined;
  readonly pluginRuntimeOwners: Record<string, string> | undefined;
 /** Plugin-UI capability snapshot, keyed by plugin name: whether the plugin
  * declared the `ui` permission under the session's strict-permissions
  * posture at construction. Read live by the UI mediation gate — a reload
  * that re-evaluates manifests can replace the record. Absent entries deny
  * (fail-closed). */
  pluginUiAllowed: Record<string, boolean> | undefined;
 /** Lazily constructed plugin-UI mediation host — built on first use so
  * sessions without UI-capable plugins never pay for it. */
  pluginUiHost: import("@codepilot/plugins/uiHost.js").PluginUiHost | undefined;
 /** Plugin-installed context transform (via the runtime toolkit). Applied to
  * a copy of the provider view before each request, validated + fail-soft.
  * Undefined when no plugin set one. */
  pluginContextTransform: ((view: import("@codepilot/contracts/chatProvider.js").ProviderMessage[]) => import("@codepilot/contracts/chatProvider.js").ProviderMessage[]) | undefined;
 /** Additive event sink mirroring the JSONL log to an external data source,
  * wrapped in a bounded fail-soft queue. Registered by a plugin runtime (via
  * the toolkit) or passed directly by a host. Undefined → no mirror. JSONL
  * stays the source of truth; the sink never gates the canonical write. */
  eventSink: import("@codepilot/session-store/sink.js").BoundedSinkQueue | undefined;
 /** Extra skill/agent directories contributed by installed plugins. Merged
  * into discovery during `init()` so a plugin's skills/agents actually reach
  * the running session. Empty when no plugins contribute them. */
  readonly pluginSkillDirs: string[];
  readonly pluginAgentDirs: string[];
 /** The live runtime instance, lazily resolved at the first prompt. */
  runtime: AgentRuntime | null = null;

  permissionRuleScopes?: import("@codepilot/contracts/session.js").SessionOptions["permissionRuleScopes"];

  constructor(id: string, opts: SessionStateOwnerOptions) {
    this.id = id;
    this.cwd = opts.cwd;
    this.deliveryRoots = [normalizeRoot(opts.cwd)];
    this.forkedFrom = opts.forkedFrom;
    this.config = opts.config ?? {};
    if (this.config.modelReasoning) {
      setModelReasoningOverrides(this.config.modelReasoning);
    }
    const resolved =
      (opts.model && opts.model.length > 0 ? opts.model : undefined) ??
      this.config.model ??
      resolveDefaultModel(this.config as ResolvedCodepilotConfig)?.model;
    this.model = resolved ?? "";
    this.activeProviderId = findProviderIdForFlat(
      this.config as ResolvedCodepilotConfig,
    );
    this.systemPromptExtra = opts.systemPromptExtra;
    this.onPermissionRequest = opts.onPermissionRequest;
    this.onAskUser = opts.onAskUser;
    this.onGoalRequest = opts.onGoalRequest;
    this.onMcpServerRequest = opts.onMcpServerRequest;
    this.onMcpOpenAuthUrl = opts.onMcpOpenAuthUrl;
    this.diagnosticsProvider = opts.diagnosticsProvider;
    this.postWrite = createPostWrite({
      formatters: opts.config.formatter,
      ...(opts.config.lsp?.diagnostics === false
        ? {}
        : {
            diagnostics: async (path, cwd) =>
              (await this.lspManager?.diagnostics(cwd, path, lspDiagnosticsTimeoutMsImpl(this))) ?? null,
          }),
    });
    this.redactPatterns = compileRedactionPatterns(opts.config.redact?.patterns);
    this.providerOverride = opts.provider;
    this.toolResultReplay = opts.toolResultReplay;
    this.runtimeName = opts.runtime ?? opts.config?.runtime;
    this.agentFactory = opts.agentFactory ?? defaultAgentFactory;
    this.pluginRuntimeOwners = opts.pluginRuntimeOwners;
    this.pluginUiAllowed = opts.pluginUiAllowed;
    this.pluginSkillDirs = opts.pluginSkillDirs ?? [];
    // Construction and reload evaluate plugins against one consent source —
    // an embedder-supplied gate must not revert to the file store mid-session.
    this.pluginTrust = opts.pluginTrust;
    this.pluginAgentDirs = opts.pluginAgentDirs ?? [];
    this.readOnly = opts.readOnly === true;
    this.lockIdentity = opts.lockIdentity;
    this.deferMachinery = opts.deferMachinery === true;
    this.mode = opts.agentMode ?? opts.config.agentMode ?? "agent";
    this.autoAcceptModeSuggestions = opts.config.autoAcceptModeSuggestions === true;
    this.hostSurface = opts.hostSurface ?? "cli";
    this.permissionRuleScopes = opts.permissionRuleScopes;
  }

  inboxSeq = 0;
  private admissionSeq = 0;

  /** Per-session monotonic admission sequence. Assigned synchronously when an
   * input is first durably admitted, in whichever lane; because admission never
   * awaits beforehand, counter order is the user's submission order. Restored
   * sessions seed the counter above every restored seq (see session-lifecycle),
   * so a later input never collides with a pre-restart one. */
  nextAdmissionSeq(): number {
    this.admissionSeq += 1;
    return this.admissionSeq;
  }

  /** Raise the counter floor after restore so new admissions sort after input
   * admitted before the restart. */
  ensureAdmissionSeqFloor(seq: number): void {
    if (seq > this.admissionSeq) this.admissionSeq = seq;
  }

  /** Write pending steers/follow-ups atomically with fsync before returning.
   * This ordering is part of the input-durability contract. */
  persistInbox(): void {
    persistInboxImpl(this);
  }

  /** True once the user event consuming an inbox item is durable in this branch. */
  hasUserEventForInboxItem(id: string): boolean {
    return this.persisted.some(
      (e) => e.type === "message" && e.role === "user" && e.inboxItemId === id,
    );
  }

 /** Working directory (for agent/skill discovery). */
  getCwd(): string {
    return this.cwd;
  }

  subscribe(listener: (e: Event) => void): () => void {
 // Replay history first — the FULL transcript (see getHistory), not the
 // compacted model-facing set, so a UI that renders the replay keeps the
 // user's original messages after a compaction. Before any compaction the
 // two are identical, so this is a no-op for the common case.
    for (const e of visibleHistory(this.persisted)) {
      try {
        listener(e);
      } catch {
 /* ignore listener errors */
      }
    }
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Live event emission fan-out; metrics are counted here rather than in
   * subscription replay so reloading a transcript never double-counts usage. */
  notify(e: Event): void {
    // Metrics projection sees every live event exactly once — here at the
    // emission funnel, never through subscribe (which replays history and
    // would double-count a reloaded transcript).
    this.metricsProjection.event(e);
    if (e.type === "message" && e.role === "assistant") {
      for (const block of e.content) {
        if (block.type === "tool_use") {
          for (const raw of extractTouchedPaths(block.input)) {
            this.touchedPaths.add(relativizeTouchedPath(this.cwd, raw));
          }
        }
      }
    }
    for (const l of this.listeners) {
      try {
        l(e);
      } catch {
 /* swallow */
      }
    }
  }

}
