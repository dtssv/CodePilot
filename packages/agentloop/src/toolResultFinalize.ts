// Post-execution result finalization: PostToolUse / PostToolUseFailure hook
// rewriting and the backstop output envelope. Lives outside agent-tools to
// keep the scheduler focused on scheduling.

import type { HookEngine } from "@codepilot/hooks/hooks.js";
import type { ToolContext } from "@codepilot/kernel/types.js";
import { backstopToolOutput } from "@codepilot/kernel/backstop.js";

interface FinalizeDeps {
  hooks?: HookEngine | undefined;
  ctx: ToolContext;
}

/** Apply every post-execution rewrite to a tool result's text, in order:
 * PostToolUse replace/append → failure hooks → the backstop envelope.
 * Stall detectors emit signals only; they never rewrite tool bodies. */
export async function finalizeToolResultText(
  deps: FinalizeDeps,
  tc: { name: string; id: string; input: unknown },
  effectiveInput: unknown,
  result: { isError?: boolean | undefined },
  contentIn: string,
  artifactRefIn: string | undefined,
): Promise<{ content: string; artifactRef: string | undefined }> {
  let content = contentIn;
  let artifactRef = artifactRefIn;
  const { hooks, ctx } = deps;

  // PostToolUse hooks: a hook may REPLACE the result text (redact/sanitize),
  // and/or append feedback for the model. Replacement happens first so
  // feedback is appended to the rewritten text.
  if (hooks?.hasHooks("PostToolUse")) {
    const post = await hooks!.runPostToolUse(tc.name, effectiveInput, content, result.isError === true);
    if (post.updatedResult !== undefined) content = post.updatedResult;
    if (post.feedback) content += `\n\n[hook feedback]\n${post.feedback}`;
  }
  if (result.isError === true && hooks?.hasHooks("PostToolUseFailure")) {
    const fail = await hooks!.runPostToolUseFailure(tc.name, effectiveInput, content).catch(() => null);
    if (fail) {
      if (fail.updatedResult !== undefined) content = fail.updatedResult;
      if (fail.feedback) content += `\n\n[hook feedback]\n${fail.feedback}`;
    }
  }
  ({ content, artifactRef } = await backstopToolOutput(ctx, content, artifactRef, `${tc.name}-${tc.id}-output`));

  return { content, artifactRef };
}
