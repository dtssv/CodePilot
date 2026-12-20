// User-stop turn sealing: when the user aborts mid-turn, write a result for
// every admitted call so the persisted tool_use blocks stay paired and no
// started call loses its evidence — the real result if it finished, outcome
// UNKNOWN if it was still running (it got the abort), a not-started stub
// otherwise. Extracted verbatim from runAgent. This is the live-interruption
// counterpart of the crash-recovery seal: same taxonomy, same evidence rules.

import type { Event } from "@codepilot/contracts/events.js";
import type { AgentDeps } from "@codepilot/agentkernel/types.js";
import { redactForTranscript } from "../redaction.js";
import { type ToolExecResult } from "../agent-tools.js";
import {
  ToolScheduler,
  type ToolCallSnapshot,
} from "../toolScheduler.js";
import { capabilitiesForModel } from "@codepilot/context/tokens.js";
import { enforceMediaBudget } from "../agent-mediaBudget.js";
import { enforceToolResultBudget, resolveToolResultBudgetPolicy } from "../agent-toolBudget.js";
import { boundWireModel } from "../providerCall.js";
import {
  sealUserInterruptedResult,
  USER_INTERRUPTED_CALL,
  USER_INTERRUPTED_WHILE_RUNNING,
} from "../agent-resume.js";
import { unexecutedInvocationFinished } from "@codepilot/toolkernel/toolInvocation.js";
import { effectiveToolInterrupt } from "@codepilot/toolkernel/types.js";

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

/** Seal every admitted call of a user-stopped turn. Emits the invocation
 * lifecycle closures and tool_result events in the original order. */
export async function sealUserAbortedTurn(args: {
  scheduler: ToolScheduler;
  abortedAtSeal: ToolCallSnapshot[] | null;
  deps: AgentDeps;
  emit: (e: Event) => Promise<void>;
}): Promise<void> {
  const { scheduler: stopped, deps, emit } = args;
  const atStop = args.abortedAtSeal ?? stopped.snapshot();
  if (!args.abortedAtSeal) {
    stopped.discard(USER_INTERRUPTED_CALL, {
      code: "cancelled",
      retryable: true,
      origin: "user",
    });
  }
  const calls = stopped.getToolCalls();
  const drainMs = Math.max(
    STOP_TOOL_DRAIN_MS,
    ...calls.map((tc, i) => atStop[i]?.ran ? effectiveToolInterrupt(deps.tools.get(tc.name)).graceMs : 0),
  );
  const drained = await settleWithin(stopped.awaitAll(), drainMs)
    .catch((): ToolExecResult[] | null => null);
  const sealed = calls.map((tc, i) => {
    const d = drained?.[i];
    // A total drain failure must not relabel every call "not started":
    // fall back per slot, so a call that had started is reported as
    // outcome-unknown instead of losing the evidence it ran.
    const r: ToolExecResult =
      d !== undefined
        ? sealUserInterruptedResult(d, atStop[i])
        : atStop[i]?.ran
          ? {
              content: USER_INTERRUPTED_WHILE_RUNNING,
              isError: true,
              error: { code: "outcome_unknown", retryable: false, origin: "user" },
            }
          : { content: USER_INTERRUPTED_CALL, isError: true };
    return { tc, r };
  });
  const items = sealed.map(({ tc, r }) => ({
    content: redactForTranscript(deps, r.content),
    artifactRef: r.artifactRef,
    name: tc.name,
  }));
  const budgeted = await enforceToolResultBudget(
    items,
    (text, hint) => deps.artifacts.write(text, hint),
    resolveToolResultBudgetPolicy(
      capabilitiesForModel(deps.config, boundWireModel(deps, deps.provider)),
    ),
  ).catch(() => items);
  const mediaBounded = enforceMediaBudget(
    sealed.map(({ tc, r }, i) => ({
      content: (budgeted[i] ?? items[i]!).content,
      name: tc.name,
      images: r.images,
    })),
  );
  for (let i = 0; i < sealed.length; i++) {
    const { tc, r } = sealed[i]!;
    const b = budgeted[i] ?? items[i]!;
    const m = mediaBounded[i]!;
    if (atStop[i]?.ran !== true) {
      await emit(unexecutedInvocationFinished(
        tc,
        deps.tools.get(tc.name),
        r.error ?? { code: "cancelled", retryable: true, origin: "user" },
      )).catch(() => undefined);
    }
    await emit({
      type: "tool_result",
      toolCallId: tc.id,
      name: tc.name,
      content: m.content,
      isError: r.isError,
      ...(r.error ? { error: r.error } : {}),
      artifactRef: b.artifactRef,
      images: m.images,
    });
  }
}
