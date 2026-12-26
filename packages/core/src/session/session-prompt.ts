// User-turn admission and execution orchestration.

import { randomUUID } from "node:crypto";
import type { ImageAttachment, PromptFile } from "@codepilot/contracts/blocks.js";
import type { Event, FollowUpItem } from "@codepilot/contracts/events.js";
import { validateUploads } from "@codepilot/workspace/promptFiles.js";
import { startPromptSpan, endPromptSpan, type PromptSpan } from "./session-telemetry.js";
import {
  convertClaimedFollowUpToFollowUp,
  convertUnconsumedSteeringToFollowUps,
  drainAfterCancelIfWoken,
  settleClaimedFollowUp,
} from "./session-steer.js";
import { admitBusySteerLane, admitQueueLane } from "./session-prompt-admission.js";
import { assembleTurnDeps } from "./session-prompt-deps.js";
import { reloadMediaGenTools } from "./session-builtins.js";
import { runStopHookContinueLoop } from "./session-prompt-stoploop.js";
import { finalizeTurnExecution } from "./session-prompt-finalize.js";
import type { PromptAdmission, PromptHost, PromptOptions } from "./session-prompt-types.js";
import { prepareDirectInput, type DirectInputPreparation } from "./session-prompt-input.js";
import { withRecoveryHint } from "@codepilot/contracts/errorRecovery.js";

/**
 * Admit user input into the correct lane, or start a turn when idle. The
 * promise resolves with the admission/execution result used by the existing
 * embedder API; `onAccepted` fires earlier, as soon as admission is durable.
 */

