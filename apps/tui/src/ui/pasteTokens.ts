// Bracketed-paste handling for the input box. Terminals wrap pastes in
// ESC[200~ … ESC[201~; ink strips only the leading ESC, so the raw input
// arrives shaped like "[200~<content>ESC[201~" (the trailing marker keeps
// its escape byte). Without extraction the marker bytes land in the text as
// garbage. Large or multiline pastes collapse into `[paste #N …]` tokens —
// the content lives in a store and re-expands at submit, so the input stays
// readable and editable around the pasted block.

export interface PasteChunk {
  /** Paste payload with the bracket markers stripped. */
  content: string;
  /** False when the end marker has not arrived (chunked delivery); the
   * remainder will follow in later input events. */
  complete: boolean;
  /** Bytes that arrived in the same input event after the end marker —
   * practically only in synthetic delivery, kept so nothing is dropped. */
  rest: string;
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: bracketed-paste frames are control sequences by definition
const PASTE_RE = /^\[200~([\s\S]*?)\x1b\[201~/;
const PASTE_OPEN_ONLY = /^\[200~([\s\S]*)$/;

/** Extract paste content from an ink input string, or null when the input
 * is not bracketed-paste shaped. */
export function parsePasteChunk(input: string): PasteChunk | null {
  if (!input.startsWith("[200~")) return null;
  const closed = input.match(PASTE_RE);
  if (closed) {
    return {
      content: closed[1] ?? "",
      complete: true,
      rest: input.slice(closed[0].length),
    };
  }
  const open = input.match(PASTE_OPEN_ONLY);
  if (!open) return null;
  return { content: open[1] ?? "", complete: false, rest: "" };
}

/** Single-line pastes up to this length insert inline; anything larger or
 * multiline collapses into a token. */
export const PASTE_INLINE_MAX_CHARS = 120;

export type PasteCollapse = { kind: "lines"; lines: number } | { kind: "chars"; chars: number } | null;

/** Whether — and how — pasted content collapses into a token. */
export function pasteCollapse(content: string): PasteCollapse {
  const lines = content.split("\n").length - 1;
  if (lines > 0) return { kind: "lines", lines };
  if (content.length > PASTE_INLINE_MAX_CHARS) return { kind: "chars", chars: content.length };
  return null;
}

/** Token text inserted into the input for a collapsed paste. */
export function pasteTokenLabel(id: number, collapse: Exclude<PasteCollapse, null>): string {
  return collapse.kind === "lines" ? `[paste #${id} +${collapse.lines} lines]` : `[paste #${id} ${collapse.chars} chars]`;
}

const PASTE_TOKEN_RE = /\[paste #(\d+)(?: (?:\+\d+ lines|\d+ chars))?\]/g;

/** Substitute stored paste contents for their tokens. Tokens without stored
 * content (user-typed lookalikes, or stale after a pool reset) stay as-is. */
export function expandPasteTokens(text: string, store: ReadonlyMap<number, string>): string {
  return text.replace(PASTE_TOKEN_RE, (whole, id: string) => store.get(Number(id)) ?? whole);
}
