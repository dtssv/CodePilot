// Session: thin facade over JSONL SoT, prompt turn, lifecycle, and event bus.
// Persists events as JSONL under ~/.codepilot/sessions/<id>.jsonl.
// Capability binders (owned by their folders; Session only composes them):
//   mcp/sessionBind, plugins/sessionBind, sandbox/sessionBind,
//   permissions/sessionBind, compaction/sessionBind, providers/sessionProviders.
// Session-local modules: session-lifecycle, session-persist, session-prompt,
// session-steer, session-history, session-builtins, session-runtime,
// session-config, session-fork, session-helpers, session-telemetry, session-utils.

import { resolve } from "node:path";
import { CORE_VERSION } from "../buildinfo/version.js";
import { type AgentDeps, type AgentFactory, defaultAgentFactory } from "@codepilot/agentloop/agent.js";

import { DedupCache } from "@codepilot/agentkernel/doomLoop.js";
import { type AgentRuntime } from "@codepilot/agentloop/runtime.js";
import { analyzeBudgetUsage } from "@codepilot/context/budgetStats.js";
import { type AdoptedUsageHost, recordAdoptedUsage, summarizeSessionUsage, type SessionUsageSummary } from "./usageAccounting.js";
import { analyzeCacheWaste, type CacheTurn, type CacheWasteReport } from "@codepilot/context/cacheStats.js";
import { cacheTtlMs } from "@codepilot/context/cacheWarmer.js";
import { type CacheFriendlySummaryPrefix, type CompactionResult, compact, visibleHistory } from "@codepilot/context/compaction.js";

import { type CompactHost, clearWorkingContext as clearWorkingContextImpl, pinMessage as pinMessageImpl, pinnedMessageIds as pinnedMessageIdsImpl, sessionCompact, sessionMaybeCompact as sessionMaybeCompactImpl, sessionMaybePruneToolResults as sessionMaybePruneToolResultsImpl, } from "./compactionBind.js";
import { contextReport as contextReportImpl, effectiveContextTokens as effectiveContextTokensImpl, preciseContextCount as preciseContextCountImpl, } from "./compactionMeasure.js";
import { type ResolvedCodepilotConfig, } from "../config/config.js";
import { formatClockNow } from "@codepilot/environment/env.js";
import { setModelReasoningOverrides } from "../config/modelReasoning.js";
import { findProviderIdForFlat, resolveDefaultModel, } from "../config/providerCatalog.js";
import type { ReasoningEffort } from "../config/reasoningEffort.js";
import { HookEngine } from "@codepilot/hooks/hooks.js";
import type { McpManager } from "../mcp/mcp.js";
import type { McpServerRequestHandler } from "@codepilot/mcp/mcp-types.js";
import { normalizeRoot } from "@codepilot/paths/deliveryRoots.js";
import { projectStatePath } from "@codepilot/paths/projectState.js";
import { type PermissionClassifier } from "@codepilot/permissions/permissionClassifier.js";
import { PermissionEngine } from "@codepilot/permissions/permissions.js";
import { compileRedactionPatterns } from "@codepilot/trust/redact.js";
import { addSavedPermissionRule as addSavedPermissionRuleImpl, getPermissionMode as getPermissionModeImpl, getPermissionRules as getPermissionRulesImpl, getSessionRuleSnapshot as getSessionRuleSnapshotImpl, isIgnoringPersistedAllows as isIgnoringPersistedAllowsImpl, listSavedPermissionRules as listSavedPermissionRulesImpl, removeSavedPermissionRule as removeSavedPermissionRuleImpl, setPermissionMode as setPermissionModeImpl, setPreset as setPresetImpl, type UnlockHost, unlockPendingPermissionsImpl, type PermissionHost } from "@codepilot/permissions/sessionBind.js";
import { type PluginHost, registerPluginEventSink as registerPluginEventSinkImpl, setPluginContextTransform as setPluginContextTransformImpl, } from "../plugins/sessionBind.js";
import { PersistentShell } from "@codepilot/sandbox/persistentShell.js";
import { type ResolvedSandbox } from "@codepilot/sandbox/sandbox.js";
import { addDeliveryRoot as addDeliveryRootImpl, getDeliveryRoots as getDeliveryRootsImpl, getSandbox as getSandboxImpl, getSandboxStatus as getSandboxStatusImpl, type SandboxHost, type SandboxStatus, setSandboxMode as setSandboxModeImpl, } from "@codepilot/sandbox/sessionBind.js";
import { ensureSessionFormatHeader, sessionPersistEvent as sessionPersistEventImpl, } from "@codepilot/session-store/append.js";
import type { BoundedSinkQueue } from "@codepilot/session-store/sink.js";
import { type BranchTree, buildBranchTree } from "@codepilot/session-store/treePath.js";
import { type CustomAgent } from "@codepilot/skills/customAgents.js";
import { type Skill } from "@codepilot/skills/skills.js";
import { type BackgroundSubagentJob, mergeLiveBackgroundSubagentJobs, projectBackgroundSubagentJobs, } from "@codepilot/subagent/backgroundJobs.js";
import { createSubagentRunner } from "../subagent/subagent.js";
import type { OutputStyle } from "@codepilot/system-prompt/index.js";
import { AuditLogger } from "@codepilot/telemetry/audit.js";
import { ArtifactStore } from "@codepilot/workspace/artifacts.js";
import { type BackgroundSubagentMeta, BackgroundSubagentRegistry } from "../tools/index.js";
import { type SkillToolHandle } from "@codepilot/tools/skill.js";
import { type ToolDef, ToolRegistry } from "@codepilot/toolkernel/types.js";
import { emitUntrustedNotice, projectTrustState, setProjectTrustImpl, type TrustHost } from "@codepilot/trust/sessionBind.js";
import type { ImageAttachment, PromptFile, SavedUpload } from "@codepilot/contracts/blocks.js";
import type { CodepilotConfig } from "@codepilot/contracts/config.js";
import type { Event, FollowUpItem, InterruptedRunInfo, SystemNoticeEvent } from "@codepilot/contracts/events.js";
import type { AgentMode, PermissionMode, PermissionPresetName } from "@codepilot/contracts/modes.js";
import type { PermissionRequest, PermissionResolution } from "@codepilot/contracts/permissions.js";
import type { ForkOrigin, SessionOptions, SessionSummary } from "@codepilot/contracts/session.js";
import { FileObservationStore } from "@codepilot/workspace/fsObservation.js";
import { LspManager } from "@codepilot/workspace/lsp.js";
import { createPostWrite, type PostWrite } from "@codepilot/workspace/postWrite.js";
import { WorkspaceTracker } from "@codepilot/workspace/workspaceTracker.js";
import { type BranchNavHost, branchFromImpl } from "./branchSummary.js";
import { type CheckpointHook } from "./checkpoints.js";
import { buildToolInvocationLedger } from "./invocationLedger.js";
import { type AssemblyHost, constructSessionTooling as constructSessionToolingImpl, getPermissionClassifier as getPermissionClassifierImpl,
  getEscalationClassifier as getEscalationClassifierImpl, getRuntime as getRuntimeImpl, rebuildUndoStacks as rebuildUndoStacksImpl, wireSessionHooks as wireSessionHooksImpl, wireSessionPermissions as wireSessionPermissionsImpl, } from "./session-assembly.js";
