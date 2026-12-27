/**
 * @codepilot/sdk — embed CodePilot agents in scripts, CI, and backend services.
 * Promise-based wrapper around `@codepilot/core`'s `Session`: `prompt`/`stream`,
 * `dispose`, or one-shot `run`. @module @codepilot/sdk
 */

import { randomUUID } from "node:crypto";
import {
  type AgentMode,
  type CodepilotConfig,
  type DiagnosticsProvider,
  type Event,
  type ImageAttachment,
  type InterruptedRunInfo,
  loadConfig,
  withCallerConfig,
  type PermissionDecision,
  type PermissionMode,
  type PermissionRequest,
  type ToolInvocationLedgerEntry,
  type QuestionAnswers,
  type QuestionRequest,
  ReplayProvider,
  Session,
} from "@codepilot/core";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Options for creating an Agent. */
export interface AgentCreateOptions {
  /** Working directory (default: process.cwd). */
  cwd?: string;
  /** Model id (default: from config or "claude-sonnet-4-5"). */
  model?: string;
  /** Explicit config overrides (merged on top of loaded config). */
  config?: Partial<CodepilotConfig>;
  /** Resume an existing session by id. */
  sessionId?: string;
  /** Initial collaboration mode (default: "agent"). */
  agentMode?: AgentMode;
  /** Permission handler. Required unless `permissionMode` is explicitly
   * `"yolo"`, in which case every tool call is auto-approved. */
  onPermissionRequest?: (req: PermissionRequest) => Promise<PermissionDecision>;
  /** @deprecated Kept for source compatibility. A handler is required unless
   * the caller explicitly opts into `permissionMode: "yolo"`. */
  requirePermissionHandler?: boolean;
  /** Permission mode (ask / auto-edit / yolo / auto / dont-ask). A first-class
   * shortcut for `config.permissionMode`; the explicit field wins when both are
   * set. Controls what the session does when no `onPermissionRequest` handler is
   * supplied (e.g. "yolo" auto-approves). */
  permissionMode?: PermissionMode;
  /** Cap on agent turns for runs on this agent. A first-class shortcut for
   * `config.maxTurns`; the explicit field wins when both are set. `0`/undefined
   * means no limit. */
  maxTurns?: number;
  /** Restrict which tools the agent may use. When set and non-empty, the
   * session's tool registry is filtered so the model only sees these tools. */
  allowedTools?: string[];
  /** Abort signal: when it fires, the agent's in-flight run is cancelled
   * (equivalent to `agent.cancel()`). */
  signal?: AbortSignal;
  /** Structured question handler (for ask_user_question / plan_done). */
  onAskUser?: (req: QuestionRequest) => Promise<QuestionAnswers>;
  /** Language-server diagnostics provider for the `diagnostics` tool. When unset
   * the tool reports that no LSP is connected and suggests running the checker
   * via `bash`. Supply one (e.g. backed by an embedded LSP) to return real
   * diagnostics on demand. */
  diagnosticsProvider?: DiagnosticsProvider;
  /** Skip loading config files (use only `config` option). */
  noConfigFiles?: boolean;
  /** Replay mode: path to a transcript JSONL for keyless testing. */
  replay?: string;
}

/** Result of an agent prompt. */
export interface AgentResult {
  /** The final assistant text. */
  text: string;
  /** Whether the agent encountered any errors. */
  hadErrors: boolean;
  /** Number of tool calls made. */
  toolCallCount: number;
  /** Token usage for this prompt. */
  usage: {
    input: number;
    output: number;
    cacheRead?: number;
    cacheWrite?: number;
    costUSD?: number;
  };
  /** The session id (for resuming later). */
  sessionId: string;
}

/** Streaming event from `agent.stream`. */
export type StreamEvent =
  | { type: "text"; text: string }
  | { type: "tool_call"; name: string; input: unknown }
  | { type: "tool_result"; name: string; content: string; isError: boolean }
  | {
      type: "error";
      message: string;
      recoverable: boolean;
      recoveryHint?: string;
    }
  | { type: "status"; status: string }
  | { type: "done" };

// ---------------------------------------------------------------------------
// Agent class
// ---------------------------------------------------------------------------

/**
 * A CodePilot agent instance. Create with `Agent.create`, interact with
 * via `prompt` or `stream`, and clean up with `dispose`.
 */
export class Agent {
  readonly session: Session;
  private disposed = false;

  private constructor(session: Session) {
    this.session = session;
  }

