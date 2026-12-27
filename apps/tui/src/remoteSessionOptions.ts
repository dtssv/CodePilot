// Connection options and endpoint/error helpers for RemoteSession.

import type { AgentMode, PermissionMode, PermissionResolution, QuestionAnswers } from "@codepilot/core";

export interface RemoteSessionOptions {
  url: string;
  token?: string;
  cwd: string;
  /** Resume this session id; omit to start a fresh one (default). */
  sessionId?: string;
  /** When true (and no sessionId), attach to the server's NEWEST session
   * instead of creating a fresh one. Opt-in — the default is a new session
   * so a terminal never silently hijacks whatever the web is showing. */
  attachNewest?: boolean;
  agentMode?: AgentMode;
  model?: string;
  onPermissionRequest: (req: { requestId: string; toolName: string; input: unknown; reason: string }) => Promise<PermissionResolution>;
  onAskUser: (req: {
    requestId: string;
    questions: {
      id: string;
      header?: string;
      question: string;
      options?: { label: string; description?: string }[];
      multiSelect?: boolean;
    }[];
    source?: { kind: "mcp"; server: string };
  }) => Promise<QuestionAnswers>;
  /** Another client following the session answered a pending request. */
  onPromptResolved?: (kind: "permission" | "question", requestId: string) => void;
  /** Connection state changes (for a status line while auto-reconnecting). */
  onConnectionChange?: (state: "connected" | "reconnecting" | "lost") => void;
  /** Consecutive reconnect attempts before the auto-retry loop gives up and
   * goes quiet (default {@link RECONNECT_MAX_ATTEMPTS}). A later user-driven RPC
   * still retries. Exposed mainly for tests. */
  reconnectMaxAttempts?: number;
  /** Initial reconnect backoff in ms (default 300, capped at 5000, doubling).
   * Exposed mainly for tests so the give-up path runs fast. */
  reconnectBackoffMs?: number;
  /**
   * When reconnect to the original URL/token fails (daemon replaced or quit
   * by another client), re-read discovery and/or respawn. Returning a fresh
   * `{ url, token }` updates this session's endpoint for subsequent attempts.
   */
  rediscover?: () => Promise<{ url: string; token?: string } | null>;
  /** Default permission posture advertised on initialize. */
  permissionMode?: PermissionMode;
  /**
   * In-process protocol transport. When set, the session speaks RPC over
   * this pair instead of opening a WebSocket, and a closed transport does
   * not trigger daemon rediscovery.
   */
  openTransport?: () => Promise<{
    transport: import("@codepilot/protocol/rpc").RpcTransport;
    socket: { close(): void };
  }>;
}

/** How many back-to-back reconnect attempts to make before the auto-retry loop
 * gives up and goes quiet. At the 5s backoff cap this is ~1 minute of trying;
 * past that the server is almost certainly down for good (e.g. it was stopped
 * or restarted), so looping forever only spams the transcript. The session can
 * still self-heal: the next user-driven RPC calls `reconnect()` again. */
export const RECONNECT_MAX_ATTEMPTS = 12;

export function wsUrl(url: string, token?: string): string {
  let u = url.trim();
  if (!/^wss?:\/\//.test(u)) u = `ws://${u}`;
  if (token && !/[?&]token=/.test(u)) u += `${u.includes("?") ? "&" : "?"}token=${encodeURIComponent(token)}`;
  return u;
}

export function normalizeEndpoint(url: string): string {
  try {
    const u = new URL(wsUrl(url));
    u.search = "";
    u.hash = "";
    return u.toString().replace(/\/$/, "");
  } catch {
    return url.replace(/\/$/, "");
  }
}

/**
 * True for the family of errors a dropped socket produces: a write after the
 * transport closed, or an in-flight request rejected when the peer loop ended
 * ("peer disconnected" / "peer closed" / "transport read failed").
 */
export function isDisconnectError(err: unknown): boolean {
  return err instanceof Error && /transport closed|peer disconnected|peer closed|transport read failed|websocket is not open/i.test(err.message);
}
