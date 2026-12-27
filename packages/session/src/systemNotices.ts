import type {
  PromptCapabilitiesSlice,
  PromptDomainsSlice,
  PromptMutationsSlice,
  PromptOperationsSlice,
  PromptSessionSlice,
  PromptStateSlice,
} from "./promptGroups.js";
import { visibleHistory } from "@codepilot/context/compaction.js";
import { sessionPrompt } from "./sessionPrompt.js";
import type { SystemNoticeEvent } from "@codepilot/contracts/events.js";
// Durable system-notice delivery helpers. Notices are control events in the
// authoritative JSONL; a successful provider request carrying their ids is the
// receipt. This gives at-least-once delivery without ever impersonating a user.

import type { Event } from "@codepilot/contracts/events.js";

interface PendingSystemNotice {
  id: string;
  kind: string;
  text: string;
  ts?: number | undefined;
  subagentStatus?: string | undefined;
}

/** Return durable system notices not yet acknowledged by a successful request.
 * Order is first-persisted order. Duplicate ids are folded to the first copy:
 * re-enqueueing the same notice must not multiply model-visible context. */
/** Drive a queued system-completion wake: wait for idle, re-check the durable
 * outbox so wake means "still undelivered", then fire the system-continue
 * prompt that acts on the notice. */
export function queueSystemCompletionWake(
  pState: PromptStateSlice,
  pMut: PromptMutationsSlice,
  pCaps: PromptCapabilitiesSlice,
  pOps: PromptOperationsSlice,
  pCtx: PromptSessionSlice,
  pDomains: PromptDomainsSlice,
): void {
  if (pCtx.systemCompletionWakePending || pCtx.disposed || pCtx.readOnly) return;
  pMut.setSystemCompletionWakePending(true);
  const attempt = (): void => {
    if (pCtx.disposed || pCtx.readOnly) {
      pMut.setSystemCompletionWakePending(false);
      return;
    }
    // `status: idle` is emitted before prompt finalization clears the
    // controller, so poll briefly instead of dropping the wake in that race.
    if (pCtx.turns.isBusy()) {
      setTimeout(attempt, 25);
      return;
    }
    // A user turn may have delivered and acknowledged the notice while this
    // wake was waiting for idle. Re-check the durable outbox so wake means
    // "still undelivered", not merely "a completion once fired".
    const stillPending = pendingSystemNotices(visibleHistory(pState.persisted)).some((notice) => notice.kind.endsWith("_completion"));
    pMut.setSystemCompletionWakePending(false);
    if (!stillPending) return;
    void sessionPrompt(pState, pMut, pCaps, pOps, pCtx, pDomains, "", undefined, undefined, {
      systemContinue:
        "A background task completion notice is pending in this turn's runtime context. " +
        "Treat it as new system input: act on the result now and report the outcome to the user. " +
        "Do not poll, retry, or restart the task unless the notice or the user explicitly asks.",
    }).catch(() => undefined);
  };
  // Deferred: restart recovery calls this during init, and live completions
  // can race the end-of-turn cleanup. The first prompt claims the controller
  // synchronously, so later queued completions coalesce instead of doubling.
  setTimeout(attempt, 0);
}

export function pendingSystemNotices(events: readonly Event[]): PendingSystemNotice[] {
  const notices = new Map<string, PendingSystemNotice & { index: number }>();
  const receiptAfter = new Map<string, number>();
  events.forEach((e, index) => {
    if (e.type === "system_notice") {
      if (!notices.has(e.id)) {
        notices.set(e.id, {
          id: e.id,
          kind: e.kind,
          text: e.text,
          ...(e.ts !== undefined ? { ts: e.ts } : {}),
          ...(e.subagentStatus !== undefined ? { subagentStatus: e.subagentStatus } : {}),
          index,
        });
      }
    } else if (e.type === "request" && e.ok === true) {
      for (const id of e.systemNoticeIds ?? []) {
        const prior = receiptAfter.get(id);
        if (prior === undefined || index > prior) receiptAfter.set(id, index);
      }
    }
  });
  return [...notices.values()]
    .filter((notice) => {
      const receipt = receiptAfter.get(notice.id);
      return receipt === undefined || receipt < notice.index;
    })
    .map(({ index: _index, ...notice }) => notice);
}

export type NoticeHost = {
  disposed: boolean;
  readOnly: boolean;
  persisted: readonly Event[];
  events: readonly Event[];
  appendEvent(e: Event): void;
  persistEvent(e: Event): Promise<void>;
  notify(e: Event): void;
};

/** Emit a durable system notice exactly once per id: the append-only log is
 * the delivery evidence, so a duplicate id in the visible history suppresses
 * re-emission. Read-only and disposed sessions never record. */
export function emitSystemNoticeImpl(host: NoticeHost, input: Omit<SystemNoticeEvent, "type">): void {
  if (host.disposed || host.readOnly) return;
  if (visibleHistory(host.persisted).some((e) => e.type === "system_notice" && e.id === input.id)) return;
  const ev: Event = {
    // Spread first: structured correlation fields (subagent lifecycle, media
    // results) must survive into the persisted event — picking only
    // id/kind/text here silently dropped them before the log ever saw them.
    ...input,
    type: "system_notice",
    ts: Date.now(),
  };
  host.appendEvent(ev);
  void host.persistEvent(ev).catch(() => undefined);
  host.notify(ev);
}
