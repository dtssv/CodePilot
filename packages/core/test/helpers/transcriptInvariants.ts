// Transcript invariant assertions for crash/recovery testing. These are the
// properties the append-only JSONL must satisfy no matter where the process
// died — if one breaks, recovery logic downstream is reasoning about a lie.

import type { Event } from "../../src/types.js";
import { hashVolatileText } from "@codepilot/system-prompt";

export interface InvariantViolation {
  invariant: string;
  detail: string;
}

/** Check every invariant and return all violations (empty = clean). */
export function transcriptViolations(events: readonly Event[]): InvariantViolation[] {
  const out: InvariantViolation[] = [];
  const v = (invariant: string, detail: string): void => {
    out.push({ invariant, detail });
  };

  // 1. Node-chain integrity: every treeParent resolves to a node that appears
  // EARLIER in the log, and node ids are unique. A dangling or forward parent
  // means the branch projection cannot reconstruct this history.
  const seen = new Set<string>();
  for (const e of events) {
    const nodeId = (e as { nodeId?: string }).nodeId;
    const treeParent = (e as { treeParent?: string }).treeParent;
    if (!nodeId) continue;
    if (seen.has(nodeId)) v("chain-unique", `duplicate nodeId ${nodeId}`);
    if (treeParent && !seen.has(treeParent)) {
      v("chain-order", `${nodeId} chains to ${treeParent}, which does not appear earlier`);
    }
    seen.add(nodeId);
  }

  for (const e of events) {
    if (e.type !== "context_injection") continue;
    const text = (e as { text?: unknown }).text;
    const hash = (e as { hash?: unknown }).hash;
    if (typeof text !== "string" || typeof hash !== "string" || hash !== hashVolatileText(text)) {
      v("injection-hash", `context_injection hash does not match its text`);
    }
  }

  // 2. Input uniqueness: the same user message id never appears twice, and no
  // two user messages carry the same inbox item id (double admission).
  const msgIds = new Set<string>();
  const inboxIds = new Set<string>();
  for (const e of events) {
    if (e.type !== "message" || e.role !== "user") continue;
    if (msgIds.has(e.id)) v("input-unique", `duplicate user message id ${e.id}`);
    msgIds.add(e.id);
    const inboxItemId = (e as { inboxItemId?: string }).inboxItemId;
    if (inboxItemId) {
      if (inboxIds.has(inboxItemId)) v("inbox-single-consume", `inbox item ${inboxItemId} admitted twice`);
      inboxIds.add(inboxItemId);
    }
  }

  // 3. Admission before execution: the first `running` status carrying an
  // execution claim must come after the user message that owns the turn.
  let sawUser = false;
  for (const e of events) {
    if (e.type === "message" && e.role === "user") sawUser = true;
    if (e.type === "status" && e.status === "running" && e.claim && !sawUser) {
      v("admission-before-claim", "execution claim appears before any durable user input");
      break;
    }
  }

  // 4. Write-ahead ordering: a tool_started row never precedes the tool_call
  // it belongs to.
  // First occurrence wins: a retry may re-issue the same tool_use id after the
  // original lifecycle closed (real result recorded). The started row belongs
  // to the first invocation chain, so later re-issues must not overwrite the
  // position map — the invariant is "no started row without an earlier call".
  const callPositions = new Map<string, number>();
  events.forEach((e, i) => {
    if (e.type === "tool_call" && !callPositions.has(e.id)) callPositions.set(e.id, i);
    if (e.type === "message" && e.role === "assistant") {
      for (const b of e.content) {
        if (b.type === "tool_use" && !callPositions.has(b.id)) callPositions.set(b.id, i);
      }
    }
  });
  events.forEach((e, i) => {
    if (e.type !== "tool_started") return;
    const pos = callPositions.get(e.toolCallId);
    if (pos === undefined) v("wal-after-call", `tool_started ${e.toolCallId} has no earlier tool_call`);
    else if (pos > i) v("wal-after-call", `tool_started ${e.toolCallId} at ${i} precedes its call at ${pos}`);
  });

  return out;
}

/** Post-reconciliation invariant: every tool_use anywhere in the transcript
 * has exactly one tool_result (real or sealed). */
export function unansweredAfterReconcile(events: readonly Event[]): string[] {
  const calls = new Set<string>();
  const results = new Set<string>();
  for (const e of events) {
    if (e.type === "tool_call") calls.add(e.id);
    if (e.type === "message" && e.role === "assistant") {
      for (const b of e.content) if (b.type === "tool_use") calls.add(b.id);
    }
    if (e.type === "tool_result") results.add(e.toolCallId);
  }
  // A superseded raw call legitimately has no model-visible pairing.
  for (const e of events) {
    if (e.type === "tool_invocation" && e.phase === "finished" && e.parentToolCallId === undefined && e.error?.code === "superseded") {
      calls.delete(e.invocationId);
    }
  }
  return [...calls].filter((id) => !results.has(id));
}

export function formatViolations(violations: readonly InvariantViolation[]): string {
  return violations.map((v) => `${v.invariant}: ${v.detail}`).join("\n");
}
