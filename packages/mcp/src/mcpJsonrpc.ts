// Shared JSON-RPC 2.0 plumbing for MCP transports.
// Both stdio and HTTP-based transports share the same lifecycle (assign ids,
// track pending, dispatch responses, run the `initialize` handshake, probe
// capabilities); this base implements it all, subclasses provide `sendFrame`
// and transport-specific `start`/`stop`.

import type {
  McpClient,
  McpInvokeRequest,
  McpInvokeResult,
  McpPromptDescriptor,
  McpResourceDescriptor,
  McpResourceReadResult,
  McpServerRequestHandler,
  McpToolDescriptor,
} from "./mcpTypes.js";
import { sanitizeUntrustedMcpText } from "./mcpResultSanitize.js";
import { mapMcpToolContent } from "./mcpResultContent.js";
import {
  MCP_STATELESS_PROTOCOL_VERSION,
  McpInitializeRejectedError,
  classifyInitializeRejection,
  readStatelessResultType,
  validateDiscoverResult,
  withStatelessMeta,
} from "./mcpStateless.js";
import { standardRequestHeaders, toolHeaderBindings, toolParamHeaders, type ToolHeaderBinding } from "./mcpHttpHeaders.js";
import {
  HEADER_MISMATCH_ERROR_CODE,
  DEFAULT_MCP_REQUEST_TIMEOUT_MS,
  DEFAULT_MCP_STARTUP_TIMEOUT_MS,
  MCP_LATEST_PROTOCOL_VERSION,
  MCP_LIST_MAX_ITEMS,
  MCP_LIST_MAX_PAGES,
  McpRequestTimeoutError,
  negotiateProtocolVersion,
  pickBoolHints,
  type JsonRpcRequest,
  type JsonRpcResponse,
} from "./mcpJsonrpcShared.js";

type Pending = {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
};

export {
  MCP_LATEST_PROTOCOL_VERSION,
  MCP_SUPPORTED_PROTOCOL_VERSIONS,
  McpRequestTimeoutError,
  negotiateProtocolVersion,
  type JsonRpcRequest,
  type JsonRpcResponse,
} from "./mcpJsonrpcShared.js";

// ---------------------------------------------------------------------------
// BaseJsonRpcClient
// ---------------------------------------------------------------------------

/** Mixin shared by all transports: assigns ids, tracks pending requests,
 * dispatches responses. The transport is responsible for delivering raw
 * JSON-RPC envelopes to `onMessage` and for shipping outbound messages
 * through `sendFrame`. */
export abstract class BaseJsonRpcClient implements McpClient {
  abstract readonly serverName: string;
  protected nextId = 1;
  protected readonly pending = new Map<number | string, Pending>();
  protected serverInfo: { name: string; version?: string | undefined } | null = null;
  /** Revision agreed in `initialize` (null before it, or for a server that
   * did not report one). HTTP transports echo it as `MCP-Protocol-Version`. */
  protected protocolVersion: string | null = null;
  /** True once the server spoke the stateless revision (2026-07-28): no
   * handshake, every request carries the client metadata in `_meta`. */
  protected statelessMode = false;
  /** Configured protocol preference: auto probes legacy first, stateless
   * skips initialize. Set before start() from the server config. */
  protected protocolMode: "auto" | "stateless" = "auto";
  /** Workspace roots this client answers `roots/list` with, when set. */
  protected clientRoots: Array<{
    uri: string;
    name?: string | undefined;
  }> | null = null;
  /** Abort flag for the subscriptions/listen reopen loop. */
  protected listenStopped = false;
  /** Monotonic stamp invalidating older listen loops: a re-handshake starts a
   * fresh loop, and without this guard the crashed connection's loop and the
   * new connection's loop would both reopen streams. */
  private listenGeneration = 0;
  /** Server-provided usage instructions from `initialize` (sanitized). */
  protected instructions: string | null = null;
  protected tools: McpToolDescriptor[] = [];
  protected resources: McpResourceDescriptor[] = [];
  protected prompts: McpPromptDescriptor[] = [];
  protected supportsResources = false;
  protected supportsPrompts = false;
  /** Per-call (tool/resource/prompt) wall-clock timeout (ms). */
  protected requestTimeoutMs = DEFAULT_MCP_REQUEST_TIMEOUT_MS;
  /** `Mcp-Param-*` bindings of the tools last listed, for stateless servers. */
  protected toolHeaders = new Map<string, ToolHeaderBinding[]>();

