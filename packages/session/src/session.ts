import { type AgentDeps } from "@codepilot/agentloop/agent.js";
import { type CompactionResult } from "@codepilot/context/compaction.js";
import { type SessionUsageSummary, summarizeSessionUsageWithTreeBudget } from "@codepilot/context/usageAccounting.js";
import type { CompactionDiagnosticTrigger, Event, SystemNoticeEvent } from "@codepilot/contracts/events.js";
import type { PermissionRequest, PermissionResolution } from "@codepilot/contracts/permissions.js";
import { type PermissionClassifier } from "@codepilot/permissions/permissionClassifier.js";
import {
  getPermissionProfile as getPermissionProfileImpl,
  getSessionRuleSnapshot as getSessionRuleSnapshotImpl,
  unlockPendingPermissionsImpl,
} from "@codepilot/permissions/sessionBind.js";
import { formatClockNow } from "@codepilot/platform/env.js";
import {
  registerPluginEventSink as registerPluginEventSinkImpl,
  setPluginContextTransform as setPluginContextTransformImpl,
} from "@codepilot/plugins/sessionBind.js";
import { ensureSessionFormatHeader, sessionPersistEvent as sessionPersistEventImpl } from "@codepilot/session-store/append.js";
import { emitUntrustedNotice } from "@codepilot/trust/sessionBind.js";
import { collectCompactionActiveWork } from "./compaction/host.js";
import { sessionMaybeCompact as sessionMaybeCompactImpl } from "./compactionBind.js";
import { effectiveContextTokens as effectiveContextTokensImpl } from "./compactionMeasure.js";
import {
  constructSessionTooling as constructSessionToolingImpl,
  getEscalationClassifier as getEscalationClassifierImpl,
  getPermissionClassifier as getPermissionClassifierImpl,
  rebuildUndoStacks as rebuildUndoStacksImpl,
  wireSessionHooks as wireSessionHooksImpl,
  wireSessionPermissions as wireSessionPermissionsImpl,
} from "./sessionAssembly.js";
import { activateBrowserTools as activateBrowserToolsImpl } from "./sessionBuiltins.js";
import {
  cancelCacheWarm as cancelCacheWarmImpl,
  cancelPrecompact as cancelPrecompactImpl,
  ensureContextUnderWindow as ensureContextUnderWindowImpl,
  historyFingerprint as historyFingerprintImpl,
  loadCompactInstructions as loadCompactInstructionsImpl,
  precomputeCompaction as precomputeCompactionImpl,
  recallRelevantMemories as recallRelevantMemoriesImpl,
  recordCompactionFailure as recordCompactionFailureImpl,
  refreshTitle as refreshTitleImpl,
  restoreDroppedFiles as restoreDroppedFilesImpl,
  runCompaction as runCompactionImpl,
  runMemoryPipeline as runMemoryPipelineImpl,
  scheduleCacheWarm as scheduleCacheWarmImpl,
  tripAutoCompactBreaker as tripAutoCompactBreakerImpl,
} from "./sessionCompaction.js";
import { type ForkSeedHost, seedForkChildImpl } from "./sessionFork.js";
import { grantSandboxForMentionedRootsWithPersist } from "./sessionHelpers.js";
import { refreshRuntimeClockImpl, sessionRebuildSystemPrompt as sessionRebuildSystemPromptImpl } from "./sessionPromptRebuild.js";
import { sessionLoadFromDisk as sessionLoadFromDiskImpl } from "./sessionRehydrate.js";
import {
  deliverBackgroundCompletion as deliverBackgroundCompletionImpl,
  diagnosticsProviderChain as diagnosticsProviderChainImpl,
  onPermissionRequestWithBatch as onPermissionRequestWithBatchImpl,
  wireHookResolvers as wireHookResolversImpl,
} from "./sessionRuntime.js";
import { drainFollowUps as drainFollowUpsImpl, steerSystem as steerSystemImpl } from "./sessionSteer.js";
import type { createSubagentRunner } from "./subagent/subagent.js";
import { emitSystemNoticeImpl } from "./systemNotices.js";
import { type BackgroundSubagentMeta } from "./tools/index.js";

export type { SandboxStatus } from "@codepilot/sandbox/sessionBind.js";