  /**
   * Create a new agent instance. Loads config, initializes the session,
   * and returns a ready-to-use Agent.
   */
  static async create(opts: AgentCreateOptions = {}): Promise<Agent> {
    const cwd = opts.cwd ?? process.cwd();

    // Load config (or use explicit only).
    const fileConfig: CodepilotConfig = opts.noConfigFiles ? {} : await loadConfig(cwd);
    let config = withCallerConfig(fileConfig, opts.config);
    // First-class shortcuts win over the merged config's equivalents.
    if (opts.permissionMode !== undefined) config = { ...config, permissionMode: opts.permissionMode };
    if (opts.maxTurns !== undefined) config = { ...config, maxTurns: opts.maxTurns };
    // Fail closed: embedding must opt into auto-approval explicitly.
    if (!opts.onPermissionRequest && (config.permissionMode ?? "ask") !== "yolo") {
      throw new Error("No onPermissionRequest handler supplied. Pass one, or set " + 'permissionMode: "yolo" explicitly to auto-approve every tool call.');
    }

    // Build the session.
    const sessionId = opts.sessionId ?? randomUUID();
    const model = opts.model ?? config.model ?? "claude-sonnet-4-5";

    // Provider: real or replay.
    const provider = opts.replay ? new ReplayProvider(opts.replay) : undefined;

    const session = new Session(sessionId, {
      cwd,
      config,
      fileConfig,
      model,
      ...(opts.agentMode !== undefined ? { agentMode: opts.agentMode } : {}),
      hostSurface: "cli",
      ...(opts.onPermissionRequest !== undefined ? { onPermissionRequest: opts.onPermissionRequest } : {}),
      ...(opts.onAskUser !== undefined ? { onAskUser: opts.onAskUser } : {}),
      ...(opts.diagnosticsProvider !== undefined ? { diagnosticsProvider: opts.diagnosticsProvider } : {}),
      ...(provider !== undefined ? { provider } : {}),
    });

    await session.lifecycle.init();
    // Restrict the tool surface the model sees, when requested.
    if (opts.allowedTools && opts.allowedTools.length > 0) {
      session.introspection.filterToolRegistry(opts.allowedTools);
    }
    const agent = new Agent(session);
    // Wire the abort signal to cancel the in-flight run.
    if (opts.signal) {
      if (opts.signal.aborted) session.lifecycle.cancel();
      else
        opts.signal.addEventListener("abort", () => agent.cancel(), {
          once: true,
        });
    }
    return agent;
  }

  /** Cancel the agent's in-flight run, if any. Safe to call when idle or after
   * dispose (a no-op then). */
  cancel(): void {
    if (this.disposed) return;
    this.session.lifecycle.cancel();
  }

  /**
   * Send a prompt and wait for the agent to finish. Returns the final
   * assistant text plus usage/tool-call stats.
   */
  async prompt(text: string, images?: ImageAttachment[]): Promise<AgentResult> {
    if (this.disposed) throw new Error("agent disposed");
    // `prompt` is a request/response API. Silently enqueueing would make the
    // caller observe only the currently finishing run and return an empty or
    // unrelated result, so fail loudly instead of accepting hidden work.
    if (this.session.turns.isBusy()) {
      throw new Error("agent is busy; wait for the current prompt to finish before prompting again");
    }

    let finalText = "";
    let hadErrors = false;
    let toolCallCount = 0;
    const events: Event[] = [];

    const unsub = this.session.subscribe((e: Event) => {
      events.push(e);
      if (e.type === "message" && e.role === "assistant") {
        for (const b of e.content) {
          if (b.type === "text") finalText += b.text;
        }
      }
      if (e.type === "tool_call") toolCallCount++;
      if (e.type === "error") hadErrors = true;
    });

    try {
      const admission = await this.session.turns.prompt(text, images);
      if (admission !== "started") {
        throw new Error(`prompt was not started (admission: ${admission})`);
      }
    } finally {
      unsub();
    }

    const usage = this.session.introspection.getUsage();
    return {
      text: finalText,
      hadErrors,
      toolCallCount,
      usage: {
        input: usage.input,
        output: usage.output,
        cacheRead: usage.cacheRead,
        cacheWrite: usage.cacheWrite,
        ...(usage.costUSD !== undefined ? { costUSD: usage.costUSD } : {}),
      },
      sessionId: this.session.id,
    };
  }

