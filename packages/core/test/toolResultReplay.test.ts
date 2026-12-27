import { describe, expect, it } from "vitest";
import { z } from "zod";
import { deriveToolResultReplayFixture, ToolResultReplayFixture } from "@codepilot/kernel/toolResultReplay.js";
import type { Event } from "../src/types.js";
import type { ToolDef } from "@codepilot/kernel/types.js";

const tool: ToolDef = {
  name: "write_file",
  description: "write",
  inputSchema: z.object({ path: z.string(), content: z.string() }),
  permission: "write",
  async execute() {
    throw new Error("live body must not run");
  },
};

function events(input: Record<string, unknown>): Event[] {
  return [
    {
      type: "message",
      role: "assistant",
      content: [{ type: "tool_use", id: "call_write", name: "write_file", input }],
    },
    {
      type: "tool_result",
      toolCallId: "call_write",
      name: "write_file",
      content: "wrote it",
      isError: false,
    },
  ] as Event[];
}

describe("tool result replay fixture", () => {
  it("derives results from assistant tool_use + durable tool_result rows", async () => {
    const input = { path: "out.txt", content: "hello" };
    const fixture = deriveToolResultReplayFixture(events(input));
    const result = await fixture.execute({ id: "call_write", name: "write_file", input }, tool);
    expect(result.content).toBe("wrote it");
    expect(fixture.remaining).toBe(0);
  });

  it("fails closed on input drift instead of falling back to live execution", async () => {
    const fixture = deriveToolResultReplayFixture(events({ path: "out.txt", content: "hello" }));
    await expect(
      fixture.execute(
        {
          id: "call_write",
          name: "write_file",
          input: { path: "other.txt", content: "hello" },
        },
        tool,
      ),
    ).rejects.toThrow("input mismatch");
  });

  it("compares object input independent of key order", async () => {
    const fixture = new ToolResultReplayFixture([
      {
        id: "call",
        name: "write_file",
        input: { content: "hello", path: "out.txt" },
        result: { content: "ok" },
      },
    ]);
    await expect(
      fixture.execute(
        {
          id: "call",
          name: "write_file",
          input: { path: "out.txt", content: "hello" },
        },
        tool,
      ),
    ).resolves.toMatchObject({ content: "ok" });
  });
});
