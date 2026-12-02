// Main agent loop: stream from ChatProvider, tools, convergence, resume.

import { randomUUID } from "node:crypto";
import type { ProviderMessage } from "../../providers/types.js";
import type {
  ContentBlock,
  Event,
  ToolUseBlock,
} from "../../types.js";
import { redactSecrets } from "../../permissions/redact.js";
import { summarizeToolActivityForReview } from "../../permissions/permissionClassifier.js";
import { DoomLoopDetector } from "../doomLoop.js";
import { consistencyAssertEnabled, assertConsistency } from "../consistency.js";
import {
  buildProviderMessages,
  buildProviderToolDefs,
  decideLazyMcp,
  rememberAdvertisedToolNames,
  selectToolsForTurn,
  streamOnce,
} from "../agent-messages.js";
import { resolveDeferredWire } from "../../tools/wirePolicy.js";
import {
  emitTokenEstimateIfNeeded,
  type ToolExecResult,
} from "../agent-tools.js";
import {
  estimateEventTokens,
  midRunCompactPressure,
  measureToolInputChars,
  truncateToolCallInput,
  TOOL_INPUT_SPILL_CHARS,
} from "../../compaction/compaction.js";
import { estimateTokens } from "../../compaction/tokens.js";
import { isAbortMessage } from "../agent-barrier.js";
import {
  ToolScheduler,
  type ToolCallSnapshot,
} from "../toolScheduler.js";
import { enforceToolResultBudget } from "../agent-toolBudget.js";
import {
  shouldEmitConsecutiveFailureNotice,
  evaluateStallLadder,
  subagentConclusionShape,
  buildLiveContext,
} from "../agent-convergence.js";
import {
  MAX_TRUNCATION_RESUMES,
  MAX_EMPTY_STOP_RESUMES,
  MAX_PLAN_SOFT_RESUMES,
  MAX_PSEUDO_TOOL_RESUMES,
  TRUNCATION_RESUME,
  EMPTY_STOP_RESUME,
  PLAN_SOFT_RESUME,
  BUDGET_HANDOFF_RESUME,
  PSEUDO_TOOL_CALL_RESUME,
  STREAM_INTERRUPTED_CALL,
  USER_INTERRUPTED_CALL,
  USER_INTERRUPTED_WHILE_RUNNING,
  STEERED_BEFORE_START_CALL,
  sealUserInterruptedResult,
  looksLikePseudoToolCall,
  sleepUnlessAborted,
} from "../agent-resume.js";
import {
  hasUnfinishedPlan,
  isWaitingForUser,
} from "../agent-plan.js";
import type { AgentDeps, AgentRunInput, AgentRunResult } from "../agent-types.js";
import { resolveRunConfig } from "./runConfig.js";
import {
  executeTurnTools,
  type TurnProgressState,
} from "./executeTurnTools.js";
import { SealLadder } from "./sealLadder.js";
import { runStreamAttempts } from "./streamAttempt.js";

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
  const {
    maxTurns,
    configuredMax,
    convergenceCap,
    contextWindow,
    windDownAt,
    hardSlack,
    noProgressSoft,
    noProgressStrong,
    noProgressLock,
    noExplorationSoft,
    noExplorationStrong,
    noExplorationLock,
    remainingNudgeAt,
    agentMode,
    turnRetries,
    hardBudget,
    autoTrigger,
    policy,
    contextBudget,
    maxUnfoldedToolResults,
    stableSizeFold,
    foldStubMemo,
    planStallTurns: PLAN_STALL_TURNS,
  } = resolveRunConfig(deps);
  const produced: Event[] = [];
  const doomLoop = new DoomLoopDetector(deps.dedupCache, deps.config.doomLoop);
 // Plan-progress tracking: if the model keeps calling tools but the plan
 // never advances (no step moves to completed/in_progress), it's spinning.
 // After PLAN_STALL_TURNS turns of no progress we surface a stall notice via
 // the live runtime_context (NOT as a fake user message — that pollutes the
 // persisted transcript and misleads anyone replaying the session).
  const progress: TurnProgressState = {
    planProgressSig: "",
    turnsSincePlanProgress: 0,
    planStalled: false,
    turnsSinceNoProgress: 0,
    turnsSinceNoExploration: 0,
    consecutiveFailureTurns: 0,
    seenReadCommandSigs: new Set<string>(),
    priorIntentText: "",
    madeDurableProgress: false,
    madeExplorationProgress: false,
    turnToolSuccesses: 0,
    turnToolFailures: 0,
  };
 // Fingerprint of the last tool-availability notice sent in the live context,
 // so the notice appears when the set changes instead of repeating every turn.
  let toolAvailabilityNoticeSig = "";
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
 // Evidence for the auto-permission reviewer: the objective plus a rolling
 // summary of what the run has actually done. Computed lazily — most tool
 // calls never reach the classifier.
  const reviewEvidence = (): {
    goal?: string;
    recentActivity?: string;
  } => {
    let goal = input.userText?.trim();
    if (!goal) {
      for (let i = input.history.length - 1; i >= 0; i--) {
        const e = input.history[i]!;
        if (e.type !== "message" || e.role !== "user") continue;
        const text = e.content
          .flatMap((b) => (b.type === "text" ? [b.text] : []))
          .join("\n")
          .trim();
        if (text) {
          goal = text;
          break;
        }
      }
    }
    const recentActivity = summarizeToolActivityForReview([...input.history, ...produced]);
    return {
      ...(goal ? { goal } : {}),
      ...(recentActivity ? { recentActivity } : {}),
    };
  };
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

  const totalUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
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
  // Backoff and size-shrink state for failed attempts sealed after a tool started.
  const sealLadder = new SealLadder();
  for (let turn = 0; ; turn++) {
    const sealBackoffWaitMs = sealLadder.takeBackoffWaitMs();
    if (sealBackoffWaitMs > 0) await sleepUnlessAborted(sealBackoffWaitMs, deps.signal);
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
    const planSigBefore = progress.planProgressSig;
 // Whether this turn changed durable state (a successful write/edit/task/
 // memory_write, or a plan advance). Set while processing tool results below;
 // drives the progress-gated stall counter at the end of the turn.
    progress.madeDurableProgress = false;
 // Whether this turn surfaced NEW read-only evidence (a first read / fresh
 // grep / not-before-run command). Resets the exploration-stall track so a
 // debug session that never writes is not throttled while it is still learning.
    progress.madeExplorationProgress = false;
 // Per-turn tool outcome tally for the consecutive-failure track. A permission
 // abort (deny & stop) is the user's call, not a model-fixable failure, so it
 // counts as neither success nor failure here.
    progress.turnToolSuccesses = 0;
    progress.turnToolFailures = 0;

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
        try {
          await emit({
            type: "message",
            id: `msg_${randomUUID()}`,
            role: "user",
            content: [{ type: "text", text: item.text }],
            steer: true,
            ...(item.id ? { inboxItemId: item.id } : {}),
            ...(item.images?.length ? { images: item.images } : {}),
            ...(item.savedFiles?.length ? { files: item.savedFiles } : {}),
          });
        } catch (err) {
          if (item.id) deps.releaseSteeringClaims?.([item.id]);
          throw err;
        }
        // Once the transcript write succeeds the JSONL is the authority. A
        // sidecar acknowledgement failure must not requeue a consumed steer.
        if (item.id) deps.confirmSteeringConsumed?.([item.id]);
      }
    }

 // Plan-stall notice: flag in <runtime_context> when several tool turns pass
 // without a plan step advancing, then reset the counter. Never persisted as a
 // message so it can't be mistaken for user input.
    if (progress.planProgressSig !== "" && progress.turnsSincePlanProgress >= PLAN_STALL_TURNS) {
      progress.turnsSincePlanProgress = 0;
      progress.planStalled = true;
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
    const progressTier = evaluateStallLadder(progress.turnsSinceNoProgress, {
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
    const explorationTier = evaluateStallLadder(progress.turnsSinceNoExploration, {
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
      shouldEmitConsecutiveFailureNotice(progress.consecutiveFailureTurns)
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
      stalledTurns: progress.turnsSinceNoProgress,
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
    // Spend a shrink owed by a sealed size rejection: the follow-up request
    // must be smaller than the one the provider just refused.
    const sealShrinkStep = sealLadder.takeShrinkStep();
    if (sealShrinkStep) {
      const { kind, step } = sealShrinkStep;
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
    // The wire set is session-monotonic for cache continuity, so a schema can
    // stay visible after a mode switch made it uncallable. Tell the model
    // which visible tools are not callable right now (and which just became
    // callable) through the volatile live context — once per change, not on
    // every turn, and never in the persisted transcript.
    const callableNow = new Set(
      selectToolsForTurn(deps.tools, agentMode, {
        lazyMcp,
        lazyPlugin,
        model: deps.config.model,
        toolExposure: deps.config.toolExposure,
        editTool: deps.config.editTool,
        deferredWire: resolveDeferredWire(deps.config),
      }).map((t) => t.name),
    );
    const wireNames = providerTools.map((t) => t.name);
    const visibleButUncallable = wireNames.filter((n) => !callableNow.has(n)).sort();
    const newlyCallable = [...callableNow]
      .filter((n) => !deps.advertisedToolNames?.has(n))
      .sort();
    const toolNotices: string[] = [];
    if (visibleButUncallable.length > 0) {
      toolNotices.push(
        `These tools have a visible schema but are NOT callable in the current ` +
        `${agentMode} mode — a call is refused without effect: ${visibleButUncallable.join(", ")}.`,
      );
    }
    // "Newly available" is event-like: show it once, on the turn the set grew.
    // The uncallable list above is state-like and rides every turn it holds.
    const newlySig = newlyCallable.join(",");
    if (
      newlyCallable.length > 0 &&
      deps.advertisedToolNames &&
      deps.advertisedToolNames.size > 0 &&
      newlySig !== toolAvailabilityNoticeSig
    ) {
      toolNotices.push(
        `Newly available since the previous turn: ${newlyCallable.join(", ")}.`,
      );
    }
    toolAvailabilityNoticeSig = newlySig;
    const freshNotices = toolNotices;
    if (deps.advertisedToolNames) {
      rememberAdvertisedToolNames(
        deps.advertisedToolNames,
        wireNames,
      );
    }
    const liveContext = buildLiveContext([...input.history, ...produced], produced, { planStalled: progress.planStalled, systemNotices: [...systemSteerNotices, ...freshNotices], relevantMemories: deps.relevantMemories });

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
    const attemptOutcome = await runStreamAttempts({
      deps,
      emit,
      emitAux,
      doomLoop,
      reviewEvidence,
      agentMode,
      turnRetries,
      input,
      setInput: (next) => {
        input = next;
      },
      produced,
      providerMessages,
      sendMessages,
      userImages,
      contextBudget,
      sendHardBudget,
      maxUnfoldedToolResults,
      stableSizeFold,
      foldStubMemo,
      providerTools,
      liveContext,
      lockToolsThisTurn,
      wrapUpTrailingUser,
      sealLadder,
      interruptResumes,
      pendingProviderResume,
      lastInputTokens,
      totalUsage,
    });
    input = attemptOutcome.input;
    sendMessages = attemptOutcome.sendMessages;
    lastInputTokens = attemptOutcome.lastInputTokens;
    interruptResumes = attemptOutcome.interruptResumes;
    pendingProviderResume = attemptOutcome.pendingProviderResume;
    messageId = attemptOutcome.messageId;
    assistantText = attemptOutcome.assistantText;
    assistantReasoning = attemptOutcome.assistantReasoning;
    sealedReasoning = attemptOutcome.sealedReasoning;
    toolCalls = attemptOutcome.toolCalls;
    sawError = attemptOutcome.sawError;
    finishReason = attemptOutcome.finishReason;
    interruptedForResume = attemptOutcome.interruptedForResume;
    steeredMidStream = attemptOutcome.steeredMidStream;
    sealedFatalError = attemptOutcome.sealedFatalError;
    abortedAtSeal = attemptOutcome.abortedAtSeal;
    toolScheduler = attemptOutcome.toolScheduler;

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

    const { abortedByPermission } = await executeTurnTools({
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
    });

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
