// Mid-run steering and follow-up queue.

import { randomUUID } from "node:crypto";
import type { ImageAttachment, PromptFile, SavedUpload } from "@codepilot/contracts/blocks.js";
import type { Event, FollowUpItem } from "@codepilot/contracts/events.js";
import type { PromptSessionSlice } from "./promptGroups.js";

/** A queued mid-run steering message. User items enter the transcript; system
 * notices inject into runtime context. `delivery` `"steer"` is this turn,
 * `"followup"` is the next top-level turn. */
export interface SteeringItem {
  /** Stable id for durable-inbox reconciliation. Absent only in legacy callers. */
  id?: string | undefined;
  source: "user" | "system";
  text: string;
  /** Vision payload admitted with the steer. */
  images?: ImageAttachment[] | undefined;
  /** Uploads already materialized into project state before admission. */
  savedFiles?: SavedUpload[] | undefined;
  /** Per-session monotonic admission sequence; see `FollowUpItem.seq`. */
  seq?: number | undefined;
  delivery: "steer" | "followup";
}

/** A user steering item claimed by the agent loop but not yet proven consumed. */
export interface ClaimedSteeringItem extends SteeringItem {
  id: string;
  claimedAt: number;
}

export type SteerHost = PromptSessionSlice;

/**
 * Queue a mid-run steering message. It is injected as a user message at the
 * next turn boundary — after the in-flight model stream finishes and after any
 * already-planned tool batch completes — so a correction never aborts the
 * current step or marks remaining tools as interrupted. Safe while a prompt is
 * running or idle; messages queued while idle are prepended to the next
 * prompt's transcript.
 */
export function steer(
  host: SteerHost,
  text: string,
  images?: ImageAttachment[],
  savedFiles?: SavedUpload[],
  opts?: { interrupt?: boolean | undefined },
): "steered" | "rejected" {
  if (text.trim().length === 0 && (images?.length ?? 0) === 0 && (savedFiles?.length ?? 0) === 0) return "rejected";
  host.inbox.pushSteer({
    id: `st_${randomUUID().slice(0, 8)}`,
    source: "user",
    text,
    ...(images?.length ? { images } : {}),
    ...(savedFiles?.length ? { savedFiles } : {}),
    delivery: "steer",
  });
  host.persistInbox();
  // Default lane discipline: do not abort the in-flight provider stream —
  // waiting for the current step keeps tool batches intact and avoids
  // "interrupted before this tool started". An explicit interrupt cuts the
  // stream instead; the step-outcome steer path keeps partial text, finishes
  // started tools and stubs the rest, so the correction is answered inside
  // the same run rather than after it.
  if (opts?.interrupt) host.inbox.abortSteer();
  return "steered";
}

/** Move a durable pre-processing claim into the steering lane after input
 * hooks and attachment preparation succeed. The item id is preserved so the
 * transcript write can consume the same inbox identity. */
export function convertClaimedFollowUpToSteer(
  host: SteerHost,
  itemId: string,
  prepared: {
    text: string;
    images?: ImageAttachment[] | undefined;
    savedFiles?: SavedUpload[] | undefined;
  },
  opts?: { interrupt?: boolean | undefined },
): boolean {
  const claim = host.inbox.takeClaimedFollowUp(itemId);
  if (!claim) return false;
  const item: SteeringItem = {
    id: itemId,
    source: "user",
    text: prepared.text,
    ...(prepared.images?.length ? { images: prepared.images } : {}),
    ...(prepared.savedFiles?.length ? { savedFiles: prepared.savedFiles } : {}),
    ...(claim.seq !== undefined ? { seq: claim.seq } : {}),
    delivery: "steer",
  };
  // Concurrent admissions prepare asynchronously, so completion order does not
  // match submission order. The lane is consumed in lane order at step
  // boundaries; insert by admission seq so corrections reach the model in the
  // order the user submitted them (enqueue sequence, splice order).
  host.inbox.insertSteerBySeq(item);
  host.persistInbox();
  // Interrupt mode cuts the in-flight provider stream so the steer is answered
  // now rather than after the current step. Started tools still finish and
  // write real results; unstarted calls are stubbed by the step-outcome steer
  // path, and the queue drain turns the message into the next user turn
  // inside the same run.
  if (opts?.interrupt) host.inbox.abortSteer();
  return true;
}