import { buildCacheFriendlySummaryPrefix as buildCacheFriendlySummaryPrefixImpl, type CompactionEconomyHost, cancelCacheWarm as cancelCacheWarmImpl, cancelPrecompact as cancelPrecompactImpl, compactionKeepRecentTokens as compactionKeepRecentTokensImpl, ensureContextUnderWindow as ensureContextUnderWindowImpl, historyFingerprint as historyFingerprintImpl, loadCompactInstructions as loadCompactInstructionsImpl, maybeCheckpoint as maybeCheckpointImpl, precomputeCompaction as precomputeCompactionImpl, recallRelevantMemories as recallRelevantMemoriesImpl, recordCompactionFailure as recordCompactionFailureImpl, refreshTitle as refreshTitleImpl, restoreDroppedFiles as restoreDroppedFilesImpl, runCompaction as runCompactionImpl, runMemoryPipeline as runMemoryPipelineImpl, scheduleCacheWarm as scheduleCacheWarmImpl, tripAutoCompactBreaker as tripAutoCompactBreakerImpl, } from "./session-compaction.js";
import { type ConfigHost, clearTurnOverrides as clearTurnOverridesImpl, filterToolRegistry as filterToolRegistryImpl, getAgentMode as getAgentModeImpl, getConfig as getConfigImpl, getHostSurface as getHostSurfaceImpl, getModel as getModelImpl, getOutputStyle as getOutputStyleImpl, getProviderId as getProviderIdImpl, getReasoningEffort as getReasoningEffortImpl, getSystemPrompt as getSystemPromptImpl, getToolNames as getToolNamesImpl, getTurnOverrides as getTurnOverridesImpl, mergeProviders as mergeProvidersImpl, setAgentMode as setAgentModeImpl, setEndpoint as setEndpointImpl, setHostSurface as setHostSurfaceImpl, setModel as setModelImpl, setOutputStyle as setOutputStyleImpl, setProvider as setProviderImpl, setReasoningEffort as setReasoningEffortImpl, setTurnOverrides as setTurnOverridesImpl } from "./session-config.js";
import { type ForkHost, type ForkSeedHost, forkSession as forkSessionImpl, getRichSessionSummary as getRichSessionSummaryImpl, getSessionSummary as getSessionSummaryImpl,seedForkChildImpl } from "./session-fork.js";
import { editContext as editContextImpl, type HistoryHost, type LabelHost, rewindConversation as rewindConversationImpl, rewindTargets as rewindTargetsImpl, sessionListSnapshots, sessionRedo, sessionRewind, sessionSetLabelImpl, sessionSnapshot, sessionUndo, type UndoEntry } from "./session-history.js";
import { type InboxHost, persistInboxImpl } from "./session-inbox.js";
import { type CancelHost, type LifecycleHost, type ReloadHost, sessionCancelImpl, sessionDispose as sessionDisposeImpl, sessionInit as sessionInitImpl, sessionReloadImpl, sessionWaitUntilIdleImpl,  } from "./session-lifecycle.js";
import { sessionPrompt as sessionPromptImpl } from "./session-prompt.js";
import { sessionCanResumeInterrupted as sessionCanResumeInterruptedImpl, sessionCanResumeLastTurn as sessionCanResumeLastTurnImpl, sessionResumeInterrupted as sessionResumeInterruptedImpl, sessionResumeLastTurn as sessionResumeLastTurnImpl, } from "./session-prompt-resume.js";
import type { PromptAdmission, PromptDelivery, PromptHost } from "./session-prompt-types.js";
import { type ClockHost, refreshRuntimeClockImpl, sessionRebuildSystemPrompt as sessionRebuildSystemPromptImpl } from "./session-prompt-rebuild.js";
import { type PersistHost, sessionLoadFromDisk as sessionLoadFromDiskImpl, sessionReloadFromDisk as sessionReloadFromDiskImpl, } from "./session-rehydrate.js";
import { deliverBackgroundCompletion as deliverBackgroundCompletionImpl, diagnosticsProviderChain as diagnosticsProviderChainImpl, livePersistentShellHandle as livePersistentShellHandleImpl, lspDiagnosticsTimeoutMs as lspDiagnosticsTimeoutMsImpl, onPermissionRequestWithBatch as onPermissionRequestWithBatchImpl, type RuntimeHost, startPersistentShell as startPersistentShellImpl, wireHookResolvers as wireHookResolversImpl, } from "./session-runtime.js";
import { expandWritablePathWithPersist, grantSandboxForMentionedRootsWithPersist } from "./session-helpers.js";
import { clearFollowUps as clearFollowUpsImpl, drainFollowUps as drainFollowUpsImpl, enqueueFollowUp as enqueueFollowUpImpl, listFollowUps as listFollowUpsImpl, removeFollowUp as removeFollowUpImpl, type SteerHost, type SteeringItem, sendFollowUpNow as sendFollowUpNowImpl, steer as steerMessage, steerSystem as steerSystemImpl, updateFollowUp as updateFollowUpImpl, } from "./session-steer.js";
import { buildProvider, persistSessionCwd, type RichSessionSummary, SESSIONS_DIR } from "./session-utils.js";
import { type SessionLease } from "./sessionLock.js";
import { sessionSetTitleImpl, type TitleHost } from "./sessionTitle.js";
import { emitSystemNoticeImpl, pendingSystemNotices, type NoticeHost, queueSystemCompletionWake as queueSystemCompletionWakeImpl } from "./systemNotices.js";
import { sessionRunUserBash, type UserBashSessionHost } from "./userBash.js";

