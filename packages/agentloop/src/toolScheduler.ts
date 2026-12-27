// Stream-overlapping tool scheduler.
//
// Admit tool_calls as the provider emits them.
// - Before the batch is sealed, only side-effect-free overlapping calls start.
// - Side-effecting calls wait for {@link awaitAll} and then run exclusively
//   in model order.
// - Calls that must not run until the stream seals (incomplete / unparsed
//   args) set `mayEarlyStart` false and wait for {@link awaitAll}, where the
//   runner can be rebound to a truncation/malformed stub.
// - A later overlapping call cannot pass a still-pending exclusive, so a
//   read after a write never observes pre-write state.
//
// Results stay in admission order. `discard()` cancels not-yet-finished work.
//
// Each slot moves pending → running → settled (or pending → settled when it is
// stubbed without running). A slot that has started is never overwritten by a
// stub: once `run()` was invoked its side effects may have happened, and the
// transcript must carry its real result (see {@link retryGate}).

import type { ToolErrorInfo, ToolUseBlock } from "@codepilot/contracts/blocks.js";
import { type EffectiveToolInterruptContract, effectiveToolInterrupt, type PermissionLevel } from "@codepilot/kernel/types.js";
import { isParallelSafeTool, normalizeToolConcurrency, runToolsWithBarrier } from "./agentBarrier.js";
import { errorNeverExecuted, type ToolExecResult } from "./agentTools.js";

type ToolSchedulerRun = (tc: ToolUseBlock, signal?: AbortSignal) => Promise<ToolExecResult>;

interface ToolSchedulerOpts {
  /** True → may overlap peers (read/network, or mayOverlap). */
  isParallelSafe: (tc: ToolUseBlock) => boolean;
  /** True → mutates state; must wait for the seal and run exclusively in model order. */
  hasSideEffects?: ((tc: ToolUseBlock) => boolean) | undefined;
  /**
   * False → never early-start during the stream (wait for awaitAll).
   * Use for incomplete tool args that need the sealed finish reason.
   * Default: always true.
   */
  mayEarlyStart?: ((tc: ToolUseBlock) => boolean) | undefined;
  /**
   * True when the call will never execute (for example unparsed arguments that
   * are always rebound to a malformed-call stub). Such calls keep their result
   * slot but do not constrain the start order of other calls. Default: false.
   */
  isNonExecutable?: ((tc: ToolUseBlock) => boolean) | undefined;
  /** Per-tool interruption contract used when admitted work is discarded. */
  interruptForTool?: ((tc: ToolUseBlock) => EffectiveToolInterruptContract) | undefined;
  /** Cap on concurrent parallel-safe tool calls (default 10). */
  maxConcurrency?: number | undefined;
  run: ToolSchedulerRun;
  /** Optional notification fired as each non-discarded call settles. */
  onSettled?: ((tc: ToolUseBlock, result: ToolExecResult) => void) | undefined;
  /** When an exclusive (write/execute) call settles with an error, settle
   * every still-pending exclusive with this stub instead of starting it.
   * Read/network calls are never touched, and any call that already started
   * runs to completion — the cancellation is cooperative, not a revocation. */
  cancelPendingExclusivesOnFailure?: ToolExecResult | undefined;
}

type ScheduleDef = {
  mayOverlap?: ((input: never) => boolean) | undefined;
  hasSideEffects?: ((input: never) => boolean) | undefined;
  permission?: PermissionLevel | undefined;
};

/** Overlap predicate: mayOverlap override, else the permission-tier default. */
export function parallelSafeFromTools(lookup: (name: string) => ScheduleDef | undefined): (tc: ToolUseBlock) => boolean {
  return (tc) => {
    const def = lookup(tc.name);
    if (def?.mayOverlap) {
      try {
        return def.mayOverlap(tc.input as never) === true;
      } catch {
        return false;
      }
    }
    return isParallelSafeTool(def?.permission);
  };
}

/** Side-effect predicate: hasSideEffects override, else write/execute/network. */
export function sideEffectsFromTools(lookup: (name: string) => ScheduleDef | undefined): (tc: ToolUseBlock) => boolean {
  return (tc) => {
    const def = lookup(tc.name);
    if (def?.hasSideEffects) {
      try {
        return def.hasSideEffects(tc.input as never) !== false;
      } catch {
        return true;
      }
    }
    const permission = def?.permission;
    return permission === "write" || permission === "execute" || permission === "network" || permission === undefined;
  };
}

/** Stub result settling exclusive calls skipped after an exclusive failure:
 * the model sequenced them on the assumption the earlier write succeeded, so
 * running them against a state the failure left behind is worse than not
 * running them at all. Failures that never entered execution (invalid input,
 * unknown tool) leave no state behind and do not trigger the skip; control
 * signals (permission denial, hook block, repetition refusal) do, because the
 * batch should pause when the environment actively refuses. Cooperative
 * cancellation — already-started calls are never touched. */
