// Sub-agent run primitives: agent-type and isolation vocabulary, run spec /
// runner / result contracts, parent-usage emission, abort linking, timeout
// wrapper, and the concurrency semaphore. Leaf module — depends only on the
// shared types contract.

import type { UsageInfo } from "@codepilot/contracts/blocks.js";
import type { Event, UsageAttribution } from "@codepilot/contracts/events.js";

/** Named sub-agent types. "explore" and "plan" are read-only; "worker" may
 * edit files. "plan" additionally structures its output as a plan. */
export const AGENT_TYPES = ["explore", "plan", "worker"] as const;
export type AgentType = (typeof AGENT_TYPES)[number];

export interface SubagentRunSpec {
  objective: string;
  cwd: string;
 /** Causal parent span (the spawning tool call) — the child's llm/tool spans
  * join the parent session's trace instead of starting a disconnected one. */
  parentSpan?: import("@codepilot/telemetry/telemetry.js").Span;
 /** Built-in type ("explore"|"worker") or custom agent name. */
  agentType?: string;
  tools?: string[];
  model?: string;
  maxSteps?: number;
  onEvent?: (e: Event) => void;
 /** Every sub-agent event as it happens (including failed retry attempts),
 * for live progress UIs. `onEvent` replays only the adopted attempt. */
  onLiveEvent?: (e: Event) => void;
 /** Spawned sub-agent's nesting depth: 1 for a top-level task call's child,
 * 2 for a level-1 sub-agent's child, etc. Defaults to 1 when omitted. */
  depth?: number;
 /** Optional JSON schema the sub-agent's final answer must conform to.
 * When provided, the runner injects the one-shot `report_result` guard
 * tool: the sub-agent submits its payload through the tool, schema
 * violations come back as in-loop corrective tool errors, and the first
 * valid capture wins. Best-effort JSON extraction from the final prose
 * survives only as a validated fallback for models that never call the
 * tool. The conclusion arrives as a ```json fence the caller can parse. */
  outputSchema?: Record<string, unknown>;
 /** Filesystem isolation. "worktree" creates a linked git worktree and
 * runs the sub-agent there; "none" (default) runs in the parent cwd.
 * See ../worktree.ts. */
  isolation?: Isolation;
 /** Continue an EXISTING sub-agent instead of spawning a fresh one. When set,
  * the runner loads that sub-agent's stored transcript as history and sends
  * `objective` (or `continueText`) as a follow-up — the sub-agent keeps its
  * full conversation. The id is the `sessionId` a prior run returned. */
  resumeSessionId?: string;
 /** When "fork", the runner seeds the sub-agent with a copy of the parent's
  * model-visible history (via {@link SubagentFactoryOptions.getParentEvents})
  * as a prefix before the objective, so it inherits what the parent has read.
  * "fresh" (default) starts empty. Mutually exclusive with resumeSessionId. */
  context?: "fresh" | "fork";
 /** When forking, hard-cap the inherited history to this many estimated tokens
  * (older turns folded/trimmed). Omit for the runner's default. */
  forkMaxTokens?: number;
 /** When true, the sub-agent's system prompt omits the project/user memory
  * index (used by a focused `plan` sub-agent, or any caller that wants the
  * agent to reason only from the objective + what it reads). */
  omitMemory?: boolean;
 /** The follow-up message when continuing (defaults to `objective`). Sent
  * WITHOUT the "you are a sub-agent" preamble — the resumed agent already has
  * that context. */
  continueText?: string;
 /** The sub-agent's stable id. Set by the `task` tool so the id in the
  * progress events, the persisted transcript, and the returned
  * `session_id` all match. When omitted the runner generates one. */
  ownerId?: string;
  /** A pre-created shared worktree the sub-agent runs inside without creating
   * its own (used by `team` with `shared_worktree`). When set, the runner
   * re-anchors sandbox + delivery roots to this path so writes to the shared
   * checkout aren't rejected as out-of-root. `isolation` stays "none". */
  sharedWorktreePath?: string;
 /** External abort signal for this run. Threaded into the sub-agent's agent
  * loop so a background job can be interrupted via `subagent_interrupt`. When
  * aborted, the run stops at the next loop checkpoint and returns a blocker. */
  signal?: AbortSignal;
  /** In-flight message lane: the agent loop drains user items into the
   * transcript at turn boundaries and cuts the in-flight stream at safe
   * points while items are pending. */
  mailbox?: import("./subagentJobs.js").SubagentMailbox;
}

