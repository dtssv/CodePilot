// The web transcript projection turns a code_mode result's filesWritten
// manifest into the reviewable change card, exactly as if the nested writes
// had been top-level write tool calls.

import { describe, expect, it } from "vitest";
import { webTranscriptProjection } from "../src/state/transcriptProjection.js";
import type { ToolSkeleton } from "@codepilot/ui-kit";
import type { Event } from "@codepilot/contracts/events.js";

function skeleton(name: string, input: unknown, id = "tc1"): ToolSkeleton {
  return { id, name, input, status: "running" } as ToolSkeleton;
}

function codeModeResultEvent(toolCallId: string, filesWritten: unknown): Event {
  return {
    type: "tool_result",
    toolCallId,
    name: "code_mode",
    content: "ok",
    structuredContent: { stdout: [], stderr: [], filesWritten },
  } as unknown as Event;
}

function ctx(event: Event, previous?: unknown) {
  return { at: 0, event, replay: false, platform: undefined, previous } as never;
}

describe("web projection: code_mode filesWritten", () => {
  it("builds the change card when the tool_result carries a manifest", () => {
    const row = webTranscriptProjection.fromSkeleton(
      { kind: "tool", tool: skeleton("code_mode", { code: "..." }) },
      ctx(
        codeModeResultEvent("tc1", [
          { tool: "write_file", input: { path: "docs/a.md", content: "x" } },
          { tool: "write_file", input: { path: "docs/b.md", content: "y" } },
        ]),
      ),
    );
    expect(row?.kind).toBe("tool");
    const change = (row as { tool: { change: { path: string; added: number } } }).tool.change;
    expect(change).toBeTruthy();
    expect(change.path).toBe("docs/a.md, docs/b.md");
    expect(change.added).toBe(2);
  });

  it("does not build a card before the result arrives", () => {
    const row = webTranscriptProjection.fromSkeleton(
      { kind: "tool", tool: skeleton("code_mode", { code: "..." }) },
      ctx({
        type: "tool_call",
        id: "tc1",
        name: "code_mode",
        input: { code: "..." },
      } as unknown as Event),
    );
    const change = (row as { tool: { change: unknown } }).tool.change;
    expect(change ?? null).toBeNull();
  });

  it("ignores a result event for a different tool call", () => {
    const row = webTranscriptProjection.fromSkeleton(
      { kind: "tool", tool: skeleton("code_mode", { code: "..." }, "tcMine") },
      ctx(
        codeModeResultEvent("tcOther", [
          { tool: "write_file", input: { path: "a.txt", content: "x" } },
        ]),
      ),
    );
    const change = (row as { tool: { change: unknown } }).tool.change;
    expect(change ?? null).toBeNull();
  });

  it("keeps the input-time change behaviour for direct mutations", () => {
    const row = webTranscriptProjection.fromSkeleton(
      {
        kind: "tool",
        tool: skeleton("write_file", { path: "a.txt", content: "l1\nl2" }),
      },
      ctx({
        type: "tool_call",
        id: "tc1",
        name: "write_file",
        input: { path: "a.txt", content: "l1\nl2" },
      } as unknown as Event),
    );
    const change = (row as { tool: { change: { path: string; added: number } } }).tool.change;
    expect(change?.path).toBe("a.txt");
    expect(change?.added).toBe(2);
  });

  it("tolerates absent or malformed manifests", () => {
    for (const bad of [undefined, null, "x", [{ nope: true }]]) {
      const row = webTranscriptProjection.fromSkeleton(
        { kind: "tool", tool: skeleton("code_mode", { code: "..." }) },
        ctx(codeModeResultEvent("tc1", bad)),
      );
      const change = (row as { tool: { change: unknown } }).tool.change;
      expect(change ?? null).toBeNull();
    }
  });
});
