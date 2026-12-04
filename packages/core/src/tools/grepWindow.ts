// Long-line preview windowing for grep hits. A match deep inside a minified
// line must surface in the output: windows center on the first match instead
// of clamping the line head, which would show none of the matching context.

/** UTF-16-safe slice that never splits a surrogate pair at either end. */

function sliceUtf16Safe(text: string, start: number, end: number): string {
  const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff;
  const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff;
  if (start > 0 && start < text.length && isHigh(text.charCodeAt(start - 1)) && isLow(text.charCodeAt(start))) {
    start += 1;
  }
  if (end > start && end < text.length && isHigh(text.charCodeAt(end - 1)) && isLow(text.charCodeAt(end))) {
    end -= 1;
  }
  return text.slice(start, end);
}

/** Clamp a long line to a window centered on the first match rather than its
 * head — for a match deep into a minified line the head shows none of the
 * matching context. `matchCharIdx` is the UTF-16 index of the first match;
 * context lines (no match of their own) keep head clamping. */
export function windowGrepLineAround(text: string, matchCharIdx: number | undefined, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (matchCharIdx === undefined) {
    return text.slice(0, maxChars) + `… [${text.length - maxChars} chars truncated]`;
  }
  const start = Math.max(0, Math.min(matchCharIdx - maxChars / 2, text.length - maxChars));
  const end = Math.min(text.length, start + maxChars);
  const body = sliceUtf16Safe(text, Math.floor(start), Math.floor(end));
  const prefix = start > 0 ? "…" : "";
  const suffix = end < text.length ? `… [${text.length - Math.floor(end)} chars truncated]` : "";
  return prefix + body + suffix;
}

/** Convert a 1-based byte column (ripgrep `--column`) into a UTF-16 index by
 * walking the string's UTF-8 byte lengths. */
export function byteColumnToCharIndex(text: string, byteCol1Based: number): number {
  const target = byteCol1Based - 1;
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    if (bytes >= target) return i;
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      // Supplementary-plane character: one code point, 4 UTF-8 bytes, 2
      // UTF-16 units — consume the low surrogate with it.
      bytes += 4;
      i++;
    } else {
      bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : 3;
    }
  }
  return text.length;
}

/** Per-line clamp for match previews, shared by both search backends. */
export const MAX_GREP_LINE_CHARS = 2000;

export function windowGrepLine(text: string, matchCharIdx?: number): string {
  return windowGrepLineAround(text, matchCharIdx, MAX_GREP_LINE_CHARS);
}

export function clampGrepLine(text: string): string {
  return windowGrepLineAround(text, undefined, MAX_GREP_LINE_CHARS);
}
