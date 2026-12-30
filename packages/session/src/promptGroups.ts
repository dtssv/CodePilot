// Narrow, cohesive capability slices consumed by prompt orchestration. Each
// slice stays within the host-width budget; functions take only the slices
// they actually use instead of one wide session-shaped host.

import type { AgentDeps } from "@codepilot/agentloop/agent.js";
import type { ChatProvider } from "@codepilot/contracts/chatProvider.js";
import type { CodepilotConfig } from "@codepilot/contracts/config.js";
import type { CompactionDiagnosticTrigger, Event, InterruptedRunInfo } from "@codepilot/contracts/events.js";
import type { AgentMode } from "@codepilot/contracts/modes.js";
import type { PermissionRequest, PermissionResolution } from "@codepilot/contracts/permissions.js";
import type { ForkOrigin, SessionOptions } from "@codepilot/contracts/session.js";
import type { HookEngine } from "@codepilot/hooks/hooks.js";
import type { DedupCache } from "@codepilot/kernel/doomLoop.js";
import type { StopReason } from "@codepilot/kernel/stopReason.js";
import type { ToolResultReplay } from "@codepilot/kernel/toolResultReplay.js";
import type { ToolRegistry } from "@codepilot/kernel/types.js";
import type { McpManager } from "@codepilot/mcp/mcp.js";
import type { PermissionClassifier } from "@codepilot/permissions/permissionClassifier.js";
import type { PermissionEngine } from "@codepilot/permissions/permissions.js";
import type { ResolvedSandbox } from "@codepilot/sandbox/sandbox.js";
import type { Skill } from "@codepilot/skills/skills.js";
import type { ArtifactStore } from "@codepilot/workspace/artifacts.js";
import type { FileObservationStore } from "@codepilot/workspace/fsObservation.js";
import type { PostWrite } from "@codepilot/workspace/postWrite.js";
import type { CompactionState } from "./compactionState.js";
import type { InboxState } from "./inboxState.js";
import type { PluginState } from "./pluginState.js";
import type { SessionFollowUpsDomain, SessionIntrospectionDomain, SessionLifecycleDomain, SessionSandboxDomain, SessionTurnsDomain } from "./sessionDomains.js";
import type { UndoState } from "./undoState.js";
import type { UsageState } from "./usageState.js";

export type SystemPromptCache = {
  staticPrefix: string;
  dynamicSuffix: string;
  full: string;
  stableContext?: string | undefined;
  volatileSuffix?: string | undefined;
} | null;

/** Readable turn/identity/transcript state used while orchestrating a prompt. */
export interface PromptStateSlice {
  config: CodepilotConfig;
  model: string;
  mode: AgentMode;
  prePlanMode: AgentMode | null;
  autoAcceptModeSuggestions: boolean;
  title: string | null;
  resumedFromInterrupt: boolean;
  memoryIndexDirty: boolean;
  turnOverrideModel: string | null;
  pendingRelevantMemories: string | null;
  providerOverride: ChatProvider | undefined;
  systemPromptCache: SystemPromptCache;
  responseFormat?: SessionOptions["responseFormat"] | undefined;
  events: readonly Event[];
  persisted: readonly Event[];
  forkedFrom: ForkOrigin | undefined;
  inheritedEventCount: number;
  turnCounter: number;
  cancelController: AbortController | null;
  lastStopReason: StopReason | undefined;
  cancelEpoch: number;
}

/** State mutations prompt orchestration is allowed to perform. */
export interface PromptMutationsSlice {
  setConfig(value: CodepilotConfig): void;
  setAutoAcceptModeSuggestions(value: boolean): void;
  setPendingRelevantMemories(value: string | null): void;
  setMemoryIndexDirty(value: boolean): void;
  setResumedFromInterrupt(value: boolean): void;
  appendEvent(event: Event): void;
  setLastTurnAborted(value: boolean): void;
  setCancelController(value: AbortController | null): void;
  setTurnCounter(value: number): void;
  setLastStopReason(value: StopReason | undefined): void;
  addAdvertisedToolNames(names: Iterable<string>): void;
  activateToolName(name: string): boolean;
  deactivateToolName(name: string): void;
  replacePersistedToolSurface(names: Iterable<string>): void;
  setInterruptedRecovery(value: InterruptedRunInfo | undefined): void;
  setSystemCompletionWakePending(value: boolean): void;
  setMediaRouteKey(value: string): void;
}

