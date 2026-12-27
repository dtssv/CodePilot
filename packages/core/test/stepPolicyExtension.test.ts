// Public step-policy extension point acceptance: a host-defined StepPolicy
// injected through AgentFactoryOptions takes effect inside runAgent — the
// review's "internal-only extension point" complaint is closed by contract,
// and this suite proves the contract end to end without mocking internals:
// (1) beforeSend verdicts surface as attributed policy_verdict events,
// (2) notice verdicts reach the next provider request as steering text,
// (3) afterStep observes the step outcome for host-side accounting.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { runAgent } from "@codepilot/agentloop/agent-run/runAgent.js";
import { ArtifactStore } from "@codepilot/workspace/artifacts.js";
import { PermissionEngine } from "@codepilot/permissions/permissions.js";
import { ToolRegistry } from "@codepilot/kernel/types.js";
import type { StepPolicy } from "@codepilot/agentloop/stepPolicy.js";
import type { ChatProvider, StreamChatOptions, StreamEvent } from "../src/types.js";
import type { AgentDeps } from "@codepilot/kernel/agentTypes.js";
import { redactSecrets } from "@codepilot/trust/redact.js";

class MockProvider implements ChatProvider {
  readonly name = "mock";
  defaultModel = "mock-large";
  smallModel = "mock-small";
  calls: StreamChatOptions[] = [];
  responses: StreamEvent[][] = [];
  private idx = 0;
  async *stream(opts: StreamChatOptions): AsyncIterable<StreamEvent> {
    this.calls.push(opts);
    const i = this.idx++;
    const scripted = this.responses[i];
    if (!scripted) {
      yield { kind: "text_delta", messageId: "m", text: "done" };
      yield { kind: "done", finishReason: "stop" };
      return;
    }
    for await (const ev of scripted) yield ev as never;
  }
}

function makeDeps(cwd: string, provider: MockProvider): AgentDeps {
  const tools = new ToolRegistry();
  tools.register({
    name: "echo",
    exposure: "direct",
    description: "echo",
    inputSchema: z.object({ x: z.string() }),
    permission: "read",
    async execute() {
      return { content: "echoed!", isError: false };
    },
  } as never);
  return {
    provider,
    tools,
    artifacts: new ArtifactStore(join(cwd, ".codepilot", "artifacts")),
    permissions: new PermissionEngine({ permissionMode: "auto-edit" }),
    redactText: redactSecrets,
    config: { provider: "anthropic" },
    cwd,
    maxTurns: 3,
  } as AgentDeps;
}

describe("public step-policy extension point", () => {
  it("a host-defined policy's verdicts and afterStep accounting take effect", async () => {
    const dir = mkdtempSync(join(tmpdir(), "step-policy-ext-"));
    try {
      const provider = new MockProvider();
      provider.responses = [
        [
          {
            kind: "tool_call",
            messageId: "m0",
            toolCall: {
              type: "tool_use",
              id: "t0",
              name: "echo",
              input: { x: "1" },
            },
          },
          { kind: "done", finishReason: "stop" },
        ],
      ];
      const afterStepCalls: string[] = [];
      const custom: StepPolicy = {
        name: "hostCustom",
        beforeSend() {
          return [{ kind: "notice", text: "host-policy-steer-marker" }];
        },
        afterStep(_ctx, outcome) {
          afterStepCalls.push(`${outcome.kind}:${outcome.toolCallCount}`);
        },
      };
      // policy_verdict is an aux (observational) event: it flows through
      // deps.onEvent, not the result transcript — collect it there.
      const auxEvents: Array<Record<string, unknown>> = [];
      const deps = makeDeps(dir, provider);
      deps.onEvent = async (e) => {
        auxEvents.push(e as never);
      };
      const r = await runAgent({ history: [], userText: "go" }, deps, {
        policies: [custom],
      });
      void r;
      // (1) verdict attribution: the aux stream names the host policy
      const verdictEvent = auxEvents.find((e) => e.type === "policy_verdict" && (e as { policy?: string }).policy === "hostCustom");
      expect(verdictEvent).toBeTruthy();
      // (2) the notice verdict reaches the wire as steering text on a later call
      const wireText = JSON.stringify(provider.calls);
      expect(wireText).toContain("host-policy-steer-marker");
      // (3) afterStep observed the tool-dispatching step
      expect(afterStepCalls.some((s) => s.includes("1"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("omitting policies keeps the defaults (injection is strictly opt-in)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "step-policy-ext-"));
    try {
      const provider = new MockProvider();
      const r = await runAgent({ history: [], userText: "hi" }, makeDeps(dir, provider));
      // default pipeline answers cleanly with no host markers anywhere
      expect(r.finalText).toBe("done");
      const wireText = JSON.stringify(provider.calls.map((c) => c.messages));
      expect(wireText).not.toContain("host-policy-steer-marker");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