export type { SandboxStatus } from "@codepilot/sandbox/sessionBind.js";
import type { SessionPublic, SessionCompactionDomain, SessionFollowUpsDomain, SessionHistoryDomain, SessionIntrospectionDomain, SessionLifecycleDomain, SessionMetaDomain, SessionModelDomain, SessionModesDomain, SessionPermissionsDomain, SessionSandboxDomain, SessionSubagentsDomain, SessionTurnsDomain } from "./sessionDomains.js";

export class Session implements SessionPublic {
  readonly id: string;
  readonly cwd: string;
  readonly coreVersion = CORE_VERSION;
 /** Domain-shaped context/compaction face. The flat methods remain during the
  * contract migration; new consumers should depend on this narrower boundary. */
  readonly compaction: SessionCompactionDomain = {
    compact: (focus) => sessionCompact(this, focus),
    clearWorkingContext: (reason) => clearWorkingContextImpl(this, reason),
    pinMessage: (messageId, pinned) => pinMessageImpl(this, messageId, pinned),
    pinnedMessageIds: () => pinnedMessageIdsImpl(this),
    contextReport: async () => contextReportImpl(this),
    preciseContextCount: () => preciseContextCountImpl(this),
  };
 /** Domain-shaped model/provider face. */
  readonly models: SessionModelDomain = {
    getModel: () => getModelImpl(this),
    setModel: (model, providerId) => setModelImpl(this, model, providerId),
    getProviderId: () => getProviderIdImpl(this),
    setProvider: (providerId, model) => setProviderImpl(this, providerId, model),
    setEndpoint: (opts) => setEndpointImpl(this, opts),
    mergeProviders: (providers) => mergeProvidersImpl(this, providers),
    getReasoningEffort: () => getReasoningEffortImpl(this),
    setReasoningEffort: async (effort) => { setReasoningEffortImpl(this, effort); },
  };
 /** Domain-shaped collaboration-mode face. */
  readonly modes: SessionModesDomain = {
    getAgentMode: () => getAgentModeImpl(this),
    setAgentMode: (mode) => setAgentModeImpl(this, mode),
    getOutputStyle: () => getOutputStyleImpl(this),
    setOutputStyle: (style) => setOutputStyleImpl(this, style),
  };

