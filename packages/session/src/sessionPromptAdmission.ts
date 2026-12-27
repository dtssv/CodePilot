import type {
  PromptCapabilitiesSlice,
  PromptDomainsSlice,
  PromptMutationsSlice,
  PromptOperationsSlice,
  PromptSessionSlice,
  PromptStateSlice,
} from "./promptGroups.js";
// Fresh-input lane admission: how a new prompt enters the session when a
// turn is busy or the FIFO ordering requires queueing. Both lanes share one
// durability rule — admission is persisted before hooks/MCP expansion/upload
// preparation, so a crash parks the raw input as a follow-up instead of
// dropping it. Returns null when the lane's guard does not apply, so the
// caller proceeds to direct execution.

import { randomUUID } from "node:crypto";
import type { ImageAttachment, PromptFile, SavedUpload } from "@codepilot/contracts/blocks.js";
import type { Event } from "@codepilot/contracts/events.js";
import { downsamplePromptImages } from "./promptImages.js";
import { resolveSessionMcpReferences } from "./mcp/sessionBind.js";
import { extractDeliveryRootsFromText } from "@codepilot/platform/deliveryRoots.js";
import { resolveImageMentions } from "@codepilot/workspace/imageMentions.js";
import {
  convertClaimedFollowUpToFollowUp,
  convertClaimedFollowUpToSteer,
  convertUnconsumedSteeringToFollowUps,
  finishFollowUpPreparation,
  removeFollowUp,
  settleClaimedFollowUp,
} from "./sessionSteer.js";
import { validateUploads, materializeUploads } from "@codepilot/workspace/promptFiles.js";
import type { FollowUpItem } from "@codepilot/contracts/events.js";
import type { PromptOptions, PromptAdmission, InputPreparation } from "./sessionPromptTypes.js";
import { withRecoveryHint } from "@codepilot/contracts/errorRecovery.js";

async function prepareInputForAdmission(
  pMut: PromptMutationsSlice,
  pCaps: PromptCapabilitiesSlice,
  pOps: PromptOperationsSlice,
  pCtx: PromptSessionSlice,
  text: string,
  images?: ImageAttachment[],
  files?: PromptFile[],
  preparedFiles?: SavedUpload[],
): Promise<InputPreparation> {
  const promptHook = await pOps.hooks.runUserPromptSubmit(text).catch(
    (): {
      action: "allow";
      rewrittenPrompt?: string | undefined;
      warnings: string[];
    } => ({
      action: "allow",
      warnings: ["UserPromptSubmit hook threw; ignored"],
    }),
  );
  if (promptHook.action === "block") {
    const ev: Event = withRecoveryHint({
      type: "error",
      message: `prompt blocked by UserPromptSubmit hook: ${promptHook.reason ?? "(no reason)"}`,
      recoverable: true,
    });
    pMut.appendEvent(ev);
    await pCtx.persistEvent(ev).catch(() => undefined);
    pCtx.notify(ev);
    return { kind: "rejected" };
  }

  try {
    let effectivePrompt = promptHook.rewrittenPrompt ?? text;
    await pOps.mcpReady.catch(() => null);
    effectivePrompt = await resolveSessionMcpReferences(pOps.mcp, effectivePrompt);
    const mentionedRoots = extractDeliveryRootsFromText(effectivePrompt, pCtx.cwd);
    if (mentionedRoots.length > 0) {
      await pCaps.grantSandboxForMentionedRoots(mentionedRoots).catch(() => undefined);
      await pOps.rebuildSystemPrompt({ scope: "volatile" }).catch(() => undefined);
    }
    const mentioned = await resolveImageMentions(effectivePrompt, pCtx.cwd);
    if (mentioned.failures.length > 0) {
      const ev: Event = withRecoveryHint({
        type: "error",
        message: `could not attach image: ${mentioned.failures.join("; ")}`,
        recoverable: true,
      });
      pMut.appendEvent(ev);
      await pCtx.persistEvent(ev).catch(() => undefined);
      pCtx.notify(ev);
    }
    let savedFiles: SavedUpload[] = preparedFiles ?? [];
    if (files?.length && preparedFiles === undefined) {
      savedFiles = await materializeUploads(pCtx.cwd, files);
    }
    if (!effectivePrompt.trim() && savedFiles.length > 0) {
      effectivePrompt = savedFiles.length === 1 ? `Please look at the attached file (${savedFiles[0]!.name}).` : "Please look at the attached files.";
    }
    const combinedImages = await downsamplePromptImages([...(images ?? []), ...mentioned.images]);
    if (!effectivePrompt.trim() && combinedImages.length === 0 && savedFiles.length === 0) {
      return { kind: "rejected" };
    }
    return {
      kind: "ready",
      text: effectivePrompt,
      ...(combinedImages.length ? { images: combinedImages } : {}),
      savedFiles,
    };
  } catch {
    return { kind: "failed" };
  }
}

