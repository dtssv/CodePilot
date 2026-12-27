import { describe, expect, it } from "vitest";
import type { Event } from "@codepilot/contracts/events.js";
import { touchedFilesFromEvents } from "../src/touchedFiles.js";

const writeCall = (id: string, path: string, content: string): Event =>
  ({
    type: "tool_call",
    id,
    name: "write_file",
    input: { path, content },
  }) as Event;

const ok = (id: string): Event =>
  ({
    type: "tool_result",
    toolCallId: id,
    name: "write_file",
    content: "ok",
  }) as Event;

describe("touchedFilesFromEvents", () => {
  it("counts successful mutations across the whole stream, including events a resume tail would drop", () => {
    const events: Event[] = [
      {
        type: "message",
        id: "u1",
        role: "user",
        content: [{ type: "text", text: "first" }],
      } as Event,
      writeCall("w1", "old.md", "hello\n"),
      ok("w1"),
      {
        type: "message",
        id: "u2",
        role: "user",
        content: [{ type: "text", text: "later" }],
      } as Event,
      writeCall("w2", "new.md", "world\n"),
      ok("w2"),
    ];
    const files = touchedFilesFromEvents(events);
    expect(files.map((f) => f.path).sort()).toEqual(["new.md", "old.md"]);
  });

  it("lists a snapshot path that no file tool named, and keeps the tool ledger for a path both saw", () => {
    const events: Event[] = [
      writeCall("w1", "tool.md", "hello\n"),
      ok("w1"),
      {
        type: "workspace_files",
        files: [
          { path: "tool.md", status: "modified", added: 9, removed: 1 },
          { path: "script.md", status: "added", added: 2, removed: 0 },
        ],
      } as Event,
    ];
    const files = touchedFilesFromEvents(events);
    expect(files.map((f) => f.path).sort()).toEqual(["script.md", "tool.md"]);
    expect(files.find((f) => f.path === "tool.md")).toMatchObject({
      added: 2,
      edits: 1,
    });
    expect(files.find((f) => f.path === "script.md")).toMatchObject({
      kind: "written",
      added: 2,
    });
  });

  it("ignores mutations whose tool_result reports an error", () => {
    const events: Event[] = [
      writeCall("w1", "denied.md", "x"),
      {
        type: "tool_result",
        toolCallId: "w1",
        name: "write_file",
        content: "sandbox: refused",
        status: "error",
      } as Event,
    ];
    expect(touchedFilesFromEvents(events)).toEqual([]);
  });
});
