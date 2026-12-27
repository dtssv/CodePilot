/**
 * Mock Session for UI development: implements the public subset of the
 * @codepilot/core Session contract the TUI needs, without the core package.
 * Not declared `: SessionPublic` (too many private members); cli.tsx casts at the seam.
 */
import { randomUUID } from "node:crypto";
import { t } from "../i18n.js";
import { unsupported } from "../sessionFaceDegrade.js";

const unsupportedFace = (face: string, method: string): ((...args: never[]) => never) => unsupported(face, method, "the mock session");

import type {
  AgentMode,
  Event,
  PermissionDecision,
  PermissionProfile,
  PermissionResolution,
  SessionCompactionDomain,
  SessionContextReport,
  SessionModelDomain,
  SessionModesDomain,
  SessionPublic,
  SessionSummary,
} from "@codepilot/core";
import type { PermissionBridge, QuestionBridge } from "../ui/controller.js";

export interface MockSessionOptions {
  cwd: string;
  yolo: boolean;
  bridge: PermissionBridge;
  /** Optional question bridge; enables the "ask" demo path. */
  questionBridge?: QuestionBridge;
  /** Optional initial Collaboration mode (default "agent"). */
  initialAgentMode?: AgentMode;
}

export interface MockSessionHandle {
  session: SessionPublic;
  defaultModel: string;
  permissionDecision: (reqId: string) => Promise<PermissionResolution>;
}

/**
 * Structural view of the Session contract — the public surface the TUI needs.
 */
interface SessionShape {
  readonly id: string;
  readonly cwd: string;
  prompt(text: string, images?: { mediaType: string; base64: string }[]): Promise<void>;
  cancel(): void;
  subscribe(listener: (e: Event) => void): () => void;
  getEvents(): Event[];
  readonly modes: {
    setAgentMode(mode: AgentMode): Promise<void>;
    getAgentMode(): AgentMode;
  };
  fork(atEventIndex?: number): Promise<SessionShape>;
  dispose(): Promise<void>;
}

class MockSessionImpl implements SessionPublic {
  readonly id: string = randomUUID();
  readonly cwd: string;
  private listeners = new Set<(e: Event) => void>();
  private events: Event[] = [];
  private cancelled = false;
  private busy = false;
  private mode: AgentMode;
  private pinnedMessages: string[] = [];
  private permissionModeValue: import("@codepilot/core").PermissionMode;

  readonly compaction: SessionCompactionDomain = {
    compact: (focus) => this.compactMock(focus),
    clearWorkingContext: (reason) => this.clearWorkingContextMock(reason),
    pinMessage: (messageId, pinned) => this.pinMessageMock(messageId, pinned),
    pinnedMessageIds: () => [...this.pinnedMessages],
    contextReport: () => this.localContextReport(),
    preciseContextCount: () => this.preciseContextCountMock(),
  };

  readonly models: SessionModelDomain = {
    getModel: () => "mock-model",
    setModel: async () => {},
    getProviderId: () => undefined,
    setProvider: async () => {},
    setEndpoint: async () => {},
    mergeProviders: () => {},
    getReasoningEffort: () => undefined,
    setReasoningEffort: async () => {},
  };

  readonly modes: SessionModesDomain = {
    getAgentMode: () => this.mode,
    setAgentMode: async (mode) => {
      if (this.mode === mode) return;
      this.mode = mode;
      const ev: Event = { type: "mode", mode };
      this.events.push(ev);
      for (const l of this.listeners) l(ev);
    },
    getOutputStyle: () => "concise",
    setOutputStyle: async () => {},
  };

  readonly meta = {
    getConfig: () => ({}) as never,
    setTurnOverrides: () => {},
    clearTurnOverrides: () => {},
    getTurnOverrides: () => ({ model: null, allowedTools: null }),
    getTitle: () => null as string | null,
    setTitle: async () => {},
    getProjectTrust: () => ({
      trusted: true,
      undecided: false,
      resourcesPresent: false,
    }),
    setProjectTrust: async () => {},
    setLabel: async () => {},
  };

