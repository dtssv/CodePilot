// Mechanics shared by the HTTP-family MCP transports (SSE + streamable HTTP):
// OAuth helper construction, pending-entry rejection, and the raw Node POST
// primitive. The transports diverge in framing and session semantics — what
// lives here is only what must never drift: how auth gets wired, how failures
// reach their caller, and how a POST is put on the wire.

import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import type { McpServerConfig, McpTransportContext } from "./mcpTypes.js";
import { OAuthTransportHelper } from "./mcpOAuthTransport.js";

/** Wire the OAuth helper when the host enabled the auth flow — identically
 * for every HTTP-family transport, since a drifted branch means a transport
 * that silently never authenticates. */
export function createTransportOAuth(serverName: string, config: McpServerConfig, ctx: McpTransportContext | undefined): OAuthTransportHelper | null {
  return ctx && ctx.openAuthUrl
    ? new OAuthTransportHelper(
        serverName,
        ctx.cwd,
        {
          oauthClientId: config.oauthClientId,
          oauthClientSecret: config.oauthClientSecret,
          oauthScopes: config.oauthScopes,
          oauthClientMetadataUrl: config.oauthClientMetadataUrl,
        },
        ctx.openAuthUrl,
        config.url,
      )
    : null;
}

/** Reject and drop a pending JSON-RPC entry, if the id names one. */
export function rejectPendingEntry(pending: Map<string | number, { reject: (e: Error) => void }>, id: string | number | undefined, err: Error): void {
  if (id === undefined || id === null) return;
  const p = pending.get(id);
  if (p) {
    pending.delete(id);
    p.reject(err);
  }
}

export interface RawPostResult {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

/** One POST on the wire: body out, full response collected. Header
 * composition and response interpretation stay with the caller — this is
 * only the mechanics of the exchange itself. */
export function rawNodePost(target: URL, headers: Record<string, string>, body: string): Promise<RawPostResult> {
  const isHttps = target.protocol === "https:";
  const reqFn = isHttps ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const req = reqFn(
      {
        method: "POST",
        hostname: target.hostname,
        port: target.port || (isHttps ? 443 : 80),
        path: target.pathname + target.search,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers as Record<string, string | string[] | undefined>,
            body: Buffer.concat(chunks).toString("utf-8"),
          });
        });
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}
