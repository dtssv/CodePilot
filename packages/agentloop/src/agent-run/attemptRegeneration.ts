// Regeneration preparation for failed attempts: audit superseded streamed
// calls, discard only unstarted work, drop the discarded partial output, and
// build the replacement send view in one ordered operation.

import type { ImageAttachment, ToolUseBlock } from "@codepilot/contracts/blocks.js";
import type { ProviderMessage } from "@codepilot/contracts/chatProvider.js";
import type { Event } from "@codepilot/contracts/events.js";
import type { AgentDeps } from "@codepilot/agentkernel/types.js";
import { buildProviderMessages } from "../agent-messages.js";
import { emitSupersededInvocationAudit } from "./attemptSealing.js";
import type { RunTranscriptState } from "./transcriptState.js";

interface AttemptRegenerationBaseParams {
  deps: AgentDeps;
  emit: (e: Event) => Promise<void>;
  toolCallIds: readonly string[];
  toolCalls: readonly ToolUseBlock[];
  discardScheduler: () => Promise<void>;
  dropDiscardedPartial: () => void;
  transcript: RunTranscriptState;
  userText: string;
  userImages?: ImageAttachment[];
  contextBudget?: number;
  maxUnfoldedToolResults?: number;
  foldStubMemo?: Map<string, string>;
}

interface AttemptRegenerationOptions {
  hardBudget: number;
  maxUnfoldedToolResults?: number;
  dropImages?: boolean;
  dropReasoning?: boolean;
}

/** Bind the invariant parts of one failed attempt's regeneration. The returned
 * operation is ordered: terminal audit rows, scheduler discard, partial-output
 * removal, then replacement send-view construction. Null means preparation
 * failed and the caller must use ordinary failure handling. */
export function createAttemptRegenerationPreparer(
  base: AttemptRegenerationBaseParams,
): (opts: AttemptRegenerationOptions) => Promise<ProviderMessage[] | null> {
  return async (opts) => {
    try {
      await emitSupersededInvocationAudit({
        toolCallIds: base.toolCallIds,
        toolCalls: base.toolCalls,
        deps: base.deps,
        emit: base.emit,
      });
      await base.discardScheduler();
      base.dropDiscardedPartial();
      const maxUnfoldedToolResults = opts.maxUnfoldedToolResults ?? base.maxUnfoldedToolResults;
      return buildProviderMessages(
        base.transcript.history,
        base.transcript.produced,
        base.userText,
        base.userImages,
        {
          ...(base.contextBudget !== undefined ? { contextBudget: base.contextBudget } : {}),
          hardBudget: opts.hardBudget,
          ...(maxUnfoldedToolResults !== undefined ? { maxUnfoldedToolResults } : {}),
          ...(base.foldStubMemo ? { stubMemo: base.foldStubMemo } : {}),
          ...(opts.dropImages ? { dropImages: true } : {}),
          ...(opts.dropReasoning ? { dropReasoning: true } : {}),
        },
      );
    } catch {
      return null;
    }
  };
}
