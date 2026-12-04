// Tool-batch drain, result emission, structured tool blocks, and progress accounting.

import type { AgentMode, Event, ToolUseBlock } from "../../types.js";
import type { ReviewEvidence } from "../../permissions/permissionClassifier.js";
import { redactSecrets } from "../../permissions/redact.js";
import { enforceToolResultBudget } from "../agent-toolBudget.js";
import { runOneTool, type ToolExecResult } from "../agent-tools.js";
import { invocationForTool, unexecutedInvocationFinished } from "../../tools/toolInvocation.js";
import {
  DURABLE_PROGRESS_TOOLS,
  isNewReadEvidence,
} from "../agent-convergence.js";
import {
  hasUnparsedInput,
  MALFORMED_CALL,
  PLAN_ONLY_TURN,
  sealTruncatedResult,
  TRUNCATED_CALL,
} from "../agent-resume.js";
import {
  parallelSafeFromTools,
  ToolScheduler,
} from "../toolScheduler.js";
import {
  type DoomLoopDetector,
  questionSimilarity,
  QUESTION_SIMILARITY_THRESHOLD,
} from "../doomLoop.js";
import type { AgentDeps } from "../agent-types.js";

/** Mutable progress/stall state carried across turns by the agent loop. */
export interface TurnProgressState {
  planProgressSig: string;
  turnsSincePlanProgress: number;
  planStalled: boolean;
  turnsSinceNoProgress: number;
  turnsSinceNoExploration: number;
  consecutiveFailureTurns: number;
  seenReadCommandSigs: Set<string>;
  priorIntentText: string;
  madeDurableProgress: boolean;
  madeExplorationProgress: boolean;
  turnToolSuccesses: number;
  turnToolFailures: number;
}

export interface ExecuteTurnToolsParams {
  deps: AgentDeps;
  emit: (e: Event) => Promise<void>;
  emitAux: (e: Event) => Promise<void>;
  doomLoop: DoomLoopDetector;
  reviewEvidence: () => ReviewEvidence;
  agentMode: AgentMode;
  toolScheduler: ToolScheduler | null;
  toolCalls: ToolUseBlock[];
  truncated: boolean;
  assistantText: string[];
  planSigBefore: string;
  progress: TurnProgressState;
}

export interface ExecuteTurnToolsResult {
  abortedByPermission: boolean;
}