  readonly history = {
    getEvents: () => [...this.events],
    getHistory: () => [...this.events],
    getBranchTree: async () => ({ leaf: undefined, nodes: [] }) as never,
    branchFrom: async () => {},
    fork: unsupportedFace("history", "fork"),
    getLeafNodeId: () => undefined as string | undefined,
    undo: unsupportedFace("history", "undo"),
    undoDepth: () => 0,
    redo: unsupportedFace("history", "redo"),
    redoDepth: () => 0,
    rewind: unsupportedFace("history", "rewind"),
    rewindConversation: unsupportedFace("history", "rewindConversation"),
    rewindTargets: async () => [] as { messageId: string; text: string; ts?: number }[],
    listSnapshots: async () =>
      [] as {
        id: string;
        label: string;
        createdAt: string;
        fileCount: number;
      }[],
    snapshot: unsupportedFace("history", "snapshot"),
    editContext: unsupportedFace("history", "editContext"),
    getSummary: unsupportedFace("history", "getSummary"),
    getRichSummary: unsupportedFace("history", "getRichSummary"),
  };

  readonly followups = {
    listFollowUps: () => [] as never[],
    enqueueFollowUp: unsupportedFace("followups", "enqueueFollowUp"),
    updateFollowUp: async () => false,
    removeFollowUp: async () => false,
    clearFollowUps: () => {},
    sendFollowUpNow: async () => false as const,
  };

  readonly subagents = {
    listBackgroundSubagents: async () => [] as never[],
    interruptBackgroundSubagent: async () => false,
    waitBackgroundSubagent: async () => undefined,
  };

  readonly introspection = {
    getEnvironment: () => ({
      model: "mock-model",
      provider: "mock",
      search: { backend: "duckduckgo", mode: "auto" as const, keyed: false },
      profile: {
        permissionMode: "ask" as const,
        sandboxMode: "off" as const,
        backend: "none" as const,
        enforcement: "unavailable" as const,
        missing: [],
        network: { mode: "full" as const, allowCount: 0 },
        filesystem: {
          strictReadModel: false,
          writableRootCount: 0,
          readableRootCount: 0,
          protectedSubpathCount: 0,
        },
        classifierActive: false,
        ignoringPersistedAllows: false,
        summary: [],
        warnings: [],
      },
    }),
    getUsage: () => ({}) as never,
    getCacheWaste: () => ({}) as never,
    getBudgetReport: () => ({}) as never,
    getToolInvocationLedger: () => [],
    getMcpManager: unsupportedFace("introspection", "getMcpManager") as never,
    getHookEngine: unsupportedFace("introspection", "getHookEngine") as never,
    getRuntime: unsupportedFace("introspection", "getRuntime") as never,
    getRuntimeName: () => "mock",
    getSystemPrompt: () => null,
    getToolNames: () => [] as string[],
    filterToolRegistry: () => {},
    getStatusLineConfig: () => undefined,
    getRateLimitSnapshot: () => undefined,
    getTornTailRepairs: () => 0,
    getHostSurface: () => "tui" as const,
    setHostSurface: async () => {},
    emitGoalProgress: () => {},
  };

  private permissionProfile(): PermissionProfile {
    const mode = this.sandboxModeValue;
    return {
      permissionMode: this.permissionModeValue,
      sandboxMode: mode,
      backend: "none",
      enforcement: "unavailable",
      missing: [],
      network: { mode: "full", allowCount: 0 },
      filesystem: {
        strictReadModel: false,
        writableRootCount: mode === "off" ? 0 : 1,
        readableRootCount: 0,
        protectedSubpathCount: 0,
      },
      classifierActive: false,
      ignoringPersistedAllows: false,
      summary: [`Permission mode: ${this.permissionModeValue}.`, mode === "off" ? t("OS sandbox is off.") : `Sandbox mode: ${mode}.`],
      warnings: [],
    };
  }

  readonly permissions: import("@codepilot/core").SessionPermissionsDomain = {
    getPermissionMode: () => this.permissionModeValue,
    getPermissionProfile: () => this.permissionProfile(),
    setPermissionMode: (mode) => {
      this.permissionModeValue = mode;
      return mode;
    },
    getPermissionRules: () => [] as never,
    isIgnoringPersistedAllows: () => false,
    listSavedPermissionRules: async () => [] as never,
    addSavedPermissionRule: async (rule) => rule,
    removeSavedPermissionRule: async () => false,
    setPreset: (name) => ({
      preset: name,
      permissionMode: this.permissionModeValue,
      sandbox: this.sandbox.getSandboxStatus(),
    }),
  };

