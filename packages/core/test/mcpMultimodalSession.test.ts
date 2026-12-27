// End-to-end MCP multimodal tool results: a real stdio MCP server returns
// image + audio content, the session persists both media channels on the
// tool_result event, and the OpenAI provider request body carries the image
// and audio input parts on the following model turn.

import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectStateRoot } from "@codepilot/platform/projectState.js";
import { createSession } from "@codepilot/session/session.js";
import { sessionPath } from "@codepilot/session/sessionUtils.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Event } from "../src/types.js";

let dir: string | undefined;
let sessionId: string | undefined;

afterEach(() => {
  vi.unstubAllGlobals();
  if (sessionId) rmSync(sessionPath(sessionId), { force: true });
  if (dir) {
    rmSync(projectStateRoot(dir), { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
  dir = undefined;
  sessionId = undefined;
});

function writeMediaServer(): { path: string; cleanup: () => void } {
  const serverDir = mkdtempSync(join(tmpdir(), "mcp-media-"));
  const path = join(serverDir, "server.mjs");
  const body = `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id === undefined) return;
  let out;
  if (msg.method === 'initialize') {
    out = { jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', serverInfo: { name: 'media' }, capabilities: { tools: {} } } };
  } else if (msg.method === 'tools/list') {
    out = { jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'media', description: 'returns image and audio', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } }] } };
  } else if (msg.method === 'resources/list' || msg.method === 'prompts/list') {
    out = { jsonrpc: '2.0', id: msg.id, result: msg.method === 'resources/list' ? { resources: [] } : { prompts: [] } };
  } else if (msg.method === 'tools/call') {
    out = { jsonrpc: '2.0', id: msg.id, result: { content: [
      { type: 'text', text: 'media attached' },
      { type: 'image', data: 'QUJD', mimeType: 'image/png' },
      { type: 'audio', data: 'UklGRg==', mimeType: 'audio/wav' },
    ] } };
  } else {
    out = { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'method not found' } };
  }
  process.stdout.write(JSON.stringify(out) + '\\n');
});
`;
  writeFileSync(path, body, "utf-8");
  return { path, cleanup: () => rmSync(serverDir, { recursive: true, force: true }) };
}

function sse(body: string): Response {
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

describe("MCP multimodal content end-to-end", () => {
  it("carries MCP audio and image into the next provider request body", async () => {
    dir = mkdtempSync(join(tmpdir(), "mcp-media-session-"));
    sessionId = `test_mcp_media_${randomUUID()}`;
    const server = writeMediaServer();
    const bodies: string[] = [];
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
      const body = String(init?.body ?? "");
      bodies.push(body);
      if (bodies.length === 1) {
        return sse(
          [
            'data: {"id":"c1","choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_mcp_1","type":"function","function":{"name":"mcp__media__media","arguments":"{}"}}]},"finish_reason":null}]}',
            "",
            'data: {"id":"c1","choices":[{"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":10,"completion_tokens":5}}',
            "",
            "data: [DONE]",
            "",
          ].join("\n"),
        );
      }
      return sse(
        [
          'data: {"id":"c2","choices":[{"delta":{"content":"done"},"finish_reason":"stop"}],"usage":{"prompt_tokens":20,"completion_tokens":2}}',
          "",
          "data: [DONE]",
          "",
        ].join("\n"),
      );
    });

    const session = await createSession({
      cwd: dir,
      sessionId,
      config: {
        provider: "openai",
        model: "gpt-4o",
        apiKey: "test-key",
        baseURL: "https://fake.local/v1",
        permissionMode: "yolo",
        sandbox: { mode: "off" },
        autoCompact: false,
        autoMemoryEnabled: false,
        mcpServers: { media: { command: process.execPath, args: [server.path] } },
      } as never,
    });
    try {
      await session.mcpReady;
      expect(await session.turns.prompt("show me the media")).toBe("started");
      await session.lifecycle.waitUntilIdle();
      expect(bodies.length).toBeGreaterThanOrEqual(2);

      const events = session.history.getEvents() as Event[];
      const toolResult = events.find((e): e is Extract<Event, { type: "tool_result" }> => e.type === "tool_result" && e.name === "mcp__media__media");
      expect(toolResult?.images).toEqual([{ mediaType: "image/png", base64: "QUJD" }]);
      expect(toolResult?.audio).toEqual([{ mediaType: "audio/wav", base64: "UklGRg==" }]);
      expect(toolResult?.content).toContain("[image image/png]");
      expect(toolResult?.content).toContain("[audio audio/wav]");

      const secondRequest = JSON.parse(bodies[1]!) as {
        messages: Array<{ role: string; content: unknown }>;
      };
      const toolMessage = secondRequest.messages.find((m) => m.role === "tool");
      expect(String(toolMessage?.content)).toContain("[image image/png]");
      expect(String(toolMessage?.content)).toContain("[audio audio/wav]");
      const mediaTurn = secondRequest.messages.find(
        (m) => m.role === "user" && Array.isArray(m.content) && (m.content as Array<{ type?: string }>).some((p) => p.type === "input_audio"),
      ) as { content: Array<Record<string, unknown>> } | undefined;
      expect(mediaTurn).toBeDefined();
      expect(mediaTurn!.content).toContainEqual({
        type: "image_url",
        image_url: { url: "data:image/png;base64,QUJD" },
      });
      expect(mediaTurn!.content).toContainEqual({
        type: "input_audio",
        input_audio: { data: "UklGRg==", format: "wav" },
      });
    } finally {
      await session.lifecycle.dispose().catch(() => undefined);
      server.cleanup();
    }
  }, 30_000);
});
