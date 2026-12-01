// Main agent loop: stream from ChatProvider, tools, convergence, resume.

import { randomUUID } from "node:crypto";
import type {
  ProviderMessage,
  ProviderToolDef,
  StreamChatOptions,
} from "../../providers/types.js";
import type {
  AgentMode,
  CodepilotConfig,
  ContentBlock,
  Event,
  ImageAttachment,
  PermissionResolution,
  PermissionRequest,
  QuestionAnswers,
  QuestionRequest,
  ToolUseBlock,
} from "../../types.js";
import { redactSecrets } from "../../permissions/redact.js";
import {
  DoomLoopDetector,
  type DedupCache,
  questionSimilarity,
  QUESTION_SIMILARITY_THRESHOLD,
} from "../doomLoop.js";
import { consistencyAssertEnabled, assertConsistency } from "../consistency.js";
import { applyContextTransform } from "../../compaction/contextTransform.js";
import { detectOutputIssue } from "../../compaction/textDegeneration.js";
import { getTracer, type Span } from "../../telemetry/telemetry.js";
import {
  buildProviderMessages,
  buildProviderToolDefs,
  decideLazyMcp,
  rememberAdvertisedToolNames,
  streamOnce,
} from "../agent-messages.js";
import { resolveDeferredWire } from "../../tools/wirePolicy.js";
import {
  runOneTool,
  emitTokenEstimateIfNeeded,
  type ToolExecResult,
} from "../agent-tools.js";
import {
  estimateEventTokens,
  extractPlan,
  midRunCompactPressure,
  resolveCompactionPolicy,
  asSendHardBudget,
  measureToolInputChars,
  truncateToolCallInput,
  TOOL_INPUT_SPILL_CHARS,
} from "../../compaction/compaction.js";
import { classifyProviderFailure, isTransientError } from "../transientError.js";
import { capabilitiesForModel, estimateTokens, lookupContextWindow } from "../../compaction/tokens.js";
import { DEFAULT_FETCH_MAX_RETRIES } from "../../providers/retry.js";
import {
  JOB_DISPLAY_TOOLS,
  attachJobCommandForDisplay,
} from "../../tools/bashJobs.js";
import { isAbortError, isAbortMessage } from "../agent-barrier.js";
import {
  ToolScheduler,
  parallelSafeFromTools,
  retryGate,
  type ToolCallSnapshot,
} from "../toolScheduler.js";
import { enforceToolResultBudget } from "../agent-toolBudget.js";
import {
  DEFAULT_CONVERGENCE_CAP,
  CONVERGENCE_HARD_SLACK,
  DEFAULT_REMAINING_NUDGE_AT,
  NO_PROGRESS_SOFT_TURNS,
  NO_PROGRESS_STRONG_TURNS,
  NO_PROGRESS_LOCK_TURNS,
  NO_EXPLORATION_SOFT_TURNS,
  NO_EXPLORATION_STRONG_TURNS,
  NO_EXPLORATION_LOCK_TURNS,
  shouldEmitConsecutiveFailureNotice,
  evaluateStallLadder,
  DURABLE_PROGRESS_TOOLS,
  subagentConclusionShape,
  isNewReadEvidence,
  buildLiveContext,
} from "../agent-convergence.js";
import {
  MAX_TRUNCATION_RESUMES,
  MAX_INTERRUPT_RESUMES,
  MAX_EMPTY_STOP_RESUMES,
  MAX_PLAN_SOFT_RESUMES,
  MAX_PSEUDO_TOOL_RESUMES,
  shrinkStepsFor,
  TRUNCATION_RESUME,
  INTERRUPT_RESUME,
  EMPTY_STOP_RESUME,
  PLAN_SOFT_RESUME,
  BUDGET_HANDOFF_RESUME,
  PSEUDO_TOOL_CALL_RESUME,
  TRUNCATED_CALL,
  STREAM_INTERRUPTED_CALL,
  sealTruncatedResult,
  USER_INTERRUPTED_CALL,
  USER_INTERRUPTED_WHILE_RUNNING,
  STEERED_BEFORE_START_CALL,
  sealUserInterruptedResult,
  PLAN_ONLY_TURN,
  MALFORMED_CALL,
  hasUnparsedInput,
  looksLikePseudoToolCall,
  sleepUnlessAborted,
} from "../agent-resume.js";
import {
  hasUnfinishedPlan,
  isWaitingForUser,
} from "../agent-plan.js";
import type { AgentDeps, AgentRunInput, AgentRunResult } from "../agent-types.js";

/** Maximum time a user stop waits for tools that were already running. */
const STOP_TOOL_DRAIN_MS = 1_000;

