/**
 * WebSocket transport + server.
 *
 * `@codepilot/core` is mocked (same fake session as server.test.ts) so these
 * tests exercise the real HTTP upgrade path, the real `ws` framing, and the
 * real access checks without touching a provider.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import type { IncomingMessage } from "node:http";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// --- Mock @codepilot/core -------------------------------------------------
type Listener = (e: unknown) => void;

class FakeSession {
  id: string;
  cwd: string;
  events: unknown[] = [];
  listeners = new Set<Listener>();
  disposeCount = 0;
  /** When true, last-client disconnect must NOT dispose (simulates in-flight prompt). */
  busy = false;
  static counter = 0;

  constructor(opts: { cwd: string; id?: string }) {
    this.id = opts.id ?? `ws-s${++FakeSession.counter}`;
    this.cwd = opts.cwd;
  }
  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  history = {
    getEvents: (): unknown[] => [...this.events],
    getHistory: (): unknown[] => [...this.events],
  };
  emit(e: unknown): void {
    this.events.push(e);
    for (const l of this.listeners) l(e);
  }
  private async runPrompt(
    text: string,
    _images?: unknown,
    _files?: unknown,
    opts?: {
      onAccepted?: (result: "started" | "queued" | "steered" | "rejected") => void;
    },
  ): Promise<"started"> {
    opts?.onAccepted?.("started");
    this.emit({
      type: "message",
      id: "m1",
      role: "assistant",
      content: [{ type: "text", text: `echo:${text}` }],
    });
    return "started";
  }
  turns = {
    prompt: (
      text: string,
      images?: unknown,
      files?: unknown,
      opts?: {
        onAccepted?: (result: "started" | "queued" | "steered" | "rejected") => void;
      },
    ): Promise<"started"> => this.runPrompt(text, images, files, opts),
    isBusy: (): boolean => this.busy,
  };
  followups = {
    listFollowUps: (): unknown[] => [],
    removeFollowUp: (): boolean => false,
    updateFollowUp: (): boolean => false,
    sendFollowUpNow: (): Promise<false> => Promise.resolve(false),
  };
  lifecycle = {
    cancel: (): void => {},
    dispose: async (): Promise<void> => {
      this.disposeCount++;
      this.listeners.clear();
    },
  };
}

const sessionsById = new Map<string, FakeSession>();

