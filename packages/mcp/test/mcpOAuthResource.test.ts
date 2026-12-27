import { describe, expect, it, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpHttpClient } from "@codepilot/mcp/mcp.js";
import { MCP_LATEST_PROTOCOL_VERSION, negotiateProtocolVersion } from "../src/mcpJsonrpc.js";
import { buildAuthorizationUrl, canonicalResourceUri, maybeRefresh, resolveOAuthResource, type McpOAuthServerConfig } from "../src/mcpOAuth.js";

// RFC 8707 `resource` on authorize/token/refresh, PRM resource
// validation, and MCP protocol-version negotiation.

describe("resource indicator helpers", () => {
  it("canonicalises the server URI", () => {
    expect(canonicalResourceUri("HTTPS://Example.COM/mcp/#frag")).toBe("https://example.com/mcp");
    expect(canonicalResourceUri("https://example.com")).toBe("https://example.com");
  });

  it("defaults to the server URL and accepts a PRM resource for the same server", () => {
    expect(resolveOAuthResource("https://example.com/mcp")).toBe("https://example.com/mcp");
    expect(resolveOAuthResource("https://example.com/mcp", "https://example.com/mcp/")).toBe("https://example.com/mcp");
    // A parent path on the same origin names this server too (SDK rule).
    expect(resolveOAuthResource("https://example.com/mcp", "https://example.com")).toBe("https://example.com");
  });

  it("rejects a PRM resource that names another server", () => {
    for (const bad of ["https://evil.example/mcp", "https://example.com/other", "https://example.com/mc", "http://example.com/mcp"]) {
      expect(() => resolveOAuthResource("https://example.com/mcp", bad), bad).toThrow(/PRM resource mismatch/);
    }
    expect(() => resolveOAuthResource("https://example.com/mcp", "not a url")).toThrow(/not a valid URL/);
  });

  it("adds resource to the authorization URL only when known", () => {
    const cfg: McpOAuthServerConfig = {
      serverName: "s",
      authorizationEndpoint: "https://as.example/authorize",
      tokenEndpoint: "https://as.example/token",
      clientId: "c",
      redirectUri: "http://127.0.0.1:1/callback",
      redirectPort: 1,
    };
    const opts = { codeVerifier: "v".repeat(43), state: "st" };
    expect(new URL(buildAuthorizationUrl(cfg, opts)).searchParams.get("resource")).toBeNull();
    const withRes = buildAuthorizationUrl({ ...cfg, resource: "https://example.com/mcp" }, opts);
    expect(new URL(withRes).searchParams.get("resource")).toBe("https://example.com/mcp");
  });
});

describe("negotiateProtocolVersion", () => {
  it("offers the newest revision and accepts any supported answer", () => {
    expect(MCP_LATEST_PROTOCOL_VERSION).toBe("2025-11-25");
    for (const v of ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"]) expect(negotiateProtocolVersion(v)).toBe(v);
    expect(negotiateProtocolVersion(undefined)).toBeNull();
  });
  it("rejects an unsupported revision", () => {
    expect(() => negotiateProtocolVersion("1999-01-01")).toThrow(/unsupported MCP protocol version/);
  });
});

interface Seen {
  authUrls: string[];
  tokenBodies: URLSearchParams[];
  /** MCP-Protocol-Version header per JSON-RPC method (authorized calls). */
  versionHeader: Map<string, string | undefined>;
}

async function startMock(prmResource: (port: number) => string): Promise<{ server: Server; port: number; seen: Seen }> {
  const seen: Seen = {
    authUrls: [],
    tokenBodies: [],
    versionHeader: new Map(),
  };
  let port = 0;
  const server = createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://127.0.0.1");
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf-8");
      if (req.method === "POST" && u.pathname === "/mcp") {
        if (!req.headers.authorization) {
          res.writeHead(401, {
            "WWW-Authenticate": `Bearer resource_metadata="http://127.0.0.1:${port}/.well-known/oauth-protected-resource"`,
          });
          res.end("{}");
          return;
        }
        const msg = JSON.parse(body) as {
          id?: number;
          method?: string;
          params?: { protocolVersion?: string };
        };
        const hdr = req.headers["mcp-protocol-version"];
        seen.versionHeader.set(msg.method ?? "", typeof hdr === "string" ? hdr : undefined);
        if (msg.method?.startsWith("notifications/")) {
          res.writeHead(202);
          res.end();
          return;
        }
        const result =
          msg.method === "initialize"
            ? {
                protocolVersion: msg.params?.protocolVersion,
                serverInfo: { name: "m2-mock" },
                capabilities: {},
              }
            : msg.method === "tools/list"
              ? { tools: [{ name: "ping", description: "d" }] }
              : {};
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
        return;
      }
      if (req.method === "GET" && u.pathname === "/.well-known/oauth-protected-resource") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            resource: prmResource(port),
            authorization_servers: [`http://127.0.0.1:${port}/.well-known/oauth-authorization-server`],
            scopes_supported: ["mcp:tools"],
          }),
        );
        return;
      }
      if (req.method === "GET" && u.pathname === "/.well-known/oauth-authorization-server") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            issuer: `http://127.0.0.1:${port}`,
            authorization_endpoint: `http://127.0.0.1:${port}/authorize`,
            token_endpoint: `http://127.0.0.1:${port}/token`,
            registration_endpoint: `http://127.0.0.1:${port}/register`,
            code_challenge_methods_supported: ["S256"],
          }),
        );
        return;
      }
      if (req.method === "POST" && u.pathname === "/register") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ client_id: "dcr-m2" }));
        return;
      }
      if (req.method === "GET" && u.pathname === "/authorize") {
        const redirect = new URL(u.searchParams.get("redirect_uri") ?? "");
        redirect.searchParams.set("code", "code-m2");
        redirect.searchParams.set("state", u.searchParams.get("state") ?? "");
        res.writeHead(302, { Location: redirect.toString() });
        res.end();
        return;
      }
      if (req.method === "POST" && u.pathname === "/token") {
        const form = new URLSearchParams(body);
        seen.tokenBodies.push(form);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify(
            form.get("grant_type") === "refresh_token"
              ? {
                  access_token: "refreshed",
                  token_type: "Bearer",
                  expires_in: 3600,
                }
              : {
                  access_token: "tok-m2",
                  token_type: "Bearer",
                  expires_in: 3600,
                  refresh_token: "rt-m2",
                },
          ),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as { port: number }).port;
  return { server, port, seen };
}

