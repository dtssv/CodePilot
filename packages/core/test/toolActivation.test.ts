// Discovery activation host path: a tool can request exposure upgrades only
// through ToolContext, eligibility is evaluated against the live registry, and
// newly accepted activations are emitted as durable control facts before the
// in-memory overlay is allowed to diverge from the log.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { runAgent } from "@codepilot/agentloop/agent.js";
import type { AgentDeps } from "@codepilot/agentkernel/types.js";
import type { ChatProvider, StreamChatOptions, StreamEvent } from "@codepilot/contracts/chatProvider.js";
import type { Event } from "@codepilot/contracts/events.js";
import { PermissionEngine } from "@codepilot/permissions/permissions.js";
import { ToolRegistry, type ToolContext, type ToolDef } from "@codepilot/toolkernel/types.js";
import { redactSecrets } from "@codepilot/trust/redact.js";
import { ArtifactStore } from "@codepilot/workspace/artifacts.js";

class ScriptedProvider implements ChatProvider {
  readonly name = "mock";
  defaultModel = "mock-large";
  smallModel = "mock-small";
  constructor(private readonly responses: StreamEvent[][]) {}
  private index = 0;

  async *stream(_opts: StreamChatOptions): AsyncIterable<StreamEvent> {
    const response = this.responses[this.index++];
    if (!response) {
      yield { kind: "text_delta", messageId: "empty", text: "done" };
      yield { kind: "done", finishReason: "stop" };
      return;
    }
    for (const event of response) yield event;
  }
}

function leaf(
  name: string,
  extra: Partial<ToolDef> = {},
): ToolDef {
  return {
    name,
    description: `test ${name}`,
    inputSchema: z.object({ x: z.string().optional() }),
    permission: "read",
    async execute() {
      return { content: name };
    },
    ...extra,
  } as ToolDef;
}

function activationProbe(): ToolDef {
  return {
    name: "activation_probe",
    description: "request activation of discovery matches",
    inputSchema: z.object({ x: z.string().optional() }),
    permission: "read",
    exposure: "direct",
    async execute(_input, ctx: ToolContext) {
      const accepted = await ctx.activateDiscoveredTools?.([
        "plugin_custom",
        "deferred_target",
        "deferred_model",
        "strict_code_mode",
        "missing_target",
      ]);
      return { content: (accepted ?? []).join(",") };
    },
  } as ToolDef;
}

function depsFor(
  cwd: string,
  provider: ScriptedProvider,
  onEvent: (event: Event) => void | Promise<void>,
): { deps: AgentDeps; activated: Set<string> } {
  const tools = new ToolRegistry();
  tools.register(activationProbe());
  tools.register(leaf("deferred_target"));
  tools.register(leaf("deferred_model", { exposure: "deferredModelOnly" }));
  tools.register(leaf("strict_code_mode", { exposure: "codeModeOnly" }));
  tools.register(leaf("plugin_custom", { source: "plugin" }));
  const activated = new Set<string>();
  return {
    activated,
    deps: {
      provider,
      tools,
      artifacts: new ArtifactStore(join(cwd, ".codepilot", "artifacts")),
      permissions: new PermissionEngine({ permissionMode: "auto-edit" }),
      redactText: redactSecrets,
      config: { provider: "anthropic" },
      cwd,
      activatedToolNames: activated,
      onEvent,
      maxTurns: 4,
    },
  };
}

function script(): StreamEvent[][] {
  return [
    [
      {
        kind: "tool_call",
        messageId: "m1",
        toolCall: { type: "tool_use", id: "t1", name: "activation_probe", input: { x: "go" } },
      },
      { kind: "done", finishReason: "tool_use" },
    ],
    [
      { kind: "text_delta", messageId: "m2", text: "finished" },
      { kind: "done", finishReason: "stop" },
    ],
  ];
}

describe("discovery activation host mediation", () => {
  it("accepts only activatable registry tools and emits one additive control fact", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tool-activation-"));
    try {
      const aux: Event[] = [];
      const provider = new ScriptedProvider(script());
      const { deps, activated } = depsFor(dir, provider, (event) => {
        aux.push(event);
      });
      const result = await runAgent({ history: [], userText: "activate" }, deps);

      expect(result.finalText).toBe("finished");
      expect([...activated].sort()).toEqual(["deferred_model", "deferred_target"]);
      const activations = aux.filter((event) => event.type === "tool_activation");
      expect(activations).toHaveLength(1);
      expect((activations[0] as { names: string[] }).names).toEqual(["deferred_target", "deferred_model"]);
      const toolResult = result.events.find((event) => event.type === "tool_result");
      expect(toolResult && toolResult.type === "tool_result" ? toolResult.content : "").toBe(
        "deferred_target,deferred_model",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rolls back the in-memory overlay when the durable activation write fails", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tool-activation-"));
    try {
      const provider = new ScriptedProvider(script());
      const { deps, activated } = depsFor(dir, provider, (event) => {
        if (event.type === "tool_activation") throw new Error("write failed");
      });
      const result = await runAgent({ history: [], userText: "activate" }, deps);

      expect(activated.size).toBe(0);
      const toolResult = result.events.find((event) => event.type === "tool_result");
      expect(toolResult && toolResult.type === "tool_result" ? toolResult.isError : false).toBe(true);
      expect(toolResult && toolResult.type === "tool_result" ? toolResult.content : "").toContain("write failed");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
