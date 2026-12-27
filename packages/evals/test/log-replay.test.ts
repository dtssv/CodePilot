import { describe, expect, it } from "vitest";
import { firstUserPrompt, type Event } from "@codepilot/core";
import { runEvalCase } from "../src/harness.js";
import type { EvalTask } from "../src/plan.js";
import { createLogReplaySessionHostRunner, replayScriptFromEvents } from "../src/runners/logReplay.js";

const sourceEvents: Event[] = [
  {
    type: "message",
    role: "user",
    content: [{ type: "text", text: "read the greeting file" }],
  } as Event,
  {
    type: "message",
    role: "assistant",
    content: [
      {
        type: "tool_use",
        id: "call_read",
        name: "read_file",
        input: { path: "hello.ts" },
      },
    ],
  } as Event,
  {
    type: "tool_result",
    toolCallId: "call_read",
    name: "read_file",
    content: "export const greeting = 'Hello';\n",
    isError: false,
  } as Event,
  {
    type: "message",
    role: "assistant",
    content: [{ type: "text", text: "The greeting file already says Hello." }],
  } as Event,
];

describe("log-derived replay runner", () => {
  it("replays provider calls keylessly through a real Session", async () => {
    const script = replayScriptFromEvents(sourceEvents);
    expect(script.entries).toHaveLength(2);
    expect(script.entries[0]?.kind).toBe("chunks");
    expect(script.entries[1]?.kind).toBe("chunks");

    const task: EvalTask = {
      id: "log-replay-read-file",
      category: "search",
      description: "Replay a recorded read.",
      prompts: [firstUserPrompt(sourceEvents)],
      fixtures: [{ path: "hello.ts", content: "export const greeting = 'Hello';\n" }],
      assertions: {
        toolsUsed: ["read_file"],
        answerIncludes: ["already says Hello"],
      },
      reference: [],
    };

    const result = await runEvalCase(task, createLogReplaySessionHostRunner({ events: sourceEvents }), {
      writeReport: false,
    });
    expect(result.assertionErrors).toEqual([]);
    expect(result.passed).toBe(true);
    expect(result.usage.requests).toBe(2);
  });
});
