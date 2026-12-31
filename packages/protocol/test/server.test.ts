/**
 * Server smoke tests — we mock @codepilot/core per the headless API and exercise
 * the protocol handlers end-to-end via an in-memory transport pair.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { deflateSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PermissionRequestParamsSchema } from "../src/server/wireTypes.js";
import { removeTempTree } from "./tempTree.js";

// --- Mock @codepilot/core per the headless API ---------------------------------
type Listener = (e: unknown) => void;

class FakeSession {
  id: string;
  cwd: string;
  events: unknown[] = [];
  listeners = new Set<Listener>();
  cancelled = false;
  promptCalls: Array<{ text: string; images?: unknown; delivery?: string }> = [];
  permissionHandler?: (req: unknown) => Promise<unknown>;
  /** Extra fields merged into the fake permission request so tests can drive
   * optional wire payloads (e.g. sandbox escalation scope forwarding). */
  permissionRequestOverrides: Record<string, unknown> = {};
  askUserHandler?: (req: unknown) => Promise<unknown>;
  diagnosticsProvider?: {
    forFile: (p: string) => Promise<unknown>;
    forWorkspace: () => Promise<unknown>;
  };
  disposeCount = 0;
  model = "claude-sonnet-4-5";
  providerId: string | undefined = undefined;
  config: Record<string, unknown> = {
    provider: "anthropic",
    model: "claude-sonnet-4-5",
  };

  static counter = 0;

  constructor(opts: { cwd: string; id?: string; history?: unknown[] }) {
    this.id = opts.id ?? `s${++FakeSession.counter}`;
    this.cwd = opts.cwd;
    this.events = opts.history ? [...opts.history] : [];
  }

  readonly compaction = {
    compact: (focus?: string) => this.compact(focus),
    clearWorkingContext: (reason?: string) => this.clearWorkingContext(reason),
    pinMessage: (messageId: string, pinned?: boolean) => this.pinMessage(messageId, pinned),
    pinnedMessageIds: () => this.pinnedMessageIds(),
    contextReport: () => this.contextReport(),
    preciseContextCount: () => this.preciseContextCount(),
  };

  readonly models = {
    getModel: () => this.getModel(),
    setModel: (model: string, providerId?: string) => this.setModel(model, providerId),
    getProviderId: () => this.getProviderId(),
    setProvider: (providerId: string, model?: string) => this.setProvider(providerId, model),
    setEndpoint: (opts: { model: string; providerId?: string }) => this.setEndpoint(opts),
    mergeProviders: (_providers: Record<string, unknown>) => {
      void _providers;
    },
    getReasoningEffort: () => this.getReasoningEffort(),
    setReasoningEffort: async (effort: "low" | "medium" | "high" | undefined) => {
      this.setReasoningEffort(effort);
    },
  };
  readonly modes = {
    getAgentMode: () => this.mode,
    setAgentMode: async (mode: string) => {
      this.mode = mode as typeof this.mode;
    },
    getOutputStyle: () => "concise",
    setOutputStyle: async () => {},
  };
  mode: "agent" | "plan" = "agent";

  getModel() {
    return this.model;
  }
  getProviderId() {
    return this.providerId;
  }
  getConfig() {
    return { ...this.config, model: this.model };
  }
  async setModel(model: string, providerId?: string) {
    if (providerId) {
      await this.setEndpoint({ model, providerId });
      return;
    }
    this.model = model;
    this.config = { ...this.config, model };
    this.emit({ type: "model", model, providerId: this.providerId });
  }
  async setEndpoint(opts: { model: string; providerId?: string }) {
    this.model = opts.model;
    this.providerId = opts.providerId;
    this.config = { ...this.config, model: opts.model };
    this.emit({
      type: "model",
      model: this.model,
      providerId: this.providerId,
    });
  }
  async setProvider(providerId: string, model?: string) {
    await this.setEndpoint({ model: model ?? this.model, providerId });
  }

  setReasoningEffort(effort: "low" | "medium" | "high" | undefined) {
    this.config = {
      ...this.config,
      reasoningEffort: effort,
      thinkingBudget: undefined,
    };
  }

  sandboxMode: "off" | "workspace-write" | "read-only" = "workspace-write";
  setSandboxMode(mode: "off" | "workspace-write" | "read-only") {
    this.sandboxMode = mode;
    this.config = { ...this.config, sandbox: { mode } };
    return this.getSandboxStatus();
  }
  getSandboxStatus() {
    return {
      mode: this.sandboxMode,
      unavailable: false,
      backend: "none",
      enforcement: "unavailable",
      missing: ["os-sandbox"],
      network: {
        mode: "proxy",
        enforcement: "enforced",
        allowCount: 0,
        defaulted: true,
      },
      openings: { readable: [], writable: [] },
    };
  }
  getPermissionProfile() {
    const status = this.getSandboxStatus();
    return {
      permissionMode: "ask" as const,
      sandboxMode: status.mode,
      backend: status.backend,
      enforcement: status.enforcement,
      missing: [...status.missing],
      network: {
        mode: status.network.mode,
        allowCount: status.network.allowCount,
        enforcement: status.network.enforcement,
        defaulted: status.network.defaulted,
      },
      filesystem: {
        strictReadModel: true,
        writableRootCount: 1,
        readableRootCount: 0,
        protectedSubpathCount: 0,
      },
      classifierActive: false,
      ignoringPersistedAllows: false,
      summary: ["Every unmatched tool call requires approval."],
      warnings: [],
    };
  }

  getReasoningEffort(): "low" | "medium" | "high" | undefined {
    return this.config.reasoningEffort as "low" | "medium" | "high" | undefined;
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    for (const e of this.events) listener(e);
    return () => this.listeners.delete(listener);
  }
  getEvents() {
    return [...this.events];
  }
  getHistory() {
    return [...this.events];
  }
  rewindTargetList: Array<{ messageId: string; text: string }> = [];
  rewindCalls: Array<{ messageId?: string; files?: boolean }> = [];
  rewindResult:
    | {
        messageId: string;
        text: string;
        turns: number;
        restored: string[];
        deleted: string[];
      }
    | undefined;
  rewindTargets(): Array<{ messageId: string; text: string }> {
    return this.rewindTargetList;
  }
  async rewindConversation(
    messageId?: string,
    opts: { files?: boolean } = {},
  ): Promise<{
    messageId: string;
    text: string;
    turns: number;
    restored: string[];
    deleted: string[];
  }> {
    this.rewindCalls.push({ messageId, files: opts.files });
    if (!this.rewindResult) throw new Error("Nothing to rewind.");
    return this.rewindResult;
  }
  async compact(): Promise<void> {
    /* no-op in the mock */
  }
  async clearWorkingContext(_reason?: string): Promise<boolean> {
    // Mirror real semantics: nothing to clear when there's no assistant work.
    return this.events.some((e: { type?: string; role?: string }) => e.type === "message" && e.role === "assistant");
  }
  private pinned: string[] = [];
  async pinMessage(messageId: string, pinned = true): Promise<boolean> {
    this.pinned = pinned ? [...new Set([...this.pinned, messageId])] : this.pinned.filter((id) => id !== messageId);
    return true;
  }
  pinnedMessageIds(): string[] {
    return [...this.pinned];
  }
  async contextReport() {
    return {
      totalTokens: 0,
      sentTokens: 0,
      providerInputTokens: 0,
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
  async preciseContextCount(): Promise<{ inputTokens: number } | null> {
    return null;
  }
  emit(e: unknown) {
    this.events.push(e);
    for (const l of this.listeners) l(e);
  }
  private async runPrompt(
    text: string,
    images?: unknown,
    files?: unknown,
    opts?: {
      delivery?: "auto" | "queue" | "steer";
      onAccepted?: (result: "started" | "queued" | "steered" | "rejected") => void;
    },
  ): Promise<"started" | "queued" | "steered" | "rejected"> {
    this.promptCalls.push({ text, images, delivery: opts?.delivery });
    const delivery = opts?.delivery ?? "auto";
    if (this.busy && (delivery === "steer" || delivery === "auto")) {
      if (Array.isArray(files) && files.some((f) => !(f as { base64?: string }).base64)) {
        opts?.onAccepted?.("rejected");
        return "rejected";
      }
      this.steer(text);
      opts?.onAccepted?.("steered");
      return "steered";
    }
    if (this.busy || delivery === "queue") {
      this.enqueueFollowUp({ text, images, files });
      opts?.onAccepted?.("queued");
      return "queued";
    }
    opts?.onAccepted?.("started");
    if (text === "hang") {
      return new Promise<never>(() => {});
    }
    if (text === "diag" && this.diagnosticsProvider) {
      // Exercise the diagnostics reverse-request path.
      const diags = (await this.diagnosticsProvider.forFile("a.ts")) as unknown[];
      this.emit({
        type: "message",
        id: "m1",
        role: "assistant",
        content: [{ type: "text", text: `diags=${JSON.stringify(diags)}` }],
      });
      return;
    }
    if (text === "ask" && this.askUserHandler) {
      // Exercise the question reverse-request path.
      const req = {
        requestId: "q-1",
        questions: [
          {
            id: "confirm",
            header: "Confirm",
            question: "Proceed?",
            options: [{ label: "Yes" }, { label: "No" }],
          },
        ],
      };
      const answers = (await this.askUserHandler(req)) as Record<string, string>;
      this.emit({
        type: "message",
        id: "m1",
        role: "assistant",
        content: [{ type: "text", text: `answers=${JSON.stringify(answers)}` }],
      });
      return;
    }
    if (this.permissionHandler) {
      const req = {
        requestId: "coreReq-1",
        toolName: "bash",
        input: { cmd: "ls" },
        reason: "needs approval",
        ...this.permissionRequestOverrides,
      };
      const resolution = (await this.permissionHandler(req)) as string | { decision: string; feedback?: string };
      const decision = typeof resolution === "string" ? resolution : resolution.decision;
      const feedback = typeof resolution === "string" ? undefined : resolution.feedback;
      this.emit({
        type: "tool_call",
        id: "t1",
        name: "bash",
        input: { cmd: "ls" },
      });
      this.emit({
        type: "tool_result",
        toolCallId: "t1",
        name: "bash",
        content: feedback ?? "ok",
        isError: decision === "deny",
      });
      this.emit({
        type: "message",
        id: "m1",
        role: "assistant",
        content: [
          {
            type: "text",
            text: `decision=${decision}${feedback ? ` feedback=${feedback}` : ""}`,
          },
        ],
      });
      return;
    }
    this.emit({
      type: "message",
      id: "m1",
      role: "assistant",
      content: [{ type: "text", text: "done" }],
    });
    return "started";
  }
  cancel() {
    this.cancelled = true;
  }
  busy = false;
  steered: string[] = [];
  followUps: Array<{ id: string; text: string }> = [];
  isBusy(): boolean {
    return this.busy;
  }
  steer(text: string) {
    this.steered.push(text);
  }
  enqueueFollowUp(opts: { text: string; images?: unknown; files?: unknown }) {
    const item = { id: `fu_${this.followUps.length + 1}`, text: opts.text, queuedAt: Date.now() };
    this.followUps.push(item);
    return item;
  }
  removeFollowUp(id: string) {
    const before = this.followUps.length;
    this.followUps = this.followUps.filter((x) => x.id !== id);
    return this.followUps.length < before;
  }
  updateFollowUp(id: string, text: string) {
    const item = this.followUps.find((x) => x.id === id);
    if (!item) return false;
    item.text = text;
    return true;
  }
  sendFollowUpNow(id: string): Promise<"steered" | "started" | false> {
    const idx = this.followUps.findIndex((x) => x.id === id);
    if (idx < 0) return false;
    this.followUps.splice(idx, 1);
    return Promise.resolve(this.busy ? "steered" : "started");
  }
  listFollowUps() {
    return [...this.followUps];
  }
  fork(atEventIndex?: number): Promise<FakeSession> {
    const child = new FakeSession({
      cwd: this.cwd,
      history: this.events.slice(0, atEventIndex),
    });
    return Promise.resolve(child);
  }
  usageSummary = {
    input: 300,
    output: 30,
    cacheRead: 0,
    cacheWrite: 0,
    costUSD: 0.03,
    unpricedEvents: 0,
    direct: {
      input: 100,
      output: 10,
      cacheRead: 0,
      cacheWrite: 0,
      costUSD: 0.01,
    },
    subagents: {
      input: 200,
      output: 20,
      cacheRead: 0,
      cacheWrite: 0,
      costUSD: 0.02,
    },
    subagentRows: [
      {
        parentToolCallId: "call_1",
        subagentSessionId: "sub_1",
        agentType: "worker",
        model: "child-model",
        events: 1,
        usage: {
          input: 200,
          output: 20,
          cacheRead: 0,
          cacheWrite: 0,
          costUSD: 0.02,
        },
      },
    ],
  };
  getUsage() {
    return this.usageSummary;
  }
  readonly meta = {
    getConfig: () => this.getConfig(),
    getProjectTrust: () => "trusted" as const,
    setProjectTrust: async () => {},
    setLabel: async () => {},
  };

  readonly history = {
    getEvents: () => this.getEvents(),
    getHistory: () => this.getHistory(),
    rewindTargets: () => this.rewindTargets(),
    rewindConversation: (messageId?: string, opts: { files?: boolean } = {}) => this.rewindConversation(messageId, opts),
    rewind: async () => ({ restored: [], deleted: [] }),
    fork: (atEventIndex?: number) => this.fork(atEventIndex),
    undo: async () => false,
    redo: async () => false,
    branchFrom: async () => {},
    getBranchTree: () => ({ nodes: [], leaves: [] }),
    getLeafNodeId: () => undefined,
    editContext: async (target: string) => {
      throw new Error(`no editable message or tool_result: ${target}`);
    },
  };

  readonly followups = {
    listFollowUps: () => this.listFollowUps(),
    enqueueFollowUp: (opts: { text: string; images?: unknown; files?: unknown }) => this.enqueueFollowUp(opts),
    removeFollowUp: (id: string) => this.removeFollowUp(id),
    updateFollowUp: (id: string, text: string) => this.updateFollowUp(id, text),
    sendFollowUpNow: (id: string) => this.sendFollowUpNow(id),
    drainFollowUps: () => [],
    peekFollowUps: () => this.listFollowUps(),
  };

  readonly introspection = {
    getUsage: () => this.getUsage(),
    getBudgetReport: () => undefined,
    getCacheWaste: () => undefined,
    getHookEngine: () => undefined,
    getMcpManager: () => undefined,
    emitGoalProgress: () => {},
    getEnvironment: () => ({
      model: this.getModel(),
      provider: this.config.provider as string | undefined,
      search: { backend: "exa", mode: "auto", keyed: false },
      profile: this.permissions.getPermissionProfile(),
    }),
  };

  readonly turns = {
    prompt: (
      text: string,
      images?: unknown,
      files?: unknown,
      opts?: {
        delivery?: "auto" | "queue" | "steer";
        onAccepted?: (result: "started" | "queued" | "steered" | "rejected") => void;
      },
    ) => this.runPrompt(text, images, files, opts),
    isBusy: () => this.isBusy(),
    steer: (text: string) => this.steer(text),
    runUserBash: async () => ({ status: "noop" as const }),
    interrupt: () => {},
    workingSummary: () => undefined,
  };

  readonly lifecycle = {
    cancel: () => this.cancel(),
    dispose: async (): Promise<void> => {
      this.disposeCount++;
      this.listeners.clear();
    },
    reload: async () => ({ skills: 0, agents: 0, mcpStarted: [], mcpStopped: [], mcpRestarted: [], runtimeNote: "" }),
    init: async () => {},
    isCancelling: () => false,
    waitUntilIdle: async () => {},
    resumeInterrupted: async () => "noop" as const,
    canResumeInterrupted: () => false,
    getInterruptedRecovery: () => undefined,
    resumeLastTurn: async () => "noop" as const,
    canResumeLastTurn: () => false,
  };

  readonly permissions = {
    setPermissionMode: async () => {},
    getPermissionMode: () => "ask" as const,
    getPermissionProfile: () => this.getPermissionProfile(),
    setPreset: async () => {},
    addSavedPermissionRule: async () => {},
    listSavedPermissionRules: () => [],
    removeSavedPermissionRule: async () => {},
  };

  readonly sandbox = {
    getSandboxStatus: () => this.getSandboxStatus(),
    setSandboxMode: (mode: "off" | "workspace-write" | "read-only") => this.setSandboxMode(mode),
  };

  readonly subagents = {
    interruptBackgroundSubagent: async () => false,
    listBackgroundSubagents: () => [],
    getBackgroundSubagent: () => undefined,
  };
}

const sessionsById = new Map<string, FakeSession>();

// Mutable stand-in for the user config file, so config/setSandbox persistence
// does not touch the real ~/.codepilot/config.json during tests.
let fakeUserConfig: Record<string, unknown> = {};

vi.mock("@codepilot/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@codepilot/core")>();
  return {
    ...actual,
    createSession: vi.fn(async (opts: any) => {
      const id = opts.sessionId;
      let s = id ? sessionsById.get(id) : undefined;
      if (!s) {
        s = new FakeSession({ cwd: opts.cwd });
        sessionsById.set(s.id, s);
      }
      if (opts.onPermissionRequest) s.permissionHandler = opts.onPermissionRequest;
      if (opts.onAskUser) s.askUserHandler = opts.onAskUser;
      if (opts.diagnosticsProvider) s.diagnosticsProvider = opts.diagnosticsProvider;
      return s;
    }),
    listSessions: vi.fn(async () =>
      Array.from(sessionsById.values()).map((s) => ({
        id: s.id,
        title: `session ${s.id}`,
        updatedAt: Date.now(),
        cwd: s.cwd,
        messageCount: 0,
      })),
    ),
    searchSessions: vi.fn(async (query: string) =>
      Array.from(sessionsById.values())
        .filter((s) => s.id.includes(query) || `session ${s.id}`.includes(query))
        .map((s) => ({
          id: s.id,
          title: `session ${s.id}`,
          updatedAt: Date.now(),
          cwd: s.cwd,
          messageCount: 0,
        })),
    ),
    listSessionsPage: vi.fn(async (opts: { cwd?: string; limit?: number } = {}) => {
      const sessions = Array.from(sessionsById.values())
        .filter((s) => !opts.cwd || s.cwd === opts.cwd)
        .map((s) => ({
          id: s.id,
          title: `session ${s.id}`,
          updatedAt: Date.now(),
          cwd: s.cwd,
          messageCount: 0,
        }));
      const limit = opts.limit ?? sessions.length;
      return { sessions: sessions.slice(0, limit) };
    }),
    searchSessionsPage: vi.fn(async (query: string, opts: { cwd?: string; limit?: number } = {}) => {
      const sessions = Array.from(sessionsById.values())
        .filter((s) => s.id.includes(query) || `session ${s.id}`.includes(query))
        .filter((s) => !opts.cwd || s.cwd === opts.cwd)
        .map((s) => ({
          id: s.id,
          title: `session ${s.id}`,
          updatedAt: Date.now(),
          cwd: s.cwd,
          messageCount: 0,
        }));
      const limit = opts.limit ?? sessions.length;
      return { sessions: sessions.slice(0, limit) };
    }),
    renameSession: vi.fn(async () => {}),
    deleteSession: vi.fn(async () => {}),
    loadConfig: vi.fn(async () => ({
      provider: "openai",
      model: "deepseek-chat",
      providers: {
        deepseek: {
          provider: "openai",
          displayName: "DeepSeek",
          baseURL: "https://api.deepseek.com/v1",
          apiKey: "sk-secret-key-xyz",
          model: "deepseek-chat",
          models: ["deepseek-chat", "deepseek-reasoner"],
        },
      },
    })),
    loadConfigWithSources: vi.fn(async () => ({
      config: {
        provider: "openai",
        model: "deepseek-chat",
        apiKey: "sk-secret-key-xyz",
        onboardedAt: "2026-01-02T03:04:05.000Z",
        providers: {
          deepseek: {
            provider: "openai",
            displayName: "DeepSeek",
            baseURL: "https://api.deepseek.com/v1",
            apiKey: "sk-secret-key-xyz",
            model: "deepseek-chat",
            models: ["deepseek-chat", "deepseek-reasoner"],
          },
        },
      },
      sources: [],
    })),
    upsertUserProvider: vi.fn(async (_id: string, preset: unknown) => ({
      deepseek: preset,
    })),
    deleteUserProvider: vi.fn(async () => ({})),
    setUserActiveEndpoint: vi.fn(async () => undefined),
    // Keep sandbox-config persistence off the real user config file during tests.
    readUserConfigFile: vi.fn(async () => ({
      raw: fakeUserConfig,
      path: "/tmp/fake-config.json",
    })),
    writeUserConfigFile: vi.fn(async (raw: Record<string, unknown>) => {
      fakeUserConfig = raw;
    }),
    detectSandboxBackend: vi.fn(() => "none" as const),
    runGoal: vi.fn(),
  };
});

