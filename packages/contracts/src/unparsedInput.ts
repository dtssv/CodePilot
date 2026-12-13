// Unparsed tool input: the typed representation for a tool call whose argument
// JSON failed to parse at the provider boundary. Replaces the convention-based
// `{ __raw }` sentinel — detection keys on an explicit `$type` tag, so accidental
// extra keys can never evade the malformed-call guard. Wire-compatible: the
// shape persists inside session JSONL events, so it stays plain JSON data.

export const UNPARSED_INPUT_TYPE = "codepilot.unparsed_tool_input";

interface UnparsedToolInput {
  readonly $type: typeof UNPARSED_INPUT_TYPE;
  readonly raw: string;
}

export function makeUnparsedInput(raw: string): UnparsedToolInput {
  return { $type: UNPARSED_INPUT_TYPE, raw };
}

/** Read the raw payload of an unparsed tool input, or null when `input` is a
 * normally-parsed argument object. Recognises the legacy single-key `{ __raw }`
 * shape as well — persisted transcripts from before the typed representation
 * still carry it, and replay must keep treating them as non-executable. */
export function readUnparsedInput(input: unknown): string | null {
  if (!input || typeof input !== "object") return null;
  const o = input as Record<string, unknown>;
  if (o.$type === UNPARSED_INPUT_TYPE && typeof o.raw === "string") return o.raw;
  // Legacy shape: recognition ignores key count — the pre-typed detector required
  // exactly one key, so multi-key variants evaded the malformed-call guard.
  if (typeof o.__raw === "string") return o.__raw as string;
  return null;
}