 /** Session metadata: config view, turn overrides, title/trust/label. */
  readonly meta: SessionMetaDomain = {
    getConfig: () => getConfigImpl(this),
    setTurnOverrides: (o) => setTurnOverridesImpl(this, o),
    clearTurnOverrides: () => clearTurnOverridesImpl(this),
    getTurnOverrides: () => getTurnOverridesImpl(this),
    getTitle: () => this.title,
    setTitle: (t) => sessionSetTitleImpl(this, t),
    getProjectTrust: () => projectTrustState(this),
    setProjectTrust: (t) => setProjectTrustImpl(this, t),
    setLabel: (n, l) => sessionSetLabelImpl(this, n, l),
  };
 /** Conversation history: events, branching, undo/redo/rewind, snapshots. */
  readonly history: SessionHistoryDomain = {
    getEvents: () => this.events.slice(),
    getHistory: () => visibleHistory(this.persisted),
    getBranchTree: async () => buildBranchTree(this.allPersisted.length > 0 ? this.allPersisted : this.persisted),
    branchFrom: (n) => branchFromImpl(this, n),
    fork: (a, o) => forkSessionImpl(this, a, o),
    getLeafNodeId: () => this.treeLeafNodeId,
    undo: () => sessionUndo(this),
    undoDepth: () => this.undoStack.length,
    redo: () => sessionRedo(this),
    redoDepth: () => this.redoStack.length,
    rewind: (i) => sessionRewind(this, i),
    rewindConversation: (m, o) => rewindConversationImpl(this, m, o),
    rewindTargets: async () => rewindTargetsImpl(this),
    listSnapshots: () => sessionListSnapshots(this),
    snapshot: (l) => sessionSnapshot(this, l),
    editContext: (t, r, o) => editContextImpl(this, t, r, o),
    getSummary: () => getSessionSummaryImpl(this),
    getRichSummary: () => getRichSessionSummaryImpl(this),
  };
 /** Follow-up queue management. */
  readonly followups: SessionFollowUpsDomain = {
    listFollowUps: () => listFollowUpsImpl(this),
    enqueueFollowUp: (o) => enqueueFollowUpImpl(this, o),
    updateFollowUp: async (i, t) => updateFollowUpImpl(this, i, t),
    removeFollowUp: async (i) => removeFollowUpImpl(this, i),
    clearFollowUps: () => clearFollowUpsImpl(this),
    sendFollowUpNow: (i) => sendFollowUpNowImpl(this, i),
  };
 /** Background subagent management. */
  readonly subagents: SessionSubagentsDomain = {
    listBackgroundSubagents: async () => mergeLiveBackgroundSubagentJobs(
      projectBackgroundSubagentJobs(visibleHistory(this.persisted)),
      this.backgroundSubagents.list(),
    ),
    interruptBackgroundSubagent: async (s) => this.backgroundSubagents.interrupt(s),
    waitBackgroundSubagent: (s) => this.waitBackgroundSubagent(s),
  };
 /** Introspection and diagnostics. */
  readonly introspection: SessionIntrospectionDomain = {
    getUsage: () => this.getUsage(),
    getCacheWaste: () => analyzeCacheWaste(
      this.cacheTurns,
      cacheTtlMs(this.model, this.config.promptCache?.ttl) ?? undefined,
    ),
    getBudgetReport: () => analyzeBudgetUsage(this.persisted),
    getToolInvocationLedger: () => buildToolInvocationLedger(this.persisted.length > 0 ? this.persisted : this.events),
    getMcpManager: () => this.mcp,
    getHookEngine: () => this.hooks,
    getRuntime: () => getRuntimeImpl(this),
    getRuntimeName: () => this.runtimeName ?? "default",
    getSystemPrompt: () => getSystemPromptImpl(this),
    getToolNames: () => getToolNamesImpl(this),
    filterToolRegistry: (a) => filterToolRegistryImpl(this, a),
    getStatusLineConfig: () => this.config.statusLine,
    getRateLimitSnapshot: () => this.rateLimitSnapshot,
    getTornTailRepairs: () => this.tornTailRepairs,
    getHostSurface: () => getHostSurfaceImpl(this),
    setHostSurface: (s) => setHostSurfaceImpl(this, s),
    emitGoalProgress: (i) => this.emitGoalProgress(i),
  };
 /** Process lifecycle. */
  readonly lifecycle: SessionLifecycleDomain = {
    init: () => sessionInitImpl(this),
    dispose: () => sessionDisposeImpl(this),
    cancel: () => sessionCancelImpl(this),
    isCancelling: () => this.cancelController?.signal.aborted === true,
    waitUntilIdle: () => sessionWaitUntilIdleImpl(this),
    resumeInterrupted: () => sessionResumeInterruptedImpl(
      this,
    ),
    canResumeInterrupted: () => sessionCanResumeInterruptedImpl(
      this,
    ),
    getInterruptedRecovery: () => this.interruptedRecovery,
    resumeLastTurn: () => sessionResumeLastTurnImpl(this),
    canResumeLastTurn: () => sessionCanResumeLastTurnImpl(this),
    reload: () => sessionReloadImpl(this),
    reloadFromDisk: () => sessionReloadFromDiskImpl(this),
  };
 /** Turn execution. */
  readonly turns: SessionTurnsDomain = {
    prompt: (t, i, f, o) => sessionPromptImpl(this, t, i, f, o),
    steer: (t, o) => steerMessage(this, t, undefined, undefined, o),
    isBusy: () => this.cancelController !== null,
    runUserBash: (c, o) => sessionRunUserBash(this, c, o),
    queueSystemCompletionWake: () => queueSystemCompletionWakeImpl(this),
  };

