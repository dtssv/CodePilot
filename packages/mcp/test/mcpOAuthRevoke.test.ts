import { createServer } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { revokeToken } from "../src/mcpOAuthAdapters.js";
import { loadTokenBundle, saveTokenBundle } from "../src/mcpOAuthTokens.js";
import { signOutMcpServer } from "@codepilot/mcp/mcpRegistry.js";

describe("MCP OAuth revoke", () => {
  it("posts the token to the revocation endpoint", async () => {
    const seen: string[] = [];
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => {
        body += c;
      });
      req.on("end", () => {
        seen.push(body);
        res.statusCode = 200;
        res.end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("no port");
    try {
      await revokeToken(`http://127.0.0.1:${addr.port}/revoke`, "access-1", "cid");
      expect(seen).toHaveLength(1);
      expect(seen[0]).toContain("token=access-1");
      expect(seen[0]).toContain("client_id=cid");
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    }
  });

  it("sign-out revokes access and refresh tokens then drops the bundle", async () => {
    const seen: string[] = [];
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => {
        body += c;
      });
      req.on("end", () => {
        seen.push(body);
        res.statusCode = 200;
        res.end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("no port");
    const cwd = mkdtempSync(join(tmpdir(), "cp-mcp-revoke-"));
    try {
      await saveTokenBundle(cwd, "notes", {
        accessToken: "acc",
        tokenType: "Bearer",
        refreshToken: "ref",
        clientId: "cid",
        revocationEndpoint: `http://127.0.0.1:${addr.port}/revoke`,
      });
      const result = await signOutMcpServer("notes", { cwd });
      expect(result.removed).toBe(true);
      expect(seen.some((b) => b.includes("token=acc"))).toBe(true);
      expect(seen.some((b) => b.includes("token=ref"))).toBe(true);
      expect(await loadTokenBundle(cwd, "notes")).toBeNull();
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    }
  });
});
