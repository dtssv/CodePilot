import type {
  PromptCapabilitiesSlice,
  PromptDomainsSlice,
  PromptMutationsSlice,
  PromptOperationsSlice,
  PromptSessionSlice,
  PromptStateSlice,
} from "./promptGroups.js";
// User-turn admission and execution orchestration.

import { randomUUID } from "node:crypto";
import type { ImageAttachment, PromptFile, SavedUpload } from "@codepilot/contracts/blocks.js";
import type { Event, FollowUpItem } from "@codepilot/contracts/events.js";
import { validateUploads } from "@codepilot/workspace/promptFiles.js";
import { startPromptSpan, endPromptSpan, type PromptSpan } from "./sessionTelemetry.js";
import { convertClaimedFollowUpToFollowUp, convertUnconsumedSteeringToFollowUps, drainAfterCancelIfWoken, settleClaimedFollowUp } from "./sessionSteer.js";
import { admitBusySteerLane, admitQueueLane } from "./sessionPromptAdmission.js";
import { assembleTurnDeps } from "./sessionPromptDeps.js";
import { isBrowserControlPrompt, reloadMediaGenTools } from "./sessionBuiltins.js";
import { runStopHookContinueLoop } from "./sessionPromptStoploop.js";
import { finalizeTurnExecution } from "./sessionPromptFinalize.js";
import type { PromptAdmission, PromptOptions } from "./sessionPromptTypes.js";
import { prepareDirectInput, type DirectInputPreparation } from "./sessionPromptInput.js";
import { withRecoveryHint } from "@codepilot/contracts/errorRecovery.js";
import { createCancelTree } from "@codepilot/kernel/cancelTree.js";
import { persistVolatileInjections } from "./sessionPromptRebuild.js";

/**
 * Admit user input into the correct lane, or start a turn when idle. The
 * promise resolves with the admission/execution result used by the existing
 * embedder API; `onAccepted` fires earlier, as soon as admission is durable.
 */

export async function sessionPrompt(
  pState: PromptStateSlice,
  pMut: PromptMutationsSlice,
  pCaps: PromptCapabilitiesSlice,
  pOps: PromptOperationsSlice,
  pCtx: PromptSessionSlice,
  pDomains: PromptDomainsSlice,
  text: string,
  images?: ImageAttachment[],
  files?: PromptFile[],
  opts?: PromptOptions,
): Promise<PromptAdmission> {
  if (pCtx.disposed) throw new Error("session disposed");
  // Only deferred sessions still have prompt machinery in flight; otherwise
  // init already awaited it and admission must stay synchronous.
  if (pOps.deferMachinery) await pOps.machineryReady;
  const systemContinue = opts?.systemContinue?.trim() ? opts.systemContinue : undefined;
  if (systemContinue) {
    // A completion that arrives while a run is active is already visible to
    // that run's steering drain. Do not manufacture a user inbox item; the
    // durable system_notice is the delivery evidence either way.
    if (pCtx.turns.isBusy()) return "steered";
    // Every completion wakes the agent while idle: the reaction turn IS the
    // user-visible notification (the agent speaks the result naturally). The
    // notice row itself stays hidden in the transcript — no synthetic user
    // message is admitted (systemContinue is provider-only), so the flow reads
    // as the agent proactively reporting — the report arrives in a later
    // turn. At-least-once delivery is preserved either way — no receipt, no
    // removal from pending notices.
    return sessionPromptInner(pState, pMut, pCaps, pOps, pCtx, pDomains, "", undefined, undefined, {
      ...opts,
      systemContinue,
    });
  }
  const isFreshInput = opts?.resume !== true && !opts?.inboxItemId;
  const delivery = opts?.delivery ?? "auto";
  // Lane selection is part of admission, not of the transport or UI. An
  // explicit queue never bypasses earlier parked input; an explicit steer may start
  // immediately while idle because steer lanes have priority over next-turn input in the
  // runner. Auto is the interactive default: while a turn is busy, input means steer;
  // automation that wants a next turn must say queue explicitly.
  const startsDirectly =
    isFreshInput && delivery !== "queue" && !pCtx.turns.isBusy() && (delivery === "steer" || delivery === "interrupt" || pCtx.inbox.followUpCount() === 0);
  if (!startsDirectly) {
    return sessionPromptInner(pState, pMut, pCaps, pOps, pCtx, pDomains, text, images, files, opts);
  }
  if (files?.length && validateUploads(files) !== null) {
    opts?.onAccepted?.("rejected");
    return "rejected";
  }
  // Durable admission for fresh direct input: claim the item before hooks,
  // MCP expansion, uploads, or model execution can crash. Once its rewritten
  // user event reaches JSONL the claim is consumed; otherwise restart
  // reconciliation queues it again. This mirrors queued follow-ups instead of
  // adding a second inbox format.
  const directInboxItem: FollowUpItem = {
    id: `fu_${randomUUID().slice(0, 8)}`,
    text,
    images,
    files,
    seq: pCtx.nextAdmissionSeq(),
    queuedAt: Date.now(),
  };
  pCtx.inbox.claimFollowUp(directInboxItem);
  pCtx.persistInbox();
  // Admission is acknowledged once the input is durable, before hooks,
  // uploads, or model execution. The returned prompt promise still tracks the
  // execution itself for embedders that want completion.
  opts?.onAccepted?.("started");
  let treatAsConsumed = false;
  try {
    return await sessionPromptInner(pState, pMut, pCaps, pOps, pCtx, pDomains, text, images, files, {
      ...opts,
      inboxItemId: directInboxItem.id,
      markInputConsumed: () => {
        treatAsConsumed = true;
      },
      markPreparationFailed: () => {
        directInboxItem.preparationFailed = true;
      },
    });
  } finally {
    const consumed = settleClaimedFollowUp(pCtx, directInboxItem, {
      treatAsConsumed,
    });
    if (pCtx.lastTurnAborted) {
      drainAfterCancelIfWoken(pCtx, () => void pOps.drainFollowUps());
    } else if (consumed && !pCtx.turns.isBusy()) {
      convertUnconsumedSteeringToFollowUps(pCtx);
      void pOps.drainFollowUps();
    }
  }
}

