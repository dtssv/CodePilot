// Tool-availability notices: the wire set is session-monotonic for cache
// continuity, so after a mode switch a schema can stay visible while no
// longer callable. The model is told through the volatile runtime context —
// never the persisted transcript — which visible tools would be refused.

import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

import { runAgent } from "@codepilot/agentloop/agent.js";
import type { AgentDeps } from "@codepilot/agentloop/agent.js";
import { ToolRegistry } from "@codepilot/kernel/types.js";
import { ArtifactStore } from "@codepilot/workspace/artifacts.js";
import { PermissionEngine } from "@codepilot/permissions/permissions.js";
import type { ChatProvider, StreamChatOptions, StreamEvent } from "@codepilot/contracts/chatProvider.js";
import type { Event } from "../src/types.js";
import { redactSecrets } from "@codepilot/trust/redact.js";

class MockProvider implements ChatProvider {
  readonly name = "mock";
  defaultModel = "mock-large";
  smallModel = "mock-small";
  calls: StreamChatOptions[] = [];
  async *stream(opts: StreamChatOptions): AsyncIterable<StreamEvent> {
    this.calls.push(opts);
    yield { kind: "text_delta", messageId: "m", text: "ok" };
    yield { kind: "done", finishReason: "stop" };
  }
}

function writeTool() {
  return {
    name: "write_file",
    exposure: "direct" as const,
    description: "write a file",
    inputSchema: z.object({ path: z.string() }),
    permission: "write" as const,
    async execute() {
      return { content: "ok" };
    },
  };
}

function readTool() {
  return {
    name: "read_file",
    exposure: "direct" as const,
    description: "read a file",
    inputSchema: z.object({ path: z.string() }),
    permission: "read" as const,
    async execute() {
      return { content: "ok" };
    },
  };
}

function deps(cwd: string, provider: MockProvider, extra: Partial<AgentDeps> = {}): AgentDeps {
  const tools = new ToolRegistry();
  tools.register(writeTool());
  tools.register(readTool());
  return {
    provider,
    tools,
    artifacts: new ArtifactStore(join(cwd, ".codepilot", "artifacts")),
    permissions: new PermissionEngine({ permissionMode: "auto-edit" }),
    redactText: redactSecrets,
    config: { provider: "anthropic" },
    cwd,
    maxTurns: 3,
    systemPrompt: { staticPrefix: "SYS", dynamicSuffix: "" },
    ...extra,
  };
}

function sentText(provider: MockProvider): string {
  return provider.calls
    .flatMap((call) => call.messages)
    .flatMap((m) => m.content)
    .filter((c): c is { type: "text"; text: string } => c.type === "text")
    .map((c) => c.text)
    .join("\n");
}

describe("tool availability notices", () => {
  it("no notice while every visible tool is callable", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tan-"));
    const provider = new MockProvider();
    const advertised = new Set<string>();
    await runAgent(
      { history: [], userText: "go" },
      {
        ...deps(dir, provider),
        advertisedToolNames: advertised,
        agentMode: "agent",
      },
    );
    expect(sentText(provider)).not.toContain("NOT callable");
    expect(advertised.has("write_file")).toBe(true);
    rmSync(dir, { recursive: true, force: true });
  });

  it("after a mode switch, a sticky schema the mode forbids is called out as not callable", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tan-"));
    const advertised = new Set<string>();
    const first = new MockProvider();
    await runAgent(
      { history: [], userText: "go" },
      {
        ...deps(dir, first),
        advertisedToolNames: advertised,
        agentMode: "agent",
      },
    );

    const second = new MockProvider();
    const emitted: Event[] = [];
    await runAgent(
      { history: [], userText: "now just plan" },
      {
        ...deps(dir, second),
        advertisedToolNames: advertised,
        agentMode: "plan",
        onEvent: (e) => void emitted.push(e),
      },
    );

    const text = sentText(second);
    expect(text).toContain("NOT callable");
    expect(text).toContain("write_file");
    expect(text).toContain("<system_notice>");
    // The notice rides the volatile context only — never a transcript event.
    const inTranscript = emitted.some((e) => e.type === "message" && e.content.some((c) => c.type === "text" && c.text.includes("NOT callable")));
    expect(inTranscript).toBe(false);
    rmSync(dir, { recursive: true, force: true });
  });

  it("names newly available tools once the set grows across runs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tan-"));
    const advertised = new Set<string>();
    const first = new MockProvider();
    // First run in plan mode: write_file neither callable nor advertised.
    await runAgent(
      { history: [], userText: "plan first" },
      {
        ...deps(dir, first),
        advertisedToolNames: advertised,
        agentMode: "plan",
      },
    );
    expect(advertised.has("write_file")).toBe(false);

    const second = new MockProvider();
    await runAgent(
      { history: [], userText: "now implement" },
      {
        ...deps(dir, second),
        advertisedToolNames: advertised,
        agentMode: "agent",
      },
    );
    expect(sentText(second)).toContain("Newly available");
    expect(sentText(second)).toContain("write_file");
    rmSync(dir, { recursive: true, force: true });
  });
});
