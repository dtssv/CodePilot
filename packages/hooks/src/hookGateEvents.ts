import { interpretDecision } from "./hooks-handlers.js";
import { hookLabel, type PreHookResult, type UserPromptHookResult } from "./hookEvents.js";
import { HookEventContext } from "./hookEventContext.js";

export class HookGateEvents {
  constructor(private readonly ctx: HookEventContext) {}

 /**
 * Run UserPromptSubmit hooks. The first hook that returns a rewritten
 * prompt wins; subsequent hooks see the rewritten text. A blocking hook
 * stops the prompt from reaching the model.
 */
  async runUserPromptSubmit(prompt: string): Promise<UserPromptHookResult> {
    const warnings: string[] = [];
    let current = prompt;
    let rewritten: string | undefined;
    for (const h of this.ctx.matching("UserPromptSubmit", "*", {})) {
      const r = await this.ctx.runner.runHook(h, {
        event: "UserPromptSubmit",
        prompt: current,
        cwd: this.ctx.cwd,
      });
      const decision = interpretDecision(r);
      if (decision.action === "block") {
        return {
          action: "block",
          reason:
            decision.reason ??
            `blocked by UserPromptSubmit hook (${hookLabel(h)})`,
          warnings,
        };
      }
      const upsFailure = HookEventContext.classifyFailure(r);
      if (upsFailure !== null && this.ctx.failClosedFor(h, "UserPromptSubmit")) {
        const reason = `UserPromptSubmit hook "${hookLabel(h)}" ${upsFailure} (failClosed)`;
        warnings.push(reason);
        return { action: "block", reason, warnings };
      }
      if (decision.rewrittenPrompt !== undefined && rewritten === undefined) {
        rewritten = decision.rewrittenPrompt;
        current = rewritten;
      }
      if (r.code !== 0 && r.code !== null) {
        warnings.push(
          `UserPromptSubmit hook "${hookLabel(h)}" exited ${r.code}: ${r.stderr.trim()}`,
        );
      }
      if (r.timedOut)
        warnings.push(`UserPromptSubmit hook "${hookLabel(h)}" timed out`);
    }
    return { action: "allow", rewrittenPrompt: rewritten, warnings };
  }

