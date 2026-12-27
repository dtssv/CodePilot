// Plugin context transform: a source-safe rewrite of the provider message
// view. A plugin may prune / window / inject-memory into what the model sees
// for a turn without touching the persisted transcript — the transform runs
// on a copy (after fold/compaction), discarded after the request. The result
// is validated; on any problem it falls back to the untransformed view.

import type { ProviderMessage, ProviderMessageContent } from "@codepilot/contracts/chatProvider.js";
import type { Event } from "@codepilot/contracts/events.js";

/** Result of validating a transformed view. */
interface ContextTransformCheck {
  ok: boolean;
  /** Human-readable reason when `ok` is false. */
  reason?: string | undefined;
}

const LEGAL_ROLES = new Set(["user", "assistant", "system"]);

/**
 * Validate a plugin-transformed provider view. Rejects (falling back to the
 * untransformed view) when not a non-empty array, has an illegal role/non-array
 * content, or breaks the tool_use↔tool_result pairing. Does NOT require order/text.
 */
export function validateTransformedView(view: unknown): ContextTransformCheck {
  if (!Array.isArray(view) || view.length === 0) {
    return {
      ok: false,
      reason: "transform returned an empty or non-array view",
    };
  }
  const toolUseIds = new Set<string>();
  const toolResultIds = new Set<string>();
  for (const msg of view as ProviderMessage[]) {
    if (!msg || typeof msg !== "object") {
      return { ok: false, reason: "a message is not an object" };
    }
    if (!LEGAL_ROLES.has(msg.role)) {
      return { ok: false, reason: `illegal role: ${String(msg.role)}` };
    }
    if (!Array.isArray(msg.content)) {
      return { ok: false, reason: "a message has non-array content" };
    }
    for (const part of msg.content as ProviderMessageContent[]) {
      if (!part || typeof part !== "object" || typeof part.type !== "string") {
        return { ok: false, reason: "a content block is malformed" };
      }
      if (part.type === "tool_use") toolUseIds.add(part.id);
      else if (part.type === "tool_result") toolResultIds.add(part.toolCallId);
    }
  }
  // Every tool_use kept must still have its tool_result, and every tool_result
  // kept must still answer a present tool_use. A plugin that drops one half of
  // a pair produces a request the provider will reject.
  for (const id of toolUseIds) {
    if (!toolResultIds.has(id)) {
      return {
        ok: false,
        reason: `tool_use ${id} has no matching tool_result`,
      };
    }
  }
  for (const id of toolResultIds) {
    if (!toolUseIds.has(id)) {
      return {
        ok: false,
        reason: `tool_result ${id} answers no present tool_use`,
      };
    }
  }
  return { ok: true };
}

/**
 * Apply a plugin context transform to a provider view, fail-soft. Runs the
 * transform on a structural copy, validates it, returns the transformed view —
 * or the ORIGINAL when absent/throwing/invalid (`onReject` gets the reason).
 */
export async function applyContextTransform(
  view: ProviderMessage[],
  transform: ((view: ProviderMessage[]) => ProviderMessage[] | Promise<ProviderMessage[]>) | undefined,
  onReject?: (reason: string) => void,
): Promise<ProviderMessage[]> {
  if (!transform) return view;
  let next: ProviderMessage[];
  try {
    // structuredClone keeps the transform from mutating the live view even if
    // it edits in place and returns the same reference. Promise-returning
    // transforms are first-class: isolated plugin runtimes apply theirs in
    // the worker process over RPC.
    next = await transform(structuredClone(view));
  } catch (err) {
    onReject?.(`context transform threw: ${(err as Error).message}`);
    return view;
  }
  const check = validateTransformedView(next);
  if (!check.ok) {
    onReject?.(`context transform produced an invalid view: ${check.reason}`);
    return view;
  }
  return next;
}

/**
 * Apply `context_edit` events to a transcript copy for model-facing rendering.
 * Last edit per target wins. Message events: a string replacement rewrites the
 * content into a single text block; `null` hides the message. Tool results
 * cannot vanish (every tool_use needs a paired result), so `null` redacts the
 * content into a placeholder and a string substitutes it. Edit events
 * themselves never render. The input array is not mutated.
 */
export function projectContextEdits(transcript: readonly Event[]): Event[] {
  const edits = new Map<string, string | null>();
  let hasEdits = false;
  for (const e of transcript) {
    if (e.type === "context_edit") {
      edits.set(e.target, e.replacement);
      hasEdits = true;
    }
  }
  if (!hasEdits) return transcript as Event[];
  const out: Event[] = [];
  for (const e of transcript) {
    if (e.type === "message" && edits.has(e.id)) {
      const replacement = edits.get(e.id)!;
      if (replacement === null) continue;
      out.push({
        ...e,
        content: [{ type: "text", text: replacement }],
        images: undefined,
      });
      continue;
    }
    if (e.type === "tool_result" && edits.has(e.toolCallId)) {
      const replacement = edits.get(e.toolCallId)!;
      out.push({
        ...e,
        content: replacement ?? "[content redacted from model context]",
      });
      continue;
    }
    out.push(e);
  }
  return out;
}