/** Sub-agent filesystem isolation modes. */
export const ISOLATION_MODES = ["none", "worktree"] as const;
export type Isolation = (typeof ISOLATION_MODES)[number];

export interface SubagentRunResult {
  conclusion: string;
  steps: number;
 /**
 * False when the sub-agent soft-failed (provider error, empty final text,
 * etc.) without throwing. Callers must treat `ok: false` as a failed task
 * — do not report it as a successful exploration.
 */
  ok: boolean;
 /** Token usage for the adopted attempt only (retries excluded). Tracked
 * separately during the run; callers should roll this into the parent
 * after the sub-agent finishes. */
  usage?: UsageInfo;
 /** The sub-agent's stable, unique run id (`sub_…`). The parent surfaces this
  * so a later `task` call can pass it as `continue_session_id` to continue
  * the SAME sub-agent instead of dispatching a new one. */
  sessionId?: string;
 /** True when the run hit its configured turn/step cap (after soft-land).
  * Parent should resume via continue_session_id if more work is needed. */
  reachedTurnBudget?: boolean;
  /** Requested agent type/profile and effective model, for cost attribution. */
  agentType?: string;
  model?: string;
}

/** Emit sub-agent usage onto the parent event stream so session totals
 * include it after the child completes. Nested under a parent sub-agent,
 * this lands in that child's transcript and is summed into its result. */
export function emitParentUsage(
  emitEvent: ((e: Event) => void | Promise<void>) | undefined,
  usage: UsageInfo | undefined,
  attribution?: UsageAttribution,
): Promise<void> {
  if (!emitEvent || !usage) return Promise.resolve();
  if (usage.input <= 0 && usage.output <= 0) return Promise.resolve();
  return Promise.resolve(
    emitEvent({
      type: "usage",
      usage,
      rollup: true,
      ...(attribution?.model ? { model: attribution.model } : {}),
      ...(attribution ? { attribution } : {}),
      ts: Date.now(),
    }),
  ).then(() => undefined, () => undefined);
}

export interface SubagentRunner {
  run(spec: SubagentRunSpec): Promise<SubagentRunResult>;
}

/**
 * Minimal CSV parser: quoted fields (commas embedded, `""` escapes), CRLF/LF.
 * First row is the header. No multi-line quoted fields (rows must be
 * single-line) — sufficient for `csv` batch mode.
 */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else { inQuotes = false; }
      } else {
        field += ch;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
      } else if (ch === ",") {
        row.push(field); field = "";
      } else if (ch === "\n" || ch === "\r") {
        if (ch === "\r" && text[i + 1] === "\n") i++;
        row.push(field); field = "";
        if (row.length > 1 || row[0] !== "") rows.push(row);
        row = [];
      } else {
        field += ch;
      }
    }
  }
 // Last field/row.
  if (field !== "" || row.length > 0) { row.push(field); if (row.length > 1 || row[0] !== "") rows.push(row); }
  return rows;
}

/** Forward cancellation from a parent signal into a child controller.
 * Returns a cleanup function for the listener. If the parent is already
 * aborted the child is aborted synchronously. */
export function linkAbortSignal(
  parent: AbortSignal | undefined,
  child: AbortController,
): () => void {
  if (!parent) return () => {};
  const forward = (): void => child.abort();
  if (parent.aborted) {
    forward();
    return () => {};
  }
  parent.addEventListener("abort", forward, { once: true });
  return () => parent.removeEventListener("abort", forward);
}

/** Structured error for the orchestrator's wall-clock budget. Unlike a
 * provider/network timeout, this is not automatically retryable: the cancelled
 * child may already have performed side effects, so its outcome is unknown. */
export class SubagentTimeoutError extends Error {
  readonly code = "subagent_timeout";

  constructor(timeoutMs: number) {
    super(`sub-agent exceeded ${timeoutMs}ms time budget`);
    this.name = "SubagentTimeoutError";
  }
}

/** Once abort is signalled, give a cooperative child a short bounded window to
 * unwind finally-blocks (worktree snapshots, provider cleanup, audit writes)
 * before the orchestrator releases the slot and reports the timeout. */
export const SUBAGENT_CANCEL_GRACE_MS = 1_000;

/** Race a sub-agent operation against its wall-clock budget. Timeout first
 * invokes the cancellation hook, then waits up to SUBAGENT_CANCEL_GRACE_MS for
 * cooperative cleanup before rejecting with the canonical budget error. Even
 * if the child eventually returns success after the budget fired, the caller
 * observes a timeout: the run exceeded its contracted execution budget. */
