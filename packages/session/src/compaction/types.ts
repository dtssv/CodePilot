// Compaction host contract and cached precompute payload.

import type { CodepilotConfig } from "@codepilot/contracts/config.js";
import type { CompactionDiagnosticTrigger, Event } from "@codepilot/contracts/events.js";
import type { AgentMode } from "@codepilot/contracts/modes.js";
import type { HookEngine } from "@codepilot/hooks/hooks.js";
import type { ToolRegistry } from "@codepilot/kernel/types.js";
import type { CompactionResult } from "@codepilot/context/compaction.js";

/** Precomputed background-compaction cache: the sealed run result plus the
 * tail-tolerance metadata used to splice its prefix onto a live tail. */
export type PrecompactCache = {
  fingerprint: string;
  result: CompactionResult;
  /** Events the summary dropped (`result.droppedRange.to`); undefined when
   * the run dropped nothing, in which case only exact-fingerprint reuse
   * applies. */
  cutoff?: number | undefined;
  /** host.events.length at precompute time. */
  preLen: number;
  /** Type+id sequence hash of events[0:cutoff] at precompute time — stable
   * across pruning (which rewrites bodies, not identity), voided by any
   * mid-history compaction. */
  prefixHash: string;
  /** Verbatim-tail tokens at staging time. Refresh only after this grows. */
  tailTokens?: number | undefined;
  /** The compaction prefix (summary event + carried ledger/plan/pins) with
   * the precompute-era tail stripped: `result.events` minus the trailing
   * `preLen - cutoff` verbatim events. Spliced in front of the LIVE tail
   * on tail-tolerant reuse. */
  replacement: Event[];
} | null;
export interface CompactionEconomyHostPart1 {
  providerOverride?: import("@codepilot/contracts/chatProvider.js").ChatProvider | undefined;
  appendEvent(event: Event): void;
  id: string;
  cwd: string;
  config: CodepilotConfig;
  model: string;
  mode: AgentMode;
  events: readonly Event[];
  hooks: HookEngine;
  toolRegistry: ToolRegistry;
  sandboxResolution: unknown;
  title: string | null;
  disposed: boolean;
  compactionState: import("../compactionState.js").CompactionState;
  usageState: import("../usageState.js").UsageState;
  /** Background-summary failures since the last foreground compaction —
   * counted apart from compactFailStreak, which guards the foreground path. */
  precomputeFailures?: number | undefined;
}

export interface CompactionEconomyHostPart2 {
  memoryIndexDirty: boolean;
  memoryPipelineInFlight: boolean;
  recallSessionChars: number;
  setMemoryIndexDirty(value: boolean): void;
  setMemoryPipelineInFlight(value: boolean): void;
  setRecallSessionChars(value: number): void;
  cancelController: AbortController | null;
  systemPromptCache: {
    staticPrefix: string;
    stableContext?: string | undefined;
    full: string;
  } | null;
  advertisedToolNames: ReadonlySet<string>;
  activatedToolNames: ReadonlySet<string>;
  lastPersistedLinkId: string | undefined;
  redactPatterns: readonly import("@codepilot/trust/redact.js").RedactionPattern[];
  effectiveContextTokens(fallback: number): number;
  /** Learned media bounds for the active route, when any were recorded. */
  mediaBounds?: (() => import("@codepilot/contracts/provider.js").MediaBounds | undefined) | undefined;
  /** True while background jobs/subagents owned by this session are running. */
  hasActiveBackgroundWork?: (() => boolean) | undefined;
  maybeCompact(opts?: { force?: boolean | undefined; focus?: string | undefined; trigger?: CompactionDiagnosticTrigger | undefined }): Promise<void>;
  notify(e: Event): void;
  persistEvent?(e: Event): Promise<void>;
  meta: { setTitle(title: string): Promise<void> };
}

export type CompactionEconomyHost = CompactionEconomyHostPart1 & CompactionEconomyHostPart2;