  /** Whether this transport carries per-request HTTP headers (stdio/sse do not). */
  protected supportsHeaderMirroring(): boolean {
    return false;
  }
  /** Handshake + list discovery wall-clock timeout (ms). */
  protected startupTimeoutMs = DEFAULT_MCP_STARTUP_TIMEOUT_MS;
  /**
   * When true, advertise elicitation in `initialize`. Set before
   * `start()` when the host can handle reverse requests.
   */
  protected clientReverseRequests = false;
  /** Revision offered in `initialize`. Defaults to the newest stateful revision. */
  protected offeredProtocolVersion = MCP_LATEST_PROTOCOL_VERSION;
  /** Optional reverse-request handler (elicitation/sampling). */
  protected serverRequestHandler: McpServerRequestHandler | null = null;
  /** Optional notification: the server's tool list changed. Fired AFTER the
   * client's cached tool list has been refreshed, so the handler can read the
   * new `listTools()`. */
  protected toolsChangedHandler: ((server: string) => void) | null = null;
  /** Optional handler for server notifications this client does NOT act on
   * internally (i.e. anything other than the list_changed cache refreshes).
   * The consumer decides what to do with them (e.g. an opt-in inbound channel
   * that turns an allowlisted notification into a session message). Fired with
   * the raw method and params; never with the internally-handled notifications. */
  protected notificationHandler: ((server: string, method: string, params: unknown) => void) | null = null;

  /** Install a handler for server-initiated requests. Pass `null` to
   * disable. When unset, such requests are rejected with code -32601
   * (method not found). */
  setServerRequestHandler(h: McpServerRequestHandler | null): void {
    this.serverRequestHandler = h;
  }

  /** Install a handler invoked when the server announces a tool-list change
   * (`notifications/tools/list_changed`). The cached list is refreshed before
   * the handler runs. Pass `null` to disable. */
  setToolsChangedHandler(h: ((server: string) => void) | null): void {
    this.toolsChangedHandler = h;
  }

  /** Install a handler for server notifications this client does not act on
   * internally. Pass `null` to disable. See {@link notificationHandler}. */
  setNotificationHandler(h: ((server: string, method: string, params: unknown) => void) | null): void {
    this.notificationHandler = h;
  }

  abstract start(): Promise<void>;
  abstract stop(): Promise<void>;
  protected abstract sendFrame(envelope: JsonRpcRequest, headers?: Record<string, string>): void;

