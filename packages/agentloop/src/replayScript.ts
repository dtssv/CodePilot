// Log-driven replay scripts: derive a per-provider-call script from a session
// JSONL so a run can be replayed without an API key. Three call states cover
// everything the transcript can evidence:
//
// - `chunks`: the call completed — content rebuilt from the sealed assistant
//   message it produced.
// - `throw`: the call failed — evidenced by an `attempt` control row (the
//   durable record deliberately carries the failure classification, never the
//   raw provider error). Partial output is reconstructible only when the
//   failure was sealed into the transcript; anything beyond that is what the
//   override sidecar is for.
// - `hang`: the call never completed — the transcript ends mid-turn or the
//   run was aborted with the stream still open. Replaying the hang reproduces
//   the abort/cancel path deterministically.
//
// Chunk granularity is NOT in the transcript (text blocks are whole, not
// deltas) — derivation emits one chunk per block, and the sidecar can refine
// granularity where a scenario depends on it.

import type { ToolUseBlock } from "@codepilot/contracts/blocks.js";
import { canonFromEvents, fingerprintCanon } from "./replayFingerprint.js";

/** Fingerprint of the conversation prefix before `beforeIndex` — what the
 * provider call evidenced at that index saw as its input transcript. */
function fingerprintForIndex(events: readonly import("@codepilot/contracts/events.js").Event[], beforeIndex: number): string {
  return fingerprintCanon(canonFromEvents(events as never, beforeIndex));
}
import type { Event } from "@codepilot/contracts/events.js";

export type ReplayChunk = { kind: "text"; text: string } | { kind: "tool_call"; id: string; name: string; input: unknown };

export type ReplayScriptEntry =
  | {
      kind: "chunks";
      chunks: ReplayChunk[];
      finishReason: string;
      inputFingerprint?: string | undefined;
    }
  | {
      kind: "throw";
      chunks: ReplayChunk[];
      error: string;
      failureKind?: string | undefined;
      inputFingerprint?: string | undefined;
    }
  | {
      kind: "hang";
      chunks: ReplayChunk[];
      inputFingerprint?: string | undefined;
    };

export interface ReplayScript {
  version: 1;
  entries: ReplayScriptEntry[];
}

/** Sidecar shape: per-call overrides win over derived entries wholesale
 * (index-addressed), because partial edits to a chunk list are more fragile
 * than restating the call. */
export interface ReplaySidecar {
  overrides?: Record<number, ReplayScriptEntry> | undefined;
}

function messageChunks(e: Extract<Event, { type: "message" }>): ReplayChunk[] {
  const chunks: ReplayChunk[] = [];
  for (const b of e.content) {
    if (b.type === "text" && b.text.length > 0) chunks.push({ kind: "text", text: b.text });
    else if (b.type === "tool_use") {
      chunks.push({
        kind: "tool_call",
        id: b.id,
        name: b.name,
        input: (b as ToolUseBlock).input,
      });
    }
  }
  return chunks;
}

/**
 * Derive the per-call script from session events. Walk order is provider-call
 * order: control rows (`attempt`) settle before the next call starts, and the
 * sealed assistant message of a successful call precedes its tool results.
 *
 * Pairing rules:
 * - retry/error outcome → throw entry. Partial output of a regenerated
 *   attempt is deliberately absent from the transcript, so the chunks stay
 *   empty; replaying the empty throw reproduces the identical discard.
 * - sealed outcome → throw entry whose chunks are the partial output the seal
 *   kept: the next assistant message row IS that partial, so it fills the
 *   throw instead of becoming a completed call.
 * - aborted outcome, or trailing admitted tool_calls no message ever sealed
 *   (crash mid-stream) → hang entry rebuilt from the admission rows.
 */
