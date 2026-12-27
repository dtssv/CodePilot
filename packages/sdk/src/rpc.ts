// Typed RPC client for embedding CodePilot over the wire protocol.
// Composes the generated wire facade with connection, handshake, reverse
// requests, and event subscription into one curated session-centric surface.
// Admin/UI methods (marketplace, MCP management, git, config) stay outside:
// this surface is for embedding agents, and additions are easier than
// retractions.

import { normalizePermissionResolution } from "@codepilot/contracts/permissionResolution.js";
import type { PermissionResolution } from "@codepilot/contracts/permissions.js";
import { Peer, PROTOCOL_VERSION } from "@codepilot/protocol/rpc";
import { WireClient } from "@codepilot/protocol/wire-client";
import type { InitializeResult } from "@codepilot/protocol/wire-types";
import { installClientWireValidation } from "@codepilot/protocol/wire-validation";
import { WebSocketTransport } from "@codepilot/protocol/ws";

/** Params/results derive from the generated wire client itself, so a schema
 * drift that changes a payload breaks THIS package's compile — never a
 * consumer at runtime. */
type WireMethod<K extends keyof WireClient> = WireClient[K] extends (params: infer P) => infer R ? (params: P) => R : never;
type ParamsOf<K extends keyof WireClient> = Parameters<WireMethod<K>>[0];
type ResultOf<K extends keyof WireClient> = Awaited<ReturnType<WireMethod<K>>>;

/** Transport-agnostic injection point: tests (and non-ws embedders) supply
 * their own peer; production uses the websocket path in {@link connectRpc}. */
export interface RpcPeerFactory {
  createPeer(): Promise<{ peer: Peer; close(): void }>;
}

export interface PermissionWireRequest {
  requestId: string;
  toolName: string;
  input: unknown;
  reason: string;
  preview?: string;
}

export type { PermissionResolution };

export interface RpcClientOptions {
  /** Reverse permission requests. Default: decline everything — a daemon must
   * never hang on an unattended client, and approval is an explicit opt-in. */
  onPermissionRequest?: (req: PermissionWireRequest) => Promise<PermissionResolution> | PermissionResolution;
  /** Reverse interactive questions. Default: abort the question. */
  onAskUser?: (req: unknown) => Promise<{ answers: unknown }> | { answers: unknown };
  /** Advertise interactive prompt capability in the handshake. Set when the
   * client genuinely services question/request. */
  interactivePrompts?: boolean;
  clientInfo?: { name: string; version: string };
  /** Injected peer factory. Absent → websocket connect in connectRpc. */
  peerFactory?: RpcPeerFactory;
}

type EventHandler = (event: unknown) => void;

/**
 * Curated typed client over the wire protocol. Method coverage is the stable
 * agent-embedding surface; the generated `WireClient` underneath guarantees
 * params/results drift with the schema at compile time, not at runtime.
 */
export class RpcClient {
  private readonly wire: WireClient;
  private readonly peer: Peer;
  private readonly closeTransport: () => void;
  private readonly eventHandlers = new Map<string, Set<EventHandler>>();
  private initResult: InitializeResult | undefined;
  private eventCursors = new Map<string, { instanceId: string; seq: number }>();

  private constructor(peer: Peer, closeTransport: () => void) {
    this.peer = peer;
    this.closeTransport = closeTransport;
    this.wire = new WireClient({
      request: <TParams, TResult>(method: string, params: TParams): Promise<TResult> => peer.request<TParams, TResult>(method, params),
    });
    peer.onNotification("event", (p: unknown) => {
      const { sessionId, event, seq, instanceId } = p as {
        sessionId: string;
        event: unknown;
        seq?: number;
        instanceId?: string;
      };
      if (typeof seq === "number" && typeof instanceId === "string" && instanceId.length > 0) {
        this.eventCursors.set(sessionId, { instanceId, seq });
      }
      for (const h of this.eventHandlers.get(sessionId) ?? []) h(event);
    });
  }

  static async connect(opts: RpcClientOptions & { peerFactory: RpcPeerFactory }): Promise<RpcClient>;
  static async connect(opts: RpcClientOptions & { url: string; token?: string; cwd?: string }): Promise<RpcClient>;
  static async connect(
    opts: RpcClientOptions & {
      url?: string;
      token?: string;
      cwd?: string;
      peerFactory?: RpcPeerFactory;
    },
  ): Promise<RpcClient> {
    let peer: Peer;
    let closeTransport: () => void;
    if (opts.peerFactory) {
      const made = await opts.peerFactory.createPeer();
      peer = made.peer;
      closeTransport = made.close;
    } else {
      if (!opts.url) throw new Error("connectRpc needs either a url or a peerFactory");
      const { WebSocket } = await import("ws");
      const u = new URL(opts.url);
      if (opts.token) u.searchParams.set("token", opts.token);
      const socket = new WebSocket(u.toString());
      await new Promise<void>((resolve, reject) => {
        socket.once("open", () => resolve());
        socket.once("error", (e: Error) => reject(e));
      });
      peer = new Peer({ transport: new WebSocketTransport(socket) });
      closeTransport = () => socket.close();
    }
    installClientWireValidation(peer);
    const client = new RpcClient(peer, closeTransport);
    client.installReverseHandlers(opts);
    client.initResult = await client.wire.initialize({
      protocolVersion: PROTOCOL_VERSION,
      cwd: opts.cwd,
      clientInfo: opts.clientInfo ?? { name: "codepilot-sdk", version: "1" },
      clientCapabilities: {
        interactivePrompts: opts.interactivePrompts ?? Boolean(opts.onAskUser),
      },
    } as never);
    return client;
  }