export async function admitBusySteerLane(
  pState: PromptStateSlice,
  pMut: PromptMutationsSlice,
  pCaps: PromptCapabilitiesSlice,
  pOps: PromptOperationsSlice,
  pCtx: PromptSessionSlice,
  text: string,
  images: ImageAttachment[] | undefined,
  files: PromptFile[] | undefined,
  opts: PromptOptions | undefined,
  cancellationInProgress: boolean,
): Promise<PromptAdmission | null> {
  const isFreshInput = opts?.resume !== true && !opts?.inboxItemId;
  const delivery = opts?.delivery ?? "auto";
  if (!(isFreshInput && (delivery === "steer" || delivery === "auto" || delivery === "interrupt") && pCtx.turns.isBusy() && !cancellationInProgress)) {
    return null;
  }
  if (files?.length && validateUploads(files) !== null) {
    const existingClaim = opts?.existingInboxClaimId ? pCtx.inbox.findClaimedFollowUp(opts.existingInboxClaimId) : undefined;
    if (existingClaim) settleClaimedFollowUp(pCtx, existingClaim, { treatAsConsumed: true });
    opts?.onAccepted?.("rejected");
    return "rejected" as const;
  }
  // Admission is durable before input hooks / MCP expansion / upload
  // preparation. If the process dies here, restart reconciliation parks the
  // raw input as a follow-up rather than dropping it; once preparation
  // succeeds the same inbox id moves atomically into the steering lane.
  const claim: FollowUpItem = (opts?.existingInboxClaimId ? pCtx.inbox.findClaimedFollowUp(opts.existingInboxClaimId) : undefined) ?? {
    id: opts?.existingInboxClaimId ?? `st_${randomUUID().slice(0, 8)}`,
    text,
    images,
    files,
    seq: pCtx.nextAdmissionSeq(),
    queuedAt: Date.now(),
  };
  const alreadyClaimed = pCtx.inbox.hasClaimedFollowUp(claim.id);
  if (!alreadyClaimed) {
    pCtx.inbox.claimFollowUp(claim);
  }
  if (!alreadyClaimed) {
    try {
      pCtx.persistInbox();
    } catch {
      pCtx.inbox.dropClaimedFollowUp(claim.id);
      opts?.onAccepted?.("rejected");
      return "rejected" as const;
    }
  }

  const admissionCancelEpoch = pState.cancelEpoch;
  try {
    const preparation = await prepareInputForAdmission(pMut, pCaps, pOps, pCtx, text, images, files, opts?.preparedFiles);
    if (preparation.kind === "rejected") {
      settleClaimedFollowUp(pCtx, claim, { treatAsConsumed: true });
      opts?.onAccepted?.("rejected");
      return "rejected" as const;
    }
    if (preparation.kind === "failed") {
      claim.preparationFailed = true;
      settleClaimedFollowUp(pCtx, claim, { treatAsConsumed: false });
      opts?.onAccepted?.("queued");
      return "queued" as const;
    }
    const prepared = {
      text: preparation.text,
      ...(preparation.images?.length ? { images: preparation.images } : {}),
      savedFiles: preparation.savedFiles,
    };
    if (pState.cancelEpoch !== admissionCancelEpoch) {
      // The turn this steer was preparing for was cancelled underneath it.
      // It cannot join a successor run as a correction, and cancellation is
      // not approval to execute it by itself; park the already-prepared input.
      const parked = convertClaimedFollowUpToFollowUp(pCtx, claim.id, prepared);
      const result = parked ? ("queued" as const) : ("rejected" as const);
      opts?.onAccepted?.(result);
      return result;
    }
    const ok = convertClaimedFollowUpToSteer(pCtx, claim.id, prepared, {
      interrupt: delivery === "interrupt" && pCtx.turns.isBusy(),
    });
    if (ok && !pCtx.turns.isBusy()) {
      // Pre-admission race: the turn ended while hooks/uploads were running.
      // Liveness is re-checked after preparation precisely so this race is
      // caught: convert the unconsumed steer back into queued follow-ups and
      // drain them — the input becomes next-turn work and starts immediately.
      convertUnconsumedSteeringToFollowUps(pCtx);
      void pOps.drainFollowUps();
      opts?.onAccepted?.("started");
      return "started" as const;
    }
    const result = ok ? ("steered" as const) : ("rejected" as const);
    opts?.onAccepted?.(result);
    return result;
  } catch {
    // Preparation failed before the steer lane accepted the input. Put the
    // raw input back into FIFO so it is retried as normal next-turn work
    // instead of silently vanishing or bypassing hooks.
    settleClaimedFollowUp(pCtx, claim, { treatAsConsumed: false });
    opts?.onAccepted?.("queued");
    return "queued" as const;
  }
}

