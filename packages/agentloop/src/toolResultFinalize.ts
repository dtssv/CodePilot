// Post-execution result finalization: doom-loop warnings, PostToolUse /
// PostToolUseFailure hook rewriting, and the backstop output envelope. Lives
// outside agent-tools so the scheduler file keeps shrinking (ws7 gate).

import { DoomLoopDetector } from "@codepilot/agentkernel/doomLoop.js";
import type { HookEngine } from "@codepilot/hooks/hooks.js";
import type { ToolContext } from "@codepilot/toolkernel/types.js";
import { backstopToolOutput } from "@codepilot/toolkernel/backstop.js";

interface FinalizeDeps {
  hooks?: HookEngine;
  doomLoop?: DoomLoopDetector;
  doomLoopPreWarn?: string;
  ctx: ToolContext;
}

/** Apply every post-execution rewrite to a tool result's text, in order:
 * doom-loop warning prepend → PostToolUse replace/append → failure hooks →
 * the backstop envelope. Returns the final content and artifact ref. */
export async function finalizeToolResultText(
  deps: FinalizeDeps,
  tc: { name: string; id: string; input: unknown },
  effectiveInput: unknown,
  result: { isError?: boolean },
  contentIn: string,
  artifactRefIn: string | undefined,
): Promise<{ content: string; artifactRef: string | undefined }> {
  let content = contentIn;
  let artifactRef = artifactRefIn;
  const { hooks, doomLoop, doomLoopPreWarn, ctx } = deps;

 // Doom-loop warning (post-execution). Do NOT call doomLoop.check again —
    // the pre-execution check already recorded this call. Peek the current
    // count without incrementing to decide whether to warn.
    if (doomLoop) {
      const count = doomLoop.peekCount(tc.name, tc.input);
      if (count >= DoomLoopDetector.WARN_THRESHOLD) {
        content = `[doom_loop warning: you've called ${tc.name} with this exact input ${count} times. If previous calls didn't help, STOP and try a different approach.]\n\n${content}`;
      } else if (doomLoopPreWarn) {
        content = `[${doomLoopPreWarn}]\n\n${content}`;
      }
    }
 // PostToolUse hooks: a hook may REPLACE the result text (redact/sanitize),
 // and/or append feedback for the model. Replacement happens first so
 // feedback is appended to the rewritten text.
    if (hooks?.hasHooks("PostToolUse")) {
      const post = await hooks!.runPostToolUse(
        tc.name,
        effectiveInput,
        content,
        result.isError === true,
      );
      if (post.updatedResult !== undefined) content = post.updatedResult;
      if (post.feedback) content += `\n\n[hook feedback]\n${post.feedback}`;
    }
    if (result.isError === true && hooks?.hasHooks("PostToolUseFailure")) {
      const fail = await hooks!
        .runPostToolUseFailure(tc.name, effectiveInput, content)
        .catch(() => null);
      if (fail) {
        if (fail.updatedResult !== undefined) content = fail.updatedResult;
        if (fail.feedback) content += `\n\n[hook feedback]\n${fail.feedback}`;
      }
    }
    ({ content, artifactRef } = await backstopToolOutput(
      ctx,
      content,
      artifactRef,
      `${tc.name}-${tc.id}-output`,
    ));

  return { content, artifactRef };
}
