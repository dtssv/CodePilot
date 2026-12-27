// Cascade trigger classification: an exclusive batch failure cancels pending
// exclusive siblings only when the failure could have left state behind.
// Calls that never entered execution (input validation failure, unknown tool)
// are clean — independent siblings must still run.

import { describe, expect, it } from "vitest";
import type { ToolUseBlock } from "@codepilot/contracts/blocks.js";
import { ToolScheduler, cancelledExclusiveStub } from "@codepilot/agentloop/toolScheduler.js";
import type { ToolExecResult } from "@codepilot/agentloop/agentTools.js";

function tc(id: string, name: string): ToolUseBlock {
  return { type: "tool_use", id, name, input: {} } as ToolUseBlock;
}

const EXCLUSIVE = new Set(["write_file", "plan", "edit_file", "missing_tool"]);

function schedulerWith(run: (tc: ToolUseBlock) => Promise<ToolExecResult>) {
  return new ToolScheduler({
    isParallelSafe: (t) => !EXCLUSIVE.has(t.name),
    run,
    cancelPendingExclusivesOnFailure: cancelledExclusiveStub(),
  });
}

function errResult(code: string, retryable = false): ToolExecResult {
  return {
    content: `${code} happened`,
    isError: true,
    error: { code, retryable, origin: "runtime" },
  };
}

const ok = (text: string): ToolExecResult => ({ content: text });

async function drainBatch(
  calls: Array<[string, string]>,
  outcomes: Record<string, ToolExecResult>,
): Promise<{ results: Map<string, ToolExecResult>; ran: string[] }> {
  const ran: string[] = [];
  const sched = schedulerWith(async (t) => {
    ran.push(t.id);
    return outcomes[t.id] ?? ok(`ran ${t.id}`);
  });
  for (const [id, name] of calls) sched.admit(tc(id, name));
  const settled = await sched.awaitAll();
  const results = new Map<string, ToolExecResult>();
  settled.forEach((r, i) => {
    results.set(calls[i]![0]!, r);
  });
  return { results, ran };
}

describe("cascade trigger classification", () => {
  it("a validation failure does not cancel pending exclusive siblings", async () => {
    const { results, ran } = await drainBatch(
      [
        ["c_plan", "plan"],
        ["c_write", "write_file"],
      ],
      { c_plan: errResult("validation_failed", true) },
    );
    expect(results.get("c_plan")!.error?.code).toBe("validation_failed");
    expect(results.get("c_write")!.error?.code).not.toBe("superseded");
    expect(results.get("c_write")!.isError).not.toBe(true);
    expect(ran).toContain("c_write");
  });

  it("an unknown tool does not cancel pending exclusive siblings", async () => {
    const { results, ran } = await drainBatch(
      [
        ["c_missing", "missing_tool"],
        ["c_write", "write_file"],
      ],
      { c_missing: errResult("unknown_tool") },
    );
    expect(results.get("c_missing")!.error?.code).toBe("unknown_tool");
    expect(results.get("c_write")!.error?.code).not.toBe("superseded");
    expect(ran).toContain("c_write");
  });

  it("an execution failure still cancels pending exclusive siblings", async () => {
    const { results, ran } = await drainBatch(
      [
        ["c_edit", "edit_file"],
        ["c_write", "write_file"],
      ],
      { c_edit: errResult("search_miss") },
    );
    expect(results.get("c_edit")!.error?.code).toBe("search_miss");
    expect(results.get("c_write")!.error?.code).toBe("superseded");
    expect(results.get("c_write")!.content).toContain("never started");
    expect(ran).not.toContain("c_write");
  });

  it("a permission denial still cancels pending exclusive siblings", async () => {
    const { results, ran } = await drainBatch(
      [
        ["c_edit", "edit_file"],
        ["c_write", "write_file"],
      ],
      { c_edit: errResult("permission_denied") },
    );
    expect(results.get("c_write")!.error?.code).toBe("superseded");
    expect(ran).not.toContain("c_write");
  });

  it("a hook block still cancels pending exclusive siblings", async () => {
    const { results, ran } = await drainBatch(
      [
        ["c_edit", "edit_file"],
        ["c_write", "write_file"],
      ],
      { c_edit: errResult("hook_blocked") },
    );
    expect(results.get("c_write")!.error?.code).toBe("superseded");
    expect(ran).not.toContain("c_write");
  });

  it("a validation failure in a later sibling leaves earlier successes real", async () => {
    const { results, ran } = await drainBatch(
      [
        ["c_first", "write_file"],
        ["c_bad", "plan"],
        ["c_third", "write_file"],
      ],
      { c_bad: errResult("validation_failed", true) },
    );
    expect(results.get("c_first")!.isError).not.toBe(true);
    expect(results.get("c_third")!.error?.code).not.toBe("superseded");
    expect(ran).toEqual(["c_first", "c_bad", "c_third"]);
  });
});
