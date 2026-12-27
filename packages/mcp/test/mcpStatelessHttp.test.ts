// Stateless-over-HTTP header mirroring: Mcp-Method/Mcp-Name on every request,
// Mcp-Param-* for annotated tool arguments, invalid annotations excluding
// tools, and the -32020 mismatch re-list/retry path.

import { describe, expect, it } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { McpHttpClient } from "@codepilot/mcp/mcp.js";

interface Captured {
  method: string;
  headers: http.IncomingHttpHeaders;
  id: number | string;
}

/**
 * A streamable-HTTP mock speaking only the stateless revision. `handler`
 * shapes results per method; every request's headers are captured.
 */
async function serveStateless(handler: (msg: { method: string; params: Record<string, unknown> }, c: Captured) => unknown) {
  const captured: Captured[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      let msg: {
        id: number | string;
        method: string;
        params?: Record<string, unknown>;
      };
      try {
        msg = JSON.parse(Buffer.concat(chunks).toString("utf-8"));
      } catch {
        res.writeHead(400).end();
        return;
      }
      if (msg.method === "notifications/initialized" || msg.id === undefined) {
        res.writeHead(202).end();
        return;
      }
      const cap: Captured = {
        method: msg.method,
        headers: { ...req.headers },
        id: msg.id,
      };
      captured.push(cap);
      const result = handler({ method: msg.method, params: msg.params ?? {} }, cap);
      if (result && typeof result === "object" && "__error" in (result as Record<string, unknown>)) {
        const e = result as { __error: number; message: string };
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: e.__error, message: e.message },
          }),
        );
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    captured,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

const err = (code: number, message: string) => ({ __error: code, message });

const DISCOVER = {
  supportedVersions: ["2026-07-28"],
  capabilities: { tools: { listChanged: false } },
};

const SCHEMA = {
  type: "object",
  properties: {
    city: { type: "string", "x-mcp-header": "City" },
    count: { type: "integer", "x-mcp-header": "Count" },
    nested: {
      type: "object",
      properties: { flag: { type: "boolean", "x-mcp-header": "Flag" } },
    },
  },
};

function makeClient(url: string) {
  return new McpHttpClient("hdr-test", { type: "http", url, protocol: "2026-07-28" } as never, undefined);
}

describe("MCP stateless HTTP header mirroring", () => {
  it("mirrors Mcp-Method/Mcp-Name and annotated arguments into Mcp-Param-* headers", async () => {
    const srv = await serveStateless((msg) => {
      if (msg.method === "server/discover") return DISCOVER;
      if (msg.method === "tools/list")
        return {
          tools: [{ name: "weather", description: "w", inputSchema: SCHEMA }],
        };
      if (msg.method === "tools/call") return { content: [{ type: "text", text: "ok" }] };
      if (msg.method === "subscriptions/listen") return {};
      return {};
    });
    try {
      const client = makeClient(srv.url);
      await client.start();
      const result = await client.invokeTool({
        name: "weather",
        arguments: { city: "Zürich", count: 3, nested: { flag: true } },
      });
      expect(result.content).toBe("ok");
      const discover = srv.captured.find((c) => c.method === "server/discover");
      expect(discover?.headers["mcp-method"]).toBe("server/discover");
      const call = srv.captured.find((c) => c.method === "tools/call");
      expect(call?.headers["mcp-method"]).toBe("tools/call");
      expect(call?.headers["mcp-name"]).toBe("weather");
      // Non-ASCII values ride base64; ASCII primitives stay plain.
      expect(call?.headers["mcp-param-city"]).toBe(`=?base64?${Buffer.from("Zürich", "utf8").toString("base64")}?=`);
      expect(call?.headers["mcp-param-count"]).toBe("3");
      expect(call?.headers["mcp-param-flag"]).toBe("true");
      await client.stop();
    } finally {
      await srv.close();
    }
  }, 15_000);

  it("excludes tools whose x-mcp-header annotations are invalid over HTTP", async () => {
    const srv = await serveStateless((msg) => {
      if (msg.method === "server/discover") return DISCOVER;
      if (msg.method === "tools/list") {
        return {
          tools: [
            { name: "good", description: "g", inputSchema: SCHEMA },
            {
              name: "bad",
              description: "b",
              inputSchema: {
                type: "object",
                properties: {
                  items: { type: "array", "x-mcp-header": "Items" },
                },
              },
            },
          ],
        };
      }
      if (msg.method === "subscriptions/listen") return {};
      return {};
    });
    try {
      const client = makeClient(srv.url);
      await client.start();
      const names = client.listTools().map((t) => t.name);
      expect(names).toContain("good");
      expect(names).not.toContain("bad");
      await client.stop();
    } finally {
      await srv.close();
    }
  }, 15_000);

  it("on a -32020 mismatch re-lists tools and retries the call once", async () => {
    let listCount = 0;
    let callCount = 0;
    const srv = await serveStateless((msg) => {
      if (msg.method === "server/discover") return DISCOVER;
      if (msg.method === "tools/list") {
        listCount++;
        return {
          tools: [{ name: "weather", description: "w", inputSchema: SCHEMA }],
        };
      }
      if (msg.method === "tools/call") {
        callCount++;
        if (callCount === 1) return err(-32020, "header mismatch");
        return { content: [{ type: "text", text: `attempt${callCount}` }] };
      }
      if (msg.method === "subscriptions/listen") return {};
      return {};
    });
    try {
      const client = makeClient(srv.url);
      await client.start();
      const result = await client.invokeTool({
        name: "weather",
        arguments: { city: "Berlin" },
      });
      expect(result.content).toBe("attempt2");
      expect(callCount).toBe(2);
      // One list at startup plus exactly one re-list after the mismatch.
      expect(listCount).toBe(2);
      await client.stop();
    } finally {
      await srv.close();
    }
  }, 15_000);

  it("does not retry mismatching calls when the server keeps answering -32020", async () => {
    let callCount = 0;
    const srv = await serveStateless((msg) => {
      if (msg.method === "server/discover") return DISCOVER;
      if (msg.method === "tools/list")
        return {
          tools: [{ name: "weather", description: "w", inputSchema: SCHEMA }],
        };
      if (msg.method === "tools/call") {
        callCount++;
        return err(-32020, "still mismatched");
      }
      if (msg.method === "subscriptions/listen") return {};
      return {};
    });
    try {
      const client = makeClient(srv.url);
      await client.start();
      await expect(client.invokeTool({ name: "weather", arguments: {} })).rejects.toThrow();
      // Exactly one retry: the original call plus the re-listed one.
      expect(callCount).toBe(2);
      await client.stop();
    } finally {
      await srv.close();
    }
  }, 15_000);
});