export async function withSubagentTimeout<T>(
  fn: () => Promise<T>,
  timeoutMs: number | undefined,
  onTimeout: (() => void) | undefined,
): Promise<T> {
  if (!timeoutMs || timeoutMs <= 0) return await fn();
  let budgetTimer: ReturnType<typeof setTimeout> | undefined;
  let drainTimer: ReturnType<typeof setTimeout> | undefined;
  let budgetExceeded = false;
  const timeoutError = new SubagentTimeoutError(timeoutMs);
  const observed = fn().then(
    (value) => {
      if (budgetExceeded) throw timeoutError;
      return value;
    },
    (err) => {
      if (budgetExceeded) throw timeoutError;
      throw err;
    },
  );
  const timeout = new Promise<never>((_, reject) => {
    budgetTimer = setTimeout(() => {
      budgetExceeded = true;
      try {
        onTimeout?.();
      } catch {
        /* cancellation hooks must not mask the timeout */
      }
      drainTimer = setTimeout(() => reject(timeoutError), SUBAGENT_CANCEL_GRACE_MS);
    }, timeoutMs);
  });
  try {
    return await Promise.race([observed, timeout]);
  } finally {
    if (budgetTimer) clearTimeout(budgetTimer);
    if (drainTimer) clearTimeout(drainTimer);
  }
}

/** A counting semaphore to cap concurrent sub-agent executions. Shared
 * across all `task` tool invocations in a session so that nested fan-outs
 * can't exceed the global limit. */
export class Semaphore {
  private permits: number;
  private readonly waiters: Array<{ resolve: () => void; reject: (e: Error) => void; onAbort?: () => void; signal?: AbortSignal }> = [];
  constructor(permits: number) {
    this.permits = permits;
  }
 /**
 * Acquire a permit: immediate when free, otherwise FIFO-queued. A provided
 * `signal` makes a waiting acquire reject (and dequeue) on abort, so a
 * cancelled/stuck caller never holds the queue hostage.
 */
  async acquire(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw new Error("semaphore acquire aborted");
    if (this.permits > 0) {
      this.permits--;
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const waiter = { resolve, reject, signal } as (typeof this.waiters)[number];
      if (signal) {
        waiter.onAbort = () => {
          const i = this.waiters.indexOf(waiter);
          if (i >= 0) this.waiters.splice(i, 1);
          reject(new Error("semaphore acquire aborted"));
        };
        signal.addEventListener("abort", waiter.onAbort, { once: true });
      }
      this.waiters.push(waiter);
    });
  }
  release(): void {
    const w = this.waiters.shift();
    if (w) {
      if (w.onAbort && w.signal) w.signal.removeEventListener("abort", w.onAbort);
      w.resolve();
    } else {
      this.permits++;
    }
  }
 /**
 * Run `fn` under the semaphore, always releasing the permit. `timeoutMs`
 * bounds `fn`'s runtime (permit released on timeout so others proceed);
 * `signal` cancels a queued acquire. A stuck sub-agent can't starve the pool.
 */
  async withPermit<T>(
    fn: () => Promise<T>,
    opts: { signal?: AbortSignal; timeoutMs?: number; onTimeout?: () => void } = {},
  ): Promise<T> {
    await this.acquire(opts.signal);
    try {
      // Timeout is a cancellation request first and a scheduling decision
      // second. The permit may be released so the pool does not starve, but
      // the child simultaneously receives abort through the timeout hook.
      return await withSubagentTimeout(fn, opts.timeoutMs, opts.onTimeout);
    } finally {
      this.release();
    }
  }
}

/** Fallback max delegation depth when neither the factory nor config sets one. */
export const DEFAULT_SUBAGENT_MAX_DEPTH = 3;

/** The single delegation-depth guard every spawn path must use. Two copies of
 * this check lived in `task` and `harness_bridge` — a new spawn path copying
 * neither could silently sidestep the fork-bomb brake. Returns the refusal
 * text when `currentDepth` is at/past the limit, null when delegation may
 * proceed. */
export function delegationDepthRefusal(currentDepth: number, maxDepth: number, via: string): string | null {
  if (currentDepth < maxDepth) return null;
  return (
    `Refused: ${via} at sub-agent depth ${currentDepth} would exceed the max ` +
    `delegation depth ${maxDepth}. A sub-agent this deep must do the work ` +
    `itself rather than delegate further.`
  );
}

/** Default round cap when the model omits `maxRounds` — shared by the
 * goal loop and the model-facing goal tool. */
export const DEFAULT_MODEL_GOAL_ROUNDS = 50;