async function sessionPromptInner(
  pState: PromptStateSlice,
  pMut: PromptMutationsSlice,
  pCaps: PromptCapabilitiesSlice,
  pOps: PromptOperationsSlice,
  pCtx: PromptSessionSlice,
  pDomains: PromptDomainsSlice,
  text: string,
  images?: ImageAttachment[],
  files?: PromptFile[],
  opts?: PromptOptions,
): Promise<PromptAdmission> {
  if (pCtx.disposed) throw new Error("session disposed");
  if (pOps.deferMachinery) await pOps.machineryReady;
  const systemContinue = opts?.systemContinue?.trim() ? opts.systemContinue : undefined;
  if (systemContinue && pCtx.turns.isBusy()) return "steered";
  const resume = opts?.resume === true;
  const isFreshInput = !systemContinue && !resume && !opts?.inboxItemId;
  const cancellationInProgress = isFreshInput && pCtx.turns.isBusy() && pState.cancelController?.signal.aborted === true;
  const cancellationCleanupInProgress = isFreshInput && (cancellationInProgress || (pCtx.lastTurnAborted && pCtx.inbox.isDraining()));
  if (!systemContinue) {
    const steerAdmission = await admitBusySteerLane(pState, pMut, pCaps, pOps, pCtx, text, images, files, opts, cancellationInProgress);
    if (steerAdmission !== null) return steerAdmission;
    const queueAdmission = await admitQueueLane(pState, pMut, pCaps, pOps, pCtx, pDomains, text, images, files, opts, cancellationCleanupInProgress);
    if (queueAdmission !== null) return queueAdmission;
  }
  const inboxItemId = opts?.inboxItemId;
  pMut.setLastTurnAborted(false);
  const invalidUpload = !systemContinue && !resume && files?.length ? validateUploads(files) : null;
  if (invalidUpload) {
    // Legacy or restored queue items predate admission-time validation. Their
    // failure is permanent input rejection, not a transient preprocessing
    // error, so consume the claim instead of letting a poisoned item block
    // the follow-up FIFO forever.
    opts?.markInputConsumed?.();
    const ev: Event = withRecoveryHint({
      type: "error",
      message: `invalid attachment: ${invalidUpload}`,
      recoverable: true,
    });
    pMut.appendEvent(ev);
    await pCtx.persistEvent(ev).catch(() => undefined);
    pCtx.notify(ev);
    opts?.onAccepted?.("rejected");
    return "rejected";
  }
  // A real turn supersedes any pending prompt-cache warm.
  pOps.cancelCacheWarm();
  // Reset per-turn recall; recomputed below for a fresh prompt, absent on resume.
  pMut.setPendingRelevantMemories(null);
  const turnTree = createCancelTree();
  pMut.setCancelController({
    signal: turnTree.signal,
    abort: () => turnTree.abort(),
  } as AbortController);
  pCtx.inbox.resetSteerController();

  // Undo baseline: pre-images are captured lazily before each file write.
  pCtx.undoState.beginTurn();

  // Telemetry: wrap each prompt in a span (no-op when OTEL is not configured).
  // Trace ordinal: the seq this input was assigned at admission, recovered
  // from its claimed inbox item — the durable admission truth rather than a
  // counter read-back (which steering inlines would skew).
  const traceOrdinal = opts?.inboxItemId !== undefined ? pCtx.inbox.findClaimedFollowUp(opts.inboxItemId)?.seq : undefined;
  const promptSpan: PromptSpan = startPromptSpan(pCtx.id, text.length, traceOrdinal);

  const userEventId = `msg_${randomUUID()}`;
  const preparation: DirectInputPreparation = await prepareDirectInput(pMut, pCaps, pOps, pCtx, text, images, files, opts, userEventId);
  if (preparation.kind === "completed") {
    pMut.setLastTurnAborted(pState.cancelController?.signal.aborted === true);
    pMut.setCancelController(null);
    endPromptSpan(promptSpan);
    return "started";
  }
  const { effectivePrompt, attachedImages, savedUploads } = preparation;

  try {
    // Liveness re-check after the asynchronous preparation (input prepared,
    // then re-checks before starting a run). Cancellation that crossed hooks /
    // mentions / uploads means the user already said stop: starting now would
    // consume the input into the transcript only to abort the first provider
    // call. Park the already-prepared input instead — cancellation is not
    // approval to execute it, and the input is not lost. The finally below sees
    // the aborted controller and applies normal cancellation cleanup.
    if (pState.cancelController?.signal.aborted === true) {
      if (inboxItemId) {
        convertClaimedFollowUpToFollowUp(pCtx, inboxItemId, {
          text: effectivePrompt,
          ...(attachedImages.length ? { images: attachedImages } : {}),
          savedFiles: savedUploads,
        });
      }
      return "started";
    }
    // Browser tools stay off the wire unless the user explicitly invoked
    // `/browser`; activation is a full prompt rebuild because the tool table
    // changes the cached static prefix.
    if (isBrowserControlPrompt(opts?.displayAs, effectivePrompt) && pOps.activateBrowserTools()) {
      await pOps.rebuildSystemPrompt().catch(() => undefined);
    }
    // Resolve the runtime before the first durable append. Resolution only
    // assembles tools/transforms/sinks; it does not sample the provider or run
    // a tool. Plugin event sinks must exist before input admission so the
    // additive mirror sees the complete JSONL stream from its first line.
    const runtime = pDomains.introspection.getRuntime();
    const runtimeReady = (runtime as { ready?: Promise<void> | undefined }).ready;
    if (runtimeReady) await runtimeReady;

    // Append the authoritative user input before opening the execution claim.
    // Input admission and execution ownership are separate write-ahead facts:
    // if claim publication fails, the user's input must still survive instead
    // of being silently consumed by a run that never started. Persisting is
    // fail-closed; a prompt whose input cannot be admitted must not execute.
    const userEmittedEarly = !resume && !systemContinue;
    if (userEmittedEarly) {
      const emitted = await emitEarlyUserMessage({
        mut: pMut,
        ctx: pCtx,
        userEventId,
        effectivePrompt,
        attachedImages,
        savedUploads,
        opts,
        inboxItemId,
      });
      if (emitted === "started") return "started";
    }

    // Durable-execution claim: atomically append a `running` status carrying the
    // execution identity BEFORE the agent loop starts. If the process dies mid-run
    // this claim is the tail of the JSONL; the crash-recovery sweep finds it, seals
    // any orphaned tool call, and flips the session to a clean idle. The agent
    // loop's own per-step `running` heartbeats are claim-less; only this opening
    // marker carries the claim, and the trailing `idle` releases it.
    pMut.setTurnCounter(pState.turnCounter + 1);
    const claimStatus: Event = {
      type: "status",
      status: "running",
      claim: {
        executionId: `exec_${randomUUID()}`,
        turn: pState.turnCounter,
        model: pState.turnOverrideModel ?? pState.model,
        fingerprint: pOps.historyFingerprint(),
        startedAt: Date.now(),
        lastSeq: pState.events.length,
        phase: "sampling",
      },
    };
    await pCtx.persistEvent(claimStatus);
    pMut.appendEvent(claimStatus);
    pCtx.notify(claimStatus);
    // Persistent shell is not started here: foreground `bash` uses a dedicated
    // child so timeout can detach into bashJobs. Starting a unused shell would
    // waste a process per session. Infrastructure remains for a future consumer.
    // Apply turn-scoped overrides.
    // The model override applies to THIS prompt only; allowed-tools rules
    // were already pushed onto the permission engine by setTurnOverrides
    // and are popped in the finally block below.
    const effectiveModel = pState.turnOverrideModel ?? pState.model;
    // Shrink an already-oversize resumed transcript before the first send.
    await pOps.ensureContextUnderWindow();
    // Lazily ensure the system prompt exists. Resume defers the init-time
    // build (to return history faster), so build on first use if needed.
    // Also rebuild when a background consolidation updated the memory index,
    // so the model never reads a stale MEMORY.md after it was consolidated.
    if (!pState.systemPromptCache || pState.memoryIndexDirty) {
      pMut.setMemoryIndexDirty(false);
      await pOps.rebuildSystemPrompt().catch(() => undefined);
    }
    await persistVolatileInjections(pCtx as unknown as import("./sessionRehydrate.js").PersistHost).catch(() => undefined);
    await syncPromptMediaTools(pState, pMut, pCaps, pCtx);
    // Refresh the calendar date at each user turn; intra-day stamps are no-ops.
    pOps.refreshRuntimeClock();
    const deps = assembleTurnDeps(pState, pMut, pCaps, pOps, pCtx, pDomains, effectiveModel, promptSpan);

    await runStopHookContinueLoop(
      pState,
      pMut,
      pOps,
      pCtx,
      runtime,
      deps,
      { text: effectivePrompt, images: attachedImages, files: savedUploads },
      resume === true,
      userEmittedEarly,
      systemContinue,
    );
  } finally {
    await finalizeTurnExecution(pState, pMut, pOps, pCtx, pDomains, promptSpan);
  }
  return "started";
}
async function syncPromptMediaTools(
  pState: PromptStateSlice,
  pMut: PromptMutationsSlice,
  pCaps: PromptCapabilitiesSlice,
  pCtx: PromptSessionSlice,
): Promise<void> {
  // Hot-sync the endpoint-gated media tools (image_gen / video_gen) once
  // per prompt, while no turn is executing: construction registers them
  // only when the endpoint is configured, and a mid-session config write
  // (settings RPC or a direct config.json edit) must reach the running
  // session — without the hint the model improvises key hunting
  // precisely because the tool never appeared. Fail-soft: an unparseable
  // mid-edit config keeps the last-known registration.
  await reloadMediaGenTools({
    cwd: pCtx.cwd,
    get config() {
      return pState.config;
    },
    setConfig(value) {
      pMut.setConfig(value);
    },
    get toolRegistry() {
      return pCaps.toolRegistry;
    },
  }).catch(() => false);
}

