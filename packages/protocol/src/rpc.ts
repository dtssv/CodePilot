/**
 * Minimal JSON-RPC 2.0 over NDJSON (one JSON document per `\n`-terminated line).
 * `Peer` exposes request/notify/onRequest/onNotification over
 * `transport.write`/`readLine`; reverse requests correlate by `id`, reject on end/cancel.
 */

/**
 * The CodePilot headless-protocol version advertised in `initialize`. Defined
 * in this dependency-free module (not server.ts) so the Node server and browser
 * clients — which can only import `@codepilot/protocol/rpc` — share one value.
 *
 * Negotiation uses {@link PROTOCOL_VERSION_MIN}/{@link PROTOCOL_VERSION_MAX}:
 * a client version inside the inclusive range is accepted; outside it is
 * rejected (major mismatch for the current integer scheme).
 */
export const PROTOCOL_VERSION = 1;
/** Additive-change counter within the current major. Bumping the minor never
 * breaks older clients: every minor change is an optional field, an optional
 * capability, or a new event type a client may simply not use. The minor is
 * informational — fine-grained gating uses the capabilities `features` map.
 * History: 0 = initial handshake; 1 = capabilities.features. */
export const PROTOCOL_MINOR = 1;
/** Inclusive lower bound of versions this server will speak. */
export const PROTOCOL_VERSION_MIN = 1;
/** Inclusive upper bound of versions this server will speak: MIN stays 1
 * (v1 clients keep working) and MAX tracks the preferred version, so the
 * window is N-1 by construction. Within a major, gating uses the capabilities
 * `features` map, never the version number. */
export const PROTOCOL_VERSION_MAX = 1;

export interface ProtocolVersionRange {
  min: number;
  max: number;
}

export type ProtocolNegotiateOk = { ok: true; version: number };
export type ProtocolNegotiateErr = {
  ok: false;
  reason: string;
  supported: ProtocolVersionRange;
};

/** Negotiate a client-advertised protocol version against this server's range. */
export function negotiateProtocolVersion(clientVersion: unknown): ProtocolNegotiateOk | ProtocolNegotiateErr {
  const supported = { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX };
  if (typeof clientVersion !== "number" || !Number.isInteger(clientVersion) || clientVersion < 0) {
    return {
      ok: false,
      reason: `Unsupported protocol version: ${String(clientVersion)}`,
      supported,
    };
  }
  // Integer scheme: each bump is a major. Accept only versions inside [min, max].
  if (clientVersion < supported.min || clientVersion > supported.max) {
    return {
      ok: false,
      reason: `Unsupported protocol version: ${clientVersion}`,
      supported,
    };
  }
  return { ok: true, version: clientVersion };
}

/**
 * Feature keys a server may advertise in `capabilities.features`. A missing
 * key means UNSUPPORTED — never infer support from the server version string,
 * because a backport build can carry a feature without the version line that
 * introduced it. Clients add their required keys here as they start gating.
 */
export const FEATURE_KEYS = [
  "task",
  "team",
  "teamIsolation",
  "backgroundSubagents",
  "goalLoops",
  "hooks",
  "mcp",
  "inlineCompletion",
  "terminal",
  "workspaceWatch",
  "memoryWrite",
  "sessionCompactionDomain",
] as const;
export type FeatureKey = (typeof FEATURE_KEYS)[number];

/**
 * Capability keys a client may declare in initialize `clientCapabilities`.
 * Unlike server features, absence does NOT mean unsupported — pre-capability
 * clients must keep working unchanged, so only an explicit `false` narrows
 * server behavior:
 * - `interactivePrompts`: the client implements permission/question reverse
 *   requests. Explicitly false for headless automation; prompts skip such
 *   connections, and a prompt with no capable holder fails closed instead of
 *   hanging unanswered.
 */
export const CLIENT_CAPABILITY_KEYS = ["interactivePrompts"] as const;
export type ClientCapabilityKey = (typeof CLIENT_CAPABILITY_KEYS)[number];

/** True unless the connection explicitly opted out of interactive prompts. */
export function clientAcceptsPrompts(caps: Record<string, boolean> | undefined): boolean {
  return caps?.interactivePrompts !== false;
}

/** True when the initialize result advertises a feature. Absent key, absent
 * map, or a pre-features server (minor 0) all mean unsupported — the safe
 * direction for a new client talking to an old server. */