 /** Permission policy: modes, rules, presets. */
  readonly permissions: SessionPermissionsDomain = {
    getPermissionMode: () => getPermissionModeImpl(this),
    setPermissionMode: (m) => setPermissionModeImpl(this, m),
    getPermissionRules: () => getPermissionRulesImpl(this),
    isIgnoringPersistedAllows: () => isIgnoringPersistedAllowsImpl(this),
    listSavedPermissionRules: (sc) => listSavedPermissionRulesImpl(this, sc),
    addSavedPermissionRule: (r, e, sc) => addSavedPermissionRuleImpl(this, r, e, sc),
    removeSavedPermissionRule: (r, e, sc) => removeSavedPermissionRuleImpl(this, r, e, sc),
    setPreset: (n) => setPresetImpl(this, n),
  };
 /** Sandbox policy: mode, status, writable roots. */
  readonly sandbox: SessionSandboxDomain = {
    getSandbox: () => getSandboxImpl(this),
    setSandboxMode: (m) => setSandboxModeImpl(this, m),
    getSandboxStatus: () => getSandboxStatusImpl(this),
    addDeliveryRoot: (d) => addDeliveryRootImpl(this, d),
    getDeliveryRoots: () => getDeliveryRootsImpl(this),
    expandWritablePath: (d, o) => expandWritablePathWithPersist(this, d, o),
  };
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
 /** Cached `git rev-parse --abbrev-ref HEAD` for event metadata. */
  gitBranchCache: string | undefined;
  listeners = new Set<(e: Event) => void>();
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
  * When one is resolved with always/always-project the new rule re-preflights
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
 /** True when sandbox mode is active but no OS backend is available and
 * fallback is "deny". Bash commands will be refused; surfaced as a
 * system-prompt note and via getSandboxStatus. */
  _sandboxUnavailable = false;
  hooks!: HookEngine;
  mcp: McpManager | null = null;
 /** Background MCP bring-up; session resume must not await this (npx is slow). */
  mcpReady: Promise<McpManager | null> = Promise.resolve(null);
  systemPromptCache: { staticPrefix: string; dynamicSuffix: string; full: string; stableContext?: string; volatileSuffix?: string } | null = null;
  disposed = false;
  /**
   * Tool names already placed on the provider wire this session. In-memory
   * only (empty on new/resume). Growth is monotonic so mode/lazy flips never
   * shrink the tools prefix mid-session; execute-time mode deny still applies.
   */
  advertisedToolNames: Set<string> = new Set();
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
 /** Aggregate request timing across this session (persisted via `request`
 * events; this is the in-memory rollup for getStats/summaries). */
  private requestStats = { count: 0, totalMs: 0, lastMs: 0, lastTtftMs: 0, slowestMs: 0 };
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

  constructor(
    id: string,
    opts: Required<Pick<SessionOptions, "cwd" | "config" | "model">> & SessionOptions & {
      /** Kernel-internal agent factory for the built-in runtime. Not part of the
       * public session contract — composition hosts only. */
      agentFactory?: AgentFactory;
      /** Strict tool-result playback fixture — kernel wiring, not public contract.
       * Hosts derive it with `deriveToolResultReplayFixture` and pass through composition. */
      toolResultReplay?: import("@codepilot/agentkernel/toolResultReplay.js").ToolResultReplay;
    }
  ) {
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
    this.pluginSkillDirs = opts.pluginSkillDirs ?? [];
    // Construction and reload evaluate plugins against one consent source —
    // an embedder-supplied gate must not revert to the file store mid-session.
    this.pluginTrust = opts.pluginTrust;
    this.pluginAgentDirs = opts.pluginAgentDirs ?? [];
    this.readOnly = opts.readOnly === true;
    this.lockIdentity = opts.lockIdentity;
    this.mode = opts.agentMode ?? opts.config.agentMode ?? "agent";
    this.autoAcceptModeSuggestions = opts.config.autoAcceptModeSuggestions === true;
    this.hostSurface = opts.hostSurface ?? "cli";
    constructSessionToolingImpl(this);
    wireSessionPermissionsImpl(this);
    wireSessionHooksImpl(this);
    emitUntrustedNotice(this);
  }

  /** Load from disk and configure registries. */


  /**
   * Continue after crash-recovery sealed a stale running claim. No new user
   * bubble. Prefer this over re-sending the last user message.
   */


 // ---- Context visualization (/context) ----

  effectiveContextTokens(fallback: number): number {
    return effectiveContextTokensImpl(this, fallback);
  }

 // ---- Snapshot rewind ----

 /**
 * Snapshot the current on-disk state of every file the agent has touched
 * this session. Returns a snapshot id that can be passed to `rewind`.
 * Call this at a "known-good" boundary (e.g. after tests pass) so the
 * user can later undo a broken sequence of edits.
 */


 /** Rewind every touched file to its state at snapshot `id`. */

 /** List available snapshots (oldest first). */







 /** Returns the auto-generated (or user-supplied) session title. */

 /** Override the session title (and persist it for `listSessions`). */

 /** True while a `prompt()` is in flight (including waiting on permission /
  * questions). Used by the protocol layer to keep background runs alive when
  * the last UI client disconnects (e.g. browser refresh) instead of cancelling. */


  /**
   * Resolve once idle (no `prompt()` in flight AND no queued follow-ups).
   * The goal loop waits on this so rounds run one at a time — without it a
   * loop over a busy session spins at memory speed piling up round prompts.
   */


  /** Durable + live view of background sub-agent jobs for task centers. */


  /** Interrupt a live background sub-agent owned by this process. */


  /** Wait for a live job; terminal historical jobs resolve immediately. */
  private async waitBackgroundSubagent(sessionId: string): Promise<BackgroundSubagentJob | undefined> {
    const existing = (await this.subagents.listBackgroundSubagents()).find((job) => job.sessionId === sessionId);
    if (existing && existing.status !== "running") return existing;
    const meta = await this.backgroundSubagents.wait(sessionId);
    if (!meta) return undefined;
    return (await this.subagents.listBackgroundSubagents()).find((job) => job.sessionId === sessionId);
  }

  systemCompletionWakePending = false;

  /** Start an engine-only continuation as soon as the session reaches idle.
   * The completion fact itself is a durable system_notice; this wake only
   * makes its delivery prompt, matching the background-result contract. */

  /** Returns a short summary of this session for list/search use. */


  /** Returns an enriched summary including mode/model/messageCount. The
  * base SessionSummary is kept tight for back-compat; callers that want
  * the rich fields use this method. */


