/**
 * CodePilot headless protocol server: bridges `@codepilot/core`'s `Session`
 * onto JSON-RPC 2.0 NDJSON; one process serves many sessions.
 */

import type { PermissionMode } from "@codepilot/core";
import { type RemoteGrant, reapOrphanedBashProcesses, remoteGrantAllows, syncModelCostCatalog, syncModelReasoningCatalog } from "@codepilot/core";
import { ErrorCode, negotiateProtocolVersion, Peer, PROTOCOL_VERSION, PROTOCOL_VERSION_MAX, PROTOCOL_VERSION_MIN, RpcError, StdioTransport } from "./rpc.js";
import { type ServerContext } from "./server/context.js";
import { liveSessions } from "./server/liveSessions.js";
import { METHOD_PARAM_SCHEMAS, SessionIdSchema } from "./server/wireTypes.js";
import { installServerWireValidation } from "./server/wireValidation.js";
import { TerminalHost } from "./terminalHost.js";

export {
  sliceHistoryBefore,
  sliceHistoryTail,
} from "./server/handlers/session.js";

import { defaultCapabilities, handleInitialize, handleShutdown, teardown } from "./server/handlers/lifecycle.js";

export type { ServerContext } from "./server/context.js";
export * from "./server/wireTypes.js";

import type { InitializeParams, InitializeResult } from "./server/wireTypes.js";

// PROTOCOL_VERSION is defined in the dependency-free rpc module (so browser
// clients can import the same value); re-exported here (imported above) for
// existing `from "./server.js"` / barrel callers.
export { negotiateProtocolVersion, PROTOCOL_VERSION, PROTOCOL_VERSION_MAX, PROTOCOL_VERSION_MIN };

import { registerEcosystemMethods } from "./server/ecosystemMethods.js";
import { canonicalMethod } from "./server/legacyAliases.js";
/** All collaboration modes advertised by the server. */
import { registerSessionMethods } from "./server/sessionMethods.js";
import { registerSystemMethods } from "./server/systemMethods.js";
import { registerWorkspaceMethods } from "./server/workspaceMethods.js";

export { SUPPORTED_MODES } from "./server/supportedModes.js";

/**
 * Wire up RPC handlers on an existing `Peer`. Exposed for tests; production
 * code uses {@link startServer}.
 */
