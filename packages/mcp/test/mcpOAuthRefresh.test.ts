import { createServer } from "node:http";
import { describe, expect, it } from "vitest";
import { maybeRefresh } from "../src/mcpOAuthFlow.js";
import type { McpTokenBundle } from "../src/mcpOAuthTokens.js";

describe("maybeRefresh", () => {
  it("shares one in-flight refresh and keeps a rotated refresh token", async () => {
    let hits = 0;
    const server = createServer((req, res) => {
      hits += 1;
      let body = "";
      req.on("data", (c) => {
        body += c;
      });
      req.on("end", () => {
        expect(body).toContain("grant_type=refresh_token");
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            access_token: "new-access",
            token_type: "Bearer",
            expires_in: 3600,
            refresh_token: "rotated-refresh",
          }),
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("no port");
    const tokenEndpoint = `http://127.0.0.1:${addr.port}/token`;
    const bundle: McpTokenBundle = {
      accessToken: "old",
      tokenType: "Bearer",
      expiresAt: Date.now() - 1,
      refreshToken: "old-refresh",
      clientId: "cid",
    };
    try {
      const [a, b] = await Promise.all([maybeRefresh(bundle, { token_endpoint: tokenEndpoint }), maybeRefresh(bundle, { token_endpoint: tokenEndpoint })]);
      expect(hits).toBe(1);
      expect(a.accessToken).toBe("new-access");
      expect(a.refreshToken).toBe("rotated-refresh");
      expect(b.refreshToken).toBe("rotated-refresh");
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    }
  });
});
