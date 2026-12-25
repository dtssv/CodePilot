// Shared host shape for session lifecycle modules. Kept separate so init,
// crash recovery, reload, and teardown can share the same structural contract
// without importing one another's implementations.

import type { HookEngine } from "@codepilot/hooks/hooks.js";
import type { AuditLogger } from "@codepilot/telemetry/audit.js";
import type { RedactionPattern } from "@codepilot/trust/redact.js";
import type { McpManager } from "@codepilot/mcp/mcp.js";
import type { McpServerRequestHandler } from "@codepilot/mcp/mcp-types.js";
import type { SkillToolHandle } from "@codepilot/tools/skill.js";
import type { BackgroundSubagentRegistry } from "../tools/index.js";
import type { ArtifactStore } from "@codepilot/workspace/artifacts.js";
import type { CodepilotConfig } from "@codepilot/contracts/config.js";
import type { Event, FollowUpItem, InterruptedRunInfo } from "@codepilot/contracts/events.js";
import type { SessionOptions } from "@codepilot/contracts/session.js";
import type { ResolvedSandbox } from "@codepilot/sandbox/sandbox.js";
import type { PersistentShell } from "@codepilot/sandbox/persistentShell.js";
import type { LspManager } from "@codepilot/workspace/lsp.js";
import type { CheckpointHook } from "@codepilot/context/checkpoints.js";
import type { SessionLease } from "@codepilot/session-store/sessionLock.js";
import type { BoundedSinkQueue } from "@codepilot/session-store/sink.js";
import type { SteeringItem } from "./session-steer.js";
import type { PersistHost } from "./session-rehydrate.js";

export type LifecycleHost = PersistHost & {
  disposed: boolean;
  readOnly: boolean;
  /** The session's active agent runtime — plugin-owned instances carry a
   * dispose contract (workers/timers) the teardown path must honor. Lazily
   * resolved at the first prompt, so null is the common teardown case. */
  runtime: import("@codepilot/agentloop/runtime.js").AgentRuntime | null;
  lockIdentity?: SessionOptions["lockIdentity"];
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
  pluginAgentDirs: string[];
  pluginSkillDirs: string[];
  skillToolHandle: SkillToolHandle | null;
  checkpointHook: CheckpointHook | null;
  jobListeners: Array<() => void>;
  listeners: Set<(e: Event) => void>;
  auditLogger: AuditLogger | null;
  interruptedRecovery?: InterruptedRunInfo;
  followUpQueue: FollowUpItem[];
  claimedFollowUps: import("@codepilot/contracts/events.js").ClaimedFollowUpItem[];
  steeringQueue: SteeringItem[];
  claimedSteering: import("./session-steer.js").ClaimedSteeringItem[];
  persistInbox(): void;
  nextAdmissionSeq(): number;
  ensureAdmissionSeqFloor(seq: number): void;
  backgroundSubagents: BackgroundSubagentRegistry;
  pendingCheckpoint: Promise<void> | null;
  eventSink: BoundedSinkQueue | undefined;
  lspManager: LspManager | null;
  browserManager: import("@codepilot/browser/manager.js").BrowserSessionManager | null;
  netProxy: import("@codepilot/workspace/netProxy.js").RunningNetProxy | null;
  mitmCa: import("@codepilot/workspace/mitmCa.js").MitmCa | null;
  persistentShell: PersistentShell | null;
  /** Development-time plugin file watcher — present only when the session
   * opted in via `pluginWatch`. Close on dispose; never blocks teardown. */
  pluginWatcher: { close(): Promise<void> } | null;
  artifacts: ArtifactStore;
  sandboxResolution: ResolvedSandbox;
  config: CodepilotConfig;
  onMcpOpenAuthUrl?: SessionOptions["onMcpOpenAuthUrl"];
  onMcpServerRequest?: SessionOptions["onMcpServerRequest"];
  loadFromDisk(): Promise<void>;
  rebuildSystemPrompt(opts?: { scope?: "full" | "volatile" }): Promise<void>;
  steerSystem(text: string): void;
  emitSystemNotice(input: { id: string; kind: string; text: string }): void;
  systemCompletionWakePending: boolean;
  persistEvent(ev: Event): Promise<void>;
  lifecycle: Pick<import("./sessionDomains.js").SessionLifecycleDomain, "canResumeInterrupted" | "resumeInterrupted" | "cancel">;
  turns: Pick<import("./sessionDomains.js").SessionTurnsDomain, "isBusy" | "queueSystemCompletionWake">;
  deliverBackgroundCompletion(meta: import("../tools/index.js").BackgroundSubagentMeta): void;
  notify(e: Event): void;
  cancelCacheWarm(): void;
  cancelPrecompact(): void;
};
