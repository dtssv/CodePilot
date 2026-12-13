// Row model for the transcript: turns the delta/pair event stream into a flat
// list of stable renderable rows, matching the TUI's `Row` model.

import type { DomPlainTranscriptRow, MessageSkeleton, RetrySkeleton, TeamSkeleton, ToolSkeleton } from "@codepilot/ui-kit";
import type { FileChange } from "./diff.js";

export interface MessageRow extends MessageSkeleton {
 /** Wall-clock of first streamed token (assistant only) — for TTFT. */
  firstTokenAt?: number;
 /** Wall-clock start of the provider request that produced this message.
  * Anchors live TTFT to THIS request (the `activity` "model" stamp emitted
  * just before the stream), not to the turn's user prompt. */
  requestStartedAt?: number;
 /** Authoritative timing from the core `request` event for this message's
  * request — `ttftMs` is measured from the provider stream start, so it stays
  * correct after replay (deltas are not persisted, `firstTokenAt` is lost). */
  requestTiming?: { ttftMs?: number; durationMs?: number };
}

export interface ToolRow extends ToolSkeleton {
 /** Present for file-mutating tools — drives the diff view. */
  change?: FileChange | null;
}

export type RetryRow = RetrySkeleton;

export type TeamRow = Omit<TeamSkeleton, "kind"> & {
  kind: NonNullable<TeamSkeleton["kind"]>;
  at: number;
};

export type Row =
  | { kind: "message"; at: number; msg: MessageRow }
  | { kind: "tool"; at: number; tool: ToolRow }
  | DomPlainTranscriptRow;
