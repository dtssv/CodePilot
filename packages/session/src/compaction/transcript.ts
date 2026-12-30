// Transcript-level compaction controls: manual compact, pinning, and working-context reset.

import { randomUUID } from "node:crypto";
import type { Event } from "@codepilot/contracts/events.js";
import { FORCED_SHRINK_RATIO } from "@codepilot/context/compaction.js";
import { capabilitiesForModel, lookupContextWindow } from "@codepilot/context/tokens.js";
import { TASK_BOUNDARY_MARKER } from "../sessionHelpers.js";
import type { CompactHost } from "./host.js";

/** Public manual compaction (the `/compact` command). Forces a summary pass
 * now regardless of token pressure, keeping the session going on the same
 * task (unlike clearWorkingContext, which draws a task boundary). */
export async function sessionCompact(host: CompactHost, focus?: string): Promise<void> {
  await host.maybeCompact({ force: true, focus });
}

/**
 * Anchor (or unanchor) a prior message against compaction. A pinned message
 * is kept verbatim through folds/trims — use it for a key requirement the
 * user wants preserved across a long session. Append-only safe: the flag is
 * applied to the in-memory event AND a `pin` control event is persisted so
 * the anchor survives a resume (last pin per message id wins on reload).
 * Returns false when no message with that id exists.
 */
export async function pinMessage(host: CompactHost, messageId: string, pinned = true): Promise<boolean> {
  if (host.disposed) throw new Error("session disposed");
  let found = false;
  for (const e of host.events) {
    if (e.type === "message" && e.id === messageId) {
      e.pinned = pinned ? true : undefined;
      found = true;
    }
  }
  if (!found) return false;
  const ev: Event = { type: "pin", messageId, pinned };
  await host.persistEvent(ev).catch(() => undefined);
  host.notify(ev);
  return true;
}

/** Ids of currently pinned messages (anchored against compaction). */
export function pinnedMessageIds(host: CompactHost): string[] {
  const ids: string[] = [];
  for (const e of host.events) {
    if (e.type === "message" && e.pinned) ids.push(e.id);
  }
  return ids;
}

export async function clearWorkingContext(host: CompactHost, reason?: string): Promise<boolean> {
  const hasWork = host.events.some((e) => (e.type === "message" && e.role === "assistant") || e.type === "tool_result");
  if (!hasWork) return false;

  const modelCaps = capabilitiesForModel(host.config, host.model);
  const modelWindow = lookupContextWindow(host.model, undefined, modelCaps);
  const window = host.config.contextWindow ?? modelWindow.contextWindow;
  const trigger = Math.max(4_000, Math.floor(window * FORCED_SHRINK_RATIO));
  const result = await host.runCompaction(trigger, true).catch(() => null);

  const summaryEvent = result?.events.find((e) => e.type === "compaction") ?? host.events.find((e) => e.type === "compaction");
  const boundary: Event = {
    type: "message",
    id: `msg_${randomUUID()}`,
    role: "user",
    content: [
      {
        type: "text",
        text: TASK_BOUNDARY_MARKER + (reason ? `\n\nReason: ${reason}` : ""),
      },
    ],
  };
  const next: Event[] = summaryEvent ? [summaryEvent, boundary] : [boundary];

  host.setEvents(next);
  host.clearMediaLimits?.();
  host.compactionState.setNativeWindow(null);
  host.usageState.setLastInputTokens(0);
  host.usageState.setAnchor(null);
  for (const e of next) {
    if (host.persisted.includes(e)) continue;
    await host.persistEvent(e).catch(() => undefined);
  }
  host.notify(boundary);
  await host.rebuildSystemPrompt().catch(() => undefined);
  await host.hooks.runSessionStart("clear").catch(() => undefined);
  return true;
}
