// Fork-seed construction for `context: "fork"` sub-agent runs: inherit a
// trimmed copy of the parent's model-visible history as a context-only prefix
// (never persisted into the child's own transcript).

import { randomUUID } from "node:crypto";
import type { Event } from "@codepilot/contracts/events.js";
import { trimEventsToBudget } from "@codepilot/context/compaction.js";
import { DEFAULT_FORK_MAX_TOKENS, FORK_CONTEXT_MARKER } from "./prompts.js";

/** Build the inherited-context prefix for a fork run, or [] when there is
 * nothing worth inheriting. */
export function buildForkPrefix(
  getParentEvents: (() => Event[]) | undefined,
  forkMaxTokens: number | undefined,
): Event[] {
  const parentEvents = getParentEvents?.() ?? [];
  if (parentEvents.length === 0) return [];
  const budget = forkMaxTokens ?? DEFAULT_FORK_MAX_TOKENS;
  const trimmed = trimEventsToBudget(parentEvents, budget, { keepRecentMessages: 6 });
  const marker: Event = {
    type: "message",
    id: `msg_${randomUUID()}`,
    role: "user",
    content: [{ type: "text", text: FORK_CONTEXT_MARKER }],
  };
  return [marker, ...trimmed.events];
}
