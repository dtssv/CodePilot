// Browser-side protocol client: wraps `Peer` with the CodePilot method surface,
// turning `permission/request` and `question/request` into UI dialogs.
// `@codepilot/core` imports are `import type` (build-time erased) so no Node
// code reaches the bundle; runtime import is the dep-free `@codepilot/protocol/rpc`.

import type {
  AgentMode,
  Event,
  ImageAttachment,
  PermissionDecision,
  PromptFile,
  ProviderName,
  QuestionAnswers,
  ReasoningEffort,
  SessionSummary,
} from "@codepilot/core";
import type {
  DiagnosticsRequestParams,
  DiagnosticsRequestResult,
  EventParams,
  InitializeResult,
  PermissionRequestParams,
  QuestionRequestParams,
  SessionResumeResult,
} from "@codepilot/protocol";
import { Peer, PROTOCOL_VERSION, RpcError } from "@codepilot/protocol/rpc";
import { WireClient } from "@codepilot/protocol/wire-client";
import { executeBrowserHostCommand } from "../browser/hostClient.js";
import * as clientConfig from "./clientConfig.js";
import { buildUrl } from "./clientErrors.js";
import * as clientGateway from "./clientGateway.js";
import * as clientSession from "./clientSession.js";
import { ClientSurfaceMethods } from "./clientSurfaceMethods.js";
import type {
  ClientCallbacks,
  ClientRpcHost,
  ConfigProviderPreset,
  ConfigProviderRedacted,
  ConfigSnapshot,
  ConnectOptions,
  ContextReport,
  CopilotAuthSnapshot,
  CustomSearchTemplateInfo,
  OpenedTransport,
  PendingPermission,
  RemoteModelInfo,
  SessionOptions,
  TransportOpener,
  WorkspaceChangedParams,
} from "./clientTypes.js";
import * as clientWorkspace from "./clientWorkspace.js";
import { BrowserWebSocketTransport, waitForOpen } from "./transport.js";

export * from "./clientErrors.js";
export * from "./clientTypes.js";
// Single source of truth: the protocol version comes from the dependency-free
// @codepilot/protocol/rpc module (same constant the server advertises), not a
// local literal that could drift on a version bump. Re-exported for callers.
export { PROTOCOL_VERSION };

// Client-side wire validation pulls the Zod schema registries into its own
// chunk; load it alongside the socket instead of bloating the initial shell.
let wireValidationPromise: Promise<typeof import("@codepilot/protocol/wire-validation")> | null = null;
function loadWireValidation(): Promise<typeof import("@codepilot/protocol/wire-validation")> {
  wireValidationPromise ??= import("@codepilot/protocol/wire-validation");
  return wireValidationPromise;
}

export class CodepilotClient extends ClientSurfaceMethods {
  private peer: Peer | null = null;
  private transport: OpenedTransport | null = null;
  private hostTransportCache: {
    peer: Peer;
    transport: { request(method: string, params: unknown): Promise<unknown>; notify(method: string, params: unknown): void };
  } | null = null;
  private capabilities: InitializeResult["capabilities"] | null = null;
  private lastConnect: { open: TransportOpener; opts: SessionOptions } | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private manualDisconnect = false;
  private eventCursors = new Map<string, { instanceId: string; seq: number }>();
  private seqCaptures = new Map<string, Set<Set<number>>>();
  /** UI-level workspace-change sink (the panel swaps this per render). */
  private workspaceChangedHandler: ((p: WorkspaceChangedParams) => void) | null = null;
  private mcpOauthRequiredHandler: ((p: { name: string; url: string }) => void) | null = null;
  private terminalDataHandler: ((p: { terminalId: string; data: string }) => void) | null = null;
  private terminalExitHandler: ((p: { terminalId: string; exitCode: number }) => void) | null = null;

  setWorkspaceChangedHandler(handler: ((p: WorkspaceChangedParams) => void) | null): void {
    this.workspaceChangedHandler = handler;
  }

  setMcpOauthRequiredHandler(handler: ((p: { name: string; url: string }) => void) | null): void {
    this.mcpOauthRequiredHandler = handler;
  }

  setTerminalHandlers(
    handlers: {
      onData?: ((p: { terminalId: string; data: string }) => void) | null;
      onExit?: ((p: { terminalId: string; exitCode: number }) => void) | null;
    } | null,
  ): void {
    this.terminalDataHandler = handlers?.onData ?? null;
    this.terminalExitHandler = handlers?.onExit ?? null;
  }

  constructor(private readonly callbacks: ClientCallbacks) {
    super();
  }

