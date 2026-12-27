/** Domain-shaped consumer contracts for the Session API. */

import type { ProviderPreset } from "@codepilot/config/config.js";
import type { AgentMode } from "@codepilot/contracts/modes.js";
import type { ReasoningEffort } from "@codepilot/contracts/reasoningEffort.js";
import type { OutputStyle } from "@codepilot/system-prompt";
import type { ProjectTrust } from "@codepilot/trust/projectTrust.js";
import type { contextReport } from "./compactionMeasure.js";

export type SessionContextReport = ReturnType<typeof contextReport>;

/** Context-window ownership: manual compaction, working-context reset,
 * pinning, and context accounting. This is the first subsystem boundary of
 * the Session contract; consumers that only manage context should depend on
 * this face rather than the whole Session facade. */
export interface SessionCompactionDomain {
  compact(focus?: string): Promise<void>;
  clearWorkingContext(reason?: string): Promise<boolean>;
  pinMessage(messageId: string, pinned?: boolean): Promise<boolean>;
  pinnedMessageIds(): string[];
  contextReport(): Promise<SessionContextReport>;
  preciseContextCount(): Promise<{ inputTokens: number } | null>;
}

/** Model/provider ownership: endpoint selection, reasoning effort, and the
 * provider preset table the session resolves models against. Consumers that
 * pick or display the model depend on this face. */
export interface SessionModelDomain {
  getModel(): string;
  setModel(model: string, providerId?: string): Promise<void>;
  getProviderId(): string | undefined;
  setProvider(providerId: string, model?: string): Promise<void>;
  setEndpoint(opts: { model: string; providerId?: string | undefined }): Promise<void>;
  mergeProviders(providers: Record<string, ProviderPreset>): void;
  getReasoningEffort(): ReasoningEffort | undefined;
  setReasoningEffort(effort: ReasoningEffort | undefined): Promise<void>;
}

/** Collaboration-mode ownership: agent mode and output style. */
export interface SessionModesDomain {
  getAgentMode(): AgentMode;
  setAgentMode(mode: AgentMode): Promise<void>;
  getOutputStyle(): OutputStyle;
  setOutputStyle(style: OutputStyle): Promise<void>;
}

/** Session metadata ownership: config view, turn-scoped overrides, title,
 * project trust, and branch labels. */
export interface SessionMetaDomain {
  getConfig(): import("@codepilot/contracts/config.js").CodepilotConfig;
  setTurnOverrides(opts?: { model?: string | undefined; allowedTools?: string[] | undefined }): void;
  clearTurnOverrides(): void;
  getTurnOverrides(): { model: string | null; allowedTools: string[] | null };
  getTitle(): string | null;
  setTitle(title: string): Promise<void>;
  getProjectTrust(): ProjectTrust | Promise<ProjectTrust>;
  setProjectTrust(trusted: boolean): Promise<void>;
  setLabel(nodeId: string, label?: string): Promise<void>;
}

/** Conversation history: events, branching, undo/redo/rewind, snapshots. */
export interface SessionHistoryDomain {
  getEvents(): import("@codepilot/contracts/events.js").Event[];
  getHistory(): import("@codepilot/contracts/events.js").Event[];
  getBranchTree(): Promise<import("@codepilot/session-store/treePath.js").BranchTree>;
  branchFrom(nodeId: string): Promise<void>;
  fork(atEventIndex?: number, opts?: { fullHistory?: boolean | undefined }): Promise<SessionPublic>;
  getLeafNodeId(): string | undefined;
  undo(): Promise<{ restored: string[]; deleted: string[]; label: string }>;
  undoDepth(): number;
  redo(): Promise<{ restored: string[]; deleted: string[]; label: string }>;
  redoDepth(): number;
  rewind(id: string): Promise<{ restored: string[]; deleted: string[] }>;
  rewindConversation(
    toMessageId?: string,
    opts?: { files?: boolean | undefined },
  ): Promise<{
    messageId: string;
    text: string;
    turns: number;
    restored: string[];
    deleted: string[];
    images?: import("@codepilot/contracts/blocks.js").ImageAttachment[] | undefined;
  }>;
  rewindTargets(): Promise<Array<{ messageId: string; text: string; ts?: number | undefined }>>;
  listSnapshots(): Promise<{ id: string; label: string; createdAt: string; fileCount: number }[]>;
  snapshot(label: string): Promise<string>;
  editContext(target: string, replacement: string | null, opts?: { reason?: string | undefined }): Promise<{ target: string; kind: "message" | "tool_result" }>;
  getSummary(): Promise<import("@codepilot/contracts/session.js").SessionSummary>;
  getRichSummary(): Promise<import("@codepilot/session-store/derivedIndex.js").RichSessionSummary>;
}