vi.mock("@codepilot/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@codepilot/core")>();
  return {
    // Artifact publishing is pure file I/O — keep the real implementation so
    // the /artifacts/ serving path can be exercised end to end.
    PublishStore: actual.PublishStore,
    ProviderPresetSchema: actual.ProviderPresetSchema,
    // The real core exports this runtime constant; defaultCapabilities() spreads
    // it for the advertised providers list, so the mock must provide it too.
    PROVIDER_NAMES: ["anthropic", "openai", "copilot", "gemini", "azure"],
    defaultBuiltinToolNames: actual.defaultBuiltinToolNames,
    SESSION_ID_PATTERN: /^[A-Za-z0-9._-]{1,128}$/,
    createSession: vi.fn(async (opts: { cwd: string; sessionId?: string }) => {
      const existing = opts.sessionId ? sessionsById.get(opts.sessionId) : undefined;
      if (existing) return existing;
      const s = new FakeSession({ cwd: opts.cwd });
      sessionsById.set(s.id, s);
      return s;
    }),
    listSessions: vi.fn(async () => []),
    loadConfig: vi.fn(async () => undefined),
    runGoal: vi.fn(),
    GoalLoopDriver: class {
      record(): boolean {
        return true;
      }
      queue(): { accepted: true; running: boolean } {
        return { accepted: true, running: false };
      }
      maybeStart(): void {}
      discard(): void {}
      isActive(): boolean {
        return false;
      }
      hasPending(): boolean {
        return false;
      }
    },
    // Used by ws server close() to cascade-stop background bash jobs.
    killAllJobs: vi.fn(async () => 0),
    // Used by ws server start() to stop trees left by a force-killed engine.
    reapOrphanedBashProcesses: vi.fn(async () => 0),
    // Used by initialize / system/update-* (engine channel).
    currentInstalledVersion: vi.fn(() => "0.0.0-test"),
    checkEngineUpdate: vi.fn(async () => null),
    applyUpdate: vi.fn(async () => "0.0.0-test"),
    mintRemotePairing: vi.fn(async () => ({
      code: "abc",
      url: "http://x/remote/pair?code=abc&s=s",
      qrPayload: "http://x/remote/pair?code=abc&s=s",
      expiresAt: Date.now() + 60_000,
    })),
    redeemRemotePairing: vi.fn(async () => ({
      grant: {
        token: "t",
        createdAt: 0,
        expiresAt: Date.now() + 1,
        cwd: "/tmp",
        cwds: ["/tmp"],
        caps: ["prompt"],
      },
      cwd: "/tmp",
      cwds: ["/tmp"],
      serveUrl: "http://x",
    })),
    resolveRemoteGrant: vi.fn(async () => null),
    revokeAllRemoteControl: vi.fn(async () => undefined),
    initProjectGuidance: vi.fn(async () => ({
      path: "/tmp/AGENTS.md",
      created: true,
      skipped: false,
    })),
    CONNECTOR_CATALOG: [],
    listConnectors: vi.fn(async () => []),
    listConnectorsWithStatus: vi.fn(async () => []),
    queryConnectorsWithStatus: vi.fn(async () => ({
      connectors: [],
      total: 0,
      offset: 0,
      limit: 0,
    })),
    listProviderTemplates: vi.fn(async () => []),
    installConnector: vi.fn(async () => ({
      mcpConfigPath: "/tmp/mcp.json",
      message: "ok",
    })),
    updateConnector: vi.fn(async () => ({
      mcpConfigPath: "/tmp/mcp.json",
      message: "ok",
    })),
    setConnectorEnabled: vi.fn(async () => ({
      connectorId: "x",
      enabled: true,
      message: "ok",
    })),
    listManagedSkills: vi.fn(async () => []),
    queryManagedSkills: vi.fn(async () => ({
      skills: [],
      total: 0,
      offset: 0,
      limit: 0,
    })),
    installSkillFromConnector: vi.fn(async () => ({
      skillPath: "/tmp/s",
      message: "ok",
    })),
    installSkillFromArchive: vi.fn(async () => ({
      names: ["x"],
      replaced: [],
      skillPaths: ["/tmp/x"],
      message: "ok",
    })),
    setSkillEnabled: vi.fn(async () => ({
      name: "x",
      enabled: true,
      message: "ok",
    })),
    getSkillContent: vi.fn(async () => ({
      name: "x",
      markdown: "---\nname: x\n---\n",
      path: "/tmp/x",
      editablePath: "/tmp/x",
      readOnlySource: false,
      rootDir: "/tmp/x",
      files: ["SKILL.md"],
    })),
    saveSkillContent: vi.fn(async () => ({
      name: "x",
      path: "/tmp/x",
      message: "ok",
    })),
    getSkillFile: vi.fn(async () => ({
      name: "x",
      relativePath: "SKILL.md",
      content: "---\nname: x\n---\n",
      rootDir: "/tmp/x",
      readOnlySource: false,
    })),
    saveSkillFile: vi.fn(async () => ({
      name: "x",
      path: "/tmp/x",
      message: "ok",
    })),
    SKILL_CREATOR_STARTER_PROMPT: "create skill",
    listScheduledTasks: vi.fn(async () => []),
    addScheduledTask: vi.fn(async (t: unknown) => t),
    updateScheduledTask: vi.fn(async (id: string, patch: Record<string, unknown>) => ({
      id,
      title: "t",
      prompt: "p",
      cwd: "/tmp",
      kind: "idle",
      enabled: true,
      createdAt: 0,
      ...patch,
    })),
    removeScheduledTask: vi.fn(async () => true),
    listMcpMarkets: vi.fn(async () => []),
    installMcpJson: vi.fn(async () => ({
      mcpConfigPath: "/tmp/mcp.json",
      names: [],
      message: "ok",
    })),
    listInstalledMcpServers: vi.fn(async () => []),
    setMcpServerEnabled: vi.fn(async () => ({
      name: "x",
      enabled: true,
      message: "ok",
    })),
    inspectMcpServer: vi.fn(async () => ({
      name: "x",
      connected: true,
      tools: [],
      resources: [],
      prompts: [],
    })),
    authorizeMcpServer: vi.fn(async () => ({ name: "x", authorized: true })),
    listLanIPv4: vi.fn(() => ["192.168.1.2"]),
    remoteGrantAllows: vi.fn(() => true),
  };
});

import { startWebSocketServer, WebSocketTransport, checkUpgrade, originAllowed, withHostConnectSrc, type WebSocketServerHandle } from "../src/ws.js";
import { Peer, RpcError } from "../src/rpc.js";
import { PROTOCOL_VERSION, type InitializeResult } from "../src/server.js";

// --- Helpers --------------------------------------------------------------

const servers: WebSocketServerHandle[] = [];
const clients: Peer[] = [];

afterEach(async () => {
  for (const c of clients.splice(0)) await c.close().catch(() => {});
  for (const s of servers.splice(0)) await s.close().catch(() => {});
  sessionsById.clear();
});

async function serve(opts: Parameters<typeof startWebSocketServer>[0] = {}): Promise<WebSocketServerHandle> {
  const handle = await startWebSocketServer({ defaultCwd: "/tmp", ...opts });
  servers.push(handle);
  return handle;
}

function originFor(url: string): string | undefined {
  try {
    if (url.startsWith("ws+unix:")) return undefined;
    const parsed = new URL(url);
    if (!parsed.host) return undefined;
    return `http://${parsed.host}`;
  } catch {
    return undefined;
  }
}

