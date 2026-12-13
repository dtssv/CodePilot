// Durable session inbox: pending steers + follow-ups survive process restart.
// Sidecar next to the JSONL (not in the event log) so UI queue edits stay cheap
// and we do not append control noise to the transcript. 
// SessionInbox persistence model without requiring a DB.

import { emitFollowUp } from "./session-steer.js";
import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { readFile, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import type { ClaimedFollowUpItem, Event, FollowUpItem } from "@codepilot/contracts/events.js";
import type { ClaimedSteeringItem, SteeringItem } from "./session-steer.js";
import { inboxSidecarPath } from "@codepilot/session-store/paths.js";

interface SessionInboxState {
  version: 1;
  /** Monotonic sequence counter incremented on every inbox write. */
  inboxSeq?: number;
  /** Last persisted JSONL link id when this sidecar snapshot was written. */
  lastEventLinkId?: string;
  steering: SteeringItem[];
  followUps: FollowUpItem[];
  /** Follow-ups claimed by a runner, kept until their user event reaches JSONL. */
  claimedFollowUps: ClaimedFollowUpItem[];
  /** User steers claimed by the agent loop, kept until their user event reaches JSONL. */
  claimedSteering: ClaimedSteeringItem[];
}

const EMPTY: SessionInboxState = { version: 1, inboxSeq: 0, steering: [], followUps: [], claimedFollowUps: [], claimedSteering: [] };

export { inboxSidecarPath };

function validFollowUp(i: unknown): i is FollowUpItem {
  return (
    !!i &&
    typeof i === "object" &&
    typeof (i as FollowUpItem).id === "string" &&
    typeof (i as FollowUpItem).text === "string" &&
    typeof (i as FollowUpItem).queuedAt === "number"
  );
}

/** Load pending steers/follow-ups. Missing/corrupt → empty. System steers are
 * dropped on load (they are ephemeral runtime notices). */
export async function loadSessionInbox(id: string): Promise<SessionInboxState> {
  try {
    const raw = await readFile(inboxSidecarPath(id), "utf-8");
    const parsed = JSON.parse(raw) as Partial<SessionInboxState>;
    const steering = (Array.isArray(parsed.steering)
      ? parsed.steering.filter(
          (i): i is SteeringItem =>
            !!i &&
            typeof i === "object" &&
            (i.source === "user" || i.source === "system") &&
            typeof i.text === "string" &&
            (i.delivery === "steer" || i.delivery === "followup"),
        )
      : []
    );
    const followUps = Array.isArray(parsed.followUps)
      ? parsed.followUps.filter(validFollowUp)
      : [];
    const claimedFollowUps = Array.isArray(parsed.claimedFollowUps)
      ? parsed.claimedFollowUps.filter(
          (i): i is ClaimedFollowUpItem =>
            validFollowUp(i) && typeof (i as ClaimedFollowUpItem).claimedAt === "number",
        )
      : [];
    const claimedSteering = Array.isArray(parsed.claimedSteering)
      ? parsed.claimedSteering.filter(
          (i): i is ClaimedSteeringItem =>
            !!i &&
            typeof i === "object" &&
            typeof (i as ClaimedSteeringItem).id === "string" &&
            (i.source === "user" || i.source === "system") &&
            typeof i.text === "string" &&
            (i.delivery === "steer" || i.delivery === "followup") &&
            typeof (i as ClaimedSteeringItem).claimedAt === "number",
        )
      : [];
    return {
      version: 1,
      inboxSeq: typeof parsed.inboxSeq === "number" ? parsed.inboxSeq : 0,
      ...(typeof parsed.lastEventLinkId === "string" ? { lastEventLinkId: parsed.lastEventLinkId } : {}),
      // System notices are per-turn ephemeral — do not revive after restart.
      steering: steering.filter((i) => i.source === "user"),
      followUps,
      claimedFollowUps,
      claimedSteering,
    };
  } catch {
    return { ...EMPTY, steering: [], followUps: [], claimedFollowUps: [], claimedSteering: [] };
  }
}

interface InboxReconciliation {
  followUps: FollowUpItem[];
  claimedFollowUps: ClaimedFollowUpItem[];
  changed: boolean;
}

/**
 * Reconcile claimed follow-ups against the authoritative JSONL. A claimed item
 * whose user event carries the same inboxItemId was consumed before the crash;
 * drop the claim. Otherwise requeue it at the front so the input is not lost.
 */
export function reconcileClaimedFollowUps(
  state: SessionInboxState,
  persisted: readonly Event[],
): InboxReconciliation {
  const consumed = new Set<string>();
  for (const e of persisted) {
    if (e.type === "message" && e.role === "user" && e.inboxItemId) consumed.add(e.inboxItemId);
  }
  const requeued: FollowUpItem[] = [];
  for (const item of state.claimedFollowUps) {
    if (consumed.has(item.id)) continue;
    const { claimedAt: _claimedAt, ...queued } = item;
    requeued.push(queued);
  }
  const seen = new Set(requeued.map((i) => i.id));
  const followUps = [...requeued, ...state.followUps.filter((i) => !seen.has(i.id))];
  const changed =
    state.claimedFollowUps.length > 0 ||
    followUps.length !== state.followUps.length ||
    followUps.some((i, idx) => i.id !== state.followUps[idx]?.id);
  return { followUps, claimedFollowUps: [], changed };
}

interface SteeringReconciliation {
  steering: SteeringItem[];
  claimedSteering: ClaimedSteeringItem[];
  changed: boolean;
}

/** Reconcile claimed user steers against JSONL user events carrying inboxItemId. */
export function reconcileClaimedSteering(
  state: SessionInboxState,
  persisted: readonly Event[],
): SteeringReconciliation {
  const consumed = new Set<string>();
  for (const e of persisted) {
    if (e.type === "message" && e.role === "user" && e.inboxItemId) consumed.add(e.inboxItemId);
  }
  const requeued: SteeringItem[] = [];
  for (const item of state.claimedSteering) {
    if (consumed.has(item.id)) continue;
    const { claimedAt: _claimedAt, ...queued } = item;
    requeued.push(queued);
  }
  const seen = new Set(requeued.map((i) => i.id));
  const steering = [...requeued, ...state.steering.filter((i) => !i.id || !seen.has(i.id))];
  const changed =
    state.claimedSteering.length > 0 ||
    steering.length !== state.steering.length ||
    steering.some((i, idx) => i.id !== state.steering[idx]?.id);
  return { steering, claimedSteering: [], changed };
}

/** Return true when the sidecar snapshot was written against a different JSONL tail link id. */
export function isInboxOutOfSync(
  state: SessionInboxState,
  currentLinkId: string | undefined,
): boolean {
  if (!state.lastEventLinkId || !currentLinkId) return false;
  return state.lastEventLinkId !== currentLinkId;
}

function hasFollowUpContent(i: FollowUpItem): boolean {
  return i.text.trim().length > 0 || (i.images?.length ?? 0) > 0 || (i.files?.length ?? 0) > 0 || (i.savedFiles?.length ?? 0) > 0;
}

function hasSteeringContent(i: SteeringItem): boolean {
  return i.text.trim().length > 0 || (i.images?.length ?? 0) > 0 || (i.savedFiles?.length ?? 0) > 0;
}

function normalizedInboxState(state: {
  steering: SteeringItem[];
  followUps: FollowUpItem[];
  claimedFollowUps?: ClaimedFollowUpItem[];
  claimedSteering?: ClaimedSteeringItem[];
  inboxSeq?: number;
  lastEventLinkId?: string;
}): SessionInboxState | null {
  const steering = state.steering.filter((i) => i.source === "user" && hasSteeringContent(i));
  const followUps = state.followUps.filter(hasFollowUpContent).map((i) => {
    const { preparing: _preparing, ...durable } = i;
    return durable;
  });
  const claimedFollowUps = (state.claimedFollowUps ?? []).filter(hasFollowUpContent).map((i) => {
    const { preparing: _preparing, ...durable } = i;
    return durable;
  });
  const claimedSteering = (state.claimedSteering ?? []).filter((i) => i.source === "user" && hasSteeringContent(i));
  if (steering.length === 0 && followUps.length === 0 && claimedFollowUps.length === 0 && claimedSteering.length === 0) {
    return null;
  }
  return {
    version: 1,
    ...(typeof state.inboxSeq === "number" ? { inboxSeq: state.inboxSeq } : {}),
    ...(state.lastEventLinkId ? { lastEventLinkId: state.lastEventLinkId } : {}),
    steering,
    followUps,
    claimedFollowUps,
    claimedSteering,
  };
}

/**
 * Synchronous atomic+fsynced inbox write. User input must be durable before the
 * API that accepted it returns; the sidecar is small, so the fsync cost is bounded.
 */
function saveSessionInboxSync(
  id: string,
  state: {
    steering: SteeringItem[];
    followUps: FollowUpItem[];
    claimedFollowUps?: ClaimedFollowUpItem[];
    claimedSteering?: ClaimedSteeringItem[];
    inboxSeq?: number;
    lastEventLinkId?: string;
  },
): void {
  const path = inboxSidecarPath(id);
  const body = normalizedInboxState(state);
  if (body === null) {
    try {
      unlinkSync(path);
    } catch {
      /* missing is fine */
    }
    return;
  }
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  const fd = openSync(tmp, "w", 0o600);
  try {
    writeSync(fd, `${JSON.stringify(body)}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
  try {
    const dirfd = openSync(dirname(path), "r");
    try {
      fsyncSync(dirfd);
    } finally {
      closeSync(dirfd);
    }
  } catch {
    /* directory fsync is unavailable on some filesystems */
  }
}

/** Persist pending user steers + follow-ups. Empty inbox removes the sidecar. */
export async function saveSessionInbox(
  id: string,
  state: {
    steering: SteeringItem[];
    followUps: FollowUpItem[];
    claimedFollowUps?: ClaimedFollowUpItem[];
    claimedSteering?: ClaimedSteeringItem[];
    inboxSeq?: number;
    lastEventLinkId?: string;
  },
): Promise<void> {
  saveSessionInboxSync(id, state);
}

export async function clearSessionInbox(id: string): Promise<void> {
  try {
    await unlink(inboxSidecarPath(id));
  } catch {
    /* ignore */
  }
}

export type InboxHost = {
  id: string;
  inboxSeq: number;
  steeringQueue: SteeringItem[];
  followUpQueue: FollowUpItem[];
  claimedFollowUps: ClaimedFollowUpItem[];
  claimedSteering: ClaimedSteeringItem[];
  lastPersistedLinkId: string | undefined;
};

/** Snapshot the inbox queues durably with a monotonic sequence. The snapshot
 * is the restart-reconciliation input: claimed-but-unconsumed items re-park
 * instead of dropping. */
export function persistInboxImpl(host: InboxHost): void {
  host.inboxSeq += 1;
  const snapshot = {
    steering: host.steeringQueue.map((i) => ({ ...i })),
    followUps: host.followUpQueue.map((i) => ({ ...i })),
    claimedFollowUps: host.claimedFollowUps.map((i) => ({ ...i })),
    claimedSteering: host.claimedSteering.map((i) => ({ ...i })),
    inboxSeq: host.inboxSeq,
    lastEventLinkId: host.lastPersistedLinkId,
  };
  saveSessionInboxSync(host.id, snapshot);
}

/** Restore pending steers/follow-ups from the inbox sidecar after JSONL load. */
export async function restoreInboxState(host: import("./session-lifecycle.js").LifecycleHost): Promise<void> {
  try {
    const inbox = await loadSessionInbox(host.id);
    const reconciled = reconcileClaimedFollowUps(inbox, host.persisted);
    const steeringReconciled = reconcileClaimedSteering(inbox, host.persisted);
    // A restored steer belongs to a turn that died with the previous process.
    // Keeping it in the steering lane would let it bypass older next-turn input
    // inside the waking prompt; converge it to prepared follow-up input instead.
    const existingFollowUpIds = new Set(reconciled.followUps.map((item) => item.id));
    const restoredSteers = steeringReconciled.steering
      .filter((item) => !item.id || !existingFollowUpIds.has(item.id))
      .map((item) => ({
        id: item.id ?? `st_${randomUUID().slice(0, 8)}`,
        text: item.text,
        ...(item.images?.length ? { images: item.images } : {}),
        ...(item.savedFiles?.length ? { savedFiles: item.savedFiles } : {}),
        prepared: true as const,
        preparedText: item.text,
        ...(item.images?.length ? { preparedImages: item.images } : {}),
        queuedAt: Date.now(),
      }));
    host.steeringQueue = [];
    host.claimedSteering = steeringReconciled.claimedSteering;
    host.followUpQueue = [...restoredSteers, ...reconciled.followUps];
    host.claimedFollowUps = reconciled.claimedFollowUps;
    // Admission sequence restore: the counter must restart above every
    // restored seq, and items written before seq existed are backfilled in
    // their restored lane order so every ordering comparison has both sides.
    let maxSeq = 0;
    for (const item of [...host.followUpQueue, ...host.claimedFollowUps, ...host.claimedSteering]) {
      if (item.seq !== undefined && item.seq > maxSeq) maxSeq = item.seq;
    }
    host.ensureAdmissionSeqFloor(maxSeq);
    let backfilled = false;
    for (const item of [...host.followUpQueue, ...host.claimedFollowUps, ...host.claimedSteering]) {
      if (item.seq === undefined) {
        item.seq = host.nextAdmissionSeq();
        backfilled = true;
      }
    }
    if ((reconciled.changed || steeringReconciled.changed || restoredSteers.length > 0 || backfilled) && !host.readOnly) host.persistInbox();
    if (host.followUpQueue.length > 0) {
      emitFollowUp(host as never, "queued");
    }
  } catch {
    /* best-effort */
  }
}