  private sandboxModeValue: "off" | "workspace-write" | "read-only" = "workspace-write";

  readonly sandbox: import("@codepilot/core").SessionSandboxDomain = {
    getSandbox: () =>
      ({
        mode: this.sandboxModeValue,
        network: true,
        networkPolicy: {
          mode: "full",
          allow: [],
          allowPorts: [],
          denyLog: false,
        },
        writablePaths: [this.cwd],
        tmpWrite: "private",
        privateTmpDir: "/tmp/mock",
        scratchDir: "/tmp/mock-scratch",
        fallback: "allow-unsandboxed",
      }) as never,
    setSandboxMode: (mode) => {
      this.sandboxModeValue = mode;
      return this.sandbox.getSandboxStatus();
    },
    getSandboxStatus: () =>
      ({
        mode: this.sandboxModeValue,
        unavailable: false,
        backend: "none",
        enforcement: "unavailable",
        missing: [],
      }) as never,
    addDeliveryRoot: () => {},
    getDeliveryRoots: () => [],
    expandWritablePath: async (dir) => dir,
  };

  readonly lifecycle = {
    init: async () => {},
    dispose: async () => {},
    cancel: () => {
      this.busy = false;
    },
    isCancelling: () => false,
    waitUntilIdle: async () => {},
    resumeInterrupted: async () => "noop" as const,
    canResumeInterrupted: () => false,
    getInterruptedRecovery: () => undefined,
    resumeLastTurn: async () => "noop" as const,
    canResumeLastTurn: () => false,
    reload: async () =>
      ({
        skills: 0,
        agents: 0,
        mcpStarted: [] as string[],
        mcpStopped: [] as string[],
        mcpRestarted: [] as string[],
      }) as never,
    reloadFromDisk: async () => {},
  };

  readonly turns = {
    prompt: () => {
      throw new Error("use promptMock in the mock session");
    },
    steer: () => "rejected" as const,
    isBusy: () => this.busy,
    lastStopReason: () => undefined,
    runUserBash: unsupportedFace("session", "runUserBash"),
    runBrowserDirect: unsupportedFace("session", "runBrowserDirect"),
    queueSystemCompletionWake: () => {},
  };

  constructor(
    cwd: string,
    private readonly yolo: boolean,
    private readonly bridge: PermissionBridge,
    initialAgentMode: AgentMode = "agent",
    private readonly questionBridge?: QuestionBridge,
  ) {
    this.permissionModeValue = yolo ? "yolo" : "ask";
    this.cwd = cwd;
    this.mode = initialAgentMode;
    // Seed with an initial status:idle so the UI knows we're alive.
    this.emit({ type: "status", status: "idle" });
  }

  /** Append an event to the log and fan out to subscribers. */
  private emit(ev: Event): void {
    this.events.push(ev);
    for (const l of this.listeners) l(ev);
  }

