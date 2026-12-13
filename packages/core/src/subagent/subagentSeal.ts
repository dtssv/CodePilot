// Transcript sealing for interrupted sub-agent runs: unanswered tool calls
// are closed with synthetic cancellation results so a resumed transcript
// never replays a dangling call.

import type { Event } from "@codepilot/contracts/events.js";
import { INTERRUPTED_RESULT, INTERRUPTED_SAFE_RESULT } from "@codepilot/agentloop/agent-messages.js";
import { STREAM_INTERRUPTED_CALL } from "@codepilot/agentloop/agent-resume.js";
import type { ToolReplayPolicy } from "@codepilot/toolkernel/types.js";


/**
 * Decide the PermissionEngine a sub-agent runs under: a fresh independent
 * engine when the custom agent declares its own permissionMode, there is no
 * parent, or config `subagentPermissions: "independent"`; "inherit" shares the
 * parent engine.
 */
/** Seal tool_use calls left unanswered by a failed attempt so a retry can
 * reuse the partial transcript without a provider "tool_use without
 * tool_result" rejection. Calls that had started are outcome-unknown and
 * require state inspection; calls that never started are safe to re-issue. */
export function sealUnansweredToolCallsDetailed(
  events: Event[],
  resolveReplayPolicy?: (toolName: string) => ToolReplayPolicy | undefined,
): { events: Event[]; added: Event[] } {
  const calls = new Map<string, string>();
  const answered = new Set<string>();
  const started = new Set<string>();
  for (const e of events) {
    if (e.type === "message" && e.role === "assistant") {
      for (const b of e.content) {
        if (b.type === "tool_use") calls.set(b.id, b.name);
      }
    } else if (e.type === "tool_result") {
      answered.add(e.toolCallId);
    } else if (e.type === "tool_started") {
      started.add(e.toolCallId);
    } else if (e.type === "tool_invocation" && e.parentToolCallId === undefined) {
      started.add(e.invocationId);
    }
  }
  if (calls.size === 0) return { events, added: [] };
  const missing = [...calls].filter(([id]) => !answered.has(id));
  if (missing.length === 0) return { events, added: [] };
  const added: Event[] = [];
  for (const [id, name] of missing) {
    const began = started.has(id);
    const replaySafe = began && resolveReplayPolicy?.(name) === "safe";
    added.push({
      type: "tool_result",
      toolCallId: id,
      name,
      content: began
        ? replaySafe
          ? INTERRUPTED_SAFE_RESULT
          : INTERRUPTED_RESULT
        : STREAM_INTERRUPTED_CALL,
      isError: true,
      error: began
        ? replaySafe
          ? { code: "interrupted", retryable: true, origin: "runtime" }
          : { code: "outcome_unknown", retryable: false, origin: "runtime" }
        : { code: "interrupted", retryable: true, origin: "runtime" },
    });
  }
  return { events: [...events, ...added], added };
}

export function sealUnansweredToolCalls(events: Event[]): Event[] {
  return sealUnansweredToolCallsDetailed(events).events;
}