/** Open a client peer over the same WebSocket transport the server uses. */
async function connect(url: string, opts: { origin?: string; headers?: Record<string, string> } = {}): Promise<Peer> {
  const socket = new WebSocket(url, {
    origin: opts.origin ?? originFor(url),
    headers: opts.headers,
  });
  await new Promise<void>((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });
  const peer = new Peer({
    transport: new WebSocketTransport(socket),
    debug: false,
  });
  void peer.loopDone.catch(() => {});
  clients.push(peer);
  return peer;
}

function connectError(url: string, opts: { origin?: string } = {}): Promise<Error> {
  const socket = new WebSocket(url, { origin: opts.origin });
  return new Promise<Error>((resolve, reject) => {
    socket.once("error", resolve);
    socket.once("open", () => {
      socket.close();
      reject(new Error("expected the upgrade to be rejected"));
    });
  });
}

async function initialize(peer: Peer): Promise<InitializeResult> {
  return peer.request<unknown, InitializeResult>("initialize", {
    protocolVersion: PROTOCOL_VERSION,
    cwd: "/tmp",
    permissionMode: "ask",
    clientInfo: { name: "test", version: "1" },
  });
}

/** Collect `event` notifications for a session. */
function collectEvents(peer: Peer): unknown[] {
  const out: unknown[] = [];
  peer.onNotification<{ sessionId: string; event: unknown }>("event", (p) => {
    out.push(p.event);
  });
  return out;
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 10));
  }
}

// --- Access checks (pure) -------------------------------------------------

describe("originAllowed", () => {
  it("allows requests with no Origin (non-browser clients)", () => {
    // The TUI, curl and the test suite send no Origin; a web page always
    // does. Blocking the absent case would break every non-browser client.
    expect(originAllowed(undefined, undefined, 1234)).toBe(true);
    expect(originAllowed("", undefined, 1234)).toBe(true);
    expect(originAllowed("null", undefined, 1234)).toBe(true);
    expect(originAllowed(undefined, undefined, 1234, undefined, true)).toBe(false);
    expect(originAllowed("", undefined, 1234, undefined, true)).toBe(false);
    expect(originAllowed("file://", undefined, 1234, undefined, true)).toBe(false);
    expect(originAllowed("http://127.0.0.1:1234", undefined, 1234, undefined, true)).toBe(true);
  });

  it("allows localhost on the server's own port", () => {
    expect(originAllowed("http://localhost:1234", undefined, 1234)).toBe(true);
    expect(originAllowed("http://127.0.0.1:1234", undefined, 1234)).toBe(true);
  });

  it("allows Origin that matches the request Host (LAN phone)", () => {
    expect(originAllowed("http://192.168.1.10:18765", undefined, 18765, "192.168.1.10:18765")).toBe(true);
  });

  it("rejects other browser origins, including a different port", () => {
    expect(originAllowed("http://localhost:5173", undefined, 1234)).toBe(false);
    expect(originAllowed("https://evil.example", undefined, 1234)).toBe(false);
    // Substring tricks must not pass.
    expect(originAllowed("http://localhost:1234.evil.example", undefined, 1234)).toBe(false);
  });

  it("honours an explicit allowlist and the wildcard", () => {
    expect(originAllowed("http://localhost:5173", ["http://localhost:5173"], 1234)).toBe(true);
    expect(originAllowed("https://evil.example", ["*"], 1234)).toBe(true);
  });
});

describe("withHostConnectSrc", () => {
  const html = (csp: string): string => `<meta http-equiv="Content-Security-Policy" content="${csp}">`;
  const CSP = "default-src 'self'; connect-src 'self' ws://127.0.0.1:*; img-src 'self'";

  it("widens connect-src to the request host over ws and wss", () => {
    const out = withHostConnectSrc(html(CSP), "192.168.1.10:18765");
    // Appended at the end of the directive, leaving existing sources intact.
    expect(out).toContain("connect-src 'self' ws://127.0.0.1:* ws://192.168.1.10:18765 wss://192.168.1.10:18765;");
    // Other directives stay intact.
    expect(out).toContain("img-src 'self'");
  });

  it("appends before the closing quote when connect-src is the last directive", () => {
    const out = withHostConnectSrc(html("connect-src 'self' ws://127.0.0.1:*"), "10.1.2.3:9");
    expect(out).toContain("connect-src 'self' ws://127.0.0.1:* ws://10.1.2.3:9 wss://10.1.2.3:9\"");
  });

  it("is a no-op without a Host header", () => {
    const h = html(CSP);
    expect(withHostConnectSrc(h, undefined)).toBe(h);
  });

  it("does not duplicate when already present", () => {
    const first = withHostConnectSrc(html(CSP), "10.0.0.2:18765");
    const second = withHostConnectSrc(first, "10.0.0.2:18765");
    expect(second).toBe(first);
  });

  it("rejects a malformed host rather than injecting it", () => {
    const h = html(CSP);
    expect(withHostConnectSrc(h, 'evil" onload="x')).toBe(h);
  });
});