export function featureSupported(
  init:
    | {
        capabilities?: { features?: Record<string, boolean> | undefined } | undefined;
      }
    | null
    | undefined,
  feature: FeatureKey,
): boolean {
  return init?.capabilities?.features?.[feature] === true;
}

/** The subset of `required` the server does not support — empty when the
 * client can use everything it asked for. */
export function missingFeatures(
  init:
    | {
        capabilities?: { features?: Record<string, boolean> | undefined } | undefined;
      }
    | null
    | undefined,
  required: readonly FeatureKey[],
): FeatureKey[] {
  return required.filter((f) => !featureSupported(init, f));
}

export type JsonRpcId = number | string;

export interface JsonRpcRequest<P = unknown> {
  jsonrpc: "2.0";
  id: JsonRpcId;
  method: string;
  params?: P | undefined;
}

export interface JsonRpcNotification<P = unknown> {
  jsonrpc: "2.0";
  method: string;
  params?: P | undefined;
}

export interface JsonRpcSuccess<R = unknown> {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result: R;
}

export interface JsonRpcError {
  jsonrpc: "2.0";
  /** `null` per JSON-RPC 2.0 §5.1 when the id can't be determined (e.g. parse error). */
  id: JsonRpcId | null;
  error: { code: number; message: string; data?: unknown | undefined };
}

export type JsonRpcMessage = JsonRpcRequest | JsonRpcNotification | JsonRpcSuccess | JsonRpcError;

export const JSON_RPC_VERSION = "2.0" as const;

// Standard JSON-RPC error codes (https://www.jsonrpc.org/specification).
export const ErrorCode = {
  ParseError: -32700,
  InvalidRequest: -32600,
  MethodNotFound: -32601,
  InvalidParams: -32602,
  InternalError: -32603,
  // Application-defined range: -32000 to -32099
  // -32004 (own value): sharing -32602 collided with InvalidParams semantics —
  // a params-shape rejection and a version rejection were indistinguishable to
  // programmatic handlers. Safe to change: the error only fires when versions
  // already mismatch, so no compatible peer ever parses it.
  ProtocolVersionMismatch: -32004,
  SessionNotFound: -32000,
  PermissionDenied: -32001,
  /** The session's write lease is held by a live process. The error `data`
   * carries the owner's attach info ({ pid, url, token }) so the client can
   * attach to the holding daemon as a subscriber or re-open read-only. */
  SessionLocked: -32002,
  /** Handshake failed: the client required features the server does not
   * advertise. The error `data` carries `{ missing: string[] }`. */
  MissingCapabilities: -32003,
  /** The peer already has the maximum number of request handlers in flight.
   * Rejected explicitly so overload cannot queue unbounded input in memory. */
  ServerBusy: -32005,
} as const;

/** Structured error thrown / sent over the wire. */
export class RpcError extends Error {
  override readonly name = "RpcError";
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
  }
  toWire(id: JsonRpcId | null): JsonRpcError {
    return {
      jsonrpc: JSON_RPC_VERSION,
      id,
      error: { code: this.code, message: this.message, data: this.data },
    };
  }
}

/** Abstraction over the byte stream — swappable for tests. */
export interface RpcTransport {
  /** Write exactly one NDJSON line (no trailing newline expected in `line`). */
  write(line: string): Promise<void> | void;
  /**
   * Read the next NDJSON line, or `null` when the remote end closed cleanly.
   * Implementations should skip empty lines and strip the trailing `\n`.
   */
  readLine(): Promise<string | null> | string | null;
  /** Optional close hook for graceful shutdown. */
  close?(): Promise<void> | void;
}

/** Handler for a remote request (the peer is asking us to do something). */
export type RequestHandler<P = unknown, R = unknown> = (params: P, ctx: RequestContext) => Promise<R> | R;

export interface RequestContext {
  /** The JSON-RPC id of the incoming request (handy for permission flows). */
  readonly id: JsonRpcId;
}

/** Handler for an inbound notification (no reply expected). */
export type NotificationHandler<P = unknown> = (params: P, ctx: RequestContext) => Promise<void> | void;

/**
 * Optional protocol-schema validation hooks. Kept dependency-free in this
 * module so schema-aware callers can install them without pulling Zod/core
 * into browser transports.
 */