// Now we can import the modules under test.
import { createSession, deleteSession, listSessions, loadConfig, probeImageDimensions, renameSession, SessionLockedError } from "@codepilot/core";
import { Peer, RpcError, type RpcTransport } from "../src/rpc.js";
import { liveSessions } from "../src/server/liveSessions.js";
import { type InitializeParams, PROTOCOL_VERSION, registerServer } from "../src/server.js";

/**
 * Two peers talking over in-memory line transports: each side has its own
 * buffer + waiter; writes on one side enqueue into the other side's buffer
 * (and wake any pending waiter).
 */
/** Minimal real PNG (RGB noise rows): large enough to exceed the 512 KiB
 * workspace preview cap while staying readable by host downsamplers. */
function makeNoisePng(w: number, h: number): Buffer {
  const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc32 = (buf: Buffer): number => {
    let c = 0xffffffff;
    for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(td), 0);
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type: truecolor RGB
  const rowLen = 1 + w * 3; // filter byte + RGB per row
  const raw = Buffer.alloc(h * rowLen);
  for (let y = 0; y < h; y++) {
    for (let i = 1; i < rowLen; i++) raw[y * rowLen + i] = (Math.random() * 256) | 0;
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function transportPair() {
  let open = true;
  const aBuf: string[] = [];
  const bBuf: string[] = [];
  let aWaiter: ((line: string | null) => void) | null = null;
  let bWaiter: ((line: string | null) => void) | null = null;

  const wakeA = (line: string | null) => {
    if (aWaiter) {
      const w = aWaiter;
      aWaiter = null;
      w(line);
    } else if (line !== null) {
      aBuf.push(line);
    }
  };
  const wakeB = (line: string | null) => {
    if (bWaiter) {
      const w = bWaiter;
      bWaiter = null;
      w(line);
    } else if (line !== null) {
      bBuf.push(line);
    }
  };

  const aTransport: RpcTransport = {
    write: (line) => {
      if (!open) throw new Error("a closed");
      wakeB(line.replace(/\n$/, ""));
    },
    readLine: () => {
      if (aBuf.length > 0) return Promise.resolve(aBuf.shift()!);
      if (!open) return Promise.resolve(null);
      return new Promise<string | null>((resolve) => (aWaiter = resolve));
    },
    close: () => {
      wakeA(null);
    },
  };
  const bTransport: RpcTransport = {
    write: (line) => {
      if (!open) throw new Error("b closed");
      wakeA(line.replace(/\n$/, ""));
    },
    readLine: () => {
      if (bBuf.length > 0) return Promise.resolve(bBuf.shift()!);
      if (!open) return Promise.resolve(null);
      return new Promise<string | null>((resolve) => (bWaiter = resolve));
    },
    close: () => {
      wakeB(null);
    },
  };

  return {
    aTransport,
    bTransport,
    closeAll: () => {
      open = false;
      wakeA(null);
      wakeB(null);
    },
    open: () => open,
  };
}

async function settled() {
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
}

describe("server / protocol handlers", () => {
  let tp: ReturnType<typeof transportPair>;
  let server: Peer;
  let client: Peer;
  let serverHandle: ReturnType<typeof registerServer> | null = null;

  /** Dispose the last registered server handle (watchers, sessions). */
  async function serverHandleDispose(): Promise<void> {
    const handle = serverHandle;
    serverHandle = null;
    if (handle) await handle.dispose();
  }

  beforeEach(() => {
    sessionsById.clear();
    vi.clearAllMocks();
    tp = transportPair();
    server = new Peer({ transport: tp.aTransport, debug: false });
    client = new Peer({ transport: tp.bTransport, debug: false });
  });

  afterEach(async () => {
    await serverHandleDispose();
    tp.closeAll();
    await Promise.allSettled([server.close(), client.close()]);
  });

  it("initialize returns protocolVersion + capabilities", async () => {
    registerServer(server, { defaultCwd: "/tmp" });
    const initParams: InitializeParams = {
      protocolVersion: PROTOCOL_VERSION,
      cwd: "/work",
      permissionMode: "ask",
      clientInfo: { name: "test", version: "0.0.0" },
    };
    const res = await client.request<
      InitializeParams,
      {
        protocolVersion: number;
        capabilities: {
          config?: boolean;
          setModel?: boolean;
          providers?: string[];
        };
      }
    >("initialize", initParams);
    expect(res.protocolVersion).toBe(PROTOCOL_VERSION);
    expect(res.capabilities).toBeTruthy();
    expect(res.capabilities.config).toBe(true);
    expect(res.capabilities.setModel).toBe(true);
    // Advertised providers must match the implemented set (ProviderName).
    expect([...(res.capabilities.providers ?? [])].sort()).toEqual(["anthropic", "azure", "bedrock", "copilot", "gemini", "openai"]);
  });

  it("initialize advertises fine-grained features and the additive minor (WS11)", async () => {
    registerServer(server, { defaultCwd: "/tmp" });
    const res = await client.request<
      InitializeParams,
      {
        protocolVersion: number;
        protocolMinor?: number;
        capabilities: { features?: Record<string, boolean> };
      }
    >("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      clientInfo: { name: "test", version: "0.0.0" },
    });
    expect(res.protocolMinor).toBeGreaterThanOrEqual(1);
    // The wire actually carries the feature map end-to-end (handler → schema
    // → NDJSON → client), and every key is a positive boolean.
    expect(res.capabilities.features).toBeTruthy();
    expect(res.capabilities.features?.team).toBe(true);
    expect(res.capabilities.features?.teamIsolation).toBe(true);
    expect(res.capabilities.features?.backgroundSubagents).toBe(true);
    for (const [key, v] of Object.entries(res.capabilities.features ?? {})) {
      if (key === "terminal") expect(typeof v).toBe("boolean");
      else expect(v).toBe(true);
    }
  });

  it("accepts a minimal initialize (Desktop engine probe shape)", async () => {
    registerServer(server, { defaultCwd: "/tmp" });
    // cwd / permissionMode are optional on the wire: the Desktop app probes a
    // live daemon with just the version + clientInfo and requires git support.
    const res = await client.request<
      {
        protocolVersion: number;
        clientInfo: { name: string; version: string };
      },
      { protocolVersion: number; capabilities: { git?: boolean } }
    >("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      clientInfo: { name: "codepilot-desktop", version: "probe" },
    });
    expect(res.protocolVersion).toBe(PROTOCOL_VERSION);
    expect(typeof res.capabilities.git).toBe("boolean");
  });

  it("rejects invalid sessionId at the trust boundary (before any handler runs)", async () => {
    registerServer(server, { defaultCwd: "/tmp" });
    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd: "/work",
      permissionMode: "ask",
      clientInfo: { name: "test", version: "0.0.0" },
    });
    // Inline-typed method (no registered schema) — still guarded by the
    // sessionId file-name invariant.
    await expect(
      client.request("session/pin", {
        sessionId: "../etc/passwd",
        pinned: true,
      }),
    ).rejects.toMatchObject({ code: -32602 });
    // Schema-backed method: a missing required field is InvalidParams too.
    await expect(client.request("session/models/set", { sessionId: "ok-id" })).rejects.toMatchObject({ code: -32602 });
  });

  it("session/rename forwards id and name to the core sidecar writer", async () => {
    registerServer(server, { defaultCwd: "/tmp" });
    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd: "/work",
      permissionMode: "ask",
      clientInfo: { name: "test", version: "0.0.0" },
    });
    vi.mocked(renameSession).mockClear();
    const res = await client.request("session/rename", {
      sessionId: "some-id",
      name: "investigation",
    });
    expect(res).toEqual({ ok: true });
    expect(vi.mocked(renameSession)).toHaveBeenCalledWith("some-id", "investigation");
  });

  it("session/delete removes non-live sessions but refuses live ones", async () => {
    registerServer(server, { defaultCwd: "/tmp" });
    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd: "/work",
      permissionMode: "ask",
      clientInfo: { name: "test", version: "0.0.0" },
    });
    vi.mocked(deleteSession).mockClear();
    // Non-live: no server-held writer, deletion goes straight through.
    const res = await client.request("session/delete", {
      sessionId: "cold-id",
    });
    expect(res).toEqual({ ok: true });
    expect(vi.mocked(deleteSession)).toHaveBeenCalledWith("cold-id");
    // Live: the server holds the writer — deleting underneath it would let the
    // writer recreate the transcript, so the request is rejected instead.
    const { sessionId } = await client.request<{}, { sessionId: string }>("session/new", {});
    vi.mocked(deleteSession).mockClear();
    await expect(client.request("session/delete", { sessionId })).rejects.toMatchObject({
      code: -32600,
    });
    expect(vi.mocked(deleteSession)).not.toHaveBeenCalled();
  });

  it("plugins/market returns the bundled discovery list with install-source descriptions", async () => {
    registerServer(server, { defaultCwd: "/tmp" });
    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd: "/work",
      permissionMode: "ask",
      clientInfo: { name: "test", version: "0.0.0" },
    });
    const res = await client.request<
      { query?: string },
      {
        plugins: Array<{ name: string; source: string }>;
        describe: Record<string, string>;
      }
    >("plugins/market", {});
    // The GitHub-hosted (bundled-seed) discovery entry point yields installable
    // plugins, each with a human-readable install-source line for confirmation.
    expect(res.plugins.length).toBeGreaterThan(0);
    const first = res.plugins[0]!;
    expect(typeof first.name).toBe("string");
    expect(typeof first.source).toBe("string");
    expect(res.describe[first.name]).toContain(first.source);
    // The query filter narrows the list.
    const filtered = await client.request<{ query?: string }, { plugins: Array<{ name: string }> }>("plugins/market", { query: "security" });
    expect(filtered.plugins.some((p) => p.name === "security-audit")).toBe(true);
  });

  it("config/get redacts api keys and lists selectable models", async () => {
    registerServer(server, { defaultCwd: "/tmp" });
    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd: "/tmp",
      permissionMode: "ask",
      clientInfo: { name: "t", version: "0" },
    });
    const snap = await client.request<
      {},
      {
        active: { onboardedAt?: string };
        providers: Record<string, { hasApiKey?: boolean; apiKeyHint?: string; apiKey?: string }>;
        selectableModels: Array<{ id: string }>;
        templates: unknown[];
      }
    >("config/get", {});
    expect(snap.providers.deepseek?.hasApiKey).toBe(true);
    expect(snap.providers.deepseek?.apiKeyHint).toBe("-xyz");
    expect(snap.providers.deepseek?.apiKey).toBeUndefined();
    expect(snap.selectableModels.some((m) => m.id === "deepseek/deepseek-reasoner")).toBe(true);
    expect(snap.templates.length).toBeGreaterThan(0);
    // The first-run marker is surfaced so a remote TUI won't re-show setup.
    expect(snap.active.onboardedAt).toBe("2026-01-02T03:04:05.000Z");
  });

  it("config/setSandbox persists the mode and hot-applies to a live session", async () => {
    registerServer(server, { defaultCwd: "/tmp" });
    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd: "/tmp",
      permissionMode: "ask",
      clientInfo: { name: "t", version: "0" },
    });
    const { sessionId } = await client.request<{}, { sessionId: string }>("session/new", {});
    const res = await client.request<
      { mode: string; sessionId: string },
      {
        sandbox: {
          mode: string;
          unavailable: boolean;
          backend: string;
          enforcement: string;
          missing: string[];
        };
      }
    >("config/setSandbox", { mode: "off", sessionId });
    expect(res.sandbox.mode).toBe("off");
    expect(res.sandbox.enforcement).toBe("unavailable");
    expect(res.sandbox.missing).toEqual(["os-sandbox"]);
    // Persisted to the (faked) user config file.
    expect((fakeUserConfig.sandbox as { mode?: string } | undefined)?.mode).toBe("off");
    // Hot-applied to the live session.
    const session = sessionsById.get(sessionId)!;
    expect(session.sandboxMode).toBe("off");
  });

  it("session/getUsage returns the server-side delegated cost projection", async () => {
    registerServer(server, { defaultCwd: "/tmp" });
    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd: "/tmp",
      permissionMode: "ask",
      clientInfo: { name: "t", version: "0" },
    });
    const { sessionId } = await client.request<{}, { sessionId: string }>("session/new", {});
    const res = await client.request<
      { sessionId: string },
      {
        input: number;
        costUSD?: number;
        subagents: { input: number; costUSD?: number };
        subagentRows: Array<{
          subagentSessionId?: string;
          teamMember?: string;
          usage: { costUSD?: number };
        }>;
      }
    >("session/introspection/usage", { sessionId });
    expect(res.input).toBe(300);
    expect(res.costUSD).toBeCloseTo(0.03);
    expect(res.subagents.input).toBe(200);
    expect(res.subagentRows[0]?.subagentSessionId).toBe("sub_1");
    expect(res.subagentRows[0]?.usage.costUSD).toBeCloseTo(0.02);
  });

  it("session/getSandboxStatus exposes enforcement and missing capabilities", async () => {
    registerServer(server, { defaultCwd: "/tmp" });
    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd: "/tmp",
      permissionMode: "ask",
      clientInfo: { name: "t", version: "0" },
    });
    const { sessionId } = await client.request<{}, { sessionId: string }>("session/new", {});
    const res = await client.request<{ sessionId: string }, { sandbox: { backend: string; enforcement: string; missing: string[] } }>(
      "session/sandbox/status",
      { sessionId },
    );
    expect(res.sandbox).toMatchObject({
      backend: "none",
      enforcement: "unavailable",
      missing: ["os-sandbox"],
      network: { mode: "proxy", enforcement: "enforced", allowCount: 0 },
    });
  });

  it("session/permissions/profile exposes the shared permission explanation", async () => {
    registerServer(server, { defaultCwd: "/tmp" });
    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd: "/tmp",
      permissionMode: "ask",
      clientInfo: { name: "t", version: "0" },
    });
    const { sessionId } = await client.request<{}, { sessionId: string }>("session/new", {});
    const res = await client.request<
      { sessionId: string },
      {
        profile: {
          permissionMode: string;
          sandboxMode: string;
          enforcement: string;
          network: { mode: string; allowCount: number };
          summary: string[];
          warnings: string[];
        };
      }
    >("session/permissions/profile", { sessionId });
    expect(res.profile).toMatchObject({
      permissionMode: "ask",
      sandboxMode: "workspace-write",
      enforcement: "unavailable",
      network: { mode: "proxy", allowCount: 0 },
      warnings: [],
    });
    expect(res.profile.summary).toContain("Every unmatched tool call requires approval.");
  });

  it("session/environment composes provider, search backend and resolved profile in one server-computed answer", async () => {
    registerServer(server, { defaultCwd: "/tmp" });
    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd: "/tmp",
      permissionMode: "ask",
      clientInfo: { name: "t", version: "0" },
    });
    const { sessionId } = await client.request<{}, { sessionId: string }>("session/new", {});
    const res = await client.request<
      { sessionId: string },
      {
        model: string;
        provider?: string;
        search: { backend: string; mode: string; keyed: boolean };
        profile: {
          permissionMode: string;
          sandboxMode: string;
          summary: string[];
        };
      }
    >("session/environment", { sessionId });
    expect(res.model).toBe("claude-sonnet-4-5");
    expect(res.provider).toBe("anthropic");
    expect(res.search.backend).toBe("exa");
    expect(res.search.mode).toBe("auto");
    expect(typeof res.search.keyed).toBe("boolean");
    // The resolved profile rides the same composite answer — clients never
    // assemble fragments (and cannot diverge in phrasing).
    expect(res.profile.permissionMode).toBe("ask");
    expect(Array.isArray(res.profile.summary)).toBe(true);
    // Credential material must never cross the wire in either direction.
    expect(JSON.stringify(res)).not.toContain("apiKey");
  });

  it("config/setSandbox persists even without a live session", async () => {
    registerServer(server, { defaultCwd: "/tmp" });
    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd: "/tmp",
      permissionMode: "ask",
      clientInfo: { name: "t", version: "0" },
    });
    const res = await client.request<{ mode: string }, { sandbox: { mode: string } }>("config/setSandbox", { mode: "read-only" });
    expect(res.sandbox.mode).toBe("read-only");
    expect((fakeUserConfig.sandbox as { mode?: string } | undefined)?.mode).toBe("read-only");
  });

  it("config/setSandbox rejects an invalid mode", async () => {
    registerServer(server, { defaultCwd: "/tmp" });
    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd: "/tmp",
      permissionMode: "ask",
      clientInfo: { name: "t", version: "0" },
    });
    // Rejected at the wire boundary by the params schema — before the handler
    // runs — with the valid enum values named in the InvalidParams message.
    await expect(client.request("config/setSandbox", { mode: "bogus" })).rejects.toThrow(/invalid params for config\/setSandbox.*workspace-write/);
  });

  it("config/get reports the sandbox mode and permission mode", async () => {
    registerServer(server, { defaultCwd: "/tmp" });
    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd: "/tmp",
      permissionMode: "ask",
      clientInfo: { name: "t", version: "0" },
    });
    const snap = await client.request<{}, { sandbox: { mode: string }; permissionMode: string }>("config/get", {});
    expect(snap.sandbox.mode).toBe("workspace-write");
    expect(snap.permissionMode).toBe("auto");
  });

  it("session/new preserves the config permission mode when initialize omits one", async () => {
    vi.mocked(loadConfig).mockResolvedValueOnce({
      provider: "openai",
      model: "deepseek-chat",
      permissionMode: "auto",
      providers: {},
    } as never);
    registerServer(server, { defaultCwd: "/tmp" });
    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd: "/tmp",
      clientInfo: { name: "t", version: "0" },
    });
    await client.request("session/new", {});
    const opts = vi.mocked(createSession).mock.calls.at(-1)?.[0] as { config?: { permissionMode?: string } } | undefined;
    expect(opts?.config?.permissionMode).toBe("auto");
  });

  it("initialize permissionMode still overrides the config mode", async () => {
    vi.mocked(loadConfig).mockResolvedValueOnce({
      provider: "openai",
      model: "deepseek-chat",
      permissionMode: "auto",
      providers: {},
    } as never);
    registerServer(server, { defaultCwd: "/tmp" });
    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd: "/tmp",
      permissionMode: "ask",
      clientInfo: { name: "t", version: "0" },
    });
    await client.request("session/new", {});
    const opts = vi.mocked(createSession).mock.calls.at(-1)?.[0] as { config?: { permissionMode?: string } } | undefined;
    expect(opts?.config?.permissionMode).toBe("ask");
  });

  it("config/get lists the search-engine catalog", async () => {
    registerServer(server, { defaultCwd: "/tmp" });
    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd: "/tmp",
      permissionMode: "ask",
      clientInfo: { name: "t", version: "0" },
    });
    const snap = await client.request<{}, { webSearch: { engines: Array<{ id: string }> } }>("config/get", {});
    expect(snap.webSearch.engines.length).toBeGreaterThan(0);
    expect(snap.webSearch.engines.some((e) => e.id === "brave")).toBe(true);
  });

  it("config/setWebSearch persists a custom template to the shared config", async () => {
    registerServer(server, { defaultCwd: "/tmp" });
    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd: "/tmp",
      permissionMode: "ask",
      clientInfo: { name: "t", version: "0" },
    });
    const res = await client.request<
      {
        provider: string;
        apiKey: string;
        engineId: string;
        env: Record<string, string>;
        custom: { url: string };
      },
      {
        webSearch: {
          provider?: string;
          hasApiKey: boolean;
          customUrl?: string;
          engineId?: string;
          env?: Record<string, string>;
        };
      }
    >("config/setWebSearch", {
      provider: "custom",
      apiKey: "sk-search-123",
      engineId: "tavily",
      env: { SEARXNG_URL: "https://searx.example" },
      custom: { url: "https://api.example.com/s?q={query}" },
    });
    expect(res.webSearch.provider).toBe("custom");
    expect(res.webSearch.hasApiKey).toBe(true);
    expect(res.webSearch.customUrl).toBe("https://api.example.com/s?q={query}");
    expect(res.webSearch.engineId).toBe("tavily");
    expect(res.webSearch.env).toEqual({ SEARXNG_URL: "https://searx.example" });
    const stored = fakeUserConfig.webSearch as {
      provider?: string;
      apiKey?: string;
      engineId?: string;
      env?: Record<string, string>;
      custom?: { url?: string };
    };
    expect(stored.provider).toBe("custom");
    expect(stored.custom?.url).toBe("https://api.example.com/s?q={query}");
    expect(stored.engineId).toBe("tavily");
    expect(stored.env?.SEARXNG_URL).toBe("https://searx.example");
  });

  it("config/setWebSearch accepts a structured keyless provider and provider null restores auto mode", async () => {
    registerServer(server, { defaultCwd: "/tmp" });
    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd: "/tmp",
      permissionMode: "ask",
      clientInfo: { name: "t", version: "0" },
    });
    const keyed = await client.request<{ provider: string; apiKey: string }, { webSearch: { provider?: string; hasApiKey: boolean } }>("config/setWebSearch", {
      provider: "exa",
      apiKey: "exa-key",
    });
    expect(keyed.webSearch).toMatchObject({ provider: "exa", hasApiKey: true });
    expect((fakeUserConfig.webSearch as { provider?: string }).provider).toBe("exa");

    const auto = await client.request<{ provider: null }, { webSearch: { provider?: string; hasApiKey: boolean } }>("config/setWebSearch", { provider: null });
    expect(auto.webSearch.provider).toBeUndefined();
    expect((fakeUserConfig.webSearch as { provider?: string }).provider).toBeUndefined();
    // Auto mode can still use a configured custom endpoint/key as one chain
    // layer, so returning to auto does not destroy those settings.
    expect(auto.webSearch.hasApiKey).toBe(true);
  });

  it("config/setWebSearch(duckduckgo) clears a stale key/template", async () => {
    registerServer(server, { defaultCwd: "/tmp" });
    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd: "/tmp",
      permissionMode: "ask",
      clientInfo: { name: "t", version: "0" },
    });
    await client.request("config/setWebSearch", {
      provider: "custom",
      apiKey: "sk-x",
      custom: { url: "https://x/s" },
    });
    const res = await client.request<{ provider: string }, { webSearch: { provider?: string; hasApiKey: boolean } }>("config/setWebSearch", {
      provider: "duckduckgo",
    });
    expect(res.webSearch.provider).toBe("duckduckgo");
    expect(res.webSearch.hasApiKey).toBe(false);
    const stored = fakeUserConfig.webSearch as {
      apiKey?: string;
      custom?: unknown;
      engineId?: string;
      env?: unknown;
    };
    expect(stored.apiKey).toBeUndefined();
    expect(stored.custom).toBeUndefined();
    expect(stored.engineId).toBeUndefined();
    expect(stored.env).toBeUndefined();
  });

  it("mcp/list-project returns an empty list for a workspace with no project MCP servers", async () => {
    registerServer(server, { defaultCwd: "/tmp" });
    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd: "/tmp",
      permissionMode: "ask",
      clientInfo: { name: "t", version: "0" },
    });
    const res = await client.request<{ cwd?: string }, { servers: Array<{ name: string; summary: string; trusted: boolean }> }>("mcp/list-project", {});
    expect(res.servers).toEqual([]);
  });

  it("mcp/approve-project rejects a name that is not project-sourced", async () => {
    registerServer(server, { defaultCwd: "/tmp" });
    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd: "/tmp",
      permissionMode: "ask",
      clientInfo: { name: "t", version: "0" },
    });
    await expect(client.request("mcp/approve-project", { name: "not-a-project-server" })).rejects.toThrow();
  });

  it("config/setOnboarded stamps the shared first-run marker idempotently", async () => {
    registerServer(server, { defaultCwd: "/tmp" });
    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd: "/tmp",
      permissionMode: "ask",
      clientInfo: { name: "t", version: "0" },
    });
    const first = await client.request<{}, { onboardedAt: string }>("config/setOnboarded", {});
    expect(typeof first.onboardedAt).toBe("string");
    expect(fakeUserConfig.onboardedAt).toBe(first.onboardedAt);
    // A second call keeps the original stamp (idempotent).
    const second = await client.request<{}, { onboardedAt: string }>("config/setOnboarded", {});
    expect(second.onboardedAt).toBe(first.onboardedAt);
  });

  it("session/setModel switches model and emits model event", async () => {
    registerServer(server, { defaultCwd: "/tmp" });
    const events: unknown[] = [];
    client.onNotification("event", (params) => events.push(params));
    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd: "/tmp",
      permissionMode: "ask",
      clientInfo: { name: "t", version: "0" },
    });
    const { sessionId } = await client.request<{}, { sessionId: string }>("session/new", {});
    const res = await client.request<{ sessionId: string; model: string; providerId?: string }, { model: string; providerId?: string }>("session/models/set", {
      sessionId,
      model: "deepseek-reasoner",
      providerId: "deepseek",
    });
    expect(res.model).toBe("deepseek-reasoner");
    expect(res.providerId).toBe("deepseek");
    await settled();
    const modelEv = events.find((e: any) => e?.event?.type === "model") as any;
    expect(modelEv?.event?.model).toBe("deepseek-reasoner");
    expect(modelEv?.event?.providerId).toBe("deepseek");
  });

  it("initialize rejects mismatched protocolVersion with -32004", async () => {
    registerServer(server);
    try {
      await client.request("initialize", {
        protocolVersion: 999,
        cwd: "/",
        permissionMode: "ask",
        clientInfo: { name: "x", version: "0" },
      });
      throw new Error("should have rejected");
    } catch (err) {
      expect(err).toBeInstanceOf(RpcError);
      expect((err as RpcError).code).toBe(-32004);
      expect((err as RpcError).data).toMatchObject({
        supported: { min: PROTOCOL_VERSION, max: PROTOCOL_VERSION },
      });
    }
  });

  it("session/new + prompt/send forwards events and routes permission via reverse request", async () => {
    registerServer(server, {
      defaultCwd: "/work",
      defaultPermissionMode: "ask",
    });

    // Client auto-approves the reverse request so the prompt can complete.
    // Per the protocol the client must BOTH reply to the `permission/request`
    // reverse call AND send `permission/respond` carrying the decision.
    let sawReverseReq = false;
    client.onRequest<{ requestId: string }, Record<string, never>>("permission/request", async ({ requestId }) => {
      sawReverseReq = true;
      // Fire-and-forget the decision through permission/respond.
      void client.request("permission/respond", {
        requestId,
        decision: "allow",
      });
      return {};
    });

    // Capture server→client event notifications.
    const events: unknown[] = [];
    client.onNotification("event", (params) => {
      events.push(params);
    });

    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd: "/work",
      permissionMode: "ask",
      clientInfo: { name: "t", version: "0" },
    });

    const { sessionId } = await client.request<{}, { sessionId: string }>("session/new", {});
    expect(sessionId).toMatch(/^s\d+$/);

    const promptP = client.request("prompt/send", { sessionId, text: "hi" });
    await promptP;
    await settled();
    expect(sawReverseReq).toBe(true);
    expect(events.length).toBeGreaterThan(0);
    const messages = events.filter((e: any) => e?.event?.type === "message" && e.event.role === "assistant");
    expect(messages.length).toBeGreaterThan(0);
  });

  it("forwards sandboxEscalationScope and provenance on permission/request reverse payloads", async () => {
    registerServer(server, {
      defaultCwd: "/work",
      defaultPermissionMode: "ask",
    });

    let seen: Record<string, unknown> | undefined;
    client.onRequest<{ requestId: string }, Record<string, never>>("permission/request", async (p) => {
      seen = p;
      void client.request("permission/respond", {
        requestId: p.requestId,
        decision: "deny",
      });
      return {};
    });

    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd: "/work",
      permissionMode: "ask",
      clientInfo: { name: "t", version: "0" },
    });
    const { sessionId } = await client.request<{}, { sessionId: string }>("session/new", {});
    const scope = {
      denialKind: "network",
      target: "api.example.com",
      network: true,
      hosts: ["api.example.com", "cdn.example.com"],
    };
    const provenance = {
      kind: "ask-rule" as const,
      detail: "bash:*",
      subject: "bash",
      ruleScope: "project" as const,
    };
    sessionsById.get(sessionId)!.permissionRequestOverrides = {
      sandboxEscalation: true,
      sandboxEscalationScope: scope,
      provenance,
    };
    await client.request("prompt/send", { sessionId, text: "hi" });
    await settled();

    expect(seen).toMatchObject({ sandboxEscalation: true, sandboxEscalationScope: scope, provenance });
    expect(PermissionRequestParamsSchema.safeParse(seen).success).toBe(true);
  });

  it("decline-with-feedback: permission/respond feedback reaches core as a deny resolution", async () => {
    registerServer(server, {
      defaultCwd: "/work",
      defaultPermissionMode: "ask",
    });

    client.onRequest<{ requestId: string }, Record<string, never>>("permission/request", async ({ requestId }) => {
      void client.request("permission/respond", {
        requestId,
        decision: "deny",
        feedback: "edit b.txt instead",
      });
      return {};
    });

    const events: unknown[] = [];
    client.onNotification("event", (params) => events.push(params));

    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd: "/work",
      permissionMode: "ask",
      clientInfo: { name: "t", version: "0" },
    });
    const { sessionId } = await client.request<{}, { sessionId: string }>("session/new", {});
    await client.request("prompt/send", { sessionId, text: "hi" });
    await settled();

    // The FakeSession reflects the resolution it received from core: a deny
    // whose feedback rode through as the tool_result content.
    const toolResult = events.find((e: any) => e?.event?.type === "tool_result");
    expect((toolResult as any)?.event?.content).toBe("edit b.txt instead");
    expect((toolResult as any)?.event?.isError).toBe(true);
    const msg = events.find((e: any) => e?.event?.type === "message" && e.event.role === "assistant");
    expect((msg as any)?.event?.content?.[0]?.text).toContain("feedback=edit b.txt instead");
  });

  it("a second permission/respond for an already-approved prompt is an idempotent no-op", async () => {
    registerServer(server, {
      defaultCwd: "/work",
      defaultPermissionMode: "ask",
    });
    let requestId = "";
    client.onRequest<{ requestId: string }, Record<string, never>>("permission/request", async (p) => {
      requestId = p.requestId;
      void client.request("permission/respond", { requestId: p.requestId, decision: "allow" });
      return {};
    });
    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd: "/work",
      permissionMode: "ask",
      clientInfo: { name: "t", version: "0" },
    });
    const { sessionId } = await client.request<{}, { sessionId: string }>("session/new", {});
    await client.request("prompt/send", { sessionId, text: "hi" });
    await settled();
    expect(requestId).not.toBe("");
    // A late approval from a notification/another window must not error.
    await expect(client.request("permission/respond", { requestId, decision: "deny" })).resolves.toEqual({});
  });

  it("permission/respond without a pending request returns -32602", async () => {
    registerServer(server);
    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd: "/",
      permissionMode: "ask",
      clientInfo: { name: "t", version: "0" },
    });
    try {
      await client.request("permission/respond", {
        requestId: "pr_unknown",
        decision: "allow",
      });
      throw new Error("should have rejected");
    } catch (err) {
      expect(err).toBeInstanceOf(RpcError);
      expect((err as RpcError).code).toBe(-32602);
    }
  });

  it("question/request round-trips answers via question/respond", async () => {
    registerServer(server, {
      defaultCwd: "/work",
      defaultPermissionMode: "ask",
    });

    let sawQuestion = false;
    client.onRequest<{ requestId: string; questions: Array<{ id: string }> }, Record<string, never>>("question/request", async ({ requestId, questions }) => {
      sawQuestion = true;
      expect(questions[0]?.id).toBe("confirm");
      void client.request("question/respond", {
        requestId,
        answers: { confirm: "Yes" },
      });
      return {};
    });

    const events: Array<{
      event?: { type: string; content?: Array<{ text?: string }> };
    }> = [];
    client.onNotification("event", (params) => {
      events.push(params as never);
    });

    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd: "/work",
      permissionMode: "ask",
      clientInfo: { name: "t", version: "0" },
    });
    const { sessionId } = await client.request<{}, { sessionId: string }>("session/new", {});
    await client.request("prompt/send", { sessionId, text: "ask" });
    await settled();
    expect(sawQuestion).toBe(true);
    const final = events.map((e) => e.event).find((e) => e?.type === "message" && e.content?.[0]?.text?.includes("answers="));
    expect(final?.content?.[0]?.text).toContain('"confirm":"Yes"');
  });

  it("diagnostics/request round-trips LSP diagnostics via an inline reply", async () => {
    registerServer(server, {
      defaultCwd: "/work",
      defaultPermissionMode: "ask",
    });

    let sawDiag = false;
    client.onRequest<{ sessionId: string; path?: string }, unknown>("diagnostics/request", async ({ path }) => {
      sawDiag = true;
      expect(path).toBe("a.ts");
      // Inline reply — no separate diagnostics/respond.
      return {
        diagnostics: [{ line: 7, severity: "error", message: "boom" }],
      };
    });

    const events: Array<{
      event?: { type: string; content?: Array<{ text?: string }> };
    }> = [];
    client.onNotification("event", (params) => {
      events.push(params as never);
    });

    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd: "/work",
      permissionMode: "ask",
      clientInfo: { name: "t", version: "0" },
    });
    const { sessionId } = await client.request<{}, { sessionId: string }>("session/new", {});
    await client.request("prompt/send", { sessionId, text: "diag" });
    await settled();
    expect(sawDiag).toBe(true);
    const final = events.map((e) => e.event).find((e) => e?.type === "message" && e.content?.[0]?.text?.includes("diags="));
    expect(final?.content?.[0]?.text).toContain('"message":"boom"');
  });

  it("diagnostics provider reports unavailable (null) when the host does not handle the request", async () => {
    registerServer(server, {
      defaultCwd: "/work",
      defaultPermissionMode: "ask",
    });
    // No diagnostics/request handler registered → the reverse request rejects
    // (method not found); the bridge returns null so the session's own
    // language servers can answer instead.

    const events: Array<{
      event?: { type: string; content?: Array<{ text?: string }> };
    }> = [];
    client.onNotification("event", (params) => {
      events.push(params as never);
    });

    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd: "/work",
      permissionMode: "ask",
      clientInfo: { name: "t", version: "0" },
    });
    const { sessionId } = await client.request<{}, { sessionId: string }>("session/new", {});
    await client.request("prompt/send", { sessionId, text: "diag" });
    await settled();
    const final = events.map((e) => e.event).find((e) => e?.type === "message" && e.content?.[0]?.text?.includes("diags="));
    expect(final?.content?.[0]?.text).toContain("diags=null");
  });

  it("commands/list returns shared built-in commands for the /menu", async () => {
    registerServer(server, {
      defaultCwd: process.cwd(),
      defaultPermissionMode: "ask",
    });
    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd: process.cwd(),
      permissionMode: "ask",
      clientInfo: { name: "t", version: "0" },
    });
    const res = await client.request<
      { cwd?: string },
      {
        commands: Array<{ name: string; source: string; kind: string }>;
        warnings: string[];
      }
    >("commands/list", {});
    const names = res.commands.map((c) => c.name);
    // Shared built-ins are advertised; TUI-only ones (exit/remote/connect/setup/
    // vim/web) are not.
    expect(names).toContain("compact");
    expect(names).toContain("clear");
    expect(names).toContain("model");
    expect(names).toContain("goal");
    expect(names).toContain("init");
    expect(names).not.toContain("exit");
    expect(names).not.toContain("remote");
    expect(names).not.toContain("setup");
    expect(names).not.toContain("vim");
    // Every advertised built-in carries source "builtin" and kind "local" so a
    // GUI client can tell local actions apart from prompt-expanding commands.
    const model = res.commands.find((c) => c.name === "model")!;
    expect(model.source).toBe("builtin");
    expect(model.kind).toBe("local");
    expect(res.commands.every((c) => c.kind === "local" || c.kind === "prompt")).toBe(true);
  });

  it("workspace/complete returns file candidates for an @mention query", async () => {
    registerServer(server, {
      defaultCwd: process.cwd(),
      defaultPermissionMode: "ask",
    });
    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd: process.cwd(),
      permissionMode: "ask",
      clientInfo: { name: "t", version: "0" },
    });
    const res = await client.request<
      { query: string; kinds?: string[]; cwd?: string },
      {
        candidates: Array<{ kind: string; value: string; label: string }>;
        truncated?: boolean;
      }
    >("workspace/complete", {
      query: "package",
      kinds: ["file"],
      cwd: process.cwd(),
    });
    expect(Array.isArray(res.candidates)).toBe(true);
    // The protocol package has a package.json → should surface as a file candidate.
    expect(res.candidates.some((c) => c.kind === "file" && c.value.includes("package.json"))).toBe(true);
  });

  it("workspace/complete path-scopes children and reports truncated", async () => {
    const root = mkdtempSync(join(tmpdir(), "cp-complete-"));
    try {
      mkdirSync(join(root, "pkg", "nested"), { recursive: true });
      writeFileSync(join(root, "pkg", "a.ts"), "a");
      writeFileSync(join(root, "pkg", "b.ts"), "b");
      writeFileSync(join(root, "pkg", "c.ts"), "c");
      writeFileSync(join(root, "top.ts"), "t");
      registerServer(server, {
        defaultCwd: root,
        defaultPermissionMode: "ask",
      });
      await client.request("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        cwd: root,
        permissionMode: "ask",
        clientInfo: { name: "t", version: "0" },
      });
      // Empty query → immediate children of cwd (scoped), not a flat dump.
      const top = await client.request<
        { query: string; kinds?: string[]; maxResults?: number; cwd?: string },
        {
          candidates: Array<{ kind: string; value: string }>;
          truncated?: boolean;
        }
      >("workspace/complete", {
        query: "",
        kinds: ["file"],
        cwd: root,
        maxResults: 40,
      });
      expect(top.candidates.some((c) => c.value === "top.ts" || c.value.endsWith("top.ts"))).toBe(true);
      expect(top.candidates.some((c) => c.kind === "dir" && c.value.replace(/\\/g, "/").startsWith("pkg"))).toBe(true);
      // Prefix `pkg/` → only that directory's children.
      const scoped = await client.request<
        { query: string; kinds?: string[]; maxResults?: number; cwd?: string },
        {
          candidates: Array<{ kind: string; value: string }>;
          truncated?: boolean;
        }
      >("workspace/complete", {
        query: "pkg/",
        kinds: ["file"],
        cwd: root,
        maxResults: 40,
      });
      const vals = scoped.candidates.map((c) => c.value.replace(/\\/g, "/"));
      expect(vals.some((v) => v === "pkg/a.ts" || v.endsWith("pkg/a.ts"))).toBe(true);
      expect(vals.every((v) => v.startsWith("pkg/") || v.includes("/pkg/"))).toBe(true);
      expect(vals.some((v) => v.includes("top.ts"))).toBe(false);
      // Tiny cap → truncated flag.
      const capped = await client.request<
        { query: string; kinds?: string[]; maxResults?: number; cwd?: string },
        {
          candidates: Array<{ kind: string; value: string }>;
          truncated?: boolean;
        }
      >("workspace/complete", {
        query: "pkg/",
        kinds: ["file"],
        cwd: root,
        maxResults: 2,
      });
      expect(capped.candidates.length).toBeLessThanOrEqual(2);
      expect(capped.truncated).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("session/compact and session/clear-context are handled (local actions)", async () => {
    registerServer(server, {
      defaultCwd: process.cwd(),
      defaultPermissionMode: "ask",
    });
    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd: process.cwd(),
      permissionMode: "ask",
      clientInfo: { name: "t", version: "0" },
    });
    const { sessionId } = await client.request<{}, { sessionId: string }>("session/new", {});
    // compact on a fresh session is a no-op but must resolve ok (not error).
    const c = await client.request<{ sessionId: string }, { ok: true }>("session/compaction/compact", { sessionId });
    expect(c.ok).toBe(true);
    // clear-context with no prior work returns cleared:false (nothing to archive).
    const cl = await client.request<{ sessionId: string }, { cleared: boolean }>("session/compaction/clear", { sessionId });
    expect(cl.cleared).toBe(false);

    const dc = await client.request<{ sessionId: string }, { ok: true }>("session/compaction/compact", { sessionId });
    expect(dc.ok).toBe(true);
    const dcl = await client.request<{ sessionId: string }, { cleared: boolean }>("session/compaction/clear", { sessionId });
    expect(dcl.cleared).toBe(false);
    const pin = await client.request<{ sessionId: string; messageId: string }, { ok: boolean; pinned: string[] }>("session/compaction/pinMessage", {
      sessionId,
      messageId: "m1",
    });
    expect(pin).toEqual({ ok: true, pinned: ["m1"] });
    const report = await client.request<{ sessionId: string }, { totalTokens: number }>("session/compaction/report", { sessionId });
    expect(report.totalTokens).toBe(0);
    const count = await client.request<{ sessionId: string }, { inputTokens: number } | null>("session/compaction/countPrecise", { sessionId });
    expect(count).toBeNull();
  });

  it("session/rewindTargets and session/rewind are wired", async () => {
    registerServer(server, {
      defaultCwd: process.cwd(),
      defaultPermissionMode: "ask",
    });
    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd: process.cwd(),
      permissionMode: "ask",
      clientInfo: { name: "t", version: "0" },
    });
    const { sessionId } = await client.request<{}, { sessionId: string }>("session/new", {});
    const targets = await client.request<{ sessionId: string }, unknown[]>("session/history/rewindTargets", { sessionId });
    expect(targets).toEqual([]);
    await expect(client.request("session/history/rewind", { sessionId })).rejects.toBeInstanceOf(RpcError);
    await expect(client.request("session/history/rewindTargets", { sessionId: "nope" })).rejects.toBeInstanceOf(RpcError);

    const session = sessionsById.get(sessionId)!;
    session.rewindTargetList = [{ messageId: "m2", text: "second" }];
    session.rewindResult = {
      messageId: "m2",
      text: "second",
      turns: 1,
      restored: [],
      deleted: [],
    };
    session.rewindCalls.length = 0;
    expect(await client.request("session/history/rewindTargets", { sessionId })).toEqual(session.rewindTargetList);
    const result = await client.request("session/history/rewind", {
      sessionId,
      messageId: "m2",
      files: false,
    });
    expect(result).toEqual(session.rewindResult);
    expect(session.rewindCalls).toEqual([{ messageId: "m2", files: false }]);
  });

  it("session/editContext rejects an unknown session and an unknown target", async () => {
    registerServer(server, {
      defaultCwd: process.cwd(),
      defaultPermissionMode: "ask",
    });
    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd: process.cwd(),
      permissionMode: "ask",
      clientInfo: { name: "t", version: "0" },
    });
    await expect(
      client.request("session/history/editContext", {
        sessionId: "nope",
        target: "m1",
        replacement: null,
      }),
    ).rejects.toBeInstanceOf(RpcError);
    const { sessionId } = await client.request<{}, { sessionId: string }>("session/new", {});
    await expect(
      client.request("session/history/editContext", {
        sessionId,
        target: "m1",
        replacement: null,
      }),
    ).rejects.toBeInstanceOf(RpcError);
  });

  it("session/compact rejects an unknown session", async () => {
    registerServer(server, {
      defaultCwd: process.cwd(),
      defaultPermissionMode: "ask",
    });
    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd: process.cwd(),
      permissionMode: "ask",
      clientInfo: { name: "t", version: "0" },
    });
    try {
      await client.request("session/compaction/compact", { sessionId: "nope" });
      throw new Error("should have rejected");
    } catch (err) {
      expect(err).toBeInstanceOf(RpcError);
    }
  });

  it("question/respond without a pending request returns -32602", async () => {
    registerServer(server);
    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd: "/",
      permissionMode: "ask",
      clientInfo: { name: "t", version: "0" },
    });
    try {
      await client.request("question/respond", {
        requestId: "q_unknown",
        answers: {},
      });
      throw new Error("should have rejected");
    } catch (err) {
      expect(err).toBeInstanceOf(RpcError);
      expect((err as RpcError).code).toBe(-32602);
    }
  });

  it("session/list returns summaries", async () => {
    registerServer(server, { defaultCwd: "/work" });
    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd: "/work",
      permissionMode: "ask",
      clientInfo: { name: "t", version: "0" },
    });
    // Pre-seed a session via the mocked createSession.
    await (createSession as unknown as ReturnType<typeof vi.fn>)({
      cwd: "/work",
    });
    const res = await client.request<{}, { sessions: Array<{ id: string }> }>("session/list", {});
    expect(res.sessions.length).toBeGreaterThanOrEqual(1);
    expect(listSessions).toHaveBeenCalled();
  });

  it("session/list over a remote grant is scoped to the granted cwds", async () => {
    // Seed sessions in two different workspaces.
    await (createSession as unknown as ReturnType<typeof vi.fn>)({
      cwd: "/work/a",
    });
    await (createSession as unknown as ReturnType<typeof vi.fn>)({
      cwd: "/work/b",
    });
    // Register a server whose connection is a QR remote grant for ONLY /work/a.
    serverHandle = registerServer(server, {
      defaultCwd: "/work/a",
      remoteGrant: {
        token: "t",
        createdAt: Date.now(),
        expiresAt: Date.now() + 3_600_000,
        cwd: "/work/a",
        cwds: ["/work/a"],
        caps: ["prompt", "cancel", "follow", "answer"],
      },
    });
    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd: "/work/a",
      permissionMode: "ask",
      clientInfo: { name: "t", version: "0" },
    });
    const res = await client.request<{}, { sessions: Array<{ id: string; cwd?: string }> }>("session/list", {});
    // Only the /work/a session is visible; /work/b is withheld.
    expect(res.sessions.length).toBeGreaterThanOrEqual(1);
    expect(res.sessions.every((s) => s.cwd === "/work/a")).toBe(true);
    expect(res.sessions.some((s) => s.cwd === "/work/b")).toBe(false);
  });

  it("session/search forwards the query and returns matching summaries", async () => {
    registerServer(server, { defaultCwd: "/work" });
    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd: "/work",
      permissionMode: "ask",
      clientInfo: { name: "t", version: "0" },
    });
    await (createSession as unknown as ReturnType<typeof vi.fn>)({
      cwd: "/work",
    });
    const res = await client.request<{ query: string }, { sessions: Array<{ id: string }> }>("session/search", { query: "session" });
    expect(res.sessions.length).toBeGreaterThanOrEqual(1);
  });

  it("session/search over a remote grant is scoped to the granted cwds", async () => {
    await (createSession as unknown as ReturnType<typeof vi.fn>)({
      cwd: "/work/a",
    });
    await (createSession as unknown as ReturnType<typeof vi.fn>)({
      cwd: "/work/b",
    });
    serverHandle = registerServer(server, {
      defaultCwd: "/work/a",
      remoteGrant: {
        token: "t",
        createdAt: Date.now(),
        expiresAt: Date.now() + 3_600_000,
        cwd: "/work/a",
        cwds: ["/work/a"],
        caps: ["prompt", "cancel", "follow", "answer"],
      },
    });
    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd: "/work/a",
      permissionMode: "ask",
      clientInfo: { name: "t", version: "0" },
    });
    const res = await client.request<{ query: string }, { sessions: Array<{ id: string; cwd?: string }> }>("session/search", { query: "session" });
    expect(res.sessions.length).toBeGreaterThanOrEqual(1);
    expect(res.sessions.every((s) => s.cwd === "/work/a")).toBe(true);
    expect(res.sessions.some((s) => s.cwd === "/work/b")).toBe(false);
  });

  it("session/getSandboxStatus over a remote grant remains readable as follow state", async () => {
    serverHandle = registerServer(server, {
      defaultCwd: "/work/a",
      remoteGrant: {
        token: "t",
        createdAt: Date.now(),
        expiresAt: Date.now() + 3_600_000,
        cwd: "/work/a",
        cwds: ["/work/a"],
        caps: ["follow"],
      },
    });
    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd: "/work/a",
      permissionMode: "ask",
      clientInfo: { name: "t", version: "0" },
    });
    const { sessionId } = await client.request<{}, { sessionId: string }>("session/new", {});
    const res = await client.request<{ sessionId: string }, { sandbox: { enforcement: string; network?: { mode: string } } }>("session/sandbox/status", {
      sessionId,
    });
    expect(res.sandbox.enforcement).toBe("unavailable");
    expect(res.sandbox.network?.mode).toBe("proxy");
  });

  it("session/resume over a remote grant refuses an out-of-scope workspace", async () => {
    // A session living in /work/b, which the grant does NOT authorize.
    const outside = await (createSession as unknown as ReturnType<typeof vi.fn>)({
      cwd: "/work/b",
    });
    serverHandle = registerServer(server, {
      defaultCwd: "/work/a",
      remoteGrant: {
        token: "t",
        createdAt: Date.now(),
        expiresAt: Date.now() + 3_600_000,
        cwd: "/work/a",
        cwds: ["/work/a"],
        caps: ["prompt", "cancel", "follow", "answer"],
      },
    });
    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd: "/work/a",
      permissionMode: "ask",
      clientInfo: { name: "t", version: "0" },
    });
    await expect(client.request("session/resume", { sessionId: outside.id })).rejects.toBeInstanceOf(RpcError);
  });

  it("a remote grant cannot point cwd-based RPCs at an unauthorized workspace", async () => {
    // Grant authorizes ONLY /work/a. Every cwd entry point must reject /work/b.
    serverHandle = registerServer(server, {
      defaultCwd: "/work/a",
      remoteGrant: {
        token: "t",
        createdAt: Date.now(),
        expiresAt: Date.now() + 3_600_000,
        cwd: "/work/a",
        cwds: ["/work/a"],
        caps: ["prompt", "cancel", "follow", "answer"],
      },
    });
    // initialize to an authorized cwd succeeds.
    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd: "/work/a",
      permissionMode: "ask",
      clientInfo: { name: "t", version: "0" },
    });
    // Re-initializing to an UNauthorized cwd (how the web client switches the
    // active workspace) must be refused — the former escalation vector.
    await expect(
      client.request("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        cwd: "/work/b",
        permissionMode: "ask",
        clientInfo: { name: "t", version: "0" },
      }),
    ).rejects.toBeInstanceOf(RpcError);
    // session/new, workspace/list, and commands/list at /work/b are refused too.
    await expect(client.request("session/new", { cwd: "/work/b" })).rejects.toBeInstanceOf(RpcError);
    await expect(client.request("workspace/list", { path: ".", cwd: "/work/b" })).rejects.toBeInstanceOf(RpcError);
    await expect(client.request("commands/list", { cwd: "/work/b" })).rejects.toBeInstanceOf(RpcError);
  });

  it("assertRemoteMethodAllowed enforces the default-deny map directly", async () => {
    const { assertRemoteMethodAllowed } = await import("../src/server.js");
    const full = {
      token: "t",
      createdAt: 0,
      expiresAt: 1,
      cwd: "/w",
      caps: ["prompt", "cancel", "follow", "answer"] as const,
    };
    const followOnly = { ...full, caps: ["follow"] as "follow"[] };
    const fullGrant = {
      ...full,
      caps: [...full.caps] as ("prompt" | "cancel" | "follow" | "answer")[],
    };
    // Unknown methods are denied even for a fully-capable grant.
    for (const m of ["workspace/write", "terminal/open", "config/set", "completion/complete", "nonexistent/method"]) {
      expect(() => assertRemoteMethodAllowed(fullGrant, m), m).toThrow(/does not allow/);
    }
    // Capability-gated methods respect the caps list.
    expect(() => assertRemoteMethodAllowed(fullGrant, "prompt/send")).not.toThrow();
    expect(() => assertRemoteMethodAllowed(fullGrant, "completion/cancel")).not.toThrow();
    expect(() => assertRemoteMethodAllowed(followOnly, "prompt/send")).toThrow(/missing capability/);
    expect(() => assertRemoteMethodAllowed(followOnly, "completion/cancel")).toThrow(/missing capability/);
    expect(() => assertRemoteMethodAllowed(followOnly, "session/list")).not.toThrow();
    expect(() => assertRemoteMethodAllowed(followOnly, "initialize")).not.toThrow();
  });

  it("completion/cancel over a cancel-capable grant leaves the connection healthy", async () => {
    serverHandle = registerServer(server, {
      defaultCwd: "/work/a",
      remoteGrant: {
        token: "t",
        createdAt: Date.now(),
        expiresAt: Date.now() + 3_600_000,
        cwd: "/work/a",
        cwds: ["/work/a"],
        caps: ["prompt", "cancel", "follow", "answer"],
      },
    });
    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd: "/work/a",
      permissionMode: "ask",
      clientInfo: { name: "t", version: "0" },
    });
    client.notify("completion/cancel", { requestId: "no-such-completion" });
    // The channel must survive the notification: a follow-up request round-trips.
    const res = await client.request<{}, { sessions: unknown[] }>("session/list", {});
    expect(Array.isArray(res.sessions)).toBe(true);
  });

  it("a remote grant denies-by-default any method not in the allowlist", async () => {
    // Security invariant: the scoped-grant gate is a DEFAULT-DENY per-method
    // allowlist (REMOTE_METHOD_CAPS). A privileged RPC that nobody added to the
    // map must be rejected for a phone grant — so a future privileged handler
    // added without an allowlist entry can never be silently reachable from a
    // scoped remote device. `workspace/write` is a registered handler that is
    // intentionally absent from REMOTE_METHOD_CAPS.
    serverHandle = registerServer(server, {
      defaultCwd: "/work/a",
      remoteGrant: {
        token: "t",
        createdAt: Date.now(),
        expiresAt: Date.now() + 3_600_000,
        cwd: "/work/a",
        cwds: ["/work/a"],
        caps: ["prompt", "cancel", "follow", "answer"],
      },
    });
    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd: "/work/a",
      permissionMode: "ask",
      clientInfo: { name: "t", version: "0" },
    });
    await expect(
      client.request("workspace/write", {
        cwd: "/work/a",
        path: "x.txt",
        content: "y",
      }),
    ).rejects.toBeInstanceOf(RpcError);
  });

  it("a remote grant is refused a method whose required capability it lacks", async () => {
    // The grant can follow but was NOT given the `prompt` capability, so
    // prompt/send (REMOTE_METHOD_CAPS["prompt/send"] === "prompt") must be
    // rejected even though the method IS in the allowlist.
    serverHandle = registerServer(server, {
      defaultCwd: "/work/a",
      remoteGrant: {
        token: "t",
        createdAt: Date.now(),
        expiresAt: Date.now() + 3_600_000,
        cwd: "/work/a",
        cwds: ["/work/a"],
        caps: ["follow"],
      },
    });
    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd: "/work/a",
      permissionMode: "ask",
      clientInfo: { name: "t", version: "0" },
    });
    await expect(client.request("prompt/send", { sessionId: "s1", text: "hi" })).rejects.toBeInstanceOf(RpcError);
  });

  it("a remote grant cannot reach a live session outside its granted workspaces", async () => {
    const outsideId = "outside-live-session";
    const outside = new FakeSession({ id: outsideId, cwd: "/work/b" });
    liveSessions.set(outsideId, {
      session: outside as never,
      holders: new Set(),
      prompts: new Map([
        [
          `${outsideId}#req1`,
          {
            kind: "permission",
            params: {
              sessionId: outsideId,
              requestId: `${outsideId}#req1`,
              toolName: "bash",
              input: {},
              reason: "test",
            },
            settle: () => {},
            declined: new Set(),
          },
        ],
      ]),
      instanceId: "outside-instance",
      seq: 1,
      backlog: [{ seq: 1, event: { type: "status", status: "busy" } }],
    });
    try {
      serverHandle = registerServer(server, {
        defaultCwd: "/work/a",
        remoteGrant: {
          token: "t",
          createdAt: Date.now(),
          expiresAt: Date.now() + 3_600_000,
          cwd: "/work/a",
          cwds: ["/work/a"],
          caps: ["prompt", "cancel", "follow", "answer", "manage"],
        },
      });
      await client.request("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        cwd: "/work/a",
        permissionMode: "ask",
        clientInfo: { name: "t", version: "0" },
      });
      const denied = [
        ["session/sandbox/status", { sessionId: outsideId }],
        ["session/project-trust", { sessionId: outsideId }],
        ["session/eventsSince", { sessionId: outsideId, sinceSeq: 0 }],
        ["session/history/undo", { sessionId: outsideId }],
        ["permission/respond", { requestId: `${outsideId}#req1`, decision: "allow" }],
        ["session/pin", { sessionId: outsideId, pinned: true }],
        ["session/archive", { sessionId: outsideId, archived: true }],
        ["session/rename", { sessionId: outsideId, name: "hijacked" }],
        ["session/delete", { sessionId: outsideId }],
      ] as const;
      for (const [method, params] of denied) {
        await expect(client.request(method, params), method).rejects.toBeInstanceOf(RpcError);
      }
      expect(vi.mocked(renameSession)).not.toHaveBeenCalled();
      expect(vi.mocked(deleteSession)).not.toHaveBeenCalled();
      // The foreign prompt was not settled by the rejected answer.
      expect(liveSessions.get(outsideId)?.prompts.has(`${outsideId}#req1`)).toBe(true);
    } finally {
      liveSessions.delete(outsideId);
    }
  });

  it("a remote grant cannot use cwd-based endpoints against a foreign workspace", async () => {
    const allowed = mkdtempSync(join(tmpdir(), "cp-grant-allowed-"));
    const outside = mkdtempSync(join(tmpdir(), "cp-grant-outside-"));
    try {
      serverHandle = registerServer(server, {
        defaultCwd: allowed,
        remoteGrant: {
          token: "t",
          createdAt: Date.now(),
          expiresAt: Date.now() + 3_600_000,
          cwd: allowed,
          cwds: [allowed],
          caps: ["prompt", "cancel", "follow", "answer"],
        },
      });
      await client.request("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        cwd: allowed,
        permissionMode: "ask",
        clientInfo: { name: "t", version: "0" },
      });
      const denied = [
        ["session/list", { cwd: outside }],
        ["session/search", { query: "x", cwd: outside }],
        ["session/introspection/describeAgents", { cwd: outside }],
        ["session/introspection/describeSkills", { cwd: outside }],
        ["session/introspection/commandGrants", { cwd: outside }],
        ["workspace/browse", { path: outside }],
        ["workspace/trust", { cwd: outside }],
        ["workspace/set-trust", { cwd: outside, trusted: true }],
        ["config/get", { cwd: outside }],
        ["session/new", { cwd: "" }],
      ] as const;
      for (const [method, params] of denied) {
        await expect(client.request(method, params), method).rejects.toBeInstanceOf(RpcError);
      }
      // Browsing defaults to the granted workspace and never advertises host roots.
      const browse = await client.request<{}, { path: string; roots: Array<{ path: string }> }>("workspace/browse", {});
      expect(browse.path).toBe(resolve(allowed));
      expect(browse.roots.map((r) => r.path)).toEqual([allowed]);
    } finally {
      await serverHandleDispose();
      rmSync(allowed, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("the local (ungranted) connection is unaffected by cwd-scope enforcement", async () => {
    // No remoteGrant → any cwd is allowed (the normal desktop/web case).
    registerServer(server, { defaultCwd: "/work/a" });
    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd: "/work/a",
      permissionMode: "ask",
      clientInfo: { name: "t", version: "0" },
    });
    // Re-initialize to a different workspace: allowed for a local connection.
    await expect(
      client.request("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        cwd: "/work/b",
        permissionMode: "ask",
        clientInfo: { name: "t", version: "0" },
      }),
    ).resolves.toBeTruthy();
  });

  it("workspace list/read/search are cwd-confined", async () => {
    const root = mkdtempSync(join(tmpdir(), "cp-workspace-"));
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src", "a.ts"), "const needle = 1;\n", "utf8");
    registerServer(server, { defaultCwd: root });
    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd: root,
      permissionMode: "ask",
      clientInfo: { name: "t", version: "0" },
    });
    const listed = (await client.request("workspace/list", {
      path: "src",
    })) as { entries: Array<{ name: string }> };
    expect(listed.entries.map((e) => e.name)).toContain("a.ts");
    const read = (await client.request("workspace/read", {
      path: "src/a.ts",
    })) as { content: string };
    expect(read.content).toContain("needle");
    const found = (await client.request("workspace/search", {
      query: "needle",
      path: "src",
    })) as {
      matches: Array<{ path: string; line: number }>;
      truncated: boolean;
    };
    expect(found.matches[0]).toMatchObject({ path: "src/a.ts", line: 1 });
    expect(found.truncated).toBe(false);
    await expect(client.request("workspace/search", { query: "needle", path: "missing" })).rejects.toBeInstanceOf(RpcError);
    const written = (await client.request("workspace/write", {
      path: "src/a.ts",
      content: "const needle = 2;\n",
      expectedSize: 18,
    })) as { size: number };
    expect(written.size).toBeGreaterThan(0);
    const updated = (await client.request("workspace/read", {
      path: "src/a.ts",
    })) as { content: string; hash: string };
    expect(updated.content).toContain("needle = 2");
    await expect(
      client.request("workspace/write", {
        path: "src/a.ts",
        content: "stale",
        expectedSize: 999,
      }),
    ).rejects.toBeInstanceOf(RpcError);
    await expect(
      client.request("workspace/write", {
        path: "src/a.ts",
        content: "stale",
        expectedHash: "bad",
      }),
    ).rejects.toBeInstanceOf(RpcError);
    const stat = (await client.request("workspace/stat", {
      path: "src/a.ts",
    })) as { exists: boolean; hash: string; size: number };
    expect(stat).toMatchObject({ exists: true, size: updated.content.length });
    expect(stat.hash).toHaveLength(64);
    await expect(client.request("workspace/write", { path: "../outside", content: "x" })).rejects.toBeInstanceOf(RpcError);
    rmSync(root, { recursive: true, force: true });
  });

  it("workspace/read downscales an over-cap image instead of returning a corrupt slice", async () => {
    const root = mkdtempSync(join(tmpdir(), "cp-img-read-"));
    writeFileSync(join(root, "big.png"), makeNoisePng(700, 700));
    registerServer(server, { defaultCwd: root });
    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd: root,
      permissionMode: "ask",
      clientInfo: { name: "t", version: "0" },
    });

    const read = (await client.request("workspace/read", {
      path: "big.png",
    })) as {
      content: string;
      truncated: boolean;
      encoding: string;
      mediaType?: string;
    };
    expect(read.encoding).toBe("base64");
    expect(read.mediaType).toBe("image/png");
    const buf = Buffer.from(read.content, "base64");
    if (!read.truncated) {
      // Host downsampler available: the preview is a complete, decodable image.
      expect(probeImageDimensions(buf)).toEqual({ width: 700, height: 700 });
    } else {
      // No sips/magick/convert on this host: byte-truncated fallback.
      expect(buf.length).toBe(512 * 1024);
    }
    rmSync(root, { recursive: true, force: true });
  });

  it("workspace/read allows an absolute path outside the workspace for a local client (agent-written files stay viewable)", async () => {
    // Workspace A is open; the agent wrote a file to directory B (delivery
    // root / approved target). Previewing it must not fail with
    // "workspace path escapes cwd".
    const a = mkdtempSync(join(tmpdir(), "cp-ws-a-"));
    const b = mkdtempSync(join(tmpdir(), "cp-ws-b-"));
    writeFileSync(join(b, "note.txt"), "written by the agent into B\n", "utf8");
    registerServer(server, { defaultCwd: a });
    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd: a,
      permissionMode: "ask",
      clientInfo: { name: "t", version: "0" },
    });

    const read = (await client.request("workspace/read", {
      path: join(b, "note.txt"),
    })) as {
      content: string;
      path: string;
    };
    expect(read.content).toContain("written by the agent into B");
    // Outside paths display as the absolute path, not a "../.." ladder.
    expect(read.path).toBe(join(b, "note.txt"));
    const stat = (await client.request("workspace/stat", {
      path: join(b, "note.txt"),
    })) as { exists: boolean };
    expect(stat.exists).toBe(true);
    const resolved = (await client.request("workspace/resolve", {
      path: join(b, "note.txt"),
    })) as { exists: boolean; absolute: string };
    expect(resolved).toMatchObject({
      exists: true,
      absolute: join(b, "note.txt"),
    });

    // Writes stay confined to the workspace.
    await expect(
      client.request("workspace/write", {
        path: join(b, "note.txt"),
        content: "x",
      }),
    ).rejects.toBeInstanceOf(RpcError);
    rmSync(a, { recursive: true, force: true });
    rmSync(b, { recursive: true, force: true });
  });

  it("workspace/read outside the workspace stays refused over a remote grant", async () => {
    const a = mkdtempSync(join(tmpdir(), "cp-ws-ga-"));
    const b = mkdtempSync(join(tmpdir(), "cp-ws-gb-"));
    writeFileSync(join(b, "note.txt"), "secret\n", "utf8");
    serverHandle = registerServer(server, {
      defaultCwd: a,
      remoteGrant: {
        token: "t",
        createdAt: Date.now(),
        expiresAt: Date.now() + 3_600_000,
        cwd: a,
        cwds: [a],
        caps: ["prompt", "cancel", "follow", "answer"],
      },
    });
    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd: a,
      permissionMode: "ask",
      clientInfo: { name: "t", version: "0" },
    });
    await expect(client.request("workspace/read", { path: join(b, "note.txt") })).rejects.toBeInstanceOf(RpcError);
    rmSync(a, { recursive: true, force: true });
    rmSync(b, { recursive: true, force: true });
  });

  it("workspace/read resolves a bare/relative name to the real nested file", async () => {
    // The model may reference "subagent.ts" (bare) or "src/subagent.ts"
    // (repo-relative). read must find the real file by basename/suffix and
    // open it instead of returning ENOENT.
    const root = mkdtempSync(join(tmpdir(), "cp-resolve-"));
    mkdirSync(join(root, "packages", "core", "src"), { recursive: true });
    writeFileSync(join(root, "packages", "core", "src", "subagent.ts"), "export const SUB = 1;\n", "utf8");
    registerServer(server, { defaultCwd: root });
    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd: root,
      permissionMode: "ask",
      clientInfo: { name: "t", version: "0" },
    });

    // Bare filename → resolved to the nested real file.
    const bare = (await client.request("workspace/read", {
      path: "subagent.ts",
    })) as { path: string; content: string };
    expect(bare.content).toContain("SUB = 1");
    expect(bare.path.replace(/\\/g, "/")).toBe("packages/core/src/subagent.ts");

    // Repo-relative suffix → same resolution.
    const suffix = (await client.request("workspace/read", {
      path: "core/src/subagent.ts",
    })) as { content: string };
    expect(suffix.content).toContain("SUB = 1");

    // A truly missing file still errors.
    await expect(client.request("workspace/read", { path: "does-not-exist.xyz" })).rejects.toBeInstanceOf(RpcError);
    rmSync(root, { recursive: true, force: true });
  });

  it("workspace/read answers a directory with its listing instead of EISDIR", async () => {
    // Transcript paths cite folders too ("apps/web/src"); previewing one returns
    // one level of its listing instead of an EISDIR error.
    const root = mkdtempSync(join(tmpdir(), "cp-dir-read-"));
    mkdirSync(join(root, "src", "nested"), { recursive: true });
    writeFileSync(join(root, "src", "a.ts"), "x\n", "utf8");
    writeFileSync(join(root, "src", "nested", "b.ts"), "y\n", "utf8");
    registerServer(server, { defaultCwd: root });
    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd: root,
      permissionMode: "ask",
      clientInfo: { name: "t", version: "0" },
    });

    const read = (await client.request("workspace/read", { path: "src" })) as {
      path: string;
      kind?: string;
      content: string;
      entries?: Array<{ name: string; path: string; kind: string }>;
    };
    expect(read.kind).toBe("directory");
    expect(read.path).toBe("src");
    expect(read.content).toBe("");
    // Directories first, then files; paths stay workspace-relative.
    expect(read.entries).toEqual([
      { name: "nested", path: "src/nested", kind: "directory" },
      { name: "a.ts", path: "src/a.ts", kind: "file", size: 2 },
    ]);

    // A file read stays a file result (no kind/entries).
    const file = (await client.request("workspace/read", {
      path: "src/a.ts",
    })) as { kind?: string; content: string };
    expect(file.kind).toBeUndefined();
    expect(file.content).toBe("x\n");
    rmSync(root, { recursive: true, force: true });
  });

  it("workspace/read ignores package-store/build noise when resolving a bare name", async () => {
    // A repo-root `.pnpm-store` sits inside the walk budget and its vendored
    // copies are shallower than the real source tree; previewing
    // "sessionIndex.test.ts" must still reach the real file.
    const root = mkdtempSync(join(tmpdir(), "cp-resolve-noise-"));
    const real = join(root, "packages", "core", "test", "sessionIndex.test.ts");
    mkdirSync(dirname(real), { recursive: true });
    writeFileSync(real, "real\n", "utf8");
    for (const noise of [".pnpm-store/v3/files", "node_modules/pkg", "dist/lib"]) {
      const copy = join(root, noise, "sessionIndex.test.ts");
      mkdirSync(dirname(copy), { recursive: true });
      writeFileSync(copy, "vendored\n", "utf8");
    }
    registerServer(server, { defaultCwd: root });
    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd: root,
      permissionMode: "ask",
      clientInfo: { name: "t", version: "0" },
    });

    const read = (await client.request("workspace/read", {
      path: "sessionIndex.test.ts",
    })) as {
      path: string;
      content: string;
    };
    expect(read.content).toBe("real\n");
    expect(read.path.replace(/\\/g, "/")).toBe("packages/core/test/sessionIndex.test.ts");

    // Open-in-editor must resolve to the same real file.
    const resolved = (await client.request("workspace/resolve", {
      path: "sessionIndex.test.ts",
    })) as { absolute: string };
    expect(resolved.absolute.replace(/\\/g, "/")).toBe(real.replace(/\\/g, "/"));
    rmSync(root, { recursive: true, force: true });
  });

  it("workspace/resolve returns the absolute path for a bare name (open-in-editor)", async () => {
    const root = mkdtempSync(join(tmpdir(), "cp-resolve2-"));
    mkdirSync(join(root, "packages", "core", "src"), { recursive: true });
    writeFileSync(join(root, "packages", "core", "src", "subagent.ts"), "x\n", "utf8");
    registerServer(server, { defaultCwd: root });
    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd: root,
      permissionMode: "ask",
      clientInfo: { name: "t", version: "0" },
    });

    // Bare name → absolute path of the real nested file (what the host opens).
    const bare = (await client.request("workspace/resolve", {
      path: "subagent.ts",
    })) as { path: string; absolute: string; exists: boolean };
    expect(bare.exists).toBe(true);
    expect(bare.absolute.replace(/\\/g, "/")).toBe(join(root, "packages", "core", "src", "subagent.ts").replace(/\\/g, "/"));

    // A path that already resolves directly is returned as-is.
    const direct = (await client.request("workspace/resolve", {
      path: "packages/core/src/subagent.ts",
    })) as { exists: boolean; absolute: string };
    expect(direct.exists).toBe(true);

    // Missing → exists:false, no throw (caller decides).
    const missing = (await client.request("workspace/resolve", {
      path: "nope.zzz",
    })) as { exists: boolean };
    expect(missing.exists).toBe(false);
    rmSync(root, { recursive: true, force: true });
  });

  it("workspace/git-diff returns unstaged and staged patches", async () => {
    const root = mkdtempSync(join(tmpdir(), "cp-git-"));
    execFileSync("git", ["init", "-q"], { cwd: root });
    execFileSync("git", ["config", "user.email", "test@example.com"], {
      cwd: root,
    });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: root });
    writeFileSync(join(root, "a.txt"), "before\n", "utf8");
    execFileSync("git", ["add", "a.txt"], { cwd: root });
    execFileSync("git", ["commit", "-qm", "base"], { cwd: root });
    writeFileSync(join(root, "a.txt"), "after\n", "utf8");
    registerServer(server, { defaultCwd: root });
    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd: root,
      permissionMode: "ask",
      clientInfo: { name: "t", version: "0" },
    });
    const unstaged = (await client.request("workspace/git-diff", {
      path: "a.txt",
    })) as { diff: string; truncated: boolean };
    expect(unstaged).toMatchObject({ truncated: false });
    expect(unstaged.diff).toContain("-before");
    execFileSync("git", ["add", "a.txt"], { cwd: root });
    const staged = (await client.request("workspace/git-diff", {
      path: "a.txt",
      staged: true,
    })) as { diff: string };
    expect(staged.diff).toContain("+after");
    removeTempTree(root);
  });

  it("workspace/watch pushes debounced change notifications and is torn down", async () => {
    const root = mkdtempSync(join(tmpdir(), "cp-watch-"));
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src", "a.ts"), "v1\n", "utf8");
    serverHandle = registerServer(server, { defaultCwd: root });
    const changes: Array<{ path: string; kinds: string[] }> = [];
    client.onNotification("workspace/changed", (p) => changes.push(p as { path: string; kinds: string[] }));
    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd: root,
      permissionMode: "ask",
      clientInfo: { name: "t", version: "0" },
    });

    const watching = (await client.request("workspace/watch", {})) as {
      watching: boolean;
      path: string;
    };
    expect(watching).toEqual({ watching: true, path: "." });

    // fs.watch is unreliable on some CI runners — retry writes until we see
    // at least one event (or soft-skip if the host never delivers).
    const deadline = Date.now() + 12_000;
    let poke = 2;
    while (changes.length === 0 && Date.now() < deadline) {
      writeFileSync(join(root, "src", "a.ts"), `v${poke++}\n`, "utf8");
      await new Promise((r) => setTimeout(r, 100));
    }
    if (changes.length === 0) {
      // Host cannot deliver fs.watch events — skip rather than flake CI.
      return;
    }
    expect(changes[0]!.path).toBe(".");
    expect(changes[0]!.kinds.length).toBeGreaterThan(0);

    // Let the debounce window drain leftover poke-loop events before asserting
    // that filtered / torn-down watches emit nothing further.
    await new Promise((r) => setTimeout(r, 600));
    changes.length = 0;

    // Filtered trees produce no notifications.
    mkdirSync(join(root, "node_modules"));
    writeFileSync(join(root, "node_modules", "dep.js"), "x\n", "utf8");
    await new Promise((r) => setTimeout(r, 400));
    expect(changes).toEqual([]);

    // Disposing the server handle stops the watcher.
    await serverHandleDispose();
    writeFileSync(join(root, "src", "a.ts"), "v4\n", "utf8");
    await new Promise((r) => setTimeout(r, 400));
    expect(changes).toEqual([]);
    rmSync(root, { recursive: true, force: true });
  });

  it("workspace/watch rejects non-directories and paths outside cwd", async () => {
    const root = mkdtempSync(join(tmpdir(), "cp-watch-"));
    writeFileSync(join(root, "file.txt"), "x\n", "utf8");
    registerServer(server, { defaultCwd: root });
    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd: root,
      permissionMode: "ask",
      clientInfo: { name: "t", version: "0" },
    });
    await expect(client.request("workspace/watch", { path: "file.txt" })).rejects.toBeInstanceOf(RpcError);
    await expect(client.request("workspace/watch", { path: "missing" })).rejects.toBeInstanceOf(RpcError);
    await expect(client.request("workspace/watch", { path: "../outside" })).rejects.toBeInstanceOf(RpcError);
    rmSync(root, { recursive: true, force: true });
  });

  it("session/resume replays events", async () => {
    registerServer(server, { defaultCwd: "/work" });
    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd: "/work",
      permissionMode: "ask",
      clientInfo: { name: "t", version: "0" },
    });

    // Seed a session with a fake history, then resume it.
    const seeded = new FakeSession({
      cwd: "/work",
      history: [
        {
          type: "message",
          id: "m0",
          role: "user",
          content: [{ type: "text", text: "old" }],
        },
        {
          type: "message",
          id: "m1",
          role: "assistant",
          content: [{ type: "text", text: "old-reply" }],
        },
      ],
    });
    sessionsById.set(seeded.id, seeded);
    const streamed: unknown[] = [];
    client.onNotification("event", (params) => streamed.push(params));

    const res = await client.request<
      { sessionId: string },
      {
        sessionId: string;
        events: unknown[];
        usageTotal?: { input: number; output: number };
        filesTouched?: unknown[];
      }
    >("session/resume", { sessionId: seeded.id });
    expect(res.sessionId).toBe(seeded.id);
    expect(res.events.length).toBe(2);
    expect(res.usageTotal).toEqual({ input: 0, output: 0 });
    expect(res.filesTouched).toEqual([]);
    // History arrives once, in the result — not again as live events.
    seeded.emit({
      type: "message",
      id: "m2",
      role: "user",
      content: [{ type: "text", text: "new" }],
    });
    await settled();
    expect(streamed).toHaveLength(1);
  });

  it("session/resume reuses the LIVE in-memory session so clients follow it", async () => {
    registerServer(server, { defaultCwd: "/work" });
    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd: "/work",
      permissionMode: "ask",
      clientInfo: { name: "t", version: "0" },
    });
    // Open a session, then simulate a background task writing a new event to
    // the LIVE instance after it was created.
    const { sessionId } = await client.request<{}, { sessionId: string }>("session/new", {});
    const live = sessionsById.get(sessionId)!;
    live.emit({
      type: "message",
      id: "late",
      role: "assistant",
      content: [{ type: "text", text: "produced-after-open" }],
    });

    // Resuming must return the live instance's CURRENT events (including the
    // one produced after creation) — not a frozen snapshot.
    const res = await client.request<{ sessionId: string }, { sessionId: string; events: { type: string }[] }>("session/resume", { sessionId });
    expect(res.sessionId).toBe(sessionId);
    expect(JSON.stringify(res.events)).toContain("produced-after-open");
  });

  it("session/resume maps a write-lease conflict to a SESSION_LOCKED error carrying the owner", async () => {
    registerServer(server, { defaultCwd: "/work" });
    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd: "/work",
      permissionMode: "ask",
      clientInfo: { name: "t", version: "0" },
    });
    // A disk-load resume (id not live in memory) whose createSession throws
    // because another live process holds the write lease.
    const owner = {
      pid: 4242,
      acquiredAt: Date.now(),
      url: "ws://127.0.0.1:9/rpc",
      token: "tok",
    };
    const mockCreate = createSession as unknown as ReturnType<typeof vi.fn>;
    mockCreate.mockImplementationOnce(async () => {
      throw new SessionLockedError("locked-elsewhere", owner);
    });
    try {
      await client.request("session/resume", { sessionId: "locked-elsewhere" });
      throw new Error("expected SESSION_LOCKED");
    } catch (err) {
      expect(err).toBeInstanceOf(RpcError);
      const rpc = err as RpcError;
      expect(rpc.code).toBe(-32002); // ErrorCode.SessionLocked
      expect((rpc.data as { owner: { pid: number } }).owner.pid).toBe(4242);
      expect((rpc.data as { sessionId: string }).sessionId).toBe("locked-elsewhere");
      expect((rpc.data as { owner: { url?: string } }).owner.url).toBe("ws://127.0.0.1:9/rpc");
    }
  });

  it("session/resume historyLimit returns a truncated tail; session/history backfills", async () => {
    registerServer(server, { defaultCwd: "/work" });
    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd: "/work",
      permissionMode: "ask",
      clientInfo: { name: "t", version: "0" },
    });
    const history: unknown[] = [];
    for (let i = 0; i < 8; i++) {
      history.push({
        type: "message",
        id: `u${i}`,
        role: "user",
        content: [{ type: "text", text: `u${i}` }],
      });
      history.push({
        type: "message",
        id: `a${i}`,
        role: "assistant",
        content: [{ type: "text", text: `a${i}` }],
      });
    }
    const seeded = new FakeSession({ cwd: "/work", history });
    sessionsById.set(seeded.id, seeded);

    const res = await client.request<
      { sessionId: string; historyLimit: number },
      {
        sessionId: string;
        events: { id?: string }[];
        historyTruncated?: boolean;
        historyBefore?: number;
      }
    >("session/resume", { sessionId: seeded.id, historyLimit: 4 });
    expect(res.historyTruncated).toBe(true);
    expect(typeof res.historyBefore).toBe("number");
    expect(res.events.length).toBeLessThan(history.length);
    expect(res.events.length).toBeGreaterThan(0);

    const older = await client.request<
      { sessionId: string; before: number; limit: number },
      { events: unknown[]; historyTruncated: boolean; historyBefore?: number }
    >("session/history", {
      sessionId: seeded.id,
      before: res.historyBefore!,
      limit: 100,
    });
    expect(older.events.length).toBe(res.historyBefore);
    expect(older.historyTruncated).toBe(false);
    expect([...older.events, ...res.events]).toHaveLength(history.length);
  });

  it("session/fork creates a new session", async () => {
    registerServer(server, { defaultCwd: "/work" });
    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd: "/work",
      permissionMode: "ask",
      clientInfo: { name: "t", version: "0" },
    });
    const { sessionId } = await client.request<{}, { sessionId: string }>("session/new", {});
    const forkRes = await client.request<{ sessionId: string; atEventIndex?: number }, { sessionId: string }>("session/history/fork", { sessionId });
    expect(forkRes.sessionId).not.toBe(sessionId);
  });

  it("prompt/send queues or steers when busy", async () => {
    registerServer(server, { defaultCwd: "/work" });
    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd: "/work",
      permissionMode: "ask",
      clientInfo: { name: "t", version: "0" },
    });
    const { sessionId } = await client.request<{}, { sessionId: string }>("session/new", {});
    const s = sessionsById.get(sessionId)!;
    s.busy = true;
    const automatic = await client.request<{ sessionId: string; text: string; delivery?: string }, { delivery: string }>("prompt/send", {
      sessionId,
      text: "nudge",
      delivery: "auto",
    });
    expect(automatic.delivery).toBe("steered");
    expect(s.steered).toEqual(["nudge"]);

    const queued = await client.request<{ sessionId: string; text: string; delivery?: string }, { delivery: string }>("prompt/send", {
      sessionId,
      text: "later",
      delivery: "queue",
    });
    expect(queued.delivery).toBe("queued");
    expect(s.followUps.map((f) => f.text)).toEqual(["later"]);
    expect(s.promptCalls.map((c) => [c.text, c.delivery])).toEqual([
      ["nudge", "auto"],
      ["later", "queue"],
    ]);

    const sendNow = await client.request<{ sessionId: string; id: string }, { delivery: string }>("prompt/followup/sendNow", {
      sessionId,
      id: s.followUps[0]!.id,
    });
    expect(sendNow.delivery).toBe("steered");
    expect(s.followUps).toHaveLength(0);

    s.enqueueFollowUp({ text: "remove me" });
    await client.request("prompt/followup/remove", {
      sessionId,
      id: s.followUps[0]!.id,
    });
    expect(s.followUps).toHaveLength(0);
  });

  it("prompt/send reports admission without waiting for execution", async () => {
    registerServer(server, { defaultCwd: "/work" });
    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd: "/work",
      permissionMode: "ask",
      clientInfo: { name: "t", version: "0" },
    });
    const { sessionId } = await client.request<{}, { sessionId: string }>("session/new", {});
    const res = await client.request<{ sessionId: string; text: string }, { delivery: string }>("prompt/send", { sessionId, text: "hang" });
    expect(res.delivery).toBe("started");
  });

  it("prompt/send returns core rejection for an invalid attachment steer", async () => {
    registerServer(server, { defaultCwd: "/work" });
    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd: "/work",
      permissionMode: "ask",
      clientInfo: { name: "t", version: "0" },
    });
    const { sessionId } = await client.request<{}, { sessionId: string }>("session/new", {});
    const s = sessionsById.get(sessionId)!;
    s.busy = true;
    const res = await client.request<
      {
        sessionId: string;
        text: string;
        files: Array<{ name: string; mediaType?: string; base64: string }>;
        delivery: string;
      },
      { delivery: string }
    >("prompt/send", {
      sessionId,
      text: "look",
      files: [{ name: "empty.txt", mediaType: "text/plain", base64: "" }],
      delivery: "steer",
    });
    expect(res.delivery).toBe("rejected");
    expect(s.steered).toEqual([]);
    expect(s.followUps).toEqual([]);
  });

  it("session/resume replays queued follow-ups to the client", async () => {
    registerServer(server, { defaultCwd: "/work" });
    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd: "/work",
      permissionMode: "ask",
      clientInfo: { name: "t", version: "0" },
    });
    const { sessionId } = await client.request<{}, { sessionId: string }>("session/new", {});
    const s = sessionsById.get(sessionId)!;
    s.busy = true;
    await client.request("prompt/send", {
      sessionId,
      text: "queued item 1",
      delivery: "queue",
    });

    const received: Array<{
      sessionId: string;
      event: { type: string; action?: string; items?: Array<{ text: string }> };
    }> = [];
    client.onNotification("event", (p) => {
      received.push(p as (typeof received)[number]);
    });

    await client.request("session/resume", { sessionId });
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setTimeout(r, 10));

    const followUpEvent = received.find((n) => n.sessionId === sessionId && n.event.type === "followup");
    expect(followUpEvent).toBeDefined();
    expect(followUpEvent?.event.items?.map((i) => i.text)).toEqual(["queued item 1"]);
  });

  it("prompt/cancel triggers session.cancel", async () => {
    registerServer(server, { defaultCwd: "/work" });
    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd: "/work",
      permissionMode: "ask",
      clientInfo: { name: "t", version: "0" },
    });
    const { sessionId } = await client.request<{}, { sessionId: string }>("session/new", {});
    await client.request("prompt/cancel", { sessionId });
    const s = sessionsById.get(sessionId)!;
    expect(s.cancelled).toBe(true);
  });

  it("shutdown disposes sessions and rejects pending permission requests", async () => {
    registerServer(server, { defaultCwd: "/work" });
    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd: "/work",
      permissionMode: "ask",
      clientInfo: { name: "t", version: "0" },
    });
    const { sessionId } = await client.request<{}, { sessionId: string }>("session/new", {});
    await client.request("shutdown", {});
    const s = sessionsById.get(sessionId)!;
    expect(s.disposeCount).toBe(1);
  });

  it("prompt/send on unknown session returns SessionNotFound (-32000)", async () => {
    registerServer(server, { defaultCwd: "/work" });
    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd: "/work",
      permissionMode: "ask",
      clientInfo: { name: "t", version: "0" },
    });
    try {
      await client.request("prompt/send", {
        sessionId: "missing",
        text: "x",
      });
      throw new Error("should reject");
    } catch (err) {
      expect(err).toBeInstanceOf(RpcError);
      expect((err as RpcError).code).toBe(-32000);
    }
  });

  // ---------- inline completion ----------

  it("completion/inline uses the native FIM endpoint when completion.fim is set", async () => {
    // Override config for this call: an explicit completion model (skips the
    // smallModel gate) plus the FIM opt-in. The provider is the mocked DeepSeek
    // OpenAI-compatible endpoint, so FIM POSTs to its /v1/completions.
    // buildSingleProvider reads apiKey/baseURL/model at the top level (the
    // resolved-config shape), so mirror that here.
    vi.mocked(loadConfig).mockResolvedValueOnce({
      provider: "openai",
      model: "deepseek-chat",
      apiKey: "sk-secret-key-xyz",
      baseURL: "https://api.deepseek.com/v1",
      completion: { model: "deepseek-coder", fim: true },
    } as any);

    let fimUrl: string | undefined;
    let fimBody: Record<string, unknown> | undefined;
    vi.stubGlobal("fetch", async (u: string, init: RequestInit) => {
      fimUrl = u;
      fimBody = JSON.parse(init.body as string);
      return new Response(JSON.stringify({ choices: [{ text: "sum(a, b)" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    // A cwd no other test's live session uses, so the handler takes the
    // stateless loadConfig path (not a leaked live session).
    const cwd = "/completion-fim";
    registerServer(server, { defaultCwd: cwd });
    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd,
      permissionMode: "ask",
      clientInfo: { name: "t", version: "0" },
    });

    const res = await client.request<
      {
        prefix: string;
        suffix: string;
        path: string;
        requestId: string;
        maxTokens: number;
        cwd: string;
      },
      { completion: string; requestId: string; disabledReason?: string }
    >("completion/inline", {
      prefix: "def add(a, b):\n    return ",
      suffix: "\n",
      path: "a.py",
      requestId: "r1",
      maxTokens: 32,
      cwd,
    });

    expect(fimUrl).toBe("https://api.deepseek.com/v1/completions");
    expect(fimBody?.model).toBe("deepseek-coder");
    expect(fimBody?.suffix).toBe("\n");
    expect(res.completion).toContain("sum(a, b)");
    expect(res.requestId).toBe("r1");
    expect(res.disabledReason).toBeUndefined();

    vi.unstubAllGlobals();
  });

  it("completion/inline reports no-small-model when no distinct model is configured", async () => {
    // smallModel falls back to the main model and there is no completion
    // override → the gate disables completion.
    vi.mocked(loadConfig).mockResolvedValueOnce({
      provider: "openai",
      model: "deepseek-chat",
      apiKey: "sk-secret-key-xyz",
      baseURL: "https://api.deepseek.com/v1",
    } as any);
    const cwd = "/completion-gate";
    registerServer(server, { defaultCwd: cwd });
    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd,
      permissionMode: "ask",
      clientInfo: { name: "t", version: "0" },
    });

    const res = await client.request<
      {
        prefix: string;
        suffix: string;
        path: string;
        requestId: string;
        cwd: string;
      },
      { completion: string; requestId: string; disabledReason?: string }
    >("completion/inline", {
      prefix: "x = ",
      suffix: "",
      path: "a.py",
      requestId: "r2",
      cwd,
    });

    expect(res.completion).toBe("");
    expect(res.disabledReason).toBe("no-small-model");
    expect(res.requestId).toBe("r2");
  });

  it("completion/cancel aborts the in-flight upstream FIM call", async () => {
    vi.mocked(loadConfig).mockResolvedValueOnce({
      provider: "openai",
      model: "deepseek-chat",
      apiKey: "sk-secret-key-xyz",
      baseURL: "https://api.deepseek.com/v1",
      completion: { model: "deepseek-coder", fim: true },
    } as any);

    // The FIM fetch hangs until its abort signal fires, then rejects with an
    // abort error — exactly how a real fetch behaves when cancelled. This lets
    // us prove the cancel notification reaches the upstream call (if the signal
    // were never threaded, this fetch would hang forever and the test times
    // out).
    let sawSignal: AbortSignal | undefined;
    vi.stubGlobal("fetch", (_u: string, init: RequestInit) => {
      sawSignal = init.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        const s = init.signal;
        if (s) {
          if (s.aborted) return reject(new DOMException("aborted", "AbortError"));
          s.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), {
            once: true,
          });
        }
      });
    });

    const cwd = "/completion-cancel";
    registerServer(server, { defaultCwd: cwd });
    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd,
      permissionMode: "ask",
      clientInfo: { name: "t", version: "0" },
    });

    // Fire the completion but don't await it yet — it won't settle until we
    // cancel (the upstream fetch is parked on the abort signal).
    const pending = client.request<
      {
        prefix: string;
        suffix: string;
        path: string;
        requestId: string;
        cwd: string;
      },
      { completion: string; requestId: string; disabledReason?: string }
    >("completion/inline", {
      prefix: "x = ",
      suffix: "",
      path: "a.py",
      requestId: "cancel-me",
      cwd,
    });

    // Give the handler a tick to issue the upstream fetch, then cancel.
    await new Promise((r) => setTimeout(r, 20));
    expect(sawSignal).toBeDefined();
    client.notify("completion/cancel", { requestId: "cancel-me" });

    // Fast-fail: an aborted upstream yields an empty completion, not a hang.
    const res = await pending;
    expect(res.completion).toBe("");
    expect(res.requestId).toBe("cancel-me");

    vi.unstubAllGlobals();
  });
});
describe("multi-client session following", () => {
  const init = {
    protocolVersion: PROTOCOL_VERSION,
    cwd: "/work",
    permissionMode: "ask" as const,
    clientInfo: { name: "t", version: "0" },
  };

  function connect() {
    const tp = transportPair();
    const server = new Peer({ transport: tp.aTransport, debug: false });
    const client = new Peer({ transport: tp.bTransport, debug: false });
    const handle = registerServer(server, {
      defaultCwd: "/work",
      defaultPermissionMode: "ask",
    });
    return { tp, server, client, handle };
  }

  beforeEach(() => {
    sessionsById.clear();
  });

  it("asks every client following the session; the first answer wins and the others are dismissed", async () => {
    const web = connect();
    const cli = connect();
    const webAsked: string[] = [];
    const webResolved: string[] = [];
    web.client.onRequest<{ requestId: string }, Record<string, never>>("permission/request", async ({ requestId }) => {
      webAsked.push(requestId);
      return {}; // web answers later via permission/respond — here it never does
    });
    web.client.onNotification<{ requestId: string }>("permission/resolved", ({ requestId }) => {
      webResolved.push(requestId);
    });
    // The CLI answers inline in the reverse-request result.
    cli.client.onRequest("permission/request", async () => ({
      decision: "allow",
    }));
    const cliEvents: any[] = [];
    cli.client.onNotification("event", (p) => cliEvents.push(p));

    await web.client.request("initialize", init);
    await cli.client.request("initialize", init);
    const { sessionId } = await web.client.request<{}, { sessionId: string }>("session/new", {});
    await cli.client.request("session/resume", { sessionId });

    await web.client.request("prompt/send", { sessionId, text: "hi" });
    await settled();

    expect(webAsked).toHaveLength(1);
    expect(webResolved).toEqual(webAsked);
    const reply = cliEvents.find((e) => e?.event?.type === "message" && e.event.role === "assistant");
    expect(reply?.event?.content?.[0]?.text).toBe("decision=allow");

    for (const c of [web, cli]) {
      await c.handle.dispose();
      c.tp.closeAll();
      await Promise.allSettled([c.server.close(), c.client.close()]);
    }
  });

  it("routes prompt/resume to resumeInterrupted when crash recovery is pending", async () => {
    const conn = connect();
    await conn.client.request("initialize", init);
    const { sessionId } = await conn.client.request<{}, { sessionId: string }>("session/new", {});
    const sess = sessionsById.get(sessionId) as unknown as Record<string, unknown>;
    let interruptedCalls = 0;
    let lastTurnCalls = 0;
    const lc = sess.lifecycle as Record<string, unknown>;
    lc.canResumeInterrupted = () => true;
    lc.resumeInterrupted = async () => {
      interruptedCalls += 1;
      return "started";
    };
    lc.canResumeLastTurn = () => false;
    lc.resumeLastTurn = async () => {
      lastTurnCalls += 1;
      return "noop";
    };

    const res = await conn.client.request<{ sessionId: string }, { delivery: string }>("prompt/resume", { sessionId });
    expect(res.delivery).toBe("started");
    expect(interruptedCalls).toBe(1);
    expect(lastTurnCalls).toBe(0);

    await conn.handle.dispose();
    conn.tp.closeAll();
    await Promise.allSettled([conn.server.close(), conn.client.close()]);
  });
});
