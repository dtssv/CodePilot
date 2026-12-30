// Session cancellation: cancel the active run (or emit a definitive idle when
// none is active) and wait-until-idle.
// @module session/session-cancel

import type { Event } from "@codepilot/contracts/events.js";
import { killJobsOwnedBy } from "@codepilot/tools/bashJobs.js";
import { killPersistentShellsForSession } from "@codepilot/tools/bashPersistent.js";

export type CancelHost = {
  id: string;
  cwd: string;
  turns: Pick<import("./sessionDomains.js").SessionTurnsDomain, "isBusy">;
  disposed: boolean;
  cancelController: AbortController | null;
  backgroundSubagents?: { interruptAll(): void } | undefined;
  subagentAdmission?: { cancelAll(): void } | undefined;
  cancelEpoch: number;
  setCancelEpoch(value: number): void;
  events: readonly Event[];
  appendEvent(event: Event): void;
  noticePersistWarned?: boolean | undefined;
  setNoticePersistWarned(value: boolean): void;
  inbox: { followUpCount(): number };
  persistEvent(e: Event): Promise<void>;
  notify(e: Event): void;
  subscribe(listener: (e: Event) => void): () => void;
};

/** Cancel the active run, or emit a definitive idle when no run is active so
 * the client's stop button always has an effect. Aborted runs unwind through
 * the agent loop's own finally; the fallback path appends the status itself. */
export function sessionCancelImpl(host: CancelHost): void {
  host.backgroundSubagents?.interruptAll();
  host.subagentAdmission?.cancelAll();
  void killJobsOwnedBy(host.cwd, host.id).catch(() => undefined);
  killPersistentShellsForSession(host.id);
  if (host.cancelController) {
    // Active run: abort it. The agent loop + provider stream observe the
    // signal and unwind; the prompt's own finally emits the idle status.
    host.setCancelEpoch(host.cancelEpoch + 1);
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
  host.appendEvent(ev);
  // System notices are delivery evidence for durable flows (background
  // completions, mailbox steers); a persistence failure must be visible
  // rather than silently voiding that guarantee.
  void host.persistEvent(ev).catch((err) => {
    if (!host.noticePersistWarned) {
      host.setNoticePersistWarned(true);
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
  if (!host.turns.isBusy() && host.inbox.followUpCount() === 0) return;
  await new Promise<void>((resolve) => {
    const check = () => {
      if (host.disposed || (!host.turns.isBusy() && host.inbox.followUpCount() === 0)) {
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