describe("McpHttpClient OAuth resource + protocol version", () => {
  let server: Server | null = null;
  afterEach(async () => {
    if (server) await new Promise<void>((r) => server!.close(() => r()));
    server = null;
  });

  function client(port: number, seen: Seen, name: string): McpHttpClient {
    return new McpHttpClient(
      name,
      { type: "http", url: `http://127.0.0.1:${port}/mcp` },
      {
        cwd: mkdtempSync(join(tmpdir(), "cp-m2-oauth-")),
        openAuthUrl: async (_s, url) => {
          seen.authUrls.push(url);
          const r = await fetch(url, { redirect: "manual" });
          const loc = r.headers.get("location");
          if (loc) await fetch(loc);
        },
      },
    );
  }

  it("binds authorize + token requests to the server URL and echoes the negotiated version", async () => {
    const mock = await startMock((port) => `http://127.0.0.1:${port}/mcp`);
    server = mock.server;
    const c = client(mock.port, mock.seen, "m2-ok");
    await c.start();
    expect(c.listTools().map((t) => t.name)).toEqual(["ping"]);
    const resource = `http://127.0.0.1:${mock.port}/mcp`;
    expect(mock.seen.authUrls).toHaveLength(1);
    const auth = new URL(mock.seen.authUrls[0]!);
    expect(auth.searchParams.get("resource")).toBe(resource);
    // PRM scopes_supported is the default scope.
    expect(auth.searchParams.get("scope")).toBe("mcp:tools");
    expect(mock.seen.tokenBodies[0]!.get("resource")).toBe(resource);
    // initialize itself carries no version header; later calls carry the
    // revision the server answered with.
    expect(mock.seen.versionHeader.get("initialize")).toBeUndefined();
    expect(mock.seen.versionHeader.get("tools/list")).toBe(MCP_LATEST_PROTOCOL_VERSION);
    await c.stop();
  }, 15_000);

  it("fails fast with the reason when the PRM resource names another server", async () => {
    const mock = await startMock(() => "https://elsewhere.example/mcp");
    server = mock.server;
    const c = client(mock.port, mock.seen, "m2-mismatch");
    await expect(c.start()).rejects.toThrow(/PRM resource mismatch/);
    expect(mock.seen.authUrls).toHaveLength(0);
    expect(mock.seen.tokenBodies).toHaveLength(0);
    await c.stop();
  }, 15_000);

  it("refresh sends the stored resource and keeps the refresh token when not rotated", async () => {
    const mock = await startMock((port) => `http://127.0.0.1:${port}/mcp`);
    server = mock.server;
    const stale = {
      accessToken: "old",
      tokenType: "Bearer",
      expiresAt: Date.now() - 1_000,
      refreshToken: "rt-keep",
      clientId: "dcr-m2",
      resource: "https://example.com/mcp",
    };
    const next = await maybeRefresh(stale, {
      token_endpoint: `http://127.0.0.1:${mock.port}/token`,
    });
    expect(next.accessToken).toBe("refreshed");
    expect(next.refreshToken).toBe("rt-keep");
    expect(next.resource).toBe("https://example.com/mcp");
    const form = mock.seen.tokenBodies[0]!;
    expect(form.get("grant_type")).toBe("refresh_token");
    expect(form.get("client_id")).toBe("dcr-m2");
    expect(form.get("resource")).toBe("https://example.com/mcp");
  });
});