/** Move a prepared claim directly into next-turn input when its intended turn
 * was cancelled while hooks/uploads were still running. The input keeps steer
 * priority ahead of ordinary queued work but is not preprocessed again. */
export function convertClaimedFollowUpToFollowUp(
  host: SteerHost,
  itemId: string,
  prepared: {
    text: string;
    images?: ImageAttachment[] | undefined;
    savedFiles?: SavedUpload[] | undefined;
  },
): boolean {
  const claim = host.inbox.takeClaimedFollowUp(itemId);
  if (!claim) return false;
  host.inbox.unshiftFollowUp({
    id: itemId,
    text: claim.text,
    ...(claim.images?.length ? { images: claim.images } : {}),
    ...(claim.files?.length ? { files: claim.files } : {}),
    ...(prepared.savedFiles?.length ? { savedFiles: prepared.savedFiles } : {}),
    prepared: true,
    preparedText: prepared.text,
    ...(prepared.images?.length ? { preparedImages: prepared.images } : {}),
    ...(claim.seq !== undefined ? { seq: claim.seq } : {}),
    queuedAt: claim.queuedAt,
  });
  host.persistInbox();
  emitFollowUp(host, "queued");
  return true;
}

/** Snapshot of prompts waiting to run after the current busy turn. */
export function listFollowUps(host: SteerHost): FollowUpItem[] {
  return [...host.inbox.listFollowUps()];
}

/**
 * Enqueue a prompt to run after the current busy turn. Emits a `followup`
 * event for UIs. While idle it stays parked until a waking prompt or an
 * explicit send-now operation drains the queue.
 */
export function enqueueFollowUp(
  host: SteerHost,
  opts: {
    text: string;
    images?: ImageAttachment[] | undefined;
    files?: PromptFile[] | undefined;
    preparing?: true | undefined;
  },
): FollowUpItem {
  const item: FollowUpItem = {
    id: `fu_${randomUUID().slice(0, 8)}`,
    text: opts.text,
    images: opts.images,
    files: opts.files,
    ...(opts.preparing === true ? { preparing: true as const } : {}),
    seq: host.nextAdmissionSeq(),
    queuedAt: Date.now(),
  };
  host.inbox.pushFollowUp(item);
  host.persistInbox();
  emitFollowUp(host, "queued");
  return item;
}

export function finishFollowUpPreparation(
  host: SteerHost,
  id: string,
  expectedRawText: string,
  prepared: {
    text: string;
    images?: ImageAttachment[] | undefined;
    savedFiles?: SavedUpload[] | undefined;
  } | null,
): boolean {
  if (!host.inbox.finishFollowUpPreparation(id, expectedRawText, prepared)) return false;
  host.persistInbox();
  emitFollowUp(host, "updated");
  return true;
}

/** Remove one queued follow-up by id. Returns true if it was present. */
export function removeFollowUp(host: SteerHost, id: string): boolean {
  if (!host.inbox.removeFollowUp(id)) return false;
  host.persistInbox();
  emitFollowUp(host, "removed");
  return true;
}

/** Replace the text of a queued follow-up. Returns true if it was present
 * and the new text is non-empty after trim. */
export function updateFollowUp(host: SteerHost, id: string, text: string): boolean {
  const next = text.trim();
  if (next === "") return false;
  const item = host.inbox.findFollowUp(id);
  if (!item) return false;
  if (item.text === next) return true;
  if (!host.inbox.updateFollowUpText(id, next)) return false;
  host.persistInbox();
  emitFollowUp(host, "updated");
  return true;
}

/**
 * Take a queued follow-up and inject it into the current run (steer),
 * without cancelling. The queued inbox identity is transferred into the same
 * durable claim path used by direct steers, so hooks and attachment uploads
 * run before admission and a crash cannot leave both a queued and steered
 * copy. When idle, starts a normal prompt.
 */
