// Permissioned leaf-tool execution for nested calls (code_mode tools.call).
 // Same gates as the agent loop (mode → permission → PreToolUse → Zod →
 // execute → PostToolUse), without doom-loop / tool_started transcript noise.

import { randomUUID } from "node:crypto";
import type { AgentMode, PermissionDecision, PermissionRequest, PermissionResolution, ToolErrorInfo } from "../types.js";
import { filterToolsByMode } from "./modes.js";
import { PermissionEngine } from "../permissions/permissions.js";
import type { HookEngine } from "../hooks/hooks.js";
import { validateToolOutput, type ToolContext, type ToolDef, type ToolRegistry, type ToolResult } from "./types.js";
import { invocationForTool } from "./toolInvocation.js";

export interface LeafExecuteDeps {
  tools: ToolRegistry;
  mode: AgentMode;
  permissions: PermissionEngine;
  hooks?: HookEngine;
  onPermissionRequest?: (req: PermissionRequest) => Promise<PermissionResolution>;
  /** Base context (cwd, sandbox, artifacts, …) shared with the outer tool. */
  ctx: ToolContext;
  signal?: AbortSignal;
}

/**
 * Run a registered tool with full permission + hooks. Used for every nested
 * `code_mode` helper and `tools.call` so nested work shares the agent loop's
 * safety path (mode → permission → PreToolUse → execute → PostToolUse).
 */