 /**
 * Resolve the agent runtime for this session. The
 * instance is created lazily on first use and cached. Default name
 * (undefined or "default") yields the built-in loop that wraps
 * `runAgent`. A plugin-registered runtime is instantiated through its
 * `RuntimeFactory` with `cwd`; an unknown name throws.
 */


  /**
   * Install a plugin-provided context transform. The ABI type
   * `PluginContextTransform` is the structural twin of a transform over
   * `ProviderMessage[]`, so this stores it directly; `agent.ts` applies it on
   * a copy of the view, validates the result, and falls back to the
   * untransformed view on any problem (fail-soft). Setting it again replaces
   * the previous transform.
   */
  setPluginContextTransform(
    transform: (view: import("@codepilot/contracts/chatProvider.js").ProviderMessage[]) => import("@codepilot/contracts/chatProvider.js").ProviderMessage[],
  ): void {
    setPluginContextTransformImpl(this, transform);
  }

  registerPluginEventSink(
    sink: import("@codepilot/session-store/sink.js").SessionEventSink,
  ): void {
    registerPluginEventSinkImpl(this, sink);
  }

 /** The configured runtime name (for `/runtime`-style introspection). */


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


  async drainFollowUps(): Promise<void> {
    return drainFollowUpsImpl(this);
  }

  steerSystem(text: string): void {
    steerSystemImpl(this, text);
  }

  _noticePersistWarned = false;

  emitSystemNotice(input: Omit<SystemNoticeEvent, "type">): void {
    emitSystemNoticeImpl(this, input);
    if (input.kind.endsWith("_completion")) this.turns.queueSystemCompletionWake();
  }

 /** The long-lived shell for foreground bash, started inside the sandbox.
 * Null when the policy can't be enforced: bash then runs each command
 * one-shot, where the sandbox fallback (deny / warn) applies. */
  startPersistentShell(): PersistentShell | null {
    return startPersistentShellImpl(this);
  }

  private lspDiagnosticsTimeoutMs(): number {
    return lspDiagnosticsTimeoutMsImpl(this);
  }

  diagnosticsProviderChain(): AgentDeps["diagnosticsProvider"] {
    return diagnosticsProviderChainImpl(this);
  }

  livePersistentShellHandle(): AgentDeps["persistentShell"] {
    return livePersistentShellHandleImpl(this);
  }




  async grantSandboxForMentionedRoots(dirs: string[]): Promise<void> {
    return grantSandboxForMentionedRootsWithPersist(this, dirs);
  }






 /** Recovery outcome if a crash-interrupted run was sealed to idle when this
  * session loaded (else undefined). The host can surface it ("the previous run
  * was interrupted — you can continue") after attaching, since the matching
  * `interrupted_run` event fires during init before any host subscribes. */


 /** How many torn-tail repairs this session performed on load (a crash-left
  * incomplete final JSONL line truncated to the last complete record). Normally
  * 0; non-zero indicates a prior crash during an append. */


  /**
   * Apply a named permission preset: one switch setting BOTH permission mode
   * and sandbox mode by composing {@link setPermissionMode} +
   * {@link setSandboxMode}, so a preset never drifts from real enforcement.
   * The host persists the choice if it should survive the session.
   */


  getSessionRuleSnapshot(): ReturnType<typeof getSessionRuleSnapshotImpl> {
    return getSessionRuleSnapshotImpl(this);
  }





 /**
 * Aggregated token usage for this session plus delegated-execution rows.
 * Derived from durable usage events so resumed history, abandoned branch
 * spend, mixed child models, and sub-agent rollups share one authority.
 */
  private getUsage(): SessionUsageSummary {
    const summary = summarizeSessionUsage(
      this.allPersisted.length > 0 ? this.allPersisted : this.persisted,
      this.model,
    );
    const tree = this.treeCostLedger;
    return tree
      ? { ...summary, treeBudget: { budgetUsd: tree.budgetUsd, usd: tree.usd, exceeded: tree.exceeded } }
      : summary;
  }

 /**
  * Attribute re-billed (un-cached) input tokens to a cause — idle-TTL expiry,
  * model switch, or an expected re-bill at a compaction boundary — and quantify
  * the dollar waste. Pure view over the per-turn usage this session recorded;
  * drives cost visibility in `/session`. Fail-soft: unknown model price yields
  * a zero-cost (but still token-counted) miss.
  */


 /** Output-budget attribution: which tools spilled how much to artifacts.
  * Pure projection over the persisted offload records, so the report covers
  * the whole session history — including offloads from before a resume. */


 /** The MCP manager (null when no servers are configured). For `/mcp`. */


 /** The hook engine. For `/hooks`. */


 /** Working directory (for agent/skill discovery). */
  getCwd(): string {
    return this.cwd;
  }

 /** Status-line configuration (declarative preset or custom script). */


 /** Latest provider rate-limit snapshot, or undefined when none captured. Fed
  * into the status-line payload so a preset/script can show remaining budget. */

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


  /** Canonical tool invocation ledger for this live session. Derived from the
   * append-only event stream on demand; safe to discard and rebuild. */


  /** In-file branch graph over the append-only log. Legacy linear sessions
   * appear as a single chain. */


  /** Move the leaf to an existing node. The next persisted event becomes its
   * child; existing entries are untouched (append-only). */


  /** Bookmark a tree node (undefined clears). Model-invisible navigation metadata. */

 /** The full append-only transcript for DISPLAY — unlike {@link getEvents}
  * (the shortened, model-facing set). The two intentionally diverge once a
  * compaction runs: the model sees summary + tail; the UI keeps everything. */


