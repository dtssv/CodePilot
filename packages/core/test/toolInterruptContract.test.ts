import { describe, expect, it } from "vitest";
import { redactSecrets } from "@codepilot/trust/redact.js";
import { z } from "zod";
import { ToolScheduler } from "@codepilot/agentloop/toolScheduler.js";
import { runOneTool } from "@codepilot/agentloop/agentTools.js";
import type { AgentDeps } from "@codepilot/kernel/agentTypes.js";
import { PermissionEngine } from "@codepilot/permissions/permissions.js";
import { bashTool, writeFileTool } from "@codepilot/session/tools/index.js";
import { DEFAULT_TOOL_INTERRUPT_GRACE_MS, effectiveToolInterrupt, ToolRegistry, type ToolDef } from "@codepilot/kernel/types.js";
import type { ToolUseBlock } from "../src/types.js";

function tc(id: string, name: string): ToolUseBlock {
  return { type: "tool_use", id, name, input: {} };
}

function signalTool(name: string, behavior: "cancel" | "block", seen: Map<string, AbortSignal | undefined>): ToolDef {
  return {
    name,
    description: "observe cancellation signal",
    inputSchema: z.object({}),
    permission: "read",
    interrupt: { behavior },
    async execute(_input, ctx) {
      seen.set(name, ctx.signal);
      return { content: "done" };
    },
  };
}

function depsFor(tool: ToolDef, signal?: AbortSignal): AgentDeps {
  const tools = new ToolRegistry();
  tools.register(tool);
  return {
    tools,
    signal,
    permissions: new PermissionEngine({ permissionMode: "auto-edit" }),
    redactText: redactSecrets,
    config: { provider: "anthropic" },
  } as unknown as AgentDeps;
}

describe("tool interrupt contract", () => {
  it("defaults external and in-memory tools to cooperative cancellation", () => {
    expect(effectiveToolInterrupt(undefined)).toEqual({
      behavior: "cancel",
      termination: "cooperative",
      graceMs: DEFAULT_TOOL_INTERRUPT_GRACE_MS,
    });
    expect(effectiveToolInterrupt({ interrupt: undefined })).toEqual({
      behavior: "cancel",
      termination: "cooperative",
      graceMs: DEFAULT_TOOL_INTERRUPT_GRACE_MS,
    });
    const externalDefault = { source: "mcp", interrupt: undefined } as const;
    const pluginBlock = {
      source: "plugin",
      interrupt: { behavior: "block" as const },
    } as const;
    expect(effectiveToolInterrupt(externalDefault).behavior).toBe("cancel");
    expect(effectiveToolInterrupt(pluginBlock).behavior).toBe("block");
  });

  it("declares process termination for bash and atomic completion for writes", () => {
    expect(effectiveToolInterrupt(bashTool)).toEqual({
      behavior: "cancel",
      termination: "terminating",
      graceMs: 5_000,
    });
    expect(effectiveToolInterrupt(writeFileTool).behavior).toBe("block");
  });

  it("discard aborts cancellable tools but not blocking tools", async () => {
    const signals = new Map<string, AbortSignal | undefined>();
    const gates = new Map<string, () => void>();
    const scheduler = new ToolScheduler({
      isParallelSafe: () => true,
      interruptForTool: (call) => ({
        behavior: call.name === "blocking" ? "block" : "cancel",
        termination: "cooperative",
        graceMs: 10,
      }),
      run: async (call, signal) => {
        signals.set(call.name, signal);
        await new Promise<void>((resolve) => {
          gates.set(call.name, resolve);
        });
        return { content: call.name };
      },
    });
    scheduler.admit(tc("1", "cancellable"));
    scheduler.admit(tc("2", "blocking"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    scheduler.discard();
    expect(signals.get("cancellable")?.aborted).toBe(true);
    expect(signals.get("blocking")?.aborted).toBe(false);
    gates.get("cancellable")!();
    gates.get("blocking")!();
    const results = await scheduler.awaitAll();
    expect(results.map((r) => r.content)).toEqual(["cancellable", "blocking"]);
  });

  it("runOneTool keeps the turn abort away from blocking tools after they start", async () => {
    const seen = new Map<string, AbortSignal | undefined>();
    const cancellable = signalTool("cancellable", "cancel", seen);
    const blocking = signalTool("blocking", "block", seen);
    const cancellableDeps = depsFor(cancellable);
    const blockingDeps = depsFor(blocking);
    const cancellableAbort = new AbortController();
    const blockingAbort = new AbortController();
    cancellableDeps.signal = cancellableAbort.signal;
    blockingDeps.signal = blockingAbort.signal;

    const cancelRun = runOneTool(tc("1", "cancellable"), cancellableDeps, async () => {});
    const blockRun = runOneTool(tc("2", "blocking"), blockingDeps, async () => {});
    await new Promise((resolve) => setTimeout(resolve, 0));
    cancellableAbort.abort();
    blockingAbort.abort();
    await Promise.all([cancelRun, blockRun]);

    expect(seen.get("cancellable")?.aborted).toBe(true);
    expect(seen.get("blocking")).toBeUndefined();
  });

  it("bash abort reaches the shell so cooperative cleanup can run", async () => {
    if (process.platform === "win32") return;
    const controller = new AbortController();
    const run = bashTool.execute(
      {
        command: "trap 'echo cleanup-ran; exit 0' INT; while true; do sleep 1; done",
        timeout: 10_000,
      },
      {
        cwd: process.cwd(),
        signal: controller.signal,
        artifact: async () => "art_x",
        readArtifact: async () => "",
      } as never,
    );
    // The trap has to be installed inside the jail before the abort. bwrap and
    // sandbox-exec both take longer than a few dozen milliseconds to reach it.
    setTimeout(() => controller.abort(), 600);
    const result = await run;
    expect(result.content).toContain("cleanup-ran");
  });
});