  private installReverseHandlers(opts: RpcClientOptions): void {
    this.peer.onRequest("permission/request", async (p: unknown) => {
      if (!opts.onPermissionRequest) return { decision: "deny" };
      const answer = normalizePermissionResolution(await opts.onPermissionRequest(p as PermissionWireRequest));
      if (answer.abortTurn) return { decision: "abort" };
      return {
        decision: answer.decision,
        ...(answer.feedback !== undefined ? { feedback: answer.feedback } : {}),
      };
    });
    this.peer.onRequest("question/request", async (p: unknown) => {
      if (!opts.onAskUser) return { answers: null };
      return opts.onAskUser(p);
    });
  }

  /** Server capabilities captured at handshake: feature presence is
   * per-connection state because a reconnect can land on a different build. */
  get capabilities(): InitializeResult["capabilities"] | undefined {
    return this.initResult?.capabilities;
  }

  /** Subscribe to one session's event stream. Returns the unsubscribe. */
  onSessionEvent(sessionId: string, handler: EventHandler): () => void {
    let set = this.eventHandlers.get(sessionId);
    if (!set) {
      set = new Set();
      this.eventHandlers.set(sessionId, set);
    }
    set.add(handler);
    return () => {
      set.delete(handler);
      if (set.size === 0) this.eventHandlers.delete(sessionId);
    };
  }

  // --- Session lifecycle -------------------------------------------------
  sessionNew(params: ParamsOf<"sessionNew">): Promise<ResultOf<"sessionNew">> {
    return this.wire.sessionNew(params);
  }
  sessionResume(params: ParamsOf<"sessionResume">): Promise<ResultOf<"sessionResume">> {
    return this.wire.sessionResume(params);
  }
  sessionList(params: ParamsOf<"sessionList">): Promise<ResultOf<"sessionList">> {
    return this.wire.sessionList(params);
  }
  sessionHistory(params: ParamsOf<"sessionHistory">): Promise<ResultOf<"sessionHistory">> {
    return this.wire.sessionHistory(params);
  }
  sessionEventsSince(params: ParamsOf<"sessionEventsSince">): Promise<ResultOf<"sessionEventsSince">> {
    return this.wire.sessionEventsSince(params).then((res) => {
      this.eventCursors.set(params.sessionId, {
        instanceId: res.instanceId,
        seq: res.currentSeq,
      });
      return res;
    });
  }

  eventCursor(sessionId: string): { instanceId: string; seq: number } | undefined {
    return this.eventCursors.get(sessionId);
  }
  sessionExport(params: ParamsOf<"sessionExport">): Promise<ResultOf<"sessionExport">> {
    return this.wire.sessionExport(params);
  }

  // --- Interaction ---------------------------------------------------------
  promptSend(params: ParamsOf<"promptSend">): Promise<ResultOf<"promptSend">> {
    return this.wire.promptSend(params);
  }
  promptCancel(params: ParamsOf<"promptCancel">): Promise<ResultOf<"promptCancel">> {
    return this.wire.promptCancel(params);
  }
  promptResume(params: ParamsOf<"promptResume">): Promise<ResultOf<"promptResume">> {
    return this.wire.promptResume(params);
  }
  permissionRespond(params: ParamsOf<"permissionRespond">): Promise<ResultOf<"permissionRespond">> {
    return this.wire.permissionRespond(params);
  }
  questionRespond(params: ParamsOf<"questionRespond">): Promise<ResultOf<"questionRespond">> {
    return this.wire.questionRespond(params);
  }

  // --- Branch / rewind -------------------------------------------------------
  sessionHistoryBranchTree(params: ParamsOf<"sessionHistoryBranchTree">): Promise<ResultOf<"sessionHistoryBranchTree">> {
    return this.wire.sessionHistoryBranchTree(params);
  }
  sessionHistoryBranch(params: ParamsOf<"sessionHistoryBranch">): Promise<ResultOf<"sessionHistoryBranch">> {
    return this.wire.sessionHistoryBranch(params);
  }
  sessionHistoryFork(params: ParamsOf<"sessionHistoryFork">): Promise<ResultOf<"sessionHistoryFork">> {
    return this.wire.sessionHistoryFork(params);
  }
  sessionHistoryRewind(params: ParamsOf<"sessionHistoryRewind">): Promise<ResultOf<"sessionHistoryRewind">> {
    return this.wire.sessionHistoryRewind(params);
  }

  close(): void {
    this.eventHandlers.clear();
    this.closeTransport();
  }
}

export type { InitializeResult };