  async invokeTool(req: McpInvokeRequest): Promise<McpInvokeResult> {
    type CallResult = {
      content?:
        | Array<{
            type: string;
            text?: string | undefined;
            data?: string | undefined;
            mimeType?: string | undefined;
            uri?: string | undefined;
            resource?:
              | {
                  uri?: string | undefined;
                  text?: string | undefined;
                  mimeType?: string | undefined;
                }
              | undefined;
          }>
        | undefined;
      structuredContent?: unknown | undefined;
      isError?: boolean | undefined;
      resultType?: string | undefined;
      inputRequests?: Record<string, { method?: string | undefined; params?: unknown | undefined }> | undefined;
      requestState?: string | undefined;
    };
    const call = (extra?: Record<string, unknown>) => {
      const params = {
        name: req.name,
        arguments: req.arguments ?? {},
        ...extra,
      };
      const bindings = this.toolHeaders.get(req.name);
      const headers = bindings ? toolParamHeaders(bindings, req.arguments) : undefined;
      return this.request("tools/call", params, {
        headers,
        signal: req.signal,
      }) as Promise<CallResult>;
    };
    let result: CallResult;
    try {
      result = await call();
    } catch (error) {
      // -32020 means the mirrored headers no longer match the annotations the
      // server expects: the tool list is stale. Re-list once, retry once.
      const mismatch = this.statelessMode && (error as { code?: number | undefined }).code === HEADER_MISMATCH_ERROR_CODE;
      if (!mismatch) throw error;
      await this.refreshTools();
      result = await call();
    }
    // Stateless servers may pause a call for input. Fulfill advertised
    // elicitation/roots requests and retry with a new JSON-RPC id, echoing
    // requestState unchanged when the server sent one.
    for (let round = 0; round < 8 && readStatelessResultType(result) === "input_required"; round++) {
      const fulfilled = await this.fulfillInputRequired(req.name, result);
      if (!fulfilled) {
        return {
          content: `MCP tool "${req.name}" requires interactive input (elicitation), which this client does not support.`,
          isError: true,
        };
      }
      result = await call(fulfilled);
    }
    if (readStatelessResultType(result) === "input_required") {
      return {
        content: `MCP tool "${req.name}" still requires interactive input after retries.`,
        isError: true,
      };
    }
    if (!result || !Array.isArray(result.content)) {
      // Per spec a structured result may carry no content array at all — the
      // array is the backward-compat channel, not a required twin.
      if (result && result.structuredContent !== undefined) {
        return {
          content: "",
          isError: result.isError,
          structuredContent: result.structuredContent,
        };
      }
      return { content: "(empty MCP response)", isError: true };
    }
    const mapped = mapMcpToolContent(result.content);
    return {
      content: sanitizeUntrustedMcpText(mapped.content),
      isError: result.isError,
      ...(result.structuredContent !== undefined ? { structuredContent: result.structuredContent } : {}),
      ...(mapped.images.length > 0 ? { images: mapped.images } : {}),
      ...(mapped.audio.length > 0 ? { audio: mapped.audio } : {}),
    };
  }

  listTools(): McpToolDescriptor[] {
    return this.tools.slice();
  }

  listResources(): McpResourceDescriptor[] {
    return this.resources.slice();
  }

  async readResource(uri: string): Promise<McpResourceReadResult> {
    if (!this.supportsResources) {
      // Best-effort: the server may still implement it even if it didn't
      // advertise the capability. Try once and let the error propagate.
    }
    const result = (await this.request("resources/read", { uri })) as {
      contents?: McpResourceReadResult["contents"] | undefined;
    };
    // Untrusted-data hardening: resource text is external server content that
    // gets inlined into the prompt (@mcp: references), so strip hidden code
    // points the same way tool results are cleaned. Binary blobs are left as-is.
    const contents = (result.contents ?? []).map((c) => (typeof c.text === "string" ? { ...c, text: sanitizeUntrustedMcpText(c.text) } : c));
    return { contents };
  }

  listPrompts(): McpPromptDescriptor[] {
    return this.prompts.slice();
  }

  async getPrompt(name: string, args?: Record<string, string>): Promise<unknown> {
    return this.request("prompts/get", { name, arguments: args ?? {} });
  }

  /** Override the per-call (tool/resource/prompt) wall-clock timeout (ms). */
  setRequestTimeoutMs(ms: number): void {
    this.requestTimeoutMs = Math.max(1_000, Math.floor(ms));
  }

  /** Override the handshake/list discovery wall-clock timeout (ms). */
  setStartupTimeoutMs(ms: number): void {
    this.startupTimeoutMs = Math.max(1_000, Math.floor(ms));
  }

  /** Advertise elicitation only when the host can handle reverse requests. */
  setClientReverseRequests(enabled: boolean): void {
    this.clientReverseRequests = enabled;
  }

  /** Offer a specific stateful revision in `initialize` instead of the newest. */
  setOfferedProtocolVersion(version: string): void {
    this.offeredProtocolVersion = version;
  }

