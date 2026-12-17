// Durable follow-up queue contracts. These are input-lane wire types rather
// than session event bodies, but events.ts re-exports them to preserve the
// long-standing contracts entrypoint.

import type { ImageAttachment, PromptFile, SavedUpload } from "./blocks.js";

/** A user prompt waiting to run after the current busy turn finishes. */
export interface FollowUpItem {
  id: string;
  /** Raw user input retained for queue display/editing, even after preparation. */
  text: string;
  /** Raw vision payload submitted with the input. */
  images?: ImageAttachment[];
  /** Raw upload payload submitted with the input. */
  files?: PromptFile[];
  /** Uploads already materialized during admission-time preparation. */
  savedFiles?: SavedUpload[];
  /** True when hooks, MCP expansion, mentions, and uploads were already applied. */
  prepared?: true;
  /** Ephemeral admission-time preparation marker; never durable across reload. */
  preparing?: true;
  /** Executable text produced by admission-time preparation for `text`. */
  preparedText?: string;
  /** Executable vision payload produced by admission-time preparation. */
  preparedImages?: ImageAttachment[];
  /** True when input preparation already failed once. Preparation is bounded
   * to two attempts per input (admission counts as the first); a second
   * failure consumes the input with a transcript error instead of letting a
   * poisoned item block the follow-up FIFO forever. */
  preparationFailed?: true;
  /** Per-session monotonic admission sequence assigned when the input was
   * first durably admitted, regardless of lane. Restored items predate it may
   * be backfilled on load; ordering uses it only when both sides carry one. */
  seq?: number;
  /** Epoch ms when the item was enqueued. */
  queuedAt: number;
}

/** A follow-up claimed by a runner but not yet proven consumed in the JSONL. */
export interface ClaimedFollowUpItem extends FollowUpItem {
  claimedAt: number;
}

