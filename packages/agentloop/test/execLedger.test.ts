import { describe, expect, it } from "vitest";
import type { ToolUseBlock } from "@codepilot/contracts/blocks.js";
import { createExecLedger, withExecLedger } from "../src/agent-run/execLedger.js";

function tc(id: string, name: string, input: unknown): ToolUseBlock {
  return { type: "tool_use", id, name, input };
}

describe("exec ledger identity", () => {
  it("replays the same sealed call and does not re-execute it", async () => {
    const ledger = createExecLedger();
    const call = tc("call_0", "write_file", { path: "a.txt", content: "one" });
    ledger.bind(call, "msg_1", 0);
    let runs = 0;
    const run = withExecLedger(ledger, async () => {
      runs++;
      return { content: "wrote a" };
    });
    expect(await run(call)).toEqual({ content: "wrote a" });
    const second = await run(call);
    expect(runs).toBe(1);
    expect(second.content).toContain("already ran");
    expect(second.content).toContain("wrote a");
  });

  it("executes a reused provider id on a later assistant message", async () => {
    const ledger = createExecLedger();
    const first = tc("call_0", "write_file", { path: "a.txt", content: "one" });
    const second = tc("call_0", "write_file", {
      path: "b.txt",
      content: "two",
    });
    ledger.bind(first, "msg_1", 0);
    ledger.bind(second, "msg_2", 0);
    const ran: string[] = [];
    const run = withExecLedger(ledger, async (call) => {
      ran.push(String((call.input as { path: string }).path));
      return { content: `wrote ${(call.input as { path: string }).path}` };
    });
    expect((await run(first)).content).toBe("wrote a.txt");
    expect((await run(second)).content).toBe("wrote b.txt");
    expect(ran).toEqual(["a.txt", "b.txt"]);
  });

  it("does not treat a changed input as a replay of the same index", async () => {
    const ledger = createExecLedger();
    const first = tc("call_0", "write_file", { path: "a.txt", content: "one" });
    const changed = tc("call_0", "write_file", {
      path: "a.txt",
      content: "two",
    });
    ledger.bind(first, "msg_1", 0);
    ledger.bind(changed, "msg_1", 0);
    let runs = 0;
    const run = withExecLedger(ledger, async () => {
      runs++;
      return { content: `run ${runs}` };
    });
    await run(first);
    expect((await run(changed)).content).toBe("run 2");
    expect(runs).toBe(2);
  });
});