export function registerServer(peer: Peer, opts: ServerOptions = {}): ServerHandle {
  installServerWireValidation(peer);
  const baseCaps = opts.capabilities ?? defaultCapabilities();
  const ctx: ServerContext = {
    peer,
    sessions: new Map(),
    defaultCwd: opts.remoteGrant?.cwd ?? opts.defaultCwd ?? process.cwd(),
    ...(opts.defaultPermissionMode !== undefined ? { defaultPermissionMode: opts.defaultPermissionMode } : {}),
    ...(opts.configProfile ? { configProfile: opts.configProfile } : {}),
    ...(opts.configPatch ? { configPatch: opts.configPatch } : {}),
    capabilities: opts.remoteGrant
      ? {
          ...baseCaps,
          remoteControl: true,
          workspacePick: false,
          config: false,
        }
      : baseCaps,
    clientCapabilities: {},
    initialized: false,
    sessionSubs: new Map(),
    remoteGrant: opts.remoteGrant,
    ...(opts.lockIdentity ? { lockIdentity: opts.lockIdentity } : {}),
    ...(opts.requestShutdown ? { requestShutdown: opts.requestShutdown } : {}),
    terminals: new TerminalHost(),
    completionAborts: new Map(),
  };

  if (opts.remoteGrant) {
    const grant = opts.remoteGrant;
    const orig = peer.onRequest.bind(peer);
    peer.onRequest = (<P, R>(method: string, handler: (params: P) => R | Promise<R>): void => {
      orig(method, async (params: P) => {
        assertRemoteMethodAllowed(grant, canonicalMethod(method));
        return handler(params);
      });
    }) as typeof peer.onRequest;
    const origNotify = peer.onNotification.bind(peer);
    peer.onNotification = (<P>(method: string, handler: (params: P) => void | Promise<void>): void => {
      origNotify(method, async (params: P) => {
        assertRemoteMethodAllowed(grant, canonicalMethod(method));
        return handler(params);
      });
    }) as typeof peer.onNotification;
  }

  // Trust-boundary validation: handler params are typed at compile time only.
  // Check them against the wire schema when one is registered, and enforce the
  // sessionId file-name invariant — a clean InvalidParams here beats a throw
  // deep in the session layer (core re-validates at the path builders).
  {
    const orig = peer.onRequest.bind(peer);
    peer.onRequest = (<P, R>(method: string, handler: (params: P) => R | Promise<R>): void => {
      orig(method, async (params: P) => {
        // method is wire-arbitrary at this boundary; compile checking: typedRegister.ts
        const schema = METHOD_PARAM_SCHEMAS[canonicalMethod(method) as keyof typeof METHOD_PARAM_SCHEMAS];
        if (schema) {
          const parsed = schema.safeParse(params);
          if (!parsed.success) {
            throw new RpcError(ErrorCode.InvalidParams, `invalid params for ${method}: ${parsed.error.issues[0]?.message ?? "schema mismatch"}`);
          }
          return handler(parsed.data as P);
        }
        const sid = (params as { sessionId?: unknown | undefined } | null | undefined)?.sessionId;
        if (typeof sid === "string" && !SessionIdSchema.safeParse(sid).success) {
          throw new RpcError(ErrorCode.InvalidParams, `invalid sessionId for ${method}`);
        }
        return handler(params);
      });
    }) as typeof peer.onRequest;
  }

  registerSessionMethods(peer, ctx);
  registerWorkspaceMethods(peer, ctx);
  registerEcosystemMethods(peer, ctx);
  registerSystemMethods(peer, ctx);

  peer.onRequest<InitializeParams, InitializeResult>("initialize", (p) => handleInitialize(ctx, p));
  // GitHub Copilot sign-in (RFC 8628 device flow). `start` returns the user code
  // immediately and finishes the token poll in the background; the UI polls
  // `-status` until it flips to `authorized` (token already persisted) or `error`.
  // Anchor (or unanchor) a prior message against compaction. Returns the
  // current set of pinned ids so the client can reflect the toggle.
  // Cancel is fire-and-forget: the client doesn't wait on it, it just wants the
  // superseded upstream call aborted. A notification keeps the client simple.
  // Project-sourced MCP servers (from a repo's `.codepilot/config.json` /
  // `.mcp.json`) are gated: they launch only after the user approves them,
  // since they can run an arbitrary command shipped with someone else's code.
  // Plugin marketplace + install (parallel to the mcp/* registry RPCs). The
  // market is the GitHub-hosted discovery entry point; install surfaces the
  // source via `describe` so a client can confirm before fetching code.
  // Inspect what a source WILL do before installing it: downloads to a temp
  // dir, reads the manifest, reports tools + side effects, discards the copy.
  // A client shows this so the user confirms before any plugin code lands/runs.
  // Approve a discovered plugin's current hooks / MCP servers / runtime. Project
  // plugins (shipped inside the opened repo) load none of those until approved.
  // Install a skill from a git URL, remote archive URL, or local path — the
  // same source vector as plugin install. The backend already supported this
  // (`installSkillFromSource`); this RPC exposes it so clients get a "paste a
  // repo/URL" path, not only connector-catalog + zip upload.
  peer.onRequest<{}, Record<string, never>>("shutdown", () => handleShutdown(ctx));

  // Interactive workspace terminal (PTY). Not available to remote QR grants
  // (method absent from REMOTE_METHOD_CAPS → denied).

  return {
    peer,
    close: () => peer.close(),
    dispose: () => teardown(ctx),
  };
}

export interface ServerOptions {
  defaultCwd?: string | undefined;
  defaultPermissionMode?: PermissionMode | undefined;
  configProfile?: string | undefined;
  configPatch?: Record<string, unknown> | undefined;
  capabilities?: InitializeResult["capabilities"] | undefined;
  /**
   * Scoped phone remote-control grant. When set, privileged RPCs
   * (config, updates, workspace write, minting new QR, etc.) are denied.
   */
  remoteGrant?: RemoteGrant | undefined;
  /**
   * Identity recorded in each session's write-lease lock file so a second
   * opener can be redirected to attach here as a subscriber.
   */
  lockIdentity?:
    | {
        host?: string | undefined;
        url?: string | undefined;
        token?: string | undefined;
      }
    | undefined;
  /** Graceful process shutdown hook used by daemon replacement. */
  requestShutdown?: (() => void) | undefined;
}

