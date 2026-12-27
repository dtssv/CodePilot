import { describe, expect, it } from "vitest";
import type { ToolUseBlock } from "@codepilot/contracts/blocks.js";
import { createAttemptRegenerationPreparer } from "../src/agent-run/attemptRegeneration.js";
import { RunTranscriptState } from "../src/agent-run/transcriptState.js";
import type { AgentDeps } from "@codepilot/kernel/agentTypes.js";

function toolCall(id: string): ToolUseBlock {
  return { type: "tool_use", id, name: "read_file", input: { path: "a.ts" } };
}

function deps(): AgentDeps {
  return {
    tools: { get: () => undefined },
    config: { model: "m" },
    provider: { defaultModel: "m" },
  } as unknown as AgentDeps;
}

describe("attempt regeneration preparation", () => {
  it("orders superseded audit, scheduler discard, and partial-output removal before rebuilding", async () => {
    const order: string[] = [];
    const emitted: string[] = [];
    const transcript = RunTranscriptState.init([]);
    const prepare = createAttemptRegenerationPreparer({
      deps: deps(),
      emit: async (e) => {
        order.push("audit");
        emitted.push(e.type);
      },
      toolCallIds: ["c1"],
      toolCalls: [toolCall("c1")],
      discardScheduler: async () => {
        order.push("discard");
      },
      dropDiscardedPartial: () => {
        order.push("drop");
      },
      transcript,
      userText: "next",
    });

    const regenerated = await prepare({ hardBudget: 10_000 });
    expect(regenerated).not.toBeNull();
    expect(order).toEqual(["audit", "discard", "drop"]);
    expect(emitted).toEqual(["tool_invocation"]);
    expect(regenerated?.some((m) => m.role === "user")).toBe(true);
  });

  it("returns null when preparation fails instead of inventing a partial recovery", async () => {
    const transcript = RunTranscriptState.init([]);
    const prepare = createAttemptRegenerationPreparer({
      deps: deps(),
      emit: async () => undefined,
      toolCallIds: [],
      toolCalls: [],
      discardScheduler: async () => undefined,
      dropDiscardedPartial: () => {
        throw new Error("drop failed");
      },
      transcript,
      userText: "next",
    });

    await expect(prepare({ hardBudget: 10_000 })).resolves.toBeNull();
  });
});
