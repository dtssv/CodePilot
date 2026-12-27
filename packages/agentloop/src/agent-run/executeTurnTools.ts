// Tool-batch drain, result emission, structured tool blocks, and progress accounting.

import { capabilitiesForModel } from "@codepilot/context/tokens.js";
import type { ToolUseBlock } from "@codepilot/contracts/blocks.js";
import type { Event } from "@codepilot/contracts/events.js";
import type { AgentMode } from "@codepilot/contracts/modes.js";
import type { AgentDeps } from "@codepilot/kernel/agentTypes.js";
import type { DoomLoopDetector } from "@codepilot/kernel/doomLoop.js";
import { filterToolsByMode } from "@codepilot/kernel/modes.js";
import { sealedPermissionPrecheckTarget } from "@codepilot/kernel/permissionDomain.js";
import { invocationForTool, unexecutedInvocationFinished } from "@codepilot/kernel/toolInvocation.js";
import { effectiveToolInterrupt } from "@codepilot/kernel/types.js";
import type { ReviewEvidence } from "@codepilot/permissions/permissionClassifier.js";
import { getTracer } from "@codepilot/telemetry/telemetry.js";
import { DURABLE_PROGRESS_TOOLS, isNewReadEvidence } from "../agentConvergence.js";
import { enforceMediaBudget } from "../agentMediaBudget.js";
import { hasUnparsedInput, PLAN_ONLY_TURN, sealTruncatedResult } from "../agentResume.js";
import { enforceToolResultBudget, resolveToolResultBudgetPolicy } from "../agentToolBudget.js";
import { resolveToolPermission, type ToolPermissionOutcome } from "../agentToolPermission.js";
import { runOneTool, type ToolExecResult } from "../agentTools.js";
import { boundWireModel } from "../providerCall.js";
import { redactForTranscript } from "../redaction.js";
import { cancelledExclusiveStub, parallelSafeFromTools, sideEffectsFromTools, type ToolCallSnapshot, ToolScheduler } from "../toolScheduler.js";
import { bindExecBatch, type ExecLedger, withExecLedger } from "./execLedger.js";
import { InputPrepermission } from "./inputPrepermission.js";
import { stubResultFor } from "./loopAlgebra.js";

/** Model-aware per-turn tool-result budget for this run's wire model. */
function toolResultBudgetForRun(deps: AgentDeps) {
  return resolveToolResultBudgetPolicy(capabilitiesForModel(deps.config, boundWireModel(deps, deps.provider)));
}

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
  rewordedSpin: boolean;
  doomLoopNotice?: string | undefined;
}

interface ExecuteTurnToolsParams {
  execLedger?: ExecLedger | undefined;
  deps: AgentDeps;
  emit: (e: Event) => Promise<void>;
  emitAux: (e: Event) => Promise<void>;
  doomLoop: DoomLoopDetector;
  reviewEvidence: () => ReviewEvidence;
  agentMode: AgentMode;
  toolScheduler: ToolScheduler | null;
  toolCalls: ToolUseBlock[];
  messageId: string;
  truncated: boolean;
  assistantText: string[];
  planSigBefore: string;
  progress: TurnProgressState;
  inputPrepermission?: InputPrepermission | undefined;
}

export interface TurnProgressFacts {
  toolCallCount: number;
  assistantText: string;
  planSigBefore: string;
  planProgressSig: string;
  planChanged: boolean;
  madeDurableProgress: boolean;
  madeExplorationProgress: boolean;
  turnToolSuccesses: number;
  turnToolFailures: number;
  seenReadCommandSigs: ReadonlySet<string>;
}

interface ExecuteTurnToolsResult {
  abortedByPermission: boolean;
  progressFacts: TurnProgressFacts;
}

/** Interactive permission resolution for every still-pending ask in the sealed
 * batch. Starting these together lets clients present the whole approval batch
 * at once; each execution then waits only for its own already-raised decision. */
