// Harness `<runtime_context>` detection shared by provider wire converters.
// Runtime context must never merge into neighbouring content — it rides its
// own uncached trailing block so prompt-cache prefixes stay stable.

/** True when a message's text payload contains the harness runtime wrapper. */
export function contentHasRuntimeContext(content: unknown): boolean {
  if (typeof content === "string") return content.includes("<runtime_context>");
  if (!Array.isArray(content)) return false;
  return content.some(
    (p) =>
      p &&
      typeof p === "object" &&
      (p as { type?: string | undefined; text?: string | undefined }).type === "text" &&
      typeof (p as { text?: string | undefined }).text === "string" &&
      (p as { text: string }).text.includes("<runtime_context>"),
  );
}
