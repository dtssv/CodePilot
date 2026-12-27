import { describe, expect, it } from "vitest";
import type { Event } from "@codepilot/contracts/events.js";
import { liveTranscript } from "@codepilot/context/compaction.js";
import { compactTranscriptToProviderMessages } from "../src/agentMessages.js";

function textMessage(id: string, text: string): Event {
  return {
    type: "message",
    id,
    role: "user",
    content: [{ type: "text", text }],
  } as Event;
}

describe("legacy token-budget reset projection", () => {
  it("still projects a previously persisted reset boundary", () => {
    const first = textMessage("u1", `huge ${"x".repeat(2_000)}`);
    const second = textMessage("u2", "latest ask");
    const reset = {
      type: "token_budget_reset",
      trigger: "overflow",
      reason: "overflow shrink ladder exhausted",
      message:
        "A zero-cost token-budget boundary was installed after repeated context overflow. " +
        "Earlier conversation remains in the durable session log but is outside this fresh context window.",
      tokensBefore: 100,
      tokensAfter: 10,
      level: "hard-trim",
      rungs: [],
    } as unknown as Event;
    const postBoundary = textMessage("u3", "post-boundary evidence");
    const live = liveTranscript([first, second, reset, postBoundary]);
    expect(live.some((e) => e.type === "message" && e.id === "u1")).toBe(false);
    expect(live.some((e) => e.type === "message" && e.id === "u2")).toBe(false);
    expect(live.some((e) => e.type === "token_budget_reset")).toBe(true);
    expect(live.some((e) => e.type === "message" && e.id === "u3")).toBe(true);
    const wireText = JSON.stringify(compactTranscriptToProviderMessages(live, ""));
    expect(wireText).toContain("[Context budget reset]");
    expect(wireText).toContain("post-boundary evidence");
    expect(wireText).not.toContain("huge xxx");
  });
});
