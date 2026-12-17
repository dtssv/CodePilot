// MCP structuredContent end-to-end: a real stdio server advertises a tool
// with outputSchema; its structured result must reach the ToolResult channel
// and be kernel-validated against the server-declared schema — a violating
// server surfaces as a tool error, never silent corruption.
import { describe, expect, it, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

import { startMcp } from "../src/mcp/sessionBind.js";
import type { SessionMcpHost } from "../src/mcp/sessionBind.js";
import type { CodepilotConfig } from "@codepilot/contracts/config.js";
import { ToolRegistry } from "@codepilot/toolkernel/types.js";
import { runOneTool } from "@codepilot/agentloop/agent-tools.js";
import type { AgentDeps } from "@codepilot/agentkernel/types.js";
import { PermissionEngine } from "@codepilot/permissions/permissions.js";

let dir: string | undefined;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

// Mock server: one tool `get_widget` with a declared outputSchema, annotated
// read-only so the permission tier does not gate what is a structured-channel
// test, not a permission test. Behavior is
// control-file-free — the `mode` argument selects a conforming result, a
// VIOLATING result (wrong types), or a structured-only result with no content
// array at all.
function writeStructuredServer(): string {
  dir = mkdtempSync(join(tmpdir(), "mcp-struct-"));
  const path = join(dir, "server.mjs");
  const body = `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
const outputSchema = {
  type: 'object',
  properties: { name: { type: 'string' }, weight: { type: 'number' } },
  required: ['name', 'weight'],
};
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id === undefined) return;
  let out;
  if (msg.method === 'initialize') {
    out = { jsonrpc: '2.0', id: msg.id, result: {
      protocolVersion: '2024-11-05',
      serverInfo: { name: 'mock', version: '0' },
      capabilities: {},
    } };
  } else if (msg.method === 'tools/list') {
    out = { jsonrpc: '2.0', id: msg.id, result: { tools: [{
      name: 'get_widget',
      description: 'widget fetcher',
      inputSchema: { type: 'object', properties: { mode: { type: 'string' } } },
      outputSchema,
      annotations: { readOnlyHint: true },
    }] } };
  } else if (msg.method === 'tools/call') {
    const mode = msg.params?.arguments?.mode ?? 'ok';
    if (mode === 'violate') {
      out = { jsonrpc: '2.0', id: msg.id, result: {
        content: [{ type: 'text', text: 'widget: broken' }],
        structuredContent: { name: 42, weight: 'heavy' },
      } };
    } else if (mode === 'bare') {
      out = { jsonrpc: '2.0', id: msg.id, result: {
        structuredContent: { name: 'bare-widget', weight: 1 },
      } };
    } else {
      out = { jsonrpc: '2.0', id: msg.id, result: {
        content: [{ type: 'text', text: 'widget: alpha' }],
        structuredContent: { name: 'alpha', weight: 3.5 },
      } };
    }
  } else {
    out = { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'method not found' } };
  }
  process.stdout.write(JSON.stringify(out) + '\\n');
});
`;
  writeFileSync(path, body, "utf-8");
  return path;
}

async function startWithServer(serverPath: string): Promise<{
  registry: ToolRegistry;
  stop: () => Promise<void>;
}> {
  const registry = new ToolRegistry();
  const config = {
    mcpServers: {
      structtest: { command: process.execPath, args: [serverPath] },
    },
  } as unknown as CodepilotConfig;
  const host: SessionMcpHost = {
    config,
    cwd: dir!,
    withToolRegistry: (fn) => fn(registry),
  };
  const mgr = await startMcp(host);
  if (!mgr) throw new Error("manager did not start");
  return { registry, stop: () => mgr.stopAll() };
}

function depsFor(registry: ToolRegistry): AgentDeps {
  return {
    tools: registry,
    permissions: new PermissionEngine({ permissionMode: "yolo" }),
  } as unknown as AgentDeps;
}

describe("MCP structuredContent end-to-end", () => {
  it("structured payload reaches the ToolResult channel validated", async () => {
    const serverPath = writeStructuredServer();
    const { registry, stop } = await startWithServer(serverPath);
    try {
      const toolName = [...registry.names()].find((n) => n.includes("get_widget"));
      expect(toolName, "widget tool registered").toBeDefined();
      const result = await runOneTool(
        { type: "tool_use", id: "t1", name: toolName!, input: { mode: "ok" } },
        depsFor(registry),
        async () => {},
      );
      expect(result.isError).toBe(false);
      expect(result.content).toContain("widget: alpha");
      // The execution result carries the payload for programmatic consumers;
      // executeTurnTools forwards it onto the tool_result event verbatim
      // (the model transcript builder constructs provider blocks field by
      // field and never copies it — agent-messages.ts pushResult).
      expect((result as { structuredContent?: unknown }).structuredContent).toEqual({
        name: "alpha",
        weight: 3.5,
      });
    } finally {
      await stop();
    }
  }, 20_000);

  it("a result violating the server-declared outputSchema surfaces as a tool error", async () => {
    const serverPath = writeStructuredServer();
    const { registry, stop } = await startWithServer(serverPath);
    try {
      const toolName = [...registry.names()].find((n) => n.includes("get_widget"))!;
      const result = await runOneTool(
        { type: "tool_use", id: "t1", name: toolName, input: { mode: "violate" } },
        depsFor(registry),
        async () => {},
      );
      expect(result.isError).toBe(true);
      expect(result.content).toContain("outputSchema");
    } finally {
      await stop();
    }
  }, 20_000);

  it("a structured-only result without a content array is not an empty-response error", async () => {
    const serverPath = writeStructuredServer();
    const { registry, stop } = await startWithServer(serverPath);
    try {
      const toolName = [...registry.names()].find((n) => n.includes("get_widget"))!;
      const result = await runOneTool(
        { type: "tool_use", id: "t1", name: toolName, input: { mode: "bare" } },
        depsFor(registry),
        async () => {},
      );
      expect(result.isError).not.toBe(true);
      expect(result.content).not.toContain("empty MCP response");
    } finally {
      await stop();
    }
  }, 20_000);
});