 /** Returns a short summary of this session for list/search use. */

 /** Returns an enriched summary including mode/model/messageCount. The
 * base SessionSummary is kept tight for back-compat; callers that want
 * the rich fields use this method. */


  /** Write the format header (with fork provenance) before any event exists. */
  async ensureFormatHeader(): Promise<void> {
    await ensureSessionFormatHeader(this);
  }

  async seedForkChild(child: Session): Promise<void> {
    return seedForkChildImpl(this, child as unknown as ForkSeedHost);
  }


 // -- internals ----------------------------------------------------------

  notify(e: Event): void {
    for (const l of this.listeners) {
      try {
        l(e);
      } catch {
 /* swallow */
      }
    }
  }

  /**
   * Surface a `goal_progress` event to subscribers (UIs) without persisting it.
   * The authoritative per-round record lives in the goal checkpoint file; this
   * is purely a live notification so a host driving `driveGoalRounds` can show
   * round/status progress. Informational only — never part of model context.
   */
  private emitGoalProgress(info: {
    round: number;
    status: "running" | "completed" | "blocked" | "round_limit";
    maxRounds?: number;
    reason?: string;
    blockedReason?: string;
  }): void {
    this.notify({
      type: "goal_progress",
      round: info.round,
      status: info.status,
      ...(info.maxRounds !== undefined ? { maxRounds: info.maxRounds } : {}),
      ...(info.reason !== undefined ? { reason: info.reason } : {}),
      ...(info.blockedReason !== undefined ? { blockedReason: info.blockedReason } : {}),
    });
  }

  /**
   * Deliver a background sub-agent's one-time completion summary to the parent.
   * Rides the same out-of-band system-steer channel as other background-job
   * notices (bash jobs, MCP notifications): it lands in the current turn when
   * busy, or is picked up at the start of the next turn when idle. This is a
   * single notice, not a chat channel — to iterate with the sub-agent the model
   * re-dispatches with `continue_session_id`.
   */
  deliverBackgroundCompletion(meta: BackgroundSubagentMeta): void {
    deliverBackgroundCompletionImpl(this, meta);
  }

  onPermissionRequestWithBatch(
    req: PermissionRequest,
  ): Promise<PermissionResolution> {
    return onPermissionRequestWithBatchImpl(this, req);
  }

  /**
   * Re-preflight every still-pending permission waiter against the current
   * engine rules; auto-resolve those that now evaluate to allow. Called after a
   * session rule is added (an always grant or a CRUD hot-load). The waiter that
   * triggered the grant has already been removed, so this only unlocks the rest.
   */
  unlockPendingPermissions(): void {
    unlockPendingPermissionsImpl(this);
  }

  /**
   * Build (once) the small-model classifier used by the `auto` permission
   * mode. Reuses the same small-model wiring as the Stop verifier's prompt
   * resolver; any failure in the underlying call maps to `uncertain`, so the
   * engine falls back to an interactive prompt rather than silently allowing.
   */
  getPermissionClassifier(): PermissionClassifier {
    return getPermissionClassifierImpl(this);
  }

  getEscalationClassifier(): PermissionClassifier {
    return getEscalationClassifierImpl(this);
  }

  /**
   * Wire prompt/agent/MCP resolvers so Stop (and other) hooks can use
   * non-command handlers. Safe to call once builtins are registered.
   */
  private wireHookResolvers(
    subagentRunner: ReturnType<typeof createSubagentRunner> | undefined,
  ): void {
    wireHookResolversImpl(this, subagentRunner);
  }

  /**
   * Rebuild the undo/redo stacks from persisted `undo_boundary` events so
   * `/undo` works after a reload. Replays each action in order (push appends an
   * undo entry and clears redo; undo moves the top undo entry to redo; redo moves
   * it back). An entry whose snapshot directories no longer exist on disk is
   * dropped — its file state can't be restored, so offering it would fail.
   */
  rebuildUndoStacks(): void {
    rebuildUndoStacksImpl(this);
  }

  async loadFromDisk(): Promise<void> {
    return sessionLoadFromDiskImpl(this);
  }

  /** Drop the in-memory transcript and reload it from the JSONL. */


  async persistEvent(e: Event): Promise<void> {
    return sessionPersistEventImpl(this, e);
  }

  /**
   * Stamp `<runtime>now:</runtime>` to the current second. Called at the start
   * of each user `prompt()` so restart/log correlation has a fresh wall clock,
   * without rebuilding the whole prompt (and without changing mid-tool-loop).
   */
  refreshRuntimeClock(now: string = formatClockNow()): void {
    refreshRuntimeClockImpl(this, now);
  }

  async rebuildSystemPrompt(opts?: { scope?: "full" | "volatile" }): Promise<void> {
    return sessionRebuildSystemPromptImpl(this, opts);
  }

  /**
   * Query-time progressive recall: select the memory topic files most relevant
   * to `query` and return a `<relevant_memories>` block (truncated, capped) for
   * the volatile per-turn context, or null. Gated on auto-memory being on and
   * `memory.autoRecall` (default true). Skips topic files already read this
   * session (visible in the transcript). Fail-soft — never throws, never blocks.
   */
  async recallRelevantMemories(query: string): Promise<string | null> {
    return recallRelevantMemoriesImpl(this, query);
  }

  /**
   * If the last provider input (or a usage event on a resumed transcript)
   * already nears the configured window, force compaction before sending.
   */
  async ensureContextUnderWindow(): Promise<void> {
    return ensureContextUnderWindowImpl(this);
  }

