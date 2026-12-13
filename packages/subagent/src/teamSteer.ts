// Team-level steer broadcast. A backgrounded team registers ONE registry
// entry, but has no single transcript to steer — the meaningful semantic is
// fan-out: a team steer lands in every live member's mailbox and each member
// consumes it at its own next turn boundary. Used by both execution backends:
// the in-process path registers the broadcast mailbox directly, the detached
// child drains its file lane through the same fan-out — so `steer` behaves
// identically whether the team runs in-process or as a child process.

import type { SubagentMailbox } from "./subagentJobs.js";

interface TeamSteerBroadcast {
  /** Synthetic mailbox to register on the team entry. Nothing is stored in
   * `items` — pushes fan out immediately to the members live at that moment. */
  mailbox: SubagentMailbox;
  /** Route steers to a member mailbox. When `done` settles the member stops
   * receiving steers — pushing into a finished member's lane would pile up
   * messages nothing ever drains. */
  addMember(mailbox: SubagentMailbox, done?: Promise<unknown>): void;
}

export function createTeamSteerBroadcast(): TeamSteerBroadcast {
  const members = new Set<SubagentMailbox>();
  const items: Array<{ source: "user" | "system"; text: string }> = [];
  items.push = (...incoming) => {
    for (const m of members) m.items.push(...incoming);
    // Nothing accumulates locally: the broadcast lane is a transport, not a
    // transcript. Returning 0 keeps Array.push's length contract honest.
    return 0;
  };
  return {
    mailbox: { items },
    addMember(mailbox, done) {
      members.add(mailbox);
      if (done) {
        const drop = () => members.delete(mailbox);
        done.then(drop, drop);
      }
    },
  };
}

/** Move every queued lane item into the broadcast fan-out. Returns how many
 * steers were forwarded — the detached child pumps its file lane with this on
 * a timer, and tests can drain deterministically. */
export function drainTeamSteer(
  lane: { items: Array<{ source: "user" | "system"; text: string }> },
  broadcast: TeamSteerBroadcast,
): number {
  const batch = lane.items.splice(0);
  for (const item of batch) broadcast.mailbox.items.push(item);
  return batch.length;
}
