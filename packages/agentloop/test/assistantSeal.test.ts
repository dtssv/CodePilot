// Assistant seal matrix: the seal is the freeze point for the persisted wire
// prefix — oversized tool inputs must shrink inline here with the full body
// spilled to an artifact, and artifact failure must never block the seal.

import { describe, expect, it } from "vitest";

import { buildAssistantSeal } from "../src/agent-run/assistantSeal.js";
import { TOOL_INPUT_SPILL_CHARS } from "@codepilot/context/compaction.js";

function base(overrides: Record<string, unknown> = {}) {
  return {
    messageId: "m1",
    model: "test-model",
    sealedReasoning: [],
    assistantReasoning: [],
    assistantText: [],
    toolCalls: [],
    writeArtifact: async () => "artifact://x",
    ...overrides,
  } as never;
}

describe("buildAssistantSeal", () => {
  it("passes small tool inputs through untouched with no spills", async () => {
    const { message, spills } = await buildAssistantSeal(
      base({
        toolCalls: [{ id: "t1", name: "read", input: { path: "a.ts" } }],
      }),
    );
    expect(spills).toEqual([]);
    const tu = (message as never as { content: Array<{ type: string; input: unknown }> }).content[0]!;
    expect(tu.type).toBe("tool_use");
    expect(tu.input).toEqual({ path: "a.ts" });
  });

  it("oversized input truncates the sealed view and records the spill with byte count", async () => {
    const big = "x".repeat(TOOL_INPUT_SPILL_CHARS + 500);
    const { message, spills } = await buildAssistantSeal(base({ toolCalls: [{ id: "t1", name: "write", input: big }] }));
    expect(spills).toHaveLength(1);
    expect(spills[0]!.artifactRef).toBe("artifact://x");
    expect(spills[0]!.bytes).toBeGreaterThan(TOOL_INPUT_SPILL_CHARS);
    const tu = (message as never as { content: Array<{ input: unknown }> }).content[0]!;
    expect(JSON.stringify(tu.input)).toContain("artifact://x");
    expect(JSON.stringify(tu.input).length).toBeLessThanOrEqual(TOOL_INPUT_SPILL_CHARS + 200);
  });

  it("artifact write failure still truncates the sealed view without a spill entry", async () => {
    const big = "x".repeat(TOOL_INPUT_SPILL_CHARS + 500);
    const { message, spills } = await buildAssistantSeal(
      base({
        toolCalls: [{ id: "t1", name: "write", input: big }],
        writeArtifact: async () => {
          throw new Error("disk full");
        },
      }),
    );
    expect(spills).toEqual([]);
    const tu = (message as never as { content: Array<{ input: unknown }> }).content[0]!;
    expect(JSON.stringify(tu.input).length).toBeLessThan(big.length);
  });

  it("sealed reasoning carries signature and id only when present", async () => {
    const { message } = await buildAssistantSeal(
      base({
        sealedReasoning: [{ text: "a", signature: "sig", id: "rid" }, { text: "b" }],
      }),
    );
    const blocks = (message as never as { content: Array<Record<string, unknown>> }).content;
    expect(blocks[0]).toEqual({
      type: "reasoning",
      text: "a",
      signature: "sig",
      id: "rid",
    });
    expect(blocks[1]).toEqual({ type: "reasoning", text: "b" });
  });

  it("streamed reasoning and text pieces join into single blocks in order", async () => {
    const { message } = await buildAssistantSeal(
      base({
        assistantReasoning: ["think", "ing"],
        assistantText: ["hello", " world"],
      }),
    );
    const blocks = (message as never as { content: Array<{ type: string; text?: string }> }).content;
    expect(blocks[0]).toEqual({ type: "reasoning", text: "thinking" });
    expect(blocks[1]).toEqual({ type: "text", text: "hello world" });
  });

  it("object inputs spill their JSON serialization as the artifact body", async () => {
    const bodies: string[] = [];
    const big = { payload: "y".repeat(TOOL_INPUT_SPILL_CHARS + 100) };
    const { spills } = await buildAssistantSeal(
      base({
        toolCalls: [{ id: "t1", name: "bash", input: big }],
        writeArtifact: async (body: string) => {
          bodies.push(body);
          return "artifact://y";
        },
      }),
    );
    expect(spills).toHaveLength(1);
    expect(bodies[0]).toContain("yyyy");
    expect(JSON.parse(bodies[0]!)).toEqual(big);
  });
});