export interface RpcWireValidator {
  /** Validate incoming request params (reverse requests included). */
  validateRequestParams?(method: string, params: unknown): void;
  /** Validate incoming/outgoing notification params. */
  validateNotificationParams?(method: string, params: unknown): void;
  /** Validate a response result (both client receive and server send). */
  validateResult?(method: string, result: unknown): void;
}

export interface PeerOptions {
  transport: RpcTransport;
  /**
   * Whether to log wire errors to stderr. Defaults to true. Disable in tests.
   */
  debug?: boolean | undefined;
  /** Custom logger; defaults to `console.error`. */
  logger?: ((msg: string, err?: unknown) => void) | undefined;
  /** Optional runtime payload validator used on every boundary crossing. */
  validator?: RpcWireValidator | undefined;
}

/**
 * A JSON-RPC 2.0 peer. Build two of them around the same transport pair (or a
 * loopback mock) for tests, or wrap `process.stdin` / `process.stdout` for the
 * real CLI.
 */
export class Peer {
  private readonly transport: RpcTransport;
  private readonly debug: boolean;
  private readonly log: (msg: string, err?: unknown) => void;
  private readonly requestHandlers = new Map<string, RequestHandler<unknown, unknown>>();
  private readonly notificationHandlers = new Map<string, NotificationHandler<unknown>>();
  private readonly pending = new Map<JsonRpcId, { resolve: (v: unknown) => void; reject: (e: unknown) => void; method: string }>();
  private nextId = 1;
  private closed = false;
  private validator: RpcWireValidator | undefined;
  /** Public so tests can await the loop's termination. */
  readonly loopDone: Promise<void>;

  constructor(opts: PeerOptions) {
    this.transport = opts.transport;
    this.debug = opts.debug ?? false;
    this.validator = opts.validator;
    this.log =
      opts.logger ??
      ((msg, err) => {
        if (this.debug) console.error(`[rpc] ${msg}`, err ?? "");
      });
    this.loopDone = this.runLoop();
  }

  /** Install/replace runtime payload validation (or clear it with undefined). */
  setWireValidator(validator: RpcWireValidator | undefined): void {
    this.validator = validator;
  }

  /** Register a remote-call handler. Replaces any previous one for the method. */
  onRequest<P, R>(method: string, handler: RequestHandler<P, R>): void {
    this.requestHandlers.set(method, handler as RequestHandler<unknown, unknown>);
  }

  /** Register a notification handler. */
  onNotification<P>(method: string, handler: NotificationHandler<P>): void {
    this.notificationHandlers.set(method, handler as NotificationHandler<unknown>);
  }

  /** Remove a registered handler (mainly for tests). */
  off(method: string): void {
    this.requestHandlers.delete(method);
    this.notificationHandlers.delete(method);
  }

  /** Send a request, await the response. */
  async request<P, R>(method: string, params?: P): Promise<R> {
    try {
      this.validator?.validateRequestParams?.(method, params);
    } catch (err) {
      if (err instanceof RpcError) throw err;
      throw new RpcError(ErrorCode.InvalidParams, err instanceof Error ? err.message : String(err));
    }
    const id = this.allocId();
    const wire: JsonRpcRequest<P> = {
      jsonrpc: JSON_RPC_VERSION,
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    };
    const promise = new Promise<R>((resolve, reject) => {
      this.pending.set(id, {
        resolve: (v) => resolve(v as R),
        reject,
        method,
      });
    });
    try {
      await this.sendWire(wire);
    } catch (err) {
      // A transport-level write failure means no request was sent; do not leak
      // its response waiter in `pending` until process shutdown.
      this.pending.delete(id);
      // The caller only ever sees the write failure, not this deferred response
      // promise. If the peer closes concurrently, do not let that invisible
      // promise become an unhandled rejection.
      void promise.catch(() => undefined);
      throw err;
    }
    return promise;
  }

  /** Send a one-way notification (no response expected). */
  async notify<P>(method: string, params?: P): Promise<void> {
    try {
      this.validator?.validateNotificationParams?.(method, params);
    } catch (err) {
      if (err instanceof RpcError) throw err;
      throw new RpcError(ErrorCode.InvalidParams, err instanceof Error ? err.message : String(err));
    }
    const wire: JsonRpcNotification<P> = {
      jsonrpc: JSON_RPC_VERSION,
      method,
      ...(params !== undefined ? { params } : {}),
    };
    await this.sendWire(wire);
  }

