// The loopback redirect listener: the OAuth provider redirects the browser
// to 127.0.0.1 with the authorization code; this module captures it and
// answers with a minimal HTML page. State is validated by the flow, not here.

import { createServer, type Server } from "node:http";
import { URL } from "node:url";

export function startRedirectListener(
  port: number,
  expectedState: string,
  timeoutMs = 5 * 60_000,
): {
  server: Server;
  waitForCode: Promise<{
    code: string;
    state: string;
    iss?: string | undefined;
  }>;
} {
  let resolveFn: ((v: { code: string; state: string; iss?: string | undefined }) => void) | null = null;
  let rejectFn: ((e: Error) => void) | null = null;
  const waitForCode = new Promise<{
    code: string;
    state: string;
    iss?: string | undefined;
  }>((resolve, reject) => {
    resolveFn = resolve;
    rejectFn = reject;
  });

  const server = createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://127.0.0.1");
    const code = u.searchParams.get("code");
    const state = u.searchParams.get("state");
    const iss = u.searchParams.get("iss") ?? undefined;
    const err = u.searchParams.get("error");

    if (err) {
      const desc = u.searchParams.get("error_description") ?? "";
      res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<h1>Authorization failed</h1><p>${escapeHtml(err)}${desc ? `: ${escapeHtml(desc)}` : ""}</p><p>You can close this tab.</p>`);
      rejectFn?.(new Error(`OAuth provider returned error: ${err} ${desc}`));
      return;
    }

    if (!code) {
      res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
      res.end("<h1>Missing code</h1><p>No authorization code in the callback.</p>");
      return;
    }

    if (state !== expectedState) {
      res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
      res.end("<h1>State mismatch</h1><p>Possible CSRF attack — refusing.</p>");
      rejectFn?.(new Error("OAuth state mismatch (CSRF?)"));
      return;
    }

    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end("<h1>Authorized</h1><p>You can close this tab and return to CodePilot.</p>");
    resolveFn?.({ code, state: state ?? "", ...(iss ? { iss } : {}) });
  });

  server.listen(port, "127.0.0.1");

  const timeout = setTimeout(() => {
    rejectFn?.(new Error(`OAuth redirect timed out after ${timeoutMs}ms`));
    try {
      server.close();
    } catch {
      /* ignore */
    }
  }, timeoutMs);

  // Clean up the timeout once the promise settles; handle rejection in the
  // cleanup chain so callback errors do not become a second unhandled rejection.
  void waitForCode.then(
    () => clearTimeout(timeout),
    () => clearTimeout(timeout),
  );

  return { server, waitForCode };
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// ---------------------------------------------------------------------------
// Token exchange + refresh
// ---------------------------------------------------------------------------

/** Exchange an authorization code for tokens. */