export function cancelledExclusiveStub(): ToolExecResult {
  return {
    content:
      "This tool call never started: an earlier write/execute call in the same batch failed, so the " +
      "remaining write/execute calls were cancelled before running. It had no effect. Check the failure " +
      "first, then re-issue the calls that are still needed.",
    isError: true,
    error: { code: "superseded", retryable: true, origin: "runtime" },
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
  work?: Promise<ToolExecResult> | undefined;
  result?: ToolExecResult | undefined;
  state: ToolCallState;
  /** True once `run()` was invoked: the result (when settled) is real, not a stub. */
  ran: boolean;
  discarded: boolean;
  abort: AbortController;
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
export type RetryGateDecision = { kind: "regenerate"; discardToolCallIds: string[] } | { kind: "seal"; exclusiveStarted: boolean };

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
  return {
    kind: "regenerate",
    discardToolCallIds: scheduler?.unstartedIds() ?? [],
  };
}

/**
 * Admit tool calls during the provider stream; drain after the stream ends.
 */
export class ToolScheduler {
  private readonly slots: Slot[] = [];
  private readonly isParallelSafe: (tc: ToolUseBlock) => boolean;
  private readonly hasSideEffects: (tc: ToolUseBlock) => boolean;
  private readonly mayEarlyStart: (tc: ToolUseBlock) => boolean;
  private readonly isNonExecutable: (tc: ToolUseBlock) => boolean;
  private readonly interruptForTool: (tc: ToolUseBlock) => EffectiveToolInterruptContract;
  private readonly maxConcurrency: number;
  private readonly onSettled?: ((tc: ToolUseBlock, result: ToolExecResult) => void) | undefined;
  private readonly cancelOnFailure?: ToolExecResult | undefined;
  private cancelArmed = false;
  private run: ToolSchedulerRun;
  private discarded = false;
  private draining = false;
  private holdPump = false;
  // Set by freeze(): no further early starts once the stream has failed.
  private frozen = false;

  constructor(opts: ToolSchedulerOpts) {
    this.isParallelSafe = opts.isParallelSafe;
    this.hasSideEffects = opts.hasSideEffects ?? ((tc) => !opts.isParallelSafe(tc));
    this.mayEarlyStart = opts.mayEarlyStart ?? (() => true);
    this.isNonExecutable = opts.isNonExecutable ?? (() => false);
    this.interruptForTool = opts.interruptForTool ?? (() => effectiveToolInterrupt(undefined));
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

  /** True when a side-effecting call has started running. */
  get exclusiveStarted(): boolean {
    return this.slots.some((s) => s.ran && this.hasSideEffects(s.tc));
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

  /**
   * True when slot `index` may start now. Result order remains admission
   * order; start order only respects dependencies that can have side effects.
   */
  private canStart(index: number): boolean {
    if (this.discarded) return false;
    if (this.frozen && !this.draining) return false;
    const slot = this.slots[index];
    if (!slot || slot.state !== "pending" || slot.discarded) return false;
    const overlap = this.isParallelSafe(slot.tc);
    const effects = this.hasSideEffects(slot.tc);
    for (let i = 0; i < index; i++) {
      const prior = this.slots[i]!;
      if (prior.state !== "pending" || prior.discarded) continue;
      // Non-executable calls are rebound to a stub after the stream seals, so
      // they are not ordering dependencies.
      if (this.isNonExecutable(prior.tc)) continue;
      const priorOverlap = this.isParallelSafe(prior.tc);
      // An overlapping call may pass another overlapping call, but not an
      // exclusive one. An exclusive call never passes work that may run.
      if (!priorOverlap || !overlap) return false;
    }

    if (!this.draining) {
      // Side-effecting calls never start before the drain: the drain is only
      // entered after the assistant batch is sealed.
      if (effects) return false;
      // Incomplete args (etc.) always wait for the sealed stream.
      if (!this.mayEarlyStart(slot.tc)) return false;
    }

    const inflight = this.slots.filter((s) => s.state === "running" && !s.discarded);
    if (inflight.length === 0) return true;
    if (!overlap) return false;
    if (inflight.length >= this.maxConcurrency) return false;
    return inflight.every((s) => this.isParallelSafe(s.tc));
  }

  private start(index: number): void {
    const slot = this.slots[index]!;
    if (slot.state !== "pending" || slot.discarded) return;
    slot.state = "running";
    slot.ran = true;
    const work = this.run(slot.tc, slot.abort.signal)
      .catch(
        (err: unknown): ToolExecResult => ({
          content: err instanceof Error ? err.message : String(err),
          isError: true,
        }),
      )
      .then((result) => {
        slot.result = result;
        slot.state = "settled";
        if (!this.cancelArmed && this.cancelOnFailure && result.isError === true && !errorNeverExecuted(result.error) && this.hasSideEffects(slot.tc)) {
          this.cancelArmed = true;
          this.stubMatching((tc) => this.hasSideEffects(tc), this.cancelOnFailure);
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
        abort: new AbortController(),
        result: {
          content: "[interrupted: tool batch was discarded before this call started.]",
          isError: true,
          error: { code: "superseded", retryable: true, origin: "runtime" },
        },
      });
      return;
    }
    this.slots.push({
      tc,
      state: "pending",
      ran: false,
      discarded: false,
      abort: new AbortController(),
    });
    this.pump();
  }

  /**
   * Cancel not-yet-finished work. Pending slots get an error stub; running
   * work receives its per-call abort signal according to its interrupt contract and is still awaited by {@link awaitAll}
   * (its real, possibly partial, result is kept). Settled slots are untouched.
   */
  discard(message = "[interrupted: tool batch discarded.]", error?: ToolErrorInfo): void {
    this.discarded = true;
    for (const slot of this.slots) {
      if (slot.state === "settled") continue;
      if (slot.state === "pending") {
        slot.state = "settled";
        slot.discarded = true;
        slot.abort.abort();
        slot.result = {
          content: message,
          isError: true,
          ...(error ? { error } : {}),
        };
      } else {
        slot.discarded = true;
        if (this.interruptForTool(slot.tc).behavior === "cancel") {
          slot.abort.abort();
        }
      }
    }
  }

  /**
   * Settle matching `pending` slots with an error stub so they never run.
   * Slots that are running or settled are left alone: a call that started
   * keeps its real result (there is deliberately no overwrite option).
   */
  stubMatching(pred: (tc: ToolUseBlock) => boolean, result: ToolExecResult): void {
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
    shouldPause?: (() => boolean) | undefined;
    shouldAbort?: (() => boolean) | undefined;
    run?: ToolSchedulerRun | undefined;
  }): Promise<ToolExecResult[]> {
    if (this.slots.length === 0) return [];
    if (opts?.run) this.run = opts.run;
    this.draining = true;
    this.holdPump = true;

    await Promise.all(this.slots.filter((s) => s.work && !s.result).map((s) => s.work!));

    const unstartedIdx = this.slots.map((s, i) => (s.state === "pending" && !s.discarded ? i : -1)).filter((i) => i >= 0);

    if (unstartedIdx.length > 0) {
      // An exclusive that early-started during the stream already counts as
      // the first barrier batch. If shouldPause is already true, skip the rest
      // without running another exclusive.
      const earlyExclusiveDone = this.slots.some((s) => s.ran && !s.discarded && this.hasSideEffects(s.tc));
      const skipAll = earlyExclusiveDone && opts?.shouldPause?.() === true;

      if (skipAll) {
        const skipped: ToolExecResult = {
          content:
            "[interrupted: a user message was injected before this tool started, so it had no effect. " + "It is safe to re-issue the call if still needed.]",
          isError: true,
          error: { code: "superseded", retryable: true, origin: "user" },
        };
        for (const i of unstartedIdx) {
          this.slots[i]!.state = "settled";
          this.slots[i]!.result = { ...skipped };
        }
      } else {
        const lateCalls = unstartedIdx.map((i) => this.slots[i]!.tc);
        // Cascade protection on the drain path: exclusives serialize behind the
        // barrier, so once one settles with an error the dependent exclusives
        // behind it must not start — they were sequenced on the assumption the
        // earlier write succeeded. Errors that never entered execution carry
        // no state and no control intent, so they skip the arming here exactly
        // as in the stream path. Reads and already-running work are never
        // touched, matching the stream-path semantics of cancelArmed. Without
        // this wrapper the drain bypassed the slot machine entirely and the
        // option only covered failures of early-started calls.
        const cascadeSkipped = new Set<ToolUseBlock>();
        let cascadeFailed = false;
        const slotFor = (tc: ToolUseBlock) => this.slots.find((slot) => slot.tc === tc);
        const drainRun =
          this.cancelOnFailure === undefined
            ? (tc: ToolUseBlock) => this.run(tc, slotFor(tc)?.abort.signal)
            : (tc: ToolUseBlock): Promise<ToolExecResult> => {
                if (cascadeFailed && this.hasSideEffects(tc)) {
                  cascadeSkipped.add(tc);
                  return Promise.resolve({ ...this.cancelOnFailure! });
                }
                return Promise.resolve(this.run(tc, slotFor(tc)?.abort.signal)).then((r) => {
                  if (r.isError === true && !errorNeverExecuted(r.error) && this.hasSideEffects(tc)) cascadeFailed = true;
                  return r;
                });
              };
        const lateResults = await runToolsWithBarrier(lateCalls, this.isParallelSafe, drainRun, {
          ...opts,
          maxConcurrency: this.maxConcurrency,
          shouldAbort: opts?.shouldAbort,
        });
        for (let j = 0; j < unstartedIdx.length; j++) {
          const i = unstartedIdx[j]!;
          this.slots[i]!.state = "settled";
          // A cascade-skipped call never ran — keep ran false so retryGate and
          // the transcript treat its result as the stub it is, not as evidence
          // of side effects.
          this.slots[i]!.ran = !cascadeSkipped.has(this.slots[i]!.tc);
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