  /** Sanitized server instructions from initialize, if any. */
  getInstructions(): string | null {
    return this.instructions;
  }

  /** Liveness probe per the MCP spec: an empty `ping` request the server must
   * answer with an empty result. Uses a short timeout — a heartbeat probe must
   * never queue behind a long-running tool call's patience budget. */
  async ping(timeoutMs = 5_000): Promise<void> {
    await this.request("ping", {}, { timeoutMs });
  }

  /** Issue a JSON-RPC request and resolve with the `result` field. */
  protected async request(
    method: string,
    params: unknown,
    opts?: {
      timeoutMs?: number | undefined;
      headers?: Record<string, string> | undefined;
      signal?: AbortSignal | undefined;
      retriedProtocol?: boolean | undefined;
    },
  ): Promise<unknown> {
    // Transports may transparently re-establish a dropped connection here
    // (default: no-op). This makes a request after a server crash reconnect
    // instead of failing permanently with "not running".
    await this.ensureConnected();
    const id = this.nextId++;
    const msg: JsonRpcRequest = {
      jsonrpc: "2.0",
      id,
      method,
      params: this.statelessMode ? withStatelessMeta(params, this.statelessMeta()) : params,
    };
    const timeoutMs = opts?.timeoutMs ?? this.requestTimeoutMs;
    const signal = opts?.signal;
    try {
      return await new Promise((resolve, reject) => {
        const cancel = (reason: string, err: Error): void => {
          if (!this.pending.has(id)) return;
          this.pending.delete(id);
          try {
            this.notify("notifications/cancelled", { requestId: id, reason });
          } catch {
            /* transport already gone */
          }
          reject(err);
        };
        // A finite timeout only: long-lived streams (subscriptions/listen) pass
        // Infinity, and setTimeout would clamp that to 1ms and kill them.
        const timer = Number.isFinite(timeoutMs)
          ? setTimeout(() => {
              cancel("timeout", new McpRequestTimeoutError(`MCP request timed out after ${timeoutMs}ms (${method})`));
            }, timeoutMs)
          : undefined;
        timer?.unref?.();
        const onAbort = (): void => {
          if (timer) clearTimeout(timer);
          cancel("cancelled", new Error(`MCP request cancelled (${method})`));
        };
        if (signal?.aborted) {
          reject(new Error(`MCP request cancelled (${method})`));
          return;
        }
        signal?.addEventListener("abort", onAbort, { once: true });
        this.pending.set(id, {
          resolve: (v) => {
            if (timer) clearTimeout(timer);
            signal?.removeEventListener("abort", onAbort);
            resolve(v);
          },
          reject: (e) => {
            if (timer) clearTimeout(timer);
            signal?.removeEventListener("abort", onAbort);
            reject(e);
          },
        });
        try {
          // Stateless-over-HTTP mirrors method metadata into headers so servers
          // can route without parsing the body; other transports ignore them.
          const headers =
            this.statelessMode && this.supportsHeaderMirroring() ? { ...standardRequestHeaders(method, params), ...opts?.headers } : opts?.headers;
          this.sendFrame(msg, headers);
        } catch (err) {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          this.pending.delete(id);
          reject(err as Error);
        }
      });
    } catch (err) {
      const code = (err as { code?: number | undefined }).code;
      if (code === -32022 && !opts?.retriedProtocol) {
        return this.request(method, params, { ...opts, retriedProtocol: true });
      }
      throw err;
    }
  }

  /** Re-establish the connection if it dropped. Default: assume always
   * connected (overridden by transports that can respawn, e.g. stdio). */
  protected async ensureConnected(): Promise<void> {
    /* no-op by default */
  }

  /** Send a notification (no id, no response). */
  protected notify(method: string, params: unknown): void {
    this.sendFrame({
      jsonrpc: "2.0",
      method,
      params: this.statelessMode ? withStatelessMeta(params, this.statelessMeta()) : params,
    });
  }

