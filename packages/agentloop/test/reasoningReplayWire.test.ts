// The provider-owned message view applies the same reasoning replay policy the
// token estimator uses, so per-model overrides match the real wire prefix.

import { describe, expect, it } from "vitest";
import type { Event } from "@codepilot/contracts/events.js";
import { buildProviderMessages } from "../src/agentMessages.js";

function history(): Event[] {
  return [
    {
      type: "message",
      id: "u1",
      role: "user",
      content: [{ type: "text", text: "first" }],
    },
    {
      type: "message",
      id: "a1",
      role: "assistant",
      content: [
        { type: "reasoning", text: "old-thought", signature: "old-sig", id: "rs_old" },
        { type: "text", text: "old answer" },
      ],
    },
    {
      type: "message",
      id: "u2",
      role: "user",
      content: [{ type: "text", text: "second" }],
    },
    {
      type: "message",
      id: "a2",
      role: "assistant",
      content: [
        { type: "reasoning", text: "new-thought", signature: "new-sig", id: "rs_new" },
        { type: "text", text: "new answer" },
      ],
    },
  ];
}

function reasoningOf(messages: ReturnType<typeof buildProviderMessages>) {
  return messages.flatMap((m) => m.content.filter((b) => b.type === "reasoning"));
}

describe("reasoning replay wire policy", () => {
  it("current-turn drops prior-turn reasoning and strips signatures on the active turn", () => {
    const blocks = reasoningOf(buildProviderMessages(history(), [], "continue", undefined, { reasoningReplay: "current-turn" }));
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({ type: "reasoning", text: "new-thought" });
    expect((blocks[0] as { signature?: string }).signature).toBeUndefined();
    expect((blocks[0] as { id?: string }).id).toBeUndefined();
  });

  it("encrypted keeps only id+signature items and signed keeps signature-bearing blocks", () => {
    expect(reasoningOf(buildProviderMessages(history(), [], "continue", undefined, { reasoningReplay: "encrypted" }))).toHaveLength(2);
    expect(reasoningOf(buildProviderMessages(history(), [], "continue", undefined, { reasoningReplay: "signed" }))).toHaveLength(2);
  });

  it("full keeps prior-turn reasoning so the prompt prefix stays cache-stable", () => {
    const blocks = reasoningOf(buildProviderMessages(history(), [], "continue", undefined, { reasoningReplay: "full" }));
    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toMatchObject({ type: "reasoning", text: "old-thought" });
    expect(blocks[1]).toMatchObject({ type: "reasoning", text: "new-thought" });
  });
});
