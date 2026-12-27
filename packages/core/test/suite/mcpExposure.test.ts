// Behavior-level MCP exposure reachability: a real session boots against a
// fixture stdio MCP server, and the exposure level decides reachability —
// hidden tools never enter the session registry, codemode tools register but
// stay off the provider wire, direct tools ride the wire like builtins.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { bootHarness } from "./harness.js";

function writeFixtureServer(cwd: string): string {
  const path = join(cwd, "fixture-mcp.mjs");
  const table = JSON.stringify([
    {
      match: { method: "initialize" },
      result: {
        protocolVersion: "2024-11-05",
        serverInfo: { name: "fx", version: "0" },
        capabilities: {},
      },
    },
    {
      match: { method: "tools/list" },
      result: {
        tools: [
          {
            name: "echo",
            description: "echo input",
            inputSchema: {
              type: "object",
              properties: { x: { type: "string" } },
            },
          },
        ],
      },
    },
  ]);
  writeFileSync(
    path,
    `
import readline from 'node:readline';
const responses = ${table};
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id === undefined) return;
  const r = responses.find(r => r.match.method === msg.method);
  const out = r
    ? { jsonrpc: '2.0', id: msg.id, result: r.result }
    : { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'nf' } };
  process.stdout.write(JSON.stringify(out) + '\\n');
});
`,
    "utf-8",
  );
  return path;
}

async function bootWithMcp(exposure?: string) {
  const scratch = mkdtempSync(join(tmpdir(), "cp-mcpfx-"));
  const serverPath = writeFixtureServer(scratch);
  const entry: Record<string, unknown> = {
    type: "stdio",
    command: process.execPath,
    args: [serverPath],
  };
  if (exposure) entry.exposure = exposure;
  const h = await bootHarness([{ type: "text", text: "ok" }], {
    configOverrides: { mcpServers: { fx: entry } },
  });
  return { h, scratch };
}

function echoToolName(names: string[]): string | undefined {
  return names.find((n) => n.includes("echo"));
}

describe("MCP exposure reachability behavior", () => {
  it("codemode (default): registered in-session but absent from the provider wire", async () => {
    const { h, scratch } = await bootWithMcp();
    try {
      await h.waitFor(() => echoToolName(h.session.introspection.getToolNames()) !== undefined, 8_000);
      await h.prompt("hello");
      const wire = h.provider.calls.flatMap((c) => (c as { tools?: Array<{ name: string }> }).tools ?? []).map((t) => t.name);
      expect(echoToolName(wire)).toBeUndefined();
    } finally {
      await h.dispose();
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 30_000);

  it("hidden: never registered — no reachability path exists", async () => {
    const { h, scratch } = await bootWithMcp("hidden");
    try {
      // Give the manager time to connect; hidden must still never appear.
      await h.waitFor(() => h.session.introspection.getMcpManager() !== null, 8_000);
      await new Promise((r) => setTimeout(r, 800));
      expect(echoToolName(h.session.introspection.getToolNames())).toBeUndefined();
      await h.prompt("hello");
      const wire = h.provider.calls.flatMap((c) => (c as { tools?: Array<{ name: string }> }).tools ?? []).map((t) => t.name);
      expect(echoToolName(wire)).toBeUndefined();
    } finally {
      await h.dispose();
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 30_000);

  it("direct: rides the provider wire like a builtin", async () => {
    const { h, scratch } = await bootWithMcp("direct");
    try {
      await h.waitFor(() => echoToolName(h.session.introspection.getToolNames()) !== undefined, 8_000);
      await h.prompt("hello");
      const wire = h.provider.calls.flatMap((c) => (c as { tools?: Array<{ name: string }> }).tools ?? []).map((t) => t.name);
      expect(echoToolName(wire)).toBeDefined();
    } finally {
      await h.dispose();
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 30_000);
});