  /** Reject every pending request and stop the read loop. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const err = new RpcError(ErrorCode.InternalError, "peer closed");
    for (const [, pending] of this.pending) pending.reject(err);
    this.pending.clear();
    await this.transport.close?.();
    await this.loopDone.catch(() => {
      /* swallow — already settled */
    });
  }

  // ----- internals -----

  private allocId(): JsonRpcId {
    // Avoid clashing with `null` reserved for "unknown id" error replies.
    return this.nextId++;
  }

  private async sendWire(msg: JsonRpcMessage): Promise<void> {
    try {
      await this.transport.write(`${JSON.stringify(msg)}\n`);
    } catch (err) {
      this.log("write failed", err);
      throw err;
    }
  }

  private async runLoop(): Promise<void> {
    try {
      while (!this.closed) {
        let line: string | null;
        try {
          const raw = await this.transport.readLine();
          line = raw;
        } catch (err) {
          this.log("read failed", err);
          // Fatal read error — emit a parse error for any pending ids? We
          // don't know which ids; just close gracefully.
          this.closed = true;
          const e = new RpcError(ErrorCode.InternalError, "transport read failed");
          for (const [, p] of this.pending) p.reject(e);
          this.pending.clear();
          return;
        }
        if (line === null) {
          // Remote closed.
          this.closed = true;
          const e = new RpcError(ErrorCode.InternalError, "peer disconnected");
          for (const [, p] of this.pending) p.reject(e);
          this.pending.clear();
          return;
        }
        if (line === "") continue; // tolerate stray empty lines
        // Dispatch concurrently rather than awaiting: a request handler that
        // blocks for a while (e.g. a long turn that issues reverse requests and
        // awaits their replies) must not stall the read loop, or those replies
        // could never be read — a deadlock. Responses are correlated by id, so
        // out-of-order completion is safe; reads stay serial.
        void this.dispatchLine(line).catch((err) => this.log("handleLine threw", err));
      }
    } catch (err) {
      this.log("loop crashed", err);
    }
  }

  /** In-flight request-handler dispatches. Bounded so a flood of expensive
   * requests cannot fan out into unbounded concurrent handler memory; excess
   * requests fail explicitly instead of queuing without bound. The bound
   * applies ONLY to request handling: response correlation and notifications
   * are non-blocking and must never wait behind stalled handlers — a handler
   * awaiting a reverse-request reply is unblocked by a response that bypasses
   * this gate entirely (deadlock-free by shape). */
  private dispatchInFlight = 0;
  private readonly dispatchHardCap = 64;

  private async dispatchLine(line: string): Promise<void> {
    let probe:
      | {
          id?: unknown | undefined;
          method?: unknown | undefined;
          result?: unknown | undefined;
          error?: unknown | undefined;
        }
      | undefined;
    let parseFailed = false;
    try {
      probe = JSON.parse(line) as typeof probe;
    } catch {
      parseFailed = true;
    }
    if (parseFailed) {
      await this.handleLine(line, undefined, true);
      return;
    }
    const isRequest = typeof probe?.method === "string" && probe.id !== undefined && !("result" in probe) && !("error" in probe);
    if (!isRequest) {
      await this.handleLine(line, probe as JsonRpcMessage | undefined);
      return;
    }
    if (this.dispatchInFlight >= this.dispatchHardCap) {
      const id = typeof probe?.id === "number" || typeof probe?.id === "string" ? probe.id : null;
      void this.sendWire(new RpcError(ErrorCode.ServerBusy, "server busy: too many in-flight requests").toWire(id)).catch((err) =>
        this.log("busy reply write failed", err),
      );
      return;
    }
    this.dispatchInFlight += 1;
    try {
      await this.handleLine(line, probe as JsonRpcMessage | undefined);
    } finally {
      this.dispatchInFlight -= 1;
    }
  }

  private async handleLine(line: string, parsed?: JsonRpcMessage, parseFailed = false): Promise<void> {
    let msg = parsed;
    if (parseFailed) {
      // Parse error → reply with id:null per JSON-RPC 2.0.
      await this.sendWire(
        new RpcError(ErrorCode.ParseError, "Parse error", {
          line: line.length > 200 ? `${line.slice(0, 200)}…` : line,
        }).toWire(null),
      );
      return;
    }
    if (msg === undefined) {
      try {
        msg = JSON.parse(line) as JsonRpcMessage;
      } catch {
        await this.sendWire(
          new RpcError(ErrorCode.ParseError, "Parse error", {
            line: line.length > 200 ? `${line.slice(0, 200)}…` : line,
          }).toWire(null),
        );
        return;
      }
    }
    if (!msg || typeof msg !== "object" || (msg as { jsonrpc?: unknown | undefined }).jsonrpc !== JSON_RPC_VERSION) {
      await this.sendWire(new RpcError(ErrorCode.InvalidRequest, "Invalid Request").toWire(null));
      return;
    }
    // Response → resolve a pending request.
    if ("result" in msg || "error" in msg) {
      const id = (msg as JsonRpcSuccess | JsonRpcError).id;
      if (id === null) return; // error reply for unknown request — nothing to do
      const pending = this.pending.get(id);
      if (!pending) return; // late response, ignore
      this.pending.delete(id);
      if ("error" in msg) {
        const e = msg.error;
        pending.reject(new RpcError(e.code, e.message, e.data));
      } else {
        try {
          this.validator?.validateResult?.(pending.method, msg.result);
        } catch (err) {
          pending.reject(
            err instanceof RpcError
              ? err
              : new RpcError(ErrorCode.InternalError, `invalid result for ${pending.method}: ${err instanceof Error ? err.message : String(err)}`),
          );
          return;
        }
        pending.resolve(msg.result);
      }
      return;
    }
    // Request or notification (must have `method`).
    const m = msg as JsonRpcRequest | JsonRpcNotification;
    if (typeof m.method !== "string") {
      const id = "id" in m ? (m.id as JsonRpcId) : null;
      await this.sendWire(new RpcError(ErrorCode.InvalidRequest, "Invalid Request").toWire(id));
      return;
    }
    const ctx: RequestContext = {
      id: ("id" in m ? (m.id as JsonRpcId) : 0) as JsonRpcId,
    };
    if ("id" in m && m.id !== undefined) {
      // Incoming request → we must reply.
      const handler = this.requestHandlers.get(m.method);
      if (!handler) {
        await this.sendWire(new RpcError(ErrorCode.MethodNotFound, `Method not found: ${m.method}`).toWire(m.id));
        return;
      }
      try {
        try {
          this.validator?.validateRequestParams?.(m.method, m.params);
        } catch (err) {
          if (err instanceof RpcError) throw err;
          throw new RpcError(ErrorCode.InvalidParams, err instanceof Error ? err.message : String(err));
        }
        const result = await handler(m.params, ctx);
        try {
          this.validator?.validateResult?.(m.method, result);
        } catch (err) {
          throw new RpcError(ErrorCode.InternalError, `invalid result for ${m.method}: ${err instanceof Error ? err.message : String(err)}`);
        }
        await this.sendWire({
          jsonrpc: JSON_RPC_VERSION,
          id: m.id,
          result,
        });
      } catch (err) {
        const wire =
          err instanceof RpcError ? err.toWire(m.id) : new RpcError(ErrorCode.InternalError, err instanceof Error ? err.message : String(err)).toWire(m.id);
        await this.sendWire(wire);
      }
      return;
    }
    // Notification — no reply. Invalid payloads are rejected fail-soft:
    // logged and dropped rather than handed to a handler.
    const handler = this.notificationHandlers.get(m.method);
    if (!handler) {
      this.log(`no notification handler for ${m.method}`);
      return;
    }
    try {
      this.validator?.validateNotificationParams?.(m.method, m.params);
    } catch (err) {
      this.log(`invalid notification ${m.method} rejected`, err);
      return;
    }
    try {
      await handler(m.params, ctx);
    } catch (err) {
      this.log(`notification ${m.method} threw`, err);
    }
  }
}

