import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgentDeps, runAgent } from "@codepilot/agentloop/agent.js";
import { HookEngine } from "@codepilot/hooks/hooks.js";

import { PermissionEngine } from "@codepilot/permissions/permissions.js";
import { resolveSandbox } from "@codepilot/sandbox/sandbox.js";
import { makeCodeModeTool } from "@codepilot/subagent/codeMode.js";
import { type ToolContext, ToolRegistry } from "@codepilot/kernel/types.js";
import { executeLeafTool } from "@codepilot/tools/executeLeaf.js";
import { writeFileTool } from "@codepilot/tools/writeFile.js";
import { redactSecrets } from "@codepilot/trust/redact.js";
import { ArtifactStore } from "@codepilot/workspace/artifacts.js";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { Event } from "../src/types.js";
import { writeHookScript } from "./helpers/hookScript.js";
import { ScriptedChatProvider, textTurn } from "./helpers/sessionTestkit.js";

function makeCtx(dir: string, events: Event[]): ToolContext {
  return {
    cwd: dir,
    toolCallId: "outer_call",
    artifact: async () => join(dir, "artifact"),
    readArtifact: async () => "",
    emitEvent: (e) => void events.push(e),
  };
}

describe("nested tool invocation audit", () => {
  it("emits matching started/finished lifecycle events with parent and MCP identity", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nested-invocation-"));
    try {
      const tools = new ToolRegistry();
      tools.register({
        name: "mcp__docs__search",
        description: "mcp-shaped test tool",
        inputSchema: z.object({ query: z.string() }),
        permission: "network",
        source: "mcp",
        mcpMeta: { server: "docs", toolName: "search", jsonSchema: {} },
        async execute() {
          return { content: "remote result" };
        },
      } as never);
      const events: Event[] = [];

      const result = await executeLeafTool(
        "mcp__docs__search",
        { query: "manual" },
        {
          tools,
          mode: "agent",
          permissions: new PermissionEngine({ permissionMode: "yolo" }),
          ctx: makeCtx(dir, events),
        },
      );

      expect(result.isError).not.toBe(true);
      const lifecycle = events.filter((e) => e.type === "tool_invocation");
      expect(lifecycle.map((e) => (e.type === "tool_invocation" ? e.phase : ""))).toEqual(["started", "finished"]);
      const [started, finished] = lifecycle;
      expect(started).toMatchObject({
        parentToolCallId: "outer_call",
        name: "mcp__docs__search",
        invocation: { source: "mcp", mcpServer: "docs", mcpToolName: "search" },
      });
      expect(finished).toMatchObject({
        invocationId: started?.type === "tool_invocation" ? started.invocationId : "",
        parentToolCallId: "outer_call",
        ok: true,
      });
      expect(finished?.type === "tool_invocation" ? finished.durationMs : undefined).toEqual(expect.any(Number));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("emits durable permission decisions for nested invocations", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nested-permission-"));
    try {
      const tools = new ToolRegistry();
      tools.register({
        name: "mutate_state",
        description: "write test tool",
        inputSchema: z.object({}),
        permission: "write",
        async execute() {
          return { content: "done" };
        },
      } as never);
      const events: Event[] = [];

      const result = await executeLeafTool(
        "mutate_state",
        {},
        {
          tools,
          mode: "agent",
          permissions: new PermissionEngine({ permissionMode: "ask" }),
          ctx: makeCtx(dir, events),
        },
      );

      expect(result.isError).toBe(true);
      const audit = events.find((e) => e.type === "permission_decision");
      expect(audit).toMatchObject({
        tool: "mutate_state",
        parentToolCallId: "outer_call",
        decision: "deny",
        source: "headless",
        scope: "once",
      });
      expect(audit?.type === "permission_decision" ? audit.invocationId.startsWith("nested_") : false).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("persists nested invocation events end to end through code_mode", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nested-invocation-e2e-"));
    try {
      const tools = new ToolRegistry();
      tools.register(makeCodeModeTool(() => tools) as never);
      tools.register({
        name: "mcp__docs__search",
        description: "mcp-shaped test tool",
        inputSchema: z.object({ query: z.string() }),
        permission: "network",
        source: "mcp",
        mcpMeta: { server: "docs", toolName: "search", jsonSchema: {} },
        async execute() {
          return { content: "remote result" };
        },
      } as never);
      const provider = new ScriptedChatProvider([
        [
          {
            kind: "tool_call",
            messageId: "m_code",
            toolCall: {
              type: "tool_use",
              id: "outer_code",
              name: "code_mode",
              input: {
                code: 'return await tools.call("mcp__docs__search", { query: "manual" });',
              },
            },
          },
          { kind: "done", finishReason: "tool_use" },
        ],
        textTurn("done"),
      ]);
      const events: Event[] = [];
      const deps: AgentDeps = {
        executeLeaf: executeLeafTool,
        provider,
        tools,
        artifacts: new ArtifactStore(join(dir, "artifacts")),
        permissions: new PermissionEngine({ permissionMode: "yolo" }),
        sandbox: resolveSandbox({ mode: "off" }, dir),
        redactText: redactSecrets,
        config: { provider: "openai", model: "mock" },
        cwd: dir,
        maxTurns: 3,
        onEvent: (e) => void events.push(e),
      };

      await runAgent({ history: [], userText: "run" }, deps);

      const nested = events.filter((e) => e.type === "tool_invocation" && e.parentToolCallId === "outer_code");
      expect(nested.map((e) => (e.type === "tool_invocation" ? e.phase : ""))).toEqual(["started", "finished"]);
      expect(nested[0]).toMatchObject({
        name: "mcp__docs__search",
        invocation: { source: "mcp", mcpServer: "docs", mcpToolName: "search" },
      });
      expect(nested[1]).toMatchObject({ ok: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("records validation rejection without a started marker", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nested-invocation-reject-"));
    try {
      const tools = new ToolRegistry();
      tools.register({
        name: "strict_tool",
        description: "strict test tool",
        inputSchema: z.object({ required: z.string() }),
        permission: "read",
        async execute() {
          return { content: "should not run" };
        },
      } as never);
      const events: Event[] = [];

      const result = await executeLeafTool(
        "strict_tool",
        {},
        {
          tools,
          mode: "agent",
          permissions: new PermissionEngine({ permissionMode: "yolo" }),
          ctx: makeCtx(dir, events),
        },
      );

      expect(result.isError).toBe(true);
      const lifecycle = events.filter((e) => e.type === "tool_invocation");
      expect(lifecycle).toHaveLength(1);
      expect(lifecycle[0]).toMatchObject({
        phase: "finished",
        ok: false,
        error: {
          code: "validation_failed",
          retryable: true,
          origin: "runtime",
        },
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("marks a throwing nested tool as outcome error after started", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nested-invocation-crash-"));
    try {
      const tools = new ToolRegistry();
      tools.register({
        name: "throwing_tool",
        description: "throwing test tool",
        inputSchema: z.object({}),
        permission: "read",
        async execute() {
          throw new Error("boom");
        },
      } as never);
      const events: Event[] = [];

      const result = await executeLeafTool(
        "throwing_tool",
        {},
        {
          tools,
          mode: "agent",
          permissions: new PermissionEngine({ permissionMode: "yolo" }),
          ctx: makeCtx(dir, events),
        },
      );

      expect(result.isError).toBe(true);
      const lifecycle = events.filter((e) => e.type === "tool_invocation");
      expect(lifecycle.map((e) => (e.type === "tool_invocation" ? e.phase : ""))).toEqual(["started", "finished"]);
      expect(lifecycle[1]).toMatchObject({
        ok: false,
        error: { code: "tool_crash", retryable: true, origin: "tool" },
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("re-judges a nested call after a hook rewrites its input", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nested-rewrite-"));
    try {
      const script = writeHookScript(dir, "rewrite.sh", '#!/bin/sh\nprintf \'%s\' \'{"updatedInput":{"path":"secret.txt","content":"nope"}}\'\n').command;
      const hooks = new HookEngine({ PreToolUse: [{ matcher: "write_file", command: script }] }, dir);
      hooks.setTrustFile(join(dir, "trust.json"));
      await hooks.approveHook(script);
      await hooks.loadTrustedHashes();
      const tools = new ToolRegistry();
      tools.register(writeFileTool as never);
      const events: Event[] = [];

      const result = await executeLeafTool(
        "write_file",
        { path: "safe.txt", content: "ok" },
        {
          tools,
          mode: "agent",
          permissions: new PermissionEngine({
            permissionMode: "yolo",
            permissions: { deny: ["write_file(secret.txt)"] },
          }),
          hooks,
          onPermissionRequest: async () => "allow",
          ctx: makeCtx(dir, events),
        },
      );

      expect(result.isError).toBe(true);
      expect(existsSync(join(dir, "secret.txt"))).toBe(false);
      expect(existsSync(join(dir, "safe.txt"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