export async function sendFollowUpNow(host: SteerHost, id: string): Promise<"steered" | "started" | "queued" | "rejected" | false> {
  const idx = host.inbox.followUpIndex(id);
  if (idx < 0) return false;
  if (host.inbox.peekFollowUps()[idx]?.preparing === true) return "queued";
  if (host.turns.isBusy() && host.lifecycle.isCancelling()) return "queued";
  const item = host.inbox.takeFollowUpAt(idx);
  if (!item) return false;
  try {
    claimFollowUp(host, item);
  } catch (err) {
    host.inbox.dropClaimedFollowUp(item.id);
    host.inbox.insertFollowUpAt(idx, item);
    host.persistInbox();
    throw err;
  }
  emitFollowUp(host, "removed");

  if (host.turns.isBusy()) {
    if (item.prepared === true) {
      return convertClaimedFollowUpToSteer(host, item.id, {
        text: item.preparedText ?? item.text,
        images: item.preparedImages ?? item.images,
        savedFiles: item.savedFiles,
      })
        ? "steered"
        : "rejected";
    }
    try {
      return (await host.turns.prompt(item.text, item.images, item.files, {
        delivery: "steer",
        existingInboxClaimId: item.id,
        ...(item.savedFiles !== undefined ? { preparedFiles: item.savedFiles } : {}),
      })) as "steered" | "started" | "queued" | "rejected";
    } catch (err) {
      settleClaimedFollowUp(host, item, { treatAsConsumed: false });
      throw err;
    }
  }

  void runClaimedFollowUp(host, item).catch(() => undefined);
  return "started";
}

/** Convert user steers that missed the end of their active run into prepared
 * next-turn input. The input has already passed hooks and upload/materialization,
 * so it must not be preprocessed a second time; it keeps steer priority by
 * leading the ordinary follow-up FIFO. */
export function convertUnconsumedSteeringToFollowUps(host: SteerHost): number {
  const late = host.inbox.takeUserSteering();
  if (late.length === 0) return 0;
  const now = Date.now();
  const items: FollowUpItem[] = late.map((item) => ({
    id: item.id ?? `st_${randomUUID().slice(0, 8)}`,
    text: item.text,
    ...(item.images?.length ? { images: item.images } : {}),
    ...(item.savedFiles?.length ? { savedFiles: item.savedFiles } : {}),
    prepared: true,
    preparedText: item.text,
    ...(item.images?.length ? { preparedImages: item.images } : {}),
    ...(item.seq !== undefined ? { seq: item.seq } : {}),
    queuedAt: now,
  }));
  host.inbox.unshiftFollowUps(items);
  host.persistInbox();
  emitFollowUp(host, "queued");
  return items.length;
}

/** Drop every queued follow-up. */
export function clearFollowUps(host: SteerHost): void {
  if (!host.inbox.clearFollowUps()) return;
  host.persistInbox();
  emitFollowUp(host, "cleared");
}

export function emitFollowUp(host: SteerHost, action: "queued" | "removed" | "cleared" | "started" | "updated"): void {
  const ev: Event = {
    type: "followup",
    action,
    items: listFollowUps(host),
  };
  host.notify(ev);
}

/** Move user steering items into the claimed sidecar partition before the loop consumes them. */
export function claimSteeringItems(host: SteerHost, items: readonly SteeringItem[]): void {
  for (const item of items) {
    if (item.source !== "user") continue;
    item.id = item.id ?? `st_${randomUUID().slice(0, 8)}`;
  }
  host.inbox.claimSteering(items);
}

/** Acknowledge user steers whose transcript writes are durable. */
export function confirmSteeringConsumed(host: SteerHost, ids: readonly string[]): void {
  if (host.inbox.confirmSteering(ids)) host.persistInbox();
}

/** Release unacknowledged user steers back to the pending queue after an emit failure. */
export function releaseSteeringClaims(host: SteerHost, ids: readonly string[]): void {
  host.inbox.releaseSteering(ids);
  if (ids.length > 0) host.persistInbox();
}

function claimFollowUp(host: SteerHost, item: FollowUpItem): void {
  host.inbox.claimFollowUp(item);
  host.persistInbox();
}

type ClaimedFollowUpHost = SteerHost;

