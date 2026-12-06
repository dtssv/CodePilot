import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Event } from "@codepilot/core";
import { cmdReplay, loadReplayEvents, runKeylessReplay } from "../src/cli/replay.js";

const sourceEvents = [
  {
    type: "message",
    role: "user",
    content: [{ type: "text", text: "read the greeting file" }],
  },
  {
    type: "message",
    role: "assistant",
    content: [
      { type: "tool_use", id: "call_read", name: "read_file", input: { path: "hello.ts" } },
    ],
  },
  {
    type: "tool_result",
    toolCallId: "call_read",
    name: "read_file",
    content: "export const greeting = 'Hello';\n",
    isError: false,
  },
  {
    type: "message",
    role: "assistant",
    content: [{ type: "text", text: "The greeting file already says Hello." }],
  },
] as Event[];

describe("codepilot replay", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function workspace(): string {
    const dir = mkdtempSync(join(tmpdir(), "cp-replay-test-"));
    dirs.push(dir);
    return dir;
  }

  it("loads a JSONL fixture, derives its script, and executes keylessly in an explicit workspace", async () => {
    const fixtureDir = workspace();
    const fixture = join(fixtureDir, "fixture.jsonl");
    writeFileSync(fixture, sourceEvents.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
    const events = await loadReplayEvents(fixture);
    expect(events).toHaveLength(4);

    const runDir = workspace();
    writeFileSync(join(runDir, "hello.ts"), "export const greeting = 'Hello';\n", "utf8");
    const summary = await runKeylessReplay({ events, cwd: runDir });
    expect(summary.scriptEntries).toBe(2);
    expect(summary.providerCalls).toBe(2);
    expect(summary.scriptExhausted).toBe(true);
    expect(summary.finalText).toContain("already says Hello");
  });


  it("fixture mode replays recorded write results without running the write body", async () => {
    const writeEvents = [
      sourceEvents[0]!,
      {
        type: "message",
        role: "assistant",
        content: [
          { type: "tool_use", id: "call_write", name: "write_file", input: { path: "created.txt", content: "bad" } },
        ],
      },
      {
        type: "tool_result",
        toolCallId: "call_write",
        name: "write_file",
        content: "write complete",
        isError: false,
      },
      {
        type: "message",
        role: "assistant",
        content: [{ type: "text", text: "The write is already recorded." }],
      },
    ] as Event[];
    const runDir = workspace();
    const summary = await runKeylessReplay({ events: writeEvents, cwd: runDir, toolMode: "fixture" });
    expect(summary.providerCalls).toBe(2);
    expect(summary.finalText).toContain("already recorded");
    expect(existsSync(join(runDir, "created.txt"))).toBe(false);
  });

  it("--execute refuses to run tools without an explicit workspace", async () => {
    const fixtureDir = workspace();
    const fixture = join(fixtureDir, "fixture.jsonl");
    writeFileSync(fixture, sourceEvents.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
    const chunks: string[] = [];
    const original = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      chunks.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    try {
      expect(await cmdReplay([fixture], { execute: true })).toBe(2);
    } finally {
      process.stderr.write = original;
    }
    expect(chunks.join("")).toContain("requires --cwd DIR");
  });
});
