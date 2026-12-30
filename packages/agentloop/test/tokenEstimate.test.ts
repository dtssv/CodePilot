import { describe, expect, it } from "vitest";
import type { AgentDeps } from "../src/agent.js";
import { emitTokenEstimateIfNeeded } from "../src/agentTools.js";
import type { Event } from "@codepilot/contracts/events.js";
import type { ChatProvider } from "@codepilot/contracts/chatProvider.js";

const provider = {
  name: "mock",
  defaultModel: "mock-model",
  smallModel: "mock-model",
} as unknown as ChatProvider;

function user(id: string, text: string): Event {
  return { type: "message", id, role: "user", content: [{ type: "text", text }] };
}

function assistant(id: string, text: string): Event {
  return { type: "message", id, role: "assistant", content: [{ type: "text", text }] };
}

describe("incremental token estimate hook", () => {
  it("updates only from appended events and resets when the transcript is replaced", () => {
    const reports: Array<{ tokens: number; turns: number }> = [];
    const deps = {
      provider,
      config: { model: "mock-model", contextWindow: 200_000 },
      onTokenEstimate: (estimate: { tokens: number; turns: number }) => reports.push(estimate),
    } as unknown as AgentDeps;
    const history: Event[] = [user("u1", "first question ".repeat(40))];
    const produced: Event[] = [assistant("a1", "first answer ".repeat(60))];

    emitTokenEstimateIfNeeded(deps, history, produced, 1);
    expect(reports).toHaveLength(1);
    expect(reports[0]!.turns).toBe(1);
    const initialTokens = reports[0]!.tokens;
    expect(initialTokens).toBeGreaterThan(0);

    // Same transcript reports the same total without re-baselining.
    emitTokenEstimateIfNeeded(deps, history, produced, 1);
    expect(reports[1]).toEqual(reports[0]);

    // Appending to the live arrays adds only the new events.
    produced.push(assistant("a2", "second answer ".repeat(80)));
    emitTokenEstimateIfNeeded(deps, history, produced, 1);
    expect(reports[2]!.tokens).toBeGreaterThan(initialTokens);
    expect(reports[2]!.turns).toBe(1);

    // Replacing the produced array (attempt drop / compaction) rebuilds the total.
    const replaced = [produced[0]!];
    emitTokenEstimateIfNeeded(deps, history, replaced, 1);
    expect(reports[3]!.tokens).toBe(initialTokens);

    // A new user turn increments the user count.
    history.push(user("u2", "follow up"));
    emitTokenEstimateIfNeeded(deps, history, replaced, 2);
    expect(reports[4]!.turns).toBe(2);
    expect(reports[4]!.tokens).toBeGreaterThan(initialTokens);
  });
});