export async function executeLeafTool(
  name: string,
  input: unknown,
  deps: LeafExecuteDeps,
): Promise<ToolResult> {
  const invocationId = `nested_${randomUUID()}`;
  const parentToolCallId = deps.ctx.toolCallId;
  const beganAt = Date.now();
  const invocationSource = invocationForTool(deps.tools.get(name));
  // For nested invocations these rows are the only execution ledger: there is
  // no separate model-visible tool_result. `started` is therefore a write-ahead
  // dispatch fact and must be durable before the tool body runs. Once execution
  // has started, terminal publication is likewise fail-closed: an execution whose
  // outcome cannot be recorded must not masquerade as a successful invocation.
  let executionStarted = false;
  const emitLifecycle = async (
    phase: "started" | "finished",
    outcome?: { ok: boolean; error?: ToolErrorInfo },
  ): Promise<void> => {
    if (!deps.ctx.emitEvent) return;
    await deps.ctx.emitEvent({
      type: "tool_invocation",
      invocationId,
      ...(parentToolCallId ? { parentToolCallId } : {}),
      name,
      phase,
      invocation: invocationSource,
      ...(outcome?.ok !== undefined ? { ok: outcome.ok } : {}),
      ...(outcome?.error ? { error: outcome.error } : {}),
      ...(phase === "finished" ? { durationMs: Date.now() - beganAt } : {}),
    });
  };
  const finish = async (result: ToolResult, error?: ToolErrorInfo): Promise<ToolResult> => {
    try {
      await emitLifecycle("finished", { ok: result.isError !== true, error });
    } catch (err) {
      // A pre-execution rejection (permission/hook/validation) had no side
      // effect; its audit row is valuable but not worth turning a safe denial
      // into an execution failure. After `started`, by contrast, the row is the
      // only terminal evidence and publication failure must propagate.
      if (executionStarted) throw err;
    }
    return result;
  };

  const tool = deps.tools.get(name);
  if (!tool) {
    return finish(
      { content: `unknown tool: ${name}`, isError: true },
      { code: "unknown_tool", retryable: false, origin: "runtime" },
    );
  }

  if (filterToolsByMode([tool], deps.mode).length === 0) {
    return finish(
      {
        content: `tool ${name} is not allowed in ${deps.mode} mode`,
        isError: true,
      },
      { code: "permission_denied", retryable: false, origin: "permission" },
    );
  }

  let effectiveInput: unknown = input ?? {};
  const check = deps.permissions.preflightDetailed(tool, effectiveInput);
  let decision: PermissionDecision = "allow";
  let denyFeedback: string | undefined;
  let denyFeedbackIsSystem = false;
  let permRecorded: string = "allow";
  let permScope: "once" | "session" | "project" | "auto" | "rule" = "once";
  let permReason: string | undefined;

  if (check.decision === "ask") {
    const permMode = deps.permissions.getMode();
    if (permMode === "dont-ask") {
      decision = "deny";
      permScope = "auto";
      permReason = "dont-ask mode";
      denyFeedback =
        `This session is configured to run without permission prompts (dont-ask mode). ` +
        `\`${name}\` has no matching allow rule, so it was refused.`;
      denyFeedbackIsSystem = true;
    } else if (!deps.onPermissionRequest) {
      decision = "deny";
      permReason = "no permission handler";
    } else {
      const reqId = `perm_${randomUUID()}`;
      const req = deps.permissions.buildRequest(reqId, tool, effectiveInput);
      await deps.permissions.enrichForDisplay(req, deps.ctx.cwd).catch(() => undefined);
      if (deps.hooks?.hasHooks("PermissionRequest")) {
        await deps.hooks
          .runPermissionRequest({
            tool: name,
            input: effectiveInput,
            requestId: reqId,
            reason: req.reason,
          })
          .catch(() => undefined);
      }
      let rawDecision: PermissionDecision | "abort" = "deny";
      try {
        const resolution = await deps.onPermissionRequest(req);
        if (typeof resolution === "string") {
          rawDecision = resolution;
        } else if (resolution.decision === "abort") {
          rawDecision = "abort";
        } else {
          rawDecision = "deny";
          denyFeedback = resolution.feedback;
        }
      } catch {
        rawDecision = "deny";
      }
      const persistExpand =
        rawDecision === "always" || rawDecision === "always-project";
      if (rawDecision === "always" || rawDecision === "always-project") {
        permRecorded = rawDecision;
        permScope = rawDecision === "always-project" ? "project" : "session";
        permReason =
          rawDecision === "always-project"
            ? "user always-project grant"
            : "user always (session) grant";
        const rule = req.networkDomain?.rule ?? PermissionEngine.suggestRule(tool, effectiveInput);
        if (req.sandboxEscalation) {
          deps.permissions.addSessionEscalationRule(rule);
        } else {
          deps.permissions.addSessionRule(rule, "allow");
          if (rawDecision === "always-project") {
            try {
              const { persistRule } = await import("../permissions/permissions.js");
              await persistRule(deps.ctx.cwd, rule, "allow", "repo");
            } catch {
              /* best-effort */
            }
          }
        }
        decision = "allow";
      } else if (rawDecision === "abort") {
        decision = "deny";
        permReason = "user deny & stop";
      } else {
        decision = rawDecision;
        permReason = rawDecision === "deny" ? "user deny" : "user allow";
      }
      if (
        decision === "allow" &&
        req.sandboxExpand &&
        deps.ctx.expandSandboxWritable
      ) {
        try {
          await deps.ctx.expandSandboxWritable(req.sandboxExpand.path, {
            persist: persistExpand,
          });
        } catch (err) {
          return finish(
            {
              content:
                `failed to expand sandbox writable path ` +
                `${req.sandboxExpand.path}: ${(err as Error).message}`,
              isError: true,
            },
            { code: "sandbox_denied", retryable: true, origin: "sandbox" },
          );
        }
      }
    }
  } else {
    decision = check.decision;
    permScope = "rule";
    permReason = check.reason;
  }

  if (permRecorded !== "always" && permRecorded !== "always-project") {
    permRecorded = decision;
  }
  if (deps.hooks?.hasHooks("PostPermissionDecision")) {
    await deps.hooks
      .runPostPermissionDecision({
        tool: name,
        decision: permRecorded,
        reason: permReason,
        scope: permScope,
        cause: check.provenance,
        input: effectiveInput,
      })
      .catch(() => undefined);
  }
  if (decision === "deny" && deps.hooks?.hasHooks("PermissionDenied")) {
    await deps.hooks
      .runPermissionDenied({
        tool: name,
        input: effectiveInput,
        reason: permReason,
        scope: permScope,
        cause: check.provenance,
      })
      .catch(() => undefined);
  }

  if (decision === "deny") {
    if (denyFeedback?.trim()) {
      return finish(
        {
          content: denyFeedbackIsSystem
            ? denyFeedback.trim()
            : `The user declined \`${name}\` and left this instruction: ${denyFeedback.trim()}`,
          isError: true,
        },
        { code: "permission_denied", retryable: false, origin: "user" },
      );
    }
    return finish(
      { content: `permission denied for tool ${name}`, isError: true },
      { code: "permission_denied", retryable: false, origin: "permission" },
    );
  }

  if (deps.hooks?.hasHooks("PreToolUse")) {
    const pre = await deps.hooks.runPreToolUse(name, effectiveInput);
    if (pre.action === "block") {
      return finish(
        {
          content: `blocked by PreToolUse hook: ${pre.reason}`,
          isError: true,
        },
        { code: "hook_blocked", retryable: false, origin: "hook" },
      );
    }
    if (pre.updatedInput !== undefined) effectiveInput = pre.updatedInput;
  }

  const safe = tool.inputSchema.safeParse(effectiveInput);
  if (!safe.success) {
    const issues = safe.error.issues
      .slice(0, 5)
      .map((i) => `  - ${i.path.join(".") || "<root>"}: ${i.message}`)
      .join("\n");
    return finish(
      {
        content: `invalid arguments for tool ${name}:\n${issues}`,
        isError: true,
      },
      { code: "validation_failed", retryable: true, origin: "runtime" },
    );
  }

  const nestedCtx: ToolContext = {
    ...deps.ctx,
    toolCallId: deps.ctx.toolCallId
      ? `${deps.ctx.toolCallId}:${name}`
      : `leaf_${name}`,
    signal: deps.signal ?? deps.ctx.signal,
  };

  await emitLifecycle("started");
  executionStarted = true;
  let result: ToolResult;
  let resultError: ToolErrorInfo | undefined;
  try {
    result = validateToolOutput(
      tool,
      await (tool as ToolDef).execute(safe.data as never, nestedCtx),
    );
    if (deps.hooks?.hasHooks("PostToolUse")) {
      const post = await deps.hooks
        .runPostToolUse(name, effectiveInput, result.content, result.isError === true)
        .catch(() => null);
      if (post) {
        let content = result.content;
        if (post.updatedResult !== undefined) content = post.updatedResult;
        if (post.feedback) content += `

[hook feedback]
${post.feedback}`;
        result = { ...result, content };
      }
    }
    if (result.isError === true && deps.hooks?.hasHooks("PostToolUseFailure")) {
      const fail = await deps.hooks
        .runPostToolUseFailure(name, effectiveInput, result.content)
        .catch(() => null);
      if (fail) {
        let content = result.content;
        if (fail.updatedResult !== undefined) content = fail.updatedResult;
        if (fail.feedback) content += `

[hook feedback]
${fail.feedback}`;
        result = { ...result, content };
      }
    }
  } catch (err) {
    let content = err instanceof Error ? err.message : String(err);
    if (deps.hooks?.hasHooks("PostToolUseFailure")) {
      const fail = await deps.hooks
        .runPostToolUseFailure(name, effectiveInput, content)
        .catch(() => null);
      if (fail) {
        if (fail.updatedResult !== undefined) content = fail.updatedResult;
        if (fail.feedback) content += `

[hook feedback]
${fail.feedback}`;
      }
    }
    result = { content, isError: true };
    resultError = { code: "tool_crash", retryable: true, origin: "tool" };
  }
  return finish(result, resultError);
}
