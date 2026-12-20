import { describe, expect, it } from "vitest";
import type { Event } from "@codepilot/contracts/events.js";
import { sessionResetTokenBudget } from "../src/session/compactionBind.js";
import { liveTranscript } from "@codepilot/context/compaction.js";
import { compactTranscriptToProviderMessages } from "@codepilot/agentloop/agent-messages.js";

function textMessage(id: string, text: string): Event {
  return { type: "message", id, role: "user", content: [{ type: "text", text }] } as Event;
}

describe("token-budget reset", () => {
  it("appends a zero-cost boundary without rewriting prior history", async () => {
    const first = textMessage("u1", `huge ${"x".repeat(2_000)}`);
    const second = textMessage("u2", "latest ask");
    const persisted: Event[] = [{ ...first, ts: 1 }, { ...second, ts: 1 }];
    const notifications: Event[] = [];
    const host = {
      events: [first, second],
      persisted,
      foldedToolResultStubs: new Map<string, string>(),
      contextAnchor: null,
      lastProviderInputTokens: 0,
      contextChangedForNextTurn: false,
      disposed: false,
      notify: (e: Event) => notifications.push(e),
      persistEvent: async (e: Event) => {
        persisted.push({ ...e, ts: 1 });
      },
    } as unknown as import("../src/session/compactionBind.js").CompactHost;

    const next = await sessionResetTokenBudget(host, {
      trigger: "overflow",
      reason: "overflow shrink ladder exhausted",
    });

    const boundary = persisted.find((e) => e.type === "token_budget_reset");
    expect(boundary).toMatchObject({
      type: "token_budget_reset",
      trigger: "overflow",
      level: "hard-trim",
    });
    expect(boundary && "rungs" in boundary ? boundary.rungs : undefined).toEqual([
      expect.objectContaining({ rung: "budget-reset", fired: true }),
    ]);
    expect(persisted.slice(0, 2)).toMatchObject([
      { type: "message", id: "u1" },
      { type: "message", id: "u2" },
    ]);
    expect((persisted[0] as { content?: unknown[] }).content).toEqual(first.type === "message" ? first.content : []);
    expect(host.events.some((e) => e.type === "message" && e.id === "u1")).toBe(false);
    expect(next?.some((e) => e.type === "token_budget_reset")).toBe(true);

    const diagnostic = persisted.find((e) => e.type === "compaction_diagnostic");
    expect(diagnostic).toMatchObject({
      trigger: "overflow",
      phase: "budget-reset",
      implementation: "local-reset",
      cachePreserved: false,
      fallbackLevel: "hard-trim",
    });
    expect(notifications.some((e) => e.type === "token_budget_reset")).toBe(true);

    const postBoundary = textMessage("u3", "post-boundary evidence");
    persisted.push({ ...postBoundary, ts: 2 });
    const live = liveTranscript(persisted);
    expect(live.some((e) => e.type === "message" && e.id === "u1")).toBe(false);
    expect(live.some((e) => e.type === "message" && e.id === "u2")).toBe(false);
    expect(live.some((e) => e.type === "token_budget_reset")).toBe(true);
    expect(live.some((e) => e.type === "message" && e.id === "u3")).toBe(true);
    const wireText = JSON.stringify(compactTranscriptToProviderMessages(live, ""));
    expect(wireText).toContain("[Context budget reset]");
    expect(wireText).toContain("post-boundary evidence");
    expect(wireText).not.toContain("huge xxx");
    expect(wireText).not.toContain("latest ask");
  });
});
