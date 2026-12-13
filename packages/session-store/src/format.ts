// Session file header: format version + optional fork provenance. Pure
// helpers so the JSONL loaders and the metadata index share one parser
// without pulling in the full persistence module.

import type { ForkOrigin } from "@codepilot/contracts/session.js";
import { SESSION_FORMAT_VERSION } from "./migrate.js";

/** First line of every session file. */
export function formatSessionHeaderLine(forkedFrom?: ForkOrigin): string {
  return JSON.stringify({
    type: "format",
    version: SESSION_FORMAT_VERSION,
    ...(forkedFrom ? { forkedFrom } : {}),
  });
}

export function parseSessionFormatHeader(parsed: unknown): number | null {
  if (
    parsed &&
    typeof parsed === "object" &&
    (parsed as { type?: unknown }).type === "format" &&
    typeof (parsed as { version?: unknown }).version === "number"
  ) {
    return (parsed as { version: number }).version;
  }
  return null;
}

/** Read the fork origin from a parsed format header (undefined for normal
 * sessions and for old copied forks). */
export function parseSessionForkOrigin(parsed: unknown): ForkOrigin | undefined {
  if (
    !parsed ||
    typeof parsed !== "object" ||
    (parsed as { type?: unknown }).type !== "format"
  ) {
    return undefined;
  }
  const raw = (parsed as { forkedFrom?: unknown }).forkedFrom;
  if (!raw || typeof raw !== "object") return undefined;
  const f = raw as { sessionId?: unknown; atEventIndex?: unknown; fullHistory?: unknown };
  if (typeof f.sessionId !== "string" || f.sessionId.length === 0) return undefined;
  return {
    sessionId: f.sessionId,
    ...(typeof f.atEventIndex === "number" &&
    Number.isInteger(f.atEventIndex) &&
    f.atEventIndex >= 0
      ? { atEventIndex: f.atEventIndex }
      : {}),
    ...(f.fullHistory === true ? { fullHistory: true } : {}),
  };
}
