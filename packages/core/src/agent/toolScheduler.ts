// Stream-overlapping tool scheduler.
//
 // Admit tool_calls as the provider emits them.
 // - Parallel-safe calls start when the in-flight set is empty or all-safe.
 // - Exclusive (write/execute) calls may also early-start when nothing is in
 //   flight, so a lone long bash overlaps the rest of the provider stream.
 // - Calls that must not run until the stream seals (incomplete / unparsed
 //   args) set `mayEarlyStart` false and wait for {@link awaitAll}, where the
 //   runner can be rebound to a truncation/malformed stub.
 // - After the first exclusive in a batch, further exclusives wait for
 //   awaitAll so `shouldPause` can still skip them.
 //
 // Results stay in admission order. `discard()` cancels not-yet-finished work.
 //
 // Each slot moves pending → running → settled (or pending → settled when it is
 // stubbed without running). A slot that has started is never overwritten by a
 // stub: once `run()` was invoked its side effects may have happened, and the
 // transcript must carry its real result (see {@link retryGate}).

import type { ToolErrorInfo, ToolUseBlock } from "../types.js";
import {
  isParallelSafeTool,
  normalizeToolConcurrency,
  runToolsWithBarrier,
} from "./agent-barrier.js";
import type { ToolExecResult } from "./agent-tools.js";
import type { PermissionLevel } from "../tools/types.js";

export type ToolSchedulerRun = (tc: ToolUseBlock) => Promise<ToolExecResult>;

export interface ToolSchedulerOpts {
  /** True → may overlap peers (read/network, or concurrencySafe). */
  isParallelSafe: (tc: ToolUseBlock) => boolean;
  /**
   * False → never early-start during the stream (wait for awaitAll).
   * Use for incomplete tool args that need the sealed finish reason.
   * Default: always true.
   */
  mayEarlyStart?: (tc: ToolUseBlock) => boolean;
  /**
   * True when the call will never execute (for example unparsed arguments that
   * are always rebound to a malformed-call stub). Such calls keep their result
   * slot but do not constrain the start order of other calls. Default: false.
   */
  isNonExecutable?: (tc: ToolUseBlock) => boolean;
  /** Cap on concurrent parallel-safe tool calls (default 10). */
  maxConcurrency?: number;
  run: ToolSchedulerRun;
  /** Optional notification fired as each non-discarded call settles. */
  onSettled?: (tc: ToolUseBlock, result: ToolExecResult) => void;
  /** When an exclusive (write/execute) call settles with an error, settle
   * every still-pending exclusive with this stub instead of starting it.
   * Read/network calls are never touched, and any call that already started
   * runs to completion — the cancellation is cooperative, not a revocation. */
  cancelPendingExclusivesOnFailure?: ToolExecResult;
}

/**
 * Build the parallel-safe predicate from a tool registry lookup, matching the
 * runAgent barrier wiring (concurrencySafe override, else permission tier).
 */
export function parallelSafeFromTools(
  lookup: (name: string) =>
    | { concurrencySafe?: (input: never) => boolean; permission?: PermissionLevel }
    | undefined,
): (tc: ToolUseBlock) => boolean {
  return (tc) => {
    const def = lookup(tc.name);
    if (def?.concurrencySafe) {
      try {
        return def.concurrencySafe(tc.input as never) === true;
      } catch {
        return false;
      }
    }
    return isParallelSafeTool(def?.permission);
  };
}

/**
 * Lifecycle of one admitted tool call.
 * - `pending`: admitted, `run()` not invoked yet — no side effects possible.
 * - `running`: `run()` invoked and not settled — side effects may be underway.
 * - `settled`: has a result, either real (the call ran) or a stub (it never ran).
 */
export type ToolCallState = "pending" | "running" | "settled";

/** Point-in-time view of one slot: `ran` distinguishes a real result from a stub. */
export type ToolCallSnapshot = { state: ToolCallState; ran: boolean };

type Slot = {
  tc: ToolUseBlock;
  work?: Promise<ToolExecResult>;
  result?: ToolExecResult;
  state: ToolCallState;
  /** True once `run()` was invoked: the result (when settled) is real, not a stub. */
  ran: boolean;
  discarded: boolean;
};

/**
 * How a failed provider attempt may be retried.
 * - `regenerate`: no tool from the attempt has started, so the partial output
 *   can be thrown away and the turn re-sampled transparently.
 *   `discardToolCallIds` lists the (never-started) calls being dropped.
 * - `seal`: at least one tool has started (`exclusiveStarted` when a
 *   write/execute call is among them). The partial assistant message must be
 *   kept and sealed with the real results, then the loop continues from there.
 */
export type RetryGateDecision =
  | { kind: "regenerate"; discardToolCallIds: string[] }
  | { kind: "seal"; exclusiveStarted: boolean };

/**
 * Single retry gate for every recovery path of a failed attempt (payload
 * shrink, context-overflow shrink, transient regenerate). The gate enforces
 * "output already started → do not retry transparently": regenerating after a
 * tool ran would erase the evidence of its side effect and invite the model to
 * run it again.
 */
