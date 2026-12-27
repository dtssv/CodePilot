// Input fingerprints for deterministic replay. A replay is only a strong
// oracle when the provider call at replay time sees the SAME conversation the
// original call saw — without verification a drifted agent loop silently
// replays responses into a different conversation and the oracle lies.
//
// Scope honesty: the fingerprint covers the conversation transcript (message
// roles + semantic content), not the system prompt or tool definitions —
// those are environmental and captured by the replay harness's own fixtures.
// Canonicalization is deliberately structural (roles, text, tool call
// name/id/input, tool result id/content) so both the event-log derivation
// and the provider-side messages produce the same digest for the same
// conversation.

import { createHash } from "node:crypto";

/** Canonical content pieces of one conversation message, in order. */
type CanonPiece = { t: "text"; text: string } | { t: "tool_use"; id: string; name: string; input: unknown } | { t: "tool_result"; id: string; text: string };

type CanonMessage = { role: string; pieces: CanonPiece[] };

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "undefined";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const rec = value as Record<string, unknown>;
  return `{${Object.keys(rec)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableStringify(rec[k])}`)
    .join(",")}}`;
}

/** SHA-256 over the canonical conversation shape. */
export function fingerprintCanon(messages: readonly CanonMessage[]): string {
  const h = createHash("sha256");
  for (const m of messages) {
    h.update(m.role);
    h.update("\0");
    for (const p of m.pieces) {
      h.update(p.t);
      h.update("\x01");
      if (p.t === "text") h.update(p.text);
      else if (p.t === "tool_use") h.update(`${p.id}\x02${p.name}\x02${stableStringify(p.input)}`);
      else h.update(`${p.id}\x02${p.text}`);
      h.update("\0");
    }
    h.update("\n");
  }
  return h.digest("hex").slice(0, 32);
}

/** Canonicalize provider-side messages (replay-time input). Images/documents
 * and reasoning blocks are reduced to presence markers — their bytes do not
 * survive the event log, so both sides agree to compare shape, not payload. */
export function canonFromProviderMessages(messages: readonly { role: string; content: readonly unknown[] }[]): CanonMessage[] {
  const out: CanonMessage[] = [];
  for (const m of messages) {
    const pieces: CanonPiece[] = [];
    for (const c of m.content) {
      const b = c as Record<string, unknown>;
      if (b.type === "text") pieces.push({ t: "text", text: String(b.text ?? "") });
      else if (b.type === "tool_use") {
        pieces.push({
          t: "tool_use",
          id: String(b.id ?? ""),
          name: String(b.name ?? ""),
          input: b.input,
        });
      } else if (b.type === "tool_result") {
        pieces.push({
          t: "tool_result",
          id: String(b.toolCallId ?? ""),
          text: String(b.content ?? ""),
        });
      } else if (b.type === "image" || b.type === "document") {
        pieces.push({ t: "text", text: `[${b.type}]` });
      }
      // reasoning blocks: transcript-only, excluded by both sides
    }
    out.push({ role: m.role, pieces });
  }
  return out;
}

/** Canonicalize session events (derivation-time truth). Returns the
 * conversation prefix BEFORE the given event index — what the provider call
 * that produced that event saw. */
export function canonFromEvents(
  events: readonly {
    type: string;
    role?: string | undefined;
    content?: unknown | undefined;
    id?: string | undefined;
    name?: string | undefined;
    input?: unknown | undefined;
    text?: string | undefined;
    isError?: boolean | undefined;
  }[],
  beforeIndex: number,
): CanonMessage[] {
  const out: CanonMessage[] = [];
  for (let i = 0; i < beforeIndex && i < events.length; i++) {
    const e = events[i]!;
    if (e.type === "message") {
      const pieces: CanonPiece[] = [];
      for (const c of Array.isArray(e.content) ? e.content : []) {
        const b = c as Record<string, unknown>;
        if (b.type === "text") pieces.push({ t: "text", text: String(b.text ?? "") });
        else if (b.type === "tool_use") {
          pieces.push({
            t: "tool_use",
            id: String(b.id ?? ""),
            name: String(b.name ?? ""),
            input: b.input,
          });
        } else if (b.type === "tool_result") {
          pieces.push({
            t: "tool_result",
            id: String(b.toolCallId ?? b.id ?? ""),
            text: String(b.content ?? ""),
          });
        } else if (b.type === "image" || b.type === "document") {
          pieces.push({ t: "text", text: `[${b.type}]` });
        }
      }
      out.push({ role: e.role ?? "unknown", pieces });
    } else if (e.type === "tool_result") {
      // Standalone tool_result event rows (the durable log shape) map onto the
      // provider's tool_result inside the next user message — canonicalize to
      // the same piece shape so both sides hash identically.
      out.push({
        role: "user",
        pieces: [
          {
            t: "tool_result",
            id: String(e.id ?? ""),
            text: String(e.text ?? ""),
          },
        ],
      });
    }
  }
  return out;
}
