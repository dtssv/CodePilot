import { describe, expect, it } from "vitest";
import { serializeForSummary } from "@codepilot/context/summarySerialize.js";
import type { Event } from "../src/types.js";

describe("serializeForSummary", () => {
  it("keeps empty successful results explicit and omits unknown event shapes", () => {
    const empty: Event = {
      type: "tool_result",
      toolCallId: "call-1",
      name: "read_file",
      content: "",
    };
    expect(serializeForSummary(empty)).toBe("RESULT read_file (empty)");
    expect(serializeForSummary({ type: "status", status: "idle" } as Event)).toBe("");
  });

  it("uses level escalation to drop assistant messages and compact prior summaries", () => {
    const assistant: Event = {
      type: "message",
      id: "a1",
      role: "assistant",
      content: [{ type: "text", text: "assistant body" }],
    };
    expect(serializeForSummary(assistant, undefined, 3)).toBe("");
    const compaction = {
      type: "compaction",
      summary: "x".repeat(5000),
    } as Event;
    expect(serializeForSummary(compaction, undefined, 4)).toBe("");
  });
});