/** Drain one assistant turn's tool batch, emit results in call order, and update stall state. */
export async function executeTurnTools(
  params: ExecuteTurnToolsParams,
): Promise<ExecuteTurnToolsResult> {
  const {
    deps,
    emit,
    emitAux,
    doomLoop,
    reviewEvidence,
    agentMode,
    toolScheduler,
    toolCalls,
    truncated,
    assistantText,
    planSigBefore,
    progress,
  } = params;

  // Drain the stream-overlapping scheduler. Early-started reads (and a first
  // exclusive when args were complete) are awaited; remaining exclusives and
  // incomplete-arg calls run now under the barrier / truncation stubs.
  await deps.onClaimProgress?.({ phase: "tools" });
  await emitAux({ type: "activity", phase: "tools", since: Date.now(), tools: toolCalls.map((tc) => tc.name) });
  const stubForUnparsed = (_tc: ToolUseBlock): ToolExecResult => ({
    content: truncated ? TRUNCATED_CALL : MALFORMED_CALL,
    isError: true,
    error: truncated
      ? { code: "interrupted", retryable: true, origin: "runtime" }
      : { code: "validation_failed", retryable: true, origin: "runtime" },
  });
  const scheduler =
    toolScheduler ??
    new ToolScheduler({
      isParallelSafe: parallelSafeFromTools((name) => deps.tools.get(name)),
      mayEarlyStart: (tc) => !hasUnparsedInput(tc),
      isNonExecutable: (tc) => hasUnparsedInput(tc),
      maxConcurrency: deps.config.maxToolConcurrency,
      run: (tc) => runOneTool(tc, deps, emit, agentMode, doomLoop, undefined, reviewEvidence),
    });
  const runCall = (tc: ToolUseBlock): Promise<ToolExecResult> =>
    hasUnparsedInput(tc)
      ? Promise.resolve(stubForUnparsed(tc))
      : runOneTool(tc, deps, emit, agentMode, doomLoop, scheduler.signal, reviewEvidence);
  // Per-call lifecycle at the moment the batch is sealed (before discard()).
  const atSeal = scheduler.snapshot();
  if (truncated) {
    // Output hit the token ceiling: nothing further starts. Pending calls get
    // TRUNCATED_CALL; running ones are aborted and reported as outcome
    // UNKNOWN; settled ones keep their REAL result (sealTruncatedResult) —
    // early-started calls may already have had side effects.
    scheduler.discard(TRUNCATED_CALL, { code: "interrupted", retryable: true, origin: "runtime" });
  } else {
    // Never execute calls whose JSON arguments failed to parse (they never
    // early-start, so they are still pending here).
    scheduler.stubMatching(hasUnparsedInput, {
      content: MALFORMED_CALL,
      isError: true,
      error: { code: "validation_failed", retryable: true, origin: "runtime" },
    });
  }
  const steerAtBoundary = deps.config.steerLandsAtToolBoundary === true;
  const drained = await scheduler.awaitAll({
    run: runCall,
    ...(steerAtBoundary
      ? {
          shouldPause: () =>
            deps.peekSteering?.() === true && scheduler.pending === 0,
        }
      : {}),
  });
  const postDrain = scheduler.snapshot();
  const toolResults = truncated
    ? drained.map((res, i) => sealTruncatedResult(res, atSeal[i]))
    : drained;
  const planOnlyTurn = toolCalls.every((tc) => {
    if (tc.name !== "plan") return false;
    const action = (tc.input as { action?: string } | undefined)?.action;
    return action === "update" || action === undefined;
  });
  // "Deny & stop": a permission handler aborted the turn. The denied results
  // are still recorded below so the transcript shows what was refused, then
  // the loop ends cleanly (no further model turns, no fake user message).
  const abortedByPermission = toolResults.some((r) => r.aborted);

  // Phase 1: redact + fold-safety artifact, collect inline bodies.
  const prepared: {
    tc: ToolUseBlock;
    r: ToolExecResult;
    content: string;
    artifactRef?: string;
  }[] = [];
  for (let i = 0; i < toolCalls.length; i++) {
    const tc = toolCalls[i]!;
    const r = toolResults[i]!;
    if (!r.isError) {
      const perm = deps.tools.get(tc.name)?.permission;
      if (perm === "write" || DURABLE_PROGRESS_TOOLS.has(tc.name)) {
        progress.madeDurableProgress = true;
      }
    }
    if (isNewReadEvidence(tc.name, r, progress.seenReadCommandSigs, tc.input)) {
      progress.madeExplorationProgress = true;
    }
    if (!r.aborted) {
      if (r.isError) progress.turnToolFailures++;
      else progress.turnToolSuccesses++;
    }
    let safeContent = redactSecrets(r.content, deps.redactPatterns);
    if (planOnlyTurn && !r.isError) safeContent += PLAN_ONLY_TURN;
    let artifactRef = r.artifactRef;
    if (
      !artifactRef &&
      !r.isError &&
      safeContent.length > 400 &&
      !safeContent.startsWith("[dedup:")
    ) {
      try {
        artifactRef = await deps.artifacts.write(safeContent, `tool_result:${tc.name}`);
      } catch {
        /* best-effort */
      }
    }
    prepared.push({ tc, r, content: safeContent, artifactRef });
  }

  // Phase 2: cap the sum of inline tool_results for this turn.
  const budgeted = await enforceToolResultBudget(
    prepared.map((p) => ({
      content: p.content,
      artifactRef: p.artifactRef,
      name: p.tc.name,
    })),
    (text, hint) => deps.artifacts.write(text, hint),
  );

  // Phase 3: emit in call order.
  for (let i = 0; i < prepared.length; i++) {
    const p = prepared[i]!;
    const b = budgeted[i]!;
    // Slots completed by the scheduler itself (truncation, malformed JSON,
    // steer skip, user stop) never entered runOneTool, so runOneTool cannot
    // write their canonical terminal row. Write it here without copying input.
    if (postDrain[i]?.ran !== true || hasUnparsedInput(p.tc)) {
      await emit(unexecutedInvocationFinished(
        p.tc,
        deps.tools.get(p.tc.name),
        p.r.error ?? { code: "superseded", retryable: true, origin: "runtime" },
      )).catch(() => undefined);
    }
    await emit({
      type: "tool_result",
      toolCallId: p.tc.id,
      name: p.tc.name,
      content: b.content,
      isError: p.r.isError,
      ...(p.r.error ? { error: p.r.error } : {}),
      invocation: invocationForTool(deps.tools.get(p.tc.name)),
      artifactRef: b.artifactRef,
      images: p.r.images,
    });
  }

  // Plan updates are picked up here: if any tool returned a plan block
  // (`plan` action=update), surface it as a `plan` event. The
  // exit_plan_mode signal (`plan` action=done) becomes a
  // `mode_request` event that the session turns into a mode switch.
  for (let i = 0; i < toolCalls.length; i++) {
    const r = toolResults[i]!;
    if (r.blocks) {
      for (const b of r.blocks) {
        if (b.type === "text") {
          try {
            const parsed = JSON.parse(b.text) as {
              type: string;
              steps?: unknown;
              approved?: boolean;
              mode?: AgentMode;
              reason?: string;
              rememberAuto?: boolean;
              objective?: string;
              maxRounds?: number;
              status?: string;
            };
            if (parsed.type === "plan" && Array.isArray(parsed.steps)) {
              const steps = parsed.steps as { id: string; status?: string }[];
              await emit({
                type: "plan",
                steps: parsed.steps as never,
              });
              // Update progress tracking. The signature counts completed
              // and in_progress steps; if it changed, the plan advanced.
              const done = steps.filter((s) => s.status === "completed" || s.status === "in_progress").length;
              const sig = `${steps.length}:${done}`;
              if (sig !== progress.planProgressSig) {
                progress.planProgressSig = sig;
                progress.turnsSincePlanProgress = 0;
                // The plan moved — clear any pending stall notice so the
                // next turn's context doesn't keep nagging.
                progress.planStalled = false;
                // A plan advance is durable progress for the no-progress ladder.
                progress.madeDurableProgress = true;
              }
            } else if (parsed.type === "exit_plan_mode" && parsed.approved === true) {
              // Only leave plan mode when we are actually in it. Models often
              // misuse `plan` action=done as "task finished" while already in
              // agent mode — that must not emit a spurious mode switch.
              if (agentMode === "plan") {
                await emit({
                  type: "mode_request",
                  mode: "agent",
                  reason: "plan approved via plan tool",
                });
              }
            } else if (
              parsed.type === "mode_request" &&
              (parsed.mode === "chat" || parsed.mode === "plan" || parsed.mode === "agent")
            ) {
              // suggest_mode accepted → switch via mode_request. Skip no-ops
              // so the UI does not flash "asked for agent" while already there.
              if (parsed.mode !== agentMode) {
                await emit({
                  type: "mode_request",
                  mode: parsed.mode,
                  reason: parsed.reason ?? "suggested by the model",
                  ...(parsed.rememberAuto ? { rememberAuto: true } : {}),
                });
              }
            } else if (
              parsed.type === "goal_request" &&
              typeof parsed.objective === "string" &&
              parsed.objective.length > 0
            ) {
              // goal action=start: escalate to a long-horizon loop.
              await emit({
                type: "goal_request",
                objective: parsed.objective,
                ...(typeof parsed.maxRounds === "number" ? { maxRounds: parsed.maxRounds } : {}),
                ...(parsed.reason ? { reason: parsed.reason } : {}),
              });
            } else if (
              parsed.type === "goal_status" &&
              (parsed.status === "completed" || parsed.status === "blocked")
            ) {
              // goal action=status: terminal state via the structured tool.
              // Surface as a goal_status event ahead of text markers.
              await emit({
                type: "goal_status",
                status: parsed.status,
                ...(parsed.reason ? { reason: parsed.reason } : {}),
              });
            }
          } catch {
            /* not JSON; ignore */
          }
        }
      }
    }
  }

  // Plan-stall accounting: if this turn ran tools but the plan signature
  // didn't change, the work didn't move the plan forward.
  if (toolCalls.length > 0 && progress.planProgressSig === planSigBefore && progress.planProgressSig !== "") {
    progress.turnsSincePlanProgress++;
  }
  // Reworded-spin guard shared by both ladders: reading a fresh file while
  // restating the previous turn's plan near-verbatim ("next I'll check X") is
  // not real progress, so a high-similarity intent cancels the exploration
  // reset. Computed once per turn.
  const turnIntent = assistantText.join("").trim();
  const rewordedSpin =
    turnIntent !== "" &&
    progress.priorIntentText !== "" &&
    questionSimilarity(turnIntent, progress.priorIntentText) >= QUESTION_SIMILARITY_THRESHOLD;
  // Genuine exploration progress = new read-only evidence that is not reworded
  // spinning. Holds off the write-ladder soft/strong nudges while a debug
  // session keeps turning up facts. Exploration soft/strong still escalate
  // (synthesis urge); lock tiers stay opt-in.
  const exploringForward = progress.madeExplorationProgress && !rewordedSpin;
  // Progress-gated stall accounting: a turn that made durable progress (or is
  // exploring forward) resets the streak; a turn that ran tools without either
  // extends it. A turn with no tool calls at all is not counted (the model is
  // answering).
  if (progress.madeDurableProgress || exploringForward) {
    progress.turnsSinceNoProgress = 0;
  } else if (toolCalls.length > 0) {
    progress.turnsSinceNoProgress++;
  }
  // Exploration-stall accounting: only a durable write fully resets this wider
  // track. Exploring forward does NOT reset it — it only avoids the write
  // ladder nudges — so a long read-only session still gets synthesis nudges
  // (and an opt-in lock if configured).
  if (progress.madeDurableProgress) {
    progress.turnsSinceNoExploration = 0;
  } else if (toolCalls.length > 0) {
    progress.turnsSinceNoExploration++;
  }
  if (turnIntent !== "") progress.priorIntentText = turnIntent;
  // Consecutive-failure accounting. A turn that ran tools and had at least one
  // succeed resets the streak; a turn whose every executed (non-aborted) call
  // errored extends it. A turn that ran no tools is neutral (the model is
  // thinking/answering, not failing). This is independent of the progress
  // ladders: those ask "did state change / did we learn something"; this asks
  // "are the attempts even landing".
  if (progress.turnToolSuccesses > 0) {
    progress.consecutiveFailureTurns = 0;
  } else if (progress.turnToolFailures > 0) {
    progress.consecutiveFailureTurns++;
  }

  return { abortedByPermission };
}
