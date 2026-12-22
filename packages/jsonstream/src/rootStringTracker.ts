/**
 * Incremental tracker for string-valued members of the root object, built on
 * the parser's change stream. Tool-call arguments are objects whose large
 * payloads arrive as streaming strings; consumers need two facts the raw
 * change stream spreads over time: the text read so far, and whether the
 * string has closed (after which its value never changes again — the only
 * moment a consumer may treat the member as authoritative).
 */

import type { JsonChange } from "./streamingJson.js";

export interface TrackedString {
  /** Characters read so far — partial while the string is still open. */
  readonly text: string;
  /** The string ended; `text` is its final value. */
  readonly closed: boolean;
}

/** Follows string members at depth one of the root object. Not a value
 * store: members that are not strings, or that sit deeper in the document,
 * never appear. */
export class RootStringTracker {
  #members = new Map<string, { text: string; closed: boolean }>();

  /** Fold one piece's changes into the tracked state, in order. */
  apply(changes: readonly JsonChange[]): void {
    for (const change of changes) {
      if (change.path.length !== 1 || typeof change.path[0] !== "string") continue;
      const key = change.path[0];
      if (change.kind === "set" && typeof change.value === "string") {
        this.#members.set(key, { text: change.value, closed: false });
      } else if (change.kind === "append") {
        const entry = this.#members.get(key);
        if (entry !== undefined && !entry.closed) entry.text += change.text;
      } else if (change.kind === "close") {
        const entry = this.#members.get(key);
        if (entry !== undefined) entry.closed = true;
      }
    }
  }

  /** The tracked state of one root member, or undefined before its value starts. */
  get(name: string): TrackedString | undefined {
    return this.#members.get(name);
  }

  /** Every tracked member, in first-seen order. */
  entries(): IterableIterator<readonly [string, TrackedString]> {
    return this.#members.entries();
  }
}
