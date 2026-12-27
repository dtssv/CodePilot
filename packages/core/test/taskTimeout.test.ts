// Sub-agent wall-clock timeouts must cooperatively cancel the child run. A
// timeout that only rejects the parent promise would leave writes/provider
// streams running invisibly after the parent moved on.

import { afterEach, describe, expect, it } from "vitest";

import { taskTool, type SubagentRunSpec, type SubagentRunResult } from "@codepilot/subagent/task.js";
import type { Event } from "../src/types.js";

function hangingRunner() {
  const aborts: boolean[] = [];
  const specs: SubagentRunSpec[] = [];
  return {
    aborts,
    specs,
    runner: {
      async run(spec: SubagentRunSpec): Promise<SubagentRunResult> {
        specs.push(spec);
        aborts.push(false);
        const index = aborts.length - 1;
        spec.signal?.addEventListener(
          "abort",
          () => {
            aborts[index] = true;
          },
          { once: true },
        );
        return new Promise<SubagentRunResult>(() => {});
      },
    },
  };
}

function ctx() {
  return {
    cwd: "/tmp",
    subagentDepth: 0,
    toolCallId: "call_timeout",
    emitEvent: (_e: Event) => {},
  } as never;
}

afterEach(() => {
  taskTool.subagentTimeoutMs = undefined;
  taskTool.runner = undefined;
  taskTool.admission = undefined;

  taskTool._runSeq = 0;
});

describe("task sub-agent timeout cancellation", () => {
  it("aborts the child signal when an awaited sub-agent exceeds its time budget", async () => {
    const mock = hangingRunner();
    taskTool.runner = mock.runner;
    taskTool.admission = undefined;

    taskTool._runSeq = 0;
    taskTool.subagentTimeoutMs = 15;

    const result = await taskTool.execute({ objective: "hang" } as never, ctx());

    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/time budget/);
    // A timed-out child may already have performed side effects. The parent
    // must not blindly retry it just because the word "timeout" is normally
    // classified as transient.
    expect(mock.aborts).toHaveLength(1);
    expect(mock.aborts.every(Boolean)).toBe(true);
  });
});