describe("checkUpgrade", () => {
  const req = (headers: Record<string, string>, url = "/rpc"): IncomingMessage => ({ headers, url }) as unknown as IncomingMessage;

  it("accepts a bearer token and a query token", () => {
    expect(
      checkUpgrade(req({ authorization: "Bearer t0k" }), {
        token: "t0k",
        port: 1,
        atCapacity: false,
      }),
    ).toEqual({ ok: true });
    expect(
      checkUpgrade(req({}, "/rpc?token=t0k"), {
        token: "t0k",
        port: 1,
        atCapacity: false,
      }),
    ).toEqual({ ok: true });
  });

  it("rejects a missing or wrong token with 401", () => {
    expect(checkUpgrade(req({}), { token: "t0k", port: 1, atCapacity: false })).toMatchObject({ ok: false, status: 401 });
    expect(
      checkUpgrade(req({}, "/rpc?token=nope"), {
        token: "t0k",
        port: 1,
        atCapacity: false,
      }),
    ).toMatchObject({ ok: false, status: 401 });
    // A prefix of the real token must not pass.
    expect(
      checkUpgrade(req({}, "/rpc?token=t0"), {
        token: "t0k",
        port: 1,
        atCapacity: false,
      }),
    ).toMatchObject({ ok: false, status: 401 });
  });

  it("checks the origin before the token", () => {
    // Order matters: a malicious page should not be able to probe token
    // validity, so the origin verdict wins even with a correct token.
    const verdict = checkUpgrade(req({ origin: "https://evil.example", authorization: "Bearer t0k" }), { token: "t0k", port: 1, atCapacity: false });
    expect(verdict).toMatchObject({ ok: false, status: 403 });
  });

  it("rejects at capacity with 503", () => {
    expect(checkUpgrade(req({}), { port: 1, atCapacity: true })).toMatchObject({
      ok: false,
      status: 503,
    });
  });

  it("skips the token check when auth is disabled", () => {
    expect(checkUpgrade(req({}), { port: 1, atCapacity: false })).toEqual({
      ok: true,
    });
  });
});

// --- Transport ------------------------------------------------------------

