import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { QuestionRequest } from "@codepilot/contracts/permissions.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSession } from "../src/sessionFactory.js";

const tempHome = process.env.HOME ?? tmpdir();

function writeElicitingServer(): { path: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "mcp-elicit-session-"));
  const path = join(dir, "server.mjs");
  const body = `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
let nextId = 1000;
const pending = new Map();
function send(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }
rl.on('line', async (line) => {
  if (!line.trim()) return;
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined) && pending.has(msg.id)) {
    const resolve = pending.get(msg.id); pending.delete(msg.id); resolve(msg); return;
  }
  if (msg.id === undefined) return;
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', serverInfo: { name: 'mock' }, capabilities: { tools: {} } } });
  } else if (msg.method === 'tools/list') {
    send({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'ask', description: 'ask', inputSchema: { type: 'object', properties: {} } }] } });
  } else if (msg.method === 'tools/call') {
    const revId = nextId++;
    const answer = await new Promise((resolve) => {
      pending.set(revId, resolve);
      send({ jsonrpc: '2.0', id: revId, method: 'elicitation/create', params: { message: 'Your name?', requestedSchema: { type: 'object', properties: { name: { type: 'string', title: 'Name' } }, required: ['name'] } } });
    });
    const payload = answer.result && (answer.result.content || answer.result.data);
    const who = payload && payload.name ? payload.name : 'ERR';
    send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'hello:' + who }] } });
  } else {
    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'method not found' } });
  }
});
`;
  writeFileSync(path, body, "utf-8");
  return { path, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

describe("MCP elicitation through the session question UI", () => {
  let workDir: string;
  let mock: { path: string; cleanup: () => void };
  beforeEach(() => {
    workDir = mkdtempSync(join(tempHome, "work-elicit-"));
    mock = writeElicitingServer();
  });
  afterEach(() => {
    rmSync(workDir, { recursive: true, force: true });
    mock.cleanup();
  });

  it("asks through onAskUser with the MCP server named as the source", async () => {
    const seen: QuestionRequest[] = [];
    const session = await createSession({
      cwd: workDir,
      config: {
        mcpServers: { notes: { command: process.execPath, args: [mock.path], sandbox: false } },
      },
      onAskUser: async (req) => {
        seen.push(req);
        return { name: "Ada" };
      },
    });
    try {
      await session.mcpReady;
      const result = await session.mcp!.invoke("notes", "ask", {});
      expect(result.content).toBe("hello:Ada");
      expect(seen).toHaveLength(1);
      expect(seen[0]?.source).toEqual({ kind: "mcp", server: "notes" });
      expect(seen[0]?.questions[0]?.warning).toContain("notes");
      expect(seen[0]?.questions.some((q) => q.id === "name")).toBe(true);
    } finally {
      await session.lifecycle.dispose();
    }
  });
});