/** Stdline transport around `process.stdin` / `process.stdout`. */
export class StdioTransport implements RpcTransport {
  private closed = false;
  /** Input hit EOF — buffered lines are still drained before readLine reports null. */
  private inputEnded = false;
  private buffer = "";
  private waiter: ((line: string | null) => void) | null = null;
  private readonly onData: (chunk: Buffer | string) => void;
  private readonly onEnd: () => void;

  constructor(
    private readonly input: NodeJS.ReadableStream = process.stdin,
    private readonly output: NodeJS.WriteStream = process.stdout,
    inputLimits: { maxBufferedBytes?: number | undefined } = {},
  ) {
    this.maxBufferedInputBytes = inputLimits.maxBufferedBytes ?? 32 * 1024 * 1024;
    input.setEncoding?.("utf8");
    this.onData = (chunk) => this.handleChunk(chunk);
    this.onEnd = () => this.handleClose();
    input.on("data", this.onData);
    input.on("end", this.onEnd);
    input.on("close", this.onEnd);
  }

  /** Bytes accepted by the stream but not yet flushed — the backpressure
   * signal `output.write` alone never surfaces. */
  private pendingWriteBytes = 0;
  /** A wedged client must not pin unbounded server memory: past the hard cap
   * the transport closes as unhealthy rather than buffering forever. 32 MiB is
   * far beyond any healthy burst (event streams flush in milliseconds). */
  private readonly hardWriteCapBytes = 32 * 1024 * 1024;
  private drainWaiter: (() => void) | null = null;
  /** Bytes currently retained in the incomplete-input buffer. A peer that
   * never terminates a JSONL record cannot grow daemon memory without bound. */
  private bufferedInputBytes = 0;
  private readonly maxBufferedInputBytes: number;

