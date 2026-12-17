// Last-copyable-assistant-text extraction: scan the transcript backwards for
// the newest assistant message carrying real text. Aborted or failed turns
// that produced no text are skipped — after Esc mid-turn or a provider error
// the user still gets the previous complete answer, which is the answer they
// almost certainly meant to copy.

import type { Event } from "@codepilot/contracts/events.js";

/** Concatenated text of the newest assistant message that has any non-empty
 * text block, or undefined when the transcript has none. */
export function lastAssistantText(events: readonly Event[]): string | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i]!;
    if (ev.type !== "message" || ev.role !== "assistant") continue;
    let text = "";
    for (const block of ev.content) {
      if (block.type === "text") text += block.text;
    }
    if (text.trim()) return text.trim();
    // An assistant message with no usable text (aborted before the first
    // tokens, tool-only turns) — keep scanning backwards.
  }
  return undefined;
}