function startBatchPermissionPreflight(args: {
  toolCalls: ToolUseBlock[];
  atSeal: { state: string; ran: boolean }[];
  deps: AgentDeps;
  emit: (e: Event) => Promise<void>;
  agentMode: AgentMode;
  reviewEvidence: () => ReviewEvidence;
  inputPrepermission?: InputPrepermission | undefined;
}): {
  outcomes: Map<string, ToolPermissionOutcome>;
  wait(tc: ToolUseBlock): Promise<void>;
} {
  const { toolCalls, atSeal, deps, emit, agentMode, reviewEvidence, inputPrepermission } = args;
  const outcomes = new Map<string, ToolPermissionOutcome>();
  const pending = new Map<string, Promise<void>>();
  const tracer = getTracer();
  for (let i = 0; i < toolCalls.length; i++) {
    const tc = toolCalls[i]!;
    const snapshot = atSeal[i];
    if (!snapshot || snapshot.ran || snapshot.state !== "pending" || hasUnparsedInput(tc)) continue;
    const tool = deps.tools.get(tc.name);
    if (!tool || filterToolsByMode([tool], agentMode).length === 0) continue;
    let effectiveInput: unknown = tc.input;
    if (tool.prepareArguments) {
      try {
        const prepared = tool.prepareArguments(tc.input);
        if (prepared !== undefined) effectiveInput = prepared;
      } catch {
        effectiveInput = tc.input;
      }
    }
    if (deps.permissions.preflightDetailed(tool, effectiveInput).decision !== "ask") continue;
    // Adopt a mid-stream precheck when it adjudicated the exact target the
    // sealed input carries. Any target mismatch discards it silently — the
    // fresh resolution below is the authoritative fallback.
    const precheck = inputPrepermission?.for(tc.id);
    if (precheck && precheck.target === sealedPermissionPrecheckTarget(tool, effectiveInput)) {
      const adopted = precheck.promise.then(
        (outcome) => {
          if (outcome) outcomes.set(tc.id, outcome);
        },
        () => undefined,
      );
      pending.set(tc.id, adopted);
      continue;
    }
    const work = resolveToolPermission({
      tc,
      deps,
      tool,
      effectiveInput,
      emit,
      endToolSpan: () => undefined,
      tracer,
      toolSpan: undefined,
      reviewEvidence,
    }).then(
      (outcome) => {
        outcomes.set(tc.id, outcome);
      },
      () => {
        // A preflight transport/audit failure must not fail the batch. The
        // normal in-execution permission path remains the authoritative fallback.
      },
    );
    pending.set(tc.id, work);
  }
  return {
    outcomes,
    async wait(tc) {
      await pending.get(tc.id);
    },
  };
}

interface PreparedToolResult {
  tc: ToolUseBlock;
  r: ToolExecResult;
  content: string;
  artifactRef?: string | undefined;
}

interface BudgetedTurnResult {
  content: string;
  artifactRef?: string | undefined;
  name: string;
}

interface MediaBoundedTurnResult {
  content: string;
  name: string;
  images?: ToolExecResult["images"];
}

interface PreparedTurnResults {
  prepared: PreparedToolResult[];
  budgeted: BudgetedTurnResult[];
  mediaBounded: MediaBoundedTurnResult[];
  madeDurableProgress: boolean;
  madeExplorationProgress: boolean;
  turnToolSuccesses: number;
  turnToolFailures: number;
}

/** Redact, artifact-fold, and apply the per-turn text and media budgets to
 * every drained tool result while accumulating progress counters. */
async function prepareTurnToolResults(args: {
  toolCalls: ToolUseBlock[];
  toolResults: ToolExecResult[];
  deps: AgentDeps;
  planOnlyTurn: boolean;
  seenReadCommandSigs: Set<string>;
}): Promise<PreparedTurnResults> {
  const { toolCalls, toolResults, deps, planOnlyTurn, seenReadCommandSigs } = args;
  let madeDurableProgress = false;
  let madeExplorationProgress = false;
  let turnToolSuccesses = 0;
  let turnToolFailures = 0;
  const prepared: PreparedToolResult[] = [];
  for (let i = 0; i < toolCalls.length; i++) {
    const tc = toolCalls[i]!;
    const r = toolResults[i]!;
    if (!r.isError) {
      const perm = deps.tools.get(tc.name)?.permission;
      if (perm === "write" || DURABLE_PROGRESS_TOOLS.has(tc.name)) {
        madeDurableProgress = true;
      }
    }
    if (isNewReadEvidence(tc.name, r, seenReadCommandSigs, tc.input)) {
      madeExplorationProgress = true;
    }
    if (!r.aborted) {
      if (r.isError) turnToolFailures++;
      else turnToolSuccesses++;
    }
    let safeContent = redactForTranscript(deps, r.content);
    if (planOnlyTurn && !r.isError) safeContent += PLAN_ONLY_TURN;
    let artifactRef = r.artifactRef;
    if (!artifactRef && !r.isError && safeContent.length > 400 && !safeContent.startsWith("[dedup:")) {
      try {
        artifactRef = await deps.artifacts.write(safeContent, `tool_result:${tc.name}`);
      } catch {
        /* best-effort */
      }
    }
    prepared.push({ tc, r, content: safeContent, artifactRef });
  }

  // Cap the sum of inline tool_results for this turn, in the unit and with
  // the omission strategy the active model declares (conservative token
  // default when it declares none).
  const budgeted = await enforceToolResultBudget(
    prepared.map((p) => ({
      content: p.content,
      artifactRef: p.artifactRef,
      name: p.tc.name,
    })),
    (text, hint) => deps.artifacts.write(text, hint),
    toolResultBudgetForRun(deps),
  );

  // Media attachments get their own per-turn ceiling: the text budget cannot
  // see base64 blocks, and an unbounded fan of reads would otherwise enter
  // the context uncapped. Dropped media is flagged in the result text so the
  // model is never told it received media it did not.
  const mediaBounded = enforceMediaBudget(
    prepared.map((p, i) => ({
      content: budgeted[i]!.content,
      name: p.tc.name,
      images: p.r.images,
    })),
  );

  return {
    prepared,
    budgeted,
    mediaBounded,
    madeDurableProgress,
    madeExplorationProgress,
    turnToolSuccesses,
    turnToolFailures,
  };
}

