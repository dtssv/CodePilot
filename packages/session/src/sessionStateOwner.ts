import { type AgentFactory, defaultAgentFactory } from "@codepilot/agentloop/agent.js";
import { MediaLimitStore } from "@codepilot/agentloop/mediaLimit.js";
import { type AgentRuntime } from "@codepilot/agentloop/runtime.js";
import { type ResolvedCodepilotConfig } from "@codepilot/config/config.js";
import { callerRestrictions } from "@codepilot/config/sessionConfig.js";
import { CORE_VERSION } from "@codepilot/config/version.js";
import { visibleHistory } from "@codepilot/context/compaction.js";
import type { CodepilotConfig } from "@codepilot/contracts/config.js";
import type { Event, InterruptedRunInfo } from "@codepilot/contracts/events.js";
import type { AgentMode } from "@codepilot/contracts/modes.js";
import type { PermissionRequest, PermissionResolution } from "@codepilot/contracts/permissions.js";
import type { ForkOrigin, SessionOptions } from "@codepilot/contracts/session.js";
import { HookEngine } from "@codepilot/hooks/hooks.js";
import { DedupCache } from "@codepilot/kernel/doomLoop.js";
import { ToolRegistry } from "@codepilot/kernel/types.js";
import type { McpManager } from "@codepilot/mcp/mcp.js";
import type { McpServerRequestHandler } from "@codepilot/mcp/mcpTypes.js";
import { extractTouchedPaths } from "@codepilot/memory/pathRules.js";
import { type PermissionClassifier } from "@codepilot/permissions/permissionClassifier.js";
import { PermissionEngine } from "@codepilot/permissions/permissions.js";
import { normalizeRoot } from "@codepilot/platform/deliveryRoots.js";
import { setModelReasoningOverrides } from "@codepilot/providers/modelReasoning.js";
import { findProviderIdForFlat, resolveDefaultModel } from "@codepilot/providers/providerCatalog.js";
import { type ResolvedSandbox } from "@codepilot/sandbox/sandbox.js";
import { type SessionLease } from "@codepilot/session-store/sessionLock.js";
import { type CustomAgent } from "@codepilot/skills/customAgents.js";
import { type Skill } from "@codepilot/skills/skills.js";
import type { OutputStyle } from "@codepilot/system-prompt";
import { AuditLogger } from "@codepilot/telemetry/audit.js";
import { getMeter } from "@codepilot/telemetry/meter.js";
import { MetricsProjection } from "@codepilot/telemetry/metricsProjection.js";
import { type SkillToolHandle } from "@codepilot/tools/skill.js";
import { compileRedactionPatterns } from "@codepilot/trust/redact.js";
import { ArtifactStore } from "@codepilot/workspace/artifacts.js";
import { FileObservationStore } from "@codepilot/workspace/fsObservation.js";
import { LspManager } from "@codepilot/workspace/lsp.js";
import { createPostWrite, type PostWrite } from "@codepilot/workspace/postWrite.js";
import { CompactionState } from "./compactionState.js";
import { InboxState } from "./inboxState.js";
import { PluginState } from "./pluginState.js";
import { persistInboxImpl } from "./sessionInbox.js";
import { relativizeTouchedPath } from "./sessionPaths.js";
import { lspDiagnosticsTimeoutMs as lspDiagnosticsTimeoutMsImpl } from "./sessionRuntime.js";
import { BackgroundSubagentRegistry } from "./tools/index.js";
import { UndoState } from "./undoState.js";
import { UsageState } from "./usageState.js";

export type SessionStateOwnerOptions = Omit<SessionOptions, "cwd" | "config" | "model"> & {
  cwd: string;
  config: CodepilotConfig;
  model: string;
  agentFactory?: AgentFactory | undefined;
  toolResultReplay?: import("@codepilot/kernel/toolResultReplay.js").ToolResultReplay | undefined;
};

