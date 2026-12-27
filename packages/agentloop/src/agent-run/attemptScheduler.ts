// Per-attempt tool scheduler construction: parallel-safety derives from the
// current registry, execution rides the exec ledger, and settlement reports
// the still-in-flight remainder to the host.

import type { ToolUseBlock } from "@codepilot/contracts/blocks.js";
import type { Event } from "@codepilot/contracts/events.js";
import type { AgentMode } from "@codepilot/contracts/modes.js";
import type { ReviewEvidence } from "@codepilot/permissions/permissionClassifier.js";
import type { DoomLoopDetector } from "@codepilot/kernel/doomLoop.js";
import type { AgentDeps } from "@codepilot/kernel/agentTypes.js";
import { effectiveToolInterrupt } from "@codepilot/kernel/types.js";
import { runOneTool } from "../agentTools.js";
import { hasUnparsedInput } from "../agentResume.js";
import { ToolScheduler, cancelledExclusiveStub, parallelSafeFromTools, sideEffectsFromTools } from "../toolScheduler.js";
import { withExecLedger, type ExecLedger } from "./execLedger.js";

/** Constructed fresh each attempt — the settled-id set and the tool-call
 * array it closes over are scoped to exactly one attempt's lifetime.
 * Incomplete JSON args must wait for the sealed finish reason so awaitAll
 * can emit TRUNCATED_CALL vs MALFORMED_CALL — never execute. Write/execute
 * calls never overlap the stream either; that invariant lives in the
 * scheduler mechanism itself (canStart hard rule), so a batch carries no
 * write side effects unless it sealed. */
export function createAttemptScheduler(
  deps: AgentDeps,
  execLedger: ExecLedger | undefined,
  emit: (e: Event) => Promise<void>,
  emitAux: (e: Event) => Promise<void>,
  agentMode: AgentMode,
  doomLoop: DoomLoopDetector | undefined,
  reviewEvidence: (() => ReviewEvidence) | undefined,
  toolCalls: ToolUseBlock[],
): ToolScheduler {
  const settledIds = new Set<string>();
  return new ToolScheduler({
    isParallelSafe: parallelSafeFromTools((name) => deps.tools.get(name)),
    hasSideEffects: sideEffectsFromTools((name) => deps.tools.get(name)),
    mayEarlyStart: (tc) => !hasUnparsedInput(tc),
    isNonExecutable: (tc) => hasUnparsedInput(tc),
    interruptForTool: (tc) => effectiveToolInterrupt(deps.tools.get(tc.name)),
    maxConcurrency: deps.config.maxToolConcurrency,
    cancelPendingExclusivesOnFailure: cancelledExclusiveStub(),
    run: (tc, signal) => withExecLedger(execLedger, (c) => runOneTool(c, deps, emit, agentMode, doomLoop, signal, reviewEvidence))(tc),
    onSettled: (tc) => {
      settledIds.add(tc.id);
      // Notify UI of remaining in-flight tools while keeping batch-level
      // redaction and result budget intact until awaitAll completes.
      const remaining = toolCalls.filter((c) => !settledIds.has(c.id)).map((c) => c.name);
      if (remaining.length > 0) {
        void emitAux({
          type: "activity",
          phase: "tools",
          since: Date.now(),
          tools: remaining,
        });
      }
    },
  });
}