/** Follow-up queue management. */
export interface SessionFollowUpsDomain {
  listFollowUps(): import("@codepilot/contracts/events.js").FollowUpItem[];
  enqueueFollowUp(opts: {
    text: string;
    images?: import("@codepilot/contracts/blocks.js").ImageAttachment[] | undefined;
    files?: import("@codepilot/contracts/blocks.js").PromptFile[] | undefined;
    preparing?: true | undefined;
  }): import("@codepilot/contracts/events.js").FollowUpItem;
  updateFollowUp(id: string, text: string): Promise<boolean>;
  removeFollowUp(id: string): Promise<boolean>;
  clearFollowUps(): void;
  sendFollowUpNow(id: string): Promise<"steered" | "started" | "queued" | "rejected" | false>;
}

/** Background subagent management. */
export interface SessionSubagentsDomain {
  listBackgroundSubagents(): Promise<import("@codepilot/subagent/backgroundJobs.js").BackgroundSubagentJob[]>;
  interruptBackgroundSubagent(sessionId: string): Promise<boolean>;
  waitBackgroundSubagent(sessionId: string): Promise<import("@codepilot/subagent/backgroundJobs.js").BackgroundSubagentJob | undefined>;
}

/** Introspection and diagnostics: usage, context accounting, runtime info. */
export interface SessionIntrospectionDomain {
  getUsage(): import("@codepilot/context/usageAccounting.js").SessionUsageSummary;
  getCacheWaste(): import("@codepilot/context/cacheStats.js").CacheWasteReport | Promise<import("@codepilot/context/cacheStats.js").CacheWasteReport>;
  getBudgetReport(): import("@codepilot/context/budgetStats.js").BudgetReport | Promise<import("@codepilot/context/budgetStats.js").BudgetReport>;
  getToolInvocationLedger():
    | ReturnType<typeof import("@codepilot/session-store/invocationLedger.js").buildToolInvocationLedger>
    | Promise<ReturnType<typeof import("@codepilot/session-store/invocationLedger.js").buildToolInvocationLedger>>;
  getMcpManager(): import("@codepilot/mcp/mcp.js").McpManager | null;
  getHookEngine(): import("@codepilot/hooks/hooks.js").HookEngine;
  getRuntime(): import("@codepilot/agentloop/runtime.js").AgentRuntime;
  getRuntimeName(): string;
  getSystemPrompt(): {
    staticPrefix: string;
    dynamicSuffix: string;
    full: string;
  } | null;
  getToolNames(): string[];
  filterToolRegistry(allowedTools: string[]): void;
  getStatusLineConfig(): import("@codepilot/contracts/statusLine.js").StatusLineConfig | undefined;
  /** Server-computed environment composite for session headers: endpoint,
   * display-safe search backend projection, resolved permission profile.
   * Recomputed on read — posture changes (mode/preset/model switch) are
   * reflected immediately, never a frozen snapshot. */
  getEnvironment(): {
    model: string;
    providerId?: string | undefined;
    provider?: string | undefined;
    search: {
      backend: string;
      mode: "auto" | "explicit";
      keyed: boolean;
      engineId?: string | undefined;
    };
    profile: import("@codepilot/contracts/permissions.js").PermissionProfile;
  };
  getRateLimitSnapshot():
    | {
        requestsRemaining?: number | undefined;
        tokensRemaining?: number | undefined;
        resetsInSeconds?: number | undefined;
      }
    | undefined;
  getTornTailRepairs(): number;
  getHostSurface(): "cli" | "tui" | "vscode" | "idea";
  setHostSurface(surface: "cli" | "tui" | "vscode" | "idea"): Promise<void>;
  emitGoalProgress(info: {
    goalId?: string | undefined;
    objective?: string | undefined;
    round: number;
    status: "running" | "completed" | "blocked" | "round_limit";
    maxRounds?: number | undefined;
    maxStalls?: number | undefined;
    stalls?: number | undefined;
    progress?: boolean | undefined;
    reason?: string | undefined;
    blockedReason?: string | undefined;
  }): void | Promise<void>;
}