  get connected(): boolean {
    return this.peer !== null;
  }

  get tools(): string[] {
    return this.capabilities?.tools ?? [];
  }

  get modes(): AgentMode[] {
    return this.capabilities?.modes ?? ["chat", "plan", "agent"];
  }

  /** Phone QR remote-control (scoped grant). */
  isRemoteControl(): boolean {
    return this.capabilities?.remoteControl === true;
  }

  /** Whether the UI may offer “open / add workspace” (native folder picker). */
  canPickWorkspace(): boolean {
    if (this.capabilities?.remoteControl === true) return false;
    if (this.capabilities?.workspacePick === false) return false;
    return true;
  }

  /** Connect over WebSocket to `codepilot serve --web`. */
  async connect(opts: ConnectOptions): Promise<InitializeResult> {
    // The opener captures the endpoint, so it has to read a mutable copy: a
    // restarted daemon mints a new token and `rediscover` swaps it in.
    const target = { url: opts.url, token: opts.token };
    if (typeof target.token === "string") this.endpoint = { url: target.url, token: target.token };
    return this.connectTransport(
      async () => {
        const socket = new WebSocket(buildUrl(target.url, target.token));
        await waitForOpen(socket);
        const transport = new BrowserWebSocketTransport(socket);
        return {
          transport,
          close: () => transport.close(),
          onClose: (listener) => socket.addEventListener("close", listener),
        };
      },
      {
        cwd: opts.cwd,
        ...(opts.permissionMode !== undefined ? { permissionMode: opts.permissionMode } : {}),
        rediscover: opts.rediscover
          ? async () => {
              const next = await opts.rediscover?.();
              if (!next?.url) return null;
              target.url = next.url;
              if (next.token !== undefined) target.token = next.token;
              return next;
            }
          : undefined,
      },
    );
  }

  /**
   * Connect through any transport (the IDE host bridge, a test double). The
   * opener is kept and reused for automatic reconnects.
   */
  async connectTransport(open: TransportOpener, opts: SessionOptions): Promise<InitializeResult> {
    this.manualDisconnect = false;
    this.lastConnect = { open, opts: { ...opts } };
    this.clearReconnectTimer();
    await this.disconnect({ markManual: false });
    const [opened, validation] = await Promise.all([open(), loadWireValidation()]);
    const peer = new Peer({ transport: opened.transport, debug: false });
    validation.installClientWireValidation(peer);
    this.transport = opened;
    this.peer = peer;

    peer.onNotification<EventParams>("event", (p) => {
      if (typeof p.seq === "number" && typeof p.instanceId === "string" && p.instanceId.length > 0) {
        this.recordEventCursor(p.sessionId, p.instanceId, p.seq);
        for (const captured of this.seqCaptures.get(p.sessionId) ?? []) captured.add(p.seq);
      }
      this.callbacks.onEvent(p.sessionId, p.event);
    });
    // `session/usage` duplicates the `usage` event; the reducer already sums
    // those, so acknowledging it here just keeps Peer from logging a warning.
    peer.onNotification("session/usage", () => {});
    peer.onNotification<WorkspaceChangedParams>("workspace/changed", (p) => {
      this.workspaceChangedHandler?.(p);
      this.callbacks.onWorkspaceChanged?.(p);
    });
    peer.onNotification<{ name: string; url: string }>("mcp/oauth-required", (p) => {
      this.mcpOauthRequiredHandler?.(p);
      this.callbacks.onMcpOauthRequired?.(p);
    });
    peer.onNotification<{ terminalId: string; data: string }>("terminal/data", (p) => {
      this.terminalDataHandler?.(p);
    });
    peer.onNotification<{ terminalId: string; exitCode: number }>("terminal/exit", (p) => {
      this.terminalExitHandler?.(p);
    });
    peer.onNotification<{ requestId: string }>("permission/resolved", (p) => {
      this.callbacks.onPromptResolved?.("permission", p.requestId);
    });
    peer.onNotification<{ requestId: string }>("question/resolved", (p) => {
      this.callbacks.onPromptResolved?.("question", p.requestId);
    });
    peer.onRequest<PermissionRequestParams, Record<string, never>>("permission/request", (p) => {
      this.callbacks.onPermission({
        requestId: p.requestId,
        sessionId: p.sessionId,
        toolName: p.toolName,
        input: p.input,
        reason: p.reason,
        ...(p.sandboxExpand ? { sandboxExpand: p.sandboxExpand } : {}),
        ...(p.sandboxEscalation ? { sandboxEscalation: true as const } : {}),
        ...(p.sandboxEscalationScope ? { sandboxEscalationScope: p.sandboxEscalationScope } : {}),
        ...(p.preview ? { preview: p.preview } : {}),
        ...(p.networkDomain ? { networkDomain: p.networkDomain } : {}),
        ...(p.alwaysProposal ? { alwaysProposal: p.alwaysProposal } : {}),
        ...(p.profile ? { profile: p.profile } : {}),
        ...(p.provenance ? { provenance: p.provenance as PendingPermission["provenance"] } : {}),
        ...(p.pluginName ? { pluginName: p.pluginName } : {}),
      });
      // The server waits for a separate `permission/respond` call, so the
      // reverse request itself is answered immediately.
      return {};
    });
    peer.onRequest<QuestionRequestParams, Record<string, never>>("question/request", (p) => {
      this.callbacks.onQuestion({
        requestId: p.requestId,
        sessionId: p.sessionId,
        questions: p.questions,
        ...(p.source ? { source: p.source } : {}),
      });
      return {};
    });
    peer.onRequest<{ attachmentId?: string; command?: Record<string, unknown> }, unknown>("browserHost/command", (p) => executeBrowserHostCommand(p));
    peer.onRequest<DiagnosticsRequestParams, DiagnosticsRequestResult>("diagnostics/request", async (p) => {
      // Diagnostics reply inline (unlike permission/question). A browser has
      // no language server, so without a host-provided callback we report it
      // unavailable and let the tool fall back to running the checker in bash.
      if (this.callbacks.onDiagnosticsRequest) {
        return this.callbacks.onDiagnosticsRequest(p);
      }
      return { unavailable: true };
    });

    void peer.loopDone.then(
      () => {
        if (this.peer === peer) this.handleClosed("transport ended");
      },
      () => {
        if (this.peer === peer) this.handleClosed("transport ended");
      },
    );
    opened.onClose(() => {
      if (this.peer === peer) this.handleClosed("socket closed");
    });

    const init = await new WireClient(peer).initialize({
      protocolVersion: PROTOCOL_VERSION,
      cwd: opts.cwd,
      ...(opts.permissionMode !== undefined ? { permissionMode: opts.permissionMode } : {}),
      clientInfo: {
        name: opts.clientName ?? "codepilot-web",
        version: "2.0.0",
      },
    });
    this.capabilities = init.capabilities;
    return init;
  }

