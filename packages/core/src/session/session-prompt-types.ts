import type { AgentDeps } from "@codepilot/agentloop/agent.js";
import type { AgentRuntime } from "@codepilot/agentloop/runtime.js";
import type { DedupCache } from "@codepilot/agentkernel/doomLoop.js";
import type { CacheTurn } from "@codepilot/context/cacheStats.js";
import type { HookEngine } from "@codepilot/hooks/hooks.js";
import type { McpManager } from "@codepilot/mcp/mcp.js";
import type { PermissionClassifier } from "@codepilot/permissions/permissionClassifier.js";
import type { PermissionEngine } from "@codepilot/permissions/permissions.js";
import type { PersistentShell } from "@codepilot/sandbox/persistentShell.js";
import type { ResolvedSandbox } from "@codepilot/sandbox/sandbox.js";
import type { ToolRegistry } from "@codepilot/toolkernel/types.js";
import type { ImageAttachment, PromptFile, SavedUpload } from "@codepilot/contracts/blocks.js";
import type { ChatProvider } from "@codepilot/contracts/chatProvider.js";
import type { CodepilotConfig } from "@codepilot/contracts/config.js";
import type { CompactionDiagnosticTrigger, Event, FollowUpItem } from "@codepilot/contracts/events.js";
import type { AgentMode } from "@codepilot/contracts/modes.js";
import type { PermissionRequest, PermissionResolution } from "@codepilot/contracts/permissions.js";
import type { ForkOrigin, PromptDelivery, SessionOptions } from "@codepilot/contracts/session.js";
import type { ArtifactStore } from "@codepilot/workspace/artifacts.js";
import type { FileObservationStore } from "@codepilot/workspace/fsObservation.js";
import type { PostWrite } from "@codepilot/workspace/postWrite.js";
import type { WorkspaceTracker } from "@codepilot/workspace/workspaceTracker.js";
import type { UndoEntry } from "./session-history.js";
import type { ClaimedSteeringItem, SteeringItem } from "./session-steer.js";

export type { PromptDelivery } from "@codepilot/contracts/session.js";

type SystemPromptCache = {
  staticPrefix: string;
  dynamicSuffix: string;
  full: string;
  stableContext?: string;
  volatileSuffix?: string;
} | null;