async function emitEarlyUserMessage(input: {
  mut: PromptMutationsSlice;
  ctx: PromptSessionSlice;
  userEventId: string;
  effectivePrompt: string;
  attachedImages: ImageAttachment[];
  savedUploads: SavedUpload[];
  opts: PromptOptions | undefined;
  inboxItemId: string | undefined;
}): Promise<"started" | "continue"> {
  const { mut, ctx, userEventId, effectivePrompt, attachedImages, savedUploads, opts, inboxItemId } = input;
  const userEvent: Event = {
    type: "message",
    id: userEventId,
    role: "user",
    content: [{ type: "text", text: effectivePrompt }],
    ts: Date.now(),
    turnStart: true,
    ...(inboxItemId ? { inboxItemId } : {}),
    ...(attachedImages.length > 0 ? { images: attachedImages } : {}),
    ...(savedUploads.length > 0 ? { files: savedUploads } : {}),
    ...(opts?.displayAs ? { displayAs: opts.displayAs } : {}),
  };
  try {
    await ctx.persistEvent(userEvent);
  } catch (err) {
    if (
      inboxItemId &&
      convertClaimedFollowUpToFollowUp(ctx, inboxItemId, {
        text: effectivePrompt,
        ...(attachedImages.length ? { images: attachedImages } : {}),
        savedFiles: savedUploads,
      })
    ) {
      return "started";
    }
    throw err;
  }
  mut.appendEvent(userEvent);
  ctx.notify(userEvent);
  return "continue";
}
