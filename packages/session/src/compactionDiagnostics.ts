import type { CompactionDiagnosticEvent, Event } from "@codepilot/contracts/events.js";

export type CompactionDiagnosticInput = Omit<CompactionDiagnosticEvent, "type" | keyof import("@codepilot/contracts/events.js").EventMeta>;

interface CompactionDiagnosticHost {
  events: readonly Event[];
  appendEvent(e: Event): void;
  notify(e: Event): void;
  persistEvent?(e: Event): Promise<void>;
}

/** Append structured compaction evidence through the normal session event
 * path. Diagnostics are control rows: they must not alter the decision being
 * observed, so persistence failures stay best-effort. */
export function emitCompactionDiagnostic(host: CompactionDiagnosticHost, input: CompactionDiagnosticInput): void {
  const ev: Event = { type: "compaction_diagnostic", ...input, ts: Date.now() };
  host.appendEvent(ev);
  if (host.persistEvent) void host.persistEvent(ev).catch(() => undefined);
  host.notify(ev);
}