/** Emit canonical result rows for one drained batch in call order. */
async function emitTurnToolResults(args: {
  prepared: PreparedToolResult[];
  budgeted: BudgetedTurnResult[];
  mediaBounded: MediaBoundedTurnResult[];
  postDrain: ToolCallSnapshot[];
  deps: AgentDeps;
  emit: (e: Event) => Promise<void>;
}): Promise<void> {
  const { prepared, budgeted, mediaBounded, postDrain, deps, emit } = args;
  for (let i = 0; i < prepared.length; i++) {
    const p = prepared[i]!;
    const b = budgeted[i]!;
    const m = mediaBounded[i]!;
    // Slots completed by the scheduler itself (truncation, malformed JSON,
    // steer skip, user stop) never entered runOneTool, so runOneTool cannot
    // write their canonical terminal row. Write it here without copying input.
    if (postDrain[i]?.ran !== true || hasUnparsedInput(p.tc)) {
      await emit(
        unexecutedInvocationFinished(
          p.tc,
          deps.tools.get(p.tc.name),
          p.r.error ?? {
            code: "superseded",
            retryable: true,
            origin: "runtime",
          },
        ),
      ).catch(() => undefined);
    }
    await emit({
      type: "tool_result",
      toolCallId: p.tc.id,
      name: p.tc.name,
      content: m.content,
      isError: p.r.isError,
      ...(p.r.error ? { error: p.r.error } : {}),
      ...(p.r.structuredContent !== undefined ? { structuredContent: p.r.structuredContent } : {}),
      invocation: invocationForTool(deps.tools.get(p.tc.name)),
      artifactRef: b.artifactRef,
      images: m.images,
      ...(p.r.audio?.length ? { audio: p.r.audio } : {}),
    });
  }
}

/** Surface structured plan, mode, and goal blocks returned by tools as their
 * corresponding events, updating plan-progress state as plans advance. */
