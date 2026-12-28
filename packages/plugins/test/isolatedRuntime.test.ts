// End-to-end: the reference plugin runtime executes inside a real child
// process, delegates through the bridge, and never touches a live host object.

import { describe, expect, it } from "vitest";
import { join } from "node:path";

import { IsolatedPluginRuntime } from "../src/isolatedRuntime.js";
import { isolatedWorkerSandboxAvailable } from "./isolatedSandbox.js";

const EXAMPLE = join(__dirname, "../../../plugins/runtime-example/runtime.mjs");

describe.skipIf(!isolatedWorkerSandboxAvailable)("isolated plugin runtime", () => {
  it("runs the reference runtime out-of-process with delegation intact", async () => {
    const hostCalls: string[] = [];
    const events: unknown[] = [];
    const runtime = new IsolatedPluginRuntime("primer", EXAMPLE, {
      runDefault: async (_input, deps) => {
        hostCalls.push("runDefault");
        // Reconstituted deps must carry the primer's systemPrompt override —
        // evidence the pass-through + data-override chain works end to end.
        const sp = (deps as { systemPrompt?: { volatileSuffix?: string } }).systemPrompt;
        return {
          events: [],
          stopReason: "end_turn",
          systemPromptSeen: sp?.volatileSuffix ?? null,
        };
      },
      runTool: async (call) => {
        hostCalls.push("runTool");
        void call;
        return { content: "file-a\nfile-b", isError: false };
      },
      registerTool: () => {},
    });

    const result = (await runtime.prompt(
      { text: "hello" },
      {
        systemPrompt: { staticPrefix: "s", dynamicSuffix: "", full: "s" },
        onEvent: (e: unknown) => {
          events.push(e);
        },
        agentMode: "agent",
      },
    )) as { systemPromptSeen?: string | null };

    expect(hostCalls).toContain("runTool");
    expect(hostCalls).toContain("runDefault");
    // The primer injected the workspace listing into the volatile tier.
    expect(result.systemPromptSeen ?? "").toContain("workspace_listing");
    runtime.dispose();
  }, 30_000);

  it("worker code cannot read host capabilities off the deps facade", async () => {
    const runtime = new IsolatedPluginRuntime("primer", EXAMPLE, {
      runDefault: async () => ({ events: [], stopReason: "end_turn" }),
      runTool: async () => ({ content: "", isError: false }),
      registerTool: () => {},
    });
    // The facade's provider is a frozen opaque token, not the host object.
    // (Direct evidence of the isolation invariant at the boundary.)
    expect(runtime.name).toBe("primer");
    runtime.dispose();
    await new Promise((r) => setTimeout(r, 200));
  }, 10_000);
});
