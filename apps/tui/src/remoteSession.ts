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
  BackgroundSubagentJob,
  BudgetReport,
  CacheWasteReport,
  Event,
  PermissionMode,
  PermissionPresetName,
  PermissionProfile,
  SessionCompactionDomain,
  SessionContextReport,
  SessionModelDomain,
  SessionModesDomain,
  SessionPublic,
  SessionUsageSummary,
  StatusLineConfig,
  ToolInvocationLedgerEntry,
} from "@codepilot/core";
import type { SandboxStatusWire, SessionGetEnvironmentResult } from "@codepilot/protocol";
import { type FeatureKey, featureSupported, missingFeatures as missingFeaturesOf, Peer, PROTOCOL_VERSION, RpcError } from "@codepilot/protocol/rpc";
import { WireClient } from "@codepilot/protocol/wire-client";
import { installClientWireValidation } from "@codepilot/protocol/wire-validation";
import { WebSocketTransport } from "@codepilot/protocol/ws";
import { t } from "./i18n.js";
import { summarizeLocalUsage } from "./localUsage.js";
import { createRemoteCompactionDomain } from "./remoteSessionCompaction.js";
import { buildRemoteDomainFaces } from "./remoteSessionFaces.js";
import { RemoteSessionMethods } from "./remoteSessionMethods.js";
import { createRemoteModelDomain, createRemoteModesDomain, type RemoteGenerationMirror } from "./remoteSessionModels.js";

import { isDisconnectError, normalizeEndpoint, RECONNECT_MAX_ATTEMPTS, type RemoteSessionOptions, wsUrl } from "./remoteSessionOptions.js";

export type { RemoteSessionOptions } from "./remoteSessionOptions.js";

type Listener = (e: Event) => void;

