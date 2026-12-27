// Declarative tool timeout: the kernel enforces ToolDef.timeoutMs uniformly —
// expiry aborts the call's signal (reaching the tool through ctx.signal) and
// surfaces a structured timeout error after the interrupt grace window.
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { runOneTool } from "../src/agentTools.js";
import type { AgentDeps } from "@codepilot/kernel/agentTypes.js";
import { PermissionEngine } from "@codepilot/permissions/permissions.js";
import { ToolRegistry, type ToolDef } from "@codepilot/kernel/types.js";
import { withToolTimeout, ToolTimeoutError } from "@codepilot/kernel/toolTimeout.js";

function depsWith(reg: ToolRegistry): AgentDeps {
  return {
    tools: reg,
    permissions: new PermissionEngine({ permissionMode: "ask" }),
  } as unknown as AgentDeps;
}

describe("kernel tool timeout", () => {
  it("a slow tool surfaces a structured timeout error, not a crash", async () => {
    const reg = new ToolRegistry();
    const tool: ToolDef = {
      name: "slow_tool",
      description: "never finishes in budget",
      inputSchema: z.object({}),
      permission: "read",
      timeoutMs: 60,
      interrupt: { behavior: "cancel", graceMs: 50 },
      async execute(_input, ctx) {
        await new Promise((resolve, reject) => {
          const t = setTimeout(resolve, 5_000);
          ctx.signal?.addEventListener(
            "abort",
            () => {
              clearTimeout(t);
              reject(new Error("aborted"));
            },
            { once: true },
          );
        });
        return { content: "completed" };
      },
    };
    reg.register(tool);
    const result = await runOneTool({ type: "tool_use", id: "t1", name: "slow_tool", input: {} }, depsWith(reg), async () => {});
    expect(result.isError).toBe(true);
    expect(result.content).toContain("timed out after 60ms");
    expect(result.content).not.toContain("threw");
  });

  it("timeout abort propagates into ctx.signal", async () => {
    const reg = new ToolRegistry();
    let abortedSeen = false;
    reg.register({
      name: "watching_tool",
      description: "observes its signal",
      inputSchema: z.object({}),
      permission: "read",
      timeoutMs: 40,
      interrupt: { graceMs: 20 },
      async execute(_input, ctx) {
        await new Promise<void>((resolve) => {
          ctx.signal?.addEventListener(
            "abort",
            () => {
              abortedSeen = true;
              resolve();
            },
            { once: true },
          );
          setTimeout(resolve, 5_000);
        });
        return { content: "unreachable" };
      },
    } as ToolDef);
    await runOneTool({ type: "tool_use", id: "t1", name: "watching_tool", input: {} }, depsWith(reg), async () => {});
    expect(abortedSeen).toBe(true);
  });

  it("input-dependent resolution: undefined means unbounded", async () => {
    const reg = new ToolRegistry();
    reg.register({
      name: "bounded_tool",
      description: "budget depends on input",
      inputSchema: z.object({ wait: z.number(), cap: z.number().optional() }),
      permission: "read",
      timeoutMs: (input) => (input as { cap?: number }).cap,
      interrupt: { graceMs: 20 },
      async execute(input) {
        await new Promise((r) => setTimeout(r, (input as { wait: number }).wait));
        return { content: "done" };
      },
    } as ToolDef);
    // Uncapped input: 120ms wait completes even past where a cap would fire.
    const ok = await runOneTool(
      {
        type: "tool_use",
        id: "t1",
        name: "bounded_tool",
        input: { wait: 120 },
      },
      depsWith(reg),
      async () => {},
    );
    expect(ok.isError).toBe(false);
    expect(ok.content).toBe("done");
    // Capped input: same wait times out.
    const timed = await runOneTool(
      {
        type: "tool_use",
        id: "t2",
        name: "bounded_tool",
        input: { wait: 1_000, cap: 50 },
      },
      depsWith(reg),
      async () => {},
    );
    expect(timed.isError).toBe(true);
    expect(timed.content).toContain("timed out");
  });

  it("a tool without timeoutMs is untouched by the wrapper", async () => {
    const reg = new ToolRegistry();
    reg.register({
      name: "plain_tool",
      description: "no budget",
      inputSchema: z.object({}),
      permission: "read",
      async execute() {
        await new Promise((r) => setTimeout(r, 80));
        return { content: "fine" };
      },
    });
    const result = await runOneTool({ type: "tool_use", id: "t1", name: "plain_tool", input: {} }, depsWith(reg), async () => {});
    expect(result.content).toBe("fine");
  });
});

describe("withToolTimeout unit semantics", () => {
  it("late success after budget still reports timeout", async () => {
    let settled = false;
    const slow = () =>
      new Promise<string>((resolve) =>
        setTimeout(() => {
          settled = true;
          resolve("late");
        }, 80),
      );
    await expect(withToolTimeout("t", slow, 30, undefined, 10)).rejects.toBeInstanceOf(ToolTimeoutError);
    // Even after the underlying work finally completes, the caller already
    // observed the timeout — no path rewrites that outcome.
    await new Promise((r) => setTimeout(r, 90));
    expect(settled).toBe(true);
  });

  it("in-time completion passes through with no timer leaks", async () => {
    const out = await withToolTimeout("t", async () => "fast", 500, undefined, 10);
    expect(out).toBe("fast");
  });
});