export function settleClaimedFollowUp(host: ClaimedFollowUpHost, item: FollowUpItem, opts?: { treatAsConsumed?: boolean | undefined }): boolean {
  host.inbox.dropClaimedFollowUp(item.id);
  const consumed = opts?.treatAsConsumed === true || host.hasUserEventForInboxItem(item.id);
  // If preprocessing never reached the authoritative user event, the input was
  // not consumed. Put it back at the front instead of acknowledging the claim.
  if (!consumed && !host.inbox.hasFollowUp(item.id)) {
    host.inbox.unshiftFollowUp(item);
  }
  host.persistInbox();
  return consumed;
}

export function drainAfterCancelIfWoken(host: SteerHost, drain: () => void): void {
  if (host.inbox.isDraining()) return;
  convertUnconsumedSteeringToFollowUps(host);
  if (!host.wakeAfterCancel) return;
  host.setWakeAfterCancel(false);
  drain();
}

async function runClaimedFollowUp(host: SteerHost, item: FollowUpItem): Promise<boolean> {
  let consumedByRejection = false;
  const prepared = item.prepared === true;
  try {
    await host.turns.prompt(
      prepared ? (item.preparedText ?? item.text) : item.text,
      prepared ? (item.preparedImages ?? item.images) : item.images,
      item.files,
      {
        inboxItemId: item.id,
        ...(prepared ? { prepared: true } : {}),
        ...(item.savedFiles !== undefined ? { preparedFiles: item.savedFiles } : {}),
        markInputConsumed: () => {
          consumedByRejection = true;
        },
        markPreparationFailed: () => {
          item.preparationFailed = true;
        },
      },
    );
    const consumed = settleClaimedFollowUp(host, item, {
      treatAsConsumed: consumedByRejection,
    });
    if (host.lastTurnAborted) drainAfterCancelIfWoken(host, () => void drainFollowUps(host));
    else if (consumed && !host.turns.isBusy()) convertUnconsumedSteeringToFollowUps(host);
    return consumed;
  } catch (err) {
    const consumed = settleClaimedFollowUp(host, item, {
      treatAsConsumed: consumedByRejection,
    });
    if (consumed && !host.turns.isBusy() && !host.lastTurnAborted) convertUnconsumedSteeringToFollowUps(host);
    throw err;
  }
}

/**
 * Start the next follow-up if idle. Called from `prompt()`'s finally and
 * after remove/clear when appropriate. Never overlaps a busy run.
 */
export async function drainFollowUps(host: SteerHost): Promise<void> {
  if (host.disposed || host.inbox.isDraining() || host.turns.isBusy()) return;
  if (host.inbox.followUpCount() === 0) return;
  if (!host.inbox.beginDrain()) return;
  try {
    while (!host.disposed && !host.turns.isBusy() && host.inbox.followUpCount() > 0) {
      const next = host.inbox.firstFollowUp()!;
      if (next.preparing === true) break;
      host.inbox.shiftFollowUp();
      claimFollowUp(host, next);
      emitFollowUp(host, "started");
      let consumed = false;
      try {
        consumed = await runClaimedFollowUp(host, next);
      } catch {
        // A background drain has no caller to receive a rejection. The durable
        // inbox item has already been settled or requeued by runClaimedFollowUp;
        // stop this drain instead of spinning or crashing the process.
        break;
      }
      // A failed preprocessing path requeues the item. Do not spin on it
      // inside the same drain; the next explicit prompt/edit can retry it.
      // User cancellation parks the rest of the queue too: stopping the
      // current turn is not an implicit approval to start later user input.
      if (!consumed || host.lastTurnAborted) break;
    }
  } finally {
    host.inbox.endDrain();
    if (!host.disposed && !host.turns.isBusy()) {
      drainAfterCancelIfWoken(host, () => void drainFollowUps(host));
    }
  }
}

/**
 * Queue an ephemeral engine-generated notice for the model's next turn. Unlike
 * {@link steer}, this is NOT persisted as a user message: it rides in the
 * per-turn runtime_context (like the plan-stall notice), so a system notice can
 * never be mistaken for — or impersonate — human input. Use this only for
 * notices that may be lost on restart; durable completion evidence uses
 * system_notice events instead.
 */
export function steerSystem(host: SteerHost, text: string): void {
  if (text.trim().length === 0) return;
  host.inbox.pushSteer({ source: "system", text, delivery: "steer" });
}