  /**
   * Stream events as they happen. Yields `StreamEvent`s until the agent
   * finishes, then yields `{ type: "done" }`.
   */
  async *stream(text: string, images?: ImageAttachment[]): AsyncGenerator<StreamEvent> {
    if (this.disposed) throw new Error("agent disposed");
    if (this.session.turns.isBusy()) {
      throw new Error("agent is busy; wait for the current prompt to finish before streaming again");
    }

    const queue: StreamEvent[] = [];
    let resolveWait: (() => void) | null = null;
    let done = false;
    const promptFailure: { error?: unknown; hasError: boolean } = {
      hasError: false,
    };

    const unsub = this.session.subscribe((e: Event) => {
      switch (e.type) {
        case "message":
          if (e.role === "assistant") {
            for (const b of e.content) {
              if (b.type === "text" && b.text) {
                queue.push({ type: "text", text: b.text });
              }
            }
          }
          break;
        case "tool_call":
          queue.push({ type: "tool_call", name: e.name, input: e.input });
          break;
        case "tool_result":
          queue.push({
            type: "tool_result",
            name: e.name,
            content: e.content,
            isError: e.isError ?? false,
          });
          break;
        case "error":
          queue.push({
            type: "error",
            message: e.message,
            recoverable: e.recoverable ?? false,
            ...(e.recoveryHint ? { recoveryHint: e.recoveryHint } : {}),
          });
          break;
        case "status":
          queue.push({ type: "status", status: e.status });
          break;
      }
      if (resolveWait) {
        resolveWait();
        resolveWait = null;
      }
    });

    // Start the prompt in the background.
    const promptPromise = this.session.turns.prompt(text, images);
    promptPromise
      .then((admission) => {
        if (admission !== "started") {
          throw new Error(`prompt was not started (admission: ${admission})`);
        }
        done = true;
        if (resolveWait) {
          resolveWait();
          resolveWait = null;
        }
      })
      .catch((err: unknown) => {
        promptFailure.error = err;
        promptFailure.hasError = true;
        done = true;
        if (resolveWait) {
          resolveWait();
          resolveWait = null;
        }
      });

    try {
      while (!done || queue.length > 0) {
        if (queue.length === 0) {
          await new Promise<void>((resolve) => {
            resolveWait = resolve;
          });
        }
        while (queue.length > 0) {
          yield queue.shift()!;
        }
      }
      if (promptFailure.hasError) throw promptFailure.error;
      yield { type: "done" };
    } finally {
      unsub();
    }
  }

  /** Get the session id (for resuming later). */
  get id(): string {
    return this.session.id;
  }

  /** Canonical tool invocation ledger derived from the session's append-only
   * JSONL. The view includes direct, nested, and relayed subagent invocations;
   * it is rebuilt on demand and is not a second authoritative store. */
  getToolInvocationLedger(): ToolInvocationLedgerEntry[] {
    if (this.disposed) throw new Error("agent disposed");
    return this.session.introspection.getToolInvocationLedger() as ToolInvocationLedgerEntry[];
  }

  /** Crash-recovery advisory captured when this session was loaded, if any. */
  getInterruptedRecovery(): InterruptedRunInfo | undefined {
    if (this.disposed) throw new Error("agent disposed");
    return this.session.lifecycle.getInterruptedRecovery();
  }

  /** Whether the interrupted prior run can be auto-resumed. */
  canResumeInterrupted(): boolean {
    if (this.disposed) throw new Error("agent disposed");
    return this.session.lifecycle.canResumeInterrupted();
  }

  /** Resume the interrupted prior run, when recovery policy allows it. */
  async resumeInterrupted(): Promise<"started" | "queued" | "noop"> {
    if (this.disposed) throw new Error("agent disposed");
    return this.session.lifecycle.resumeInterrupted();
  }

  /** Clean up the agent. Always call this when done. */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    await this.session.lifecycle.dispose();
  }
}

// ---------------------------------------------------------------------------
// One-shot run function
// ---------------------------------------------------------------------------

/** Options for the one-shot `run` function. */
export interface RunOptions extends AgentCreateOptions {
  /** The prompt to send. */
  prompt: string;
  /** Optional images to attach. */
  images?: ImageAttachment[];
}

/**
 * One-shot: create an agent, send a prompt, return the result, and dispose.
 * Convenient for scripts and CI pipelines.
 */
export async function run(opts: RunOptions): Promise<AgentResult> {
  const { prompt, images, ...createOpts } = opts;
  const agent = await Agent.create(createOpts);
  try {
    return await agent.prompt(prompt, images);
  } finally {
    await agent.dispose();
  }
}

export { RpcClient } from "./rpc.js";
export type {
  RpcClientOptions,
  RpcPeerFactory,
  PermissionWireRequest,
  PermissionResolution,
} from "./rpc.js";
