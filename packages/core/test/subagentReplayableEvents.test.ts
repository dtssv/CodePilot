import { describe, expect, it } from "vitest";

import { isReplayableSubagentInnerType } from "../src/session/session-helpers.js";

describe("sub-agent replayable event filter", () => {
  it("persists canonical invocation and hook audit inside sub-agent progress", () => {
    expect(isReplayableSubagentInnerType("tool_invocation")).toBe(true);
    expect(isReplayableSubagentInnerType("hook_execution")).toBe(true);
    expect(isReplayableSubagentInnerType("tool_call")).toBe(true);
    expect(isReplayableSubagentInnerType("tool_result")).toBe(true);
  });

  it("keeps live-only stream/progress events out of the parent JSONL", () => {
    expect(isReplayableSubagentInnerType("message_delta")).toBe(false);
    expect(isReplayableSubagentInnerType("activity")).toBe(false);
    expect(isReplayableSubagentInnerType("retry")).toBe(false);
  });
});