export class RemoteSession extends RemoteSessionMethods implements SessionPublic {
  id: string;
  private peer: Peer;
  private socket: { close(): void };
  /** Typed wire facade over whatever peer is current — reconnects swap
   * `this.peer`, so the adapter resolves it per call rather than capturing it.
   * Direct variant: no retry (fire-and-forget and non-idempotent mutations —
   * a retried prompt/send could double-execute if the first attempt reached
   * the server before the socket dropped). */
  protected readonly wire = new WireClient({
    request: <TParams, TResult>(method: string, params: TParams): Promise<TResult> => this.peer.request<TParams, TResult>(method, params),
  });
  /** Retry-once variant for read-only/self-healing calls, same semantics as
   * the `rpc` helper it delegates to. */
  protected readonly wireRetry = new WireClient({
    request: <TParams, TResult>(method: string, params: TParams): Promise<TResult> => this.rpc<TResult>(method, params),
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
  private static readonly TUI_FEATURES: readonly FeatureKey[] = ["task", "team", "backgroundSubagents", "mcp", "hooks"];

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
    const present = this.events.some((e) => e.type === "system_notice" && (e as { kind?: string }).kind === "capability_mismatch");
    if (fp === this.capabilityFingerprint && (missing.length === 0 || present)) return;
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
  private instanceId = "";
  private lastSeq = 0;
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
        ? t("Connection to the shared server dropped — reconnecting…")
        : state === "lost"
          ? t("Still trying to reach the shared server…")
          : state === "gave-up"
            ? t("Could not reach the shared server — gave up auto-reconnecting. It may have stopped; send a message to retry, or restart it.")
            : t("Reconnected to the shared server.");
    // `recoverable: true` renders as a transient banner, cleared on the next turn.
    for (const l of this.listeners) {
      try {
        l({
          type: "error",
          message: text,
          recoverable: true,
        } as unknown as Event);
      } catch {
        /* listener errors are not fatal */
      }
    }
  }

  private constructor(id: string, peer: Peer, socket: { close(): void }, mode: AgentMode) {
    super();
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
      self.instanceId = res.instanceId ?? "";
      self.lastSeq = res.currentSeq ?? 0;
      // Seed derived state from history; older pages arrive via session/history.
      for (const e of self.events) self.deriveState(e);
      if (res.historyTruncated && res.historyBefore !== undefined) {
        void self.backfillHistory(res.historyBefore);
      }
    } else {
      const res = await new WireClient(peer).sessionNew({
        cwd: opts.cwd,
        ...(opts.agentMode ? { agentMode: opts.agentMode } : {}),
        ...(opts.model ? { model: opts.model } : {}),
      });
      self.id = res.sessionId;
      self.instanceId = res.instanceId ?? "";
      self.lastSeq = res.currentSeq ?? 0;
    }
    // Seed the model/provider from the session's RESOLVED endpoint (what the
    // request path actually uses), not just the flat config — otherwise a fresh
    // session or an aliased model shows "no model yet" in the status bar until
    // the first turn streams a `model` event.
    await self.fetchEndpoint();
    try {
      const res = await self.wireRetry.sessionSandboxStatus({
        sessionId: self.id,
      });
      self.sandboxStatus = res.sandbox;
    } catch {
      self.sandboxStatus = null;
    }
    try {
      const res = await self.wireRetry.sessionPermissionsProfile({
        sessionId: self.id,
      });
      self.permissionProfile = res.profile;
    } catch {
      self.permissionProfile = null;
    }
    try {
      self.environment = await self.wireRetry.sessionEnvironment({
        sessionId: self.id,
      });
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
    instanceId?: string;
    currentSeq?: number;
    historyTruncated?: boolean;
    historyBefore?: number;
    readOnly?: boolean;
  }> {
    try {
      return await new WireClient(peer).sessionResume({ sessionId });
    } catch (err) {
      if (!(err instanceof RpcError) || err.code !== -32002) throw err;
      const owner = (err.data as { owner?: { pid: number; url?: string; token?: string } } | undefined)?.owner;
      if (!redirected && owner?.url) {
        const same = normalizeEndpoint(this.opts.url) === normalizeEndpoint(owner.url) && (this.opts.token || "") === (owner.token || "");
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
        const chunk = await this.wire.sessionHistory({
          sessionId: this.id,
          before: cursor,
        });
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
    let transport: import("@codepilot/protocol/rpc").RpcTransport;
    let socket: { close(): void; on?: (event: string, cb: () => void) => void };
    if (opts.openTransport) {
      const opened = await opts.openTransport();
      transport = opened.transport;
      socket = opened.socket;
    } else {
      const { WebSocket } = await import("ws");
      const target = wsUrl(opts.url, opts.token);
      const originHost = new URL(opts.url.replace(/^ws/, "http"));
      const ws = new WebSocket(target, { origin: `http://${originHost.host}` });
      await new Promise<void>((resolve, reject) => {
        ws.once("open", () => resolve());
        ws.once("error", (e: Error) => reject(e));
      });
      transport = new WebSocketTransport(ws);
      socket = ws as unknown as {
        close(): void;
        on: (event: string, cb: () => void) => void;
      };
    }
    const peer = new Peer({ transport });
    installClientWireValidation(peer);

    // Reverse requests from the server → the TUI's bridges.
    peer.onRequest("permission/request", async (p: unknown) => {
      const req = p as {
        requestId: string;
        toolName: string;
        input: unknown;
        reason: string;
        preview?: string;
        pluginName?: string;
        provenance?: import("@codepilot/core").PolicyProvenance;
        profile?: import("@codepilot/core").PermissionProfile;
        alwaysProposal?: {
          rules: string[];
          exact?: boolean;
          triggers?: string[];
          why?: string;
        };
        networkDomain?: {
          host: string;
          hosts: string[];
          kind: "fetch" | "search" | "bash";
          rule: string;
        };
        sandboxExpand?: { path: string };
        sandboxEscalation?: true;
        sandboxEscalationScope?: import("@codepilot/core").SandboxEscalationScope;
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
        const { sessionId: sid, requestId } = p as {
          sessionId: string;
          requestId: string;
        };
        if (sid === this.id) opts.onPromptResolved?.(kind, requestId);
      });
    }
    // Stream events into the local mirror + listeners.
    peer.onNotification("event", (p: unknown) => {
      const {
        sessionId: sid,
        event,
        seq,
        instanceId,
      } = p as {
        sessionId: string;
        event: Event;
        seq?: number;
        instanceId?: string;
      };
      if (sid !== this.id) return;
      if (typeof seq === "number") this.lastSeq = seq;
      if (typeof instanceId === "string" && instanceId.length > 0) this.instanceId = instanceId;
      this.ingest(event);
    });

    const initResult = await new WireClient(peer).initialize({
      protocolVersion: PROTOCOL_VERSION,
      cwd: opts.cwd,
      permissionMode: opts.permissionMode ?? "ask",
      clientInfo: { name: "codepilot-tui", version: "0" },
      clientCapabilities: { interactivePrompts: true },
    });
    // Re-captured on every (re)connect: auto-reconnect can land on a DIFFERENT
    // server build (rediscover() respawns or follows a new daemon), so feature
    // support is per-connection state, not a process lifetime constant.
    this.initResult = initResult;

    // A close on a live session (server reaped an idle socket, restart, blip)
    // kicks off auto-reconnect. An intentional dispose skips this.
    socket.on?.("close", () => {
      if (this.disposed || this.opts.openTransport) return;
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
        ...(cfg.statusLine !== undefined ? { statusLine: cfg.statusLine } : {}),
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
      const ep = await this.wire.sessionModelsGetEndpoint({
        sessionId: this.id,
      });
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
            const sameInstance = Boolean(this.instanceId) && res.instanceId === this.instanceId;
            if (sameInstance) {
              const since = await new WireClient(this.peer).sessionEventsSince({
                sessionId: this.id,
                sinceSeq: this.lastSeq,
                instanceId: this.instanceId,
              });
              if (!since.reset) {
                for (const row of since.events) this.ingest(row.event);
                this.lastSeq = since.currentSeq;
                this.instanceId = since.instanceId;
              } else {
                this.events = res.events ?? [];
                for (const e of this.events) this.deriveState(e);
                this.instanceId = res.instanceId ?? since.instanceId;
                this.lastSeq = res.currentSeq ?? since.currentSeq;
              }
            } else {
              this.events = res.events ?? [];
              for (const e of this.events) this.deriveState(e);
              this.instanceId = res.instanceId ?? "";
              this.lastSeq = res.currentSeq ?? 0;
            }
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
    else if (e.type === "model") {
      this.generation.model = e.model;
      this.generation.providerId = e.providerId;
    } else if (e.type === "status") {
      this._busy = e.status === "running" || e.status === "waiting_permission" || e.status === "compacting";
    }
  }

  private ingest(e: Event): void {
    this.events.push(e);
    this.deriveState(e);
    for (const l of this.listeners) {
      try {
        l(e);
      } catch {
        /* listener errors are not fatal */
      }
    }
  }

  // ---- Session-compatible surface the TUI uses --------------------------

  subscribe(listener: Listener): () => void {
    for (const e of this.events) {
      try {
        listener(e);
      } catch {
        /* ignore */
      }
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

  async listSessions(): Promise<
    {
      id: string;
      title: string;
      updatedAt: number;
      cwd: string;
      messageCount: number;
    }[]
  > {
    const res = await this.wireRetry.sessionList({});
    return (res.sessions ?? []).map((s) => ({
      ...s,
      messageCount: s.messageCount ?? 0,
    }));
  }

  /** Follow another server session over a fresh connection (the caller
   * disposes this one). */
  reopen(sessionId: string): Promise<RemoteSession> {
    return RemoteSession.connect({
      ...this.opts,
      sessionId,
      attachNewest: false,
      agentMode: this.generation.mode,
    });
  }

  /** Start a user shell command on the remote session. Resolves when the
   * server has accepted it — the finished `user_bash` event arrives through
   * the event subscription like every other event. */
  /** Branch-tree node summaries for the in-session navigator, summarized
   * server-side so the wire stays lean. */

  async prompt(
    text: string,
    images?: unknown,
    files?: unknown,
    opts?: { delivery?: "auto" | "queue" | "steer"; displayAs?: string },
  ): Promise<"started" | "queued" | "steered" | "rejected"> {
    const res = await this.wireRetry.promptSend({
      sessionId: this.id,
      text,
      images,
      files,
      delivery: opts?.delivery ?? "auto",
      ...(opts?.displayAs ? { displayAs: opts.displayAs } : {}),
    } as never);
    return res?.delivery ?? "started";
  }

  steer(text: string, opts?: { interrupt?: boolean }): "steered" | "rejected" | undefined {
    void this.wire.promptSend({ sessionId: this.id, text, delivery: "steer" }).catch(() => {});
    return opts?.interrupt ? "steered" : "steered";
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
    const res = await this.wire.promptFollowupSendNow({
      sessionId: this.id,
      id,
    });
    return res?.delivery ?? "missing";
  }

  /** Canonical invocation ledger for the followed session. The server answers
   * from the live session when attached, or rebuilds cold sessions from JSONL. */
  async getToolInvocationLedger(): Promise<ToolInvocationLedgerEntry[]> {
    const res = await this.wireRetry.sessionIntrospectionInvocationLedger({
      sessionId: this.id,
    });
    return res.entries ?? [];
  }

  async listBackgroundSubagents(): Promise<BackgroundSubagentJob[]> {
    const res = await this.wireRetry.sessionSubagentsList({
      sessionId: this.id,
    });
    return res.jobs ?? [];
  }

  async waitBackgroundSubagent(subagentSessionId: string): Promise<BackgroundSubagentJob | null> {
    const res = await this.wireRetry.sessionSubagentsWait({
      sessionId: this.id,
      subagentSessionId,
    });
    return res.job ?? null;
  }

  async interruptBackgroundSubagent(subagentSessionId: string): Promise<{ interrupted: boolean; job: BackgroundSubagentJob | null }> {
    return this.wireRetry.sessionSubagentsInterrupt({
      sessionId: this.id,
      subagentSessionId,
    });
  }

  getUsage(): SessionUsageSummary {
    return summarizeLocalUsage(this.events, this.generation.model);
  }

  /** Server-authoritative usage projection, including unreplayed branch spend. */
  async fetchUsage(): Promise<SessionUsageSummary> {
    return this.wireRetry.sessionIntrospectionUsage({ sessionId: this.id });
  }

  /** Cache-waste attribution is computed server-side where the per-turn usage
   * record lives; the wire client keeps the shape typed end-to-end. */
  async getBudgetReport(): Promise<BudgetReport> {
    return this.wireRetry.sessionIntrospectionBudgetReport({
      sessionId: this.id,
    }) as Promise<BudgetReport>;
  }

  async getCacheWaste(): Promise<CacheWasteReport> {
    return this.wireRetry.sessionIntrospectionCacheWaste({
      sessionId: this.id,
    }) as Promise<CacheWasteReport>;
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
    const res = await this.wireRetry.sessionPermissionsSetPreset({
      sessionId: this.id,
      preset: name,
    });
    this.sandboxStatus = res.sandbox;
    try {
      this.permissionProfile = (await this.wireRetry.sessionPermissionsProfile({ sessionId: this.id })).profile;
    } catch {
      this.permissionProfile = null;
    }
    try {
      this.environment = await this.wireRetry.sessionEnvironment({
        sessionId: this.id,
      });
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

  /** Typed config-write facade over this connection's protocol peer. */
  configWire(): import("@codepilot/protocol/wire-client").WireClient {
    return this.wire;
  }

  /** Exact prompt token count via the server's provider count-tokens API,
   * returned when `context.preciseCount: "on-demand"` and the provider supports
   * it. `null` otherwise (fail-soft). */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.listeners.clear();
    try {
      await this.peer.close();
    } catch {
      /* ignore */
    }
    try {
      this.socket.close();
    } catch {
      /* ignore */
    }
  }

  /** Test seam: force the current socket closed to exercise auto-reconnect. */
  __dropSocketForTest(): void {
    const s = this.socket as unknown as {
      terminate?: () => void;
      close(): void;
    };
    if (typeof s.terminate === "function") s.terminate();
    else s.close();
  }
}