  /** Client identity + capabilities every stateless request declares. */
  private statelessMeta(): {
    clientInfo: { name: string; version: string };
    clientCapabilities: Record<string, unknown>;
  } {
    return {
      clientInfo: { name: "codepilot", version: "2.0.0" },
      clientCapabilities: this.advertisedCapabilities(),
    };
  }

  /** Capabilities this client can actually serve: reverse requests only when
   * the host wired a handler, roots whenever workspace roots are configured. */
  private advertisedCapabilities(): Record<string, unknown> {
    const caps: Record<string, unknown> = {};
    if (this.clientReverseRequests) {
      caps.elicitation = {};
    }
    if (this.clientRoots) caps.roots = { listChanged: false };
    return caps;
  }

  /** Configure the protocol preference before start(). */
  setProtocolMode(mode: "auto" | "stateless"): void {
    this.protocolMode = mode;
  }

  /** Workspace roots answered to `roots/list`. Stateless servers may require
   * the roots capability before serving tool calls at all. */
  setClientRoots(roots: Array<{ uri: string; name?: string | undefined }> | null): void {
    this.clientRoots = roots;
  }

  /** Dispatch a single parsed JSON-RPC envelope. Subclasses call this from
   * their transport's read path. */
  protected onMessage(msg: JsonRpcResponse): void {
    // Server-initiated request (elicitation/sampling): has method + id.
    if (msg.method !== undefined && msg.id !== undefined && msg.id !== null) {
      void this.handleServerRequest(msg.id, msg.method, msg.params);
      return;
    }
    // Server notification (method, no id).
    if (msg.method !== undefined && (msg.id === undefined || msg.id === null)) {
      this.handleServerNotification(msg.method, msg.params);
      return;
    }
    // Response with no id we can't correlate — ignore.
    if (msg.id === undefined || msg.id === null) {
      return;
    }
    const p = this.pending.get(msg.id);
    if (!p) return;
    this.pending.delete(msg.id);
    if (msg.error) {
      const err = new Error(`MCP error ${msg.error.code}: ${msg.error.message}`) as Error & { code?: number | undefined };
      err.code = msg.error.code;
      p.reject(err);
    } else {
      p.resolve(msg.result);
    }
  }

  /** Answer an InputRequiredResult's inputRequests. Returns the retry extras,
   * or null when this client cannot fulfill a requested method. */
  private async fulfillInputRequired(
    toolName: string,
    result: {
      inputRequests?: Record<string, { method?: string | undefined; params?: unknown | undefined }> | undefined;
      requestState?: string | undefined;
    },
  ): Promise<Record<string, unknown> | null> {
    const requests = result.inputRequests;
    if (!requests || typeof requests !== "object") return null;
    const inputResponses: Record<string, unknown> = {};
    for (const [key, input] of Object.entries(requests)) {
      const method = input?.method;
      if (method === "elicitation/create") {
        if (!this.serverRequestHandler) return null;
        inputResponses[key] = await this.serverRequestHandler(this.serverName, method, input.params);
        continue;
      }
      if (method === "roots/list") {
        inputResponses[key] = { roots: this.clientRoots ?? [] };
        continue;
      }
      return null;
    }
    const extra: Record<string, unknown> = { inputResponses };
    if (typeof result.requestState === "string") extra.requestState = result.requestState;
    void toolName;
    return extra;
  }

  /** Handle a server-initiated request (elicitation/create or
   * sampling/createMessage). The response is sent back as a JSON-RPC
   * result/error on the same transport. */
  protected async handleServerRequest(id: number | string, method: string, params: unknown): Promise<void> {
    // `sendFrame` is typed for requests, but both transports serialize the
    // envelope verbatim — so we cast a JSON-RPC response to the request type
    // to reuse the same write path.
    const respond = (result: unknown, error?: { code: number; message: string }) => {
      const resp = error ? ({ jsonrpc: "2.0", id, error } as unknown as JsonRpcRequest) : ({ jsonrpc: "2.0", id, result } as unknown as JsonRpcRequest);
      try {
        this.sendFrame(resp);
      } catch {
        /* best-effort */
      }
    };
    if (method === "roots/list" && this.clientRoots) {
      respond({ roots: this.clientRoots });
      return;
    }
    if (method === "sampling/createMessage") {
      respond(null, { code: -32601, message: "method not found" });
      return;
    }
    if (!this.serverRequestHandler) {
      respond(null, { code: -32601, message: "method not found" });
      return;
    }
    try {
      const result = await this.serverRequestHandler(this.serverName, method, params);
      respond(result);
    } catch (e) {
      respond(null, {
        code: -32603,
        message: (e as Error).message ?? "internal error",
      });
    }
  }

