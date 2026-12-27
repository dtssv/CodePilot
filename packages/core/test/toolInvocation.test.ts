import { mkdtempSync, rmSync } from "node:fs";
import { redactSecrets } from "@codepilot/trust/redact.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { runAgent, type AgentDeps } from "@codepilot/agentloop/agent.js";
import { PermissionEngine } from "@codepilot/permissions/permissions.js";
import { ArtifactStore } from "@codepilot/workspace/artifacts.js";
import { ToolRegistry } from "@codepilot/kernel/types.js";
import type { Event } from "../src/types.js";
import { emptyObjectSchema, ScriptedChatProvider, textTurn } from "./helpers/sessionTestkit.js";

describe("tool invocation metadata", () => {
  it("persists tool source and MCP identity on call/start/result lifecycle events", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tool-invocation-"));
    try {
      const tools = new ToolRegistry();
      tools.register({
        name: "local_lookup",
        description: "builtin-shaped test tool",
        inputSchema: emptyObjectSchema,
        permission: "read",
        async execute() {
          return { content: "local" };
        },
      } as never);
      tools.register({
        name: "mcp__docs__search",
        description: "mcp-shaped test tool",
        inputSchema: emptyObjectSchema,
        permission: "network",
        source: "mcp",
        mcpMeta: { server: "docs", toolName: "search", jsonSchema: {} },
        async execute() {
          return { content: "remote" };
        },
      } as never);
      const provider = new ScriptedChatProvider([
        [
          {
            kind: "tool_call",
            messageId: "m_tools",
            toolCall: {
              type: "tool_use",
              id: "call_local",
              name: "local_lookup",
              input: {},
            },
          },
          {
            kind: "tool_call",
            messageId: "m_tools",
            toolCall: {
              type: "tool_use",
              id: "call_mcp",
              name: "mcp__docs__search",
              input: {},
            },
          },
          { kind: "done", finishReason: "tool_use" },
        ],
        textTurn("done"),
      ]);
      const events: Event[] = [];
      const deps: AgentDeps = {
        provider,
        tools,
        artifacts: new ArtifactStore(join(dir, "artifacts")),
        permissions: new PermissionEngine({ permissionMode: "auto-edit" }),
        redactText: redactSecrets,
        config: { provider: "openai", model: "mock" },
        cwd: dir,
        maxTurns: 3,
        onEvent: (e) => void events.push(e),
      };

      await runAgent({ history: [], userText: "run" }, deps);
      const localCall = events.find((e) => e.type === "tool_call" && e.id === "call_local");
      const mcpCall = events.find((e) => e.type === "tool_call" && e.id === "call_mcp");
      const mcpStarted = events.find((e) => e.type === "tool_started" && e.toolCallId === "call_mcp");
      const mcpResult = events.find((e) => e.type === "tool_result" && e.toolCallId === "call_mcp");

      expect(localCall).toMatchObject({ invocation: { source: "builtin" } });
      expect(mcpCall).toMatchObject({
        invocation: { source: "mcp", mcpServer: "docs", mcpToolName: "search" },
      });
      expect(mcpStarted).toMatchObject({
        invocation: { source: "mcp", mcpServer: "docs", mcpToolName: "search" },
      });
      expect(mcpResult).toMatchObject({
        invocation: { source: "mcp", mcpServer: "docs", mcpToolName: "search" },
      });
      const invocationEvents = events.filter((e) => e.type === "tool_invocation" && e.invocationId === "call_mcp");
      expect(invocationEvents.map((e) => (e.type === "tool_invocation" ? e.phase : ""))).toEqual(["started", "finished"]);
      expect(invocationEvents[0]).toMatchObject({
        invocation: { source: "mcp", mcpServer: "docs", mcpToolName: "search" },
      });
      expect(invocationEvents[1]).toMatchObject({ ok: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