export function deriveReplayScript(events: readonly Event[], opts?: { fingerprints?: boolean | undefined }): ReplayScript {
  const entries: ReplayScriptEntry[] = [];
  // Fingerprint support: the input of the provider call that produced an
  // entry is the conversation prefix BEFORE the event that evidences it.
  // canonFromEvents/fingerprintCanon normalize both this side and the
  // replay-time provider messages into the same shape.
  const fp = (beforeIndex: number): string | undefined => {
    if (!opts?.fingerprints) return undefined;
    // Lazy import cycle avoidance: the fingerprint module is a leaf.
    return fingerprintForIndex(events as never, beforeIndex) as string;
  };
  let sealedPending = false;
  let orphanCalls: ReplayChunk[] = [];
  let sawAbort = false;

  const flushOrphans = (): void => {
    if (orphanCalls.length > 0 || sawAbort) {
      entries.push({
        kind: "hang",
        chunks: orphanCalls,
        ...(fp(events.length) ? { inputFingerprint: fp(events.length) } : {}),
      });
      orphanCalls = [];
      sawAbort = false;
    }
  };

  for (let eventIndex = 0; eventIndex < events.length; eventIndex++) {
    const e = events[eventIndex]!;
    if (e.type === "attempt") {
      if (e.outcome === "retry" || e.outcome === "error") {
        entries.push({
          kind: "throw",
          chunks: [],
          error: `replay of a ${e.failureKind ?? "transient"} provider failure`,
          ...(e.failureKind ? { failureKind: e.failureKind } : {}),
          ...(fp(eventIndex) ? { inputFingerprint: fp(eventIndex) } : {}),
        });
      } else if (e.outcome === "sealed") {
        sealedPending = true;
      } else if (e.outcome === "aborted") {
        sawAbort = true;
      }
      continue;
    }
    if (e.type === "tool_call") {
      orphanCalls.push({
        kind: "tool_call",
        id: e.id,
        name: e.name,
        input: e.input,
      });
      continue;
    }
    if (e.type === "message" && e.role === "assistant") {
      const chunks = messageChunks(e);
      if (chunks.length === 0) continue;
      // Every tool_use sealed into this message was never orphaned.
      const sealedIds = new Set(chunks.filter((c) => c.kind === "tool_call").map((c) => (c as { id: string }).id));
      orphanCalls = orphanCalls.filter((c) => !(c.kind === "tool_call" && sealedIds.has(c.id)));
      if (sawAbort) {
        // The abort path seals whatever partial content streamed before the
        // cancellation into an assistant message — but the provider call never
        // completed. Those chunks belong to the hang, not to a finished call.
        entries.push({
          kind: "hang",
          chunks,
          ...(fp(eventIndex) ? { inputFingerprint: fp(eventIndex) } : {}),
        });
        orphanCalls = [];
        sawAbort = false;
        continue;
      }
      if (sealedPending) {
        entries.push({
          kind: "throw",
          chunks,
          error: "replay of the sealed provider failure",
          ...(fp(eventIndex) ? { inputFingerprint: fp(eventIndex) } : {}),
        });
        sealedPending = false;
      } else {
        const hasTool = chunks.some((c) => c.kind === "tool_call");
        entries.push({
          kind: "chunks",
          chunks,
          finishReason: hasTool ? "tool_use" : "stop",
          ...(fp(eventIndex) ? { inputFingerprint: fp(eventIndex) } : {}),
        });
      }
    }
  }
  flushOrphans();

  return { version: 1, entries };
}

/** Merge sidecar overrides over the derived script (whole-entry replacement). */
export function applyReplayOverrides(script: ReplayScript, sidecar: ReplaySidecar | undefined): ReplayScript {
  if (!sidecar?.overrides) return script;
  const entries = script.entries.slice();
  for (const [k, v] of Object.entries(sidecar.overrides)) {
    const idx = Number(k);
    if (Number.isInteger(idx) && idx >= 0) entries[idx] = v;
  }
  return { version: 1, entries };
}

/** First end-user text prompt in a session transcript. Replay starts there;
 * later user turns are not replayed automatically because their timing is a
 * host interaction, not provider-call evidence. */
export function firstUserPrompt(events: readonly Event[]): string {
  for (const event of events) {
    if (event.type !== "message" || event.role !== "user") continue;
    const text = event.content
      .map((block) => (block.type === "text" ? block.text : ""))
      .filter(Boolean)
      .join("\n");
    if (text) return text;
  }
  throw new Error("replay fixture has no user prompt");
}