  protected failAllPending(err: Error): void {
    for (const [, p] of this.pending) p.reject(err);
    this.pending.clear();
  }

  /** Handle a server notification (method, no id). `notifications/*_list_changed`
   * re-list the affected server resources so mid-session adds/removes are
   * reflected, then fire the optional tools-changed handler for the consumer.
   * Any notification we do NOT act on internally is forwarded to the optional
   * notification handler (or ignored if none installed). */
  protected handleServerNotification(method: string, params?: unknown): void {
    if (method === "notifications/tools/list_changed") {
      void this.refreshTools()
        .then(() => this.toolsChangedHandler?.(this.serverName))
        .catch(() => undefined);
      return;
    }
    if (method === "notifications/resources/list_changed" && this.supportsResources) {
      // Refresh cache only — resources are exposed via mcp meta / @mcp:, not
      // per-resource FC tools, so no tool re-registration is needed.
      void this.refreshResources().catch(() => undefined);
      return;
    }
    if (method === "notifications/prompts/list_changed" && this.supportsPrompts) {
      // Refresh cache only — prompts are slash + mcp meta, not FC tools.
      void this.refreshPrompts().catch(() => undefined);
      return;
    }
    // Not internally handled → forward to the consumer's notification handler.
    this.notificationHandler?.(this.serverName, method, params);
  }

  /** Connect negotiation entry point. Subclasses call this once the transport
   * is up. Forced-stateless configs skip the handshake; auto mode runs the
   * legacy `initialize` first — servers of every earlier revision see what they
   * always saw — and only a server that rejects it is probed with
   * `server/discover`. */
  protected async handshakeAndDiscover(): Promise<void> {
    if (this.protocolMode === "stateless") {
      await this.discoverStateless(this.startupTimeoutMs);
      await this.discoverLists();
      return;
    }
    try {
      await this.initializeLegacy();
    } catch (error) {
      const rejection = classifyInitializeRejection(error);
      if (rejection === undefined) throw error;
      // A rejection is the only sign a stateless-only server gives. Probe
      // with server/discover on the same connection — a legacy server that
      // ignores unknown requests must not hold up the error, so the probe is
      // bounded tighter than startup unless the rejection proved stateless.
      const probeMs = rejection === "stateless" ? this.startupTimeoutMs : Math.min(this.startupTimeoutMs, 10_000);
      try {
        await this.discoverStateless(probeMs);
      } catch (discoverError) {
        const answered = typeof (discoverError as { code?: unknown | undefined })?.code === "number";
        if (rejection === "stateless" && !answered) throw discoverError;
        const message = rejection === "stateless" && answered ? (discoverError as Error).message : (error as Error).message;
        throw new McpInitializeRejectedError(message, rejection, discoverError);
      }
    }
    await this.discoverLists();
  }

