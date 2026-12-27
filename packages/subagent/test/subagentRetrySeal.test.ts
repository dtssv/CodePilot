import { describe, expect, it } from "vitest";

import { STREAM_INTERRUPTED_CALL } from "@codepilot/agentloop/agentResume.js";
import { sealUnansweredToolCalls } from "@codepilot/subagent/runner.js";
import type { Event } from "@codepilot/contracts/events.js";

describe("sealUnansweredToolCalls", () => {
  it("stubs only the unanswered tool_use calls", () => {
    const events: Event[] = [
      {
        type: "message",
        id: "a1",
        role: "assistant",
        content: [
          { type: "tool_use", id: "c1", name: "read_file", input: {} },
          { type: "tool_use", id: "c2", name: "grep", input: {} },
        ],
      },
      {
        type: "tool_result",
        toolCallId: "c1",
        name: "read_file",
        content: "ok",
      },
    ];
    const sealed = sealUnansweredToolCalls(events);
    const results = sealed.filter((e): e is Extract<Event, { type: "tool_result" }> => e.type === "tool_result");
    expect(results.map((r) => r.toolCallId)).toEqual(["c1", "c2"]);
    expect(results[1]).toMatchObject({
      name: "grep",
      content: STREAM_INTERRUPTED_CALL,
      isError: true,
    });
  });

  it("marks a started-but-unanswered call as outcome-unknown instead of safe to retry", () => {
    const events: Event[] = [
      {
        type: "message",
        id: "a1",
        role: "assistant",
        content: [{ type: "tool_use", id: "c1", name: "write_file", input: {} }],
      },
      { type: "tool_started", toolCallId: "c1", name: "write_file" },
    ];
    const sealed = sealUnansweredToolCalls(events);
    const result = sealed.find((e): e is Extract<Event, { type: "tool_result" }> => e.type === "tool_result" && e.toolCallId === "c1");
    expect(result?.content).toMatch(/outcome is UNKNOWN/i);
    expect(result?.error).toEqual({
      code: "outcome_unknown",
      retryable: false,
      origin: "runtime",
    });
  });

  it("leaves a fully-answered transcript unchanged", () => {
    const events: Event[] = [
      {
        type: "message",
        id: "a1",
        role: "assistant",
        content: [{ type: "tool_use", id: "c1", name: "read_file", input: {} }],
      },
      {
        type: "tool_result",
        toolCallId: "c1",
        name: "read_file",
        content: "ok",
      },
    ];
    expect(sealUnansweredToolCalls(events)).toBe(events);
  });
});