/** Methods a scoped remote grant may call, keyed by required capability. */
export const REMOTE_METHOD_CAPS: Record<string, RemoteGrant["caps"][number] | "any"> = {
  initialize: "any",
  shutdown: "any",
  "session/list": "follow",
  "session/search": "follow",
  "session/compaction/report": "follow",
  "session/compaction/countPrecise": "follow",
  "session/compaction/compact": "prompt",
  "session/compaction/clear": "prompt",
  "session/compaction/pinMessage": "prompt",
  "session/pin": "manage",
  "session/archive": "manage",
  "session/rename": "manage",
  "session/delete": "manage",
  "session/resume": "follow",
  "session/new": "follow",
  "session/modes/set": "follow",
  "session/models/set": "follow",
  "session/models/setReasoningEffort": "follow",
  "session/models/getEndpoint": "follow",
  "session/permissions/profile": "follow",
  "session/introspection/describeHooks": "follow",
  "session/introspection/describeAgents": "follow",
  "session/introspection/describeSkills": "follow",
  "session/introspection/commandGrants": "follow",
  "session/share": "manage",
  "session/sandbox/status": "follow",
  "session/history/fork": "follow",
  "session/history/forkPoints": "follow",
  "session/history/branch": "follow",
  "session/history/branchTree": "follow",
  "config/get": "follow",
  "gateway/get": "follow",
  "gateway/stats": "follow",
  "workspace/list": "follow",
  "workspace/read": "follow",
  "workspace/resolve": "follow",
  "workspace/stat": "follow",
  "workspace/trust": "follow",
  "workspace/set-trust": "manage",
  "session/project-trust": "follow",
  "session/set-project-trust": "manage",
  "workspace/git-status": "follow",
  "workspace/git-diff": "follow",
  "git/branches": "follow",
  "workspace/browse": "follow",
  "workspace/search": "follow",
  "workspace/watch": "follow",
  "prompt/send": "prompt",
  "prompt/resume": "prompt",
  "prompt/cancel": "cancel",
  "prompt/followup/remove": "prompt",
  "prompt/followup/update": "prompt",
  "prompt/followup/sendNow": "prompt",
  "permission/explain": "follow",
  "permission/respond": "answer",
  "question/respond": "answer",
  "completion/cancel": "cancel",
};

export function assertRemoteMethodAllowed(grant: RemoteGrant, method: string): void {
  const need = REMOTE_METHOD_CAPS[method];
  if (need === undefined) {
    throw new RpcError(ErrorCode.InvalidRequest, `Remote grant does not allow method: ${method}`);
  }
  if (need !== "any" && !remoteGrantAllows(grant, need)) {
    throw new RpcError(ErrorCode.InvalidRequest, `Remote grant missing capability: ${need}`);
  }
}

/** True when any process-wide live session is mid-prompt (for idle scheduler). */
export function anyLiveSessionBusy(): boolean {
  for (const live of liveSessions.values()) {
    if (typeof live.session.turns.isBusy === "function" && live.session.turns.isBusy()) return true;
  }
  return false;
}

/**
 * Deliver a scheduled run as a follow-up into an existing session. Reuses a
 * live session if present; otherwise loads from disk, prompts, waits for the
 * turn, and releases.
 */
export async function deliverScheduledFollowup(
  sessionId: string,
  prompt: string,
  loadSession: (id: string) => Promise<{ session: SessionLike; dispose: () => Promise<void> } | null>,
): Promise<{ ok: boolean; error?: string | undefined }> {
  try {
    const existing = liveSessions.get(sessionId)?.session as SessionLike | undefined;
    if (existing) {
      // Live session: prompt() starts the turn or queues it as a follow-up when
      // the session is busy. We do NOT wait here — the live session owns its own
      // turn lifecycle and the user is watching it.
      await existing.turns.prompt(prompt, undefined, undefined, {
        delivery: "queue",
      });
      return { ok: true };
    }
    const loaded = await loadSession(sessionId);
    if (!loaded) return { ok: false, error: `session not found: ${sessionId}` };
    try {
      await loaded.session.turns.prompt(prompt, undefined, undefined, {
        delivery: "queue",
      });
      const deadline = Date.now() + 30 * 60 * 1000;
      while (loaded.session.turns.isBusy() && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 500));
      }
      return { ok: true };
    } finally {
      await loaded.dispose().catch(() => {});
    }
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/** The minimal Session surface the scheduler delivery path needs. */
interface SessionLike {
  turns: {
    prompt(text: string, images?: unknown, files?: unknown, opts?: { delivery?: "auto" | "queue" | "steer" | undefined }): Promise<unknown>;
    isBusy(): boolean;
  };
}

export interface ServerHandle {
  peer: Peer;
  close(): Promise<void>;
  /**
   * Release this connection's hold on sessions. Idle sessions with no holders
   * are disposed; busy sessions stay live for reconnect. `shutdown` force-
   * disposes even busy sessions.
   */
  dispose(): Promise<void>;
}

/**
 * Convenience: build a peer over `process.stdin/stdout` and wire up handlers.
 */
export async function startServer(opts: ServerOptions = {}): Promise<ServerHandle> {
  // Once per calendar day: refresh the per-model reasoning + cost catalogs from
  // GitHub before serving, so the first model picker already shows current
  // tiers/prices. A failed fetch keeps the cached (or bundled) data.
  await syncModelReasoningCatalog().catch(() => undefined);
  await syncModelCostCatalog().catch(() => undefined);
  await reapOrphanedBashProcesses().catch(() => {});
  const transport = new StdioTransport();
  const peer = new Peer({ transport, debug: false });
  const handle = registerServer(peer, opts);
  // Swallow loop completion — peer lives until stdin closes.
  void handle.peer.loopDone.catch(() => {});
  return handle;
}
