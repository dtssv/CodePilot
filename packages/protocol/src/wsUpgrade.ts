/**
 * Upgrade authorization: origin allowlists, token matching, rejections. Split from
 * ws.ts.
 */

import { type IncomingMessage } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { type Duplex } from "node:stream";
import { resolveRemoteGrant, type RemoteGrant } from "@codepilot/core";

interface UpgradeCheck {
  token?: string | undefined;
  allowedOrigins?: string[] | undefined;
  port: number;
  atCapacity: boolean;
  /** `--no-auth`: still require a real browser origin. Empty and file:// fail. */
  requireOrigin?: boolean | undefined;
}

export type UpgradeVerdict = { ok: true } | { ok: false; status: number; reason: string };

/**
 * Decide whether an upgrade request may become a client. Exported for tests —
 * each rejection here is a security boundary, not a nicety.
 */
export function checkUpgrade(req: IncomingMessage, check: UpgradeCheck): UpgradeVerdict {
  if (check.atCapacity) {
    return { ok: false, status: 503, reason: "too many connections" };
  }
  const hostHdr = typeof req.headers.host === "string" ? req.headers.host : undefined;
  if (!originAllowed(req.headers.origin, check.allowedOrigins, check.port, hostHdr, check.requireOrigin === true)) {
    return {
      ok: false,
      status: 403,
      reason: `origin not allowed: ${String(req.headers.origin)}`,
    };
  }
  if (check.token !== undefined && !tokenMatches(req, check.token)) {
    return { ok: false, status: 401, reason: "missing or invalid token" };
  }
  return { ok: true };
}

export type AuthorizeUpgradeVerdict = { ok: true; remoteGrant?: RemoteGrant | undefined } | { ok: false; status: number; reason: string };

/**
 * Like {@link checkUpgrade}, but also accepts a scoped one-time remote-control
 * grant token (from QR redeem) when the master serve token does not match.
 */
export async function authorizeUpgrade(req: IncomingMessage, check: UpgradeCheck): Promise<AuthorizeUpgradeVerdict> {
  const sync = checkUpgrade(req, check);
  if (sync.ok) return { ok: true };
  if (sync.status !== 401 || check.token === undefined) return sync;
  const presented = presentedToken(req);
  if (!presented) return sync;
  const grant = await resolveRemoteGrant(presented);
  if (!grant) return sync;
  return { ok: true, remoteGrant: grant };
}

/**
 * A browser always sends `Origin`; other clients (TUI, curl, tests) do not.
 * Only police the value when present — blocking an absent Origin would break
 * every non-browser client for no gain.
 */
export function originAllowed(
  origin: string | undefined,
  allowed: string[] | undefined,
  port: number,
  /** `Host` header from the upgrade — allows phone clients on LAN IP. */
  requestHost?: string,
  /** When auth is disabled, an absent or file origin is not enough. */
  requireOrigin = false,
): boolean {
  // With a token, absent / opaque origins come from non-browser clients and
  // the Electron file:// page. Without a token those origins are refused.
  if (requireOrigin) {
    if (origin === undefined || origin === "" || origin === "null") return false;
    if (origin === "file://" || origin.startsWith("file://")) return false;
  } else {
    if (origin === undefined || origin === "" || origin === "null") return true;
    if (origin === "file://" || origin.startsWith("file://")) return true;
  }
  if (allowed?.includes("*")) return true;
  const defaults = [`http://localhost:${port}`, `http://127.0.0.1:${port}`, `http://[::1]:${port}`];
  if (defaults.includes(origin) || (allowed?.includes(origin) ?? false)) return true;
  // Host the browser loaded the page from (e.g. http://192.168.x.x:18765).
  if (requestHost) {
    if (origin === `http://${requestHost}` || origin === `https://${requestHost}`) {
      return true;
    }
  }
  return false;
}

function tokenMatches(req: IncomingMessage, expected: string): boolean {
  const presented = presentedToken(req);
  if (presented === undefined) return false;
  const a = Buffer.from(presented, "utf8");
  const b = Buffer.from(expected, "utf8");
  // timingSafeEqual requires equal lengths. Checking length first leaks only
  // the token's length, which is fixed and public anyway.
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function presentedToken(req: IncomingMessage): string | undefined {
  const auth = req.headers.authorization;
  if (typeof auth === "string" && auth.startsWith("Bearer ")) {
    return auth.slice("Bearer ".length).trim();
  }
  // Browsers cannot set headers on a WebSocket handshake, so the query
  // parameter is the only option for the web UI.
  const url = new URL(req.url ?? "/", "http://localhost");
  return url.searchParams.get("token") ?? undefined;
}

export function rejectUpgrade(socket: Duplex, status: number, reason: string): void {
  const text = `${status} ${reason}`;
  socket.write(
    `HTTP/1.1 ${text}\r\n` +
      `content-type: text/plain; charset=utf-8\r\n` +
      `content-length: ${Buffer.byteLength(`${reason}\n`)}\r\n` +
      `connection: close\r\n\r\n${reason}\n`,
  );
  socket.destroy();
}