/** Resolve `null` when `work` does not settle within `ms`. */
async function settleWithin<T>(work: Promise<T>, ms: number): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function runAgent(
  rawInput: AgentRunInput,
  deps: AgentDeps
): Promise<AgentRunResult> {
 // Hosts often pass their live transcript array, which their `onEvent`
 // appends to. Without a snapshot every event of this run would be in both
 // `history` and `produced`, so the model would see the user's prompt again
 // after each tool result and re-run it (e.g. asking the same question twice).
  let input: AgentRunInput = { ...rawInput, history: rawInput.history.slice() };
  // Unset / 0 → unlimited. Abnormal loops are handled by DoomLoopDetector +
  // cancel, not by a small turn ceiling.
  const configuredMax = deps.maxTurns ?? deps.config.maxTurns;
  const maxTurns =
    configuredMax === undefined || configuredMax === 0 ? Number.POSITIVE_INFINITY : configuredMax;
  // Soft convergence ceiling (opt-in). Default DEFAULT_CONVERGENCE_CAP is 0
  // (off) — peers leave the loop unbounded. Set convergence.cap to wind down
  // and disable tools on the final turn. Precedence: deps → convergence.cap →
  // convergenceCap → DEFAULT_CONVERGENCE_CAP.
  const cv = deps.config.convergence;
  // Resolve unset → DEFAULT (0 = off). Explicit 0 and DEFAULT both mean
  // unlimited — never leave a numeric 0 in `windDownAt` (that would lock
  // tools on turn 0).
  const resolvedConvergenceCap =
    deps.convergenceCap ?? cv?.cap ?? deps.config.convergenceCap ?? DEFAULT_CONVERGENCE_CAP;
  const convergenceCap =
    resolvedConvergenceCap === 0 ? Number.POSITIVE_INFINITY : resolvedConvergenceCap;
  // The turn at which wind-down (honest handoff + toolChoice:"none") begins.
  // Whichever ceiling is lower governs; both can be unlimited.
  const windDownAt = Math.min(maxTurns, convergenceCap);
  // Resolved convergence / no-progress thresholds (config overlaid on the
  // built-in constants).
  const hardSlack = cv?.hardSlack ?? CONVERGENCE_HARD_SLACK;
  const noProgressSoft = cv?.noProgressSoft ?? NO_PROGRESS_SOFT_TURNS;
  const noProgressStrong = cv?.noProgressStrong ?? NO_PROGRESS_STRONG_TURNS;
  // 0 = off (peer default): soft/strong nudges only until explicitly enabled.
  const noProgressLock = cv?.noProgressLock ?? NO_PROGRESS_LOCK_TURNS;
  const noExplorationSoft = cv?.noExplorationSoft ?? NO_EXPLORATION_SOFT_TURNS;
  const noExplorationStrong = cv?.noExplorationStrong ?? NO_EXPLORATION_STRONG_TURNS;
  const noExplorationLock = cv?.noExplorationLock ?? NO_EXPLORATION_LOCK_TURNS;
  const remainingNudgeAt = cv?.remainingNudgeAt ?? DEFAULT_REMAINING_NUDGE_AT;
  const agentMode: AgentMode = deps.agentMode ?? "agent";
  const produced: Event[] = [];
  const doomLoop = new DoomLoopDetector(deps.dedupCache, deps.config.doomLoop);
 // Plan-progress tracking: if the model keeps calling tools but the plan
 // never advances (no step moves to completed/in_progress), it's spinning.
 // After PLAN_STALL_TURNS turns of no progress we surface a stall notice via
 // the live runtime_context (NOT as a fake user message — that pollutes the
 // persisted transcript and misleads anyone replaying the session).
  let planProgressSig = "";
  let turnsSincePlanProgress = 0;
 // Progress-gated stall counter: turns in a row with no DURABLE progress
 // (write/edit, a task conclusion, memory_write, or a plan advance). Unlike
 // turnsSincePlanProgress this works with no plan and in any mode — it is the
 // backstop for a model that keeps reading / re-running variant bash without
 // changing state. Reset on durable progress; drives the NO_PROGRESS_* ladder.
  let turnsSinceNoProgress = 0;
 // Exploration-progress stall counter: the read-only analogue of
 // turnsSinceNoProgress. A pure investigation makes no durable writes, so
 // exploringForward holds off the write-ladder nudges; this wider track still
 // climbs (synthesis soft/strong) and may lock only when noExplorationLock > 0.
 let turnsSinceNoExploration = 0;
 // Consecutive-failure counter: turns whose executed (non-aborted) tool calls
 // ALL errored, with none succeeding. Orthogonal to the progress ladders — a
 // run can be "failing" (every attempt errors) in ways those do not single
 // out — so it drives its own notice telling the model to change approach or
 // report a blocker rather than retry the same failing operation. A turn with
 // any successful tool call resets it; a turn with no tool calls is neutral.
 let consecutiveFailureTurns = 0;
 // Signatures of non-dedupable read commands (bash/lsp_navigate) already run —
 // a repeat with the same args is not new evidence even if its output differs
 // slightly. Dedupable reads (read_file/grep/glob/ls) are judged instead by the
 // dedup-cache replay prefix the tool layer already stamps on a repeat.
  const seenReadCommandSigs = new Set<string>();
 // The previous turn's assistant "intent" text, for the reworded-spin guard:
 // reading a new file but restating the same next-step plan verbatim is not
 // real progress, so a high-similarity intent vetoes an exploration reset.
 let priorIntentText = "";
 // Plan mode exists to produce a plan, not to execute — so nudge it toward
 // synthesis sooner (3 stalled turns) than a full agent run (4). Chat mode
 // has no plan to stall on.
  const PLAN_STALL_TURNS = agentMode === "plan" ? 3 : 4;
 // Whether this turn's live context should carry the stall notice. Set when
 // the stall threshold is crossed; cleared once the plan advances again.
  let planStalled = false;
  const emit = async (e: Event): Promise<void> => {
 // Stamp a wall-clock timestamp on content-bearing events (if not already
 // set) so UIs can show the real time of each message / tool call / result
 // — including after a replay, where the client-side receive time is wrong.
    if (
      (e.type === "message" || e.type === "tool_call" || e.type === "tool_result") &&
      e.ts === undefined
    ) {
      e.ts = Date.now();
    }
    produced.push(e);
    if (deps.onEvent) await deps.onEvent(e);
  };
 // Host-only notices (retries): shown to the user, never part of the run's
 // transcript.
  const emitAux = async (e: Event): Promise<void> => {
    if (deps.onEvent) await deps.onEvent(e);
  };
  const turnRetries = deps.config.turnRetries ?? 2;
  const modelWindow = lookupContextWindow(deps.config.model, undefined, capabilitiesForModel(deps.config, deps.config.model));
  const contextWindow = deps.config.contextWindow ?? modelWindow.contextWindow;
  const systemReserve = estimateTokens(deps.systemPrompt?.staticPrefix ?? "") +
    estimateTokens(deps.systemPrompt?.stableContext ?? deps.systemPrompt?.dynamicSuffix ?? "") +
    estimateTokens(deps.systemPrompt?.volatileSuffix ?? "");
  const outputReserve = Math.max(
    1_024,
    deps.config.maxTokens ?? modelWindow.maxOutputTokens ?? 8_192,
  );
  // Hard send ceiling: configured window minus system prompt + output headroom.
  // Bounds a SINGLE request's prompt only — never use this as the history
  // compaction trigger (provider usage already includes the system prompt).
  const hardBudget = asSendHardBudget(
    Math.max(4_000, contextWindow - systemReserve - outputReserve - 1_024),
  );
  // Same policy as session `maybeCompact`. `hardTrigger` is branded separately
  // from `hardBudget` so a send ceiling cannot be min()'d into the compact gate.
  const policy = resolveCompactionPolicy({
    window: contextWindow,
    thresholdFraction: deps.config.compactionThreshold,
    maxTokens: deps.config.maxTokens,
    maxOutputTokens: modelWindow.maxOutputTokens,
  });
  const autoTrigger = policy.hardTrigger;
  // Soft escalate (`maxContextTokens`) and count-fold
  // (`maxToolResultsInContext`) are opt-in: both rewrite mid-history and bust
  // the prompt-cache prefix. Default rewrites nothing but a hard trim / summary.
  const softConfigured = deps.config.maxContextTokens;
  const contextBudget =
    softConfigured !== undefined && softConfigured > 0
      ? Math.max(8_000, Math.min(hardBudget, softConfigured))
      : undefined;
  const maxUnfoldedToolResults = deps.config.maxToolResultsInContext;
  const stableSizeFold = false;
  const foldStubMemo = deps.foldedToolResultStubs;
  /** Last provider-reported input size, used for next-turn pressure checks. */
  let lastInputTokens = Math.max(0, deps.lastProviderInputTokens ?? 0);

 // Skip emitting a `role:"user"` transcript event for a Stop-hook continue
 // (systemContinue) or a resume: the continue feedback flows via
 // systemContinue, a resume reuses the existing history, and a new user
 // bubble would fake human input in the UI / persisted JSONL.
  const suppressUserEvent =
    !!input.systemContinue || !!input.resume || !!input.userAlreadyEmitted;
  const userImages = suppressUserEvent ? undefined : input.images;
  let pendingProviderResume: string | null = input.systemContinue?.trim()
    ? input.systemContinue
    : null;
  if (!suppressUserEvent) {
    const userMessageId = `msg_${randomUUID()}`;
    const userEvent: Event = {
      type: "message",
      id: userMessageId,
      role: "user",
      content: [{ type: "text", text: input.userText }],
      ...(input.images?.length ? { images: input.images } : {}),
      ...(input.files?.length ? { files: input.files } : {}),
    };
    await emit(userEvent);
  }

  let totalUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  let sawToolCalls = false;
 // Replies cut off by the output-token limit are resumed rather than taken
 // as the final answer (bounded, so a model that always overflows can't loop).
  let truncatedInARow = 0;
 /** Consecutive mid-stream connection interrupts resumed by continuation
  * (rather than full-turn regeneration). Bounded so a persistently flapping
  * connection can't loop forever; once exhausted we fall back to regenerate. */
  let interruptResumes = 0;
 /** Provider-only follow-up injected on the next iteration (truncation /
  * empty-stop / plan soft-continue). Never persisted as a user message.
  * Also seeded from `systemContinue` (Stop verify) above. */
 /** Text of the cut-off replies being resumed; prefixes the final answer. */
  let resumedText = "";
 /** Bounded auto-continues for empty successful stops after tool use
  * (soft-stop mitigation). */
  let emptyStopResumes = 0;
 /** Soft continues when the plan is still open and the model yielded text
  * without asking the user (bounded; see MAX_PLAN_SOFT_RESUMES). */
  let planSoftResumes = 0;
 /** Bounded nudges when the model wrote a tool call as text markup instead of
  * a real structured call (nothing executed). */
  let pseudoToolResumes = 0;

  let hitMaxTurns = false;
  /** Sub-agents get one extra synthesis turn after the configured cap so a
   * budget hit becomes "finish writing your conclusion" instead of an error. */
  let subagentSynthesisBonus = false;
  let reachedTurnBudget = false;
  // Backoff owed by a transient failure that retryGate sealed (a tool had
  // already started, so the attempt loop could not sleep-and-regenerate). The
  // next request waits until this deadline; draining the started tools counts
  // toward it. `consecutiveSeals` bounds back-to-back seals so a gateway that
  // keeps dropping right after a tool starts cannot loop until maxTurns.
  let sealBackoffUntil = 0;
  let consecutiveSeals = 0;
  // A seal triggered by a size rejection (payload too large / context
  // overflow) owes the NEXT request a smaller send view: the sealed tool
  // results only grow the transcript, so re-sending at the size that was just
  // rejected would fail again. The ladder step the failed attempt earned is
  // carried here and spent when the follow-up request's send view is built.
  // Progression is run-scoped so repeated size rejections keep shrinking
  // instead of restarting the ladder every turn.
  let sealShrinkStep: { kind: "payload" | "overflow"; step: number } | null = null;
  let sealShrinkCount = 0;
  for (let turn = 0; ; turn++) {
    if (sealBackoffUntil > 0) {
      const waitMs = sealBackoffUntil - Date.now();
      sealBackoffUntil = 0;
      if (waitMs > 0) await sleepUnlessAborted(waitMs, deps.signal);
    }
    if (deps.signal?.aborted) {
      break;
    }
    // Absolute ceiling. `maxTurns` is the configured hard cap; `windDownAt`
    // adds the convergence backstop a few turns of slack above the wind-down
    // point so that even a provider ignoring `toolChoice:"none"` cannot loop
    // forever. Whichever fires first stops the run.
    const hardCeiling = Math.min(
      maxTurns,
      Number.isFinite(windDownAt) ? windDownAt + hardSlack : Number.POSITIVE_INFINITY,
    );
    if (turn >= hardCeiling) {
      if (deps.isSubagent === true && !subagentSynthesisBonus && Number.isFinite(hardCeiling)) {
        // Soft landing: allow exactly one more turn dedicated to synthesizing.
        subagentSynthesisBonus = true;
        reachedTurnBudget = true;
      } else {
        hitMaxTurns = true;
        reachedTurnBudget = true;
        break;
      }
    }

 // Snapshot the plan-progress signature at the start of the turn so we
 // can tell whether this turn's tool calls advanced the plan.
    const planSigBefore = planProgressSig;
 // Whether this turn changed durable state (a successful write/edit/task/
 // memory_write, or a plan advance). Set while processing tool results below;
 // drives the progress-gated stall counter at the end of the turn.
    let madeDurableProgress = false;
 // Whether this turn surfaced NEW read-only evidence (a first read / fresh
 // grep / not-before-run command). Resets the exploration-stall track so a
 // debug session that never writes is not throttled while it is still learning.
    let madeExplorationProgress = false;
 // Per-turn tool outcome tally for the consecutive-failure track. A permission
 // abort (deny & stop) is the user's call, not a model-fixable failure, so it
 // counts as neither success nor failure here.
    let turnToolSuccesses = 0;
    let turnToolFailures = 0;

 // Drain queued steering. Genuine user input enters the transcript as a
 // user message (so the model acts on it immediately and it persists on
 // replay). Engine-generated notices do NOT: they ride in this turn's
 // runtime_context (see `systemSteerNotices`), so a system notice can never
 // impersonate user input.
    const systemSteerNotices: string[] = [];
    if (deps.drainSteering) {
      const steered = deps.drainSteering();
      for (const item of steered) {
        if (item.source === "system") {
          systemSteerNotices.push(item.text);
          continue;
        }
        await emit({
          type: "message",
          id: `msg_${randomUUID()}`,
          role: "user",
          content: [{ type: "text", text: item.text }],
          steer: true,
        });
      }
    }

 // Plan-stall notice: flag in <runtime_context> when several tool turns pass
 // without a plan step advancing, then reset the counter. Never persisted as a
 // message so it can't be mistaken for user input.
    if (planProgressSig !== "" && turnsSincePlanProgress >= PLAN_STALL_TURNS) {
      turnsSincePlanProgress = 0;
      planStalled = true;
    }

    // Turn-budget wind-down: as the run approaches `windDownAt` (lower of
    // maxTurns and the convergence cap), urge synthesis on the last turns. On
    // the final turn hard-disable tool calls (toolChoice:"none") as a backstop
    // — fires even when maxTurns is unlimited.
    // Soft/strong nudges stay in `<runtime_context>`. Tool-lock wrap-up copy
    // goes as a trailing user message so locking does not rewrite the cached
    // prefix — only the suffix + toolChoice change.
    let lockToolsThisTurn = false;
    let wrapUpTrailingUser: string | undefined;
    let budgetWarning = false;
    if (Number.isFinite(windDownAt) && turn > 0) {
      const remaining = windDownAt - turn;
      // Tiered fixed copy (no per-turn counters) keeps the trailing
      // runtime_context byte-stable across turns in the same wind-down tier;
      // only the tier transition rewrites the tail.
      if (subagentSynthesisBonus || remaining <= 1) {
        lockToolsThisTurn = true;
        budgetWarning = true;
        wrapUpTrailingUser = deps.isSubagent
          ? "Turn budget reached. Do NOT call any more tools. Write your structured " +
              `conclusion NOW (${subagentConclusionShape(deps.subagentProfile)}). ` +
              "Partial-but-synthesized beats stopping mid-exploration. Note " +
              "anything left unverified."
          : BUDGET_HANDOFF_RESUME;
      } else if (remaining <= remainingNudgeAt) {
        budgetWarning = true;
        systemSteerNotices.push(
          "A few turns left in the configured budget. Prefer finishing the current plan " +
            "step's deliverable; if you cannot, prepare an honest handoff of remaining work " +
            "rather than a done summary.",
        );
      }
    }

    // Progress-gated stall ladder via {@link evaluateStallLadder}. Tool lock is
    // opt-in (`noProgressLock > 0`) — peers leave the loop unbounded until the
    // model stops; DoomLoop still catches exact-signature spins. Durable
    // progress resets the streak. Notice text is tier-stable (no stall count)
    // so same-tier turns share a cacheable tail.
    const progressTier = evaluateStallLadder(turnsSinceNoProgress, {
      soft: noProgressSoft,
      strong: noProgressStrong,
      lock: noProgressLock,
    });
    if (!lockToolsThisTurn && progressTier === "lock") {
      lockToolsThisTurn = true;
      wrapUpTrailingUser = deps.isSubagent
        ? "You have gone many turns without changing any durable state (no writes, edits, " +
            "or sub-agent conclusions) — you are re-checking in circles. Do NOT call any more " +
            `tools. Write your structured conclusion NOW (${subagentConclusionShape(deps.subagentProfile)}) ` +
            "from what you already have. Note anything left unverified instead of looping to verify it."
        : BUDGET_HANDOFF_RESUME;
    } else if (!lockToolsThisTurn && progressTier === "strong") {
      systemSteerNotices.push(
        "You have made no durable progress (no writes, edits, or conclusions) for many turns. " +
          "Pick ONE unfinished plan step (or the user's first open issue), make a concrete edit/write " +
          "or ask if blocked — stop re-checking the same ground and stop fanning tools across every " +
          "open issue in the same turn.",
      );
    } else if (!lockToolsThisTurn && progressTier === "soft") {
      systemSteerNotices.push(
        "You have made no durable progress (no writes or edits) for several turns. If you keep " +
          "reading/re-running commands without acting, you are likely spinning — take a concrete " +
          "action on the current in_progress step (edit, write, or ask) rather than gathering more " +
          "evidence or restating every open issue.",
      );
    }

    // Exploration-stall ladder: read-only investigations. Soft/strong urge
    // synthesis; lock is opt-in (`noExplorationLock > 0`) so a long debug
    // session is not force-stopped. Only fires when the write ladder has not
    // already locked.
    const explorationTier = evaluateStallLadder(turnsSinceNoExploration, {
      soft: noExplorationSoft,
      strong: noExplorationStrong,
      lock: noExplorationLock,
    });
    if (!lockToolsThisTurn && explorationTier === "lock") {
      lockToolsThisTurn = true;
      wrapUpTrailingUser = deps.isSubagent
        ? "You have read and searched for many turns. Even if each turn turned up something, " +
            "you are past the point of diminishing returns. Do NOT call any more tools. Write " +
            `your structured conclusion NOW (${subagentConclusionShape(deps.subagentProfile)}) ` +
            "from what you already have, and note what is still unverified."
        : BUDGET_HANDOFF_RESUME;
    } else if (!lockToolsThisTurn && explorationTier === "strong") {
      systemSteerNotices.push(
        "You have spent many turns reading and searching. Act on ONE unfinished plan step or " +
          "answer from evidence you already have — do not keep gathering, and do not reopen every " +
          "pending issue in this turn without a concrete next deliverable.",
      );
    } else if (!lockToolsThisTurn && explorationTier === "soft") {
      systemSteerNotices.push(
        "You have been exploring for several turns. Make sure each read is still narrowing the " +
          "current in_progress step; if you are circling across multiple issues, pick one hypothesis " +
          "and edit or ask rather than reading more.",
      );
    }

    // Consecutive-failure notice: orthogonal to the progress ladders above.
    // When several turns in a row land only tool errors, retrying the same way
    // is unlikely to work — so steer toward a DIFFERENT approach or an honest
    // blocker report. Deliberately does NOT lock tools (a different operation
    // may well succeed) and is tier-stable (no count embedded) so same-tier
    // turns share a cacheable tail. Suppressed once the tools are being locked
    // anyway, to avoid piling a second directive on the same turn.
    if (
      !lockToolsThisTurn &&
      shouldEmitConsecutiveFailureNotice(consecutiveFailureTurns)
    ) {
      systemSteerNotices.push(
        deps.isSubagent
          ? "Several turns in a row produced only tool errors. Retrying the same way is unlikely " +
              "to work. Change approach — a different tool, path, or command — or, if you are " +
              "genuinely blocked, stop and report the blocker (### Blocker) with what you tried " +
              "and the exact errors, instead of repeating failing calls."
          : "Several turns in a row produced only tool errors. Retrying the same way is unlikely " +
              "to work. Step back and change approach — a different tool, path, or command — or, " +
              "if you are genuinely blocked, tell the user what is blocked, what you tried, and " +
              "the exact errors, rather than repeating failing calls.",
      );
    }

    // Per-turn budget snapshot for the client status line (non-persisted). A
    // UI can show turn/ceiling and the stall streak; `warning` is set on the
    // turns at/after the "turns left" threshold so a status line can highlight
    // an imminent wind-down.
    await emitAux({
      type: "turn_budget",
      turn,
      windDownAt: Number.isFinite(windDownAt) ? windDownAt : null,
      maxTurns: Number.isFinite(maxTurns) ? maxTurns : null,
      stalledTurns: turnsSinceNoProgress,
      ...(budgetWarning ? { warning: true } : {}),
    });

    await emit({ type: "status", status: "running" });

    // Mid-run: prune old tool bodies first (cheap when under trigger), then
    // summary-compact if the live transcript still presses the window.
    if (deps.pruneNow) {
      try {
        const next = await deps.pruneNow();
        if (next) {
          input.history = next;
          produced.length = 0;
          lastInputTokens = 0;
        }
      } catch {
        /* best-effort */
      }
    }
    if (deps.compactNow && deps.config.autoCompact !== false) {
      // Match session maybeCompact: transcript vs hardTrigger; provider input
      // vs full contextWindow (usage already includes system — do not add
      // systemReserve here or compare against hardBudget).
      const transcriptTokens = estimateEventTokens(
        [...input.history, ...produced],
        estimateTokens,
      );
      const pressure = midRunCompactPressure({
        transcriptTokens,
        lastInputTokens,
        hardTrigger: autoTrigger,
        contextWindow,
      });
      if (pressure) {
        try {
          const next = await deps.compactNow();
          if (next) {
            input.history = next;
            produced.length = 0;
            lastInputTokens = 0;
          }
        } catch {
          /* best-effort; hard trim below still guards the request */
        }
      }
    }

 // Soft-fold + hard-trim for the provider prompt. Fold is silent (no UI
 // notice); hard trim must account for estimator lag vs gateway tokenizers.
 // Re-estimate AFTER any compaction above so the trim calibration reflects the
 // (possibly compacted) history, not the pre-compaction size.
    const estLive = estimateEventTokens([...input.history, ...produced], estimateTokens);
    let sendHardBudget: number = hardBudget;
    if (lastInputTokens > 0 && estLive > 0) {
      const ratio = lastInputTokens / estLive;
      if (ratio > policy.calibrationRatio) {
        sendHardBudget = Math.max(4_000, Math.floor(hardBudget / ratio));
      }
    } else {
      // No calibration yet — keep headroom; heuristic under-counts CJK/tools.
      sendHardBudget = Math.max(4_000, Math.floor(hardBudget * policy.hardTrimRatio));
    }
    // Under the auto-compact band, raise the trim ceiling so the send view
    // stays stable and summary compaction shrinks instead of a hard-trim
    // rewriting the cached prefix.
    const nearWindow =
      lastInputTokens <= 0 ||
      lastInputTokens >= Math.floor(contextWindow * policy.providerInputRatio);
    const trimBudget = nearWindow
      ? sendHardBudget
      : Math.max(sendHardBudget, estLive + 1_024);
    // Prefer summary compaction over silent mid-history hard-trim when the
    // send view would otherwise rewrite already-cached tool_result bodies.
    let foldAttemptedCompact = false;
    const buildSendView = (budget: number) =>
      buildProviderMessages(input.history, produced, input.userText, userImages, {
        contextBudget,
        hardBudget: budget,
        maxUnfoldedToolResults,
        stableSizeFold,
        ...(foldStubMemo ? { stubMemo: foldStubMemo } : {}),
        onFolded: (foldedCount) => {
          if (foldedCount <= 0) return;
          // Observability only — mid-history fold busts the prompt-cache prefix.
          process.stderr.write(
            `[agent] folded ${foldedCount} tool_result(s) for send budget\n`,
          );
        },
      });
    let providerMessages = buildSendView(trimBudget);
    // Spend a shrink owed by a sealed size rejection (see sealShrinkStep): the
    // follow-up request must be smaller than the one the provider just refused.
    if (sealShrinkStep) {
      const { kind, step } = sealShrinkStep;
      sealShrinkStep = null;
      const hardBudgetStep = Math.max(3_000, Math.floor(sendHardBudget * step));
      providerMessages =
        kind === "payload"
          ? buildProviderMessages(input.history, produced, input.userText, userImages, {
              contextBudget,
              hardBudget: hardBudgetStep,
              // Same body-shrink shape as the payload ladder: fold every tool
              // result and drop inline images from the send view.
              maxUnfoldedToolResults: 0,
              dropImages: true,
              stableSizeFold: false,
              ...(foldStubMemo ? { stubMemo: foldStubMemo } : {}),
            })
          : buildProviderMessages(input.history, produced, input.userText, userImages, {
              contextBudget,
              hardBudget: hardBudgetStep,
              maxUnfoldedToolResults,
              stableSizeFold,
              ...(foldStubMemo ? { stubMemo: foldStubMemo } : {}),
            });
    }
    if (
      nearWindow &&
      !foldAttemptedCompact &&
      deps.compactNow &&
      deps.config.autoCompact !== false
    ) {
      // Re-estimate: if hard-trim would fire, compact first then rebuild.
      const estAfter = estimateEventTokens([...input.history, ...produced], estimateTokens);
      if (estAfter > trimBudget) {
        foldAttemptedCompact = true;
        try {
          const next = await deps.compactNow();
          if (next) {
            input.history = next;
            produced.length = 0;
            lastInputTokens = 0;
            providerMessages = buildSendView(
              Math.max(sendHardBudget, estimateEventTokens([...input.history, ...produced], estimateTokens) + 1_024),
            );
          }
        } catch {
          /* hard-trim path below still applies */
        }
      }
    }
    // The view actually sent to the provider this request: `providerMessages`
    // after an optional plugin context transform (see below). Hoisted here so
    // the cache-warm replay can capture the SAME messages that were streamed.
    let sendMessages: ProviderMessage[] = providerMessages;
    // Count of trailing provider-only messages appended below that are
    // intentionally NOT in the event log (resume nudges). The consistency
    // check must skip these — otherwise it reports a false "Role mismatch"
    // because the logged tail ends at the real assistant message while the
    // provider tail ends with this extra `user` nudge.
    let providerOnlyTrailing = 0;
    if (pendingProviderResume) {
      // Provider-only: transcript keeps the real assistant text; this nudge
      // is not a user message and must not look like one on replay.
      providerMessages.push({ role: "user", content: [{ type: "text", text: pendingProviderResume }] });
      pendingProviderResume = null;
      providerOnlyTrailing++;
    }
    // Decide whether to lazily surface MCP / plugin tools (hide their schemas,
    // expose the `mcp` / `tool_catalog` meta-tool) based on config + how many
    // tools of that source exist this turn.
    const mcpToolCount = deps.tools.all().filter((t) => t.source === "mcp").length;
    const lazyMcp = decideLazyMcp(
      mcpToolCount,
      deps.config.mcpToolDiscovery,
      deps.config.mcpLazyThreshold,
    );
    const pluginToolCount = deps.tools.all().filter((t) => t.source === "plugin").length;
    const lazyPlugin = decideLazyMcp(
      pluginToolCount,
      deps.config.pluginToolDiscovery ?? "eager",
      deps.config.pluginLazyThreshold,
    );
    const providerTools = buildProviderToolDefs(deps.tools, agentMode, {
      lazyMcp,
      lazyPlugin,
      model: deps.config.model,
      toolExposure: deps.config.toolExposure,
      editTool: deps.config.editTool,
      previouslyAdvertised: deps.advertisedToolNames,
      deferredWire: resolveDeferredWire(deps.config),
    });
    if (deps.advertisedToolNames) {
      rememberAdvertisedToolNames(
        deps.advertisedToolNames,
        providerTools.map((t) => t.name),
      );
    }
    const liveContext = buildLiveContext([...input.history, ...produced], produced, { planStalled, systemNotices: systemSteerNotices, relevantMemories: deps.relevantMemories });

 // Consistency assertion: verify the non-folded provider message tail matches
 // the persisted event log. Triggers: `consistencyCheck` config (warn/throw)
 // and `CODEPILOT_ASSERT_CONSISTENCY=1` (forces throw). The trailing
 // provider-only resume nudge is excluded — it's deliberately not in the log.
    const consistencyView = providerOnlyTrailing > 0
      ? providerMessages.slice(0, providerMessages.length - providerOnlyTrailing)
      : providerMessages;
    if (consistencyAssertEnabled() || (deps.config.consistencyCheck ?? "warn") === "throw") {
      assertConsistency(consistencyView, [...input.history, ...produced], 8);
    } else if ((deps.config.consistencyCheck ?? "warn") === "warn") {
      try {
        assertConsistency(consistencyView, [...input.history, ...produced], 8);
      } catch (err) {
        await emitAux({
          type: "error",
          message: `consistency check: provider messages diverge from the event log — ${(err as Error).message}`,
          recoverable: true,
        });
      }
    }

    let messageId = `msg_${randomUUID()}`;
    let assistantText: string[] = [];
    let assistantReasoning: string[] = [];
    // Thinking blocks sealed by the provider with a signature (Anthropic),
    // persisted as individual reasoning blocks so they can be replayed.
    let sealedReasoning: Array<{ text: string; signature?: string; id?: string }> = [];
    let toolCalls: ToolUseBlock[] = [];
    let sawError: string | null = null;
    let retryAfterMs: number | undefined;
    let finishReason = "stop";
    // Set when a mid-stream interrupt was salvaged by continuation (partial
    // text kept): tells the post-stream logic to re-enter the outer turn loop
    // with INTERRUPT_RESUME instead of treating the partial stop as final.
    let interruptedForResume = false;
    // Set when the stream was cut by a mid-stream user steer. The partial
    // text is kept; after persisting it we re-enter the outer turn loop so the
    // steer is drained (as a user message) and the model re-samples with the
    // correction in view.
    let steeredMidStream = false;
    // Whether we've already force-compacted this turn due to a context-overflow
    // error, and how many proportional shrink steps we've applied (prevents an
    // infinite compact→overflow→compact loop).
    let overflowCompacted = false;
    let overflowAttempt = 0;
    // Byte/size payload rejections use their own aggressive body-shrink ladder
    // (fold every tool result, drop inline images, tighten the send budget)
    // rather than the token-overflow compaction ladder. Bounded separately.
    let payloadAttempt = 0;
    // Set when a failed attempt was sealed by retryGate on a non-retryable
    // error: record the started tools' results, then end the run with it.
    let sealedFatalError: string | null = null;
    // Set when the user stopped the turn mid-stream: each admitted call's
    // lifecycle at that moment, so the batch is sealed (not dropped) below.
    let abortedAtSeal: ToolCallSnapshot[] | null = null;
    // Stream-overlapping tool scheduler: read/network start on admit; writes
    // wait until awaitAll after the assistant message is sealed.
    let toolScheduler: ToolScheduler | null = null;
    const discardScheduler = async (waitForInFlight = false): Promise<void> => {
      const prev = toolScheduler;
      toolScheduler = null;
      if (!prev) return;
      prev.discard();
      if (waitForInFlight && prev.pending > 0) {
        await prev.awaitAll().catch(() => undefined);
      }
    };

    for (let attempt = 0; ; attempt++) {
      messageId = `msg_${randomUUID()}`;
      assistantText = [];
      assistantReasoning = [];
      sealedReasoning = [];
      toolCalls = [];
      sawError = null;
      finishReason = "stop";
      steeredMidStream = false;
      const baseParallelSafe = parallelSafeFromTools((name) => deps.tools.get(name));
      const settledIds = new Set<string>();
      const attemptScheduler: ToolScheduler = new ToolScheduler({
        isParallelSafe: baseParallelSafe,
        // Incomplete JSON args must wait for the sealed finish reason so
        // awaitAll can emit TRUNCATED_CALL vs MALFORMED_CALL — never execute.
        mayEarlyStart: (tc) => !hasUnparsedInput(tc),
        isNonExecutable: (tc) => hasUnparsedInput(tc),
        maxConcurrency: deps.config.maxToolConcurrency,
        run: (tc) => runOneTool(tc, deps, emit, agentMode, doomLoop, attemptScheduler.signal),
        onSettled: (tc) => {
          settledIds.add(tc.id);
          // Notify UI of remaining in-flight tools while keeping batch-level
          // redaction and result budget intact until awaitAll completes.
          const remaining = toolCalls
            .filter((c) => !settledIds.has(c.id))
            .map((c) => c.name);
          if (remaining.length > 0) {
            void emitAux({
              type: "activity",
              phase: "tools",
              since: Date.now(),
              tools: remaining,
            });
          }
        },
      });
      toolScheduler = attemptScheduler;
      const streamed = await streamTurn(messageId);
      sawError = streamed.error;
      retryAfterMs = streamed.retryAfterMs;
      steeredMidStream = streamed.steeredMidStream;
      if (deps.signal?.aborted) {
        // User stop: same rule as retryGate. Nothing further starts; running
        // calls get the abort, pending ones a not-started stub, settled ones
        // keep their REAL result. The batch is written after the assistant
        // message (abort branch below) instead of being thrown away.
        abortedAtSeal = attemptScheduler.snapshot();
        attemptScheduler.discard(USER_INTERRUPTED_CALL);
        break;
      }
      if (!sawError) {
        consecutiveSeals = 0;
        break;
      }
      const failureKind = classifyProviderFailure(sawError);
      // retryGate (single gate for the payload / overflow / transient paths):
      // a failed attempt may only be regenerated transparently while none of
      // its tools has started. Once one has — above all an exclusive
      // write/execute that early-started during the stream — regenerating
      // would erase the evidence of its side effect and invite the model to
      // run it again. Seal instead: unstarted calls get a not-started stub,
      // started ones are awaited by the drain below and their REAL results are
      // written, then the loop continues from the sealed message.
      const gate = retryGate(attemptScheduler);
      if (gate.kind === "seal") {
        attemptScheduler.stubMatching(() => true, {
          content: STREAM_INTERRUPTED_CALL,
          isError: true,
        });
        consecutiveSeals += 1;
        let retryable =
          failureKind !== "fatal" && attempt < turnRetries && consecutiveSeals <= turnRetries;
        // A size rejection can't just be re-sent after a seal: the sealed
        // results only make the next request bigger. Carry the next
        // body/budget shrink step so the follow-up request is built smaller;
        // with the ladder exhausted, re-sending at the rejected size would
        // just fail again, so stop instead.
        if (retryable && (failureKind === "payload_too_large" || failureKind === "context_overflow")) {
          const kind = failureKind === "payload_too_large" ? ("payload" as const) : ("overflow" as const);
          const steps = shrinkStepsFor(kind);
          if (sealShrinkCount < steps.length) {
            sealShrinkStep = { kind, step: steps[sealShrinkCount]! };
            sealShrinkCount += 1;
          } else {
            retryable = false;
          }
        }
        if (!retryable) sealedFatalError = sawError;
        // A transient failure (dropped stream, 429, overloaded) backs off before
        // the follow-up request, on the regenerate path's schedule. The clock
        // starts now, so draining the started tools overlaps the wait.
        const delayMs =
          retryable && failureKind === "transient"
            ? Math.min(8000, 1500 * 2 ** (consecutiveSeals - 1))
            : 0;
        if (delayMs > 0) sealBackoffUntil = Date.now() + delayMs;
        await emitAux({
          type: "retry",
          attempt: attempt + 1,
          maxAttempts: turnRetries,
          delayMs,
          reason:
            `${sawError} — ${gate.exclusiveStarted ? "a write/execute tool" : "a tool"} had already ` +
            `started, so its result is kept${retryable ? " and the turn continues" : ""}`,
        });
        sawError = null;
        break;
      }
      // Helper: drop THIS attempt's discarded partial output (only reached when
      // retryGate allowed regeneration, i.e. no tool of the attempt started).
      const dropDiscardedPartial = (): void => {
        for (let i = produced.length - 1; i >= 0; i--) {
          const e = produced[i]!;
          if ((e.type === "message_delta" && e.messageId === messageId) ||
              (e.type === "tool_call" && streamed.callIds.has(e.id))) {
            produced.splice(i, 1);
          }
        }
      };

      // Payload-too-large (byte/size rejection): shrink the REQUEST BODY, not
      // the transcript's token count. Fold every tool result, drop inline
      // images, and tighten the send budget hard — compaction would not help a
      // size rejection. Kept on its own bounded ladder so it cannot loop.
      const payloadSteps = shrinkStepsFor("payload");
      if (
        failureKind === "payload_too_large" &&
        payloadAttempt < payloadSteps.length
      ) {
        const step = payloadSteps[payloadAttempt]!;
        payloadAttempt += 1;
        try {
          await discardScheduler(true);
          dropDiscardedPartial();
          providerMessages = buildProviderMessages(
            input.history,
            produced,
            input.userText,
            userImages,
            {
              contextBudget,
              hardBudget: Math.max(3_000, Math.floor(sendHardBudget * step)),
              // Fold ALL tool results (keep none unfolded) so the largest
              // bodies are replaced by artifact pointers, and drop inline images
              // from the send view — both are the usual cause of a size
              // rejection and neither is fixed by token compaction.
              maxUnfoldedToolResults: 0,
              dropImages: true,
              stableSizeFold: false,
              ...(foldStubMemo ? { stubMemo: foldStubMemo } : {}),
            },
          );
          await emitAux({
            type: "retry",
            attempt: attempt + 1,
            maxAttempts: turnRetries,
            delayMs: 0,
            reason: `request too large — shrinking the request body to ${Math.round(step * 100)}% and retrying`,
          });
          continue;
        } catch {
          /* body shrink failed — fall through to normal error handling */
        }
      }

 // Context-overflow is recoverable by shrinking, not by regenerating.
 // On the first overflow force a compaction; on each subsequent overflow
 // shrink the send budget by the next proportional step.
 // `shrinkStepsFor("overflow")` bounds how far we go so a model that overflows
 // no matter what can't loop forever.
      const overflowSteps = shrinkStepsFor("overflow");
      if (
        failureKind === "context_overflow" &&
        deps.config.autoCompact !== false &&
        overflowAttempt < overflowSteps.length
      ) {
        const step = overflowSteps[overflowAttempt]!;
        overflowAttempt += 1;
        try {
          // First overflow: compact the history once. Later overflows just
          // shrink the budget (the history is already summarised).
          if (!overflowCompacted && deps.compactNow) {
            overflowCompacted = true;
            const next = await deps.compactNow();
            if (next) input = { ...input, history: next };
          }
          // Abort any early-started tools, drop discarded partial output, then rebuild smaller.
          await discardScheduler(true);
          dropDiscardedPartial();
          providerMessages = buildProviderMessages(input.history, produced, input.userText, userImages, {
            contextBudget,
            hardBudget: Math.max(3_000, Math.floor(sendHardBudget * step)),
            maxUnfoldedToolResults,
            stableSizeFold,
            ...(foldStubMemo ? { stubMemo: foldStubMemo } : {}),
          });
          await emitAux({
            type: "retry",
            attempt: attempt + 1,
            maxAttempts: turnRetries,
            delayMs: 0,
            reason: `context overflow — shrinking to ${Math.round(step * 100)}% and retrying`,
          });
          continue;
        } catch {
          /* compaction failed — fall through to normal error handling */
        }
      }
 // A transient failure (dropped connection, overloaded gateway).
      if (attempt >= turnRetries || failureKind !== "transient") {
        await discardScheduler(true);
        break;
      }
      const exponentialMs = Math.min(8_000, 1_500 * 2 ** attempt);
      const jitteredMs = exponentialMs * (0.9 + Math.random() * 0.2);
      const delayMs = Math.min(60_000, Math.max(jitteredMs, retryAfterMs ?? 0));

      // Continuation path: the stream dropped after visible text was produced
      // with no tool_call started. Keep the partial text and ask the model to
      // continue where it stopped (reuses the output-token-limit machinery).
      // Guards: no tool_call streamed (ambiguous → regenerate instead), text
      // actually produced, bounded by MAX_INTERRUPT_RESUMES.
      const partialText = assistantText.join("");
      if (
        streamed.callIds.size === 0 &&
        partialText.trim() !== "" &&
        interruptResumes < MAX_INTERRUPT_RESUMES
      ) {
        interruptResumes++;
        await emitAux({
          type: "retry",
          attempt: attempt + 1,
          maxAttempts: turnRetries,
          delayMs,
          reason: `${sawError} — continuing from the interrupted point`,
        });
        if (!(await sleepUnlessAborted(delayMs, deps.signal))) break;
        // Keep the partial output: it stays in `produced` and the persisted
        // assistant message carries it into the next request. Clearing
        // sawError makes the post-loop flow re-enter the turn loop with
        // INTERRUPT_RESUME, like a truncation resume.
        sawError = null;
        pendingProviderResume = INTERRUPT_RESUME;
        interruptedForResume = true;
        break;
      }

      // Regeneration path (no salvageable text, a tool_call was mid-stream, or
      // the interrupt budget is spent): abort and settle any early-started
      // tools from this attempt before discarding partial output and retrying.
      await discardScheduler(true);
      await emitAux({
        type: "retry",
        attempt: attempt + 1,
        maxAttempts: turnRetries,
        delayMs,
        reason: sawError,
        discardMessageId: messageId,
        // retryGate guarantees none of these started (see RetryGateDecision).
        ...(gate.discardToolCallIds.length > 0
          ? { discardToolCallIds: gate.discardToolCallIds }
          : {}),
      });
      // Drop the discarded attempt's streamed events so the transcript
      // only keeps the turn that succeeded.
      dropDiscardedPartial();
      if (!(await sleepUnlessAborted(delayMs, deps.signal))) break;
    }

    async function streamTurn(id: string): Promise<{
      error: string | null;
      retryAfterMs?: number;
      callIds: Set<string>;
      steeredMidStream: boolean;
    }> {
      const callIds = new Set<string>();
      let error: string | null = null;
      let retryAfterMs: number | undefined;
      let steeredMidStream = false;
      // Snapshot the steer signal for THIS request. The host may rotate the
      // underlying controller after a steer is consumed, so each request reads
      // the current one.
      const steerSignal = deps.getSteerSignal?.();
 // Live degeneration guard: abort the stream when accumulating text goes
 // periodic (a weak model looping one clause), re-checked every few KB to stay
 // cheap. Thresholds configurable via `degeneration.*`; can be disabled.
      const degenCfg = deps.config.degeneration;
      const degenEnabled = degenCfg?.enabled !== false;
      let repetitionCheckedAt = 0;
      const REPETITION_CHECK_EVERY = degenCfg?.checkEveryChars ?? 2_000;
      // Bias toward not interrupting: require near-total periodicity before
      // stopping, since true degeneration is almost perfectly periodic while
      // legitimate repetitive output (tables, code) is only approximately so.
      // This floor applies only without an explicit `degeneration.threshold`.
      const LIVE_DEGEN_THRESHOLD = 0.98;
 // Per-request timing (persisted as a `request` event for diagnostics).
      const startedAt = Date.now();
      let ttftMs: number | undefined;
      const markFirstToken = (): void => {
        if (ttftMs === undefined) ttftMs = Date.now() - startedAt;
      };
 // Telemetry: one child span per provider stream (no-op when disabled).
      const tracer = getTracer();
      const llmSpan = tracer.enabled
        ? tracer.startSpan("codepilot.llm_call", {
            parentSpanId: deps.parentSpan?.spanId,
            attributes: {
              "codepilot.model": deps.config.model ?? deps.provider.defaultModel,
              "codepilot.message_count": providerMessages.length,
              "codepilot.tool_count": providerTools.length,
            },
            kind: 3, // client
          })
        : undefined;
      const llmUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
      const onRetry = (info: { attempt: number; maxAttempts?: number; delayMs: number; reason: string }): void => {
        void emitAux({
          type: "retry",
          attempt: info.attempt,
          maxAttempts: info.maxAttempts ?? deps.provider.maxRetries ?? DEFAULT_FETCH_MAX_RETRIES,
          delayMs: info.delayMs,
          reason: info.reason,
        });
      };

      await emitAux({ type: "activity", phase: "model", since: startedAt });
      // Plugin context transform (source-safe): a plugin may prune / window /
      // inject-memory into what the model sees for THIS request only. Runs on a
      // copy, after the consistency check (which validates CodePilot's own
      // view), validated + fail-soft so a bad transform never sends a malformed
      // request. The persisted transcript is untouched.
      sendMessages = applyContextTransform(
        providerMessages,
        deps.contextTransform,
        (reason) =>
          void emitAux({
            type: "error",
            message: `context transform ignored — ${reason}`,
            recoverable: true,
          }),
      );
      let degenerated = false;
      try {
        for await (const ev of streamOnce(deps.provider, deps, sendMessages, providerTools, id, {
          liveContext,
          onRetry,
          onRateLimit: deps.onRateLimit,
          toolChoice: lockToolsThisTurn ? "none" : undefined,
          steerSignal,
          trailingUser: wrapUpTrailingUser,
        })) {
          if (deps.signal?.aborted) break;
          if (steerSignal?.aborted) { steeredMidStream = true; break; }
          switch (ev.kind) {
            case "text_delta": {
              markFirstToken();
              assistantText.push(ev.text);
              await emit({
                type: "message_delta",
                messageId: id,
                delta: { type: "text", text: ev.text },
              });
              // Abort a runaway phrase-repetition loop before it exhausts the
              // output budget. Checked only every few KB of new text, and only
              // when the guard is enabled.
              const soFarLen = assistantText.reduce((n, s) => n + s.length, 0);
              if (degenEnabled && soFarLen - repetitionCheckedAt >= REPETITION_CHECK_EVERY) {
                repetitionCheckedAt = soFarLen;
                const rep = detectOutputIssue(assistantText.join(""), "phrase", {
                  windowChars: degenCfg?.windowChars,
                  maxPeriod: degenCfg?.maxPeriod,
                  minRepeats: degenCfg?.minRepeats,
                  threshold: degenCfg?.threshold ?? LIVE_DEGEN_THRESHOLD,
                });
                if (rep && rep.mode === "phrase") {
                  // Say "stopped", not "aborted": this is a deliberate
                  // non-transient stop, and the transient-error classifier keys
                  // off words like "aborted" to decide whether to retry.
                  error =
                    `output degenerated into a repeating loop ` +
                    `(${JSON.stringify(rep.unit.slice(0, 40))}×${rep.repeats}) — stopped`;
                  degenerated = true;
                  // Telemetry for tuning thresholds / spotting false positives.
                  await emitAux({
                    type: "degeneration",
                    action: "stopped",
                    unit: rep.unit.slice(0, 40),
                    repeats: rep.repeats,
                    soFarLen,
                  });
                }
              }
              break;
            }
            case "thinking_delta":
              markFirstToken();
              // Reasoning streams live for the UI and is also accumulated so
              // the final assistant `message` can persist a `reasoning` block
              // (transcript / export). It is NOT folded into assistantText —
              // the visible answer / tool calls are what the loop acts on.
              assistantReasoning.push(ev.text);
              await emit({
                type: "message_delta",
                messageId: id,
                delta: { type: "reasoning", text: ev.text },
              });
              break;
            case "thinking_block":
              // The provider sealed the thinking block streamed so far. Keep
              // it as its own reasoning block (with signature) instead of
              // merging it into the unsigned tail.
              if (assistantReasoning.length > 0 || ev.signature) {
                sealedReasoning.push({
                  text: assistantReasoning.join(""),
                  ...(ev.signature ? { signature: ev.signature } : {}),
                  ...(ev.id ? { id: ev.id } : {}),
                });
                assistantReasoning = [];
              }
              break;
            case "tool_input_delta":
              markFirstToken();
              await emit({
                type: "message_delta",
                messageId: id,
                delta: {
                  type: "tool_input_json",
                  toolCallId: ev.toolCallId,
                  partialJson: ev.partialJson,
                },
              });
              break;
            case "tool_call": {
              toolCalls.push(ev.toolCall);
              callIds.add(ev.toolCall.id);
              // Transcript/UI: bash_output/kill/stdin only carry job_id — attach
              // the real command so the card is not opaque JSON. Execution still
              // uses `ev.toolCall.input` (job_id only) from `toolCalls`.
              let displayInput = ev.toolCall.input;
              if (JOB_DISPLAY_TOOLS.has(ev.toolCall.name)) {
                displayInput = await attachJobCommandForDisplay(
                  deps.cwd,
                  ev.toolCall.input,
                ).catch(() => ev.toolCall.input);
              }
              // Emit before admit so the host can register pendingWritePaths /
              // turn pre-images before ToolScheduler early-starts an exclusive
              // write. admit-then-emit races: yolo write_file can reach
              // tool_started with an empty pending map → no undo boundary.
              await emit({
                type: "tool_call",
                id: ev.toolCall.id,
                name: ev.toolCall.name,
                input: displayInput,
              });
              // Overlap execution with the rest of the stream (parallel-safe
              // immediately; first exclusive may early-start too).
              toolScheduler?.admit(ev.toolCall);
              break;
            }
            case "usage": {
              // Providers often emit the same usage snapshot twice (chunk + final).
              // Treat each stream event as an absolute snapshot for THIS request,
              // credit only the increase, and pass that delta to onUsage (session
              // sums deltas — never pass the run-cumulative total).
              const snap = {
                input: ev.usage.input ?? 0,
                output: ev.usage.output ?? 0,
                cacheRead: ev.usage.cacheRead ?? 0,
                cacheWrite: ev.usage.cacheWrite ?? 0,
              };
              const dIn = Math.max(0, snap.input - (llmUsage.input || 0));
              const dOut = Math.max(0, snap.output - (llmUsage.output || 0));
              const dCr = Math.max(0, snap.cacheRead - (llmUsage.cacheRead || 0));
              const dCw = Math.max(0, snap.cacheWrite - (llmUsage.cacheWrite || 0));
              if (dIn === 0 && dOut === 0 && dCr === 0 && dCw === 0) break;
              llmUsage.input = snap.input;
              llmUsage.output = snap.output;
              llmUsage.cacheRead = snap.cacheRead;
              llmUsage.cacheWrite = snap.cacheWrite;
              totalUsage = {
                input: (totalUsage.input || 0) + dIn,
                output: (totalUsage.output || 0) + dOut,
                cacheRead: (totalUsage.cacheRead || 0) + dCr,
                cacheWrite: (totalUsage.cacheWrite || 0) + dCw,
              };
              // Prefer the latest request's input size.
              // Do not add cacheRead — providers already include cached tokens
              // in `input` (or report them separately without double-billing).
              if (snap.input > 0) lastInputTokens = snap.input;
              if (deps.onUsage) {
                deps.onUsage({
                  input: dIn,
                  output: dOut,
                  cacheRead: dCr,
                  cacheWrite: dCw,
                });
              }
              await emit({ type: "usage", usage: snap });
              break;
            }
            case "error":
              error = ev.message;
              retryAfterMs = ev.retryAfterMs;
              // No further early starts once the stream has failed; calls
              // already running finish and are handled by retryGate.
              toolScheduler?.freeze();
              break;
            case "provider_failover":
              // The fallback chain switched to a backup before any content was
              // produced. Surface it to the host (observational, non-persisted)
              // so a UI can show which provider served the turn and why.
              await emitAux({
                type: "provider_failover",
                from: ev.from,
                to: ev.to,
                reason: ev.reason,
                failureKind: ev.failureKind,
              });
              break;
            case "done":
              finishReason = ev.finishReason;
              break;
          }
          // Steers wait for this stream + tool batch to finish (no mid-stream
          // cut). See session-steer.ts — corrections land at the next turn top.
          // A detected repetition loop ends the stream immediately; the error
          // is surfaced below like any other turn failure.
          if (degenerated) break;
        }
      } catch (err) {
        // User cancel / send-now / mid-stream steer aborts the fetch/SSE —
        // none of these is a turn failure. A steer abort additionally keeps the
        // partial text (handled by the steeredMidStream path below).
        if (deps.signal?.aborted || steerSignal?.aborted || isAbortError(err)) {
          error = null;
          if (steerSignal?.aborted) steeredMidStream = true;
        } else {
          error = (err as Error).message;
          if (llmSpan) tracer.recordError(llmSpan, err as Error);
        }
      }

      // The provider may also have returned cleanly in response to the steer
      // abort (a well-behaved stream stops yielding instead of throwing). Catch
      // that here so the partial text is still salvaged and re-sampled.
      if (!steeredMidStream && steerSignal?.aborted && !deps.signal?.aborted) {
        steeredMidStream = true;
        error = null;
      }
      // Thrown stream errors and the degeneration stop: freeze too.
      if (error) toolScheduler?.freeze();

      if (llmSpan) {
        if (error) tracer.recordError(llmSpan, new Error(error));
 // Record usage info gathered from the stream's usage events.
        llmSpan.attributes["codepilot.usage.input"] = llmUsage.input;
        llmSpan.attributes["codepilot.usage.output"] = llmUsage.output;
        llmSpan.attributes["codepilot.usage.cache_read"] = llmUsage.cacheRead;
        llmSpan.attributes["codepilot.usage.cache_write"] = llmUsage.cacheWrite;
        tracer.end(llmSpan);
      }

 // Persist per-request timing so slow turns are diagnosable from the
 // session log (start / end / duration / time-to-first-token / tokens).
      const finishedAt = Date.now();
      await emit({
        type: "request",
        startedAt,
        finishedAt,
        durationMs: finishedAt - startedAt,
        ...(ttftMs !== undefined ? { ttftMs } : {}),
        model: deps.config.model ?? deps.provider.defaultModel,
        inputTokens: llmUsage.input || undefined,
        outputTokens: llmUsage.output || undefined,
        ok: !error && !deps.signal?.aborted,
      });
      return { error, retryAfterMs, callIds, steeredMidStream };
    }

    const assistantContent: ContentBlock[] = [];
    for (const r of sealedReasoning) {
      assistantContent.push({
        type: "reasoning",
        text: r.text,
        ...(r.signature ? { signature: r.signature } : {}),
        ...(r.id ? { id: r.id } : {}),
      });
    }
    if (assistantReasoning.length > 0) {
      assistantContent.push({ type: "reasoning", text: assistantReasoning.join("") });
    }
    if (assistantText.length > 0) {
      assistantContent.push({ type: "text", text: assistantText.join("") });
    }
    // Bound oversized tool_use args at seal time (execution keeps the full
    // input). Inline — not a send-path rewrite — so the wire prefix is frozen
    // once sealed.
    const inputSpills: Array<{
      toolCallId: string;
      name: string;
      artifactRef: string;
      bytes: number;
    }> = [];
    for (const tc of toolCalls) {
      const originalChars = measureToolInputChars(tc.input);
      let viewInput: unknown = tc.input;
      if (originalChars > TOOL_INPUT_SPILL_CHARS) {
        let artifactRef: string | undefined;
        try {
          const body =
            typeof tc.input === "string"
              ? tc.input
              : JSON.stringify(tc.input ?? null);
          artifactRef = await deps.artifacts.write(
            body,
            `tool_call_input:${tc.name}`,
          );
        } catch {
          /* artifact write is best-effort; still truncate the sealed view */
        }
        viewInput = truncateToolCallInput(tc.input, {
          ...(artifactRef ? { artifactRef } : {}),
        });
        // Hard floor: unexpected shapes must still shrink before persist.
        if (measureToolInputChars(viewInput) > TOOL_INPUT_SPILL_CHARS) {
          const preview = (() => {
            try {
              return JSON.stringify(tc.input ?? null).slice(0, 700);
            } catch {
              return String(tc.input).slice(0, 700);
            }
          })();
          viewInput = {
            _truncated: true,
            tool: tc.name,
            originalChars,
            preview,
            ...(artifactRef ? { artifactRef } : {}),
          };
        }
        if (artifactRef) {
          inputSpills.push({
            toolCallId: tc.id,
            name: tc.name,
            artifactRef,
            bytes: originalChars,
          });
        }
      }
      assistantContent.push({
        type: "tool_use",
        id: tc.id,
        name: tc.name,
        input: viewInput,
      });
    }
    const assistantMessage: Event = {
      type: "message",
      id: messageId,
      role: "assistant",
      content: assistantContent,
      model: deps.config.model,
    };
    await emit(assistantMessage);
    for (const spill of inputSpills) {
      await emit({
        type: "content_replacement",
        ownerId: spill.toolCallId,
        target: "tool_call_input",
        artifactRef: spill.artifactRef,
        bytes: spill.bytes,
        tool: spill.name,
      });
    }

    if (sawError && !deps.signal?.aborted && !isAbortMessage(sawError)) {
      // Only reachable through retryGate's regenerate branch, so none of these
      // calls started: close each persisted tool_use with a not-started stub so
      // the transcript and the UI rows stay paired.
      for (const tc of toolCalls) {
        await emit({
          type: "tool_result",
          toolCallId: tc.id,
          name: tc.name,
          content: STREAM_INTERRUPTED_CALL,
          isError: true,
        });
      }
      await emit({ type: "error", message: sawError, recoverable: true });
 // The stream failed mid-turn: any tool calls we did receive may have
 // been parsed from truncated input. Do NOT execute them — end the run
 // and let the caller (or the next user message) retry cleanly.
      if (toolCalls.length > 0) {
        await emit({ type: "status", status: "idle" });
        return {
          events: produced,
          hadToolCalls: sawToolCalls,
          finalText: assistantText.join(""),
          reachedTurnBudget,
        };
      }
    }
    if (deps.signal?.aborted || (sawError && isAbortMessage(sawError))) {
      // User stop: write a result for every admitted call so the persisted
      // tool_use blocks stay paired and no started call loses its evidence —
      // the real result if it finished, outcome UNKNOWN if it was still running
      // (it got the abort), a not-started stub otherwise.
      const stopped = toolScheduler;
      toolScheduler = null;
      if (stopped && stopped.length > 0) {
        const atStop = abortedAtSeal ?? stopped.snapshot();
        if (!abortedAtSeal) stopped.discard(USER_INTERRUPTED_CALL);
        const calls = stopped.getToolCalls();
        const drained = await settleWithin(stopped.awaitAll(), STOP_TOOL_DRAIN_MS)
          .catch((): ToolExecResult[] | null => null);
        const sealed = calls.map((tc, i) => {
          const d = drained?.[i];
          // A total drain failure must not relabel every call "not started":
          // fall back per slot, so a call that had started is reported as
          // outcome-unknown instead of losing the evidence it ran.
          const r =
            d !== undefined
              ? sealUserInterruptedResult(d, atStop[i])
              : atStop[i]?.ran
                ? { content: USER_INTERRUPTED_WHILE_RUNNING, isError: true }
                : { content: USER_INTERRUPTED_CALL, isError: true };
          return { tc, r };
        });
        const items = sealed.map(({ tc, r }) => ({
          content: redactSecrets(r.content, deps.redactPatterns),
          artifactRef: r.artifactRef,
          name: tc.name,
        }));
        const budgeted = await enforceToolResultBudget(items, (text, hint) =>
          deps.artifacts.write(text, hint),
        ).catch(() => items);
        for (let i = 0; i < sealed.length; i++) {
          const { tc, r } = sealed[i]!;
          const b = budgeted[i] ?? items[i]!;
          await emit({
            type: "tool_result",
            toolCallId: tc.id,
            name: tc.name,
            content: b.content,
            isError: r.isError,
            artifactRef: b.artifactRef,
            images: r.images,
          });
        }
      }
      await emit({ type: "status", status: "idle" });
      return {
        events: produced,
        hadToolCalls: sawToolCalls,
        finalText: assistantText.join(""),
        reachedTurnBudget,
      };
    }

 // Fire the token-estimate hook so the session layer can decide
 // whether to compact or write a checkpoint. We do this in addition
 // to the per-prompt postlude so very long single-prompt runs (many
 // tool calls within one user message) can still react.
    emitTokenEstimateIfNeeded(deps, input, produced, turn);

    // A mid-stream interrupt was salvaged for continuation: the partial text is
    // now persisted (assistant message above) and `pendingProviderResume` is
    // set to INTERRUPT_RESUME. Carry the partial into `resumedText` (so it
    // prefixes the final answer) and re-enter the outer turn loop to continue —
    // same shape as a truncation resume, but triggered by a dropped connection.
    if (interruptedForResume) {
      interruptedForResume = false;
      resumedText += assistantText.join("");
      continue;
    }

    // Mid-stream steer: the partial text is persisted as its own assistant
    // message; re-enter the turn loop so the turn loop's drain step turns the
    // queued steer into a user message and the model samples a fresh response.
    // The partial is NOT folded into resumedText.
    // Tool calls streamed before the cut follow retryGate's seal rule: nothing
    // gates early starts on a pending steer, so a call may already have run.
    // Unstarted calls get a steer stub and never run; started ones finish and
    // the drain below writes their REAL result. The steer lands next turn.
    if (steeredMidStream) {
      if (toolCalls.length === 0 || !toolScheduler) {
        await discardScheduler(true);
        continue;
      }
      toolScheduler.stubMatching(() => true, {
        content: STEERED_BEFORE_START_CALL,
        isError: true,
      });
    }

    const truncated = !sawError && (finishReason === "length" || finishReason === "max_tokens");
    truncatedInARow = truncated ? truncatedInARow + 1 : 0;
    if (truncated && toolCalls.length === 0 && truncatedInARow <= MAX_TRUNCATION_RESUMES) {
      resumedText += assistantText.join("");
      pendingProviderResume = TRUNCATION_RESUME;
      continue;
    }

    if (toolCalls.length === 0) {
      const finalText = resumedText + assistantText.join("");
      const trimmed = finalText.trim();
      const allEvents = [...input.history, ...produced];

      // Empty successful stop: clean finish (stop, no error, no tool calls) but
      // no visible text — either a missing closing summary after tools or a
      // zero-content completion. Retry (bounded) asking the model to respond
      // rather than yield a silent blank reply.
      if (
        !sawError &&
        trimmed === "" &&
        emptyStopResumes < MAX_EMPTY_STOP_RESUMES
      ) {
        emptyStopResumes++;
        pendingProviderResume = EMPTY_STOP_RESUME;
        continue;
      }

      // The model wrote a tool call as text markup instead of making a real
      // one (nothing executed). Nudge it back to the structured channel,
      // bounded so a model that cannot emit structured calls can't loop.
      if (
        !sawError &&
        pseudoToolResumes < MAX_PSEUDO_TOOL_RESUMES &&
        looksLikePseudoToolCall(trimmed)
      ) {
        pseudoToolResumes++;
        pendingProviderResume = PSEUDO_TOOL_CALL_RESUME;
        continue;
      }

      // Unfinished plan + text-only (not asking the user, tools still allowed):
      // soft-continue — do not end the turn while steps remain.
      // Skip when tools are locked (budget handoff): model cannot resume work.
      if (
        sawToolCalls &&
        !sawError &&
        !lockToolsThisTurn &&
        planSoftResumes < MAX_PLAN_SOFT_RESUMES &&
        hasUnfinishedPlan(allEvents) &&
        !isWaitingForUser(trimmed)
      ) {
        planSoftResumes++;
        pendingProviderResume = PLAN_SOFT_RESUME;
        continue;
      }

      // A user correction arrived while this text-only turn was finishing —
      // keep the run alive so the turn-top drain injects it and the model
      // re-samples (same outcome as a post-tools steer, without cutting mid-stream).
      if (!sawError && deps.peekSteering?.() === true) {
        continue;
      }

      // Normal conversational end. Deliberately do NOT auto-complete unfinished
      // plan steps (peers leave incomplete work visible; the model or user
      // advances them).
      // Offer this turn's exact request as a prompt-cache warm candidate. The
      // session decides (cost-gated) whether to keep the cached prefix alive
      // during the idle gap by replaying it with a 1-token output cap. We
      // capture the SAME messages/tools/system just streamed — a faithful,
      // drift-free replay — and never fire it ourselves.
      if (deps.onWarmableRequest && !sawError && lastInputTokens > 0) {
        const warmMessages = sendMessages;
        const warmTools = providerTools;
        const warmContext = liveContext;
        const warmWrapUp = wrapUpTrailingUser;
        const warmToolChoice = lockToolsThisTurn ? ("none" as const) : undefined;
        deps.onWarmableRequest({
          prefixTokens: lastInputTokens,
          replay: async (signal: AbortSignal): Promise<void> => {
            const warmDeps: AgentDeps = {
              ...deps,
              signal,
              config: { ...deps.config, maxTokens: 1 },
            };
            // Drain the stream; a 1-token reply is enough to refresh the cache.
            for await (const _ of streamOnce(
              deps.provider,
              warmDeps,
              warmMessages,
              warmTools,
              `warm_${randomUUID()}`,
              {
                liveContext: warmContext,
                trailingUser: warmWrapUp,
                toolChoice: warmToolChoice,
              },
            )) {
              if (signal.aborted) break;
            }
          },
        });
      }
      await emit({ type: "status", status: "idle" });
      return {
        events: produced,
        hadToolCalls: sawToolCalls,
        finalText,
        reachedTurnBudget,
      };
    }
    resumedText = "";
    sawToolCalls = true;

    // Drain the stream-overlapping scheduler. Early-started reads (and a first
    // exclusive when args were complete) are awaited; remaining exclusives and
    // incomplete-arg calls run now under the barrier / truncation stubs.
    await deps.onClaimProgress?.({ phase: "tools" });
    await emitAux({ type: "activity", phase: "tools", since: Date.now(), tools: toolCalls.map((tc) => tc.name) });
    const stubForUnparsed = (tc: ToolUseBlock): ToolExecResult => ({
      content: truncated ? TRUNCATED_CALL : MALFORMED_CALL,
      isError: true,
    });
    const scheduler =
      toolScheduler ??
      new ToolScheduler({
        isParallelSafe: parallelSafeFromTools((name) => deps.tools.get(name)),
        mayEarlyStart: (tc) => !hasUnparsedInput(tc),
        isNonExecutable: (tc) => hasUnparsedInput(tc),
        maxConcurrency: deps.config.maxToolConcurrency,
        run: (tc) => runOneTool(tc, deps, emit, agentMode, doomLoop),
      });
    const runCall = (tc: ToolUseBlock): Promise<ToolExecResult> =>
      hasUnparsedInput(tc)
        ? Promise.resolve(stubForUnparsed(tc))
        : runOneTool(tc, deps, emit, agentMode, doomLoop, scheduler.signal);
    // Per-call lifecycle at the moment the batch is sealed (before discard()).
    const atSeal = scheduler.snapshot();
    if (truncated) {
      // Output hit the token ceiling: nothing further starts. Pending calls get
      // TRUNCATED_CALL; running ones are aborted and reported as outcome
      // UNKNOWN; settled ones keep their REAL result (sealTruncatedResult) —
      // early-started calls may already have had side effects.
      scheduler.discard(TRUNCATED_CALL);
    } else {
      // Never execute calls whose JSON arguments failed to parse (they never
      // early-start, so they are still pending here).
      scheduler.stubMatching(hasUnparsedInput, {
        content: MALFORMED_CALL,
        isError: true,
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
      await emit({
        type: "tool_result",
        toolCallId: p.tc.id,
        name: p.tc.name,
        content: b.content,
        isError: p.r.isError,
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
                if (sig !== planProgressSig) {
                  planProgressSig = sig;
                  turnsSincePlanProgress = 0;
 // The plan moved — clear any pending stall notice so the
 // next turn's context doesn't keep nagging.
                  planStalled = false;
 // A plan advance is durable progress for the no-progress ladder.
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
    if (toolCalls.length > 0 && planProgressSig === planSigBefore && planProgressSig !== "") {
      turnsSincePlanProgress++;
    }
 // Reworded-spin guard shared by both ladders: reading a fresh file while
 // restating the previous turn's plan near-verbatim ("next I'll check X") is
 // not real progress, so a high-similarity intent cancels the exploration
 // reset. Computed once per turn.
    const turnIntent = assistantText.join("").trim();
    const rewordedSpin =
      turnIntent !== "" &&
      priorIntentText !== "" &&
      questionSimilarity(turnIntent, priorIntentText) >= QUESTION_SIMILARITY_THRESHOLD;
 // Genuine exploration progress = new read-only evidence that is not reworded
 // spinning. Holds off the write-ladder soft/strong nudges while a debug
 // session keeps turning up facts. Exploration soft/strong still escalate
 // (synthesis urge); lock tiers stay opt-in.
    const exploringForward = madeExplorationProgress && !rewordedSpin;
 // Progress-gated stall accounting: a turn that made durable progress (or is
 // exploring forward) resets the streak; a turn that ran tools without either
 // extends it. A turn with no tool calls at all is not counted (the model is
 // answering).
    if (madeDurableProgress || exploringForward) {
      turnsSinceNoProgress = 0;
    } else if (toolCalls.length > 0) {
      turnsSinceNoProgress++;
    }
 // Exploration-stall accounting: only a durable write fully resets this wider
 // track. Exploring forward does NOT reset it — it only avoids the write
 // ladder nudges — so a long read-only session still gets synthesis nudges
 // (and an opt-in lock if configured).
    if (madeDurableProgress) {
      turnsSinceNoExploration = 0;
    } else if (toolCalls.length > 0) {
      turnsSinceNoExploration++;
    }
    if (turnIntent !== "") priorIntentText = turnIntent;
 // Consecutive-failure accounting. A turn that ran tools and had at least one
 // succeed resets the streak; a turn whose every executed (non-aborted) call
 // errored extends it. A turn that ran no tools is neutral (the model is
 // thinking/answering, not failing). This is independent of the progress
 // ladders: those ask "did state change / did we learn something"; this asks
 // "are the attempts even landing".
    if (turnToolSuccesses > 0) {
      consecutiveFailureTurns = 0;
    } else if (turnToolFailures > 0) {
      consecutiveFailureTurns++;
    }
    // "Deny & stop" ends the prompt cleanly after this turn's results are
    // recorded — like a user Stop, but the session is not cleared.
    if (abortedByPermission) break;
    // A non-retryable provider error sealed by retryGate: the started tools'
    // results are now recorded; surface the error and stop.
    if (sealedFatalError) {
      await emit({ type: "error", message: sealedFatalError, recoverable: true });
      break;
    }
  }

  // Turn-cap stops: main-session runs surface a recoverable error so the UI
  // isn't a silent idle. Sub-agents do NOT — they already got wind-down + a
  // synthesis bonus turn; assessSubagentOutcome uses whatever conclusion text
  // was produced. Emitting an error here made parents treat soft landings as
  // failures ("Reached the sub-agent step budget").
  if (hitMaxTurns && deps.isSubagent !== true) {
    // Distinguish which ceiling actually stopped the run so the guidance is
    // accurate: a user-set maxTurns is raised in config, whereas the
    // convergence backstop fired because the model kept calling tools even
    // after tools were disabled for wind-down.
    const stoppedByMaxTurns = Number.isFinite(maxTurns) && maxTurns <= convergenceCap;
    const cap = stoppedByMaxTurns
      ? Number.isFinite(maxTurns)
        ? String(maxTurns)
        : String(configuredMax)
      : String(convergenceCap);
    await emit({
      type: "error",
      message: stoppedByMaxTurns
        ? `Reached maxTurns (${cap}): the model was still calling tools, so the run ` +
          `stopped before finishing. Send another message to continue the conversation, ` +
          `or raise/remove maxTurns in config for long tasks.`
        : `Reached the convergence limit (${cap} turns): the model kept calling tools ` +
          `instead of answering, so the run stopped. Send another message to continue, ` +
          `or raise/disable convergenceCap in config for genuinely long tasks.`,
      recoverable: true,
    });
  }
  // Intentional cancel (Stop): go idle quietly — do not emit an error row
  // ("Something went wrong" / AbortError). Follow-ups inject via steer;
  // the queue still drains from session.prompt's finally when a run ends.

  await emit({ type: "status", status: "idle" });
  return {
    events: produced,
    hadToolCalls: sawToolCalls,
    finalText: "",
    reachedTurnBudget,
  };
}