export class SessionStateOwner {
  readonly id: string;
  readonly cwd: string;
  readonly coreVersion = CORE_VERSION;
  /** Mutable runtime config — updated by setProvider / setEndpoint. */
  private _config!: CodepilotConfig;
  get config(): CodepilotConfig {
    return this._config;
  }
  setConfig(value: CodepilotConfig): void {
    this._config = value;
  }
  /** Active model. Mutable via setModel and turn-scoped overrides. */
  private _model!: string;
  get model(): string {
    return this._model;
  }
  setModel(value: string): void {
    this._model = value;
  }
  /** Active named provider preset id, when known. */
  private _activeProviderId: string | undefined;
  get activeProviderId(): string | undefined {
    return this._activeProviderId;
  }
  setActiveProviderId(value: string | undefined): void {
    this._activeProviderId = value;
  }
  readonly systemPromptExtra: string | undefined;
  readonly onPermissionRequest?: ((req: PermissionRequest) => Promise<PermissionResolution>) | undefined;
  readonly onAskUser?: SessionOptions["onAskUser"] | undefined;
  readonly onGoalRequest?: SessionOptions["onGoalRequest"] | undefined;
  readonly onMcpServerRequest?: SessionOptions["onMcpServerRequest"] | undefined;
  readonly onMcpOpenAuthUrl?: SessionOptions["onMcpOpenAuthUrl"] | undefined;
  readonly responseFormat?: SessionOptions["responseFormat"] | undefined;
  /** Persistent goalId assigned when the host accepted a `goal` action=start.
   * Cleared from relevance once the goal's persisted events become terminal;
   * the event-derived resolver in sessionPromptDeps prefers durable state. */
  private _activeGoalId: string | undefined;
  get activeGoalId(): string | undefined {
    return this._activeGoalId;
  }
  setActiveGoalId(value: string | undefined): void {
    this._activeGoalId = value;
  }
  /** Detaches this session's MCP reverse-request handler from the (possibly
   * shared) manager. Set once MCP starts; called on dispose so a shared manager
   * never routes a server reverse request to this disposed session. */
  private _mcpUnregisterRequestHandler: (() => void) | null = null;
  get mcpUnregisterRequestHandler(): (() => void) | null {
    return this._mcpUnregisterRequestHandler;
  }
  setMcpUnregisterRequestHandler(value: (() => void) | null): void {
    this._mcpUnregisterRequestHandler = value;
  }
  private _mcpUnregisterToolsChanged: (() => void) | null = null;
  get mcpUnregisterToolsChanged(): (() => void) | null {
    return this._mcpUnregisterToolsChanged;
  }
  setMcpUnregisterToolsChanged(value: (() => void) | null): void {
    this._mcpUnregisterToolsChanged = value;
  }
  /** Unregister fn for the opt-in inbound-notification handler (detached on
   * dispose, same rationale as the reverse-request cleanup). */
  private _mcpUnregisterNotification: (() => void) | null = null;
  get mcpUnregisterNotification(): (() => void) | null {
    return this._mcpUnregisterNotification;
  }
  setMcpUnregisterNotification(value: (() => void) | null): void {
    this._mcpUnregisterNotification = value;
  }
  /** This session's own MCP reverse-request handler, used to tag direct
   * `mgr.invoke` calls (the `mcp` meta-tool path) for per-call reverse-request
   * affinity on a shared manager. */
  private _mcpRequestHandler: McpServerRequestHandler | null = null;
  get mcpRequestHandler(): McpServerRequestHandler | null {
    return this._mcpRequestHandler;
  }
  setMcpRequestHandler(value: McpServerRequestHandler | null): void {
    this._mcpRequestHandler = value;
  }
  readonly diagnosticsProvider: SessionOptions["diagnosticsProvider"] | undefined;
  /** Deployment-configured extra redaction patterns, compiled once from
   * `config.redact.patterns`. Applied on top of the built-in secret floor. */
  readonly redactPatterns: readonly import("@codepilot/trust/redact.js").RedactionPattern[];
  /** Provider override (from Agent SDK / replay mode). When set, skips buildProvider. */
  readonly providerOverride: import("@codepilot/contracts/chatProvider.js").ChatProvider | undefined;
  readonly toolResultReplay?: import("@codepilot/kernel/toolResultReplay.js").ToolResultReplay | undefined;
  readonly undoState = new UndoState();
  /** Learned route/session media caps and payload byte budgets. */
  readonly mediaLimits = new MediaLimitStore();
  private _mediaRouteKey: string | undefined;
  get mediaRouteKey(): string | undefined {
    return this._mediaRouteKey;
  }
  setMediaRouteKey(value: string): void {
    this._mediaRouteKey = value;
  }
  mediaBounds(): import("@codepilot/contracts/provider.js").MediaBounds | undefined {
    return this._mediaRouteKey ? this.mediaLimits.bounds(this.id, this._mediaRouteKey) : undefined;
  }
  /** Unsubscribe functions for background-job completion listeners. */
  private _jobListeners: Array<() => void> = [];
  get jobListeners(): readonly (() => void)[] {
    return [...this._jobListeners];
  }
  addJobListener(listener: () => void): void {
    this._jobListeners.push(listener);
  }
  clearJobListeners(): void {
    this._jobListeners = [];
  }

