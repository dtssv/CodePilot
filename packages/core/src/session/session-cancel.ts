// Session cancellation cluster: cancel the active run (or emit a definitive
// idle when no run is active) and wait-until-idle. Extracted from
// session-lifecycle.ts under the size ratchet — one concept per module.
// @module session/session-cancel

import type { Event } from "@codepilot/contracts/events.js";

export type CancelHost = {
  turns: Pick<import("./sessionDomains.js").SessionTurnsDomain, "isBusy">;
  disposed: boolean;
  cancelController: AbortController | null;
  cancelEpoch: number;
  events: Event[];
  _noticePersistWarned?: boolean;
  followUpQueue: unknown[];
  persistEvent(e: Event): Promise<void>;
  notify(e: Event): void;
  subscribe(listener: (e: Event) => void): () => void;
};

/** Cancel the active run, or emit a definitive idle when no run is active so
 * the client's stop button always has an effect. Aborted runs unwind through
 * the agent loop's own finally; the fallback path appends the status itself. */
export function sessionCancelImpl(host: CancelHost): void {
     if (host.cancelController) {
  // Active run: abort it. The agent loop + provider stream observe the
  // signal and unwind; the prompt's own finally emits the idle status.
       host.cancelEpoch += 1;
       host.cancelController.abort();
       return;
     }
  // No active run (e.g. the run was interrupted by a restart but the UI
  // still shows it as executing). Give the client a definitive `idle` so
  // the stop button always has an effect instead of silently no-opping.
  // Skip during disposal — no client is listening and we don't want to
  // append a trailing status to a session being torn down.
     if (host.disposed) return;
     const ev: Event = { type: "status", status: "idle" };
     host.events.push(ev);
     // System notices are delivery evidence for durable flows (background
     // completions, mailbox steers); a persistence failure must be visible
     // rather than silently voiding that guarantee.
     void host.persistEvent(ev).catch((err) => {
       if (!host._noticePersistWarned) {
         host._noticePersistWarned = true;
         process.stderr.write(`[session] system_notice persist failed (further errors suppressed): ${(err as Error).message}\n`);
       }
     });
     host.notify(ev);
}

/** Resolve once the session is neither busy nor holding queued follow-ups.
 * Subscribes to status transitions and re-checks after wiring the listener,
 * because a back-to-back follow-up drain can flip busy/idle between the first
 * check and the subscription. */
export async function sessionWaitUntilIdleImpl(host: CancelHost): Promise<void> {
  if (host.disposed) return;
  if (!host.turns.isBusy() && host.followUpQueue.length === 0) return;
  await new Promise<void>((resolve) => {
    const check = () => {
      if (host.disposed || (!host.turns.isBusy() && host.followUpQueue.length === 0)) {
        unsubscribe();
        clearInterval(poll);
        resolve();
      }
    };
    const unsubscribe = host.subscribe((e) => {
      if (e.type === "status" || e.type === "followup") check();
    });
    // `status: idle` is emitted before prompt finalization clears the turn
    // controller, and the queue-emptying settlement emits nothing on the
    // consume path — the state can become idle+empty with no further event
    // after it. Poll briefly so the waiter cannot miss the transition.
    const poll = setInterval(check, 25);
    // A follow-up draining back-to-back can flip busy→idle→busy between our
    // check and the subscribe, so verify once more after wiring the listener.
    check();
  });
}
