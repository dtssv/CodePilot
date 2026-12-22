// Permission pre-adjudication for single-path write tools: while the model is
// still streaming a large write_file / edit_file input, the `path` member is
// the first root field to close. Permission evaluation for these tools is
// path-domain (rules, sandbox containment, workspace boundary), so the full
// resolution — including the interactive prompt — can start as soon as the
// path is final instead of waiting for the whole content payload to generate.
// The human review surface is preserved twice over: the input content streams
// live in the transcript while the approval card is open, and the seal-time
// verification below re-checks the decision against the complete input.
//
// Safety contract:
// - Execution still waits for the sealed call; only the decision moves earlier.
// - The precheck outcome is adopted at seal only when the sealed input's path
//   is byte-identical to the prechecked one. A mismatch (duplicate JSON keys
//   are the realistic cause — the tolerant stream parser closes the first
//   member, JSON.parse keeps the last) discards the outcome and the normal
//   resolution runs in full. Fail-closed, never fail-open.
// - The preflight recomputed at seal must not deny what the precheck allowed;
//   that re-verification already lives in resolveToolPermission's predecided
//   path.

import { StreamingJsonParser, RootStringTracker } from "@codepilot/jsonstream";
import type { ToolUseBlock } from "@codepilot/contracts/blocks.js";
import type { Event } from "@codepilot/contracts/events.js";
import type { AgentMode } from "@codepilot/contracts/modes.js";
import type { ReviewEvidence } from "@codepilot/permissions/permissionClassifier.js";
import { getTracer } from "@codepilot/telemetry/telemetry.js";
import { filterToolsByMode } from "@codepilot/toolkernel/modes.js";
import type { AgentDeps } from "@codepilot/agentkernel/types.js";
import { resolveToolPermission, type ToolPermissionOutcome } from "../agent-toolPermission.js";

/** Tools whose permission domain is a single root `path` string. Multi-path
 * tools (apply_patch) are excluded deliberately — no single field closes early
 * enough to adjudicate the whole call. */
const PRECHECK_TOOLS = new Set(["write_file", "edit_file"]);

interface PrecheckState {
  parser: StreamingJsonParser;
  tracker: RootStringTracker;
  fired: boolean;
}

export interface AdoptablePrecheck {
  /** Resolves once the early resolution settles (approved, denied, or shaped). */
  promise: Promise<ToolPermissionOutcome | undefined>;
  /** The path string the precheck adjudicated, for seal-time verification. */
  path: string;
}

/**
 * Per-turn registry. Stream fragments feed it; when a precheck fires it owns
 * the in-flight resolution so the seal-time batch preflight can adopt rather
 * than duplicate it. Entries keyed by call id never collide across retried
 * attempts (regeneration mints fresh ids), and entries for calls that never
 * seal simply go unclaimed.
 */
export class InputPrepermission {
  private readonly states = new Map<string, PrecheckState>();
  private readonly adoptable = new Map<string, AdoptablePrecheck>();
  private readonly unnamed = new Map<string, string[]>();

  constructor(
    private readonly args: {
      deps: AgentDeps;
      emit: (e: Event) => Promise<void>;
      agentMode: AgentMode;
      reviewEvidence: () => ReviewEvidence;
    },
  ) {}

  /** Consume one input fragment. Fragments arriving before the tool name is
   * known are buffered per call and replayed in order once a named fragment
   * arrives — the parser must see the exact byte stream, so dropping them
   * would corrupt every later extraction. */
  feed(toolCallId: string, toolName: string | undefined, partialJson: string): void {
    if (toolName === undefined) {
      const pending = this.unnamed.get(toolCallId) ?? [];
      pending.push(partialJson);
      this.unnamed.set(toolCallId, pending);
      return;
    }
    if (!PRECHECK_TOOLS.has(toolName)) return;
    let st = this.states.get(toolCallId);
    if (!st) {
      st = { parser: new StreamingJsonParser(), tracker: new RootStringTracker(), fired: false };
      this.states.set(toolCallId, st);
      const buffered = this.unnamed.get(toolCallId);
      if (buffered) {
        this.unnamed.delete(toolCallId);
        for (const fragment of buffered) this.feed(toolCallId, toolName, fragment);
        if (st.fired) return;
      }
    }
    if (st.fired) return;
    let events;
    try {
      events = st.parser.append(partialJson);
    } catch {
      // The tolerant parser never throws by contract; if that ever breaks the
      // precheck degrades to no-op rather than harming the stream.
      return;
    }
    st.tracker.apply(events);
    const pathMember = st.tracker.get("path");
    if (!pathMember?.closed || pathMember.text.trim() === "") return;
    st.fired = true;
    this.fire(toolCallId, toolName, pathMember.text);
  }

  /** The in-flight or settled precheck for one call, if one fired. */
  for(callId: string): AdoptablePrecheck | undefined {
    return this.adoptable.get(callId);
  }

  private fire(callId: string, toolName: string, path: string): void {
    const { deps, emit, agentMode, reviewEvidence } = this.args;
    const tool = deps.tools.get(toolName);
    if (!tool || filterToolsByMode([tool], agentMode).length === 0) return;
    let effectiveInput: unknown = { path };
    if (tool.prepareArguments) {
      try {
        const prepared = tool.prepareArguments(effectiveInput);
        if (prepared !== undefined) effectiveInput = prepared;
      } catch {
        effectiveInput = { path };
      }
    }
    // Only asks carry latency worth hiding. Allow/deny decisions are instant
    // at seal either way; firing the full resolution for them buys nothing.
    if (deps.permissions.preflightDetailed(tool, effectiveInput).decision !== "ask") return;
    const tc: ToolUseBlock = { type: "tool_use", id: callId, name: toolName, input: effectiveInput };
    const tracer = getTracer();
    const promise = resolveToolPermission({
      tc,
      deps,
      tool,
      effectiveInput,
      emit,
      endToolSpan: () => undefined,
      tracer,
      toolSpan: undefined,
      reviewEvidence,
      streamingPartial: true,
    }).then(
      (outcome) => outcome,
      () => {
        // A transport/audit failure here must not fail the call: drop the
        // precheck so the seal-time resolution runs the authoritative path.
        this.adoptable.delete(callId);
        return undefined;
      },
    );
    this.adoptable.set(callId, { promise, path });
  }
}

/** The exact path string a sealed input carries, or undefined when the shape
 * is not a single-path object. Compared with strict equality — the byte
 * stream is append-only, so any difference means the precheck adjudicated a
 * different target and must be discarded. */
export function sealedPathOf(input: unknown): string | undefined {
  if (!input || typeof input !== "object") return undefined;
  const p = (input as Record<string, unknown>).path;
  return typeof p === "string" ? p : undefined;
}