async function emitStructuredToolBlocks(args: {
  toolCalls: ToolUseBlock[];
  toolResults: ToolExecResult[];
  deps: AgentDeps;
  agentMode: AgentMode;
  emit: (e: Event) => Promise<void>;
  planProgressSig: string;
}): Promise<{
  planProgressSig: string;
  planChanged: boolean;
  madeDurableProgress: boolean;
}> {
  const { toolCalls, toolResults, deps, agentMode, emit } = args;
  let nextPlanProgressSig = args.planProgressSig;
  let planChanged = false;
  let madeDurableProgress = false;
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
              steps?: unknown | undefined;
              approved?: boolean | undefined;
              mode?: AgentMode | undefined;
              reason?: string | undefined;
              rememberAuto?: boolean | undefined;
              rememberAutoScope?: "session" | "repo" | "user" | undefined;
              goalId?: string | undefined;
              objective?: string | undefined;
              maxRounds?: number | undefined;
              status?: string | undefined;
            };
            if (parsed.type === "plan" && Array.isArray(parsed.steps)) {
              const steps = parsed.steps as {
                id: string;
                status?: string | undefined;
              }[];
              await emit({
                type: "plan",
                steps: parsed.steps as never,
              });
              // Update progress tracking. The signature counts completed
              // and in_progress steps; if it changed, the plan advanced.
              const done = steps.filter((s) => s.status === "completed" || s.status === "in_progress").length;
              const sig = `${steps.length}:${done}`;
              if (sig !== nextPlanProgressSig) {
                nextPlanProgressSig = sig;
                planChanged = true;
                madeDurableProgress = true;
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
            } else if (parsed.type === "mode_request" && (parsed.mode === "chat" || parsed.mode === "plan" || parsed.mode === "agent")) {
              // suggest_mode accepted → switch via mode_request. Skip no-ops
              // so the UI does not flash "asked for agent" while already there.
              if (parsed.mode !== agentMode) {
                await emit({
                  type: "mode_request",
                  mode: parsed.mode,
                  reason: parsed.reason ?? "suggested by the model",
                  ...(parsed.rememberAuto ? { rememberAuto: true } : {}),
                  ...(parsed.rememberAutoScope ? { rememberAutoScope: parsed.rememberAutoScope } : {}),
                });
              }
            } else if (parsed.type === "goal_request" && typeof parsed.objective === "string" && parsed.objective.length > 0) {
              // goal action=start: escalate to a long-horizon loop. Prefer the
              // goalId the tool negotiated with the host; fall back to the
              // session's active goal id for hosts that only return a boolean.
              const goalId = typeof parsed.goalId === "string" && parsed.goalId.length > 0 ? parsed.goalId : deps.resolveActiveGoalId?.();
              await emit({
                type: "goal_request",
                ...(goalId ? { goalId } : {}),
                objective: parsed.objective,
                ...(typeof parsed.maxRounds === "number" ? { maxRounds: parsed.maxRounds } : {}),
                ...(parsed.reason ? { reason: parsed.reason } : {}),
              });
            } else if (parsed.type === "goal_status" && (parsed.status === "completed" || parsed.status === "blocked")) {
              // goal action=status: terminal state via the structured tool.
              // Surface as a goal_status event ahead of text markers, keyed to
              // the active loop's persistent goalId so replay updates the same
              // goal state as its goal_request/goal_progress events.
              const goalId = typeof parsed.goalId === "string" && parsed.goalId.length > 0 ? parsed.goalId : deps.resolveActiveGoalId?.();
              await emit({
                type: "goal_status",
                ...(goalId ? { goalId } : {}),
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
  return {
    planProgressSig: nextPlanProgressSig,
    planChanged,
    madeDurableProgress,
  };
}

/** Drain one assistant turn's tool batch, emit results in call order, and update stall state. */
export async function executeTurnTools(params: ExecuteTurnToolsParams): Promise<ExecuteTurnToolsResult> {
  const { deps, emit, emitAux, doomLoop, reviewEvidence, agentMode, toolScheduler, toolCalls, truncated, assistantText, planSigBefore, progress } = params;
  const execLedger = params.execLedger;
  bindExecBatch(execLedger, params.messageId, params.toolCalls);

  // Drain the stream-overlapping scheduler. Early-started reads are awaited;
  // remaining side-effecting and incomplete-arg calls run now under the
  // barrier / truncation stubs.
  await deps.onClaimProgress?.({ phase: "tools" });
  await emitAux({
    type: "activity",
    phase: "tools",
    since: Date.now(),
    tools: toolCalls.map((tc) => tc.name),
  });
  const stubForUnparsed = (_tc: ToolUseBlock): ToolExecResult => stubResultFor(truncated ? "truncated" : "malformed");
  const parallelSafe = parallelSafeFromTools((name) => deps.tools.get(name));
  const scheduler =
    toolScheduler ??
    new ToolScheduler({
      isParallelSafe: parallelSafe,
      hasSideEffects: sideEffectsFromTools((name) => deps.tools.get(name)),
      // Writes only start once awaitAll drains — the scheduler mechanism
      // hard-blocks them before that; this scheduler is already post-seal.
      mayEarlyStart: (tc) => !hasUnparsedInput(tc),
      isNonExecutable: (tc) => hasUnparsedInput(tc),
      maxConcurrency: deps.config.maxToolConcurrency,
      cancelPendingExclusivesOnFailure: cancelledExclusiveStub(),
      interruptForTool: (tc) => effectiveToolInterrupt(deps.tools.get(tc.name)),
      run: (tc, signal) => withExecLedger(execLedger, (c) => runOneTool(c, deps, emit, agentMode, doomLoop, signal, reviewEvidence))(tc),
    });
  // Per-call lifecycle at the moment the batch is sealed (before discard()).
  const atSeal = scheduler.snapshot();
  const permissionPreflight = startBatchPermissionPreflight({
    toolCalls,
    atSeal,
    deps,
    emit,
    agentMode,
    reviewEvidence,
    ...(params.inputPrepermission ? { inputPrepermission: params.inputPrepermission } : {}),
  });
  const runCall = (tc: ToolUseBlock, signal?: AbortSignal): Promise<ToolExecResult> =>
    hasUnparsedInput(tc)
      ? Promise.resolve(stubForUnparsed(tc))
      : permissionPreflight
          .wait(tc)
          .then(() =>
            withExecLedger(execLedger, (c) => runOneTool(c, deps, emit, agentMode, doomLoop, signal, reviewEvidence, permissionPreflight.outcomes))(tc),
          );
  if (truncated) {
    // Output hit the token ceiling: only the unparseable debris is refused.
    // Fully-parsed pending calls are complete model intent and run normally;
    // running calls finish — nothing in flight is revoked because the stream
    // ran out of tokens after those calls started.
    scheduler.stubMatching(hasUnparsedInput, stubResultFor("truncated"));
  } else {
    // Never execute calls whose JSON arguments failed to parse (they never
    // early-start, so they are still pending here).
    scheduler.stubMatching(hasUnparsedInput, stubResultFor("malformed"));
  }
  const steerAtBoundary = deps.config.steerLandsAtToolBoundary === true;
  const drained = await scheduler.awaitAll({
    run: runCall,
    shouldAbort: () => deps.signal?.aborted === true,
    ...(steerAtBoundary
      ? {
          shouldPause: () => deps.peekSteering?.() === true && scheduler.pending === 0,
        }
      : {}),
  });
  const postDrain = scheduler.snapshot();
  const doomWarning = doomLoop.takeWarning();
  if (doomWarning) progress.doomLoopNotice = doomWarning;
  const toolResults = truncated ? drained.map((res, i) => sealTruncatedResult(res, atSeal[i])) : drained;
  // PostToolBatch observational hook: fires once per drained batch with the
  // aggregate summary. The tools already ran so nothing here can gate — the
  // point exists for audit/monitoring automation that needs the whole-batch
  // picture rather than per-tool fragments. Best-effort like every
  // observational fire site: a hook failure must never disrupt the drain.
  if (deps.hooks?.hasHooks("PostToolBatch") && toolCalls.length > 0) {
    await deps.hooks
      .runPostToolBatch({
        tools: toolCalls.map((tc, i) => ({
          tool: tc.name,
          isError: toolResults[i]?.isError === true,
          aborted: toolResults[i]?.aborted === true,
        })),
      })
      .catch(() => undefined);
  }
  const planOnlyTurn = toolCalls.every((tc) => {
    if (tc.name !== "plan") return false;
    const action = (tc.input as { action?: string | undefined } | undefined)?.action;
    return action === "update" || action === undefined;
  });
  // "Deny & stop": a permission handler aborted the turn. The denied results
  // are still recorded below so the transcript shows what was refused, then
  // the loop ends cleanly (no further model turns, no fake user message).
  const abortedByPermission = toolResults.some((r) => r.aborted);

  const nextSeenReadCommandSigs = new Set(progress.seenReadCommandSigs);
  const preparedResults = await prepareTurnToolResults({
    toolCalls,
    toolResults,
    deps,
    planOnlyTurn,
    seenReadCommandSigs: nextSeenReadCommandSigs,
  });
  const { prepared, budgeted, mediaBounded } = preparedResults;

  await emitTurnToolResults({
    prepared,
    budgeted,
    mediaBounded,
    postDrain,
    deps,
    emit,
  });

  const planEmission = await emitStructuredToolBlocks({
    toolCalls,
    toolResults,
    deps,
    agentMode,
    emit,
    planProgressSig: progress.planProgressSig,
  });

  return {
    abortedByPermission,
    progressFacts: {
      toolCallCount: toolCalls.length,
      assistantText: assistantText.join(""),
      planSigBefore,
      planProgressSig: planEmission.planProgressSig,
      planChanged: planEmission.planChanged,
      madeDurableProgress: preparedResults.madeDurableProgress || planEmission.madeDurableProgress,
      madeExplorationProgress: preparedResults.madeExplorationProgress,
      turnToolSuccesses: preparedResults.turnToolSuccesses,
      turnToolFailures: preparedResults.turnToolFailures,
      seenReadCommandSigs: nextSeenReadCommandSigs,
    },
  };
}