export function retryGate(scheduler: ToolScheduler | null): RetryGateDecision {
  if (scheduler?.anyStarted) {
    return { kind: "seal", exclusiveStarted: scheduler.exclusiveStarted };
  }
  return { kind: "regenerate", discardToolCallIds: scheduler?.unstartedIds() ?? [] };
}

/**
 * Admit tool calls during the provider stream; drain after the stream ends.
 */
export class ToolScheduler {
  private readonly slots: Slot[] = [];
  private readonly isParallelSafe: (tc: ToolUseBlock) => boolean;
  private readonly mayEarlyStart: (tc: ToolUseBlock) => boolean;
  private readonly isNonExecutable: (tc: ToolUseBlock) => boolean;
  private readonly maxConcurrency: number;
  private readonly onSettled?: (tc: ToolUseBlock, result: ToolExecResult) => void;
  private readonly cancelOnFailure?: ToolExecResult;
  private cancelArmed = false;
  private run: ToolSchedulerRun;
  private discarded = false;
  // Eagerly allocated so tools started before discard() bind to the same signal.
  private readonly siblingAbort = new AbortController();
  private draining = false;
  private holdPump = false;
  // Set by freeze(): no further early starts once the stream has failed.
  private frozen = false;

  constructor(opts: ToolSchedulerOpts) {
    this.isParallelSafe = opts.isParallelSafe;
    this.mayEarlyStart = opts.mayEarlyStart ?? (() => true);
    this.isNonExecutable = opts.isNonExecutable ?? (() => false);
    this.maxConcurrency = normalizeToolConcurrency(opts.maxConcurrency);
    this.onSettled = opts.onSettled;
    this.cancelOnFailure = opts.cancelPendingExclusivesOnFailure;
    this.run = opts.run;
  }

  get length(): number {
    return this.slots.length;
  }

  /** Number of calls currently in flight (state `running`, not discarded). */
  get pending(): number {
    return this.slots.filter((s) => s.state === "running" && !s.discarded).length;
  }

  /** Lifecycle of every admitted call, in admission order. */
  snapshot(): ToolCallSnapshot[] {
    return this.slots.map((s) => ({ state: s.state, ran: s.ran }));
  }

  /** True when any admitted call has actually started running. */
  get anyStarted(): boolean {
    return this.slots.some((s) => s.ran);
  }

  /** True when an exclusive (write/execute) call has started running. */
  get exclusiveStarted(): boolean {
    return this.slots.some((s) => s.ran && !this.isParallelSafe(s.tc));
  }

  /** Ids of admitted calls that never started (no side effects). */
  unstartedIds(): string[] {
    return this.slots.filter((s) => !s.ran).map((s) => s.tc.id);
  }

  /**
   * Stop early-starting further calls (the provider stream failed). Calls that
   * are already running continue; pending ones wait for discard/stub/awaitAll.
   */
  freeze(): void {
    this.frozen = true;
  }

  getToolCalls(): readonly ToolUseBlock[] {
    return this.slots.map((s) => s.tc);
  }

  get signal(): AbortSignal {
    return this.siblingAbort.signal;
  }

  /**
   * True when slot `index` may start now. Result order remains admission
   * order; start order only respects dependencies that can have side effects.
   */
  private canStart(index: number): boolean {
    if (this.discarded) return false;
    if (this.frozen && !this.draining) return false;
    const slot = this.slots[index];
    if (!slot || slot.state !== "pending" || slot.discarded) return false;
    const safe = this.isParallelSafe(slot.tc);
    for (let i = 0; i < index; i++) {
      const prior = this.slots[i]!;
      if (prior.state !== "pending" || prior.discarded) continue;
      // Non-executable calls are rebound to a stub after the stream seals, so
      // they are not ordering dependencies.
      if (this.isNonExecutable(prior.tc)) continue;
      const priorSafe = this.isParallelSafe(prior.tc);
      // A parallel-safe call may pass another parallel-safe call, but not a
      // write/execute call. An exclusive call never passes work that may run.
      if (!priorSafe || !safe) return false;
    }

    if (!this.draining) {
      // Incomplete args (etc.) always wait for the sealed stream.
      if (!this.mayEarlyStart(slot.tc)) return false;
      // After the first exclusive in the batch, further exclusives wait for
      // awaitAll so shouldPause can skip them.
      if (!safe) {
        for (let i = 0; i < index; i++) {
          const prior = this.slots[i]!;
          if (!this.isParallelSafe(prior.tc) && !this.isNonExecutable(prior.tc)) return false;
        }
      }
    }

    const inflight = this.slots.filter((s) => s.state === "running" && !s.discarded);
    if (inflight.length === 0) return true;
    if (!safe) return false;
    if (inflight.length >= this.maxConcurrency) return false;
    return inflight.every((s) => this.isParallelSafe(s.tc));
  }

