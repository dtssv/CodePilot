import { hookLabel, type SimpleHookResult } from "./hookEvents.js";
import { HookEventContext } from "./hookEventContext.js";

export class HookObservationEvents {
  constructor(private readonly ctx: HookEventContext) {}

  /**
   * Fires when the agent is about to block on an interactive permission prompt.
   * Matcher: tool name. Observational only.
   */
  async runPermissionRequest(payload: {
    tool: string;
    input?: unknown | undefined;
    requestId: string;
    reason?: string | undefined;
  }): Promise<SimpleHookResult> {
    const warnings: string[] = [];
    for (const h of this.ctx.matching("PermissionRequest", payload.tool, {
      tool: payload.tool,
    })) {
      const r = await this.ctx.runner.runHook(h, {
        event: "PermissionRequest",
        tool: payload.tool,
        input: payload.input,
        request_id: payload.requestId,
        reason: payload.reason,
        cwd: this.ctx.cwd,
      });
      if (r.code !== 0 && r.code !== null) {
        warnings.push(`PermissionRequest hook "${hookLabel(h)}" exited ${r.code}: ${r.stderr.trim()}`);
      }
      if (r.timedOut) {
        warnings.push(`PermissionRequest hook "${hookLabel(h)}" timed out`);
      }
    }
    return { warnings };
  }
  /**
   * Fires when a permission check resolves to deny (rule, user, or headless).
   * Matcher: tool name. Observational only — complements PostPermissionDecision.
   */
  async runPermissionDenied(payload: {
    tool: string;
    input?: unknown | undefined;
    reason?: string | undefined;
    scope: string;
    cause?: {
      kind: string;
      detail?: string | undefined;
      subject?: string | undefined;
    };
  }): Promise<SimpleHookResult> {
    const warnings: string[] = [];
    for (const h of this.ctx.matching("PermissionDenied", payload.tool, {
      tool: payload.tool,
    })) {
      const r = await this.ctx.runner.runHook(h, {
        event: "PermissionDenied",
        tool: payload.tool,
        input: payload.input,
        reason: payload.reason,
        scope: payload.scope,
        cause: payload.cause,
        cwd: this.ctx.cwd,
      });
      if (r.code !== 0 && r.code !== null) {
        warnings.push(`PermissionDenied hook "${hookLabel(h)}" exited ${r.code}: ${r.stderr.trim()}`);
      }
      if (r.timedOut) {
        warnings.push(`PermissionDenied hook "${hookLabel(h)}" timed out`);
      }
    }
    return { warnings };
  }

  /**
   * Fire after a permission decision is finalized (allow/deny/always*).
   * Observational only — cannot block. Payload carries decision / reason /
   * scope so auditors do not depend on telemetry.
   */
  async runPostPermissionDecision(payload: {
    tool: string;
    decision: string;
    reason?: string | undefined;
    scope: string;
    cause?: {
      kind: string;
      detail?: string | undefined;
      subject?: string | undefined;
    };
    input?: unknown | undefined;
  }): Promise<SimpleHookResult> {
    const warnings: string[] = [];
    for (const h of this.ctx.matching("PostPermissionDecision", payload.tool, {
      tool: payload.tool,
    })) {
      const r = await this.ctx.runner.runHook(h, {
        event: "PostPermissionDecision",
        tool: payload.tool,
        decision: payload.decision,
        reason: payload.reason,
        scope: payload.scope,
        cause: payload.cause,
        input: payload.input,
        cwd: this.ctx.cwd,
      });
      if (r.code !== 0 && r.code !== null) {
        warnings.push(`PostPermissionDecision hook "${hookLabel(h)}" exited ${r.code}: ${r.stderr.trim()}`);
      }
      if (r.timedOut) {
        warnings.push(`PostPermissionDecision hook "${hookLabel(h)}" timed out`);
      }
    }
    return { warnings };
  }
  /** Run PostCompact hooks. Cannot block; fire-and-forget feedback. */
  async runPostCompact(trigger: "manual" | "auto", compactSummary: string): Promise<SimpleHookResult> {
    return this.ctx.runNotificationEvent(
      "PostCompact",
      trigger,
      { trigger },
      {
        event: "PostCompact",
        trigger,
        compact_summary: compactSummary.slice(0, 50_000),
      },
    );
  }

  /** Run SessionEnd hooks (matcher: "*"). Observational — a block decision
   * cannot stop disposal, so only warnings are collected. Fire-and-forget. */
  async runSessionEnd(payload: { sessionId?: string | undefined } = {}): Promise<SimpleHookResult> {
    return this.ctx.runNotificationEvent("SessionEnd", "*", payload, {
      event: "SessionEnd",
      session_id: payload.sessionId,
    });
  }

