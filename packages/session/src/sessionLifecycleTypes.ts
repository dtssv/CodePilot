// Shared host shape for session lifecycle modules. Kept separate so init,
// crash recovery, reload, and teardown can share the same structural contract
// without importing one another's implementations.

import type { HookEngine } from "@codepilot/hooks/hooks.js";
import type { AuditLogger } from "@codepilot/telemetry/audit.js";
import type { RedactionPattern } from "@codepilot/trust/redact.js";
import type { McpManager } from "@codepilot/mcp/mcp.js";
import type { McpServerRequestHandler } from "@codepilot/mcp/mcpTypes.js";
import type { SkillToolHandle } from "@codepilot/tools/skill.js";
import type { BackgroundSubagentRegistry } from "./tools/index.js";
import type { ArtifactStore } from "@codepilot/workspace/artifacts.js";
import type { CodepilotConfig } from "@codepilot/contracts/config.js";
import type { Event, InterruptedRunInfo } from "@codepilot/contracts/events.js";
import type { SessionOptions } from "@codepilot/contracts/session.js";
import type { ResolvedSandbox } from "@codepilot/sandbox/sandbox.js";
import type { LspManager } from "@codepilot/workspace/lsp.js";
import type { SessionLease } from "@codepilot/session-store/sessionLock.js";
import type { BoundedSinkQueue } from "@codepilot/session-store/sink.js";
import type { PersistHost } from "./sessionRehydrate.js";
export interface LifecycleHostPart1 {
  disposed: boolean;
  readOnly: boolean;
  /** The session's active agent runtime — plugin-owned instances carry a
   * dispose contract (workers/timers) the teardown path must honor. Lazily
   * resolved at the first prompt, so null is the common teardown case. */
  runtime: import("@codepilot/agentloop/runtime.js").AgentRuntime | null;
  lockIdentity?: SessionOptions["lockIdentity"] | undefined;
  writerLease: SessionLease | null;
  redactPatterns: readonly RedactionPattern[];
  hooks: HookEngine;
  mcp: McpManager | null;
  mcpReady: Promise<McpManager | null>;
  /** When true, init returns after transcript load and machineryReady tracks
   * hooks/skills/prompt assembly. */
  deferMachinery: boolean;
  /** Resolves when hooks, skills, agents, and the system prompt are ready.
   * Already-resolved when init waited for that work itself. */
  machineryReady: Promise<void>;
  mcpUnregisterRequestHandler: (() => void) | null;
  mcpUnregisterToolsChanged: (() => void) | null;
  mcpUnregisterNotification: (() => void) | null;
  mcpRequestHandler: McpServerRequestHandler | null;
  pluginAgentDirs: readonly string[];
  pluginSkillDirs: readonly string[];
  skillToolHandle: SkillToolHandle | null;
}

export interface LifecycleHostPart2 {
  jobListeners: readonly (() => void)[];
  auditLogger: AuditLogger | null;
  interruptedRecovery?: InterruptedRunInfo | undefined;
  inbox: import("./inboxState.js").InboxState;
  persistInbox(): void;
  nextAdmissionSeq(): number;
  ensureAdmissionSeqFloor(seq: number): void;
  backgroundSubagents: BackgroundSubagentRegistry;
  subagentAdmission?: { cancelAll(): void } | undefined;
  eventSink: BoundedSinkQueue | undefined;
  lspManager: LspManager | null;
  browserManager: import("@codepilot/browser/manager.js").BrowserSessionManager | null;
  netProxy: import("@codepilot/workspace/netProxy.js").RunningNetProxy | null;
  mitmCa: import("@codepilot/workspace/mitmCa.js").MitmCa | null;
  /** Development-time plugin file watcher — present only when the session
   * opted in via `pluginWatch`. Close on dispose; never blocks teardown. */
  pluginState: import("./pluginState.js").PluginState;
  artifacts: ArtifactStore;
  sandboxResolution: ResolvedSandbox;
  /** Per-turn undo state; teardown waits for tracker background maintenance. */
  undoState: { tracker(): import("@codepilot/workspace/workspaceTracker.js").WorkspaceTracker | null | undefined };
}

