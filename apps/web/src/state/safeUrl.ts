// biome-ignore-all lint/suspicious/noControlCharactersInRegex: matching ANSI/control bytes is intentional
/**
 * External-URL restriction for links and window.open targets. OAuth and
 * marketplace URLs are server-controlled (a malicious MCP server picks its own
 * authorization URL, and the user is expected to click it), so only http(s) may
 * ever become a navigation — anything else (javascript:, data:, file:) must
 * render as inert text. Browsers strip ASCII whitespace and control characters
 * before parsing the scheme, so the check does the same before matching.
 */
export function safeExternalUrl(url: string): string | null {
  const normalized = url.replace(/[\u0000-\u0020]/g, "");
  return /^https?:\/\//i.test(normalized) ? url.trim() : null;
}
