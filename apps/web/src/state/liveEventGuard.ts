// Events buffered in a batching window outlive the moment they were accepted:
// the user may leave the session while events sit in the queue. The guard
// must therefore be re-applied at flush time — a batch accepted under one
// session must never paint onto whatever session is on screen when it lands.

import type { Event } from "@codepilot/core";

export interface TaggedEvent {
  sessionId: string;
  event: Event;
}

/** The events of a batch that belong to the session currently on screen, in
 * arrival order. An empty live session id (no session open) rejects all. */
export function eventsForLiveSession(tagged: readonly TaggedEvent[], liveSessionId: string): Event[] {
  if (liveSessionId === "") return [];
  return tagged.filter((t) => t.sessionId === liveSessionId).map((t) => t.event);
}
