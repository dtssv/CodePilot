import { describe, expect, it } from "vitest";
import type { Event } from "@codepilot/contracts";
import {
  projectTranscriptEvent,
  terminalTranscriptProjectionPolicy,
  type ToolSkeleton,
  type TranscriptProjectionAdapter,
  type TranscriptRowSkeleton,
} from "../src/index.js";

type TestRow = { skeleton: TranscriptRowSkeleton; at: number };

const adapter: TranscriptProjectionAdapter<TestRow> = {
  policy: terminalTranscriptProjectionPolicy,
  toSkeleton: (row) => row.skeleton,
  fromSkeleton: (skeleton, context) => ({ skeleton, at: context.at }),
};

function project(rows: TestRow[], event: Event) {
  const out = projectTranscriptEvent(rows, event, adapter);
  if (!out.handled) throw new Error(`event not handled: ${event.type}`);
  return out.rows;
}

function inputDelta(toolCallId: string, partialJson: string, toolName?: string): Event {
  return {
    type: "message_delta",
    messageId: "m1",
    delta: {
      type: "tool_input_json",
      toolCallId,
      partialJson,
      ...(toolName !== undefined ? { toolName } : {}),
    },
  } as Event;
}

function toolCallEvent(id: string, name: string, input: unknown): Event {
  return { type: "tool_call", id, name, input } as Event;
}

function toolRow(rows: TestRow[], id: string): ToolSkeleton | undefined {
  for (let i = rows.length - 1; i >= 0; i--) {
    const s = rows[i]!.skeleton;
    if (s.kind === "tool" && s.tool.id === id) return s.tool;
  }
  return undefined;
}

describe("tool input stream projection", () => {
  it("creates a streaming row when the first fragment arrives", () => {
    const rows = project([], inputDelta("tc1", "{\"path\":", "write_file"));
    const tool = toolRow(rows, "tc1");
    expect(tool).toMatchObject({ id: "tc1", name: "write_file", status: "streaming" });
    expect(tool?.input).toBeUndefined();
    expect(tool?.inputStream?.bytes).toBe("{\"path\":".length);
  });

  it("exposes the path only once its string closes", () => {
    let rows = project([], inputDelta("tc1", "{\"path\":\"src/x", "write_file"));
    expect(toolRow(rows, "tc1")?.inputStream?.path).toBeUndefined();
    rows = project(rows, inputDelta("tc1", "y.ts\",\"content\":"));
    expect(toolRow(rows, "tc1")?.inputStream?.path).toBe("src/xy.ts");
  });

  it("previews content with tail, char and line counts", () => {
    const part1 = "line one line one line one line one line one line one\\nline tw";
    const part2 = "o line two line two\\nline three";
    let rows = project([], inputDelta("tc1", `{"path":"f.ts","content":"${part1}`, "write_file"));
    rows = project(rows, inputDelta("tc1", part2));
    const stream = toolRow(rows, "tc1")?.inputStream;
    const decoded = "line one line one line one line one line one line one\nline two line two line two\nline three";
    expect(stream?.content?.member).toBe("content");
    expect(stream?.content?.lines).toBe(3);
    expect(stream?.content?.tail).toContain("line three");
    expect(stream?.content?.chars).toBe(decoded.length);
  });

  it("tracks multiple concurrent calls independently", () => {
    const pad = "x".repeat(100);
    let rows = project([], inputDelta("a", `{"path":"aaa.ts","content":"AA${pad}`, "write_file"));
    rows = project(rows, inputDelta("b", `{"path":"bbb.ts","content":"BBBB${pad}`, "write_file"));
    rows = project(rows, inputDelta("a", "A"));
    const streamA = toolRow(rows, "a")?.inputStream;
    const streamB = toolRow(rows, "b")?.inputStream;
    expect(streamA?.content?.chars).toBe(103);
    expect(streamB?.content?.chars).toBe(104);
    expect(streamA?.path).toBe("aaa.ts");
    expect(streamB?.path).toBe("bbb.ts");
  });

  it("the seal retires the stream and moves the row to running with authoritative input", () => {
    let rows = project([], inputDelta("tc1", "{\"path\":\"f.ts\",\"content\":\"abc", "write_file"));
    rows = project(rows, toolCallEvent("tc1", "write_file", { path: "f.ts", content: "abc" }));
    const tool = toolRow(rows, "tc1");
    expect(tool?.status).toBe("running");
    expect(tool?.input).toEqual({ path: "f.ts", content: "abc" });
    expect(tool?.inputStream).toBeUndefined();
  });

  it("late fragments after the seal are ignored", () => {
    let rows = project([], inputDelta("tc1", "{\"path\":\"f.ts\"", "write_file"));
    rows = project(rows, toolCallEvent("tc1", "write_file", { path: "f.ts" }));
    rows = project(rows, inputDelta("tc1", ",\"content\":\"late"));
    const tool = toolRow(rows, "tc1");
    expect(tool?.inputStream).toBeUndefined();
    expect(tool?.input).toEqual({ path: "f.ts" });
  });

  it("a tool result drops the stream state even without a seal", () => {
    let rows = project([], inputDelta("tc1", "{\"path\":\"f.ts\"", "write_file"));
    rows = project(rows, {
      type: "tool_result",
      toolCallId: "tc1",
      name: "write_file",
      content: "ok",
    } as Event);
    const tool = toolRow(rows, "tc1");
    expect(tool?.status).toBe("ok");
    expect(tool?.inputStream).toBeUndefined();
  });

  it("backfills the row name when a later fragment first carries it", () => {
    let rows = project([], inputDelta("tc1", "{\"pa"));
    expect(toolRow(rows, "tc1")?.name).toBe("");
    rows = project(rows, inputDelta("tc1", "th\":\"x\"", "write_file"));
    expect(toolRow(rows, "tc1")?.name).toBe("write_file");
  });

  it("text and reasoning deltas are unaffected by input streaming rows", () => {
    let rows = project([], inputDelta("tc1", "{\"path\":\"x\"", "write_file"));
    rows = project(rows, {
      type: "message_delta",
      messageId: "m1",
      delta: { type: "text", text: "thinking out loud" },
    } as Event);
    const kinds = rows.map((r) => r.skeleton.kind);
    expect(kinds).toContain("message");
    expect(kinds).toContain("tool");
  });
});
