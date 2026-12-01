import { describe, expect, it } from "vitest";

import { STREAM_INTERRUPTED_CALL } from "../src/agent/agent-resume.js";
import { sealUnansweredToolCalls } from "../src/subagent/runner.js";
import type { Event } from "../src/types.js";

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
      { type: "tool_result", toolCallId: "c1", name: "read_file", content: "ok" },
    ];
    const sealed = sealUnansweredToolCalls(events);
    const results = sealed.filter(
      (e): e is Extract<Event, { type: "tool_result" }> => e.type === "tool_result",
    );
    expect(results.map((r) => r.toolCallId)).toEqual(["c1", "c2"]);
    expect(results[1]).toMatchObject({
      name: "grep",
      content: STREAM_INTERRUPTED_CALL,
      isError: true,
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
      { type: "tool_result", toolCallId: "c1", name: "read_file", content: "ok" },
    ];
    expect(sealUnansweredToolCalls(events)).toBe(events);
  });
});
