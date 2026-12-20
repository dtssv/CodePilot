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
import { resolveSessionMcpReferences } from "../mcp/sessionBind.js";
import { extractDeliveryRootsFromText } from "@codepilot/paths/deliveryRoots.js";
import { resolveImageMentions } from "@codepilot/workspace/imageMentions.js";
import {
  convertClaimedFollowUpToFollowUp,
  convertClaimedFollowUpToSteer,
  convertUnconsumedSteeringToFollowUps,
  finishFollowUpPreparation,
  removeFollowUp,
  settleClaimedFollowUp,
} from "./session-steer.js";
import { validateUploads, materializeUploads } from "@codepilot/workspace/promptFiles.js";
import type { FollowUpItem } from "@codepilot/contracts/events.js";
import type { PromptHost, PromptOptions, PromptAdmission, InputPreparation } from "./session-prompt-types.js";
import { withRecoveryHint } from "@codepilot/contracts/errorRecovery.js";

async function prepareInputForAdmission(
  host: PromptHost,
  text: string,
  images?: ImageAttachment[],
  files?: PromptFile[],
  preparedFiles?: SavedUpload[],
): Promise<InputPreparation> {
  const promptHook = await host.hooks.runUserPromptSubmit(text).catch((): {
    action: "allow";
    rewrittenPrompt?: string;
    warnings: string[];
  } => ({ action: "allow", warnings: ["UserPromptSubmit hook threw; ignored"] }));
  if (promptHook.action === "block") {
    const ev: Event = withRecoveryHint({
      type: "error",
      message: `prompt blocked by UserPromptSubmit hook: ${promptHook.reason ?? "(no reason)"}`,
      recoverable: true,
    });
    host.events.push(ev);
    await host.persistEvent(ev).catch(() => undefined);
    host.notify(ev);
    return { kind: "rejected" };
  }

  try {
    let effectivePrompt = promptHook.rewrittenPrompt ?? text;
    await host.mcpReady.catch(() => null);
    effectivePrompt = await resolveSessionMcpReferences(host.mcp, effectivePrompt);
    const mentionedRoots = extractDeliveryRootsFromText(effectivePrompt, host.cwd);
    if (mentionedRoots.length > 0) {
      await host.grantSandboxForMentionedRoots(mentionedRoots).catch(() => undefined);
      await host.rebuildSystemPrompt({ scope: "volatile" }).catch(() => undefined);
    }
    const mentioned = await resolveImageMentions(effectivePrompt, host.cwd);
    if (mentioned.failures.length > 0) {
      const ev: Event = withRecoveryHint({
        type: "error",
        message: `could not attach image: ${mentioned.failures.join("; ")}`,
        recoverable: true,
      });
      host.events.push(ev);
      await host.persistEvent(ev).catch(() => undefined);
      host.notify(ev);
    }
    let savedFiles: SavedUpload[] = preparedFiles ?? [];
    if (files?.length && preparedFiles === undefined) {
      savedFiles = await materializeUploads(host.cwd, files);
    }
    if (!effectivePrompt.trim() && savedFiles.length > 0) {
      effectivePrompt = savedFiles.length === 1
        ? `Please look at the attached file (${savedFiles[0]!.name}).`
        : "Please look at the attached files.";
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
  host: PromptHost,
  text: string,
  images: ImageAttachment[] | undefined,
  files: PromptFile[] | undefined,
  opts: PromptOptions | undefined,
  cancellationInProgress: boolean,
): Promise<PromptAdmission | null> {
  const isFreshInput = opts?.resume !== true && !opts?.inboxItemId;
  const delivery = opts?.delivery ?? "auto";
  if (!(isFreshInput && (delivery === "steer" || delivery === "auto" || delivery === "interrupt") && host.turns.isBusy() && !cancellationInProgress)) {
    return null;
  }
    if (files?.length && validateUploads(files) !== null) {
      const existingClaim = host.claimedFollowUps.find((x) => x.id === opts?.existingInboxClaimId);
      if (existingClaim) settleClaimedFollowUp(host, existingClaim, { treatAsConsumed: true });
      opts?.onAccepted?.("rejected");
      return "rejected" as const;
    }
    // Admission is durable before input hooks / MCP expansion / upload
    // preparation. If the process dies here, restart reconciliation parks the
    // raw input as a follow-up rather than dropping it; once preparation
    // succeeds the same inbox id moves atomically into the steering lane.
    const claim: FollowUpItem = host.claimedFollowUps.find((x) => x.id === opts?.existingInboxClaimId) ?? {
      id: opts?.existingInboxClaimId ?? `st_${randomUUID().slice(0, 8)}`,
      text,
      images,
      files,
      seq: host.nextAdmissionSeq(),
      queuedAt: Date.now(),
    };
    const alreadyClaimed = host.claimedFollowUps.some((x) => x.id === claim.id);
    if (!alreadyClaimed) {
      host.claimedFollowUps.push({ ...claim, claimedAt: Date.now() });
    }
    if (!alreadyClaimed) {
      try {
        host.persistInbox();
      } catch {
        host.claimedFollowUps = host.claimedFollowUps.filter((x) => x.id !== claim.id);
        opts?.onAccepted?.("rejected");
        return "rejected" as const;
      }
    }

    const admissionCancelEpoch = host.cancelEpoch;
    try {
      const preparation = await prepareInputForAdmission(host, text, images, files, opts?.preparedFiles);
      if (preparation.kind === "rejected") {
        settleClaimedFollowUp(host, claim, { treatAsConsumed: true });
        opts?.onAccepted?.("rejected");
        return "rejected" as const;
      }
      if (preparation.kind === "failed") {
        claim.preparationFailed = true;
        settleClaimedFollowUp(host, claim, { treatAsConsumed: false });
        opts?.onAccepted?.("queued");
        return "queued" as const;
      }
      const prepared = {
        text: preparation.text,
        ...(preparation.images?.length ? { images: preparation.images } : {}),
        savedFiles: preparation.savedFiles,
      };
      if (host.cancelEpoch !== admissionCancelEpoch) {
        // The turn this steer was preparing for was cancelled underneath it.
        // It cannot join a successor run as a correction, and cancellation is
        // not approval to execute it by itself; park the already-prepared input.
        const parked = convertClaimedFollowUpToFollowUp(host, claim.id, prepared);
        const result = parked ? "queued" as const : "rejected" as const;
        opts?.onAccepted?.(result);
        return result;
      }
      const ok = convertClaimedFollowUpToSteer(host, claim.id, prepared, { interrupt: delivery === "interrupt" && host.turns.isBusy() });
      if (ok && !host.turns.isBusy()) {
        // Pre-admission race: the turn ended while hooks/uploads were running.
        // Liveness is re-checked after preparation precisely so this race is
        // caught: convert the unconsumed steer back into queued follow-ups and
        // drain them — the input becomes next-turn work and starts immediately.
        convertUnconsumedSteeringToFollowUps(host);
        void host.drainFollowUps();
        opts?.onAccepted?.("started");
        return "started" as const;
      }
      const result = ok ? "steered" as const : "rejected" as const;
      opts?.onAccepted?.(result);
      return result;
    } catch {
      // Preparation failed before the steer lane accepted the input. Put the
      // raw input back into FIFO so it is retried as normal next-turn work
      // instead of silently vanishing or bypassing hooks.
      settleClaimedFollowUp(host, claim, { treatAsConsumed: false });
      opts?.onAccepted?.("queued");
      return "queued" as const;
    }
}

export async function admitQueueLane(
  host: PromptHost,
  text: string,
  images: ImageAttachment[] | undefined,
  files: PromptFile[] | undefined,
  opts: PromptOptions | undefined,
  cancellationCleanupInProgress: boolean,
): Promise<PromptAdmission | null> {
  const isFreshInput = opts?.resume !== true && !opts?.inboxItemId;
  const delivery = opts?.delivery ?? "auto";
  if (!(isFreshInput && (delivery === "queue" || host.turns.isBusy() || host.followUpQueue.length > 0))) {
    return null;
  }
    if (files?.length && validateUploads(files) !== null) {
      opts?.onAccepted?.("rejected");
      return "rejected";
    }
    const admissionCancelEpoch = host.cancelEpoch;
    const queued = host.followups.enqueueFollowUp({ text, images, files, preparing: true });
    const preparation = await prepareInputForAdmission(host, text, images, files);
    if (preparation.kind === "rejected") {
      removeFollowUp(host, queued.id);
      opts?.onAccepted?.("rejected");
      return "rejected";
    }
    if (!host.followUpQueue.some((x) => x.id === queued.id)) {
      opts?.onAccepted?.("rejected");
      return "rejected";
    }
    finishFollowUpPreparation(host, queued.id, text, preparation.kind === "ready"
      ? {
        text: preparation.text,
        ...(preparation.images?.length ? { images: preparation.images } : {}),
        savedFiles: preparation.savedFiles,
      }
      : null);
    const crossedCancellation = host.cancelEpoch !== admissionCancelEpoch;
    if (cancellationCleanupInProgress && !crossedCancellation) host.wakeAfterCancel = true;
    // A fresh waking input does not bypass work that was admitted earlier.
    // When the session is idle, submitting it is the wake that starts the
    // restored queue in FIFO order; the new input stays behind that work.
    if (!host.turns.isBusy() && !crossedCancellation) void host.drainFollowUps();
    opts?.onAccepted?.("queued");
    return "queued";
}
