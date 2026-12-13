/**
 * Embedded static/artifact serving with correct content types and HTML escaping.
 * Split from ws.ts.
 */

import { type IncomingMessage, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize, sep } from "node:path";
import { PublishStore, redeemRemotePairing } from "@codepilot/core";
import { DEFAULT_HOST } from "./wsServer.js";

/**
 * One-time QR landing page: redeem `code`+`s`, then redirect into the SPA with
 * a scoped grant token (not the master serve token).
 */
export async function serveRemotePair(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  portOf: () => number,
): Promise<void> {
  const code = url.searchParams.get("code") ?? "";
  const secret = url.searchParams.get("s") ?? "";
  if (!code || !secret) {
    res.writeHead(400, { "content-type": "text/html; charset=utf-8" });
    res.end(
      "<!doctype html><meta charset=utf-8><title>Pairing failed</title>" +
        "<body style='font-family:system-ui;padding:2rem'><h1>Invalid pairing link</h1>" +
        "<p>Missing code or secret. Generate a new one-time QR from CodePilot.</p></body>\n",
    );
    return;
  }
  try {
    const redeemed = await redeemRemotePairing(code, secret);
    const port = portOf();
    const hostHdr = typeof req.headers.host === "string" ? req.headers.host : `${DEFAULT_HOST}:${port}`;
    const q = new URLSearchParams({
      layout: "agent",
      token: redeemed.grant.token,
      remote: "1",
    });
    if (redeemed.cwd) q.set("cwd", redeemed.cwd);
    // Seed the phone's workspace list with the authorized set so it shows every
    // workspace the host picked, not just the active one. JSON keeps paths with
    // commas/spaces intact; the SPA parses this and ignores it if malformed.
    const extra = redeemed.cwds.filter((c) => c && c !== redeemed.cwd);
    if (extra.length) q.set("cwds", JSON.stringify(redeemed.cwds));
    const location = `http://${hostHdr}/?${q.toString()}`;
    if (req.method === "HEAD") {
      res.writeHead(302, { location });
      res.end();
      return;
    }
    res.writeHead(302, {
      location,
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
    });
    res.end(
      `<!doctype html><meta charset=utf-8><title>Connecting…</title>` +
        `<meta http-equiv="refresh" content="0;url=${escapeHtmlAttr(location)}">` +
        `<body style="font-family:system-ui;padding:2rem"><p>Pairing OK — opening CodePilot…</p>` +
        `<p><a href="${escapeHtmlAttr(location)}">Continue</a></p>` +
        `<p style="color:#666;font-size:13px">This link was single-use and is now consumed.</p></body>\n`,
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    res.writeHead(410, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
    });
    res.end(
      `<!doctype html><meta charset=utf-8><title>Pairing failed</title>` +
        `<body style="font-family:system-ui;padding:2rem"><h1>Pairing failed</h1>` +
        `<p>${escapeHtml(msg)}</p>` +
        `<p>Codes are one-time and expire quickly. Generate a new QR on the desktop.</p></body>\n`,
    );
  }
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeHtmlAttr(s: string): string {
  return escapeHtml(s).replace(/"/g, "&quot;");
}

// ---------------------------------------------------------------------------
// Static SPA hosting (codepilot serve --web, )
// ---------------------------------------------------------------------------

const STATIC_CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
};

/**
 * Serve a static file from `root` with an SPA fallback (extensionless paths →
 * `index.html`). Traversal outside `root` → 403; missing files with an
 * extension → 404. Resolved via `normalize` + root prefix check.
 */
/**
 * Add `ws://<host> wss://<host>` to the entry HTML's CSP `connect-src` so a
 * non-loopback-served page can open its WebSocket back. No-op without Host or
 * connect-src.
 */
export function withHostConnectSrc(html: string, host: string | undefined): string {
  if (!host) return html;
  // Guard against header injection / odd values: host[:port] only.
  if (!/^[a-zA-Z0-9.\-[\]:]+$/.test(host)) return html;
  const extra = `ws://${host} wss://${host}`;
  if (html.includes(extra)) return html;
  // Append to the end of the connect-src directive, i.e. just before the next
  // "; " directive separator or the closing quote of the content attribute.
  return html.replace(/(connect-src[^;"]*?)(\s*)(;|")/i, (_m, dir, _ws, tail) => `${dir} ${extra}${tail}`);
}

/** Serve one published artifact file. `/artifacts/<id>` redirects to the
 * trailing-slash form so relative asset links inside the page resolve into
 * the bundle; `/artifacts/<id>/` serves the entry file; deeper paths serve
 * verbatim. Artifacts are user-published pages on a loopback daemon — the
 * serving is unauthenticated for the same reason the SPA statics are, and
 * nosniff keeps the declared content type authoritative. */
export async function serveArtifact(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
): Promise<void> {
  const rest = url.pathname.slice("/artifacts/".length);
  const slash = rest.indexOf("/");
  const id = slash === -1 ? rest : rest.slice(0, slash);
  const subpath = slash === -1 ? "" : rest.slice(slash + 1);
  if (!id) {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("not found\n");
    return;
  }
  if (slash === -1) {
    res.writeHead(301, { location: `/artifacts/${id}/` });
    res.end();
    return;
  }
  const store = new PublishStore();
  const found = await store.fileFor(id, subpath || undefined);
  if (!found) {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("not found\n");
    return;
  }
  try {
    const body = await readFile(found.path);
    res.writeHead(200, {
      "content-type": found.mime,
      "content-length": body.length,
      "x-content-type-options": "nosniff",
      // Published content iterates at a stable URL; every load must revalidate.
      "cache-control": "no-cache",
      // Artifacts are agent-written bundles whose content can be steered by
      // what the agent read. Serving them as live documents of the daemon
      // origin would let injected markup act with that origin's reach, so the
      // browser runs them in a sandboxed opaque origin instead: scripts still
      // execute (interactive artifacts keep working) but the document shares
      // nothing with the control plane — no storage, no ambient authority.
      "content-security-policy": "sandbox allow-scripts allow-modals allow-downloads",
    });
    if (req.method === "HEAD") res.end();
    else res.end(body);
  } catch {
    if (!res.headersSent) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end("not found\n");
    } else if (!res.writableEnded) {
      res.end();
    }
  }
}

export async function serveStatic(
  root: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");
  let pathname = decodeURIComponent(url.pathname);
  if (pathname.endsWith("/")) pathname += "index.html";
  const candidate = normalize(join(root, pathname));
 // Containment check: the normalized path must stay inside the root.
  if (candidate !== root && !candidate.startsWith(root + sep)) {
    res.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
    res.end("forbidden\n");
    return;
  }
  const send = async (filePath: string): Promise<boolean> => {
    try {
      let body = await readFile(filePath);
      const type = STATIC_CONTENT_TYPES[extname(filePath).toLowerCase()] ??
        "application/octet-stream";
      // The SPA's CSP only allows a ws connection back to loopback. When the
      // page is loaded over a LAN IP (phone remote control), the SPA dials
      // `ws://<that-host>/rpc`, which loopback-only CSP would block. Rewrite the
      // entry HTML's connect-src to also allow ws/wss to the exact host the
      // request came in on — no wider than the origin already serving the page.
      if (filePath.endsWith(".html")) {
        body = Buffer.from(withHostConnectSrc(body.toString("utf8"), req.headers.host), "utf8");
      }
      res.writeHead(200, {
        "content-type": type,
        "content-length": body.length,
 // Fingerprinted assets (Vite hashes) may be cached forever; the
 // entry HTML must always revalidate so new deploys show up.
        "cache-control": filePath.endsWith(".html")
          ? "no-cache"
          : "public, max-age=31536000, immutable",
      });
      if (req.method === "HEAD") res.end();
      else res.end(body);
      return true;
    } catch {
      return false;
    }
  };
  if (await send(candidate)) return;
 // SPA fallback: extensionless paths are client-side routes.
  if (!extname(pathname)) {
    if (await send(join(root, "index.html"))) return;
  }
  res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
  res.end("not found\n");
}
