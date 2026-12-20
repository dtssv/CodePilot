// Desktop browser-host attachment: a desktop client that owns the visible
// browser panel offers to drive browser operations for a session. The daemon
// validates the offer (the attaching connection must hold the session, and
// only the desktop surface may drive a visible browser), registers the
// attachment in core's process-level registry, and from then on the session's
// browser backend funnels commands down this connection as reverse requests.

import { dispatchBrowserHostEvent, registerBrowserHost, unregisterBrowserHost } from "@codepilot/core";
import { ErrorCode, RpcError } from "../../rpc.js";
import { assertInitialized, requireSession, type ServerContext } from "../context.js";

export interface BrowserHostAttachParams {
  sessionId: string;
  surface: string;
  attachmentId: string;
}

export interface BrowserHostEventParams {
  sessionId: string;
  attachmentId: string;
  event: { kind: string; [key: string]: unknown };
}

/** Attachments this connection created, so teardown can detach exactly what
 * this connection owned — never another connection's newer attachment. */
const ownedByConnection = new WeakMap<ServerContext, Array<{ sessionId: string; attachmentId: string }>>();

function track(ctx: ServerContext, entry: { sessionId: string; attachmentId: string }): void {
  const list = ownedByConnection.get(ctx) ?? [];
  list.push(entry);
  ownedByConnection.set(ctx, list);
}

export function handleBrowserHostAttach(ctx: ServerContext, p: BrowserHostAttachParams): Record<string, never> {
  assertInitialized(ctx);
  requireSession(ctx, p.sessionId);
  if (p.surface !== "desktop") {
    throw new RpcError(
      ErrorCode.InvalidParams,
      `browser host attach requires surface "desktop" (got "${p.surface}") — only the desktop app may drive a visible browser`,
    );
  }
  if (!p.attachmentId || typeof p.attachmentId !== "string") {
    throw new RpcError(ErrorCode.InvalidParams, "attachmentId is required");
  }
  // Remote QR grants never drive a visible browser on the operator's machine:
  // the browser renders on the daemon host, and a scoped phone client must not
  // reach it.
  if (ctx.remoteGrant) {
    throw new RpcError(ErrorCode.InvalidRequest, "remote-control connections may not attach a browser host");
  }
  const attachmentId = p.attachmentId;
  registerBrowserHost(p.sessionId, attachmentId, (command: Record<string, unknown>) =>
    ctx.peer.request("browserHost/command", {
      sessionId: p.sessionId,
      attachmentId,
      command,
    }),
  );
  track(ctx, { sessionId: p.sessionId, attachmentId });
  return {};
}

/** Host-pushed events (navigation, crash) are notifications: fire-and-forget
 * into the registry. Stale-attachment events are dropped silently — a dying
 * connection's last events must not error the connection. */
export function handleBrowserHostEvent(ctx: ServerContext, p: BrowserHostEventParams): void {
  assertInitialized(ctx);
  if (!p.sessionId || !p.attachmentId || !p.event || typeof p.event.kind !== "string") return;
  dispatchBrowserHostEvent(p.sessionId, p.attachmentId, p.event as never);
}

/** Detach every browser host this connection registered. Ownership-checked
 * inside the registry: if the client re-attached from a newer connection,
 * closing the old one must not kill it. */
export function teardownBrowserHosts(ctx: ServerContext): void {
  const owned = ownedByConnection.get(ctx);
  if (!owned) return;
  for (const entry of owned) {
    unregisterBrowserHost(entry.sessionId, entry.attachmentId);
  }
  ownedByConnection.delete(ctx);
}