  /** Run SessionStart hooks (matcher: source). Fire-and-forget. */
  async runSessionStart(source: "startup" | "resume" | "clear" | "compact" | "fork"): Promise<SimpleHookResult> {
    const warnings: string[] = [];
    for (const h of this.ctx.matching("SessionStart", source, { source })) {
      const r = await this.ctx.runner.runHook(h, {
        event: "SessionStart",
        source,
        cwd: this.ctx.cwd,
      });
      if (r.code !== 0 && r.code !== null) {
        warnings.push(`SessionStart hook "${hookLabel(h)}" exited ${r.code}: ${r.stderr.trim()}`);
      }
      if (r.timedOut) warnings.push(`SessionStart hook "${hookLabel(h)}" timed out`);
    }
    return { warnings };
  }
  /**
   * Fires once per session after built-ins are wired (MCP, skills, prompts)
   * and before SessionStart. Matcher: "*" (no discriminator field).
   */
  async runSetup(payload: { resumed: boolean; sessionId?: string | undefined }): Promise<SimpleHookResult> {
    return this.ctx.runNotificationEvent("Setup", "*", payload, {
      event: "Setup",
      resumed: payload.resumed,
      session_id: payload.sessionId,
    });
  }
  /**
   * Fires when a sub-agent run begins (tools narrowed, cwd resolved).
   * Matcher: agent_type (explore|plan|worker|custom name).
   */
  async runSubagentStart(agentType: string, payload: Record<string, unknown>): Promise<SimpleHookResult> {
    return this.ctx.runNotificationEvent(
      "SubagentStart",
      agentType,
      { agent_type: agentType, ...payload },
      {
        event: "SubagentStart",
        agent_type: agentType,
        ...payload,
      },
    );
  }
  /**
   * Fires when a file was written or edited by a tool. Matcher: file path
   * (regex or exact). Intended for callers after successful writes.
   */
  async runFileChanged(payload: { path: string; change: "create" | "modify" | "delete"; tool?: string | undefined }): Promise<SimpleHookResult> {
    return this.ctx.runNotificationEvent(
      "FileChanged",
      payload.path,
      { path: payload.path },
      {
        event: "FileChanged",
        path: payload.path,
        change: payload.change,
        tool: payload.tool,
      },
    );
  }
  /**
   * Fires when the session working directory changes. Matcher: "*" unless
   * matchField is set on the hook entry.
   */
  async runCwdChanged(payload: { previous: string; next: string; reason?: string | undefined }): Promise<SimpleHookResult> {
    return this.ctx.runNotificationEvent("CwdChanged", "*", payload, {
      event: "CwdChanged",
      previous: payload.previous,
      next: payload.next,
      reason: payload.reason,
    });
  }
  /**
   * Fires when a linked git worktree is created for isolation. Matcher: "*"
   * or regex on branch name when matchField is `branch`.
   */
  async runWorktreeCreate(payload: { path: string; branch: string; baseRef: string; repoRoot: string; label?: string | undefined }): Promise<SimpleHookResult> {
    return this.ctx.runNotificationEvent("WorktreeCreate", payload.branch, payload, {
      event: "WorktreeCreate",
      ...payload,
    });
  }

  /** Fire-and-forget notification hooks (legacy). Prefer {@link runStop} for Stop. */
  async runSimple(event: "Notification" | "Stop", payload: Record<string, unknown>): Promise<void> {
    for (const h of this.ctx.matching(event, "*", payload)) {
      await this.ctx.runner.runHook(h, {
        event,
        cwd: this.ctx.cwd,
        ...payload,
      });
    }
  }

  /**
   * Fires once after a parallel tool batch drains, before results return to
   * the model. Matcher: regex against the comma-joined tool names in call
   * order. Observational only — the tools already ran, so no output shape
   * can gate anything; the payload summarizes the batch for audit and
   * monitoring automation.
   */
  async runPostToolBatch(payload: { tools: { tool: string; isError: boolean; aborted?: boolean | undefined }[] }): Promise<SimpleHookResult> {
    const warnings: string[] = [];
    const joined = payload.tools.map((t) => t.tool).join(",");
    for (const h of this.ctx.matching("PostToolBatch", joined, {
      tools: joined,
    })) {
      const r = await this.ctx.runner.runHook(h, {
        event: "PostToolBatch",
        tools: joined,
        tool_count: payload.tools.length,
        error_count: payload.tools.filter((t) => t.isError).length,
        aborted_count: payload.tools.filter((t) => t.aborted === true).length,
        tool_names: payload.tools.map((t) => t.tool),
        cwd: this.ctx.cwd,
      });
      if (r.code !== 0 && r.code !== null) {
        warnings.push(`PostToolBatch hook "${hookLabel(h)}" exited ${r.code}: ${r.stderr.trim()}`);
      }
      if (r.timedOut) warnings.push(`PostToolBatch hook "${hookLabel(h)}" timed out`);
    }
    return { warnings };
  }

  /**
   * Fires when an isolated subagent worktree is torn down after its run.
   * Matcher: "*". Observational only — removal already happened.
   */
  async runWorktreeRemove(payload: {
    path: string;
    branch?: string | undefined;
    keepBranch?: boolean | undefined;
    agentId?: string | undefined;
  }): Promise<SimpleHookResult> {
    const warnings: string[] = [];
    for (const h of this.ctx.matching("WorktreeRemove", "*", {})) {
      const r = await this.ctx.runner.runHook(h, {
        event: "WorktreeRemove",
        path: payload.path,
        branch: payload.branch,
        keep_branch: payload.keepBranch,
        agent_id: payload.agentId,
        cwd: this.ctx.cwd,
      });
      if (r.code !== 0 && r.code !== null) {
        warnings.push(`WorktreeRemove hook "${hookLabel(h)}" exited ${r.code}: ${r.stderr.trim()}`);
      }
      if (r.timedOut) warnings.push(`WorktreeRemove hook "${hookLabel(h)}" timed out`);
    }
    return { warnings };
  }
}
