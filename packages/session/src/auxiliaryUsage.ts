// Bookkeeping model calls (compaction summary, title, branch summary) report
// provider usage like any other request. Persist those rows into the durable
// event stream so totals and cost cover the whole session, tagged so context
// anchors and output-reserve estimation ignore them.

import type { UsageInfo } from "@codepilot/contracts/blocks.js";
import { auxiliaryUsageEvent, type Event, type UsageAuxiliaryPurpose } from "@codepilot/contracts/events.js";

export interface AuxiliaryUsageHost {
  appendEvent?(e: Event): void;
  persistEvent?(e: Event): Promise<void>;
  notify?(e: Event): void;
}

export function recordAuxiliaryUsage(
  host: AuxiliaryUsageHost,
  purpose: UsageAuxiliaryPurpose,
  usage: UsageInfo,
  model?: string,
): void {
  const event = auxiliaryUsageEvent(purpose, usage, model) as Event;
  // Durable accounting only: the model-visible transcript array keeps its
  // event sequence intact so an in-flight background summary is not invalidated
  // by the summary call's own usage row. Clients still receive the live row via
  // notify, and resume rebuilds totals from the append-only log.
  if (host.persistEvent) {
    void host.persistEvent(event).catch(() => undefined);
  } else {
    host.appendEvent?.(event);
  }
  host.notify?.(event);
}