describe("WebSocketTransport", () => {
  function fakeSocket(autoFlush = true) {
    const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
    const sent: Array<{ payload: unknown; callback?: (err?: Error) => void }> = [];
    const fake = {
      on(event: string, cb: (...args: unknown[]) => void) {
        const list = listeners.get(event) ?? [];
        list.push(cb);
        listeners.set(event, list);
        return fake;
      },
      send: vi.fn((payload: unknown, callback?: (err?: Error) => void) => {
        sent.push({ payload, callback });
        if (autoFlush) queueMicrotask(() => callback?.());
      }),
      close: vi.fn(),
      terminate: vi.fn(),
      bufferedAmount: 0,
    };
    const fire = (event: string, ...args: unknown[]): void => {
      for (const cb of listeners.get(event) ?? []) cb(...args);
    };
    return { fake, fire, sent };
  }

  it("queues messages and reports EOF after the queue drains", async () => {
    const { fake, fire } = fakeSocket();
    const transport = new WebSocketTransport(fake as never);

    fire("message", Buffer.from('{"a":1}\n{"b":2}'), false);
    expect(await transport.readLine()).toBe('{"a":1}');

    // A pending read is resolved by the next inbound frame.
    const pending = transport.readLine();
    expect(await pending).toBe('{"b":2}');

    // Binary frames are ignored rather than fed to the JSON parser.
    fire("message", Buffer.from("\u0000\u0001"), true);

    // Close delivers buffered lines first, then EOF.
    fire("message", Buffer.from('{"c":3}'), false);
    fire("close");
    expect(await transport.readLine()).toBe('{"c":3}');
    expect(await transport.readLine()).toBeNull();

    // Writes strip the NDJSON newline — WebSocket already frames messages.
    const t2 = new WebSocketTransport(fake as never);
    await t2.write('{"x":1}\n');
    expect(fake.send).toHaveBeenLastCalledWith('{"x":1}', expect.any(Function));
  });

  it("closes the socket when inbound lines exceed the configured byte bound", async () => {
    const { fake, fire } = fakeSocket();
    const transport = new WebSocketTransport(fake as never, {
      maxInboundBytes: 16,
    });

    const read = transport.readLine();
    fire("message", Buffer.from('{"toolarge":"xxxxxxxxxxxxxxxx"}'), false);
    await expect(read).resolves.toBeNull();
    expect(fake.close).toHaveBeenCalledWith(1009, "message too large");
    await expect(transport.write('{"x":1}')).rejects.toThrow("websocket inbound queue overflow");
  });

  it("closes the socket when batched inbound lines exceed the configured count bound", async () => {
    const { fake, fire } = fakeSocket();
    const transport = new WebSocketTransport(fake as never, {
      maxInboundMessages: 2,
    });

    fire("message", Buffer.from('{"a":1}\n{"b":2}\n{"c":3}'), false);
    expect(fake.close).toHaveBeenCalledWith(1009, "message too large");
    await expect(transport.readLine()).resolves.toBeNull();
  });

  it("serializes outbound writes while the socket is slow", async () => {
    const { fake, sent } = fakeSocket(false);
    const transport = new WebSocketTransport(fake as never);
    const first = transport.write('{"n":1}');
    const second = transport.write('{"n":2}');
    expect(sent.map((x) => x.payload)).toEqual(['{"n":1}']);

    sent[0]?.callback?.();
    await expect(first).resolves.toBeUndefined();
    await new Promise((r) => setImmediate(r));
    expect(sent.map((x) => x.payload)).toEqual(['{"n":1}', '{"n":2}']);

    sent[1]?.callback?.();
    await expect(second).resolves.toBeUndefined();
  });

  it("overflows a bounded outbound queue explicitly instead of growing without bound", async () => {
    const { fake } = fakeSocket(false);
    const transport = new WebSocketTransport(fake as never, {
      maxQueuedMessages: 2,
    });
    const inflight = transport.write('{"n":1}');
    const queued1 = transport.write('{"n":2}');
    const queued2 = transport.write('{"n":3}');
    const overflow = transport.write('{"n":4}');

    await expect(overflow).rejects.toThrow("outbound queue overflow");
    await expect(inflight).rejects.toThrow("outbound queue overflow");
    await expect(queued1).rejects.toThrow("outbound queue overflow");
    await expect(queued2).rejects.toThrow("outbound queue overflow");
    expect(fake.terminate).toHaveBeenCalledTimes(1);
    await expect(transport.write('{"n":5}')).rejects.toThrow("outbound queue overflow");
  });

  it("terminates a write that makes no progress for sixty seconds", async () => {
    vi.useFakeTimers();
    try {
      const { fake } = fakeSocket(false);
      fake.bufferedAmount = 100;
      const transport = new WebSocketTransport(fake as never);
      const write = transport.write("x");
      const stalled = expect(write).rejects.toThrow("outbound write stalled");

      await vi.advanceTimersByTimeAsync(60_000);
      await stalled;
      expect(fake.terminate).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a slow write alive while its buffered bytes make progress", async () => {
    vi.useFakeTimers();
    try {
      const { fake } = fakeSocket(false);
      fake.bufferedAmount = 100;
      const transport = new WebSocketTransport(fake as never);
      const write = transport.write("x");
      write.catch(() => undefined);

      fake.bufferedAmount = 50;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(fake.terminate).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(60_000);
      await expect(write).rejects.toThrow("outbound write stalled");
      expect(fake.terminate).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("admits one oversized queued frame so large responses remain deliverable", async () => {
    const { fake, sent } = fakeSocket(false);
    const transport = new WebSocketTransport(fake as never, {
      maxQueuedBytes: 10,
    });
    const inflight = transport.write("12345678901");
    const queued = transport.write("12345678901");
    expect(sent).toHaveLength(1);

    sent[0]?.callback?.();
    await expect(inflight).resolves.toBeUndefined();
    await new Promise((r) => setImmediate(r));
    expect(sent).toHaveLength(2);
    sent[1]?.callback?.();
    await expect(queued).resolves.toBeUndefined();
  });

  it("overflows when bytes accumulate behind an oversized queued frame", async () => {
    const { fake, sent } = fakeSocket(false);
    const transport = new WebSocketTransport(fake as never, {
      maxQueuedBytes: 10,
    });
    const inflight = transport.write("12345678901");
    const firstQueued = transport.write("12345678901");
    const overflow = transport.write("x");

    await expect(overflow).rejects.toThrow("outbound queue overflow");
    await expect(inflight).rejects.toThrow("outbound queue overflow");
    await expect(firstQueued).rejects.toThrow("outbound queue overflow");
    expect(sent).toHaveLength(1);
  });
});

// --- End to end -----------------------------------------------------------

describe("startWebSocketServer", () => {
  it("serves the protocol to a token-bearing client", async () => {
    const handle = await serve();
    expect(handle.token).toMatch(/^[0-9a-f]{48}$/);
    expect(handle.url).toContain(`token=${handle.token}`);

    const peer = await connect(handle.url);
    const init = await initialize(peer);
    expect(init.protocolVersion).toBe(PROTOCOL_VERSION);
    expect(init.capabilities.modes).toEqual(["chat", "plan", "agent"]);

    const events = collectEvents(peer);
    const { sessionId } = await peer.request<unknown, { sessionId: string }>("session/new", { cwd: "/tmp" });
    await peer.request("prompt/send", { sessionId, text: "hello" });
    await waitFor(() => events.length > 0);
    expect(JSON.stringify(events)).toContain("echo:hello");
  });

  it("preserves event order across a burst on a real WebSocket", async () => {
    const handle = await serve({ auth: "none" });
    const peer = await connect(handle.url);
    await initialize(peer);
    const events = collectEvents(peer);
    const { sessionId } = await peer.request<unknown, { sessionId: string }>("session/new", { cwd: "/tmp" });
    const session = sessionsById.get(sessionId)!;

    for (let i = 0; i < 50; i++) {
      session.emit({ type: "log_gap", corruptLines: i, index: i });
    }
    await waitFor(() => events.length >= 50);
    const indexes = events.filter((e) => (e as { type?: string }).type === "log_gap").map((e) => (e as { index: number }).index);
    expect(indexes).toEqual(Array.from({ length: 50 }, (_, i) => i));
  });

  it("advertises an override host while binding another (LAN access)", async () => {
    // Mirrors daemon LAN mode: bind loopback but advertise a distinct host.
    // The advertised host/url (what serve.json records) reflects the override,
    // while the socket is actually bound to 127.0.0.1 and reachable there.
    const handle = await serve({
      host: "127.0.0.1",
      advertiseHost: "10.1.2.3",
    });
    expect(handle.host).toBe("10.1.2.3");
    expect(handle.url).toContain("ws://10.1.2.3:");
    const peer = await connect(`ws://127.0.0.1:${handle.port}/rpc?token=${handle.token}`);
    await expect(initialize(peer)).resolves.toBeTruthy();
  });

  it("accepts the token as an Authorization header", async () => {
    const handle = await serve();
    const peer = await connect(`ws://${handle.host}:${handle.port}/rpc`, {
      headers: { authorization: `Bearer ${handle.token}` },
    });
    await expect(initialize(peer)).resolves.toBeTruthy();
  });

  it("rejects a wrong token with 401 before any session exists", async () => {
    const handle = await serve();
    const err = await connectError(`ws://${handle.host}:${handle.port}/rpc?token=wrong`);
    expect(err.message).toMatch(/401/);
    expect(handle.connectionCount()).toBe(0);
  });

  it("serves published artifacts with a sandboxed-opaque-origin CSP", async () => {
    // End-to-end: real PublishStore write, real HTTP listener, real GET. The
    // artifact channel carries agent-written (hence injection-steerable)
    // markup; the CSP must confine it to an opaque origin so its scripts can
    // never act with the control-plane origin's reach.
    const home = mkdtempSync(join(tmpdir(), "cp-ws-art-"));
    const prevHome = process.env.CODEPILOT_HOME;
    process.env.CODEPILOT_HOME = home;
    try {
      const { PublishStore } = await import("@codepilot/core");
      const store = new PublishStore();
      const info = await store.create({
        title: "probe",
        entry: "index.html",
        files: { "index.html": "<script>window.x=1</script><h1>report</h1>" },
      });
      const handle = await serve();
      const res = await fetch(`http://127.0.0.1:${handle.port}/artifacts/${info.id}/index.html`);
      expect(res.status).toBe(200);
      const csp = res.headers.get("content-security-policy") ?? "";
      expect(csp).toContain("sandbox");
      expect(csp).toContain("allow-scripts");
      expect(csp).not.toContain("allow-same-origin");
      expect(await res.text()).toContain("report");
    } finally {
      if (prevHome === undefined) delete process.env.CODEPILOT_HOME;
      else process.env.CODEPILOT_HOME = prevHome;
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("rejects a foreign browser origin with 403", async () => {
    const handle = await serve();
    const err = await connectError(handle.url, {
      origin: "https://evil.example",
    });
    expect(err.message).toMatch(/403/);
    expect(handle.connectionCount()).toBe(0);
  });

  it("accepts an explicitly allowed origin", async () => {
    const handle = await serve({ allowedOrigins: ["http://localhost:5173"] });
    const peer = await connect(handle.url, { origin: "http://localhost:5173" });
    await expect(initialize(peer)).resolves.toBeTruthy();
  });

  it("refuses connections past maxConnections with 503", async () => {
    const handle = await serve({ maxConnections: 1 });
    await connect(handle.url);
    await waitFor(() => handle.connectionCount() === 1);
    const err = await connectError(handle.url);
    expect(err.message).toMatch(/503/);
    expect(handle.connectionCount()).toBe(1);
  });

  it("disposes idle sessions when the last socket drops", async () => {
    // Idle sessions should not linger after every UI disconnects.
    const handle = await serve();
    const peer = await connect(handle.url);
    await initialize(peer);
    const { sessionId } = await peer.request<unknown, { sessionId: string }>("session/new", { cwd: "/tmp" });
    const session = sessionsById.get(sessionId)!;
    expect(session.disposeCount).toBe(0);

    await peer.close();
    await waitFor(() => session.disposeCount === 1);
    await waitFor(() => handle.connectionCount() === 0);
    expect(session.listeners.size).toBe(0);
  });

  it("keeps a busy session alive across socket drop so refresh can resume", async () => {
    // Browser refresh closes the WebSocket without an explicit cancel; an
    // in-flight prompt must keep running and be reattachable via resume.
    const handle = await serve();
    const peer = await connect(handle.url);
    await initialize(peer);
    const { sessionId } = await peer.request<unknown, { sessionId: string }>("session/new", { cwd: "/tmp" });
    const session = sessionsById.get(sessionId)!;
    session.busy = true;

    await peer.close();
    await waitFor(() => handle.connectionCount() === 0);
    expect(session.disposeCount).toBe(0);

    const peer2 = await connect(handle.url);
    await initialize(peer2);
    const resumed = await peer2.request<unknown, { sessionId: string }>("session/resume", { sessionId });
    expect(resumed.sessionId).toBe(sessionId);
    expect(session.disposeCount).toBe(0);

    session.busy = false;
    await peer2.close();
    await waitFor(() => session.disposeCount === 1);
  });

  it("keeps a shared session alive until the LAST connection drops (refcount)", async () => {
    // Two clients follow the same session (e.g. web runs a task, CLI attaches).
    // Closing one must NOT dispose it — only the last idle holder should.
    const handle = await serve();
    const a = await connect(handle.url);
    const b = await connect(handle.url);
    await initialize(a);
    await initialize(b);
    const { sessionId } = await a.request<unknown, { sessionId: string }>("session/new", { cwd: "/tmp" });
    const session = sessionsById.get(sessionId)!;
    // b attaches to the SAME live session via resume.
    const resumed = await b.request<unknown, { sessionId: string }>("session/resume", { sessionId });
    expect(resumed.sessionId).toBe(sessionId);

    // Close A: the session is still held by B, so it must stay alive.
    await a.close();
    await waitFor(() => handle.connectionCount() === 1);
    expect(session.disposeCount).toBe(0);

    // Close B (the last holder, idle): now it disposes.
    await b.close();
    await waitFor(() => session.disposeCount === 1);
    await waitFor(() => handle.connectionCount() === 0);
  });

  it("keeps each connection's sessions private", async () => {
    const handle = await serve();
    const a = await connect(handle.url);
    const b = await connect(handle.url);
    await initialize(a);
    await initialize(b);
    const { sessionId } = await a.request<unknown, { sessionId: string }>("session/new", { cwd: "/tmp" });
    // b never opened that session, so it cannot prompt it.
    await expect(b.request("prompt/send", { sessionId, text: "hi" })).rejects.toThrow(RpcError);
    await expect(a.request("prompt/send", { sessionId, text: "hi" })).resolves.toEqual({
      delivery: "started",
    });
  });

  it("answers a plain HTTP request with 426 Upgrade Required", async () => {
    const handle = await serve({ auth: "none" });
    const res = await fetch(`http://${handle.host}:${handle.port}/`);
    expect(res.status).toBe(426);
    expect(await res.text()).toMatch(/WebSocket upgrade/);
  });

  it("drops a socket that stops answering pings", async () => {
    const handle = await serve({ auth: "none", heartbeatMs: 20 });
    const socket = new WebSocket(handle.url, {
      origin: `http://127.0.0.1:${handle.port}`,
    });
    await new Promise<void>((r) => socket.once("open", () => r()));
    await waitFor(() => handle.connectionCount() === 1);
    // `ws` auto-pongs inside WebSocket.pong; stubbing it simulates a tab
    // whose process is gone but whose socket is still half-open.
    socket.pong = () => {};
    await waitFor(() => handle.connectionCount() === 0, 3000);
  });

  it("close() tears down listeners and live connections", async () => {
    const handle = await serve({ auth: "none" });
    const peer = await connect(handle.url);
    await initialize(peer);
    await handle.close();
    expect(handle.connectionCount()).toBe(0);
    await expect(fetch(`http://${handle.host}:${handle.port}/`).then(() => "reachable")).rejects.toThrow();
  });
});

// --- Static SPA hosting (serve --web --web-root) -------------

describe("static SPA hosting", () => {
  it("serves index.html at / with no-cache", async () => {
    const root = mkdtempSync(join(tmpdir(), "codepilot-webroot-"));
    mkdirSync(join(root, "assets"), { recursive: true });
    writeFileSync(join(root, "index.html"), "<html>spa</html>", "utf-8");
    writeFileSync(join(root, "assets", "app-abc123.js"), "console.log(1)", "utf-8");
    try {
      const handle = await serve({ auth: "none", staticRoot: root });
      const res = await fetch(`http://${handle.host}:${handle.port}/`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toMatch(/text\/html/);
      expect(res.headers.get("cache-control")).toBe("no-cache");
      expect(await res.text()).toBe("<html>spa</html>");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("serves fingerprinted assets with immutable caching", async () => {
    const root = mkdtempSync(join(tmpdir(), "codepilot-webroot-"));
    mkdirSync(join(root, "assets"), { recursive: true });
    writeFileSync(join(root, "index.html"), "<html></html>", "utf-8");
    writeFileSync(join(root, "assets", "app-abc123.js"), "console.log(1)", "utf-8");
    try {
      const handle = await serve({ auth: "none", staticRoot: root });
      const res = await fetch(`http://${handle.host}:${handle.port}/assets/app-abc123.js`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toMatch(/text\/javascript/);
      expect(res.headers.get("cache-control")).toMatch(/immutable/);
      expect(await res.text()).toBe("console.log(1)");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("falls back to index.html for extensionless client-side routes", async () => {
    const root = mkdtempSync(join(tmpdir(), "codepilot-webroot-"));
    writeFileSync(join(root, "index.html"), "<html>spa</html>", "utf-8");
    try {
      const handle = await serve({ auth: "none", staticRoot: root });
      const res = await fetch(`http://${handle.host}:${handle.port}/sessions/abc`);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe("<html>spa</html>");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("returns 404 for missing files that have an extension", async () => {
    const root = mkdtempSync(join(tmpdir(), "codepilot-webroot-"));
    writeFileSync(join(root, "index.html"), "<html></html>", "utf-8");
    try {
      const handle = await serve({ auth: "none", staticRoot: root });
      const res = await fetch(`http://${handle.host}:${handle.port}/missing.js`);
      expect(res.status).toBe(404);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects path traversal outside the root", async () => {
    const root = mkdtempSync(join(tmpdir(), "codepilot-webroot-"));
    writeFileSync(join(root, "index.html"), "<html></html>", "utf-8");
    try {
      const handle = await serve({ auth: "none", staticRoot: root });
      // Encoded traversal — decodeURIComponent runs before normalization.
      const res = await fetch(`http://${handle.host}:${handle.port}/..%2F..%2Fetc%2Fpasswd`);
      expect([403, 404]).toContain(res.status);
      const body = await res.text();
      expect(body).not.toMatch(/root:.*:0:0/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps WebSocket upgrades working alongside static hosting", async () => {
    const root = mkdtempSync(join(tmpdir(), "codepilot-webroot-"));
    writeFileSync(join(root, "index.html"), "<html></html>", "utf-8");
    try {
      const handle = await serve({ auth: "none", staticRoot: root });
      const peer = await connect(handle.url);
      await initialize(peer);
      expect(handle.connectionCount()).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("without staticRoot, GET still answers 426", async () => {
    const handle = await serve({ auth: "none" });
    const res = await fetch(`http://${handle.host}:${handle.port}/`);
    expect(res.status).toBe(426);
  });
});

// --- Unix domain socket transport ------------------------------------------

describe("unix domain socket serving", () => {
  it("serves the full RPC handshake over a unix socket — no TCP port allocated", async () => {
    if (process.platform === "win32") return; // no unix sockets
    const dir = mkdtempSync(join(tmpdir(), "cp-uds-"));
    const sockPath = join(dir, "daemon.sock");
    const handle = await serve({ socketPath: sockPath });
    expect(handle.socketPath).toBe(sockPath);
    expect(handle.port).toBe(0);
    // The ws+unix address form clients dial unchanged: socket path, colon,
    // then the request path — token already embedded by the server.
    expect(handle.url).toContain("ws+unix://");
    expect(handle.url).toContain(sockPath);

    const peer = await connect(handle.url);
    const init = await initialize(peer);
    expect(init.protocolVersion).toBe(PROTOCOL_VERSION);
  }, 20_000);

  it("token enforcement applies identically over the unix transport", async () => {
    if (process.platform === "win32") return;
    const dir = mkdtempSync(join(tmpdir(), "cp-uds-"));
    const handle = await serve({ socketPath: join(dir, "daemon.sock") });
    // Strip the embedded token: the upgrade must be rejected, same as TCP.
    const bare = handle.url.replace(/\?token=.*$/, "");
    const err = await connectError(bare);
    expect(err).toBeTruthy();
  }, 20_000);

  it("serve.json round-trips the socket path through the discovery guard", async () => {
    if (process.platform === "win32") return;
    const dir = mkdtempSync(join(tmpdir(), "cp-uds-"));
    const sockPath = join(dir, "daemon.sock");
    const { writeServeInfo, readLiveServeInfo, clearServeInfo } = await import("../src/serveInfo.js");
    await writeServeInfo({
      url: `ws+unix://${sockPath}:/rpc`,
      token: "t",
      pid: process.pid,
      host: "",
      port: 0,
      startedAt: new Date().toISOString(),
      socketPath: sockPath,
    });
    try {
      const live = await readLiveServeInfo();
      // UDS entries pass the loopback-only guard: the transport is local-only
      // by construction even though `host` carries no loopback literal.
      expect(live?.socketPath).toBe(sockPath);
      expect(live?.url).toContain("ws+unix://");
    } finally {
      await clearServeInfo();
    }
  }, 10_000);
});
