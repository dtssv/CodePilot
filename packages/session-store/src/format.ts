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
    (parsed as { type?: unknown | undefined }).type === "format" &&
    typeof (parsed as { version?: unknown | undefined }).version === "number"
  ) {
    return (parsed as { version: number }).version;
  }
  return null;
}

/** Physical cut of a parent JSONL at fork time. `lastIncludedId` selects the
 * line of that event; omit it to freeze the whole current file. */
export function parentForkCut(text: string, lastIncludedId?: string): { atByteOffset: number; atEventSeq: number } {
  const buf = Buffer.from(text, "utf8");
  if (!lastIncludedId) {
    return { atByteOffset: buf.length, atEventSeq: countEventLines(text) };
  }
  let byte = 0;
  let seq = 0;
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const hasNl = i < lines.length - 1 || text.endsWith("\n");
    const next = byte + Buffer.byteLength(line, "utf8") + (hasNl ? 1 : 0);
    if (line.trim().length > 0) {
      try {
        const parsed = JSON.parse(line) as {
          type?: unknown | undefined;
          id?: unknown | undefined;
        };
        if (parsed.type !== "format" && typeof parsed.type === "string") seq += 1;
        if (parsed.id === lastIncludedId) {
          return { atByteOffset: Math.min(next, buf.length), atEventSeq: seq };
        }
      } catch {
        /* a corrupt line still occupies its bytes */
      }
    }
    byte = next;
  }
  return { atByteOffset: buf.length, atEventSeq: countEventLines(text) };
}

function countEventLines(text: string): number {
  let n = 0;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as { type?: unknown | undefined };
      if (parsed.type !== "format" && typeof parsed.type === "string") n += 1;
    } catch {
      /* ignore */
    }
  }
  return n;
}

/** Read the fork origin from a parsed format header (undefined for normal
 * sessions and for old copied forks). */
export function parseSessionForkOrigin(parsed: unknown): ForkOrigin | undefined {
  if (!parsed || typeof parsed !== "object" || (parsed as { type?: unknown | undefined }).type !== "format") {
    return undefined;
  }
  const raw = (parsed as { forkedFrom?: unknown | undefined }).forkedFrom;
  if (!raw || typeof raw !== "object") return undefined;
  const f = raw as {
    sessionId?: unknown | undefined;
    atEventIndex?: unknown | undefined;
    atByteOffset?: unknown | undefined;
    atEventSeq?: unknown | undefined;
    fullHistory?: unknown | undefined;
  };
  if (typeof f.sessionId !== "string" || f.sessionId.length === 0) return undefined;
  const nonNegInt = (value: unknown): number | undefined => (typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined);
  const atEventIndex = nonNegInt(f.atEventIndex);
  const atByteOffset = nonNegInt(f.atByteOffset);
  const atEventSeq = nonNegInt(f.atEventSeq);
  return {
    sessionId: f.sessionId,
    ...(atEventIndex !== undefined ? { atEventIndex } : {}),
    ...(atByteOffset !== undefined ? { atByteOffset } : {}),
    ...(atEventSeq !== undefined ? { atEventSeq } : {}),
    ...(f.fullHistory === true ? { fullHistory: true } : {}),
  };
}
