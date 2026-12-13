import { interpretDecision } from "./hooks-handlers.js";
import { hookLabel, type PreHookResult, type PostHookResult } from "./hookEvents.js";
import { HookEventContext } from "./hookEventContext.js";

export class HookToolEvents {
  constructor(private readonly ctx: HookEventContext) {}

 /** Run PreToolUse hooks. First blocking hook wins. A hook may also
 * rewrite the tool input via JSON `{"updatedInput": {...}}`. */
  async runPreToolUse(
    toolName: string,
    input: unknown,
  ): Promise<PreHookResult> {
    const warnings: string[] = [];
    let current = input;
    let updated: unknown | undefined;
    for (const h of this.ctx.matching("PreToolUse", toolName, { tool: toolName })) {
      const r = await this.ctx.runner.runHook(h, {
        event: "PreToolUse",
        tool: toolName,
        input: current,
        cwd: this.ctx.cwd,
      });
      const decision = interpretDecision(r);
      if (decision.action === "block") {
        return {
          action: "block",
          reason:
            decision.reason ?? `blocked by PreToolUse hook (${hookLabel(h)})`,
          warnings,
        };
      }
      // fail-closed: a hook that crashed, timed out, was not trusted, or
      // emitted non-empty invalid JSON must block instead of silently
      // allowing the tool. Empty stdout is a normal "no opinion" allow.
      const failureDetail = HookEventContext.classifyFailure(r);
      if (failureDetail !== null && this.ctx.failClosedFor(h, "PreToolUse")) {
        const reason = `PreToolUse hook "${hookLabel(h)}" ${failureDetail} (failClosed)`;
        warnings.push(reason);
        return { action: "block", reason, warnings };
      }
      if (decision.updatedInput !== undefined && updated === undefined) {
        // Audit BEFORE applying: the rewrite is the security-relevant fact.
        // The original proposal is already in the transcript (assistant
        // tool_use); this row is the only record of what the hook turned it
        // into. Input-bearing by purpose — capped previews, truncation marked.
        this.ctx.runner.emitRewriteAudit(h, "PreToolUse", toolName, "input", current, decision.updatedInput);
        updated = decision.updatedInput;
        current = updated;
      }
      if (r.code !== 0 && r.code !== null) {
        warnings.push(
          `PreToolUse hook "${hookLabel(h)}" exited ${r.code}: ${r.stderr.trim()}`,
        );
      }
      if (r.timedOut)
        warnings.push(`PreToolUse hook "${hookLabel(h)}" timed out`);
    }
    return { action: "allow", updatedInput: updated, warnings };
  }

 /**
  * Run PostToolUse hooks. Appends stdout feedback to the result; a hook may
  * REPLACE the result via `{"updatedResult":"…"}` (first wins, later hooks see
  * the rewritten text; feedback still appends on top). Rewritten text ≤ 50k.
  */
  async runPostToolUse(
    toolName: string,
    input: unknown,
    result: string,
    isError: boolean,
  ): Promise<PostHookResult> {
    const warnings: string[] = [];
    const feedback: string[] = [];
    let current = result;
    let updatedResult: string | undefined;
    for (const h of this.ctx.matching("PostToolUse", toolName, { tool: toolName })) {
      const r = await this.ctx.runner.runHook(h, {
        event: "PostToolUse",
        tool: toolName,
        input,
        result: current.slice(0, 50_000),
        isError,
        cwd: this.ctx.cwd,
      });
      const decision = interpretDecision(r);
      if (decision.updatedResult !== undefined && updatedResult === undefined) {
        this.ctx.runner.emitRewriteAudit(h, "PostToolUse", toolName, "result", current, decision.updatedResult);
        updatedResult = decision.updatedResult.slice(0, 50_000);
        current = updatedResult;
      }
      if (decision.feedback) feedback.push(decision.feedback);
      else if (r.stdout.trim() && decision.updatedResult === undefined) {
        feedback.push(r.stdout.trim());
      }
      if (r.code !== 0 && r.code !== null) {
        warnings.push(
          `PostToolUse hook "${hookLabel(h)}" exited ${r.code}: ${r.stderr.trim()}`,
        );
      }
      if (r.timedOut)
        warnings.push(`PostToolUse hook "${hookLabel(h)}" timed out`);
    }
    return { feedback: feedback.join("\n") || undefined, updatedResult, warnings };
  }
  /**
   * Fires after a tool finishes with an error (failed result or thrown).
   * Matcher: tool name. Observational; hooks may append feedback or replace
   * the error text shown to the model (first `updatedResult` wins).
   */
  async runPostToolUseFailure(
    toolName: string,
    input: unknown,
    result: string,
  ): Promise<PostHookResult> {
    const warnings: string[] = [];
    const feedback: string[] = [];
    let current = result;
    let updatedResult: string | undefined;
    for (const h of this.ctx.matching("PostToolUseFailure", toolName, {
      tool: toolName,
    })) {
      const r = await this.ctx.runner.runHook(h, {
        event: "PostToolUseFailure",
        tool: toolName,
        input,
        result: current.slice(0, 50_000),
        isError: true,
        cwd: this.ctx.cwd,
      });
      const decision = interpretDecision(r);
      if (decision.updatedResult !== undefined && updatedResult === undefined) {
        updatedResult = decision.updatedResult.slice(0, 50_000);
        current = updatedResult;
      }
      if (decision.feedback) feedback.push(decision.feedback);
      else if (r.stdout.trim() && decision.updatedResult === undefined) {
        feedback.push(r.stdout.trim());
      }
      if (r.code !== 0 && r.code !== null) {
        warnings.push(
          `PostToolUseFailure hook "${hookLabel(h)}" exited ${r.code}: ${r.stderr.trim()}`,
        );
      }
      if (r.timedOut) {
        warnings.push(`PostToolUseFailure hook "${hookLabel(h)}" timed out`);
      }
    }
    return { feedback: feedback.join("\n") || undefined, updatedResult, warnings };
  }
}