  /** The standard `initialize` handshake of the stateful revisions. */
  private async initializeLegacy(): Promise<void> {
    const startup = { timeoutMs: this.startupTimeoutMs };
    // Re-negotiate on every (re)connect: initialize itself carries no header.
    this.protocolVersion = null;
    this.statelessMode = false;
    const init = (await this.request(
      "initialize",
      {
        protocolVersion: this.offeredProtocolVersion,
        capabilities: this.advertisedCapabilities(),
        clientInfo: { name: "codepilot", version: "2.0.0" },
      },
      startup,
    )) as {
      protocolVersion?: unknown | undefined;
      serverInfo?: { name: string; version?: string | undefined } | undefined;
      capabilities?: { resources?: unknown | undefined; prompts?: unknown | undefined } | undefined;
      instructions?: unknown | undefined;
    };
    this.protocolVersion = negotiateProtocolVersion(init.protocolVersion);
    if (init.serverInfo) this.serverInfo = init.serverInfo;
    this.supportsResources = Boolean(init.capabilities?.resources);
    this.supportsPrompts = Boolean(init.capabilities?.prompts);
    if (typeof init.instructions === "string" && init.instructions.trim()) {
      this.instructions = sanitizeUntrustedMcpText(init.instructions.trim());
    } else {
      this.instructions = null;
    }

    // notifications/initialized: notification → no id, no response.
    this.notify("notifications/initialized", {});
  }

  /** Speak the stateless revision: no handshake — `server/discover` tells what
   * the server offers, and every later request redeclares the client in `_meta`. */
  private async discoverStateless(timeoutMs: number): Promise<void> {
    this.statelessMode = true;
    this.protocolVersion = MCP_STATELESS_PROTOCOL_VERSION;
    const raw = await this.request("server/discover", undefined, { timeoutMs });
    const result = validateDiscoverResult(raw);
    if (!result.supportedVersions.includes(MCP_STATELESS_PROTOCOL_VERSION)) {
      throw new Error(`MCP server supports none of this client's protocol versions: ${result.supportedVersions.join(", ")}`);
    }
    if (result.serverInfo) this.serverInfo = result.serverInfo;
    this.supportsResources = Boolean(result.capabilities.resources);
    this.supportsPrompts = Boolean(result.capabilities.prompts);
    if (typeof result.instructions === "string" && result.instructions.trim()) {
      this.instructions = sanitizeUntrustedMcpText(result.instructions.trim());
    } else {
      this.instructions = null;
    }
    this.statelessToolsListChanged = result.capabilities.tools?.listChanged === true;
  }

  /** Whether the server (stateless revision) announced tools.listChanged —
   * its list changes arrive only on a subscriptions/listen stream. */
  private statelessToolsListChanged = false;

  /** Capability-probed list discovery shared by both revisions. */
  private async discoverLists(): Promise<void> {
    await this.refreshTools();
    if (this.supportsResources) await this.refreshResources().catch(() => undefined);
    if (this.supportsPrompts) await this.refreshPrompts().catch(() => undefined);
    if (this.statelessMode && this.statelessToolsListChanged) {
      this.listenStopped = false;
      const generation = ++this.listenGeneration;
      void this.toolChangeListenLoop(generation);
    }
  }

  /** Delays before reopening a subscriptions/listen stream that ended, by the
   * number of ends in a row. A stream open longer than the last delay resets
   * the count; after the last delay, tool changes are not followed until the
   * next connect. */
  private static readonly LISTEN_RETRY_DELAYS_MS = [1_000, 5_000, 30_000];

  /** Stateless servers deliver notifications only on an open
   * subscriptions/listen stream. Keep one open for the connection's lifetime,
   * reopen it when it ends, and refresh the tools after reopening: changes in
   * between were missed. */
  private async toolChangeListenLoop(generation: number): Promise<void> {
    const delays = BaseJsonRpcClient.LISTEN_RETRY_DELAYS_MS;
    const lastDelay = delays[delays.length - 1]!;
    let ends = 0;
    const current = () => !this.listenStopped && this.listenGeneration === generation;
    for (let opened = 0; current(); opened++) {
      const openedAt = Date.now();
      try {
        await this.request("subscriptions/listen", { notifications: { toolsListChanged: true } }, { timeoutMs: Number.POSITIVE_INFINITY });
      } catch {
        // A failed subscription is reopened below, like one that ended.
      }
      if (!current()) return;
      ends = Date.now() - openedAt > lastDelay ? 1 : ends + 1;
      const delay = delays[ends - 1];
      if (delay === undefined) return;
      if (opened >= 0) {
        // Any gap between streams may have missed a change; resynchronize.
        void this.refreshTools()
          .then(() => this.toolsChangedHandler?.(this.serverName))
          .catch(() => undefined);
      }
      await new Promise((r) => setTimeout(r, delay));
    }
  }

