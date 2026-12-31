/**
 * Consistency assertion: model-visible equals logged — the non-folded portions
 * of provider messages must exactly match persisted events. Runs every turn via
 * `consistencyCheck` config. @module consistency
 */
import type { ProviderMessage, ProviderMessageContent } from "@codepilot/contracts/chatProvider.js";
import type { Event } from "@codepilot/contracts/events.js";
import { buildProviderMessages, compactTranscriptToProviderMessages, type ProviderViewOptions } from "./agentMessages.js";
import { withRecoveryHint } from "@codepilot/contracts/errorRecovery.js";

/**
 * Whether the CODEPILOT_ASSERT_CONSISTENCY env override forces the throwing
 * path (for tests/CI). Env unset means "defer to config", not "disabled".
 */
export function consistencyAssertEnabled(): boolean {
  return process.env.CODEPILOT_ASSERT_CONSISTENCY === "1" || process.env.CODEPILOT_ASSERT_CONSISTENCY === "true";
}

export class ConsistencyError extends Error {
  constructor(
    message: string,
    readonly details: { expected: unknown; actual: unknown; context: string },
  ) {
    super(message);
    this.name = "ConsistencyError";
  }
}

/**
 * Verify provider messages are consistent with the persisted event log.
 * Only the recent (non-folded) messages are checked — folded results may differ.
 * @throws {ConsistencyError} on any divergence in the non-folded portion.
 */
export function assertConsistency(providerMessages: ProviderMessage[], events: Event[], keepRecent = 8, viewOptions?: ProviderViewOptions | undefined): void {
  // Reconstruct the "ground truth" provider messages WITHOUT folding, then
  // compare the tail. Folding only rewrites messages older than the
  // `keepRecent` cutoff, so the last half-window must match exactly. When the
  // caller supplies its provider-view options, the ground truth goes through
  // the same provider-only transforms (reasoning replay filter, media
  // preflight/bounds, image drop) so legitimate wire rewrites are not flagged.
  const full = viewOptions ? buildProviderMessages(events, [], "", undefined, viewOptions) : compactTranscriptToProviderMessages(events, "");
  const tailGroundTruth = full.slice(-Math.max(1, Math.floor(keepRecent / 2)));
  const providerTail = providerMessages.slice(-tailGroundTruth.length);
  if (providerTail.length < tailGroundTruth.length) {
    throw new ConsistencyError(
      `Provider message tail is shorter than expected: got ${providerTail.length} messages, expected at least ${tailGroundTruth.length}`,
      {
        expected: tailGroundTruth.length,
        actual: providerTail.length,
        context: "tail-length",
      },
    );
  }
  // Strict pairwise comparison walking from the newest message backwards.
  // A compaction/trim summary boundary rewrites everything older than it by
  // design (dropped content is merged into the handoff stub), so comparison
  // stops at the first summary marker — messages newer than the boundary are
  // never legitimately rewritten and must match exactly.
  const SUMMARY_MARKER = "[Earlier conversation summary]";
  const isSummary = (m: ProviderMessage): boolean => m.content.some((b) => b.type === "text" && b.text.startsWith(SUMMARY_MARKER));
  const compareCount = Math.min(providerTail.length, tailGroundTruth.length);
  for (let i = 0; i < compareCount; i++) {
    const expected = tailGroundTruth[tailGroundTruth.length - 1 - i]!;
    const actual = providerTail[providerTail.length - 1 - i]!;
    if (isSummary(actual) || isSummary(expected)) break;
    assertMessageEqual(actual, expected, `tail[${i}]`);
  }
}

function assertMessageEqual(actual: ProviderMessage, expected: ProviderMessage, ctx: string): void {
  if (actual.role !== expected.role) {
    throw new ConsistencyError(`Role mismatch at ${ctx}: expected ${expected.role}, got ${actual.role}`, {
      expected: expected.role,
      actual: actual.role,
      context: ctx,
    });
  }
  const aBlocks = actual.content;
  const eBlocks = expected.content;
  if (aBlocks.length !== eBlocks.length) {
    throw new ConsistencyError(`Block count mismatch at ${ctx}: expected ${eBlocks.length}, got ${aBlocks.length}`, {
      expected: eBlocks.length,
      actual: aBlocks.length,
      context: ctx,
    });
  }
  for (let i = 0; i < eBlocks.length; i++) {
    assertBlockEqual(aBlocks[i]!, eBlocks[i]!, `${ctx}.block[${i}]`);
  }
}

