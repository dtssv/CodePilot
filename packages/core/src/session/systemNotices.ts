// Durable system-notice delivery helpers. Notices are control events in the
// authoritative JSONL; a successful provider request carrying their ids is the
// receipt. This gives at-least-once delivery without ever impersonating a user.

import type { Event } from "../types.js";

export interface PendingSystemNotice {
  id: string;
  kind: string;
  text: string;
  ts?: number;
}

/** Return durable system notices not yet acknowledged by a successful request.
 * Order is first-persisted order. Duplicate ids are folded to the first copy:
 * re-enqueueing the same notice must not multiply model-visible context. */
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