 /** Run PreCompact hooks. A blocking hook stops compaction. */
  async runPreCompact(
    trigger: "manual" | "auto",
    customInstructions?: string,
  ): Promise<PreHookResult> {
    const warnings: string[] = [];
    const extra: string[] = [];
    for (const h of this.ctx.matching("PreCompact", trigger, { trigger })) {
      const r = await this.ctx.runner.runHook(h, {
        event: "PreCompact",
        trigger,
        custom_instructions: customInstructions,
        cwd: this.ctx.cwd,
      });
      const decision = interpretDecision(r);
      if (decision.action === "block") {
        return {
          action: "block",
          reason:
            decision.reason ?? `blocked by PreCompact hook (${hookLabel(h)})`,
          warnings,
        };
      }
      const pcFailure = HookEventContext.classifyFailure(r);
      if (pcFailure !== null && this.ctx.failClosedFor(h, "PreCompact")) {
        const reason = `PreCompact hook "${hookLabel(h)}" ${pcFailure} (failClosed)`;
        warnings.push(reason);
        return { action: "block", reason, warnings };
      }
      if (typeof decision.additionalInstructions === "string") {
        const trimmed = decision.additionalInstructions.trim();
        if (trimmed.length > 0) extra.push(trimmed);
      }
      if (r.code !== 0 && r.code !== null) {
        warnings.push(
          `PreCompact hook "${hookLabel(h)}" exited ${r.code}: ${r.stderr.trim()}`,
        );
      }
      if (r.timedOut) warnings.push(`PreCompact hook "${hookLabel(h)}" timed out`);
    }
    return {
      action: "allow",
      warnings,
      additionalInstructions: extra.length > 0 ? extra.join("\n\n") : undefined,
    };
  }
 /**
   * Run SubagentStop hooks (matcher: agent_type). First blocking hook wins
   * (exit 2 or `{"decision":"block","reason":"..."}`), same contract as Stop.
   */
  async runSubagentStop(
    agentType: string,
    conclusion: string,
    extra: Record<string, unknown> = {},
  ): Promise<PreHookResult> {
    const warnings: string[] = [];
    const payload = {
      agent_type: agentType,
      conclusion: conclusion.slice(0, 50_000),
      ...extra,
    };
    const hooks = this.ctx.matching("SubagentStop", agentType, payload);
    if (hooks.length === 0) {
      return { action: "allow", warnings };
    }
    for (const h of hooks) {
      const r = await this.ctx.runner.runHook(h, {
        event: "SubagentStop",
        cwd: this.ctx.cwd,
        ...payload,
      });
      const decision = interpretDecision(r);
      if (decision.action === "block") {
        return {
          action: "block",
          reason:
            decision.reason ??
            (r.stderr.trim() ||
              `blocked by SubagentStop hook (${hookLabel(h)})`),
          warnings,
        };
      }
      if (r.code !== 0 && r.code !== null && r.code !== 2) {
        warnings.push(
          `SubagentStop hook "${hookLabel(h)}" exited ${r.code}: ${r.stderr.trim()}`,
        );
      }
      if (r.timedOut) warnings.push(`SubagentStop hook timed out`);
    }
    return { action: "allow", warnings };
  }
  /**
   * Run Stop hooks at the end of a prompt. First blocking hook wins (exit 2
   * or `{"decision":"block"}`); no hooks → allow. Payload should include
   * `stop_hook_active` so handlers avoid unresolvable loops.
   */
  async runStop(payload: Record<string, unknown> = {}): Promise<PreHookResult> {
    const warnings: string[] = [];
    const hooks = this.ctx.matching("Stop", "*", payload);
    if (hooks.length === 0) {
      return { action: "allow", warnings };
    }
    for (const h of hooks) {
      const r = await this.ctx.runner.runHook(h, {
        event: "Stop",
        cwd: this.ctx.cwd,
        ...payload,
      });
      const decision = interpretDecision(r);
      if (decision.action === "block") {
        return {
          action: "block",
          reason:
            decision.reason ??
            (r.stderr.trim() ||
              `blocked by Stop hook (${hookLabel(h)})`),
          warnings,
        };
      }
      const stopFailure = HookEventContext.classifyFailure(r);
      if (stopFailure !== null && this.ctx.failClosedFor(h, "Stop")) {
        const reason = `Stop hook "${hookLabel(h)}" ${stopFailure} (failClosed)`;
        warnings.push(reason);
        return { action: "block", reason, warnings };
      }
      if (r.code !== 0 && r.code !== null && r.code !== 2) {
        warnings.push(
          `Stop hook "${hookLabel(h)}" exited ${r.code}: ${r.stderr.trim()}`,
        );
      }
      if (r.timedOut) warnings.push(`Stop hook timed out`);
    }
    return { action: "allow", warnings };
  }

  /** Decision gate for mid-session model switches. Fires before the switch
   * applies; a block refuses it. Matcher: regex against the TARGET model
   * name so policies can scope to model families. Failure direction:
   * fail-closed — refusing a switch is capability loss (the safe side),
   * and a policy gate that cannot run must never silently allow. */
  async runModelSwitch(payload: { from: string; to: string; provider?: string }): Promise<PreHookResult> {
    const warnings: string[] = [];
    for (const h of this.ctx.matching("ModelSwitch", payload.to, { model: payload.to })) {
      const r = await this.ctx.runner.runHook(h, {
        event: "ModelSwitch",
        from_model: payload.from,
        to_model: payload.to,
        model: payload.to,
        provider: payload.provider,
        cwd: this.ctx.cwd,
      });
      const decision = interpretDecision(r);
      if (decision.action === "block") {
        return {
          action: "block",
          reason: decision.reason ?? `blocked by ModelSwitch hook (${hookLabel(h)})`,
          warnings,
        };
      }
      const failure = HookEventContext.classifyFailure(r);
      if (failure !== null && this.ctx.failClosedFor(h, "ModelSwitch")) {
        const reason = `ModelSwitch hook "${hookLabel(h)}" ${failure} (failClosed)`;
        warnings.push(reason);
        return { action: "block", reason, warnings };
      }
      if (r.timedOut && !this.ctx.failClosedFor(h, "ModelSwitch")) {
        warnings.push(`ModelSwitch hook "${hookLabel(h)}" timed out`);
      }
    }
    return { action: "allow", warnings };
  }
}