/** Process lifecycle: startup, resume, cancel, shutdown. */
export interface SessionLifecycleDomain {
  init(): Promise<void>;
  dispose(): Promise<void>;
  cancel(): void;
  isCancelling(): boolean;
  waitUntilIdle(): Promise<void>;
  resumeInterrupted(): Promise<"started" | "queued" | "noop">;
  canResumeInterrupted(): boolean;
  getInterruptedRecovery(): import("@codepilot/contracts/events.js").InterruptedRunInfo | undefined;
  resumeLastTurn(): Promise<startedOrQueued>;
  canResumeLastTurn(): boolean;
  reload(): Promise<import("./sessionReload.js").ReloadReport>;
  reloadFromDisk(): Promise<void>;
}
type startedOrQueued = "started" | "queued" | "noop";

/** Turn execution: prompting, steering, shell passthrough. */
export interface SessionTurnsDomain {
  prompt(
    text: string,
    images?: import("@codepilot/contracts/blocks.js").ImageAttachment[],
    files?: import("@codepilot/contracts/blocks.js").PromptFile[],
    opts?: import("./sessionPromptTypes.js").PromptOptions,
  ): Promise<import("./sessionPromptTypes.js").PromptAdmission>;
  steer(text: string, opts?: { interrupt?: boolean | undefined }): "steered" | "rejected" | undefined;
  isBusy(): boolean;
  lastStopReason(): import("@codepilot/kernel/stopReason.js").StopReason | undefined;
  runUserBash(command: string, opts?: { excludeFromContext?: boolean | undefined }): Promise<unknown>;
  runBrowserDirect(line: string): Promise<unknown>;
  queueSystemCompletionWake(): void;
}

/** Permission policy surface: modes, rules, presets. */
export interface SessionPermissionsDomain {
  getPermissionMode(): import("@codepilot/contracts/modes.js").PermissionMode;
  getPermissionProfile(): import("@codepilot/contracts/permissions.js").PermissionProfile;
  setPermissionMode(
    mode: import("@codepilot/contracts/modes.js").PermissionMode,
  ): import("@codepilot/contracts/modes.js").PermissionMode | Promise<import("@codepilot/contracts/modes.js").PermissionMode>;
  getPermissionRules(): ReturnType<typeof import("@codepilot/permissions/sessionBind.js").getPermissionRules>;
  isIgnoringPersistedAllows(): boolean;
  listSavedPermissionRules(scope?: "repo" | "user"): ReturnType<typeof import("@codepilot/permissions/sessionBind.js").listSavedPermissionRules>;
  addSavedPermissionRule(rule: string, effect: "allow" | "ask" | "deny", scope?: "repo" | "user"): Promise<string>;
  removeSavedPermissionRule(rule: string, effect: "allow" | "ask" | "deny", scope?: "repo" | "user"): Promise<boolean>;
  setPreset(name: import("@codepilot/contracts/modes.js").PermissionPresetName):
    | ReturnType<typeof import("@codepilot/permissions/sessionBind.js").setPreset>
    | Promise<{
        preset: import("@codepilot/contracts/modes.js").PermissionPresetName;
        permissionMode: import("@codepilot/contracts/modes.js").PermissionMode;
        sandbox: unknown;
      }>;
}

/** Sandbox policy surface: mode, status, writable roots. */
export interface SessionSandboxDomain {
  getSandbox(): import("@codepilot/contracts/sandbox.js").ResolvedSandbox;
  setSandboxMode(mode: import("@codepilot/contracts/sandbox.js").ResolvedSandbox["mode"]): import("@codepilot/sandbox/sessionBind.js").SandboxStatus;
  getSandboxStatus(): import("@codepilot/sandbox/sessionBind.js").SandboxStatus;
  addDeliveryRoot(dir: string): void;
  getDeliveryRoots(): string[];
  expandWritablePath(dir: string, opts?: { persist?: boolean | undefined }): Promise<string>;
}

/** The public session contract consumers may depend on: identity, the event
 * stream, and the twelve domain faces. Everything else on the concrete
 * `Session` class is internal engine machinery — host modules inside core
 * reach it through narrow structural host types, and consumers outside core
 * should be typed against this interface so internal surface cannot leak
 * into client code. */
export interface SessionPublic {
  readonly id: string;
  readonly cwd: string;
  getCwd(): string;
  subscribe(listener: (e: import("@codepilot/contracts/events.js").Event) => void): () => void;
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
}