export async function sessionPrompt(host: PromptHost,
  text: string,
  images?: ImageAttachment[],
  files?: PromptFile[],
  opts?: PromptOptions,
): Promise<PromptAdmission> {
  if (host.disposed) throw new Error("session disposed");
  // Only deferred sessions still have prompt machinery in flight; otherwise
  // init already awaited it and admission must stay synchronous.
  if (host.deferMachinery) await host.machineryReady;
  const systemContinue = opts?.systemContinue?.trim() ? opts.systemContinue : undefined;
  if (systemContinue) {
    // A completion that arrives while a run is active is already visible to
    // that run's steering drain. Do not manufacture a user inbox item; the
    // durable system_notice is the delivery evidence either way.
    if (host.turns.isBusy()) return "steered";
    // Every completion wakes the agent while idle: the reaction turn IS the
    // user-visible notification (the agent speaks the result naturally). The
    // notice row itself stays hidden in the transcript — no synthetic user
    // message is admitted (systemContinue is provider-only), so the flow reads
    // as the agent proactively reporting — the report arrives in a later
    // turn. At-least-once delivery is preserved either way — no receipt, no
    // removal from pending notices.
    return sessionPromptInner(host, "", undefined, undefined, { ...opts, systemContinue });
  }
  const isFreshInput = opts?.resume !== true && !opts?.inboxItemId;
  const delivery = opts?.delivery ?? "auto";
  // Lane selection is part of admission, not of the transport or UI. An
  // explicit queue never bypasses earlier parked input; an explicit steer may start
  // immediately while idle because steer lanes have priority over next-turn input in the
  // runner. Auto is the interactive default: while a turn is busy, input means steer;
  // automation that wants a next turn must say queue explicitly.
  const startsDirectly = isFreshInput
    && delivery !== "queue"
    && !host.turns.isBusy()
    && (delivery === "steer" || delivery === "interrupt" || host.followUpQueue.length === 0);
  if (!startsDirectly) {
    return sessionPromptInner(host, text, images, files, opts);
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
    seq: host.nextAdmissionSeq(),
    queuedAt: Date.now(),
  };
  host.claimedFollowUps.push({ ...directInboxItem, claimedAt: Date.now() });
  host.persistInbox();
  // Admission is acknowledged once the input is durable, before hooks,
  // uploads, or model execution. The returned prompt promise still tracks the
  // execution itself for embedders that want completion.
  opts?.onAccepted?.("started");
  let treatAsConsumed = false;
  try {
    return await sessionPromptInner(host, text, images, files, {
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
    const consumed = settleClaimedFollowUp(host, directInboxItem, { treatAsConsumed });
    if (host.lastTurnAborted) {
      drainAfterCancelIfWoken(host, () => void host.drainFollowUps());
    } else if (consumed && !host.turns.isBusy()) {
      convertUnconsumedSteeringToFollowUps(host);
      void host.drainFollowUps();
    }
  }
}

async function sessionPromptInner(host: PromptHost,
  text: string,
  images?: ImageAttachment[],
  files?: PromptFile[],
  opts?: PromptOptions,
): Promise<PromptAdmission> {
  if (host.disposed) throw new Error("session disposed");
  if (host.deferMachinery) await host.machineryReady;
  const systemContinue = opts?.systemContinue?.trim() ? opts.systemContinue : undefined;
  if (systemContinue && host.turns.isBusy()) return "steered";
  const resume = opts?.resume === true;
  const isFreshInput = !systemContinue && !resume && !opts?.inboxItemId;
  const cancellationInProgress = isFreshInput && host.turns.isBusy() && host.cancelController?.signal.aborted === true;
  const cancellationCleanupInProgress = isFreshInput
    && (cancellationInProgress || (host.lastTurnAborted && host.drainingFollowUps));
  if (!systemContinue) {
    const steerAdmission = await admitBusySteerLane(host, text, images, files, opts, cancellationInProgress);
    if (steerAdmission !== null) return steerAdmission;
    const queueAdmission = await admitQueueLane(host, text, images, files, opts, cancellationCleanupInProgress);
    if (queueAdmission !== null) return queueAdmission;
  }
  const inboxItemId = opts?.inboxItemId;
  host.lastTurnAborted = false;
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
    host.events.push(ev);
    await host.persistEvent(ev).catch(() => undefined);
    host.notify(ev);
    opts?.onAccepted?.("rejected");
    return "rejected";
  }
  // A real turn supersedes any pending prompt-cache warm.
  host.cancelCacheWarm();
  // Reset per-turn recall; recomputed below for a fresh prompt, absent on resume.
  host.pendingRelevantMemories = null;
  host.cancelController = new AbortController();
  host.steerController = new AbortController();

  // Undo baseline: pre-images are captured lazily before each file write.
  host.turnPreImages = new Map();
  host.pendingWritePaths = new Map();
  host.turnBaseTree = null;
  host.turnTreePending = true;

 // Telemetry: wrap each prompt in a span (no-op when OTEL is not configured).
  // Trace ordinal: the seq this input was assigned at admission, recovered
  // from its claimed inbox item — the durable admission truth rather than a
  // counter read-back (which steering inlines would skew).
  const traceOrdinal = opts?.inboxItemId !== undefined
    ? host.claimedFollowUps.find((x) => x.id === opts.inboxItemId)?.seq
    : undefined;
  const promptSpan: PromptSpan = startPromptSpan(host.id, text.length, traceOrdinal);

  const userEventId = `msg_${randomUUID()}`;
  const preparation: DirectInputPreparation = await prepareDirectInput(
    host,
    text,
    images,
    files,
    opts,
    userEventId,
  );
  if (preparation.kind === "completed") {
    host.lastTurnAborted = host.cancelController?.signal.aborted === true;
    host.cancelController = null;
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
    if (host.cancelController?.signal.aborted === true) {
      if (inboxItemId) {
        convertClaimedFollowUpToFollowUp(host, inboxItemId, {
          text: effectivePrompt,
          ...(attachedImages.length ? { images: attachedImages } : {}),
          savedFiles: savedUploads,
        });
      }
      return "started";
    }
    // Resolve the runtime before the first durable append. Resolution only
    // assembles tools/transforms/sinks; it does not sample the provider or run
    // a tool. Plugin event sinks must exist before input admission so the
    // additive mirror sees the complete JSONL stream from its first line.
    const runtime = host.introspection.getRuntime();

    // Append the authoritative user input before opening the execution claim.
    // Input admission and execution ownership are separate write-ahead facts:
    // if claim publication fails, the user's input must still survive instead
    // of being silently consumed by a run that never started. Persisting is
    // fail-closed; a prompt whose input cannot be admitted must not execute.
    const userEmittedEarly = !resume && !systemContinue;
    if (userEmittedEarly) {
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
        await host.persistEvent(userEvent);
      } catch (err) {
        if (inboxItemId && convertClaimedFollowUpToFollowUp(host, inboxItemId, {
          text: effectivePrompt,
          ...(attachedImages.length ? { images: attachedImages } : {}),
          savedFiles: savedUploads,
        })) {
          return "started";
        }
        throw err;
      }
      host.events.push(userEvent);
      host.notify(userEvent);
    }

 // Durable-execution claim: atomically append a `running` status carrying the
 // execution identity BEFORE the agent loop starts. If the process dies mid-run
 // this claim is the tail of the JSONL; the crash-recovery sweep finds it, seals
 // any orphaned tool call, and flips the session to a clean idle. The agent
 // loop's own per-step `running` heartbeats are claim-less; only this opening
 // marker carries the claim, and the trailing `idle` releases it.
    host.turnCounter += 1;
    const claimStatus: Event = {
      type: "status",
      status: "running",
      claim: {
        executionId: `exec_${randomUUID()}`,
        turn: host.turnCounter,
        model: host.turnOverrideModel ?? host.model,
        fingerprint: host.historyFingerprint(),
        startedAt: Date.now(),
        lastSeq: host.events.length,
        phase: "sampling",
      },
    };
    await host.persistEvent(claimStatus);
    host.events.push(claimStatus);
    host.notify(claimStatus);
 // Persistent shell is not started here: foreground `bash` uses a dedicated
 // child so timeout can detach into bashJobs. Starting a unused shell would
 // waste a process per session. Infrastructure remains for a future consumer.
 // Apply turn-scoped overrides.
 // The model override applies to THIS prompt only; allowed-tools rules
 // were already pushed onto the permission engine by setTurnOverrides
 // and are popped in the finally block below.
    const effectiveModel = host.turnOverrideModel ?? host.model;
    // Shrink an already-oversize resumed transcript before the first send.
    await host.ensureContextUnderWindow();
    // Lazily ensure the system prompt exists. Resume defers the init-time
    // build (to return history faster), so build on first use if needed.
    // Also rebuild when a background consolidation updated the memory index,
    // so the model never reads a stale MEMORY.md after it was consolidated.
    if (!host.systemPromptCache || host.memoryIndexDirty) {
      host.memoryIndexDirty = false;
      await host.rebuildSystemPrompt().catch(() => undefined);
    }
    // Hot-sync the endpoint-gated media tools (image_gen / video_gen) once
    // per prompt, while no turn is executing: construction registers them
    // only when the endpoint is configured, and a mid-session config write
    // (settings RPC or a direct config.json edit) must reach the running
    // session — the 2026-12-10 incident had the model improvise key hunting
    // precisely because the tool never appeared. Fail-soft: an unparseable
    // mid-edit config keeps the last-known registration.
    await reloadMediaGenTools(host).catch(() => false);
    // Refresh wall clock at each user turn; pin it for the whole agent loop
    // (tool iterations reuse deps.systemPrompt and must not re-stamp now).
    host.refreshRuntimeClock();
    const deps = assembleTurnDeps(host, effectiveModel, promptSpan);

    await runStopHookContinueLoop(
      host,
      runtime,
      deps,
      { text: effectivePrompt, images: attachedImages, files: savedUploads },
      resume === true,
      userEmittedEarly,
      systemContinue,
    );
  } finally {
    await finalizeTurnExecution(host, promptSpan);
  }
  return "started";
}