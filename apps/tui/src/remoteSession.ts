// RemoteSession: a drop-in stand-in for a core `Session` that talks to a
// running `codepilot serve` over WebSocket instead of running the agent loop
// in-process. This is what lets `codepilot-tui` FOLLOW a session that the web
// (or another client) is driving — events stream in live, and prompts/cancels
// from the terminal drive the same shared session on the server.
//
// It implements only the surface the TUI actually uses (subscribe, getEvents,
// prompt, cancel, setModel, setAgentMode, getAgentMode, getModel, getUsage,
// dispose, id). Permission/question reverse-requests from the server are
// routed into the same bridges the in-process session would use, so the UI is
// identical whether local or remote.

import type {
  AgentMode,
  Event,
  PermissionMode,
  PermissionPresetName,
  PermissionResolution,
  QuestionAnswers,
  ReasoningEffort,
  ToolInvocationLedgerEntry,
  BackgroundSubagentJob,
  SessionUsageSummary,
  CacheWasteReport,
  BudgetReport,
  StatusLineConfig,
  SessionCompactionDomain,
  SessionContextReport,
  SessionModelDomain,
  SessionModesDomain,
} from "@codepilot/core";
import { summarizeSessionUsage, type SessionPublic } from "@codepilot/core";
import { createRemoteCompactionDomain } from "./remoteSessionCompaction.js";
import { createRemoteModelDomain, createRemoteModesDomain, type RemoteGenerationMirror } from "./remoteSessionModels.js";
import {
  Peer,
  PROTOCOL_VERSION,
  RpcError,
  featureSupported,
  missingFeatures as missingFeaturesOf,
  type FeatureKey,
} from "@codepilot/protocol/rpc";
import { buildRemoteDomainFaces } from "./remoteSessionFaces.js";
import { WebSocketTransport } from "@codepilot/protocol/ws";
import { WireClient } from "@codepilot/protocol/wire-client";
import type { SandboxStatusWire, SessionGetEnvironmentResult } from "@codepilot/protocol";
import type { PermissionProfile } from "@codepilot/core";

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
  onPermissionRequest: (req: {
    requestId: string;
    toolName: string;
    input: unknown;
    reason: string;
  }) => Promise<PermissionResolution>;
  onAskUser: (req: {
    requestId: string;
    questions: { id: string; header?: string; question: string; options?: { label: string; description?: string }[]; multiSelect?: boolean }[];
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
}

type Listener = (e: Event) => void;

/** How many back-to-back reconnect attempts to make before the auto-retry loop
 * gives up and goes quiet. At the 5s backoff cap this is ~1 minute of trying;
 * past that the server is almost certainly down for good (e.g. it was stopped
 * or restarted), so looping forever only spams the transcript. The session can
 * still self-heal: the next user-driven RPC calls `reconnect()` again. */
const RECONNECT_MAX_ATTEMPTS = 12;

function wsUrl(url: string, token?: string): string {
  let u = url.trim();
  if (!/^wss?:\/\//.test(u)) u = `ws://${u}`;
  if (token && !/[?&]token=/.test(u)) u += (u.includes("?") ? "&" : "?") + `token=${encodeURIComponent(token)}`;
  return u;
}

function normalizeEndpoint(url: string): string {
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
function isDisconnectError(err: unknown): boolean {
  return (
    err instanceof Error &&
    /transport closed|peer disconnected|peer closed|transport read failed|websocket is not open/i.test(err.message)
  );
}

export class RemoteSession implements SessionPublic {
  id: string;
  private peer: Peer;
  private socket: { close(): void };
 /** Typed wire facade over whatever peer is current — reconnects swap
  * `this.peer`, so the adapter resolves it per call rather than capturing it.
  * Direct variant: no retry (fire-and-forget and non-idempotent mutations —
  * a retried prompt/send could double-execute if the first attempt reached
  * the server before the socket dropped). */
  private readonly wire = new WireClient({
    request: <TParams, TResult>(method: string, params: TParams): Promise<TResult> =>
      this.peer.request<TParams, TResult>(method, params),
  });
 /** Retry-once variant for read-only/self-healing calls, same semantics as
  * the `rpc` helper it delegates to. */
  private readonly wireRetry = new WireClient({
    request: <TParams, TResult>(method: string, params: TParams): Promise<TResult> =>
      this.rpc<TResult>(method, params),
  });
 /** Capabilities of the server we are currently connected to, captured from
  * the initialize handshake. undefined only before the first connect. */
  private initResult: { capabilities?: { features?: Record<string, boolean> } } | undefined;

  /** True when the connected server advertises the feature. Absent key, absent
   * map, or a pre-features server all mean unsupported — the safe direction
   * for a new client talking to an old server. */
  hasFeature(feature: FeatureKey): boolean {
    return featureSupported(this.initResult, feature);
  }

  /** The subset of `required` the connected server does not support. */
  missingFeatures(required: readonly FeatureKey[]): FeatureKey[] {
    return missingFeaturesOf(this.initResult, required);
  }

 /** Features the TUI exercises when present. Absence degrades gracefully
  * (such events simply never arrive), so this is a NOTICE set, not a hard
  * requirement — the point is the user learns why a feature never shows up. */
  private static readonly TUI_FEATURES: readonly FeatureKey[] = [
    "task",
    "team",
    "backgroundSubagents",
    "mcp",
    "hooks",
  ];

 /** Fingerprint of the last surfaced missing-feature set, so the notice fires
  * once per CHANGE — not on every reconnect, and re-armed if a replaced
  * daemon downgrades again. */
  private capabilityFingerprint: string | null = null;

 /** Inject a durable system_notice into the mirror when the connected server
  * lacks features the TUI exercises. Mirror-injected (not listener-transient)
  * so it survives reconnects exactly as long as the connection state it
  * describes; fingerprint-deduped so a flapping connection does not spam. */
  private maybeEmitCapabilityNotice(): void {
    const missing = this.missingFeatures(RemoteSession.TUI_FEATURES);
    const fp = missing.join(",");
    if (fp === this.capabilityFingerprint) return;
    this.capabilityFingerprint = fp;
    if (missing.length === 0) return;
    this.ingest({
      type: "system_notice",
      id: `caps_${Date.now()}`,
      kind: "capability_mismatch",
      text:
        `Connected server does not advertise: ${missing.join(", ")} — ` +
        "those features are unavailable on this connection (the server may be an older build).",
    } as unknown as Event);
  }

  readonly compaction: SessionCompactionDomain = createRemoteCompactionDomain({
    sessionId: () => this.id,
    wire: this.wire,
    hasFeature: (feature) => this.hasFeature(feature),
    fallbackReport: () => this.localContextReport(),
  });

 /** Server-owned generation settings mirror, shared with the model/modes
  * domain faces and updated from config snapshots, endpoint reads, events. */
  private readonly generation: RemoteGenerationMirror = {
    model: "",
    providerId: undefined,
    reasoningEffort: undefined,
    mode: "agent",
  };

  readonly models: SessionModelDomain = createRemoteModelDomain({
    sessionId: () => this.id,
    wire: this.wire,
    mirror: this.generation,
  });

  readonly modes: SessionModesDomain = createRemoteModesDomain({
    sessionId: () => this.id,
    wire: this.wire,
    mirror: this.generation,
  });

  private readonly domainFaces = buildRemoteDomainFaces(this, this.wire, this.wireRetry);
  readonly meta = this.domainFaces.meta;
  readonly history = this.domainFaces.history;
  readonly followups = this.domainFaces.followups;
  readonly subagents = this.domainFaces.subagents;
  readonly introspection = this.domainFaces.introspection;
  readonly lifecycle = this.domainFaces.lifecycle;
  readonly turns = this.domainFaces.turns;
  readonly permissions = this.domainFaces.permissions;
  readonly sandbox = this.domainFaces.sandbox;

  private readonly listeners = new Set<Listener>();
  private events: Event[] = [];
   private disposed = false;
  cwd = "";
  private _busy = false;
 /** Config snapshot fetched from the server (providers / statusLine), used
 * by read-only UI like the model picker and status bar. */
  private configSnapshot: Record<string, unknown> = {};
  private sandboxStatus: SandboxStatusWire | null = null;
  private permissionProfile: PermissionProfile | null = null;
  private environment: SessionGetEnvironmentResult | null = null;
  private opts!: RemoteSessionOptions;
 /** In-flight reconnect, so overlapping failures await one attempt. */
  private reconnecting: Promise<void> | null = null;
 /** Last connection state surfaced to the UI, so a banner is pushed only on an
  * actual transition — not re-emitted on every failed reconnect attempt. */
  private lastConnectionState: "connected" | "reconnecting" | "lost" | "gave-up" | null = null;

 /** Emit a connection-state change to both the optional hook and the UI
  * stream (as a transient recoverable banner the transcript already renders).
  * The banner is pushed only when the state actually changes, so a long
  * reconnect does not spam one "Still trying…" box per retry. */
  private emitConnection(state: "connected" | "reconnecting" | "lost" | "gave-up"): void {
    this.opts.onConnectionChange?.(state === "gave-up" ? "lost" : state);
    if (state === this.lastConnectionState) return;
    this.lastConnectionState = state;
    const text =
      state === "reconnecting"
        ? "Connection to the shared server dropped — reconnecting…"
        : state === "lost"
          ? "Still trying to reach the shared server…"
          : state === "gave-up"
            ? "Could not reach the shared server — gave up auto-reconnecting. It may have stopped; send a message to retry, or restart it."
            : "Reconnected to the shared server.";
    // `recoverable: true` renders as a transient banner, cleared on the next turn.
    for (const l of this.listeners) {
      try {
        l({ type: "error", message: text, recoverable: true } as unknown as Event);
      } catch {
        /* listener errors are not fatal */
      }
    }
  }

  private constructor(id: string, peer: Peer, socket: { close(): void }, mode: AgentMode) {
    this.id = id;
    this.peer = peer;
    this.socket = socket;
    this.generation.mode = mode;
  }

 /** Connect to a serve, attach to a session, and return a ready RemoteSession. */
  static async connect(opts: RemoteSessionOptions): Promise<RemoteSession> {
    const self = new RemoteSession("", null as unknown as Peer, { close() {} }, opts.agentMode ?? "agent");
    self.cwd = opts.cwd;
    self.opts = opts;
    const peer = await self.openPeer();

 // Resolve the target session. Priority:
 // 1. explicit sessionId → resume & FOLLOW it (true two-end sync).
 // 2. --attach (attachNewest) → follow the server's newest session.
 // 3. default → start a FRESH session, so the terminal runs independently
 // and never hijacks whatever another client is already viewing.
    let sessionId = opts.sessionId;
    if (!sessionId && opts.attachNewest) {
      const { sessions } = await new WireClient(peer).sessionList({});
      sessionId = [...(sessions ?? [])].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))[0]?.id;
    }
    self.id = sessionId ?? "";

 // Fetch a config snapshot (providers / model / statusLine) for read-only UI.
    await self.fetchConfigSnapshot();

    if (sessionId) {
      const res = await self.resumeWithRedirect(peer, sessionId);
      self.events = res.events ?? [];
      // Seed derived state from history; older pages arrive via session/history.
      for (const e of self.events) self.deriveState(e);
      if (res.historyTruncated && res.historyBefore !== undefined) {
        void self.backfillHistory(res.historyBefore);
      }
    } else {
      const res = await new WireClient(peer).sessionNew({ cwd: opts.cwd });
      self.id = res.sessionId;
    }
 // Seed the model/provider from the session's RESOLVED endpoint (what the
 // request path actually uses), not just the flat config — otherwise a fresh
 // session or an aliased model shows "no model yet" in the status bar until
 // the first turn streams a `model` event.
    await self.fetchEndpoint();
    try {
      const res = await self.wireRetry.sessionSandboxStatus({ sessionId: self.id });
      self.sandboxStatus = res.sandbox;
    } catch {
      self.sandboxStatus = null;
    }
    try {
      const res = await self.wireRetry.sessionPermissionsProfile({ sessionId: self.id });
      self.permissionProfile = res.profile;
    } catch {
      self.permissionProfile = null;
    }
    try {
      self.environment = await self.wireRetry.sessionEnvironment({ sessionId: self.id });
    } catch {
      self.environment = null;
    }
    self.opts.onConnectionChange?.("connected");
 // First-connect capability notice — after the events mirror is final so the
    // notice lands in the transcript the UI actually renders.
    self.maybeEmitCapabilityNotice();
    return self;
  }

  /**
   * Resume a session; on SESSION_LOCKED (−32002) with an owner url, switch to
   * that daemon once. Falls back to readOnly when no redirect target exists.
   */
  private async resumeWithRedirect(
    peer: Peer,
    sessionId: string,
    redirected = false,
  ): Promise<{
    sessionId: string;
    events: Event[];
    historyTruncated?: boolean;
    historyBefore?: number;
    readOnly?: boolean;
  }> {
    try {
      return await new WireClient(peer).sessionResume({ sessionId });
    } catch (err) {
      if (!(err instanceof RpcError) || err.code !== -32002) throw err;
      const owner = (err.data as { owner?: { pid: number; url?: string; token?: string } } | undefined)
        ?.owner;
      if (!redirected && owner?.url) {
        const same =
          normalizeEndpoint(this.opts.url) === normalizeEndpoint(owner.url) &&
          (this.opts.token || "") === (owner.token || "");
        if (!same) {
          this.opts.url = owner.url;
          this.opts.token = owner.token;
          try {
            this.socket.close();
          } catch {
            /* best-effort */
          }
          const nextPeer = await this.openPeer();
          return this.resumeWithRedirect(nextPeer, sessionId, true);
        }
      }
      // No usable redirect — open a disk snapshot.
      return new WireClient(peer).sessionResume({ sessionId, readOnly: true });
    }
  }

  /** Pull older history pages and prepend into the local event mirror. */
  private async backfillHistory(before: number): Promise<void> {
    let cursor: number | undefined = before;
    for (let page = 0; page < 20 && cursor !== undefined && !this.disposed; page++) {
      try {
        const chunk = await this.wire.sessionHistory({ sessionId: this.id, before: cursor });
        const older = chunk.events ?? [];
        this.events = [...older, ...this.events];
        for (const e of older) this.deriveState(e);
        cursor = chunk.historyTruncated ? chunk.historyBefore : undefined;
      } catch {
        return;
      }
    }
  }

 /**
  * Open a fresh WebSocket + Peer, wire the reverse-request and notification
  * handlers, and run `initialize`. Used by both the first connect and every
  * auto-reconnect. Installs a close handler that triggers reconnection unless
  * the session has been disposed.
  */
  private async openPeer(): Promise<Peer> {
    const opts = this.opts;
    const { WebSocket } = await import("ws");
    const socket = new WebSocket(wsUrl(opts.url, opts.token));
    await new Promise<void>((resolve, reject) => {
      socket.once("open", () => resolve());
      socket.once("error", (e: Error) => reject(e));
    });
    const transport = new WebSocketTransport(socket);
    const peer = new Peer({ transport });

 // Reverse requests from the server → the TUI's bridges.
    peer.onRequest("permission/request", async (p: unknown) => {
      const req = p as {
        requestId: string;
        toolName: string;
        input: unknown;
        reason: string;
        preview?: string;
      };
      const resolution = await opts.onPermissionRequest(req);
      // Flatten a decline-with-feedback / abort object onto the wire shape the
      // server's `permission/respond` understands ({ decision, feedback }).
      if (typeof resolution === "string") return { decision: resolution };
      if (resolution.decision === "abort") return { decision: "abort" };
      return { decision: resolution.decision, feedback: resolution.feedback };
    });
    peer.onRequest("question/request", async (p: unknown) => {
      const req = p as RemoteSessionOptions["onAskUser"] extends (r: infer R) => unknown ? R : never;
      const answers = await opts.onAskUser(req as never);
      return { answers };
    });
    for (const kind of ["permission", "question"] as const) {
      peer.onNotification(`${kind}/resolved`, (p: unknown) => {
        const { sessionId: sid, requestId } = p as { sessionId: string; requestId: string };
        if (sid === this.id) opts.onPromptResolved?.(kind, requestId);
      });
    }
 // Stream events into the local mirror + listeners.
    peer.onNotification("event", (p: unknown) => {
      const { sessionId: sid, event } = p as { sessionId: string; event: Event };
      if (sid !== this.id) return;
      this.ingest(event);
    });

    const initResult = await new WireClient(peer).initialize({
      protocolVersion: PROTOCOL_VERSION,
      cwd: opts.cwd,
      permissionMode: "ask",
      clientInfo: { name: "codepilot-tui", version: "0" },
      clientCapabilities: { interactivePrompts: true },
    });
    // Re-captured on every (re)connect: auto-reconnect can land on a DIFFERENT
    // server build (rediscover() respawns or follows a new daemon), so feature
    // support is per-connection state, not a process lifetime constant.
    this.initResult = initResult;

 // A close on a live session (server reaped an idle socket, restart, blip)
 // kicks off auto-reconnect. An intentional dispose skips this.
    socket.on("close", () => {
      if (this.disposed) return;
      void this.reconnect();
    });

    this.peer = peer;
    this.socket = socket as unknown as { close(): void };
    return peer;
  }

 /** Best-effort config snapshot for read-only UI (model / providers). */
  private async fetchConfigSnapshot(): Promise<void> {
    try {
      const cfg = await this.wire.configGet({ cwd: this.opts.cwd });
      this.configSnapshot = {
        provider: cfg.active?.provider,
        model: cfg.active?.model,
        providers: cfg.providers ?? {},
        // Carry the first-run marker so the TUI's setup guide doesn't re-open
        // every launch when following a shared server.
        onboardedAt: cfg.active?.onboardedAt,
      };
      if (cfg.active?.model) this.generation.model = cfg.active.model;
      if (cfg.active?.providerId) this.generation.providerId = cfg.active.providerId;
    } catch {
 /* best-effort; UI degrades gracefully */
    }
  }

 /** Seed model/provider from the session's RESOLVED endpoint (the authoritative
  * value the request path uses), not the flat config. Keeps the status bar from
  * showing "no model yet" for a fresh or aliased-model session. Requires
  * `this.id`; best-effort so a missing RPC never blocks connect. */
  private async fetchEndpoint(): Promise<void> {
    if (!this.id) return;
    try {
      const ep = await this.wire.sessionModelsGetEndpoint({ sessionId: this.id });
      if (ep.model) this.generation.model = ep.model;
      if (ep.providerId) this.generation.providerId = ep.providerId;
      this.generation.reasoningEffort = ep.reasoningEffort;
    } catch {
 /* best-effort; the flat-config snapshot already seeded a fallback */
    }
  }

 /**
  * Re-establish the socket to the same daemon and re-attach to the same
  * session, with capped exponential backoff. Concurrent callers share one
  * attempt. Resolves once reconnected, or after `RECONNECT_MAX_ATTEMPTS`
  * consecutive failures (gives up quietly so it does not spam the transcript
  * forever when the server is gone — a later user-driven RPC retries).
  */
  private reconnect(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (this.reconnecting) return this.reconnecting;
    this.emitConnection("reconnecting");
    this.reconnecting = (async () => {
      const maxAttempts = this.opts.reconnectMaxAttempts ?? RECONNECT_MAX_ATTEMPTS;
      let delay = this.opts.reconnectBackoffMs ?? 300;
      for (let attempt = 0; !this.disposed; attempt++) {
        try {
          await this.openPeer();
          if (this.id) {
            const res = await this.resumeWithRedirect(this.peer, this.id);
            // Replay any events the UI missed while the socket was down.
            const known = this.events.length;
            const fresh = res.events ?? [];
            for (let i = known; i < fresh.length; i++) this.ingest(fresh[i]!);
          }
          await this.fetchConfigSnapshot();
          await this.fetchEndpoint();
          this.maybeEmitCapabilityNotice();
          this.emitConnection("connected");
          return;
        } catch {
          // Desktop may have replaced/quit the daemon (new token or dead
          // pid). Re-read serve.json / respawn before the next attempt so we
          // don't hammer a stale credential until give-up.
          if (this.opts.rediscover) {
            try {
              const next = await this.opts.rediscover();
              if (next?.url) {
                this.opts.url = next.url;
                this.opts.token = next.token;
              }
            } catch {
              /* keep trying the previous endpoint */
            }
          }
          if (attempt + 1 >= maxAttempts) {
            this.emitConnection("gave-up");
            return;
          }
          this.emitConnection("lost");
          await new Promise((r) => setTimeout(r, delay));
          delay = Math.min(delay * 2, 5_000);
        }
      }
    })();
    const attempt = this.reconnecting;
    void attempt.finally(() => {
      if (this.reconnecting === attempt) this.reconnecting = null;
    });
    return attempt;
  }

 /**
  * Run an RPC, transparently waiting for an in-flight reconnect and retrying
  * once if the socket dropped — so read-only calls like the /resume picker
  * self-heal instead of surfacing "websocket transport closed".
  */
  private async rpc<R>(method: string, params: unknown): Promise<R> {
    try {
      return await this.peer.request<unknown, R>(method, params);
    } catch (err) {
      if (this.disposed || !isDisconnectError(err)) throw err;
      await this.reconnect();
      return await this.peer.request<unknown, R>(method, params);
    }
  }

  private deriveState(e: Event): void {
    if (e.type === "mode") this.generation.mode = e.mode;
    else if (e.type === "model") { this.generation.model = e.model; this.generation.providerId = e.providerId; }
    else if (e.type === "status") {
      this._busy = e.status === "running" || e.status === "waiting_permission" || e.status === "compacting";
    }
  }

  private ingest(e: Event): void {
    this.events.push(e);
    this.deriveState(e);
    for (const l of this.listeners) {
      try { l(e); } catch { /* listener errors are not fatal */ }
    }
  }

 // ---- Session-compatible surface the TUI uses --------------------------

  subscribe(listener: Listener): () => void {
    for (const e of this.events) {
      try { listener(e); } catch { /* ignore */ }
    }
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  getEvents(): Event[] {
    return this.events.slice();
  }

 /** Every session the server knows, for the /resume picker. */
 /** Rename any session the server hosts (the transcript lives server-side,
 * so the rename must round-trip). */
 async renameSession(sessionId: string, name: string): Promise<void> {
    await this.wire.sessionRename({ sessionId, name });
  }

 /** Delete a non-live server session: transcript, sidecars, and lock. */
 async deleteSession(sessionId: string): Promise<void> {
    await this.wire.sessionDelete({ sessionId });
  }

 /** Live MCP runtime status for this session, resolved server-side. */
 async mcpRuntime(): Promise<{
    summary: import("@codepilot/core").McpSummary;
    disabled: string[];
    configured: string[];
    exposure: Record<string, string>;
  }> {
    return await this.wire.mcpRuntime({ sessionId: this.id });
  }

 /** Restart one MCP server in the live session. */
 async mcpReconnect(name: string): Promise<void> {
    await this.wire.mcpReconnect({ sessionId: this.id, name });
  }

 /** Enable/disable one MCP server: persists server-side and reconciles the
 * live manager without a session restart. */
 async mcpToggleLive(name: string, enabled: boolean): Promise<void> {
    await this.wire.mcpToggleLive({ sessionId: this.id, name, enabled });
  }

 /** Set one MCP server's tool exposure: persists server-side and reconciles
 * the live manager — tools re-register under the new reachability. */
  async mcpExposureLive(name: string, exposure: string | undefined): Promise<void> {
    await this.wire.mcpExposureLive({ sessionId: this.id, name, exposure });
  }

  /** Write one tool's exposure override and reconcile the live server. */
  async mcpToolExposureLive(name: string, tool: string, exposure: string | undefined): Promise<void> {
    await this.wire.mcpToolExposureLive({ sessionId: this.id, name, tool, exposure });
  }

  /** Delete the server's stored OAuth credentials on the remote host. */
  async mcpSignoutLive(name: string): Promise<{ removed: boolean }> {
    return await this.wire.mcpSignoutLive({ sessionId: this.id, name });
  }

  /** Subscription provider sign-in (device flow) on the daemon: start returns
   * the user code immediately, the poll finishes in the background. */
  async copilotAuthStart(): Promise<{ state: string; userCode?: string; verificationUri?: string; error?: string }> {
    return await this.wire.providerCopilotAuthStart({});
  }

  async copilotAuthStatus(): Promise<{ state: string; userCode?: string; verificationUri?: string; error?: string }> {
    return await this.wire.providerCopilotAuthStatus({});
  }

  async copilotAuthCancel(): Promise<unknown> {
    return await this.wire.providerCopilotAuthCancel({});
  }

  /** Remove a subscription provider credential on the daemon host. */
  async providerLogout(providerId: string): Promise<{ removed: boolean }> {
    return await this.wire.providerLogout({ providerId });
  }

  /** Generic device-flow sign-in on the daemon host (kimi/xai): start returns
   * the user code immediately, the poll finishes in the background. */
  async deviceAuthStart(providerId: string): Promise<{ state: string; userCode?: string; verificationUri?: string; error?: string }> {
    return await this.wire.providerDeviceAuthStart({ providerId });
  }

  async deviceAuthStatus(providerId: string): Promise<{ state: string; userCode?: string; verificationUri?: string; error?: string }> {
    return await this.wire.providerDeviceAuthStatus({ providerId });
  }

  /** User-message fork points for the /fork picker (summaries only). */
  async forkPoints(): Promise<{ points: Array<{ index: number; text: string }> }> {
    return await this.wire.sessionHistoryForkPoints({ sessionId: this.id });
  }

  /** Fork this session into a new one at the given exclusive event index. */
  async fork(atEventIndex?: number): Promise<{ sessionId: string }> {
    return await this.wire.sessionHistoryFork({ sessionId: this.id, atEventIndex });
  }

 /** Pin/unpin a server session within its workspace. */
 async setSessionPinned(sessionId: string, pinned: boolean): Promise<void> {
    await this.wire.sessionPin({ sessionId, pinned });
  }

 /** Archive/unarchive a server session. */
 async setSessionArchived(sessionId: string, archived: boolean): Promise<void> {
    await this.wire.sessionArchive({ sessionId, archived });
  }

  async listSessions(): Promise<{ id: string; title: string; updatedAt: number; cwd: string; messageCount: number }[]> {
    const res = await this.wireRetry.sessionList({});
    return (res.sessions ?? []).map((s) => ({ ...s, messageCount: s.messageCount ?? 0 }));
  }

 /** Follow another server session over a fresh connection (the caller
 * disposes this one). */
  reopen(sessionId: string): Promise<RemoteSession> {
    return RemoteSession.connect({ ...this.opts, sessionId, attachNewest: false, agentMode: this.generation.mode });
  }

 /** Start a user shell command on the remote session. Resolves when the
  * server has accepted it — the finished `user_bash` event arrives through
  * the event subscription like every other event. */
  /** Branch-tree node summaries for the in-session navigator, summarized
   * server-side so the wire stays lean. */
  async getBranchNodes(): Promise<{ nodes: unknown[]; leafId?: string }> {
    return await this.wireRetry.sessionBranchNodes({ sessionId: this.id });
  }

  /** Move the conversation leaf to an earlier node. The transcript reload
   * arrives through the normal event subscription afterwards. */
  /** Kill running user shell commands on the remote session. */
  async abortUserBash(): Promise<{ killed: number }> {
    return await this.wireRetry.sessionAbortUserBash({ sessionId: this.id });
  }

  /** Reload file-backed resources (skills, agents, MCP servers) on the remote
   * session. */
  async reload(): Promise<unknown> {
    return await this.wireRetry.sessionLifecycleReload({ sessionId: this.id });
  }

  async branchFrom(nodeId: string): Promise<unknown> {
    return await this.wireRetry.sessionBranchFrom({ sessionId: this.id, nodeId });
  }

  async setLabel(nodeId: string, label?: string): Promise<unknown> {
    return await this.wireRetry.sessionSetLabel({ sessionId: this.id, nodeId, label });
  }

  async branchNodes(): Promise<{
    nodes: Array<{ id: string; parentId?: string; index: number; category: string; text: string; userLabel?: string }>;
    leafId?: string;
  }> {
    return await this.wireRetry.sessionBranchNodes({ sessionId: this.id });
  }

  async getProjectTrust(): Promise<{ trusted: boolean; undecided: boolean; resourcesPresent: boolean }> {
    return await this.wireRetry.sessionProjectTrust({ sessionId: this.id });
  }

  async setProjectTrust(trusted: boolean): Promise<unknown> {
    return await this.wireRetry.sessionSetProjectTrust({ sessionId: this.id, trusted });
  }

  async runUserBash(
    command: string,
    opts?: { excludeFromContext?: boolean },
  ): Promise<unknown> {
    return await this.wireRetry.sessionUserBash({
      sessionId: this.id,
      command,
      excludeFromContext: opts?.excludeFromContext === true,
    });
  }

  async runBrowserDirect(line: string): Promise<unknown> {
    return await this.wireRetry.sessionBrowserDirect({ sessionId: this.id, line });
  }

  async prompt(
    text: string,
    images?: unknown,
    files?: unknown,
    opts?: { delivery?: "auto" | "queue" | "steer"; displayAs?: string },
  ): Promise<"started" | "queued" | "steered" | "rejected"> {
    const res = await this.wireRetry.promptSend(
      { sessionId: this.id, text, images, files, delivery: opts?.delivery ?? "auto", ...(opts?.displayAs ? { displayAs: opts.displayAs } : {}) } as never,
    );
    return res?.delivery ?? "started";
  }

  steer(text: string): void {
    void this.wire
      .promptSend({ sessionId: this.id, text, delivery: "steer" })
      .catch(() => {});
  }

  /**
   * Resume the last turn from the breakpoint (no new user message). The server
   * decides whether there is anything to resume and returns `noop` if not, so
   * the TUI can fall back to re-sending the last prompt.
   */
  async resumeLastTurn(): Promise<"started" | "queued" | "noop"> {
    const res = await this.wireRetry.promptResume({ sessionId: this.id });
    return res?.delivery ?? "noop";
  }

  isBusy(): boolean {
    return this._busy;
  }

  cancel(): void {
    void this.wire.promptCancel({ sessionId: this.id }).catch(() => {});
  }

  /** Working-tree git status for the session workspace. */
  async gitStatus(cwd?: string): Promise<{ branch: string; files: { path: string; status: string }[] }> {
    return this.wireRetry.workspaceGitStatus(cwd === undefined ? {} : { cwd });
  }

  /** Unified diff of the working tree (or one path) in the session workspace. */
  async gitDiff(cwd?: string, path?: string, staged?: boolean): Promise<{ diff: string; truncated?: boolean }> {
    const params: Record<string, string | boolean> = {};
    if (cwd !== undefined) params.cwd = cwd;
    if (path !== undefined) params.path = path;
    if (staged === true) params.staged = true;
    return this.wireRetry.workspaceGitDiff(params);
  }

  /** One-shot model explanation of a pending permission request. */
  async explainPermission(toolName: string, input: unknown, reason?: string): Promise<string> {
    const res = await this.wireRetry.permissionExplain({
      sessionId: this.id,
      toolName,
      input,
      ...(reason !== undefined ? { reason } : {}),
    });
    return res.explanation;
  }

  /** Drop a queued follow-up from the server-side queue. */
  async removeFollowUp(id: string): Promise<void> {
    await this.wire.promptFollowupRemove({ sessionId: this.id, id });
  }

  /** Edit the text of a queued follow-up in place. */
  async updateFollowUp(id: string, text: string): Promise<void> {
    await this.wire.promptFollowupUpdate({ sessionId: this.id, id, text });
  }

  /** Promote a queued follow-up: inject into the running turn (steer) or start
   * it immediately when idle. */
  async sendFollowUpNow(id: string): Promise<"steered" | "started" | "queued" | "rejected" | "missing"> {
    const res = await this.wire.promptFollowupSendNow({ sessionId: this.id, id });
    return res?.delivery ?? "missing";
  }


  /** Canonical invocation ledger for the followed session. The server answers
   * from the live session when attached, or rebuilds cold sessions from JSONL. */
  async getToolInvocationLedger(): Promise<ToolInvocationLedgerEntry[]> {
    const res = await this.wireRetry.sessionIntrospectionInvocationLedger({ sessionId: this.id });
    return res.entries ?? [];
  }

  async listBackgroundSubagents(): Promise<BackgroundSubagentJob[]> {
    const res = await this.wireRetry.sessionSubagentsList({ sessionId: this.id });
    return res.jobs ?? [];
  }

  async waitBackgroundSubagent(subagentSessionId: string): Promise<BackgroundSubagentJob | null> {
    const res = await this.wireRetry.sessionSubagentsWait({ sessionId: this.id, subagentSessionId });
    return res.job ?? null;
  }

  async interruptBackgroundSubagent(subagentSessionId: string): Promise<{ interrupted: boolean; job: BackgroundSubagentJob | null }> {
    return this.wireRetry.sessionSubagentsInterrupt({ sessionId: this.id, subagentSessionId });
  }

  getUsage(): SessionUsageSummary {
    return summarizeSessionUsage(this.events, this.generation.model);
  }

  /** Server-authoritative usage projection, including unreplayed branch spend. */
  async fetchUsage(): Promise<SessionUsageSummary> {
    return this.wireRetry.sessionIntrospectionUsage({ sessionId: this.id });
  }

  /** Cache-waste attribution is computed server-side where the per-turn usage
   * record lives; the wire client keeps the shape typed end-to-end. */
  async getBudgetReport(): Promise<BudgetReport> {
    return this.wireRetry.sessionIntrospectionBudgetReport({ sessionId: this.id }) as Promise<BudgetReport>;
  }

  async getCacheWaste(): Promise<CacheWasteReport> {
    return this.wireRetry.sessionIntrospectionCacheWaste({ sessionId: this.id }) as Promise<CacheWasteReport>;
  }

 // ---- Read-only / local-concept methods used by the TUI chrome ----------
 // On a remote session these are either served from the config snapshot or
 // are local-only concepts that don't apply — we return safe values so the
 // UI renders and degrades gracefully rather than crashing.

  getStatusLineConfig(): StatusLineConfig | undefined {
    return (this.configSnapshot as { statusLine?: StatusLineConfig }).statusLine;
  }

  getConfig(): Record<string, unknown> {
    return { ...this.configSnapshot, model: this.generation.model };
  }

  getCwd(): string {
    return this.cwd;
  }

  /** Last sandbox status fetched from the server, or null when the endpoint is
   * unavailable (older server). */
  getSandboxStatus(): SandboxStatusWire | null {
    return this.sandboxStatus;
  }

  /** Last permission profile fetched from the server, or null when unavailable. */
  getPermissionProfileSnapshot(): PermissionProfile | null {
    return this.permissionProfile;
  }

  /** Last server-computed environment composite, or null before the first
   * fetch settles (older servers never resolve it — callers render nothing). */
  getEnvironmentSnapshot(): SessionGetEnvironmentResult | null {
    return this.environment;
  }

  /** Apply a permission preset on the server and cache its returned sandbox
   * posture so follow-up notices describe the live enforcement. */
  async setPreset(name: PermissionPresetName): Promise<{
    preset: PermissionPresetName;
    permissionMode: PermissionMode;
    sandbox: SandboxStatusWire;
  }> {
    const res = await this.wireRetry.sessionPermissionsSetPreset({ sessionId: this.id, preset: name });
    this.sandboxStatus = res.sandbox;
    try {
      this.permissionProfile = (await this.wireRetry.sessionPermissionsProfile({ sessionId: this.id })).profile;
    } catch {
      this.permissionProfile = null;
    }
    try {
      this.environment = await this.wireRetry.sessionEnvironment({ sessionId: this.id });
    } catch {
      this.environment = null;
    }
    return res;
  }

  setTurnOverrides(_opts: { model?: string; allowedTools?: string[] } = {}): void {
 // Turn-scoped overrides are a server-side concept; not supported from a
 // remote client. No-op (the prompt still runs on the server as-is).
    void _opts;
  }

  filterToolRegistry(_allowedTools: string[]): void {
    void _allowedTools; // server owns the tool registry
  }

  getMcpManager(): null {
    return null; // MCP runs on the server; not introspectable from here
  }

  getHookEngine(): null {
    return null; // hooks run on the server
  }

  private localContextReport(): SessionContextReport {
 // Minimal report from what we can see client-side (usage totals). Detailed
 // per-event breakdown lives on the server; we keep the shape so the
 // /context command renders without a special case.
    const usage = this.getUsage();
    const total = usage.input + usage.output;
    return {
      totalTokens: total,
      sentTokens: total,
      providerInputTokens: usage.input,
      window: 0,
      triggerThreshold: 0,
      triggerFraction: 0.92,
      usagePercent: 0,
      autoCompactEnabled: true,
      byEventType: [],
      byCategory: [],
      topFileReads: [],
      duplicateReads: [],
    };
  }

  /** Exact prompt token count via the server's provider count-tokens API,
   * returned when `context.preciseCount: "on-demand"` and the provider supports
   * it. `null` otherwise (fail-soft). */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.listeners.clear();
    try { await this.peer.close(); } catch { /* ignore */ }
    try { this.socket.close(); } catch { /* ignore */ }
  }

 /** Test seam: force the current socket closed to exercise auto-reconnect. */
  __dropSocketForTest(): void {
    const s = this.socket as unknown as { terminate?: () => void; close(): void };
    if (typeof s.terminate === "function") s.terminate();
    else s.close();
  }
}