export interface LifecycleHostPart3 {
  config: CodepilotConfig;
  onMcpOpenAuthUrl?: SessionOptions["onMcpOpenAuthUrl"] | undefined;
  onMcpServerRequest?: SessionOptions["onMcpServerRequest"] | undefined;
  onAskUser?: SessionOptions["onAskUser"] | undefined;
  loadFromDisk(): Promise<void>;
  rebuildSystemPrompt(opts?: { scope?: "full" | "volatile" | undefined }): Promise<void>;
  steerSystem(text: string): void;
  emitSystemNotice(input: { id: string; kind: string; text: string }): void;
  systemCompletionWakePending: boolean;
  persistEvent(ev: Event): Promise<void>;
  lifecycle: Pick<import("./sessionDomains.js").SessionLifecycleDomain, "canResumeInterrupted" | "resumeInterrupted" | "cancel">;
  turns: Pick<import("./sessionDomains.js").SessionTurnsDomain, "isBusy" | "queueSystemCompletionWake">;
  deliverBackgroundCompletion(meta: import("./tools/index.js").BackgroundSubagentMeta): void;
  notify(e: Event): void;
  cancelCacheWarm(): void;
  cancelPrecompact(): void;
}

export interface LifecycleHostPart4 {
  appendEvent(event: Event): void;
  addListener(listener: (e: Event) => void): () => void;
  clearListeners(): void;
  addJobListener(listener: () => void): void;
  clearJobListeners(): void;
  setSystemCompletionWakePending(value: boolean): void;
  setResumedFromInterrupt(value: boolean): void;
  setInterruptedRecovery(value: InterruptedRunInfo | undefined): void;
  setDiscoveredSkills(value: readonly import("@codepilot/skills/skills.js").Skill[]): void;
  setCustomAgents(value: ReadonlyMap<string, import("@codepilot/skills/customAgents.js").CustomAgent>): void;
  setPluginSkillDirs(value: readonly string[]): void;
  setPluginAgentDirs(value: readonly string[]): void;
  setSkillToolHandle(value: SkillToolHandle | null): void;
  setAuditLogger(value: AuditLogger | null): void;
  setEventSink(value: BoundedSinkQueue | undefined): void;
  setConfig(value: CodepilotConfig): void;
  setFileConfig(value: CodepilotConfig): void;
  setSandboxResolution(value: ResolvedSandbox): void;
}

export interface LifecycleHostPart5 {
  setDisposed(value: boolean): void;
  setRuntime(value: import("@codepilot/agentloop/runtime.js").AgentRuntime | null): void;
  setRuntimeName(value: string | undefined): void;
  setWriterLease(value: SessionLease | null): void;
  setMcp(value: McpManager | null): void;
  setMcpReady(value: Promise<McpManager | null>): void;
  setMachineryReady(value: Promise<void>): void;
  setMcpUnregisterRequestHandler(value: (() => void) | null): void;
  setMcpRequestHandler(value: McpServerRequestHandler | null): void;
  setMcpUnregisterToolsChanged(value: (() => void) | null): void;
  setMcpUnregisterNotification(value: (() => void) | null): void;
  setLspManager(value: LspManager | null): void;
  setBrowserManager(value: import("@codepilot/browser/manager.js").BrowserSessionManager | null): void;
  setNetProxy(value: import("@codepilot/workspace/netProxy.js").RunningNetProxy | null): void;
  setMitmCa(value: import("@codepilot/workspace/mitmCa.js").MitmCa | null): void;
  setHooks(value: HookEngine): void;
}

export type LifecycleHost = PersistHost & LifecycleHostPart1 & LifecycleHostPart2 & LifecycleHostPart3 & LifecycleHostPart4 & LifecycleHostPart5;
