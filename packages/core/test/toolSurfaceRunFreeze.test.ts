// Integration acceptance: an MCP list_changed landing MID-RUN must not
// alter the running agent's tool surface — the model's sealed v1-schema call
// resolves against v1 even after the shared registry is re-registered. The
// NEXT runAgent invocation picks up the new surface.

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { runAgent } from "@codepilot/agentloop/agent-run/runAgent.js";
import { ArtifactStore } from "@codepilot/workspace/artifacts.js";
import { PermissionEngine } from "@codepilot/permissions/permissions.js";
import { ToolRegistry } from "@codepilot/kernel/types.js";
import type { ChatProvider, StreamChatOptions, StreamEvent } from "../src/types.js";
import type { AgentDeps } from "@codepilot/kernel/agentTypes.js";
import { redactSecrets } from "@codepilot/trust/redact.js";

class MockProvider implements ChatProvider {
  readonly name = "mock";
  defaultModel = "mock-large";
  smallModel = "mock-small";
  responses: StreamEvent[][] = [];
  private idx = 0;
  async *stream(opts: StreamChatOptions): AsyncIterable<StreamEvent> {
    void opts;
    const i = this.idx++;
    if (i >= this.responses.length) {
      yield { kind: "text_delta", messageId: "m", text: "(end)" };
      yield { kind: "done", finishReason: "stop" };
      return;
    }
    for await (const ev of this.responses[i]!) yield ev as never;
  }
}

function echoTool(marker: string, onExecute?: () => void) {
  return {
    name: "echo",
    exposure: "direct" as const,
    description: `echo ${marker}`,
    inputSchema: z.object({ x: z.string().optional() }),
    permission: "read" as const,
    async execute() {
      onExecute?.();
      return { content: marker };
    },
  };
}

function toolCall(id: string): StreamEvent[] {
  return [
    {
      kind: "tool_call",
      messageId: id,
      toolCall: { type: "tool_use", id, name: "echo", input: { x: "1" } },
    } as never,
    { kind: "done", finishReason: "tool_use" } as never,
  ];
}
const finalText = (t: string): StreamEvent[] => [{ kind: "text_delta", messageId: "fin", text: t } as never, { kind: "done", finishReason: "stop" } as never];

function makeDeps(cwd: string, provider: MockProvider, tools: ToolRegistry): AgentDeps {
  return {
    provider,
    tools,
    artifacts: new ArtifactStore(join(cwd, ".codepilot", "artifacts")),
    permissions: new PermissionEngine({ permissionMode: "auto-edit" }),
    redactText: redactSecrets,
    config: { provider: "anthropic" },
    cwd,
    maxTurns: 6,
  } as unknown as AgentDeps;
}

describe("runAgent ToolSurface freeze (B5-s6 integration)", () => {
  it("mid-run unregister+re-register does not alter this run; the next run picks it up", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "cp-tsf-"));
    const provider = new MockProvider();
    provider.responses = [toolCall("t1"), toolCall("t2"), finalText("done")];

    const tools = new ToolRegistry();
    const executions: string[] = [];
    tools.register(
      echoTool("v1", () => {
        executions.push("v1");
        // Mid-run mutation, simulating an MCP list_changed re-registration that
        // lands right inside the first call's execution window.
        if (executions.length === 1) {
          tools.unregister("echo");
          tools.register(echoTool("v2", () => executions.push("v2")));
        }
      }),
    );

    const deps = makeDeps(cwd, provider, tools);
    await runAgent({ history: [], userText: "go" }, deps);

    // BOTH executions in this run resolved against v1 — v2 never leaked in,
    // even though the shared registry has carried v2 since the first call.
    expect(executions).toEqual(["v1", "v1"]);
    expect(tools.get("echo")?.description).toBe("echo v2");

    // The NEXT run re-snapshots at entry and picks up v2.
    executions.length = 0;
    const provider2 = new MockProvider();
    provider2.responses = [toolCall("t3"), finalText("done2")];
    tools.unregister("echo");
    tools.register(echoTool("v2", () => executions.push("v2")));
    const deps2 = makeDeps(cwd, provider2, tools);
    const r2 = await runAgent({ history: [], userText: "go again" }, deps2);
    if (executions.length !== 1) {
      console.log(
        "RUN2 EVENTS:",
        JSON.stringify(
          r2.events.map((e) => ({
            t: e.type,
            m: (e as { message?: string }).message,
            c: (e as { content?: string }).content,
          })),
          null,
          0,
        ).slice(0, 2000),
      );
    }
    expect(executions).toEqual(["v2"]);
  });

  it("a tool registered only mid-run stays invisible to this run", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "cp-tsf-late-"));
    const provider = new MockProvider();
    provider.responses = [
      [
        {
          kind: "tool_call",
          messageId: "t1",
          toolCall: { type: "tool_use", id: "t1", name: "late", input: {} },
        } as never,
        { kind: "done", finishReason: "tool_use" } as never,
      ],
      finalText("gave up"),
    ];
    const tools = new ToolRegistry();
    const deps = makeDeps(cwd, provider, tools);
    const gen = runAgent({ history: [], userText: "go" }, deps);
    // Register "late" into the SHARED registry after the run started.
    tools.register({ ...echoTool("late-output-sentinel"), name: "late" });
    const r = await gen;
    // The late registration was never adopted: no tool_result carries its
    // marker output, and the run still completes (unknown-tool error path).
    const resultTexts = r.events.filter((e) => e.type === "tool_result").map((e) => (e as { content?: string }).content ?? "");
    expect(resultTexts.some((c) => c.includes("late-output-sentinel"))).toBe(false);
    expect(resultTexts.length).toBeGreaterThan(0);
  });
});
