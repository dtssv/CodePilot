// Mid-run steering and follow-up queue. Extracted from Session (move-only split).

import { randomUUID } from "node:crypto";
import type { ClaimedFollowUpItem, Event, FollowUpItem, ImageAttachment, PromptFile, SavedUpload } from "../types.js";

/** A queued mid-run steering message. See `steeringQueue`. */
export interface SteeringItem {
  /** Stable id for durable-inbox reconciliation. Absent only in legacy callers. */
  id?: string;
  source: "user" | "system";
  text: string;
  /** Vision payload admitted with the steer. */
  images?: ImageAttachment[];
  /** Uploads already materialized into project state before admission. */
  savedFiles?: SavedUpload[];
  /** Per-session monotonic admission sequence; see `FollowUpItem.seq`. */
  seq?: number;
  delivery: "steer" | "followup";
}

/** A user steering item claimed by the agent loop but not yet proven consumed. */
export interface ClaimedSteeringItem extends SteeringItem {
  id: string;
  claimedAt: number;
}

export type SteerHost = {
  disposed: boolean;
  drainingFollowUps: boolean;
  steeringQueue: SteeringItem[];
  steerController: AbortController | null;
  followUpQueue: FollowUpItem[];
  claimedFollowUps: ClaimedFollowUpItem[];
  claimedSteering: ClaimedSteeringItem[];
  /** Whether the most recent execution attempt ended through user cancellation. */
  lastTurnAborted: boolean;
  /** Fresh input arrived while cancellation cleanup was still in progress. */
  wakeAfterCancel: boolean;
  isBusy(): boolean;
  isCancelling(): boolean;
  /** Per-session monotonic admission sequence counter (inbox write order). */
  nextAdmissionSeq(): number;
  prompt(
    text: string,
    images?: ImageAttachment[],
    files?: PromptFile[],
    opts?: {
      inboxItemId?: string;
      delivery?: "auto" | "queue" | "steer";
      existingInboxClaimId?: string;
      markInputConsumed?: () => void;
      markPreparationFailed?: () => void;
      prepared?: boolean;
      preparedFiles?: SavedUpload[];
    },
  ): Promise<unknown>;
  hasUserEventForInboxItem(id: string): boolean;
  notify(e: Event): void;
  /** Persist pending steers/follow-ups synchronously before the mutator returns. */
  persistInbox(): void;
};

/**
 * Queue a mid-run steering message. It is injected as a user message at the
 * next turn boundary — after the in-flight model stream finishes and after any
 * already-planned tool batch completes — so a correction never aborts the
 * current step or marks remaining tools as interrupted. Safe while a prompt is
 * running or idle; messages queued while idle are prepended to the next
 * prompt's transcript.
 */
