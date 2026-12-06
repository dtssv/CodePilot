// Row model for the transcript: turns the delta/pair event stream into a flat
// list of stable renderable rows, matching the TUI's `Row` model.

import type { Event, ImageAttachment, PlanStep, SavedUpload, UsageInfo } from "@codepilot/core";
import type { FileChange } from "./diff.js";

export interface MessageRow {
  id: string;
  role: "user" | "assistant";
 /** Grows as `message_delta` events arrive. */
  text: string;
 /** Extended-thinking / reasoning text, accumulated from `reasoning`
  * message deltas (Anthropic extended thinking). Rendered as a collapsible
  * block above the answer. Empty when the model did not think out loud. */
  reasoning?: string;
 /** Images the user attached (user messages only). */
  images?: ImageAttachment[];
 /** Non-image uploads written under `~/.codepilot/projects/<hash>/uploads/`. */
  files?: SavedUpload[];
  model?: string;
 /** Mid-run inject (steering). Render as an inline chip, not a new bubble. */
  steer?: boolean;
 /** True until the terminal `message` event lands. */
  streaming: boolean;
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

export interface ToolRow {
  id: string;
  name: string;
  input: unknown;
  status: "running" | "ok" | "error";
  result?: string;
  artifactRef?: string;
 /** Live output preview streamed by `bash_output` events while a foreground
  * bash call runs (wholesale-replace per emission). Cleared when the
  * authoritative tool_result lands. */
  liveOutput?: { tail: string; truncated: boolean };
 /** Images returned by image tools (read_image). */
  images?: ImageAttachment[];
 /** Present for file-mutating tools — drives the diff view. */
  change?: FileChange | null;
 /** Wall-clock start / end, for the step duration shown in the UI. */
  startedAt?: number;
  finishedAt?: number;
}

export interface RetryRow {
  attempt: number;
  maxAttempts: number;
  delayMs: number;
  reason: string;
}

export interface TeamRow {
  from: string;
  to: string;
  text: string;
  kind: "assignment" | "conclusion" | "conflict" | "summary" | "status" | "msg";
  at: number;
}

export type Row =
  | { kind: "message"; at: number; msg: MessageRow }
  | { kind: "tool"; at: number; tool: ToolRow }
  | { kind: "plan"; at: number; steps: PlanStep[] }
  | { kind: "usage"; at: number; usage: UsageInfo }
  | { kind: "compaction"; at: number; summary: string; foldKind?: "summary" | "micro-fold" }
  | { kind: "error"; at: number; message: string; recoverable: boolean }
  | { kind: "mode"; at: number; mode: string }
  | { kind: "system_notice"; at: number; id: string; noticeKind: string; text: string }
  | { kind: "team"; at: number; team: TeamRow }
  | { kind: "retry"; at: number; retry: RetryRow }
  | { kind: "attempt"; at: number; attempt: Extract<Event, { type: "attempt" }> };

/** Text of a message event (the blocks the model produced). */
export function messageText(e: Extract<Event, { type: "message" }>): string {
  return e.content
    .filter((b): b is { type: "text"; text: string } => b.type === "text")
    .map((b) => b.text)
    .join("");
}

/** Persisted extended-thinking blocks on an assistant message (resume / export). */
export function messageReasoning(e: Extract<Event, { type: "message" }>): string {
  return e.content
    .filter((b): b is { type: "reasoning"; text: string } => b.type === "reasoning")
    .map((b) => b.text)
    .join("");
}