/** Tools and policy capabilities the prompt pipeline builds against. */
export interface PromptCapabilitiesSlice {
  toolRegistry: ToolRegistry;
  toolResultReplay?: ToolResultReplay | undefined;
  persistedToolSurface: ReadonlySet<string>;
  advertisedToolNames: ReadonlySet<string>;
  activatedToolNames: ReadonlySet<string>;
  artifacts: ArtifactStore;
  dedupCache: DedupCache;
  fileObservations: FileObservationStore;
  postWrite: PostWrite;
  deliveryRoots: readonly string[];
  discoveredSkills: readonly Skill[];
  permissionEngine: PermissionEngine;
  sandboxResolution: ResolvedSandbox;
  netProxy: import("@codepilot/workspace/netProxy.js").RunningNetProxy | null;
  redactPatterns: readonly import("@codepilot/trust/redact.js").RedactionPattern[];
  onPermissionRequest?: ((req: PermissionRequest) => Promise<PermissionResolution>) | undefined;
  onAskUser?: SessionOptions["onAskUser"] | undefined;
  onPermissionRequestWithBatch(req: PermissionRequest): Promise<PermissionResolution>;
  getPermissionClassifier(): PermissionClassifier;
  getEscalationClassifier(): PermissionClassifier;
  grantSandboxForMentionedRoots(dirs: string[]): Promise<void>;
  compactionState: CompactionState;
  usageState: UsageState;
  mediaLimits: import("@codepilot/agentloop/mediaLimit.js").MediaLimitStore;
  /** Learned media bounds for the current route (session method). */
  mediaBounds?: (() => import("@codepilot/contracts/provider.js").MediaBounds | undefined) | undefined;
  pluginState: PluginState;
}

/** Engine machinery and session-level operations prompt orchestration calls. */
export interface PromptOperationsSlice {
  hooks: HookEngine;
  mcp: McpManager | null;
  mcpReady: Promise<McpManager | null>;
  deferMachinery: boolean;
  machineryReady: Promise<void>;
  drainFollowUps(): Promise<void>;
  cancelCacheWarm(): void;
  rebuildSystemPrompt(opts?: { scope?: "full" | "volatile" | undefined }): Promise<void>;
  activateBrowserTools(): boolean;
  recallRelevantMemories(query: string): Promise<string | null>;
  historyFingerprint(): string;
  ensureContextUnderWindow(): Promise<void>;
  refreshRuntimeClock(now?: string): void;
  diagnosticsProviderChain(): AgentDeps["diagnosticsProvider"];
  maybeCompact(opts?: { force?: boolean | undefined; focus?: string | undefined; trigger?: CompactionDiagnosticTrigger | undefined }): Promise<void>;
  refreshTitle(firstUserText: string): Promise<void>;
  precomputeCompaction(opts?: {
    idle?: boolean | undefined;
    hint?: { tokens: number; window?: number | undefined } | undefined;
    midTurn?: boolean | undefined;
  }): Promise<void>;
  runMemoryPipeline(): Promise<void>;
  scheduleCacheWarm(candidate: { prefixTokens: number; replay: (signal: AbortSignal) => Promise<void> }): void;
}

/** Core session context shared by prompt phases and steering helpers. */
export interface PromptSessionSlice {
  id: string;
  cwd: string;
  activeGoalId: string | undefined;
  inbox: InboxState;
  undoState: UndoState;
  persistEvent(e: Event): Promise<void>;
  notify(e: Event): void;
  readOnly: boolean;
  systemCompletionWakePending: boolean;
  interruptedRecovery: InterruptedRunInfo | undefined;
  disposed: boolean;
  hasUserEventForInboxItem(id: string): boolean;
  lastTurnAborted: boolean;
  /** Learned media bounds for the active route (session state owner). */
  mediaBounds?: (() => import("@codepilot/contracts/provider.js").MediaBounds | undefined) | undefined;
  nextAdmissionSeq(): number;
  persistInbox(): void;
  setWakeAfterCancel(value: boolean): void;
  wakeAfterCancel: boolean;
  turns: Pick<SessionTurnsDomain, "isBusy" | "prompt">;
  lifecycle: Pick<SessionLifecycleDomain, "isCancelling" | "getInterruptedRecovery">;
}

/** Domain-facing session services prompt orchestration delegates to. */
export interface PromptDomainsSlice {
  modes: { setAgentMode(mode: AgentMode): Promise<void> };
  meta: { clearTurnOverrides(): void };
  followups: Pick<SessionFollowUpsDomain, "enqueueFollowUp">;
  introspection: Pick<SessionIntrospectionDomain, "getRuntime">;
  sandbox: Pick<SessionSandboxDomain, "expandWritablePath" | "addDeliveryRoot">;
}
