// Shared hook-event mechanics: matcher resolution, notification execution,
// failure classification, and fail-open/fail-closed policy.

import type { HooksConfig, HookEntryConfig } from "@codepilot/contracts/hooks.js";
import { extractJson, matchDiscriminator, type HookRawResult } from "./hooksHandlers.js";
import { isInsideAgentHook } from "./hookRecursionGuard.js";
import type { HookRunner } from "./hookRunner.js";
import { DEFAULT_MATCH_FIELD, hookLabel, type HookEntry, type HookEvent, type SimpleHookResult } from "./hookEvents.js";

export class HookEventContext {
  constructor(
    readonly hooks: Record<HookEvent, HookEntry[]>,
    readonly runner: HookRunner,
    readonly cwd: string,
    readonly failPolicy: HooksConfig["failPolicy"],
  ) {}

  /** Notification-grade events share one shape: match, run, collect warnings.
   * Their hooks cannot affect outcomes — exit codes and timeouts surface as
   * warnings only. Decision-grade events (PreToolUse/Stop/compact/prompt)
   * interpret outcomes individually below. */
  async runNotificationEvent(
    event: HookEvent,
    matchValue: string,
    matchContext: Record<string, unknown>,
    hookPayload: Record<string, unknown>,
  ): Promise<SimpleHookResult> {
    const warnings: string[] = [];
    for (const h of this.matching(event, matchValue, matchContext)) {
      const r = await this.runner.runHook(h, { ...hookPayload, cwd: this.cwd });
      if (r.code !== 0 && r.code !== null) {
        warnings.push(`${event} hook "${hookLabel(h)}" exited ${r.code}: ${r.stderr.trim()}`);
      }
      if (r.timedOut) warnings.push(`${event} hook "${hookLabel(h)}" timed out`);
    }
    return { warnings };
  }

  static classifyFailure(r: HookRawResult): string | null {
    const invalidJson = r.stdout.trim().length > 0 && extractJson(r.stdout) === null;
    if (r.timedOut) return "timed out";
    if (r.untrusted === true) return "not trusted";
    if (r.code !== null && r.code !== 0) return `exited ${r.code}`;
    if (invalidJson) return "returned invalid JSON";
    return null;
  }

  /** Fail-open/fail-closed resolution for one hook on a decision-gate event:
   * the hook's own `failClosed` flag wins; otherwise the event-type value
   * from `hooks.failPolicy`; otherwise FAIL-CLOSED. Decision gates are
   * security boundaries: a hook that cannot run must never silently allow
   * what it exists to gate. Operators needing the legacy lenient behavior
   * declare it explicitly — `failClosed: false` on the entry or
   * `failPolicy: { <event>: "open" }` — so the leniency is a decision on
   * record, not an accident of omission (observational events never reach
   * this helper at all). */
  failClosedFor(h: HookEntryConfig, event: HookEvent): boolean {
    // Observer-mode entries can never gate anything: their misbehavior is a
    // warning by design, so failure-policy never applies to them.
    if (h.mode === "observer") return false;
    if (h.failClosed !== undefined) return h.failClosed;
    const policy = this.failPolicy?.[event];
    if (policy !== undefined) return policy === "closed";
    // Directional safety: closure must be the RESTRICTIVE direction.
    // PreToolUse/UserPromptSubmit/PreCompact closed means deny/reject/skip —
    // capability loss, the safe side. Stop closed means forced continuation —
    // a crashed hook would create a runaway loop, so Stop stays fail-open
    // inherently (a stop-hook failure can only ever cost the check itself).
    if (event === "Stop" || event === "SubagentStop") return false;
    return true;
  }

  matching(event: HookEvent, discriminator: string, payload: Record<string, unknown>): HookEntry[] {
    // Inside an agent-hook execution the sub-agent's tool calls flow back
    // through this funnel. Agent-type entries are filtered out there: they
    // are the only handler type that can spawn agents, so they are the only
    // recursion channel — command/http/mcp/prompt hooks cannot spawn agents
    // and keep firing normally.
    const suppressAgent = isInsideAgentHook();
    return this.hooks[event].filter((h) => {
      if (suppressAgent && h.agent) return false;
      // SessionStart / PreCompact / PostCompact / SubagentStop: matcher
      // is matched against the event's discriminator field.
      if (DEFAULT_MATCH_FIELD[event] || h.matchField) {
        const field = h.matchField ?? DEFAULT_MATCH_FIELD[event];
        const value = field ? payload[field] : discriminator;
        return matchDiscriminator(h.matcher, String(value ?? ""));
      }
      // PreToolUse / PostToolUse: matcher is a regex against the tool name.
      // UserPromptSubmit / Notification / Stop: "*" matches all.
      if (h.matcher === "*" || h.matcher === "") return true;
      try {
        return new RegExp(h.matcher).test(discriminator);
      } catch {
        return h.matcher === discriminator;
      }
    });
  }
}