function assertBlockEqual(actual: ProviderMessageContent, expected: ProviderMessageContent, ctx: string): void {
  if (actual.type !== expected.type) {
    throw new ConsistencyError(`Block type mismatch at ${ctx}: expected ${expected.type}, got ${actual.type}`, {
      expected: expected.type,
      actual: actual.type,
      context: ctx,
    });
  }
  if (actual.type === "text" && expected.type === "text") {
    if (actual.text !== expected.text) {
      throw new ConsistencyError(`Text mismatch at ${ctx}`, {
        expected: expected.text.slice(0, 200),
        actual: actual.text.slice(0, 200),
        context: ctx,
      });
    }
  } else if (actual.type === "tool_use" && expected.type === "tool_use") {
    if (actual.id !== expected.id || actual.name !== expected.name) {
      throw new ConsistencyError(`Tool-use id/name mismatch at ${ctx}`, {
        expected: `${expected.name}(${expected.id})`,
        actual: `${actual.name}(${actual.id})`,
        context: ctx,
      });
    }
    // Input must match exactly (deep equality via JSON).
    const aj = JSON.stringify(actual.input);
    const ej = JSON.stringify(expected.input);
    if (aj !== ej) {
      throw new ConsistencyError(`Tool-use input mismatch at ${ctx}`, {
        expected: ej?.slice(0, 200),
        actual: aj?.slice(0, 200),
        context: ctx,
      });
    }
  } else if (actual.type === "tool_result" && expected.type === "tool_result") {
    if (actual.toolCallId !== expected.toolCallId) {
      throw new ConsistencyError(`Tool-result toolCallId mismatch at ${ctx}`, {
        expected: expected.toolCallId,
        actual: actual.toolCallId,
        context: ctx,
      });
    }
    if (actual.content !== expected.content) {
      // A tail tool_result may have been legitimately compacted under budget
      // pressure (the real build folds/truncates what this fixed-window rebuild
      // left whole). Treat a recognised fold stub/truncation as consistent.
      if (isCompactedToolResult(String(actual.content), String(expected.content))) return;
      throw new ConsistencyError(`Tool-result content mismatch at ${ctx}`, {
        expected: String(expected.content).slice(0, 200),
        actual: String(actual.content).slice(0, 200),
        context: ctx,
      });
    }
  }
}

/**
 * True when `actual` is a legitimate micro-compaction of `expected`: a fold
 * stub (`[folded …]`) or hard-trim truncation (`… [truncated to fit context window.]`).
 */
function isCompactedToolResult(actual: string, expected: string): boolean {
  // Fold stubs — see summariseToolResult / foldForBudget in compaction.ts.
  if (actual.startsWith("[folded tool_result") || actual.startsWith("[folded ")) return true;
  // Hard-trim truncation keeps a head+tail of the original and injects a
  // notice. Require the notice AND that the provider content is strictly
  // shorter than the full content (a real truncation, not a rewrite).
  if (actual.includes("[truncated to fit context window.]") && actual.length < expected.length) {
    return true;
  }
  return false;
}
/**
 * I7 — attempt events are control-plane records and must never reach the
 * model. Proven by reconstruction: conversion of the raw event log must be
 * identical to conversion of the attempt-filtered log. Any difference means
 * an attempt leaked into the send view.
 */
export function assertNoAttemptLeak(events: Event[]): void {
  const unfiltered = compactTranscriptToProviderMessages(events, "");
  const filtered = compactTranscriptToProviderMessages(
    events.filter((e) => e.type !== "attempt"),
    "",
  );
  if (JSON.stringify(unfiltered) !== JSON.stringify(filtered)) {
    throw new ConsistencyError("attempt events leaked into the provider send view", {
      expected: filtered.length,
      actual: unfiltered.length,
      context: "attempt-leak",
    });
  }
}

/**
 * I4 — engine notices ride the transient `<runtime_context>` envelope and must
 * never be persisted as user messages. A forged user message rewrites what the
 * human actually said; the durable log is the audit source of truth, so any
 * occurrence is a hard violation.
 */
export function assertNoForgedUserMessages(events: Event[]): void {
  for (const e of events) {
    if (e.type !== "message" || e.role !== "user") continue;
    const text = e.content
      .filter((b) => b.type === "text")
      .map((b) => (b as { text: string }).text)
      .join("\n");
    if (text.includes("<runtime_context>")) {
      throw new ConsistencyError("engine notice persisted as a user message", {
        expected: "transient runtime_context",
        actual: text.slice(0, 200),
        context: "forged-user",
      });
    }
  }
}

/** Consistency gate over the non-folded provider tail vs the persisted event
 * log. Throw mode (or the env-forced assertion) verifies the full invariant
 * set; warn mode reports divergence as a recoverable error and lets the turn
 * proceed. */
export async function runConsistencyGate(args: {
  view: Parameters<typeof assertConsistency>[0];
  events: Parameters<typeof assertConsistency>[1];
  mode: "warn" | "throw" | "off";
  forceThrow: boolean;
  emitAux: (e: Event) => Promise<void>;
  viewOptions?: ProviderViewOptions | undefined;
}): Promise<void> {
  if (args.forceThrow || args.mode === "throw") {
    assertConsistency(args.view, args.events, 8, args.viewOptions);
    assertNoAttemptLeak(args.events);
    assertNoForgedUserMessages(args.events);
    return;
  }
  if (args.mode !== "warn") return;
  try {
    assertConsistency(args.view, args.events, 8, args.viewOptions);
  } catch (err) {
    await args.emitAux(
      withRecoveryHint({
        type: "error",
        message: `consistency check: provider messages diverge from the event log — ${(err as Error).message}`,
        recoverable: true,
      }),
    );
  }
}