import { createSessionDomainFacades } from "./sessionDomainFacades.js";
import type {
  SessionCompactionDomain,
  SessionFollowUpsDomain,
  SessionHistoryDomain,
  SessionIntrospectionDomain,
  SessionLifecycleDomain,
  SessionMetaDomain,
  SessionModelDomain,
  SessionModesDomain,
  SessionPermissionsDomain,
  SessionPublic,
  SessionSandboxDomain,
  SessionSubagentsDomain,
  SessionTurnsDomain,
} from "./sessionDomains.js";
import { SessionStateOwner, type SessionStateOwnerOptions } from "./sessionStateOwner.js";

export class Session extends SessionStateOwner implements SessionPublic {
  readonly compaction: SessionCompactionDomain;
  readonly models: SessionModelDomain;
  readonly modes: SessionModesDomain;
  readonly meta: SessionMetaDomain;
  readonly history: SessionHistoryDomain;
  readonly followups: SessionFollowUpsDomain;
  readonly subagents: SessionSubagentsDomain;
  readonly introspection: SessionIntrospectionDomain;
  readonly lifecycle: SessionLifecycleDomain;
  readonly turns: SessionTurnsDomain;
  readonly permissions: SessionPermissionsDomain;
  readonly sandbox: SessionSandboxDomain;
  constructor(id: string, opts: SessionStateOwnerOptions) {
    super(id, opts);
    const faces = createSessionDomainFacades(this);
    this.compaction = faces.compaction;
    this.models = faces.models;
    this.modes = faces.modes;
    this.meta = faces.meta;
    this.history = faces.history;
    this.followups = faces.followups;
    this.subagents = faces.subagents;
    this.introspection = faces.introspection;
    this.lifecycle = faces.lifecycle;
    this.turns = faces.turns;
    this.permissions = faces.permissions;
    this.sandbox = faces.sandbox;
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

  private _systemCompletionWakePending = false;
  get systemCompletionWakePending(): boolean {
    return this._systemCompletionWakePending;
  }
  setSystemCompletionWakePending(value: boolean): void {
    this._systemCompletionWakePending = value;
  }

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

  registerPluginEventSink(sink: import("@codepilot/session-store/sink.js").SessionEventSink): void {
    registerPluginEventSinkImpl(this, sink);
  }

  async drainFollowUps(): Promise<void> {
    return drainFollowUpsImpl(this);
  }

  steerSystem(text: string): void {
    steerSystemImpl(this, text);
  }

  private _noticePersistWarned = false;
  get noticePersistWarned(): boolean {
    return this._noticePersistWarned;
  }
  setNoticePersistWarned(value: boolean): void {
    this._noticePersistWarned = value;
  }

  emitSystemNotice(input: Omit<SystemNoticeEvent, "type">): void {
    emitSystemNoticeImpl(this, input);
    if (input.kind.endsWith("_completion")) this.turns.queueSystemCompletionWake();
  }

  diagnosticsProviderChain(): AgentDeps["diagnosticsProvider"] {
    return diagnosticsProviderChainImpl(this);
  }

  async grantSandboxForMentionedRoots(dirs: string[]): Promise<void> {
    return grantSandboxForMentionedRootsWithPersist(this, dirs);
  }

  getSessionRuleSnapshot(): ReturnType<typeof getSessionRuleSnapshotImpl> {
    return getSessionRuleSnapshotImpl(this);
  }

  getUsage(): SessionUsageSummary {
    return summarizeSessionUsageWithTreeBudget(this.allPersisted.length > 0 ? this.allPersisted : this.persisted, this.model, this.treeCostLedger);
  }

  /** Write the format header (with fork provenance) before any event exists. */
  async ensureFormatHeader(): Promise<void> {
    await ensureSessionFormatHeader(this);
  }

  async seedForkChild(child: Session): Promise<void> {
    return seedForkChildImpl(this, child as unknown as ForkSeedHost);
  }

  // -- internals ----------------------------------------------------------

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

  onPermissionRequestWithBatch(req: PermissionRequest): Promise<PermissionResolution> {
    return onPermissionRequestWithBatchImpl(this, {
      ...req,
      profile: getPermissionProfileImpl(this),
    });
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

  /** Uniform snapshot accessor mirroring the remote-session face: in-process
   * the composite is always available, so this never returns null here. */
  getEnvironmentSnapshot(): ReturnType<SessionIntrospectionDomain["getEnvironment"]> {
    return this.introspection.getEnvironment();
  }

  getEscalationClassifier(): PermissionClassifier {
    return getEscalationClassifierImpl(this);
  }

  wireHookResolvers(subagentRunner: ReturnType<typeof createSubagentRunner> | undefined): void {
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

  /** Current plugin-UI frame mirror for late-joining clients: newest frame
   * per panel, plain data. Empty when no plugin has rendered (or no UI host
   * was ever needed — the mediation layer builds lazily). */
  pluginUiFrames(): Array<{ plugin: string; panelId: string; frame: unknown }> {
    return (this.pluginState.uiHost()?.frames() ?? []) as Array<{
      plugin: string;
      panelId: string;
      frame: unknown;
    }>;
  }

  /** Mediate one client-originated plugin-UI interaction event. Routing and
   * validation happen in the session's mediation host; the event itself is
   * declarative data (component id + interaction kind + value), never code. */
  deliverPluginUiEvent(plugin: string, panelId: string, event: unknown): string | null {
    if (!this.pluginState.uiHost()) return null;
    return this.pluginState.uiHost()!.deliverEvent(plugin, panelId, event);
  }

  async loadFromDisk(): Promise<void> {
    return sessionLoadFromDiskImpl(this);
  }

  async persistEvent(e: Event): Promise<void> {
    return sessionPersistEventImpl(this, e);
  }

  /**
   * Stamp `<runtime>today:</runtime>` to the current calendar date. Intra-day
   * turns leave the volatile tail byte-identical.
   */
  refreshRuntimeClock(now: string = formatClockNow()): void {
    refreshRuntimeClockImpl(this, now);
  }

  async rebuildSystemPrompt(opts?: { scope?: "full" | "volatile" | undefined }): Promise<void> {
    return sessionRebuildSystemPromptImpl(this, opts);
  }

  /** Lazily create the browser manager and register browser_* tools for an
   * explicit `/browser` invocation. Returns true when the surface changed. */
  activateBrowserTools(): boolean {
    return activateBrowserToolsImpl(this);
  }

  /**
   * Query-time progressive recall: select the memory topic files most relevant
   * to `query` and return a `<relevant_memories>` block (truncated, capped) for
   * the hashed volatile injection tail, or null. Gated on auto-memory being on and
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

  async runCompaction(trigger: number, force: boolean, extraInstructions?: string, hasFocus?: boolean, mustShrink?: boolean): Promise<CompactionResult> {
    return runCompactionImpl(this, trigger, force, extraInstructions, hasFocus, mustShrink);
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
  async precomputeCompaction(opts?: {
    idle?: boolean | undefined;
    hint?: { tokens: number; window?: number | undefined } | undefined;
    midTurn?: boolean | undefined;
  }): Promise<void> {
    return precomputeCompactionImpl(this, opts);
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
  scheduleCacheWarm(candidate: { prefixTokens: number; replay: (signal: AbortSignal) => Promise<void> }): void {
    scheduleCacheWarmImpl(this, candidate);
  }

  async maybeCompact(opts: { force?: boolean | undefined; focus?: string | undefined; trigger?: CompactionDiagnosticTrigger | undefined } = {}): Promise<void> {
    return sessionMaybeCompactImpl(this, opts);
  }

  clearMediaLimits(): void {
    this.mediaLimits.clearSession(this.id);
  }

  hasActiveBackgroundWork(): boolean {
    return collectCompactionActiveWork(this) !== undefined;
  }

  /** List (paths only) the last N files the dropped turns touched. Bodies are
   * not re-embedded — the model re-reads the history archive on demand.
   * `compactRestoreFiles: 0` disables the list. */
  async restoreDroppedFiles(dropped: Event[], retained: Event[], _window: number): Promise<string> {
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
  tripAutoCompactBreaker(reason: string, detail: { streak: number; before: number; after: number }): void {
    tripAutoCompactBreakerImpl(this, reason, detail);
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
} from "./sessionUtils.js";
// ---------------------------------------------------------------------------
// Re-exports for `import { ... } from "./session.js"` callers. New code
// should import from "./sessionUtils.js" (or the barrel) directly.
// ---------------------------------------------------------------------------
export {
  createSession,
  deleteSession,
  exportSession,
  getSessionsDir,
  listActiveGoalSessions,
  listSessions,
  listSessionsPage,
  loadSessionState,
  persistSessionCwd,
  readSessionSearchCorpus,
  renameSession,
  resetSessionIndex,
  SESSIONS_DIR,
  searchSessions,
  searchSessionsPage,
  setSessionArchived,
  setSessionPinned,
} from "./sessionUtils.js";