export function steer(
  host: Pick<SteerHost, "steeringQueue" | "persistInbox" | "steerController">,
  text: string,
  images?: ImageAttachment[],
  savedFiles?: SavedUpload[],
  opts?: { interrupt?: boolean },
): "steered" | "rejected" {
  if (text.trim().length === 0 && (images?.length ?? 0) === 0 && (savedFiles?.length ?? 0) === 0) return "rejected";
  host.steeringQueue.push({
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
  if (opts?.interrupt) host.steerController?.abort();
  return "steered";
}

/** Move a durable pre-processing claim into the steering lane after input
 * hooks and attachment preparation succeed. The item id is preserved so the
 * transcript write can consume the same inbox identity. */
export function convertClaimedFollowUpToSteer(
  host: Pick<SteerHost, "claimedFollowUps" | "steeringQueue" | "persistInbox" | "steerController">,
  itemId: string,
  prepared: { text: string; images?: ImageAttachment[]; savedFiles?: SavedUpload[] },
  opts?: { interrupt?: boolean },
): boolean {
  const idx = host.claimedFollowUps.findIndex((x) => x.id === itemId);
  if (idx < 0) return false;
  const [claim] = host.claimedFollowUps.splice(idx, 1);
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
  let insertAt = host.steeringQueue.length;
  if (item.seq !== undefined) {
    const before = host.steeringQueue.findIndex(
      (x) => x.seq !== undefined && x.seq > (item.seq as number),
    );
    if (before >= 0) insertAt = before;
  }
  host.steeringQueue.splice(insertAt, 0, item);
  host.persistInbox();
  // Interrupt mode cuts the in-flight provider stream so the steer is answered
  // now rather than after the current step. Started tools still finish and
  // write real results; unstarted calls are stubbed by the step-outcome steer
  // path, and the queue drain turns the message into the next user turn
  // inside the same run.
  if (opts?.interrupt) host.steerController?.abort();
  return true;
}

/** Move a prepared claim directly into next-turn input when its intended turn
 * was cancelled while hooks/uploads were still running. The input keeps steer
 * priority ahead of ordinary queued work but is not preprocessed again. */
export function convertClaimedFollowUpToFollowUp(
  host: Pick<SteerHost, "claimedFollowUps" | "followUpQueue" | "persistInbox" | "notify">,
  itemId: string,
  prepared: { text: string; images?: ImageAttachment[]; savedFiles?: SavedUpload[] },
): boolean {
  const idx = host.claimedFollowUps.findIndex((x) => x.id === itemId);
  if (idx < 0) return false;
  const [claim] = host.claimedFollowUps.splice(idx, 1);
  if (!claim) return false;
  host.followUpQueue.unshift({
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
export function listFollowUps(host: Pick<SteerHost, "followUpQueue">): FollowUpItem[] {
  return host.followUpQueue.map((item) => ({ ...item }));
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
    images?: ImageAttachment[];
    files?: PromptFile[];
    preparing?: true;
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
  host.followUpQueue.push(item);
  host.persistInbox();
  emitFollowUp(host, "queued");
  return item;
}

export function finishFollowUpPreparation(
  host: Pick<SteerHost, "followUpQueue" | "persistInbox" | "notify">,
  id: string,
  expectedRawText: string,
  prepared: { text: string; images?: ImageAttachment[]; savedFiles?: SavedUpload[] } | null,
): boolean {
  const item = host.followUpQueue.find((x) => x.id === id);
  if (!item) return false;
  delete item.preparing;
  if (prepared === null) {
    // The admission-time attempt counts toward the bounded retry budget; the
    // execution-time retry is the input's last one before it is consumed.
    item.preparationFailed = true;
  }
  if (prepared !== null && item.text === expectedRawText) {
    item.prepared = true;
    item.preparedText = prepared.text;
    if (prepared.images?.length) item.preparedImages = prepared.images;
    else delete item.preparedImages;
    if (prepared.savedFiles?.length) item.savedFiles = prepared.savedFiles;
    else delete item.savedFiles;
  }
  host.persistInbox();
  emitFollowUp(host, "updated");
  return true;
}

/** Remove one queued follow-up by id. Returns true if it was present. */
export function removeFollowUp(host: Pick<SteerHost, "followUpQueue" | "persistInbox" | "notify">, id: string): boolean {
  const before = host.followUpQueue.length;
  host.followUpQueue = host.followUpQueue.filter((item) => item.id !== id);
  if (host.followUpQueue.length === before) return false;
  host.persistInbox();
  emitFollowUp(host, "removed");
  return true;
}

/** Replace the text of a queued follow-up. Returns true if it was present
 * and the new text is non-empty after trim. */
export function updateFollowUp(host: SteerHost, id: string, text: string): boolean {
  const next = text.trim();
  if (next === "") return false;
  const item = host.followUpQueue.find((x) => x.id === id);
  if (!item) return false;
  if (item.text === next) return true;
  item.text = next;
  delete item.prepared;
  delete item.preparedText;
  delete item.preparedImages;
  delete item.preparationFailed;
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
export async function sendFollowUpNow(
  host: SteerHost,
  id: string,
): Promise<"steered" | "started" | "queued" | "rejected" | false> {
  const idx = host.followUpQueue.findIndex((x) => x.id === id);
  if (idx < 0) return false;
  if (host.followUpQueue[idx]?.preparing === true) return "queued";
  if (host.isBusy() && host.isCancelling()) return "queued";
  const [item] = host.followUpQueue.splice(idx, 1);
  if (!item) return false;
  try {
    claimFollowUp(host, item);
  } catch (err) {
    host.claimedFollowUps = host.claimedFollowUps.filter((x) => x.id !== item.id);
    host.followUpQueue.splice(idx, 0, item);
    host.persistInbox();
    throw err;
  }
  emitFollowUp(host, "removed");

  if (host.isBusy()) {
    if (item.prepared === true) {
      return convertClaimedFollowUpToSteer(host, item.id, {
        text: item.preparedText ?? item.text,
        images: item.preparedImages ?? item.images,
        savedFiles: item.savedFiles,
      }) ? "steered" : "rejected";
    }
    try {
      return (await host.prompt(item.text, item.images, item.files, {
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
export function convertUnconsumedSteeringToFollowUps(
  host: Pick<SteerHost, "steeringQueue" | "followUpQueue" | "persistInbox" | "notify">,
): number {
  const late = host.steeringQueue.filter((i) => i.source === "user");
  if (late.length === 0) return 0;
  host.steeringQueue = host.steeringQueue.filter((i) => i.source !== "user");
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
  host.followUpQueue.unshift(...items);
  host.persistInbox();
  emitFollowUp(host, "queued");
  return items.length;
}

/** Drop every queued follow-up. */
export function clearFollowUps(host: SteerHost): void {
  if (host.followUpQueue.length === 0) return;
  host.followUpQueue = [];
  host.persistInbox();
  emitFollowUp(host, "cleared");
}

export function emitFollowUp(
  host: Pick<SteerHost, "followUpQueue" | "notify">,
  action: "queued" | "removed" | "cleared" | "started" | "updated",
): void {
  const ev: Event = {
    type: "followup",
    action,
    items: listFollowUps(host),
  };
  host.notify(ev);
}

/** Move user steering items into the claimed sidecar partition before the loop consumes them. */
export function claimSteeringItems(host: Pick<SteerHost, "steeringQueue" | "claimedSteering" | "persistInbox">, items: readonly SteeringItem[]): void {
  const now = Date.now();
  for (const item of items) {
    if (item.source !== "user") continue;
    const id = item.id ?? `st_${randomUUID().slice(0, 8)}`;
    item.id = id;
    host.claimedSteering.push({ ...item, id, claimedAt: now });
  }
}

/** Acknowledge user steers whose transcript writes are durable. */
export function confirmSteeringConsumed(host: Pick<SteerHost, "claimedSteering" | "persistInbox">, ids: readonly string[]): void {
  if (ids.length === 0) return;
  const done = new Set(ids);
  const before = host.claimedSteering.length;
  host.claimedSteering = host.claimedSteering.filter((i) => !done.has(i.id));
  if (host.claimedSteering.length !== before) host.persistInbox();
}

/** Release unacknowledged user steers back to the pending queue after an emit failure. */
export function releaseSteeringClaims(host: Pick<SteerHost, "steeringQueue" | "claimedSteering" | "persistInbox">, ids: readonly string[]): void {
  for (const id of [...ids].reverse()) {
    const idx = host.claimedSteering.findIndex((i) => i.id === id);
    if (idx < 0) continue;
    const [claimed] = host.claimedSteering.splice(idx, 1);
    if (!claimed) continue;
    const { claimedAt: _claimedAt, ...queued } = claimed;
    if (!host.steeringQueue.some((i) => i.id === id)) host.steeringQueue.unshift(queued);
  }
  if (ids.length > 0) host.persistInbox();
}

function claimFollowUp(host: SteerHost, item: FollowUpItem): void {
  host.claimedFollowUps.push({ ...item, claimedAt: Date.now() });
  host.persistInbox();
}

type ClaimedFollowUpHost = Pick<
  SteerHost,
  "claimedFollowUps" | "followUpQueue" | "persistInbox" | "hasUserEventForInboxItem"
>;

export function settleClaimedFollowUp(
  host: ClaimedFollowUpHost,
  item: FollowUpItem,
  opts?: { treatAsConsumed?: boolean },
): boolean {
  host.claimedFollowUps = host.claimedFollowUps.filter((x) => x.id !== item.id);
  const consumed = opts?.treatAsConsumed === true || host.hasUserEventForInboxItem(item.id);
  // If preprocessing never reached the authoritative user event, the input was
  // not consumed. Put it back at the front instead of acknowledging the claim.
  if (!consumed && !host.followUpQueue.some((x) => x.id === item.id)) {
    host.followUpQueue.unshift(item);
  }
  host.persistInbox();
  return consumed;
}

export function drainAfterCancelIfWoken(
  host: Pick<SteerHost, "wakeAfterCancel" | "drainingFollowUps" | "steeringQueue" | "followUpQueue" | "persistInbox" | "notify">,
  drain: () => void,
): void {
  if (host.drainingFollowUps) return;
  convertUnconsumedSteeringToFollowUps(host);
  if (!host.wakeAfterCancel) return;
  host.wakeAfterCancel = false;
  drain();
}

async function runClaimedFollowUp(host: SteerHost, item: FollowUpItem): Promise<boolean> {
  let consumedByRejection = false;
  const prepared = item.prepared === true;
  try {
    await host.prompt(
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
    const consumed = settleClaimedFollowUp(host, item, { treatAsConsumed: consumedByRejection });
    if (host.lastTurnAborted) drainAfterCancelIfWoken(host, () => void drainFollowUps(host));
    else if (consumed && !host.isBusy()) convertUnconsumedSteeringToFollowUps(host);
    return consumed;
  } catch (err) {
    const consumed = settleClaimedFollowUp(host, item, { treatAsConsumed: consumedByRejection });
    if (consumed && !host.isBusy() && !host.lastTurnAborted) convertUnconsumedSteeringToFollowUps(host);
    throw err;
  }
}

/**
 * Start the next follow-up if idle. Called from `prompt()`'s finally and
 * after remove/clear when appropriate. Never overlaps a busy run.
 */
export async function drainFollowUps(host: SteerHost): Promise<void> {
  if (host.disposed || host.drainingFollowUps || host.isBusy()) return;
  if (host.followUpQueue.length === 0) return;
  host.drainingFollowUps = true;
  try {
    while (!host.disposed && !host.isBusy() && host.followUpQueue.length > 0) {
      const next = host.followUpQueue[0]!;
      if (next.preparing === true) break;
      host.followUpQueue.shift();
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
    host.drainingFollowUps = false;
    if (!host.disposed && !host.isBusy()) {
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
  host.steeringQueue.push({ source: "system", text, delivery: "steer" });
}