  private start(index: number): void {
    const slot = this.slots[index]!;
    if (slot.state !== "pending" || slot.discarded) return;
    slot.state = "running";
    slot.ran = true;
    const work = this.run(slot.tc)
      .catch(
        (err: unknown): ToolExecResult => ({
          content: err instanceof Error ? err.message : String(err),
          isError: true,
        }),
      )
      .then((result) => {
        slot.result = result;
        slot.state = "settled";
        if (
          !this.cancelArmed &&
          this.cancelOnFailure &&
          result.isError === true &&
          !this.isParallelSafe(slot.tc)
        ) {
          this.cancelArmed = true;
          this.stubMatching((tc) => !this.isParallelSafe(tc), this.cancelOnFailure);
        }
        if (!slot.discarded && this.onSettled) {
          try {
            this.onSettled(slot.tc, result);
          } catch {
            /* listener errors must not break scheduling */
          }
        }
        if (!this.holdPump) this.pump();
        return result;
      });
    slot.work = work;
  }

  private pump(): void {
    for (let i = 0; i < this.slots.length; i++) {
      if (this.canStart(i)) this.start(i);
    }
  }

  /** Admit one complete tool_call; start immediately when {@link canStart} allows. */
  admit(tc: ToolUseBlock): void {
    if (this.discarded) {
      this.slots.push({
        tc,
        state: "settled",
        ran: false,
        discarded: true,
        result: {
          content:
            "[interrupted: tool batch was discarded before this call started.]",
          isError: true,
          error: { code: "superseded", retryable: true, origin: "runtime" },
        },
      });
      return;
    }
    this.slots.push({ tc, state: "pending", ran: false, discarded: false });
    this.pump();
  }

  /**
   * Cancel not-yet-finished work. Pending slots get an error stub; running
   * work is aborted via {@link signal} and still awaited by {@link awaitAll}
   * (its real, possibly partial, result is kept). Settled slots are untouched.
   */
  discard(
    message = "[interrupted: tool batch discarded.]",
    error?: ToolErrorInfo,
  ): void {
    if (!this.siblingAbort.signal.aborted) this.siblingAbort.abort();
    this.discarded = true;
    for (const slot of this.slots) {
      if (slot.state === "settled") continue;
      if (slot.state === "pending") {
        slot.state = "settled";
        slot.discarded = true;
        slot.result = { content: message, isError: true, ...(error ? { error } : {}) };
      } else {
        slot.discarded = true;
      }
    }
  }

  /**
   * Settle matching `pending` slots with an error stub so they never run.
   * Slots that are running or settled are left alone: a call that started
   * keeps its real result (there is deliberately no overwrite option).
   */
  stubMatching(
    pred: (tc: ToolUseBlock) => boolean,
    result: ToolExecResult,
  ): void {
    for (const slot of this.slots) {
      if (slot.state !== "pending" || !pred(slot.tc)) continue;
      slot.state = "settled";
      slot.discarded = true;
      slot.result = result;
    }
  }

  /**
   * Wait for early starts and run remaining calls under the read/write barrier.
   * `opts.run` rebinds not-yet-started calls (truncation → TRUNCATED_CALL).
   */
  async awaitAll(opts?: {
    shouldPause?: () => boolean;
    run?: ToolSchedulerRun;
  }): Promise<ToolExecResult[]> {
    if (this.slots.length === 0) return [];
    if (opts?.run) this.run = opts.run;
    this.draining = true;
    this.holdPump = true;

    await Promise.all(
      this.slots.filter((s) => s.work && !s.result).map((s) => s.work!),
    );

    const unstartedIdx = this.slots
      .map((s, i) => (s.state === "pending" && !s.discarded ? i : -1))
      .filter((i) => i >= 0);

    if (unstartedIdx.length > 0) {
      // An exclusive that early-started during the stream already counts as
      // the first barrier batch. If shouldPause is already true, skip the rest
      // without running another exclusive.
      const earlyExclusiveDone = this.slots.some(
        (s) =>
          s.ran &&
          !s.discarded &&
          !this.isParallelSafe(s.tc),
      );
      const skipAll =
        earlyExclusiveDone && opts?.shouldPause?.() === true;

      if (skipAll) {
        const skipped: ToolExecResult = {
          content:
            "[interrupted: a user message was injected before this tool started, so it had no effect. " +
            "It is safe to re-issue the call if still needed.]",
          isError: true,
          error: { code: "superseded", retryable: true, origin: "user" },
        };
        for (const i of unstartedIdx) {
          this.slots[i]!.state = "settled";
          this.slots[i]!.result = { ...skipped };
        }
      } else {
        const lateCalls = unstartedIdx.map((i) => this.slots[i]!.tc);
        const lateResults = await runToolsWithBarrier(
          lateCalls,
          this.isParallelSafe,
          (tc) => this.run(tc),
          { ...opts, maxConcurrency: this.maxConcurrency },
        );
        for (let j = 0; j < unstartedIdx.length; j++) {
          const i = unstartedIdx[j]!;
          this.slots[i]!.state = "settled";
          this.slots[i]!.ran = true;
          this.slots[i]!.result = lateResults[j]!;
        }
      }
    }

    return this.slots.map(
      (s) =>
        s.result ?? {
          content: "[interrupted: tool call did not complete.]",
          isError: true,
        },
    );
  }
}
