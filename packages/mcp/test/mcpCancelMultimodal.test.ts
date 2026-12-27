import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpStdioClient } from "../src/mcpStdio.js";

function writeServer(body: string): {
  path: string;
  recordPath: string;
  cleanup: () => void;
} {
  const dir = mkdtempSync(join(tmpdir(), "mcp-cancel-"));
  const path = join(dir, "server.mjs");
  const recordPath = join(dir, "frames.jsonl");
  writeFileSync(
    path,
    `import readline from 'node:readline';
import { appendFileSync } from 'node:fs';
const recordPath = ${JSON.stringify(recordPath)};
const rl = readline.createInterface({ input: process.stdin });
${body}
`,
    "utf-8",
  );
  return {
    path,
    recordPath,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

describe("MCP cancel and multimodal tool results", () => {
  it("sends notifications/cancelled when a tool call times out", async () => {
    const mock = writeServer(`
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  appendFileSync(recordPath, JSON.stringify(msg) + '\\n');
  if (msg.id === undefined) return;
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', serverInfo: { name: 'mock' }, capabilities: { tools: {} } } }) + '\\n');
  } else if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'hang', inputSchema: { type: 'object', properties: {} } }] } }) + '\\n');
  } else if (msg.method === 'resources/list') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { resources: [] } }) + '\\n');
  } else if (msg.method === 'prompts/list') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { prompts: [] } }) + '\\n');
  } else if (msg.method === 'tools/call') {
    // never answer
  } else {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'no' } }) + '\\n');
  }
});
`);
    const client = new McpStdioClient("mock", {
      command: process.execPath,
      args: [mock.path],
    });
    try {
      await client.start();
      client.setRequestTimeoutMs(1000);
      await expect(client.invokeTool({ name: "hang", arguments: {} })).rejects.toThrow(/timed out/);
      let cancel: { method?: string; params?: { reason?: string } } | undefined;
      const deadline = Date.now() + 1000;
      while (Date.now() < deadline) {
        const frames = readFileSync(mock.recordPath, "utf-8")
          .split("\n")
          .filter(Boolean)
          .map(
            (l) =>
              JSON.parse(l) as {
                method?: string;
                params?: { reason?: string };
              },
          );
        cancel = frames.find((f) => f.method === "notifications/cancelled");
        if (cancel) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(cancel).toBeDefined();
      expect(cancel?.params?.reason).toBe("timeout");
    } finally {
      await client.stop();
      mock.cleanup();
    }
  });

  it("maps image content onto the images channel", async () => {
    const mock = writeServer(`
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', serverInfo: { name: 'mock' }, capabilities: { tools: {} } } }) + '\\n');
  } else if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'pic', inputSchema: { type: 'object', properties: {} } }] } }) + '\\n');
  } else if (msg.method === 'resources/list') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { resources: [] } }) + '\\n');
  } else if (msg.method === 'prompts/list') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { prompts: [] } }) + '\\n');
  } else if (msg.method === 'tools/call') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'image', data: 'QUJD', mimeType: 'image/png' }] } }) + '\\n');
  } else {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'no' } }) + '\\n');
  }
});
`);
    const client = new McpStdioClient("mock", {
      command: process.execPath,
      args: [mock.path],
    });
    try {
      await client.start();
      const result = await client.invokeTool({ name: "pic", arguments: {} });
      expect(result.images).toEqual([{ mediaType: "image/png", base64: "QUJD" }]);
      expect(result.content).toBe("[image image/png]");
      expect(result.content).not.toContain("QUJD");
    } finally {
      await client.stop();
      mock.cleanup();
    }
  });

  it("does not advertise elicitation unless reverse requests are enabled", async () => {
    const mock = writeServer(`
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  appendFileSync(recordPath, JSON.stringify(msg) + '\\n');
  if (msg.id === undefined) return;
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', serverInfo: { name: 'mock' }, capabilities: { tools: {} } } }) + '\\n');
  } else if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [] } }) + '\\n');
  } else if (msg.method === 'resources/list') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { resources: [] } }) + '\\n');
  } else if (msg.method === 'prompts/list') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { prompts: [] } }) + '\\n');
  } else {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'no' } }) + '\\n');
  }
});
`);
    const client = new McpStdioClient("mock", {
      command: process.execPath,
      args: [mock.path],
    });
    try {
      await client.start();
      const frames = readFileSync(mock.recordPath, "utf-8")
        .split("\n")
        .filter(Boolean)
        .map(
          (l) =>
            JSON.parse(l) as {
              method?: string;
              params?: { capabilities?: Record<string, unknown> };
            },
        );
      const init = frames.find((f) => f.method === "initialize");
      expect(init?.params?.capabilities?.elicitation).toBeUndefined();
      expect(init?.params?.capabilities?.sampling).toBeUndefined();
    } finally {
      await client.stop();
      mock.cleanup();
    }
  });
});