  /** Cheap content fingerprint of the live transcript. Pre-compaction results
   * are keyed by this so a cached summary is only reused when the exact
   * history it summarised is still current — a changed fingerprint discards
   * the cache and falls back to synchronous compaction. */
  historyFingerprint(): string {
    return historyFingerprintImpl(this);
  }

  /** Run `compact()` for the given trigger, reusing a valid turn-boundary
   * pre-computation when its fingerprint still matches the current history.
   * This is what turns the otherwise-blocking small-model summary into a
   * free, already-done step on the turn that crosses the hard trigger. */
  private buildCacheFriendlySummaryPrefix(): CacheFriendlySummaryPrefix | undefined {
    return buildCacheFriendlySummaryPrefixImpl(this);
  }

  /** Verbatim tail kept by summary compaction: 15% of the model window,
   * never below 8k, so the active exchange survives the cut. The trigger
   * passed to `compact` is already a fraction of the window, so derive this
   * from the window. */
  private compactionKeepRecentTokens(): number {
    return compactionKeepRecentTokensImpl(this);
  }

  async runCompaction(
    trigger: number,
    force: boolean,
    extraInstructions?: string,
    hasFocus?: boolean,
  ): Promise<CompactionResult> {
    return runCompactionImpl(this, trigger, force, extraInstructions, hasFocus);
  }

  /** Load the project's `## Compact Instructions` section (CODEPILOT.md /
   * AGENTS.md / CLAUDE.md), session-cached and invalidated on memory change.
   * Returns undefined when absent. */
  async loadCompactInstructions(): Promise<string | undefined> {
    return loadCompactInstructionsImpl(this);
  }

  /** Turn-boundary pre-compaction (best practice: compact at the natural pause
   * between turns, not mid-turn). After a turn ends with tokens over a soft
   * threshold — below the hard trigger, so `maybeCompact` did NOT fire — this
   * compacts in the background while the user reads the answer, and caches the
   * result keyed by the current history fingerprint. The next turn's
   * `maybeCompact` then reuses it for free instead of blocking on the small
   * model. Safe by construction: the turn has ended, so the history is frozen
   * when we compute the summary, and the fingerprint guard rejects it if the
   * next user message has already changed the transcript. */
  async precomputeCompaction(): Promise<void> {
    return precomputeCompactionImpl(this);
  }

 /** Background memory pipeline — see session-memory for the gate/fail-soft design. */
  async runMemoryPipeline(): Promise<void> {
    return runMemoryPipelineImpl(this);
  }

 /** Cancel any pending prompt-cache warm (next real turn supersedes it, or
  * the session is disposed). */
  cancelCacheWarm(): void {
    cancelCacheWarmImpl(this);
  }

  cancelPrecompact(): void {
    cancelPrecompactImpl(this);
  }

 /** Cost-gated cache warm scheduling — decision logic lives in session-compaction. */
  scheduleCacheWarm(candidate: {
    prefixTokens: number;
    replay: (signal: AbortSignal) => Promise<void>;
  }): void {
    scheduleCacheWarmImpl(this, candidate);
  }

  async maybePruneToolResults(): Promise<boolean> {
    return sessionMaybePruneToolResultsImpl(this);
  }

  async maybeCompact(opts: { force?: boolean; focus?: string } = {}): Promise<void> {
    return sessionMaybeCompactImpl(this, opts);
  }

  /** List (paths only) the last N files the dropped turns touched. Bodies are
   * not re-embedded — the model re-reads the history archive on demand.
   * `compactRestoreFiles: 0` disables the list. */
  async restoreDroppedFiles(
    dropped: Event[],
    retained: Event[],
    _window: number,
  ): Promise<string> {
    return restoreDroppedFilesImpl(this, dropped, retained, _window);
  }

  /** Record a failed auto/manual compaction and trip the breaker at the limit.
   * A failure is a throw, a no-change result, or (evaluated by the caller) a
   * success that left the transcript still over budget. */
  recordCompactionFailure(trigger: number, reason: string, force: boolean): void {
    recordCompactionFailureImpl(this, trigger, reason, force);
  }

  /** Disable auto-compaction for the rest of the session and surface why. A
   * manual `/compact` can still run and re-enable auto if it gets back under
   * budget. */
  tripAutoCompactBreaker(
    reason: string,
    detail: { streak: number; before: number; after: number },
  ): void {
    tripAutoCompactBreakerImpl(this, reason, detail);
  }

  async maybeCheckpoint(): Promise<void> {
    return maybeCheckpointImpl(this);
  }

 /** Produce a short title for the session. Tries the small model first,
 * then falls back to a deterministic prefix of the first user text. */
  async refreshTitle(firstUserText: string): Promise<void> {
    return refreshTitleImpl(this, firstUserText);
  }

}

export type {
  RichSessionSummary,
  SessionExportFormat,
  SessionState,
} from "./session-utils.js";
// ---------------------------------------------------------------------------
// Re-exports for `import { ... } from "./session.js"` callers. New code
// should import from "./session-utils.js" (or the barrel) directly.
// ---------------------------------------------------------------------------
export {
  createSession,
  deleteSession,
  exportSession,
  getSessionsDir,
  listSessions,
  loadSessionState,
  persistSessionCwd,
  readSessionSearchCorpus,
  renameSession,
  resetSessionIndex,
  SESSIONS_DIR,
  searchSessions,
  setSessionArchived,
  setSessionPinned,
} from "./session-utils.js";