  private _events: Event[] = [];
  get events(): readonly Event[] {
    return this._events;
  }
  setEvents(value: Event[]): void {
    this._events = value;
  }
  appendEvent(event: Event): void {
    this._events.push(event);
  }
  /** Append-only mirror of the session JSONL. `events` is the model view
   * (may start at the last compaction); this log keeps every turn. */
  private _persisted: Event[] = [];
  get persisted(): readonly Event[] {
    return this._persisted;
  }
  setPersisted(value: Event[]): void {
    this._persisted = value;
  }
  appendPersisted(event: Event): void {
    this._persisted.push(event);
  }
  removePersistedEvent(event: Event): void {
    const idx = this._persisted.lastIndexOf(event);
    if (idx >= 0) this._persisted.splice(idx, 1);
  }
  /** Every event in the file, including other branches. */
  private _allPersisted: Event[] = [];
  get allPersisted(): readonly Event[] {
    return this._allPersisted;
  }
  setAllPersisted(value: Event[]): void {
    this._allPersisted = value;
  }
  appendAllPersisted(event: Event): void {
    this._allPersisted.push(event);
  }
  /** Current branch leaf node id; new events become its children. */
  private _treeLeafNodeId: string | undefined;
  get treeLeafNodeId(): string | undefined {
    return this._treeLeafNodeId;
  }
  setTreeLeafNodeId(value: string | undefined): void {
    this._treeLeafNodeId = value;
  }
  private _nodeSeq = 0;
  get nodeSeq() {
    return this._nodeSeq;
  }
  setNodeSeq(value: typeof this._nodeSeq): void {
    this._nodeSeq = value;
  }
  /** Parent-chain tip for the next persisted event (`EventMeta.parentId`). */
  private _lastPersistedLinkId: string | undefined;
  get lastPersistedLinkId(): string | undefined {
    return this._lastPersistedLinkId;
  }
  setLastPersistedLinkId(value: string | undefined): void {
    this._lastPersistedLinkId = value;
  }
  /** Fork provenance persisted in the format header; the inherited parent
   * prefix is merged into `persisted` at load time. */
  private _forkedFrom?: ForkOrigin | undefined;
  get forkedFrom(): ForkOrigin | undefined {
    return this._forkedFrom;
  }
  setForkedFrom(value: ForkOrigin | undefined): void {
    this._forkedFrom = value;
  }
  /** Number of events inherited from fork ancestors in the merged log. */
  private _inheritedEventCount = 0;
  get inheritedEventCount() {
    return this._inheritedEventCount;
  }
  setInheritedEventCount(value: typeof this._inheritedEventCount): void {
    this._inheritedEventCount = value;
  }
  /** Cached `git rev-parse --abbrev-ref HEAD` for event metadata. */
  private _gitBranchCache: string | undefined;
  get gitBranchCache(): string | undefined {
    return this._gitBranchCache;
  }
  setGitBranchCache(value: string | undefined): void {
    this._gitBranchCache = value;
  }
  private _listeners = new Set<(e: Event) => void>();
  addListener(listener: (e: Event) => void): () => void {
    this._listeners.add(listener);
    return () => {
      this._listeners.delete(listener);
    };
  }
  clearListeners(): void {
    this._listeners.clear();
  }
  private readonly metricsProjection = new MetricsProjection(getMeter());
  /** Workspace-relative paths touched by tool calls this session — the
   * activation set for path-scoped rules (.codepilot/rules). */
  private readonly _touchedPaths = new Set<string>();
  get touchedPaths(): ReadonlySet<string> {
    return new Set(this._touchedPaths);
  }
  addTouchedPath(path: string): void {
    this._touchedPaths.add(path);
  }
  addTouchedPaths(paths: Iterable<string>): void {
    for (const path of paths) this._touchedPaths.add(path);
  }
  clearTouchedPaths(): void {
    this._touchedPaths.clear();
  }
  private _auditLogger: AuditLogger | null = null;
  get auditLogger(): AuditLogger | null {
    return this._auditLogger;
  }
  setAuditLogger(value: AuditLogger | null): void {
    this._auditLogger = value;
  }
  private _cancelController: AbortController | null = null;
  get cancelController(): AbortController | null {
    return this._cancelController;
  }
  setCancelController(value: AbortController | null): void {
    this._cancelController = value;
  }
  /** Set by the prompt runner when the latest execution attempt was user-cancelled. */
  private _lastTurnAborted = false;
  get lastTurnAborted() {
    return this._lastTurnAborted;
  }
  setLastTurnAborted(value: typeof this._lastTurnAborted): void {
    this._lastTurnAborted = value;
  }
  private _lastStopReason: import("@codepilot/kernel/stopReason.js").StopReason | undefined;
  get lastStopReason() {
    return this._lastStopReason;
  }
  setLastStopReason(value: import("@codepilot/kernel/stopReason.js").StopReason | undefined): void {
    this._lastStopReason = value;
  }
  /** Incremented when user cancellation starts so in-flight admission can detect it. */
  private _cancelEpoch = 0;
  get cancelEpoch() {
    return this._cancelEpoch;
  }
  setCancelEpoch(value: typeof this._cancelEpoch): void {
    this._cancelEpoch = value;
  }
  /** Set when fresh input arrives while cancellation cleanup is still finishing. */
  private _wakeAfterCancel = false;
  get wakeAfterCancel() {
    return this._wakeAfterCancel;
  }
  setWakeAfterCancel(value: typeof this._wakeAfterCancel): void {
    this._wakeAfterCancel = value;
  }
  /** Session-scoped idempotent-result cache. Persists across prompts so a
   * file read in one turn is replayed (not re-read) in the next. */
  readonly dedupCache = new DedupCache();
  /** Read-before-write + staleness guard store (session-scoped). */
  readonly fileObservations = new FileObservationStore();
  readonly inbox = new InboxState();
  readonly compactionState = new CompactionState();
  readonly usageState = new UsageState();
  private _toolRegistry!: ToolRegistry;
  get toolRegistry(): ToolRegistry {
    return this._toolRegistry!;
  }
  setToolRegistry(value: ToolRegistry): void {
    this._toolRegistry = value;
  }
  private _artifacts!: ArtifactStore;
  get artifacts(): ArtifactStore {
    return this._artifacts!;
  }
  setArtifacts(value: ArtifactStore): void {
    this._artifacts = value;
  }
  /** Cumulative chars attached via progressive recall this session (session byte gate). */
  private _recallSessionChars = 0;
  get recallSessionChars() {
    return this._recallSessionChars;
  }
  setRecallSessionChars(value: typeof this._recallSessionChars): void {
    this._recallSessionChars = value;
  }
  private _permissionEngine!: PermissionEngine;
  get permissionEngine(): PermissionEngine {
    return this._permissionEngine!;
  }
  setPermissionEngine(value: PermissionEngine): void {
    this._permissionEngine = value;
  }
  /** Lazily-built small-model classifier for `auto` permission mode. */
  private _permissionClassifier: PermissionClassifier | undefined;
  get permissionClassifier(): PermissionClassifier | undefined {
    return this._permissionClassifier;
  }
  setPermissionClassifier(value: PermissionClassifier | undefined): void {
    this._permissionClassifier = value;
  }
  /** In-flight permission prompts awaiting a host decision, keyed by requestId.
   * When one is resolved with always/always-project/always-user the new rule re-preflights
   * the others; any now-allowed waiter auto-resolves (pending-batch unlock). */
  private _pendingPermissionWaiters = new Map<
    string,
    {
      tool: import("@codepilot/contracts/toolDescriptor.js").ToolPermissionDescriptor;
      input: unknown;
      resolve: (r: PermissionResolution) => void;
    }
  >();
  get pendingPermissionWaiters(): ReadonlyMap<
    string,
    {
      tool: import("@codepilot/contracts/toolDescriptor.js").ToolPermissionDescriptor;
      input: unknown;
      resolve: (r: PermissionResolution) => void;
    }
  > {
    return new Map(this._pendingPermissionWaiters);
  }
  setPendingPermissionWaiter(
    id: string,
    waiter: {
      tool: import("@codepilot/contracts/toolDescriptor.js").ToolPermissionDescriptor;
      input: unknown;
      resolve: (r: PermissionResolution) => void;
    },
  ): void {
    this._pendingPermissionWaiters.set(id, waiter);
  }
  deletePendingPermissionWaiter(id: string): boolean {
    return this._pendingPermissionWaiters.delete(id);
  }
  private _pendingAlwaysBasis:
    | { toolName: string; input: unknown; escalation: boolean }
    | undefined;
  setPendingAlwaysBasis(
    basis: { toolName: string; input: unknown; escalation: boolean } | undefined,
  ): void {
    this._pendingAlwaysBasis = basis;
  }
  takePendingAlwaysBasis():
    | { toolName: string; input: unknown; escalation: boolean }
    | undefined {
    const basis = this._pendingAlwaysBasis;
    this._pendingAlwaysBasis = undefined;
    return basis;
  }
  private _sandboxResolution!: ResolvedSandbox;
  get sandboxResolution(): ResolvedSandbox {
    return this._sandboxResolution!;
  }
  setSandboxResolution(value: ResolvedSandbox): void {
    this._sandboxResolution = value;
  }
  private _escalationClassifier: import("@codepilot/permissions/permissionClassifier.js").PermissionClassifier | undefined;
  get escalationClassifier(): import("@codepilot/permissions/permissionClassifier.js").PermissionClassifier | undefined {
    return this._escalationClassifier;
  }
  setEscalationClassifier(value: import("@codepilot/permissions/permissionClassifier.js").PermissionClassifier | undefined): void {
    this._escalationClassifier = value;
  }
  /** Monotonic prompt/turn counter, stamped into each execution claim so a
   * resumer can order runs. Starts at the count of user messages already in the
   * loaded transcript so a resumed session does not restart at 1. */
  private _turnCounter = 0;
  get turnCounter() {
    return this._turnCounter;
  }
  setTurnCounter(value: typeof this._turnCounter): void {
    this._turnCounter = value;
  }
  private _hooks!: HookEngine;
  get hooks(): HookEngine {
    return this._hooks!;
  }
  setHooks(value: HookEngine): void {
    this._hooks = value;
  }
  private _mcp: McpManager | null = null;
  get mcp(): McpManager | null {
    return this._mcp;
  }
  setMcp(value: McpManager | null): void {
    this._mcp = value;
  }
  /** Background MCP bring-up; session resume must not await this (npx is slow). */
  private _mcpReady: Promise<McpManager | null> = Promise.resolve(null);
  get mcpReady(): Promise<McpManager | null> {
    return this._mcpReady;
  }
  setMcpReady(value: Promise<McpManager | null>): void {
    this._mcpReady = value;
  }
  private _deferMachinery = false;
  get deferMachinery() {
    return this._deferMachinery;
  }
  setDeferMachinery(value: typeof this._deferMachinery): void {
    this._deferMachinery = value;
  }
  private _machineryReady: Promise<void> = Promise.resolve();
  get machineryReady(): Promise<void> {
    return this._machineryReady;
  }
  setMachineryReady(value: Promise<void>): void {
    this._machineryReady = value;
  }
  private _systemPromptCache: {
    staticPrefix: string;
    dynamicSuffix: string;
    full: string;
    stableContext?: string | undefined;
    volatileSuffix?: string | undefined;
  } | null = null;
  get systemPromptCache(): {
    staticPrefix: string;
    dynamicSuffix: string;
    full: string;
    stableContext?: string | undefined;
    volatileSuffix?: string | undefined;
  } | null {
    return this._systemPromptCache;
  }
  setSystemPromptCache(
    value: {
      staticPrefix: string;
      dynamicSuffix: string;
      full: string;
      stableContext?: string | undefined;
      volatileSuffix?: string | undefined;
    } | null,
  ): void {
    this._systemPromptCache = value;
  }
  private _disposed = false;
  get disposed() {
    return this._disposed;
  }
  setDisposed(value: typeof this._disposed): void {
    this._disposed = value;
  }
  /**
   * Tool names already placed on the provider wire this session. In-memory
   * only (empty on new/resume). Growth is monotonic so mode/lazy flips never
   * shrink the tools prefix mid-session; execute-time mode deny still applies.
   */
  private _advertisedToolNames: Set<string> = new Set();
  get advertisedToolNames(): ReadonlySet<string> {
    return new Set(this._advertisedToolNames);
  }
  addAdvertisedToolNames(names: Iterable<string>): void {
    for (const name of names) this._advertisedToolNames.add(name);
  }
  replaceAdvertisedToolNames(names: Iterable<string>): void {
    this._advertisedToolNames = new Set(names);
  }
  clearAdvertisedToolNames(): void {
    this._advertisedToolNames.clear();
  }
  /** Deferred tools activated by discovery for direct-wire exposure. The set
   * is overlay state: static ToolDef exposure remains unchanged, while this
   * session admits the activated subset when later wires are built. */
  private _activatedToolNames: Set<string> = new Set();
  get activatedToolNames(): ReadonlySet<string> {
    return new Set(this._activatedToolNames);
  }
  activateToolName(name: string): boolean {
    if (this._activatedToolNames.has(name)) return false;
    this._activatedToolNames.add(name);
    return true;
  }
  deactivateToolName(name: string): void {
    this._activatedToolNames.delete(name);
  }
  replaceActivatedToolNames(names: Iterable<string>): void {
    this._activatedToolNames = new Set(names);
  }
  clearActivatedToolNames(): void {
    this._activatedToolNames.clear();
  }
  private _persistedToolSurface: Set<string> = new Set();
  get persistedToolSurface(): ReadonlySet<string> {
    return new Set(this._persistedToolSurface);
  }
  addPersistedToolSurface(names: Iterable<string>): void {
    for (const name of names) this._persistedToolSurface.add(name);
  }
  replacePersistedToolSurface(names: Iterable<string>): void {
    this._persistedToolSurface = new Set(names);
  }
  clearPersistedToolSurface(): void {
    this._persistedToolSurface.clear();
  }
  /** Current Collaboration mode (default "agent"). */
  private _mode: AgentMode = "agent";
  get mode(): AgentMode {
    return this._mode;
  }
  setMode(value: AgentMode): void {
    this._mode = value;
  }
  /** When true, suggest_mode switches are applied without re-asking the user
   * (set via config, or the "Always switch" choice in the confirmation). */
  private _autoAcceptModeSuggestions = false;
  get autoAcceptModeSuggestions() {
    return this._autoAcceptModeSuggestions;
  }
  setAutoAcceptModeSuggestions(value: typeof this._autoAcceptModeSuggestions): void {
    this._autoAcceptModeSuggestions = value;
  }
  /** Output style (default "concise"). Controls verbosity/teaching posture. */
  private _outputStyle: OutputStyle = "concise";
  get outputStyle(): OutputStyle {
    return this._outputStyle;
  }
  setOutputStyle(value: OutputStyle): void {
    this._outputStyle = value;
  }
  /** Auto-title, generated after the first prompt. */
  private _title: string | null = null;
  get title(): string | null {
    return this._title;
  }
  setTitle(value: string | null): void {
    this._title = value;
  }
  /** Latest provider rate-limit snapshot, when a recent response carried
   * rate-limit headers. Surfaced into the status-line payload. */
  /** Query-relevant memory notes selected for the current turn (progressive
   * recall). Set at the start of `prompt()` and written into the volatile
   * tail so the injection log hashes the block into its channel stream. */
  private _pendingRelevantMemories: string | null = null;
  get pendingRelevantMemories(): string | null {
    return this._pendingRelevantMemories;
  }
  setPendingRelevantMemories(value: string | null): void {
    this._pendingRelevantMemories = value;
  }
  /** Set when the session was loaded with a stale in-flight status (the prior
   * run was interrupted by a crash/restart). Drives a one-shot recovery
   * instruction in the system prompt so the next turn resumes from the
   * checkpoint instead of redoing work or drifting out of scope. Cleared
   * after the first prompt completes. */
  private _resumedFromInterrupt = false;
  get resumedFromInterrupt() {
    return this._resumedFromInterrupt;
  }
  setResumedFromInterrupt(value: typeof this._resumedFromInterrupt): void {
    this._resumedFromInterrupt = value;
  }
  /** Set during init() when loadFromDisk found a crash-interrupted run and the
   * reconcile sealed it to idle. Lets a host that attaches after init — and the
   * boot-time recovery sweep — retrieve the recovery outcome. */
  private _interruptedRecovery?: InterruptedRunInfo | undefined;
  get interruptedRecovery(): InterruptedRunInfo | undefined {
    return this._interruptedRecovery;
  }
  setInterruptedRecovery(value: InterruptedRunInfo | undefined): void {
    this._interruptedRecovery = value;
  }
  /** Count of torn-tail repairs this session performed on load (a crash left an
   * incomplete final JSONL line that was truncated back to the last complete
   * record). Surfaced for observability; normally 0. */
  private _tornTailRepairs = 0;
  get tornTailRepairs() {
    return this._tornTailRepairs;
  }
  setTornTailRepairs(value: typeof this._tornTailRepairs): void {
    this._tornTailRepairs = value;
  }
  /** True for a read-only open: the single-writer lease is not acquired and no
   * event is ever appended to the JSONL (prompt / persisted mode-model changes /
   * reconcile seal are all inert). */
  readonly readOnly: boolean;
  /** Held single-writer lease (null for a read-only open). Acquired at the top
   * of init() before any load/append, released in dispose(). A crashed owner's
   * lock is reclaimed by the next acquirer via a pid-liveness check. */
  private _writerLease: SessionLease | null = null;
  get writerLease(): SessionLease | null {
    return this._writerLease;
  }
  setWriterLease(value: SessionLease | null): void {
    this._writerLease = value;
  }
  /** Lock-file identity (daemon url/token) recorded in the lease so a second
   * opener can be redirected to attach to this owner as a subscriber. */
  readonly lockIdentity?: SessionOptions["lockIdentity"] | undefined;
  /** Guards against two overlapping background memory-pipeline runs. */
  private _memoryPipelineInFlight = false;
  get memoryPipelineInFlight() {
    return this._memoryPipelineInFlight;
  }
  setMemoryPipelineInFlight(value: typeof this._memoryPipelineInFlight): void {
    this._memoryPipelineInFlight = value;
  }
  /** Set when a background consolidation rewrote the progressive-memory index.
   * The next turn forces a system-prompt rebuild so the model sees the updated
   * memory instead of the stale index captured in `systemPromptCache`. */
  private _memoryIndexDirty = false;
  get memoryIndexDirty() {
    return this._memoryIndexDirty;
  }
  setMemoryIndexDirty(value: typeof this._memoryIndexDirty): void {
    this._memoryIndexDirty = value;
  }
  /** Cached project "compact instructions" (a `## Compact Instructions` section
   * in CODEPILOT.md / AGENTS.md / CLAUDE.md). Loaded lazily before compaction and
   * invalidated whenever memory changes (same trigger as `memoryIndexDirty`).
   * `undefined` means "not loaded yet"; a loaded-but-absent value is `null`. */
  /** Custom sub-agents discovered from .codepilot/agents/ + ~/.codepilot/agents/. */
  private _customAgents: Map<string, CustomAgent> = new Map();
  get customAgents(): ReadonlyMap<string, CustomAgent> {
    return new Map(this._customAgents);
  }
  setCustomAgents(value: ReadonlyMap<string, CustomAgent>): void {
    this._customAgents = new Map(value);
  }
  /** Skills discovered for this session (advertised in the prompt + loadable
   * via the `skill` tool). Populated in init(); re-discovered is cheap. */
  private _discoveredSkills: Skill[] = [];
  get discoveredSkills(): readonly Skill[] {
    return [...this._discoveredSkills];
  }
  setDiscoveredSkills(value: readonly Skill[]): void {
    this._discoveredSkills = [...value];
  }
  /** Handle on the registered `skill` tool so init() can inject the store. */
  private _skillToolHandle: SkillToolHandle | null = null;
  get skillToolHandle(): SkillToolHandle | null {
    return this._skillToolHandle;
  }
  setSkillToolHandle(value: SkillToolHandle | null): void {
    this._skillToolHandle = value;
  }
  /** Language-server manager backing the `lsp_navigate` tool. Lazily spawns
   * servers per language; stopped on dispose. */
  private _lspManager: LspManager | null = null;
  get lspManager(): LspManager | null {
    return this._lspManager;
  }
  setLspManager(value: LspManager | null): void {
    this._lspManager = value;
  }
  /** Controlled-browser manager for this session. Created lazily with the
   * tool registration when browser.enabled; disposed with the session so no
   * browser process outlives its owning session. */
  private _browserManager: import("@codepilot/browser/manager.js").BrowserSessionManager | null = null;
  get browserManager(): import("@codepilot/browser/manager.js").BrowserSessionManager | null {
    return this._browserManager;
  }
  setBrowserManager(value: import("@codepilot/browser/manager.js").BrowserSessionManager | null): void {
    this._browserManager = value;
  }
  readonly postWrite: PostWrite;
  /** Loopback egress proxy backing a "proxy" network policy. Started in
   * init() when configured; stopped on dispose. */
  private _netProxy: import("@codepilot/workspace/netProxy.js").RunningNetProxy | null = null;
  get netProxy(): import("@codepilot/workspace/netProxy.js").RunningNetProxy | null {
    return this._netProxy;
  }
  setNetProxy(value: import("@codepilot/workspace/netProxy.js").RunningNetProxy | null): void {
    this._netProxy = value;
  }
  private _mitmCa: import("@codepilot/workspace/mitmCa.js").MitmCa | null = null;
  get mitmCa(): import("@codepilot/workspace/mitmCa.js").MitmCa | null {
    return this._mitmCa;
  }
  setMitmCa(value: import("@codepilot/workspace/mitmCa.js").MitmCa | null): void {
    this._mitmCa = value;
  }
  /** The host surface this session is running in: "cli" | "tui" | "vscode" | "idea".
   * Set by the host (TUI/IDE) so the prompt can tailor advice. Defaults to "cli". */
  private _hostSurface: "cli" | "tui" | "vscode" | "idea" = "cli";
  get hostSurface(): "cli" | "tui" | "vscode" | "idea" {
    return this._hostSurface;
  }
  setHostSurface(value: "cli" | "tui" | "vscode" | "idea"): void {
    this._hostSurface = value;
  }
  /**
   * Where intentional project deliverables land for this task. Starts as
   * `[cwd]`; extended from path tokens in prompts and mid-turn approval of
   * out-of-cwd writes. Distinct from sandbox writable roots.
   */
  private _deliveryRoots: string[] = [];
  get deliveryRoots(): readonly string[] {
    return [...this._deliveryRoots];
  }
  setDeliveryRoots(value: readonly string[]): void {
    this._deliveryRoots = [...value];
  }
  /** Per-session registry of background sub-agents dispatched with
   * `run: "background"`. Owned here (not a module singleton) so parallel
   * sessions never see each other's jobs; interrupted on dispose. */
  private _backgroundSubagents = new BackgroundSubagentRegistry();
  get backgroundSubagents(): BackgroundSubagentRegistry {
    return this._backgroundSubagents;
  }
  /** The permission mode active before the user entered plan mode, so we can
   * restore it on approval. */
  private _prePlanMode: AgentMode | null = null;
  get prePlanMode(): AgentMode | null {
    return this._prePlanMode;
  }
  setPrePlanMode(value: AgentMode | null): void {
    this._prePlanMode = value;
  }
  /** The slug of the plan file most recently written by plan_done, so
   * setPlanFileStatus can update it after the user approves. */
  private _lastPlanSlug: string | null = null;
  get lastPlanSlug(): string | null {
    return this._lastPlanSlug;
  }
  setLastPlanSlug(value: string | null): void {
    this._lastPlanSlug = value;
  }
  private _treeCostLedger?: import("@codepilot/subagent/subagentCostLedger.js").TreeCostLedger | undefined;
  get treeCostLedger(): import("@codepilot/subagent/subagentCostLedger.js").TreeCostLedger | undefined {
    return this._treeCostLedger;
  }
  setTreeCostLedger(value: import("@codepilot/subagent/subagentCostLedger.js").TreeCostLedger | undefined): void {
    this._treeCostLedger = value;
  }
  private _subagentAdmission?: import("@codepilot/subagent/subagentAdmission.js").SubagentAdmission | undefined;
  get subagentAdmission(): import("@codepilot/subagent/subagentAdmission.js").SubagentAdmission | undefined {
    return this._subagentAdmission;
  }
  setSubagentAdmission(value: import("@codepilot/subagent/subagentAdmission.js").SubagentAdmission | undefined): void {
    this._subagentAdmission = value;
  }
  /** Turn-scoped overrides. Set by
   * `setTurnOverrides` (e.g. from a custom `/name` command's frontmatter
   * `model` / `allowed-tools`). Applied to the NEXT `prompt` only and
   * cleared in the finally block — so the session model + permission
   * grants resume on the user's next message. */
  private _turnOverrideModel: string | null = null;
  get turnOverrideModel(): string | null {
    return this._turnOverrideModel;
  }
  setTurnOverrideModel(value: string | null): void {
    this._turnOverrideModel = value;
  }
  private _turnOverrideAllowedTools: string[] | null = null;
  get turnOverrideAllowedTools(): readonly string[] | null {
    return this._turnOverrideAllowedTools ? [...this._turnOverrideAllowedTools] : null;
  }
  setTurnOverrideAllowedTools(value: readonly string[] | null): void {
    this._turnOverrideAllowedTools = value ? [...value] : null;
  }
  /** Saved rule list + effect so clearTurnOverrides can pop exactly what
   * setTurnOverrides pushed (rules are append-only on the engine). */
  private _turnOverrideRuleCount = 0;
  get turnOverrideRuleCount() {
    return this._turnOverrideRuleCount;
  }
  setTurnOverrideRuleCount(value: typeof this._turnOverrideRuleCount): void {
    this._turnOverrideRuleCount = value;
  }
  /** Resolved agent runtime name (default loop when undefined). */
  private _runtimeName: string | undefined;
  get runtimeName(): string | undefined {
    return this._runtimeName;
  }
  setRuntimeName(value: string | undefined): void {
    this._runtimeName = value;
  }
  readonly agentFactory: AgentFactory;
  readonly pluginState: PluginState;
  private readonly _pluginRuntimeOwners: Record<string, string> | undefined;
  get pluginRuntimeOwners(): Readonly<Record<string, string>> | undefined {
    return this._pluginRuntimeOwners ? { ...this._pluginRuntimeOwners } : undefined;
  }
  /** Additive event sink mirroring the JSONL log to an external data source,
   * wrapped in a bounded fail-soft queue. Registered by a plugin runtime (via
   * the toolkit) or passed directly by a host. Undefined → no mirror. JSONL
   * stays the source of truth; the sink never gates the canonical write. */
  private _eventSink: import("@codepilot/session-store/sink.js").BoundedSinkQueue | undefined;
  get eventSink(): import("@codepilot/session-store/sink.js").BoundedSinkQueue | undefined {
    return this._eventSink;
  }
  setEventSink(value: import("@codepilot/session-store/sink.js").BoundedSinkQueue | undefined): void {
    this._eventSink = value;
  }
  /** Extra skill/agent directories contributed by installed plugins. Merged
   * into discovery during `init()` so a plugin's skills/agents actually reach
   * the running session. Empty when no plugins contribute them. */
  private _pluginSkillDirs: string[];
  private _pluginAgentDirs: string[];
  get pluginSkillDirs(): readonly string[] {
    return [...this._pluginSkillDirs];
  }
  setPluginSkillDirs(value: readonly string[]): void {
    this._pluginSkillDirs = [...value];
  }
  get pluginAgentDirs(): readonly string[] {
    return [...this._pluginAgentDirs];
  }
  setPluginAgentDirs(value: readonly string[]): void {
    this._pluginAgentDirs = [...value];
  }
  /** The live runtime instance, lazily resolved at the first prompt. */
  private _runtime: AgentRuntime | null = null;
  get runtime(): AgentRuntime | null {
    return this._runtime;
  }
  setRuntime(value: AgentRuntime | null): void {
    this._runtime = value;
  }

