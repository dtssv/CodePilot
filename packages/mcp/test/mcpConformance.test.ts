// MCP client conformance: pin the wire-level contract against a
// committed baseline and verify spec-mandated behaviors against a recording
// mock server — covering what the client advertises, negotiates, paginates,
// and how it surfaces errors.

import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { McpStdioClient } from "@codepilot/mcp/mcp.js";
import { MCP_LATEST_PROTOCOL_VERSION, MCP_SUPPORTED_PROTOCOL_VERSIONS, negotiateProtocolVersion } from "../src/mcpJsonrpc.js";
import { MCP_STATELESS_PROTOCOL_VERSION } from "../src/mcpStateless.js";

const BASELINE_PATH = join(__dirname, "mcpConformance.baseline.json");

interface Baseline {
  supportedProtocolVersions: string[];
  latestProtocolVersion: string;
  statelessRevision: string;
  clientInfo: { name: string; version: string };
  lifecycleMethods: string[];
  initializeParamKeys: string[];
  jsonRpcVersion: string;
}

function readBaseline(): Baseline {
  return JSON.parse(readFileSync(BASELINE_PATH, "utf-8"));
}

function writeRecordingMock(opts: {
  responses: Array<{
    match: { method: string };
    result?: unknown;
    error?: { code: number; message: string };
  }>;
  recordPath: string;
}): { path: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "mcp-conformance-"));
  const path = join(dir, "server.mjs");
  const table = JSON.stringify(opts.responses);
  const body = `
import readline from 'node:readline';
import { appendFileSync } from 'node:fs';
const responses = ${table};
const recordPath = ${JSON.stringify(opts.recordPath)};
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  appendFileSync(recordPath, JSON.stringify(msg) + '\\n');
  if (msg.id === undefined) return;
  const r = responses.find(r => r.match.method === msg.method);
  let out;
  if (r && r.error) {
    out = { jsonrpc: '2.0', id: msg.id, error: r.error };
  } else if (r) {
    out = { jsonrpc: '2.0', id: msg.id, result: r.result };
  } else {
    out = { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found: ' + msg.method } };
  }
  process.stdout.write(JSON.stringify(out) + '\\n');
});
`;
  writeFileSync(path, body, "utf-8");
  return { path, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function readRecordedFrames(recordPath: string): Array<Record<string, unknown>> {
  return readFileSync(recordPath, "utf-8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l));
}

const STANDARD_RESPONSES = [
  {
    match: { method: "initialize" },
    result: {
      protocolVersion: "2025-06-18",
      serverInfo: { name: "conformance-mock", version: "1.0" },
      capabilities: { resources: {}, prompts: {}, tools: {} },
    },
  },
  {
    match: { method: "tools/list" },
    result: {
      tools: [
        {
          name: "echo",
          description: "echo",
          inputSchema: { type: "object", properties: {} },
        },
      ],
    },
  },
  { match: { method: "resources/list" }, result: { resources: [] } },
  { match: { method: "prompts/list" }, result: { prompts: [] } },
];

describe("MCP conformance baseline", () => {
  it("live protocol surface matches the committed baseline", () => {
    const baseline = readBaseline();
    const live = {
      supportedProtocolVersions: [...MCP_SUPPORTED_PROTOCOL_VERSIONS],
      latestProtocolVersion: MCP_LATEST_PROTOCOL_VERSION,
      statelessRevision: MCP_STATELESS_PROTOCOL_VERSION,
      clientInfo: { name: "codepilot", version: "2.0.0" },
      jsonRpcVersion: "2.0",
    };
    if (process.env.MCP_CONFORMANCE_UPDATE === "1") {
      const current = JSON.parse(readFileSync(BASELINE_PATH, "utf-8"));
      const merged = { ...current, ...live };
      writeFileSync(BASELINE_PATH, `${JSON.stringify(merged, null, 2)}\n`);
      return;
    }
    expect(live.supportedProtocolVersions).toEqual(baseline.supportedProtocolVersions);
    expect(live.latestProtocolVersion).toBe(baseline.latestProtocolVersion);
    expect(live.statelessRevision).toBe(baseline.statelessRevision);
    expect(live.clientInfo).toEqual(baseline.clientInfo);
    expect([...MCP_SUPPORTED_PROTOCOL_VERSIONS]).toEqual([...MCP_SUPPORTED_PROTOCOL_VERSIONS].sort().reverse());
  });

  it("supported versions are strictly newest-first ordered", () => {
    for (let i = 1; i < MCP_SUPPORTED_PROTOCOL_VERSIONS.length; i++) {
      expect(MCP_SUPPORTED_PROTOCOL_VERSIONS[i - 1]! > MCP_SUPPORTED_PROTOCOL_VERSIONS[i]!).toBe(true);
    }
    expect(MCP_LATEST_PROTOCOL_VERSION).toBe(MCP_SUPPORTED_PROTOCOL_VERSIONS[0]);
  });
});

describe("MCP version negotiation matrix", () => {
  it("accepts every supported revision by echo", () => {
    for (const v of MCP_SUPPORTED_PROTOCOL_VERSIONS) {
      expect(negotiateProtocolVersion(v)).toBe(v);
    }
  });

  it("accepts a missing revision as pre-negotiation null", () => {
    expect(negotiateProtocolVersion(undefined)).toBeNull();
    expect(negotiateProtocolVersion(null)).toBeNull();
    expect(negotiateProtocolVersion("")).toBeNull();
  });

  it("clamps a newer date-stamped revision down to the latest implemented", () => {
    expect(negotiateProtocolVersion("2999-01-01")).toBe(MCP_LATEST_PROTOCOL_VERSION);
    const nextYear = `${Number(MCP_LATEST_PROTOCOL_VERSION.slice(0, 4)) + 1}-01-01`;
    expect(negotiateProtocolVersion(nextYear)).toBe(MCP_LATEST_PROTOCOL_VERSION);
  });

  it("rejects unknown older revisions and malformed values", () => {
    expect(() => negotiateProtocolVersion("2024-01-01")).toThrow(/unsupported MCP protocol version/);
    expect(() => negotiateProtocolVersion("1.0")).toThrow(/unsupported MCP protocol version/);
    expect(() => negotiateProtocolVersion(42)).toThrow(/unsupported MCP protocol version/);
    expect(() => negotiateProtocolVersion({ v: 1 })).toThrow(/unsupported MCP protocol version/);
  });
});

describe("MCP wire lifecycle conformance", () => {
  it("speaks the spec-mandated frame sequence and shapes over stdio", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mcp-conf-rec-"));
    const recordPath = join(dir, "frames.jsonl");
    const mock = writeRecordingMock({
      responses: STANDARD_RESPONSES,
      recordPath,
    });
    try {
      const client = new McpStdioClient("conf", {
        command: process.execPath,
        args: [mock.path],
      });
      await client.start();
      expect(client.listTools()).toHaveLength(1);
      await client.stop();

      const frames = readRecordedFrames(recordPath);
      const baseline = readBaseline();

      expect(frames.length).toBeGreaterThanOrEqual(4);
      for (const frame of frames) {
        expect(frame.jsonrpc).toBe(baseline.jsonRpcVersion);
      }

      const init = frames.find((f) => f.method === "initialize");
      expect(init).toBeDefined();
      expect(init!.id).toBeDefined();
      expect(Object.keys((init!.params as Record<string, unknown>) ?? {}).sort()).toEqual([...baseline.initializeParamKeys].sort());
      const initParams = init!.params as Record<string, unknown>;
      expect(initParams.protocolVersion).toBe(baseline.latestProtocolVersion);
      expect(initParams.clientInfo).toEqual(baseline.clientInfo);
      expect(typeof initParams.capabilities).toBe("object");

      const initialized = frames.find((f) => f.method === "notifications/initialized");
      expect(initialized).toBeDefined();
      expect(initialized!.id).toBeUndefined();

      const initIndex = frames.indexOf(init!);
      const initializedIndex = frames.indexOf(initialized!);
      expect(initializedIndex).toBeGreaterThan(initIndex);

      const methods = frames.map((f) => f.method);
      for (const required of ["initialize", "notifications/initialized", "tools/list"]) {
        expect(methods).toContain(required);
      }

      const listFrames = frames.filter((f) => typeof f.method === "string" && f.method.endsWith("/list"));
      for (const lf of listFrames) {
        expect(lf.id).toBeDefined();
      }
    } finally {
      mock.cleanup();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("tools/call carries name + arguments and surfaces server results", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mcp-conf-rec-"));
    const recordPath = join(dir, "frames.jsonl");
    const responses = [
      ...STANDARD_RESPONSES,
      {
        match: { method: "tools/call" },
        result: { content: [{ type: "text", text: "ok-out" }] },
      },
    ];
    const mock = writeRecordingMock({ responses, recordPath });
    try {
      const client = new McpStdioClient("conf", {
        command: process.execPath,
        args: [mock.path],
      });
      await client.start();
      const result = await client.invokeTool({
        name: "echo",
        arguments: { x: "hello" },
      });
      await client.stop();

      const frames = readRecordedFrames(recordPath);
      const call = frames.find((f) => f.method === "tools/call");
      expect(call).toBeDefined();
      expect(call!.id).toBeDefined();
      const params = call!.params as { name?: unknown; arguments?: unknown };
      expect(params.name).toBe("echo");
      expect(params.arguments).toEqual({ x: "hello" });

      expect(result.content).toContain("ok-out");
      expect(result.isError).toBeFalsy();
    } finally {
      mock.cleanup();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("propagates JSON-RPC error codes from tool calls", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mcp-conf-rec-"));
    const recordPath = join(dir, "frames.jsonl");
    const responses = [
      ...STANDARD_RESPONSES,
      {
        match: { method: "tools/call" },
        error: { code: -32602, message: "Invalid params" },
      },
    ];
    const mock = writeRecordingMock({ responses, recordPath });
    try {
      const client = new McpStdioClient("conf", {
        command: process.execPath,
        args: [mock.path],
      });
      await client.start();
      await expect(client.invokeTool({ name: "echo", arguments: {} })).rejects.toThrow(/Invalid params/);
      await client.stop();
    } finally {
      mock.cleanup();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("MCP pagination conformance", () => {
  it("follows nextCursor across pages until exhausted", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mcp-conf-rec-"));
    const recordPath = join(dir, "frames.jsonl");
    const body = `
import readline from 'node:readline';
import { appendFileSync } from 'node:fs';
const recordPath = ${JSON.stringify(recordPath)};
let toolsPage = 0;
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  appendFileSync(recordPath, JSON.stringify(msg) + '\\n');
  if (msg.id === undefined) return;
  let out;
  if (msg.method === 'initialize') {
    out = { jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', serverInfo: { name: 'paged', version: '1' }, capabilities: { tools: {} } } };
  } else if (msg.method === 'tools/list') {
    toolsPage += 1;
    const cursor = msg.params && msg.params.cursor;
    if (!cursor) {
      out = { jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 't1', inputSchema: { type: 'object' } }], nextCursor: 'page2' } };
    } else if (cursor === 'page2') {
      out = { jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 't2', inputSchema: { type: 'object' } }], nextCursor: 'page3' } };
    } else {
      out = { jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 't3', inputSchema: { type: 'object' } }] } };
    }
  } else if (msg.method === 'resources/list' || msg.method === 'prompts/list') {
    out = { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'not supported' } };
  } else {
    out = { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'unknown' } };
  }
  process.stdout.write(JSON.stringify(out) + '\\n');
});
`;
    const serverPath = join(dir, "paged.mjs");
    writeFileSync(serverPath, body, "utf-8");
    try {
      const client = new McpStdioClient("paged", {
        command: process.execPath,
        args: [serverPath],
      });
      await client.start();
      const tools = client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual(["t1", "t2", "t3"]);
      await client.stop();

      const frames = readRecordedFrames(recordPath);
      const listCalls = frames.filter((f) => f.method === "tools/list");
      expect(listCalls.length).toBe(3);
      expect((listCalls[1]!.params as { cursor?: string })?.cursor).toBe("page2");
      expect((listCalls[2]!.params as { cursor?: string })?.cursor).toBe("page3");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