  async disconnect(opts: { markManual?: boolean } = {}): Promise<void> {
    if (opts.markManual !== false) this.manualDisconnect = true;
    this.clearReconnectTimer();
    const peer = this.peer;
    const transport = this.transport;
    this.peer = null;
    this.transport = null;
    this.capabilities = null;
    if (peer) await peer.close().catch(() => {});
    transport?.close();
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer === null) return;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
  }

  private scheduleReconnect(): void {
    if (this.manualDisconnect || !this.lastConnect || this.reconnectTimer !== null) return;
    this.reconnectAttempt++;
    const delayMs = Math.min(1000 * 2 ** Math.min(this.reconnectAttempt - 1, 4), 15000);
    this.callbacks.onReconnecting?.(this.reconnectAttempt, delayMs);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.reconnect();
    }, delayMs);
  }

  private async reconnect(): Promise<void> {
    const last = this.lastConnect;
    if (!last || this.manualDisconnect) return;
    // `connectTransport` remembers these options again and clears stale
    // state; if it throws, the failure callbacks below keep the retry loop
    // alive.
    try {
      const init = await this.connectTransport(last.open, last.opts);
      this.reconnectAttempt = 0;
      this.callbacks.onReconnected?.(init);
    } catch {
      // A redial with a stale token fails auth on every attempt. Re-read the
      // live endpoint first so the next attempt dials with the daemon's
      // current token instead of looping until the user reloads.
      if (last.opts.rediscover) {
        try {
          await last.opts.rediscover();
        } catch {
          /* keep the previous endpoint and retry */
        }
      }
      this.scheduleReconnect();
    }
  }

  // ----- protocol methods -----

  protected rpcHost(): ClientRpcHost {
    return {
      call: (method, params) => this.call(method, params),
      wire: new WireClient({
        request: <TParams, TResult>(method: string, params: TParams): Promise<TResult> => this.call<TResult>(method, params),
      }),
    };
  }

  async newSession(params: { cwd?: string; model?: string; agentMode?: AgentMode; systemPromptExtra?: string }): Promise<string> {
    return clientSession.newSession(this.rpcHost(), params);
  }

  /** Cursor updates never move backward within the same daemon instance: a
   * live notification can carry a higher seq than a resume/history response
   * that was already in flight. A new instance (daemon restart) resets it. */
  private recordEventCursor(sessionId: string, instanceId: string, seq: number): void {
    const prev = this.eventCursors.get(sessionId);
    if (prev && prev.instanceId === instanceId && prev.seq > seq) return;
    this.eventCursors.set(sessionId, { instanceId, seq });
  }

  async resumeSession(sessionId: string, opts?: { readOnly?: boolean; historyLimit?: number }): Promise<SessionResumeResult> {
    const res = await clientSession.resumeSession(this.rpcHost(), sessionId, opts);
    if (res.instanceId && res.currentSeq !== undefined) {
      this.recordEventCursor(sessionId, res.instanceId, res.currentSeq);
    }
    return res;
  }

  eventCursor(sessionId: string): { instanceId: string; seq: number } | undefined {
    return this.eventCursors.get(sessionId);
  }

  /** Record the seqs of live event notifications delivered while a capture
   * is active. A reconnect fetches missed events with a cursor taken before
   * `session/resume`; notifications that arrived during registration are both
   * streamed live and present in that catch-up response, so the caller filters
   * them out instead of folding them into the transcript twice. */
  captureLiveSeqs(sessionId: string): { readonly seqs: ReadonlySet<number>; dispose(): void } {
    const own = new Set<number>();
    let captures = this.seqCaptures.get(sessionId);
    if (!captures) {
      captures = new Set();
      this.seqCaptures.set(sessionId, captures);
    }
    captures.add(own);
    return {
      seqs: own,
      dispose: () => {
        const current = this.seqCaptures.get(sessionId);
        current?.delete(own);
        if (current?.size === 0) this.seqCaptures.delete(sessionId);
      },
    };
  }

  async sessionEventsSince(
    sessionId: string,
    sinceSeq: number,
    instanceId?: string,
  ): Promise<{
    events: Array<{ seq: number; event: Event }>;
    currentSeq: number;
    reset: boolean;
    instanceId: string;
  }> {
    const res = await this.rpcHost().wire.sessionEventsSince({
      sessionId,
      sinceSeq,
      ...(instanceId ? { instanceId } : {}),
    });
    this.recordEventCursor(sessionId, res.instanceId, res.currentSeq);
    return res;
  }

  /** Current plugin-UI frame mirror — fetched once per session open since
   * frames never replay from history. */
  async sessionPluginUiState(sessionId: string): Promise<
    Array<{
      plugin: string;
      panelId: string;
      frame: import("@codepilot/contracts/pluginUi.js").PluginUiFrame;
    }>
  > {
    return clientSession.sessionPluginUiState(this.rpcHost(), sessionId);
  }

  /** Post one declarative plugin-UI interaction (press / submit). */
  async sessionPluginUiEvent(
    sessionId: string,
    plugin: string,
    panelId: string,
    event: import("@codepilot/contracts/pluginUi.js").PluginUiEvent,
  ): Promise<{ refusal?: string }> {
    return clientSession.sessionPluginUiEvent(this.rpcHost(), sessionId, plugin, panelId, event);
  }

  /** Lazily fetch one offloaded history attachment by content id. */
  async sessionMedia(sessionId: string, mediaId: string): Promise<{ mediaType: string; base64: string } | null> {
    return clientSession.sessionMedia(this.rpcHost(), sessionId, mediaId);
  }

  /** Older history page for a resumed session (`before` from a prior resume). */
  async sessionHistory(
    sessionId: string,
    before: number,
    limit?: number,
  ): Promise<{
    events: Event[];
    historyTruncated: boolean;
    historyBefore?: number;
  }> {
    return clientSession.sessionHistory(this.rpcHost(), sessionId, before, limit);
  }

  /** User-invoked direct browser control (`/browser …`) — the user typed the
   * action, so no model judgment and no permission prompt is involved. */
  async sessionBrowserDirect(sessionId: string, line: string): Promise<{ ok: true }> {
    return this.rpcHost().wire.sessionBrowserDirect({ sessionId, line });
  }

  async configSetBrowser(patch: {
    enabled?: boolean;
    backend?: "auto" | "playwright" | "desktop";
    headless?: boolean;
    profile?: "isolated" | "persistent";
    allowLocal?: boolean;
    tunnel?: boolean;
    openLinksIn?: "system" | "browser";
    extensions?: string[];
  }): Promise<{
    browser: {
      enabled: boolean;
      backend: string;
      headless: boolean;
      profile: string;
      allowLocal: boolean;
      tunnel: boolean;
      openLinksIn: string;
      extensions: string[];
    };
  }> {
    return clientConfig.setBrowser(this.rpcHost(), patch);
  }

  async browserListImportSources(): Promise<{
    sources: Array<{ id: string; name: string }>;
  }> {
    return clientConfig.listBrowserImportSources(this.rpcHost());
  }

  async browserImportLoginState(sourceId: string): Promise<{ imported: number; source: string }> {
    return clientConfig.importBrowserLoginState(this.rpcHost(), sourceId);
  }

  async listWorkspace(
    path = ".",
    cwd?: string,
  ): Promise<{
    path: string;
    entries: Array<{
      name: string;
      path: string;
      kind: "file" | "directory";
      size?: number;
    }>;
  }> {
    return clientWorkspace.listWorkspace(this.rpcHost(), path, cwd);
  }

  /** Native folder dialog on the serve host (may return null if cancelled). */
  async pickFolder(): Promise<{ path: string | null; supported: boolean }> {
    return clientWorkspace.pickFolder(this.rpcHost());
  }

  /** Browse absolute directories on the serve host (folder picker UI). */
  async browseWorkspace(path?: string): Promise<{
    path: string;
    parent?: string;
    entries: Array<{ name: string; path: string; kind: "file" | "directory" }>;
    roots: Array<{ label: string; path: string }>;
  }> {
    return clientWorkspace.browseWorkspace(this.rpcHost(), path);
  }

  async workspaceStat(
    path: string,
    cwd?: string,
  ): Promise<{
    path: string;
    exists: boolean;
    size: number;
    hash: string;
    modifiedAt?: number;
  }> {
    return clientWorkspace.workspaceStat(this.rpcHost(), path, cwd);
  }

  async workspaceTrust(cwd: string): Promise<{
    trusted: boolean;
    undecided: boolean;
    resourcesPresent: boolean;
    broad?: boolean;
  }> {
    return this.rpcHost().wire.workspaceTrust({ cwd });
  }

  async workspaceSetTrust(
    cwd: string,
    trusted: boolean,
  ): Promise<{
    trusted: boolean;
    undecided: boolean;
    resourcesPresent: boolean;
    broad?: boolean;
  }> {
    return this.rpcHost().wire.workspaceSetTrust({ cwd, trusted });
  }

  /** Manual compaction (`/compact`): summarise now, keep going on the task. */
  async sessionCompact(sessionId: string, focus?: string): Promise<{ ok: true }> {
    return clientSession.sessionCompact(this.rpcHost(), sessionId, focus);
  }

  /** Task boundary (`/clear`): archive context, continue with a clean slate. */
  async sessionClearContext(sessionId: string, reason?: string): Promise<{ cleared: boolean }> {
    return clientSession.sessionClearContext(this.rpcHost(), sessionId, reason);
  }

  /** Context-window usage report for the live session: totals + a semantic
   * breakdown (system prompt, skills, tool/MCP schemas, conversation,
   * sub-agents). Used by the context-usage panel. */
  async sessionContextReport(sessionId: string): Promise<ContextReport> {
    return clientSession.sessionContextReport(this.rpcHost(), sessionId);
  }

  async sessionUsage(sessionId: string): ReturnType<typeof clientSession.sessionUsage> {
    return clientSession.sessionUsage(this.rpcHost(), sessionId);
  }

  /** Exact prompt token count via the server's provider count-tokens API,
   * returned when `context.preciseCount: "on-demand"` and the provider supports
   * it; `null` otherwise. Opt-in only — never a hot path. */
  async sessionContextCountPrecise(sessionId: string): Promise<{ inputTokens: number } | null> {
    return clientSession.sessionContextCountPrecise(this.rpcHost(), sessionId);
  }

  async listTerminalShells(): Promise<{
    platform: "darwin" | "linux" | "win32" | "other";
    shells: Array<{ id: string; path: string; label: string }>;
  }> {
    return clientSession.listTerminalShells(this.rpcHost());
  }

  async openTerminal(opts: { shell?: string; cwd?: string; cols?: number; rows?: number }): Promise<{ terminalId: string; shell: string }> {
    return clientSession.openTerminal(this.rpcHost(), opts);
  }

  async writeTerminal(terminalId: string, data: string): Promise<void> {
    return clientSession.writeTerminal(this.rpcHost(), terminalId, data);
  }

  async resizeTerminal(terminalId: string, cols: number, rows: number): Promise<void> {
    return clientSession.resizeTerminal(this.rpcHost(), terminalId, cols, rows);
  }

  async closeTerminal(terminalId: string): Promise<void> {
    return clientSession.closeTerminal(this.rpcHost(), terminalId);
  }

  /**
   * List sessions. Pass `cwd` to filter; omit to return every session
   * (client groups them by workspace).
   */
  async listSessions(cwd?: string): Promise<SessionSummary[]> {
    return clientSession.listSessions(this.rpcHost(), cwd);
  }

  async searchSessions(query: string, cwd?: string): Promise<SessionSummary[]> {
    return clientSession.searchSessions(this.rpcHost(), query, cwd);
  }

  /** Cross-session attention: sessions sitting on an unanswered
   * permission/question prompt right now. Drives the waiting badge on the
   * session list — absent on hosts without the method (degrade to empty). */
  async listWaitingSessions(): Promise<{ sessionId: string; kinds: ("permission" | "question")[] }[]> {
    try {
      const res = await this.call<{
        waiting: { sessionId: string; kinds: ("permission" | "question")[] }[];
      }>("session/waiting");
      return res.waiting;
    } catch {
      return [];
    }
  }

  /**
   * Re-run `initialize` with a new default cwd (workspace focus) without
   * dropping the WebSocket. Used when the user opens / switches folders.
   */
  async setActiveCwd(cwd: string): Promise<void> {
    const peer = this.peer;
    if (!peer) throw new RpcError(-32603, "not connected");
    const last = this.lastConnect;
    await new WireClient(peer).initialize({
      protocolVersion: PROTOCOL_VERSION,
      cwd,
      ...(last?.opts.permissionMode !== undefined ? { permissionMode: last.opts.permissionMode } : {}),
      clientInfo: {
        name: last?.opts.clientName ?? "codepilot-web",
        version: "2.0.0",
      },
    });
    if (last) last.opts.cwd = cwd;
  }

  /** Pin / unpin a session (pin is one-per-workspace, enforced server-side). */
  async pinSession(sessionId: string, pinned: boolean): Promise<void> {
    return clientSession.pinSession(this.rpcHost(), sessionId, pinned);
  }

  /** Archive / unarchive a session (archived sessions are hidden by default). */
  async archiveSession(sessionId: string, archived: boolean): Promise<void> {
    return clientSession.archiveSession(this.rpcHost(), sessionId, archived);
  }

  async send(
    sessionId: string,
    text: string,
    images?: ImageAttachment[],
    files?: PromptFile[],
    delivery?: "auto" | "queue" | "steer",
    displayAs?: string,
  ): Promise<{ delivery: "started" | "queued" | "steered" | "rejected" }> {
    return clientSession.send(this.rpcHost(), sessionId, text, images, files, delivery, displayAs);
  }

  async removeFollowUp(sessionId: string, id: string): Promise<void> {
    return clientSession.removeFollowUp(this.rpcHost(), sessionId, id);
  }

  async updateFollowUp(sessionId: string, id: string, text: string): Promise<void> {
    return clientSession.updateFollowUp(this.rpcHost(), sessionId, id, text);
  }

  async sendFollowUpNow(
    sessionId: string,
    id: string,
  ): Promise<{
    delivery: "steered" | "started" | "queued" | "rejected" | "missing";
  }> {
    return clientSession.sendFollowUpNow(this.rpcHost(), sessionId, id);
  }

  /**
   * Resume the last turn after it ended in an error — re-engage the model where
   * it stopped. `noop` means nothing to resume; the caller should re-send the
   * last prompt.
   */
  async resumeTurn(sessionId: string): Promise<{ delivery: "started" | "queued" | "noop" }> {
    return clientSession.resumeTurn(this.rpcHost(), sessionId);
  }

  async cancel(sessionId: string): Promise<void> {
    return clientSession.cancel(this.rpcHost(), sessionId);
  }

  async setMode(sessionId: string, mode: AgentMode): Promise<void> {
    return clientSession.setMode(this.rpcHost(), sessionId, mode);
  }

  async setModel(
    sessionId: string,
    model: string,
    providerId?: string,
    reasoningEffort?: ReasoningEffort | null,
  ): Promise<{
    model: string;
    providerId?: string;
    reasoningEffort?: ReasoningEffort;
  }> {
    return clientSession.setModel(this.rpcHost(), sessionId, model, providerId, reasoningEffort);
  }

  /** Change thinking intensity only; the model stays put. */
  async setReasoningEffort(sessionId: string, reasoningEffort: ReasoningEffort | null): Promise<{ reasoningEffort?: ReasoningEffort }> {
    return clientSession.setReasoningEffort(this.rpcHost(), sessionId, reasoningEffort);
  }

  async getEndpoint(sessionId: string): Promise<{
    model: string;
    providerId?: string;
    provider?: string;
    baseURL?: string;
    reasoningEffort?: ReasoningEffort;
  }> {
    return clientSession.getEndpoint(this.rpcHost(), sessionId);
  }

  async getConfig(cwd?: string): Promise<ConfigSnapshot> {
    return clientConfig.getConfig(this.rpcHost(), cwd);
  }

  async getGateway(): Promise<clientGateway.GatewayInfo> {
    return clientGateway.getGateway(this.rpcHost());
  }

  async setGateway(gateway: clientGateway.GatewayInfo): Promise<clientGateway.GatewayInfo> {
    return clientGateway.setGateway(this.rpcHost(), gateway);
  }

  async createGatewayToken(
    label?: string,
    expiresInDays?: number,
  ): Promise<{
    token: string;
    id: string;
    hint: string;
    gateway: clientGateway.GatewayInfo;
  }> {
    return clientGateway.createGatewayToken(this.rpcHost(), label, expiresInDays);
  }

  async revealGatewayToken(id: string): Promise<{ id: string; token: string; hint?: string }> {
    return clientGateway.revealGatewayToken(this.rpcHost(), id);
  }

  async revokeGatewayToken(id: string): Promise<clientGateway.GatewayInfo> {
    return clientGateway.revokeGatewayToken(this.rpcHost(), id);
  }

  async getGatewayStats(days: number): Promise<clientGateway.GatewayStats> {
    return clientGateway.getGatewayStats(this.rpcHost(), days);
  }

  async setImageGen(patch: { baseURL?: string; apiKey?: string; model?: string; enabled?: boolean }): Promise<{
    imageGen: {
      baseURL?: string;
      model?: string;
      enabled: boolean;
      hasApiKey: boolean;
    };
  }> {
    return clientConfig.setImageGen(this.rpcHost(), patch);
  }

  /**
   * Set the web_search backend. Persists to the shared user config, so every
   * client following the same daemon inherits it. An empty apiKey keeps the
   * stored one; `custom` carries a full HTTP template.
   */
  async setWebSearch(patch: {
    provider?: "duckduckgo" | "exa" | "tavily" | "parallel" | "firecrawl" | "brave" | "serper" | "google" | "custom" | null;
    apiKey?: string;
    cx?: string;
    engineId?: string | null;
    env?: Record<string, string> | null;
    custom?: CustomSearchTemplateInfo | null;
  }): Promise<{
    webSearch: {
      provider?: string;
      hasApiKey: boolean;
      customUrl?: string;
      engineId?: string;
      custom?: CustomSearchTemplateInfo;
      env?: Record<string, string>;
    };
  }> {
    return clientConfig.setWebSearch(this.rpcHost(), patch);
  }

  /** Stamp the first-run marker in the shared config (idempotent). */
  async setOnboarded(): Promise<{ onboardedAt: string }> {
    return clientConfig.setOnboarded(this.rpcHost());
  }

  /**
   * Change the OS sandbox mode. Persists to the user config (next session
   * inherits it); pass `sessionId` to also hot-apply it to that live session so
   * the switch takes effect from the next bash command.
   */
  async setSandbox(patch: { mode: "off" | "workspace-write" | "read-only"; sessionId?: string }): Promise<{
    sandbox: import("./clientTypes.js").SandboxStatusInfo;
  }> {
    return clientConfig.setSandbox(this.rpcHost(), patch);
  }

  async upsertProvider(
    id: string,
    preset: ConfigProviderPreset,
    opts?: { setActive?: boolean; sessionId?: string },
  ): Promise<{ providers: Record<string, ConfigProviderRedacted> }> {
    return clientConfig.upsertProvider(this.rpcHost(), id, preset, opts);
  }

  async deleteProvider(id: string): Promise<{ providers: Record<string, ConfigProviderRedacted> }> {
    return clientConfig.deleteProvider(this.rpcHost(), id);
  }

  async setActiveProvider(
    providerId: string,
    opts?: { model?: string; sessionId?: string; persist?: boolean },
  ): Promise<{ model: string; providerId: string }> {
    return clientConfig.setActiveProvider(this.rpcHost(), providerId, opts);
  }

  async listRemoteModels(opts: {
    providerId?: string;
    provider?: ProviderName;
    baseURL?: string;
    apiKey?: string;
    headers?: Record<string, string>;
  }): Promise<RemoteModelInfo[]> {
    return clientConfig.listRemoteModels(this.rpcHost(), opts);
  }

  /** Start the GitHub Copilot device flow; returns the code to show the user. */
  async startCopilotAuth(opts?: { providerId?: string; clientId?: string }): Promise<CopilotAuthSnapshot> {
    return clientConfig.startCopilotAuth(this.rpcHost(), opts);
  }

  /** Poll the device flow the daemon is running on our behalf. */
  async copilotAuthStatus(): Promise<CopilotAuthSnapshot> {
    return clientConfig.copilotAuthStatus(this.rpcHost());
  }

  async cancelCopilotAuth(): Promise<CopilotAuthSnapshot> {
    return clientConfig.cancelCopilotAuth(this.rpcHost());
  }

  async fork(sessionId: string, atEventIndex?: number): Promise<string> {
    return clientSession.fork(this.rpcHost(), sessionId, atEventIndex);
  }

  async forkPoints(sessionId: string): Promise<Array<{ index: number; text: string; id?: string }>> {
    return clientSession.forkPoints(this.rpcHost(), sessionId);
  }

  async branch(sessionId: string, nodeId: string): Promise<{ leaf?: string }> {
    return clientSession.branch(this.rpcHost(), sessionId, nodeId);
  }

  async branchTree(sessionId: string): Promise<{
    leaf?: string;
    nodes: import("./clientSession.js").BranchTreeNode[];
  }> {
    return clientSession.branchTree(this.rpcHost(), sessionId);
  }

  async respondPermission(requestId: string, decision: PermissionDecision | "abort", feedback?: string): Promise<void> {
    return clientSession.respondPermission(this.rpcHost(), requestId, decision, feedback);
  }

  /** Persisted permission rules for a scope (repo default). */
  async listPermissions(
    sessionId: string,
    scope: "repo" | "user" | "session" = "repo",
  ): Promise<{
    scope: "repo" | "user" | "session";
    allow: string[];
    ask: string[];
    deny: string[];
    escalation?: string[];
  }> {
    return clientSession.listPermissions(this.rpcHost(), sessionId, scope);
  }

  /** Persist a permission rule and hot-apply it to the live session. */
  async addPermission(sessionId: string, rule: string, effect: "allow" | "ask" | "deny", scope: "repo" | "user" = "repo"): Promise<{ path: string }> {
    return clientSession.addPermission(this.rpcHost(), sessionId, rule, effect, scope);
  }

  /** Delete a persisted permission rule and hot-apply the removal. */
  async removePermission(sessionId: string, rule: string, effect: "allow" | "ask" | "deny", scope: "repo" | "user" = "repo"): Promise<{ removed: boolean }> {
    return clientSession.removePermission(this.rpcHost(), sessionId, rule, effect, scope);
  }

  async respondQuestion(requestId: string, answers: QuestionAnswers): Promise<void> {
    return clientSession.respondQuestion(this.rpcHost(), requestId, answers);
  }

  private endpoint: { url: string; token: string } | undefined;

  /** The endpoint of the live connection — the tunnel activation reads the
   * daemon's network coordinates from it. Undefined for in-process bridge
   * transports, which have no network position to share. */
  daemonEndpoint(): { url: string; token: string } | undefined {
    return this.endpoint;
  }

  /** Transport seam for the browser-host reverse channel: raw request/notify
   * over the live peer. Null while disconnected — attachments can only ever be
   * offered on a live connection, and the daemon drops them when it dies. */
  browserHostTransport(): {
    request(method: string, params: unknown): Promise<unknown>;
    notify(method: string, params: unknown): void;
  } | null {
    const peer = this.peer;
    if (!peer) return null;
    // One stable wrapper per live peer: callers compare transport identity to
    // detect a real reconnect, so returning a fresh object per call would make
    // every render look like a swapped connection.
    if (this.hostTransportCache?.peer === peer) return this.hostTransportCache.transport;
    const transport = {
      request: (method: string, params: unknown) => peer.request(method, params),
      notify: (method: string, params: unknown) => void peer.notify(method, params),
    };
    this.hostTransportCache = { peer, transport };
    return transport;
  }

  private async call<R>(method: string, params?: unknown): Promise<R> {
    const peer = this.peer;
    if (!peer) throw new RpcError(-32603, "not connected");
    return peer.request<unknown, R>(method, params);
  }

  private handleClosed(reason?: string): void {
    if (!this.peer && !this.transport) return;
    this.peer = null;
    this.transport = null;
    this.hostTransportCache = null;
    this.capabilities = null;
    this.callbacks.onClose(reason);
    this.scheduleReconnect();
  }
}
