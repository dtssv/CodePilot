// Permission pre-adjudication for tools whose declarative permission domain
// marks one root path member as stream-precheckable: while the model is still
// streaming a large input, that target member is commonly the first root field
// to close. Permission evaluation for such a tool is path-domain (rules,
// sandbox containment, workspace boundary), so the full resolution — including
// the interactive prompt — can start as soon as the target is final instead of
// waiting for the whole content payload to generate. The human review surface
// is preserved twice over: the input content streams live in the transcript
// while the approval card is open, and the seal-time verification below
// re-checks the decision against the complete input.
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
import { filterToolsByMode } from "@codepilot/kernel/modes.js";
import { streamingPermissionPrecheckField } from "@codepilot/kernel/permissionDomain.js";
import type { AgentDeps } from "@codepilot/kernel/agentTypes.js";
import { resolveToolPermission, type ToolPermissionOutcome } from "../agentToolPermission.js";

interface PrecheckState {
  parser: StreamingJsonParser;
  tracker: RootStringTracker;
  field: string;
  fired: boolean;
}

export interface AdoptablePrecheck {
  /** Resolves once the early resolution settles (approved, denied, or shaped). */
  promise: Promise<ToolPermissionOutcome | undefined>;
  /** The target string the precheck adjudicated, for seal-time verification. */
  target: string;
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
    const declaredTool = this.args.deps.tools.get(toolName);
    const precheckField = declaredTool ? streamingPermissionPrecheckField(declaredTool) : undefined;
    if (!precheckField) return;
    let st = this.states.get(toolCallId);
    if (!st) {
      st = {
        parser: new StreamingJsonParser(),
        tracker: new RootStringTracker(),
        field: precheckField,
        fired: false,
      };
      this.states.set(toolCallId, st);
      const buffered = this.unnamed.get(toolCallId);
      if (buffered) {
        this.unnamed.delete(toolCallId);
        for (const fragment of buffered) this.feed(toolCallId, toolName, fragment);
        if (st.fired) return;
      }
    }
    if (st.fired) return;
    let events: ReturnType<typeof st.parser.append>;
    try {
      events = st.parser.append(partialJson);
    } catch {
      // The tolerant parser never throws by contract; if that ever breaks the
      // precheck degrades to no-op rather than harming the stream.
      return;
    }
    st.tracker.apply(events);
    const targetMember = st.tracker.get(st.field);
    if (!targetMember?.closed || targetMember.text.trim() === "") return;
    st.fired = true;
    this.fire(toolCallId, toolName, st.field, targetMember.text);
  }

  /** The in-flight or settled precheck for one call, if one fired. */
  for(callId: string): AdoptablePrecheck | undefined {
    return this.adoptable.get(callId);
  }

  private fire(callId: string, toolName: string, field: string, target: string): void {
    const { deps, emit, agentMode, reviewEvidence } = this.args;
    const tool = deps.tools.get(toolName);
    if (!tool || filterToolsByMode([tool], agentMode).length === 0) return;
    let effectiveInput: unknown = { [field]: target };
    if (tool.prepareArguments) {
      try {
        const prepared = tool.prepareArguments(effectiveInput);
        if (prepared !== undefined) effectiveInput = prepared;
      } catch {
        effectiveInput = { [field]: target };
      }
    }
    // Only asks carry latency worth hiding. Allow/deny decisions are instant
    // at seal either way; firing the full resolution for them buys nothing.
    if (deps.permissions.preflightDetailed(tool, effectiveInput).decision !== "ask") return;
    const tc: ToolUseBlock = {
      type: "tool_use",
      id: callId,
      name: toolName,
      input: effectiveInput,
    };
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
    this.adoptable.set(callId, { promise, target });
  }
}
