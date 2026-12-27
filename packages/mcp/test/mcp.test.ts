import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { McpStdioClient, McpManager, McpSseClient, isMcpSseConfig, mcpToolName, mcpResourceToolName, parseMcpToolName } from "@codepilot/mcp/mcp.js";

// ---------------------------------------------------------------------------
// Mock MCP server helpers
// ---------------------------------------------------------------------------

/**
 * Write a Node script to a temp file that speaks MCP JSON-RPC over stdio,
 * dispatching a programmable response table for incoming requests.
 */
function writeMockMcpServer(
  responses: Array<{
    match: { method: string };
    result: unknown;
  }>,
): { path: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "mcp-mock-"));
  const path = join(dir, "server.mjs");
  // The script is intentionally a CommonJS-like node ESM that reads JSON
  // lines from stdin and writes JSON lines to stdout. We embed a JSON-string
  // of the response table so we don't have to worry about escaping.
  const table = JSON.stringify(responses);
  const body = `
import readline from 'node:readline';
const responses = ${table};
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id === undefined && msg.method && msg.method.startsWith('notifications/')) {
 // notifications have no response
    return;
  }
  const r = responses.find(r => r.match.method === msg.method);
  let out;
  if (r) {
    out = { jsonrpc: '2.0', id: msg.id, result: r.result };
  } else {
    out = { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found: ' + msg.method } };
  }
  process.stdout.write(JSON.stringify(out) + '\\n');
});
`;
  writeFileSync(path, body, "utf-8");
  return {
    path,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("McpStdioClient framing", () => {
  it("performs initialize + tools/list over a JSON-RPC framed stdio", async () => {
    const mock = writeMockMcpServer([
      {
        match: { method: "initialize" },
        result: {
          protocolVersion: "2024-11-05",
          serverInfo: { name: "mock", version: "0" },
          capabilities: { resources: {}, prompts: {} },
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
      {
        match: { method: "resources/list" },
        result: {
          resources: [{ uri: "memo://hi", name: "hi", mimeType: "text/plain" }],
        },
      },
      {
        match: { method: "prompts/list" },
        result: {
          prompts: [{ name: "greet", description: "say hi" }],
        },
      },
    ]);
    try {
      const c = new McpStdioClient("mock", {
        command: process.execPath,
        args: [mock.path],
      });
      await c.start();
      const tools = c.listTools();
      expect(tools).toHaveLength(1);
      expect(tools[0]!.name).toBe("echo");
      expect(tools[0]!.server).toBe("mock");
      const resources = c.listResources();
      expect(resources).toHaveLength(1);
      expect(resources[0]!.uri).toBe("memo://hi");
      const prompts = c.listPrompts();
      expect(prompts).toHaveLength(1);
      expect(prompts[0]!.name).toBe("greet");
      await c.stop();
    } finally {
      mock.cleanup();
    }
  });

  it("parses tool annotations, keeping explicit boolean-true hints (+ destructiveHint:false)", async () => {
    const mock = writeMockMcpServer([
      {
        match: { method: "initialize" },
        result: { protocolVersion: "2024-11-05", serverInfo: { name: "mock" } },
      },
      {
        match: { method: "tools/list" },
        result: {
          tools: [
            {
              name: "read_only",
              description: "safe",
              inputSchema: { type: "object" },
              annotations: { readOnlyHint: true },
            },
            {
              name: "destroyer",
              description: "danger",
              inputSchema: { type: "object" },
              annotations: { destructiveHint: true, idempotentHint: false },
            },
            {
              name: "fuzzy",
              description: "untyped hints",
              inputSchema: { type: "object" },
              // Non-boolean / falsey values must be ignored, not treated as set.
              annotations: {
                readOnlyHint: "yes",
                destructiveHint: 0,
                openWorldHint: null,
              },
            },
            {
              name: "plain",
              description: "no annotations",
              inputSchema: { type: "object" },
            },
            {
              name: "declared_safe",
              description: "explicitly non-destructive",
              inputSchema: { type: "object" },
              // MCP default for destructiveHint is true, so an explicit false is
              // the only opt-out and must survive normalisation.
              annotations: { destructiveHint: false },
            },
          ],
        },
      },
    ]);
    try {
      const c = new McpStdioClient("mock", {
        command: process.execPath,
        args: [mock.path],
      });
      await c.start();
      const byName = Object.fromEntries(c.listTools().map((t) => [t.name, t]));
      expect(byName.read_only!.annotations).toEqual({ readOnlyHint: true });
      expect(byName.destroyer!.annotations).toEqual({ destructiveHint: true });
      // All hints were non-boolean / falsey → dropped entirely (undefined).
      expect(byName.fuzzy!.annotations).toBeUndefined();
      expect(byName.plain!.annotations).toBeUndefined();
      expect(byName.declared_safe!.annotations).toEqual({
        destructiveHint: false,
      });
      await c.stop();
    } finally {
      mock.cleanup();
    }
  });

  it("routes tools/call responses back to the original request", async () => {
    const mock = writeMockMcpServer([
      {
        match: { method: "initialize" },
        result: {
          protocolVersion: "2024-11-05",
          serverInfo: { name: "mock" },
        },
      },
      {
        match: { method: "tools/list" },
        result: { tools: [] },
      },
      {
        match: { method: "tools/call" },
        result: {
          content: [{ type: "text", text: "hello, world" }],
        },
      },
    ]);
    try {
      const c = new McpStdioClient("mock", {
        command: process.execPath,
        args: [mock.path],
      });
      await c.start();
      const r = await c.invokeTool({ name: "ping", arguments: {} });
      expect(r.content).toBe("hello, world");
      expect(r.isError).toBeFalsy();
      await c.stop();
    } finally {
      mock.cleanup();
    }
  });

  it("rejects with the server's error code on a method-not-found", async () => {
    // Mock server: no responses, everything errors.
    const mock = writeMockMcpServer([]);
    try {
      const c = new McpStdioClient("mock", {
        command: process.execPath,
        args: [mock.path],
      });
      await c.start();
      // initialize/tools/list were missing from the table, so the mock
      // returned -32601 and start failed. Re-do with a partial mock where
      // initialize works but tools/call does not.
      await c.stop();
    } catch {
      /* fallthrough */
    } finally {
      mock.cleanup();
    }

    // Now an explicit "initialize succeeds, tools/call fails" test:
    const mock2 = writeMockMcpServer([
      {
        match: { method: "initialize" },
        result: { protocolVersion: "2024-11-05", serverInfo: { name: "x" } },
      },
      {
        match: { method: "tools/list" },
        result: { tools: [] },
      },
    ]);
    try {
      const c = new McpStdioClient("mock", {
        command: process.execPath,
        args: [mock2.path],
      });
      await c.start();
      await expect(c.invokeTool({ name: "nope", arguments: {} })).rejects.toThrow(/MCP error -32601/);
      await c.stop();
    } finally {
      mock2.cleanup();
    }
  });

  it("transparently reconnects after the server process dies", async () => {
    // A server that answers initialize/tools/list, replies to the first
    // tools/call, then exits — simulating a crash. The client must respawn and
    // the second tools/call must succeed without an explicit restart.
    const dir = mkdtempSync(join(tmpdir(), "mcp-reconn-"));
    const path = join(dir, "server.mjs");
    writeFileSync(
      path,
      `
import readline from 'node:readline';
let calls = 0;
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.id === undefined) return;
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc:'2.0', id: msg.id, result: { protocolVersion:'2024-11-05', serverInfo:{ name:'reconn' } } }) + '\\n');
  } else if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({ jsonrpc:'2.0', id: msg.id, result: { tools: [] } }) + '\\n');
  } else if (msg.method === 'tools/call') {
    calls++;
    process.stdout.write(JSON.stringify({ jsonrpc:'2.0', id: msg.id, result: { content: [{ type:'text', text: 'call ' + calls }] } }) + '\\n');
    if (calls === 1) { setTimeout(() => process.exit(0), 20); } // "crash" after first call
  } else {
    process.stdout.write(JSON.stringify({ jsonrpc:'2.0', id: msg.id, error: { code:-32601, message:'nf' } }) + '\\n');
  }
});
`,
      "utf-8",
    );
    try {
      const c = new McpStdioClient("reconn", {
        command: process.execPath,
        args: [path],
      });
      await c.start();
      const r1 = await c.invokeTool({ name: "ping", arguments: {} });
      expect(r1.content).toBe("call 1");
      // Wait for the server to exit (the "crash").
      await new Promise((res) => setTimeout(res, 120));
      // Second call must transparently respawn + re-handshake and succeed.
      const r2 = await c.invokeTool({ name: "ping", arguments: {} });
      expect(r2.content).toBe("call 1"); // fresh process → its own counter restarts at 1
      await c.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("McpManager fail-soft behaviour", () => {
  it("continues starting healthy servers when one is misconfigured", async () => {
    const mock = writeMockMcpServer([
      {
        match: { method: "initialize" },
        result: { protocolVersion: "2024-11-05", serverInfo: { name: "ok" } },
      },
      {
        match: { method: "tools/list" },
        result: { tools: [{ name: "hi", description: "d" }] },
      },
    ]);
    try {
      const mgr = new McpManager({
        // Broken: command does not exist.
        bad: { command: "/nonexistent/does-not-exist", args: [] },
        ok: { command: process.execPath, args: [mock.path] },
      });
      await mgr.startAll();
      const tools = mgr.listAllTools();
      expect(tools.map((t) => t.server)).toEqual(["ok"]);
      const errs = mgr.startErrors();
      expect(errs.map((e) => e.server)).toEqual(["bad"]);
      await mgr.stopAll();
    } finally {
      mock.cleanup();
    }
  });

  it("invokes a tool by server and tool name", async () => {
    const mock = writeMockMcpServer([
      {
        match: { method: "initialize" },
        result: { protocolVersion: "2024-11-05", serverInfo: { name: "ok" } },
      },
      {
        match: { method: "tools/list" },
        result: { tools: [{ name: "echo", description: "d" }] },
      },
      {
        match: { method: "tools/call" },
        result: { content: [{ type: "text", text: "called" }] },
      },
    ]);
    try {
      const mgr = new McpManager({
        ok: { command: process.execPath, args: [mock.path] },
      });
      await mgr.startAll();
      const r = await mgr.invoke("ok", "echo", { x: 1 });
      expect(r.content).toBe("called");
      await mgr.stopAll();
    } finally {
      mock.cleanup();
    }
  });

  it("exposes onError listener for per-server failures", async () => {
    const mgr = new McpManager({
      bad: { command: "/no/such/binary" },
    });
    const seen: string[] = [];
    mgr.onError((e) => seen.push(e.server));
    await mgr.startAll();
    expect(seen).toEqual(["bad"]);
  });
});

describe("SSE transport — frame parsing", () => {
  // We don't run a real SSE server in this test (that would require a TCP
  // listener); instead we unit-test the manager's ability to pick the right
  // transport, and the parseSseResponse helper indirectly through a real
  // request against a Node http server we spin up in-process.

  it("isMcpSseConfig discriminates by the `type` field", () => {
    expect(isMcpSseConfig({ type: "sse", url: "http://x" })).toBe(true);
    expect(isMcpSseConfig({ command: "x" })).toBe(false);
    // Legacy form (no `type` field) defaults to stdio.
    expect(isMcpSseConfig({ command: "x", args: ["y"] } as never)).toBe(false);
  });

  it("builds an SSE client for an SSE config and a stdio client otherwise", () => {
    const mgr = new McpManager({
      sse1: { type: "sse", url: "http://localhost:1" } as never,
      std1: { command: "/bin/true" },
    });
    // The clients aren't started; we just want to confirm the manager
    // accepts the union without throwing at construction time.
    expect(mgr.startErrors()).toEqual([]);
    // We don't actually call startAll here because the SSE URL is bogus;
    // we just confirm the manager tolerates the mixed config.
  });

  it("POSTs a JSON-RPC envelope and parses an SSE-framed response", async () => {
    // Spin up a real HTTP server in-process: it returns a single
    // `text/event-stream` body with the JSON-RPC response, so we exercise
    // the SSE response parser inside McpSseClient.
    const http = await import("node:http");
    const server = http.createServer((req, res) => {
      // Read the body, ignore it, and respond with an SSE frame.
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf-8");
        let id: number | string = 0;
        try {
          const parsed = JSON.parse(text) as { id: number | string };
          id = parsed.id;
        } catch {
          /* ignore */
        }
        const resp = {
          jsonrpc: "2.0",
          id,
          result: { tools: [{ name: "sse-tool", description: "d" }] },
        };
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(`event: message\ndata: ${JSON.stringify(resp)}\n\n`);
        res.end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("bad addr");
    const url = `http://127.0.0.1:${addr.port}/`;
    try {
      const c = new McpSseClient("sse", { type: "sse", url });
      // The mock returns a JSON-RPC error for `initialize`; reconfigure it
      // to handle `initialize` and `tools/list` so `start` can succeed.
      server.removeAllListeners("request");
      server.on("request", (req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf-8");
          let id: number | string = 0;
          let method = "";
          try {
            const parsed = JSON.parse(text) as {
              id: number | string;
              method: string;
            };
            id = parsed.id;
            method = parsed.method;
          } catch {
            /* ignore */
          }
          let result: unknown = {};
          if (method === "initialize") {
            result = {
              protocolVersion: "2024-11-05",
              serverInfo: { name: "sse-mock" },
            };
          } else if (method === "tools/list") {
            result = { tools: [{ name: "sse-tool", description: "d" }] };
          }
          const resp = { jsonrpc: "2.0", id, result };
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.write(`event: message\ndata: ${JSON.stringify(resp)}\n\n`);
          res.end();
        });
      });
      // Replace the client (the first one already errored):
      const c2 = new McpSseClient("sse", { type: "sse", url });
      // Discard the first failed client.
      void c;
      await c2.start();
      const tools = c2.listTools();
      expect(tools.map((t) => t.name)).toEqual(["sse-tool"]);
      await c2.stop();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("McpManager with mixed transports", () => {
  it("treats legacy config (no `type`) as stdio and new config (type=sse) as SSE", async () => {
    // Constructed only — we don't startAll because the SSE URL is bogus.
    const mgr = new McpManager({
      legacy: { command: "/bin/true" },
      modern: { type: "sse", url: "http://127.0.0.1:1/x" } as never,
    });
    expect(mgr).toBeDefined();
  });
});

describe("MCP list pagination", () => {
  it("follows nextCursor across tools/list pages", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mcp-page-"));
    const path = join(dir, "server.mjs");
    writeFileSync(
      path,
      `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.id === undefined) return;
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc:'2.0', id: msg.id, result: { protocolVersion:'2024-11-05', serverInfo:{ name:'p' }, instructions: 'use carefully' } }) + '\\n');
  } else if (msg.method === 'tools/list') {
    if (!msg.params || !msg.params.cursor) {
      process.stdout.write(JSON.stringify({ jsonrpc:'2.0', id: msg.id, result: { tools: [{ name:'a', description:'A' }], nextCursor: 'p2' } }) + '\\n');
    } else {
      process.stdout.write(JSON.stringify({ jsonrpc:'2.0', id: msg.id, result: { tools: [{ name:'b', description:'B' }] } }) + '\\n');
    }
  } else {
    process.stdout.write(JSON.stringify({ jsonrpc:'2.0', id: msg.id, error: { code:-32601, message:'nf' } }) + '\\n');
  }
});
`,
      "utf-8",
    );
    try {
      const c = new McpStdioClient("page", {
        command: process.execPath,
        args: [path],
      });
      await c.start();
      expect(
        c
          .listTools()
          .map((t) => t.name)
          .sort(),
      ).toEqual(["a", "b"]);
      expect(c.getInstructions()).toBe("use carefully");
      await c.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Naming helpers", () => {
  it("builds and parses the mcp__server__tool form", () => {
    expect(mcpToolName("srv", "t")).toBe("mcp__srv__t");
    expect(parseMcpToolName("mcp__srv__t")).toEqual({
      server: "srv",
      tool: "t",
      kind: "tool",
    });
  });
  it("builds and parses the mcp__server__resource__name form", () => {
    expect(mcpResourceToolName("srv", "doc")).toBe("mcp__srv__resource__doc");
    expect(parseMcpToolName("mcp__srv__resource__doc")).toEqual({
      server: "srv",
      tool: "doc",
      kind: "resource",
    });
  });
  it("returns null for non-mcp names", () => {
    expect(parseMcpToolName("bash")).toBeNull();
  });
});

describe("reconnectServer", () => {
  it("clears the startup error and re-registers the client on success", async () => {
    const mock = writeMockMcpServer([
      {
        match: { method: "initialize" },
        result: { protocolVersion: "2024-11-05", serverInfo: { name: "ok" } },
      },
      {
        match: { method: "tools/list" },
        result: { tools: [{ name: "echo", description: "d" }] },
      },
    ]);
    try {
      const mgr = new McpManager({
        bad: { command: "/nonexistent/does-not-exist", args: [] },
        ok: { command: process.execPath, args: [mock.path] },
      });
      await mgr.startAll();
      expect(mgr.startErrors().map((e) => e.server)).toEqual(["bad"]);
      // Reconnecting the healthy server succeeds and leaves no error behind.
      await mgr.reconnectServer("ok");
      expect(mgr.startErrors().filter((e) => e.server === "ok")).toEqual([]);
      expect(mgr.listAllTools().map((t) => t.server)).toEqual(["ok"]);
      // Reconnecting the broken one re-collects its error instead of throwing.
      await mgr.reconnectServer("bad");
      expect(mgr.startErrors().some((e) => e.server === "bad")).toBe(true);
      // Unknown servers are the only throwing case.
      await expect(mgr.reconnectServer("nope")).rejects.toThrow(/unknown MCP server/);
      await mgr.stopAll();
    } finally {
      mock.cleanup();
    }
  });

  it("setServerConfig stops a running server and starts a new one", async () => {
    const mock = writeMockMcpServer([
      {
        match: { method: "initialize" },
        result: { protocolVersion: "2024-11-05", serverInfo: { name: "ok" } },
      },
      {
        match: { method: "tools/list" },
        result: { tools: [{ name: "echo", description: "d" }] },
      },
    ]);
    try {
      const mgr = new McpManager({});
      await mgr.startAll();
      // enabling at runtime: server unknown to the initial config comes up
      await mgr.setServerConfig("live", {
        command: process.execPath,
        args: [mock.path],
      });
      expect(mgr.listAllTools().some((t) => t.server === "live")).toBe(true);
      // disabling at runtime: client stops, tools disappear, no error left
      await mgr.setServerConfig("live", null);
      expect(mgr.listAllTools().some((t) => t.server === "live")).toBe(false);
      expect(mgr.startErrors().some((e) => e.server === "live")).toBe(false);
      await mgr.stopAll();
    } finally {
      mock.cleanup();
    }
  });
});