  private _permissionRuleScopes?: import("@codepilot/contracts/session.js").SessionOptions["permissionRuleScopes"] | undefined;
  get permissionRuleScopes(): import("@codepilot/contracts/session.js").SessionOptions["permissionRuleScopes"] | undefined {
    return this._permissionRuleScopes;
  }
  /** The config files as last read. */
  private _fileConfig!: CodepilotConfig;
  get fileConfig(): CodepilotConfig {
    return this._fileConfig;
  }
  setFileConfig(value: CodepilotConfig): void {
    this._fileConfig = value;
  }
  private readonly _callerRestrictions: { ask: string[]; deny: string[] };
  get callerRestrictions(): { readonly ask: readonly string[]; readonly deny: readonly string[] } {
    return { ask: [...this._callerRestrictions.ask], deny: [...this._callerRestrictions.deny] };
  }

  constructor(id: string, opts: SessionStateOwnerOptions) {
    this.id = id;
    this.cwd = opts.cwd;
    this._deliveryRoots = [normalizeRoot(opts.cwd)];
    this.setForkedFrom(opts.forkedFrom);
    this.setConfig(opts.config ?? {});
    if (this.config.modelReasoning) {
      setModelReasoningOverrides(this.config.modelReasoning);
    }
    const resolved =
      (opts.model && opts.model.length > 0 ? opts.model : undefined) ?? this.config.model ?? resolveDefaultModel(this.config as ResolvedCodepilotConfig)?.model;
    this.setModel(resolved ?? "");
    this.setActiveProviderId(findProviderIdForFlat(this.config as ResolvedCodepilotConfig));
    this.systemPromptExtra = opts.systemPromptExtra;
    this.onPermissionRequest = opts.onPermissionRequest;
    this.onAskUser = opts.onAskUser;
    this.onGoalRequest = opts.onGoalRequest;
    this.onMcpServerRequest = opts.onMcpServerRequest;
    this.onMcpOpenAuthUrl = opts.onMcpOpenAuthUrl;
    this.responseFormat = opts.responseFormat;
    this.diagnosticsProvider = opts.diagnosticsProvider;
    this.postWrite = createPostWrite({
      formatters: opts.config.formatter,
      ...(opts.config.lsp?.diagnostics === false
        ? {}
        : {
            diagnostics: async (path, cwd) => (await this.lspManager?.diagnostics(cwd, path, lspDiagnosticsTimeoutMsImpl(this))) ?? null,
          }),
    });
    this.redactPatterns = compileRedactionPatterns(opts.config.redact?.patterns);
    this.providerOverride = opts.provider;
    this.toolResultReplay = opts.toolResultReplay;
    this.setRuntimeName(opts.runtime ?? opts.config?.runtime);
    this.agentFactory = opts.agentFactory ?? defaultAgentFactory;
    this._pluginRuntimeOwners = opts.pluginRuntimeOwners;
    this._pluginSkillDirs = opts.pluginSkillDirs ?? [];
    // Construction and reload evaluate plugins against one consent source —
    // an embedder-supplied gate must not revert to the file store mid-session.
    this.pluginState = new PluginState({
      trust: opts.pluginTrust,
      uiAllowed: opts.pluginUiAllowed,
    });
    this._pluginAgentDirs = opts.pluginAgentDirs ?? [];
    this.readOnly = opts.readOnly === true;
    this.lockIdentity = opts.lockIdentity;
    this.setDeferMachinery(opts.deferMachinery === true);
    this.setMode(opts.agentMode ?? opts.config.agentMode ?? "agent");
    this.setAutoAcceptModeSuggestions(opts.config.autoAcceptModeSuggestions === true);
    this.setHostSurface(opts.hostSurface ?? "cli");
    this._permissionRuleScopes = opts.permissionRuleScopes;
    this.setFileConfig(opts.fileConfig ?? opts.config);
    this._callerRestrictions = callerRestrictions(this._fileConfig, opts.config);
  }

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
    return this.persisted.some((e) => e.type === "message" && e.role === "user" && e.inboxItemId === id);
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
    return this.addListener(listener);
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
            this._touchedPaths.add(relativizeTouchedPath(this.cwd, raw));
          }
        }
      }
    }
    for (const l of this._listeners) {
      try {
        l(e);
      } catch {
        /* swallow */
      }
    }
  }
}
