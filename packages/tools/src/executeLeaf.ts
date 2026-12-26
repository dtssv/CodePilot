// Permissioned leaf-tool execution for nested calls (code_mode tools.call).
 // Same gates as the agent loop (mode → permission → PreToolUse → Zod →
 // execute → PostToolUse), without doom-loop / tool_started transcript noise.

import type { LeafExecuteDeps } from "@codepilot/toolkernel/leafExecute.js";
export type { LeafExecuteDeps } from "@codepilot/toolkernel/leafExecute.js";
import { randomUUID } from "node:crypto";
import type { ToolErrorInfo } from "@codepilot/contracts/blocks.js";
import type { AgentMode } from "@codepilot/contracts/modes.js";
import type { PermissionDecision, PermissionRequest, PermissionResolution } from "@codepilot/contracts/permissions.js";
import type { PermissionDecisionAuditScope, PermissionDecisionAuditSource } from "@codepilot/contracts/events.js";
import { filterToolsByMode } from "@codepilot/toolkernel/modes.js";
import { PermissionEngine, permissionDenialContent } from "@codepilot/permissions/permissions.js";
import { buildPermissionDecisionEvent } from "@codepilot/permissions/permissionAudit.js";
import {
  alwaysAuditScope,
  alwaysPersistScope,
  describeInvalidResolution,
  isAlwaysGrant,
  normalizePermissionResolution,
  VALID_PERMISSION_RESOLUTIONS,
} from "@codepilot/contracts/permissionResolution.js";
import type { HookEngine } from "@codepilot/hooks/hooks.js";
import { invalidInputContent, validateToolOutput, type ToolContext, type ToolDef, type ToolRegistry, type ToolResult } from "@codepilot/toolkernel/types.js";
import { invocationForTool } from "@codepilot/toolkernel/toolInvocation.js";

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
  const auditPolicyVersion = deps.permissions.policyAuditRevision;
  let decision: PermissionDecision = "allow";
  let denyFeedback: string | undefined;
  let denyFeedbackIsSystem = false;
  let permRecorded: string = "allow";
  let permScope: PermissionDecisionAuditScope = "once";
  let permReason: string | undefined;
  let permSource: PermissionDecisionAuditSource = "policy";
  let handlerErrorReason: string | undefined;
  let grantedRules: string[] | undefined;

  if (check.decision === "ask") {
    const permMode = deps.permissions.getMode();
    if (permMode === "dont-ask") {
      decision = "deny";
      permScope = "auto";
      permSource = "mode";
      permReason = "dont-ask mode";
      denyFeedback =
        `This session is configured to run without permission prompts (dont-ask mode). ` +
        `\`${name}\` has no matching allow rule, so it was refused.`;
      denyFeedbackIsSystem = true;
    } else if (!deps.onPermissionRequest) {
      decision = "deny";
      permSource = "headless";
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
      permSource = "user";
      let rawDecision: PermissionDecision | "abort" = "deny";
      try {
        const answer = normalizePermissionResolution(await deps.onPermissionRequest(req));
        rawDecision = answer.abortTurn ? "abort" : answer.decision;
        if (answer.feedback !== undefined) denyFeedback = answer.feedback;
        if ("invalid" in answer) {
          permSource = "handler-error";
          handlerErrorReason = `invalid permission resolution: ${describeInvalidResolution(answer.invalid)}`;
        }
        if ("invalid" in answer && deps.ctx.emitEvent) {
          await Promise.resolve(deps.ctx.emitEvent({
            type: "system_notice",
            id: `perm_invalid_${randomUUID()}`,
            kind: "permission_resolution_invalid",
            text:
              `The permission handler returned an invalid resolution for \`${name}\` ` +
              `(${describeInvalidResolution(answer.invalid)}), so the call was denied. ` +
              `Valid resolutions are ${VALID_PERMISSION_RESOLUTIONS}.`,
            ts: Date.now(),
          })).catch(() => undefined);
        }
      } catch {
        rawDecision = "deny";
        permSource = "handler-error";
        handlerErrorReason = "permission handler failed";
      }
      const persistScope = rawDecision === "abort" ? undefined : alwaysPersistScope(rawDecision);
      const persistExpand = persistScope !== undefined;
      if (rawDecision !== "abort" && isAlwaysGrant(rawDecision)) {
        permRecorded = rawDecision;
        permScope = alwaysAuditScope(rawDecision);
        permReason =
          rawDecision === "always-project"
            ? "user always-project grant"
            : rawDecision === "always-user"
              ? "user always-user grant"
              : "user always (session) grant";
        // Record exactly the rules the approval card displayed. Network
        // fallback groups therefore vouch for every listed host, not only the
        // primary host that happened to anchor the card.
        const specialRule = req.networkDomain?.rule;
        const escalated = Boolean(req.sandboxEscalation);
        const modeSwitch =
          name === "suggest_mode" ||
          (name === "plan" && (effectiveInput as { action?: unknown } | null)?.action === "done");
        const rules = req.alwaysProposal?.rules.length
          ? [...req.alwaysProposal.rules]
          : specialRule || escalated || modeSwitch
            ? [specialRule ?? PermissionEngine.suggestRule(tool, effectiveInput)]
            : [];
        if (rules.length === 0) {
          permReason = "user allow (no grantable rule — always unavailable)";
        } else {
          grantedRules = [...rules];
        }
        if (rules.length === 0) {
          // allow-once downgrade; no durable grant exists to record.
        } else if (escalated) {
          for (const rule of rules) deps.permissions.addSessionEscalationRule(rule);
        } else {
          for (const rule of rules) deps.permissions.addSessionRule(rule, "allow");
          if (persistScope) {
            try {
              const { persistRule } = await import("@codepilot/permissions/permissions.js");
              for (const rule of rules) {
                await persistRule(deps.ctx.cwd, rule, "allow", persistScope);
              }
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
        permReason = rawDecision === "deny"
          ? handlerErrorReason ?? "user deny"
          : "user allow";
      }
      if (
        decision === "allow" &&
        req.sandboxExpand &&
        deps.ctx.expandSandboxWritable
      ) {
        try {
          await deps.ctx.expandSandboxWritable(req.sandboxExpand.path, {
            persist: persistExpand,
            ...(persistScope ? { persistScope } : {}),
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
    const ruleBacked = check.provenance.kind === "allow-rule" ||
      check.provenance.kind === "deny-rule" ||
      check.provenance.kind === "fallback-allow";
    permScope = ruleBacked ? "rule" : "policy";
    permSource = ruleBacked ? "rule" : "policy";
    permReason = check.reason;
  }

  if (permRecorded !== "always" && permRecorded !== "always-project" && permRecorded !== "always-user") {
    permRecorded = decision;
  }
  if (deps.ctx.emitEvent) {
    await deps.ctx.emitEvent(buildPermissionDecisionEvent({
      invocationId,
      ...(parentToolCallId ? { parentToolCallId } : {}),
      tool: name,
      decision: decision === "deny" ? "deny" : "allow",
      source: permSource,
      scope: permScope,
      ...(permReason ? { reason: permReason } : {}),
      cause: check.provenance,
      matrixStep: check.matrixStep,
      policyVersion: auditPolicyVersion,
      toolInput: effectiveInput,
      ...(grantedRules?.length ? { grantedRules } : {}),
    }));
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
      { content: permissionDenialContent(name, permScope, permReason), isError: true },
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
    return finish(
      {
        content: invalidInputContent(name, safe.error.issues, effectiveInput),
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
