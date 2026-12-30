// CompactHost contract and active-work snapshotting at checkpoint commit time.

import type { HookEngine } from "@codepilot/hooks/hooks.js";
import type { ChatProvider } from "@codepilot/contracts/chatProvider.js";
import type { ToolRegistry } from "@codepilot/kernel/types.js";
import type { CodepilotConfig } from "@codepilot/contracts/config.js";
import type { CompactionActiveWork, CompactionDiagnosticTrigger, Event } from "@codepilot/contracts/events.js";
import type { AgentMode } from "@codepilot/contracts/modes.js";
import type { CompactionResult } from "@codepilot/context/compaction.js";
import { ACTIVE_WORK_ITEM_CAP, ACTIVE_WORK_TEXT_CHARS, visibleHistory } from "@codepilot/context/compaction.js";
import { listJobs } from "@codepilot/tools/bashJobs.js";
import { mergeLiveBackgroundSubagentJobs, projectBackgroundSubagentJobs } from "@codepilot/subagent/backgroundJobs.js";
import type { BackgroundSubagentMeta } from "@codepilot/subagent/subagentJobs.js";
import { redactSecrets, type RedactionPattern } from "@codepilot/trust/redact.js";

type SystemPromptCache = {
  staticPrefix: string;
  dynamicSuffix: string;
  full: string;
  stableContext?: string | undefined;
  volatileSuffix?: string | undefined;
} | null;
export interface CompactHostPart1 {
  id: string;
  disposed: boolean;
  model: string;
  config: CodepilotConfig;
  events: readonly Event[];
  appendEvent(event: Event): void;
  setEvents(value: Event[]): void;
  persisted: readonly Event[];
  usageState: import("../usageState.js").UsageState;
  compactionState: import("../compactionState.js").CompactionState;
  systemPromptCache: SystemPromptCache;
  toolRegistry: ToolRegistry;
  /** Session-monotonic wire tool names (prompt-cache stability). */
  advertisedToolNames: ReadonlySet<string>;
  activatedToolNames: ReadonlySet<string>;
  mode: AgentMode;
  providerOverride: ChatProvider | undefined;
}

export interface CompactHostPart2 {
  hooks: HookEngine;
  maybeCompact(opts?: { force?: boolean | undefined; focus?: string | undefined; trigger?: CompactionDiagnosticTrigger | undefined }): Promise<void>;
  runCompaction(trigger: number, force: boolean, extraInstructions?: string, hasFocus?: boolean, mustShrink?: boolean): Promise<CompactionResult>;
  persistEvent(e: Event): Promise<void>;
  notify(e: Event): void;
  rebuildSystemPrompt(opts?: { scope?: "full" | "volatile" | undefined }): Promise<void>;
  /** One-shot guard for the unknown-window auto-compaction-off notice. */
  unknownWindowNoticeSent?: boolean | undefined;
  loadCompactInstructions(): Promise<string | undefined>;
  restoreDroppedFiles(dropped: Event[], retained: Event[], window: number): Promise<string>;
  recordCompactionFailure(trigger: number, reason: string, force: boolean): void;
  tripAutoCompactBreaker(reason: string, detail: { streak: number; before: number; after: number }): void;
  /** Clear session-scoped learned media caps after compaction shrinks history. */
  clearMediaLimits?: (() => void) | undefined;
  /** Learned media bounds for the active route, when any were recorded. */
  mediaBounds?: (() => import("@codepilot/contracts/provider.js").MediaBounds | undefined) | undefined;
  /** Workspace key for the bash-job registry. Optional only so narrow test
   * doubles can exercise compaction without job machinery. */
  cwd?: string | undefined;
  /** Process-local background-subagent registry; merged over the durable
   * projection when a checkpoint snapshot is taken. */
  backgroundSubagents?: { list(): BackgroundSubagentMeta[] } | undefined;
  redactPatterns?: readonly RedactionPattern[] | undefined;
}

export type CompactHost = CompactHostPart1 & CompactHostPart2;

function activeWorkText(text: string, patterns: readonly RedactionPattern[] | undefined): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  const redacted = redactSecrets(oneLine, patterns);
  return redacted.length <= ACTIVE_WORK_TEXT_CHARS ? redacted : `${redacted.slice(0, ACTIVE_WORK_TEXT_CHARS - 1)}…`;
}

/** Snapshot side-effect owners at checkpoint-commit time. Bash jobs are
 * limited to the compacting session and its running subagents so another
 * session sharing the cwd cannot leak across a trust boundary. */
export function collectCompactionActiveWork(
  host: Pick<CompactHost, "id" | "persisted" | "cwd" | "backgroundSubagents" | "redactPatterns">,
): CompactionActiveWork | undefined {
  const liveSubagents = host.backgroundSubagents?.list() ?? [];
  const allSubagentJobs = mergeLiveBackgroundSubagentJobs(projectBackgroundSubagentJobs(visibleHistory(host.persisted)), liveSubagents);
  const subagentJobs = allSubagentJobs.filter((job) => job.status === "running");
  const subagents = subagentJobs.slice(0, ACTIVE_WORK_ITEM_CAP).map((job) => ({
    sessionId: job.sessionId,
    objective: activeWorkText(job.objective, host.redactPatterns),
    ...(job.parentToolCallId ? { parentToolCallId: job.parentToolCallId } : {}),
    ...(job.runSeq !== undefined ? { runSeq: job.runSeq } : {}),
    ...(job.startedAt !== undefined ? { startedAt: job.startedAt } : {}),
    status: "running" as const,
  }));

  // A subagent can exit while a shell job it spawned keeps running. Ownership
  // is therefore accepted from every subagent that belongs to this session,
  // not just still-running ones; the job itself is the active side effect.
  const ownerIds = new Set([host.id, ...allSubagentJobs.map((job) => job.sessionId)]);
  const backgroundJobs = (host.cwd ? listJobs(host.cwd) : [])
    .filter((job) => job.status === "running" && job.ownerSessionId !== undefined && ownerIds.has(job.ownerSessionId))
    .sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt) || a.id.localeCompare(b.id))
    .slice(0, ACTIVE_WORK_ITEM_CAP)
    .map((job) => ({
      id: job.id,
      command: activeWorkText(job.displayCommand ?? job.command, host.redactPatterns),
      ...(job.ownerSessionId ? { ownerSessionId: job.ownerSessionId } : {}),
      ...(job.startedAt ? { startedAt: job.startedAt } : {}),
      status: "running" as const,
    }));

  if (backgroundJobs.length === 0 && subagents.length === 0) return undefined;
  return {
    ...(backgroundJobs.length > 0 ? { backgroundJobs } : {}),
    ...(subagents.length > 0 ? { subagents } : {}),
  };
}
