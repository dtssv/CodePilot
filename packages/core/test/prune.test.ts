import { describe, expect, it } from "vitest";
import type { Event } from "../src/types.js";
import { applyToolResultPruneOverlays, liveTranscript } from "@codepilot/context/compaction.js";

function makeTranscript(toolBodies: string[]): Event[] {
  const events: Event[] = [];
  for (let i = 0; i < toolBodies.length; i++) {
    events.push({
      type: "message",
      id: `u${i}`,
      role: "user",
      content: [{ type: "text", text: `ask ${i}` }],
    });
    events.push({
      type: "message",
      id: `a${i}`,
      role: "assistant",
      content: [
        {
          type: "tool_use",
          id: `tc${i}`,
          name: "bash",
          input: { command: `echo ${i}` },
        },
      ],
    });
    events.push({
      type: "tool_result",
      toolCallId: `tc${i}`,
      name: "bash",
      content: toolBodies[i]!,
    });
  }
  return events;
}

describe("applyToolResultPruneOverlays", () => {
  it("overlays durable micro-fold stubs onto matching tool_results", () => {
    const events = makeTranscript(["FULL_OLD_BODY", "KEEP_THIS_BODY"]);
    const foldEv: Event = {
      type: "compaction",
      kind: "micro-fold",
      summary: "",
      folds: [
        {
          toolCallId: "tc0",
          content: "[folded old output]",
          originalChars: 13,
          name: "bash",
        },
      ],
    };
    const withFold = [...events, foldEv];
    const overlaid = applyToolResultPruneOverlays(withFold);
    const stubbed = overlaid.find((e): e is Event & { type: "tool_result" } => e.type === "tool_result" && e.toolCallId === "tc0");
    expect(stubbed?.content).toBe("[folded old output]");
    const kept = overlaid.find((e): e is Event & { type: "tool_result" } => e.type === "tool_result" && e.toolCallId === "tc1");
    expect(kept?.content).toBe("KEEP_THIS_BODY");
    const original = events.find((e): e is Event & { type: "tool_result" } => e.type === "tool_result" && e.toolCallId === "tc0");
    expect(original?.content).toBe("FULL_OLD_BODY");
  });

  it("liveTranscript applies micro-fold overlays on resume rebuild", () => {
    const events = makeTranscript(["FULL_OLD_BODY", "KEEP_THIS_BODY"]);
    const foldEv: Event = {
      type: "compaction",
      kind: "micro-fold",
      summary: "",
      folds: [
        {
          toolCallId: "tc0",
          content: "[folded old output]",
          originalChars: 13,
          name: "bash",
        },
      ],
    };
    const live = liveTranscript([...events, foldEv]);
    const stubbed = live.filter((e): e is Event & { type: "tool_result" } => e.type === "tool_result" && e.content.startsWith("[folded"));
    expect(stubbed).toHaveLength(1);
    expect(stubbed[0]?.toolCallId).toBe("tc0");
  });
});
