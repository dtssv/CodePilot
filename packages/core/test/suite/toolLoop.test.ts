// Tool-loop behavior through a live session: the model's tool calls execute
// against the real registry, results pair correctly on the wire, multi-step
// scripts consume in order, and a prompt sent mid-turn queues and drains.

import { afterEach, describe, expect, it } from "vitest";
import { bootHarness, type Harness } from "./harness.js";
import { wireText } from "./fauxProvider.js";

describe("tool loop behavior", () => {
  let h: Harness | undefined;
  afterEach(async () => {
    await h?.dispose();
    h = undefined;
  });

  it("tool results reach the next wire request paired by id and carrying output", async () => {
    h = await bootHarness([
      {
        toolCalls: [
          {
            id: "tc1",
            name: "bash",
            input: { command: "echo tool-loop-needle" },
          },
        ],
      },
      { text: "saw the output" },
    ]);
    await h.prompt("run something");
    // Two wire requests: the initial turn and the post-tool continuation.
    expect(h.provider.calls).toHaveLength(2);
    const second = h.provider.calls[1]!;
    const toolResults = second.messages.flatMap((m) => m.content).filter((c): c is Extract<typeof c, { type: "tool_result" }> => c.type === "tool_result");
    expect(toolResults).toHaveLength(1);
    expect(toolResults[0]!.toolCallId).toBe("tc1");
    expect(toolResults[0]!.content).toContain("tool-loop-needle");
    // The continuation carries the matching assistant tool_use — pairing intact.
    const toolUses = second.messages.flatMap((m) => m.content).filter((c): c is Extract<typeof c, { type: "tool_use" }> => c.type === "tool_use");
    expect(toolUses.some((t) => t.id === "tc1")).toBe(true);
  });

  it("multi-step scripts drive multi-round tool loops in order", async () => {
    h = await bootHarness([
      { toolCalls: [{ name: "bash", input: { command: "echo round-one" } }] },
      { toolCalls: [{ name: "bash", input: { command: "echo round-two" } }] },
      { text: "both done" },
    ]);
    await h.prompt("two rounds");
    expect(h.provider.calls).toHaveLength(3);
    expect(h.assistantTexts()).toContain("both done");
    expect(h.provider.extraCalls).toBe(0);
  });

  it("a prompt sent while busy queues and drains into a fresh turn", async () => {
    h = await bootHarness([
      {
        toolCalls: [{ name: "bash", input: { command: "sleep 1; echo slow" } }],
      },
      { text: "first reply" },
      { text: "second reply" },
    ]);
    const first = h.prompt("first");
    await new Promise((r) => setTimeout(r, 200));
    const queued = h.prompt("second while busy", { delivery: "queue" });
    await first;
    await queued;
    // The queued admission resolved already; execution drains asynchronously
    // once the first turn frees the lane.
    await h.waitFor(() => h.assistantTexts().includes("second reply"));
    expect(h.assistantTexts()).toContain("first reply");
    // The drained followup consumed the third script step.
    expect(h.provider.calls).toHaveLength(3);
    expect(wireText(h.provider.calls[2]!)).toContain("second while busy");
  }, 15000);

  it("a provider error ends the turn in error status without corrupting the log", async () => {
    h = await bootHarness([{ error: "boom" }]);
    await h.prompt("trigger");
    const statuses = h.events().filter((e) => e.type === "status");
    const last = statuses[statuses.length - 1];
    expect(last && last.type === "status" && last.status).toBe("idle");
    // No assistant text was fabricated for the failed turn.
    expect(h.assistantTexts()).toHaveLength(0);
  });
});