export type PromptHost = {
  disposed: boolean;
  id: string;
  cwd: string;
  config: CodepilotConfig;
  model: string;
  mode: AgentMode;
  prePlanMode: AgentMode | null;
  autoAcceptModeSuggestions: boolean;
  title: string | null;
  resumedFromInterrupt: boolean;
  memoryIndexDirty: boolean;
  turnCounter: number;
  turnOverrideModel: string | null;
  events: Event[];
  persisted: Event[];
  forkedFrom?: ForkOrigin;
  inheritedEventCount: number;
  hooks: HookEngine;
  mcp: McpManager | null;
  mcpReady: Promise<McpManager | null>;
  deferMachinery: boolean;
  machineryReady: Promise<void>;
  deliveryRoots: string[];
  toolRegistry: ToolRegistry;
  toolResultReplay?: import("@codepilot/agentkernel/toolResultReplay.js").ToolResultReplay;
  persistedToolSurface: Set<string>;
  advertisedToolNames: Set<string>;
  activatedToolNames: Set<string>;
  artifacts: ArtifactStore;
  permissionEngine: PermissionEngine;
  sandboxResolution: ResolvedSandbox;
  providerOverride?: ChatProvider;
  systemPromptCache: SystemPromptCache;
  cancelController: AbortController | null;
  /** Whether the most recent execution attempt ended through user cancellation. */
  lastTurnAborted: boolean;
  /** Incremented whenever user cancellation starts so in-flight admission can detect it. */
  cancelEpoch: number;
  /** Set when fresh input arrives while cancellation cleanup is still finishing. */
  wakeAfterCancel: boolean;
  steerController: AbortController | null;
  steeringQueue: SteeringItem[];
  claimedSteering: ClaimedSteeringItem[];
  followUpQueue: FollowUpItem[];
  claimedFollowUps: import("@codepilot/contracts/events.js").ClaimedFollowUpItem[];
  drainingFollowUps: boolean;
  persistInbox(): void;
  hasUserEventForInboxItem(id: string): boolean;
  turnPreImages: Map<string, Buffer | null>;
  pendingWritePaths: Map<string, string[]>;
  turnBaseTree: string | null;
  turnTreePending: boolean;
  workspaceTracker: WorkspaceTracker | null | undefined;
  undoStack: UndoEntry[];
  redoStack: UndoEntry[];
  touchedFiles: Set<string>;
  persistentShell: PersistentShell | null;
  pluginContextTransform:
    | ((view: import("@codepilot/contracts/chatProvider.js").ProviderMessage[]) => import("@codepilot/contracts/chatProvider.js").ProviderMessage[])
    | undefined;
  dedupCache: DedupCache;
  fileObservations: FileObservationStore;
  /** Adopted server-compacted replacement window (native compaction). In-memory
   * only: a fork/resume re-derives it from fresh server compactions, and a
   * wrong-window replay is worse than none. Cleared whenever local history is
   * rewritten by anything the window does not know about. */
  nativeCompactionWindow?: { coversMessages: number; items: unknown[] } | null;
  compactedDroppedPaths: Set<string>;
  postWrite: PostWrite;
  redactPatterns: readonly import("@codepilot/trust/redact.js").RedactionPattern[];
  pendingRelevantMemories: string | null;
  lastProviderInputTokens: number;
  foldedToolResultStubs: Map<string, string>;
  contextAnchor: { input: number; eventCount: number } | null;
  cacheTurns: CacheTurn[];
  contextChangedForNextTurn: boolean;
  rateLimitSnapshot:
    | { requestsRemaining?: number; tokensRemaining?: number; resetsInSeconds?: number }
    | undefined;
  onPermissionRequest?: (req: PermissionRequest) => Promise<PermissionResolution>;
  onAskUser?: SessionOptions["onAskUser"];
  nextAdmissionSeq(): number;
  cancelCacheWarm(): void;
  persistEvent(e: Event): Promise<void>;
  notify(e: Event): void;
  drainFollowUps(): Promise<void>;
  grantSandboxForMentionedRoots(dirs: string[]): Promise<void>;
  rebuildSystemPrompt(opts?: { scope?: "full" | "volatile" }): Promise<void>;
  recallRelevantMemories(query: string): Promise<string | null>;
  historyFingerprint(): string;
  ensureContextUnderWindow(): Promise<void>;
  refreshRuntimeClock(now?: string): void;
  livePersistentShellHandle(): AgentDeps["persistentShell"];
  diagnosticsProviderChain(): AgentDeps["diagnosticsProvider"];
  onPermissionRequestWithBatch(req: PermissionRequest): Promise<PermissionResolution>;
  getPermissionClassifier(): PermissionClassifier;
  getEscalationClassifier(): PermissionClassifier;
  modes: { setAgentMode(mode: AgentMode): Promise<void> };
  maybePruneToolResults(): Promise<boolean>;
  maybeCompact(opts?: { force?: boolean; focus?: string; trigger?: CompactionDiagnosticTrigger }): Promise<void>;
  refreshTitle(firstUserText: string): Promise<void>;
  maybeCheckpoint(): Promise<void>;
  meta: { clearTurnOverrides(): void };
  turns: Pick<import("./sessionDomains.js").SessionTurnsDomain, "isBusy">;
  followups: Pick<import("./sessionDomains.js").SessionFollowUpsDomain, "enqueueFollowUp">;
  introspection: Pick<import("./sessionDomains.js").SessionIntrospectionDomain, "getRuntime">;
  sandbox: Pick<import("./sessionDomains.js").SessionSandboxDomain, "expandWritablePath" | "addDeliveryRoot">;
  precomputeCompaction(): Promise<void>;
  runMemoryPipeline(): Promise<void>;
  startPersistentShell(): PersistentShell | null;
  scheduleCacheWarm(candidate: {
    prefixTokens: number;
    replay: (signal: AbortSignal) => Promise<void>;
  }): void;
};

export type PromptAdmission = "started" | "queued" | "steered" | "rejected";

export type PromptOptions = {
  resume?: boolean;
  inboxItemId?: string;
  markInputConsumed?: () => void;
  delivery?: PromptDelivery;
  /** Internal transfer path: the durable claim already exists (send queued follow-up now). */
  existingInboxClaimId?: string;
  /** Internal prepared-input path: hooks/MCP/mentions/uploads were already applied. */
  prepared?: boolean;
  preparedFiles?: SavedUpload[];
  /** Execution-time preparation failed transiently; the caller marks the
   * durable item so the retry budget is bounded across restarts. */
  markPreparationFailed?: () => void;
  /** Internal engine wake: provider-only continue input, never admitted as a
   * user message. Used for durable background-completion notices. */
  systemContinue?: string;
  /** User-typed form when the admitted text is an expansion of it — persisted
   * on the user event so transcripts render the command, not the expansion. */
  displayAs?: string;
  onAccepted?: (result: PromptAdmission) => void;
};

export type InputPreparation =
  | { kind: "ready"; text: string; images?: ImageAttachment[]; savedFiles: SavedUpload[] }
  | { kind: "rejected" }
  | { kind: "failed" };
