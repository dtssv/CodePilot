// Compaction file-ledger extraction: which paths a dropped window read vs
// modified. Includes the nested code_mode channel — files written inside a
// code_mode execution travel on the result's filesWritten manifest and must
// land in the ledger exactly like top-level write tool calls.

import { describe, it, expect } from "vitest";
import { extractFileLedger } from "../src/fileLedger.js";
import type { Event } from "@codepilot/contracts/events.js";

function toolCall(name: string, input: Record<string, unknown>): Event {
  return {
    type: "tool_call",
    id: `c${Math.random()}`,
    name,
    input,
  } as unknown as Event;
}

function toolResult(name: string, structuredContent: unknown): Event {
  return {
    type: "tool_result",
    toolCallId: "x",
    name,
    content: "",
    structuredContent,
  } as unknown as Event;
}

describe("extractFileLedger", () => {
  it("extracts modified paths from top-level write tool calls", () => {
    const ledger = extractFileLedger([
      toolCall("write_file", { path: "a.txt", content: "x" }),
      toolCall("edit_file", { path: "b.txt", search: "1", replace: "2" }),
    ]);
    expect(ledger.modified).toEqual(["a.txt", "b.txt"]);
  });

  it("extracts apply_patch targets from patch headers", () => {
    const ledger = extractFileLedger([
      toolCall("apply_patch", {
        patch: "*** Begin Patch\n*** Update File: src/a.ts\n@@\n-x\n+y\n*** End Patch",
      }),
    ]);
    expect(ledger.modified).toEqual(["src/a.ts"]);
  });

  it("accounts files written through the code_mode nested channel", () => {
    const ledger = extractFileLedger([
      toolResult("code_mode", {
        result: undefined,
        stdout: [],
        stderr: [],
        filesWritten: [
          { tool: "write_file", input: { path: "docs/out.md", content: "x" } },
          {
            tool: "edit_file",
            input: { path: "src/b.ts", search: "1", replace: "2" },
          },
        ],
      }),
    ]);
    expect(ledger.modified).toEqual(["docs/out.md", "src/b.ts"]);
  });

  it("extracts patch targets from apply_patch entries in the manifest", () => {
    const ledger = extractFileLedger([
      toolResult("code_mode", {
        stdout: [],
        stderr: [],
        filesWritten: [
          {
            tool: "apply_patch",
            input: {
              patch: "*** Begin Patch\n*** Update File: src/c.ts\n@@\n-x\n+y\n*** End Patch",
            },
          },
        ],
      }),
    ]);
    expect(ledger.modified).toEqual(["src/c.ts"]);
  });

  it("merges nested-channel paths with top-level ones, deduped", () => {
    const ledger = extractFileLedger([
      toolCall("write_file", { path: "a.txt", content: "x" }),
      toolResult("code_mode", {
        stdout: [],
        stderr: [],
        filesWritten: [
          { tool: "write_file", input: { path: "a.txt", content: "y" } },
          { tool: "write_file", input: { path: "b.txt", content: "z" } },
        ],
      }),
    ]);
    expect(ledger.modified).toEqual(["a.txt", "b.txt"]);
  });

  it("tolerates malformed manifests without throwing", () => {
    const ledger = extractFileLedger([
      toolResult("code_mode", { filesWritten: "not-an-array" }),
      toolResult("code_mode", { filesWritten: [{ noTool: true }, null, 5] }),
      toolResult("code_mode", null),
      toolResult("code_mode", undefined),
    ]);
    expect(ledger.modified).toEqual([]);
  });

  it("ignores manifests on non-code_mode results", () => {
    const ledger = extractFileLedger([
      toolResult("write_file", {
        filesWritten: [{ tool: "write_file", input: { path: "x.txt" } }],
      }),
    ]);
    expect(ledger.modified).toEqual([]);
  });

  it("keeps read accounting: a path both read and modified counts as modified", () => {
    const ledger = extractFileLedger([
      toolCall("read_file", { path: "a.txt" }),
      toolResult("code_mode", {
        stdout: [],
        stderr: [],
        filesWritten: [{ tool: "write_file", input: { path: "a.txt", content: "x" } }],
      }),
    ]);
    expect(ledger.modified).toEqual(["a.txt"]);
    expect(ledger.read).toEqual([]);
  });
});