export async function admitQueueLane(
  pState: PromptStateSlice,
  pMut: PromptMutationsSlice,
  pCaps: PromptCapabilitiesSlice,
  pOps: PromptOperationsSlice,
  pCtx: PromptSessionSlice,
  pDomains: PromptDomainsSlice,
  text: string,
  images: ImageAttachment[] | undefined,
  files: PromptFile[] | undefined,
  opts: PromptOptions | undefined,
  cancellationCleanupInProgress: boolean,
): Promise<PromptAdmission | null> {
  const isFreshInput = opts?.resume !== true && !opts?.inboxItemId;
  const delivery = opts?.delivery ?? "auto";
  if (!(isFreshInput && (delivery === "queue" || pCtx.turns.isBusy() || pCtx.inbox.followUpCount() > 0))) {
    return null;
  }
  if (files?.length && validateUploads(files) !== null) {
    opts?.onAccepted?.("rejected");
    return "rejected";
  }
  const admissionCancelEpoch = pState.cancelEpoch;
  const queued = pDomains.followups.enqueueFollowUp({
    text,
    images,
    files,
    preparing: true,
  });
  const preparation = await prepareInputForAdmission(pMut, pCaps, pOps, pCtx, text, images, files);
  if (preparation.kind === "rejected") {
    removeFollowUp(pCtx, queued.id);
    opts?.onAccepted?.("rejected");
    return "rejected";
  }
  if (!pCtx.inbox.hasFollowUp(queued.id)) {
    opts?.onAccepted?.("rejected");
    return "rejected";
  }
  finishFollowUpPreparation(
    pCtx,
    queued.id,
    text,
    preparation.kind === "ready"
      ? {
          text: preparation.text,
          ...(preparation.images?.length ? { images: preparation.images } : {}),
          savedFiles: preparation.savedFiles,
        }
      : null,
  );
  const crossedCancellation = pState.cancelEpoch !== admissionCancelEpoch;
  if (cancellationCleanupInProgress && !crossedCancellation) pCtx.setWakeAfterCancel(true);
  // A fresh waking input does not bypass work that was admitted earlier.
  // When the session is idle, submitting it is the wake that starts the
  // restored queue in FIFO order; the new input stays behind that work.
  if (!pCtx.turns.isBusy() && !crossedCancellation) void pOps.drainFollowUps();
  opts?.onAccepted?.("queued");
  return "queued";
}