  write(line: string): Promise<void> {
    if (this.closed) throw new Error("transport closed");
    this.pendingWriteBytes += Buffer.byteLength(line);
    if (this.pendingWriteBytes > this.hardWriteCapBytes) {
      this.close();
      throw new Error("transport write backpressure hard cap exceeded — client is not reading");
    }
    const saturated = !this.output.write(line, () => {
      // Node streams invoke the write callback when the chunk is flushed —
      // per-chunk accounting stays correct even when writes interleave.
      this.pendingWriteBytes = Math.max(0, this.pendingWriteBytes - Buffer.byteLength(line));
    });
    if (!saturated) return Promise.resolve();
    // Saturated: defer producers until the stream drains. Handlers are
    // dispatched concurrently, so a stalled write backpressures only its own
    // handler — the read loop never writes and keeps correlating responses.
    return new Promise<void>((resolve) => {
      const prev = this.drainWaiter;
      this.drainWaiter = () => {
        prev?.();
        resolve();
      };
      this.output.once("drain", () => {
        const w = this.drainWaiter;
        this.drainWaiter = null;
        w?.();
      });
    });
  }

  readLine(): Promise<string | null> {
    // Drain any complete line already in the buffer — even after close, so a
    // final piped batch of lines is fully processed before EOF is reported.
    const nl = this.buffer.indexOf("\n");
    if (nl >= 0) {
      const line = this.buffer.slice(0, nl);
      this.buffer = this.buffer.slice(nl + 1);
      this.bufferedInputBytes = Math.max(0, this.bufferedInputBytes - Buffer.byteLength(line) - 1);
      return Promise.resolve(line);
    }
    if (this.closed || this.inputEnded) return Promise.resolve(null);
    if (this.waiter) {
      return Promise.reject(new Error("readLine re-entered"));
    }
    return new Promise<string | null>((resolve) => {
      this.waiter = resolve;
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.buffer = "";
    this.bufferedInputBytes = 0;
    this.input.removeListener("data", this.onData);
    this.input.removeListener("end", this.onEnd);
    this.input.removeListener("close", this.onEnd);
    if (this.waiter) {
      this.waiter(null);
      this.waiter = null;
    }
  }

  private handleChunk(chunk: Buffer | string): void {
    const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    this.bufferedInputBytes += Buffer.byteLength(text);
    this.buffer += text;
    const nl = this.buffer.indexOf("\n");
    if (nl >= 0) {
      const line = this.buffer.slice(0, nl);
      this.buffer = this.buffer.slice(nl + 1);
      if (this.waiter) {
        const w = this.waiter;
        this.waiter = null;
        this.bufferedInputBytes = Math.max(0, this.bufferedInputBytes - Buffer.byteLength(line) - 1);
        w(line);
      } else {
        // Push back into buffer for the next readLine call. The waiter slot
        // can only hold one pending line at a time, but the SDK contract is
        // one-line-at-a-time and that's enforced by the caller.
        this.buffer = `${line}\n${this.buffer}`;
      }
    }
    if (this.bufferedInputBytes > this.maxBufferedInputBytes) {
      this.close();
    }
  }

  private handleClose(): void {
    // Mark EOF but keep the transport writable: the peer may still be
    // dispatching buffered lines whose responses must go out (one-shot pipes).
    this.inputEnded = true;
    const w = this.waiter;
    this.waiter = null;
    if (w) w(null);
  }
}