  /** End the subscriptions/listen reopen loop. Transports call this from
   * stop(); the in-flight stream request dies with the connection. */
  protected stopToolChangeListener(): void {
    this.listenStopped = true;
    this.listenGeneration += 1;
  }

  /** Follow `nextCursor` pages until exhausted or safety caps hit. */
  private async listAllPages<T>(method: string, key: string): Promise<T[]> {
    const startup = { timeoutMs: this.startupTimeoutMs };
    const out: T[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MCP_LIST_MAX_PAGES; page++) {
      const params: Record<string, unknown> = {};
      if (cursor !== undefined) params.cursor = cursor;
      const res = (await this.request(method, params, startup)) as Record<string, unknown>;
      const batch = Array.isArray(res[key]) ? (res[key] as T[]) : [];
      for (const item of batch) {
        out.push(item);
        if (out.length >= MCP_LIST_MAX_ITEMS) return out;
      }
      const next = res.nextCursor;
      if (typeof next !== "string" || next.length === 0) break;
      cursor = next;
    }
    return out;
  }

  private async refreshTools(): Promise<void> {
    type RawTool = {
      name: string;
      description?: string | undefined;
      inputSchema?: Record<string, unknown> | undefined;
      outputSchema?: Record<string, unknown> | undefined;
      annotations?:
        | {
            readOnlyHint?: unknown | undefined;
            destructiveHint?: unknown | undefined;
            idempotentHint?: unknown | undefined;
            openWorldHint?: unknown | undefined;
          }
        | undefined;
    };
    const raw = await this.listAllPages<RawTool>("tools/list", "tools");
    const headers = new Map<string, ToolHeaderBinding[]>();
    const mirror = this.statelessMode && this.supportsHeaderMirroring();
    const tools: McpToolDescriptor[] = [];
    for (const t of raw) {
      const schema = t.inputSchema ?? { type: "object", properties: {} };
      if (mirror) {
        // Servers may reject calls whose mirrored headers would be malformed,
        // so tools with invalid annotations are unusable over HTTP.
        const checked = toolHeaderBindings(schema);
        if (checked.kind === "invalid") {
          process.stderr.write(`[mcp:${this.serverName}] tool "${t.name}" dropped: ${checked.reason}
`);
          continue;
        }
        if (checked.bindings.length > 0) headers.set(t.name, checked.bindings);
      }
      tools.push({
        server: this.serverName,
        name: t.name,
        description: t.description ?? "",
        inputSchema: schema,
        ...(t.outputSchema && typeof t.outputSchema === "object" ? { outputSchema: t.outputSchema } : {}),
        annotations: pickBoolHints(t.annotations),
      });
    }
    this.toolHeaders = headers;
    this.tools = tools;
  }

  private async refreshResources(): Promise<void> {
    type RawRes = {
      uri: string;
      name: string;
      description?: string | undefined;
      mimeType?: string | undefined;
    };
    const raw = await this.listAllPages<RawRes>("resources/list", "resources");
    this.resources = raw.map((r) => ({
      server: this.serverName,
      uri: r.uri,
      name: r.name,
      description: r.description,
      mimeType: r.mimeType,
    }));
  }

  private async refreshPrompts(): Promise<void> {
    type RawPrompt = {
      name: string;
      description?: string | undefined;
      arguments?:
        | Array<{
            name: string;
            description?: string | undefined;
            required?: boolean | undefined;
          }>
        | undefined;
    };
    const raw = await this.listAllPages<RawPrompt>("prompts/list", "prompts");
    this.prompts = raw.map((p) => ({
      server: this.serverName,
      name: p.name,
      description: p.description,
      arguments: p.arguments,
    }));
  }
}