  subscribe(listener: (e: Event) => void): () => void {
    for (const e of this.events) listener(e);
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getEvents(): Event[] {
    return this.events.slice();
  }

  async prompt(text: string, _images?: { mediaType: string; base64: string }[]): Promise<void> {
    if (this.busy) {
      throw new Error("mock session: another prompt is already in flight");
    }
    this.busy = true;
    this.cancelled = false;
    const userId = randomUUID();
    const assistantId = randomUUID();
    const toolCallId = randomUUID();

    // 1. Echo user message.
    this.emit({
      type: "message",
      id: userId,
      role: "user",
      content: [{ type: "text", text }],
    });
    this.emit({ type: "status", status: "running" });

    // 2. Simulate streaming text deltas.
    const reply = this.cannedReply(text);
    let acc = "";
    for (const piece of reply) {
      if (this.cancelled) break;
      await sleep(20);
      acc += piece;
      this.emit({
        type: "message_delta",
        messageId: assistantId,
        delta: { type: "text", text: piece },
      });
    }

    // 3. Emit the final assistant message.
    if (!this.cancelled) {
      this.emit({
        type: "message",
        id: assistantId,
        role: "assistant",
        model: "mock-model",
        content: [{ type: "text", text: acc }],
      });
    }

    // 4. Optionally demonstrate a permission-gated tool call (skip in yolo).
    if (!this.cancelled && text.toLowerCase().includes("run")) {
      const req = {
        requestId: randomUUID(),
        toolName: "bash",
        input: { command: "ls -la" },
        reason: "Execute shell command",
      };
      this.emit({
        type: "tool_call",
        id: toolCallId,
        name: "bash",
        input: req.input,
      });
      this.emit({ type: "status", status: "waiting_permission" });
      const resolution = this.yolo ? "allow" : await this.bridge.waitDecision(req);
      // Normalize a decline-with-feedback / abort object to its decision + message.
      const decision: PermissionDecision = typeof resolution === "string" ? resolution : resolution.decision === "abort" ? "deny" : resolution.decision;
      const feedback = typeof resolution === "string" || resolution.decision === "abort" ? undefined : resolution.feedback;
      this.emit({ type: "status", status: "running" });
      if (decision === "deny") {
        this.emit({
          type: "tool_result",
          toolCallId,
          name: "bash",
          content: feedback && feedback.trim().length > 0 ? `declined: ${feedback.trim()}` : "denied by user",
          isError: true,
        });
      } else {
        // Pretend the tool ran successfully.
        await sleep(50);
        this.emit({
          type: "tool_result",
          toolCallId,
          name: "bash",
          content: "(mock) command output — 42 lines",
        });
      }
    }

    // 4a. Optionally demonstrate a sub-agent fan-out when the prompt mentions
    // "agent": exercises the nested-run rows and the drill-down view in --mock.
    if (!this.cancelled && /agent|子\s*agent/i.test(text)) {
      const taskId = randomUUID();
      this.emit({
        type: "tool_call",
        id: taskId,
        name: "task",
        input: {
          objective: t("Ping baidu.com 100 times and report the summary lines."),
          agent_type: "worker",
        },
      });
      this.emit({ type: "status", status: "running" });
      await sleep(60);
      for (let i = 0; i < 2; i++) {
        this.emit({
          type: "subagent",
          parentToolCallId: taskId,
          index: i,
          runSeq: i + 1,
          objective: i === 0 ? t("Ping baidu.com 100 times and report the summary lines.") : t("Cross-check the ping output against the host's DNS settings."),
          state: "running",
          ts: Date.now(),
        });
      }
      await sleep(60);
      this.emit({
        type: "subagent",
        parentToolCallId: taskId,
        index: 0,
        objective: t("Ping baidu.com 100 times and report the summary lines."),
        state: "running",
        ts: Date.now(),
        event: {
          type: "tool_call",
          id: randomUUID(),
          name: "bash",
          input: {
            command: 'ping -c 100 baidu.com 2>&1; echo "EXIT_STATUS=$?"',
          },
        },
      });
      await sleep(60);
      for (const index of [0, 1]) {
        this.emit({
          type: "subagent",
          parentToolCallId: taskId,
          index,
          objective:
            index === 0 ? t("Ping baidu.com 100 times and report the summary lines.") : t("Cross-check the ping output against the host's DNS settings."),
          state: "ok",
          ts: Date.now(),
          event: {
            type: "message",
            id: randomUUID(),
            role: "assistant",
            content: [{ type: "text", text: `(mock) sub-agent ${index + 1} finished.` }],
          },
        });
      }
      this.emit({
        type: "tool_result",
        toolCallId: taskId,
        name: "task",
        content: "(mock) 2 sub-agents finished",
      });
    }

    // 4b. Optionally demonstrate a structured question round-trip when the
    // prompt mentions "ask" and a question bridge is available.
    if (!this.cancelled && this.questionBridge !== undefined && text.toLowerCase().includes("ask")) {
      const answers = await this.questionBridge.waitAnswers({
        requestId: randomUUID(),
        questions: [
          {
            id: "confirm",
            header: "Confirm",
            question: "Proceed with the mocked plan?",
            options: [
              { label: "Yes (Recommended)", description: "Continue the demo." },
              { label: "No", description: "Stop here." },
            ],
          },
          {
            id: "note",
            header: "Note",
            question: "Anything else to add? (free text)",
          },
        ],
      });
      this.emit({
        type: "message",
        id: randomUUID(),
        role: "assistant",
        model: "mock-model",
        content: [
          {
            type: "text",
            text: `(mock) answers: ${JSON.stringify(answers)}`,
          },
        ],
      });
    }

    // 5. Usage event.
    this.emit({
      type: "usage",
      usage: { input: text.length, output: acc.length, costUSD: 0.0001 },
    });

    // 6. Settle.
    this.emit({ type: "status", status: "idle" });
    this.busy = false;
  }

  cancel(): void {
    this.cancelled = true;
    if (this.busy) {
      this.emit({
        type: "error",
        message: "cancelled",
        recoverable: true,
      });
    }
  }

  async fork(_atEventIndex?: number): Promise<SessionShape> {
    return new MockSessionImpl(this.cwd, this.yolo, this.bridge, this.mode, this.questionBridge) as SessionShape;
  }

  async dispose(): Promise<void> {
    this.listeners.clear();
  }

  // ---- surface used by the App's introspection commands --------------------
  // These exist on the real SessionPublic; mock them minimally so /model, /mcp,
  // /context etc. don't crash in --mock mode.

  getConfig(): import("@codepilot/core").CodepilotConfig {
    return { model: "mock-model" };
  }

  setTurnOverrides(_o: { model?: string; allowedTools?: string[] }): void {
    /* no-op */
  }

  getCwd(): string {
    return this.cwd;
  }

  getMcpManager(): null {
    return null;
  }

  getHookEngine(): null {
    return null;
  }

  getStatusLineConfig(): undefined {
    return undefined;
  }

  private async compactMock(_focus?: string): Promise<void> {
    this.emit({
      type: "compaction",
      summary: "mock compaction boundary",
    } as Event);
  }

  private async clearWorkingContextMock(_reason?: string): Promise<boolean> {
    if (this.events.length === 0) return false;
    this.emit({ type: "compaction", summary: "mock context cleared" } as Event);
    return true;
  }

  private async pinMessageMock(messageId: string, pinned = true): Promise<boolean> {
    const exists = this.events.some((event) => (event as { id?: string }).id === messageId);
    if (!exists) return false;
    this.pinnedMessages = pinned ? [...new Set([...this.pinnedMessages, messageId])] : this.pinnedMessages.filter((id) => id !== messageId);
    return true;
  }

  private async localContextReport(): Promise<SessionContextReport> {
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

  private async preciseContextCountMock(): Promise<{
    inputTokens: number;
  } | null> {
    return null;
  }

  private cannedReply(prompt: string): string[] {
    const base =
      `${t("Hi! I'm the **mock** CodePilot session — the real core isn't wired in yet.")}\n\n` +
      `You said: \`${prompt.replace(/`/g, "\\`").slice(0, 200)}\`\n\n` +
      `${t('Try things like /help, /model, /mode yolo, /plan, or type "run ls" to see the permission prompt.')}\n\n` +
      // Long filler so scroll-viewport behaviour is exercisable in --mock.
      Array.from({ length: 20 }, (_, i) => `Mock filler line ${i + 1} — scroll me with PgUp/PgDn.`).join("\n");
    // Split into small chunks for streaming feel.
    return base.match(/.{1,12}/gs) ?? [base];
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

export function createMockSession(opts: MockSessionOptions): MockSessionHandle {
  // The mock conforms structurally to SessionShape; cast at the boundary so
  // the TUI can pass it as a Session to the rest of the UI.
  const mock = new MockSessionImpl(opts.cwd, opts.yolo, opts.bridge, opts.initialAgentMode, opts.questionBridge);
  return {
    session: mock,
    defaultModel: "mock-model",
    permissionDecision: (reqId) =>
      opts.bridge.waitDecision({
        requestId: reqId,
        toolName: "(unknown)",
        input: undefined,
        reason: "(mock)",
      }),
  };
}

// Re-export SessionSummary type for convenience.
export type { SessionSummary };
