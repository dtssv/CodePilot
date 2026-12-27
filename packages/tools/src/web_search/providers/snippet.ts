/** Structured search APIs return evidence passages rather than short search
 * snippets. Keep them useful but bounded so one result cannot consume the
 * tool-result budget. */
export function clipSearchSnippet(text: string, maxChars = 600): string {
  const normalized = text.replace(/\r/g, "").trim();
  if (normalized.length <= maxChars) return normalized;
  const cut = normalized.slice(0, maxChars);
  const boundary = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("\n"), cut.lastIndexOf(" "));
  return `${cut.slice(0, boundary > maxChars * 0.6 ? boundary : maxChars).trimEnd()}…`;
}

/** Semantic keyless providers do not expose strict locale filters. Carry the
 * caller's intent in their objective field instead of silently dropping it. */
export function searchObjective(
  query: string,
  locale: {
    language?: string | undefined;
    region?: string | undefined;
    freshness?: string | undefined;
  },
): string {
  const guidance: string[] = [];
  if (locale.language || locale.region) {
    guidance.push(`prefer results in ${locale.language ?? "the query language"} for ${locale.region ?? "the query's region"}`);
  }
  if (locale.freshness) guidance.push(`restrict results to publications from the past ${locale.freshness}`);
  return guidance.length > 0
    ? `${query}
Search guidance: ${guidance.join("; ")}.`
    : query;
}
